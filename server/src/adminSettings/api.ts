import { z } from "zod";
import { type GetOpts, type Tx, loadGroup } from "./index.js";

/** Settings > API & apps: switches and limits for the public API (/v1, src/auth/apiKey.ts). */
export const ApiSettings = z.object({
  // Off: keys made on this page stop working (403). Lead-source and Sales OS tokens from before keep working.
  enabled: z.boolean(),
  // After "Rotate", the old key keeps working this long so the other app can switch over (0 = stops at once).
  rotateGraceHours: z.number().int().min(0, "Can't be negative").max(168, "At most 168 hours (7 days)"),
  // Requests a minute for a new key (each key can be changed on its own).
  defaultRateLimitPerMin: z.number().int().min(10, "At least 10 a minute").max(6000, "At most 6000 a minute"),
});
export type ApiSettings = z.infer<typeof ApiSettings>;

export const DEFAULT_API: ApiSettings = { enabled: true, rotateGraceHours: 24, defaultRateLimitPerMin: 120 };

export const getApiSettings = (db: Tx, opts?: GetOpts) => loadGroup(db, "api", ApiSettings.shape, { ...DEFAULT_API }, opts);
