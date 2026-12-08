import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp({ ALLOWED_DOMAIN: "usaindiacfo.com", ADMIN_EMAILS: "boss@gmail.com" });
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const login = async (idToken: string) =>
  t.app.inject({
    method: "POST",
    url: "/v1/auth/google",
    payload: { idToken, device: { installId: randomUUID() } },
  });

describe("app sign-in with Google", () => {
  it("auto-provisions a Workspace-domain user as agent", async () => {
    const email = uniqueEmail();
    const res = await login(await t.googleToken({ email, hd: "usaindiacfo.com" }));
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ email, role: "AGENT" });
    expect(res.json().refreshToken).toBeTruthy();
  });

  it("bootstraps ADMIN_EMAILS as admin", async () => {
    const res = await login(await t.googleToken({ email: "boss@gmail.com" }));
    expect(res.statusCode).toBe(200);
    expect(res.json().user.role).toBe("ADMIN");
  });

  it("rejects unknown accounts outside the domain", async () => {
    const res = await login(await t.googleToken({ email: "stranger@gmail.com" }));
    expect(res.statusCode).toBe(403);
  });

  it("rejects wrong audience", async () => {
    const res = await login(await t.googleToken({ email: uniqueEmail(), hd: "usaindiacfo.com" }, { aud: "other-app" }));
    expect(res.statusCode).toBe(401);
  });

  it("rejects expired tokens", async () => {
    const res = await login(await t.googleToken({ email: uniqueEmail(), hd: "usaindiacfo.com" }, { exp: "-10m" }));
    expect(res.statusCode).toBe(401);
  });

  it("rejects unverified emails", async () => {
    const res = await login(await t.googleToken({ email: uniqueEmail(), hd: "usaindiacfo.com", email_verified: false }));
    expect(res.statusCode).toBe(403);
  });

  it("rejects deactivated users", async () => {
    const email = uniqueEmail();
    await t.db.user.create({ data: { email, active: false } });
    const res = await login(await t.googleToken({ email }));
    expect(res.statusCode).toBe(403);
  });

  it("rejects a different Google account claiming a linked email", async () => {
    const email = uniqueEmail();
    expect((await login(await t.googleToken({ email, hd: "usaindiacfo.com", sub: "a1" }))).statusCode).toBe(200);
    expect((await login(await t.googleToken({ email, hd: "usaindiacfo.com", sub: "b2" }))).statusCode).toBe(403);
  });
});

describe("refresh tokens", () => {
  it("rotates, and reuse of an old token revokes the device", async () => {
    const email = uniqueEmail();
    const s = await t.loginDevice(email);
    const r1 = await t.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken: s.refreshToken } });
    expect(r1.statusCode).toBe(200);
    // The phone used the new token too, so both the old and the new one have moved on.
    const used = await t.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken: r1.json().refreshToken } });
    expect(used.statusCode).toBe(200);
    const next = used.json();

    // Replaying the first token after the grace window = theft signal.
    await t.db.refreshToken.updateMany({
      where: { revokedAt: { not: null }, device: { user: { email } } },
      data: { revokedAt: new Date(Date.now() - 5 * 60_000) },
    });
    const replay = await t.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken: s.refreshToken } });
    expect(replay.statusCode).toBe(401);

    // ...which kills the newer token and the access token too.
    const r2 = await t.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken: next.refreshToken } });
    expect(r2.statusCode).toBe(401);
    const cfg = await t.app.inject({ method: "GET", url: "/v1/device/config", headers: { authorization: `Bearer ${next.accessToken}` } });
    expect(cfg.statusCode).toBe(401);
  });

  it("a retry of a just-rotated token (lost response) gets a fresh pair, not a revoked device", async () => {
    const s = await t.loginDevice(uniqueEmail());
    const r1 = await t.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken: s.refreshToken } });
    expect(r1.statusCode).toBe(200);
    const retry = await t.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken: s.refreshToken } });
    expect(retry.statusCode).toBe(200);
    const r2 = await t.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken: retry.json().refreshToken } });
    expect(r2.statusCode).toBe(200);
  });

  it("a late retry of a rotated token whose replacement was never used (reply lost) keeps the rep signed in", async () => {
    const email = uniqueEmail();
    const s = await t.loginDevice(email);
    const lost = await t.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken: s.refreshToken } });
    expect(lost.statusCode).toBe(200); // the phone never saw this reply
    const longAgo = () =>
      t.db.refreshToken.updateMany({
        where: { revokedAt: { not: null }, device: { user: { email } } },
        data: { revokedAt: new Date(Date.now() - 60 * 60_000) },
      });
    await longAgo();
    const retry = await t.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken: s.refreshToken } });
    expect(retry.statusCode).toBe(200);
    // That reply can be lost as well: the same old token still works.
    await longAgo();
    const again = await t.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken: s.refreshToken } });
    expect(again.statusCode).toBe(200);
    const cfg = await t.app.inject({ method: "GET", url: "/v1/device/config", headers: { authorization: `Bearer ${again.json().accessToken}` } });
    expect(cfg.statusCode).toBe(200);
    // The token from the lost reply was retired: whoever presents it is not the phone, and the device is revoked.
    await longAgo();
    const stolen = await t.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken: lost.json().refreshToken } });
    expect(stolen.statusCode).toBe(401);
    const after = await t.app.inject({ method: "POST", url: "/v1/auth/refresh", payload: { refreshToken: again.json().refreshToken } });
    expect(after.statusCode).toBe(401);
  });

  it("revoking an unknown device is a 404", async () => {
    const admin = await t.loginDevice(uniqueEmail(), "ADMIN");
    const res = await t.app.inject({ method: "POST", url: `/api/devices/${randomUUID()}/revoke`, headers: admin.headers });
    expect(res.statusCode).toBe(404);
    const u = await t.app.inject({ method: "PATCH", url: `/api/users/${randomUUID()}`, headers: admin.headers, payload: { name: "x" } });
    expect(u.statusCode).toBe(404);
  });

  it("deactivating a user blocks the app immediately", async () => {
    const email = uniqueEmail();
    const s = await t.loginDevice(email);
    expect((await t.app.inject({ method: "GET", url: "/v1/device/config", headers: s.headers })).statusCode).toBe(200);
    await t.db.user.update({ where: { email }, data: { active: false } });
    expect((await t.app.inject({ method: "GET", url: "/v1/device/config", headers: s.headers })).statusCode).toBe(401);
  });
});

describe("dashboard session", () => {
  it("requires a session and enforces roles and origin", async () => {
    expect((await t.app.inject({ method: "GET", url: "/api/me" })).statusCode).toBe(401);

    const agent = uniqueEmail("agent");
    await t.db.user.create({ data: { email: agent } });
    const s = await t.sessionFor(agent);
    const me = await t.app.inject({ method: "GET", url: "/api/me", headers: { cookie: s.cookie } });
    expect(me.json().email).toBe(agent);
    expect((await t.app.inject({ method: "GET", url: "/api/users", headers: { cookie: s.cookie } })).statusCode).toBe(403);

    const admin = uniqueEmail("admin");
    await t.db.user.create({ data: { email: admin, role: "ADMIN" } });
    const a = await t.sessionFor(admin);
    const payload = { email: uniqueEmail("new"), role: "AGENT" };
    const noOrigin = await t.app.inject({ method: "POST", url: "/api/users", headers: { cookie: a.cookie }, payload });
    expect(noOrigin.statusCode).toBe(403);
    const ok = await t.app.inject({ method: "POST", url: "/api/users", headers: { cookie: a.cookie, origin: a.origin }, payload });
    expect(ok.statusCode).toBe(201);
  });
});

describe("app uses the dashboard API with its token", () => {
  it("scopes by role and needs no origin header", async () => {
    const agent = await t.loginDevice(uniqueEmail());
    const me = await t.app.inject({ method: "GET", url: "/api/me", headers: agent.headers });
    expect(me.statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/calls", headers: agent.headers })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/users", headers: agent.headers })).statusCode).toBe(403);
    const admin = await t.loginDevice(uniqueEmail(), "ADMIN");
    expect((await t.app.inject({ method: "GET", url: "/api/users", headers: admin.headers })).statusCode).toBe(200);
    const bad = { authorization: "Bearer nope" };
    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: bad })).statusCode).toBe(401);
  });
});

describe("desktop app sign-in handoff", () => {
  const verifier = "v".repeat(20) + randomUUID().replace(/-/g, "");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const codeFor = async (uid: string, ch = challenge) => t.tokens.seal({ typ: "desktop_code", uid, ch, jti: randomUUID() }, 120);
  const exchange = (code: string, v = verifier, headers: Record<string, string> = { "x-uic-desktop": "1" }) =>
    t.app.inject({ method: "GET", url: `/auth/desktop/exchange?code=${encodeURIComponent(code)}&verifier=${v}`, headers });

  it("refuses an exchange without the desktop header (login CSRF from another site)", async () => {
    const user = await t.db.user.create({ data: { email: uniqueEmail() } });
    const code = await codeFor(user.id);
    const res = await exchange(code, verifier, {});
    expect(res.headers.location).toBe("/?error=failed");
    expect(res.headers["set-cookie"]).toBeUndefined();
    // The refused attempt doesn't use up the code: the app can still redeem it.
    expect((await exchange(code)).headers.location).toBe("/");
  });

  it("sets a session cookie for the right verifier, once", async () => {
    const user = await t.db.user.create({ data: { email: uniqueEmail() } });
    const code = await codeFor(user.id);
    const res = await exchange(code);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/");
    expect(String(res.headers["set-cookie"])).toContain("uic_session=");
    const again = await exchange(code);
    expect(again.headers.location).toBe("/?error=expired");
    expect(again.headers["set-cookie"]).toBeUndefined();
  });

  it("rejects a wrong verifier", async () => {
    const user = await t.db.user.create({ data: { email: uniqueEmail() } });
    const res = await exchange(await codeFor(user.id), "w".repeat(43));
    expect(res.headers.location).toBe("/?error=failed");
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("rejects deactivated users and garbage codes", async () => {
    const user = await t.db.user.create({ data: { email: uniqueEmail(), active: false } });
    expect((await exchange(await codeFor(user.id))).headers.location).toBe("/?error=denied");
    expect((await exchange("x".repeat(40))).headers.location).toBe("/?error=expired");
  });

  it("a desktop code is not a session cookie, and a session is not a desktop code", async () => {
    const user = await t.db.user.create({ data: { email: uniqueEmail() } });
    const code = await codeFor(user.id);
    const res = await t.app.inject({ method: "GET", url: "/api/me", cookies: { uic_session: code } });
    expect(res.statusCode).toBe(401);
    const session = await t.tokens.seal({ typ: "session", uid: user.id, ch: challenge, jti: randomUUID() }, 120);
    expect((await exchange(session)).headers.location).toBe("/?error=failed");
  });
});
