import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireDevice } from "../auth/guards.js";
import { HttpError, currentDevice, type Deps } from "../context.js";
import type { Db } from "../db.js";
import { hashKey } from "../privacy/clientNumbers.js";
import { getDataSettings } from "../adminSettings/data.js";

/**
 * Client-list and do-not-call checks for phones without handing them the lists.
 *
 * The old way (GET /v1/device/client-numbers, /v1/dnc/hashes) sent sha256 of every number. A phone number has only
 * ~10^10 possibilities, so anyone with a phone's sign-in could turn the whole list back into numbers in minutes.
 * Now the phone sends the first PREFIX_LEN hex characters of a number's hash (about 10,000 possible numbers share
 * one), and gets back the full hashes of listed numbers in those groups to compare itself. The server never learns
 * which number the phone meant, and a phone can only ask for a limited number of groups a day.
 */
export const PREFIX_LEN = 5;
const MAX_PER_REQUEST = 200;
const CACHE_MS = 30_000;

type Buckets = Map<string, string[]>;
interface Lists {
  at: number;
  client: Buckets;
  dnc: Buckets;
}
let cache: Lists | null = null;
let building: Promise<Lists> | null = null;
/** Bumped on every list change, so a build that started before the change never becomes the cache. */
let generation = 0;

/** Call after the client or do-not-call list changes: the next lookup reads the lists again. */
export function invalidateNumberBuckets() {
  generation++;
  cache = null;
  building = null;
}

function group(keys: string[]): Buckets {
  const m: Buckets = new Map();
  for (const k of keys) {
    const h = hashKey(k);
    const p = h.slice(0, PREFIX_LEN);
    const list = m.get(p);
    if (list) list.push(h);
    else m.set(p, [h]);
  }
  return m;
}

async function buckets(db: Db): Promise<Lists> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  const gen = generation;
  building ??= (async () => {
    const [client, dnc] = await Promise.all([
      db.clientNumber.findMany({ select: { key: true } }),
      db.dncNumber.findMany({ select: { key: true } }),
    ]);
    const next: Lists = { at: Date.now(), client: group(client.map((r) => r.key)), dnc: group(dnc.map((r) => r.key)) };
    if (gen === generation) cache = next;
    return next;
  })();
  const mine = building;
  return mine.finally(() => {
    if (building === mine) building = null;
  });
}

/** People already reported today for hitting the limit (one audit row each). */
const warned = new Set<string>();
let lastCleanup = 0;

const Body = z.object({
  prefixes: z
    .array(z.string().regex(new RegExp(`^[0-9a-f]{${PREFIX_LEN}}$`), `Each prefix is ${PREFIX_LEN} lowercase hex characters`))
    .min(1)
    .max(MAX_PER_REQUEST),
});

export async function numberLookupRoutes(app: FastifyInstance, deps: Deps) {
  const auth = { preHandler: requireDevice(deps) };

  app.post("/v1/device/number-lookup", auth, async (req) => {
    const { prefixes } = Body.parse(req.body);
    const device = currentDevice(req);
    const { numberLookupsPerDay } = await getDataSettings(deps.db, deps.config);
    const day = new Date().toISOString().slice(0, 10);
    // Counted per person across all their phones, in the database (a new sign-in or a restart doesn't reset it).
    const userId = device.userId;
    const unique = [...new Set(prefixes)];
    const seen = new Set(
      (await deps.db.numberLookup.findMany({ where: { userId, day, prefix: { in: unique } }, select: { prefix: true } })).map((r) => r.prefix),
    );
    const fresh = unique.filter((p) => !seen.has(p));
    const total = fresh.length ? await deps.db.numberLookup.count({ where: { userId, day } }) : 0;
    if (total + fresh.length > numberLookupsPerDay) {
      const w = `${userId}:${day}`;
      if (!warned.has(w)) {
        warned.add(w);
        if (warned.size > 10_000) warned.clear();
        // Far more than any rep's calls need: worth an admin's look (a copied sign-in pulling the list?).
        await deps.db.auditLog
          .create({ data: { userId: device.userId, action: "DNC_CHANGE", ip: req.ip, detail: { numberLookupLimit: { deviceId: device.id, userId, perDay: numberLookupsPerDay } } } })
          .catch(() => {});
        req.log.warn({ deviceId: device.id }, "number lookup daily limit reached");
      }
      throw new HttpError(429, "Too many number checks today; they start again tomorrow", "RATE_LIMITED");
    }
    if (fresh.length) await deps.db.numberLookup.createMany({ data: fresh.map((prefix) => ({ userId, day, prefix })), skipDuplicates: true });
    if (Date.now() - lastCleanup > 3_600_000) {
      lastCleanup = Date.now();
      const keepFrom = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
      void deps.db.numberLookup.deleteMany({ where: { day: { lt: keepFrom } } }).catch(() => {});
    }
    const b = await buckets(deps.db);
    const out: Record<string, { client: string[]; dnc: string[] }> = {};
    for (const p of new Set(prefixes)) out[p] = { client: b.client.get(p) ?? [], dnc: b.dnc.get(p) ?? [] };
    return { prefixLength: PREFIX_LEN, buckets: out };
  });
}

/**
 * Older app versions still call the full-list endpoints. Records that (so Settings can name the phones to update)
 * and refuses once an admin has switched full lists off.
 */
export async function fullListGate(deps: Deps, deviceId: string) {
  const { fullListsForOldPhones } = await getDataSettings(deps.db, deps.config);
  await deps.db.device
    .updateMany({ where: { id: deviceId, OR: [{ fullListAt: null }, { fullListAt: { lt: new Date(Date.now() - 3_600_000) } }] }, data: { fullListAt: new Date() } })
    .catch(() => {});
  if (!fullListsForOldPhones) throw new HttpError(410, "Update the app: this version is no longer sent the full lists", "UPDATE_APP");
}

/** Settings > Privacy & data: phones that still download the full lists (to update before switching them off). */
export async function numberLookupAdminRoutes(app: FastifyInstance, deps: Deps) {
  const { requirePage } = await import("../auth/pages.js");
  const admins = { preHandler: requirePage(deps, "settings", ["ADMIN"]) };
  app.get("/api/devices/full-lists", admins, async () => {
    const rows = await deps.db.device.findMany({
      where: { revokedAt: null, fullListAt: { gte: new Date(Date.now() - 14 * 86_400_000) } },
      select: { id: true, model: true, appVersion: true, fullListAt: true, user: { select: { name: true, email: true } } },
      orderBy: { fullListAt: "desc" },
    });
    return { items: rows.map((d) => ({ id: d.id, model: d.model, appVersion: d.appVersion, lastAt: d.fullListAt, user: d.user })) };
  });
}
