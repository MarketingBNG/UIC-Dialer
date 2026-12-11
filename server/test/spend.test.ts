import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

// Spending: what UIC spent in a UTC month, for Sales OS's combined view and the admin Spending page.
let t: Awaited<ReturnType<typeof setupTestApp>>;
let adminEmail: string;
let userId: string;
const MONTH = "2031-03"; // a month no other test writes to

beforeAll(async () => {
  t = await setupTestApp();
  adminEmail = uniqueEmail("spend");
  userId = (await t.db.user.create({ data: { email: adminEmail, role: "ADMIN" } })).id;
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

async function call() {
  return t.db.call.create({ data: { id: randomUUID(), userId, startedAt: new Date(), originalSha256: sha256(randomBytes(8)), status: "TRANSCRIBED" } });
}

describe("spend", () => {
  it("reports Claude cost per feature and Fireflies minutes for the UTC month, to Sales OS with its token", async () => {
    const c = await call();
    const inMonth = new Date(Date.UTC(2031, 2, 1, 0, 30)); // 1 Mar 00:30 UTC
    const before = new Date(Date.UTC(2031, 1, 28, 23, 30)); // 28 Feb 23:30 UTC = 1 Mar in IST: not March in UTC
    await t.db.job.createMany({
      data: [
        { callId: c.id, kind: "translate", status: "DONE", costUsd: 0.01, costAt: inMonth },
        { callId: c.id, kind: "translate", status: "FAILED", costUsd: 0.005, costAt: inMonth },
        { callId: c.id, kind: "summarize", status: "DONE", costUsd: 0.003, costAt: inMonth },
        { callId: c.id, kind: "brief", status: "DONE", costUsd: 0.006, costAt: inMonth },
        { callId: c.id, kind: "score", status: "DONE", costUsd: 0.9, costAt: before },
      ],
    });
    await t.db.firefliesReservation.createMany({
      data: [
        { callId: c.id, month: MONTH, minutes: 3, actualMinutes: 2, live: true, status: "COMMITTED" },
        { callId: c.id, month: MONTH, minutes: 4, live: false, status: "RESERVED" },
        { callId: c.id, month: MONTH, minutes: 9, live: false, status: "RELEASED" },
      ],
    });

    // No token, a wrong token: refused.
    expect((await t.app.inject({ method: "GET", url: `/api/integrations/sales-os/spend?month=${MONTH}` })).statusCode).toBe(401);
    const { token } = (await t.app.inject({ method: "POST", url: "/api/settings/salesos/webhook-token", headers: await t.sessionFor(adminEmail) })).json();
    const bad = await t.app.inject({ method: "GET", url: `/api/integrations/sales-os/spend?month=${MONTH}`, headers: { authorization: "Bearer nope" } });
    expect(bad.statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: "/api/integrations/sales-os/spend?month=2031-3", headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(400);

    const r = await t.app.inject({ method: "GET", url: `/api/integrations/sales-os/spend?month=${MONTH}`, headers: { authorization: `Bearer ${token}` } });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ app: "uic", month: MONTH });
    expect(typeof body.updatedAt).toBe("string");
    expect(body.lines).toEqual([
      { vendor: "anthropic", feature: "translation", kind: "usage", units: 2, unit: "calls", usd: 0.015, estimated: true },
      { vendor: "anthropic", feature: "summary", kind: "usage", units: 1, unit: "calls", usd: 0.003, estimated: true },
      { vendor: "anthropic", feature: "next_call_plan", kind: "usage", units: 1, unit: "plans", usd: 0.006, estimated: true },
      { vendor: "fireflies", feature: "transcription", kind: "plan", units: 6, unit: "minutes", usd: null, estimated: false },
    ]);

    // The admin page: same lines, a total, and the plan size. Not for reps.
    const page = await t.app.inject({ method: "GET", url: `/api/spend?month=${MONTH}`, headers: await t.sessionFor(adminEmail) });
    expect(page.json()).toMatchObject({ month: MONTH, totalUsd: 0.024 });
    expect(page.json().firefliesBudgetMinutes).toEqual(expect.any(Number));
    // Where it went: new vs older calls (Claude and Fireflies minutes), by rep, and paid for no result.
    expect(page.json().byCallType).toEqual({ new: { usd: 0.024, calls: 1, minutes: 2 }, old: { usd: 0, calls: 0, minutes: 4 } });
    expect(page.json().byRep).toEqual([{ userId, name: adminEmail, usd: 0.024, calls: 1 }]);
    expect(page.json().wasted).toEqual({ usd: 0.005, jobs: 1 });
    const rep = uniqueEmail("spendrep");
    await t.db.user.create({ data: { email: rep } });
    expect((await t.app.inject({ method: "GET", url: `/api/spend?month=${MONTH}`, headers: await t.sessionFor(rep) })).statusCode).toBe(403);

    // An empty month answers with no lines.
    const empty = await t.app.inject({ method: "GET", url: "/api/integrations/sales-os/spend?month=2030-01", headers: { authorization: `Bearer ${token}` } });
    expect(empty.json()).toMatchObject({ month: "2030-01", lines: [] });
  });
});
