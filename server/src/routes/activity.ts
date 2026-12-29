import type { FastifyInstance, FastifyRequest } from "fastify";
import { contactData, emitEvent } from "../webhooks/events.js";

/** Fields an app sees on a contact: contact.updated is only sent when one of them really changed. */
const WATCHED = ["name", "company", "city", "status", "nextFollowUpAt", "ownerId", "leadStatus", "tags"] as const;
function contactChanged(before: Partial<Record<(typeof WATCHED)[number], unknown>>, after: Partial<Record<(typeof WATCHED)[number], unknown>>) {
  const v = (x: unknown) => (x instanceof Date ? x.toISOString() : JSON.stringify(x ?? null));
  return WATCHED.some((k) => k in before && v(before[k]) !== v(after[k]));
}
import { salesOsResearch } from "../salesos/research.js";
import { handledBy, setOwnerActor } from "../activity/handled.js";
import { crmRecordUrl } from "../crm/sync.js";
import { z } from "zod";
import { callScope, requireDevice, requireSession } from "../auth/guards.js";
import { HttpError, currentUser, type Deps } from "../context.js";
import type { Prisma, User } from "../generated/prisma/client.js";
import { toE164 } from "../phone.js";
import { isDnc } from "../activity/dnc.js";
import {
  ActivityBody,
  activityDto,
  addActivity,
  changeOutcome,
  contactDtoOf,
  contactDtos,
  contactInclude,
  contactScope,
  existingActivity,
  istDay,
  listableScope,
  outcomeDefSelect,
  repContactScope,
  repUserScope,
  resolveActivity,
  upsertContact,
} from "../activity/service.js";
import { CONTACT_FILTERS, ContactFilter, STATUSES, dashContactWhere, filterWhere, listOrder, searchWhere } from "../activity/contacts.js";
import { Mapping, autoMapping, mapRows, parseCsv, previewImport, runImport } from "../activity/csv.js";
import { assignLead } from "../leads/assign.js";
import { addItems, listEditScope } from "../lists/service.js";
import { audit } from "../audit.js";
import { LeadFields, getLeadSettings, leadUpdate } from "../leads/tags.js";
import { getAiSettings } from "../ai/settings.js";
import { getCrmSettings } from "../adminSettings/crm.js";
import { briefDueOnOpen, briefView, staleBriefs } from "../ai/brief.js";
import { briefJobOpen, queueBrief } from "../jobs/queue.js";

/** A plan refreshed less than this long ago is not rebuilt on demand. */
const BRIEF_REFRESH_MS = 5 * 60_000;

const TIMELINE_MAX = 200;
/** Caller card: how long by-phone waits for Zoho on a number UIC has never seen (the phone allows 3 s in all). */
const ZOHO_CALLER_WAIT_MS = 1_500;

const idParam = (req: FastifyRequest) => z.uuid().parse((req.params as { id: string }).id);

const DeviceListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  filter: z.enum(CONTACT_FILTERS).optional(),
});
const DashListQuery = DeviceListQuery.extend(ContactFilter.omit({ q: true }).shape);
const NameFields = {
  name: z.string().trim().max(200).nullable().optional(),
  company: z.string().trim().max(200).nullable().optional(),
  city: z.string().trim().max(200).nullable().optional(),
};
const DevicePatch = z.object({ ...NameFields, ...LeadFields });
const DashPatch = z.object({
  ...NameFields,
  ...LeadFields,
  status: z.enum(STATUSES).optional(),
  nextFollowUpAt: z.iso.datetime({ offset: true }).nullable().optional(),
  ownerId: z.uuid().optional(),
});
const OutcomeChange = z.object({
  outcomeId: z.uuid(),
  followUpAt: z.iso.datetime({ offset: true }).transform((v) => new Date(v)).optional(),
});
const NoteBody = z.object({
  note: z.string().trim().min(1).max(2000),
  followUpAt: z.iso.datetime({ offset: true }).optional(),
});
const RangeQuery = z.object({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});
const NewContact = z.object({
  phone: z.string().trim().min(1).max(40),
  name: z.string().trim().max(200).optional(),
  company: z.string().trim().max(200).optional(),
  city: z.string().trim().max(200).optional(),
  note: z.string().trim().max(2000).optional(),
  assignTo: z.union([z.uuid(), z.literal("auto")]).nullable().optional(),
});
const CSV_LIMIT = 10 * 1024 * 1024;
const PreviewBody = z.object({ csv: z.string().max(CSV_LIMIT), mapping: Mapping.optional(), hasHeader: z.boolean().optional() });
const ImportBody = z.object({
  csv: z.string().max(CSV_LIMIT),
  mapping: Mapping,
  // Optional override; by default a first row naming a phone column is the header.
  hasHeader: z.boolean().optional(),
  ownerId: z.uuid().nullable().optional(),
  listId: z.uuid().optional(),
});

/** Blank strings clear a field; undefined leaves it. */
const blankToNull = (v: string | null | undefined) => (v === undefined ? undefined : v || null);

/** A MANAGER (Head or not) may only pick people in their department, or themselves. */
export async function checkAssignable(deps: Deps, by: User, userId: string) {
  const u = await deps.db.user.findUnique({ where: { id: userId } });
  if (!u || !u.active) throw new HttpError(400, "Unknown or inactive user");
  if (by.role === "MANAGER" && u.id !== by.id) {
    if (!by.team || u.team !== by.team) throw new HttpError(403, "User must be in your department");
  }
  return u;
}

/** Activity tracker: phone dialer API (Bearer) and dashboard API (session). See docs/dialer-plan.md. */
export async function activityRoutes(app: FastifyInstance, deps: Deps) {
  const device = { preHandler: requireDevice(deps) };
  const anyone = { preHandler: requireSession(deps) };
  const managers = { preHandler: requireSession(deps, ["ADMIN", "MANAGER"]) };
  const region = deps.config.DEFAULT_PHONE_REGION;

  const findContact = async (where: Prisma.ContactWhereInput) => {
    const c = await deps.db.contact.findFirst({ where, include: contactInclude });
    if (!c) throw new HttpError(404, "Contact not found");
    return c;
  };

  /**
   * Caller card basics for a number outside this rep's customers: another rep's contact (name, company, owner,
   * lead status, last outcome), else the last UIC call on it (who called, when). Plus do-not-call. Null = unknown.
   */
  const otherCaller = async (phoneE164: string) => {
    const [c, dnc] = await Promise.all([
      deps.db.contact.findFirst({
        where: { phoneE164 },
        orderBy: { updatedAt: "desc" },
        select: {
          name: true, company: true, leadStatus: true, owner: { select: { name: true } },
          activities: { where: { outcomeId: { not: null } }, orderBy: { occurredAt: "desc" }, take: 1, select: { occurredAt: true, ...outcomeDefSelect } },
        },
      }),
      isDnc(deps.db, phoneE164),
    ]);
    const last = c ? null : await deps.db.call.findFirst({
      where: { phoneE164 },
      orderBy: { startedAt: "desc" },
      select: { startedAt: true, user: { select: { name: true } } },
    });
    if (!c && !last && !dnc) return null;
    const a = c?.activities[0];
    return {
      name: c?.name ?? null,
      company: c?.company ?? null,
      ownerName: c?.owner?.name ?? null,
      leadStatus: c?.leadStatus ?? null,
      lastOutcome: a?.outcomeDef?.label ?? null,
      lastOutcomeAt: a?.occurredAt.toISOString() ?? null,
      lastCalledBy: last?.user.name ?? null,
      lastCalledAt: last?.startedAt.toISOString() ?? null,
      dnc: !!dnc,
    };
  };

  /**
   * A number nobody at UIC knows yet: who it is in Zoho (Contact, else Lead), in the same shape, if Zoho answers
   * within ZOHO_CALLER_WAIT_MS (the phone gives the whole lookup 3 s while it rings).
   */
  const zohoCaller = async (phoneE164: string) => {
    const crm = deps.crm;
    if (!crm) return null;
    let timer: NodeJS.Timeout | undefined;
    const z = await Promise.race([
      crm.whoIs(phoneE164).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ZOHO_CALLER_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (!z || (!z.name && !z.company)) return null;
    return {
      ...z,
      lastOutcome: null, lastOutcomeAt: null, lastCalledBy: null, lastCalledAt: null, dnc: false,
      // Older apps ignore it; the card still reads "Owner: <Zoho owner>".
      source: "zoho" as const,
    };
  };

  // ---- Next call plan (AI hints) ----

  /**
   * The plan, whether one is on its way, and the latest coaching on the number. `open`: someone opened the contact;
   * with plans made on open, a missing or outdated plan is queued now (and reported as pending).
   */
  const briefFor = async (user: User, contact: { id: string; phoneE164: string }, open = false) => {
    const { briefs, briefsOnOpen } = await getAiSettings(deps.db, deps.config);
    let pending = briefs && (await briefJobOpen(deps.db, contact.phoneE164));
    if (open && briefs && briefsOnOpen && !pending) {
      const callId = await briefDueOnOpen(deps.db, user, contact);
      if (callId) pending = await queueBrief(deps.db, callId, 10);
    }
    return briefView(deps.db, user, contact, { enabled: briefs, pending });
  };

  /** On-demand rebuild (live priority). At most once per contact per 5 minutes unless there was a newer call; an open job counts as pending. */
  const refreshBrief = async (contact: { id: string; phoneE164: string }) => {
    const { briefs } = await getAiSettings(deps.db, deps.config);
    if (!briefs) throw new HttpError(404, "Next call plans are off");
    const last = await deps.db.call.findFirst({
      where: { phoneE164: contact.phoneE164, transcript: { summary: { not: null } } },
      orderBy: { startedAt: "desc" },
      select: { id: true },
    });
    if (!last) throw new HttpError(409, "No summarized calls yet");
    if (await briefJobOpen(deps.db, contact.phoneE164)) return { pending: true };
    const row = await deps.db.contactBrief.findUnique({ where: { contactId: contact.id }, select: { updatedAt: true } });
    // A call since the plan: rebuild now, also within the 5 minutes ("updated just now" would be wrong).
    const recent = row && Date.now() - row.updatedAt.getTime() < BRIEF_REFRESH_MS;
    if (recent && !(await staleBriefs(deps.db, [contact.id])).has(contact.id)) return { pending: false };
    return { pending: await queueBrief(deps.db, last.id, 10) };
  };

  app.get("/api/contacts/:id/brief", anyone, async (req) => {
    const user = currentUser(req);
    const c = await findContact({ AND: [{ id: idParam(req) }, contactScope(user)] });
    return briefFor(user, c, true);
  });

  app.get("/v1/contacts/:id/brief", device, async (req) => {
    const user = currentUser(req);
    const c = await findContact({ AND: [{ id: idParam(req) }, repContactScope(user.id)] });
    return briefFor(user, c, true);
  });

  app.post("/api/contacts/:id/brief/refresh", anyone, async (req) => {
    const c = await findContact({ AND: [{ id: idParam(req) }, contactScope(currentUser(req))] });
    return refreshBrief(c);
  });

  app.post("/v1/contacts/:id/brief/refresh", device, async (req) => {
    const c = await findContact({ AND: [{ id: idParam(req) }, repContactScope(currentUser(req).id)] });
    return refreshBrief(c);
  });

  // ---- Phone app ----

  /** Stores one activity from the phone (idempotent by clientId). Throws HttpError for a bad item. */
  const saveFromPhone = async (
    userId: string,
    body: z.infer<typeof ActivityBody>,
    via = body.via,
    scope: Prisma.ContactWhereInput = repContactScope(userId),
  ) => {
    const phoneE164 = toE164(body.phone, region);
    if (!phoneE164) throw new HttpError(400, "Invalid phone number");
    // Outcome / rule validation before the contact is touched (a bad item creates nothing).
    const resolved = await resolveActivity(deps.db, {
      clientId: body.clientId,
      type: body.type,
      outcome: body.outcome,
      outcomeId: body.outcomeId,
      note: body.note,
      followUpAt: body.followUpAt ? new Date(body.followUpAt) : undefined,
      durationS: body.durationS,
      occurredAt: new Date(body.occurredAt),
      via: body.type === "CALL" ? via : undefined,
      callListItemId: body.callListItemId,
      channel: body.channel,
      templateId: body.templateId,
      callId: "callId" in body ? (body.callId as string | undefined) : undefined,
    });
    // Retry of an already stored activity: return it without touching the contact (409 if not this rep's).
    const prior = await existingActivity(deps, body.clientId, userId);
    if (prior) return prior;
    // Lead Status / Tags from the after-call sheet; checked before anything is stored.
    const existing = await deps.db.contact.findUnique({ where: { phoneE164 }, select: { id: true, ownerId: true, leadStatus: true, tags: true } });
    const cur: { leadStatus: string | null; tags: string[] } = existing ?? { leadStatus: null, tags: [] };
    // Someone else's contact (owned by another rep, and not one this user works with): the call is logged, because
    // it happened, but the name, company, lead status and tags stay as their owner left them. Any rep could
    // otherwise rewrite any lead just by posting an outcome on its number.
    const foreign =
      !!existing && existing.ownerId !== null && existing.ownerId !== userId &&
      !(await deps.db.contact.findFirst({ where: { AND: [{ id: existing.id }, scope] }, select: { id: true } }));
    const lead = foreign ? {} : await leadUpdate(deps.db, cur, body, new Date(), userId).catch(async (e: unknown) => {
      // Queued offline, an admin may have removed a tag since: keep the outcome, drop only those tags.
      if (!(e instanceof HttpError) || e.statusCode !== 400 || !body.tags) throw e;
      const allowed = new Set((await getLeadSettings(deps.db)).allowedTags);
      return leadUpdate(deps.db, cur, { ...body, tags: body.tags.filter((t) => allowed.has(t) || cur.tags.includes(t)) }, new Date(), userId);
    });
    const contact = await upsertContact(deps, phoneE164, userId, foreign ? undefined : body.name, foreign ? undefined : body.company);
    const activity = await addActivity(deps, userId, contact.id, resolved, lead);
    return activity;
  };

  app.post("/v1/activities", device, async (req) => {
    const activity = await saveFromPhone(currentUser(req).id, ActivityBody.parse(req.body));
    const fresh = await deps.db.contact.findUniqueOrThrow({ where: { id: activity.contactId }, include: contactInclude });
    const { callId: _callId, ...dto } = activityDto(activity);
    return { activity: dto, contact: await contactDtoOf(deps.db, fresh) };
  });

  /**
   * Up to 50 queued activities in one request (after an outage the phone may hold many). Stored in the order
   * sent, so a contact ends in the state of its newest outcome. Each item succeeds or fails on its own; an item
   * that fails validation is reported with its status and does not stop the rest.
   */
  app.post("/v1/activities/batch", device, async (req) => {
    const raw = z.object({ items: z.array(z.unknown()).min(1).max(50) }).parse(req.body).items;
    const userId = currentUser(req).id;
    const results = [];
    for (const item of raw) {
      const parsed = ActivityBody.safeParse(item);
      const clientId = typeof (item as { clientId?: unknown })?.clientId === "string" ? (item as { clientId: string }).clientId : null;
      if (!parsed.success) {
        results.push({ clientId, ok: false, status: 400, error: parsed.error.issues[0]?.message ?? "Invalid activity" });
        continue;
      }
      try {
        await saveFromPhone(userId, parsed.data);
        results.push({ clientId, ok: true });
      } catch (e) {
        if (!(e instanceof HttpError) || e.statusCode >= 500) throw e; // server trouble: the phone retries the batch
        results.push({ clientId, ok: false, status: e.statusCode, error: e.message, ...(e.code ? { code: e.code } : {}) });
      }
    }
    return { results };
  });

  // ---- Dashboard / desktop dialer ----

  /** Call outcome or message log from the desktop (same rules and idempotency as the phone's). */
  app.post("/api/activities", anyone, async (req) => {
    const userId = currentUser(req).id;
    const body = ActivityBody.extend({ callId: z.uuid().optional() }).parse(req.body);
    // "Change outcome" on a call page: only a call this viewer can see.
    if (body.callId && !(await deps.db.call.findFirst({ where: { AND: [{ id: body.callId }, callScope(currentUser(req))] }, select: { id: true } }))) {
      throw new HttpError(404, "Call not found");
    }
    // The dashboard registered this click-to-call as a dial intent: it was dialled from the laptop.
    const intent = await deps.db.dialIntent.findFirst({ where: { clientId: body.clientId, userId }, select: { id: true } });
    const activity = await saveFromPhone(userId, body, intent ? "LAPTOP" : body.via, contactScope(currentUser(req)));
    const fresh = await deps.db.contact.findUniqueOrThrow({ where: { id: activity.contactId }, include: contactInclude });
    const { callId: _callId, ...dto } = activityDto(activity);
    return { activity: dto, contact: await contactDtoOf(deps.db, fresh) };
  });

  /** Wrong outcome picked: the phone changes its own outcome (by the clientId it made). */
  app.patch("/v1/activities/:clientId/outcome", device, async (req) => {
    const { clientId } = z.object({ clientId: z.string().min(1).max(100) }).parse(req.params);
    const activity = await changeOutcome(deps, { clientId, userId: currentUser(req).id }, OutcomeChange.parse(req.body));
    if (!activity) throw new HttpError(404, "Outcome not found");
    const fresh = await deps.db.contact.findUniqueOrThrow({ where: { id: activity.contactId }, include: contactInclude });
    const { callId: _callId, ...dto } = activityDto(activity);
    return { activity: dto, contact: await contactDtoOf(deps.db, fresh) };
  });

  /** Wrong outcome picked: the rep changes their own; a manager or admin, one on a contact they can see. */
  app.patch("/api/activities/:id/outcome", anyone, async (req) => {
    const user = currentUser(req);
    // An admin sees every contact (an empty scope); a manager, their own outcomes and their team's contacts.
    const scope = contactScope(user);
    const where: Prisma.ActivityWhereInput =
      user.role === "AGENT" ? { id: idParam(req), userId: user.id }
      : Object.keys(scope).length === 0 ? { id: idParam(req) }
      : { id: idParam(req), OR: [{ userId: user.id }, { contact: scope }] };
    const activity = await changeOutcome(deps, where, OutcomeChange.parse(req.body));
    if (!activity) throw new HttpError(404, "Outcome not found");
    const fresh = await deps.db.contact.findUniqueOrThrow({ where: { id: activity.contactId }, include: contactInclude });
    return { activity: activityDto(activity), contact: await contactDtoOf(deps.db, fresh) };
  });

  app.get("/v1/contacts", device, async (req) => {
    const q = DeviceListQuery.parse(req.query);
    const userId = currentUser(req).id;
    const rows = await deps.db.contact.findMany({
      where: { AND: [repContactScope(userId), searchWhere(q.q), await filterWhere(deps.db, q.filter, userId)] },
      orderBy: listOrder,
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      include: contactInclude,
    });
    const more = rows.length > q.limit;
    const items = more ? rows.slice(0, q.limit) : rows;
    return { items: await contactDtos(deps.db, items), nextCursor: more ? items.at(-1)!.id : null };
  });

  app.get("/v1/contacts/followups", device, async (req) => {
    const { end } = istDay();
    const rows = await deps.db.contact.findMany({
      where: { AND: [repContactScope(currentUser(req).id), { nextFollowUpAt: { lt: end } }] },
      orderBy: [{ nextFollowUpAt: "asc" }, { id: "asc" }],
      take: 500,
      include: contactInclude,
    });
    return { items: await contactDtos(deps.db, rows) };
  });

  app.get("/v1/contacts/by-phone", device, async (req) => {
    const { phone } = z.object({ phone: z.string().trim().min(1).max(40) }).parse(req.query);
    const phoneE164 = toE164(phone, region);
    if (!phoneE164) throw new HttpError(400, "Invalid phone number");
    const contact = await deps.db.contact.findFirst({
      where: { AND: [{ phoneE164 }, repContactScope(currentUser(req).id)] },
      include: contactInclude,
    });
    if (!contact) {
      // Not this rep's customer: the basics anyone at UIC may see (who it is, whose it is, where it stands),
      // never notes, recordings or AI. `other` is new; older apps ignore it and show "New number" as before.
      // Not at UIC at all: who it is in Zoho, so a Zoho lead never rings as "New number".
      const other = (await otherCaller(phoneE164)) ?? (await zohoCaller(phoneE164));
      return { contact: null, activities: [], lastSummary: null, brief: null, lastCoaching: null, salesOs: null, other };
    }
    const activities = await deps.db.activity.findMany({
      where: { contactId: contact.id },
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
      take: 20,
      include: outcomeDefSelect,
    });
    // For the caller card: what was said last time on this number (calls this rep may see).
    const last = await deps.db.call.findFirst({
      where: { AND: [callScope(currentUser(req)), { phoneE164, transcript: { summary: { not: null } } }] },
      orderBy: { startedAt: "desc" },
      select: { startedAt: true, transcript: { select: { summary: true } } },
    });
    // AI on click: the newest call with talk on it and no summary yet (newer than the last summary), for the contact
    // screen's "Summarise last call". Older apps ignore it.
    const aiSet = await getAiSettings(deps.db, deps.config);
    const unsummarized = !(aiSet.onDemand && aiSet.summarize) ? null : await deps.db.call.findFirst({
      where: {
        AND: [
          callScope(currentUser(req)),
          { phoneE164, transcript: { summary: null, tag: null } },
          ...(last ? [{ startedAt: { gt: last.startedAt } }] : []),
        ],
      },
      orderBy: { startedAt: "desc" },
      select: { id: true, startedAt: true },
    });
    // The caller card shows the next call plan and the last coaching too, in this one request.
    const view = await briefFor(currentUser(req), contact);
    return {
      contact: await contactDtoOf(deps.db, contact),
      activities: activities.map(activityDto),
      lastSummary: last?.transcript?.summary ?? null,
      summarizeCall: unsummarized ? { id: unsummarized.id, startedAt: unsummarized.startedAt } : null,
      // No plan while plans are switched off (the phone has no "enabled" flag here). With plans made on open, an
      // outdated one is left out too: the ringing card can't say so. The contact screen asks for the plan itself.
      brief: view.enabled && !(aiSet.briefsOnOpen && view.brief?.stale) ? view.brief : null,
      lastCoaching: view.lastCoaching,
      // Sales OS research filed with the lead (the caller card keeps it after later calls replace the newest note).
      salesOs: (await salesOsResearch(deps.db, [contact.id])).get(contact.id) ?? null,
    };
  });

  app.patch("/v1/contacts/:id", device, async (req) => {
    const id = idParam(req);
    const body = DevicePatch.parse(req.body);
    const cur = await findContact({ AND: [{ id }, repContactScope(currentUser(req).id)] });
    const lead = await leadUpdate(deps.db, cur, body, new Date(), currentUser(req).id);
    const c = await deps.db.contact.update({
      where: { id },
      data: { name: blankToNull(body.name), company: blankToNull(body.company), city: blankToNull(body.city), ...lead },
      include: contactInclude,
    });
    if (contactChanged(cur, c)) void emitEvent(deps.db, "contact.updated", () => contactData(deps.db, c.id));
    return contactDtoOf(deps.db, c);
  });

  // ---- Dashboard ----

  /** How many customers each person owns (the Calls page lists only owners with customers). */
  app.get("/api/contacts/owners", managers, async (req) => {
    // A department manager sees their own department only (the same rule as the calls list).
    const rows = await deps.db.contact.groupBy({ by: ["ownerId"], where: { ownerId: { not: null }, owner: repUserScope(currentUser(req)) }, _count: true });
    return rows.map((r) => ({ ownerId: r.ownerId, customers: r._count }));
  });

  app.get("/api/contacts", anyone, async (req) => {
    const q = DashListQuery.parse(req.query);
    const rows = await deps.db.contact.findMany({
      where: await dashContactWhere(deps.db, currentUser(req), { ...q, q: q.q }),
      orderBy: listOrder,
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      include: { ...contactInclude, _count: { select: { activities: true } } },
    });
    const more = rows.length > q.limit;
    const items = more ? rows.slice(0, q.limit) : rows;
    const dtos = await contactDtos(deps.db, items);
    return {
      items: dtos.map((d, i) => ({ ...d, activityCount: items[i]!._count.activities })),
      nextCursor: more ? items.at(-1)!.id : null,
    };
  });

  /**
   * Manual new lead (§9.4). AGENTs always assign themselves; managers pick "auto" (round-robin), a user, or nobody.
   * An existing contact the caller can see is updated; one they can't see is 409 EXISTS.
   */
  app.post("/api/contacts", anyone, async (req, reply) => {
    const user = currentUser(req);
    const body = NewContact.parse(req.body);
    const phoneE164 = toE164(body.phone, region);
    if (!phoneE164) throw new HttpError(400, "Invalid phone number");
    const existing = await deps.db.contact.findUnique({ where: { phoneE164 }, select: { id: true, name: true, company: true, city: true } });
    if (existing) {
      const visible = await deps.db.contact.findFirst({ where: { AND: [{ id: existing.id }, contactScope(user)] }, select: { id: true } });
      if (!visible) throw new HttpError(409, "This number is already a contact of another rep", "EXISTS", { contactId: existing.id });
      const c = await deps.db.contact.update({
        where: { id: existing.id },
        data: {
          ...(body.name ? { name: body.name } : {}),
          ...(body.company ? { company: body.company } : {}),
          ...(body.city ? { city: body.city } : {}),
        },
        include: contactInclude,
      });
      if (contactChanged(existing, c)) void emitEvent(deps.db, "contact.updated", () => contactData(deps.db, c.id));
      return { contact: await contactDtoOf(deps.db, c), leadId: null, assignedTo: null };
    }
    let assignTo: string | null | "auto";
    if (user.role === "AGENT") assignTo = user.id;
    else assignTo = body.assignTo === undefined ? user.id : body.assignTo;
    // A manager's "auto" stays in their department (they can't pick anyone outside it by hand either);
    // a manager with no department can only assign themselves.
    if (assignTo === "auto" && user.role === "MANAGER" && !user.team) assignTo = user.id;
    if (assignTo && assignTo !== "auto") await checkAssignable(deps, user, assignTo);
    const fields = { phoneE164, name: body.name, company: body.company, city: body.city, note: body.note };
    if (assignTo === null) {
      const c = await deps.db.contact.create({
        data: { phoneE164, name: body.name || null, company: body.company || null, city: body.city || null, source: "manual" },
        include: contactInclude,
      });
      return reply.code(201).send({ contact: await contactDtoOf(deps.db, c), leadId: null, assignedTo: null });
    }
    const r = await assignLead(deps, null, fields, { manual: true, by: user.id, ...body }, assignTo === "auto" ? undefined : assignTo, assignTo === "auto" && user.role === "MANAGER" ? (user.team ?? undefined) : undefined);
    const c = await deps.db.contact.findUniqueOrThrow({ where: { id: r.contactId! }, include: contactInclude });
    const assignedTo = r.assignedTo ? await deps.db.user.findUnique({ where: { id: r.assignedTo.id }, select: { id: true, name: true, email: true } }) : null;
    return reply.code(201).send({ contact: await contactDtoOf(deps.db, c), leadId: r.leadId, assignedTo });
  });

  // CSV import (managers): preview, then import. 10 MB bodies, 20 000 rows.
  const csvOpts = { ...managers, bodyLimit: CSV_LIMIT + 64 * 1024 };

  app.post("/api/contacts/import/preview", csvOpts, async (req) => {
    const user = currentUser(req);
    const body = PreviewBody.parse(req.body);
    const rows = parseCsv(body.csv);
    const auto = autoMapping(rows);
    const mapping = body.mapping ?? auto.mapping;
    const hasHeader = body.hasHeader ?? auto.hasHeader;
    const mapped = mapRows(rows, mapping, hasHeader, region);
    const width = Math.max(0, ...rows.slice(0, 50).map((r) => r.length));
    const columns = hasHeader ? (rows[0] ?? []) : Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
    return { columns, hasHeader, mapping, ...(await previewImport(deps.db, mapped, listableScope(user))) };
  });

  app.post("/api/contacts/import", csvOpts, async (req) => {
    const user = currentUser(req);
    const body = ImportBody.parse(req.body);
    if (body.ownerId) await checkAssignable(deps, user, body.ownerId);
    if (body.listId && !(await deps.db.callList.findFirst({ where: { AND: [{ id: body.listId }, listEditScope(user)] }, select: { id: true } }))) {
      throw new HttpError(404, "Call list not found");
    }
    const rows = parseCsv(body.csv);
    const hasHeader = body.hasHeader ?? autoMapping(rows).hasHeader;
    const mapped = mapRows(rows, body.mapping, hasHeader, region);
    const r = await runImport(deps.db, mapped, body.ownerId ?? null, listableScope(user));
    let dncSkippedFromList = 0;
    if (body.listId) {
      const added = await addItems(deps.db, body.listId, r.contactIds);
      dncSkippedFromList = added.excludedDnc;
    }
    await audit(deps, req, "CONTACT_IMPORT", {
      created: r.created,
      updated: r.updated,
      skipped: r.skipped,
      ownedElsewhere: r.ownedElsewhere,
      ownerId: body.ownerId ?? null,
      listId: body.listId ?? null,
    });
    return { created: r.created, updated: r.updated, skipped: r.skipped, ownedElsewhere: r.ownedElsewhere, dncSkippedFromList, contactIds: r.contactIds };
  });

  app.get("/api/contacts/:id", anyone, async (req) => {
    const user = currentUser(req);
    const contact = await findContact({ AND: [{ id: idParam(req) }, contactScope(user)] });
    const activities = await deps.db.activity.findMany({
      where: { contactId: contact.id },
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
      take: TIMELINE_MAX,
      include: { user: { select: { id: true, name: true, email: true } }, ...outcomeDefSelect },
    });
    const linkedIds = activities.flatMap((a) => (a.callId ? [a.callId] : []));
    // Calls on this number plus calls linked to these activities, limited to what the viewer may see.
    const calls = await deps.db.call.findMany({
      where: { AND: [callScope(user), { OR: [{ phoneE164: contact.phoneE164 }, { id: { in: linkedIds } }] }] },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      take: TIMELINE_MAX + linkedIds.length,
      select: {
        id: true,
        direction: true,
        startedAt: true,
        durationS: true,
        status: true,
        filePath: true,
        audioDeletedAt: true,
        via: true,
        user: { select: { id: true, name: true, email: true } },
        transcript: { select: { summary: true } },
      },
    });
    const callFields = (c: (typeof calls)[number]) => ({
      id: c.id,
      status: c.status,
      summary: c.transcript?.summary ?? null,
      hasAudio: !!c.filePath && !c.audioDeletedAt,
    });
    const byId = new Map(calls.map((c) => [c.id, c]));
    const linked = new Set(linkedIds);
    const items = [
      ...activities.map((a) => {
        const call = a.callId ? byId.get(a.callId) : undefined;
        return { kind: "activity" as const, ...activityDto(a), user: a.user, call: call ? callFields(call) : null, at: a.occurredAt };
      }),
      ...calls
        .filter((c) => !linked.has(c.id))
        .map((c) => {
          const { id, status, summary, hasAudio } = callFields(c);
          return { kind: "call" as const, id, direction: c.direction, via: c.via, startedAt: c.startedAt, durationS: c.durationS, status, user: c.user, hasAudio, summary, at: c.startedAt };
        }),
    ];
    items.sort((a, b) => b.at.getTime() - a.at.getTime());
    return {
      contact: await contactDtoOf(deps.db, contact),
      timeline: items.slice(0, TIMELINE_MAX).map(({ at: _at, ...rest }) => rest),
      // Sales OS research filed with the lead (the desktop shows it in full).
      salesOs: (await salesOsResearch(deps.db, [contact.id])).get(contact.id) ?? null,
    };
  });

  /** "Who handled this customer?" on the contact page. */
  app.get("/api/contacts/:id/handled", anyone, async (req) => {
    const contact = await findContact({ AND: [{ id: idParam(req) }, contactScope(currentUser(req))] });
    return { ...(await handledBy(deps.db, contact)), zohoOn: !!deps.crm };
  });

  /** "Check Zoho now": looks the number up in Zoho (read only there) and keeps what it found on the contact. */
  app.post("/api/contacts/:id/zoho-check", { ...anyone, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const contact = await findContact({ AND: [{ id: idParam(req) }, contactScope(currentUser(req))] });
    if (!deps.crm) throw new HttpError(409, "Zoho isn't connected");
    const found = await deps.crm.findNow(contact.phoneE164).catch(() => {
      throw new HttpError(502, "Zoho didn't answer. Try again in a minute.");
    });
    // Zoho's Lead Status is only shown (and kept fresh) while Settings > Zoho CRM has it on; not in Zoho: none.
    const status = !found ? { zohoLeadStatus: null } : found.leadStatus && (await getCrmSettings(deps.db, deps.config)).pullZohoLeadStatus ? { zohoLeadStatus: found.leadStatus } : {};
    await deps.db.contact.update({ where: { id: contact.id }, data: { zohoFoundAt: found ? new Date() : null, ...status } });
    return {
      found: found && {
        module: found.module, name: found.name, company: found.company, owner: found.ownerName, leadStatus: found.leadStatus,
        url: crmRecordUrl(deps.config.ZOHO_CRM_WEB_URL, found.module, found.id),
      },
    };
  });

  /** Sales OS research for one contact the viewer may see (desktop caller card and call bar); null when none. */
  app.get("/api/contacts/:id/sales-os", anyone, async (req) => {
    const contact = await findContact({ AND: [{ id: idParam(req) }, contactScope(currentUser(req))] });
    return { salesOs: (await salesOsResearch(deps.db, [contact.id])).get(contact.id) ?? null };
  });

  app.patch("/api/contacts/:id", anyone, async (req) => {
    const user = currentUser(req);
    const id = idParam(req);
    const body = DashPatch.parse(req.body);
    const cur = await findContact({ AND: [{ id }, contactScope(user)] });
    if (body.ownerId !== undefined) {
      if (user.role === "AGENT") throw new HttpError(403, "Only managers can change the owner");
      await checkAssignable(deps, user, body.ownerId);
    }
    const lead = await leadUpdate(deps.db, cur, body, new Date(), currentUser(req).id);
    const write = (db: Prisma.TransactionClient) =>
      db.contact.update({
        where: { id },
        data: {
          name: blankToNull(body.name),
          company: blankToNull(body.company),
          city: blankToNull(body.city),
          status: body.status,
          nextFollowUpAt: body.nextFollowUpAt === undefined ? undefined : body.nextFollowUpAt && new Date(body.nextFollowUpAt),
          ownerId: body.ownerId,
          ...lead,
        },
        include: contactInclude,
      });
    // A new owner needs a transaction, to record who changed it; every other edit stays a plain update.
    const c = body.ownerId === undefined ? await write(deps.db) : await deps.db.$transaction(async (tx) => (await setOwnerActor(tx, user.id), write(tx)));
    if (contactChanged(cur, c)) void emitEvent(deps.db, "contact.updated", () => contactData(deps.db, c.id));
    return contactDtoOf(deps.db, c);
  });

  app.post("/api/contacts/:id/notes", anyone, async (req) => {
    const user = currentUser(req);
    const contact = await findContact({ AND: [{ id: idParam(req) }, contactScope(user)] });
    const body = NoteBody.parse(req.body);
    const a = await addActivity(deps, user.id, contact.id, {
      type: "NOTE",
      note: body.note,
      followUpAt: body.followUpAt ? new Date(body.followUpAt) : undefined,
      occurredAt: new Date(),
    });
    return activityDto(a);
  });

  /** Kept unchanged for old clients; the Team page uses /api/team/stats (same definitions). */
  app.get("/api/activity/reps", managers, async (req) => {
    const q = RangeQuery.parse(req.query);
    const today = istDay();
    const from = q.from ? new Date(q.from) : today.start;
    const to = q.to ? new Date(q.to) : today.end;
    const users = await deps.db.user.findMany({
      where: { active: true, ...repUserScope(currentUser(req)) },
      select: { id: true, name: true, email: true },
      orderBy: [{ name: "asc" }, { email: "asc" }],
    });
    const ids = users.map((u) => u.id);
    const [acts, dueToday, overdue] = await Promise.all([
      deps.db.activity.findMany({
        where: { userId: { in: ids }, type: { in: ["CALL", "WHATSAPP"] }, occurredAt: { gte: from, lt: to } },
        select: { userId: true, type: true, outcome: true, durationS: true },
      }),
      deps.db.contact.groupBy({
        by: ["ownerId"],
        where: { ownerId: { in: ids }, nextFollowUpAt: { gte: today.start, lt: today.end } },
        _count: { _all: true },
      }),
      deps.db.contact.groupBy({
        by: ["ownerId"],
        where: { ownerId: { in: ids }, nextFollowUpAt: { lt: today.start } },
        _count: { _all: true },
      }),
    ]);
    const countOf = (rows: typeof dueToday, id: string) => rows.find((r) => r.ownerId === id)?._count._all ?? 0;
    const items = users.map((u) => {
      const mine = acts.filter((a) => a.userId === u.id);
      const calls = mine.filter((a) => a.type === "CALL");
      return {
        user: u,
        callsMade: calls.length,
        // The call log's duration decides when the phone gave one (0 s = never connected, whatever the rep
        // picked, e.g. Call back after no answer); only without a duration does the outcome decide.
        answered: calls.filter((a) =>
          a.durationS != null ? a.durationS > 0 : a.outcome !== null && a.outcome !== "NO_ANSWER",
        ).length,
        talkTimeS: calls.reduce((s, a) => s + (a.durationS ?? 0), 0),
        whatsapp: mine.length - calls.length,
        followUpsDueToday: countOf(dueToday, u.id),
        overdue: countOf(overdue, u.id),
      };
    });
    return { items };
  });
}
