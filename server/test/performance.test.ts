import { randomUUID } from "node:crypto";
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

const mk = (role: "ADMIN" | "MANAGER" | "AGENT", name?: string) => t.db.user.create({ data: { email: uniqueEmail("perf"), role, name: name ?? null } });

describe("performance page access", () => {
  it("only users given reps get in, and only to those reps; other admins don't", async () => {
    const admin = await mk("ADMIN");
    const viewer = await mk("MANAGER", "Amit");
    const r1 = await mk("AGENT", "Narpat");
    const r2 = await mk("AGENT", "Devesh");
    const other = await mk("AGENT", "Other");
    const a = await t.sessionFor(admin.email);
    const v = await t.sessionFor(viewer.email);

    // Nobody is a viewer yet: even an admin gets 403.
    expect((await t.app.inject({ method: "GET", url: "/api/performance/reps", headers: a })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: v })).json().perfViewer).toBe(false);

    // Only an admin can give access.
    const put = (h: Record<string, string>, ids: string[]) =>
      t.app.inject({ method: "PUT", url: `/api/users/${viewer.id}/performance-view`, headers: h, payload: { userIds: ids } });
    expect((await put(v, [r1.id])).statusCode).toBe(403);
    expect((await put(a, [r1.id, "00000000-0000-7000-8000-000000000000"])).statusCode).toBe(400);
    const ok = await put(a, [r1.id, r2.id, r1.id]);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().perfViewIds.sort()).toEqual([r1.id, r2.id].sort());

    const v2 = await t.sessionFor(viewer.email);
    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: v2 })).json().perfViewer).toBe(true);
    const reps = await t.app.inject({ method: "GET", url: "/api/performance/reps", headers: v2 });
    expect(reps.statusCode).toBe(200);
    expect(reps.json().items.map((u: { id: string }) => u.id).sort()).toEqual([r1.id, r2.id].sort());
    expect(reps.json().items.map((u: { id: string }) => u.id)).not.toContain(other.id);
    // The admin who granted it still has no access themselves.
    expect((await t.app.inject({ method: "GET", url: "/api/performance/reps", headers: a })).statusCode).toBe(403);

    // Taking it away closes the page.
    expect((await put(a, [])).statusCode).toBe(200);
    const v3 = await t.sessionFor(viewer.email);
    expect((await t.app.inject({ method: "GET", url: "/api/performance/reps", headers: v3 })).statusCode).toBe(403);
  });

  it("summary: calls and outcomes per India day (a 00:15 call lands on its own day); other reps are 403", async () => {
    const viewer = await mk("MANAGER");
    const rep = await t.loginDevice(uniqueEmail("perfrep"));
    const outsider = await mk("AGENT");
    await t.db.user.update({ where: { id: viewer.id }, data: { perfViewIds: [rep.user.id] } });
    const v = await t.sessionFor(viewer.email);
    const post = (at: string, outcome: string) =>
      t.app.inject({
        method: "POST", url: "/v1/activities", headers: rep.headers,
        payload: { clientId: randomUUID(), type: "CALL", phone: `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`, occurredAt: at, outcome, durationS: outcome === "NO_ANSWER" ? 0 : 60 },
      });
    expect((await post("2026-12-10T18:45:00.000Z", "INTERESTED")).statusCode).toBe(200); // 11 Dec 00:15 IST
    expect((await post("2026-12-10T18:20:00.000Z", "NO_ANSWER")).statusCode).toBe(200); // 10 Dec 23:50 IST
    const res = await t.app.inject({ method: "GET", url: `/api/performance/${rep.user.id}/summary?from=2026-12-10&to=2026-12-11`, headers: v });
    expect(res.statusCode, res.body).toBe(200);
    const b = res.json();
    expect(b.days.map((d: { day: string }) => d.day)).toEqual(["2026-12-10", "2026-12-11"]);
    expect(b.days[0]).toMatchObject({ calls: 1, connected: 0, outcomes: { "No answer": 1 } });
    expect(b.days[1]).toMatchObject({ calls: 1, connected: 1, outcomes: { Interested: 1 } });
    expect(b.totals).toMatchObject({ calls: 2, connected: 1, talkTimeS: 60, outcomes: { Interested: 1, "No answer": 1 } });
    expect((await t.app.inject({ method: "GET", url: `/api/performance/${outsider.id}/summary`, headers: v })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: `/api/performance/${rep.user.id}/summary?from=2026-12-12&to=2026-12-10`, headers: v })).statusCode).toBe(400);
  });
});
