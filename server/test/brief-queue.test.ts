import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client.js";
import { numberKey } from "../src/privacy/clientNumbers.js";
import { DEFAULT_DEVICE_CONFIG } from "../src/settings.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let userId: string;

beforeAll(async () => {
  t = await setupTestApp({ SUMMARIZE_ENABLED: "true", SCORE_ENABLED: "true", BRIEFS_ENABLED: "true" });
  userId = (await t.db.user.create({ data: { email: uniqueEmail("bq"), name: "Ravi Staff" } })).id;
});
/** Plans after every call ("only when someone opens the contact" switched off). */
const EVERY_CALL = { briefsOnOpen: false };
/** The settings row may not exist yet in a fresh database. */
const setSettings = (data: { ai?: object | typeof Prisma.DbNull; costs?: object }) =>
  t.db.setting.upsert({ where: { id: 1 }, create: { id: 1, deviceConfig: DEFAULT_DEVICE_CONFIG, ...data }, update: data });
const closeOpen = () =>
  t.db.job.updateMany({ where: { status: { in: ["QUEUED", "RUNNING", "WAITING_BUDGET"] } }, data: { status: "DONE" } });
afterAll(async () => {
  await closeOpen();
  await setSettings({ ai: Prisma.DbNull, costs: {} });
  await t.app.close();
  await t.db.$disconnect();
});
beforeEach(async () => {
  await closeOpen();
  await setSettings({ ai: EVERY_CALL, costs: {} });
});

const randomPhone = () => `+9198${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
const worker = (url: string, payload: object) => t.app.inject({ method: "POST", url, headers: t.workerHeaders, payload });

async function call(phoneE164: string | null, summary: string | null = "Talked GST.") {
  const c = await t.db.call.create({
    data: { userId, startedAt: new Date(), originalSha256: sha256(randomBytes(8)), status: "TRANSCRIBED", phoneE164 },
  });
  await t.db.transcript.create({ data: { callId: c.id, text: "namaste", textEn: "hello", provider: "p", summary } });
  return c;
}
const running = (callId: string, kind: string) =>
  t.db.job.create({ data: { callId, kind, priority: 10, status: "RUNNING", lockedBy: "w-bq", lockedAt: new Date() } });
const briefJobs = (callIds: string[]) => t.db.job.findMany({ where: { callId: { in: callIds }, kind: "brief" } });

const SUMMARY = { model: "claude-sonnet-5-5", summary: "S", actionItems: [], sentiment: "neutral", tags: [], speakerRoles: [] };
const SCORE = {
  model: "claude-sonnet-5-5",
  overall: 70,
  scriptAdherence: null,
  sentiment: "neutral",
  objections: [],
  nextStep: null,
  strengths: [],
  improvements: [],
  scriptId: null,
};

describe("brief queueing", () => {
  it("a score completion queues a brief only when briefs are on", async () => {
    const phone = randomPhone();
    await t.db.contact.create({ data: { phoneE164: phone } });
    const c = await call(phone);
    const j = await running(c.id, "score");
    expect((await worker(`/internal/jobs/${j.id}/score`, { workerId: "w-bq", ...SCORE })).statusCode).toBe(204);
    expect(await briefJobs([c.id])).toMatchObject([{ status: "QUEUED", priority: 10 }]);

    // Admin switched plans off: no brief.
    await setSettings({ ai: { ...EVERY_CALL, coaching: true, briefs: false } });
    const phone2 = randomPhone();
    await t.db.contact.create({ data: { phoneE164: phone2 } });
    const c2 = await call(phone2);
    const j2 = await running(c2.id, "score");
    expect((await worker(`/internal/jobs/${j2.id}/score`, { workerId: "w-bq", ...SCORE })).statusCode).toBe(204);
    expect(await briefJobs([c2.id])).toHaveLength(0);
  });

  it("a score job that gives up still queues the brief", async () => {
    const phone = randomPhone();
    await t.db.contact.create({ data: { phoneE164: phone } });
    const c = await call(phone);
    const j = await running(c.id, "score");
    const res = await worker(`/internal/jobs/${j.id}/result`, { ok: false, workerId: "w-bq", error: "bad", retryable: false });
    expect(res.statusCode).toBe(204);
    expect(await briefJobs([c.id])).toMatchObject([{ status: "QUEUED" }]);
  });

  it("calls on the same contact share one open brief job", async () => {
    const phone = randomPhone();
    await t.db.contact.create({ data: { phoneE164: phone } });
    const a = await call(phone);
    const b = await call(phone);
    for (const c of [a, b]) {
      const j = await running(c.id, "score");
      expect((await worker(`/internal/jobs/${j.id}/score`, { workerId: "w-bq", ...SCORE })).statusCode).toBe(204);
    }
    expect(await briefJobs([a.id, b.id])).toHaveLength(1);
  });

  it("no contact, no number, or a do-not-call number: no job", async () => {
    const noContact = await call(randomPhone());
    const noNumber = await call(null);
    const dncPhone = randomPhone();
    await t.db.contact.create({ data: { phoneE164: dncPhone } });
    await t.db.dncNumber.create({ data: { key: numberKey(dncPhone), raw: dncPhone, phoneE164: dncPhone } });
    const dnc = await call(dncPhone);
    for (const c of [noContact, noNumber, dnc]) {
      const j = await running(c.id, "score");
      expect((await worker(`/internal/jobs/${j.id}/score`, { workerId: "w-bq", ...SCORE })).statusCode).toBe(204);
    }
    expect(await briefJobs([noContact.id, noNumber.id, dnc.id])).toHaveLength(0);
  });

  it("a summary queues the brief itself when coaching is off", async () => {
    await setSettings({ ai: { ...EVERY_CALL, coaching: false, briefs: true } });
    const phone = randomPhone();
    await t.db.contact.create({ data: { phoneE164: phone } });
    const c = await call(phone, null);
    const j = await running(c.id, "summarize");
    expect((await worker(`/internal/jobs/${j.id}/summary`, { workerId: "w-bq", ...SUMMARY })).statusCode).toBe(204);
    expect(await t.db.job.count({ where: { callId: c.id, kind: "score" } })).toBe(0);
    expect(await briefJobs([c.id])).toHaveLength(1);

    // Coaching on: the summary queues the score, and the score queues the brief.
    await setSettings({ ai: EVERY_CALL });
    const phone2 = randomPhone();
    await t.db.contact.create({ data: { phoneE164: phone2 } });
    const c2 = await call(phone2, null);
    const j2 = await running(c2.id, "summarize");
    expect((await worker(`/internal/jobs/${j2.id}/summary`, { workerId: "w-bq", ...SUMMARY })).statusCode).toBe(204);
    expect(await t.db.job.count({ where: { callId: c2.id, kind: "score" } })).toBe(1);
    expect(await briefJobs([c2.id])).toHaveLength(0);
  });

  it("plans made on open (default): no call queues one, whether it was summarized, scored or its score gave up", async () => {
    await setSettings({ ai: Prisma.DbNull });
    const ids: string[] = [];
    for (const how of ["score", "gaveUp", "summary"] as const) {
      if (how === "summary") await setSettings({ ai: { coaching: false, briefs: true } });
      const phone = randomPhone();
      await t.db.contact.create({ data: { phoneE164: phone } });
      const c = await call(phone, how === "summary" ? null : undefined);
      ids.push(c.id);
      const j = await running(c.id, how === "summary" ? "summarize" : "score");
      const res =
        how === "score"
          ? await worker(`/internal/jobs/${j.id}/score`, { workerId: "w-bq", ...SCORE })
          : how === "summary"
            ? await worker(`/internal/jobs/${j.id}/summary`, { workerId: "w-bq", ...SUMMARY })
            : await worker(`/internal/jobs/${j.id}/result`, { ok: false, workerId: "w-bq", error: "bad", retryable: false });
      expect(res.statusCode).toBe(204);
    }
    expect(await briefJobs(ids)).toHaveLength(0);
  });

  it("brief jobs count toward the Claude cap and are not handed out once it is reached", async () => {
    const phone = randomPhone();
    await t.db.contact.create({ data: { phoneE164: phone } });
    const c = await call(phone);
    const j = await t.db.job.create({ data: { callId: c.id, kind: "brief", priority: 10 } });
    await setSettings({ costs: { translateBudgetUsd: 1 } });
    await t.db.job.create({ data: { callId: c.id, kind: "score", status: "DONE", costUsd: 5, costAt: new Date() } });
    const capped = (await worker("/internal/jobs/claim", { workerId: "w-bq", kinds: ["brief"] })).json();
    expect(capped.jobs).toEqual([]);
    expect((await t.db.job.findUniqueOrThrow({ where: { id: j.id } })).status).toBe("QUEUED");

    // Cost of a brief is recorded on its job (counts toward the cap).
    await setSettings({ costs: {} });
    await t.db.job.updateMany({ where: { callId: c.id, kind: "score" }, data: { costUsd: 0 } });
    const claimed = (await worker("/internal/jobs/claim", { workerId: "w-bq", kinds: ["brief"] })).json();
    expect(claimed.jobs.map((x: { jobId: string }) => x.jobId)).toContain(j.id);
    const res = await worker(`/internal/jobs/${j.id}/brief`, {
      workerId: "w-bq",
      model: "claude-sonnet-5-5",
      recap: "R",
      openItems: [],
      opener: "Hi",
      talkingPoints: ["a", "b", "c"],
      avoid: [],
      goal: "G",
      usage: { inputTokens: 1000, outputTokens: 100, batch: false },
    });
    expect(res.statusCode).toBe(204);
    expect((await t.db.job.findUniqueOrThrow({ where: { id: j.id } })).costUsd).toBeGreaterThan(0);
  });
});
