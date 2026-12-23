import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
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
/** Names who changes an owner in this transaction, for the owner history (trigger contacts_owner_change). */
export const setOwnerActor = (tx: Prisma.TransactionClient, userId: string) => tx.$executeRaw`SELECT set_config('uic.actor', ${userId}, true)`;

/** A pick-up shorter than this isn't a conversation (as ownerCheck.ts). */
const TALK_S = 20;

/**
 * Names and counts only, for whoever may open the contact: a rep sees that a colleague called, never the colleague's
 * recordings or transcripts.
 */
export async function handledBy(db: Db, c: { id: string; phoneE164: string; ownerId: string | null }): Promise<HandledBy> {
  // Calls a rep only logged with an outcome (no call row from their phone), unless that phone's own call is there too.
  const loggedOnly = Prisma.sql`a.contact_id = ${c.id}::uuid AND a.type = 'CALL' AND a.call_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM calls k WHERE k.phone_e164 = ${c.phoneE164} AND k.user_id = a.user_id
      AND k.started_at BETWEEN a.occurred_at - interval '10 minutes' AND a.occurred_at + interval '10 minutes')`;
  const [[first], people, changes, lead] = await Promise.all([
    db.$queryRaw<NonNullable<HandledBy["first"]>[]>`
      SELECT x.at, coalesce(u.name, u.email) AS who, x.direction, x."durationS"
      FROM (
        (SELECT user_id, started_at AS at, direction::text AS direction, duration_s AS "durationS" FROM calls WHERE phone_e164 = ${c.phoneE164} ORDER BY started_at LIMIT 1)
        UNION ALL
        (SELECT a.user_id, a.occurred_at, 'LOGGED', a.duration_s FROM activities a WHERE ${loggedOnly} ORDER BY a.occurred_at LIMIT 1)
      ) x JOIN users u ON u.id = x.user_id ORDER BY x.at LIMIT 1`,
    db.$queryRaw<Omit<HandledBy["people"][number], "isOwner">[]>`
      SELECT u.id::text AS "userId", coalesce(u.name, u.email) AS who, sum(x.call)::int AS calls, sum(x.answered)::int AS answered,
        sum(x.talk)::int AS "talkS", sum(x.message)::int AS messages, min(x.at) AS "firstAt", max(x.at) AS "lastAt"
      FROM (
        SELECT user_id, started_at AS at, 1 AS call, (direction <> 'MISSED' AND coalesce(duration_s, 0) >= ${TALK_S})::int AS answered,
          CASE WHEN direction <> 'MISSED' THEN coalesce(duration_s, 0) ELSE 0 END AS talk, 0 AS message
        FROM calls WHERE phone_e164 = ${c.phoneE164}
        UNION ALL
        SELECT a.user_id, a.occurred_at, 1, (coalesce(a.duration_s, 0) >= ${TALK_S})::int, coalesce(a.duration_s, 0), 0 FROM activities a WHERE ${loggedOnly}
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
    first: first ?? null,
    people: people.map((p) => ({ ...p, isOwner: p.userId === c.ownerId })),
    ownerChanges: changes.map((x) => ({ at: x.createdAt, from: nameOf(x.fromId), to: nameOf(x.toId), by: nameOf(x.changedBy) })),
    salesOsLeadAt: lead?.createdAt ?? null,
  };
}
