import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { holdBacklogTranscribeJobs } from "../src/calls/junk.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

// AI on click (Settings > AI): summaries and scores are made only when someone asks.
let t: Awaited<ReturnType<typeof setupTestApp>>;
let userId: string;
let email: string;

beforeAll(async () => {
  t = await setupTestApp({ SUMMARIZE_ENABLED: "true", SCORE_ENABLED: "true", BRIEFS_ENABLED: "true", TRANSLATE_ENABLED: "false", AI_ON_DEMAND: "true", AI_BACKLOG_AUTO: "false" });
  email = uniqueEmail("click");
  userId = (await t.db.user.create({ data: { email, name: "Click Rep", role: "ADMIN" } })).id;
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});
beforeEach(async () => {
  await t.db.job.updateMany({ where: { status: { in: ["QUEUED", "RUNNING", "WAITING_BUDGET"] } }, data: { status: "DONE" } });
});

const worker = (url: string, payload: object) =>
  t.app.inject({ method: "POST", url, headers: t.workerHeaders as Record<string, string>, payload });
const asUser = async (method: "GET" | "POST", url: string) =>
  t.app.inject({ method, url, headers: await t.sessionFor(email), ...(method === "POST" ? { payload: {} } : {}) });

async function newCall(status: "UPLOADED" | "TRANSCRIBED" | "NO_RECORDING" = "UPLOADED", source: "LIVE" | "BACKLOG" = "LIVE") {
  return t.db.call.create({
    data: {
      id: randomUUID(), userId, source, startedAt: new Date(), originalSha256: sha256(randomBytes(8)), status, phoneE164: `+9198${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
      filePath: status === "NO_RECORDING" ? null : "x/y.m4a",
    },
  });
}
async function transcribed(text = "please send the GST invoice by Friday") {
  const call = await newCall("TRANSCRIBED");
  await t.db.transcript.create({ data: { callId: call.id, text, provider: "p" } });
  return call;
}
const jobs = (callId: string, kind: string) => t.db.job.findMany({ where: { callId, kind } });

/** Runs the call's open transcribe job through the worker routes with this text. */
async function finishTranscription(callId: string, text: string) {
  const job = await t.db.job.findFirstOrThrow({ where: { callId, kind: "transcribe", status: "QUEUED" } });
  await t.db.job.update({ where: { id: job.id }, data: { status: "RUNNING", lockedBy: "w1", lockedAt: new Date() } });
  expect((await worker(`/internal/jobs/${job.id}/result`, { ok: true, workerId: "w1", text, provider: "p" })).statusCode).toBe(204);
}

describe("AI on click", () => {
  it("makes no summary or score after a call on its own", async () => {
    const call = await newCall();
    await t.db.job.create({ data: { callId: call.id, status: "QUEUED" } });
    await finishTranscription(call.id, "please send the GST invoice by Friday");
    expect(await jobs(call.id, "summarize")).toHaveLength(0);
    expect(await jobs(call.id, "score")).toHaveLength(0);
    const detail = (await asUser("GET", `/api/calls/${call.id}`)).json();
    expect(detail.ai).toMatchObject({ onDemand: true, summaries: true, scoring: true, summaryWorking: false, scoreWorking: false });
  });

  it("Summarise queues one summary at the front; a second click pays nothing more", async () => {
    const call = await transcribed();
    const r1 = await asUser("POST", `/api/calls/${call.id}/summarize`);
    expect(r1.json()).toEqual({ state: "working" });
    const r2 = await asUser("POST", `/api/calls/${call.id}/summarize`);
    expect(r2.json()).toEqual({ state: "working" });
    const sj = await jobs(call.id, "summarize");
    expect(sj).toHaveLength(1);
    expect(sj[0]!.priority).toBe(10);
    expect((await asUser("GET", `/api/calls/${call.id}`)).json().transcript.summaryPending).toBe(true);
    // No score unless asked for, even once the summary is made.
    await t.db.job.update({ where: { id: sj[0]!.id }, data: { status: "RUNNING", lockedBy: "w1", lockedAt: new Date() } });
    const res = await worker(`/internal/jobs/${sj[0]!.id}/summary`, {
      workerId: "w1", model: "claude-sonnet-5-5", summary: "GST invoice due Friday.", actionItems: [], sentiment: "neutral", tags: [], speakerRoles: [],
    });
    expect(res.statusCode).toBe(204);
    expect(await jobs(call.id, "score")).toHaveLength(0);
    expect((await asUser("POST", `/api/calls/${call.id}/summarize`)).json()).toEqual({ state: "done" });
    expect(await jobs(call.id, "summarize")).toHaveLength(1);
  });

  it("two taps at the same moment (phone and web) queue one paid job", async () => {
    const call = await transcribed();
    const { requestAi } = await import("../src/jobs/queue.js");
    const rs = await Promise.all(Array.from({ length: 6 }, () => requestAi(t.db, call.id, "summary", { translate: false })));
    expect(rs.every((r) => r.state === "working")).toBe(true);
    expect(await jobs(call.id, "summarize")).toHaveLength(1);
  });

  it("Retry transcription on an older call goes to the front and isn't parked as Tap to transcribe", async () => {
    const { retryTranscription } = await import("../src/jobs/queue.js");
    const call = await newCall("UPLOADED", "BACKLOG");
    await t.db.call.update({ where: { id: call.id }, data: { status: "FAILED" } });
    await t.db.job.create({ data: { callId: call.id, status: "FAILED", priority: 0 } });
    expect(await retryTranscription(t.db, call.id)).toBe(true);
    const [j] = await jobs(call.id, "transcribe");
    expect(j).toMatchObject({ status: "QUEUED", priority: 10 });
    await holdBacklogTranscribeJobs(t.db);
    expect((await t.db.call.findUniqueOrThrow({ where: { id: call.id } })).skipReason).toBeNull();
  });

  it("Score this call queues a score without a summary", async () => {
    const call = await transcribed();
    expect((await asUser("POST", `/api/calls/${call.id}/score`)).json()).toEqual({ state: "working" });
    expect(await jobs(call.id, "score")).toHaveLength(1);
    expect(await jobs(call.id, "summarize")).toHaveLength(0);
    expect((await asUser("GET", `/api/calls/${call.id}`)).json().scorePending).toBe(true);
  });

  it("a call still waiting for its transcript is moved to the front, then summarized and scored", async () => {
    const call = await newCall();
    const tj = await t.db.job.create({ data: { callId: call.id, status: "WAITING_BUDGET", priority: 0, runAfter: new Date(Date.now() + 3600_000), lastError: "WAITING_BUDGET: IN_FLIGHT" } });
    expect((await asUser("POST", `/api/calls/${call.id}/summarize`)).json()).toEqual({ state: "working" });
    expect((await asUser("POST", `/api/calls/${call.id}/score`)).json()).toEqual({ state: "working" });
    const moved = await t.db.job.findUniqueOrThrow({ where: { id: tj.id } });
    expect(moved).toMatchObject({ status: "QUEUED", priority: 10, lastError: null });
    expect(moved.runAfter.getTime()).toBeLessThanOrEqual(Date.now());
    expect((await asUser("GET", `/api/calls/${call.id}`)).json().ai).toMatchObject({ transcribing: true, summaryWorking: true, scoreWorking: true });
    await finishTranscription(call.id, "please send the GST invoice by Friday");
    expect(await jobs(call.id, "summarize")).toHaveLength(1);
    expect(await jobs(call.id, "score")).toHaveLength(1);
  });

  it("says why when there is nothing to summarise", async () => {
    const none = await newCall("NO_RECORDING");
    expect((await asUser("POST", `/api/calls/${none.id}/summarize`)).json()).toMatchObject({ state: "unavailable", reason: "No recording for this call." });
    const vm = await transcribed("");
    expect((await asUser("POST", `/api/calls/${vm.id}/score`)).json().state).toBe("unavailable");
    expect(await jobs(vm.id, "score")).toHaveLength(0);
  });

  it("the contact lookup offers the newest call without a summary", async () => {
    const call = await transcribed();
    const contact = await t.db.contact.create({ data: { phoneE164: call.phoneE164!, name: "Click Lead", ownerId: userId } });
    const phone = await t.loginDevice(email, "ADMIN");
    const r = await t.app.inject({ method: "GET", url: `/v1/contacts/by-phone?phone=${encodeURIComponent(call.phoneE164!)}`, headers: phone.headers });
    expect(r.json().summarizeCall).toMatchObject({ id: call.id });
    await t.db.contact.delete({ where: { id: contact.id } });
  });

  it("older calls wait for a tap: held (not sent to Fireflies), a tap revives one, the switch releases the rest", async () => {
    const old = await newCall("UPLOADED", "BACKLOG");
    const oldJob = await t.db.job.create({ data: { callId: old.id, status: "WAITING_BUDGET", priority: 0, lastError: "WAITING_BUDGET: IN_FLIGHT x" } });
    const old2 = await newCall("UPLOADED", "BACKLOG");
    const old2Job = await t.db.job.create({ data: { callId: old2.id, status: "QUEUED", priority: 0 } });
    const fresh = await newCall("UPLOADED", "LIVE");
    const freshJob = await t.db.job.create({ data: { callId: fresh.id, status: "QUEUED", priority: 10 } });
    const r = await holdBacklogTranscribeJobs(t.db);
    expect(r.jobs).toBeGreaterThanOrEqual(2);
    expect(await t.db.job.findUniqueOrThrow({ where: { id: oldJob.id } })).toMatchObject({ status: "FAILED", lastError: "skipped: ON_TAP" });
    expect((await t.db.call.findUniqueOrThrow({ where: { id: old.id } })).skipReason).toBe("ON_TAP");
    // New calls are never held.
    expect((await t.db.job.findUniqueOrThrow({ where: { id: freshJob.id } })).status).toBe("QUEUED");
    // The worker never gets a held job.
    const claimed = (await worker("/internal/jobs/claim", { workerId: "w9", kinds: ["transcribe"], limit: 20 })).json().jobs.map((j: { jobId: string }) => j.jobId);
    expect(claimed).not.toContain(oldJob.id);
    expect(claimed).not.toContain(old2Job.id);

    // A tap on Transcribe puts that one call at the front.
    expect((await asUser("POST", `/api/calls/${old.id}/transcribe`)).json()).toEqual({ state: "working" });
    expect(await t.db.job.findUniqueOrThrow({ where: { id: oldJob.id } })).toMatchObject({ status: "QUEUED", priority: 10, lastError: null });
    expect((await t.db.call.findUniqueOrThrow({ where: { id: old.id } })).skipReason).toBeNull();

    // Switching automatic transcription of older calls back on releases the rest.
    const res = await t.app.inject({ method: "PUT", url: "/api/settings/ai", headers: await t.sessionFor(email), payload: { backlogAuto: true } });
    expect(res.statusCode).toBe(200);
    expect(await t.db.job.findUniqueOrThrow({ where: { id: old2Job.id } })).toMatchObject({ status: "QUEUED", priority: 0, lastError: null });
    expect((await t.db.call.findUniqueOrThrow({ where: { id: old2.id } })).skipReason).toBeNull();
    // And off again holds them.
    await t.app.inject({ method: "PUT", url: "/api/settings/ai", headers: await t.sessionFor(email), payload: { backlogAuto: false } });
    expect((await t.db.job.findUniqueOrThrow({ where: { id: old2Job.id } })).status).toBe("FAILED");
    await t.db.setting.updateMany({ data: { ai: {} } });
  });
});
