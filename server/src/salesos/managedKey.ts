import type { Deps } from "../context.js";
import { keyHash, newApiKey } from "../auth/apiKey.js";
import { storedGroup } from "../adminSettings/index.js";

/** What the Sales OS key may do: tell the dialer about lead changes, and read the spending report. */
export const SALES_OS_KEY_SCOPES = ["salesos:events", "reports:read"];
export const SALES_OS_KEY_NAME = "Sales OS";

let chain: Promise<unknown> = Promise.resolve();
/**
 * One Sales OS key change at a time (a double click, or two admins): each reads the key the last one saved, so two
 * can't make two keys or undo each other's secret.
 */
export function withSalesOsKeyLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

/** The id of the API key the dialer manages for Sales OS (Settings > Sales OS), if any. */
export async function salesOsKeyId(deps: Pick<Deps, "db">): Promise<string | null> {
  const v = (await storedGroup(deps.db, "salesOs"))?.["keyId"];
  return typeof v === "string" ? v : null;
}

/**
 * A key for Sales OS: the managed key gets a new secret (the old one works for `graceMs`), or a new key is made when
 * there is none (or it was revoked). `undo` puts things back when Sales OS didn't take the key.
 */
export async function issueSalesOsKey(deps: Pick<Deps, "db">, createdById: string, graceMs: number) {
  const id = await salesOsKeyId(deps);
  const before = id ? await deps.db.apiKey.findUnique({ where: { id } }) : null;
  const k = newApiKey();
  if (before && !before.revokedAt) {
    const key = `${before.prefix}${k.key.slice(k.prefix.length)}`;
    await deps.db.apiKey.update({
      where: { id: before.id },
      data: {
        hash: keyHash(key),
        hint: key.slice(-4),
        prevHash: graceMs > 0 ? before.hash : null,
        prevUntil: graceMs > 0 ? new Date(Date.now() + graceMs) : null,
        // A managed key never expires and isn't tied to addresses: Sales OS would stop without warning.
        expiresAt: null,
        allowedIps: [],
        scopes: SALES_OS_KEY_SCOPES,
      },
    });
    // The secret Sales OS had is current again; the new one keeps working for an hour in case Sales OS saved it
    // before the answer was lost. Only while nothing else changed the key since.
    const undo = async () => {
      await deps.db.apiKey.updateMany({
        where: { id: before.id, hash: keyHash(key), revokedAt: null },
        data: { hash: before.hash, hint: before.hint, prevHash: keyHash(key), prevUntil: new Date(Date.now() + 3_600_000) },
      });
    };
    return { id: before.id, key, hint: key.slice(-4), rotated: true, undo };
  }
  const row = await deps.db.apiKey.create({
    data: {
      name: SALES_OS_KEY_NAME,
      prefix: k.prefix,
      hash: k.hash,
      hint: k.hint,
      scopes: SALES_OS_KEY_SCOPES,
      rateLimitPerMin: 600,
      expiresAt: null,
      allowedIps: [],
      createdById,
    },
  });
  const undo = async () => {
    await deps.db.apiKey.update({ where: { id: row.id }, data: { revokedAt: new Date(), prevHash: null, prevUntil: null } });
  };
  return { id: row.id, key: k.key, hint: k.hint, rotated: false, undo };
}
