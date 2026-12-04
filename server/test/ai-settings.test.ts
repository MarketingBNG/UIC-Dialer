import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let adminEmail: string;
let repEmail: string;

beforeAll(async () => {
  t = await setupTestApp({ SCORE_ENABLED: "true" });
  adminEmail = uniqueEmail("aiadmin");
  repEmail = uniqueEmail("airep");
  await t.db.user.create({ data: { email: adminEmail, role: "ADMIN" } });
  await t.db.user.create({ data: { email: repEmail } });
});
// Other test files share the database: leave no stored override behind.
afterEach(async () => {
  await t.db.setting.updateMany({ data: { ai: Prisma.DbNull } });
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const get = async (url: string, email: string) => t.app.inject({ method: "GET", url, headers: await t.sessionFor(email) });

describe("AI hints settings", () => {
  it("defaults come from env (SCORE_ENABLED / BRIEFS_ENABLED)", async () => {
    const res = await get("/api/settings/ai", adminEmail);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ coaching: true, briefs: false, workerScoring: false, workerBriefs: false });
    expect((await get("/api/features", repEmail)).json()).toMatchObject({ scoring: true, briefs: false });

    const both = await setupTestApp({ SCORE_ENABLED: "true", BRIEFS_ENABLED: "true" });
    try {
      const r = await both.app.inject({ method: "GET", url: "/api/settings/ai", headers: await both.sessionFor(adminEmail) });
      expect(r.json()).toMatchObject({ coaching: true, briefs: true });
    } finally {
      await both.app.close();
      await both.db.$disconnect();
    }
  });

  it("a stored value wins over the env default, and is audited", async () => {
    const h = await t.sessionFor(adminEmail);
    const put = await t.app.inject({ method: "PUT", url: "/api/settings/ai", headers: h, payload: { coaching: false, briefs: true } });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ coaching: false, briefs: true });
    expect((await get("/api/settings/ai", adminEmail)).json()).toMatchObject({ coaching: false, briefs: true });
    expect((await get("/api/features", repEmail)).json()).toMatchObject({ scoring: false, briefs: true });
    const log = await t.db.auditLog.findFirst({ where: { action: "SETTINGS_CHANGE" }, orderBy: { createdAt: "desc" } });
    expect(log?.detail).toEqual({ ai: { coaching: false, briefs: true } });
  });

  it("only admins may read or change it; bad bodies are rejected", async () => {
    expect((await get("/api/settings/ai", repEmail)).statusCode).toBe(403);
    const rep = await t.app.inject({ method: "PUT", url: "/api/settings/ai", headers: await t.sessionFor(repEmail), payload: { coaching: true, briefs: true } });
    expect(rep.statusCode).toBe(403);
    const bad = await t.app.inject({ method: "PUT", url: "/api/settings/ai", headers: await t.sessionFor(adminEmail), payload: { coaching: "yes" } });
    expect(bad.statusCode).toBe(400);
  });

  it("reports a worker as running a kind once it claims it", async () => {
    await t.app.inject({ method: "POST", url: "/internal/jobs/claim", headers: t.workerHeaders, payload: { workerId: "w-ai", kinds: ["brief"] } });
    expect((await get("/api/settings/ai", adminEmail)).json()).toMatchObject({ workerBriefs: true });
  });
});

describe("claim payload carries the admin's AI choices", () => {
  const claim = async (kinds: string[]) =>
    (
      await t.app.inject({ method: "POST", url: "/internal/jobs/claim", headers: t.workerHeaders, payload: { workerId: "w-aim", limit: 5, kinds, provider: "elevenlabs" } })
    ).json() as { jobs: { kind: string; callId: string; model?: string; language?: string }[] };
  const job = async (kind: string) => {
    const u = await t.db.user.findUniqueOrThrow({ where: { email: repEmail } });
    const c = await t.db.call.create({
      data: { userId: u.id, startedAt: new Date(), originalSha256: `aim-${kind}-${Math.random()}`, status: "TRANSCRIBED", durationS: 60 },
    });
    await t.db.job.create({ data: { callId: c.id, kind, priority: 10 } });
    return c.id;
  };

  it("sends no model / language until an admin saves them, then sends them per kind", async () => {
    // Other test files can leave jobs queued in the shared test DB; clear them so only this test's jobs are claimed.
    await t.db.job.updateMany({ where: { status: "QUEUED" }, data: { status: "DONE" } });
    await job("summarize");
    await job("transcribe");
    const before = await claim(["summarize", "transcribe"]);
    expect(before.jobs).toHaveLength(2);
    for (const j of before.jobs) expect(j.model ?? j.language).toBeUndefined();
    expect((await get("/api/settings/ai", adminEmail)).json()).toMatchObject({ provider: "elevenlabs" });

    const h = await t.sessionFor(adminEmail);
    const put = await t.app.inject({
      method: "PUT",
      url: "/api/settings/ai",
      headers: h,
      payload: { models: { translate: "claude-opus-5-5", summary: "claude-haiku-5-5", score: "claude-sonnet-5-5", brief: "claude-sonnet-5-5" }, transcribeLanguage: "hi" },
    });
    expect(put.statusCode).toBe(200);
    await t.db.job.updateMany({ where: { status: "QUEUED" }, data: { status: "DONE" } });
    await job("summarize");
    await job("transcribe");
    await job("translate");
    const after = await claim(["summarize", "transcribe", "translate"]);
    const by = Object.fromEntries(after.jobs.map((j) => [j.kind, j]));
    expect(by["summarize"]).toMatchObject({ model: "claude-haiku-5-5" });
    expect(by["translate"]).toMatchObject({ model: "claude-opus-5-5" });
    expect(by["transcribe"]).toMatchObject({ language: "hi" });
    expect(by["transcribe"]?.model).toBeUndefined();
  });
});
