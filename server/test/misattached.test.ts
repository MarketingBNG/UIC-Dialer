import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nightlyDedupe } from "../src/calls/dedupe.js";
import { chooseFix, parseCallName, repairMisattached, type ZohoDeleter } from "../src/calls/misattached.js";
import { ZohoError } from "../src/crm/zoho.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
const IST = 5.5 * 3600_000;

beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

/** "Name(number)_YYYYMMDDHHMMSS.mp3" for a UTC instant (file names are IST). */
const fileName = (label: string, num: string, at: Date) =>
  `${label}(${num})_${new Date(at.getTime() + IST).toISOString().slice(0, 19).replace(/\D/g, "")}.mp3`;

class FakeZoho implements ZohoDeleter {
  deleted: string[] = [];
  fail = false;
  async request<T>(method: string, path: string): Promise<T | null> {
    if (this.fail) throw new ZohoError(500, "down");
    this.deleted.push(`${method} ${path}`);
    return { data: [{ status: "success", code: "SUCCESS" }] } as T;
  }
}

const run = (zoho?: ZohoDeleter) => repairMisattached(t.db, { region: "IN", zoho });

async function user() {
  return (await t.db.user.create({ data: { email: uniqueEmail("misatt") } })).id;
}
const mk = (userId: string, data: object) => t.db.call.create({ data: { userId, originalSha256: randomUUID(), ...data } as never });

/**
 * k: call-log row for 9251026409 at `start` with its own (correct) recording.
 * r: stray recording of another call (other number, 90 s earlier) that copied k's number/time/duration.
 */
async function scenario(o: { rNum?: string; rAt?: number; rCrm?: object; kName?: (start: Date) => string } = {}) {
  const userId = await user();
  const start = new Date(Date.UTC(2026, 0, 31, 9, 50, 0));
  const k = await mk(userId, {
    startedAt: start, durationS: 126, status: "TRANSCRIBED", callLogKey: `k-${randomUUID()}`, phoneRaw: "+919251026409",
    phoneE164: "+919251026409", direction: "OUTGOING", filePath: "k.mp3", source: "BACKLOG",
    originalName: o.kName ? o.kName(start) : fileName("UIC Nilesh Sangh", "00919251026409", new Date(start.getTime() + 14_000)),
  });
  const rAt = new Date(start.getTime() + (o.rAt ?? -90_000));
  const r = await mk(userId, {
    startedAt: start, durationS: 126, status: "TRANSCRIBED", phoneRaw: "+919251026409", phoneE164: "+919251026409",
    filePath: "r.mp3", source: "BACKLOG", originalName: fileName("", o.rNum ?? "7395984590", rAt), ...(o.rCrm ?? {}),
  });
  return { userId, start, k, r, rAt };
}

/** Pair whose stray recording r has a Samsung name-only file `label_YYMMDD_HHMMSS.m4a` at start + offset. */
async function pairWithName(userId: string, label: string, offset: number) {
  const start = new Date(Date.UTC(2026, 8, 5, 9, 0, 0));
  await mk(userId, {
    startedAt: start, durationS: 126, status: "TRANSCRIBED", callLogKey: `k-${randomUUID()}`, phoneE164: "+919251026409",
    filePath: "k.mp3", originalName: fileName("UIC Nilesh Sangh", "00919251026409", new Date(start.getTime() + 14_000)),
  });
  const ist = new Date(start.getTime() + offset + IST).toISOString();
  const stamp = `${ist.slice(2, 4)}${ist.slice(5, 7)}${ist.slice(8, 10)}_${ist.slice(11, 13)}${ist.slice(14, 16)}${ist.slice(17, 19)}`;
  const r = await mk(userId, {
    startedAt: start, durationS: 126, status: "TRANSCRIBED", phoneE164: "+919251026409", filePath: "r.m4a", source: "BACKLOG",
    originalName: `${label}_${stamp}.m4a`,
  });
  return { r, start };
}

describe("file name parsing", () => {
  it("reads number, name and IST time from the real shapes", () => {
    const a = parseCallName("UIC Nilesh Sangh(00919251026409)_20260131152111.mp3", "IN")!;
    expect(a.e164).toBe("+919251026409");
    expect(a.contactName).toBe("UIC Nilesh Sangh");
    expect(a.at.toISOString()).toBe("2026-01-31T09:51:11.000Z");
    const b = parseCallName("7395984590(7395984590)_20260130144751.mp3", "IN")!;
    expect(b.e164).toBe("+917395984590");
    expect(b.contactName).toBeNull();
    expect(parseCallName("UIC Uma Patwari (00919903000818)_20251128141911.mp3", "IN")?.e164).toBe("+919903000818");
    const c = parseCallName("Call +918658050611_260930_111641.m4a", "IN")!;
    expect(c.e164).toBe("+918658050611");
    expect(c.at.toISOString()).toBe("2026-09-30T05:46:41.000Z");
    expect(parseCallName("Call 8122734271_261026_175408.m4a", "IN")?.e164).toBe("+918122734271");
    const d = parseCallName("Call Mahendra Kumar Bookan_260905_104551.m4a", "IN")!;
    expect(d.e164).toBeNull();
    expect(d.contactName).toBe("Mahendra Kumar Bookan");
    const e = parseCallName("Call recording Ravi Kumar_260905_104551.m4a", "IN")!;
    expect([e.e164, e.contactName, e.at.toISOString()]).toEqual([null, "Ravi Kumar", "2026-09-05T05:15:51.000Z"]);
    expect(parseCallName("Ravi.Kumar.Jain_260905_104551.m4a", "IN")?.contactName).toBe("Ravi.Kumar.Jain");
    expect(parseCallName("Call recording UIC Nafis US UsaIndiaCFO.com_260804_115823.m4a", "IN")?.contactName).toBe("UIC Nafis US UsaIndiaCFO.com");
    expect(parseCallName("Amit Shah(00919876543210)_20260101100000.mp3", "IN")?.e164).toBe("+919876543210");
    expect(parseCallName("Call_20261127_143005.m4a", "IN")).toBeNull();
    expect(parseCallName("x(123)_20261127143005.mp3", "IN")).toBeNull();
  });

  it("skips when two call-log rows fit the file", () => {
    const info = parseCallName("9(9876543210)_20260101100000.mp3", "IN")!;
    const c = (id: string) => ({ id, startedAt: new Date(info.at.getTime() - 5000), durationS: 60, hasFile: false });
    expect(chooseFix(info, false, [c("a"), c("b")]).kind).toBe("skip");
    expect(chooseFix(info, false, [c("a")])).toEqual({ kind: "move", target: "a" });
    expect(chooseFix(info, false, [])).toEqual({ kind: "meta" });
    expect(chooseFix(info, true, []).kind).toBe("skip");
  });

  it("2-minute fallback ignores a row named after someone else", () => {
    const info = parseCallName("Call recording Ravi Kumar_260905_104551.m4a", "IN")!;
    const c = (id: string, contactName: string | null) => ({ id, startedAt: new Date(info.at.getTime() - 90_000), durationS: 10, hasFile: false, contactName });
    expect(chooseFix(info, false, [c("a", "Sunil Shah")])).toEqual({ kind: "skip", reason: "name_only_no_target" });
    expect(chooseFix(info, false, [c("a", "Sunil Shah"), c("b", null)])).toEqual({ kind: "move", target: "b" });
  });
});

describe("misattached recordings repair", () => {
  it("moves a name-only Samsung recording onto the call-log row with that contact name", async () => {
    const userId = await user();
    const real = new Date(Date.UTC(2026, 7, 27, 6, 13, 0));
    const n = await mk(userId, { startedAt: real, durationS: 60, status: "NO_RECORDING", callLogKey: `n-${randomUUID()}`, phoneE164: "+919000000001", contactName: "Nilesh Sanghavi USAIndiaCFO" });
    const start = new Date(real.getTime() + 380_000);
    await mk(userId, { startedAt: start, durationS: 38, status: "NO_RECORDING", callLogKey: `k-${randomUUID()}`, phoneE164: "+917775000770" });
    const ist = new Date(real.getTime() + 20_000 + IST).toISOString();
    const stamp = `${ist.slice(2, 4)}${ist.slice(5, 7)}${ist.slice(8, 10)}_${ist.slice(11, 13)}${ist.slice(14, 16)}${ist.slice(17, 19)}`;
    const r = await mk(userId, { startedAt: start, durationS: 38, status: "TRANSCRIBED", phoneE164: "+917775000770", filePath: "r", originalName: `Call Nilesh Sanghavi USAIndiaCFO_${stamp}.m4a` });
    await run();
    expect(await t.db.call.findUnique({ where: { id: n.id } })).toBeNull();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).phoneE164).toBe("+919000000001");
  });

  it("resolves a name-only file to the number the rep's call log has under that name", async () => {
    const userId = await user();
    await mk(userId, { startedAt: new Date(Date.UTC(2026, 6, 1)), status: "NO_RECORDING", callLogKey: `o-${randomUUID()}`, phoneE164: "+919811122233", contactName: "Ravi Kumar Jain" });
    const { r } = await pairWithName(userId, "Ravi.Kumar.Jain", -600_000);
    await run();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).phoneE164).toBe("+919811122233");
  });

  it("moves an unresolvable name-only file onto the one call-log row starting within 2 minutes", async () => {
    const userId = await user();
    const { r, start } = await pairWithName(userId, "Call recording Someone New", -600_000);
    const n = await mk(userId, { startedAt: new Date(start.getTime() - 650_000), durationS: 20, status: "NO_RECORDING", callLogKey: `n-${randomUUID()}`, phoneE164: "+919822233344" });
    await run();
    expect(await t.db.call.findUnique({ where: { id: n.id } })).toBeNull();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).phoneE164).toBe("+919822233344");
  });

  it("skips an unresolvable name-only file when two call-log rows start within 2 minutes", async () => {
    const userId = await user();
    const { r, start } = await pairWithName(userId, "Call recording Someone Else", -600_000);
    for (const d of [-650_000, -560_000]) {
      await mk(userId, { startedAt: new Date(start.getTime() + d), durationS: 20, status: "NO_RECORDING", callLogKey: `n-${randomUUID()}`, phoneE164: `+9198${randomUUID().replace(/\D/g, "").padEnd(8, "1").slice(0, 8)}` });
    }
    const rep = await run();
    expect(rep.skipped["ambiguous"]).toBeGreaterThan(0);
    expect((await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).phoneE164).toBe("+919251026409");
  });

  it("rewrites a stray recording's number and time from its file name", async () => {
    const { k, r, rAt } = await scenario();
    const rep = await run();
    const fixed = await t.db.call.findUniqueOrThrow({ where: { id: r.id } });
    expect(fixed.phoneE164).toBe("+917395984590");
    expect(fixed.phoneRaw).toBe("7395984590");
    expect(fixed.startedAt).toEqual(rAt);
    expect(fixed.durationS).toBeNull();
    expect(fixed.callLogKey).toBeNull();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: k.id } })).phoneE164).toBe("+919251026409");
    expect(rep.meta).toBeGreaterThanOrEqual(1);
    // Second run changes nothing for this row.
    await run();
    expect(await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).toEqual(fixed);
  });

  it("moves the recording onto the real call-log row when one exists", async () => {
    const userId = await user();
    const real = new Date(Date.UTC(2026, 0, 30, 9, 17, 0));
    const n = await mk(userId, { startedAt: real, durationS: 200, status: "NO_RECORDING", callLogKey: `n-${randomUUID()}`, phoneRaw: "7395984590", phoneE164: "+917395984590", direction: "INCOMING" });
    const start = new Date(real.getTime() + 300_000);
    await mk(userId, { startedAt: start, durationS: 40, status: "NO_RECORDING", callLogKey: `k-${randomUUID()}`, phoneRaw: "9876500000", phoneE164: "+919876500000" });
    const r = await mk(userId, { startedAt: start, durationS: 40, status: "TRANSCRIBED", phoneE164: "+919876500000", filePath: "r", originalName: fileName("", "7395984590", new Date(real.getTime() + 20_000)) });
    await run();
    expect(await t.db.call.findUnique({ where: { id: n.id } })).toBeNull();
    const fixed = await t.db.call.findUniqueOrThrow({ where: { id: r.id } });
    expect(fixed.callLogKey).toBe(n.callLogKey);
    expect(fixed.startedAt).toEqual(real);
    expect(fixed.durationS).toBe(200);
    expect(fixed.direction).toBe("INCOMING");
  });

  it("swaps the call-log key when the keyed row holds the other call's file", async () => {
    const { k, r, start } = await scenario({
      rNum: "00919251026409", rAt: 14_000, // r's file is the right one for this call
      kName: (s) => fileName("Uic Tanishq Patn", "00919251026422", new Date(s.getTime() - 56_000)),
    });
    await run();
    const r2 = await t.db.call.findUniqueOrThrow({ where: { id: r.id } });
    const k2 = await t.db.call.findUniqueOrThrow({ where: { id: k.id } });
    expect(r2.callLogKey).toBe(k.callLogKey);
    expect(r2.startedAt).toEqual(start);
    expect(r2.direction).toBe("OUTGOING");
    expect(k2.callLogKey).toBeNull();
    expect(k2.phoneE164).toBe("+919251026422");
    expect(k2.startedAt).toEqual(new Date(start.getTime() - 56_000));
  });

  it("leaves a pair alone when both files fit the call", async () => {
    const { r } = await scenario({ rNum: "9251026409", rAt: -17_000 });
    await run();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).phoneE164).toBe("+919251026409");
  });

  /**
   * Back-to-back calls to one number: p (20 s, no file) then k (5 s) 40 s later. r copied k; both file names fit k.
   * rEnd/kEnd: transcript end (s) of r's/k's file; omitted = no transcript.
   */
  async function backToBack(o: { rEnd?: number; kEnd?: number; pDur?: number; userId?: string; extra?: object } = {}) {
    const userId = o.userId ?? (await user());
    const start = new Date(Date.UTC(2026, 8, 16, 12, 24, 18));
    const num = "9206326416";
    const p = await mk(userId, {
      startedAt: new Date(start.getTime() - 40_000), durationS: o.pDur ?? 20, status: "NO_RECORDING", callLogKey: `p-${randomUUID()}`,
      phoneRaw: num, phoneE164: `+91${num}`, direction: "OUTGOING",
    });
    const k = await mk(userId, {
      startedAt: start, durationS: 5, status: "TRANSCRIBED", callLogKey: `k-${randomUUID()}`, phoneRaw: num, phoneE164: `+91${num}`,
      direction: "OUTGOING", filePath: "k.mp3", mimeType: "audio/mpeg", originalName: fileName(num, num, new Date(start.getTime() + 8_000)), ...o.extra,
    });
    const r = await mk(userId, {
      startedAt: start, durationS: 5, status: "TRANSCRIBED", phoneRaw: num, phoneE164: `+91${num}`, filePath: "r.mp3", mimeType: "audio/mpeg",
      originalName: fileName(num, num, new Date(start.getTime() - 25_000)), ...o.extra,
    });
    const tx = (callId: string, end: number) =>
      t.db.transcript.create({ data: { callId, text: "x", provider: "test", segments: [{ start: 0.5, end, text: "x" }] } });
    if (o.rEnd !== undefined) await tx(r.id, o.rEnd);
    if (o.kEnd !== undefined) await tx(k.id, o.kEnd);
    return { p, k, r, start };
  }

  it("by transcript length: moves the stray recording onto the earlier same-number call it belongs to", async () => {
    const { p, k, r } = await backToBack({ rEnd: 17, kEnd: 3 });
    const rep = await run();
    expect(rep.byLength).toBe(1);
    expect(await t.db.call.findUnique({ where: { id: p.id } })).toBeNull();
    const r2 = await t.db.call.findUniqueOrThrow({ where: { id: r.id } });
    expect(r2.callLogKey).toBe(p.callLogKey);
    expect(r2.durationS).toBe(20);
    expect((await t.db.call.findUniqueOrThrow({ where: { id: k.id } })).callLogKey).toBe(k.callLogKey);
  });

  it("by file size: the keyed row holds the earlier call's file, so the key is swapped and that file moved", async () => {
    const userId = await user();
    const device = await t.db.device.create({ data: { userId, installId: randomUUID() } });
    // This device writes 1000 + 4000 B/s.
    for (let i = 0; i < 25; i++) {
      const d = 15 + i * 7;
      await mk(userId, {
        startedAt: new Date(Date.UTC(2026, 7, 1, 6, i)), durationS: d, status: "TRANSCRIBED", callLogKey: `m-${randomUUID()}`,
        phoneE164: "+919000000001", filePath: `m${i}`, mimeType: "audio/mpeg", deviceId: device.id, fileSize: 1000 + 4000 * d,
      });
    }
    const { p, k, r } = await backToBack({ userId, extra: { deviceId: device.id } });
    await t.db.call.update({ where: { id: k.id }, data: { fileSize: 1000 + 4000 * 19 } }); // k holds the 20 s call's file
    await t.db.call.update({ where: { id: r.id }, data: { fileSize: 1000 + 4000 * 6 } });
    const rep = await run();
    expect(rep.byLength).toBe(1);
    expect(rep.swap).toBe(1);
    expect(await t.db.call.findUnique({ where: { id: p.id } })).toBeNull();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).callLogKey).toBe(k.callLogKey);
    expect((await t.db.call.findUniqueOrThrow({ where: { id: k.id } })).callLogKey).toBe(p.callLogKey);
  });

  it("by length: skips when both files match the shared call", async () => {
    const { p, r } = await backToBack({ rEnd: 4, kEnd: 3 });
    await run();
    expect(await t.db.call.findUnique({ where: { id: p.id } })).not.toBeNull();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).callLogKey).toBeNull();
  });

  it("by length: skips when no nearby call matches the stray recording's length", async () => {
    const { p, r } = await backToBack({ rEnd: 60, kEnd: 3 });
    const rep = await run();
    expect(rep.skipped["length_unclear"]).toBeGreaterThanOrEqual(1);
    expect(await t.db.call.findUnique({ where: { id: p.id } })).not.toBeNull();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).callLogKey).toBeNull();
  });

  it("leaves a same-number recording whose time does not fit when no call-log row matches", async () => {
    const { r, start } = await scenario({ rNum: "9251026409", rAt: 3600_000 });
    await run();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).startedAt).toEqual(start);
  });

  it("deletes the wrong Zoho Call and Note, then re-queues the row", async () => {
    const callId = `zc-${randomUUID()}`;
    const noteId = `zn-${randomUUID()}`;
    const { r } = await scenario({ rCrm: { crmStatus: "SYNCED", crmCallId: callId, crmNoteId: noteId, crmRecordModule: "Leads", crmRecordId: "L1", crmAttempts: 1 } });
    // Without Zoho the synced row is not touched.
    await run();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).crmCallId).toBe(callId);
    const zoho = new FakeZoho();
    await run(zoho);
    expect(zoho.deleted).toEqual([`DELETE Calls/${callId}`, `DELETE Notes/${noteId}`]);
    const fixed = await t.db.call.findUniqueOrThrow({ where: { id: r.id } });
    expect(fixed.phoneE164).toBe("+917395984590");
    expect(fixed).toMatchObject({ crmStatus: null, crmCallId: null, crmNoteId: null, crmRecordId: null, crmAttempts: 0 });
    expect(fixed.crmQueuedAt).not.toBeNull();
  });

  it("leaves the row untouched when the Zoho delete fails", async () => {
    const callId = `zc-${randomUUID()}`;
    const { r } = await scenario({ rCrm: { crmStatus: "SYNCED", crmCallId: callId } });
    const zoho = new FakeZoho();
    zoho.fail = true;
    await run(zoho);
    const row = await t.db.call.findUniqueOrThrow({ where: { id: r.id } });
    expect(row.crmCallId).toBe(callId);
    expect(row.phoneE164).toBe("+919251026409");
  });

  it("never deletes a Zoho record another call still points at", async () => {
    const callId = `zc-${randomUUID()}`;
    const { k, r } = await scenario({ rCrm: { crmStatus: "SYNCED", crmCallId: callId } });
    await t.db.call.update({ where: { id: k.id }, data: { crmStatus: "SYNCED", crmCallId: callId } });
    const zoho = new FakeZoho();
    await run(zoho);
    expect(zoho.deleted.filter((d) => d.includes(callId))).toEqual([]);
    expect((await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).crmCallId).toBeNull();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: k.id } })).crmCallId).toBe(callId);
  });

  it("does nothing from the nightly job while REPAIR_MISATTACHED is off", async () => {
    const { r } = await scenario();
    const zoho = new FakeZoho();
    // Late evening IST so the nightly gate opens; a fresh day key per test run.
    const now = new Date(Date.UTC(2099, 0, Math.floor(Math.random() * 28) + 1, 15, 0, 0));
    await nightlyDedupe(t.db, () => {}, now, { enabled: false, region: "IN", zoho });
    expect((await t.db.call.findUniqueOrThrow({ where: { id: r.id } })).phoneE164).toBe("+919251026409");
    expect(zoho.deleted).toEqual([]);
  });
});
