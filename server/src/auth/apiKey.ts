import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import net from "node:net";
import type { FastifyReply, FastifyRequest } from "fastify";
import { HttpError, type Deps } from "../context.js";
import { getApiSettings } from "../adminSettings/api.js";
import { getSalesOsSettings } from "../adminSettings/salesOs.js";

/**
 * What a key may do. Kept small on purpose: a new scope only when there's an endpoint for it. There is no delete
 * scope: leads and contacts are never deleted through the API.
 */
export const SCOPES = {
  "leads:write": "Send new leads",
  "contacts:read": "Read contacts",
  "contacts:write": "Update contacts and add notes",
  "calls:read": "Read calls, transcripts and summaries",
  "recordings:read": "Download call recordings",
  "activities:read": "Read activity (calls logged, messages, notes)",
  "followups:write": "Close follow-up tasks",
  "reports:read": "Read spending reports",
} as const;
export type Scope = keyof typeof SCOPES | "salesos:events";
export const isScope = (s: string): s is keyof typeof SCOPES => Object.hasOwn(SCOPES, s);

/** Who is calling: a key from Settings > API & apps, or an older lead-source / Sales OS token. */
export interface ApiCaller {
  /** ApiKey id, LeadSource id or "sales-os". */
  id: string;
  name: string;
  /** "uic_ab12cd34" for keys; null for the older tokens. */
  prefix: string | null;
  scopes: string[];
  leadSourceId: string | null;
  legacy: "lead-source" | "sales-os" | null;
}

declare module "fastify" {
  interface FastifyRequest {
    apiCaller?: ApiCaller;
  }
}

export const keyHash = (key: string) => createHash("sha256").update(key).digest("hex");

/** A new key: uic_<8-char prefix>_<secret>. Only its hash is stored; the key is shown once. */
export function newApiKey() {
  const prefix = `uic_${randomBytes(6).toString("base64url")}`;
  const key = `${prefix}_${randomBytes(32).toString("base64url")}`;
  return { key, prefix, hash: keyHash(key), hint: key.slice(-4) };
}

/** The key from `Authorization: Bearer`, or from the older X-UIC-Lead-Token / X-UIC-SalesOS-Token headers. */
export function apiKeyOf(req: FastifyRequest): string {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  for (const h of ["x-uic-lead-token", "x-uic-salesos-token"]) {
    const v = req.headers[h];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

const LAST_USED_EVERY_MS = 60_000;
const windows = new Map<string, { start: number; count: number }>();

/** Per-caller limit in one-minute windows (this server; enough for one instance). */
function overLimit(id: string, perMin: number): number | null {
  const now = Date.now();
  const w = windows.get(id);
  if (!w || now - w.start >= 60_000) {
    windows.set(id, { start: now, count: 1 });
    if (windows.size > 10_000) for (const [k, v] of windows) if (now - v.start >= 60_000) windows.delete(k);
    return null;
  }
  if (++w.count > perMin) return Math.ceil((w.start + 60_000 - now) / 1000);
  return null;
}

/**
 * The caller's real address. Behind Coolify the proxy appends the address it saw to X-Forwarded-For, so the last
 * entry is the one to trust (earlier ones are whatever the caller sent). Directly connected callers: the socket.
 */
export function clientIp(req: FastifyRequest): string {
  // app.ts trusts only private-network hops, so req.ip is already the right-most address the caller didn't write.
  return req.ip.replace(/^::ffff:/i, "");
}

/** "203.0.113.7" or "203.0.113.0/24" (IPv4 or IPv6); null when not valid. */
export function parseIpRule(rule: string): { ip: string; bits: number; family: "ipv4" | "ipv6" } | null {
  const [ip, b] = rule.trim().split("/");
  const v = net.isIP(ip ?? "");
  if (!ip || !v) return null;
  const family = v === 4 ? "ipv4" : "ipv6";
  const max = v === 4 ? 32 : 128;
  const bits = b === undefined ? max : /^\d+$/.test(b) ? Number(b) : NaN;
  if (!(bits >= 0 && bits <= max)) return null;
  return { ip, bits, family };
}

export function ipAllowed(ip: string, rules: string[]): boolean {
  if (!rules.length) return true;
  const list = new net.BlockList();
  for (const r of rules) {
    const p = parseIpRule(r);
    if (p) list.addSubnet(p.ip, p.bits, p.family);
  }
  const v = net.isIP(ip);
  return v !== 0 && list.check(ip, v === 4 ? "ipv4" : "ipv6");
}

const legacyUse = new Map<string, number>();
/**
 * Notes when an older token was used (at most every 10 minutes per token), so Settings > API & apps can show what
 * still needs moving to a key. Own columns, never the settings groups an admin edits. Never fails the request.
 */
async function noteLegacyUse(deps: Deps, kind: "lead-source" | "sales-os", id: string) {
  const now = Date.now();
  const k = `${kind}:${id}`;
  if (now - (legacyUse.get(k) ?? 0) < 10 * 60_000) return;
  legacyUse.set(k, now);
  try {
    if (kind === "lead-source") await deps.db.leadSource.updateMany({ where: { id }, data: { tokenLastUsedAt: new Date(now) } });
    else await deps.db.setting.updateMany({ where: { id: 1 }, data: { salesOsTokenUse: { hash: id, at: new Date(now).toISOString() } } });
  } catch {
    legacyUse.delete(k);
  }
}

/** Finds the caller for a key, or null. */
export async function findApiCaller(deps: Deps, key: string, ip?: string): Promise<(ApiCaller & { rateLimitPerMin: number }) | null> {
  if (!key) return null;
  const hash = keyHash(key);
  const k = await deps.db.apiKey.findFirst({
    where: { revokedAt: null, OR: [{ hash }, { prevHash: hash, prevUntil: { gt: new Date() } }] },
  });
  if (k) {
    if (!(await getApiSettings(deps.db)).enabled) throw new HttpError(403, "The API is switched off in Settings > API & apps", "API_OFF");
    if (k.expiresAt && k.expiresAt <= new Date()) {
      throw new HttpError(401, `This key expired on ${k.expiresAt.toISOString().slice(0, 10)}. Ask an admin for a new one (Settings > API & apps)`, "KEY_EXPIRED");
    }
    if (ip !== undefined && !ipAllowed(ip, k.allowedIps)) {
      throw new HttpError(403, `This key can't be used from ${ip}. An admin can add it to the key's allowed addresses`, "IP_NOT_ALLOWED");
    }
    return { id: k.id, name: k.name, prefix: k.prefix, scopes: k.scopes, leadSourceId: k.leadSourceId, legacy: null, rateLimitPerMin: k.rateLimitPerMin };
  }
  // Older tokens keep working exactly as before, unless an admin switched them off.
  if (!(await getApiSettings(deps.db)).legacyTokensEnabled) return null;
  const source = await deps.db.leadSource.findUnique({ where: { tokenHash: hash } });
  if (source?.active) {
    const { defaultRateLimitPerMin } = await getApiSettings(deps.db);
    void noteLegacyUse(deps, "lead-source", source.id);
    return { id: source.id, name: source.name, prefix: null, scopes: ["leads:write"], leadSourceId: source.id, legacy: "lead-source", rateLimitPerMin: defaultRateLimitPerMin };
  }
  const so = await getSalesOsSettings(deps.db);
  if (so.webhookTokenHash && so.webhookTokenHash.length === hash.length && timingSafeEqual(Buffer.from(so.webhookTokenHash), Buffer.from(hash))) {
    void noteLegacyUse(deps, "sales-os", so.webhookTokenHash);
    return { id: "sales-os", name: "Sales OS", prefix: null, scopes: ["reports:read", "salesos:events"], leadSourceId: null, legacy: "sales-os", rateLimitPerMin: 600 };
  }
  return null;
}

/**
 * preHandler: a valid key with `scope`, within its rate limit. Sets req.apiCaller.
 * `legacyMessage`: older addresses (/v1/leads/inbound, Sales OS) keep answering 401 with their old message, for a
 * missing / wrong token and for a token of the wrong kind, as they did before.
 */
export function requireApiKey(deps: Deps, scope?: Scope, opts: { legacyMessage?: string } = {}) {
  return async (req: FastifyRequest, reply?: FastifyReply) => {
    const caller = await findApiCaller(deps, apiKeyOf(req), clientIp(req));
    if (!caller) throw new HttpError(401, opts.legacyMessage ?? "Missing or wrong API key. Send it as: Authorization: Bearer <key>", "UNAUTHORIZED");
    if (opts.legacyMessage && scope && !caller.scopes.includes(scope)) throw new HttpError(401, opts.legacyMessage, "UNAUTHORIZED");
    // Older tokens keep only their route's own per-IP limit, as before; keys get their own limit.
    const wait = caller.legacy ? null : overLimit(caller.id, caller.rateLimitPerMin);
    if (wait !== null) reply?.header("retry-after", String(wait));
    if (wait !== null) throw new HttpError(429, `Too many requests: at most ${caller.rateLimitPerMin} a minute for this key`, "RATE_LIMITED", { retryAfter: wait });
    if (scope && !caller.scopes.includes(scope)) {
      throw new HttpError(403, `This key can't do this. It needs the "${scope}" permission (Settings > API & apps)`, "FORBIDDEN_SCOPE");
    }
    const { rateLimitPerMin: _, ...rest } = caller;
    req.apiCaller = rest;
    if (!caller.legacy) {
      await deps.db.apiKey
        .updateMany({
          where: { id: caller.id, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: new Date(Date.now() - LAST_USED_EVERY_MS) } }] },
          data: { lastUsedAt: new Date(), lastUsedIp: clientIp(req) },
        })
        .catch(() => {});
    }
  };
}
