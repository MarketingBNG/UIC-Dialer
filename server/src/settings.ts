import { z } from "zod";
import type { Db } from "./db.js";
import { getCallingSettings } from "./adminSettings/calling.js";

/** Config pushed to every phone; admins change it without shipping a new APK. */
export const DeviceConfig = z.object({
  recorderFolders: z.array(z.string().max(200)).max(50),
  liveNetwork: z.enum(["any", "wifi"]),
  backlogEnabled: z.boolean(),
  backlogCutoffDays: z.number().int().min(0).max(3650),
  maxParallelUploads: z.number().int().min(1).max(4),
  compressAudio: z.boolean(),
  businessOnly: z.boolean(),
  /** Force update: phones below this versionCode must update (null = no forcing). Defaults keep older saved rows valid. */
  minVersionCode: z.number().int().positive().max(2_000_000_000).nullable().default(null),
  /** Force update: every newly published version is required. */
  requireLatest: z.boolean().default(false),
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
  requireLatest: false,
  callbackDefaultHour: 11,
  callbackSlotHours: { morning: 10, afternoon: 15, evening: 18 },
  morningReminderHour: 9,
  recordingCheck: { flagNoRecCalls: 5, flagLowRecMinCalls: 10, flagLowRecPct: 50, nagCalls: 3, nagDays: 2, minCallSec: 30 },
};

/** Phone config keys owned by settings.calling: never stored in device_config (getSettings fills them in). */
export const CALLING_KEYS = ["callbackDefaultHour", "callbackSlotHours", "morningReminderHour", "recordingCheck"] as const;
export function withoutCallingKeys<T extends object>(c: T): Omit<T, (typeof CALLING_KEYS)[number]> {
  const out: Record<string, unknown> = { ...(c as Record<string, unknown>) };
  for (const k of CALLING_KEYS) delete out[k];
  return out as Omit<T, (typeof CALLING_KEYS)[number]>;
}

export const AppUpdatePolicy = DeviceConfig.pick({ minVersionCode: true, requireLatest: true });
export type AppUpdatePolicy = z.infer<typeof AppUpdatePolicy>;

/**
 * Must the phone on [deviceCode] update? Only when a newer build is published (so it can), and that build is
 * below the minimum. Unknown device version (older apps) is never forced.
 */
export function updateRequired(policy: AppUpdatePolicy, latest: { versionCode: number } | null, deviceCode: number | null | undefined): boolean {
  if (!latest || !deviceCode || deviceCode >= latest.versionCode) return false;
  const min = policy.requireLatest ? latest.versionCode : policy.minVersionCode;
  return min != null && deviceCode < min;
}

export const LatestApp = z.object({
  versionCode: z.number().int().positive(),
  versionName: z.string().max(40),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  fileName: z.string().regex(/^[\w.-]+\.apk$/),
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
      recordingCheck: calling.recording,
    },
    latestApp: latestApp.success ? latestApp.data : null,
  };
}
