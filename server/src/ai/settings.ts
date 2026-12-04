import { z } from "zod";
import type { Config } from "../config.js";
import type { Db } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { DEFAULT_DEVICE_CONFIG } from "../settings.js";

type Tx = Db | Prisma.TransactionClient;
type AiEnv = Pick<Config, "SCORE_ENABLED" | "BRIEFS_ENABLED">;

/** Admin switches for AI hints, stored in settings.ai (JSON). A stored value wins over the env default. */
export const AiSettings = z.object({
  // Coaching after each call (a score job after every summary).
  coaching: z.boolean(),
  // Next call plans (a brief job for the contact after each scored / summarized call).
  briefs: z.boolean(),
});
export type AiSettings = z.infer<typeof AiSettings>;

export async function getAiSettings(db: Tx, env: AiEnv): Promise<AiSettings> {
  const row = await db.setting.findUnique({ where: { id: 1 }, select: { ai: true } });
  const parsed = AiSettings.partial().safeParse(row?.ai ?? {});
  const stored = parsed.success ? parsed.data : {};
  return {
    coaching: stored.coaching ?? env.SCORE_ENABLED,
    briefs: stored.briefs ?? env.BRIEFS_ENABLED,
  };
}

export async function saveAiSettings(db: Tx, ai: AiSettings): Promise<void> {
  await db.setting.upsert({
    where: { id: 1 },
    create: { id: 1, deviceConfig: DEFAULT_DEVICE_CONFIG, ai },
    update: { ai },
  });
}

/** How long a worker's last claim of a kind counts as "that worker runs it". */
const WORKER_KIND_FRESH_MS = 10 * 60_000;
const kindSeenAt = new Map<string, number>();

/** Called on every claim: remembers which job kinds a worker asks for (it only asks for the ones it runs). */
export function noteWorkerKinds(kinds: readonly string[], now = Date.now()): void {
  for (const k of kinds) kindSeenAt.set(k, now);
}

/** True when some worker asked for this kind recently, i.e. it has the feature switched on. */
export function workerRunsKind(kind: string, now = Date.now()): boolean {
  const at = kindSeenAt.get(kind);
  return at !== undefined && now - at < WORKER_KIND_FRESH_MS;
}
