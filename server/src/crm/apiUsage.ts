import type { Db } from "../db.js";

/**
 * Counts every request UIC sends to the Zoho CRM API (each try, retries included: Zoho charges each one), per India
 * day, by who sent it (the shared connection or a rep's own sign-in) and what it was ("GET Calls/search"). Kept in
 * memory and added to zoho_api_usage every minute (flush), so a busy loop costs one upsert per kind, not per request.
 * Token refreshes go to Zoho Accounts and cost no CRM credits, so they aren't counted.
 */
export type ZohoSource = "shared" | "rep";

const IST_MS = 330 * 60_000;
/** "2026-12-23": the India date of a time. */
export const istDay = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);

/** "GET Calls/:id", "GET Calls/search", "POST Notes": the path without its query, record ids as :id. */
export function usageOp(method: string, path: string): string {
  const p = path.split("?")[0]!.split("/").map((s) => (/^\d{6,}$/.test(s) ? ":id" : s)).join("/");
  return `${method.toUpperCase()} ${p}`.slice(0, 120);
}

export class ZohoApiUsage {
  private pending = new Map<string, number>();
  constructor(private readonly now: () => Date = () => new Date()) {}

  add(source: ZohoSource, method: string, path: string) {
    const key = `${istDay(this.now())}\t${source}\t${usageOp(method, path)}`;
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
  }

  /** Adds what was counted since the last flush to the table. On a DB error the counts are kept for the next try. */
  async flush(db: Db): Promise<number> {
    if (this.pending.size === 0) return 0;
    const batch = this.pending;
    this.pending = new Map();
    let n = 0;
    try {
      for (const [key, count] of batch) {
        const [day, source, op] = key.split("\t") as [string, string, string];
        await db.$executeRaw`
          INSERT INTO zoho_api_usage (day, source, op, count) VALUES (${day}::date, ${source}, ${op}, ${count})
          ON CONFLICT (day, source, op) DO UPDATE SET count = zoho_api_usage.count + EXCLUDED.count`;
        batch.delete(key);
        n += count;
      }
    } finally {
      for (const [key, count] of batch) this.pending.set(key, (this.pending.get(key) ?? 0) + count);
    }
    return n;
  }
}

/** The one counter every ZohoClient reports to (shared connection, reps' sign-ins, the daily name fill). */
export const zohoUsage = new ZohoApiUsage();

export interface UsageDay {
  day: string;
  total: number;
  shared: number;
  rep: number;
}

/** Totals per day (newest first, days with no requests left out) and, for `topDay`, the busiest kinds of request. */
export async function usageReport(db: Db, days: number, topDay: string) {
  const since = istDay(new Date(Date.now() - (days - 1) * 86_400_000));
  const rows = await db.$queryRaw<{ day: string; source: string; n: bigint }[]>`
    SELECT to_char(day, 'YYYY-MM-DD') AS day, source, SUM(count)::bigint AS n
    FROM zoho_api_usage WHERE day >= ${since}::date GROUP BY 1, 2 ORDER BY 1 DESC`;
  const byDay = new Map<string, UsageDay>();
  for (const r of rows) {
    const d = byDay.get(r.day) ?? { day: r.day, total: 0, shared: 0, rep: 0 };
    const n = Number(r.n);
    d.total += n;
    if (r.source === "rep") d.rep += n;
    else d.shared += n;
    byDay.set(r.day, d);
  }
  const top = await db.$queryRaw<{ op: string; n: bigint }[]>`
    SELECT op, SUM(count)::bigint AS n FROM zoho_api_usage WHERE day = ${topDay}::date GROUP BY op ORDER BY n DESC LIMIT 15`;
  return { days: [...byDay.values()], top: top.map((t) => ({ op: t.op, count: Number(t.n) })) };
}
