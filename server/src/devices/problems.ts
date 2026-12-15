import { z } from "zod";

/**
 * What a phone reports about itself in its heartbeat, for troubleshooting (all optional: older apps send none).
 * Stored as-is in devices.diag.
 */
export const Diag = z.object({
  /** The app's versionCode (compared with the published one). */
  versionCode: z.number().int().min(0).max(100_000_000).nullish(),
  /** The Today tiles as last loaded on this phone, and when. */
  shownCalls: z.number().int().min(0).max(100_000).nullish(),
  shownTalkS: z.number().int().min(0).max(10_000_000).nullish(),
  shownAt: z.iso.datetime().nullish(),
  /** Recordings waiting to upload: today's kind (new) and older-recordings kind. */
  pendingNew: z.number().int().min(0).max(10_000_000).nullish(),
  pendingOld: z.number().int().min(0).max(10_000_000).nullish(),
  /** Recordings the phone decided not to upload in the last 7 days, by reason. */
  skipped7d: z.record(z.string().max(120), z.number().int().min(0).max(10_000_000)).nullish(),
  /** What the updater last did, and when. */
  updateResult: z.string().max(200).nullish(),
  updateCheckAt: z.iso.datetime().nullish(),
  /** The last request the server refused ("GET /v1/me/today: 500"), and when. */
  apiError: z.string().max(200).nullish(),
  apiErrorAt: z.iso.datetime().nullish(),
  /** The rep tapped "Send report" in the app: when, and what they wrote (may be empty). Sent for 24 hours. */
  reportAt: z.iso.datetime().nullish(),
  reportNote: z.string().max(300).nullish(),
  /** Every step the phone's updater took, oldest first: "2026-12-08T10:03:13Z Installing v1.0.19". */
  updateLog: z.array(z.string().max(260)).max(40).nullish(),
  /** Extra recording folders unticked in the phone's setup (company folders can't be switched off). */
  excludedFolders: z.array(z.string().max(200)).max(50).nullish(),
  /** Extra folders the phone's setup scan found and ticked. */
  foundFolders: z.array(z.string().max(200)).max(50).nullish(),
  /** Recording files the phone's scan sees in its folders (last 7 days). */
  seen7d: z.number().int().min(0).max(10_000_000).nullish(),
  /** Folders audio files from the last 7 days are in, anywhere on the phone, with counts (top 10). */
  audioFolders7d: z
    .record(z.string().max(200), z.number().int().min(0).max(10_000_000))
    .refine((o) => Object.keys(o).length <= 20)
    .nullish(),
});
export type Diag = z.infer<typeof Diag>;

/** Reads a stored devices.diag value; anything unreadable is "nothing reported". */
export function readDiag(raw: unknown): Diag {
  const p = Diag.safeParse(raw ?? {});
  return p.success ? p.data : {};
}

export interface Problem {
  /** danger / warning = something to fix; info = context that explains the numbers. */
  level: "danger" | "warning" | "info";
  text: string;
}

export interface ProblemInput {
  appVersion: string | null;
  pendingCount: number;
  gaveUpCount: number | null;
  uploadError: string | null;
  diag: unknown;
}

export interface ProblemContext {
  now: Date;
  /** The published app, when there is one. */
  latest: { versionCode: number; versionName: string } | null;
  /** Calls the server had for this user today at the moment the phone loaded its tiles; null = not known. */
  serverCallsAtShown: number | null;
  /** settings.calling.flagWaiting. */
  flagWaiting: number;
}

const IST_MS = 330 * 60_000;
const istDayKey = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
const istTime = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(11, 16);
const n = (v: number) => v.toLocaleString("en-IN");

/** True when the phone's tiles were loaded today (IST): only then can they be compared with today's count. */
export function shownToday(diag: Diag, now: Date): Date | null {
  if (!diag.shownAt || diag.shownCalls == null) return null;
  const at = new Date(diag.shownAt);
  return istDayKey(at) === istDayKey(now) ? at : null;
}

/** Plain-words problems for one phone (Health page). Pure: everything it needs is passed in. */
export function phoneProblems(d: ProblemInput, ctx: ProblemContext): Problem[] {
  const diag = readDiag(d.diag);
  const out: Problem[] = [];

  // The rep asked for help from the app in the last 24 hours.
  if (diag.reportAt) {
    const sent = new Date(diag.reportAt);
    const age = ctx.now.getTime() - sent.getTime();
    if (age >= 0 && age < 86_400_000) {
      const day = istDayKey(sent) === istDayKey(ctx.now) ? "" : " yesterday";
      const note = diag.reportNote?.trim();
      out.push({ level: "danger", text: `Report sent from the phone at ${istTime(sent)}${day}${note ? `: "${note}"` : " (no message)"}` });
    }
  }

  // Tiles: the phone showed fewer calls than the server already had at that moment.
  const at = shownToday(diag, ctx.now);
  if (at && ctx.serverCallsAtShown != null && diag.shownCalls! < ctx.serverCallsAtShown) {
    out.push({
      level: "danger",
      text: `App showed ${n(diag.shownCalls!)} calls at ${istTime(at)} but the server had ${n(ctx.serverCallsAtShown)}`,
    });
  }

  // Old version, and what the updater last said about it.
  if (ctx.latest) {
    const old = diag.versionCode != null ? diag.versionCode < ctx.latest.versionCode : d.appVersion != null && d.appVersion !== ctx.latest.versionName;
    if (old) {
      const why = diag.updateResult && diag.updateResult !== "Up to date" ? `. Updater: ${diag.updateResult}` : "";
      out.push({ level: "warning", text: `Old app version ${d.appVersion ?? "?"} (latest is ${ctx.latest.versionName})${why}` });
    }
  }

  if (d.pendingCount > ctx.flagWaiting) {
    const split = diag.pendingNew != null && diag.pendingOld != null ? ` (${n(diag.pendingNew)} new, ${n(diag.pendingOld)} older recordings)` : "";
    out.push({ level: "warning", text: `${n(d.pendingCount)} recordings waiting to upload${split}` });
  }
  if (d.uploadError) out.push({ level: "danger", text: `Uploads failing: ${d.uploadError}` });
  if (d.gaveUpCount) out.push({ level: "warning", text: `${n(d.gaveUpCount)} recordings given up after 5 tries` });

  if (diag.apiError && diag.apiErrorAt && istDayKey(new Date(diag.apiErrorAt)) === istDayKey(ctx.now)) {
    out.push({ level: "info", text: `Last refused request at ${istTime(new Date(diag.apiErrorAt))}: ${diag.apiError}` });
  }
  // Recording folders: switched off on this phone, or recordings saved somewhere the app doesn't look.
  if (diag.excludedFolders?.length) {
    out.push({ level: "warning", text: `Extra recording folder switched off in this phone's app setup: ${diag.excludedFolders.join(", ")}` });
  }
  const audio = Object.entries(diag.audioFolders7d ?? {}).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1]);
  if (diag.seen7d === 0 && audio.length) {
    out.push({
      level: "danger",
      text: `The app sees no recordings in its folders. Audio from the last 7 days is in: ${audio.slice(0, 5).map(([f, c]) => `${f} (${n(c)})`).join(", ")}`,
    });
  }

  const skips = Object.entries(diag.skipped7d ?? {}).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1]);
  if (skips.length) out.push({ level: "info", text: `Not uploaded in 7 days: ${skips.map(([r, c]) => `${n(c)} × ${r}`).join("; ")}` });
  return out;
}

/** The phone reloads a moment before the server finishes saving a call, so arrivals this close don't count. */
const ARRIVAL_GRACE_MS = 3 * 60_000;

type ArrivalDb = {
  call: { findMany(args: object): Promise<{ userId: string; createdAt: Date }[]> };
  activity: { findMany(args: object): Promise<{ userId: string; createdAt: Date }[]> };
};

/**
 * For each user: when each of today's (IST) counted calls reached the server. Same rows as /v1/me/today counts:
 * the calls table, plus CALL activities not linked to a call row.
 */
export async function callArrivals(db: ArrivalDb, userIds: string[], now: Date): Promise<Map<string, Date[]>> {
  const out = new Map<string, Date[]>();
  if (userIds.length === 0) return out;
  const start = new Date(Math.floor((now.getTime() + IST_MS) / 86_400_000) * 86_400_000 - IST_MS);
  const end = new Date(start.getTime() + 86_400_000);
  const [calls, acts] = await Promise.all([
    db.call.findMany({ where: { userId: { in: userIds }, startedAt: { gte: start, lt: end } }, select: { userId: true, createdAt: true } }),
    db.activity.findMany({
      where: { userId: { in: userIds }, occurredAt: { gte: start, lt: end }, type: "CALL", callId: null },
      select: { userId: true, createdAt: true },
    }),
  ]);
  for (const r of [...calls, ...acts]) out.set(r.userId, [...(out.get(r.userId) ?? []), r.createdAt]);
  return out;
}

/** How many of [arrivals] the server already had when the phone loaded its tiles at [shownAt]. */
export const countBefore = (arrivals: Date[], shownAt: Date) =>
  arrivals.filter((a) => a.getTime() <= shownAt.getTime() - ARRIVAL_GRACE_MS).length;
