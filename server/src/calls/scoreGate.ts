import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { type Tx, mergeStored, settingsCache, settingsVersion, storedGroup } from "../adminSettings/index.js";
import { AiSettings, DEFAULT_SCORE_MIN_CLARITY, DEFAULT_SCORE_MIN_SECONDS } from "../adminSettings/ai.js";
import { callKind, internalNumbers } from "./internal.js";

/**
 * Calls that get no coaching score (Settings > AI): with a colleague, too short, or too unclear to judge fairly. A 35 s call where the customer says no got 30/100 for
 * being short: scores average 26 under 15 s, 40 at 30-45 s and 62 over 5 min (45,101 scores, 29 Dec 2026).
 * Such calls are not scored, and a score made earlier is not shown. It stays in the database: a lower limit shows it again.
 */
export interface ScoreLimits {
  scoreMinSeconds: number;
  scoreMinClarity: number;
}
let cache: { value: ScoreLimits; at: number; v: number } | null = null;
export async function scoreLimits(db: Tx): Promise<ScoreLimits> {
  const v = settingsVersion.n;
  if (cache && cache.v === v && settingsCache.ttlMs > 0 && Date.now() - cache.at < settingsCache.ttlMs) return cache.value;
  const shape = { scoreMinSeconds: AiSettings.shape.scoreMinSeconds, scoreMinClarity: AiSettings.shape.scoreMinClarity };
  const value = mergeStored(shape, { scoreMinSeconds: DEFAULT_SCORE_MIN_SECONDS, scoreMinClarity: DEFAULT_SCORE_MIN_CLARITY }, await storedGroup(db, "ai"));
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
async function tooShortToScore(db: Db | Tx, calls: { id: string; durationS: number | null }[]): Promise<Set<string>> {
  const { scoreMinSeconds: min } = await scoreLimits(db);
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

/** Why a call gets no coaching score. A score made earlier is not shown either; it stays in the database. */
export type NoScore = "internal" | "personal" | "short" | "unclear";

export async function whyNoScore(db: Db | Tx, ids: string[]): Promise<Map<string, NoScore>> {
  const out = new Map<string, NoScore>();
  if (ids.length === 0) return out;
  const calls = await db.call.findMany({
    where: { id: { in: ids } },
    select: { id: true, durationS: true, phoneE164: true, contactName: true, transcript: { select: { party: true, clarity: true } } },
  });
  const [numbers, limits, short] = [await internalNumbers(db), await scoreLimits(db), await tooShortToScore(db, calls)];
  for (const c of calls) {
    const kind = callKind(numbers, { ...c, party: c.transcript?.party });
    const clarity = c.transcript?.clarity;
    if (kind) out.set(c.id, kind === "INTERNAL" ? "internal" : "personal");
    else if (short.has(c.id)) out.set(c.id, "short");
    else if (clarity != null && clarity < limits.scoreMinClarity) out.set(c.id, "unclear");
  }
  return out;
}

/** In plain words, as the call page and the phone show it. */
export async function noScoreText(db: Tx, why: NoScore): Promise<string> {
  switch (why) {
    case "internal":
      return "Internal call: no coaching.";
    case "personal":
      return "Not a customer call: no coaching.";
    case "short":
      return `Too short to score. Calls under ${(await scoreLimits(db)).scoreMinSeconds} seconds don't get a score.`;
    case "unclear":
      return "Too unclear to score. Much of this call could not be made out, so check the recording before relying on the summary.";
  }
}
