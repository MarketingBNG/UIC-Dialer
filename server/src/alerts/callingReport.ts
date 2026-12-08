import type { Db } from "../db.js";
import type { AlertSender } from "./cliq.js";
import { sendAlert } from "./cliq.js";

/**
 * Daily calling report (Zoho Cliq): yesterday's calls per rep, so managers see who called from UIC vs the
 * phone's own dialer, and how many weren't answered (CNR) or were missed.
 */

/** Sent once a day after this hour (IST), covering the previous IST day. Default; admins set it in Settings > Alerts. */
export const REPORT_HOUR_IST = 9;
const IST_MS = 5.5 * 3600_000;
const DAY = 24 * 3600_000;

export interface RepDay {
  name: string;
  /** Outgoing calls placed from UIC (laptop or app). */
  viaUic: number;
  /** Outgoing calls placed from the phone's own dialer. */
  viaPhone: number;
  /** Outgoing or incoming calls that connected. */
  answered: number;
  /** Outgoing calls nobody picked up (CNR). */
  notAnswered: number;
  /** Incoming calls missed. */
  missed: number;
  /** Seconds talked. */
  talkS: number;
}

/** The report text. Pure, for tests. */
export function callingReportText(day: string, reps: RepDay[]): string {
  const active = reps.filter((r) => r.viaUic + r.viaPhone + r.missed + r.answered > 0).sort((a, b) => b.viaUic + b.viaPhone - (a.viaUic + a.viaPhone));
  if (!active.length) return `Daily calling report for ${day}: no calls.`;
  const sum = (k: keyof Omit<RepDay, "name">) => active.reduce((s, r) => s + r[k], 0);
  const out = sum("viaUic") + sum("viaPhone");
  const pct = (n: number) => (out ? Math.round((n / out) * 100) : 0);
  const lines = active.map((r) => {
    const o = r.viaUic + r.viaPhone;
    return `• ${r.name}: ${o} out (${r.viaUic} UIC, ${r.viaPhone} phone dialer), ${r.answered} answered, ${r.notAnswered} not answered, ${r.missed} missed, ${Math.round(r.talkS / 60)} min talk`;
  });
  return [
    `Daily calling report for ${day}: ${out} outgoing calls, ${pct(sum("viaUic"))}% from UIC. ${sum("notAnswered")} not answered, ${sum("missed")} missed.`,
    ...lines,
  ].join("\n");
}

/** Sends yesterday's report once per IST day, after REPORT_HOUR_IST. Safe to call every few minutes. */
export async function dailyCallingReport(
  db: Db,
  send: AlertSender,
  now = new Date(),
  opts: { enabled?: boolean; hour?: number } = {},
): Promise<boolean> {
  if (opts.enabled === false) return false;
  const ist = new Date(now.getTime() + IST_MS);
  if (ist.getUTCHours() < (opts.hour ?? REPORT_HOUR_IST)) return false;
  const today = ist.toISOString().slice(0, 10);
  const key = `daily-calling-report:${today}`;
  // Sent already today? Only a row that was really sent counts: one left by a failed send (Cliq timed out)
  // used to stop the report for the whole day.
  if ((await db.alertState.findUnique({ where: { key } }))?.lastSentAt) return false;
  // Yesterday 00:00–24:00 IST, as UTC instants.
  const end = new Date(Date.parse(`${today}T00:00:00Z`) - IST_MS);
  const start = new Date(end.getTime() - DAY);
  const day = new Date(start.getTime() + IST_MS).toISOString().slice(0, 10);
  const rows = await db.$queryRaw<(Omit<RepDay, "name"> & { name: string })[]>`
    SELECT coalesce(u.name, u.email) AS name,
      count(*) FILTER (WHERE c.direction = 'OUTGOING' AND c.via IN ('LAPTOP', 'APP'))::int AS "viaUic",
      count(*) FILTER (WHERE c.direction = 'OUTGOING' AND (c.via IS NULL OR c.via NOT IN ('LAPTOP', 'APP')))::int AS "viaPhone",
      count(*) FILTER (WHERE c.direction IN ('OUTGOING', 'INCOMING') AND coalesce(c.duration_s, 0) > 0)::int AS answered,
      count(*) FILTER (WHERE c.direction = 'OUTGOING' AND coalesce(c.duration_s, 0) = 0)::int AS "notAnswered",
      count(*) FILTER (WHERE c.direction = 'MISSED')::int AS missed,
      coalesce(sum(c.duration_s) FILTER (WHERE c.direction IN ('OUTGOING', 'INCOMING')), 0)::int AS "talkS"
    FROM calls c JOIN users u ON u.id = c.user_id
    WHERE c.started_at >= ${start} AND c.started_at < ${end}
    GROUP BY 1`;
  return sendAlert(db, send, key, callingReportText(day, rows), now, { repeat: false });
}
