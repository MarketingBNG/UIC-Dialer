import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client.js";
import { DEFAULT_WORDS, MAX_KEYTERMS, MAX_WORDS, callKeyterms, isKeyterm, personName } from "../src/calls/keyterms.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

describe("words and names to get right", () => {
  it("takes the person's name out of a saved contact name", () => {
    expect(personName("UIC Imran Ali Inco")).toBe("Imran Ali");
    expect(personName("UIC Nafis US Business Head UsaIndiaCFO.com")).toBe("Nafis");
    expect(personName("Khushi Sharma_IT")).toBe("Khushi Sharma");
    expect(personName("UIC दीपांशु जोहरी")).toBe("दीपांशु जोहरी");
    for (const none of ["Hello_ USAIndiaCFO", "Digital Marketing_Team", "+91 98", "", null]) expect(personName(none)).toBeNull();
  });

  it("puts the people on the call first, drops repeats and never goes over the limit", () => {
    const terms = callKeyterms({ words: ["ITIN", "nafis"], names: true, agent: "Madhu Chavan", customer: "UIC Nafis", company: "A-Class [Marble]", staff: ["Nafis Khan", "Hardik Bookan"] });
    expect(terms).toEqual(["Madhu Chavan", "Nafis", "A-Class Marble", "ITIN", "Hardik"]);
    expect(callKeyterms({ words: ["ITIN"], names: false, agent: "Madhu Chavan", staff: ["Hardik"] })).toEqual(["ITIN"]);
    const letters = "abcdefghijklmnopqrst";
    const many = Array.from({ length: 150 }, (_, i) => `Name${letters[i % 20]}${letters[Math.floor(i / 20)]}`);
    expect(callKeyterms({ words: DEFAULT_WORDS, names: true, staff: many })).toHaveLength(MAX_KEYTERMS);
  });

  it("has a default list ElevenLabs accepts", () => {
    expect(DEFAULT_WORDS.every(isKeyterm)).toBe(true);
    expect(DEFAULT_WORDS.length).toBeLessThanOrEqual(MAX_WORDS);
    expect(new Set(DEFAULT_WORDS).size).toBe(DEFAULT_WORDS.length);
  });
});

describe("the worker gets them with each transcribe job", () => {
  let t: Awaited<ReturnType<typeof setupTestApp>>;
  const adminEmail = uniqueEmail("ktadmin");
  const repEmail = uniqueEmail("ktrep");
  beforeAll(async () => {
    t = await setupTestApp();
    await t.db.user.create({ data: { email: adminEmail, role: "ADMIN" } });
    await t.db.user.create({ data: { email: repEmail, name: "Sadhana Bittal" } });
  });
  afterEach(async () => {
    await t.db.setting.updateMany({ data: { ai: Prisma.DbNull } });
  });
  afterAll(async () => {
    await t.app.close();
    await t.db.$disconnect();
  });

  const save = async (payload: object) => t.app.inject({ method: "PUT", url: "/api/settings/ai", headers: await t.sessionFor(adminEmail), payload });
  const claimed = async () => {
    await t.db.job.updateMany({ where: { status: "QUEUED" }, data: { status: "DONE" } });
    const u = await t.db.user.findUniqueOrThrow({ where: { email: repEmail } });
    const c = await t.db.call.create({
      data: { userId: u.id, startedAt: new Date(), originalSha256: `kt-${Math.random()}`, status: "UPLOADED", durationS: 60, contactName: "UIC Imran Ali Inco" },
    });
    await t.db.job.create({ data: { callId: c.id, kind: "transcribe", priority: 10 } });
    const res = await t.app.inject({ method: "POST", url: "/internal/jobs/claim", headers: t.workerHeaders, payload: { workerId: "w-kt", limit: 1, kinds: ["transcribe"] } });
    return (res.json() as { jobs: { keyterms?: string[] }[] }).jobs[0]?.keyterms ?? [];
  };

  it("sends the default list with the names on the call, and the admin's own list once saved", async () => {
    const first = await claimed();
    expect(first.slice(0, 2)).toEqual(["Sadhana Bittal", "Imran Ali"]);
    expect(first).toContain("USA India CFO");
    expect((await save({ transcribeWords: ["Payoneer", "Sanskar"], transcribeNames: false })).statusCode).toBe(200);
    expect(await claimed()).toEqual(["Payoneer", "Sanskar"]);
    expect((await save({ transcribeWords: [] })).statusCode).toBe(200);
    expect(await claimed()).toEqual([]);
  });

  it("refuses words ElevenLabs would not take", async () => {
    for (const w of ["<b>", "one two three four five six", "x".repeat(51), " "]) expect((await save({ transcribeWords: [w] })).statusCode).toBe(400);
    expect((await save({ transcribeWords: Array.from({ length: MAX_WORDS + 1 }, (_, i) => `w${i}`) })).statusCode).toBe(400);
  });
});
