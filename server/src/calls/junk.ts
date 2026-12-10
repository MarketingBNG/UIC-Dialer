/**
 * Junk calls: what is never sent to the transcriber (skip reasons, known without audio) and how a saved transcript
 * is tagged when nothing real was said (classifyTranscript). Single source of truth for every provider; the worker's
 * Python classify() (ElevenLabs path) is only a first guess, the server re-checks every transcript it stores.
 */
import type { Db } from "../db.js";
import { ESTIMATE_BYTES_PER_S } from "../fireflies/budget.js";
import { ON_CLICK_PRIORITY } from "../fireflies/waiting.js";
import { DEFAULT_GATE, type GateSettings, getGateSettings } from "../adminSettings/ai.js";

/** Default skip threshold (Settings > AI > Transcription gate wins): calls under 8 s are mostly junk. */
export const MIN_TRANSCRIBE_SECONDS = DEFAULT_GATE.skipShortSeconds;
/**
 * A recording also needs a small file to count as short: some rows carry a duration copied from elsewhere. Phones
 * record ~24 kbps AAC (~3 KB/s); the limit is 4.8 KB per threshold second (8 s -> 38.4 KB, at least ~13 s of audio).
 * Without a duration the file alone must be under 3 KB per threshold second (8 s -> 24 KB, ~8 s of audio).
 */
export const SHORT_BYTES_PER_S = 4_800;
export const SHORT_NO_DURATION_BYTES_PER_S = 3_000;
/** Call-log types that never connected. */
export const NOT_CONNECTED_LOG = ["MISSED", "REJECTED", "BLOCKED", "VOICEMAIL"] as const;

export const SKIP_REASONS = ["NOT_CONNECTED", "TOO_SHORT"] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];
export const TRANSCRIPT_TAGS = ["VOICEMAIL", "NO_SPEECH", "NETWORK_MESSAGE"] as const;
export type TranscriptTag = (typeof TRANSCRIPT_TAGS)[number];

/** The parts of the gate settings the skip rule uses. */
export type GateRules = Pick<GateSettings, "skipShortSeconds" | "skipNotConnected">;

export interface SkipInput {
  direction: string;
  logType: string | null;
  durationS: number | null;
  fileSize: bigint | number | null;
}

/** Why this recording should not be sent to the transcriber, or null to transcribe it. */
export function skipReason(c: SkipInput, g: GateRules = DEFAULT_GATE): SkipReason | null {
  if (g.skipNotConnected && (c.direction === "MISSED" || (c.logType !== null && (NOT_CONNECTED_LOG as readonly string[]).includes(c.logType)))) {
    return "NOT_CONNECTED";
  }
  const secs = Math.floor(g.skipShortSeconds);
  const size = c.fileSize == null ? null : Number(c.fileSize);
  if (secs <= 0 || size === null) return null;
  if (c.durationS != null && c.durationS < secs && size < secs * SHORT_BYTES_PER_S) return "TOO_SHORT";
  if (c.durationS == null && size < secs * SHORT_NO_DURATION_BYTES_PER_S) return "TOO_SHORT";
  return null;
}

/** The same rule as skipReason() as SQL over a calls alias (keep the two in step). */
export const skipReasonSql = (a: string, g: GateRules = DEFAULT_GATE) => {
  const secs = Math.max(0, Math.floor(g.skipShortSeconds));
  const notConnected = g.skipNotConnected
    ? `WHEN ${a}."direction" = 'MISSED' OR ${a}."log_type" IN (${NOT_CONNECTED_LOG.map((t) => `'${t}'`).join(", ")}) THEN 'NOT_CONNECTED'`
    : "";
  const short =
    secs > 0
      ? `WHEN ${a}."duration_s" IS NOT NULL AND ${a}."duration_s" < ${secs} AND ${a}."file_size" < ${secs * SHORT_BYTES_PER_S} THEN 'TOO_SHORT'
    WHEN ${a}."duration_s" IS NULL AND ${a}."file_size" < ${secs * SHORT_NO_DURATION_BYTES_PER_S} THEN 'TOO_SHORT'`
      : "";
  return `
  CASE
    ${notConnected}
    WHEN ${a}."file_size" IS NULL THEN NULL
    ${short}
  END`;
};

// ---- Transcript classification -------------------------------------------------------------------------------

/** Fewer real words than this (after operator / voicemail sentences and greetings) -> tagged, no summary. */
export const MIN_REAL_WORDS = 4;
/** Longer transcripts are never tagged (the longest real prod voicemail is ~250 characters). */
export const MAX_TAGGED_CHARS = 400;
/** Only a short sentence can be an operator / voicemail line; a long one (e.g. Hindi with no full stops) is talk. */
const MAX_LINE_WORDS = 30;

/** Operator messages: switched off, not reachable, busy, wrong number (English and Hindi). */
const NETWORK = new RegExp(
  [
    String.raw`is (currently |either )?(not reachable|switched off|unreachable|out of (network )?coverage)`,
    String.raw`(switched off|not reachable|unreachable) or`,
    String.raw`out of (network )?coverage`,
    String.raw`(number|subscriber) (you|which you) (are|have) (calling|dialled|dialed|called).{0,40}(does not exist|not in service|incorrect|invalid|busy|not reachable|switched off)`,
    String.raw`(does not exist|is not in service|not a valid number|check the number)`,
    String.raw`number belongs to|ex[ao]tel|purchase phone numbers`,
    String.raw`(all lines|network) (are|is) (currently )?busy`,
    String.raw`please try (again )?(later|after some ?time)`,
    String.raw`is not answering|not answering (your|the) call`,
    // Hindi (Devanagari) and Hinglish operator lines.
    String.raw`आप जिस (नंबर|नम्बर|व्यक्ति|उपभोक्ता)`,
    String.raw`स्विच ऑफ|स्विच्ड ऑफ|पहुंच से बाहर|पहुँच से बाहर|नेटवर्क (क्षेत्र )?से बाहर|उत्तर नहीं दे रहे|व्यस्त है|मौजूद नहीं है`,
    String.raw`कृपया (थोड़ी देर|कुछ देर|बाद में)`,
    String.raw`aap jis (number|vyakti)|sampark karna chahte|pahunch se bahar|switch off hai|vyast hai`,
  ].join("|"),
  "iu",
);

/** Voicemail greetings and call assistants (Google call screen, Truecaller). */
const VOICEMAIL = new RegExp(
  [
    String.raw`(been|being) forwarded to|forwarded to (the )?voice ?mail|voice ?mail|you.{0,10}trying to reach|not available at the|record your (name|message)|leave (a|your) message`,
    String.raw`(at|after|add) the (tone|beep)|finished recording|(would like|wish) to leave`,
    String.raw`(person|number|subscriber) you('re| are| have| have been| were) (trying|calling|dialled|dialed)`,
    String.raw`(person|subscriber) (is|you.{0,20}is) (not|currently not) available|mailbox is full|cannot pick up|can't pick up`,
    String.raw`call assistant|truecaller|recording this call|(see|check) if (this|the) person is available|stay on the line`,
    String.raw`reason for (your )?call(ing)?|state your name|hang up|press (one|two|1|2|hash|star)`,
    String.raw`see if this|this person\?|is not available|isn.t available|(currently )?unavailable|trying to reach|unable to take your call`,
    String.raw`(cannot|can.t|not able to) (pick up|talk|speak|take)|leave (me )?(a|your) mess|after the (beep|beat)|try(ing)? to connect this call`,
    String.raw`when you (have )?finish|this person is( not)?\W*$|please say (who|why)|can.t answer now|ai assistant|record your mess|(cannot|can not) pick up`,
    String.raw`true ?caller|true colou?r`,
    String.raw`ट्रू ?कॉलर|वॉयस ?मेल|बीप के बाद|अपना (सन्देश|संदेश)|कॉल नहीं उठा`,
  ].join("|"),
  "iu",
);

const FILLER = new Set(
  ("hello hallo helo hi hey yes yeah ya yep no ok okay hmm hm um uh umm ah oh sir madam ma'am ji haan han ha " +
    "accha acha हेलो हैलो हलो हाँ हां हा जी हम्म अच्छा ओके नहीं उम्म अ सर")
    .split(" "),
);
const SENTENCE = /(?<=[.?!।|])\s+|\n+/u;
const PUNCT = /^[.,?!।|;:\-–—"'()[\]…]+|[.,?!।|;:\-–—"'()[\]…]+$/gu;

/**
 * VOICEMAIL / NETWORK_MESSAGE / NO_SPEECH when nothing real was said; null for a real conversation (even one with an
 * operator or voicemail line in it). Conservative: any 4 real words outside those lines keep the call untagged.
 */
export function classifyTranscript(text: string): TranscriptTag | null {
  let real = 0;
  let voicemail = false;
  let network = false;
  if (text.length > MAX_TAGGED_CHARS) return null;
  for (const sentence of text.split(SENTENCE)) {
    const words = sentence.toLowerCase().split(/\s+/u);
    const short = words.length <= MAX_LINE_WORDS;
    // Operator lines first: "the number you have dialled is not in service" is not a voicemail.
    if (short && NETWORK.test(sentence)) {
      network = true;
      continue;
    }
    if (short && VOICEMAIL.test(sentence)) {
      voicemail = true;
      continue;
    }
    for (const raw of words) {
      const w = raw.replace(PUNCT, "");
      if (w && !FILLER.has(w)) real++;
    }
  }
  if (real >= MIN_REAL_WORDS) return null;
  if (voicemail) return "VOICEMAIL";
  if (network) return "NETWORK_MESSAGE";
  return "NO_SPEECH";
}

// ---- Database side -------------------------------------------------------------------------------------------

/** lastError prefix of a transcribe job the pre-filter cancelled ("skipped: TOO_SHORT"). */
export const SKIPPED_PREFIX = "skipped: ";

/**
 * Cancels open transcribe jobs whose call skipReason() rejects: the job is finished as FAILED with "skipped: REASON"
 * (no failed attempt, so the failure-rate alert ignores it) and the call keeps UPLOADED with skip_reason set.
 * Never touches a call already sent to Fireflies (any reservation not RELEASED: those minutes are paid).
 * `limit`: only look at the next `limit` claimable jobs (claim path); without it, every open job (backfill).
 */
export async function skipJunkTranscribeJobs(
  db: Db,
  limit?: number,
  userId?: string,
): Promise<{ jobs: number; minutes: number }> {
  const gate = await getGateSettings(db);
  if (!gate.skipNotConnected && gate.skipShortSeconds <= 0) return { jobs: 0, minutes: 0 };
  const rows = await db.$queryRawUnsafe<{ n: bigint; minutes: bigint | null }[]>(
    `WITH cand AS (
       SELECT j."id", j."call_id", (${skipReasonSql("c", gate)}) AS "reason",
              greatest(1, ceil(coalesce(nullif(c."duration_s", 0), c."file_size" / ${ESTIMATE_BYTES_PER_S}.0) / 60.0))::int AS "minutes"
       FROM "jobs" j JOIN "calls" c ON c."id" = j."call_id"
       WHERE j."kind" = 'transcribe' AND j."status" IN ('QUEUED', 'WAITING_BUDGET')
         ${limit ? `AND j."run_after" <= now()` : ""}
         ${userId ? `AND c."user_id" = $1::uuid` : ""}
         AND NOT EXISTS (SELECT 1 FROM "fireflies_reservations" r WHERE r."call_id" = c."id" AND r."status" <> 'RELEASED')
       ${limit ? `ORDER BY j."priority" DESC, j."created_at" ASC LIMIT ${Math.floor(limit)}` : ""}
     ), skipped AS (
       UPDATE "jobs" SET "status" = 'FAILED', "last_error" = '${SKIPPED_PREFIX}' || cand."reason",
         "locked_at" = NULL, "locked_by" = NULL, "external_ref" = NULL, "finished_at" = now(), "updated_at" = now()
       FROM cand
       WHERE "jobs"."id" = cand."id" AND cand."reason" IS NOT NULL AND "jobs"."status" IN ('QUEUED', 'WAITING_BUDGET')
       RETURNING cand."call_id", cand."reason", cand."minutes"
     ), calls_done AS (
       UPDATE "calls" SET "skip_reason" = skipped."reason", "status" = 'UPLOADED', "updated_at" = now()
       FROM skipped WHERE "calls"."id" = skipped."call_id"
       RETURNING 1
     )
     SELECT count(*) AS "n", sum("minutes") AS "minutes" FROM skipped`,
    ...(userId ? [userId] : []),
  );
  return { jobs: Number(rows[0]?.n ?? 0), minutes: Number(rows[0]?.minutes ?? 0) };
}

/** Transcript kinds that read the transcript; a tagged call never needs them. */
const TRANSCRIPT_JOB_KINDS = ["translate", "summarize", "score"];
export const JUNK_BACKFILL_KEY = "backfill:junk-calls-v1";
const BATCH = 2000;

/**
 * One-time, idempotent (alert_states key): tags existing transcripts with classifyTranscript() and cancels open
 * transcribe jobs the pre-filter now rejects. Raw SQL leaves transcripts.updated_at alone, so already-synced calls are
 * not re-sent to Zoho. Transcripts that retention blanked (audio deleted) are left alone.
 */
export async function backfillJunk(
  db: Db,
  log: (msg: string) => void = () => {},
  /** userId: only that rep's calls (tests share one database). */
  opts: { force?: boolean; userId?: string } = {},
): Promise<{ tagged: Record<string, number>; skippedJobs: number; minutesSaved: number } | null> {
  if (!opts.force && (await db.alertState.findUnique({ where: { key: JUNK_BACKFILL_KEY } }))) return null;
  const tagged: Record<string, number> = {};
  const tagOn = (await getGateSettings(db)).tagJunkTranscripts;
  let after = "00000000-0000-0000-0000-000000000000";
  for (; tagOn; ) {
    const rows = await db.$queryRaw<{ id: string; text: string }[]>`
      SELECT t."call_id" AS "id", t."text" FROM "transcripts" t JOIN "calls" c ON c."id" = t."call_id"
      WHERE t."call_id" > ${after}::uuid AND t."tag" IS NULL AND c."audio_deleted_at" IS NULL
        AND length(t."text") <= ${MAX_TAGGED_CHARS}
        AND (${opts.userId ?? null}::uuid IS NULL OR c."user_id" = ${opts.userId ?? null}::uuid)
      ORDER BY t."call_id" LIMIT ${BATCH}`;
    if (rows.length === 0) break;
    after = rows.at(-1)!.id;
    const byTag = new Map<string, string[]>();
    for (const r of rows) {
      const tag = classifyTranscript(r.text);
      if (tag) byTag.set(tag, [...(byTag.get(tag) ?? []), r.id]);
    }
    for (const [tag, ids] of byTag) {
      const n = await db.$executeRaw`UPDATE "transcripts" SET "tag" = ${tag} WHERE "call_id" = ANY(${ids}::uuid[]) AND "tag" IS NULL`;
      tagged[tag] = (tagged[tag] ?? 0) + n;
      await db.$executeRaw`
        UPDATE "jobs" SET "status" = 'FAILED', "last_error" = 'superseded by re-transcription', "finished_at" = now(), "updated_at" = now()
        WHERE "call_id" = ANY(${ids}::uuid[]) AND "kind" = ANY(${TRANSCRIPT_JOB_KINDS}::text[]) AND "status" = 'QUEUED'`;
    }
  }
  const skipped = await skipJunkTranscribeJobs(db, undefined, opts.userId);
  await db.alertState.createMany({ data: [{ key: JUNK_BACKFILL_KEY, resolvedAt: new Date() }], skipDuplicates: true });
  log(`junk calls backfill: tagged ${JSON.stringify(tagged)}, ${skipped.jobs} transcribe jobs skipped (~${skipped.minutes} min)`);
  return { tagged, skippedJobs: skipped.jobs, minutesSaved: skipped.minutes };
}

// ---- Older calls only on tap (Settings > AI > backlogAuto off) ------------------------------------------------

/** skip_reason of an older (backlog / import) call waiting for someone to tap Transcribe. */
export const ON_TAP = "ON_TAP";

/**
 * Parks open transcribe jobs of older calls (source not LIVE) that nobody tapped (priority below ON_CLICK_PRIORITY):
 * the job is finished as "skipped: ON_TAP" (kept, so a tap revives it) and the call gets skip_reason ON_TAP. Same
 * shape as skipJunkTranscribeJobs: no Fireflies minutes, no translation. Never touches a call already sent to Fireflies.
 * `limit`: only the next `limit` claimable jobs (claim path); without it, all of them (startup).
 */
export async function holdBacklogTranscribeJobs(db: Db, limit?: number): Promise<{ jobs: number; minutes: number }> {
  const rows = await db.$queryRawUnsafe<{ n: bigint; minutes: bigint | null }[]>(
    `WITH cand AS (
       SELECT j."id", j."call_id",
              greatest(1, ceil(coalesce(nullif(c."duration_s", 0), c."file_size" / ${ESTIMATE_BYTES_PER_S}.0) / 60.0))::int AS "minutes"
       FROM "jobs" j JOIN "calls" c ON c."id" = j."call_id"
       WHERE j."kind" = 'transcribe' AND j."status" IN ('QUEUED', 'WAITING_BUDGET')
         AND c."source" <> 'LIVE' AND j."priority" < ${ON_CLICK_PRIORITY}
         ${limit ? `AND j."run_after" <= now()` : ""}
         AND NOT EXISTS (SELECT 1 FROM "fireflies_reservations" r WHERE r."call_id" = c."id" AND r."status" <> 'RELEASED')
       ${limit ? `ORDER BY j."priority" DESC, j."created_at" ASC LIMIT ${Math.floor(limit)}` : ""}
     ), held AS (
       UPDATE "jobs" SET "status" = 'FAILED', "last_error" = '${SKIPPED_PREFIX}${ON_TAP}',
         "locked_at" = NULL, "locked_by" = NULL, "external_ref" = NULL, "finished_at" = now(), "updated_at" = now()
       FROM cand
       WHERE "jobs"."id" = cand."id" AND "jobs"."status" IN ('QUEUED', 'WAITING_BUDGET')
       RETURNING cand."call_id", cand."minutes"
     ), calls_done AS (
       UPDATE "calls" SET "skip_reason" = '${ON_TAP}', "status" = 'UPLOADED', "updated_at" = now()
       FROM held WHERE "calls"."id" = held."call_id"
       RETURNING 1
     )
     SELECT count(*) AS "n", sum("minutes") AS "minutes" FROM held`,
  );
  return { jobs: Number(rows[0]?.n ?? 0), minutes: Number(rows[0]?.minutes ?? 0) };
}

/** Settings > AI > backlogAuto turned on: every held older call goes back in line (normal backlog priority). */
export async function releaseHeldBacklog(db: Db): Promise<number> {
  return db.$transaction(async (tx) => {
    const n = await tx.$executeRaw`
      UPDATE "jobs" j SET "status" = 'QUEUED', "last_error" = NULL, "attempts" = 0, "run_after" = now(),
        "finished_at" = NULL, "updated_at" = now()
      FROM "calls" c
      WHERE c."id" = j."call_id" AND c."skip_reason" = ${ON_TAP}
        AND j."kind" = 'transcribe' AND j."status" = 'FAILED' AND j."last_error" = ${SKIPPED_PREFIX + ON_TAP}`;
    await tx.$executeRaw`UPDATE "calls" SET "skip_reason" = NULL, "updated_at" = now() WHERE "skip_reason" = ${ON_TAP}`;
    return n;
  });
}
