/**
 * Each watched rep's own Gmail (Google Workspace) sign-in, for the Performance page's email section.
 *
 * OAuth: Google web client (the same one as the dashboard sign-in), authorization code + access_type=offline.
 * Scope gmail.metadata: headers, labels and history only, never message bodies. The refresh token is stored
 * AES-256-GCM encrypted (crm/repZoho.ts encryptToken). Never logged.
 */
import { decodeJwt } from "jose";
import type { Db } from "../db.js";
import { decryptToken, encryptToken } from "../crm/repZoho.js";

export const GMAIL_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/gmail.metadata"].join(" ");
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

/** The rep signed in to Google as someone else. */
export class WrongGoogleUser extends Error {
  constructor(readonly email: string) {
    super(`Signed in to Google as ${email}`);
  }
}
/** Google refused the stored token (revoked, expired, access removed): the rep must connect again. */
export class GmailAuthError extends Error {}

export interface GmailAuthOptions {
  clientId: string;
  clientSecret: string;
  /** SESSION_SECRET: the encryption key is derived from it. */
  secret: string;
  fetch?: typeof fetch;
}

export class GmailAuth {
  private readonly fetch: typeof fetch;
  constructor(
    private readonly db: Db,
    private readonly o: GmailAuthOptions,
  ) {
    this.fetch = o.fetch ?? fetch;
  }

  authUrl(state: string, redirectUri: string, loginHint?: string): string {
    const q = new URLSearchParams({
      client_id: this.o.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: GMAIL_SCOPES,
      access_type: "offline",
      // Always ask, so Google always returns a refresh token.
      prompt: "consent",
      state,
      ...(loginHint ? { login_hint: loginHint } : {}),
    });
    return `${AUTH_URL}?${q.toString()}`;
  }

  private async token(body: Record<string, string>) {
    const res = await this.fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.o.clientId, client_secret: this.o.clientSecret, ...body }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const code = String(json["error"] ?? res.status);
      if (code === "invalid_grant" || code === "unauthorized_client" || res.status === 401) throw new GmailAuthError(code);
      throw new Error(`Google token error: ${code}`);
    }
    return json;
  }

  /** Exchanges the callback code and stores the encrypted refresh token; the Google account must be the user's own. */
  async connect(userId: string, code: string, redirectUri: string, expectEmail: string) {
    const t = await this.token({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
    const refresh = typeof t["refresh_token"] === "string" ? t["refresh_token"] : null;
    const idToken = typeof t["id_token"] === "string" ? t["id_token"] : null;
    const scope = typeof t["scope"] === "string" ? t["scope"] : "";
    if (!refresh || !idToken) throw new Error("Google did not return a refresh token");
    // Straight from Google's token endpoint over TLS (not from the browser), so its claims can be read as is.
    const claims = decodeJwt(idToken);
    const email = typeof claims.email === "string" ? claims.email.toLowerCase() : "";
    if (!email || claims.email_verified === false) throw new Error("Google did not say which account signed in");
    if (email !== expectEmail.toLowerCase()) {
      await this.revokeRaw(refresh).catch(() => {});
      throw new WrongGoogleUser(email);
    }
    if (!scope.includes("gmail.metadata")) {
      await this.revokeRaw(refresh).catch(() => {});
      throw new Error("Gmail access was not allowed (untick nothing on Google's page)");
    }
    const old = await this.db.gmailConnection.findUnique({ where: { userId } });
    const row = await this.db.gmailConnection.upsert({
      where: { userId },
      create: { userId, email, refreshTokenEnc: encryptToken(this.o.secret, refresh) },
      update: { email, refreshTokenEnc: encryptToken(this.o.secret, refresh), connectedAt: new Date(), failedAt: null, lastError: null, historyId: null },
    });
    if (old) await this.revokeRaw(decryptToken(this.o.secret, old.refreshTokenEnc)).catch(() => {});
    return row;
  }

  /** A fresh access token for this user's Gmail; marks the connection failed when Google refuses it. */
  async accessToken(userId: string): Promise<string> {
    const row = await this.db.gmailConnection.findUnique({ where: { userId } });
    if (!row || row.failedAt) throw new GmailAuthError("not connected");
    try {
      const t = await this.token({ grant_type: "refresh_token", refresh_token: decryptToken(this.o.secret, row.refreshTokenEnc) });
      return String(t["access_token"]);
    } catch (e) {
      if (e instanceof GmailAuthError) {
        await this.db.gmailConnection.update({ where: { userId }, data: { failedAt: new Date(), lastError: e.message.slice(0, 300) } });
      }
      throw e;
    }
  }

  async disconnect(userId: string): Promise<boolean> {
    const row = await this.db.gmailConnection.findUnique({ where: { userId } });
    if (!row) return false;
    await this.db.gmailConnection.delete({ where: { userId } });
    await this.revokeRaw(decryptToken(this.o.secret, row.refreshTokenEnc)).catch(() => {});
    return true;
  }

  private async revokeRaw(token: string) {
    await this.fetch(REVOKE_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }) });
  }
}
