import { z } from "zod";
import { HttpError, type Deps } from "../context.js";
import { istDay, repContactScope } from "./service.js";
import { followUpsToday, type FollowUpItem } from "./followups.js";
import { getSalesOsSettings, salesOsLeadsFor } from "../adminSettings/salesOs.js";
import { SALES_OS_SOURCE, type SalesOsCallback } from "../salesos/sync.js";
import type { ZohoCallback } from "../crm/sync.js";

/** Sales OS callbacks read longer ago than this are shown with a "may be out of date" note. */
export const SALES_OS_STALE_MS = 10 * 60_000;

/** A callback the rep has in Sales OS that the dialer has no follow-up for. */
export interface SalesOsCallbackItem {
  key: string;
  kind: "SALES_OS_CALLBACK";
  leadId: string;
  contactId: string | null;
  /** Null when the lead isn't filed in the dialer (Sales OS leads not added to Today). */
  phoneE164: string | null;
  name: string | null;
  company: string | null;
  tier: string | null;
  dueAt: Date;
  overdue: boolean;
}

/** A callback the rep scheduled in Zoho ("Call scheduled with X") that the dialer has no follow-up for. */
export interface ZohoCallbackItem {
  key: string;
  kind: "ZOHO_CALLBACK";
  zohoCallId: string;
  contactId: string | null;
  /** The Zoho record's number (null: none there). */
  phoneE164: string | null;
  name: string | null;
  company: string | null;
  dueAt: Date;
  overdue: boolean;
}

export type DayItem = FollowUpItem | SalesOsCallbackItem | ZohoCallbackItem;

export interface DayPlan {
  /** Start of today (India time). */
  date: Date;
  /** Everything due today or overdue, oldest first. */
  items: DayItem[];
  /** off: Sales OS not set up (or its leads switched off for Today); waiting: no sync yet; ok / stale: callbacks as of `at`. */
  salesOs: { state: "off" | "waiting" | "ok" | "stale"; at: Date | null };
}

/**
 * The rep's day for the dashboard's day view: their follow-ups, missed calls and new leads due today (and overdue),
 * plus callbacks they set in Sales OS. A dialer follow-up on the same contact wins over the Sales OS callback (the rep
 * may have moved it in the dialer); a callback replaces a new-lead task for the same contact (it has a time).
 */
export async function dayPlan(
  deps: Deps,
  userId: string,
  now = new Date(),
  callbacks: { items: SalesOsCallback[]; at: Date } | null = deps.salesOs?.callbacksFor(userId) ?? null,
  zohoFor: ((email: string) => ZohoCallback[] | null) | null = deps.crm ? (e) => deps.crm!.zohoCallbacksFor(e) : null,
): Promise<DayPlan> {
  const { start, end } = istDay(now);
  const fu = await followUpsToday(deps, userId, now, { v2: true });
  let dialer: FollowUpItem[] = [...fu.items, ...fu.upcoming.filter((i) => i.dueAt < end)];

  const sos = await getSalesOsSettings(deps.db);
  // Same switch as Today: "Add reps' open Sales OS leads to their Today list" off hides Sales OS items here too.
  const on = !!(salesOsLeadsFor(sos, userId) && sos.baseUrl && sos.apiKey);
  const state: DayPlan["salesOs"]["state"] = !on ? "off" : !callbacks ? "waiting" : now.getTime() - callbacks.at.getTime() > SALES_OS_STALE_MS ? "stale" : "ok";

  const extra: SalesOsCallbackItem[] = [];
  const due = on && callbacks ? (await applyMarks(deps, userId, callbacks.items)).filter((c) => c.callbackAt < end) : [];
  if (due.length > 0) {
    const source = await deps.db.leadSource.findUnique({ where: { name: SALES_OS_SOURCE }, select: { id: true } });
    const events = source
      ? await deps.db.leadEvent.findMany({
          where: { sourceId: source.id, externalId: { in: due.map((c) => c.leadId) }, contactId: { not: null } },
          orderBy: { createdAt: "desc" },
          select: { externalId: true, contactId: true },
        })
      : [];
    const contactOf = new Map<string, string>();
    for (const e of events) if (e.externalId && !contactOf.has(e.externalId)) contactOf.set(e.externalId, e.contactId!);
    const contacts = await deps.db.contact.findMany({
      where: { AND: [repContactScope(userId), { id: { in: [...new Set(contactOf.values())] } }] },
      select: { id: true, phoneE164: true, name: true, company: true, nextFollowUpAt: true },
    });
    const byId = new Map(contacts.map((c) => [c.id, c]));
    const replaced = new Set<string>();
    for (const c of due) {
      const cid = contactOf.get(c.leadId) ?? null;
      const contact = cid ? byId.get(cid) : undefined;
      // Filed to someone else in the dialer: not this rep's to show.
      if (cid && !contact) continue;
      if (contact?.nextFollowUpAt) continue;
      if (contact) replaced.add(contact.id);
      extra.push({
        key: `salesos:${c.leadId}`,
        kind: "SALES_OS_CALLBACK",
        leadId: c.leadId,
        contactId: contact?.id ?? null,
        phoneE164: contact?.phoneE164 ?? null,
        name: contact?.name ?? c.leadName,
        company: contact?.company ?? c.company,
        tier: c.tier,
        dueAt: c.callbackAt,
        overdue: c.callbackAt < start,
      });
    }
    dialer = dialer.filter((i) => !(i.kind === "NEW_LEAD" && i.contactId && replaced.has(i.contactId)));
  }

  const zoho = await zohoItems(deps, userId, zohoFor, start, end, dialer, extra);
  const items: DayItem[] = [...dialer, ...extra, ...zoho].sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || a.key.localeCompare(b.key));
  return { date: start, items, salesOs: { state, at: callbacks?.at ?? null } };
}

/**
 * The rep's Zoho callbacks due by the end of today. A dialer follow-up or Sales OS callback on the same number wins (it
 * shows already); another rep's dialer contact is not shown.
 */
async function zohoItems(
  deps: Deps,
  userId: string,
  zohoFor: ((email: string) => ZohoCallback[] | null) | null,
  start: Date,
  end: Date,
  dialer: FollowUpItem[],
  extra: SalesOsCallbackItem[],
): Promise<ZohoCallbackItem[]> {
  if (!zohoFor) return [];
  const user = await deps.db.user.findUnique({ where: { id: userId }, select: { email: true } });
  const due = (user ? (zohoFor(user.email) ?? []) : []).filter((z) => z.dueAt < end);
  if (due.length === 0) return [];
  const phones = [...new Set(due.map((z) => z.phoneE164).filter((p): p is string => !!p))];
  const [mine, anyone] = await Promise.all([
    deps.db.contact.findMany({ where: { AND: [repContactScope(userId), { phoneE164: { in: phones } }] }, select: { id: true, phoneE164: true, name: true, company: true, nextFollowUpAt: true } }),
    deps.db.contact.findMany({ where: { phoneE164: { in: phones } }, select: { phoneE164: true } }),
  ]);
  const byPhone = new Map(mine.map((c) => [c.phoneE164, c]));
  const known = new Set(anyone.map((c) => c.phoneE164));
  const shown = new Set([...dialer, ...extra].map((i) => i.phoneE164).filter(Boolean));
  const out: ZohoCallbackItem[] = [];
  for (const z of due) {
    const c = z.phoneE164 ? byPhone.get(z.phoneE164) : undefined;
    if (z.phoneE164 && (shown.has(z.phoneE164) || c?.nextFollowUpAt)) continue;
    if (z.phoneE164 && !c && known.has(z.phoneE164)) continue; // another rep's dialer contact
    out.push({
      key: `zoho:${z.id}`,
      kind: "ZOHO_CALLBACK",
      zohoCallId: z.id,
      contactId: c?.id ?? null,
      phoneE164: z.phoneE164,
      name: c?.name ?? z.name,
      company: c?.company ?? null,
      dueAt: z.dueAt,
      overdue: z.dueAt < start,
    });
  }
  return out;
}

/** Snooze no further ahead than this. */
const SNOOZE_MAX_MS = 7 * 24 * 3600_000;

export const CallbackMarkBody = z.object({
  action: z.enum(["done", "snooze"]),
  until: z.iso.datetime({ offset: true }).optional(),
});

/**
 * Done / Snooze on the rep's own Sales OS callback. The dialer keeps its own mark (for Sales OS's current callback
 * time; a new Sales OS time shows the callback again), and Sales OS is told too through its callback endpoint (Done
 * clears it, Snooze moves it; no call is logged there). salesOs: whether Sales OS took the change (best effort).
 */
export async function markCallback(
  deps: Deps,
  userId: string,
  leadId: string,
  body: z.infer<typeof CallbackMarkBody>,
  now = new Date(),
  callbacks: { items: SalesOsCallback[] } | null = deps.salesOs?.callbacksFor(userId) ?? null,
): Promise<{ ok: true; salesOs: boolean }> {
  const cb = callbacks?.items.find((c) => c.leadId === leadId);
  if (!cb) throw new HttpError(404, "This callback is no longer in Sales OS");
  let until: Date | null = null;
  if (body.action === "snooze") {
    until = body.until ? new Date(body.until) : null;
    if (!until || until <= now || until.getTime() - now.getTime() > SNOOZE_MAX_MS) throw new HttpError(400, "Snooze needs a time within the next 7 days");
  }
  const data = { callbackAt: cb.callbackAt, action: body.action === "done" ? "DONE" : "SNOOZE", until };
  await deps.db.salesOsCallbackMark.upsert({ where: { userId_leadId: { userId, leadId } }, create: { userId, leadId, ...data }, update: data });
  // As the rep (the callback is on their own Sales OS list). Sales OS then pushes a "callback" event and the next read
  // shows its new time (a snooze) or drops it (done); until then the dialer's mark covers it.
  const user = deps.salesOs ? await deps.db.user.findUnique({ where: { id: userId }, select: { email: true } }) : null;
  const salesOs = user ? await deps.salesOs!.setCallback(user.email, leadId, until, now).catch(() => false) : false;
  return { ok: true, salesOs };
}

/** Callbacks with the rep's marks applied: Done ones dropped, snoozed ones moved (only while Sales OS keeps that time). */
async function applyMarks(deps: Deps, userId: string, items: SalesOsCallback[]): Promise<SalesOsCallback[]> {
  if (items.length === 0) return items;
  const marks = await deps.db.salesOsCallbackMark.findMany({ where: { userId, leadId: { in: items.map((c) => c.leadId) } } });
  const by = new Map(marks.map((m) => [m.leadId, m]));
  return items.flatMap((c) => {
    const m = by.get(c.leadId);
    if (!m || m.callbackAt.getTime() !== c.callbackAt.getTime()) return [c];
    if (m.action === "DONE") return [];
    return m.until ? [{ ...c, callbackAt: m.until }] : [c];
  });
}
