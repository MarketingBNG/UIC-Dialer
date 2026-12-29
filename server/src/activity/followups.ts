import { z } from "zod";
import { emitEvent, followUpData } from "../webhooks/events.js";
import { HttpError, type Deps } from "../context.js";
import { Prisma, type ContactStatus } from "../generated/prisma/client.js";
import { toE164 } from "../phone.js";
import { IST_OFFSET_MS, istDay, repContactScope } from "./service.js";
import { getAiSettings } from "../adminSettings/ai.js";
import { sourcesVisible, staleBriefs } from "../ai/brief.js";
import { headsUpBrief, salesOsResearch } from "../salesos/research.js";
import { getSalesOsSettings, salesOsLeadsFor } from "../adminSettings/salesOs.js";
import { SALES_OS_SOURCE } from "../salesos/sync.js";
import { getPerfSettings } from "../routes/performance.js";
import { getAlertSettings } from "../adminSettings/alerts.js";
import { interestedNotInZoho } from "./ownerCheck.js";
import { addWorkMinutes, inLeadTeams, type LeadHours } from "../leads/leadClock.js";

/** The dashboard calls the phone "online" when its last heartbeat is newer than this. */
export const PHONE_ONLINE_MS = 75 * 60 * 1000;
const TODAY_MAX = 500;
const HOUR_MS = 3600 * 1000;

/** Which new Sales OS leads Today shows, by when the lead was created in Zoho (India time). */
export const LEAD_AGES = ["month", "3months", "all"] as const;
export type LeadAge = (typeof LEAD_AGES)[number];
export const LeadAgeQuery = z.object({ leads: z.enum(LEAD_AGES).optional() });

/** Start of the period: this calendar month, or this and the 2 before (India time); null = no limit. */
export function leadAgeCutoff(age: LeadAge, now = new Date()): Date | null {
  if (age === "all") return null;
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() - (age === "3months" ? 2 : 0), 1) - IST_OFFSET_MS);
}

export const MissedItem = z.object({
  clientId: z.string().min(1).max(120),
  phone: z.string().trim().min(1).max(40),
  occurredAt: z.iso.datetime({ offset: true }),
  callerName: z.string().trim().max(200).nullable().optional(),
});
export type MissedItem = z.infer<typeof MissedItem>;

export const FollowUpPatch = z.object({
  action: z.enum(["done", "dismiss", "snooze"]),
  until: z.iso.datetime({ offset: true }).optional(),
});

export interface FollowUpItem {
  key: string;
  kind: "FOLLOW_UP" | "MISSED_CALL" | "NEW_LEAD";
  contactId: string | null;
  taskId: string | null;
  phoneE164: string;
  name: string | null;
  company: string | null;
  status: ContactStatus | null;
  dueAt: Date;
  overdue: boolean;
  lastNote: string | null;
  /** The contact's source (lead source name, "csv", "manual"), for "New lead · Website". */
  source: string | null;
  /** The contact's Zoho Lead Status and tags (null / [] without a contact). */
  leadStatus: string | null;
  /** Zoho's own Lead Status (read only); the phone notifies the rep when it changes. */
  zohoLeadStatus?: string | null;
  tags: string[];
  /** Short call brief for the phone's heads-up: next call plan goal/opener and Sales OS tier/why/opener (null: none). */
  brief: string | null;
  /**
   * New Sales OS leads (speed-to-lead): Sales OS's call-by time and when it takes the lead away; remindAt: when the
   * phone shows a second "call now" alert if the lead is still not called (Settings > Sales OS). Null otherwise.
   */
  slaDueAt?: Date | null;
  reassignAt?: Date | null;
  remindAt?: Date | null;
  /** The phone holds this lead's alert while the rep is on a call (departments in Settings > Sales OS). */
  holdOnCall?: boolean;
}

/** Sort by due time, then key (stable across refreshes). */
export function sortItems(items: FollowUpItem[]) {
  return items.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** Overdue / today counts over the items list. */
export function countItems(items: FollowUpItem[]) {
  const overdue = items.filter((i) => i.overdue).length;
  return { overdue, today: items.length - overdue };
}

const contactSelect = { id: true, phoneE164: true, name: true, company: true, status: true, nextFollowUpAt: true, source: true, leadStatus: true, zohoLeadStatus: true, tags: true } as const;
type ContactLite = Prisma.ContactGetPayload<{ select: typeof contactSelect }>;
const taskInclude = {
  contact: { select: contactSelect },
  leadEvent: { select: { slaDueAt: true, reassignAt: true, leftOpenAt: true } },
} as const;
type TaskRow = Prisma.FollowUpTaskGetPayload<{ include: typeof taskInclude }>;

/** Newest non-empty note per contact. */
async function lastNotes(db: Deps["db"], contactIds: string[]) {
  if (contactIds.length === 0) return new Map<string, string>();
  const rows = await db.activity.findMany({
    where: { contactId: { in: contactIds }, AND: [{ note: { not: null } }, { note: { not: "" } }] },
    orderBy: [{ contactId: "asc" }, { occurredAt: "desc" }, { id: "desc" }],
    distinct: ["contactId"],
    select: { contactId: true, note: true },
  });
  return new Map(rows.map((r) => [r.contactId, r.note!]));
}

function contactItem(c: ContactLite, start: Date, notes: Map<string, string>): FollowUpItem {
  return {
    key: `contact:${c.id}`,
    kind: "FOLLOW_UP",
    contactId: c.id,
    taskId: null,
    phoneE164: c.phoneE164,
    name: c.name,
    company: c.company,
    status: c.status,
    dueAt: c.nextFollowUpAt!,
    overdue: c.nextFollowUpAt! < start,
    lastNote: notes.get(c.id) ?? null,
    source: c.source,
    leadStatus: c.leadStatus,
    zohoLeadStatus: c.zohoLeadStatus,
    tags: c.tags,
    brief: null,
  };
}

/** A missed call is always waiting on the rep; a new lead is "new" on the day it arrived and overdue after that. */
function taskItem(t: TaskRow, notes: Map<string, string>, start: Date = istDay().start): FollowUpItem {
  return {
    key: `task:${t.id}`,
    kind: t.kind,
    contactId: t.contactId,
    taskId: t.id,
    phoneE164: t.phoneE164,
    name: t.contact?.name ?? t.callerName,
    company: t.contact?.company ?? null,
    status: t.contact?.status ?? null,
    dueAt: t.dueAt,
    overdue: t.kind === "NEW_LEAD" ? t.dueAt < start : true,
    lastNote: (t.contactId && notes.get(t.contactId)) || null,
    source: t.contact?.source ?? null,
    leadStatus: t.contact?.leadStatus ?? null,
    zohoLeadStatus: t.contact?.zohoLeadStatus ?? null,
    tags: t.contact?.tags ?? [],
    brief: null,
    // Times present (null = no reminder at all): a lead with a Sales OS clock, or one no longer open there (called elsewhere).
    ...(t.kind === "NEW_LEAD" && t.leadEvent && (t.leadEvent.slaDueAt || t.leadEvent.reassignAt || t.leadEvent.leftOpenAt)
      ? { slaDueAt: t.leadEvent.slaDueAt, reassignAt: t.leadEvent.reassignAt, remindAt: null }
      : {}),
  };
}

/** The phone's second "call now" alert for a new Sales OS lead: at its call-by time (Settings > Sales OS). */
export function applyLeadReminders(items: FollowUpItem[], on: boolean) {
  for (const i of items) if (i.kind === "NEW_LEAD" && i.slaDueAt !== undefined) i.remindAt = on ? (i.slaDueAt ?? null) : null;
}

/**
 * Every other new lead: the phone's "not called yet" alert once the lead is past the Performance limit (Settings on the
 * Performance page, default 30 m after it arrived). Only recent ones, so an old untouched lead doesn't ring now.
 * With `hours`, only working time counts, so a lead that arrives at night alerts after opening.
 */
export function applyLateLeadReminders(items: FollowUpItem[], limitMin: number, now = new Date(), hours: LeadHours | null = null) {
  for (const i of items) {
    if (i.kind !== "NEW_LEAD" || i.slaDueAt !== undefined || i.remindAt) continue;
    const at = hours ? addWorkMinutes(new Date(i.dueAt), limitMin, hours) : new Date(new Date(i.dueAt).getTime() + limitMin * 60_000);
    if (at.getTime() >= now.getTime() - 15 * 60_000) i.remindAt = at;
  }
}

/**
 * Heads-up briefs per contact: the next call plan (only while plans are on and when the rep may see the calls it was
 * built from, as on the caller card) and the Sales OS research.
 */
async function briefsFor(deps: Deps, userId: string, contacts: { id: string; phoneE164: string }[]) {
  const out = new Map<string, string>();
  if (contacts.length === 0) return out;
  const ids = contacts.map((c) => c.id);
  const [{ briefs, briefsOnOpen }, research, user] = await Promise.all([
    getAiSettings(deps.db, deps.config),
    salesOsResearch(deps.db, ids),
    deps.db.user.findUnique({ where: { id: userId } }),
  ]);
  const plans = briefs && user
    ? await deps.db.contactBrief.findMany({ where: { contactId: { in: ids } }, select: { contactId: true, goal: true, opener: true } })
    : [];
  // Plans made on open can be behind the last call; the notification can't say so, so an outdated plan is left out.
  const stale = briefsOnOpen ? await staleBriefs(deps.db, plans.map((p) => p.contactId)) : new Set<string>();
  const planBy = new Map(plans.filter((p) => !stale.has(p.contactId)).map((p) => [p.contactId, p]));
  // Visibility checks only for contacts with a plan, 10 at a time (Today is fetched often; keep it quick).
  const withPlan = contacts.filter((c) => planBy.has(c.id));
  const visible = new Set<string>();
  for (let i = 0; i < withPlan.length; i += 10) {
    const batch = withPlan.slice(i, i + 10);
    const ok = await Promise.all(batch.map((c) => sourcesVisible(deps.db, user!, c.phoneE164)));
    batch.forEach((c, j) => ok[j] && visible.add(c.id));
  }
  for (const c of contacts) {
    const plan = visible.has(c.id) ? (planBy.get(c.id) ?? null) : null;
    const text = headsUpBrief(plan, research.get(c.id));
    if (text) out.set(c.id, text);
  }
  return out;
}

/**
 * The rep's own follow-ups due by the end of today (IST), missed-call / new-lead tasks, and the next 24 h of contact
 * follow-ups. NEW_LEAD tasks only with `v2` (old apps' Kotlin enum would reject the unknown kind).
 */
export async function followUpsToday(deps: Deps, userId: string, now = new Date(), opts: { v2?: boolean; leads?: LeadAge } = {}) {
  const { start, end } = istDay(now);
  const horizon = new Date(Math.max(end.getTime(), now.getTime() + 24 * HOUR_MS));
  // Settings > Sales OS "Add reps' open Sales OS leads to their Today list" off and nobody picked to get them anyway:
  // Sales OS leads already filed are hidden too (not dismissed: they come back when it is switched on again). With some
  // reps picked, a lead filed to another rep (it owns the number) shows for that rep too.
  const sos = await getSalesOsSettings(deps.db);
  const hideSalesOs = !(sos.enabled && (sos.importLeads || sos.importOnlyFor.length > 0));
  // New Sales OS leads created before the period (the rep's pick, else Settings > Sales OS) wait behind the filter.
  const leadAge = opts.leads ?? sos.todayLeadAge;
  const cutoff = leadAgeCutoff(leadAge, now);
  const taskBase: Prisma.FollowUpTaskWhereInput = {
    userId,
    state: "OPEN",
    dueAt: { lt: end },
    ...(opts.v2 ? {} : { kind: "MISSED_CALL" as const }),
    ...(hideSalesOs ? { NOT: { leadEvent: { is: { source: { is: { name: SALES_OS_SOURCE } } } } } } : {}),
    // Some reps picked and this rep isn't one: only leads filed to them because they own the number stay.
    ...(!hideSalesOs && !salesOsLeadsFor(sos, userId)
      ? { NOT: { leadEvent: { is: { source: { is: { name: SALES_OS_SOURCE } }, status: { not: "EXISTING_OWNER" } } } } }
      : {}),
  };
  // Listed positively (a NOT around the lead's date would also drop leads with no date: NULL in SQL). Older than the
  // period, or (Settings > Sales OS) no longer Untouched in Zoho: Not Reachable / Follow-up leads aren't new leads.
  // A status is known ("" = Sales OS gave none: shown) and isn't Untouched.
  const pipeline: Prisma.LeadEventWhereInput = {
    AND: [{ zohoStatus: { not: null } }, { zohoStatus: { not: "" } }],
    NOT: { zohoStatus: { contains: "untouched", mode: "insensitive" } },
  };
  const salesOsNew = (extra: Prisma.LeadEventWhereInput) =>
    deps.db.followUpTask.findMany({
      where: { ...taskBase, kind: "NEW_LEAD", leadEvent: { is: { source: { is: { name: SALES_OS_SOURCE } }, ...extra } } },
      select: { id: true },
    });
  const [older, notNew] =
    opts.v2 && !hideSalesOs
      ? await Promise.all([
          cutoff ? salesOsNew({ leadCreatedAt: { lt: cutoff } }) : Promise.resolve([]),
          sos.onlyUntouched ? salesOsNew(pipeline) : Promise.resolve([]),
        ])
      : [[], []];
  const olderLeads = older.length;
  const hidden = [...new Set([...older, ...notNew].map((t) => t.id))];
  const [contacts, upcoming, tasks] = await Promise.all([
    deps.db.contact.findMany({
      where: { AND: [repContactScope(userId), { nextFollowUpAt: { lt: end } }] },
      orderBy: [{ nextFollowUpAt: "asc" }, { id: "asc" }],
      take: TODAY_MAX,
      select: contactSelect,
    }),
    deps.db.contact.findMany({
      where: { AND: [repContactScope(userId), { nextFollowUpAt: { gte: end, lt: horizon } }] },
      orderBy: [{ nextFollowUpAt: "asc" }, { id: "asc" }],
      take: TODAY_MAX,
      select: contactSelect,
    }),
    deps.db.followUpTask.findMany({
      where: hidden.length > 0 ? { AND: [taskBase, { id: { notIn: hidden } }] } : taskBase,
      orderBy: [{ dueAt: "asc" }, { id: "asc" }],
      take: TODAY_MAX,
      include: taskInclude,
    }),
  ]);
  const ids = new Set([...contacts, ...upcoming].map((c) => c.id));
  for (const t of tasks) if (t.contactId) ids.add(t.contactId);
  const notes = await lastNotes(deps.db, [...ids]);
  const items = sortItems([...contacts.map((c) => contactItem(c, start, notes)), ...tasks.map((t) => taskItem(t, notes, start))]).slice(0, TODAY_MAX);
  const upcomingItems = sortItems(upcoming.map((c) => contactItem(c, start, notes)));
  const all = [...items, ...upcomingItems].filter((i) => i.contactId);
  const briefs = await briefsFor(deps, userId, [...new Map(all.map((i) => [i.contactId!, { id: i.contactId!, phoneE164: i.phoneE164 }])).values()]);
  for (const i of all) i.brief = briefs.get(i.contactId!) ?? null;
  applyLeadReminders(items, sos.leadReminder);
  const me = await deps.db.user.findUnique({ where: { id: userId }, select: { team: true } });
  const ownClock = inLeadTeams(me?.team, sos.leadTeams);
  applyLateLeadReminders(items, (await getPerfSettings(deps.db)).leadUntouchedMin, now, ownClock ? sos.leadHours : null);
  if (ownClock) for (const i of items) if (i.kind === "NEW_LEAD") i.holdOnCall = true;
  const { ownerCheck } = await getAlertSettings(deps.db, deps.config);
  return {
    items,
    upcoming: upcomingItems,
    /** Customers this rep marked Interested that Zoho doesn't have: the rep is told to add them (Settings > Alerts). */
    notInZoho: ownerCheck.enabled ? await interestedNotInZoho(deps.db, { days: ownerCheck.days, markedBy: userId }, now) : [],
    counts: countItems(items),
    /** The period shown for new Sales OS leads, and how many older open ones it leaves out. */
    leadAge,
    olderLeads,
    /** Open Sales OS leads left off because Zoho no longer has them as Untouched (Not Reachable, Follow-up, …). */
    notNewLeads: notNew.length,
  };
}

/** One missed call from the phone; idempotent on clientId. Returns the task's id and state. */
export async function saveMissed(deps: Deps, userId: string, item: MissedItem): Promise<{ id: string; state: string }> {
  const phoneE164 = toE164(item.phone, deps.config.DEFAULT_PHONE_REGION);
  if (!phoneE164) throw new HttpError(400, "Invalid phone number");
  const prior = await deps.db.followUpTask.findUnique({ where: { clientId: item.clientId } });
  if (prior) return ownTask(prior, userId);

  const occurredAt = new Date(item.occurredAt);
  // A later connected call or a WhatsApp to the number already is the follow-up.
  const [laterCall, laterActivity, contact] = await Promise.all([
    deps.db.call.findFirst({
      where: {
        userId,
        phoneE164,
        startedAt: { gt: occurredAt },
        OR: [{ direction: "OUTGOING" }, { direction: { not: "MISSED" }, durationS: { gt: 0 } }],
      },
      select: { id: true },
    }),
    deps.db.activity.findFirst({
      where: { userId, type: { in: ["CALL", "WHATSAPP"] }, occurredAt: { gt: occurredAt }, contact: { phoneE164 } },
      select: { id: true },
    }),
    // Only a contact the rep may see; another rep's contact stays hidden.
    deps.db.contact.findFirst({ where: { AND: [{ phoneE164 }, repContactScope(userId)] }, select: { id: true } }),
  ]);
  const handled = !!(laterCall || laterActivity);
  try {
    const t = await deps.db.followUpTask.create({
      data: {
        clientId: item.clientId,
        userId,
        contactId: contact?.id ?? null,
        phoneE164,
        callerName: item.callerName || null,
        occurredAt,
        dueAt: occurredAt,
        state: handled ? "DONE" : "OPEN",
        doneAt: handled ? new Date() : null,
      },
    });
    return { id: t.id, state: t.state };
  } catch (e) {
    // A concurrent retry with the same clientId won the insert.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      return ownTask(await deps.db.followUpTask.findUniqueOrThrow({ where: { clientId: item.clientId } }), userId);
    }
    throw e;
  }
}

function ownTask(t: { id: string; userId: string; state: string }, userId: string) {
  if (t.userId !== userId) throw new HttpError(409, "clientId already used");
  return { id: t.id, state: t.state };
}

/** done / dismiss / snooze on the rep's own task; returns it in the today-item shape. */
export async function patchTask(deps: Deps, userId: string, taskId: string, body: z.infer<typeof FollowUpPatch>, now = new Date()) {
  const task = await deps.db.followUpTask.findFirst({ where: { id: taskId, userId } });
  if (!task) throw new HttpError(404, "Follow-up not found");
  let data: Prisma.FollowUpTaskUpdateInput;
  if (task.state !== "OPEN") {
    // A closed task stays closed; a late retry of done/dismiss is a no-op.
    if (body.action === "snooze") throw new HttpError(409, "Follow-up is already closed");
    const same = await deps.db.followUpTask.findUniqueOrThrow({ where: { id: task.id }, include: taskInclude });
    return taskItem(same, await lastNotes(deps.db, same.contactId ? [same.contactId] : []));
  }
  if (body.action === "snooze") {
    if (!body.until) throw new HttpError(400, "until is required to snooze");
    const until = new Date(body.until);
    if (until.getTime() <= now.getTime() - 60_000 || until.getTime() > now.getTime() + 30 * 24 * HOUR_MS) {
      throw new HttpError(400, "until must be between now and 30 days ahead");
    }
    data = { dueAt: until };
  } else {
    data = { state: body.action === "done" ? "DONE" : "DISMISSED", doneAt: now };
  }
  const { count } = await deps.db.followUpTask.updateMany({ where: { id: task.id, state: "OPEN" }, data: data as Prisma.FollowUpTaskUpdateManyMutationInput });
  if (count === 0 && body.action === "snooze") throw new HttpError(409, "Follow-up is already closed");
  if (count === 1 && body.action !== "snooze") void emitEvent(deps.db, "followup.closed", () => followUpData(deps.db, task.id));
  const updated = await deps.db.followUpTask.findUniqueOrThrow({ where: { id: task.id }, include: taskInclude });
  const notes = await lastNotes(deps.db, updated.contactId ? [updated.contactId] : []);
  return taskItem(updated, notes);
}

/** The rep's phone heartbeat: the non-revoked device seen most recently. */
export async function phoneStatus(deps: Deps, userId: string, now = new Date()) {
  const d = await deps.db.device.findFirst({
    where: { userId, revokedAt: null, lastSeenAt: { not: null } },
    orderBy: { lastSeenAt: "desc" },
    select: { lastSeenAt: true, model: true, appVersion: true },
  });
  if (!d?.lastSeenAt) return { lastSeenAt: null, online: false, model: null, appVersion: null };
  return {
    lastSeenAt: d.lastSeenAt,
    online: now.getTime() - d.lastSeenAt.getTime() < PHONE_ONLINE_MS,
    model: d.model,
    appVersion: d.appVersion,
  };
}
