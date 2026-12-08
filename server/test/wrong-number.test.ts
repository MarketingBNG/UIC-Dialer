import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { repairWrongNumberFiles } from "../src/calls/misattached.js";
import { recordCallLog, registerCall, trustFileName } from "../src/calls/service.js";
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
/** Samsung file name for a call to num answered at `at` (names carry IST time). */
const fileName = (num: string, at: Date) => {
  const d = new Date(at.getTime() + 5.5 * 3600_000).toISOString();
  return `Call ${num}_${d.slice(2, 4)}${d.slice(5, 7)}${d.slice(8, 10)}_${d.slice(11, 13)}${d.slice(14, 16)}${d.slice(17, 19)}.m4a`;
};
/** Prod 8 Dec 16:32: dialled A (rang 22 s, talked 13 s), then B nobody answered, 49 s after the first dial. */
const scene = () => {
  const a = mobile();
  const b = mobile();
  const t0 = new Date(Math.floor((Date.now() - 2 * 3600_000) / 1000) * 1000);
  return { a, b, t0, tB: new Date(t0.getTime() + 49_000), name: fileName(a, new Date(t0.getTime() + 22_000)) };
};

describe("A recording's file name decides whose call it is", () => {
  it("trustFileName keeps matching numbers and replaces a different one", () => {
    const at = new Date("2026-12-08T11:02:54Z");
    const same = { originalName: "Call 9425012401_261208_163227.m4a", phoneRaw: "+919425012401", phoneE164: "+919425012401", contactName: null, startedAt: at, durationS: 13 };
    expect(trustFileName(same, "IN")).toBe(false);
    const other = { ...same, phoneRaw: "8128669330", phoneE164: "+918128669330", contactName: "Someone", durationS: 0 };
    expect(trustFileName(other, "IN")).toBe(true);
    expect(other).toMatchObject({ phoneE164: "+919425012401", contactName: null, durationS: null });
    expect(other.startedAt).toEqual(new Date("2026-12-08T11:02:27Z"));
    // Name-only files can't disagree on the number.
    const named = { ...other, originalName: "Call Mehul Patel_261208_163227.m4a", phoneE164: "+918128669330" };
    expect(trustFileName(named, "IN")).toBe(false);
  });

  it("an old app sending the next dialled call's number still lands the recording on its own call", async () => {
    const userId = (await t.db.user.create({ data: { email: uniqueEmail("wn-reg") } })).id;
    const s = scene();
    const [real, next] = await recordCallLog(deps(), userId, null, [
      { phoneNumber: s.a, type: "OUTGOING", startedAt: s.t0.toISOString(), durationS: 13 },
      { phoneNumber: s.b, type: "OUTGOING", startedAt: s.tB.toISOString(), durationS: 0 },
    ]);
    const rec = await registerCall(deps(), userId, null, "LIVE", {
      phoneNumber: s.b, direction: "OUTGOING", startedAt: s.tB.toISOString(), durationS: 0, originalName: s.name, originalSha256: sha(),
    } as never);
    expect(rec.callId).toBe(real!.callId);
    expect(await t.db.call.findUniqueOrThrow({ where: { id: real!.callId } })).toMatchObject({ status: "PENDING_UPLOAD", durationS: 13, originalName: s.name });
    expect(await t.db.call.findUniqueOrThrow({ where: { id: next!.callId } })).toMatchObject({ status: "NO_RECORDING", originalName: null });
  });
});

describe("Wrong-number recording repair", () => {
  const mk = (userId: string, data: object) => t.db.call.create({ data: { userId, originalSha256: sha(), ...data } as never });

  it("moves the recording to its own call, gives the other call back its 'No recording' row and clears Zoho", async () => {
    const userId = (await t.db.user.create({ data: { email: uniqueEmail("wn-fix") } })).id;
    const s = scene();
    const keyA = `${s.t0.getTime()}:${s.a}`;
    const keyB = `${s.tB.getTime()}:${s.b}`;
    const n = await mk(userId, { startedAt: s.t0, durationS: 13, status: "NO_RECORDING", callLogKey: keyA, logType: "OUTGOING", phoneRaw: s.a, phoneE164: `+91${s.a}`, direction: "OUTGOING" });
    const w = await mk(userId, {
      startedAt: s.tB, durationS: 0, status: "TRANSCRIBED", callLogKey: keyB, logType: "OUTGOING", phoneRaw: s.b, phoneE164: `+91${s.b}`, direction: "OUTGOING",
      filePath: `${userId}/x.m4a`, originalName: s.name, crmStatus: "SYNCED", crmCallId: `zc-${randomUUID()}`, crmNoteId: `zn-${randomUUID()}`,
    });
    const deleted: string[] = [];
    const zoho = { request: async (_m: string, path: string) => { deleted.push(path); return { data: [{ status: "success" }] }; } };
    const r = await repairWrongNumberFiles(t.db, { region: "IN", zoho: zoho as never });
    expect(r).toMatchObject({ found: 1, fixed: 1, zohoCallsDeleted: 1, zohoNotesDeleted: 1 });
    expect(deleted).toEqual([`Calls/${w.crmCallId}`, `Notes/${w.crmNoteId}`]);
    expect(await t.db.call.findUnique({ where: { id: n.id } })).toBeNull();
    const fixed = await t.db.call.findUniqueOrThrow({ where: { id: w.id } });
    expect(fixed).toMatchObject({ callLogKey: keyA, phoneRaw: s.a, durationS: 13, status: "TRANSCRIBED", crmCallId: null, crmNoteId: null });
    expect(fixed.startedAt).toEqual(s.t0);
    expect(fixed.crmQueuedAt).not.toBeNull();
    const back = await t.db.call.findFirstOrThrow({ where: { userId, callLogKey: keyB } });
    expect(back).toMatchObject({ status: "NO_RECORDING", phoneRaw: s.b, durationS: 0, filePath: null });
    expect(back.startedAt).toEqual(s.tB);
    expect((await repairWrongNumberFiles(t.db, { region: "IN", zoho: zoho as never })).found).toBe(0);
  });

  it("leaves it alone when two calls to that number fit, or when Zoho is needed but missing", async () => {
    const userId = (await t.db.user.create({ data: { email: uniqueEmail("wn-skip") } })).id;
    const s = scene();
    await mk(userId, { startedAt: s.t0, durationS: 13, status: "NO_RECORDING", callLogKey: `${s.t0.getTime()}:${s.a}`, logType: "OUTGOING", phoneRaw: s.a, direction: "OUTGOING" });
    await mk(userId, { startedAt: new Date(s.t0.getTime() + 5000), durationS: 40, status: "NO_RECORDING", callLogKey: `x-${randomUUID()}`, logType: "OUTGOING", phoneRaw: s.a, direction: "OUTGOING" });
    const w = await mk(userId, { startedAt: s.tB, durationS: 0, status: "UPLOADED", callLogKey: `${s.tB.getTime()}:${s.b}`, logType: "OUTGOING", phoneRaw: s.b, direction: "OUTGOING", filePath: `${userId}/y.m4a`, originalName: s.name });
    const r = await repairWrongNumberFiles(t.db, { region: "IN" });
    expect(r.skipped.ambiguous).toBeGreaterThanOrEqual(1);
    expect(await t.db.call.findUniqueOrThrow({ where: { id: w.id } })).toMatchObject({ phoneRaw: s.b, filePath: `${userId}/y.m4a` });

    const user2 = (await t.db.user.create({ data: { email: uniqueEmail("wn-zoho") } })).id;
    const s2 = scene();
    await mk(user2, { startedAt: s2.t0, durationS: 13, status: "NO_RECORDING", callLogKey: `${s2.t0.getTime()}:${s2.a}`, logType: "OUTGOING", phoneRaw: s2.a, direction: "OUTGOING" });
    const w2 = await mk(user2, { startedAt: s2.tB, durationS: 0, status: "UPLOADED", callLogKey: `${s2.tB.getTime()}:${s2.b}`, logType: "OUTGOING", phoneRaw: s2.b, direction: "OUTGOING", filePath: `${user2}/z.m4a`, originalName: s2.name, crmCallId: `zc-${randomUUID()}` });
    const r2 = await repairWrongNumberFiles(t.db, { region: "IN" });
    expect(r2.skipped.needs_zoho).toBeGreaterThanOrEqual(1);
    expect(await t.db.call.findUniqueOrThrow({ where: { id: w2.id } })).toMatchObject({ phoneRaw: s2.b });
  });
});
