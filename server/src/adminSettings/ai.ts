import { z } from "zod";
import type { Config } from "../config.js";
import { type GetOpts, type Tx, loadGroup, saveGroup, storedGroup } from "./index.js";

/** Models an admin may pick per AI feature. Only models with known pricing (src/translation/cost.ts). */
export const MODEL_CHOICES = [
  { id: "claude-opus-5-5", label: "Best quality" },
  { id: "claude-sonnet-5-5", label: "Balanced" },
  { id: "claude-haiku-5-5", label: "Lowest cost" },
] as const;
export const ModelId = z.enum(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
export type ModelId = z.infer<typeof ModelId>;

/** Main call language for transcription (ISO 639-1). null = the transcription service detects it. */
export const TRANSCRIBE_LANGUAGES = ["hi", "en", "ta", "te", "mr", "gu", "bn", "kn", "ml", "pa"] as const;

export const AiModels = z.object({ translate: ModelId, summary: ModelId, score: ModelId, brief: ModelId });
export type AiModels = z.infer<typeof AiModels>;
/** The worker's built-in defaults (worker/worker/config.py). */
export const DEFAULT_MODELS: AiModels = {
  translate: "claude-opus-5-5",
  summary: "claude-sonnet-5-5",
  score: "claude-sonnet-5-5",
  brief: "claude-sonnet-5-5",
};

/** Admin AI switches, stored in settings.ai (JSON). Older rows hold only { coaching, briefs } and still parse. */
export const AiSettings = z.object({
  // AI summary, action items and sentiment after every call. Coaching and plans run only after a summary.
  summarize: z.boolean(),
  // Coaching after each call (a score job after every summary).
  coaching: z.boolean(),
  // Next call plans (a brief job for the contact after each scored / summarized call).
  briefs: z.boolean(),
  // English translation after every transcript.
  translate: z.boolean(),
  models: AiModels,
  transcribeLanguage: z.enum(TRANSCRIBE_LANGUAGES).nullable(),
});
export type AiSettings = z.infer<typeof AiSettings>;

type AiEnv = Pick<Config, "SUMMARIZE_ENABLED" | "SCORE_ENABLED" | "BRIEFS_ENABLED" | "TRANSLATE_ENABLED">;

/** Today's behaviour: the env switches, the worker's default models, auto-detected language. */
export const defaultsAi = (env: AiEnv): AiSettings => ({
  summarize: env.SUMMARIZE_ENABLED,
  coaching: env.SCORE_ENABLED,
  briefs: env.BRIEFS_ENABLED,
  translate: env.TRANSLATE_ENABLED,
  models: { ...DEFAULT_MODELS },
  transcribeLanguage: null,
});

export const getAiSettings = (db: Tx, env: AiEnv, opts?: GetOpts) => loadGroup(db, "ai", AiSettings.shape, defaultsAi(env), opts);
export const saveAiSettings = (db: Tx, ai: AiSettings) => saveGroup(db, "ai", ai);

const SEEDED_KEYS = ["summarize", "coaching", "briefs", "translate"] as const;

/**
 * One-time (startup): writes today's env-derived on/off switches into the row for any that aren't stored yet, so
 * the env is never read for them again. Stored values are never touched. Returns the keys it wrote.
 */
export async function seedAiSettings(db: Tx, env: AiEnv): Promise<string[]> {
  const stored = (await storedGroup(db, "ai")) ?? {};
  const defaults = defaultsAi(env);
  const missing = SEEDED_KEYS.filter((k) => typeof stored[k] !== "boolean");
  if (missing.length === 0) return [];
  const next = { ...stored, ...Object.fromEntries(missing.map((k) => [k, defaults[k]])) };
  await saveGroup(db, "ai", next);
  return [...missing];
}

const MODEL_KEY_BY_KIND: Record<string, keyof AiModels> = { translate: "translate", summarize: "summary", score: "score", brief: "brief" };

/**
 * Per-job options the worker gets in the claim payload. A model is only sent once an admin has saved it (so until
 * then a worker's own model setting keeps applying, as today), and the language only when one is chosen.
 */
export async function claimAiOptions(db: Tx, env: AiEnv): Promise<(kind: string) => { model?: string; language?: string }> {
  const ai = await getAiSettings(db, env);
  const stored = await storedGroup(db, "ai");
  const storedModels = stored && typeof stored["models"] === "object" && stored["models"] ? (stored["models"] as Record<string, unknown>) : {};
  return (kind) => {
    if (kind === "transcribe") return ai.transcribeLanguage ? { language: ai.transcribeLanguage } : {};
    const key = MODEL_KEY_BY_KIND[kind];
    return key && typeof storedModels[key] === "string" ? { model: ai.models[key] } : {};
  };
}
