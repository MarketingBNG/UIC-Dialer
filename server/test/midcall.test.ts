import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nightlyDedupe, repairStrayRecordings } from "../src/calls/dedupe.js";
import { recordCallLog, registerCall } from "../src/calls/service.js";
import type { Deps } from "../src/context.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const deps = () => ({ db: t.db, config: t.config }) as unknown as Deps;
const sha = () => createHash("sha256").update(randomUUID()).digest("hex");
const mobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;

describe("Recording picked up mid-call", () => {
  it("the call-log entry takes the early recording row, and the finished file (new hash) lands on the same row", async () => {
    const userId = (await t.db.user.create({ data: { email: uniqueEmail("midcall") } })).id;
    const num = mobile();
    const logStart = new Date(Date.now() - 3600_000);
    const fileStart = new Date(logStart.getTime() + 10_000);
    const name = `Call ${num}_261208_122148.m4a`;
    // 1. Registered while the call was still going: no call-log data, start from the file name.
    const early = await registerCall(deps(), userId, null, "LIVE", { phoneNumber: num, direction: "UNKNOWN", startedAt: fileStart.toISOString(), originalName: name, originalSha256: sha() } as never);
    // 2. The call-log entry, 10 s earlier than the file's time.
    const [log] = await recordCallLog(deps(), userId, null, [{ phoneNumber: num, type: "OUTGOING", startedAt: logStart.toISOString(), durationS: 969 }]);
    expect(log!.callId).toBe(early.callId);
    expect(log!.created).toBe(false);
    // 3. The finished file: same name, new hash.
    const done = sha();
    const late = await registerCall(deps(), userId, null, "LIVE", { phoneNumber: num, direction: "UNKNOWN", startedAt: fileStart.toISOString(), originalName: name, originalSha256: done } as never);
    expect(late.callId).toBe(early.callId);
    const rows = await t.db.call.findMany({ where: { userId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ originalSha256: done, direction: "OUTGOING", durationS: 969, logType: "OUTGOING", status: "PENDING_UPLOAD" });
    expect(rows[0]!.startedAt).toEqual(logStart);
  });

  it("a short not-connected call-log entry does not take a recording", async () => {
    const userId = (await t.db.user.create({ data: { email: uniqueEmail("midcall0") } })).id;
    const num = mobile();
    const at = new Date(Date.now() - 3600_000);
    const rec = await registerCall(deps(), userId, null, "LIVE", { phoneNumber: num, direction: "UNKNOWN", startedAt: new Date(at.getTime() + 5000).toISOString(), originalName: `Call ${num}_261208_100000.m4a`, originalSha256: sha() } as never);
    const [log] = await recordCallLog(deps(), userId, null, [{ phoneNumber: num, type: "OUTGOING", startedAt: at.toISOString(), durationS: 0 }]);
    expect(log!.callId).not.toBe(rec.callId);
  });
});

describe("Stray recording repair", () => {
  it("moves an uploaded stray recording onto its call-log row and removes empty copies of the file", async () => {
    const userId = (await t.db.user.create({ data: { email: uniqueEmail("stray") } })).id;
    const num = mobile();
    const n0 = new Date(Date.now() - 5 * 3600_000);
    const fileAt = new Date(n0.getTime() + 10_000);
    const name = `Call ${num}_261208_122148.m4a`;
    const mk = (data: object) => t.db.call.create({ data: { userId, originalSha256: sha(), ...data } as never });
    const n = await mk({ startedAt: n0, durationS: 300, status: "NO_RECORDING", callLogKey: `k-${randomUUID()}`, logType: "OUTGOING", phoneRaw: num, direction: "OUTGOING" });
    const stale = await mk({ startedAt: fileAt, status: "PENDING_UPLOAD", callLogKey: `k-${randomUUID()}`, phoneRaw: num, originalName: name, createdAt: new Date(Date.now() - 4 * 3600_000) });
    const b = await mk({ startedAt: fileAt, status: "UPLOADED", filePath: `${userId}/x.m4a`, phoneRaw: num, originalName: name });
    const r = await repairStrayRecordings(t.db);
    expect(r.fixed).toBeGreaterThanOrEqual(1);
    expect(await t.db.call.findUnique({ where: { id: n.id } })).toBeNull();
    expect(await t.db.call.findUnique({ where: { id: stale.id } })).toBeNull();
    const fixed = await t.db.call.findUniqueOrThrow({ where: { id: b.id } });
    expect(fixed).toMatchObject({ callLogKey: n.callLogKey, durationS: 300, direction: "OUTGOING", logType: "OUTGOING", status: "UPLOADED" });
    expect((await repairStrayRecordings(t.db)).fixed).toBe(0);
  });
});

describe("Recording repairs run by themselves", () => {
  it("run every few minutes (any time of day) and wait out the interval between runs", async () => {
    const userId = (await t.db.user.create({ data: { email: uniqueEmail("auto") } })).id;
    const num = mobile();
    const n0 = new Date(Date.now() - 3600_000);
    const mk = (data: object) => t.db.call.create({ data: { userId, originalSha256: sha(), ...data } as never });
    const n = await mk({ startedAt: n0, durationS: 120, status: "NO_RECORDING", callLogKey: `k-${randomUUID()}`, logType: "OUTGOING", phoneRaw: num, direction: "OUTGOING" });
    await mk({ startedAt: new Date(n0.getTime() + 8000), status: "UPLOADED", filePath: `${userId}/y.m4a`, phoneRaw: num, originalName: `Call ${num}_261208_090008.m4a` });
    // 01:00 IST: the nightly gate would be shut; the interval run still goes.
    const at = new Date(Date.UTC(2026, 11, 8, 19, 30));
    const opts = { enabled: false, everyMin: 15, region: "IN", zoho: null as never };
    expect(await nightlyDedupe(t.db, () => {}, at, opts)).not.toBeNull();
    expect(await t.db.call.findUnique({ where: { id: n.id } })).toBeNull();
    expect(await nightlyDedupe(t.db, () => {}, new Date(at.getTime() + 5 * 60_000), opts)).toBeNull();
    expect(await nightlyDedupe(t.db, () => {}, new Date(at.getTime() + 16 * 60_000), opts)).not.toBeNull();
  });
});
