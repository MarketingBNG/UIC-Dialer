import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const mk = (role: "ADMIN" | "MANAGER" | "AGENT") => t.db.user.create({ data: { email: uniqueEmail("pa"), role } });
const get = async (email: string, url: string) => (await t.app.inject({ method: "GET", url, headers: await t.sessionFor(email) })).statusCode;

describe("page access", () => {
  it("defaults follow the role; admins turn pages off for anyone and view pages on for reps / managers", async () => {
    const admin = await mk("ADMIN");
    const admin2 = await mk("ADMIN");
    const mgr = await mk("MANAGER");
    const rep = await mk("AGENT");
    const a = await t.sessionFor(admin.email);
    const set = (id: string, granted: string[], revoked: string[], h = a) =>
      t.app.inject({ method: "PUT", url: `/api/users/${id}/pages`, headers: h, payload: { granted, revoked } });

    // Defaults: today's behaviour.
    const me = (await t.app.inject({ method: "GET", url: "/api/me", headers: await t.sessionFor(rep.email) })).json();
    expect(me.pages).toEqual(["today", "contacts", "calls", "lists", "performance"]);
    expect(await get(rep.email, "/api/team/stats")).toBe(403);
    expect(await get(mgr.email, "/api/team/stats")).toBe(200);
    expect(await get(mgr.email, "/api/performance/reps")).toBe(200);
    expect(await get(rep.email, "/api/calls")).toBe(200);

    // Only admins change access.
    expect((await set(rep.id, ["team"], [], await t.sessionFor(mgr.email))).statusCode).toBe(403);

    // Grant view pages; Settings and Performance can't be granted to a rep (ignored).
    const g = await set(rep.id, ["team", "settings", "performance"], ["calls"]);
    expect(g.statusCode, g.body).toBe(200);
    expect(g.json().pages).toEqual(["today", "contacts", "lists", "team", "performance"]);
    expect(await get(rep.email, "/api/team/stats")).toBe(200);
    // Performance: a rep sees only their own stats.
    expect(await get(rep.email, "/api/performance/reps")).toBe(200);
    expect(await get(rep.email, "/api/settings/ai")).toBe(403);
    expect(await get(rep.email, "/api/calls")).toBe(403);
    // A granted rep still can't change the Performance limits.
    const put = await t.app.inject({ method: "PUT", url: "/api/performance/settings", headers: await t.sessionFor(rep.email), payload: { leadUntouchedMin: 10, replyLateHours: 4 } });
    expect(put.statusCode).toBe(403);

    // Turn pages off for another admin.
    expect((await set(admin2.id, [], ["spending", "audit"])).statusCode).toBe(200);
    expect(await get(admin2.email, "/api/spend?month=2026-12")).toBe(403);
    expect(await get(admin2.email, "/api/audit")).toBe(403);
    expect(await get(admin.email, "/api/spend?month=2026-12")).toBe(200);

    // Lockout guards.
    expect((await set(admin.id, [], ["users"])).statusCode).toBe(400);
    const r2 = await set(admin2.id, [], ["users"]);
    expect(r2.statusCode, r2.body).toBe(200);
    // Every other admin in the shared test DB may have it too; this one alone must not lose it if it's the last.
    const audit = await t.db.auditLog.findFirst({ where: { action: "USER_CHANGE" }, orderBy: { createdAt: "desc" } });
    expect(JSON.stringify(audit?.detail)).toContain("pages");

    // Back to defaults.
    expect((await set(rep.id, [], [])).json().pages).toEqual(["today", "contacts", "calls", "lists", "performance"]);
  });
});
