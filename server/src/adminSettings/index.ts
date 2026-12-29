import { z } from "zod";
import type { Db } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { DEFAULT_DEVICE_CONFIG } from "../settings.js";

/**
 * Shared plumbing for the admin Settings groups. Each group is one nullable JSON column of the single settings row.
 * Read: every stored key is checked on its own (a bad or unknown value falls back to the default for that key only),
 * then merged over the defaults (today's env value or constant). Env is only a default: a saved value always wins.
 */
export type Tx = Db | Prisma.TransactionClient;
export type SettingsGroup = "ai" | "alerts" | "crm" | "calling" | "security" | "data" | "salesOs" | "performance" | "api";

/** Cache lifetime. 0 under vitest, where tests write the row directly and expect it to apply at once. */
export const settingsCache = { ttlMs: process.env["VITEST"] ? 0 : 30_000 };
const cache = new Map<SettingsGroup, { value: unknown; at: number }>();

/** Goes up on every save, so values other files keep from the settings are read again at once. */
export const settingsVersion = { n: 0 };

/** Drops cached values (one group, or all). Called after every save in this process. */
export function invalidateSettings(group?: SettingsGroup): void {
  settingsVersion.n++;
  if (group) cache.delete(group);
  else cache.clear();
}

export interface GetOpts {
  /** Bypass the cache (admin pages, and saves that merge a patch). */
  fresh?: boolean;
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Stored values over defaults, key by key; nested objects (e.g. slot hours) are merged the same way. */
export function mergeStored<T>(shape: z.ZodRawShape, defaults: T, stored: unknown): T {
  if (!isPlain(stored)) return defaults;
  const out: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
  for (const [key, field] of Object.entries(shape)) {
    if (!(key in stored) || stored[key] === undefined) continue;
    const raw = stored[key];
    if (field instanceof z.ZodObject && isPlain(raw) && isPlain(out[key])) {
      out[key] = mergeStored(field.shape, out[key], raw);
      continue;
    }
    const r = (field as z.ZodType).safeParse(raw);
    if (r.success) out[key] = r.data;
  }
  return out as T;
}

export async function loadGroup<T>(db: Tx, group: SettingsGroup, shape: z.ZodRawShape, defaults: T, opts: GetOpts = {}): Promise<T> {
  const hit = cache.get(group);
  if (!opts.fresh && hit && settingsCache.ttlMs > 0 && Date.now() - hit.at < settingsCache.ttlMs) return hit.value as T;
  const row = (await db.setting.findUnique({ where: { id: 1 }, select: { [group]: true } as Record<SettingsGroup, true> })) as
    | Record<string, unknown>
    | null;
  const value = mergeStored(shape, defaults, row?.[group]);
  cache.set(group, { value, at: Date.now() });
  return value;
}

/** Upserts the group (the row is created with the default phone config, as the other settings do). */
export async function saveGroup(db: Tx, group: SettingsGroup, value: object): Promise<void> {
  const json = value as Prisma.InputJsonValue;
  await db.setting.upsert({
    where: { id: 1 },
    create: { id: 1, deviceConfig: DEFAULT_DEVICE_CONFIG, [group]: json },
    update: { [group]: json },
  });
  invalidateSettings(group);
}

/** Raw stored object of a group (null when the column is empty). */
export async function storedGroup(db: Tx, group: SettingsGroup): Promise<Record<string, unknown> | null> {
  const row = (await db.setting.findUnique({ where: { id: 1 }, select: { [group]: true } as Record<SettingsGroup, true> })) as
    | Record<string, unknown>
    | null;
  const v = row?.[group];
  return isPlain(v) ? v : null;
}

/** Patch merged over the current values; nested objects merge one level deep (so { slotHours: { morning: 9 } } works). */
export function applyPatch<T extends object>(current: T, patch: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...(current as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    const cur = out[k];
    out[k] = isPlain(v) && isPlain(cur) ? { ...cur, ...v } : v;
  }
  return out as T;
}
