import { zohoUsage } from "./crm/apiUsage.js";
import { runCnrFeed } from "./lists/cnrFeed.js";
import { existsSync } from "node:fs";
import { type AlertSender, cliqSender } from "./alerts/cliq.js";
import { startAlertLoop } from "./alerts/checks.js";
import { activeCliqUrl, getAlertSettings } from "./adminSettings/alerts.js";
import { getCallingSettings } from "./adminSettings/calling.js";
import { getDataSettings } from "./adminSettings/data.js";
import { getAiSettings, seedAiSettings } from "./ai/settings.js";
import { holdBacklogTranscribeJobs } from "./calls/junk.js";
import { buildApp } from "./app.js";
import type { Deps } from "./context.js";
import { createGoogleVerifier } from "./auth/google.js";
import { DashboardOidc } from "./auth/oidc.js";
import { TokenService } from "./auth/tokens.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db.js";
import { LocalStorage } from "./storage/local.js";
import { startRetentionLoop } from "./privacy/retention.js";
import { backfillContactsFromCalls } from "./activity/callContacts.js";
import { backfillJunk } from "./calls/junk.js";
import { getCrmSettings } from "./adminSettings/crm.js";
import { CrmLoop, crmFromConfig, startCrmLoop, startFieldsBackfill } from "./crm/sync.js";
import { ZohoClient } from "./crm/zoho.js";
import { RepZoho } from "./crm/repZoho.js";
import { GmailAuth } from "./gmail/auth.js";
import { GmailSync } from "./gmail/sync.js";
import { AFTER_CALL_MS, SalesOsLoop } from "./salesos/sync.js";
import { WebhookSender } from "./webhooks/sender.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const config = loadConfig();
const db = createDb(config.DATABASE_URL);
const storage = new LocalStorage(config.STORAGE_DIR);
await storage.init();

const oidc = config.GOOGLE_WEB_CLIENT_SECRET
  ? DashboardOidc.create(config.GOOGLE_WEB_CLIENT_ID, config.GOOGLE_WEB_CLIENT_SECRET, config.PUBLIC_URL)
  : undefined;

const zoho = config.ZOHO_REFRESH_TOKEN
  ? new ZohoClient({
      clientId: config.ZOHO_CLIENT_ID,
      clientSecret: config.ZOHO_CLIENT_SECRET,
      refreshToken: config.ZOHO_REFRESH_TOKEN,
      accountsUrl: config.ZOHO_ACCOUNTS_URL,
      apiUrl: config.ZOHO_API_URL,
    })
  : undefined;
// Reps' own Zoho sign-ins (Settings > Zoho CRM): their calls are written to Zoho as them.
const repZoho =
  config.ZOHO_OAUTH_CLIENT_ID && config.ZOHO_OAUTH_CLIENT_SECRET
    ? new RepZoho(db, {
        clientId: config.ZOHO_OAUTH_CLIENT_ID,
        clientSecret: config.ZOHO_OAUTH_CLIENT_SECRET,
        secret: config.SESSION_SECRET,
        accountsUrl: config.ZOHO_ACCOUNTS_URL,
      })
    : undefined;
const crm = zoho ? crmFromConfig(db, config, zoho, repZoho) : undefined;
// Errors are logged through app.log once the app exists.
let logCrmError: (err: unknown) => void = () => {};
let logWarn: (msg: string) => void = () => {};

// The Cliq channel comes from Settings > Alerts (env CLIQ_WEBHOOK_URL only until an admin saves one), read on every
// alert pass, so changing or removing it needs no restart. null = alerts and daily reports are off.
let cachedSender: { url: string; send: AlertSender } | null = null;
const currentSender = async (): Promise<AlertSender | null> => {
  const url = activeCliqUrl(await getAlertSettings(db, config));
  if (!url) return null;
  if (cachedSender?.url !== url) cachedSender = { url, send: cliqSender(url, (m) => logWarn(m)) };
  return cachedSender.send;
};
/** For the CRM loop: sends through the current channel; false (not sent, retried later) while alerts are off. */
const settingsSender: AlertSender = async (text) => {
  const send = await currentSender();
  return send ? send(text) : false;
};
const crmLoop = crm ? new CrmLoop(crm, { db, onError: (err) => logCrmError(err), alert: settingsSender }) : undefined;

const deps: Deps = {
  config,
  db,
  storage,
  tokens: new TokenService(db, config.JWT_SECRET, config.SESSION_SECRET),
  verifyGoogle: createGoogleVerifier(config.GOOGLE_WEB_CLIENT_ID),
  oidc,
  crm,
  crmLoop,
  repZoho,
  // Performance page email: the same Google web client as the dashboard sign-in.
  gmailAuth: config.GOOGLE_WEB_CLIENT_SECRET
    ? new GmailAuth(db, { clientId: config.GOOGLE_WEB_CLIENT_ID, clientSecret: config.GOOGLE_WEB_CLIENT_SECRET, secret: config.SESSION_SECRET })
    : undefined,
};
deps.salesOs = new SalesOsLoop(deps, {
  onError: (err) => logWarn(`Sales OS sync: ${err instanceof Error ? err.message : String(err)}`),
  // Speed-to-lead manager alerts (Settings > Sales OS) go to the Settings > Alerts channel.
  alert: settingsSender,
  // No alert about a rep's leads while they are on a call, or just after it.
  onCall: (userId) => app.realtime.live.busy(userId, AFTER_CALL_MS),
});
const app = await buildApp(
  deps,
  {
    logger: {
      level: config.NODE_ENV === "production" ? "info" : "debug",
      redact: ["req.headers.authorization", "req.headers.cookie"],
    },
  },
);

if (!oidc) app.log.warn("GOOGLE_WEB_CLIENT_SECRET not set: dashboard sign-in disabled");
logWarn = (m) => app.log.warn(m);
// Ready before the first sign-in; if Google can't be reached now, that sign-in tries again.
oidc?.ready().catch((err: unknown) => app.log.warn({ err }, "google sign-in settings not read yet"));

// One-time: the AI on/off switches still only in env become stored settings (stored values are never changed).
await seedAiSettings(db, config).then(
  (keys) => keys.length > 0 && app.log.info({ keys }, "AI settings seeded from env"),
  (err: unknown) => app.log.error({ err }, "AI settings seed failed"),
);

// Older calls wait for a tap (Settings > AI > backlogAuto off): park every waiting one now, not only as the worker
// reaches them, so the call pages say "Tap Transcribe" straight away. Runs in the background (tens of thousands).
void getAiSettings(db, config)
  .then(async (ai) => (ai.backlogAuto ? null : holdBacklogTranscribeJobs(db)))
  .then(
    (r) => r && r.jobs > 0 && app.log.info(r, "older calls held for a tap"),
    (err: unknown) => app.log.error({ err }, "holding older calls failed"),
  );

// Every 5 minutes: Zoho Cliq alerts + daily reports (when Settings > Alerts has them on and a channel set), then
// the nightly repairs, which always run. The nightly wrong-recording repair follows Settings > Privacy & data.
const stopAlerts = startAlertLoop(db, storage, {
  sender: currentSender,
  settings: async () => {
    const [a, c] = await Promise.all([getAlertSettings(db, config), getCallingSettings(db)]);
    return { ...a, recording: c.recording };
  },
  repair: async () => {
    const d = await getDataSettings(db, config);
    return { enabled: d.nightlyRepair, everyMin: d.repairEveryMin, region: config.DEFAULT_PHONE_REGION, zoho };
  },
  onError: (err) => app.log.error({ err }, "alert checks / nightly repair failed"),
  log: (m) => app.log.info(m),
});

// Zoho CRM sync every minute (single instance); off when ZOHO_REFRESH_TOKEN is empty.
// Global Zoho failures back the loop off (5 to 60 min) and raise one Cliq alert. Only messages are logged.
logCrmError = (err) => app.log.error({ err: err instanceof Error ? err.message : err }, "zoho crm sync failed");
// Settings > Zoho CRM "Fill names from Zoho": once a day (checked hourly; a restart doesn't repeat it, it reads all of Zoho).
const fillNames = () =>
  void (async () => {
    if (!crm) return;
    const s = await getCrmSettings(db, config);
    if ((!s.fillNamesFromZoho && !s.pullZohoLeadStatus) || !(await crm.namesDue())) return;
    const r = await crm.fillNamesFromZoho({ names: s.fillNamesFromZoho, statuses: s.pullZohoLeadStatus });
    if (r) app.log.info(r, "filled contact names from zoho");
  })().catch((err: unknown) => app.log.error({ err: err instanceof Error ? err.message : err }, "fill names from zoho failed"));
const namesStart = setTimeout(fillNames, 5 * 60_000);
namesStart.unref();
const namesTimer = setInterval(fillNames, 60 * 60_000);
namesTimer.unref();
// Zoho API request counter (Settings > Zoho CRM): counts kept in memory, added to the table every minute.
const flushUsage = () => void zohoUsage.flush(db).catch((err: unknown) => app.log.error({ err: err instanceof Error ? err.message : err }, "zoho api usage flush failed"));
const usageTimer = setInterval(flushUsage, 60_000);
usageTimer.unref();
const crmRunner = crmLoop
  ? startCrmLoop(crmLoop)
  : (app.log.info("ZOHO_REFRESH_TOKEN not set: Zoho CRM sync disabled"), { stop: async () => {} });

// One-time: every number already called becomes a contact (guarded by alert_states; no-op once done).
void backfillContactsFromCalls(db, (m) => app.log.info(m)).catch((err) => app.log.error({ err }, "contacts backfill failed"));
// One-time: tag existing voicemail / no-talk transcripts and cancel queued transcriptions of junk calls (alert_states).
void backfillJunk(db, (m) => app.log.info(m)).catch((err) => app.log.error({ err }, "junk calls backfill failed"));
// One-time: calls already in Zoho get Call_Result / Voice Recording from the CRM loop's spare capacity (alert_states).
if (crmLoop) void startFieldsBackfill(db).catch((err) => app.log.error({ err }, "zoho call fields backfill failed to start"));

// Sales OS link (Settings > Sales OS): reps' open leads in, calls back out. Idle until an admin switches it on.
const salesOsRunner = deps.salesOs.start();

// Webhooks (Settings > API & apps): posts queued events to other apps, with retries.
deps.webhooks = new WebhookSender(db, {
  sessionSecret: config.SESSION_SECRET,
  allowPrivate: config.WEBHOOK_ALLOW_PRIVATE,
  log: (msg, err) => (err ? app.log.error({ err }, msg) : app.log.warn(msg)),
});
const webhookRunner = deps.webhooks.start();

// Daily audio retention; a no-op until an admin sets retentionMonths (default: keep forever).
const stopRetention = startRetentionLoop(
  db,
  storage,
  (err) => app.log.error({ err }, "retention run failed"),
  (r) => app.log.info(r, "retention: deleted old audio files"),
);

// Every 6 h, drop half-uploaded files no phone has continued for 3 days.
const sweepPartials = () =>
  storage.sweepPartials(3 * 86400_000).then(
    (n) => n > 0 && app.log.info({ removed: n }, "removed stale partial uploads"),
    (err: unknown) => app.log.error({ err }, "partial upload sweep failed"),
  );
void sweepPartials();
const partialTimer = setInterval(sweepPartials, 6 * 3600_000);
partialTimer.unref();

// SDR pool lists (feed = CNR): not-answered calls join the pool every 5 minutes.
// One pass at a time: a slow pass must not overlap the next tick. First pass at startup, like the other timers.
let feeding = false;
const feedPools = () => {
  if (feeding) return;
  feeding = true;
  void runCnrFeed(db)
    .then(
      (r) => (r.added || r.reopened || r.removed) && app.log.info(r, "sdr pool feed"),
      (err: unknown) => app.log.error({ err }, "sdr pool feed failed"),
    )
    .finally(() => (feeding = false));
};
feedPools();
const poolTimer = setInterval(feedPools, 5 * 60_000);
poolTimer.unref();

// Performance page email: connected reps' Gmail metadata every 5 minutes, one pass at a time.
const gmailSync = deps.gmailAuth ? new GmailSync(db, deps.gmailAuth) : undefined;
let mailing = false;
const syncMail = () => {
  if (!gmailSync || mailing) return;
  mailing = true;
  void gmailSync
    .runAll()
    .then(
      (r) => r.failed > 0 && app.log.warn(r, "gmail sync"),
      (err: unknown) => app.log.error({ err }, "gmail sync failed"),
    )
    .finally(() => (mailing = false));
};
syncMail();
const mailTimer = setInterval(syncMail, 5 * 60_000);
mailTimer.unref();

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  // Never hang: the proxy sends requests here until this process is gone (Docker kills it at 30 s).
  setTimeout(() => process.exit(0), 20_000).unref();
  stopAlerts();
  stopRetention();
  clearInterval(partialTimer);
  clearInterval(usageTimer);
  await salesOsRunner.stop();
  await webhookRunner.stop();
  // Let a running CRM pass finish (it releases its claimed calls), but don't hang shutdown on Zoho.
  await Promise.race([crmRunner.stop(), new Promise((r) => setTimeout(r, 10_000))]);
  await zohoUsage.flush(db).catch(() => {});
  // From here new requests are refused, so be gone quickly: requests under way get 3 seconds.
  setTimeout(() => app.server.closeAllConnections(), 3000).unref();
  await app.close();
  await Promise.race([db.$disconnect(), new Promise((r) => setTimeout(r, 1000))]);
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ host: "0.0.0.0", port: config.PORT });
