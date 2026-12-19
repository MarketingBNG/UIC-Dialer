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
  // Live updates (webhooks): off stops sending; events that happen meanwhile are not kept.
  webhooksEnabled: z.boolean(),
  // Tries per event before it is marked failed (backoff 1 min, 5 min, 30 min, 2 h, then every 6 h).
  webhookMaxAttempts: z.number().int().min(1, "At least 1").max(15, "At most 15"),
  // How long to wait for the other app to answer each delivery.
  webhookTimeoutSec: z.number().int().min(2, "At least 2 seconds").max(30, "At most 30 seconds"),
  // An endpoint is paused after this many failed tries in a row (an admin or the app switches it back on).
  webhookPauseAfterFailures: z.number().int().min(5, "At least 5").max(1000, "At most 1000"),
  // One-click connect: other apps may ask an admin to approve a connection (/connect).
  connectEnabled: z.boolean(),
  // Lead-source tokens (X-UIC-Lead-Token) and the Sales OS token from before API keys. Off: they stop (401).
  legacyTokensEnabled: z.boolean(),
  // New keys stop working after this many days (0 = never). Each key can be changed on its own.
  defaultKeyExpiryDays: z.number().int().min(0, "Can't be negative").max(730, "At most 730 days (2 years)"),
});
export type ApiSettings = z.infer<typeof ApiSettings>;

export const DEFAULT_API: ApiSettings = {
  enabled: true,
  rotateGraceHours: 24,
  defaultRateLimitPerMin: 120,
  webhooksEnabled: true,
  webhookMaxAttempts: 8,
  webhookTimeoutSec: 10,
  webhookPauseAfterFailures: 50,
  connectEnabled: true,
  legacyTokensEnabled: true,
  defaultKeyExpiryDays: 0,
};

export const getApiSettings = (db: Tx, opts?: GetOpts) => loadGroup(db, "api", ApiSettings.shape, { ...DEFAULT_API }, opts);
