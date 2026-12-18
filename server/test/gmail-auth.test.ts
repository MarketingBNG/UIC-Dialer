import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GmailAuth, GmailAuthError } from "../src/gmail/auth.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const idToken = (email: string) => `${b64({ alg: "none" })}.${b64({ email, email_verified: true })}.x`;

/** Google's token / revoke endpoints, scripted per test. */
function fakeGoogle() {
  const calls: { url: string; body: URLSearchParams }[] = [];
  const state = { email: "", refreshError: "" as string };
  const f = (async (url: string, init?: { body?: URLSearchParams }) => {
    const body = new URLSearchParams(init?.body);
    calls.push({ url, body });
    if (url.includes("/revoke")) return new Response("{}", { status: 200 });
    if (body.get("grant_type") === "authorization_code") {
      return Response.json({ refresh_token: `rt-${body.get("code")}`, access_token: "at", id_token: idToken(state.email), scope: "openid email https://www.googleapis.com/auth/gmail.metadata" });
    }
    if (state.refreshError) return Response.json({ error: state.refreshError }, { status: 400 });
    return Response.json({ access_token: "fresh-at" });
  }) as unknown as typeof fetch;
  return { f, calls, state };
}

describe("Gmail sign-in", () => {
  it("connects only the user's own Google account, stores the token encrypted, marks a refused token", async () => {
    const g = fakeGoogle();
    t.deps.gmailAuth = new GmailAuth(t.db, { clientId: "cid", clientSecret: "csecret", secret: "s".repeat(40), fetch: g.f });
    const email = uniqueEmail("gm");
    const rep = await t.db.user.create({ data: { email, role: "AGENT" } });
    const viewer = await t.db.user.create({ data: { email: uniqueEmail("gmv"), role: "MANAGER" } });
    const s = await t.sessionFor(email);

    let st = (await t.app.inject({ method: "GET", url: "/api/me/gmail", headers: s })).json();
    expect(st).toMatchObject({ available: true, wanted: false, connected: false });
    await t.db.user.update({ where: { id: viewer.id }, data: { perfViewIds: [rep.id] } });
    expect((await t.app.inject({ method: "GET", url: "/api/me/gmail", headers: s })).json().wanted).toBe(true);

    const start = async () => {
      const r = await t.app.inject({ method: "GET", url: "/auth/gmail", headers: s });
      expect(r.statusCode).toBe(302);
      const u = new URL(r.headers.location as string);
      expect(u.host).toBe("accounts.google.com");
      expect(u.searchParams.get("scope")).toContain("gmail.metadata");
      expect(u.searchParams.get("access_type")).toBe("offline");
      expect(u.searchParams.get("login_hint")).toBe(email);
      return u.searchParams.get("state")!;
    };
    const back = (state: string, code = "c1") => t.app.inject({ method: "GET", url: `/auth/gmail/callback?code=${code}&state=${encodeURIComponent(state)}` });

    // Wrong account: refused, token revoked, nothing stored.
    g.state.email = "someone.else@usaindiacfo.com";
    const wrong = await back(await start());
    expect(wrong.body).toContain("Wrong Google account");
    expect(g.calls.some((c) => c.url.includes("/revoke") && c.body.get("token") === "rt-c1")).toBe(true);
    expect(await t.db.gmailConnection.findUnique({ where: { userId: rep.id } })).toBeNull();

    // Own account: stored encrypted.
    g.state.email = email.toUpperCase();
    const state = await start();
    const ok = await back(state, "c2");
    expect(ok.body).toContain("Gmail connected");
    const row = await t.db.gmailConnection.findUniqueOrThrow({ where: { userId: rep.id } });
    expect(row.email).toBe(email);
    expect(row.refreshTokenEnc).not.toContain("rt-c2");
    // A state works once.
    expect((await back(state, "c3")).body).toContain("Sign-in expired");
    expect((await t.app.inject({ method: "GET", url: "/api/me/gmail", headers: s })).json()).toMatchObject({ connected: true, email });

    // The stored token gives access tokens; once Google refuses it, the rep is asked to connect again.
    expect(await t.deps.gmailAuth!.accessToken(rep.id)).toBe("fresh-at");
    expect(g.calls.at(-1)!.body.get("refresh_token")).toBe("rt-c2");
    g.state.refreshError = "invalid_grant";
    await expect(t.deps.gmailAuth!.accessToken(rep.id)).rejects.toBeInstanceOf(GmailAuthError);
    expect((await t.app.inject({ method: "GET", url: "/api/me/gmail", headers: s })).json()).toMatchObject({ connected: false, needsReconnect: true });

    // Disconnect removes it and revokes it at Google.
    const del = await t.app.inject({ method: "DELETE", url: "/api/me/gmail", headers: s });
    expect(del.json().connected).toBe(false);
    expect(await t.db.gmailConnection.findUnique({ where: { userId: rep.id } })).toBeNull();
    expect(g.calls.at(-1)!.url).toContain("/revoke");
  });
});
