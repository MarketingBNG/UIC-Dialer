import { z } from "zod";
import type { Config } from "../config.js";
import { type GetOpts, type Tx, loadGroup, saveGroup } from "./index.js";

export const DataSettings = z.object({
  // Queue a compress job after transcription when the stored audio is above 40 kbps.
  autoCompress: z.boolean(),
  // Nightly repair of recordings attached to the wrong call (src/calls/misattached.ts; also updates Zoho).
  nightlyRepair: z.boolean(),
  // How often the recording repairs run (stray / duplicate recordings, and the wrong-call fix when switched on).
  repairEveryMin: z.number({ message: "Repair interval must be a number" }).int().min(5, "Repair interval: 5 to 1440 minutes").max(1440, "Repair interval: 5 to 1440 minutes"),
  // Rows in one CSV export.
  exportMaxRows: z.number().int().min(1000).max(100_000),
  // Limits (env values are only the defaults). Read at request time with the group's short cache.
  // Audio uploads per phone per hour (src/routes/calls.ts); over it the phone gets 429 and retries later.
  uploadsPerHour: z.number({ message: "Uploads per hour must be a number" }).int().min(1, "Uploads per hour: 1 to 100000").max(100_000, "Uploads per hour: 1 to 100000"),
  // Recordings with Fireflies at the same time (src/routes/fireflies.ts reserve).
  firefliesMaxInFlight: z.number({ message: "Fireflies limit must be a number" }).int().min(1, "Fireflies limit: 1 to 500").max(500, "Fireflies limit: 1 to 500"),
  // Largest recording accepted. Audio is streamed (not subject to Fastify bodyLimit) and checked per request in
  // storeAudio, so a change applies to the next upload; MAX_UPLOAD_HARD_CAP_MB is the fixed upper bound.
  maxUploadMb: z
    .number({ message: "Largest recording must be a number of MB" })
    .int()
    .min(1, "Largest recording: 1 to 1000 MB")
    .max(1000, "Largest recording: 1 to 1000 MB"),
  // Phones on older app versions download the whole hashed client and do-not-call lists, which can be turned back
  // into numbers. Newer apps ask per number (src/routes/numberLookup.ts). Off: older apps get no list (update them).
  fullListsForOldPhones: z.boolean(),
  // Number groups one phone may look up a day; stops a phone (or a stolen sign-in) from pulling the whole list.
  numberLookupsPerDay: z.number({ message: "Lookups a day must be a number" }).int().min(100, "Lookups a day: 100 to 100000").max(100_000, "Lookups a day: 100 to 100000"),
});
/** Fixed upper bound for maxUploadMb (and the schema max). */
export const MAX_UPLOAD_HARD_CAP_MB = 1000;
export type DataSettings = z.infer<typeof DataSettings>;

type DataEnv = Pick<Config, "COMPRESS_AFTER_TRANSCRIBE" | "REPAIR_MISATTACHED" | "UPLOAD_RATE_PER_HOUR" | "FIREFLIES_MAX_IN_FLIGHT" | "MAX_UPLOAD_MB">;

export const defaultsData = (env: DataEnv): DataSettings => ({
  autoCompress: env.COMPRESS_AFTER_TRANSCRIBE,
  nightlyRepair: env.REPAIR_MISATTACHED,
  repairEveryMin: 15,
  exportMaxRows: 10_000,
  uploadsPerHour: env.UPLOAD_RATE_PER_HOUR,
  firefliesMaxInFlight: env.FIREFLIES_MAX_IN_FLIGHT,
  maxUploadMb: Math.min(env.MAX_UPLOAD_MB, MAX_UPLOAD_HARD_CAP_MB),
  fullListsForOldPhones: true,
  numberLookupsPerDay: 5000,
});

export const getDataSettings = (db: Tx, env: DataEnv, opts?: GetOpts) => loadGroup(db, "data", DataSettings.shape, defaultsData(env), opts);
export const saveDataSettings = (db: Tx, s: DataSettings) => saveGroup(db, "data", s);
