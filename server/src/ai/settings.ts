// AI settings moved to src/adminSettings/ai.ts; re-exported here for existing imports.
export {
  AiSettings,
  DEFAULT_MODELS,
  MODEL_CHOICES,
  TRANSCRIBE_LANGUAGES,
  defaultsAi,
  getAiSettings,
  saveAiSettings,
  seedAiSettings,
} from "../adminSettings/ai.js";

/** How long a worker's last claim of a kind counts as "that worker runs it". */
const WORKER_KIND_FRESH_MS = 10 * 60_000;
const kindSeenAt = new Map<string, number>();
let lastProvider: { name: string; at: number } | null = null;

/**
 * Called on every claim: remembers which job kinds a worker asks for (it only asks for the ones it runs), and the
 * transcription service it reports (shown read-only in Settings > AI).
 */
export function noteWorkerKinds(kinds: readonly string[], now = Date.now(), provider?: string): void {
  for (const k of kinds) kindSeenAt.set(k, now);
  if (provider) lastProvider = { name: provider, at: now };
}

/** True when some worker asked for this kind recently. */
export function workerRunsKind(kind: string, now = Date.now()): boolean {
  const at = kindSeenAt.get(kind);
  return at !== undefined && now - at < WORKER_KIND_FRESH_MS;
}

/** The transcription service a worker reported recently, or null. */
export function workerProvider(now = Date.now()): string | null {
  return lastProvider && now - lastProvider.at < WORKER_KIND_FRESH_MS ? lastProvider.name : null;
}
