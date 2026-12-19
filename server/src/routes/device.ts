import { createHash } from "node:crypto";
import { fullListGate } from "./numberLookup.js";
import type { FastifyInstance } from "fastify";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { requireDevice } from "../auth/guards.js";
import { HttpError, currentDevice, currentUser, type Deps } from "../context.js";
import { hashKey } from "../privacy/clientNumbers.js";
import { getSettings, updateState } from "../settings.js";
import { LEAD_STATUSES, getLeadSettings } from "../leads/tags.js";
import { SimReport, setSimNumber, upsertSims } from "../devices/sims.js";
import { Diag } from "../devices/problems.js";

const Heartbeat = z.object({
  appVersion: z.string().max(40).optional(),
  pendingCount: z.number().int().min(0).max(10_000_000),
  permissionsOk: z.boolean(),
  freeBytes: z.number().int().min(0).optional(),
  lastSyncAt: z.iso.datetime().optional(),
  // M4 (all optional so older apps keep working).
  standbyBucket: z.number().int().min(0).max(1000).nullable().optional(),
  lastStopReason: z.number().int().min(-512).max(1000).nullable().optional(),
  calls7d: z.number().int().min(0).max(100_000).nullable().optional(),
  recordings7d: z.number().int().min(0).max(100_000).nullable().optional(),
  autostartIntent: z.string().max(200).nullable().optional(),
  defaultDialer: z.string().max(200).nullable().optional(),
  /** The SIMs in the phone right now; absent from older apps or without phone-state permission. */
  sims: z.array(SimReport).max(8).optional(),
  /** Exception class when Android refused the backlog foreground notification; absent/null when it worked. */
  backlogFgsError: z.string().max(80).nullable().optional(),
  /** Recordings the phone gave up on (not in pendingCount) and their most common error; absent from older apps. */
  gaveUpCount: z.number().int().min(0).max(10_000_000).nullable().optional(),
  uploadError: z.string().max(200).nullable().optional(),
  /** Troubleshooting facts (devices/problems.ts); absent from older apps. */
  diag: Diag.optional(),
});

const SimNumber = z.object({ simKey: z.string().min(1).max(100), number: z.string().max(40).nullish() });
const M4_FIELDS = ["standbyBucket", "lastStopReason", "calls7d", "recordings7d", "autostartIntent", "defaultDialer", "backlogFgsError", "gaveUpCount", "uploadError"] as const;

/**
 * The first app build (1.0.19) whose updater shows why Android refused an install. Older builds swallow the refusal,
 * so Update does nothing there, and they can only be reached through text they already show.
 */
export const FIRST_VISIBLE_UPDATER_CODE = 326;

/**
 * The version name an old phone shows on its banner ("Update available: <name>"). Below FIRST_VISIBLE_UPDATER_CODE
 * it carries the one way that works on those phones: installing from the website. Newer phones get the plain name.
 */
export function oldUpdaterName(name: string, phoneCode: number | null, latestCode: number, host: string): string {
  if (phoneCode === null || phoneCode >= FIRST_VISIBLE_UPDATER_CODE || phoneCode >= latestCode) return name;
  if (latestCode < FIRST_VISIBLE_UPDATER_CODE) return name; // nothing better to send them to yet
  return `${name}. If Update does nothing, open ${host}/download in Chrome and tap Download for Android`;
}

export async function deviceRoutes(app: FastifyInstance, deps: Deps) {
  const auth = { preHandler: requireDevice(deps) };

  app.get("/v1/device/config", auth, async (req) => {
    const user = currentUser(req);
    const { deviceConfig } = await getSettings(deps.db);
    // Lead Status / Tags pickers for the after-call sheet and contact screen (older apps ignore these keys).
    const { allowedTags } = await getLeadSettings(deps.db);
    return { ...deviceConfig, excludedNumbers: user.excludedNumbers, allowedTags, leadStatuses: LEAD_STATUSES };
  });

  /**
   * Business-only mode: sha256 of each client-list number key (last 10 digits), never the numbers themselves.
   * The phone uploads a call to a saved personal contact only when its number's hash is in this list.
   */
  /** ETag = sha256 of the sorted keys, so an unchanged list answers 304 instead of up to ~13 MB of JSON. */
  app.get("/v1/device/client-numbers", auth, async (req, reply) => {
    await fullListGate(deps, currentDevice(req).id);
    const rows = await deps.db.clientNumber.findMany({ select: { key: true }, orderBy: { key: "asc" } });
    const etag = `"${createHash("sha256").update(rows.map((r) => r.key).join(",")).digest("hex")}"`;
    reply.header("etag", etag);
    if (req.headers["if-none-match"] === etag) return reply.code(304).send();
    return { hashes: rows.map((r) => hashKey(r.key)) };
  });

  app.post("/v1/device/heartbeat", auth, async (req, reply) => {
    const body = Heartbeat.parse(req.body);
    // The app drops nulls from its JSON, so an M4 heartbeat that omits a field means "now unknown": clear it
    // instead of keeping a stale value (and a stale alert). Older apps send none of these and keep them as-is.
    const m4 = M4_FIELDS.some((k) => k in body);
    const health = <T,>(v: T | null | undefined): T | null | undefined => (m4 ? v ?? null : undefined);
    await deps.db.device.update({
      where: { id: currentDevice(req).id },
      data: {
        appVersion: body.appVersion ?? undefined,
        pendingCount: body.pendingCount,
        permissionsOk: body.permissionsOk,
        freeBytes: body.freeBytes !== undefined ? BigInt(body.freeBytes) : undefined,
        lastSyncAt: body.lastSyncAt ? new Date(body.lastSyncAt) : undefined,
        standbyBucket: health(body.standbyBucket),
        lastStopReason: health(body.lastStopReason),
        calls7d: health(body.calls7d),
        recordings7d: health(body.recordings7d),
        autostartIntent: health(body.autostartIntent),
        defaultDialer: health(body.defaultDialer),
        backlogFgsError: health(body.backlogFgsError),
        gaveUpCount: health(body.gaveUpCount),
        uploadError: health(body.uploadError),
        ...(body.diag ? { diag: body.diag, diagAt: new Date() } : {}),
        lastSeenAt: new Date(),
      },
    });
    if (body.sims?.length) await upsertSims(deps.db, currentDevice(req).id, body.sims, deps.config.DEFAULT_PHONE_REGION);
    return reply.code(204).send();
  });

  /** This phone's SIMs, so the app can ask for any number it doesn't know yet. */
  app.get("/v1/device/sims", auth, async (req) => {
    const sims = await deps.db.deviceSim.findMany({ where: { deviceId: currentDevice(req).id }, orderBy: { slot: "asc" } });
    return { sims: sims.map((s) => ({ key: s.simKey, slot: s.slot, carrier: s.carrier, number: s.number, numberSetBy: s.numberSetBy })) };
  });

  /** The rep types the number of one of their SIMs. An admin-set number can only be changed from the dashboard. */
  app.put("/v1/device/sims", auth, async (req, reply) => {
    const body = SimNumber.parse(req.body);
    const deviceId = currentDevice(req).id;
    const cur = await deps.db.deviceSim.findUnique({ where: { deviceId_simKey: { deviceId, simKey: body.simKey } } });
    if (cur?.numberSetBy === "ADMIN") throw new HttpError(409, "Your admin set this number; ask them to change it");
    if (!(await setSimNumber(deps.db, deviceId, body.simKey, body.number ?? null, "USER", deps.config.DEFAULT_PHONE_REGION))) {
      throw new HttpError(400, "That doesn't look like a phone number");
    }
    return reply.code(204).send();
  });

  // No sign-in needed (like /app.apk below): a phone that got signed out must still be able to update, or a
  // fix for a sign-in problem can never reach it. The reply holds nothing private.
  app.get("/v1/app/latest", async (req, reply) => {
    reply.header("cache-control", "no-store"); // public now: a proxy must not hand out an old answer
    const { latestApp, deviceConfig } = await getSettings(deps.db);
    if (!latestApp) return { available: false, required: false };
    // Phones send their own versionCode (?versionCode=N) so the server can say "you must update".
    const code = z.coerce.number().int().positive().safeParse((req.query as Record<string, unknown>)?.versionCode);
    const { required, requiredAt } = updateState(deviceConfig, latestApp, code.success ? code.data : null);
    const { history: _h, requiredFrom: _r, ...app } = latestApp;
    const phoneCode = code.success ? code.data : null;
    const versionName = oldUpdaterName(app.versionName, phoneCode, app.versionCode, req.hostname);
    // Old builds show only "Update required - tap to install" when required, hiding the website hint in the name;
    // "required" there just repeats the silent install that already fails, so they are told it is optional.
    const oldUpdater = versionName !== app.versionName;
    // requiredAt: when this optional update becomes required (the phone shows the date).
    return {
      available: true, ...app, versionName, downloadPath: "/v1/app/download",
      required: oldUpdater ? false : required, requiredAt: oldUpdater ? null : requiredAt,
    };
  });

  // Public link for first installs (people without the app yet). Sign-in still limits who can use it.
  const sendApk = async (_req: unknown, reply: import("fastify").FastifyReply) => {
    const { latestApp } = await getSettings(deps.db);
    if (!latestApp) throw new HttpError(404, "No app published");
    // Inside the mounted storage dir so it survives redeploys.
    const file = path.join(deps.storage.root, "apk", latestApp.fileName);
    const found = await stat(file).catch(() => null);
    if (!found?.isFile()) throw new HttpError(404, "App file missing");
    reply.header("content-length", found.size);
    reply.header("content-type", "application/vnd.android.package-archive");
    // Always the newest version: stop Cloudflare/browsers keeping an old APK (it caches .apk for hours).
    reply.header("cache-control", "no-store");
    reply.header("content-disposition", `attachment; filename="${latestApp.fileName}"`);
    return reply.send(createReadStream(file));
  };
  app.get("/v1/app/download", sendApk);
  app.get("/app.apk", sendApk);

  // Public downloads page (/download): latest Android and Windows versions, no sign-in.
  app.get("/api/downloads", async (_req, reply) => {
    const { latestApp } = await getSettings(deps.db);
    const apk = latestApp ? await stat(path.join(deps.storage.root, "apk", latestApp.fileName)).catch(() => null) : null;
    const win = await latestWindows(deps.config.APP_FLAVOR === "dev");
    reply.header("cache-control", "no-store");
    return {
      android: latestApp && apk?.isFile() ? { version: latestApp.versionName, sizeBytes: apk.size, url: "/app.apk" } : null,
      windows: win ? { version: win.version, sizeBytes: win.sizeBytes, url: "/download/windows" } : null,
    };
  });

  app.get("/download/windows", async (_req, reply) => {
    const win = await latestWindows(deps.config.APP_FLAVOR === "dev");
    if (!win) throw new HttpError(503, "The Windows app isn't available right now. Try again in a minute.");
    reply.header("cache-control", "no-store");
    return reply.redirect(win.url, 302);
  });
}

/** The newest Windows installer on GitHub Releases (CI publishes it there); cached for 10 minutes. */
const RELEASES_URL = "https://api.github.com/repos/MarketingBNG/UIC-Dialer/releases/latest";
/** The DEV app is published as pre-releases (dev branch); /releases/latest never returns those. */
const DEV_RELEASES_URL = "https://api.github.com/repos/MarketingBNG/UIC-Dialer/releases?per_page=30";
type GhRelease = { tag_name?: string; prerelease?: boolean; assets?: { name: string; browser_download_url: string; size: number }[] };
type WinRelease = { version: string; url: string; sizeBytes: number };
let winCache: { at: number; value: WinRelease | null } | null = null;

async function latestWindows(dev = false): Promise<WinRelease | null> {
  if (winCache && Date.now() - winCache.at < 10 * 60_000) return winCache.value;
  let value: WinRelease | null = null;
  try {
    const res = await fetch(dev ? DEV_RELEASES_URL : RELEASES_URL, { headers: { accept: "application/vnd.github+json", "user-agent": "uic-dialer-server" }, signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const json = (await res.json()) as GhRelease | GhRelease[];
      const pattern = dev ? /^UIC-Dialer-DEV-Setup-.*\.exe$/ : /^UIC-Dialer-Setup-.*\.exe$/;
      const body = Array.isArray(json) ? json.find((r) => r.prerelease && r.assets?.some((a) => pattern.test(a.name))) : json;
      const exe = body?.assets?.find((a) => pattern.test(a.name));
      if (exe) value = { version: (body?.tag_name ?? "").replace(/^v/, ""), url: exe.browser_download_url, sizeBytes: exe.size };
    }
  } catch {
    // GitHub unreachable: keep the last known version if there is one.
    if (winCache?.value) return winCache.value;
  }
  // Remember a failure only briefly, so the page recovers within a minute.
  winCache = { at: value ? Date.now() : Date.now() - 9 * 60_000, value };
  return value;
}
