import { z } from "zod";
import type { Db } from "./db.js";
import { getFirefliesState } from "./fireflies/settings.js";

/**
 * What UIC spends in a month, in the shape Sales OS reads for its combined spending view (and our own Spending
 * page shows). Months are UTC calendar months, like the Claude cap and the Fireflies budget.
 * - Anthropic: the Claude cost recorded on each translate / summarize / score / brief job (every paid attempt,
 *   also one whose result was thrown away), from list prices with the batch discount: estimated.
 * - Fireflies: minutes counted against the plan (kind "plan", no dollars: the plan's price is a monthly bill
 *   typed in Sales OS).
 * - Any other transcription service a worker used: minutes, no dollars (no price known here).
 * Fixed bills (server, Zoho seats, plans) are not here: they are entered once, in Sales OS.
 */
export const SpendMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "month must be yyyy-mm");

export interface SpendLine {
  vendor: string;
  feature: string;
  kind: "usage" | "plan";
  units: number | null;
  unit: string | null;
  usd: number | null;
  estimated: boolean;
}

export interface SpendReport {
  app: "uic";
  month: string;
  updatedAt: string;
  lines: SpendLine[];
}

/** Claude job kind -> feature name (Sales OS has labels for these) and what one unit is. */
const CLAUDE_FEATURES: Record<string, { feature: string; unit: string }> = {
  translate: { feature: "translation", unit: "calls" },
  summarize: { feature: "summary", unit: "calls" },
  score: { feature: "score", unit: "calls" },
  brief: { feature: "next_call_plan", unit: "plans" },
};

const round = (usd: number) => Math.round(usd * 10_000) / 10_000;

export function monthRange(month: string): { start: Date; end: Date } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}

export async function spendReport(db: Db, month: string, now = new Date()): Promise<SpendReport> {
  const { start, end } = monthRange(month);
  const [claude, fireflies, others] = await Promise.all([
    db.$queryRaw<{ kind: string; jobs: bigint; usd: number | null }[]>`
      SELECT "kind", count(*) AS "jobs", sum("cost_usd") AS "usd"
      FROM "jobs"
      WHERE "cost_at" >= ${start} AND "cost_at" < ${end} AND "cost_usd" IS NOT NULL
      GROUP BY "kind"`,
    db.$queryRaw<{ minutes: bigint | null }[]>`
      SELECT sum(coalesce("actual_minutes", "minutes")) AS "minutes"
      FROM "fireflies_reservations"
      WHERE "month" = ${month} AND "status" IN ('COMMITTED', 'RESERVED')`,
    // Transcripts made by another service this month (Fireflies is counted from its reservations above).
    db.$queryRaw<{ provider: string; minutes: number | null }[]>`
      SELECT t."provider", sum(greatest(1, ceil(coalesce(c."duration_s", 0) / 60.0))) AS "minutes"
      FROM "transcripts" t JOIN "calls" c ON c."id" = t."call_id"
      WHERE t."created_at" >= ${start} AND t."created_at" < ${end} AND lower(t."provider") NOT LIKE 'fireflies%'
        AND lower(t."provider") <> 'stub'
      GROUP BY t."provider"`,
  ]);
  const lines: SpendLine[] = [];
  for (const [kind, f] of Object.entries(CLAUDE_FEATURES)) {
    const r = claude.find((x) => x.kind === kind);
    if (!r) continue;
    lines.push({ vendor: "anthropic", feature: f.feature, kind: "usage", units: Number(r.jobs), unit: f.unit, usd: round(Number(r.usd ?? 0)), estimated: true });
  }
  const ffMinutes = Number(fireflies[0]?.minutes ?? 0);
  if (ffMinutes > 0) lines.push({ vendor: "fireflies", feature: "transcription", kind: "plan", units: ffMinutes, unit: "minutes", usd: null, estimated: false });
  for (const o of others) {
    lines.push({ vendor: o.provider.slice(0, 60), feature: "transcription", kind: "usage", units: Number(o.minutes ?? 0), unit: "minutes", usd: null, estimated: true });
  }
  return { app: "uic", month, updatedAt: now.toISOString(), lines };
}

/**
 * Our own Spending page: the report, the Fireflies plan size, and where the money went: new calls vs older
 * (backlog / import) calls, by rep (the rep whose call it was), and Claude cost paid for jobs that gave no result.
 */
export async function spendView(db: Db, month: string) {
  const { start, end } = monthRange(month);
  const [report, ff, byType, ffByType, byRep, wasted] = await Promise.all([
    spendReport(db, month),
    getFirefliesState(db),
    db.$queryRaw<{ isNew: boolean; usd: number | null; calls: bigint }[]>`
      SELECT (c."source" = 'LIVE') AS "isNew", sum(j."cost_usd") AS "usd", count(DISTINCT c."id") AS "calls"
      FROM "jobs" j JOIN "calls" c ON c."id" = j."call_id"
      WHERE j."cost_at" >= ${start} AND j."cost_at" < ${end} AND j."cost_usd" IS NOT NULL
      GROUP BY 1`,
    db.$queryRaw<{ live: boolean; minutes: bigint | null }[]>`
      SELECT "live", sum(coalesce("actual_minutes", "minutes")) AS "minutes"
      FROM "fireflies_reservations"
      WHERE "month" = ${month} AND "status" IN ('COMMITTED', 'RESERVED')
      GROUP BY 1`,
    db.$queryRaw<{ userId: string; name: string; usd: number | null; calls: bigint }[]>`
      SELECT u."id" AS "userId", coalesce(u."name", u."email") AS "name", sum(j."cost_usd") AS "usd", count(DISTINCT c."id") AS "calls"
      FROM "jobs" j JOIN "calls" c ON c."id" = j."call_id" JOIN "users" u ON u."id" = c."user_id"
      WHERE j."cost_at" >= ${start} AND j."cost_at" < ${end} AND j."cost_usd" IS NOT NULL
      GROUP BY 1, 2
      ORDER BY 3 DESC NULLS LAST`,
    // Paid, but the job ended without a result (gave up after retries, or its result was thrown away).
    db.$queryRaw<{ jobs: bigint; usd: number | null }[]>`
      SELECT count(*) AS "jobs", sum("cost_usd") AS "usd"
      FROM "jobs"
      WHERE "cost_at" >= ${start} AND "cost_at" < ${end} AND "cost_usd" IS NOT NULL AND "status" = 'FAILED'`,
  ]);
  const total = report.lines.reduce((s, l) => s + (l.usd ?? 0), 0);
  const side = (isNew: boolean) => {
    const c = byType.find((r) => r.isNew === isNew);
    return { usd: round(Number(c?.usd ?? 0)), calls: Number(c?.calls ?? 0), minutes: Number(ffByType.find((r) => r.live === isNew)?.minutes ?? 0) };
  };
  return {
    ...report,
    totalUsd: round(total),
    firefliesBudgetMinutes: ff.budgetMinutes,
    byCallType: { new: side(true), old: side(false) },
    byRep: byRep.map((r) => ({ userId: r.userId, name: r.name, usd: round(Number(r.usd ?? 0)), calls: Number(r.calls) })),
    wasted: { usd: round(Number(wasted[0]?.usd ?? 0)), jobs: Number(wasted[0]?.jobs ?? 0) },
  };
}
