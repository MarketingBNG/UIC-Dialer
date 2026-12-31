import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client.js";
import { settingsCache } from "../src/adminSettings/index.js";
import { callKind, internalNumbers, isColleagueName, phoneKey } from "../src/calls/internal.js";
import { callDetail } from "../src/calls/dto.js";
import { CrmSync } from "../src/crm/sync.js";
import type { ZohoClient } from "../src/crm/zoho.js";
import { queueBrief } from "../src/jobs/queue.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

/** Names as they are saved on the reps' phones (31 Dec 2026). */
describe("who is a colleague", () => {
  it.each([
    "BNG Nafis Sir", "Megha Ma'am >> BNG <<", "UIC Gaurav Daiya BNG Team", "CA Purvi Gandhi <BNG>", "Kanishka Desai Personal Number USAINDIACFO",
    "Hardik Bookan Business Consultant USAINDIACFO", "UIC Ishika Us. Incorp. Team", "UIC Nafis US Business Controller Head UsaIndiaCFO.com",
    "VIDHI KARIA HR USAINDIACFO", "Jeodeep Official USAIndiaCFO", "Arjun Bhaiya Office Boy", "UIC  Shreya Jain Tax Team",
  ])("%s: yes", (name) => expect(isColleagueName(name)).toBe(true));
  it.each([
    "UIC Prasad Hans Engineering USAIndiaCFO", "UIC Dr Vikas Kapre USAIndiaCFO", "Uic Mohammed Zaheer Abdul Incorp", "UIC Mahesh Team", "MB Global Team",
    "UIC Roshan 2nd Number USAIndiaCFO", "Dubngo Traders", "UIC Shankar Lal Shukariya USAIndiaCFO", "PANCHAL NIKITA", "UIC Tax Teams Ltd", "", null, undefined,
  ])("%s: no", (name) => expect(isColleagueName(name)).toBe(false));
  it("a person's word on the number wins over names and the AI", () => {
    const n = { internal: new Set(["9800000001"]), customer: new Set(["9800000002"]), phones: [] };
    expect(callKind(n, { phoneE164: "+919800000001" })).toBe("INTERNAL");
    expect(callKind(n, { phoneE164: "+919800000002", contactName: "BNG Ravi", party: "COLLEAGUE" })).toBeNull();
    expect(callKind(n, { phoneE164: "+919800000003", party: "COLLEAGUE" })).toBe("INTERNAL");
    expect(callKind(n, { phoneE164: null, party: "PERSONAL" })).toBe("PERSONAL");
    expect(callKind(n, { phoneE164: "+919800000003", party: "UNKNOWN" })).toBeNull();
    expect([phoneKey("+91 98000-00001"), phoneKey("1909"), phoneKey(null)]).toEqual(["9800000001", null, null]);
  });
});

describe("internal and unclear calls", () => {
  let t: Awaited<ReturnType<typeof setupTestApp>>;
  let userId: string;
  const admin = uniqueEmail("intadmin");
  const rep = uniqueEmail("intrep");
  beforeAll(async () => {
    t = await setupTestApp({ SUMMARIZE_ENABLED: "true", SCORE_ENABLED: "true", TRANSLATE_ENABLED: "true", AI_ON_DEMAND: "false", BRIEFS_ENABLED: "true" });
    await t.db.user.create({ data: { email: admin, role: "ADMIN" } });
    userId = (await t.db.user.create({ data: { email: rep, name: "Nilesh Sanghvi" } })).id;
  });
  const quiet = () => t.db.job.updateMany({ where: { status: { in: ["QUEUED", "RUNNING", "WAITING_BUDGET"] } }, data: { status: "DONE" } });
  beforeEach(quiet);
  afterEach(async () => {
    await quiet();
    await t.db.setting.updateMany({ data: { ai: Prisma.DbNull } });
  });
  afterAll(async () => {
    await t.db.internalNumber.deleteMany({});
    await t.app.close();
    await t.db.$disconnect();
  });

  const phone = () => `+9197${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
  const newCall = async (o: { name?: string | null; phoneE164?: string; summary?: string; score?: number; party?: string; clarity?: number; contact?: boolean; transcript?: boolean } = {}) => {
    const phoneE164 = o.phoneE164 ?? phone();
    const c = await t.db.call.create({ data: { userId, startedAt: new Date(), originalSha256: sha256(randomBytes(8)), status: "TRANSCRIBED", phoneE164, contactName: o.name ?? null, durationS: 120 } });
    if (o.contact) await t.db.contact.upsert({ where: { phoneE164 }, create: { phoneE164, name: "Someone" }, update: {} });
    if (o.transcript !== false) await t.db.transcript.create({ data: { callId: c.id, text: "namaste ji", textEn: "Hello", provider: "fireflies", segments: [{ text: "namaste ji", en: "Hello" }], summary: o.summary ?? null, party: o.party ?? null, clarity: o.clarity ?? null } });
    if (o.score !== undefined) await t.db.callScore.create({ data: { callId: c.id, overall: o.score, sentiment: "neutral", objections: [], strengths: [], improvements: ["Clarify the amounts"], model: "m" } });
    return { ...c, phoneE164 };
  };
  const as = async (email: string, method: "GET" | "PUT" | "POST", url: string, payload?: object) => t.app.inject({ method, url, headers: await t.sessionFor(email), ...(payload ? { payload } : {}) });
  const get = async (url: string) => (await as(admin, "GET", url)).json();
  const save = (payload: object) => as(admin, "PUT", "/api/settings/ai", payload);
  const worker = (url: string, payload: object) => t.app.inject({ method: "POST", url, headers: t.workerHeaders, payload });
  const queued = async (callId: string) => (await t.db.job.findMany({ where: { callId, status: "QUEUED" } })).map((j) => j.kind);
  const translated = async (callId: string) => {
    const job = await t.db.job.create({ data: { callId, kind: "translate", status: "RUNNING", lockedBy: "w", lockedAt: new Date() } });
    expect((await worker(`/internal/jobs/${job.id}/translation`, { workerId: "w", model: "claude-sonnet-5-5", textEn: "Hello", segments: [{ text: "namaste ji", en: "Hello" }] })).statusCode).toBe(204);
    return queued(callId);
  };
  const summarized = async (callId: string, o: object = {}) => {
    const job = await t.db.job.create({ data: { callId, kind: "summarize", status: "RUNNING", lockedBy: "w", lockedAt: new Date() } });
    expect((await worker(`/internal/jobs/${job.id}/summary`, { workerId: "w", model: "claude-sonnet-5-5", summary: "S", actionItems: [], sentiment: "neutral", tags: [], speakerRoles: [], ...o })).statusCode).toBe(204);
    return queued(callId);
  };

  it("with a colleague: a summary (switch in Settings > AI), never coaching or a next call plan", async () => {
    await save({ briefsOnOpen: false });
    const c = await newCall({ name: "Megha Ma'am >> BNG <<", contact: true });
    expect(await translated(c.id)).toEqual(["summarize"]);
    await quiet();
    expect(await summarized(c.id, { party: "CUSTOMER", clarity: 90 })).toEqual([]);
    expect(await queueBrief(t.db, c.id, 10)).toBe(false);
    expect((await save({ internalSummaries: false })).statusCode).toBe(200);
    expect(await translated((await newCall({ name: "BNG Lokesh Tripathi Ji" })).id)).toEqual([]);
    // A customer's call is not touched by that switch.
    const customer = await newCall({ name: "UIC Prasad Hans Engineering USAIndiaCFO", contact: true });
    expect(await translated(customer.id)).toEqual(["summarize"]);
    await quiet();
    expect(await summarized(customer.id, { party: "CUSTOMER", clarity: 80 })).toEqual(["score"]);
    expect(await queueBrief(t.db, customer.id, 10)).toBe(true);
  });

  it("one phone saved them as BNG: their calls are internal on every phone; so is a call to a SIM of ours", async () => {
    const p = phone();
    await newCall({ name: "BNG Disha Mehta", phoneE164: p, transcript: false });
    const c = await newCall({ name: "Disha Ma'am", phoneE164: p, summary: "S", score: 40 });
    const page = await get(`/api/calls/${c.id}`);
    expect(page).toMatchObject({ internal: true, score: null, scorePending: false, ai: { scoring: false, noScore: "Internal call: no coaching.", scoreTooShort: null } });
    expect(page.transcript.summary).toBe("S");
    expect((await t.db.callScore.findUnique({ where: { callId: c.id } }))?.overall).toBe(40); // kept
    const device = await t.db.device.create({ data: { userId, installId: sha256(randomBytes(4)), model: "x" } as never });
    const sim = phone();
    await t.db.deviceSim.create({ data: { deviceId: device.id, simKey: "1", number: sim } });
    expect(await get(`/api/calls/${(await newCall({ phoneE164: sim, name: "Prateek" })).id}`)).toMatchObject({ internal: true });
  });

  it("the list labels and filters them, the score backfill and click skip them", async () => {
    const i = await newCall({ name: "Nitin >> BNG <<", summary: "S", score: 45 });
    const byAi = await newCall({ name: "Shubhangi", summary: "S", party: "COLLEAGUE" });
    const cust = await newCall({ name: "UIC Romil", summary: "S" });
    const ids = async (q: string) => (await get(`/api/calls?userId=${userId}&limit=100${q}`)).items.map((x: { id: string }) => x.id);
    const all = (await get(`/api/calls?userId=${userId}&limit=100`)).items as { id: string; internal: boolean; score: number | null }[];
    expect(all.find((x) => x.id === i.id)).toMatchObject({ internal: true, score: null });
    expect(all.find((x) => x.id === cust.id)).toMatchObject({ internal: false });
    expect(await ids("&internal=true")).toEqual(expect.arrayContaining([i.id, byAi.id]));
    expect(await ids("&internal=true")).not.toContain(cust.id);
    const without = await ids("&internal=false");
    expect(without).toContain(cust.id);
    for (const id of [i.id, byAi.id]) expect(without).not.toContain(id);
    // A call with no transcript yet must not vanish from "without internal calls".
    const fresh = await newCall({ name: "UIC New Lead", transcript: false });
    const noNumber = await t.db.call.create({ data: { userId, startedAt: new Date(), originalSha256: sha256(randomBytes(8)), status: "TRANSCRIBED" } });
    expect(await ids("&internal=false")).toEqual(expect.arrayContaining([fresh.id, noNumber.id]));
    // The same with a search, whose limit counts only the calls that are shown.
    expect(await ids("&internal=true&q=nitin")).toEqual([i.id]);
    expect(await ids("&internal=false&q=nitin")).toEqual([]);
    expect(await ids("&internal=false&q=romil")).toContain(cust.id);
    expect((await as(admin, "POST", "/api/admin/score-backfill")).statusCode).toBe(200);
    expect([await queued(i.id), await queued(byAi.id), await queued(cust.id)]).toEqual([[], [], ["score"]]);
    expect((await as(admin, "POST", `/api/calls/${byAi.id}/score`, {})).json()).toEqual({ state: "unavailable", reason: "Internal call: no coaching." });
    expect(await callDetail(t.db, i.id)).toMatchObject({ internal: true, score: null });
  });

  it("what the summary finds out: a colleague or a personal call isn't coached, a lead always stays a customer", async () => {
    await save({ briefsOnOpen: false });
    for (const party of ["COLLEAGUE", "PERSONAL"]) {
      const c = await newCall({ name: "Shubhangi", contact: true });
      expect(await summarized(c.id, { party, clarity: 80 })).toEqual([]);
      expect(await get(`/api/calls/${c.id}`)).toMatchObject({ internal: party === "COLLEAGUE", ai: { noScore: party === "COLLEAGUE" ? "Internal call: no coaching." : "Not a customer call: no coaching." } });
    }
    const lead = await newCall({ name: "Venu", contact: true });
    const contact = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: lead.phoneE164 } });
    const source = await t.db.leadSource.create({ data: { name: `src-${randomBytes(4).toString("hex")}`, tokenHash: sha256(randomBytes(8)), tokenHint: "abcd" } });
    await t.db.leadEvent.create({ data: { sourceId: source.id, contactId: contact.id, status: "ASSIGNED", payload: {} } });
    expect(await summarized(lead.id, { party: "COLLEAGUE", clarity: 80 })).toEqual(["score"]);
    expect(await get(`/api/calls/${lead.id}`)).toMatchObject({ internal: false });
  });

  it("too unclear to judge: no score but still a plan; the limit is a setting; an older worker sends neither field", async () => {
    await save({ briefsOnOpen: false });
    const c = await newCall({ name: "UIC Paritosh", contact: true });
    expect(await summarized(c.id, { party: "CUSTOMER", clarity: 40 })).toEqual(["brief"]);
    expect((await get(`/api/calls/${c.id}`)).ai.noScore).toMatch(/^Too unclear to score/);
    expect(await summarized((await newCall({ contact: true })).id, { party: "CUSTOMER", clarity: 50 })).toEqual(["score"]);
    expect(await summarized((await newCall({ contact: true })).id)).toEqual(["score"]);
    await save({ scoreMinClarity: 0 });
    expect(await summarized((await newCall({ contact: true })).id, { party: "UNKNOWN", clarity: 5 })).toEqual(["score"]);
    expect((await save({ scoreMinClarity: 101 })).statusCode).toBe(400);
    // Transcribed again: the old judgement goes with the old summary.
    const job = await t.db.job.create({ data: { callId: c.id, kind: "transcribe", status: "RUNNING", lockedBy: "w", lockedAt: new Date() } });
    expect((await worker(`/internal/jobs/${job.id}/result`, { ok: true, workerId: "w", text: "hello there, this is a new transcript", provider: "stub" })).statusCode).toBe(204);
    expect(await t.db.transcript.findUniqueOrThrow({ where: { callId: c.id } })).toMatchObject({ party: null, clarity: null });
  });

  it("an admin can say who a number is, at once and for all its calls; a rep can't", async () => {
    settingsCache.ttlMs = 60_000;
    try {
      const p = phone();
      const [a, b] = [await newCall({ name: "BNG reference client", phoneE164: p, summary: "S", score: 70 }), await newCall({ name: "Client", phoneE164: p, summary: "S", score: 60, party: "COLLEAGUE" })];
      expect(await get(`/api/calls/${b.id}`)).toMatchObject({ internal: true, score: null });
      expect((await as(rep, "PUT", `/api/calls/${a.id}/internal`, { internal: false })).statusCode).toBe(403);
      expect((await as(admin, "PUT", `/api/calls/${a.id}/internal`, { internal: false })).json()).toEqual({ internal: false });
      for (const [c, overall] of [[a, 70], [b, 60]] as const) expect(await get(`/api/calls/${c.id}`)).toMatchObject({ internal: false, score: { overall } });
      expect((await get(`/api/calls?internal=true&limit=100`)).items.map((x: { id: string }) => x.id)).not.toContain(b.id);
      expect((await as(admin, "PUT", `/api/calls/${a.id}/internal`, { internal: true })).statusCode).toBe(200);
      expect(await get(`/api/calls/${b.id}`)).toMatchObject({ internal: true });
      expect((await internalNumbers(t.db)).phones).toContain(p);
    } finally {
      settingsCache.ttlMs = 0;
    }
  });

  it("nothing goes to Zoho and no Zoho search is paid for", async () => {
    let asked = 0;
    const zoho = new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : () => { asked++; throw new Error("asked Zoho"); }) }) as unknown as ZohoClient;
    const sync = new CrmSync(t.db, zoho, { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: true });
    const c = await newCall({ name: "BNG Vipul" });
    expect((await sync.syncCall(c.id)).status).toBe("NO_MATCH");
    expect(asked).toBe(0);
    expect((await sync.syncCall((await newCall({ name: "UIC Romil" })).id)).status).not.toBe("NO_MATCH");
    expect(asked).toBeGreaterThan(0);
  });

  it("translations know who is on the call and our words", async () => {
    const p = phone();
    const c = await newCall({ phoneE164: p });
    await t.db.contact.create({ data: { phoneE164: p, name: "NaveenVarma", company: "Cyspace" } });
    await t.db.job.create({ data: { callId: c.id, kind: "translate" } });
    const job = (await worker("/internal/jobs/claim", { workerId: "w", kinds: ["translate"] })).json().jobs[0];
    expect(job).toMatchObject({ callId: c.id, agentName: "Nilesh Sanghvi", customer: { name: "Naveen Varma", company: "Cyspace" } });
    expect(job.words).toEqual(expect.arrayContaining(["ITIN", "Payoneer"]));
  });
});
