import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { type Tx, mergeStored, settingsCache, settingsVersion, storedGroup } from "../adminSettings/index.js";
import { AiSettings, DEFAULT_SCORE_MIN_SECONDS } from "../adminSettings/ai.js";

/**
 * Calls too short for a fair coaching score (Settings > AI). A 35 s call where the customer says no got 30/100 for
 * being short: scores average 26 under 15 s, 40 at 30-45 s and 62 over 5 min (45,101 scores, 29 Dec 2026).
 * Such calls are not scored, and a score made earlier is not shown. It stays in the database: a lower limit shows it again.
 */
let cache: { value: number; at: number; v: number } | null = null;
export async function scoreMinSeconds(db: Tx): Promise<number> {
  const v = settingsVersion.n;
  if (cache && cache.v === v && settingsCache.ttlMs > 0 && Date.now() - cache.at < settingsCache.ttlMs) return cache.value;
  const { scoreMinSeconds: value } = mergeStored({ scoreMinSeconds: AiSettings.shape.scoreMinSeconds }, { scoreMinSeconds: DEFAULT_SCORE_MIN_SECONDS }, await storedGroup(db, "ai"));
  cache = { value, at: Date.now(), v };
  return value;
}

/**
 * Length of a call in SQL: the phone's call log, else the end of the last thing said (two in three older calls have no
 * logged length). Null when neither is known: such a call counts as long enough.
 */
export const talkSecondsSql = (call: string, transcript: string) =>
  Prisma.raw(`COALESCE(NULLIF(${call}."duration_s", 0), CASE WHEN jsonb_typeof(${transcript}."segments") = 'array' AND jsonb_typeof(${transcript}."segments"->-1->'end') = 'number' THEN (${transcript}."segments"->-1->>'end')::float8 END)`);

/** Which of these calls are too short to score. Only calls without a logged length need their transcript read. */
export async function tooShortToScore(db: Db | Tx, calls: { id: string; durationS: number | null }[]): Promise<Set<string>> {
  const min = await scoreMinSeconds(db);
  const out = new Set<string>();
  if (min <= 0) return out;
  const unknown: string[] = [];
  for (const c of calls) {
    if (!c.durationS) unknown.push(c.id);
    else if (c.durationS < min) out.add(c.id);
  }
  if (unknown.length > 0) {
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT c."id"::text AS "id" FROM "calls" c JOIN "transcripts" t ON t."call_id" = c."id"
      WHERE c."id" = ANY(${unknown}::uuid[]) AND ${talkSecondsSql("c", "t")} < ${min}`;
    for (const r of rows) out.add(r.id);
  }
  return out;
}

export const tooShortReason = (min: number) => `Too short to score: calls under ${min} seconds don't get a coaching score.`;
