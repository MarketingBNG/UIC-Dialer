import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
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
  redirect_uri: z.string().trim().min(1, "redirect_uri is missing"),
  state: z.string().max(500, "state is too long").optional(),
  webhook_url: z.string().trim().max(2000).optional(),
  events: z.unknown().optional(),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/, "code_challenge must be base64url (43-128 characters)").optional(),
  code_challenge_method: z.literal("S256", { message: "Only code_challenge_method=S256 is supported" }).optional(),
});

/** Checks the app's request; throws 400 with a plain message (the page shows it, and never redirects on a bad one). */
function parseRequest(deps: Deps, raw: unknown) {
  const r = Request.parse(raw);
  const redirect = redirectProblem(r.redirect_uri);
  if (redirect) throw new HttpError(400, redirect);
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
  return { appName: r.app_name, scopes, redirectUri: r.redirect_uri, state: r.state ?? null, webhook, codeChallenge: r.code_challenge ?? null };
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
    path: "/v1/connect/token",
    summary: "Swap a connect code for a key",
    description:
      "Step 2 of one-click connect (see Connect in one click above). Send the `code` we added to your redirect_uri, and the same `redirect_uri`. " +
      "Codes work once, for 10 minutes. If you sent a `code_challenge`, send its `code_verifier`. No key needed for this call.",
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
export async function connectTokenRoutes(app: FastifyInstance, deps: Deps) {
  const base = deps.config.PUBLIC_URL.replace(/\/$/, "");
  const opts = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };
  app.post("/v1/connect/token", opts, async (req) => {
    const s = await getApiSettings(deps.db, { fresh: true });
    if (!s.enabled) throw new HttpError(403, "An admin switched the API off", "API_OFF");
    if (!s.connectEnabled) throw new HttpError(403, "Connecting apps this way is switched off", "API_OFF");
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
    const approver = await deps.db.user.findUnique({ where: { id: c.approvedById }, select: { active: true, role: true } });
    if (!approver?.active || approver.role !== "ADMIN") throw bad();
    // Check the webhook first: failing after the key exists would leave the app with a used code and no key.
    if (c.webhookUrl) {
      const p = webhookUrlProblem(c.webhookUrl, deps.config.WEBHOOK_ALLOW_PRIVATE);
      if (p) throw new HttpError(400, `webhook_url: ${p}. Ask the admin to connect again`, "INVALID_REQUEST");
    }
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
        createdById: c.approvedById,
      },
    });
    await deps.db.connectCode.update({ where: { id: c.id }, data: { apiKeyId: key.id } });
    let webhook: { id: string; url: string; events: string[]; secret: string } | null = null;
    if (c.webhookUrl) {
      const w = await createWebhook(deps, key.id, key.scopes, { url: c.webhookUrl, events: c.webhookEvents }, c.approvedById);
      webhook = { id: w.webhook.id, url: w.webhook.url, events: w.webhook.events, secret: w.secret };
    }
    await deps.db.auditLog
      .create({ data: { userId: c.approvedById, action: "API_KEY_CHANGE", ip: req.ip, detail: { created: { id: key.id, name: key.name, prefix: key.prefix, scopes: key.scopes, via: "connect" } } } })
      .catch((err: unknown) => req.log.error({ err }, "audit write failed"));
    return { apiKey: k.key, prefix: key.prefix, scopes: key.scopes, baseUrl: base, docsUrl: `${base}/docs`, webhook };
  });
}
