import type { Db } from "../db.js";
import { SALES_OS_SOURCE } from "../salesos/sync.js";

/** Contact page, "Who handled this customer?": the first call, everyone who worked with them, and owner changes. */
export interface HandledBy {
  first: { at: Date; who: string; direction: string; durationS: number | null } | null;
  /** In the order they first had contact. */
  people: { userId: string; who: string; isOwner: boolean; calls: number; answered: number; talkS: number; messages: number; firstAt: Date; lastAt: Date }[];
  ownerChanges: { at: Date; from: string | null; to: string | null; by: string | null }[];
  /** When their Sales OS lead was first filed in the dialer; null = none. */
  salesOsLeadAt: Date | null;
}
/** A pick-up shorter than this isn't a conversation (as ownerCheck.ts). */
const TALK_S = 20;

/**
 * Names and counts only, for whoever may open the contact: a rep sees that a colleague called, never the colleague's
 * recordings or transcripts.
 */
export async function handledBy(db: Db, c: { id: string; phoneE164: string; ownerId: string | null }): Promise<HandledBy> {
  const [first, people, changes, lead] = await Promise.all([
    db.call.findFirst({
      where: { phoneE164: c.phoneE164 },
      orderBy: [{ startedAt: "asc" }, { id: "asc" }],
      select: { startedAt: true, direction: true, durationS: true, user: { select: { name: true, email: true } } },
    }),
    db.$queryRaw<Omit<HandledBy["people"][number], "isOwner">[]>`
      SELECT u.id::text AS "userId", coalesce(u.name, u.email) AS who, sum(x.call)::int AS calls, sum(x.answered)::int AS answered,
        sum(x.talk)::int AS "talkS", sum(x.message)::int AS messages, min(x.at) AS "firstAt", max(x.at) AS "lastAt"
      FROM (
        SELECT user_id, started_at AS at, 1 AS call, (direction <> 'MISSED' AND coalesce(duration_s, 0) >= ${TALK_S})::int AS answered,
          CASE WHEN direction <> 'MISSED' THEN coalesce(duration_s, 0) ELSE 0 END AS talk, 0 AS message
        FROM calls WHERE phone_e164 = ${c.phoneE164}
        UNION ALL
        SELECT user_id, occurred_at, 0, 0, 0, 1 FROM activities WHERE contact_id = ${c.id}::uuid AND type = 'WHATSAPP'
      ) x JOIN users u ON u.id = x.user_id
      GROUP BY u.id, u.name, u.email ORDER BY min(x.at), u.id`,
    db.contactOwnerChange.findMany({ where: { contactId: c.id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 100 }),
    db.leadEvent.findFirst({
      where: { contactId: c.id, status: { not: "INVALID" }, source: { name: SALES_OS_SOURCE } },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    }),
  ]);
  const ids = [...new Set(changes.flatMap((x) => [x.fromId, x.toId, x.changedBy]).filter((x): x is string => !!x))];
  const names = new Map((ids.length ? await db.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } }) : []).map((u) => [u.id, u.name ?? u.email]));
  const nameOf = (id: string | null) => (id ? (names.get(id) ?? "a deleted user") : null);
  return {
    first: first && { at: first.startedAt, who: first.user.name ?? first.user.email, direction: first.direction, durationS: first.durationS },
    people: people.map((p) => ({ ...p, isOwner: p.userId === c.ownerId })),
    ownerChanges: changes.map((x) => ({ at: x.createdAt, from: nameOf(x.fromId), to: nameOf(x.toId), by: nameOf(x.changedBy) })),
    salesOsLeadAt: lead?.createdAt ?? null,
  };
}
