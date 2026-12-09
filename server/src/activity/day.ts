import type { Deps } from "../context.js";
import { istDay, repContactScope } from "./service.js";
import { followUpsToday, type FollowUpItem } from "./followups.js";
import { getSalesOsSettings } from "../adminSettings/salesOs.js";
import { SALES_OS_SOURCE, type SalesOsCallback } from "../salesos/sync.js";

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

export type DayItem = FollowUpItem | SalesOsCallbackItem;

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
): Promise<DayPlan> {
  const { start, end } = istDay(now);
  const fu = await followUpsToday(deps, userId, now, { v2: true });
  let dialer: FollowUpItem[] = [...fu.items, ...fu.upcoming.filter((i) => i.dueAt < end)];

  const sos = await getSalesOsSettings(deps.db);
  // Same switch as Today: "Add reps' open Sales OS leads to their Today list" off hides Sales OS items here too.
  const on = !!(sos.enabled && sos.importLeads && sos.baseUrl && sos.apiKey);
  const state: DayPlan["salesOs"]["state"] = !on ? "off" : !callbacks ? "waiting" : now.getTime() - callbacks.at.getTime() > SALES_OS_STALE_MS ? "stale" : "ok";

  const extra: SalesOsCallbackItem[] = [];
  const due = on && callbacks ? callbacks.items.filter((c) => c.callbackAt < end) : [];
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

  const items: DayItem[] = [...dialer, ...extra].sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || a.key.localeCompare(b.key));
  return { date: start, items, salesOs: { state, at: callbacks?.at ?? null } };
}
