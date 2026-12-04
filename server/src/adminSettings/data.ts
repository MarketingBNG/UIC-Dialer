import { z } from "zod";
import type { Config } from "../config.js";
import { type GetOpts, type Tx, loadGroup, saveGroup } from "./index.js";

export const DataSettings = z.object({
  // Queue a compress job after transcription when the stored audio is above 40 kbps.
  autoCompress: z.boolean(),
  // Nightly repair of recordings attached to the wrong call (src/calls/misattached.ts; also updates Zoho).
  nightlyRepair: z.boolean(),
  // Rows in one CSV export.
  exportMaxRows: z.number().int().min(1000).max(100_000),
});
export type DataSettings = z.infer<typeof DataSettings>;

type DataEnv = Pick<Config, "COMPRESS_AFTER_TRANSCRIBE" | "REPAIR_MISATTACHED">;

export const defaultsData = (env: DataEnv): DataSettings => ({
  autoCompress: env.COMPRESS_AFTER_TRANSCRIBE,
  nightlyRepair: env.REPAIR_MISATTACHED,
  exportMaxRows: 10_000,
});

export const getDataSettings = (db: Tx, env: DataEnv, opts?: GetOpts) => loadGroup(db, "data", DataSettings.shape, defaultsData(env), opts);
export const saveDataSettings = (db: Tx, s: DataSettings) => saveGroup(db, "data", s);
