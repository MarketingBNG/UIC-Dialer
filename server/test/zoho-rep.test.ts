import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RepZoho, decryptToken, encryptToken, repTokenError, trustedAccountsUrl, trustedApiUrl } from "../src/crm/repZoho.js";
import { CrmSync } from "../src/crm/sync.js";
import { ZohoClient, ZohoError } from "../src/crm/zoho.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

/**
 * Fake Zoho for both tokens: the shared token ("shared-rt" -> "shared-tok") and reps' tokens (code -> "rep-rt-N" ->
 * "rep-tok-N"). Writes record which access token made them.
 */
function fakeZoho(opts: { meEmail: () => string }) {
  const f = {
    n: 0,
    /** The rep's CRM profile may not read users (as for non-admin reps): CurrentUser answers NO_PERMISSION. */
    noUsersPermission: false,
    /** Send an OpenID id_token with the token (Zoho does for the openid scope); false: only /oauth/v2/userinfo says who. */
    idToken: true,
    revoked: [] as string[],
    /** Rep refresh tokens Zoho no longer accepts. */
    dead: new Set<string>(),
    writes: [] as { method: string; path: string; token: string; body: any }[],
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (url.pathname === "/oauth/v2/token/revoke") {
        f.revoked.push(url.searchParams.get("token")!);
        return Response.json({ status: "success" });
      }
      if (url.pathname === "/oauth/v2/token") {
        const q = new URLSearchParams(String(init?.body));
        if (q.get("grant_type") === "authorization_code") {
          if (q.get("code") !== "good-code") return Response.json({ error: "invalid_code" });
          const claims = Buffer.from(JSON.stringify({ sub: "60012345", email: opts.meEmail(), name: "Rep Profile" })).toString("base64url");
          return Response.json({
            access_token: "x",
            refresh_token: `rep-rt-${++f.n}`,
            api_domain: "https://www.zohoapis.in",
            expires_in: 3600,
            ...(f.idToken ? { id_token: `eyJhbGciOiJSUzI1NiJ9.${claims}.sig` } : {}),
          });
        }
        const rt = q.get("refresh_token")!;
        if (f.dead.has(rt)) return Response.json({ error: "invalid_code" });
        return Response.json({ access_token: rt.replace("-rt", "-tok"), expires_in: 3600 });
      }
      const token = String((init?.headers as Record<string, string> | undefined)?.["authorization"] ?? "").replace("Zoho-oauthtoken ", "");
      if (url.pathname === "/oauth/v2/userinfo") {
        const bearer = String((init?.headers as Record<string, string> | undefined)?.["authorization"] ?? "");
        if (bearer !== "Bearer x") return Response.json({ error: "invalid_token" }, { status: 401 });
        return Response.json({ sub: "60012345", email: opts.meEmail(), first_name: "Rep", last_name: "Profile" });
      }
      const path = url.pathname.replace("/crm/v8/", "");
      if (path === "users" && url.searchParams.get("type") === "CurrentUser") {
        if (f.noUsersPermission) return Response.json({ code: "NO_PERMISSION", message: "permission denied", status: "error" }, { status: 403 });
        return Response.json({ users: [{ id: "zu-me", email: opts.meEmail(), full_name: "Rep Me" }] });
      }
      if (path === "users") return Response.json({ users: [], info: { more_records: false } });
      if (path === "Contacts/search") return Response.json({ data: [{ id: "c1" }] });
      if (path.endsWith("/search")) return new Response(null, { status: 204 });
      if (method !== "GET") {
        f.writes.push({ method, path, token, body: JSON.parse(String(init?.body)) });
        const id = method === "POST" ? `z${f.writes.length}` : path.split("/")[1]!;
        return Response.json({ data: [{ code: "SUCCESS", status: "success", message: "ok", details: { id } }] });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch,
  };
  return f;
}

describe("token helpers", () => {
  it("encrypts refresh tokens (never stored in clear) and only trusts Zoho hosts", () => {
    const enc = encryptToken("s".repeat(40), "1000.secret");
    expect(enc).not.toContain("secret");
    expect(decryptToken("s".repeat(40), enc)).toBe("1000.secret");
    expect(() => decryptToken("t".repeat(40), enc)).toThrow();
    expect(trustedAccountsUrl("https://accounts.zoho.in")).toBe("https://accounts.zoho.in");
    expect(trustedAccountsUrl("https://accounts.zoho.com.au/")).toBe("https://accounts.zoho.com.au");
    expect(trustedAccountsUrl("https://accounts.zoho.in.evil.com")).toBeNull();
    expect(trustedAccountsUrl("http://accounts.zoho.in")).toBeNull();
    expect(trustedApiUrl("https://www.zohoapis.in")).toBe("https://www.zohoapis.in");
    expect(trustedApiUrl("https://www.zohoapis.in@evil.com")).toBeNull();
    expect(repTokenError(new ZohoError(200, "x", "invalid_code"))).toBe("auth");
    expect(repTokenError(new ZohoError(403, "x", "NO_PERMISSION"))).toBe("permission");
    expect(repTokenError(new ZohoError(400, "x", "INVALID_DATA"))).toBeNull();
  });
});

describe("rep Zoho sign-in", () => {
  let t: Awaited<ReturnType<typeof setupTestApp>>;
  let f: ReturnType<typeof fakeZoho>;
  let meEmail = "";
  beforeAll(async () => {
    t = await setupTestApp();
    f = fakeZoho({ meEmail: () => meEmail });
    t.deps.repZoho = new RepZoho(t.db, { clientId: "cid", clientSecret: "sec", secret: t.config.SESSION_SECRET, accountsUrl: "https://accounts.zoho.in", fetch: f.fetch });
  });
  afterAll(async () => {
    await t.app.close();
    await t.db.$disconnect();
  });

  /** Phone flow: link -> /auth/zoho -> (Zoho) -> callback. Returns the callback response. */
  async function signIn(headers: Record<string, string>, code = "good-code") {
    const link = await t.app.inject({ method: "POST", url: "/v1/me/zoho/link", headers });
    expect(link.statusCode).toBe(200);
    const start = await t.app.inject({ method: "GET", url: new URL(link.json().url).pathname + new URL(link.json().url).search });
    expect(start.statusCode).toBe(302);
    const to = new URL(start.headers.location as string);
    expect(to.origin).toBe("https://accounts.zoho.in");
    expect(to.searchParams.get("access_type")).toBe("offline");
    expect(to.searchParams.get("prompt")).toBe("consent");
    expect(to.searchParams.get("scope")!.split(",")).toEqual(expect.arrayContaining(["openid", "email", "ZohoCRM.users.READ"]));
    expect(to.searchParams.get("redirect_uri")).toBe("http://localhost:8000/auth/zoho/callback");
    // No cookie: the callback may land in another browser (the desktop app opens Zoho in the system browser).
    const cb = await t.app.inject({
      method: "GET",
      url: `/auth/zoho/callback?code=${code}&state=${encodeURIComponent(to.searchParams.get("state")!)}&accounts-server=${encodeURIComponent("https://accounts.zoho.in")}`,
    });
    // The same state never works twice.
    const replay = await t.app.inject({ method: "GET", url: `/auth/zoho/callback?code=${code}&state=${encodeURIComponent(to.searchParams.get("state")!)}` });
    expect(replay.body).toContain("Sign-in expired");
    return { cb, linkUrl: link.json().url as string };
  }

  it("a rep connects their own Zoho from the phone; the token is stored encrypted; the link works once", async () => {
    const email = uniqueEmail("zrep");
    meEmail = email.toUpperCase(); // Zoho may differ in case
    const s = await t.loginDevice(email);
    expect((await t.app.inject({ method: "GET", url: "/v1/me/zoho", headers: s.headers })).json()).toMatchObject({ available: true, connected: false });
    const { cb, linkUrl } = await signIn(s.headers);
    expect(cb.statusCode).toBe(200);
    expect(cb.body).toContain("Zoho connected");
    const user = await t.db.user.findUniqueOrThrow({ where: { email } });
    const row = await t.db.zohoConnection.findUniqueOrThrow({ where: { userId: user.id } });
    expect(row.zohoUserId).toBe("zu-me");
    expect(row.refreshTokenEnc).not.toContain("rep-rt");
    expect((await t.app.inject({ method: "GET", url: "/v1/me/zoho", headers: s.headers })).json()).toMatchObject({ connected: true, zohoName: "Rep Me" });
    // The same link a second time is refused.
    const again = await t.app.inject({ method: "GET", url: new URL(linkUrl).pathname + new URL(linkUrl).search });
    expect(again.body).toContain("Link expired");
    // Connecting again replaces the token and revokes the old one at Zoho.
    const old = decryptToken(t.config.SESSION_SECRET, row.refreshTokenEnc);
    expect((await signIn(s.headers)).cb.body).toContain("Zoho connected");
    expect(f.revoked).toContain(old);
  });

  it("a rep whose Zoho profile may not read users still connects (who signed in comes from Zoho Accounts / OpenID)", async () => {
    const email = uniqueEmail("znoperm");
    meEmail = email;
    f.noUsersPermission = true;
    try {
      const s = await t.loginDevice(email);
      const { cb } = await signIn(s.headers);
      expect(cb.body).toContain("Zoho connected");
      expect(cb.body).toContain("Rep Profile");
      const user = await t.db.user.findUniqueOrThrow({ where: { email } });
      expect((await t.db.zohoConnection.findUniqueOrThrow({ where: { userId: user.id } })).zohoUserId).toBe("60012345");
      // No id_token: /oauth/v2/userinfo says who.
      f.idToken = false;
      expect((await signIn(s.headers)).cb.body).toContain("Zoho connected");
      // Still only their own Zoho account, and the refused token is revoked at Zoho.
      meEmail = "someone.else@usaindiacfo.com";
      expect((await signIn(s.headers)).cb.body).toContain("Wrong Zoho account");
      expect(f.revoked).toContain(`rep-rt-${f.n}`);
      // Zoho says nothing about who signed in: not connected, and that token is revoked too.
      meEmail = "";
      expect((await signIn(s.headers)).cb.body).toContain("Zoho not connected");
      expect(f.revoked).toContain(`rep-rt-${f.n}`);
      // Every attempt is in the audit log: who, from the phone, how it ended.
      const rows = await t.db.auditLog.findMany({ where: { userId: user.id, action: "USER_CHANGE" }, orderBy: { createdAt: "asc" } });
      expect(rows).toHaveLength(4);
      expect(rows.map((r) => r.detail)).toEqual(expect.arrayContaining([
        expect.objectContaining({ zoho: "connected", from: "app", zohoEmail: email, zohoUserId: "60012345", identifiedBy: "openid" }),
        expect.objectContaining({ zoho: "connected", from: "app", identifiedBy: "openid" }),
        expect.objectContaining({ zoho: "wrong_account", from: "app", zohoEmail: "someone.else@usaindiacfo.com" }),
        expect.objectContaining({ zoho: "failed", from: "app", reason: "Zoho did not say who signed in" }),
      ]));
      expect(JSON.stringify(rows)).not.toContain("rep-rt");
    } finally {
      f.noUsersPermission = false;
      f.idToken = true;
    }
  });

  it("refuses a Zoho account that isn't the rep's own, and a callback without the browser's state", async () => {
    const email = uniqueEmail("zwrong");
    meEmail = "someone.else@usaindiacfo.com";
    const s = await t.loginDevice(email);
    const { cb } = await signIn(s.headers);
    expect(cb.body).toContain("Wrong Zoho account");
    const user = await t.db.user.findUniqueOrThrow({ where: { email } });
    expect(await t.db.zohoConnection.findUnique({ where: { userId: user.id } })).toBeNull();
    const forged = await t.app.inject({ method: "GET", url: "/auth/zoho/callback?code=good-code&state=abc" });
    expect(forged.body).toContain("Sign-in expired");
  });

  it("dashboard: Connect goes to Zoho with the session; Disconnect removes it; admins see who connected", async () => {
    const email = uniqueEmail("zweb");
    meEmail = email;
    await t.db.user.create({ data: { email, name: "Web Rep", role: "ADMIN" } });
    const web = await t.sessionFor(email);
    const start = await t.app.inject({ method: "GET", url: "/auth/zoho", headers: { cookie: web.cookie } });
    expect(start.statusCode).toBe(302);
    const to = new URL(start.headers.location as string);
    const cb = await t.app.inject({ method: "GET", url: `/auth/zoho/callback?code=good-code&state=${encodeURIComponent(to.searchParams.get("state")!)}` });
    expect(cb.body).toContain("Back to UIC Dialer");
    const list = await t.app.inject({ method: "GET", url: "/api/settings/crm/connections", headers: { cookie: web.cookie } });
    expect(list.json().users.find((u: { email: string }) => u.email === email)).toMatchObject({ connected: true });
    expect(JSON.stringify(list.json())).not.toContain("rep-rt");
    const del = await t.app.inject({ method: "DELETE", url: "/api/me/zoho", headers: { cookie: web.cookie, origin: web.origin } });
    expect(del.json()).toMatchObject({ connected: false });
  });

  it("CrmSync writes a connected rep's call with their own token, falls back to the shared token when Zoho refuses it", async () => {
    const email = uniqueEmail("zsync");
    meEmail = email;
    const s = await t.loginDevice(email);
    await signIn(s.headers);
    const user = await t.db.user.findUniqueOrThrow({ where: { email } });
    const shared = new ZohoClient({ clientId: "cid", clientSecret: "sec", refreshToken: "shared-rt", accountsUrl: "https://accounts.zoho.in", apiUrl: "https://www.zohoapis.in", fetch: f.fetch, sleep: async () => {} });
    const sync = new CrmSync(t.db, shared, { publicUrl: "https://rec.example.com", summarizeEnabled: false, createUnknownLeads: false, reps: t.deps.repZoho! });
    const mkCall = async () => {
      const call = await t.db.call.create({
        data: { id: randomUUID(), userId: user.id, phoneE164: "+919811111111", direction: "OUTGOING", startedAt: new Date(), durationS: 30, status: "TRANSCRIBED", originalSha256: sha256(randomBytes(8)) },
      });
      await t.db.transcript.create({ data: { callId: call.id, text: "x", textEn: "hello", provider: "test" } });
      return call;
    };
    f.writes.length = 0;
    expect((await sync.syncCall((await mkCall()).id)).status).toBe("SYNCED");
    expect(f.writes.map((w) => w.token)).toEqual([expect.stringMatching(/^rep-tok-/), expect.stringMatching(/^rep-tok-/), expect.stringMatching(/^rep-tok-/)]); // Call + its tag + Note
    expect((await t.db.zohoConnection.findUniqueOrThrow({ where: { userId: user.id } })).lastUsedAt).not.toBeNull();

    // The rep revoked UIC in Zoho: the call waits (never sent as the shared user) and the rep is asked to connect again.
    const row = await t.db.zohoConnection.findUniqueOrThrow({ where: { userId: user.id } });
    f.dead.add(decryptToken(t.config.SESSION_SECRET, row.refreshTokenEnc));
    t.deps.repZoho = new RepZoho(t.db, { clientId: "cid", clientSecret: "sec", secret: t.config.SESSION_SECRET, accountsUrl: "https://accounts.zoho.in", fetch: f.fetch });
    const sync2 = new CrmSync(t.db, shared, { publicUrl: "https://rec.example.com", summarizeEnabled: false, createUnknownLeads: false, reps: t.deps.repZoho });
    f.writes.length = 0;
    const waitingCall = await mkCall();
    expect((await sync2.syncCall(waitingCall.id)).status).toBe("WAITING_ZOHO");
    expect(f.writes).toEqual([]);
    expect((await t.db.call.findUniqueOrThrow({ where: { id: waitingCall.id } })).crmSyncError).toMatch(/^Waiting for .* to connect Zoho/);
    expect((await t.app.inject({ method: "GET", url: "/v1/me/zoho", headers: s.headers })).json()).toMatchObject({ connected: false, needsReconnect: true, waitingCalls: 1 });
    // They connect again: the waiting call goes, as them.
    f.dead.clear();
    await t.db.zohoConnection.update({ where: { userId: user.id }, data: { failedAt: null } });
    await t.deps.repZoho.releaseWaiting(user.id);
    expect((await sync2.syncCall(waitingCall.id)).status).toBe("SYNCED");
    expect(f.writes.length).toBeGreaterThan(0);
    expect(f.writes.every((w) => w.token.startsWith("rep-tok-"))).toBe(true);

    // Settings > Zoho CRM switched off: everyone uses the shared token.
    const off = new CrmSync(t.db, shared, { publicUrl: "https://rec.example.com", summarizeEnabled: false, createUnknownLeads: false, useRepZoho: false, reps: t.deps.repZoho });
    f.writes.length = 0;
    expect((await off.syncCall((await mkCall()).id)).status).toBe("SYNCED");
    expect(f.writes.every((w) => w.token === "shared-tok")).toBe(true);
  });
});
