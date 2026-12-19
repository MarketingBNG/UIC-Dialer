import { parseCidr } from "./auth/proxy.js";
import { z } from "zod";

const csv = z
  .string()
  .optional()
  .transform((v) =>
    (v ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(8000),
  PUBLIC_URL: z.url().default("http://localhost:8000"),
  /** "dev" on the test server: Windows sign-in goes to the UIC Dialer DEV app, /download offers its installer. */
  APP_FLAVOR: z.enum(["prod", "dev"]).default("prod"),
  DATABASE_URL: z.string().min(1),
  STORAGE_DIR: z.string().default("./data/recordings"),
  MAX_UPLOAD_MB: z.coerce.number().int().positive().default(200),

  // Google OAuth. The web client ID is also the audience of ID tokens sent by the app.
  GOOGLE_WEB_CLIENT_ID: z.string().min(1),
  GOOGLE_WEB_CLIENT_SECRET: z.string().default(""),
  // Optional Google Workspace domain; users from it are auto-provisioned as agents.
  ALLOWED_DOMAIN: z.string().optional().transform((v) => v?.trim().toLowerCase() || undefined),
  ADMIN_EMAILS: csv,

  // 32+ byte secrets, e.g. `openssl rand -base64 48`.
  JWT_SECRET: z.string().min(32),
  SESSION_SECRET: z.string().min(32),
  WORKER_TOKEN: z.string().min(32),
  // Optional: enables /internal/import/* for bulk-importing already-copied recordings.
  IMPORT_TOKEN: z.string().min(32).optional().or(z.literal("").transform(() => undefined)),
  // Optional: enables POST /internal/app/publish, used by CI to publish a signed APK for the in-app updater.
  APP_PUBLISH_TOKEN: z.string().min(32).optional().or(z.literal("").transform(() => undefined)),

  // Initial default only: Zoho Cliq channel incoming-webhook URL (includes its zapikey: a secret). Admins set or
  // remove it in Settings > Alerts, which always wins once saved.
  CLIQ_WEBHOOK_URL: z.url().optional().or(z.literal("").transform(() => undefined)),

  // Zoho CRM sync (docs/zoho-crm-setup.md). Off while ZOHO_REFRESH_TOKEN is empty. Secrets: never log.
  ZOHO_CLIENT_ID: z.string().default(""),
  ZOHO_CLIENT_SECRET: z.string().default(""),
  ZOHO_REFRESH_TOKEN: z.string().default(""),
  ZOHO_ACCOUNTS_URL: z.url().default("https://accounts.zoho.in"),
  ZOHO_API_URL: z.url().default("https://www.zohoapis.in"),
  // Reps' own Zoho sign-in (docs/zoho-crm-setup.md "Each rep's own Zoho sign-in"): a Zoho *server-based* client with
  // redirect URI <PUBLIC_URL>/auth/zoho/callback. Off while empty (every call then uses ZOHO_REFRESH_TOKEN). Leave
  // unset on DEV: there is one Zoho org, so a rep's token from DEV would write live Zoho. Secrets: never log.
  ZOHO_OAUTH_CLIENT_ID: z.string().default(""),
  ZOHO_OAUTH_CLIENT_SECRET: z.string().default(""),
  // Zoho CRM web UI, for "open in Zoho" links on the dashboard.
  ZOHO_CRM_WEB_URL: z.url().default("https://crm.zoho.in"),
  // Initial default only (Settings > Zoho CRM wins once saved): unknown numbers become a new Lead instead of "no match".
  ZOHO_CREATE_UNKNOWN_LEADS: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((v) => v === "true" || v === "1"),

  // Extra proxy addresses to trust in X-Forwarded-For besides Cloudflare and private networks (comma-separated CIDRs).
  TRUSTED_PROXIES: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean))
    .superRefine((list, ctx) => {
      const bad = list.filter((r) => !parseCidr(r));
      if (bad.length) ctx.addIssue({ code: "custom", message: `TRUSTED_PROXIES: not an IP address or range: ${bad.join(", ")}` });
    }),

  // Development / tests only: lets webhooks reach localhost and private addresses (and plain http). Never in production.
  WEBHOOK_ALLOW_PRIVATE: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((v) => v === "true" || v === "1"),

  DEFAULT_PHONE_REGION: z.string().length(2).default("IN"),
  // Initial default only (Settings > Privacy & data wins once saved): nightly repair of recordings attached to the
  // wrong call (src/calls/misattached.ts). Rewrites calls and deletes the wrong Zoho Calls/Notes (needs Zoho for those).
  // Not a deploy-time switch; on by default.
  REPAIR_MISATTACHED: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((v) => v === "true" || v === "1"),

  // Initial default only (Settings > AI wins once saved): queue an English translation job after every transcript.
  TRANSLATE_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((v) => v !== "false" && v !== "0"),

  // Initial default only, seeded into settings.ai at startup (Settings > AI wins): queue an AI summary job after every
  // English translation, or after the transcript when translation is off. Counts toward the Claude cap.
  SUMMARIZE_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((v) => v === "true" || v === "1"),

  // Default for Settings > AI > "Only when someone clicks" until an admin saves it: summaries and coaching scores
  // are made on click, not after every call (saves Claude credits).
  AI_ON_DEMAND: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((v) => v !== "false" && v !== "0"),

  // Default for Settings > AI > "Transcribe older calls automatically" until an admin saves it. Off: backlog / import
  // calls are transcribed only when someone taps Transcribe (no Fireflies minutes or translation spend until then).
  AI_BACKLOG_AUTO: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((v) => v === "true" || v === "1"),

  // Initial default only, seeded into settings.ai at startup (Settings > AI wins): coaching (a score job) after
  // every summary. Counts toward the Claude cap.
  SCORE_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((v) => v === "true" || v === "1"),

  // Initial default only, seeded into settings.ai at startup (Settings > AI wins): a "next call plan" (brief) job for
  // the contact after each scored / summarized call. Counts toward the Claude cap.
  BRIEFS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((v) => v === "true" || v === "1"),

  // Initial default only (Settings > Privacy & data wins once saved): queue a compress job after transcription when
  // the stored audio is above 40 kbps (worker needs ffmpeg).
  COMPRESS_AFTER_TRANSCRIBE: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((v) => v === "true" || v === "1"),

  // Audio uploads (PUT /v1/calls/:id/audio) allowed per phone per hour; extra ones get 429 and retry later.
  UPLOAD_RATE_PER_HOUR: z.coerce.number().int().positive().default(2000),
  // Calls uploaded to Fireflies and still waiting for a transcript at once. Fireflies slows to a crawl when handed
  // hundreds at a time; 20-40 gave ~200 an hour.
  FIREFLIES_MAX_IN_FLIGHT: z.coerce.number().int().positive().default(40),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
