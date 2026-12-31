import { z } from "zod";
import { DEFAULT_WORDS, MAX_WORDS, isKeyterm } from "../calls/keyterms.js";
import type { Config } from "../config.js";
import { type GetOpts, type Tx, loadGroup, mergeStored, saveGroup, settingsCache, storedGroup } from "./index.js";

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

/** Below this a call is mostly greetings and "not interested" (src/calls/scoreGate.ts). */
export const DEFAULT_SCORE_MIN_SECONDS = 45;
/** Below this the transcript is too garbled to judge anyone by (0-100, from the summary; src/calls/scoreGate.ts). */
export const DEFAULT_SCORE_MIN_CLARITY = 50;

/** Admin AI switches, stored in settings.ai (JSON). Older rows hold only { coaching, briefs } and still parse. */
export const AiSettings = z.object({
  // AI summary, action items and sentiment after every call. Coaching and plans run only after a summary.
  summarize: z.boolean(),
  // Coaching after each call (a score job after every summary).
  coaching: z.boolean(),
  // Next call plans (a brief job for the contact after each scored / summarized call).
  briefs: z.boolean(),
  // Next call plans are made when someone opens the contact and the plan is missing or older than the newest
  // summarized call (saves Claude credits). Off: made after every call.
  briefsOnOpen: z.boolean(),
  // English translation after every transcript.
  translate: z.boolean(),
  // AI on click: summaries and coaching scores are made only when someone clicks "Summarise" / "Score this call"
  // (saves Claude credits). Off: made automatically after every call, as before. Next call plans follow them.
  onDemand: z.boolean(),
  // Older calls (backlog / import, not new calls) are transcribed automatically. Off: only when someone taps
  // Transcribe on the call; until then they use no Fireflies minutes and no translation (src/calls/junk.ts holdBacklog).
  backlogAuto: z.boolean(),
  models: AiModels,
  transcribeLanguage: z.enum(TRANSCRIBE_LANGUAGES).nullable(),
  // Business words and colleagues' names the transcriber should spell right (src/calls/keyterms.ts).
  transcribeWords: z
    .array(z.string().trim().refine(isKeyterm, "Each word or name: up to 50 characters and 5 words, without < > { } [ ] \\"))
    .max(MAX_WORDS, `At most ${MAX_WORDS} words and names`),
  // Also send the names of the people on the call (staff member, customer, company) and the staff's first names.
  transcribeNames: z.boolean(),
  // Transcripts are tidied when shown (src/calls/tidy.ts): cut sentences joined, our names spelled right.
  tidyTranscripts: z.boolean(),
  // Calls shorter than this get no coaching score (src/calls/scoreGate.ts); 0 = score every call.
  scoreMinSeconds: z.number({ message: "Shortest call to score must be a number of seconds" }).int().min(0, "Shortest call to score: 0 to 600 seconds").max(600, "Shortest call to score: 0 to 600 seconds"),
  // Calls whose transcript is less clear than this (0-100, judged by the summary) get no coaching score; 0 = score all.
  scoreMinClarity: z.number({ message: "Least clear call to score must be a number" }).int().min(0, "Least clear call to score: 0 to 100").max(100, "Least clear call to score: 0 to 100"),
  // Calls between our own people (src/calls/internal.ts) are transcribed and translated; this adds a summary.
  internalSummaries: z.boolean(),
  // Transcription gate (src/calls/junk.ts). Recordings shorter than this (with a small file) are not transcribed; 0 = off.
  skipShortSeconds: z.number({ message: "Skip threshold must be a number of seconds" }).int().min(0, "Skip threshold: 0 to 60 seconds").max(60, "Skip threshold: 0 to 60 seconds"),
  // Missed / rejected / blocked / voicemail call-log entries are not transcribed.
  skipNotConnected: z.boolean(),
  // Newly saved transcripts are tagged VOICEMAIL / NO_SPEECH / NETWORK_MESSAGE (no summary for them).
  tagJunkTranscripts: z.boolean(),
});
export type AiSettings = z.infer<typeof AiSettings>;

type AiEnv = Pick<Config, "SUMMARIZE_ENABLED" | "SCORE_ENABLED" | "BRIEFS_ENABLED" | "TRANSLATE_ENABLED"> & Partial<Pick<Config, "AI_ON_DEMAND" | "AI_BACKLOG_AUTO">>;

/** Today's behaviour: the env switches, the worker's default models, auto-detected language. */
export const defaultsAi = (env: AiEnv): AiSettings => ({
  summarize: env.SUMMARIZE_ENABLED,
  coaching: env.SCORE_ENABLED,
  briefs: env.BRIEFS_ENABLED,
  briefsOnOpen: true,
  translate: env.TRANSLATE_ENABLED,
  onDemand: env.AI_ON_DEMAND ?? true,
  backlogAuto: env.AI_BACKLOG_AUTO ?? false,
  models: { ...DEFAULT_MODELS },
  transcribeLanguage: null,
  transcribeWords: [...DEFAULT_WORDS],
  transcribeNames: true,
  tidyTranscripts: true,
  scoreMinSeconds: DEFAULT_SCORE_MIN_SECONDS,
  scoreMinClarity: DEFAULT_SCORE_MIN_CLARITY,
  internalSummaries: true,
  ...DEFAULT_GATE,
});

export interface GateSettings {
  skipShortSeconds: number;
  skipNotConnected: boolean;
  tagJunkTranscripts: boolean;
}
/** Calls under 8 s are 68-96% junk, 8-9 s 74%, 10-14 s only 46% (prod data, Dec 2026). */
export const DEFAULT_GATE: GateSettings = { skipShortSeconds: 8, skipNotConnected: true, tagJunkTranscripts: true };
const GATE_SHAPE = {
  skipShortSeconds: AiSettings.shape.skipShortSeconds,
  skipNotConnected: AiSettings.shape.skipNotConnected,
  tagJunkTranscripts: AiSettings.shape.tagJunkTranscripts,
};
let gateCache: { value: GateSettings; at: number } | null = null;

/** The transcription gate as saved in settings.ai (no env defaults). Read on every claim / save; short cache. */
export async function getGateSettings(db: Tx): Promise<GateSettings> {
  if (gateCache && settingsCache.ttlMs > 0 && Date.now() - gateCache.at < settingsCache.ttlMs) return gateCache.value;
  const value = mergeStored(GATE_SHAPE, DEFAULT_GATE, await storedGroup(db, "ai"));
  gateCache = { value, at: Date.now() };
  return value;
}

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
