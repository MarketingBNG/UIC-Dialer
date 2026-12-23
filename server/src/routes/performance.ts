import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { isDeptHead, requireSession } from "../auth/guards.js";
import { requirePage } from "../auth/pages.js";
import type { Prisma, User } from "../generated/prisma/client.js";
import { HttpError, currentUser, type Deps } from "../context.js";
import { audit } from "../audit.js";
import { BASE_LABEL } from "../crm/sync.js";
import { loadGroup, saveGroup } from "../adminSettings/index.js";
import { activityNumbers, callAnswered, followUpsDone, istKey, type DayPoint } from "../activity/stats.js";

/** The picked outcome's own name; outcomes saved without one show the plain name, never the code (NO_ANSWER). */
const outcomeLabel = (a: { outcome: keyof typeof BASE_LABEL | null; outcomeDef: { label: string } | null }) => a.outcomeDef?.label ?? (a.outcome && BASE_LABEL[a.outcome]);

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** India days, both ends included (default: the last 7 days up to today). */
const RangeQuery = z.object({ from: day.optional(), to: day.optional() });
const DAY_MS = 86_400_000;

/** Thresholds for what counts as late on this page; its viewers set them there. */
export const PerfSettings = z.object({
  // A new lead not called / messaged within this many minutes is flagged.
  leadUntouchedMin: z.number().int().min(5).max(1440),
  // An email not replied to within this many hours is flagged (email section).
  replyLateHours: z.number().int().min(1).max(168),
});
export type PerfSettings = z.infer<typeof PerfSettings>;
export const defaultsPerf: PerfSettings = { leadUntouchedMin: 30, replyLateHours: 4 };
export const getPerfSettings = (db: Deps["db"]) => loadGroup(db, "performance", PerfSettings.shape, defaultsPerf);
const CallsQuery = RangeQuery.extend({ before: z.iso.datetime({ offset: true }).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });
const istStart = (d: string) => new Date(`${d}T00:00:00+05:30`);

/** [from, to) as moments plus the list of India days, from "YYYY-MM-DD" days (inclusive). */
export function perfRange(q: { from?: string; to?: string }, now = new Date()) {
  const toDay = q.to ?? istKey(now);
  const fromDay = q.from ?? istKey(new Date(istStart(toDay).getTime() - 6 * DAY_MS));
  const from = istStart(fromDay);
  const to = new Date(istStart(toDay).getTime() + DAY_MS);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw new HttpError(400, "from must be on or before to");
  const n = Math.round((to.getTime() - from.getTime()) / DAY_MS);
  if (n > 92) throw new HttpError(400, "Pick at most 92 days");
  const days = Array.from({ length: n }, (_, i) => istKey(new Date(from.getTime() + i * DAY_MS)));
  return { from, to, days };
}

/**
 * Performance page. Admins see each active rep and manager; a rep or manager sees only their own stats.
 * Calls, outcomes, discussions, delays, email.
 */
export async function performanceRoutes(app: FastifyInstance, deps: Deps) {
  const admins = { preHandler: requireSession(deps, ["ADMIN"]) };
  // Everyone with the page; perfScope limits a non-admin to their own stats.
  const page = { preHandler: requirePage(deps, "performance") };

  /** The reps the signed-in user may see on the Performance page; 403 when none. */
  const viewable = async (req: FastifyRequest) =>
    deps.db.user.findMany({ where: perfScope(currentUser(req)), select: { id: true, name: true, email: true, active: true }, orderBy: { name: "asc" } });
  /** 403 unless the signed-in user may see this rep here. */
  const assertViewable = async (viewer: User, repId: string) => {
    if (!(await deps.db.user.findFirst({ where: { AND: [{ id: repId }, perfScope(viewer)] }, select: { id: true } }))) {
      throw new HttpError(403, "Not one of your reps on the Performance page");
    }
  };


  app.get("/api/performance/reps", page, async (req) => ({ items: await viewable(req) }));

  /**
   * What was discussed: the rep's calls newest first, each with the outcome and note they saved and the AI summary
   * (recorded calls), plus calls logged only by an outcome (no call row). Paged with `before`.
   */
  app.get("/api/performance/:userId/calls", page, async (req) => {
    const repId = z.uuid().parse((req.params as { userId: string }).userId);
    await assertViewable(currentUser(req), repId);
    const q = CallsQuery.parse(req.query);
    const { from, to } = perfRange(q);
    const end = q.before && new Date(q.before) < to ? new Date(q.before) : to;
    const [calls, loose] = await Promise.all([
      deps.db.call.findMany({
        where: { userId: repId, startedAt: { gte: from, lt: end } },
        orderBy: { startedAt: "desc" },
        take: q.limit,
        select: {
          id: true, startedAt: true, phoneE164: true, contactName: true, direction: true, status: true, durationS: true, logType: true,
          transcript: { select: { tag: true, summary: true, sentiment: true } },
          activities: { orderBy: { occurredAt: "desc" }, take: 1, select: { outcome: true, note: true, outcomeDef: { select: { label: true } } } },
        },
      }),
      deps.db.activity.findMany({
        where: { userId: repId, type: "CALL", callId: null, occurredAt: { gte: from, lt: end } },
        orderBy: { occurredAt: "desc" },
        take: q.limit,
        select: { id: true, occurredAt: true, durationS: true, outcome: true, note: true, outcomeDef: { select: { label: true } }, contact: { select: { phoneE164: true, name: true } } },
      }),
    ]);
    const phones = [...new Set(calls.map((c) => c.phoneE164).filter((p): p is string => !!p))];
    const names = new Map(
      (await deps.db.contact.findMany({ where: { phoneE164: { in: phones } }, select: { phoneE164: true, name: true } })).map((c) => [c.phoneE164, c.name]),
    );
    const rows = [
      ...calls.map((c) => {
        const a = c.activities[0];
        return {
          kind: "call" as const, id: c.id, at: c.startedAt, phone: c.phoneE164, name: (c.phoneE164 && names.get(c.phoneE164)) || c.contactName,
          direction: c.direction, durationS: c.durationS, answered: callAnswered(c),
          outcome: a ? outcomeLabel(a) : null, note: a?.note ?? null,
          summary: c.transcript?.summary ?? null, sentiment: c.transcript?.sentiment ?? null,
        };
      }),
      ...loose.map((a) => ({
        kind: "activity" as const, id: a.id, at: a.occurredAt, phone: a.contact.phoneE164, name: a.contact.name,
        direction: "OUTGOING", durationS: a.durationS, answered: (a.durationS ?? 0) > 0,
        outcome: outcomeLabel(a), note: a.note, summary: null, sentiment: null,
      })),
    ]
      .sort((x, y) => y.at.getTime() - x.at.getTime())
      .slice(0, q.limit);
    const more = rows.length === q.limit;
    return { items: rows, nextBefore: more ? rows.at(-1)!.at.toISOString() : null };
  });

  app.get("/api/performance/settings", page, async () => {
    return getPerfSettings(deps.db);
  });
  app.put("/api/performance/settings", admins, async (req) => {
    const body = PerfSettings.parse(req.body);
    await saveGroup(deps.db, "performance", body);
    await audit(deps, req, "SETTINGS_CHANGE", { performance: body });
    return body;
  });

  /**
   * Delays, as of now: follow-ups past due (contacts the rep owns, and open follow-up tasks), most late first; and
   * the new leads given to the rep in the period with how long until their first call / message (none yet = still
   * untouched), flagged once over Settings' leadUntouchedMin.
   */
  const delaysOf = async (repId: string, q: z.infer<typeof RangeQuery>) => {
    const { from, to } = perfRange(q);
    const now = new Date();
    const { leadUntouchedMin } = await getPerfSettings(deps.db);
    const [contacts, tasks, leads] = await Promise.all([
      deps.db.contact.findMany({
        where: { ownerId: repId, nextFollowUpAt: { lt: now } },
        orderBy: { nextFollowUpAt: "asc" },
        take: 200,
        select: { id: true, name: true, phoneE164: true, nextFollowUpAt: true },
      }),
      deps.db.followUpTask.findMany({
        where: { userId: repId, state: "OPEN", dueAt: { lt: now } },
        orderBy: { dueAt: "asc" },
        take: 200,
        select: { id: true, kind: true, phoneE164: true, callerName: true, dueAt: true, contact: { select: { name: true } } },
      }),
      deps.db.$queryRaw<{ id: string; created_at: Date; start: Date; phone: string | null; name: string | null; source: string | null; touched: Date | null }[]>`
        SELECT le."id", le."created_at", coalesce(le."assigned_at", le."created_at") AS "start", c."phone_e164" AS "phone", c."name",
               coalesce(c."zoho_lead_source", ls."name", le."payload"->>'source') AS "source",
               (SELECT min(t) FROM (
                  SELECT min(a."occurred_at") AS t FROM "activities" a
                   WHERE a."contact_id" = le."contact_id" AND a."user_id" = ${repId}::uuid AND a."type" IN ('CALL','WHATSAPP')
                     AND a."occurred_at" >= coalesce(le."assigned_at", le."created_at")
                  UNION ALL
                  SELECT min(k."started_at") FROM "calls" k
                   WHERE k."phone_e164" = c."phone_e164" AND k."user_id" = ${repId}::uuid AND k."direction" = 'OUTGOING'
                     AND k."started_at" >= coalesce(le."assigned_at", le."created_at")) x) AS "touched"
          FROM "lead_events" le
          LEFT JOIN "contacts" c ON c."id" = le."contact_id"
          LEFT JOIN "lead_sources" ls ON ls."id" = le."source_id"
         WHERE le."assigned_to_id" = ${repId}::uuid AND le."status" IN ('ASSIGNED','EXISTING_OWNER')
           AND le."created_at" >= ${from} AND le."created_at" < ${to}
         ORDER BY le."created_at" DESC
         LIMIT 500`,
    ]);
    const mins = (a: Date, b: Date) => Math.max(0, Math.round((b.getTime() - a.getTime()) / 60_000));
    const followUps = [
      ...contacts.map((c) => ({ kind: "FOLLOW_UP", contactId: c.id, name: c.name, phone: c.phoneE164, dueAt: c.nextFollowUpAt!, lateMin: mins(c.nextFollowUpAt!, now) })),
      ...tasks.map((k) => ({ kind: k.kind, contactId: null, name: k.contact?.name ?? k.callerName, phone: k.phoneE164, dueAt: k.dueAt, lateMin: mins(k.dueAt, now) })),
    ].sort((a, b) => b.lateMin - a.lateMin);
    const newLeads = leads.map((l) => {
      const responseMin = l.touched ? mins(l.start, l.touched) : null;
      const waitedMin = responseMin ?? mins(l.start, now);
      return { id: l.id, name: l.name, phone: l.phone, source: l.source, at: l.start, touchedAt: l.touched, responseMin, untouched: !l.touched, late: waitedMin > leadUntouchedMin };
    });
    return { leadUntouchedMin, followUps, newLeads };
  };
  app.get("/api/performance/:userId/delays", page, async (req) => {
    const repId = z.uuid().parse((req.params as { userId: string }).userId);
    await assertViewable(currentUser(req), repId);
    return delaysOf(repId, RangeQuery.parse(req.query));
  });

  /**
   * Email (connected Gmail, gmail/sync.ts): mails received (newsletters left out) with what the rep did with each:
   * replied (and after how long), forwarded, archived / deleted without a reply, or still waiting; a reply later
   * than Settings' replyLateHours, or no reply yet past it, is late. Plus mails sent and how many people.
   */
  const emailOf = async (repId: string, q: z.infer<typeof RangeQuery>) => {
    const { from, to, days } = perfRange(q);
    const now = new Date();
    const [{ replyLateHours }, conn] = await Promise.all([getPerfSettings(deps.db), deps.db.gmailConnection.findUnique({ where: { userId: repId } })]);
    const connection = { connected: !!conn && !conn.failedAt, email: conn?.email ?? null, lastSyncAt: conn?.lastSyncAt ?? null, needsReconnect: !!conn?.failedAt };
    const [inbound, sent] = await Promise.all([
      deps.db.emailMessage.findMany({
        where: { userId: repId, direction: "IN", bulk: false, sentAt: { gte: from, lt: to } },
        orderBy: { sentAt: "desc" },
        take: 500,
        select: { id: true, threadId: true, fromAddr: true, fromName: true, subject: true, sentAt: true, labels: true },
      }),
      deps.db.emailMessage.findMany({ where: { userId: repId, direction: "OUT", sentAt: { gte: from, lt: to } }, select: { toAddrs: true, sentAt: true } }),
    ]);
    // The rep's mails in those threads from the first inbound on (a reply can fall after the period ends).
    const outs = inbound.length
      ? await deps.db.emailMessage.findMany({
          where: { userId: repId, direction: "OUT", threadId: { in: [...new Set(inbound.map((m) => m.threadId))] }, sentAt: { gte: from } },
          orderBy: { sentAt: "asc" },
          select: { threadId: true, sentAt: true, subject: true },
        })
      : [];
    const lateMin = replyLateHours * 60;
    const mins = (a: Date, b: Date) => Math.max(0, Math.round((b.getTime() - a.getTime()) / 60_000));
    const mails = inbound.map((m) => {
      const out = outs.find((o) => o.threadId === m.threadId && o.sentAt > m.sentAt);
      const forwarded = !!out && /^\s*(fwd?|fw)\s*:/i.test(out.subject ?? "");
      let action: "REPLIED" | "FORWARDED" | "DELETED" | "ARCHIVED" | "WAITING";
      if (out) action = forwarded ? "FORWARDED" : "REPLIED";
      else if (m.labels.includes("TRASH")) action = "DELETED";
      else if (!m.labels.includes("INBOX")) action = "ARCHIVED";
      else action = "WAITING";
      const replyMin = out ? mins(m.sentAt, out.sentAt) : null;
      const late = out ? replyMin! > lateMin : action === "WAITING" && mins(m.sentAt, now) > lateMin;
      return { id: m.id, from: m.fromAddr, fromName: m.fromName, subject: m.subject, at: m.sentAt, action, replyMin, waitingMin: out ? null : mins(m.sentAt, now), late, unread: m.labels.includes("UNREAD") };
    });
    const replied = mails.filter((m) => m.replyMin != null).map((m) => m.replyMin!).sort((a, b) => a - b);
    const people = new Set(sent.flatMap((s) => s.toAddrs).filter((a) => a !== conn?.email));
    const perDay = new Map(days.map((d) => [d, { day: d, received: 0, sent: 0 }]));
    for (const m of inbound) perDay.get(istKey(m.sentAt))!.received++;
    for (const s of sent) perDay.get(istKey(s.sentAt))!.sent++;
    return {
      connection,
      replyLateHours,
      totals: {
        received: inbound.length,
        sent: sent.length,
        peopleEmailed: people.size,
        replied: replied.length,
        medianReplyMin: replied.length ? replied[Math.floor((replied.length - 1) / 2)]! : null,
        late: mails.filter((m) => m.late).length,
        waiting: mails.filter((m) => m.action === "WAITING").length,
      },
      days: [...perDay.values()],
      mails,
    };
  };
  app.get("/api/performance/:userId/email", page, async (req) => {
    const repId = z.uuid().parse((req.params as { userId: string }).userId);
    await assertViewable(currentUser(req), repId);
    return emailOf(repId, RangeQuery.parse(req.query));
  });

  /** Per India day: calls, answered, talk time and the outcomes picked; plus the period's totals. */
  const summaryOf = async (repId: string, q: z.infer<typeof RangeQuery>) => {
    const { from, to, days } = perfRange(q);
    const daily = new Map<string, DayPoint>();
    const [nums, done, acts] = await Promise.all([
      activityNumbers(deps.db, [repId], from, to, daily),
      followUpsDone(deps.db, [repId], from, to),
      deps.db.activity.findMany({
        where: { userId: repId, occurredAt: { gte: from, lt: to }, OR: [{ outcome: { not: null } }, { outcomeId: { not: null } }] },
        select: { occurredAt: true, outcome: true, outcomeDef: { select: { label: true } } },
      }),
    ]);
    const outcomes = new Map<string, Record<string, number>>();
    const totalOutcomes: Record<string, number> = {};
    for (const a of acts) {
      const label = outcomeLabel(a)!;
      const k = istKey(a.occurredAt);
      const o = outcomes.get(k) ?? {};
      o[label] = (o[label] ?? 0) + 1;
      outcomes.set(k, o);
      totalOutcomes[label] = (totalOutcomes[label] ?? 0) + 1;
    }
    const n = nums.get(repId)!;
    return {
      from: days[0],
      to: days.at(-1),
      totals: { ...n, followUpsDone: done.get(repId) ?? 0, outcomes: totalOutcomes },
      days: days.map((d) => ({ day: d, calls: daily.get(d)?.calls ?? 0, connected: daily.get(d)?.connected ?? 0, outcomes: outcomes.get(d) ?? {} })),
    };
  };
  app.get("/api/performance/:userId/summary", page, async (req) => {
    const repId = z.uuid().parse((req.params as { userId: string }).userId);
    await assertViewable(currentUser(req), repId);
    return summaryOf(repId, RangeQuery.parse(req.query));
  });

  /**
   * Team ranking (admins): what each person's Scorecard needs, for everyone the viewer may see, in one request (a
   * browser runs only ~6 requests at a time, so three per person held up the rest of the page). 4 people at a time.
   */
  app.get("/api/performance/ranking", page, async (req) => {
    const q = RangeQuery.parse(req.query);
    const reps = await viewable(req);
    const items: unknown[] = [];
    for (let i = 0; i < reps.length; i += 4) {
      items.push(
        ...(await Promise.all(
          reps.slice(i, i + 4).map(async (r) => {
            const [summary, delays, email] = await Promise.all([summaryOf(r.id, q), delaysOf(r.id, q), emailOf(r.id, q)]);
            return {
              repId: r.id,
              summary: { totals: summary.totals, days: [] },
              delays: {
                leadUntouchedMin: delays.leadUntouchedMin,
                followUps: delays.followUps.map(() => ({})),
                newLeads: delays.newLeads.map((l) => ({ responseMin: l.responseMin, late: l.late, untouched: l.untouched })),
              },
              email: { connection: email.connection, replyLateHours: email.replyLateHours, totals: email.totals, days: [], mails: [] },
            };
          }),
        )),
      );
    }
    return { items };
  });
}

/** Who the viewer sees on the Performance page: admins see active reps and managers; anyone else only themselves. */
export function perfScope(viewer: User): Prisma.UserWhereInput {
  // A department Head sees themselves and their department's reps and managers, never another department.
  if (isDeptHead(viewer)) return { OR: [{ id: viewer.id }, { active: true, role: { in: ["AGENT", "MANAGER"] }, team: viewer.team }] };
  if (viewer.role !== "ADMIN") return { id: viewer.id };
  // Super admin: everyone active, other admins too (not themselves).
  if (viewer.superAdmin) return { active: true, id: { not: viewer.id } };
  // An admin placed in a department sees only that department's reps and managers; one with none sees them all.
  return { active: true, role: { in: ["AGENT", "MANAGER"] }, ...(viewer.team ? { team: viewer.team } : {}) };
}
