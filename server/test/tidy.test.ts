import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client.js";
import { settingsCache } from "../src/adminSettings/index.js";
import { DEFAULT_WORDS } from "../src/calls/keyterms.js";
import { contactPerson, fixer, sameInEnglish, soundKey, tidyRows, tidyTranscript } from "../src/calls/tidy.js";
import { noteContent } from "../src/crm/sync.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

const fix = fixer({ words: [...DEFAULT_WORDS, "Nidhi"], agent: "Hemlata Khatwani", customer: "NaveenVarma", staff: ["Samay Sharma", "Hemlata Khatwani"] });
const row = (start: number, end: number, speaker: string | null, text: string, en: string | null = text) => ({ start, end, ...(speaker ? { speaker } : {}), text, ...(en !== null ? { en } : {}) });
/** The call from the screenshot (28 Dec 2026), as Fireflies sent it. */
const CALL = [
  row(0.08, 0.8, "Speaker 1", "Hello?"),
  row(3.36, 3.6, "Speaker 2", "Yeah."),
  row(3.6, 3.9, "Speaker 2", "Hi."),
  row(4, 6.5, "Speaker 2", "Am I speaking to Mr. Naveen?"),
  row(8, 9, "Speaker 2", "Hi Mr. Nabim."),
  row(9, 10, "Speaker 2", "Myself hemlata, calling from usa india cfo team."),
  row(22, 24, "Speaker 1", "I already have the us company, ma'."),
  row(24, 24.3, "Speaker 1", "Am."),
  row(29, 30, "Speaker 1", "No, not yet, ma'."),
  row(30, 30.3, "Speaker 1", "Am."),
  row(30.4, 31, "Speaker 1", "Thank you."),
];

describe("tidying a transcript", () => {
  it("joins cut sentences and puts names and capitals right", () => {
    const before = structuredClone(CALL);
    expect(tidyRows(CALL, fix).map((r) => [r["start"], r["end"], r["speaker"], r["text"]])).toEqual([
      [0.08, 0.8, "Speaker 1", "Hello?"],
      [3.36, 10, "Speaker 2", "Yeah. Hi. Am I speaking to Mr. Naveen? Hi Mr. Naveen. Myself Hemlata, calling from USA India CFO team."],
      [22, 24.3, "Speaker 1", "I already have the US company, ma'am."],
      [29, 31, "Speaker 1", "No, not yet, ma'am. Thank you."],
    ]);
    expect(CALL).toEqual(before); // the stored rows are never touched
  });

  it("ma'am: every way it is cut, but not 'Am I ...'", () => {
    const one = (s: string) => fix(s, true);
    expect(one("Yes, ma'. Am.")).toBe("Yes, ma'am.");
    expect(one("Ma'. Am, May I know")).toBe("Ma'am, May I know");
    expect(one("Ma'? Am Actually it is")).toBe("Ma'am? Actually it is");
    expect(one("Okay ma'. Am I right?")).toBe("Okay ma'am. Am I right?");
    expect(one("director at the MA. Just a second.")).toBe("director at the MA. Just a second.");
    const across = tidyRows([row(1, 2, "A", "Yes, ma'."), row(2, 3, "A", "Am I speaking to Naveen?")], fix);
    expect(across[0]!["text"]).toBe("Yes, ma'am. Am I speaking to Naveen?");
    // "Am." given to the other speaker is still the end of the word.
    expect(tidyRows([row(1, 2, "A", "Sure, ma'."), row(2, 3, "B", "Am.")], fix)).toMatchObject([{ speaker: "A", text: "Sure, ma'am.", en: "Sure, ma'am." }]);
    // The translation already had it right.
    expect(tidyRows([row(1, 2, "A", "जी ma'.", "Yes ma'am."), row(2, 3, "A", "Am.", "Ma'am.")], fix)).toMatchObject([{ text: "जी ma'am.", en: "Yes ma'am." }]);
  });

  it("only changes a name that sounds the same, next to a greeting or title", () => {
    expect(soundKey("Nabim")).toBe(soundKey("Naveen"));
    expect(fix("Hello Mr. Nabeen, this is Himlata.", true)).toBe("Hello Mr. Naveen, this is Himlata.");
    expect(fix("Mr. Nitin called, and Nabim did not.", true)).toBe("Mr. Nitin called, and Nabim did not.");
    expect(fixer({ words: [], customer: "RAVI KUMAR" })("Hi Mr. Kumaar.", true)).toBe("Hi Mr. Kumar.");
    expect(contactPerson("NaveenVarma")).toBe("Naveen Varma");
    expect(fixer({ words: [] })("Hi Mr. Nabim from usa india cfo.", true)).toBe("Hi Mr. Nabim from USA India CFO.");
  });

  it("keeps ordinary words: 'us' the pronoun, Hindi words that are also names, listed words without a capital", () => {
    expect(fix("Tell us about your nexus, llc and Itin.", true)).toBe("Tell us about your nexus, LLC and ITIN.");
    expect(fix("abhi samay nahi hai, usa india cfo se nidhi", false)).toBe("abhi samay nahi hai, USA India CFO se nidhi");
    expect(tidyRows([row(1, 2, "A", "abhi samay nahi", "No time now")], fix)).toMatchObject([{ text: "abhi samay nahi", en: "No time now" }]);
  });

  it("joins a turn only with the same speaker, no long pause and not too long; never without a speaker or times", () => {
    const n = (rows: Record<string, unknown>[]) => tidyRows(rows, fix).length;
    expect(n([row(1, 2, "A", "One."), row(2.5, 3, "A", "Two.")])).toBe(1);
    expect(n([row(1, 2, "A", "One."), row(2.5, 3, "B", "Two.")])).toBe(2);
    expect(n([row(1, 2, "A", "One."), row(5, 6, "A", "Two.")])).toBe(2);
    expect(n([row(1, 2, null, "One."), row(2, 3, null, "Two.")])).toBe(2);
    expect(n([{ speaker: "A", text: "One." }, { speaker: "A", text: "Two." }])).toBe(2);
    expect(n([row(1, 2, "A", "x".repeat(200)), row(2, 3, "A", "y".repeat(200))])).toBe(2);
    // A row without English next to one that has it: nothing said is lost.
    expect(tidyRows([row(1, 2, "A", "Haan.", null), row(2, 3, "A", "Theek hai.", "Okay.")], fix)).toMatchObject([{ text: "Haan. Theek hai.", en: "Haan. Okay." }]);
  });

  it("plain text follows the rows; odd or missing segments are left as they are", () => {
    const text = CALL.map((r) => r.text).join("\n");
    const t = tidyTranscript({ text, textEn: text, segments: CALL }, fix);
    expect(t.text).toBe((t.segments as unknown as { text: string }[]).map((r) => r.text).join("\n"));
    expect(t.textEn).toBe(t.text);
    expect(sameInEnglish(t.segments)).toBe(true);
    expect(sameInEnglish([row(1, 2, "A", "Haan", "Yes")])).toBe(false);
    for (const segments of [null, undefined, [], { a: 1 }, ["x"]]) expect(tidyTranscript({ text: "Yes ma'.\nAm.", textEn: null, segments }, fix)).toMatchObject({ text: "Yes ma'am.", textEn: null, segments });
    expect(tidyTranscript({ text, textEn: null }, null).text).toBe(text);
    expect(noteContent({ summary: null, actionItems: [], ...tidyTranscript({ text, textEn: text }, fix) }, "link")).toContain("ma'am.");
  });
});

describe("on the server", () => {
  let t: Awaited<ReturnType<typeof setupTestApp>>;
  let userId: string;
  const admin = uniqueEmail("tidyadmin");
  beforeAll(async () => {
    t = await setupTestApp({ SUMMARIZE_ENABLED: "true", SCORE_ENABLED: "true", TRANSLATE_ENABLED: "true", AI_ON_DEMAND: "false", BRIEFS_ENABLED: "true" });
    await t.db.user.create({ data: { email: admin, role: "ADMIN" } });
    userId = (await t.db.user.create({ data: { email: uniqueEmail("tidy"), name: "Hemlata Khatwani" } })).id;
  });
  const quiet = () => t.db.job.updateMany({ where: { status: { in: ["QUEUED", "RUNNING", "WAITING_BUDGET"] } }, data: { status: "DONE" } });
  beforeEach(quiet);
  afterEach(async () => {
    await quiet();
    await t.db.setting.updateMany({ data: { ai: Prisma.DbNull } });
  });
  afterAll(async () => {
    await t.app.close();
    await t.db.$disconnect();
  });

  const text = CALL.map((r) => r.text).join("\n");
  const newCall = async (o: { durationS?: number | null; segments?: object[]; summary?: string | null; score?: number } = {}) => {
    const phoneE164 = `+9198${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
    const contact = await t.db.contact.create({ data: { phoneE164, name: "NaveenVarma", company: "Cyspace" } });
    const c = await t.db.call.create({ data: { userId, startedAt: new Date(), originalSha256: sha256(randomBytes(8)), status: "TRANSCRIBED", phoneE164, durationS: o.durationS === undefined ? 35 : o.durationS } });
    await t.db.transcript.create({ data: { callId: c.id, text, textEn: text, provider: "fireflies", segments: o.segments ?? CALL, summary: o.summary ?? null } });
    if (o.score !== undefined) await t.db.callScore.create({ data: { callId: c.id, overall: o.score, sentiment: "neutral", objections: [], strengths: [], improvements: ["Mispronounced the name"], model: "m" } });
    return { ...c, contactId: contact.id };
  };
  const get = async (url: string) => (await t.app.inject({ method: "GET", url, headers: await t.sessionFor(admin) })).json();
  const save = async (payload: object) => t.app.inject({ method: "PUT", url: "/api/settings/ai", headers: await t.sessionFor(admin), payload });
  const worker = (url: string, payload: object) => t.app.inject({ method: "POST", url, headers: t.workerHeaders, payload });
  const internal = async (id: string, q = "") => (await t.app.inject({ method: "GET", url: `/internal/transcripts/${id}${q}`, headers: t.workerHeaders })).json();

  it("the call page and the AI read the tidied text; the database and the translator keep the original", async () => {
    const c = await newCall({ durationS: 120 });
    const page = await get(`/api/calls/${c.id}`);
    expect(page.transcript.segments).toHaveLength(4);
    expect(page.transcript).toMatchObject({ sameInEnglish: true });
    expect(page.transcript.text).toContain("Hi Mr. Naveen. Myself Hemlata");
    expect((await internal(c.id, "?tidy=1")).segments).toHaveLength(4);
    // A translation is written back row by row: it must get the stored rows.
    const raw = await internal(c.id);
    expect(raw.segments).toEqual(CALL);
    expect(Object.keys(raw).sort()).toEqual(["callId", "language", "segments", "text", "textEn"]);
    const job = await t.db.job.create({ data: { callId: c.id, kind: "translate", status: "RUNNING", lockedBy: "w", lockedAt: new Date() } });
    expect((await worker(`/internal/jobs/${job.id}/translation`, { workerId: "w", model: "claude-sonnet-5-5", textEn: text, segments: raw.segments })).statusCode).toBe(204);
    expect((await t.db.transcript.findUniqueOrThrow({ where: { callId: c.id } })).segments).toEqual(CALL);
  });

  it("the switch in Settings > AI shows the original again", async () => {
    const c = await newCall();
    expect((await save({ tidyTranscripts: false })).statusCode).toBe(200);
    expect((await get(`/api/calls/${c.id}`)).transcript).toMatchObject({ segments: CALL, text });
    expect((await internal(c.id, "?tidy=1")).segments).toEqual(CALL);
  });

  it("a saved setting shows at once, not after the cache runs out", async () => {
    settingsCache.ttlMs = 60_000;
    try {
      const c = await newCall({ durationS: 35, summary: "S", score: 30 });
      expect(await get(`/api/calls/${c.id}`)).toMatchObject({ score: null, ai: { scoreTooShort: 45 } });
      await save({ scoreMinSeconds: 0, tidyTranscripts: false });
      expect(await get(`/api/calls/${c.id}`)).toMatchObject({ score: { overall: 30 }, ai: { scoreTooShort: null }, transcript: { segments: CALL } });
      await save({ scoreMinSeconds: 45, tidyTranscripts: true });
      expect((await get(`/api/calls/${c.id}`)).transcript.segments).toHaveLength(4);
    } finally {
      settingsCache.ttlMs = 0;
    }
  });

  it("summary and score jobs say who the customer is", async () => {
    for (const kind of ["summarize", "score"]) {
      const c = await newCall({ durationS: 100 });
      await t.db.job.create({ data: { callId: c.id, kind } });
      expect((await worker("/internal/jobs/claim", { workerId: "w", kinds: [kind] })).json().jobs[0]).toMatchObject({ callId: c.id, agentName: "Hemlata Khatwani", customer: { name: "Naveen Varma", company: "Cyspace" } });
    }
  });

  const SUMMARY = { workerId: "w", model: "claude-sonnet-5-5", summary: "S", actionItems: [], sentiment: "neutral", tags: [], speakerRoles: [] };
  const summarized = async (c: { id: string }) => {
    const job = await t.db.job.create({ data: { callId: c.id, kind: "summarize", status: "RUNNING", lockedBy: "w", lockedAt: new Date() } });
    expect((await worker(`/internal/jobs/${job.id}/summary`, SUMMARY)).statusCode).toBe(204);
    return (await t.db.job.findMany({ where: { callId: c.id, status: "QUEUED" } })).map((j) => j.kind);
  };

  it("a short call gets no score, but its next call plan is still made", async () => {
    await save({ briefsOnOpen: false });
    expect(await summarized(await newCall({ durationS: 35 }))).toEqual(["brief"]);
    expect(await summarized(await newCall({ durationS: 45 }))).toEqual(["score"]);
    // No logged length: the end of the last thing said counts; nothing known = scored.
    expect(await summarized(await newCall({ durationS: null }))).toEqual(["brief"]);
    expect(await summarized(await newCall({ durationS: null, segments: [row(1, 90, "A", "Long talk")] }))).toEqual(["score"]);
    expect(await summarized(await newCall({ durationS: null, segments: [{ text: "no times" }] }))).toEqual(["score"]);
    await save({ scoreMinSeconds: 0 });
    expect(await summarized(await newCall({ durationS: 9 }))).toEqual(["score"]);
    expect((await save({ scoreMinSeconds: 601 })).statusCode).toBe(400);
  });

  it("an earlier score of a short call is hidden everywhere, not deleted", async () => {
    const c = await newCall({ durationS: 35, summary: "S", score: 30 });
    const h = await t.sessionFor(admin);
    const list = async () => (await get(`/api/calls?userId=${userId}&limit=100`)).items.find((x: { id: string }) => x.id === c.id).score;
    const page = await get(`/api/calls/${c.id}`);
    expect(page).toMatchObject({ score: null, scorePending: false, ai: { scoring: false, scoreTooShort: 45, noScore: "Too short to score. Calls under 45 seconds don't get a score." } });
    expect(await list()).toBeNull();
    const ask = await t.app.inject({ method: "POST", url: `/api/calls/${c.id}/score`, headers: h, payload: {} });
    expect(ask.json()).toEqual({ state: "unavailable", reason: "Too short to score. Calls under 45 seconds don't get a score." });
    expect((await t.app.inject({ method: "POST", url: "/api/admin/score-backfill", headers: h })).statusCode).toBe(200);
    expect(await t.db.job.count({ where: { callId: c.id, kind: "score" } })).toBe(0);
    await save({ scoreMinSeconds: 30 });
    expect(await get(`/api/calls/${c.id}`)).toMatchObject({ score: { overall: 30 }, ai: { scoring: true, scoreTooShort: null } });
    expect(await list()).toBe(30);
  });

  it("the backfill scores long calls and calls of unknown length, not short ones", async () => {
    const [short, long, noLog, unknown] = [await newCall({ durationS: 20, summary: "S" }), await newCall({ durationS: 60, summary: "S" }), await newCall({ durationS: null, summary: "S" }), await newCall({ durationS: null, summary: "S", segments: [{ text: "x" }] })];
    await t.app.inject({ method: "POST", url: "/api/admin/score-backfill", headers: await t.sessionFor(admin) });
    const queued = (await t.db.job.findMany({ where: { kind: "score", status: "QUEUED", callId: { in: [short.id, long.id, noLog.id, unknown.id] } } })).map((j) => j.callId);
    expect(queued.sort()).toEqual([long.id, unknown.id].sort());
  });
});
