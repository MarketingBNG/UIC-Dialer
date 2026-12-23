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
  // Who signed in, from Zoho Accounts (OpenID Connect): a rep whose CRM profile may not read users gets NO_PERMISSION
  // from CRM. These three are in Zoho's own discovery document (accounts.zoho.in/.well-known/openid-configuration).
  "openid",
  "email",
  "profile",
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

/**
 * Lead changes (status, tags, new Lead, scheduled follow-up) are written only as the lead's owner, never as the shared
 * Zoho user. While the owner hasn't connected Zoho (or the lead has no owner) they wait with this status / note.
 */
export const WAITING_ZOHO = "WAITING_ZOHO";
export const WAITING_NOTE = "Waiting for ";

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
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; id_token?: string; api_domain?: string; error?: string };
    if (!res.ok || !body.refresh_token) throw new ZohoError(res.status, `Zoho sign-in failed: ${body.error ?? `HTTP ${res.status}`}`, body.error);
    const refreshToken = body.refresh_token;
    const apiUrl = trustedApiUrl(body.api_domain) ?? "https://www.zohoapis.in";
    let row;
    /** How Zoho said who signed in (for the audit log): CRM users API, or OpenID when CRM refused. */
    let identifiedBy: "crm" | "openid" = "crm";
    try {
      const client = this.makeClient(refreshToken, accountsUrl, apiUrl);
      let me: { id: string; email: string; full_name?: string };
      try {
        me = await client.currentUser();
      } catch (e) {
        // Reps whose CRM profile may not read users (not admins) get NO_PERMISSION: ask Zoho Accounts (OpenID) instead.
        if (!(e instanceof ZohoError && (e.code === "NO_PERMISSION" || e.status === 403))) throw e;
        me = await this.openIdProfile(accountsUrl, body.id_token, body.access_token);
        identifiedBy = "openid";
      }
      // A rep connects their own Zoho user only (their calls would otherwise be logged as someone else).
      if (expectEmail && me.email.toLowerCase() !== expectEmail.toLowerCase()) throw new WrongZohoUser(me.email);
      const data = {
        zohoUserId: me.id,
        zohoEmail: me.email,
        zohoName: me.full_name ?? null,
        refreshTokenEnc: encryptToken(this.o.secret, refreshToken),
        accountsUrl,
        apiUrl,
        connectedAt: new Date(),
        failedAt: null,
        lastError: null,
      };
      const old = await this.db.zohoConnection.findUnique({ where: { userId } });
      row = await this.db.zohoConnection.upsert({ where: { userId }, create: { userId, ...data }, update: data });
      this.clients.delete(userId);
      // Their lead changes that waited for this sign-in go to Zoho on the next pass, now as them.
      await this.releaseWaiting(userId).catch(() => {});
      // The replaced token is no longer needed: revoke it so it doesn't count against the rep's Zoho token limit.
      if (old) await this.revokeStored(old.refreshTokenEnc, old.accountsUrl).catch(() => {});
    } catch (e) {
      // Not stored: revoke the new token, or every failed try leaves one counting against the rep's Zoho token limit.
      if (!row) await this.fetch(`${accountsUrl}/oauth/v2/token/revoke?${new URLSearchParams({ token: refreshToken })}`, { method: "POST" }).catch(() => {});
      throw e;
    }
    return { ...row, identifiedBy };
  }

  /**
   * Who signed in, from Zoho Accounts (OpenID Connect, scopes openid/email/profile): the id_token that came with the
   * token (straight from Zoho over TLS, so its payload is read without checking the signature), else /oauth/v2/userinfo.
   * id = the Zoho account id (ZUID), not the CRM user id; it is only used in the audit log.
   */
  private async openIdProfile(accountsUrl: string, idToken?: string, accessToken?: string) {
    type Claims = { sub?: string | number; email?: string; name?: string; first_name?: string; last_name?: string };
    let c: Claims = {};
    try {
      if (idToken) c = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as Claims;
    } catch {
      c = {};
    }
    if (!c.email && accessToken) {
      const res = await this.fetch(`${accountsUrl}/oauth/v2/userinfo`, { headers: { authorization: `Bearer ${accessToken}` } });
      c = res.ok ? ((await res.json().catch(() => ({}))) as Claims) : {};
    }
    if (!c.email || c.sub == null) throw new ZohoError(400, "Zoho did not say who signed in");
    const name = c.name || [c.first_name, c.last_name].filter(Boolean).join(" ") || undefined;
    return { id: String(c.sub), email: c.email, full_name: name };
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
    return new ZohoClient({ clientId: this.o.clientId, clientSecret: this.o.clientSecret, refreshToken, accountsUrl, apiUrl, fetch: this.fetch, source: "rep" });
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

  /** Calls, lead changes and follow-ups held for this rep's Zoho sign-in: sent again on the next pass. */
  async releaseWaiting(userId: string) {
    await this.db.contact.updateMany({ where: { ownerId: userId, crmStatus: WAITING_ZOHO }, data: { crmStatus: null, crmNextAttemptAt: null, crmSyncError: null } });
    await this.db.call.updateMany({ where: { userId, crmStatus: WAITING_ZOHO }, data: { crmStatus: null, crmNextAttemptAt: null, crmSyncError: null } });
    await this.db.contact.updateMany({ where: { ownerId: userId, crmFollowUpError: { startsWith: WAITING_NOTE } }, data: { crmFollowUpAt: null, crmFollowUpError: null } });
  }

  /** Zoho refused the rep's token: what they send waits until they connect again. */
  async markFailed(userId: string, message: string) {
    this.clients.delete(userId);
    await this.db.zohoConnection.updateMany({ where: { userId }, data: { failedAt: new Date(), lastError: message.slice(0, 300) } });
  }

  async markUsed(userId: string) {
    await this.db.zohoConnection.updateMany({ where: { userId }, data: { lastUsedAt: new Date() } });
  }
}
