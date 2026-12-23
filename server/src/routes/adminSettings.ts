import { istDay, usageReport, zohoUsage } from "../crm/apiUsage.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireSession } from "../auth/guards.js";
import { requirePage } from "../auth/pages.js";
import { HttpError, type Deps } from "../context.js";
import { audit } from "../audit.js";
import { applyPatch, saveGroup, storedGroup, type SettingsGroup } from "../adminSettings/index.js";
import { AiSettings, MODEL_CHOICES, TRANSCRIBE_LANGUAGES, getAiSettings } from "../adminSettings/ai.js";
import { AlertSettings, getAlertSettings, maskAlerts } from "../adminSettings/alerts.js";
import { CrmSettings, getCrmSettings } from "../adminSettings/crm.js";
import { holdBacklogTranscribeJobs, releaseHeldBacklog } from "../calls/junk.js";
import { CallingSettings, CallingSettingsSave, getCallingSettings } from "../adminSettings/calling.js";
import { SecuritySettings, SecuritySettingsSave, getSecuritySettings, securityInfo } from "../adminSettings/security.js";
import { DataSettings, getDataSettings } from "../adminSettings/data.js";
import { workerProvider, workerRunsKind } from "../ai/settings.js";

/** A patch: a JSON object whose keys all belong to the group. Values are checked after merging (full schema). */
function readPatch(body: unknown, shape: z.ZodRawShape): Record<string, unknown> {
  const patch = z.record(z.string(), z.unknown()).parse(body ?? {});
  const unknown = Object.keys(patch).filter((k) => !(k in shape));
  if (unknown.length > 0) throw new HttpError(400, `Unknown setting: ${unknown.join(", ")}`);
  return patch;
}

/** Checks a value; a bad one answers 400 with the rule's own plain-English message (not a generic "Invalid request"). */
function check<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const first = r.error.issues[0];
  throw new HttpError(400, first?.message ?? "Invalid setting");
}

/**
 * Saves only what the admin sent: the stored row plus the patch (nested objects merged one level). Keys never saved
 * stay unstored, so they keep following today's default (env value or constant) until an admin saves them.
 */
async function savePatch(deps: Deps, group: SettingsGroup, patch: Record<string, unknown>, checked: object): Promise<void> {
  const clean = checked as Record<string, unknown>;
  // Checked (e.g. trimmed) values for plain keys; nested objects keep only the sub-keys sent (so one model choice
  // doesn't pin the others).
  const toStore = Object.fromEntries(
    Object.entries(patch).map(([k, v]) => [k, v !== null && typeof v === "object" && !Array.isArray(v) ? v : clean[k]]),
  );
  await saveGroup(deps.db, group, applyPatch((await storedGroup(deps.db, group)) ?? {}, toStore));
}

/**
 * Admin Settings groups: GET returns the effective values (stored over today's defaults), PUT takes a partial,
 * checks the merged result against the full rules (400 when invalid), saves and audits the change. ADMIN only.
 */
export async function adminSettingsRoutes(app: FastifyInstance, deps: Deps) {
  const admins = { preHandler: requirePage(deps, "settings", ["ADMIN"]) };
  const fresh = { fresh: true };

  // ---- AI ----------------------------------------------------------------
  // savedModels: features whose model an admin chose; the others follow the worker's own setting.
  const aiView = async (ai: AiSettings) => {
    const stored = await storedGroup(deps.db, "ai");
    const models = stored?.["models"];
    const savedModels = models && typeof models === "object" ? Object.keys(models).filter((k) => k in ai.models) : [];
    return {
      ...ai,
      savedModels,
      modelChoices: MODEL_CHOICES,
      languages: TRANSCRIBE_LANGUAGES,
      // Read-only: one transcription service per worker, set by the server team.
      provider: workerProvider(),
      workerScoring: workerRunsKind("score"),
      workerBriefs: workerRunsKind("brief"),
    };
  };
  app.get("/api/settings/ai", admins, async () => aiView(await getAiSettings(deps.db, deps.config, fresh)));
  app.put("/api/settings/ai", admins, async (req) => {
    const patch = readPatch(req.body, AiSettings.shape);
    const before = await getAiSettings(deps.db, deps.config, fresh);
    const next = check(AiSettings, applyPatch(before, patch));
    await savePatch(deps, "ai", patch, next);
    await audit(deps, req, "SETTINGS_CHANGE", { ai: patch });
    // Older calls: switched on, the held ones go back in line; switched off, the waiting ones are held now.
    if (next.backlogAuto && !before.backlogAuto) req.log.info({ released: await releaseHeldBacklog(deps.db) }, "older calls back in line");
    if (!next.backlogAuto && before.backlogAuto) req.log.info({ held: await holdBacklogTranscribeJobs(deps.db) }, "older calls held for a tap");
    return aiView(next);
  });

  // ---- Alerts (the Cliq channel link is a secret: never returned or logged) ----
  app.get("/api/settings/alerts", admins, async () => maskAlerts(await getAlertSettings(deps.db, deps.config, fresh)));
  app.put("/api/settings/alerts", admins, async (req) => {
    const patch = readPatch(req.body, AlertSettings.shape);
    // cliqWebhookUrl: a string replaces it, null removes it, absent keeps it.
    if (patch["cliqWebhookUrl"] === "") patch["cliqWebhookUrl"] = null;
    // The strict Zoho-link rule applies only to a link sent now; one already in place is kept as it is.
    const rules = "cliqWebhookUrl" in patch ? AlertSettings : AlertSettings.extend({ cliqWebhookUrl: z.string().nullable() });
    const next = check(rules, applyPatch(await getAlertSettings(deps.db, deps.config, fresh), patch));
    await savePatch(deps, "alerts", patch, next);
    const logged: Record<string, unknown> = { ...patch };
    if ("cliqWebhookUrl" in logged) logged["cliqWebhookUrl"] = logged["cliqWebhookUrl"] === null ? "(cleared)" : "(changed)";
    await audit(deps, req, "SETTINGS_CHANGE", { alerts: logged });
    return maskAlerts(next);
  });

  // ---- Zoho CRM ------------------------------------------------------------
  app.get("/api/settings/crm", admins, async () => getCrmSettings(deps.db, deps.config, fresh));
  app.put("/api/settings/crm", admins, async (req) => {
    const patch = readPatch(req.body, CrmSettings.shape);
    const next = check(CrmSettings, applyPatch(await getCrmSettings(deps.db, deps.config, fresh), patch));
    await savePatch(deps, "crm", patch, next);
    await audit(deps, req, "SETTINGS_CHANGE", { crm: patch });
    return next;
  });

  // Zoho API requests UIC sent per day (crm/apiUsage.ts), today's busiest kinds, and the daily allowance.
  app.get("/api/settings/crm/usage", admins, async () => {
    await zohoUsage.flush(deps.db).catch(() => {});
    const today = istDay(new Date());
    const s = await getCrmSettings(deps.db, deps.config, fresh);
    return { today, allowance: s.apiDailyAllowance, ...(await usageReport(deps.db, 31, today)) };
  });

  // Fill names from Zoho: status, and "Fill now" (runs in the background; the page polls the status).
  app.get("/api/settings/crm/names", admins, async () => ({ available: !!deps.crm, ...(deps.crm?.names ?? { running: false, last: null, lastError: null }) }));
  app.post("/api/settings/crm/names", admins, async (req) => {
    if (!deps.crm) throw new HttpError(400, "Zoho CRM isn't connected on this server");
    if (!deps.crm.names.running) {
      await audit(deps, req, "SETTINGS_CHANGE", { crm: { fillNamesFromZoho: "run now" } });
      void deps.crm.fillNamesFromZoho().catch((e: unknown) => req.log.error({ err: (e as Error).message }, "fill names from zoho failed"));
    }
    return { available: true, ...deps.crm.names };
  });

  // ---- Calling (callback times, list hold, phone reminder + recording rules; pushed to phones) ----
  app.get("/api/settings/calling", admins, async () => getCallingSettings(deps.db, fresh));
  app.put("/api/settings/calling", admins, async (req) => {
    const patch = readPatch(req.body, CallingSettings.shape);
    const next = check(CallingSettingsSave, applyPatch(await getCallingSettings(deps.db, fresh), patch));
    await savePatch(deps, "calling", patch, next);
    await audit(deps, req, "SETTINGS_CHANGE", { calling: patch });
    return next;
  });

  // ---- Security (sign-in domain and default country are read-only by design) ----
  app.get("/api/settings/security", admins, async () => ({
    ...(await getSecuritySettings(deps.db, fresh)),
    info: securityInfo(deps.config),
  }));
  app.put("/api/settings/security", admins, async (req) => {
    const patch = readPatch(req.body, SecuritySettings.shape);
    const next = check(SecuritySettingsSave, applyPatch(await getSecuritySettings(deps.db, fresh), patch));
    await savePatch(deps, "security", patch, next);
    await audit(deps, req, "SETTINGS_CHANGE", { security: patch });
    return { ...next, info: securityInfo(deps.config) };
  });

  // ---- Data (storage, maintenance, export) ----------------------------------
  app.get("/api/settings/data", admins, async () => getDataSettings(deps.db, deps.config, fresh));
  app.put("/api/settings/data", admins, async (req) => {
    const patch = readPatch(req.body, DataSettings.shape);
    const next = check(DataSettings, applyPatch(await getDataSettings(deps.db, deps.config, fresh), patch));
    await savePatch(deps, "data", patch, next);
    await audit(deps, req, "SETTINGS_CHANGE", { data: patch });
    return next;
  });
}
