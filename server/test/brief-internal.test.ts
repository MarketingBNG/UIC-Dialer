import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_DEVICE_CONFIG } from "../src/settings.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let repId: string;
let ownerId: string;

const closeOpen = () =>
  t.db.job.updateMany({ where: { status: { in: ["QUEUED", "RUNNING", "WAITING_BUDGET"] } }, data: { status: "DONE" } });
const setPrivacy = (privacy: object) =>
  t.db.setting.upsert({ where: { id: 1 }, create: { id: 1, deviceConfig: DEFAULT_DEVICE_CONFIG, privacy }, update: { privacy } });

beforeAll(async () => {
  t = await setupTestApp({ SUMMARIZE_ENABLED: "true", BRIEFS_ENABLED: "true" });
  repId = (await t.db.user.create({ data: { email: uniqueEmail("bi-rep"), name: "Ravi Staff" } })).id;
  ownerId = (await t.db.user.create({ data: { email: uniqueEmail("bi-own"), name: "Owner Olga" } })).id;
});
afterAll(async () => {
  await closeOpen();
  await setPrivacy({});
  await t.app.close();
  await t.db.$disconnect();
});
beforeEach(closeOpen);

const randomPhone = () => `+9197${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
const worker = (url: string, payload: object) => t.app.inject({ method: "POST", url, headers: t.workerHeaders, payload });

async function call(phoneE164: string, startedAt: Date, summary: string | null) {
  const c = await t.db.call.create({
    data: { userId: repId, startedAt, originalSha256: sha256(randomBytes(8)), status: "TRANSCRIBED", phoneE164, durationS: 120 },
  });
  await t.db.transcript.create({ data: { callId: c.id, text: "namaste", provider: "p", summary } });
  return c;
}

const BRIEF = {
  model: "claude-sonnet-5-5",
  recap: "Asked about GST filing twice.",
  openItems: [{ text: "Send the quote", kind: "promise" }],
  opener: "Hi, following up on the GST quote.",
  talkingPoints: ["Quote", "Deadline", "Next meeting"],
  avoid: ["Rushing the price"],
  goal: "Book a meeting",
  usage: { inputTokens: 500, outputTokens: 100, batch: false },
};

describe("brief jobs (worker API)", () => {
  it("claim carries the contact, the last 8 summarized calls newest first, notes and maskPii", async () => {
    await setPrivacy({ maskPii: true });
    const phone = randomPhone();
    const contact = await t.db.contact.create({ data: { phoneE164: phone, name: "Mr Shah", company: "Shah Traders", ownerId, tags: ["gst"] } });
    const base = Date.now() - 20 * 86_400_000;
    const calls = [];
    for (let i = 0; i < 10; i++) calls.push(await call(phone, new Date(base + i * 86_400_000), `Summary ${i}`));
    await call(phone, new Date(), null); // not summarized: left out
    await t.db.callScore.create({
      data: { callId: calls[9]!.id, overall: 64, sentiment: "mixed", objections: [{ objection: "Price", handled: false }], strengths: ["Warm"], improvements: ["Ask for a date"], nextStep: "Quote", model: "m" },
    });
    const outcome = await t.db.outcomeDef.create({ data: { label: "Call back later", color: "#000", baseOutcome: "CALL_BACK" } });
    await t.db.activity.create({
      data: { clientId: randomUUID(), contactId: contact.id, userId: repId, type: "CALL", occurredAt: new Date(), callId: calls[9]!.id, outcomeId: outcome.id, note: "Wants it by Friday" },
    });
    const job = await t.db.job.create({ data: { callId: calls[9]!.id, kind: "brief", priority: 10 } });

    const res = await worker("/internal/jobs/claim", { workerId: "w-bi", kinds: ["brief"] });
    const j = res.json().jobs[0];
    expect(j).toMatchObject({ jobId: job.id, kind: "brief", maskPii: true, agentName: "Owner Olga" });
    const ctx = j.context;
    expect(ctx.contact).toMatchObject({ name: "Mr Shah", company: "Shah Traders", ownerName: "Owner Olga", tags: ["gst"], status: "NEW" });
    expect(ctx.calls).toHaveLength(8);
    expect(ctx.calls.map((c: { summary: string }) => c.summary)).toEqual(["Summary 9", "Summary 8", "Summary 7", "Summary 6", "Summary 5", "Summary 4", "Summary 3", "Summary 2"]);
    expect(ctx.calls[0]).toMatchObject({ repName: "Ravi Staff", durationS: 120, outcome: "Call back later", score: { overall: 64, improvements: ["Ask for a date"] } });
    expect(ctx.calls[1].score).toBeUndefined();
    expect(ctx.notes).toEqual(["Wants it by Friday"]);
    expect(ctx).toMatchObject({ basedOnCallId: calls[9]!.id, callsUsed: 8 });
    await setPrivacy({});
  });

  it("stores the plan (upsert), records the cost, and 409s when the lock is lost", async () => {
    const phone = randomPhone();
    const contact = await t.db.contact.create({ data: { phoneE164: phone } });
    const c = await call(phone, new Date(), "S");
    const job = await t.db.job.create({ data: { callId: c.id, kind: "brief", priority: 10 } });
    await worker("/internal/jobs/claim", { workerId: "w-bi", kinds: ["brief"] });

    expect((await worker(`/internal/jobs/${job.id}/brief`, { workerId: "someone-else", ...BRIEF })).statusCode).toBe(409);
    expect((await worker(`/internal/jobs/${job.id}/brief`, { workerId: "w-bi", ...BRIEF, openItems: [{ text: "x", kind: "other" }] })).statusCode).toBe(400);
    const ok = await worker(`/internal/jobs/${job.id}/brief`, { workerId: "w-bi", ...BRIEF, basedOnCallId: c.id, callsUsed: 1 });
    expect(ok.statusCode).toBe(204);
    const row = await t.db.contactBrief.findUniqueOrThrow({ where: { contactId: contact.id } });
    expect(row).toMatchObject({ goal: "Book a meeting", callsUsed: 1, basedOnCallId: c.id, inputTokens: 500, talkingPoints: ["Quote", "Deadline", "Next meeting"] });
    expect(row.costUsd).toBeGreaterThan(0);
    const done = await t.db.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(done.status).toBe("DONE");
    expect(done.costUsd).toBeGreaterThan(0);

    // A second plan replaces the first.
    const job2 = await t.db.job.create({ data: { callId: c.id, kind: "brief", priority: 10 } });
    await worker("/internal/jobs/claim", { workerId: "w-bi", kinds: ["brief"] });
    expect((await worker(`/internal/jobs/${job2.id}/brief`, { workerId: "w-bi", ...BRIEF, goal: "Close" })).statusCode).toBe(204);
    expect(await t.db.contactBrief.count({ where: { contactId: contact.id } })).toBe(1);
    expect((await t.db.contactBrief.findUniqueOrThrow({ where: { contactId: contact.id } })).goal).toBe("Close");
    // A finished job's lock is gone.
    expect((await worker(`/internal/jobs/${job2.id}/brief`, { workerId: "w-bi", ...BRIEF })).statusCode).toBe(409);
  });

  it("a re-transcription leaves brief jobs alone (they are per number, the call only triggered them)", async () => {
    const phone = randomPhone();
    await t.db.contact.create({ data: { phoneE164: phone } });
    const c = await call(phone, new Date(), "S");
    const brief = await t.db.job.create({ data: { callId: c.id, kind: "brief", status: "RUNNING", lockedBy: "w-bi", lockedAt: new Date() } });
    const tj = await t.db.job.create({ data: { callId: c.id, kind: "transcribe", status: "RUNNING", lockedBy: "w-bi", lockedAt: new Date() } });
    const res = await worker(`/internal/jobs/${tj.id}/result`, { ok: true, workerId: "w-bi", text: "new", provider: "p" });
    expect(res.statusCode).toBe(204);
    expect((await t.db.job.findUniqueOrThrow({ where: { id: brief.id } })).status).toBe("RUNNING");
    // A tagged result (voicemail) does not drop a queued brief either.
    const queued = await t.db.job.create({ data: { callId: c.id, kind: "brief", status: "QUEUED" } });
    const tj2 = await t.db.job.create({ data: { callId: c.id, kind: "transcribe", status: "RUNNING", lockedBy: "w-bi", lockedAt: new Date() } });
    const res2 = await worker(`/internal/jobs/${tj2.id}/result`, { ok: true, workerId: "w-bi", text: "", provider: "p", tag: "VOICEMAIL" });
    expect(res2.statusCode).toBe(204);
    expect((await t.db.job.findUniqueOrThrow({ where: { id: queued.id } })).status).toBe("QUEUED");
  });

  it("a brief job with nothing to plan (no contact, or do-not-call) is finished on claim, not handed out", async () => {
    const gone = await call(randomPhone(), new Date(), "S"); // no contact with this number
    const dncPhone = randomPhone();
    await t.db.contact.create({ data: { phoneE164: dncPhone } });
    const dnc = await call(dncPhone, new Date(), "S");
    await t.db.dncNumber.create({ data: { key: dncPhone.slice(-10), phoneE164: dncPhone, raw: dncPhone, source: "MANUAL" } });
    const jobs = await Promise.all([gone, dnc].map((c) => t.db.job.create({ data: { callId: c.id, kind: "brief", priority: 99 } })));
    const res = await worker("/internal/jobs/claim", { workerId: "w-bi", limit: 5, kinds: ["brief"] });
    expect(res.statusCode).toBe(200);
    expect(res.json().jobs.filter((j: { jobId: string }) => jobs.some((x) => x.id === j.jobId))).toEqual([]);
    for (const j of jobs) expect((await t.db.job.findUniqueOrThrow({ where: { id: j.id } })).status).toBe("DONE");
  });
});
