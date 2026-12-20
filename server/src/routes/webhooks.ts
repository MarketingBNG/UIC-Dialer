import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requirePage } from "../auth/pages.js";
import { requireApiKey } from "../auth/apiKey.js";
import { HttpError, currentUser, type Deps } from "../context.js";
import { audit } from "../audit.js";
import { getApiSettings } from "../adminSettings/api.js";
import { getSalesOsSettings } from "../adminSettings/salesOs.js";
import type { WebhookEndpoint } from "../generated/prisma/client.js";
import { EVENTS, EVENT_TYPES, emitPing, eventsFor, invalidateWebhooks, isEventType } from "../webhooks/events.js";
import { newWebhookSecret, sealSecret, webhookUrlProblem } from "../webhooks/send.js";
import type { Endpoint } from "./publicApi.js";

/** Most endpoints one app may have. */
export const MAX_ENDPOINTS_PER_KEY = 5;

const ID = z.uuid({ message: "Not a valid id" });
const Events = z.array(z.string()).min(1, "Pick at least one event").max(20);
const Create = z.object({ url: z.string().trim().min(1, "Give the URL"), events: Events }).strict();
const Patch = z.object({ url: z.string().trim().min(1).optional(), events: Events.optional(), enabled: z.boolean().optional() }).strict();
const idOf = (req: FastifyRequest, name = "id") => ID.parse((req.params as Record<string, string>)[name]);

/** What anyone sees of an endpoint: never the secret (only its last 4). */
export function webhookView(w: WebhookEndpoint) {
  return {
    id: w.id,
    apiKeyId: w.apiKeyId,
    url: w.url,
    events: w.events,
    secretHint: w.secretHint,
    enabled: w.enabled,
    paused: !!w.pausedAt,
    pausedAt: w.pausedAt,
    failuresInARow: w.consecutiveFailures,
    lastSuccessAt: w.lastSuccessAt,
    lastFailureAt: w.lastFailureAt,
    createdAt: w.createdAt,
  };
}

function checkEvents(events: string[], scopes: string[]) {
  const unknown = events.filter((e) => !isEventType(e));
  if (unknown.length) throw new HttpError(400, `Unknown event: ${unknown.join(", ")}. Events: ${EVENT_TYPES.join(", ")}`, "INVALID_REQUEST");
  const missing = events.filter((e) => isEventType(e) && !scopes.includes(EVENTS[e].scope));
  if (missing.length) {
    const need = [...new Set(missing.map((e) => EVENTS[e as keyof typeof EVENTS].scope))];
    throw new HttpError(400, `This app can't get ${missing.join(", ")}: it needs the ${need.join(", ")} permission`, "INVALID_REQUEST");
  }
  return [...new Set(events)];
}

/** Creates an endpoint for a key; returns it and the signing secret (shown once). */
export async function createWebhook(deps: Deps, apiKeyId: string, scopes: string[], body: { url: string; events: string[] }, createdById: string | null) {
  // The Sales OS key only tells the dialer about leads; it never sends dialer data elsewhere.
  if ((await getSalesOsSettings(deps.db, { fresh: true })).keyId === apiKeyId) throw new HttpError(403, "The Sales OS key can't have webhooks", "FORBIDDEN_SCOPE");
  const problem = webhookUrlProblem(body.url, deps.config.WEBHOOK_ALLOW_PRIVATE);
  if (problem) throw new HttpError(400, problem, "INVALID_REQUEST");
  const events = checkEvents(body.events, scopes);
  const count = await deps.db.webhookEndpoint.count({ where: { apiKeyId } });
  if (count >= MAX_ENDPOINTS_PER_KEY) throw new HttpError(409, `An app can have at most ${MAX_ENDPOINTS_PER_KEY} webhooks`, "CONFLICT");
  const secret = newWebhookSecret();
  const row = await deps.db.webhookEndpoint.create({
    data: { apiKeyId, url: body.url, events, secretEnc: sealSecret(deps.config.SESSION_SECRET, secret), secretHint: secret.slice(-4), createdById },
  });
  invalidateWebhooks(deps.db);
  return { webhook: webhookView(row), secret };
}

async function patchWebhook(deps: Deps, w: WebhookEndpoint, scopes: string[], body: z.infer<typeof Patch>) {
  if (body.url !== undefined) {
    const problem = webhookUrlProblem(body.url, deps.config.WEBHOOK_ALLOW_PRIVATE);
    if (problem) throw new HttpError(400, problem, "INVALID_REQUEST");
  }
  const events = body.events ? checkEvents(body.events, scopes) : undefined;
  const row = await deps.db.webhookEndpoint.update({
    where: { id: w.id },
    data: {
      ...(body.url !== undefined ? { url: body.url } : {}),
      ...(events ? { events } : {}),
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      // Switching on again (or fixing the URL) restarts a paused endpoint.
      ...(body.enabled === true || body.url !== undefined ? { pausedAt: null, consecutiveFailures: 0 } : {}),
    },
  });
  invalidateWebhooks(deps.db);
  return webhookView(row);
}

const deliveryView = (d: { id: string; eventId: string; type: string; status: string; attempts: number; nextAttemptAt: Date; lastStatus: number | null; lastError: string | null; durationMs: number | null; deliveredAt: Date | null; createdAt: Date }) => ({
  id: d.id,
  eventId: d.eventId,
  type: d.type,
  status: d.status,
  attempts: d.attempts,
  nextAttemptAt: d.status === "PENDING" ? d.nextAttemptAt : null,
  lastStatus: d.lastStatus,
  lastError: d.lastError,
  durationMs: d.durationMs,
  deliveredAt: d.deliveredAt,
  createdAt: d.createdAt,
});

/** Test sends and resends only make sense when something will actually be sent: say why not instead. */
async function assertSending(deps: Deps, w: { enabled: boolean; pausedAt: Date | null; apiKeyId: string }) {
  const s = await getApiSettings(deps.db);
  if (!s.enabled || !s.webhooksEnabled) throw new HttpError(409, "Live updates are switched off in Settings > API & apps", "CONFLICT");
  const key = await deps.db.apiKey.findUnique({ where: { id: w.apiKeyId }, select: { revokedAt: true } });
  if (!key || key.revokedAt) throw new HttpError(409, "The app's key is revoked", "CONFLICT");
  if (w.pausedAt) throw new HttpError(409, "This webhook is paused after repeated failures. Switch it on first", "CONFLICT");
  if (!w.enabled) throw new HttpError(409, "This webhook is switched off. Switch it on first", "CONFLICT");
}

/** Settings > API & apps (admins): each app's webhooks, test sends and the deliveries log. */
export async function webhookAdminRoutes(app: FastifyInstance, deps: Deps) {
  const admins = { preHandler: requirePage(deps, "settings", ["ADMIN"]) };
  const find = async (id: string) => {
    const w = await deps.db.webhookEndpoint.findUnique({ where: { id }, include: { apiKey: { select: { scopes: true, revokedAt: true, name: true } } } });
    if (!w) throw new HttpError(404, "No such webhook");
    return w;
  };

  app.get("/api/webhooks", admins, async () => {
    const rows = await deps.db.webhookEndpoint.findMany({ orderBy: { createdAt: "asc" } });
    const since = new Date(Date.now() - 86_400_000);
    const counts = await deps.db.webhookDelivery.groupBy({ by: ["endpointId", "status"], where: { createdAt: { gte: since } }, _count: true });
    const stats = (id: string) => Object.fromEntries(counts.filter((c) => c.endpointId === id).map((c) => [c.status, c._count]));
    return {
      items: rows.map((w) => ({ ...webhookView(w), last24h: stats(w.id) })),
      events: EVENT_TYPES.map((t) => ({ type: t, label: EVENTS[t].label, scope: EVENTS[t].scope })),
    };
  });

  app.post("/api/api-keys/:id/webhooks", admins, async (req, reply) => {
    const keyId = idOf(req);
    const body = Create.parse(req.body);
    const key = await deps.db.apiKey.findUnique({ where: { id: keyId } });
    if (!key || key.revokedAt) throw new HttpError(404, "No such key");
    const r = await createWebhook(deps, keyId, key.scopes, body, currentUser(req).id);
    await audit(deps, req, "API_KEY_CHANGE", { webhookCreated: { id: r.webhook.id, apiKeyId: keyId, url: body.url, events: r.webhook.events } });
    return reply.code(201).send(r);
  });

  app.patch("/api/webhooks/:id", admins, async (req) => {
    const w = await find(idOf(req));
    const body = Patch.parse(req.body);
    const item = await patchWebhook(deps, w, w.apiKey.scopes, body);
    await audit(deps, req, "API_KEY_CHANGE", { webhookChanged: { id: w.id, ...body } });
    return { item };
  });

  app.delete("/api/webhooks/:id", admins, async (req, reply) => {
    const w = await find(idOf(req));
    await deps.db.webhookEndpoint.delete({ where: { id: w.id } });
    invalidateWebhooks(deps.db);
    await audit(deps, req, "API_KEY_CHANGE", { webhookRemoved: { id: w.id, url: w.url, apiKeyId: w.apiKeyId } });
    return reply.code(204).send();
  });

  app.post("/api/webhooks/:id/secret", admins, async (req) => {
    const w = await find(idOf(req));
    const secret = newWebhookSecret();
    const row = await deps.db.webhookEndpoint.update({ where: { id: w.id }, data: { secretEnc: sealSecret(deps.config.SESSION_SECRET, secret), secretHint: secret.slice(-4) } });
    await audit(deps, req, "API_KEY_CHANGE", { webhookSecretRotated: { id: w.id } });
    return { webhook: webhookView(row), secret };
  });

  app.post("/api/webhooks/:id/test", admins, async (req) => {
    const w = await find(idOf(req));
    await assertSending(deps, w);
    const d = await emitPing(deps.db, w.id);
    return { deliveryId: d.id };
  });

  app.get("/api/webhooks/:id/deliveries", admins, async (req) => {
    const w = await find(idOf(req));
    const q = z.object({ status: z.enum(["PENDING", "SENDING", "DELIVERED", "FAILED"]).optional() }).parse(req.query);
    const rows = await deps.db.webhookDelivery.findMany({ where: { endpointId: w.id, ...(q.status ? { status: q.status } : {}) }, orderBy: { createdAt: "desc" }, take: 50 });
    return { items: rows.map(deliveryView) };
  });

  /** Send a delivery again now (a fresh round of tries). */
  app.post("/api/webhook-deliveries/:id/resend", admins, async (req) => {
    const id = idOf(req);
    const d = await deps.db.webhookDelivery.findUnique({ where: { id }, select: { endpoint: { select: { enabled: true, pausedAt: true, apiKeyId: true } } } });
    if (!d) throw new HttpError(404, "No such delivery");
    await assertSending(deps, d.endpoint);
    const { count } = await deps.db.webhookDelivery.updateMany({
      where: { id, status: { in: ["FAILED", "DELIVERED", "PENDING"] } },
      data: { status: "PENDING", attempts: 0, nextAttemptAt: new Date(), lastError: null, lastStatus: null, durationMs: null, lockedAt: null },
    });
    if (!count) throw new HttpError(404, "No such delivery, or it is being sent right now");
    deps.webhooks?.nudge();
    await audit(deps, req, "API_KEY_CHANGE", { webhookResend: { deliveryId: id } });
    return { ok: true };
  });
}

// ---- The app manages its own webhooks with its key ----

export const WEBHOOK_ENDPOINTS: Endpoint[] = [
  {
    method: "GET",
    path: "/v1/webhooks",
    summary: "Your webhooks",
    description: "The webhooks this key has. Secrets are never shown again; `secretHint` is the last 4 characters.",
    scope: null,
    response: { data: [{ id: "0193…", url: "https://crm.example.com/uic", events: ["call.transcribed"], secretHint: "x9Qa", enabled: true, paused: false, failuresInARow: 0 }] },
  },
  {
    method: "POST",
    path: "/v1/webhooks",
    summary: "Get live updates",
    description:
      "Tell us where to send events. The answer has the signing `secret` (shown once): check `X-UIC-Signature` with it. " +
      "Your key only gets events its permissions allow (calls need `calls:read`, contacts `contacts:read`, activity and follow-ups `activities:read`).",
    scope: null,
    status: 201,
    body: { description: "URL and events", example: { url: "https://crm.example.com/uic", events: ["call.transcribed", "lead.created"] } },
    response: { webhook: { id: "0193…", url: "https://crm.example.com/uic", events: ["call.transcribed", "lead.created"], secretHint: "x9Qa", enabled: true }, secret: "whsec_…" },
  },
  {
    method: "PATCH",
    path: "/v1/webhooks/{id}",
    summary: "Change a webhook",
    description: "Change the URL or events, or switch it off and on. Switching on (or a new URL) restarts a webhook that was paused after repeated failures.",
    scope: null,
    body: { description: "Any of url, events, enabled", example: { enabled: true } },
    response: { webhook: { id: "0193…", enabled: true, paused: false } },
  },
  {
    method: "DELETE",
    path: "/v1/webhooks/{id}",
    summary: "Stop a webhook",
    description: "Removes the webhook. Events not yet sent to it are dropped.",
    scope: null,
    status: 204,
    response: {},
  },
  {
    method: "POST",
    path: "/v1/webhooks/{id}/test",
    summary: "Send a test event",
    description: "Sends a `ping` event to the webhook straight away.",
    scope: null,
    status: 202,
    response: { deliveryId: "0193…" },
  },
];

export async function webhookAppRoutes(app: FastifyInstance, deps: Deps) {
  const keyed = { preHandler: requireApiKey(deps) };
  const caller = (req: FastifyRequest) => {
    const c = req.apiCaller!;
    if (c.legacy) throw new HttpError(403, "Webhooks need a key from Settings > API & apps", "FORBIDDEN_SCOPE");
    return c;
  };
  const own = async (req: FastifyRequest) => {
    const c = caller(req);
    const w = await deps.db.webhookEndpoint.findFirst({ where: { id: idOf(req), apiKeyId: c.id } });
    if (!w) throw new HttpError(404, "No such webhook", "NOT_FOUND");
    return { c, w };
  };
  const auditApp = (req: FastifyRequest, detail: object) => {
    const c = req.apiCaller!;
    return deps.db.auditLog
      .create({ data: { userId: null, action: "API_KEY_CHANGE", ip: req.ip, detail: { ...detail, apiKey: { id: c.id, name: c.name, prefix: c.prefix } } } })
      .catch((err: unknown) => req.log.error({ err }, "audit write failed"));
  };

  app.get("/v1/webhooks", keyed, async (req) => {
    const c = caller(req);
    const rows = await deps.db.webhookEndpoint.findMany({ where: { apiKeyId: c.id }, orderBy: { createdAt: "asc" } });
    return { data: rows.map(webhookView), events: eventsFor(c.scopes) };
  });

  app.post("/v1/webhooks", keyed, async (req, reply) => {
    const c = caller(req);
    const body = Create.parse(req.body);
    const r = await createWebhook(deps, c.id, c.scopes, body, null);
    await auditApp(req, { webhookCreated: { id: r.webhook.id, url: body.url, events: r.webhook.events } });
    return reply.code(201).send(r);
  });

  app.patch("/v1/webhooks/:id", keyed, async (req) => {
    const { c, w } = await own(req);
    const body = Patch.parse(req.body);
    const webhook = await patchWebhook(deps, w, c.scopes, body);
    await auditApp(req, { webhookChanged: { id: w.id, ...body } });
    return { webhook };
  });

  app.delete("/v1/webhooks/:id", keyed, async (req, reply) => {
    const { w } = await own(req);
    await deps.db.webhookEndpoint.delete({ where: { id: w.id } });
    invalidateWebhooks(deps.db);
    await auditApp(req, { webhookRemoved: { id: w.id, url: w.url } });
    return reply.code(204).send();
  });

  app.post("/v1/webhooks/:id/test", keyed, async (req, reply) => {
    const { w } = await own(req);
    await assertSending(deps, w);
    const d = await emitPing(deps.db, w.id);
    return reply.code(202).send({ deliveryId: d.id });
  });
}
