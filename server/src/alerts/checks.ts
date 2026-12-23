import type { Db } from "../db.js";
import { firefliesUsage } from "../fireflies/budget.js";
import type { LocalStorage } from "../storage/local.js";
import { type AlertSender, REPEAT_MS, resolveAlert, sendAlert } from "./cliq.js";
import { jobStats } from "./metrics.js";
import { nightlyDedupe } from "../calls/dedupe.js";
import { dailyPhoneReport } from "./dailyReport.js";
import { dailyCallingReport } from "./callingReport.js";
import { DEFAULT_THRESHOLDS, HEALTH_FRESH_MS, type RecordingThresholds, fewRecordings } from "../devices/health.js";
import { translationUsage } from "../translation/cost.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

export const CHECK_INTERVAL_MS = 5 * MIN;
export const WORKER_SILENT_MS = 10 * MIN;
export const FAILURE_RATE_PCT = 5;
/** Fewer finished jobs than this in the hour can't trip the failure-rate alert. */
export const FAILURE_MIN_JOBS = 10;
export const QUEUE_STALL_MS = 2 * HOUR;
export const DISK_PCT = 80;
export const PHONE_SILENT_MS = 48 * HOUR;
const FIREFLIES_THRESHOLDS = [80, 100] as const;
const CLAUDE_THRESHOLDS = [80, 100] as const;
const WORKER_SEEN_KEEP_MS = 7 * 24 * HOUR;

/** Admin-set alert numbers (Settings > Alerts / Phones). Each missing field keeps today's constant. */
export interface CheckSettings {
  phoneSilentHours?: number;
  repeatHours?: number;
  claudeBudgetPcts?: readonly number[];
  firefliesBudgetPcts?: readonly number[];
  recording?: RecordingThresholds;
}

export interface CheckResult {
  key: string;
  firing: boolean;
  /** Message while firing; also used (prefixed "Resolved:") when it clears. */
  text: string;
  /** false: send once per activation instead of every 6 h. */
  repeat?: boolean;
}

/** Records that a worker polled or heartbeated. Writes at most every 30 s per worker. */
export async function touchWorker(db: Db, workerId: string, now = new Date()) {
  await db.$executeRaw`
    INSERT INTO "worker_seen" ("worker_id", "last_seen_at") VALUES (${workerId}, ${now})
    ON CONFLICT ("worker_id") DO UPDATE SET "last_seen_at" = excluded."last_seen_at"
    WHERE "worker_seen"."last_seen_at" < ${new Date(now.getTime() - 30_000)}`;
}

async function workerCheck(db: Db, now: Date): Promise<CheckResult | null> {
  // Worker IDs change on restart, so the newest sighting of any worker counts.
  const newest = await db.workerSeen.findFirst({ orderBy: { lastSeenAt: "desc" } });
  // No worker has ever polled: unknown, so leave the alert state alone.
  if (!newest) return null;
  const silent = now.getTime() - newest.lastSeenAt.getTime() > WORKER_SILENT_MS;
  const mins = Math.round((now.getTime() - newest.lastSeenAt.getTime()) / MIN);
  return {
    key: "worker-down",
    firing: silent,
    text: silent ? `Worker down: no transcription worker has contacted the server for ${mins} min.` : "Worker is polling again.",
  };
}

async function firefliesChecks(db: Db, now: Date, levels: readonly number[]): Promise<CheckResult[]> {
  const ff = await firefliesUsage(db, now, levels);
  return [
    {
      key: "fireflies-blocked",
      firing: ff.blocked,
      text: ff.blocked
        ? `Fireflies hard stop until ${ff.blockedUntil}: ${ff.lastError ?? "limit reached"}. Transcription is paused.`
        : "Fireflies hard stop cleared.",
    },
    ...levels.map((t) => ({
      key: `fireflies-budget-${t}`,
      firing: ff.pct >= t,
      text: ff.pct >= t
        ? `Fireflies budget ${ff.pct}% used for ${ff.month} (${ff.usedMinutes + ff.reservedMinutes}/${ff.budgetMinutes} min, ${t}% threshold).`
        : `Fireflies budget back under ${t}% (${ff.pct}% for ${ff.month}).`,
      repeat: false,
    })),
  ];
}

async function queueChecks(db: Db, now: Date): Promise<CheckResult[]> {
  const hour = await jobStats(db, HOUR, now);
  const total = hour.done + hour.failed;
  const failing = total >= FAILURE_MIN_JOBS && hour.failureRatePct > FAILURE_RATE_PCT;

  // Stalled: runnable QUEUED transcribe jobs (not budget-deferred, not in backoff) have waited
  // 2 h and no transcribe job finished meanwhile. Translate jobs are ignored both ways.
  const stallCutoff = new Date(now.getTime() - QUEUE_STALL_MS);
  const [oldestRunnable, finishedRecently, runnable] = await Promise.all([
    db.job.findFirst({ where: { kind: "transcribe", status: "QUEUED", runAfter: { lte: stallCutoff } }, select: { id: true } }),
    db.job.count({ where: { kind: "transcribe", status: "DONE", finishedAt: { gt: stallCutoff, lte: now } } }),
    db.job.count({ where: { kind: "transcribe", status: "QUEUED", runAfter: { lte: now } } }),
  ]);
  const stalled = !!oldestRunnable && finishedRecently === 0;
  return [
    {
      key: "job-failure-rate",
      firing: failing,
      text: failing
        ? `Job failures: ${hour.failed} of ${total} transcription jobs failed in the last hour (${hour.failureRatePct}%).`
        : "Transcription failure rate is back to normal.",
    },
    {
      key: "queue-stalled",
      firing: stalled,
      text: stalled
        ? `Queue not moving: ${runnable} transcription jobs are queued and none finished in the last ${QUEUE_STALL_MS / HOUR} h.`
        : "Queue is moving again.",
    },
  ];
}

async function diskCheck(storage: LocalStorage): Promise<CheckResult | null> {
  try {
    const d = await storage.diskUsage();
    if (!(d.totalBytes > 0)) return null; // bogus probe: leave the alert as it was
    const pct = Math.round((1 - d.freeBytes / d.totalBytes) * 100);
    const gb = (d.freeBytes / 1024 ** 3).toFixed(1);
    return {
      key: "disk",
      firing: pct > DISK_PCT,
      text: pct > DISK_PCT ? `Server disk ${pct}% full (${gb} GB free).` : `Server disk back to ${pct}% used.`,
    };
  } catch {
    return null; // probe failed: leave the alert as it was
  }
}

async function phoneCheck(db: Db, now: Date, silentMs: number): Promise<CheckResult> {
  const cutoff = new Date(now.getTime() - silentMs);
  const silent = await db.device.findMany({
    where: {
      revokedAt: null,
      user: { active: true },
      // Includes phones that registered but never checked in.
      OR: [{ lastSeenAt: { lt: cutoff } }, { lastSeenAt: null, createdAt: { lt: cutoff } }],
    },
    orderBy: { lastSeenAt: { sort: "asc", nulls: "first" } },
    select: { model: true, user: { select: { name: true, email: true } } },
  });
  const names = silent.slice(0, 10).map((d) => `${d.user.name ?? d.user.email} (${d.model ?? "phone"})`);
  const more = silent.length > names.length ? ` and ${silent.length - names.length} more` : "";
  return {
    key: "phones-silent",
    firing: silent.length > 0,
    text: silent.length > 0
      ? `${silent.length} phone(s) not seen for ${silentMs / HOUR} h: ${names.join(", ")}${more}.`
      : "All phones have checked in.",
  };
}

/** Phones with many calls but no recordings found: auto-record is probably off. */
async function noRecordingsCheck(db: Db, now: Date, t: RecordingThresholds): Promise<CheckResult> {
  const rows = await db.device.findMany({
    where: { revokedAt: null, user: { active: true }, calls7d: { gt: t.flagNoRecCalls }, recordings7d: 0,
      lastSeenAt: { gte: new Date(now.getTime() - HEALTH_FRESH_MS) } },
    select: { model: true, calls7d: true, user: { select: { name: true, email: true } } },
  });
  const names = rows.slice(0, 10).map((d) => `${d.user.name ?? d.user.email} (${d.model ?? "phone"}, ${d.calls7d} calls)`);
  const more = rows.length > names.length ? ` and ${rows.length - names.length} more` : "";
  return {
    key: "calls-no-recordings",
    firing: rows.length > 0,
    text: rows.length > 0
      ? `${rows.length} phone(s) made calls this week but no recordings were found (check auto-record): ${names.join(", ")}${more}.`
      : "Every phone with calls is finding recordings again.",
  };
}

/** Phones recording only some of their calls (e.g. one SIM, or auto-record turned off partway through the week). */
async function fewRecordingsCheck(db: Db, now: Date, t: RecordingThresholds): Promise<CheckResult> {
  const candidates = await db.device.findMany({
    where: { revokedAt: null, user: { active: true }, calls7d: { gte: t.flagLowRecMinCalls }, recordings7d: { gt: 0 },
      lastSeenAt: { gte: new Date(now.getTime() - HEALTH_FRESH_MS) } },
    select: { model: true, calls7d: true, recordings7d: true, standbyBucket: true, lastSeenAt: true, user: { select: { name: true, email: true } } },
  });
  const rows = candidates.filter((d) => fewRecordings(d, now, t));
  const names = rows.slice(0, 10).map((d) => `${d.user.name ?? d.user.email} (${d.model ?? "phone"}, ${d.recordings7d} of ${d.calls7d} calls recorded)`);
  const more = rows.length > names.length ? ` and ${rows.length - names.length} more` : "";
  return {
    key: "few-recordings",
    firing: rows.length > 0,
    text: rows.length > 0
      ? `${rows.length} phone(s) recorded under ${t.flagLowRecPct}% of their calls this week (check auto-record is on for every SIM): ${names.join(", ")}${more}.`
      : "Every phone is recording most of its calls again.",
  };
}

/** Claude translation spend vs. its monthly cap (warning levels; 100% = translations paused). */
async function claudeSpendChecks(db: Db, now: Date, levels: readonly number[]): Promise<CheckResult[]> {
  const u = await translationUsage(db, now);
  return levels.map((t) => {
    // 100% follows the same unrounded test that pauses translations, so the alert never says "paused" early.
    const firing = t === 100 ? u.capped : u.pct >= t;
    const tail = t === 100 ? " English translations are paused until next month or a higher cap." : "";
    return {
      key: `claude-spend-${t}`,
      firing,
      text: firing
        ? `Claude translation spend ${u.pct}% of the cap for ${u.month} (USD ${u.spentUsd} of ${u.budgetUsd}).${tail}`
        : `Claude translation spend back under ${t}% (${u.pct}% for ${u.month}).`,
      repeat: false,
    };
  });
}

/** Evaluates every check. A check that errors is skipped (its alert state is left alone). */
export async function evaluateChecks(db: Db, storage: LocalStorage, now = new Date(), cfg: CheckSettings = {}): Promise<CheckResult[]> {
  const rec = cfg.recording ?? DEFAULT_THRESHOLDS;
  const parts = await Promise.all([
    workerCheck(db, now).catch(() => null),
    firefliesChecks(db, now, cfg.firefliesBudgetPcts ?? FIREFLIES_THRESHOLDS).catch(() => []),
    queueChecks(db, now).catch(() => []),
    diskCheck(storage),
    phoneCheck(db, now, cfg.phoneSilentHours != null ? cfg.phoneSilentHours * HOUR : PHONE_SILENT_MS).catch(() => null),
    noRecordingsCheck(db, now, rec).catch(() => null),
    fewRecordingsCheck(db, now, rec).catch(() => null),
    claudeSpendChecks(db, now, cfg.claudeBudgetPcts ?? CLAUDE_THRESHOLDS).catch(() => []),
  ]);
  return parts.flat().filter((c): c is CheckResult => c !== null);
}

const LEVEL_PREFIXES = [
  { prefix: "fireflies-budget-", name: "Fireflies budget" },
  { prefix: "claude-spend-", name: "Claude translation spend" },
] as const;

/**
 * Budget warning levels an admin removed while their alert was active: nothing checks those keys any more, so close
 * them here (otherwise they'd stay active forever and stay silent if the level came back). Only for a family whose
 * check ran this pass, so a check that errored never closes its alerts.
 */
async function resolveRemovedLevels(db: Db, send: AlertSender, results: CheckResult[], now: Date) {
  const keys = new Set(results.map((r) => r.key));
  for (const { prefix, name } of LEVEL_PREFIXES) {
    if (![...keys].some((k) => k.startsWith(prefix))) continue;
    const stale = await db.alertState.findMany({ where: { active: true, key: { startsWith: prefix } }, select: { key: true } });
    for (const { key } of stale) {
      if (keys.has(key)) continue;
      await resolveAlert(db, send, key, `${name} warning at ${key.slice(prefix.length)}% removed in Settings.`, now);
    }
  }
}

/** One alert pass: raise firing checks, resolve cleared ones. */
export async function runChecks(db: Db, storage: LocalStorage, send: AlertSender, now = new Date(), cfg: CheckSettings = {}) {
  const results = await evaluateChecks(db, storage, now, cfg);
  const repeatMs = cfg.repeatHours != null ? cfg.repeatHours * HOUR : REPEAT_MS;
  for (const c of results) {
    if (c.firing) await sendAlert(db, send, c.key, c.text, now, { repeat: c.repeat ?? true, repeatMs });
    else await resolveAlert(db, send, c.key, c.text, now);
  }
  await resolveRemovedLevels(db, send, results, now);
  // Prune old worker IDs but always keep the newest, so a long outage keeps alerting.
  await db.$executeRaw`
    DELETE FROM "worker_seen" WHERE "last_seen_at" < ${new Date(now.getTime() - WORKER_SEEN_KEEP_MS)}
      AND "worker_id" NOT IN (SELECT "worker_id" FROM "worker_seen" ORDER BY "last_seen_at" DESC LIMIT 1)`;
  return results;
}

/** What one loop pass needs; each getter is read on every pass, so Settings changes apply without a restart. */
export interface AlertLoopOptions {
  /** Where alerts go right now; null = alerts and daily reports are off (Settings > Alerts). */
  sender: () => Promise<AlertSender | null>;
  /** Alert numbers and report times (Settings > Alerts). */
  settings?: () => Promise<
    CheckSettings & { callingReport?: { enabled: boolean; hour: number }; systemReport?: { enabled: boolean; hour: number }; ownerCheck?: { enabled: boolean; days: number; minCalls: number } }
  >;
  /** Nightly wrong-recording repair options; checked on each pass (Settings > Privacy & data). */
  repair?: () => Promise<Parameters<typeof nightlyDedupe>[3]>;
  onError: (err: unknown) => void;
  log?: (msg: string) => void;
}

/**
 * One pass: alerts and daily reports when a sender is configured, then the nightly repairs (always: they must run
 * even with alerts off). Returns whether alerts ran.
 */
export async function alertTick(db: Db, storage: LocalStorage, o: AlertLoopOptions, now = new Date()): Promise<boolean> {
  const log = o.log ?? (() => {});
  let sent = false;
  try {
    const send = await o.sender();
    if (send) {
      const cfg = (await o.settings?.()) ?? {};
      await runChecks(db, storage, send, now, cfg);
      await dailyPhoneReport(db, send, now, cfg.systemReport).catch(() => false);
      await dailyCallingReport(db, send, now, { ...cfg.callingReport, ownerCheck: cfg.ownerCheck }).catch(() => false);
      sent = true;
    }
  } catch (err) {
    o.onError(err);
  }
  try {
    await nightlyDedupe(db, log, now, await o.repair?.());
  } catch (err) {
    o.onError(err);
  }
  return sent;
}

/** Starts the 5-minute alert + nightly repair loop (main.ts only). Always runs; returns a stop function. */
export function startAlertLoop(db: Db, storage: LocalStorage, o: AlertLoopOptions): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await alertTick(db, storage, o);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), CHECK_INTERVAL_MS);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
