import { z } from "zod";
import type { Deps } from "../context.js";
import { Prisma, type User } from "../generated/prisma/client.js";
import { dncExistsSql } from "./dnc.js";
import { OUTCOMES, contactScope, istDay } from "./service.js";
import { LEAD_STATUSES } from "../leads/tags.js";

export const STATUSES = ["NEW", ...OUTCOMES] as const;
/** Contacts list chips. `dnc` is meant for the dashboard. */
export const CONTACT_FILTERS = ["interested", "callback", "never", "mine", "dnc"] as const;
export type ContactFilterKey = (typeof CONTACT_FILTERS)[number];
/** The customer's mood on a call, from the AI summary (Transcript.sentiment) or the call score. */
export const SENTIMENTS = ["positive", "neutral", "negative", "mixed"] as const;
export type Sentiment = (typeof SENTIMENTS)[number];

/** The dashboard's contact filters (also a call list's `filter` source). */
export const ContactFilter = z.object({
  q: z.string().trim().max(200).optional(),
  status: z.enum(STATUSES).optional(),
  filter: z.enum(CONTACT_FILTERS).optional(),
  ownerId: z.uuid().optional(),
  due: z.enum(["today", "overdue"]).optional(),
  /** Zoho Lead status, e.g. "Qualified" / "Solution Meeting" (the meeting pipeline). */
  leadStatus: z.enum(LEAD_STATUSES).optional(),
  /** The customer's mood on the newest call to this number that has one (AI summary, else call score). */
  sentiment: z.enum(SENTIMENTS).optional(),
});
export type ContactFilter = z.infer<typeof ContactFilter>;

/**
 * Digits to match a typed number against stored E.164: non-digits stripped, a leading 0 / 91 / +91
 * dropped (098…, +91 98…, 9198…), then the last 10 digits.
 */
export function phoneSearchDigits(q: string): string {
  let d = q.replace(/\D/g, "");
  if (d.length > 10 && d.startsWith("91")) d = d.slice(2);
  // A leading 0 is the trunk prefix of a full number (09876543210). In a partial number ("000007") the zeros are real digits.
  if (d.length > 10) d = d.replace(/^0+/, "");
  return d.slice(-10);
}

/**
 * name / company / city, digits (3+) against the stored number, and the text of any activity note on the contact.
 * The notes branch is safe for every role: the caller ANDs this with its contact scope.
 */
export function searchWhere(q: string | undefined): Prisma.ContactWhereInput {
  if (!q) return {};
  const or: Prisma.ContactWhereInput[] = [
    { name: { contains: q, mode: "insensitive" } },
    { company: { contains: q, mode: "insensitive" } },
    { city: { contains: q, mode: "insensitive" } },
    { activities: { some: { note: { contains: q, mode: "insensitive" } } } },
  ];
  const digits = phoneSearchDigits(q);
  if (digits.length >= 3) or.push({ phoneE164: { contains: digits } });
  return { OR: or };
}

/** Ids of contacts whose number is on the do-not-call list (bounded by the DNC list's size). */
async function dncContactIds(db: Deps["db"]): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`SELECT c."id" FROM "contacts" c WHERE ${dncExistsSql("c")}`;
  return rows.map((r) => r.id);
}

/** Contacts with no CALL activity and no row in calls for their number. */
async function neverCalledIds(db: Deps["db"]): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT c."id" FROM "contacts" c
    WHERE NOT EXISTS (SELECT 1 FROM "activities" a WHERE a."contact_id" = c."id" AND a."type" = 'CALL')
      AND NOT EXISTS (SELECT 1 FROM "calls" k WHERE k."phone_e164" = c."phone_e164")`;
  return rows.map((r) => r.id);
}

/** Contacts whose newest call with a known mood had this mood. */
async function sentimentContactIds(db: Deps["db"], s: Sentiment): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT k."id" FROM "contacts" k
    JOIN (
      SELECT DISTINCT ON (c."phone_e164") c."phone_e164", m."sentiment"
      FROM "calls" c
      CROSS JOIN LATERAL (
        SELECT COALESCE(
          (SELECT t."sentiment" FROM "transcripts" t WHERE t."call_id" = c."id"),
          (SELECT s."sentiment" FROM "call_scores" s WHERE s."call_id" = c."id")) AS "sentiment"
      ) m
      WHERE c."phone_e164" IS NOT NULL AND m."sentiment" IS NOT NULL
      ORDER BY c."phone_e164", c."started_at" DESC
    ) last ON last."phone_e164" = k."phone_e164"
    WHERE last."sentiment" = ${s}`;
  return rows.map((r) => r.id);
}

export async function filterWhere(db: Deps["db"], filter: ContactFilterKey | undefined, userId: string): Promise<Prisma.ContactWhereInput> {
  switch (filter) {
    case "interested":
      return { status: "INTERESTED" };
    case "callback":
      return { status: "CALL_BACK" };
    case "never":
      // No CALL activity and no recorded/logged call to the number.
      return { id: { in: await neverCalledIds(db) } };
    case "mine":
      return { ownerId: userId };
    case "dnc":
      return { id: { in: await dncContactIds(db) } };
    default:
      return {};
  }
}

/** The /api/contacts where clause: the user's scope plus every filter. */
export async function dashContactWhere(db: Deps["db"], user: User, q: ContactFilter): Promise<Prisma.ContactWhereInput> {
  const { start, end } = istDay();
  const and: Prisma.ContactWhereInput[] = [contactScope(user), searchWhere(q.q), await filterWhere(db, q.filter, user.id)];
  if (q.ownerId) and.push({ ownerId: q.ownerId });
  if (q.status) and.push({ status: q.status });
  if (q.leadStatus) and.push({ leadStatus: q.leadStatus });
  if (q.sentiment) and.push({ id: { in: await sentimentContactIds(db, q.sentiment) } });
  if (q.due === "overdue") and.push({ nextFollowUpAt: { lt: start } });
  if (q.due === "today") and.push({ nextFollowUpAt: { gte: start, lt: end } });
  return { AND: and };
}

export const listOrder: Prisma.ContactOrderByWithRelationInput[] = [
  { lastActivityAt: { sort: "desc", nulls: "last" } },
  { id: "desc" },
];
