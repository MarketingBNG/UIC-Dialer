import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { claudeCostUsd } from "../translation/cost.js";
import { dncExistsSql } from "../activity/dnc.js";
import { ON_TAP, classifyTranscript } from "../calls/junk.js";
import { getGateSettings } from "../adminSettings/ai.js";
import { internalNumbers, kindOfCall, partyToKeep, phoneKey } from "../calls/internal.js";
import { noScoreText, scoreLimits, talkSecondsSql, whyNoScore } from "../calls/scoreGate.js";
import { ON_CLICK_PRIORITY } from "../fireflies/waiting.js";
import { callDetailData, emitEvent } from "../webhooks/events.js";

export const MAX_ATTEMPTS = 5;
export const STALE_LOCK_MINUTES = 10;
/** lastError of a translate job replaced by a newer transcript (not a real failure). */
export const SUPERSEDED = "superseded by re-transcription";

export const JOB_KINDS = ["transcribe", "translate", "compress", "summarize", "score", "brief"] as const;
/** Kinds that run on an already TRANSCRIBED call and never change its status. */
export const SIDE_KINDS = ["translate", "compress", "summarize", "score", "brief"] as const;
/** Kinds that call Claude: their cost counts toward the monthly cap (src/translation/cost.ts). */
export const CLAUDE_KINDS = ["translate", "summarize", "score", "brief"] as const;
/** Claude jobs that read one call's transcript. Brief jobs are per number (their call is just the trigger), so re-transcription leaves them alone. */
const TRANSCRIPT_KINDS = ["translate", "summarize", "score"] as const;
/** Stored audio above this bitrate is worth re-encoding (phones upload ~24 kbps AAC). */
export const COMPRESS_MIN_BPS = 40_000;
/** Calls with no recorded duration are compressed when bigger than this (~28 min at the phones' 24 kbps). */
export const COMPRESS_MIN_BYTES_NO_DURATION = 5_000_000;
export type JobKind = (typeof JOB_KINDS)[number];

export interface ClaimedJob {
  id: string;
  callId: string;
  attempts: number;
  kind: string;
  priority: number;
  /** Claude batch id from an earlier claim (see Job.externalRef); null when the job was never batched. */
  batchId: string | null;
}

/**
 * Atomically claims up to `limit` runnable jobs (highest priority, oldest first).
 * Jobs whose worker died (no heartbeat for STALE_LOCK_MINUTES) are reclaimed,
 * unless they've used up their attempts, in which case they're failed.
 */
export async function claimJobs(
  db: Db,
  workerId: string,
  limit: number,
  kinds: readonly string[] = ["transcribe"],
): Promise<ClaimedJob[]> {
  await failExhaustedStaleJobs(db);
  return db.$queryRaw<ClaimedJob[]>`
    UPDATE "jobs" SET
      "status" = 'RUNNING',
      "locked_at" = now(),
      "started_at" = now(),
      "locked_by" = ${workerId},
      "attempts" = "attempts" + 1,
      "updated_at" = now()
    WHERE "id" IN (
      SELECT "id" FROM "jobs"
      WHERE "kind" = ANY(${[...kinds]}::text[])
        AND (("status" IN ('QUEUED', 'WAITING_BUDGET') AND "run_after" <= now())
          OR ("status" = 'RUNNING' AND "locked_at" < now() - make_interval(mins => ${STALE_LOCK_MINUTES})
              AND "attempts" < ${MAX_ATTEMPTS}))
      ORDER BY "priority" DESC, "created_at" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING "id", "call_id" AS "callId", "attempts", "kind", "priority", "external_ref" AS "batchId"`;
}

/** Stale jobs that already hit MAX_ATTEMPTS (e.g. a file that crashes the worker) stop here. */
async function failExhaustedStaleJobs(db: Db): Promise<void> {
  await db.$executeRaw`
    WITH dead AS (
      UPDATE "jobs" SET "status" = 'FAILED', "locked_at" = NULL, "locked_by" = NULL,
        "last_error" = coalesce("last_error", 'worker stopped responding'),
        "finished_at" = now(), "updated_at" = now()
      WHERE "status" = 'RUNNING'
        AND "locked_at" < now() - make_interval(mins => ${STALE_LOCK_MINUTES})
        AND "attempts" >= ${MAX_ATTEMPTS}
      RETURNING "call_id", "kind"
    )
    -- A failed translation or compression leaves the call TRANSCRIBED.
    UPDATE "calls" SET "status" = 'FAILED', "updated_at" = now()
    WHERE "id" IN (SELECT "call_id" FROM dead WHERE "kind" = 'transcribe')`;
}

/** Keeps a long-running job's lock fresh. Returns false if the lock was lost. */
export async function heartbeatJob(db: Db, jobId: string, workerId: string): Promise<boolean> {
  const { count } = await db.job.updateMany({
    where: { id: jobId, status: "RUNNING", lockedBy: workerId },
    data: { lockedAt: new Date() },
  });
  return count === 1;
}

export interface TranscriptResult {
  text: string;
  language?: string | undefined;
  provider: string;
  segments?: unknown;
  /** The worker's guess (ElevenLabs); completeJob re-classifies with classifyTranscript() instead. */
  tag?: string | undefined;
}

/**
 * Stores a transcript for a transcribe job this worker holds. Returns false if the
 * lock was lost. With `translate`, also queues an English translation job.
 */
export async function completeJob(
  db: Db,
  jobId: string,
  workerId: string,
  result: TranscriptResult,
  opts: { translate?: boolean; compress?: boolean; summarize?: boolean; coaching?: boolean; onDemand?: boolean; internalSummaries?: boolean } = {},
) {
  // Settings > AI > Transcription gate: when tagging is off nothing is tagged.
  const tagOn = (await getGateSettings(db)).tagJunkTranscripts;
  let callId: string | null = null;
  const ok = await db.$transaction(async (tx) => {
    const job = await tx.job.findFirst({ where: { id: jobId, status: "RUNNING", lockedBy: workerId, kind: "transcribe" } });
    if (!job) return false;
    // The server decides the tag for every provider (Fireflies sends none); the worker's tag is ignored.
    const tag = tagOn ? classifyTranscript(result.text) : null;
    const data = {
      text: result.text,
      language: result.language ?? null,
      provider: result.provider,
      segments: (result.segments ?? undefined) as object | undefined,
      tag,
      // A re-transcription invalidates any earlier English version.
      textEn: null,
      translationModel: null,
      translationInputTokens: null,
      translationOutputTokens: null,
      translationCostUsd: null,
      ...EMPTY_SUMMARY,
    };
    await tx.transcript.upsert({ where: { callId: job.callId }, create: { callId: job.callId, ...data }, update: data });
    await tx.job.update({ where: { id: job.id }, data: { status: "DONE", lockedAt: null, lastError: null, finishedAt: new Date() } });
    await tx.call.update({ where: { id: job.callId }, data: { status: "TRANSCRIBED" } });
    // A running translate job already read the old transcript: take it out of play so
    // its later result is rejected (lock lost) instead of overwriting the new segments.
    await tx.job.updateMany({
      where: { callId: job.callId, kind: { in: [...TRANSCRIPT_KINDS] }, status: "RUNNING" },
      data: { status: "FAILED", lockedBy: null, lockedAt: null, lastError: SUPERSEDED, finishedAt: new Date() },
    });
    // A queued job handed back mid-batch (worker restart) would resume that batch, which was built from the old
    // transcript: forget the batch so it is sent again from the new text.
    await tx.job.updateMany({
      where: { callId: job.callId, kind: { in: [...TRANSCRIPT_KINDS] }, status: "QUEUED", externalRef: { not: null } },
      data: { externalRef: null },
    });
    if (tag) {
      // No real talk (voicemail, rings): nothing to translate or summarize; drop any queued ones.
      await tx.job.updateMany({
        where: { callId: job.callId, kind: { in: [...TRANSCRIPT_KINDS] }, status: "QUEUED" },
        data: { status: "FAILED", lastError: SUPERSEDED, finishedAt: new Date() },
      });
    } else if (opts.translate) {
      // A queued summary would read the new, untranslated text: drop it; the translation queues a fresh one.
      await tx.job.updateMany({
        where: { callId: job.callId, kind: "summarize", status: "QUEUED" },
        data: { status: "FAILED", lastError: SUPERSEDED, finishedAt: new Date() },
      });
      // A queued one is fine: it reads the new transcript when claimed.
      const open = await tx.job.findFirst({
        where: { callId: job.callId, kind: "translate", status: "QUEUED" },
        select: { id: true },
      });
      if (!open) await tx.job.create({ data: { callId: job.callId, kind: "translate", priority: job.priority } });
    } else {
      // No English step: summarize (and, on click, score) the original text straight away.
      await queueAfterText(tx, job.callId, job.priority, opts);
    }
    if (opts.compress) await queueCompression(tx, job.callId);
    callId = job.callId;
    return true;
  });
  const done: string | null = callId;
  if (ok && done) void emitEvent(db, "call.transcribed", () => callDetailData(db, done));
  return ok;
}

export interface TranslationUsage {
  inputTokens: number;
  outputTokens: number;
  batch: boolean;
}

export interface TranslationResult {
  model: string;
  textEn: string;
  segments: Record<string, unknown>[];
  usage?: TranslationUsage | undefined;
}

/**
 * Stores the English version for a translate job this worker holds. Returns false if the lock was lost.
 * The Claude cost is recorded on the job either way: the tokens were paid for even if the result is discarded.
 */
/**
 * Adds a translate attempt's Claude cost to its job (a retried job pays again). Called for successful and
 * failed attempts alike: the tokens were paid for either way. Returns the cost, or null without usage.
 */
export async function recordTranslationCost(db: Db, jobId: string, model: string, usage: TranslationUsage | undefined) {
  const cost = usage ? claudeCostUsd(model, usage.inputTokens, usage.outputTokens, usage.batch) : null;
  if (cost !== null) {
    await db.$executeRaw`
      UPDATE "jobs" SET "cost_usd" = coalesce("cost_usd", 0) + ${cost}, "cost_at" = now()
      WHERE "id" = ${jobId}::uuid AND "kind" = ANY(${[...CLAUDE_KINDS]}::text[])`;
  }
  return cost;
}

export async function completeTranslation(
  db: Db,
  jobId: string,
  workerId: string,
  result: TranslationResult,
  opts: { summarize?: boolean; coaching?: boolean; onDemand?: boolean; internalSummaries?: boolean } = {},
) {
  const cost = await recordTranslationCost(db, jobId, result.model, result.usage);
  return db.$transaction(async (tx) => {
    const job = await tx.job.findFirst({ where: { id: jobId, status: "RUNNING", lockedBy: workerId, kind: "translate" } });
    if (!job) return false;
    const { count } = await tx.transcript.updateMany({
      where: { callId: job.callId },
      data: {
        textEn: result.textEn,
        translationModel: result.model,
        segments: result.segments as object[],
        translationInputTokens: result.usage?.inputTokens ?? null,
        translationOutputTokens: result.usage?.outputTokens ?? null,
        translationCostUsd: cost,
      },
    });
    if (count !== 1) return false;
    await tx.job.update({ where: { id: job.id }, data: { status: "DONE", lockedAt: null, lastError: null, finishedAt: new Date() } });
    // The summary reads the English text, so it is queued once the translation is stored.
    await queueAfterText(tx, job.callId, job.priority, opts);
    return true;
  });
}

/** Queues a translate job (priority 0) for every untranslated transcript without an open one. */
export async function queueTranslationBackfill(db: Db): Promise<number> {
  return db.$executeRaw`
    INSERT INTO "jobs" ("id", "call_id", "kind", "priority", "status", "attempts", "run_after", "created_at", "updated_at")
    SELECT gen_random_uuid(), t."call_id", 'translate', 0, 'QUEUED', 0, now(), now(), now()
    FROM "transcripts" t
    WHERE t."text_en" IS NULL
      -- Retention blanks old transcripts; a Claude job on one would bump updated_at and re-sync an empty note to Zoho.
      AND t."text" <> ''
      AND NOT EXISTS (
        SELECT 1 FROM "jobs" j
        WHERE j."call_id" = t."call_id" AND j."kind" = 'translate' AND j."status" IN ('QUEUED', 'RUNNING')
      )`;
}

/** Saves the Claude batch id for jobs this worker holds, so a restarted worker can resume that batch. */
export async function setJobBatch(db: Db, jobIds: string[], workerId: string, batchId: string): Promise<number> {
  const { count } = await db.job.updateMany({
    where: { id: { in: jobIds }, status: "RUNNING", lockedBy: workerId },
    data: { externalRef: batchId },
  });
  return count;
}

/**
 * Worker shutdown: hands a held job back to the queue at once, without counting the attempt or adding a retry
 * delay. Its batch id is kept, so the next worker resumes that batch. Returns false if the lock was lost.
 */
export async function releaseJob(db: Db, jobId: string, workerId: string): Promise<boolean> {
  const n = await db.$executeRaw`
    UPDATE "jobs" SET "status" = 'QUEUED', "locked_at" = NULL, "locked_by" = NULL, "run_after" = now(),
      "attempts" = GREATEST("attempts" - 1, 0), "updated_at" = now()
    WHERE "id" = ${jobId}::uuid AND "status" = 'RUNNING' AND "locked_by" = ${workerId}`;
  return n === 1;
}

/** Records a failure; retries with exponential backoff until MAX_ATTEMPTS. */
export async function failJob(db: Db, jobId: string, workerId: string, error: string, retryable: boolean, opts: { brief?: boolean } = {}) {
  return db.$transaction(async (tx) => {
    const job = await tx.job.findFirst({ where: { id: jobId, status: "RUNNING", lockedBy: workerId } });
    if (!job) return false;
    // Retention removed the audio (possibly right after this job was claimed): retrying can't help,
    // and the call keeps its status (its transcript, if any, stays).
    const call = await tx.call.findUnique({ where: { id: job.callId }, select: { audioDeletedAt: true } });
    // Only transcribe / compress read the audio; Claude jobs work from the transcript and keep retrying.
    const audioGone = (job.kind === "transcribe" || job.kind === "compress") && call?.audioDeletedAt != null;
    const giveUp = !retryable || audioGone || job.attempts >= MAX_ATTEMPTS;
    const backoffMs = 2 ** job.attempts * 60_000;
    await tx.job.update({
      where: { id: job.id },
      data: {
        status: giveUp ? "FAILED" : "QUEUED",
        lastError: error.slice(0, 2000),
        // The batch failed this job: a retry must send a new request, not read the same result again.
        externalRef: null,
        lockedAt: null,
        lockedBy: null,
        runAfter: giveUp ? job.runAfter : new Date(Date.now() + backoffMs),
        finishedAt: giveUp ? new Date() : null,
        // Every failed attempt, retried or not, for the hourly failure-rate alert.
        failedAttemptAt: new Date(),
      },
    });
    // Translate / compress jobs never change the call: it stays TRANSCRIBED (a failed compression keeps the original).
    // A score job that gives up would never queue the next call plan: queue it from the summary alone.
    if (giveUp && job.kind === "score" && opts.brief) await queueBrief(tx, job.callId, job.priority);
    if (job.kind === "transcribe" && !audioGone) {
      await tx.call.update({ where: { id: job.callId }, data: { status: giveUp ? "FAILED" : "UPLOADED" } });
    }
    return true;
  });
}

/**
 * "Transcribe again" for a call whose transcription gave up (FAILED). There was no way back: one bad hour at the
 * transcription service left those calls without a transcript for good. False when the call is not FAILED or its
 * audio is gone.
 */
export async function retryTranscription(db: Db, callId: string): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const call = await tx.call.findUnique({ where: { id: callId }, select: { status: true, filePath: true, audioDeletedAt: true, source: true } });
    if (!call || call.status !== "FAILED" || !call.filePath || call.audioDeletedAt) return false;
    // An older call retried by hand is a click: front of the queue, and not parked again as "Tap to transcribe".
    const priority = call.source === "LIVE" ? undefined : ON_CLICK_PRIORITY;
    const fresh = { ...(priority ? { priority } : {}), status: "QUEUED" as const, attempts: 0, lastError: null, externalRef: null, lockedAt: null, lockedBy: null, runAfter: new Date(), finishedAt: null };
    const old = await tx.job.findFirst({ where: { callId, kind: "transcribe" }, orderBy: { createdAt: "desc" }, select: { id: true } });
    if (old) await tx.job.update({ where: { id: old.id }, data: fresh });
    else await tx.job.create({ data: { callId, ...(priority ? { priority } : {}) } });
    await tx.call.update({ where: { id: callId }, data: { status: "UPLOADED" } });
    return true;
  });
}

// ---- Compression (Milestone 2b) ------------------------------------------

type Tx = Parameters<Parameters<Db["$transaction"]>[0]>[0];

/** SQL filter for calls whose stored audio is worth re-encoding: transcribed, big bitrate, not yet compressed. */
const compressible = (alias: string) => `
  ${alias}."status" = 'TRANSCRIBED' AND ${alias}."file_path" IS NOT NULL AND ${alias}."compressed_at" IS NULL
  AND (CASE WHEN COALESCE(${alias}."duration_s", 0) > 0
            THEN ${alias}."file_size" * 8 / ${alias}."duration_s" > ${COMPRESS_MIN_BPS}
            ELSE ${alias}."file_size" > ${COMPRESS_MIN_BYTES_NO_DURATION} END)
  AND NOT EXISTS (SELECT 1 FROM "jobs" j WHERE j."call_id" = ${alias}."id" AND j."kind" = 'compress'
                  AND j."status" IN ('QUEUED', 'RUNNING'))`;

/** Queues a compress job (priority -1, below everything else) for one call if its audio is large. */
export async function queueCompression(tx: Tx | Db, callId: string): Promise<number> {
  return tx.$executeRawUnsafe(
    `INSERT INTO "jobs" ("id", "call_id", "kind", "priority", "status", "attempts", "run_after", "created_at", "updated_at")
     SELECT gen_random_uuid(), c."id", 'compress', -1, 'QUEUED', 0, now(), now(), now()
     FROM "calls" c WHERE c."id" = $1::uuid AND ${compressible("c")}
     ON CONFLICT DO NOTHING`,
    callId,
  );
}

/** Queues compress jobs for the oldest large transcribed recordings (all of them without `limit`). */
export async function queueCompressionBackfill(db: Db, limit?: number): Promise<number> {
  return db.$executeRawUnsafe(
    `INSERT INTO "jobs" ("id", "call_id", "kind", "priority", "status", "attempts", "run_after", "created_at", "updated_at")
     SELECT gen_random_uuid(), c."id", 'compress', -1, 'QUEUED', 0, now(), now(), now()
     FROM (SELECT c."id" FROM "calls" c WHERE ${compressible("c")} ORDER BY c."started_at" ASC
           ${limit ? "LIMIT $1" : ""}) c
     ON CONFLICT DO NOTHING`,
    ...(limit ? [limit] : []),
  );
}

/** Disk space freed so far and what is left to do, for the dashboard. */
export async function compressionStats(db: Db) {
  const [row] = await db.$queryRawUnsafe<{ compressed: bigint; saved: bigint | null; eligible: bigint; queued: bigint }[]>(
    `SELECT
       (SELECT count(*) FROM "calls" WHERE "compressed_at" IS NOT NULL) AS "compressed",
       (SELECT sum("bytes_saved") FROM "calls" WHERE "compressed_at" IS NOT NULL) AS "saved",
       (SELECT count(*) FROM "calls" c WHERE ${compressible("c")}) AS "eligible",
       (SELECT count(*) FROM "jobs" WHERE "kind" = 'compress' AND "status" IN ('QUEUED', 'RUNNING')) AS "queued"`,
  );
  return {
    compressedCalls: Number(row?.compressed ?? 0),
    bytesSaved: Number(row?.saved ?? 0),
    eligibleCalls: Number(row?.eligible ?? 0),
    queuedJobs: Number(row?.queued ?? 0),
  };
}

// ---- Summaries (Milestone 5) -----------------------------------------------

/** Transcript summary columns, cleared whenever the transcript is replaced. */
const EMPTY_SUMMARY = {
  summary: null,
  actionItems: Prisma.DbNull,
  sentiment: null,
  tags: Prisma.DbNull,
  speakerRoles: Prisma.DbNull,
  summaryModel: null,
  summaryInputTokens: null,
  summaryOutputTokens: null,
  summaryCostUsd: null,
  summarizedAt: null,
  party: null,
  clarity: null,
};

/** Open = still to be paid for or being paid for: never a second paid job of the same kind for a call. */
const OPEN_JOB = ["QUEUED", "RUNNING", "WAITING_BUDGET"] as const;
export { ON_CLICK_PRIORITY };

/**
 * Once a call's text is final (transcribed, or translated): what AI to run on it. Automatic mode: the summary (the
 * score follows it). AI on click (Settings > AI): only what someone asked for, the summary and / or the score.
 */
async function queueAfterText(tx: Tx, callId: string, priority: number, opts: { summarize?: boolean; coaching?: boolean; onDemand?: boolean; internalSummaries?: boolean }) {
  if (!opts.onDemand) {
    // Between our own people: transcript and translation, and a summary only when Settings > AI says so.
    if (opts.summarize && (opts.internalSummaries || (await kindOfCall(tx, callId)) !== "INTERNAL")) await queueSummary(tx, callId, priority);
    return;
  }
  const c = await tx.call.findUnique({ where: { id: callId }, select: { summaryRequestedAt: true, scoreRequestedAt: true } });
  if (c?.summaryRequestedAt && opts.summarize) await queueSummary(tx, callId, Math.max(priority, ON_CLICK_PRIORITY));
  if (c?.scoreRequestedAt && opts.coaching) await queueScore(tx, callId, Math.max(priority, ON_CLICK_PRIORITY));
}

const scorable = async (tx: Tx, callId: string) => !(await whyNoScore(tx, [callId])).has(callId);

/** Queues a score job unless one is open (a score reads the transcript, not the summary). */
async function queueScore(tx: Tx, callId: string, priority: number): Promise<void> {
  const t = await tx.transcript.findUnique({ where: { callId }, select: { text: true, textEn: true, tag: true } });
  if (!t || t.tag || !(t.textEn ?? t.text ?? "").trim() || !(await scorable(tx, callId))) return;
  const open = await tx.job.findFirst({ where: { callId, kind: "score", status: { in: [...OPEN_JOB] } }, select: { id: true } });
  if (!open) await tx.job.create({ data: { callId, kind: "score", priority } });
}

/** Queues a summarize job for a call unless one is already queued (a running one is superseded by the caller). */
async function queueSummary(tx: Tx, callId: string, priority: number): Promise<void> {
  // Nothing said (empty transcript): no summary to make, so don't queue a job that can only fail.
  const t = await tx.transcript.findUnique({ where: { callId }, select: { text: true, textEn: true } });
  if (!t || !(t.textEn ?? t.text ?? "").trim()) return;
  const open = await tx.job.findFirst({ where: { callId, kind: "summarize", status: "QUEUED" }, select: { id: true } });
  if (!open) await tx.job.create({ data: { callId, kind: "summarize", priority } });
}

export const SENTIMENTS = ["positive", "neutral", "negative", "mixed"] as const;
export const SPEAKER_ROLES = ["Agent", "Customer", "Unknown"] as const;

export interface SummaryResult {
  model: string;
  summary: string;
  actionItems: string[];
  sentiment: (typeof SENTIMENTS)[number];
  tags: string[];
  speakerRoles: { speaker: string; role: (typeof SPEAKER_ROLES)[number] }[];
  party?: string | null | undefined;
  clarity?: number | null | undefined;
  usage?: TranslationUsage | undefined;
}

/**
 * Stores the summary for a summarize job this worker holds. Returns false if the lock was lost.
 * The Claude cost is recorded on the job either way (it counts toward the monthly cap).
 */
export async function completeSummary(
  db: Db,
  jobId: string,
  workerId: string,
  result: SummaryResult,
  opts: { score?: boolean; brief?: boolean } = {},
) {
  const cost = await recordTranslationCost(db, jobId, result.model, result.usage);
  return db.$transaction(async (tx) => {
    const job = await tx.job.findFirst({ where: { id: jobId, status: "RUNNING", lockedBy: workerId, kind: "summarize" } });
    if (!job) return false;
    const { count } = await tx.transcript.updateMany({
      where: { callId: job.callId },
      data: {
        summary: result.summary,
        actionItems: result.actionItems,
        sentiment: result.sentiment,
        tags: result.tags,
        speakerRoles: result.speakerRoles,
        party: await partyToKeep(tx, job.callId, result.party),
        clarity: result.clarity ?? null,
        summaryModel: result.model,
        summaryInputTokens: result.usage?.inputTokens ?? null,
        summaryOutputTokens: result.usage?.outputTokens ?? null,
        summaryCostUsd: cost,
        summarizedAt: new Date(),
      },
    });
    if (count !== 1) return false;
    await tx.job.update({ where: { id: job.id }, data: { status: "DONE", lockedAt: null, lastError: null, finishedAt: new Date() } });
    // AI scoring (SCORE_ENABLED) reads the summarized call; queued with the summary's priority.
    if (opts.score && (await scorable(tx, job.callId))) {
      // Any open score job (also one running or waiting for budget) covers it: never two paid score calls at once.
      const open = await tx.job.findFirst({
        where: { callId: job.callId, kind: "score", status: { in: ["QUEUED", "RUNNING", "WAITING_BUDGET"] } },
        select: { id: true },
      });
      if (!open) await tx.job.create({ data: { callId: job.callId, kind: "score", priority: job.priority } });
    } else if (opts.brief && !(await kindOfCall(tx, job.callId))) {
      // No score coming (coaching off, or a call that gets no score): the plan is built from the summary alone. Otherwise the score queues it.
      await queueBrief(tx, job.callId, job.priority);
    }
    return true;
  });
}

/**
 * Queues a summarize job (priority 0, so the worker batches them) for every transcript without a summary,
 * skipping calls whose English translation is still on its way (that queues the summary itself when enabled).
 */
export async function queueSummaryBackfill(db: Db, opts: { internalSummaries?: boolean } = {}): Promise<number> {
  const skip = opts.internalSummaries === false ? (await internalNumbers(db)).phones : [];
  return db.$executeRaw`
    INSERT INTO "jobs" ("id", "call_id", "kind", "priority", "status", "attempts", "run_after", "created_at", "updated_at")
    SELECT gen_random_uuid(), t."call_id", 'summarize', 0, 'QUEUED', 0, now(), now(), now()
    FROM "transcripts" t
    WHERE t."summary" IS NULL
      -- Retention blanks old transcripts; a Claude job on one would bump updated_at and re-sync an empty note to Zoho.
      AND t."text" <> ''
      AND NOT EXISTS (SELECT 1 FROM "calls" c WHERE c."id" = t."call_id" AND c."phone_e164" = ANY(${skip}))
      AND NOT EXISTS (
        SELECT 1 FROM "jobs" j
        WHERE j."call_id" = t."call_id" AND j."status" IN ('QUEUED', 'RUNNING')
          AND (j."kind" = 'summarize' OR (j."kind" = 'translate' AND t."text_en" IS NULL))
      )`;
}

// ---- AI call scoring (stage 3) ------------------------------------------------

export interface ScoreResult {
  model: string;
  overall: number;
  scriptAdherence: number | null;
  sentiment: (typeof SENTIMENTS)[number];
  objections: { objection: string; handled: boolean }[];
  nextStep: string | null;
  strengths: string[];
  improvements: string[];
  scriptId: string | null;
  usage?: TranslationUsage | undefined;
}

/**
 * Stores the score for a score job this worker holds (upsert: a re-score replaces it). Returns false if the lock was
 * lost. The Claude cost is recorded on the job either way (it counts toward the monthly cap).
 */
export async function completeScore(db: Db, jobId: string, workerId: string, result: ScoreResult, opts: { brief?: boolean } = {}) {
  const cost = await recordTranslationCost(db, jobId, result.model, result.usage);
  return db.$transaction(async (tx) => {
    const job = await tx.job.findFirst({ where: { id: jobId, status: "RUNNING", lockedBy: workerId, kind: "score" } });
    if (!job) return false;
    const data = {
      overall: result.overall,
      scriptAdherence: result.scriptAdherence,
      sentiment: result.sentiment,
      objections: result.objections,
      nextStep: result.nextStep,
      strengths: result.strengths,
      improvements: result.improvements,
      scriptId: result.scriptId,
      model: result.model,
      inputTokens: result.usage?.inputTokens ?? null,
      outputTokens: result.usage?.outputTokens ?? null,
      costUsd: cost,
    };
    await tx.callScore.upsert({ where: { callId: job.callId }, create: { callId: job.callId, ...data }, update: data });
    await tx.job.update({ where: { id: job.id }, data: { status: "DONE", lockedAt: null, lastError: null, finishedAt: new Date() } });
    // The next call plan uses this score's objections and improvements.
    if (opts.brief) await queueBrief(tx, job.callId, job.priority);
    return true;
  });
}

export type AiKind = "summary" | "score" | "transcript";
/**
 * done: already made (nothing paid). working: being made, or the call is being transcribed first.
 * Not possible: `reason` says why in plain words (no talk on the call, no recording, ...).
 */
export type AiRequestResult = { state: "done" | "working" } | { state: "unavailable"; reason: string };

/**
 * Someone clicked "Summarise" / "Score this call" (AI on click, Settings > AI). Never pays twice: a made result or an
 * open job is reported as it is. A call without a transcript keeps the request and its transcription is moved to the
 * front (priority ON_CLICK_PRIORITY, out of the budget wait); the summary / score follows once it is transcribed.
 */
export async function requestAi(db: Db, callId: string, kind: AiKind, opts: { translate: boolean }): Promise<AiRequestResult> {
  return db.$transaction(async (tx) => {
    // One request per call at a time, and only after a transcript being saved right now is committed: without the
    // lock two taps (phone + web, double tap) both queued a paid job, and a tap during the save re-ran a DONE
    // transcription (paying for the translation again).
    await tx.$queryRaw`SELECT 1 FROM "calls" WHERE "id" = ${callId}::uuid FOR UPDATE`;
    const call = await tx.call.findUnique({
      where: { id: callId },
      select: {
        status: true,
        skipReason: true,
        id: true,
        durationS: true,
        filePath: true,
        audioDeletedAt: true,
        transcript: { select: { text: true, textEn: true, tag: true, summary: true } },
        score: { select: { callId: true } },
      },
    });
    if (!call) return { state: "unavailable", reason: "Call not found." };
    const why = kind === "score" ? (await whyNoScore(tx, [callId])).get(callId) : undefined;
    if (why) return { state: "unavailable", reason: await noScoreText(tx, why) };
    if (kind === "transcript" ? call.transcript : kind === "summary" ? call.transcript?.summary : call.score) return { state: "done" };
    const jobKind = kind === "summary" ? "summarize" : "score";
    const open = (k: string) => tx.job.findFirst({ where: { callId, kind: k, status: { in: [...OPEN_JOB] } }, orderBy: { createdAt: "desc" }, select: { id: true, status: true } });
    const t = call.transcript;
    if (t) {
      if (t.tag || !(t.textEn ?? t.text ?? "").trim()) return { state: "unavailable", reason: "No conversation on this call (voicemail, ringing or silence)." };
    } else {
      if (call.status === "NO_RECORDING") return { state: "unavailable", reason: "No recording for this call." };
      // ON_TAP: an older call waiting for exactly this tap (Settings > AI); any other reason is a junk call.
      if (call.skipReason && call.skipReason !== ON_TAP) return { state: "unavailable", reason: "Too short or didn't connect, so it wasn't transcribed." };
      if (!call.filePath || call.audioDeletedAt) return { state: "unavailable", reason: "The recording isn't on the server." };
    }
    const at = new Date();
    await tx.call.update({
      where: { id: callId },
      data: {
        ...(kind === "summary" ? { summaryRequestedAt: at } : kind === "score" ? { scoreRequestedAt: at } : {}),
        ...(call.skipReason === ON_TAP ? { skipReason: null } : {}),
      },
    });
    const front = { status: "QUEUED" as const, priority: ON_CLICK_PRIORITY, runAfter: at };
    if (!t) {
      // Transcribe first, at the front of the queue; the summary / score is queued when the transcript is saved.
      const tj = await open("transcribe");
      if (tj) {
        if (tj.status !== "RUNNING") await tx.job.update({ where: { id: tj.id }, data: { ...front, lastError: null } });
      } else {
        const old = await tx.job.findFirst({ where: { callId, kind: "transcribe" }, orderBy: { createdAt: "desc" }, select: { id: true } });
        const fresh = { ...front, attempts: 0, lastError: null, externalRef: null, lockedAt: null, lockedBy: null, finishedAt: null };
        if (old) await tx.job.update({ where: { id: old.id }, data: fresh });
        else await tx.job.create({ data: { callId, priority: ON_CLICK_PRIORITY } });
        if (call.status === "FAILED") await tx.call.update({ where: { id: callId }, data: { status: "UPLOADED" } });
      }
      return { state: "working" };
    }
    if (kind === "transcript") return { state: "done" };
    // An English version on its way: the summary / score reads it, so it is queued after the translation.
    const tr = opts.translate && !t.textEn ? await open("translate") : null;
    if (tr) {
      if (tr.status !== "RUNNING") await tx.job.update({ where: { id: tr.id }, data: front });
      return { state: "working" };
    }
    const job = await open(jobKind);
    if (job) {
      if (job.status !== "RUNNING") await tx.job.update({ where: { id: job.id }, data: front });
    } else {
      await tx.job.create({ data: { callId, kind: jobKind, priority: ON_CLICK_PRIORITY } });
    }
    return { state: "working" };
  });
}

/** Queues a score job (priority 0) for every summarized call long enough to score, without a score or an open score job. */
export async function queueScoreBackfill(db: Db): Promise<number> {
  const { scoreMinSeconds: min, scoreMinClarity } = await scoreLimits(db);
  const { phones } = await internalNumbers(db);
  return db.$executeRaw`
    INSERT INTO "jobs" ("id", "call_id", "kind", "priority", "status", "attempts", "run_after", "created_at", "updated_at")
    SELECT gen_random_uuid(), t."call_id", 'score', 0, 'QUEUED', 0, now(), now(), now()
    FROM "transcripts" t
    JOIN "calls" c ON c."id" = t."call_id"
    WHERE t."summary" IS NOT NULL
      AND NOT (c."phone_e164" IS NOT NULL AND c."phone_e164" = ANY(${phones}))
      AND COALESCE(t."party", '') NOT IN ('COLLEAGUE', 'PERSONAL')
      AND COALESCE(t."clarity", 100) >= ${scoreMinClarity}
      AND (${min} <= 0 OR COALESCE(${talkSecondsSql("c", "t")}, ${min}) >= ${min})
      AND NOT EXISTS (SELECT 1 FROM "call_scores" s WHERE s."call_id" = t."call_id")
      AND NOT EXISTS (
        SELECT 1 FROM "jobs" j
        WHERE j."call_id" = t."call_id" AND j."kind" = 'score' AND j."status" IN ('QUEUED', 'RUNNING', 'WAITING_BUDGET')
      )`;
}

// ---- Next call plans (AI hints) -----------------------------------------------

/** Jobs that still count as "a brief is on its way" for a number. */
const OPEN_STATUSES = Prisma.raw(`('QUEUED', 'RUNNING', 'WAITING_BUDGET')`);

/**
 * Queues a brief job for the contact with this call's number. Nothing when the call has no number, no contact has
 * that number, the number is on the do-not-call list or a colleague's, or a brief job is already open for the number (a burst of
 * calls shares one job; it reads all of them when claimed). The job's call is the call that triggered it.
 * Returns true when a job was queued.
 */
export async function queueBrief(tx: Tx | Db, callId: string, priority: number): Promise<boolean> {
  const { internal } = await internalNumbers(tx);
  const call = await tx.call.findUnique({ where: { id: callId }, select: { phoneE164: true } });
  if (internal.has(phoneKey(call?.phoneE164) ?? "")) return false;
  const n = await tx.$executeRaw`
    INSERT INTO "jobs" ("id", "call_id", "kind", "priority", "status", "attempts", "run_after", "created_at", "updated_at")
    SELECT gen_random_uuid(), c."id", 'brief', ${priority}, 'QUEUED', 0, now(), now(), now()
    FROM "calls" c
    JOIN "contacts" ct ON ct."phone_e164" = c."phone_e164"
    WHERE c."id" = ${callId}::uuid
      AND NOT ${dncExistsSql("ct")}
      AND NOT EXISTS (
        SELECT 1 FROM "jobs" j JOIN "calls" jc ON jc."id" = j."call_id"
        WHERE j."kind" = 'brief' AND j."status" IN ${OPEN_STATUSES} AND jc."phone_e164" = c."phone_e164"
      )`;
  return n > 0;
}

/** True when a brief job is open for this number. */
export async function briefJobOpen(db: Tx | Db, phoneE164: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ one: number }[]>`
    SELECT 1 AS "one" FROM "jobs" j JOIN "calls" c ON c."id" = j."call_id"
    WHERE j."kind" = 'brief' AND j."status" IN ${OPEN_STATUSES} AND c."phone_e164" = ${phoneE164}
    LIMIT 1`;
  return rows.length > 0;
}

export const BRIEF_ITEM_KINDS = ["objection", "promise", "question"] as const;

export interface BriefResult {
  model: string;
  recap: string;
  openItems: { text: string; kind: (typeof BRIEF_ITEM_KINDS)[number] }[];
  opener: string;
  talkingPoints: string[];
  avoid: string[];
  goal: string;
  /** From the claimed context: the newest summarized call the plan read, and how many calls it read. */
  basedOnCallId?: string | null | undefined;
  callsUsed?: number | undefined;
  usage?: TranslationUsage | undefined;
}

/**
 * Stores the next call plan for the contact of a brief job this worker holds (upsert). Returns false if the lock
 * was lost. The Claude cost is recorded on the job either way (it counts toward the monthly cap).
 */
export async function completeBrief(db: Db, jobId: string, workerId: string, result: BriefResult) {
  const cost = await recordTranslationCost(db, jobId, result.model, result.usage);
  return db.$transaction(async (tx) => {
    const job = await tx.job.findFirst({ where: { id: jobId, status: "RUNNING", lockedBy: workerId, kind: "brief" } });
    if (!job) return false;
    const call = await tx.call.findUnique({ where: { id: job.callId }, select: { phoneE164: true } });
    const contact = call?.phoneE164
      ? await tx.contact.findUnique({ where: { phoneE164: call.phoneE164 }, select: { id: true } })
      : null;
    if (contact) {
      const data = {
        basedOnCallId: result.basedOnCallId ?? job.callId,
        callsUsed: result.callsUsed ?? 0,
        recap: result.recap,
        openItems: result.openItems,
        opener: result.opener,
        talkingPoints: result.talkingPoints,
        avoid: result.avoid,
        goal: result.goal,
        model: result.model,
        inputTokens: result.usage?.inputTokens ?? null,
        outputTokens: result.usage?.outputTokens ?? null,
        costUsd: cost,
      };
      await tx.contactBrief.upsert({ where: { contactId: contact.id }, create: { contactId: contact.id, ...data }, update: data });
    }
    // No contact any more (deleted meanwhile): nothing to store; the job is still done.
    await tx.job.update({ where: { id: job.id }, data: { status: "DONE", lockedAt: null, lastError: null, finishedAt: new Date() } });
    return true;
  });
}
