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

const mk = (role: "ADMIN" | "MANAGER" | "AGENT", extra: { team?: string; superAdmin?: boolean } = {}) =>
  t.db.user.create({ data: { email: uniqueEmail("sa"), role, team: extra.team ?? null, superAdmin: extra.superAdmin ?? false } });
const repIds = async (h: Record<string, string>) =>
  (await t.app.inject({ method: "GET", url: "/api/performance/reps", headers: h })).json().items.map((u: { id: string }) => u.id) as string[];

describe("super admin and department admins", () => {
  it("Performance: super admin sees admins too; an admin in a team sees only that team; one with no team sees every rep", async () => {
    const team = `SA-${Date.now()}`;
    const sup = await mk("ADMIN", { superAdmin: true });
    const deptAdmin = await mk("ADMIN", { team });
    const freeAdmin = await mk("ADMIN");
    const inTeam = await mk("AGENT", { team });
    const mgrInTeam = await mk("MANAGER", { team });
    const outside = await mk("AGENT", { team: `${team}-other` });

    const s = await repIds(await t.sessionFor(sup.email));
    expect(s).toEqual(expect.arrayContaining([deptAdmin.id, freeAdmin.id, inTeam.id, mgrInTeam.id, outside.id]));
    expect(s).not.toContain(sup.id);

    const d = await repIds(await t.sessionFor(deptAdmin.email));
    expect(d).toEqual(expect.arrayContaining([inTeam.id, mgrInTeam.id]));
    expect(d).not.toContain(outside.id);
    expect(d).not.toContain(freeAdmin.id);
    const dh = await t.sessionFor(deptAdmin.email);
    expect((await t.app.inject({ method: "GET", url: `/api/performance/${outside.id}/summary`, headers: dh })).statusCode).toBe(403);

    const f = await repIds(await t.sessionFor(freeAdmin.email));
    expect(f).toEqual(expect.arrayContaining([inTeam.id, outside.id]));
    expect(f).not.toContain(deptAdmin.id);
    expect(f).not.toContain(sup.id);
  });

  it("only a super admin grants super admin or changes one; plain admins can't edit, block or change pages of one", async () => {
    const sup = await mk("ADMIN", { superAdmin: true });
    const admin = await mk("ADMIN");
    const other = await mk("ADMIN");
    const ah = await t.sessionFor(admin.email);
    const sh = await t.sessionFor(sup.email);
    const patch = (h: Record<string, string>, id: string, payload: object) => t.app.inject({ method: "PATCH", url: `/api/users/${id}`, headers: h, payload });

    expect((await patch(ah, other.id, { superAdmin: true })).statusCode).toBe(403);
    expect((await patch(ah, sup.id, { name: "x" })).statusCode).toBe(403);
    expect((await patch(ah, sup.id, { active: false })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "PUT", url: `/api/users/${sup.id}/pages`, headers: ah, payload: { granted: [], revoked: ["calls"] } })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/api/blocked-emails", headers: ah, payload: { email: sup.email } })).statusCode).toBe(403);
    expect((await t.db.user.findUniqueOrThrow({ where: { id: sup.id } })).active).toBe(true);

    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: sh })).json().superAdmin).toBe(true);
    expect((await patch(sh, sup.id, { superAdmin: false })).statusCode).toBe(400);
    const agent = await mk("AGENT");
    expect((await patch(sh, agent.id, { superAdmin: true })).statusCode).toBe(400);
    expect((await patch(sh, other.id, { superAdmin: true })).statusCode).toBe(200);
    expect((await t.db.user.findUniqueOrThrow({ where: { id: other.id } })).superAdmin).toBe(true);
    // Made a manager: no longer a super admin.
    await patch(sh, other.id, { role: "MANAGER" });
    expect((await t.db.user.findUniqueOrThrow({ where: { id: other.id } })).superAdmin).toBe(false);
  });
  it("plain admins can't sign a super admin out (dashboard sign-ins, phones) or change their SIM numbers", async () => {
    const sup = await mk("ADMIN", { superAdmin: true });
    const admin = await mk("ADMIN");
    const ah = await t.sessionFor(admin.email);
    const ws = await t.db.webSession.create({ data: { userId: sup.id, kind: "browser" } });
    expect((await t.app.inject({ method: "POST", url: `/api/web-sessions/${ws.id}/revoke`, headers: ah })).statusCode).toBe(403);
    expect((await t.db.webSession.findUniqueOrThrow({ where: { id: ws.id } })).revokedAt).toBeNull();
    const dev = await t.db.device.create({ data: { userId: sup.id, installId: `inst-${Date.now()}` } });
    expect((await t.app.inject({ method: "POST", url: `/api/devices/${dev.id}/revoke`, headers: ah })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "PUT", url: `/api/devices/${dev.id}/sims`, headers: ah, payload: { simKey: "a", number: null } })).statusCode).toBe(403);
    // Another super admin may.
    const sh = await t.sessionFor((await mk("ADMIN", { superAdmin: true })).email);
    expect((await t.app.inject({ method: "POST", url: `/api/web-sessions/${ws.id}/revoke`, headers: sh })).statusCode).toBe(204);
  });
});
