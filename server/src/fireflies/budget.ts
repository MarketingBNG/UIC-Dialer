import type { Db } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { getFirefliesState, isBlocked, saveFirefliesState, type FirefliesState } from "./settings.js";
import { MAX_IN_FLIGHT, ON_CLICK_PRIORITY, RECHECK_MS, inFlight } from "./waiting.js";

type Tx = Prisma.TransactionClient;

/** Retry delay for gates an admin has to open (disabled, batch gate). */
export const GATE_RETRY_MS = 3600_000;
/** RESERVED rows untouched this long belong to a dead job; they're settled automatically. */
const STALE_RESERVATION_HOURS = 6;
/** Bytes/second assumed when a call has no duration. Low on purpose: overestimates minutes. */
export const ESTIMATE_BYTES_PER_S = 2000;
export const ALERT_THRESHOLDS = [50, 80, 100] as const;

export const monthKey = (d = new Date()) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
export const nextMonthStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));

/** Whole minutes Fireflies will count for a call (rounded up, at least 1). */
export function estimateMinutes(durationS: number | null, fileSize: bigint | number | null): number {
  const seconds = durationS && durationS > 0 ? durationS : Number(fileSize ?? 0) / ESTIMATE_BYTES_PER_S;
  return Math.max(1, Math.ceil(seconds / 60));
}

async function monthTotals(tx: Tx | Db, month: string) {
  const rows = await tx.$queryRaw<{ used: bigint | null; reserved: bigint | null }[]>`
    SELECT
      sum(CASE WHEN "status" = 'COMMITTED' THEN coalesce("actual_minutes", "minutes") END) AS "used",
      sum(CASE WHEN "status" = 'RESERVED' THEN "minutes" END) AS "reserved"
    FROM "fireflies_reservations" WHERE "month" = ${month}`;
  return { used: Number(rows[0]?.used ?? 0), reserved: Number(rows[0]?.reserved ?? 0) };
}

/** Backlog/import calls ever sent (or being sent) to Fireflies; compared with approvedBacklogCount. */
const backlogSent = (tx: Tx | Db) => tx.firefliesReservation.count({ where: { live: false, status: { not: "RELEASED" } } });

async function settleStale(tx: Tx) {
  const cutoff = new Date(Date.now() - STALE_RESERVATION_HOURS * 3600_000);
  // Uploaded but never finalized: Fireflies counted it, so keep it as used.
  await tx.firefliesReservation.updateMany({
    where: { status: "RESERVED", updatedAt: { lt: cutoff }, uploadedAt: { not: null } },
    data: { status: "COMMITTED" },
  });
  await tx.firefliesReservation.updateMany({
    where: { status: "RESERVED", updatedAt: { lt: cutoff }, uploadedAt: null },
    data: { status: "RELEASED" },
  });
}

/** Puts a job back in the queue without spending an attempt. */
async function deferJob(tx: Tx, jobId: string, callId: string, reason: string, until: Date) {
  await tx.$executeRaw`
    UPDATE "jobs" SET "status" = 'WAITING_BUDGET', "attempts" = greatest("attempts" - 1, 0),
      "locked_at" = NULL, "locked_by" = NULL, "run_after" = ${until},
      "last_error" = ${`WAITING_BUDGET: ${reason}`}, "updated_at" = now()
    WHERE "id" = ${jobId}::uuid`;
  await tx.call.update({ where: { id: callId }, data: { status: "UPLOADED" } });
}

/** An upload with no transcript after this long is treated as lost by Fireflies. Fireflies returns only ~200 calls an hour
 * and can lag for hours, so this is well past normal slowness: a re-upload is paid for again. */
export const REUPLOAD_AFTER_MS = 6 * 3600_000;
/** Re-uploads per call; each one is paid for again. */
export const MAX_REUPLOADS = 1;

export type RefusalReason = "DISABLED" | "BLOCKED" | "BATCH_GATE" | "BUDGET" | "IN_FLIGHT";

/** A new (LIVE) call refused for lack of a Fireflies slot checks again this soon (the backlog: RECHECK_MS). */
export const LIVE_RECHECK_MS = 2 * 60_000;

/** Fireflies slots the backlog leaves for new calls: a quarter of the limit (at least 2), never all of them. */
export const liveSlots = (maxInFlight: number) => Math.max(0, Math.min(maxInFlight - 1, Math.max(2, Math.ceil(maxInFlight / 4))));

/** A new (or tapped) call is waiting for a Fireflies slot (refused IN_FLIGHT): the backlog takes no slot until it has one. */
async function liveWaitingForSlot(tx: Tx): Promise<boolean> {
  const rows = await tx.$queryRaw<{ one: number }[]>`
    SELECT 1 AS one FROM "jobs" j JOIN "calls" c ON c."id" = j."call_id"
    WHERE j."kind" = 'transcribe' AND j."status" = 'WAITING_BUDGET' AND j."last_error" LIKE 'WAITING_BUDGET: IN_FLIGHT%'
      AND (c."source" = 'LIVE' OR j."priority" >= ${ON_CLICK_PRIORITY})
    LIMIT 1`;
  return rows.length > 0;
}

export type ReserveResult =
  | { status: "lost" }
  | {
      status: "reserved";
      reservationId: string;
      minutes: number;
      uploaded: boolean;
      transcriptId: string | null;
      deleteAfterFetch: boolean;
    }
  | { status: "refused"; reason: RefusalReason; retryAt: Date; message: string };

/**
 * Reserves Fireflies minutes for the call behind a job this worker holds.
 * Serialized with an advisory lock so concurrent workers can't overspend.
 * On refusal the job is deferred (WAITING_BUDGET) and keeps its attempts.
 */
export async function reserveForJob(
  db: Db, jobId: string, workerId: string, now = new Date(), maxInFlight = MAX_IN_FLIGHT,
): Promise<ReserveResult> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('uic:fireflies-budget'))`;
    const job = await tx.job.findFirst({
      where: { id: jobId, status: "RUNNING", lockedBy: workerId },
      include: { call: { select: { id: true, source: true, durationS: true, fileSize: true } } },
    });
    if (!job) return { status: "lost" } as const;
    await settleStale(tx);
    const state = await getFirefliesState(tx);

    // A retry of a job that already reserved (maybe already uploaded) reuses that reservation.
    // An already-uploaded call is never uploaded (and paid for) again, even if its row was
    // settled to COMMITTED meanwhile (stale settle, or parked by a hard stop until next month).
    let existing =
      (await tx.firefliesReservation.findFirst({ where: { callId: job.callId, uploadedAt: { not: null } }, orderBy: { createdAt: "desc" } })) ??
      (await tx.firefliesReservation.findFirst({ where: { callId: job.callId, status: "RESERVED" } }));
    if (existing?.uploadedAt && now.getTime() - existing.uploadedAt.getTime() > REUPLOAD_AFTER_MS) {
      // Uploaded long ago and still no transcript (the job keeps timing out): Fireflies lost it. Send it once
      // more. The old upload stays counted as used (COMMITTED); uploadedAt is cleared so it no longer blocks.
      const reuploads = await tx.firefliesReservation.count({ where: { callId: job.callId, status: "COMMITTED", uploadedAt: null } });
      if (reuploads < MAX_REUPLOADS) {
        await tx.firefliesReservation.update({ where: { id: existing.id }, data: { status: "COMMITTED", uploadedAt: null } });
        existing = await tx.firefliesReservation.findFirst({ where: { callId: job.callId, status: "RESERVED" } });
      }
    }
    if (existing) {
      if (existing.status === "RESERVED") {
        await tx.firefliesReservation.update({ where: { id: existing.id }, data: { updatedAt: now } });
      }
      return reserved(existing, state);
    }

    const refuse = async (reason: RefusalReason, retryAt: Date, message: string) => {
      await deferJob(tx, job.id, job.callId, `${reason} ${message}`, retryAt);
      return { status: "refused", reason, retryAt, message } as const;
    };

    if (!state.enabled) return refuse("DISABLED", new Date(now.getTime() + GATE_RETRY_MS), "Fireflies sending is disabled");
    if (isBlocked(state, now)) {
      return refuse("BLOCKED", new Date(state.blockedUntil!), `Fireflies hard stop: ${state.lastError ?? "limit reached"}`);
    }

    const live = job.call.source === "LIVE";
    // A tapped older call (Summarise / Score / Transcribe) was asked for by name: the backlog cap is for the automatic
    // backlog, and with older calls transcribed only on tap it is usually used up, so the tap would wait forever.
    if (!live && job.priority < ON_CLICK_PRIORITY) {
      const sent = await backlogSent(tx);
      if (sent >= state.approvedBacklogCount) {
        return refuse("BATCH_GATE", new Date(now.getTime() + GATE_RETRY_MS),
          `${sent}/${state.approvedBacklogCount} approved backlog calls sent; raise approvedBacklogCount`);
      }
    }

    // New calls come first. The backlog (tens of thousands of older calls) used to take every slot the moment one
    // freed, while new calls slept 15 min between checks: today's calls waited days. Now the backlog leaves a
    // share of the slots free and takes none while a new call is waiting for one, and new calls check every 2 min.
    const waiting = await inFlight(tx);
    // An older call someone tapped Summarise / Score for goes with the new calls (they are waiting for it).
    if (live || job.priority >= ON_CLICK_PRIORITY) {
      if (waiting >= maxInFlight) {
        return refuse("IN_FLIGHT", new Date(now.getTime() + LIVE_RECHECK_MS), `${waiting} calls already with Fireflies; waiting for them first`);
      }
    } else {
      const keep = liveSlots(maxInFlight);
      if (waiting >= maxInFlight - keep) {
        return refuse("IN_FLIGHT", new Date(now.getTime() + RECHECK_MS),
          `${waiting} calls already with Fireflies (${keep} slots kept for new calls); waiting for them first`);
      }
      if (await liveWaitingForSlot(tx)) {
        return refuse("IN_FLIGHT", new Date(now.getTime() + RECHECK_MS), "new calls are waiting for a Fireflies slot; they go first");
      }
    }

    const minutes = estimateMinutes(job.call.durationS, job.call.fileSize);
    const month = monthKey(now);
    const { used, reserved: held } = await monthTotals(tx, month);
    const limit = live ? state.budgetMinutes : Math.floor((state.budgetMinutes * (100 - state.liveReservePct)) / 100);
    if (used + held + minutes > limit) {
      return refuse("BUDGET", nextMonthStart(now),
        `${used + held}+${minutes} min would exceed the ${live ? "monthly" : "backlog"} limit of ${limit} min (${month})`);
    }
    const row = await tx.firefliesReservation.create({ data: { callId: job.callId, month, minutes, live } });
    return reserved(row, state);
  });
}

function reserved(
  r: { id: string; minutes: number; uploadedAt: Date | null; transcriptId: string | null },
  state: FirefliesState,
): ReserveResult {
  return {
    status: "reserved",
    reservationId: r.id,
    minutes: r.minutes,
    uploaded: !!r.uploadedAt,
    transcriptId: r.transcriptId,
    deleteAfterFetch: state.deleteAfterFetch,
  };
}

/** The worker handed the file to Fireflies: from now on the minutes count even if the job fails. */
export async function markUploaded(db: Db, reservationId: string, transcriptId?: string) {
  const { count } = await db.firefliesReservation.updateMany({
    where: { id: reservationId, status: "RESERVED" },
    data: { uploadedAt: new Date(), ...(transcriptId ? { transcriptId } : {}) },
  });
  return count === 1;
}

/** Settles a reservation: uploaded ones become used (actual minutes when known), others are released. */
export async function finalizeReservation(db: Db, reservationId: string, actualMinutes?: number) {
  const r = await db.firefliesReservation.findUnique({ where: { id: reservationId } });
  if (!r || r.status === "RELEASED") return false;
  if (r.status === "COMMITTED") {
    // Settled earlier (stale settle); still record the real minutes once known.
    if (actualMinutes === undefined) return false;
    await db.firefliesReservation.update({ where: { id: r.id }, data: { actualMinutes } });
    return true;
  }
  await db.firefliesReservation.update({
    where: { id: r.id },
    data: r.uploadedAt
      ? { status: "COMMITTED", actualMinutes: actualMinutes ?? null }
      : { status: "RELEASED" },
  });
  return true;
}

/**
 * Hard stop after a Fireflies quota/plan/payment error: no more sends until the
 * month rolls over or an admin clears it. The job is deferred, not failed.
 */
export async function blockFireflies(db: Db, error: string, job?: { jobId: string; workerId: string }, now = new Date()) {
  const until = nextMonthStart(now);
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('uic:fireflies-budget'))`;
    const state = await getFirefliesState(tx);
    await saveFirefliesState(tx, {
      ...state,
      blockedUntil: until.toISOString(),
      lastError: error.slice(0, 1000),
      lastErrorAt: now.toISOString(),
    });
    if (job) {
      const held = await tx.job.findFirst({ where: { id: job.jobId, status: "RUNNING", lockedBy: job.workerId } });
      if (held) await deferJob(tx, held.id, held.callId, `BLOCKED ${error.slice(0, 500)}`, until);
    }
  });
  return until;
}

export async function firefliesUsage(db: Db, now = new Date(), alertThresholds: readonly number[] = ALERT_THRESHOLDS) {
  const state = await getFirefliesState(db);
  const month = monthKey(now);
  const [{ used, reserved }, sent, waiting] = await Promise.all([
    monthTotals(db, month),
    backlogSent(db),
    db.job.count({ where: { status: "WAITING_BUDGET" } }),
  ]);
  const pct = state.budgetMinutes > 0 ? Math.round(((used + reserved) / state.budgetMinutes) * 1000) / 10 : 100;
  return {
    month,
    enabled: state.enabled,
    budgetMinutes: state.budgetMinutes,
    liveReservePct: state.liveReservePct,
    usedMinutes: used,
    reservedMinutes: reserved,
    pct,
    thresholds: alertThresholds.filter((t) => pct >= t),
    approvedBacklogCount: state.approvedBacklogCount,
    backlogSent: sent,
    deleteAfterFetch: state.deleteAfterFetch,
    blocked: isBlocked(state, now),
    blockedUntil: isBlocked(state, now) ? state.blockedUntil : null,
    lastError: state.lastError,
    lastErrorAt: state.lastErrorAt,
    waitingBudgetJobs: waiting,
  };
}
