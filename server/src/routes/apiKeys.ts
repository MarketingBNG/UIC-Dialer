import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requirePage } from "../auth/pages.js";
import { SCOPES, isScope, keyHash, newApiKey, parseIpRule } from "../auth/apiKey.js";
import { getSalesOsSettings } from "../adminSettings/salesOs.js";
import { HttpError, currentUser, type Deps } from "../context.js";
import { audit } from "../audit.js";
import { applyPatch, saveGroup, storedGroup } from "../adminSettings/index.js";
import { ApiSettings, getApiSettings } from "../adminSettings/api.js";
import type { ApiKey } from "../generated/prisma/client.js";
import { invalidateWebhooks } from "../webhooks/events.js";
import { salesOsKeyId, withSalesOsKeyLock } from "../salesos/managedKey.js";

const MANAGED = "Sales OS manages this key itself (Settings > Sales OS, Check connection gives it a new one). Revoke stops it.";

const Scopes = z.array(z.string()).max(20).refine((a) => a.every(isScope), "Unknown permission");
const KeyBody = z.object({
  name: z.string().trim().min(1, "Give the app a name").max(80),
  scopes: Scopes.min(1, "Pick at least one thing the app may do"),
  leadSourceId: z.uuid().nullable().optional(),
  rateLimitPerMin: z.number().int().min(10).max(6000).optional(),
  // null = never expires.
  expiresAt: z.iso.datetime({ offset: true, message: "Use a date and time" }).nullable().optional(),
  allowedIps: z
    .array(z.string().trim().min(1).max(60))
    .max(50, "At most 50 addresses")
    .superRefine((a, ctx) => {
      const bad = a.filter((r) => !parseIpRule(r));
      if (bad.length) ctx.addIssue({ code: "custom", message: `Not an IP address or range: ${bad.join(", ")}` });
    })
    .optional(),
});
/** An expiry in the past would make a key that never works. */
const futureOrNull = (v: string | null | undefined) => {
  if (v && new Date(v).getTime() <= Date.now()) throw new HttpError(400, "The expiry date must be in the future");
  return v === undefined ? undefined : v ? new Date(v) : null;
};
const KeyPatch = KeyBody.partial();

const idParam = (req: FastifyRequest) => z.uuid().parse((req.params as { id: string }).id);

/** What the dashboard sees: never the hash. */
function view(k: ApiKey & { leadSource?: { id: string; name: string } | null }, salesOsKeyId: string | null = null) {
  return {
    id: k.id,
    // Made and handed over by Settings > Sales OS: edit and rotate live there.
    managedBy: k.id === salesOsKeyId ? ("salesos" as const) : null,
    name: k.name,
    prefix: k.prefix,
    hint: k.hint,
    scopes: k.scopes,
    leadSource: k.leadSource ?? null,
    rateLimitPerMin: k.rateLimitPerMin,
    lastUsedAt: k.lastUsedAt,
    lastUsedIp: k.lastUsedIp,
    oldKeyWorksUntil: k.prevUntil && k.prevUntil > new Date() ? k.prevUntil : null,
    expiresAt: k.expiresAt,
    expired: !!k.expiresAt && k.expiresAt <= new Date(),
    allowedIps: k.allowedIps,
    revokedAt: k.revokedAt,
    createdAt: k.createdAt,
  };
}

/** Settings > API & apps (admins): keys other apps use for the public API, and its switches. */
export async function apiKeyRoutes(app: FastifyInstance, deps: Deps) {
  const admins = { preHandler: requirePage(deps, "settings", ["ADMIN"]) };
  const base = deps.config.PUBLIC_URL.replace(/\/$/, "");
  const withSource = { leadSource: { select: { id: true, name: true } } } as const;

  const checkSource = async (id: string | null | undefined, scopes: string[] | undefined) => {
    if (id && !(await deps.db.leadSource.findFirst({ where: { id, active: true }, select: { id: true } }))) {
      throw new HttpError(400, "That lead source is switched off or gone. Pick another");
    }
    if (scopes?.includes("leads:write") && id === null) throw new HttpError(400, "Pick the lead source new leads go through");
  };
  const connectInfo = (key: string) => ({ key, baseUrl: base, docsUrl: `${base}/docs`, testUrl: `${base}/v1/me` });

  app.get("/api/api-keys", admins, async () => {
    const [keys, settings, sources, allSources, salesOs, salesOsStored, use] = await Promise.all([
      deps.db.apiKey.findMany({ include: withSource, orderBy: [{ revokedAt: { sort: "desc", nulls: "first" } }, { createdAt: "desc" }] }),
      getApiSettings(deps.db, { fresh: true }),
      deps.db.leadSource.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      deps.db.leadSource.findMany({
        select: { id: true, name: true, active: true, tokenHint: true, tokenLastUsedAt: true, apiKeys: { where: { revokedAt: null }, select: { id: true } } },
        orderBy: { name: "asc" },
      }),
      getSalesOsSettings(deps.db),
      storedGroup(deps.db, "salesOs"),
      deps.db.setting.findUnique({ where: { id: 1 }, select: { salesOsTokenUse: true } }),
    ]);
    const managedId = (salesOsStored?.["keyId"] as string | undefined) ?? null;
    // Only the current token's use counts (a new token starts as never used).
    const so = use?.salesOsTokenUse as { hash?: string; at?: string } | null | undefined;
    // Older tokens, so an admin can see what still uses them before switching them off.
    const legacy = {
      leadSources: allSources.map((s) => ({ id: s.id, name: s.name, active: s.active, tokenHint: s.tokenHint, lastUsedAt: s.tokenLastUsedAt, hasKey: s.apiKeys.length > 0 })),
      salesOs: salesOs.webhookTokenHash
        ? {
            tokenHint: (salesOsStored?.["webhookTokenHint"] as string | undefined) ?? null,
            lastUsedAt: so?.hash === salesOs.webhookTokenHash ? (so.at ?? null) : null,
            // "Move to a key" needs the link to Sales OS working.
            canMove: salesOs.enabled && !!salesOs.apiKey && !!salesOs.baseUrl,
          }
        : null,
    };
    return { items: keys.map((k) => view(k, managedId)), settings, scopes: SCOPES, leadSources: sources, legacy, docsUrl: `${base}/docs`, baseUrl: base };
  });

  app.post("/api/api-keys", admins, async (req, reply) => {
    const body = KeyBody.parse(req.body);
    if (body.scopes.includes("leads:write") && !body.leadSourceId) throw new HttpError(400, "Pick the lead source new leads go through");
    await checkSource(body.leadSourceId, body.scopes);
    const { defaultRateLimitPerMin, defaultKeyExpiryDays } = await getApiSettings(deps.db, { fresh: true });
    const expiresAt = body.expiresAt !== undefined ? futureOrNull(body.expiresAt) : defaultKeyExpiryDays ? new Date(Date.now() + defaultKeyExpiryDays * 86_400_000) : null;
    const k = newApiKey();
    const row = await deps.db.apiKey.create({
      data: {
        name: body.name,
        prefix: k.prefix,
        hash: k.hash,
        hint: k.hint,
        scopes: body.scopes,
        leadSourceId: body.leadSourceId ?? null,
        rateLimitPerMin: body.rateLimitPerMin ?? defaultRateLimitPerMin,
        expiresAt: expiresAt ?? null,
        allowedIps: body.allowedIps ?? [],
        createdById: currentUser(req).id,
      },
      include: withSource,
    });
    await audit(deps, req, "API_KEY_CHANGE", { created: { id: row.id, name: row.name, prefix: row.prefix, scopes: row.scopes } });
    return reply.code(201).send({ item: view(row), ...connectInfo(k.key) });
  });

  app.patch("/api/api-keys/:id", admins, async (req) => {
    const id = idParam(req);
    const before = await deps.db.apiKey.findUnique({ where: { id } });
    if (!before || before.revokedAt) throw new HttpError(404, "No such key");
    if (id === (await salesOsKeyId(deps))) throw new HttpError(409, MANAGED, "CONFLICT");
    const body = KeyPatch.parse(req.body);
    const scopes = body.scopes ?? before.scopes;
    const sourceId = body.leadSourceId !== undefined ? body.leadSourceId : before.leadSourceId;
    if (scopes.includes("leads:write") && !sourceId) throw new HttpError(400, "Pick the lead source new leads go through");
    await checkSource(body.leadSourceId, undefined);
    const row = await deps.db.apiKey.update({
      where: { id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.scopes !== undefined ? { scopes: body.scopes } : {}),
        ...(body.leadSourceId !== undefined ? { leadSourceId: body.leadSourceId } : {}),
        ...(body.rateLimitPerMin !== undefined ? { rateLimitPerMin: body.rateLimitPerMin } : {}),
        ...(body.expiresAt !== undefined ? { expiresAt: futureOrNull(body.expiresAt) ?? null } : {}),
        ...(body.allowedIps !== undefined ? { allowedIps: body.allowedIps } : {}),
      },
      include: withSource,
    });
    invalidateWebhooks(deps.db);
    await audit(deps, req, "API_KEY_CHANGE", { changed: { id, prefix: before.prefix, ...body } });
    return { item: view(row) };
  });

  /** A new secret for the same key; the old one keeps working for Settings' grace hours so the app can switch. */
  app.post("/api/api-keys/:id/rotate", admins, async (req) => {
    const id = idParam(req);
    const before = await deps.db.apiKey.findUnique({ where: { id } });
    if (!before || before.revokedAt) throw new HttpError(404, "No such key");
    if (id === (await salesOsKeyId(deps))) throw new HttpError(409, MANAGED, "CONFLICT");
    // A second rotate now would cut off the original key before its promised time.
    if (before.prevUntil && before.prevUntil > new Date()) {
      throw new HttpError(409, "The last new key is still being switched over. Wait until the old key stops, or revoke and connect again", "CONFLICT");
    }
    const { rotateGraceHours } = await getApiSettings(deps.db, { fresh: true });
    const k = newApiKey();
    // Same prefix, so the key keeps its name in lists and logs.
    const key = `${before.prefix}${k.key.slice(k.prefix.length)}`;
    const row = await deps.db.apiKey.update({
      where: { id },
      data: {
        hash: keyHash(key),
        hint: key.slice(-4),
        prevHash: rotateGraceHours > 0 ? before.hash : null,
        prevUntil: rotateGraceHours > 0 ? new Date(Date.now() + rotateGraceHours * 3_600_000) : null,
      },
      include: withSource,
    });
    await audit(deps, req, "API_KEY_CHANGE", { rotated: { id, prefix: before.prefix, oldKeyHours: rotateGraceHours } });
    return { item: view(row), ...connectInfo(key) };
  });

  /** Stops the key at once (old rotated secret too). Kept, not deleted, for the audit trail. */
  app.post("/api/api-keys/:id/revoke", admins, async (req) => {
    const id = idParam(req);
    const before = await deps.db.apiKey.findUnique({ where: { id } });
    if (!before) throw new HttpError(404, "No such key");
    const row = await deps.db.apiKey.update({
      where: { id },
      data: { revokedAt: before.revokedAt ?? new Date(), prevHash: null, prevUntil: null },
      include: withSource,
    });
    invalidateWebhooks(deps.db);
    await audit(deps, req, "API_KEY_CHANGE", { revoked: { id, prefix: before.prefix, name: before.name } });
    const managedId = await salesOsKeyId(deps);
    if (id === managedId && !before.revokedAt) {
      // Sales OS's instant updates stop; Check connection in Settings > Sales OS makes it a new key.
      await withSalesOsKeyLock(async () => {
        const stored = (await storedGroup(deps.db, "salesOs")) ?? {};
        if (stored["keyId"] !== id) return;
        await saveGroup(deps.db, "salesOs", {
          ...stored,
          keyId: null,
          link: { at: new Date().toISOString(), ok: false, status: 0, message: "The Sales OS key was revoked in API & apps; instant updates are off." },
        });
      });
    }
    return { item: view(row, managedId) };
  });

  app.get("/api/settings/api", admins, async () => getApiSettings(deps.db, { fresh: true }));
  app.put("/api/settings/api", admins, async (req) => {
    const patch = ApiSettings.partial().strict().parse(req.body ?? {});
    const next = ApiSettings.parse(applyPatch(await getApiSettings(deps.db, { fresh: true }), patch));
    await saveGroup(deps.db, "api", applyPatch((await storedGroup(deps.db, "api")) ?? {}, patch));
    await audit(deps, req, "SETTINGS_CHANGE", { api: patch });
    return next;
  });
}
