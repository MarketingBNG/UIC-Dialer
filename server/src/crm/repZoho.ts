/**
 * Each rep's own Zoho CRM sign-in. With it, the calls a rep makes are written to Zoho as that rep (Created By = the
 * rep), instead of as the user of the shared ZOHO_REFRESH_TOKEN. Reps who haven't connected (or whose token Zoho
 * refuses) keep using the shared token, so no call is ever held back.
 *
 * OAuth: Zoho server-based client, authorization code + access_type=offline (refresh token). Zoho may answer from
 * another data centre ("accounts-server" on the callback); only accounts.zoho.* / www.zohoapis.* hosts are trusted.
 * Refresh tokens are stored AES-256-GCM encrypted with a key derived from SESSION_SECRET. Never logged.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { Db } from "../db.js";
import { ZohoClient, ZohoError } from "./zoho.js";

/** What a rep's token may do: log Calls / Notes (and a Lead for an unknown number when allowed), read who they are. */
export const REP_ZOHO_SCOPES = [
  "ZohoCRM.modules.calls.ALL",
  "ZohoCRM.modules.notes.ALL",
  "ZohoCRM.modules.leads.ALL",
  "ZohoCRM.modules.contacts.ALL",
  "ZohoCRM.users.READ",
  // Who signed in, from Zoho Accounts: a rep whose CRM profile may not read users gets NO_PERMISSION from CRM.
  "AaaServer.profile.READ",
].join(",");

const ACCOUNTS_HOST = /^https:\/\/accounts\.zoho(?:cloud)?\.[a-z]{2,3}(?:\.[a-z]{2})?$/;
const API_HOST = /^https:\/\/www\.zohoapis\.[a-z]{2,3}(?:\.[a-z]{2})?$/;

/** A Zoho accounts server URL we may send a code / token to; null for anything else. */
export function trustedAccountsUrl(v: unknown): string | null {
  const s = typeof v === "string" ? v.trim().replace(/\/$/, "") : "";
  return ACCOUNTS_HOST.test(s) ? s : null;
}
export function trustedApiUrl(v: unknown): string | null {
  const s = typeof v === "string" ? v.trim().replace(/\/$/, "") : "";
  return API_HOST.test(s) ? s : null;
}

const keyOf = (secret: string) => createHash("sha256").update(`zoho-rep-token:${secret}`).digest();

export function encryptToken(secret: string, token: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(secret), iv);
  const enc = Buffer.concat([c.update(token, "utf8"), c.final()]);
  return `v1.${iv.toString("base64url")}.${c.getAuthTag().toString("base64url")}.${enc.toString("base64url")}`;
}

export function decryptToken(secret: string, stored: string): string {
  const [v, iv, tag, enc] = stored.split(".");
  if (v !== "v1" || !iv || !tag || !enc) throw new Error("Unknown token format");
  const d = createDecipheriv("aes-256-gcm", keyOf(secret), Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(enc, "base64url")), d.final()]).toString("utf8");
}

/** The rep signed in to Zoho as someone else. */
export class WrongZohoUser extends Error {
  constructor(readonly zohoEmail: string) {
    super(`Signed in to Zoho as ${zohoEmail}`);
  }
}

export interface RepZohoOptions {
  clientId: string;
  clientSecret: string;
  /** SESSION_SECRET: the encryption key is derived from it. */
  secret: string;
  /** Default accounts server (the org's data centre), e.g. https://accounts.zoho.in. */
  accountsUrl: string;
  fetch?: typeof fetch;
}

/** Zoho codes meaning the rep's own token can't be used at all (revoked, expired, wrong scopes). */
const REP_AUTH_CODES = new Set(["invalid_code", "INVALID_TOKEN", "AUTHENTICATION_FAILURE", "OAUTH_SCOPE_MISMATCH", "invalid_client"]);

/**
 * How an error from a rep's own client should be handled: "auth" = their token is unusable (stop using it, fall back
 * to the shared token), "permission" = their Zoho profile may not write this record (shared token for this call
 * only), null = not about the rep (handled like any Zoho error).
 */
export function repTokenError(err: unknown): "auth" | "permission" | null {
  if (!(err instanceof ZohoError)) return null;
  if (err.status === 401 || REP_AUTH_CODES.has(err.code ?? "")) return "auth";
  if (err.code === "NO_PERMISSION" || err.status === 403) return "permission";
  return null;
}

export class RepZoho {
  private readonly clients = new Map<string, { key: string; client: ZohoClient }>();
  private readonly fetch: typeof fetch;

  constructor(
    private readonly db: Db,
    private readonly o: RepZohoOptions,
  ) {
    this.fetch = o.fetch ?? fetch;
  }

  /** The Zoho sign-in page for this rep (state ties the callback to them). */
  authUrl(state: string, redirectUri: string): string {
    const q = new URLSearchParams({
      scope: REP_ZOHO_SCOPES,
      client_id: this.o.clientId,
      response_type: "code",
      access_type: "offline",
      // Always ask, so Zoho always returns a refresh token (it doesn't on a silent re-approval).
      prompt: "consent",
      redirect_uri: redirectUri,
      state,
    });
    return `${this.o.accountsUrl.replace(/\/$/, "")}/oauth/v2/auth?${q.toString()}`;
  }

  /**
   * Exchanges the callback code, asks Zoho who signed in, and stores the encrypted refresh token for this rep.
   * `accountsServer`: Zoho's "accounts-server" callback parameter (their data centre), checked against Zoho hosts.
   */
  async connect(userId: string, code: string, redirectUri: string, accountsServer?: unknown, expectEmail?: string) {
    const accountsUrl = trustedAccountsUrl(accountsServer) ?? this.o.accountsUrl.replace(/\/$/, "");
    const res = await this.fetch(`${accountsUrl}/oauth/v2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: this.o.clientId,
        client_secret: this.o.clientSecret,
        redirect_uri: redirectUri,
        code,
      }).toString(),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; api_domain?: string; error?: string };
    if (!res.ok || !body.refresh_token) throw new ZohoError(res.status, `Zoho sign-in failed: ${body.error ?? `HTTP ${res.status}`}`, body.error);
    const apiUrl = trustedApiUrl(body.api_domain) ?? "https://www.zohoapis.in";
    const client = this.makeClient(body.refresh_token, accountsUrl, apiUrl);
    let me: { id: string; email: string; full_name?: string };
    try {
      me = await client.currentUser();
    } catch (e) {
      // Reps whose CRM profile can't read users (not admins) get NO_PERMISSION here: ask Zoho Accounts instead.
      if (!(e instanceof ZohoError && (e.code === "NO_PERMISSION" || e.status === 403)) || !body.access_token) throw e;
      me = await this.accountsProfile(accountsUrl, body.access_token);
    }
    // A rep connects their own Zoho user only (their calls would otherwise be logged as someone else).
    if (expectEmail && me.email.toLowerCase() !== expectEmail.toLowerCase()) {
      await this.fetch(`${accountsUrl}/oauth/v2/token/revoke?${new URLSearchParams({ token: body.refresh_token })}`, { method: "POST" }).catch(() => {});
      throw new WrongZohoUser(me.email);
    }
    const data = {
      zohoUserId: me.id,
      zohoEmail: me.email,
      zohoName: me.full_name ?? null,
      refreshTokenEnc: encryptToken(this.o.secret, body.refresh_token),
      accountsUrl,
      apiUrl,
      connectedAt: new Date(),
      failedAt: null,
      lastError: null,
    };
    const old = await this.db.zohoConnection.findUnique({ where: { userId } });
    const row = await this.db.zohoConnection.upsert({ where: { userId }, create: { userId, ...data }, update: data });
    this.clients.delete(userId);
    // The replaced token is no longer needed: revoke it so it doesn't count against the rep's Zoho token limit.
    if (old) await this.revokeStored(old.refreshTokenEnc, old.accountsUrl).catch(() => {});
    return row;
  }

  /** Who signed in, from Zoho Accounts (id = their Zoho account ZUID, not the CRM user id). */
  private async accountsProfile(accountsUrl: string, accessToken: string) {
    const res = await this.fetch(`${accountsUrl}/oauth/user/info`, { headers: { authorization: `Zoho-oauthtoken ${accessToken}` } });
    const p = (await res.json().catch(() => ({}))) as { ZUID?: string | number; Email?: string; Display_Name?: string; First_Name?: string; Last_Name?: string };
    if (!res.ok || !p.Email || p.ZUID == null) throw new ZohoError(res.status, `Zoho did not say who signed in (HTTP ${res.status})`);
    const name = p.Display_Name || [p.First_Name, p.Last_Name].filter(Boolean).join(" ") || undefined;
    return { id: String(p.ZUID), email: p.Email, full_name: name };
  }

  /** Removes the rep's sign-in and revokes the token at Zoho (best effort). */
  async disconnect(userId: string): Promise<boolean> {
    const row = await this.db.zohoConnection.findUnique({ where: { userId } });
    if (!row) return false;
    await this.db.zohoConnection.delete({ where: { userId } });
    this.clients.delete(userId);
    await this.revokeStored(row.refreshTokenEnc, row.accountsUrl).catch(() => {});
    return true;
  }

  private async revokeStored(enc: string, accountsUrl: string) {
    const token = decryptToken(this.o.secret, enc);
    await this.fetch(`${trustedAccountsUrl(accountsUrl) ?? this.o.accountsUrl}/oauth/v2/token/revoke?${new URLSearchParams({ token })}`, { method: "POST" });
  }

  private makeClient(refreshToken: string, accountsUrl: string, apiUrl: string) {
    return new ZohoClient({ clientId: this.o.clientId, clientSecret: this.o.clientSecret, refreshToken, accountsUrl, apiUrl, fetch: this.fetch });
  }

  /** The rep's own Zoho client, or null (not connected, or Zoho refused their token since they connected). */
  async clientFor(userId: string): Promise<ZohoClient | null> {
    const row = await this.db.zohoConnection.findUnique({ where: { userId } });
    if (!row || row.failedAt) return null;
    const key = `${row.id}:${row.connectedAt.getTime()}`;
    const hit = this.clients.get(userId);
    if (hit?.key === key) return hit.client;
    let token: string;
    try {
      token = decryptToken(this.o.secret, row.refreshTokenEnc);
    } catch {
      // SESSION_SECRET changed: the rep has to connect again.
      await this.markFailed(userId, "Stored Zoho sign-in can't be read; connect Zoho again");
      return null;
    }
    const client = this.makeClient(token, trustedAccountsUrl(row.accountsUrl) ?? this.o.accountsUrl, trustedApiUrl(row.apiUrl) ?? "https://www.zohoapis.in");
    this.clients.set(userId, { key, client });
    return client;
  }

  /** Zoho refused the rep's token: their calls use the shared token until they connect again. */
  async markFailed(userId: string, message: string) {
    this.clients.delete(userId);
    await this.db.zohoConnection.updateMany({ where: { userId }, data: { failedAt: new Date(), lastError: message.slice(0, 300) } });
  }

  async markUsed(userId: string) {
    await this.db.zohoConnection.updateMany({ where: { userId }, data: { lastUsedAt: new Date() } });
  }
}
