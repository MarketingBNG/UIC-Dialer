import type { Db } from "../db.js";
import type { Prisma, User } from "../generated/prisma/client.js";
import { callScope } from "../auth/guards.js";
import { isDnc } from "../activity/dnc.js";
import { callKind, internalNumbers, phoneKey } from "../calls/internal.js";
import { whyNoScore } from "../calls/scoreGate.js";

/** Calls (with a summary) and notes a next call plan reads. */
export const BRIEF_MAX_CALLS = 8;
export const BRIEF_MAX_NOTES = 5;

const userName = (u: { name: string | null; email: string } | null | undefined) => u?.name ?? u?.email ?? null;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * What the worker needs to write a next call plan for the contact of a brief job's call: the contact, its last
 * summarized calls on that number (newest first, with their score when there is one) and its latest notes.
 * Null when the call has no number, no contact has it or the number is on the do-not-call list.
 */
export async function briefContext(db: Db, callId: string) {
  const call = await db.call.findUnique({
    where: { id: callId },
    select: { phoneE164: true, user: { select: { name: true, email: true } } },
  });
  if (!call?.phoneE164) return null;
  if (await isDnc(db, call.phoneE164)) return null;
  const contact = await db.contact.findUnique({
    where: { phoneE164: call.phoneE164 },
    select: {
      id: true,
      name: true,
      company: true,
      city: true,
      leadStatus: true,
      tags: true,
      status: true,
      nextFollowUpAt: true,
      source: true,
      owner: { select: { name: true, email: true } },
    },
  });
  if (!contact) return null;
  const calls = await db.call.findMany({
    where: { phoneE164: call.phoneE164, transcript: { summary: { not: null } } },
    orderBy: { startedAt: "desc" },
    take: BRIEF_MAX_CALLS,
    select: {
      id: true,
      startedAt: true,
      direction: true,
      durationS: true,
      user: { select: { name: true, email: true } },
      transcript: { select: { summary: true } },
      score: { select: { overall: true, sentiment: true, objections: true, nextStep: true, improvements: true } },
      activities: {
        orderBy: { occurredAt: "desc" },
        take: 1,
        select: { outcome: true, outcomeDef: { select: { label: true } } },
      },
    },
  });
  // A score that isn't shown (very short or unclear call) says little about the customer: the plan goes by its summary.
  const hidden = await whyNoScore(db, calls.filter((c) => c.score).map((c) => c.id));
  const notes = await db.activity.findMany({
    where: { contactId: contact.id, note: { not: null } },
    orderBy: { occurredAt: "desc" },
    take: BRIEF_MAX_NOTES,
    select: { note: true },
  });
  return {
    contact: {
      name: contact.name,
      company: contact.company,
      city: contact.city,
      leadStatus: contact.leadStatus,
      tags: contact.tags,
      status: contact.status,
      ownerName: userName(contact.owner),
      nextFollowUpAt: contact.nextFollowUpAt,
      source: contact.source,
    },
    // The owner works the contact; without one, the rep of the call that triggered the plan.
    agentName: userName(contact.owner) ?? userName(call.user),
    calls: calls.map((c) => {
      const act = c.activities[0];
      return {
        startedAt: c.startedAt,
        direction: c.direction,
        durationS: c.durationS,
        repName: userName(c.user),
        summary: c.transcript?.summary ?? "",
        outcome: act ? (act.outcomeDef?.label ?? act.outcome ?? null) : null,
        ...(c.score && !hidden.has(c.id)
          ? {
              score: {
                overall: c.score.overall,
                sentiment: c.score.sentiment,
                objections: c.score.objections,
                nextStep: c.score.nextStep,
                improvements: strings(c.score.improvements),
              },
            }
          : {}),
      };
    }),
    notes: notes.map((n) => n.note ?? "").filter(Boolean),
    // Echoed back with the result: which call the plan is up to date with.
    basedOnCallId: calls[0]?.id ?? null,
    callsUsed: calls.length,
  };
}

/** After a plan job for a call, opening the contact doesn't queue another for that call this long (a failing job isn't paid for again and again). */
const ON_OPEN_RETRY_MS = 60 * 60_000;

/**
 * Plans made on open: the call to make a plan from when this user opens the contact, or null when none is needed:
 * nothing summarized yet, the plan is up to date, this user may not see it, or a job for that call was just tried.
 */
export async function briefDueOnOpen(db: Db, user: User, contact: { id: string; phoneE164: string }): Promise<string | null> {
  // A colleague's number: no next call plan.
  const numbers = await internalNumbers(db);
  if (numbers.internal.has(phoneKey(contact.phoneE164) ?? "")) return null;
  const last = await db.call.findFirst({
    where: { phoneE164: contact.phoneE164, transcript: { summary: { not: null } } },
    orderBy: { startedAt: "desc" },
    select: { id: true, phoneE164: true, contactName: true, transcript: { select: { party: true } } },
  });
  // The last call was with a colleague or personal: nothing to plan from it.
  if (!last || callKind(numbers, { ...last, party: last.transcript?.party })) return null;
  const row = await db.contactBrief.findUnique({ where: { contactId: contact.id }, select: { contactId: true } });
  if (row && !(await staleBriefs(db, [contact.id])).has(contact.id)) return null;
  if (!(await sourcesVisible(db, user, contact.phoneE164))) return null;
  const tried = await db.job.findFirst({
    where: { callId: last.id, kind: "brief", createdAt: { gt: new Date(Date.now() - ON_OPEN_RETRY_MS) } },
    select: { id: true },
  });
  return tried ? null : last.id;
}

/** Which of these contacts have a plan older than their newest summarized call. */
export async function staleBriefs(db: Db, contactIds: string[]): Promise<Set<string>> {
  if (contactIds.length === 0) return new Set();
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT b."contact_id" AS "id"
    FROM "contact_briefs" b
    JOIN "contacts" ct ON ct."id" = b."contact_id"
    LEFT JOIN "calls" based ON based."id" = b."based_on_call_id"
    WHERE b."contact_id" = ANY(${contactIds}::uuid[])
      AND EXISTS (
        SELECT 1 FROM "calls" c JOIN "transcripts" t ON t."call_id" = c."id"
        WHERE c."phone_e164" = ct."phone_e164" AND t."summary" IS NOT NULL AND c."started_at" > coalesce(based."started_at", b."updated_at")
      )`;
  return new Set(rows.map((r) => r.id));
}

type BriefRow = Prisma.ContactBriefGetPayload<object>;

/**
 * What the dashboard and the phone show for a contact: is the feature on, is a plan on its way, the plan (stale when a
 * newer summarized call exists than the one it was built from) and the latest coaching on that number the user may see.
 * Same rule as the caller card's last summary: no plan when it was built from calls this user may not see.
 */
export async function briefView(
  db: Db,
  user: User,
  contact: { id: string; phoneE164: string },
  opts: { enabled: boolean; pending: boolean },
) {
  const row: BriefRow | null = await db.contactBrief.findUnique({ where: { contactId: contact.id } });
  return {
    enabled: opts.enabled,
    pending: opts.pending,
    brief: row && (await sourcesVisible(db, user, contact.phoneE164)) ? await briefDto(db, contact.phoneE164, row) : null,
    lastCoaching: await lastCoaching(db, user, contact.phoneE164),
  };
}

/** True when every call a plan for this number reads (its last summarized calls) is in the user's call scope. */
export async function sourcesVisible(db: Db, user: User, phoneE164: string) {
  const scope = callScope(user);
  if (Object.keys(scope).length === 0) return true;
  const where = { phoneE164, transcript: { summary: { not: null } } };
  const recent = await db.call.findMany({ where, orderBy: { startedAt: "desc" }, take: BRIEF_MAX_CALLS, select: { id: true } });
  if (recent.length === 0) return true;
  const seen = await db.call.count({ where: { AND: [scope, { id: { in: recent.map((c) => c.id) } }] } });
  return seen === recent.length;
}

async function briefDto(db: Db, phoneE164: string, row: BriefRow) {
  const based = row.basedOnCallId
    ? await db.call.findUnique({ where: { id: row.basedOnCallId }, select: { startedAt: true } })
    : null;
  // Stale: a summarized call on this number newer than the one the plan was built from (that call deleted: newer
  // than the plan itself). Same rule as staleBriefs.
  const newer = await db.call.findFirst({
    where: { phoneE164, transcript: { summary: { not: null } }, startedAt: { gt: based?.startedAt ?? row.updatedAt } },
    select: { id: true },
  });
  return {
    recap: row.recap,
    openItems: row.openItems,
    opener: row.opener,
    talkingPoints: row.talkingPoints,
    avoid: row.avoid,
    goal: row.goal,
    callsUsed: row.callsUsed,
    basedOnCallId: row.basedOnCallId,
    updatedAt: row.updatedAt,
    stale: newer !== null,
  };
}

/** The newest call score on this number among the calls this user may see (calls that get no score are passed over). */
export async function lastCoaching(db: Db, user: User, phoneE164: string) {
  const scored = await db.call.findMany({
    where: { AND: [callScope(user), { phoneE164, score: { isNot: null } }] },
    orderBy: { startedAt: "desc" },
    take: 20,
    select: { id: true, startedAt: true, durationS: true, score: { select: { overall: true, strengths: true, improvements: true, nextStep: true } } },
  });
  const hidden = await whyNoScore(db, scored.map((x) => x.id));
  const c = scored.find((x) => !hidden.has(x.id));
  if (!c?.score) return null;
  return {
    callId: c.id,
    startedAt: c.startedAt,
    overall: c.score.overall,
    strengths: strings(c.score.strengths),
    improvements: strings(c.score.improvements),
    nextStep: c.score.nextStep,
  };
}
