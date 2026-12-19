import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requirePage } from "../auth/pages.js";
import { SCOPES, isScope, newApiKey } from "../auth/apiKey.js";
import { HttpError, currentUser, type Deps } from "../context.js";
import { audit } from "../audit.js";
import { getApiSettings } from "../adminSettings/api.js";
import { EVENTS, isEventType } from "../webhooks/events.js";
import { webhookUrlProblem } from "../webhooks/send.js";
import { createWebhook } from "./webhooks.js";
import type { Endpoint } from "./publicApi.js";

/**
 * One-click connect. Instead of copying a key and URLs by hand, the other app sends an admin to
 *   /connect?app_name=…&scopes=calls:read,contacts:read&redirect_uri=https://…&state=…[&webhook_url=…&events=…][&code_challenge=…]
 * The admin approves, we send them back to redirect_uri with ?code=…&state=…, and the app swaps the code
 * (single use, 10 minutes) for its key at POST /v1/connect/token. The key never passes through the browser.
 */

const CODE_TTL_MS = 10 * 60_000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const list = (v: unknown) =>
  (typeof v === "string" ? v : Array.isArray(v) ? v.join(",") : "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** https, or http on this computer (apps being built). */
export function redirectProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "redirect_uri is not a valid URL";
  }
  if (raw.length > 2000) return "redirect_uri is too long";
  if (u.hash) return "redirect_uri can't have a #fragment";
  if (u.username || u.password) return "redirect_uri can't have a user name or password";
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return "redirect_uri must start with https://";
  return null;
}

const Request = z.object({
  app_name: z.string().trim().min(1, "app_name is missing").max(80, "app_name is too long"),
  scopes: z.unknown(),
  redirect_uri: z.string().trim().optional(),
  state: z.string().max(500, "state is too long").optional(),
  webhook_url: z.string().trim().max(2000).optional(),
  events: z.unknown().optional(),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/, "code_challenge must be base64url (43-128 characters)").optional(),
  code_challenge_method: z.literal("S256", { message: "Only code_challenge_method=S256 is supported" }).optional(),
});

/** Checks the app's request; throws 400 with a plain message (the page shows it, and never redirects on a bad one). */
/** `device`: connect by code (no browser to send back, so no redirect_uri). */
function parseRequest(deps: Deps, raw: unknown, device = false) {
  const r = Request.parse(raw);
  if (!device) {
    if (!r.redirect_uri) throw new HttpError(400, "redirect_uri is missing");
    const redirect = redirectProblem(r.redirect_uri);
    if (redirect) throw new HttpError(400, redirect);
  }
  const scopes = [...new Set(list(r.scopes))];
  if (!scopes.length) throw new HttpError(400, "The app asked for no permissions (scopes)");
  const bad = scopes.filter((s) => !isScope(s));
  if (bad.length) throw new HttpError(400, `Unknown permission: ${bad.join(", ")}`);
  const events = [...new Set(list(r.events))];
  let webhook: { url: string; events: string[] } | null = null;
  if (r.webhook_url) {
    const p = webhookUrlProblem(r.webhook_url, deps.config.WEBHOOK_ALLOW_PRIVATE);
    if (p) throw new HttpError(400, `webhook_url: ${p}`);
    if (!events.length) throw new HttpError(400, "webhook_url needs events");
    const unknown = events.filter((e) => !isEventType(e));
    if (unknown.length) throw new HttpError(400, `Unknown event: ${unknown.join(", ")}`);
    const missing = events.filter((e) => isEventType(e) && !scopes.includes(EVENTS[e].scope));
    if (missing.length) throw new HttpError(400, `Events ${missing.join(", ")} need permissions the app didn't ask for`);
    webhook = { url: r.webhook_url, events };
  } else if (events.length) throw new HttpError(400, "events need a webhook_url");
  return { appName: r.app_name, scopes, redirectUri: r.redirect_uri ?? "", state: r.state ?? null, webhook, codeChallenge: r.code_challenge ?? null };
}

const Approve = z.object({ request: z.record(z.string(), z.unknown()), leadSourceId: z.uuid().nullable().optional() });
const Token = z.object({
  code: z.string().min(1, "code is missing").max(200),
  redirect_uri: z.string().trim().min(1, "redirect_uri is missing"),
  code_verifier: z.string().min(43).max(128).optional(),
});

/** Admin side: what the /connect page shows, and its Approve button. */
export async function connectAdminRoutes(app: FastifyInstance, deps: Deps) {
  const admins = { preHandler: requirePage(deps, "settings", ["ADMIN"]) };
  const enabled = async () => {
    const s = await getApiSettings(deps.db, { fresh: true });
    if (!s.enabled) throw new HttpError(403, "The API is switched off in Settings > API & apps");
    if (!s.connectEnabled) throw new HttpError(403, "Connecting apps this way is switched off in Settings > API & apps");
  };

  app.post("/api/connect/check", admins, async (req) => {
    await enabled();
    const r = parseRequest(deps, req.body);
    const sources = r.scopes.includes("leads:write")
      ? await deps.db.leadSource.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } })
      : [];
    return {
      appName: r.appName,
      scopes: r.scopes.map((s) => ({ scope: s, label: SCOPES[s as keyof typeof SCOPES] })),
      redirectHost: new URL(r.redirectUri).host,
      redirectUri: r.redirectUri,
      state: r.state,
      webhook: r.webhook && { url: r.webhook.url, events: r.webhook.events.map((e) => ({ type: e, label: EVENTS[e as keyof typeof EVENTS].label })) },
      needsLeadSource: r.scopes.includes("leads:write"),
      leadSources: sources,
    };
  });

  app.post("/api/connect/approve", admins, async (req) => {
    await enabled();
    const body = Approve.parse(req.body);
    const r = parseRequest(deps, body.request);
    if (r.scopes.includes("leads:write")) {
      if (!body.leadSourceId) throw new HttpError(400, "Pick the lead source new leads go through");
      const src = await deps.db.leadSource.findFirst({ where: { id: body.leadSourceId, active: true }, select: { id: true } });
      if (!src) throw new HttpError(400, "That lead source is switched off or gone. Pick another");
    }
    const code = `uicc_${randomBytes(24).toString("base64url")}`;
    await deps.db.connectCode.create({
      data: {
        hash: sha(code),
        appName: r.appName,
        scopes: r.scopes,
        redirectUri: r.redirectUri,
        leadSourceId: r.scopes.includes("leads:write") ? (body.leadSourceId ?? null) : null,
        webhookUrl: r.webhook?.url ?? null,
        webhookEvents: r.webhook?.events ?? [],
        codeChallenge: r.codeChallenge,
        approvedById: currentUser(req).id,
        expiresAt: new Date(Date.now() + CODE_TTL_MS),
      },
    });
    // Old codes are of no use: tidy as we go.
    await deps.db.connectCode.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - 86_400_000) } } });
    await audit(deps, req, "API_KEY_CHANGE", { connectApproved: { app: r.appName, scopes: r.scopes, redirect: new URL(r.redirectUri).host, webhook: r.webhook?.url ?? null } });
    const back = new URL(r.redirectUri);
    back.searchParams.set("code", code);
    if (r.state !== null) back.searchParams.set("state", r.state);
    return { redirect: back.toString() };
  });
}

export const CONNECT_ENDPOINTS: Endpoint[] = [
  {
    method: "POST",
    path: "/v1/connect/device",
    summary: "Connect by code (no browser)",
    description:
      "For apps that can't send a browser back (desktop tools, scripts). Show `user_code` and `verification_uri` to the user; an admin opens it, types the code and approves. " +
      "Then poll `POST /v1/connect/token` with `grant_type: device_code` every `interval` seconds. Codes last 15 minutes. No key needed.",
    scope: null,
    noAuth: true,
    status: 201,
    body: { description: "What the app asks for", example: { app_name: "Office sync tool", scopes: "contacts:read,calls:read", webhook_url: "https://sync.example.com/uic", events: "call.transcribed" } },
    response: { device_code: "uicd_…", user_code: "BCDF-GHJK", verification_uri: "https://dialer.example.com/connect/device", verification_uri_complete: "https://dialer.example.com/connect/device?code=BCDF-GHJK", expires_in: 900, interval: 5 },
  },
  {
    method: "POST",
    path: "/v1/connect/token",
    summary: "Swap a connect code for a key",
    description:
      "Step 2 of one-click connect (see Connect in one click above). Send the `code` we added to your redirect_uri, and the same `redirect_uri`. " +
      "Codes work once, for 10 minutes. If you sent a `code_challenge`, send its `code_verifier`. No key needed for this call. " +
      "Connect by code: send `{ \"grant_type\": \"device_code\", \"device_code\": \"uicd_…\" }` instead; until the admin answers you get `AUTHORIZATION_PENDING` (or `SLOW_DOWN` if you poll too fast), then the key, `ACCESS_DENIED` or `EXPIRED_TOKEN`.",
    scope: null,
    noAuth: true,
    body: { description: "The code", example: { code: "uicc_…", redirect_uri: "https://crm.example.com/uic/callback" } },
    response: {
      apiKey: "uic_ab12cd34_…",
      prefix: "uic_ab12cd34",
      scopes: ["calls:read", "contacts:read"],
      baseUrl: "https://dialer.example.com",
      docsUrl: "https://dialer.example.com/docs",
      webhook: { id: "0193…", url: "https://crm.example.com/uic", events: ["call.transcribed"], secret: "whsec_…" },
    },
  },
];

/** App side: the code swap (inside the public API plugin, so errors have the API's format). */
/** What an approved connection turns into: a key (and its webhook). Shared by both ways of connecting. */
async function issueKey(
  deps: Deps,
  req: FastifyRequest,
  c: { appName: string; scopes: string[]; leadSourceId: string | null; webhookUrl: string | null; webhookEvents: string[]; approvedById: string },
  via: "connect" | "device",
) {
  const s = await getApiSettings(deps.db, { fresh: true });
  const base = deps.config.PUBLIC_URL.replace(/\/$/, "");
  const k = newApiKey();
  const key = await deps.db.apiKey.create({
    data: {
      name: c.appName,
      prefix: k.prefix,
      hash: k.hash,
      hint: k.hint,
      scopes: c.scopes,
      leadSourceId: c.leadSourceId,
      rateLimitPerMin: s.defaultRateLimitPerMin,
      expiresAt: s.defaultKeyExpiryDays ? new Date(Date.now() + s.defaultKeyExpiryDays * 86_400_000) : null,
      createdById: c.approvedById,
    },
  });
  let webhook: { id: string; url: string; events: string[]; secret: string } | null = null;
  if (c.webhookUrl) {
    try {
      const w = await createWebhook(deps, key.id, key.scopes, { url: c.webhookUrl, events: c.webhookEvents }, c.approvedById);
      webhook = { id: w.webhook.id, url: w.webhook.url, events: w.webhook.events, secret: w.secret };
    } catch (e) {
      // The app never sees this key: stop it rather than leave a working key nobody holds.
      await deps.db.apiKey.update({ where: { id: key.id }, data: { revokedAt: new Date() } });
      throw e;
    }
  }
  await deps.db.auditLog
    .create({ data: { userId: c.approvedById, action: "API_KEY_CHANGE", ip: req.ip, detail: { created: { id: key.id, name: key.name, prefix: key.prefix, scopes: key.scopes, via } } } })
    .catch((err: unknown) => req.log.error({ err }, "audit write failed"));
  return { key, body: { apiKey: k.key, prefix: key.prefix, scopes: key.scopes, expiresAt: key.expiresAt, baseUrl: base, docsUrl: `${base}/docs`, webhook } };
}

/** Before a key is made: the approver must still be an active admin, and the webhook URL still allowed. */
async function checkIssuable(deps: Deps, c: { approvedById: string | null; webhookUrl: string | null; leadSourceId: string | null }, bad: () => HttpError) {
  const approver = c.approvedById ? await deps.db.user.findUnique({ where: { id: c.approvedById }, select: { active: true, role: true } }) : null;
  if (!approver?.active || approver.role !== "ADMIN") throw bad();
  // The lead source picked at approval was switched off since: leads would have nowhere to go.
  if (c.leadSourceId && !(await deps.db.leadSource.findFirst({ where: { id: c.leadSourceId, active: true }, select: { id: true } }))) throw bad();
  if (c.webhookUrl) {
    const p = webhookUrlProblem(c.webhookUrl, deps.config.WEBHOOK_ALLOW_PRIVATE);
    if (p) throw new HttpError(400, `webhook_url: ${p}. Ask the admin to connect again`, "INVALID_REQUEST");
  }
}

// ---- Connect by code (no browser to come back to) ----

const DEVICE_TTL_MS = 15 * 60_000;
const POLL_EVERY_S = 5;
/** After approval, the app has this long past the code's expiry to collect its key. */
const COLLECT_GRACE_MS = 5 * 60_000;
/** No vowels or look-alikes, so codes are easy to read out and never spell words. */
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
function newUserCode() {
  const b = randomBytes(8);
  const c = [...b].map((x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join("");
  return `${c.slice(0, 4)}-${c.slice(4)}`;
}
/** "bcdf ghjk", "BCDFGHJK" and "BCDF-GHJK" are the same code. */
export const normalizeUserCode = (raw: string) => {
  const c = raw.toUpperCase().replace(/[^A-Z]/g, "");
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : null;
};
const UserCode = z.object({ user_code: z.string().max(40) });

export async function deviceAdminRoutes(app: FastifyInstance, deps: Deps) {
  const admins = { preHandler: requirePage(deps, "settings", ["ADMIN"]) };
  const find = async (raw: string) => {
    const s = await getApiSettings(deps.db, { fresh: true });
    if (!s.enabled) throw new HttpError(403, "The API is switched off in Settings > API & apps");
    if (!s.connectEnabled) throw new HttpError(403, "Connecting apps this way is switched off in Settings > API & apps");
    const userCode = normalizeUserCode(raw);
    const d = userCode ? await deps.db.deviceCode.findUnique({ where: { userCode } }) : null;
    if (!d || d.expiresAt <= new Date()) throw new HttpError(404, "No app is waiting with that code. Check it, or ask the app for a new one");
    if (d.status !== "PENDING") throw new HttpError(409, "This code was already answered", "CONFLICT");
    return d;
  };

  app.post("/api/connect/device/check", admins, async (req) => {
    const d = await find(UserCode.parse(req.body).user_code);
    const needsLeadSource = d.scopes.includes("leads:write");
    return {
      userCode: d.userCode,
      appName: d.appName,
      scopes: d.scopes.map((sc) => ({ scope: sc, label: SCOPES[sc as keyof typeof SCOPES] ?? sc })),
      webhook: d.webhookUrl ? { url: d.webhookUrl, events: d.webhookEvents.map((e) => ({ type: e, label: EVENTS[e as keyof typeof EVENTS]?.label ?? e })) } : null,
      needsLeadSource,
      leadSources: needsLeadSource ? await deps.db.leadSource.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }) : [],
      expiresAt: d.expiresAt,
    };
  });

  app.post("/api/connect/device/approve", admins, async (req) => {
    const body = z.object({ user_code: z.string().max(40), leadSourceId: z.uuid().nullable().optional() }).parse(req.body);
    const d = await find(body.user_code);
    if (d.scopes.includes("leads:write")) {
      if (!body.leadSourceId) throw new HttpError(400, "Pick the lead source new leads go through");
      if (!(await deps.db.leadSource.findFirst({ where: { id: body.leadSourceId, active: true }, select: { id: true } }))) {
        throw new HttpError(400, "That lead source is switched off or gone. Pick another");
      }
    }
    const { count } = await deps.db.deviceCode.updateMany({
      where: { id: d.id, status: "PENDING" },
      data: { status: "APPROVED", approvedById: currentUser(req).id, leadSourceId: d.scopes.includes("leads:write") ? (body.leadSourceId ?? null) : null },
    });
    if (!count) throw new HttpError(409, "This code was already answered", "CONFLICT");
    await audit(deps, req, "API_KEY_CHANGE", { connectApproved: { app: d.appName, scopes: d.scopes, via: "device", webhook: d.webhookUrl } });
    return { ok: true, appName: d.appName };
  });

  app.post("/api/connect/device/deny", admins, async (req) => {
    const d = await find(UserCode.parse(req.body).user_code);
    const { count } = await deps.db.deviceCode.updateMany({ where: { id: d.id, status: "PENDING" }, data: { status: "DENIED", approvedById: currentUser(req).id } });
    if (!count) throw new HttpError(409, "This code was already answered", "CONFLICT");
    await audit(deps, req, "API_KEY_CHANGE", { connectDenied: { app: d.appName, via: "device" } });
    return { ok: true };
  });
}

export async function connectTokenRoutes(app: FastifyInstance, deps: Deps) {
  const base = deps.config.PUBLIC_URL.replace(/\/$/, "");
  const opts = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };
  const enabled = async () => {
    const s = await getApiSettings(deps.db, { fresh: true });
    if (!s.enabled) throw new HttpError(403, "An admin switched the API off", "API_OFF");
    if (!s.connectEnabled) throw new HttpError(403, "Connecting apps this way is switched off", "API_OFF");
  };

  /** Step 1 of connect by code: the app gets a code to show, and polls /v1/connect/token with device_code. */
  app.post("/v1/connect/device", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    await enabled();
    const r = parseRequest(deps, req.body, true);
    const deviceCode = `uicd_${randomBytes(24).toString("base64url")}`;
    let userCode = newUserCode();
    for (let i = 0; i < 5 && (await deps.db.deviceCode.findUnique({ where: { userCode }, select: { id: true } })); i++) userCode = newUserCode();
    await deps.db.deviceCode.create({
      data: { deviceHash: sha(deviceCode), userCode, appName: r.appName, scopes: r.scopes, webhookUrl: r.webhook?.url ?? null, webhookEvents: r.webhook?.events ?? [], expiresAt: new Date(Date.now() + DEVICE_TTL_MS) },
    });
    await deps.db.deviceCode.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - 86_400_000) } } });
    return reply.code(201).send({
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: `${base}/connect/device`,
      verification_uri_complete: `${base}/connect/device?code=${userCode}`,
      expires_in: DEVICE_TTL_MS / 1000,
      interval: POLL_EVERY_S,
    });
  });

  /** Step 2 of connect by code: the app polls until the admin answers. */
  async function deviceToken(raw: Record<string, unknown>, req: FastifyRequest) {
    await enabled();
    const code = typeof raw["device_code"] === "string" ? raw["device_code"] : "";
    if (!code) throw new HttpError(400, "device_code is missing", "INVALID_REQUEST");
    const d = await deps.db.deviceCode.findUnique({ where: { deviceHash: sha(code) } });
    if (!d || d.status === "USED") throw new HttpError(400, "This device_code is wrong or already used", "INVALID_GRANT");
    // An approval just before the deadline can still be collected for a few minutes.
    const deadline = d.status === "APPROVED" ? d.expiresAt.getTime() + COLLECT_GRACE_MS : d.expiresAt.getTime();
    if (deadline <= Date.now()) throw new HttpError(400, "The code expired. Start again", "EXPIRED_TOKEN");
    if (d.status === "DENIED") throw new HttpError(400, "The admin didn't allow this app", "ACCESS_DENIED");
    if (d.status === "PENDING") {
      const now = new Date();
      // Polling faster than `interval`: ask the app to slow down (and count this poll).
      const { count } = await deps.db.deviceCode.updateMany({
        where: { id: d.id, OR: [{ lastPollAt: null }, { lastPollAt: { lte: new Date(now.getTime() - (POLL_EVERY_S - 1) * 1000) } }] },
        data: { lastPollAt: now },
      });
      if (!count) {
        await deps.db.deviceCode.update({ where: { id: d.id }, data: { lastPollAt: now } });
        throw new HttpError(400, `Polling too fast: wait ${POLL_EVERY_S} seconds between tries`, "SLOW_DOWN");
      }
      throw new HttpError(400, "Waiting for an admin to approve. Try again in a few seconds", "AUTHORIZATION_PENDING");
    }
    const bad = () => new HttpError(400, "The approval can't be used any more. Start again", "INVALID_GRANT");
    try {
      await checkIssuable(deps, d, bad);
    } catch (e) {
      // As the message says: this approval is finished, even if the reason goes away later.
      await deps.db.deviceCode.updateMany({ where: { id: d.id, status: "APPROVED" }, data: { status: "DENIED" } });
      throw e;
    }
    // Use it up first, so two polls at once can't both get a key.
    const { count } = await deps.db.deviceCode.updateMany({ where: { id: d.id, status: "APPROVED" }, data: { status: "USED" } });
    if (!count) throw bad();
    let issued: Awaited<ReturnType<typeof issueKey>>;
    try {
      issued = await issueKey(deps, req, { ...d, approvedById: d.approvedById! }, "device");
    } catch (e) {
      // Nothing was handed over: the app may poll again.
      await deps.db.deviceCode.updateMany({ where: { id: d.id, status: "USED", apiKeyId: null }, data: { status: "APPROVED" } });
      throw e;
    }
    await deps.db.deviceCode.update({ where: { id: d.id }, data: { apiKeyId: issued.key.id } });
    return issued.body;
  }
  app.post("/v1/connect/token", opts, async (req) => {
    const s = await getApiSettings(deps.db, { fresh: true });
    if (!s.enabled) throw new HttpError(403, "An admin switched the API off", "API_OFF");
    if (!s.connectEnabled) throw new HttpError(403, "Connecting apps this way is switched off", "API_OFF");
    const raw = (req.body ?? {}) as Record<string, unknown>;
    if (raw["grant_type"] === "device_code") return deviceToken(raw, req);
    const body = Token.parse(req.body);
    const bad = () => new HttpError(400, "This code is wrong, used or expired. Ask the admin to connect again", "INVALID_GRANT");
    const hash = sha(body.code);
    // Use it up first: a wrong redirect_uri or verifier burns the code too, so a stolen code can't be tried twice.
    const { count } = await deps.db.connectCode.updateMany({ where: { hash, usedAt: null, expiresAt: { gt: new Date() } }, data: { usedAt: new Date() } });
    if (!count) throw bad();
    const c = await deps.db.connectCode.findUniqueOrThrow({ where: { hash } });
    if (c.redirectUri !== body.redirect_uri) throw bad();
    if (c.codeChallenge) {
      if (!body.code_verifier) throw new HttpError(400, "code_verifier is missing", "INVALID_GRANT");
      const got = Buffer.from(createHash("sha256").update(body.code_verifier).digest("base64url"));
      const want = Buffer.from(c.codeChallenge);
      if (got.length !== want.length || !timingSafeEqual(got, want)) throw bad();
    }
    await checkIssuable(deps, c, bad);
    const issued = await issueKey(deps, req, c, "connect");
    await deps.db.connectCode.update({ where: { id: c.id }, data: { apiKeyId: issued.key.id } });
    return issued.body;
  });
}
