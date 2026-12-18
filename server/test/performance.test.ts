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
});
