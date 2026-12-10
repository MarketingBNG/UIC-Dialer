import { z } from "zod";
import type { Db } from "./db.js";
import { getCallingSettings } from "./adminSettings/calling.js";

/** Config pushed to every phone; admins change it without shipping a new APK. */
export const DeviceConfig = z.object({
  recorderFolders: z.array(z.string().max(200)).max(50),
  liveNetwork: z.enum(["any", "wifi"]),
  backlogEnabled: z.boolean(),
  backlogCutoffDays: z.number().int().min(0).max(5000),
  maxParallelUploads: z.number().int().min(1).max(4),
  compressAudio: z.boolean(),
  businessOnly: z.boolean(),
  /** Legacy floor (no longer edited in the dashboard): phones below this versionCode must update. */
  minVersionCode: z.number().int().positive().max(2_000_000_000).nullable().default(null),
  // Set in Settings > Calling / Phones (settings.calling) and merged in by getSettings. Optional with today's values,
  // so old rows and old apps (they ignore unknown keys) keep working.
  /** Hour (phone's own time zone) for the Tomorrow / Next week / Next month follow-up quick picks. */
  callbackDefaultHour: z.number().int().min(0).max(23).default(11),
  /** Morning / afternoon / evening follow-up slots (hours). */
  callbackSlotHours: z
    .object({ morning: z.number().int().min(0).max(23), afternoon: z.number().int().min(0).max(23), evening: z.number().int().min(0).max(23) })
    .default({ morning: 10, afternoon: 15, evening: 18 }),
  /** Default morning summary reminder hour; a rep's own choice on the phone wins. */
  morningReminderHour: z.number().int().min(0).max(23).default(9),
  /** Follow-up heads-up: the phone alerts this many minutes before a follow-up is due (0 = only at the time). */
  headsUpMin: z.number().int().min(0).max(120).default(10),
  /** Recording checks on the phone (RecordingCheck / DeviceHealth). */
  recordingCheck: z
    .object({
      flagNoRecCalls: z.number().int(),
      flagLowRecMinCalls: z.number().int(),
      flagLowRecPct: z.number().int(),
      nagCalls: z.number().int(),
      nagDays: z.number().int(),
      minCallSec: z.number().int(),
    })
    .default({ flagNoRecCalls: 5, flagLowRecMinCalls: 10, flagLowRecPct: 50, nagCalls: 3, nagDays: 2, minCallSec: 30 }),
  /** After a connected call, the outcome must be picked: no "Don't log" and the outcome sheet can't be closed. */
  outcomeRequired: z.boolean().default(true),
});
export type DeviceConfig = z.infer<typeof DeviceConfig>;

export const DEFAULT_DEVICE_CONFIG: DeviceConfig = {
  recorderFolders: [
    "Recordings/Call",
    "Recordings/Call recordings",
    "Call recordings",
    "Music/Recordings/Call Recordings",
    "MIUI/sound_recorder/call_rec",
    "Sounds/CallRecord",
    "Record/Call",
    "Recorder/call",
    "PhoneRecord",
    "CallRecordings",
  ],
  liveNetwork: "any",
  backlogEnabled: false,
  backlogCutoffDays: 365,
  maxParallelUploads: 2,
  compressAudio: true,
  businessOnly: true,
  minVersionCode: null,
  callbackDefaultHour: 11,
  callbackSlotHours: { morning: 10, afternoon: 15, evening: 18 },
  morningReminderHour: 9,
  headsUpMin: 10,
  recordingCheck: { flagNoRecCalls: 5, flagLowRecMinCalls: 10, flagLowRecPct: 50, nagCalls: 3, nagDays: 2, minCallSec: 30 },
  outcomeRequired: true,
};

/** Phone config keys owned by settings.calling: never stored in device_config (getSettings fills them in). */
export const CALLING_KEYS = ["callbackDefaultHour", "callbackSlotHours", "morningReminderHour", "headsUpMin", "recordingCheck", "outcomeRequired"] as const;
export function withoutCallingKeys<T extends object>(c: T): Omit<T, (typeof CALLING_KEYS)[number]> {
  const out: Record<string, unknown> = { ...(c as Record<string, unknown>) };
  for (const k of CALLING_KEYS) delete out[k];
  return out as Omit<T, (typeof CALLING_KEYS)[number]>;
}

/** A new version is optional (the phone asks, daily) for this long, then required. */
export const UPDATE_GRACE_DAYS = 3;
const GRACE_MS = UPDATE_GRACE_DAYS * 24 * 3600_000;

export type UpdateState = { required: boolean; requiredAt: string | null };

/**
 * Automatic update policy (no admin switch): a phone behind the published build must update once any newer build
 * has been out for UPDATE_GRACE_DAYS, or straight away if it is below a release's requiredFrom (CI marks a release
 * required when older phones would break). Unknown device version (older apps) is never forced.
 */
export function updateState(
  policy: { minVersionCode: number | null },
  latest: LatestApp | null,
  deviceCode: number | null | undefined,
  now = new Date(),
): UpdateState {
  if (!latest || !deviceCode || deviceCode >= latest.versionCode) return { required: false, requiredAt: null };
  if (policy.minVersionCode != null && deviceCode < policy.minVersionCode) return { required: true, requiredAt: null };
  if (latest.requiredFrom != null && deviceCode < latest.requiredFrom) return { required: true, requiredAt: null };
  // The oldest newer build this phone is missing decides when the grace period ends.
  const newer = [...(latest.history ?? []), { versionCode: latest.versionCode, publishedAt: latest.publishedAt }]
    .filter((r) => r.versionCode > deviceCode && r.publishedAt)
    .map((r) => Date.parse(r.publishedAt as string))
    .filter((t) => Number.isFinite(t));
  if (!newer.length) return { required: false, requiredAt: null }; // published before dates were kept
  const at = new Date(Math.min(...newer) + GRACE_MS);
  return { required: now >= at, requiredAt: at.toISOString() };
}

export function updateRequired(policy: { minVersionCode: number | null }, latest: LatestApp | null, deviceCode: number | null | undefined, now = new Date()) {
  return updateState(policy, latest, deviceCode, now).required;
}

export const LatestApp = z.object({
  versionCode: z.number().int().positive(),
  versionName: z.string().max(40),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  fileName: z.string().regex(/^[\w.-]+\.apk$/),
  /** When this build was published (ISO). Missing on builds published before the automatic policy. */
  publishedAt: z.iso.datetime().optional(),
  /** Phones below this versionCode must update now (CI sets it when a release breaks older phones). */
  requiredFrom: z.number().int().positive().optional(),
  /** Earlier builds and when they were published (newest last), for the grace period of skipped versions. */
  history: z.array(z.object({ versionCode: z.number().int().positive(), publishedAt: z.iso.datetime() })).max(30).optional(),
});
export type LatestApp = z.infer<typeof LatestApp>;

export async function getSettings(db: Db) {
  const row = await db.setting.findUnique({ where: { id: 1 } });
  const deviceConfig = DeviceConfig.safeParse(row?.deviceConfig);
  const latestApp = LatestApp.safeParse(row?.latestApp);
  const calling = await getCallingSettings(db);
  return {
    deviceConfig: {
      ...(deviceConfig.success ? deviceConfig.data : DEFAULT_DEVICE_CONFIG),
      callbackDefaultHour: calling.callbackDefaultHour,
      callbackSlotHours: calling.slotHours,
      morningReminderHour: calling.morningReminderHour,
      headsUpMin: calling.headsUpMin,
      recordingCheck: calling.recording,
      outcomeRequired: calling.outcomeRequired,
    },
    latestApp: latestApp.success ? latestApp.data : null,
  };
}
