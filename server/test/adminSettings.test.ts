import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "../src/generated/prisma/client.js";
import { settingsCache } from "../src/adminSettings/index.js";
import { defaultsAi, getAiSettings, seedAiSettings } from "../src/adminSettings/ai.js";
import { activeCliqUrl, defaultsAlerts, getAlertSettings } from "../src/adminSettings/alerts.js";
import { defaultsCrm, getCrmSettings, saveCrmSettings } from "../src/adminSettings/crm.js";
import { DEFAULT_CALLING, saveCallingSettings } from "../src/adminSettings/calling.js";
import { DEFAULT_SECURITY, saveSecuritySettings } from "../src/adminSettings/security.js";
import { defaultsData, getDataSettings } from "../src/adminSettings/data.js";
import { alertTick, evaluateChecks } from "../src/alerts/checks.js";
import { dailyCallingReport } from "../src/alerts/callingReport.js";
import { dailyPhoneReport } from "../src/alerts/dailyReport.js";
import { SESSION_COOKIE } from "../src/auth/guards.js";
import { CrmSync, crmLiveFromSettings } from "../src/crm/sync.js";
import type { ZohoClient } from "../src/crm/zoho.js";
import { DEFAULT_DEVICE_CONFIG, getSettings } from "../src/settings.js";
import type { LocalStorage } from "../src/storage/local.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let adminEmail: string;
let repEmail: string;
const HOUR = 3600_000;
const GROUPS = { ai: Prisma.DbNull, alerts: Prisma.DbNull, crm: Prisma.DbNull, calling: Prisma.DbNull, security: Prisma.DbNull, data: Prisma.DbNull };
const CLIQ = "https://cliq.zoho.in/api/v2/channelsbyname/alerts/message?zapikey=SECRETKEY123";

beforeAll(async () => {
  t = await setupTestApp({ SUMMARIZE_ENABLED: "true", CLIQ_WEBHOOK_URL: "https://cliq.zoho.in/api/v2/x?zapikey=ENVKEY" });
  adminEmail = uniqueEmail("asadmin");
  repEmail = uniqueEmail("asrep");
  await t.db.user.create({ data: { email: adminEmail, role: "ADMIN" } });
  await t.db.user.create({ data: { email: repEmail } });
  await t.db.setting.upsert({ where: { id: 1 }, create: { id: 1, deviceConfig: DEFAULT_DEVICE_CONFIG }, update: {} });
});
// Other test files share the database: leave no stored settings behind.
beforeEach(async () => {
  await t.db.setting.updateMany({ data: GROUPS });
});
afterEach(async () => {
  settingsCache.ttlMs = 0;
  await t.db.setting.updateMany({ data: GROUPS });
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const get = async (url: string, email = adminEmail) => t.app.inject({ method: "GET", url, headers: await t.sessionFor(email) });
const put = async (url: string, payload: object, email = adminEmail) =>
  t.app.inject({ method: "PUT", url, headers: await t.sessionFor(email), payload });

describe("defaults and stored values", () => {
  it("with nothing stored, every group is today's env value or constant", async () => {
    const ai = (await get("/api/settings/ai")).json();
    expect(ai).toMatchObject(defaultsAi(t.config));
    expect(ai.summarize).toBe(true);
    expect(ai.modelChoices.map((m: { id: string }) => m.id)).toContain("claude-haiku-5-5");
    const alerts = (await get("/api/settings/alerts")).json();
    const { cliqWebhookUrl: _u, ...alertDefaults } = defaultsAlerts(t.config);
    expect(alerts).toMatchObject(alertDefaults);
    expect(alerts.cliqWebhook).toEqual({ set: true, host: "cliq.zoho.in" });
    expect((await get("/api/settings/crm")).json()).toEqual(defaultsCrm(t.config));
    expect((await get("/api/settings/calling")).json()).toEqual(DEFAULT_CALLING);
    expect((await get("/api/settings/security")).json()).toMatchObject({ ...DEFAULT_SECURITY, info: { defaultCountry: "IN" } });
    expect((await get("/api/settings/data")).json()).toEqual(defaultsData(t.config));
    expect(defaultsData(t.config)).toMatchObject({ autoCompress: false, nightlyRepair: true, exportMaxRows: 10_000 });
  });

  it("a stored value wins over env (SUMMARIZE_ENABLED=true, stored false)", async () => {
    expect((await put("/api/settings/ai", { summarize: false })).statusCode).toBe(200);
    expect((await getAiSettings(t.db, t.config)).summarize).toBe(false);
    expect((await get("/api/features", repEmail)).json()).toMatchObject({ summaries: false });
    // A stored Cliq link wins over CLIQ_WEBHOOK_URL; removing it turns alerts off even though env has one.
    await put("/api/settings/alerts", { cliqWebhookUrl: null });
    expect(activeCliqUrl(await getAlertSettings(t.db, t.config))).toBeNull();
  });

  it("an old ai row { coaching, briefs } still parses; a bad stored value falls back for that key only", async () => {
    await t.db.setting.updateMany({ data: { ai: { coaching: true, briefs: true } } });
    expect(await getAiSettings(t.db, t.config)).toMatchObject({ coaching: true, briefs: true, summarize: true, translate: true });
    await t.db.setting.updateMany({ data: { ai: { models: { translate: "gpt-9", summary: "claude-haiku-5-5" } } } });
    expect((await getAiSettings(t.db, t.config)).models).toMatchObject({ translate: "claude-opus-5-5", summary: "claude-haiku-5-5" });
  });

  it("the AI seed writes env values once and never touches stored ones", async () => {
    await t.db.setting.updateMany({ data: { ai: { coaching: false } } });
    expect(await seedAiSettings(t.db, t.config)).toEqual(["summarize", "briefs", "translate"]);
    const row = await t.db.setting.findUniqueOrThrow({ where: { id: 1 } });
    expect(row.ai).toEqual({ coaching: false, summarize: true, briefs: false, translate: true });
    expect(await seedAiSettings(t.db, t.config)).toEqual([]);
  });
});

describe("saves store only what was sent", () => {
  it("a switch save pins no model; one model save pins only that model", async () => {
    expect((await put("/api/settings/ai", { coaching: true })).statusCode).toBe(200);
    let row = await t.db.setting.findUniqueOrThrow({ where: { id: 1 } });
    expect(row.ai).toEqual({ coaching: true });
    expect((await get("/api/settings/ai")).json().savedModels).toEqual([]);
    expect((await put("/api/settings/ai", { models: { summary: "claude-haiku-5-5" } })).statusCode).toBe(200);
    row = await t.db.setting.findUniqueOrThrow({ where: { id: 1 } });
    expect(row.ai).toEqual({ coaching: true, models: { summary: "claude-haiku-5-5" } });
    expect((await get("/api/settings/ai")).json().savedModels).toEqual(["summary"]);
  });

  it("a bad value answers with the rule's own message", async () => {
    const res = await put("/api/settings/alerts", { cliqWebhookUrl: "http://example.com/x" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("Zoho Cliq channel link");
  });

  it("an env link outside the Zoho rule doesn't block other alert saves, and isn't stored", async () => {
    const cfg = t.config as { CLIQ_WEBHOOK_URL?: string };
    const before = cfg.CLIQ_WEBHOOK_URL;
    cfg.CLIQ_WEBHOOK_URL = "https://proxy.example.com/hook";
    try {
      expect((await put("/api/settings/alerts", { repeatHours: 3 })).statusCode).toBe(200);
      const row = await t.db.setting.findUniqueOrThrow({ where: { id: 1 } });
      expect(row.alerts).toEqual({ repeatHours: 3 });
    } finally {
      cfg.CLIQ_WEBHOOK_URL = before;
    }
  });
});

describe("PUT validation and access", () => {
  it("rejects bad values with 400", async () => {
    const bad: [string, object][] = [
      ["/api/settings/alerts", { cliqWebhookUrl: "http://cliq.zoho.in/x" }],
      ["/api/settings/alerts", { cliqWebhookUrl: "https://evil.example.com/zoho.in" }],
      ["/api/settings/alerts", { claudeBudgetPcts: [50, 80] }],
      ["/api/settings/alerts", { firefliesBudgetPcts: [80, 50, 100] }],
      ["/api/settings/alerts", { phoneSilentHours: 2 }],
      ["/api/settings/crm", { dialerSettleMin: 2000 }],
      ["/api/settings/calling", { slotHours: { morning: 16 } }],
      ["/api/settings/calling", { listHoldMin: 1 }],
      ["/api/settings/security", { sessionIdleDays: 30, sessionMaxDays: 10 }],
      ["/api/settings/data", { exportMaxRows: 50 }],
      ["/api/settings/data", { somethingElse: true }],
      ["/api/settings/ai", { models: { translate: "gpt-9" } }],
    ];
    for (const [url, body] of bad) expect((await put(url, body)).statusCode, `${url} ${JSON.stringify(body)}`).toBe(400);
  });

  it("only admins may read or change settings", async () => {
    for (const g of ["ai", "alerts", "crm", "calling", "security", "data"]) {
      expect((await get(`/api/settings/${g}`, repEmail)).statusCode).toBe(403);
      expect((await put(`/api/settings/${g}`, {}, repEmail)).statusCode).toBe(403);
    }
  });

  it("audits every save; the Cliq link never appears in the response or the audit", async () => {
    const res = await put("/api/settings/alerts", { cliqWebhookUrl: CLIQ, repeatHours: 12 });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain("SECRETKEY123");
    expect(res.json()).toMatchObject({ repeatHours: 12, cliqWebhook: { set: true, host: "cliq.zoho.in" } });
    expect((await get("/api/settings/alerts")).body).not.toContain("SECRETKEY123");
    const log = await t.db.auditLog.findFirst({ where: { action: "SETTINGS_CHANGE" }, orderBy: { createdAt: "desc" } });
    expect(log?.detail).toEqual({ alerts: { cliqWebhookUrl: "(changed)", repeatHours: 12 } });
    expect((await getAlertSettings(t.db, t.config)).cliqWebhookUrl).toBe(CLIQ);

    await put("/api/settings/alerts", { cliqWebhookUrl: null });
    const cleared = await t.db.auditLog.findFirst({ where: { action: "SETTINGS_CHANGE" }, orderBy: { createdAt: "desc" } });
    expect(cleared?.detail).toEqual({ alerts: { cliqWebhookUrl: "(cleared)" } });
    expect((await get("/api/settings/alerts")).json().cliqWebhook).toEqual({ set: false, host: null });

    await put("/api/settings/crm", { dialerSettleMin: 45 });
    const crm = await t.db.auditLog.findFirst({ where: { action: "SETTINGS_CHANGE" }, orderBy: { createdAt: "desc" } });
    expect(crm?.detail).toEqual({ crm: { dialerSettleMin: 45 } });
  });

  it("a nested patch merges with the current values", async () => {
    const res = await put("/api/settings/calling", { slotHours: { morning: 9 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().slotHours).toEqual({ morning: 9, afternoon: 15, evening: 18 });
  });
});

describe("cache", () => {
  it("serves cached values for the TTL and drops them on save", async () => {
    settingsCache.ttlMs = 30_000;
    expect((await getCrmSettings(t.db, t.config)).dialerSettleMin).toBe(15);
    await t.db.setting.updateMany({ data: { crm: { dialerSettleMin: 5 } } });
    expect((await getCrmSettings(t.db, t.config)).dialerSettleMin).toBe(15); // cached
    expect((await getCrmSettings(t.db, t.config, { fresh: true })).dialerSettleMin).toBe(5);
    await saveCrmSettings(t.db, { ...defaultsCrm(t.config), dialerSettleMin: 7 });
    expect((await getCrmSettings(t.db, t.config)).dialerSettleMin).toBe(7);
  });
});

describe("settings applied", () => {
  it("CRM: dialer calls wait for the admin's settle time", async () => {
    const user = await t.db.user.create({ data: { email: uniqueEmail("ascrm") } });
    const call = await t.db.call.create({
      data: {
        id: randomUUID(), userId: user.id, phoneE164: "+919811111111", direction: "OUTGOING",
        startedAt: new Date(Date.now() - 10 * 60_000), durationS: 40, status: "UPLOADED", via: "APP",
        originalSha256: sha256(randomBytes(8)),
      },
    });
    const sync = new CrmSync(t.db, {} as ZohoClient, {
      publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: false,
      live: () => crmLiveFromSettings(t.db, t.config),
    });
    expect(await sync.candidates(1000)).not.toContain(call.id); // default 15 min
    await put("/api/settings/crm", { dialerSettleMin: 5 });
    expect(await sync.candidates(1000)).toContain(call.id);
    await t.db.call.delete({ where: { id: call.id } });
  });

  it("phone-silent alert uses the admin's hours", async () => {
    const user = await t.db.user.create({ data: { email: uniqueEmail("assilent") } });
    await t.db.device.updateMany({ data: { lastSeenAt: new Date() } });
    const d = await t.db.device.create({ data: { userId: user.id, installId: randomUUID(), lastSeenAt: new Date(Date.now() - 10 * HOUR) } });
    const storage = { diskUsage: async () => ({ totalBytes: 100, freeBytes: 90 }) } as unknown as LocalStorage;
    const silent = async (h?: number) =>
      (await evaluateChecks(t.db, storage, new Date(), h ? { phoneSilentHours: h } : {})).find((c) => c.key === "phones-silent")!;
    expect((await silent()).firing).toBe(false);
    const fired = await silent(6);
    expect(fired.firing).toBe(true);
    expect(fired.text).toContain("not seen for 6 h");
    await t.db.device.delete({ where: { id: d.id } });
  });

  it("budget warning levels come from settings", async () => {
    const storage = { diskUsage: async () => ({ totalBytes: 100, freeBytes: 90 }) } as unknown as LocalStorage;
    const keys = (await evaluateChecks(t.db, storage, new Date(), { claudeBudgetPcts: [50, 100], firefliesBudgetPcts: [30, 90, 100] })).map((c) => c.key);
    expect(keys).toEqual(expect.arrayContaining(["claude-spend-50", "claude-spend-100", "fireflies-budget-30", "fireflies-budget-90"]));
    expect(keys).not.toContain("claude-spend-80");
    const defaults = (await evaluateChecks(t.db, storage, new Date())).map((c) => c.key);
    expect(defaults).toEqual(expect.arrayContaining(["claude-spend-80", "fireflies-budget-80"]));
  });

  it("report hour and the report on/off switch", async () => {
    // 04:00 UTC = 09:30 IST on a day no other test uses.
    const now = new Date("2031-03-05T04:00:00Z");
    const sent: string[] = [];
    const send = async (m: string) => (sent.push(m), true);
    await t.db.alertState.deleteMany({ where: { key: { contains: "2031-03-05" } } });
    expect(await dailyCallingReport(t.db, send, now, { enabled: true, hour: 10 })).toBe(false);
    expect(await dailyCallingReport(t.db, send, now, { enabled: false, hour: 9 })).toBe(false);
    expect(await dailyPhoneReport(t.db, send, now, { enabled: false, hour: 0 })).toBe(false);
    expect(sent).toHaveLength(0);
    expect(await dailyCallingReport(t.db, send, now, { enabled: true, hour: 9 })).toBe(true);
    expect(sent).toHaveLength(1);
    await t.db.alertState.deleteMany({ where: { key: { contains: "2031-03-05" } } });
  });

  it("sessions: idle and maximum days", async () => {
    const { user } = await t.loginDevice(uniqueEmail("assess"));
    const sealedAt = async (msAgo: number, sinceS?: number) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() - msAgo);
      const s = await t.tokens.seal({ typ: "session", uid: user.id, ...(sinceS ? { since: sinceS } : {}) }, 90 * 86400);
      vi.useRealTimers();
      return `${SESSION_COOKIE}=${s}`;
    };
    const me = async (cookie: string) => (await t.app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).statusCode;
    const nowS = Math.floor(Date.now() / 1000);
    const twoDays = await sealedAt(2 * 86400_000);
    const freshButOld = await sealedAt(0, nowS - 5 * 86400);
    expect(await me(twoDays)).toBe(200);
    expect(await me(freshButOld)).toBe(200);
    await saveSecuritySettings(t.db, { sessionIdleDays: 1, sessionMaxDays: 3 });
    expect(await me(twoDays)).toBe(401); // idle over 1 day
    expect(await me(freshButOld)).toBe(401); // signed in 5 days ago, max 3
    expect(await me(await sealedAt(0, nowS - 2 * 86400))).toBe(200);
    const renewed = await t.app.inject({ method: "GET", url: "/api/me", headers: { cookie: await sealedAt(2 * HOUR, nowS - 86400) } });
    expect(String(renewed.headers["set-cookie"])).toContain(`Max-Age=${86400}`);
  });

  it("export stops at the admin's row limit", async () => {
    const user = await t.db.user.create({ data: { email: uniqueEmail("asexp") } });
    await t.db.call.createMany({
      data: Array.from({ length: 1005 }, (_, i) => ({
        id: randomUUID(), userId: user.id, phoneE164: "+919800000000", direction: "OUTGOING" as const,
        startedAt: new Date(Date.now() - i * 1000), durationS: 10, status: "NO_RECORDING" as const,
        originalSha256: sha256(randomBytes(8)),
      })),
    });
    await put("/api/settings/data", { exportMaxRows: 1000 });
    const res = await get(`/api/calls/export?userId=${user.id}&v=2`);
    expect(res.statusCode).toBe(200);
    const rows = res.body.trim().split("\n").length - 1;
    expect(rows).toBe(1000);
    await t.db.call.deleteMany({ where: { userId: user.id } });
  });

  it("phone config carries the calling fields (defaults; an old stored config still parses)", async () => {
    const { callbackDefaultHour: _a, callbackSlotHours: _b, morningReminderHour: _c, recordingCheck: _d, ...old } = DEFAULT_DEVICE_CONFIG;
    await t.db.setting.update({ where: { id: 1 }, data: { deviceConfig: { ...old, liveNetwork: "wifi" } } });
    const s = await getSettings(t.db);
    expect(s.deviceConfig).toMatchObject({
      liveNetwork: "wifi",
      callbackDefaultHour: 11,
      callbackSlotHours: { morning: 10, afternoon: 15, evening: 18 },
      morningReminderHour: 9,
      recordingCheck: { flagNoRecCalls: 5, nagCalls: 3, minCallSec: 30 },
      outcomeRequired: true,
    });
    expect((await get("/api/me")).json().outcomeRequired).toBe(true);
    await saveCallingSettings(t.db, { ...DEFAULT_CALLING, callbackDefaultHour: 8, morningReminderHour: 7, outcomeRequired: false });
    const phone = await t.loginDevice(uniqueEmail("asphone"));
    const cfg = await t.app.inject({ method: "GET", url: "/v1/device/config", headers: phone.headers });
    expect(cfg.json()).toMatchObject({ callbackDefaultHour: 8, morningReminderHour: 7, callbackSlotHours: { morning: 10 }, outcomeRequired: false });
    // The web dialer reads the same switch.
    expect((await get("/api/me")).json().outcomeRequired).toBe(false);
    expect((await getSettings(t.db)).deviceConfig).toMatchObject({ callbackDefaultHour: 8, morningReminderHour: 7 });
    // Saving the phone config never stores the calling fields (they belong to settings.calling).
    const r = await put("/api/settings/device-config", { ...old, callbackDefaultHour: 3 });
    expect(r.statusCode).toBe(200);
    expect(r.json().callbackDefaultHour).toBe(8);
    const row = await t.db.setting.findUniqueOrThrow({ where: { id: 1 } });
    expect(row.deviceConfig).not.toHaveProperty("callbackDefaultHour");
    // Blank lines are dropped; an empty list stays allowed (phones fall back to their built-in folders).
    expect((await put("/api/settings/device-config", { ...old, recorderFolders: ["  ", ""] })).json().recorderFolders).toEqual([]);
    const trimmed = await put("/api/settings/device-config", { ...old, recorderFolders: [" Recordings/Call ", "", "Recordings/Call"] });
    expect(trimmed.json().recorderFolders).toEqual(["Recordings/Call"]);
    await t.db.setting.update({ where: { id: 1 }, data: { deviceConfig: DEFAULT_DEVICE_CONFIG } });
    await saveCallingSettings(t.db, DEFAULT_CALLING);
  });

  it("the alert loop sends nothing while alerts are off and resumes once a channel is set", async () => {
    const sent: string[] = [];
    const sender = async () => (activeCliqUrl(await getAlertSettings(t.db, t.config)) ? async (m: string) => (sent.push(m), true) : null);
    const storage = { diskUsage: async () => ({ totalBytes: 100, freeBytes: 1 }) } as unknown as LocalStorage; // 99% full: fires
    const opts = { sender, onError: (e: unknown) => { throw e; } };
    await t.db.alertState.deleteMany({ where: { key: "disk" } });
    await put("/api/settings/alerts", { cliqWebhookUrl: null });
    expect(await alertTick(t.db, storage, opts)).toBe(false);
    await put("/api/settings/alerts", { cliqWebhookUrl: CLIQ, enabled: false });
    expect(await alertTick(t.db, storage, opts)).toBe(false);
    expect(sent).toHaveLength(0);
    await put("/api/settings/alerts", { enabled: true });
    expect(await alertTick(t.db, storage, opts)).toBe(true);
    expect(sent.some((m) => m.includes("disk"))).toBe(true);
    await t.db.alertState.deleteMany({ where: { key: "disk" } });
  });
});

describe("transcription gate and env-fallback switches", () => {
  it("gate: defaults 8 s / on / on; admin-only PUT validates, saves and audits", async () => {
    expect((await get("/api/settings/ai")).json()).toMatchObject({ skipShortSeconds: 8, skipNotConnected: true, tagJunkTranscripts: true });
    expect((await put("/api/settings/ai", { skipShortSeconds: 0 }, repEmail)).statusCode).toBe(403);
    for (const bad of [{ skipShortSeconds: 61 }, { skipShortSeconds: -1 }, { skipShortSeconds: 2.5 }, { skipShortSeconds: "8" }, { skipNotConnected: "no" }]) {
      expect((await put("/api/settings/ai", bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    const r = await put("/api/settings/ai", { skipShortSeconds: 12, tagJunkTranscripts: false });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ skipShortSeconds: 12, skipNotConnected: true, tagJunkTranscripts: false });
    const row = await t.db.setting.findUniqueOrThrow({ where: { id: 1 } });
    expect(row.ai).toEqual({ skipShortSeconds: 12, tagJunkTranscripts: false });
    const log = await t.db.auditLog.findFirst({ where: { action: "SETTINGS_CHANGE" }, orderBy: { createdAt: "desc" } });
    expect(JSON.stringify(log?.detail)).toContain("skipShortSeconds");
  });

  it("nightly repair and unknown-lead creation follow env until an admin saves them", async () => {
    const env = { ...t.config, REPAIR_MISATTACHED: false, ZOHO_CREATE_UNKNOWN_LEADS: true };
    expect((await getCrmSettings(t.db, env, { fresh: true })).createUnknownLeads).toBe(true);
    expect((await getDataSettings(t.db, env, { fresh: true })).nightlyRepair).toBe(false);
    await put("/api/settings/crm", { createUnknownLeads: false });
    await put("/api/settings/data", { nightlyRepair: true });
    expect((await getCrmSettings(t.db, env, { fresh: true })).createUnknownLeads).toBe(false);
    expect((await getDataSettings(t.db, env, { fresh: true })).nightlyRepair).toBe(true);
  });
});
