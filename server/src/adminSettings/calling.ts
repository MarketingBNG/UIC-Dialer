import { z } from "zod";
import { type GetOpts, type Tx, loadGroup, saveGroup } from "./index.js";

// Kept local: this module is evaluated during the settings.ts <-> adminSettings import cycle.
const hour = () => z.number().int().min(0).max(23);

export const SlotHours = z.object({ morning: hour(), afternoon: hour(), evening: hour() });

/** Phone recording checks: when a phone is flagged, and when the rep is reminded. */
export const RecordingRules = z.object({
  // Flag a phone with more than this many calls in 7 days and no recording found.
  flagNoRecCalls: z.number().int().min(1).max(100),
  // Flag a phone recording under flagLowRecPct% of its calls, once it has this many calls in 7 days.
  flagLowRecMinCalls: z.number().int().min(1).max(200),
  flagLowRecPct: z.number().int().min(1).max(100),
  // Remind the rep after this many unrecorded calls within nagDays days.
  nagCalls: z.number().int().min(1).max(50),
  nagDays: z.number().int().min(1).max(14),
  // Calls shorter than this are not counted.
  minCallSec: z.number().int().min(5).max(300),
});
export type RecordingRules = z.infer<typeof RecordingRules>;
export const DEFAULT_RECORDING_RULES: RecordingRules = {
  flagNoRecCalls: 5,
  flagLowRecMinCalls: 10,
  flagLowRecPct: 50,
  nagCalls: 3,
  nagDays: 2,
  minCallSec: 30,
};

/** Stands for "contact has no lead status" in leadStatusPriority. */
export const NO_LEAD_STATUS = "(no status)";

export const CallingSettings = z.object({
  // Quick picks Tomorrow / Next week / Next month land at this hour (phone's own time zone).
  callbackDefaultHour: hour(),
  slotHours: SlotHours,
  // A list contact stays with the rep who opened it for this long.
  listHoldMin: z.number().int().min(5).max(240),
  // Default morning summary reminder (reps can set their own).
  morningReminderHour: hour(),
  // Phones alert this many minutes before a follow-up is due, with a short brief (0 = only at the time).
  headsUpMin: z.number().int().min(0).max(120),
  recording: RecordingRules,
  // Health page: flag a phone with more than this many recordings waiting to upload.
  flagWaiting: z.number().int().min(1).max(100_000),
  // Call lists hand out contacts in this Zoho lead status order first ("(no status)" places contacts without one);
  // statuses not listed come after. Empty = off (list order only).
  leadStatusPriority: z.array(z.string().trim().min(1).max(60)).max(30).refine((a) => new Set(a).size === a.length, "A status is listed twice"),
  // After a connected call from the dialer, the rep must pick an outcome: no "Don't log", and the outcome prompt
  // can't be closed. Unanswered calls stay optional.
  outcomeRequired: z.boolean(),
});
export type CallingSettings = z.infer<typeof CallingSettings>;

/** Full-object checks for a save (reads fall back per key). */
export const CallingSettingsSave = CallingSettings.refine(
  (s) => s.slotHours.morning < s.slotHours.afternoon && s.slotHours.afternoon < s.slotHours.evening,
  { message: "Slots must be in order: morning, then afternoon, then evening", path: ["slotHours"] },
);

export const DEFAULT_CALLING: CallingSettings = {
  callbackDefaultHour: 11,
  slotHours: { morning: 10, afternoon: 15, evening: 18 },
  listHoldMin: 15,
  morningReminderHour: 9,
  headsUpMin: 10,
  recording: DEFAULT_RECORDING_RULES,
  flagWaiting: 200,
  leadStatusPriority: [],
  outcomeRequired: true,
};

export const getCallingSettings = (db: Tx, opts?: GetOpts) =>
  loadGroup(db, "calling", CallingSettings.shape, structuredClone(DEFAULT_CALLING), opts);
export const saveCallingSettings = (db: Tx, s: CallingSettings) => saveGroup(db, "calling", s);
