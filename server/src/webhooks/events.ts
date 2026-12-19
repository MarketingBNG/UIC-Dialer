import { randomUUID } from "node:crypto";
import type { Db } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { getApiSettings } from "../adminSettings/api.js";
import { activityDto, contactDtoOf, contactInclude, outcomeDefSelect } from "../activity/service.js";
import { callDetail, callDto, callSelect } from "../calls/dto.js";

/**
 * Live updates for other apps (webhooks). Something happens here, emitEvent() writes one delivery per subscribed
 * endpoint (an outbox in the database), and WebhookSender (sender.ts) posts them, signed, with retries.
 * An endpoint belongs to an API key and only gets events its key's permissions allow.
 */
export const EVENTS = {
  "lead.created": { scope: "contacts:read", label: "A new lead arrives" },
  "contact.updated": { scope: "contacts:read", label: "A contact is changed" },
  "call.created": { scope: "calls:read", label: "A call is logged or recorded" },
  "call.transcribed": { scope: "calls:read", label: "A call's transcript is ready" },
  "activity.created": { scope: "activities:read", label: "Activity is added (call outcome, message, note)" },
  "followup.closed": { scope: "activities:read", label: "A follow-up is done or dismissed" },
} as const;
export type EventType = keyof typeof EVENTS;
export const EVENT_TYPES = Object.keys(EVENTS) as EventType[];
export const isEventType = (s: string): s is EventType => Object.hasOwn(EVENTS, s);

/** Events a key with these permissions may receive. */
export const eventsFor = (scopes: readonly string[]) => EVENT_TYPES.filter((t) => scopes.includes(EVENTS[t].scope));

export interface Envelope {
  id: string;
  type: EventType | "ping";
  createdAt: string;
  data: unknown;
}

interface Sub {
  id: string;
  events: string[];
  scopes: string[];
  /** The key stops on its own at this time: no admin change clears the cache then. */
  expiresAt: Date | null;
}
const subsCache = new WeakMap<Db, { at: number; subs: Sub[] }>();
const SUBS_TTL_MS = 30_000;
const listeners = new Set<() => void>();

/** Call after an endpoint or key changes, so the next event sees it. */
export function invalidateWebhooks(db: Db) {
  subsCache.delete(db);
}
/** The sender listens, to send new deliveries straight away. */
export function onEmitted(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

async function subscribers(db: Db): Promise<Sub[]> {
  const hit = subsCache.get(db);
  if (hit && Date.now() - hit.at < SUBS_TTL_MS) return hit.subs;
  const rows = await db.webhookEndpoint.findMany({
    where: { enabled: true, pausedAt: null, apiKey: { revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } },
    select: { id: true, events: true, apiKey: { select: { scopes: true, expiresAt: true } } },
  });
  const subs = rows.map((r) => ({ id: r.id, events: r.events, scopes: r.apiKey.scopes, expiresAt: r.apiKey.expiresAt }));
  subsCache.set(db, { at: Date.now(), subs });
  return subs;
}

/**
 * Queues `type` for every endpoint that wants it. `load` builds the event's data and only runs when someone
 * listens, so with no webhooks this is one cached lookup. Never throws: a webhook problem must not fail the
 * upload, sheet or edit that caused it. Returns how many deliveries were queued.
 */
export async function emitEvent(db: Db, type: EventType, load: () => Promise<unknown>): Promise<number> {
  try {
    const settings = await getApiSettings(db);
    if (!settings.enabled || !settings.webhooksEnabled) return 0;
    const now = Date.now();
    const subs = (await subscribers(db)).filter(
      (s) => s.events.includes(type) && s.scopes.includes(EVENTS[type].scope) && (!s.expiresAt || s.expiresAt.getTime() > now),
    );
    if (!subs.length) return 0;
    const data = await load();
    if (data == null) return 0;
    const envelope: Envelope = { id: randomUUID(), type, createdAt: new Date().toISOString(), data };
    const payload = JSON.parse(JSON.stringify(envelope)) as Prisma.InputJsonValue;
    await db.webhookDelivery.createMany({ data: subs.map((s) => ({ endpointId: s.id, eventId: envelope.id, type, payload })) });
    for (const fn of listeners) fn();
    return subs.length;
  } catch (err) {
    console.error(`webhook event ${type} not queued:`, err);
    return 0;
  }
}

/** Queues a test event for one endpoint (whatever it subscribes to). */
export async function emitPing(db: Db, endpointId: string) {
  const envelope: Envelope = { id: randomUUID(), type: "ping", createdAt: new Date().toISOString(), data: { message: "Test from UIC Recorder" } };
  const row = await db.webhookDelivery.create({
    data: { endpointId, eventId: envelope.id, type: "ping", payload: JSON.parse(JSON.stringify(envelope)) as Prisma.InputJsonValue },
  });
  for (const fn of listeners) fn();
  return row;
}

// ---- What each event carries (the same shapes as /v1/data) ----

export async function contactData(db: Db, id: string) {
  const c = await db.contact.findUnique({ where: { id }, include: contactInclude });
  return c ? contactDtoOf(db, c) : null;
}
/** call.transcribed: the full call, transcript included (the same as GET /v1/data/calls/{id}). */
export const callDetailData = (db: Db, id: string) => callDetail(db, id);
export async function callData(db: Db, id: string) {
  const c = await db.call.findUnique({ where: { id }, select: callSelect });
  return c ? callDto(c) : null;
}
export async function activityData(db: Db, id: string) {
  const a = await db.activity.findUnique({ where: { id }, include: { ...outcomeDefSelect, user: { select: { id: true, name: true, email: true } } } });
  // The same as an item of GET /v1/data/activities.
  return a ? { ...activityDto(a), contactId: a.contactId, durationSec: a.durationS, rep: a.user } : null;
}
export async function followUpData(db: Db, id: string) {
  const t = await db.followUpTask.findUnique({
    where: { id },
    select: { id: true, kind: true, state: true, dueAt: true, doneAt: true, contactId: true, phoneE164: true, user: { select: { id: true, name: true, email: true } } },
  });
  return t ? { id: t.id, kind: t.kind, state: t.state, dueAt: t.dueAt, doneAt: t.doneAt, contactId: t.contactId, phone: t.phoneE164, rep: t.user } : null;
}
