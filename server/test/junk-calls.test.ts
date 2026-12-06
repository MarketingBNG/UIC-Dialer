import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client.js";
import { activityNumbers, callAnswered } from "../src/activity/stats.js";
import { JUNK_BACKFILL_KEY, backfillJunk, classifyTranscript, skipReason, skipReasonSql } from "../src/calls/junk.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let userId: string;

beforeAll(async () => {
  t = await setupTestApp({ SUMMARIZE_ENABLED: "true" });
  userId = (await t.db.user.create({ data: { email: uniqueEmail("junk"), name: "Junk Rep" } })).id;
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});
beforeEach(async () => {
  // Other files' open jobs must not be claimed here (the DB is shared).
  await t.db.job.updateMany({ where: { status: { in: ["QUEUED", "RUNNING", "WAITING_BUDGET"] } }, data: { status: "DONE" } });
});

// Gate tests store settings.ai; leave nothing behind for other files.
afterEach(async () => {
  await t.db.setting.updateMany({ data: { ai: Prisma.DbNull } });
});
const setGate = (ai: object) =>
  t.db.setting.upsert({ where: { id: 1 }, create: { id: 1, deviceConfig: {}, ai }, update: { ai } });

const inject = (url: string, payload: object) =>
  t.app.inject({ method: "POST", url, headers: t.workerHeaders as Record<string, string>, payload });

async function newCall(data: { durationS?: number | null; fileSize?: number | null; logType?: string | null; direction?: "INCOMING" | "OUTGOING" | "MISSED"; status?: "UPLOADED" | "TRANSCRIBED" }) {
  return t.db.call.create({
    data: {
      id: randomUUID(),
      userId,
      startedAt: new Date(),
      originalSha256: sha256(randomBytes(8)),
      status: data.status ?? "UPLOADED",
      direction: data.direction ?? "OUTGOING",
      durationS: data.durationS ?? null,
      fileSize: data.fileSize == null ? null : BigInt(data.fileSize),
      logType: data.logType ?? null,
      filePath: "x.m4a",
    },
  });
}

describe("classifyTranscript", () => {
  it("tags real prod voicemail / call-assistant / operator messages", () => {
    const vm = [
      "Your call has been forwarded to voicemail.\nThe person you're trying to reach is not available.\nAt the tone, please record your message.\nWhen you have finished recording, you may hang up.",
      "Has been forwarded to voicemail.\nThe person you are trying to reach is not available.\nAdd the tone.\nPlease record your message.",
      "Has been forwarded to Voice.",
      "If you record your name and reason for calling, I'll see if this person is available.\nThanks.\nPlease stay on the line.\nI'm sorry, this person is not available.\nIf you would like to leave an additional message, please reply after the tone.",
      "Hi, I'm a call assistant, recording this.\nCall for the person you're trying to reach.\nPlease say who you are and why you're calling.\nHello?",
      "I cannot pick up the call right now.\nThis is my true caller voicemail.\nPlease leave your message after the beep.",
      "मैं अभी कॉल नहीं उठा पा रहा हूँ।\nयह मेरा ट्रू कॉलर वॉयस मेल है।\nकृपया बीप के बाद अपना सन्देश छोड़े।",
      // The rep says a few words into the voicemail: still a voicemail.
      "Call has been forwarded to voicemail.\nThe person you are trying to reach is not available.\nUS Company Registration.",
    ];
    for (const text of vm) expect(classifyTranscript(text), text).toBe("VOICEMAIL");
    const network = [
      "The number you have dialed is not in service.\nPlease check the number and try again.",
      "The number you are calling is switched off.",
      "The subscriber you have dialled is currently not reachable.",
      "आप जिस नंबर से संपर्क करना चाहते हैं, वह अभी स्विच ऑफ है।",
      "Aap jis number se sampark karna chahte hain woh abhi vyast hai.",
      "This number belongs to Exotel.\nPurchase phone numbers for your company instantly.",
      "Please try again later.",
    ];
    for (const text of network) expect(classifyTranscript(text), text).toBe("NETWORK_MESSAGE");
    for (const text of ["", "Hello?\nHello?\nHello.", "हेलो हेलो।", "Алло.", "Hello, hello, hello. Okay."]) {
      expect(classifyTranscript(text), text).toBe("NO_SPEECH");
    }
  });

  it("never tags a real conversation, even one with a network or voicemail line in it", () => {
    const real = [
      "Hello sir, I'm calling from the accounts team about your GST return.\nYes, please send the invoice by Friday.",
      "Hello.\nSo first we'll talk internally and then I'll add her.\nआप जिस व्यक्ति को call कर रहे हैं, वह उत्तर नहीं दे रहे हैं।",
      "हेलो. जी sir, मैं बात कर रहा हूँ accounts team से।",
      "Can we have the call by evening?\nYeah, sure.\nI am in a meeting.\nNo worries.",
      "He is not available right now, he is travelling.\nCan you call tomorrow morning about the company registration?",
      "I'll see if this person is available. Hello, Mr. Rana. It's regarding the US company registration.",
      // A long Hindi run-on with no full stop that contains an operator phrase is still talk.
      `${"हम आपके केस के बारे में बात कर रहे हैं और ".repeat(8)}आप जिस नंबर पर बात कर रहे हैं`,
      // Long transcripts are never tagged.
      `Your call has been forwarded to voicemail. ${"Okay. ".repeat(80)}`,
    ];
    for (const text of real) expect(classifyTranscript(text), text).toBeNull();
  });
});

describe("pre-transcription filter", () => {
  const cases: [Parameters<typeof skipReason>[0], string | null][] = [
    [{ direction: "OUTGOING", logType: "OUTGOING", durationS: 5, fileSize: 15_000 }, "TOO_SHORT"],
    [{ direction: "OUTGOING", logType: null, durationS: 0, fileSize: 2_000 }, "TOO_SHORT"],
    [{ direction: "OUTGOING", logType: null, durationS: null, fileSize: 20_000 }, "TOO_SHORT"],
    // Duration copied from elsewhere: the file is big, so it is transcribed.
    [{ direction: "OUTGOING", logType: null, durationS: 3, fileSize: 900_000 }, null],
    [{ direction: "OUTGOING", logType: null, durationS: null, fileSize: 30_000 }, null],
    [{ direction: "OUTGOING", logType: null, durationS: 10, fileSize: 30_000 }, null],
    // 8 s default threshold; 4.8 KB per threshold second (38.4 KB).
    [{ direction: "OUTGOING", logType: null, durationS: 7, fileSize: 30_000 }, "TOO_SHORT"],
    [{ direction: "OUTGOING", logType: null, durationS: 8, fileSize: 20_000 }, null],
    [{ direction: "OUTGOING", logType: null, durationS: 7, fileSize: 40_000 }, null],
    [{ direction: "INCOMING", logType: "REJECTED", durationS: 40, fileSize: 200_000 }, "NOT_CONNECTED"],
    [{ direction: "MISSED", logType: null, durationS: null, fileSize: 200_000 }, "NOT_CONNECTED"],
    [{ direction: "INCOMING", logType: "BLOCKED", durationS: null, fileSize: null }, "NOT_CONNECTED"],
    [{ direction: "OUTGOING", logType: "OUTGOING", durationS: 60, fileSize: null }, null],
  ];

  it("skipReason() and its SQL agree", async () => {
    for (const [c, want] of cases) {
      expect(skipReason(c), JSON.stringify(c)).toBe(want);
      const [row] = await t.db.$queryRawUnsafe<{ r: string | null }[]>(
        `SELECT (${skipReasonSql("c")}) AS r FROM (SELECT $1::text AS "direction", $2::text AS "log_type", $3::int AS "duration_s", $4::bigint AS "file_size") c`,
        c.direction, c.logType, c.durationS, c.fileSize,
      );
      expect(row!.r, JSON.stringify(c)).toBe(want);
    }
  });

  it("threshold and not-connected toggle (pure rule and SQL agree)", async () => {
    const rules = [
      { skipShortSeconds: 0, skipNotConnected: true },
      { skipShortSeconds: 12, skipNotConnected: false },
    ];
    const extra: [Parameters<typeof skipReason>[0], (string | null)[]][] = [
      [{ direction: "OUTGOING", logType: null, durationS: 3, fileSize: 9_000 }, [null, "TOO_SHORT"]],
      [{ direction: "OUTGOING", logType: null, durationS: 10, fileSize: 50_000 }, [null, "TOO_SHORT"]],
      [{ direction: "INCOMING", logType: "REJECTED", durationS: 40, fileSize: 200_000 }, ["NOT_CONNECTED", null]],
      [{ direction: "MISSED", logType: null, durationS: 0, fileSize: 2_000 }, ["NOT_CONNECTED", "TOO_SHORT"]],
    ];
    for (const [c, wants] of extra) {
      for (const [i, g] of rules.entries()) {
        expect(skipReason(c, g), JSON.stringify([c, g])).toBe(wants[i]);
        const [row] = await t.db.$queryRawUnsafe<{ r: string | null }[]>(
          `SELECT (${skipReasonSql("c", g)}) AS r FROM (SELECT $1::text AS "direction", $2::text AS "log_type", $3::int AS "duration_s", $4::bigint AS "file_size") c`,
          c.direction, c.logType, c.durationS, c.fileSize,
        );
        expect(row!.r, JSON.stringify([c, g])).toBe(wants[i]);
      }
    }
  });

  it("claim honours the saved gate: 0 = off, not-connected toggle off", async () => {
    await setGate({ skipShortSeconds: 0, skipNotConnected: false });
    const short = await newCall({ durationS: 4, fileSize: 12_000, logType: "OUTGOING" });
    const missed = await newCall({ durationS: 0, fileSize: 9_000, logType: "MISSED", direction: "INCOMING" });
    for (const c of [short, missed]) await t.db.job.create({ data: { callId: c.id, priority: 10 } });
    const claimed = (await inject("/internal/jobs/claim", { workerId: "wg", limit: 10 })).json().jobs.map((j: { callId: string }) => j.callId);
    expect(claimed).toEqual(expect.arrayContaining([short.id, missed.id]));
    expect((await t.db.call.findUniqueOrThrow({ where: { id: short.id } })).skipReason).toBeNull();
  });

  it("claim skips junk jobs (keeps the recording) and hands out real ones", async () => {
    const short = await newCall({ durationS: 4, fileSize: 12_000, logType: "OUTGOING" });
    const missed = await newCall({ durationS: 0, fileSize: 9_000, logType: "MISSED", direction: "INCOMING" });
    const real = await newCall({ durationS: 120, fileSize: 360_000, logType: "OUTGOING" });
    // Already uploaded to Fireflies: never skipped (those minutes are paid).
    const sent = await newCall({ durationS: 4, fileSize: 12_000 });
    await t.db.firefliesReservation.create({ data: { callId: sent.id, month: "2026-12", minutes: 1, live: true, uploadedAt: new Date() } });
    for (const c of [short, missed, real, sent]) await t.db.job.create({ data: { callId: c.id, priority: 10 } });

    const res = await inject("/internal/jobs/claim", { workerId: "wj", limit: 10 });
    const claimed = res.json().jobs.map((j: { callId: string }) => j.callId);
    expect(claimed).toContain(real.id);
    expect(claimed).toContain(sent.id);
    expect(claimed).not.toContain(short.id);
    expect(claimed).not.toContain(missed.id);

    const s = await t.db.call.findUniqueOrThrow({ where: { id: short.id }, include: { jobs: true } });
    expect(s).toMatchObject({ skipReason: "TOO_SHORT", status: "UPLOADED", filePath: "x.m4a" });
    expect(s.jobs[0]).toMatchObject({ status: "FAILED", lastError: "skipped: TOO_SHORT", failedAttemptAt: null });
    expect((await t.db.call.findUniqueOrThrow({ where: { id: missed.id } })).skipReason).toBe("NOT_CONNECTED");
    expect((await t.db.call.findUniqueOrThrow({ where: { id: sent.id } })).skipReason).toBeNull();
  });
});

describe("tagged transcripts", () => {
  it("a Fireflies voicemail is tagged on save: no translation / summary, not connected", async () => {
    const call = await newCall({ durationS: 30, fileSize: 90_000, logType: "OUTGOING" });
    const job = await t.db.job.create({ data: { callId: call.id, priority: 10 } });
    const [claimed] = (await inject("/internal/jobs/claim", { workerId: "wf", limit: 1 })).json().jobs;
    expect(claimed.jobId).toBe(job.id);
    const r = await inject(`/internal/jobs/${job.id}/result`, {
      ok: true, workerId: "wf", provider: "fireflies",
      text: "Your call has been forwarded to voicemail.\nThe person you're trying to reach is not available.",
    });
    expect(r.statusCode).toBe(204);
    expect((await t.db.transcript.findUniqueOrThrow({ where: { callId: call.id } })).tag).toBe("VOICEMAIL");
    expect(await t.db.job.count({ where: { callId: call.id, kind: { in: ["translate", "summarize"] }, status: "QUEUED" } })).toBe(0);

    const tagged = await t.db.call.findUniqueOrThrow({ where: { id: call.id }, include: { transcript: { select: { tag: true } } } });
    expect(callAnswered(tagged)).toBe(false);
    expect(callAnswered({ ...tagged, transcript: { tag: null } })).toBe(true);
  });

  it("with tagging off, a voicemail transcript is saved untagged", async () => {
    await setGate({ tagJunkTranscripts: false });
    const call = await newCall({ durationS: 30, fileSize: 90_000, logType: "OUTGOING" });
    const job = await t.db.job.create({ data: { callId: call.id, priority: 10 } });
    const [claimed] = (await inject("/internal/jobs/claim", { workerId: "wt", limit: 1 })).json().jobs;
    expect(claimed.jobId).toBe(job.id);
    const r = await inject(`/internal/jobs/${job.id}/result`, {
      ok: true, workerId: "wt", provider: "fireflies", text: "Your call has been forwarded to voicemail.",
    });
    expect(r.statusCode).toBe(204);
    expect((await t.db.transcript.findUniqueOrThrow({ where: { callId: call.id } })).tag).toBeNull();
  });

  it("stats and the Answered filter don't count tagged calls", async () => {
    const rep = (await t.db.user.create({ data: { email: uniqueEmail("junkstats") } })).id;
    const mk = (tag: string | null) =>
      t.db.call.create({
        data: {
          userId: rep, startedAt: new Date(), originalSha256: sha256(randomBytes(8)), status: "TRANSCRIBED", durationS: 40,
          transcript: { create: { text: "x", provider: "fireflies", tag } },
        },
      });
    await mk("VOICEMAIL");
    await mk(null);
    const n = (await activityNumbers(t.db, [rep], new Date(Date.now() - 3600_000), new Date(Date.now() + 3600_000))).get(rep)!;
    expect(n).toMatchObject({ calls: 2, connected: 1, talkTimeS: 40 });
  });

  it("backfill tags old transcripts and cancels junk jobs once (idempotent)", async () => {
    const vm = await newCall({ status: "TRANSCRIBED", durationS: 20, fileSize: 60_000 });
    await t.db.transcript.create({ data: { callId: vm.id, text: "Has been forwarded to voicemail.", provider: "fireflies" } });
    const before = (await t.db.transcript.findUniqueOrThrow({ where: { callId: vm.id } })).updatedAt;
    await t.db.job.create({ data: { callId: vm.id, kind: "summarize" } });
    const talk = await newCall({ status: "TRANSCRIBED", durationS: 20, fileSize: 60_000 });
    await t.db.transcript.create({ data: { callId: talk.id, text: "Hello sir, please send the GST invoice by Friday.", provider: "fireflies" } });
    const short = await newCall({ durationS: 3, fileSize: 9_000 });
    await t.db.job.create({ data: { callId: short.id, status: "WAITING_BUDGET", lastError: "WAITING_BUDGET: BUDGET 1+1 min would exceed the monthly limit" } });

    const first = await backfillJunk(t.db, () => {}, { force: true, userId });
    expect(first!.tagged["VOICEMAIL"]).toBeGreaterThanOrEqual(1);
    expect(first!.skippedJobs).toBeGreaterThanOrEqual(1);
    const t1 = await t.db.transcript.findUniqueOrThrow({ where: { callId: vm.id } });
    expect(t1.tag).toBe("VOICEMAIL");
    // updated_at untouched: already-synced calls are not re-sent to Zoho.
    expect(t1.updatedAt.getTime()).toBe(before.getTime());
    expect(await t.db.job.findFirstOrThrow({ where: { callId: vm.id, kind: "summarize" } })).toMatchObject({ status: "FAILED" });
    expect((await t.db.transcript.findUniqueOrThrow({ where: { callId: talk.id } })).tag).toBeNull();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: short.id } })).skipReason).toBe("TOO_SHORT");

    expect(await t.db.alertState.findUnique({ where: { key: JUNK_BACKFILL_KEY } })).not.toBeNull();
    expect(await backfillJunk(t.db, () => {}, { userId })).toBeNull();
    const again = await backfillJunk(t.db, () => {}, { force: true, userId });
    expect(again).toMatchObject({ tagged: {}, skippedJobs: 0 });
  });
});
