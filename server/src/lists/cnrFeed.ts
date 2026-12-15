import type { Db } from "../db.js";
import { addItems } from "./service.js";

const DAY_MS = 24 * 3600_000;
/** Only calls from the last 3 days: a late upload still counts, an old backlog never floods the pool. */
const WINDOW_MS = 3 * DAY_MS;

// Same rule as the Calls page's "Not answered" (routes/dashboard.ts NOT_ANSWERED_WHERE), for outgoing calls, plus a
// No answer outcome on the call.
const notAnswered = (c: string) => `(
  (${c}."status" = 'NO_RECORDING' AND (${c}."duration_s" IS NULL OR ${c}."duration_s" <= 0
    OR coalesce(${c}."log_type", '') IN ('MISSED', 'REJECTED', 'BLOCKED', 'VOICEMAIL')))
  OR EXISTS (SELECT 1 FROM "transcripts" t WHERE t."call_id" = ${c}."id" AND t."tag" IS NOT NULL)
  OR EXISTS (SELECT 1 FROM "activities" a WHERE a."call_id" = ${c}."id" AND a."outcome" = 'NO_ANSWER'))`;

/**
 * SDR pool feed (lists with feed = CNR): numbers whose latest outgoing call (by anyone but the pool's own SDRs) was
 * not answered are added, oldest first. Skipped: numbers with no contact, DNC (addItems), and explicit callbacks
 * (contact status Call back, or a future follow-up set by an outcome other than No answer). A pool item that was
 * finished comes back after a newer not-answered call; a pending one leaves once anyone gets an answer.
 */
export async function runCnrFeed(db: Db, now = new Date()): Promise<{ added: number; reopened: number; removed: number }> {
  const out = { added: 0, reopened: 0, removed: 0 };
  const lists = await db.callList.findMany({
    where: { feed: "CNR", state: "ACTIVE", feedSince: { not: null } },
    select: { id: true, feedSince: true, assignees: { select: { userId: true } } },
  });
  for (const l of lists) {
    const since = new Date(Math.max(l.feedSince!.getTime(), now.getTime() - WINDOW_MS));
    const sdrs = l.assignees.map((a) => a.userId);
    const rows = await db.$queryRawUnsafe<{ contact_id: string; started_at: Date }[]>(
      `SELECT ct."id" AS contact_id, x."started_at" FROM (
         SELECT DISTINCT ON (c."phone_e164") c."id", c."phone_e164", c."started_at", c."user_id"
         FROM "calls" c
         WHERE c."phone_e164" IS NOT NULL AND c."direction" IN ('OUTGOING', 'INCOMING')
           AND c."started_at" >= $1 AND c."created_at" >= $2
         ORDER BY c."phone_e164", c."started_at" DESC) x
       JOIN "calls" c ON c."id" = x."id"
       JOIN "contacts" ct ON ct."phone_e164" = x."phone_e164"
       WHERE c."direction" = 'OUTGOING' AND ${notAnswered("c")}
         AND NOT (x."user_id" = ANY($3::uuid[]))
         AND ct."status" <> 'CALL_BACK'
         AND NOT EXISTS (SELECT 1 FROM "activities" f WHERE f."contact_id" = ct."id" AND f."follow_up_at" > $4
           AND coalesce(f."outcome"::text, '') <> 'NO_ANSWER'
           AND f."occurred_at" = (SELECT max(g."occurred_at") FROM "activities" g WHERE g."contact_id" = ct."id"))
       ORDER BY x."started_at"`,
      since, l.feedSince, sdrs, now,
    );
    if (rows.length) {
      // Finished items come back only for a call newer than when they were finished.
      for (const r of rows) {
        const n = await db.callListItem.updateMany({
          where: { listId: l.id, contactId: r.contact_id, state: { in: ["DONE", "SKIPPED"] }, doneAt: { lt: r.started_at } },
          // createdAt = when it (re)joined the pool: only a call answered after that takes it out again.
          data: { state: "PENDING", attempts: 0, retryAt: null, doneAt: null, doneById: null, createdAt: r.started_at },
        });
        out.reopened += n.count;
      }
      const added = await addItems(db, l.id, rows.map((r) => r.contact_id));
      out.added += added.added;
    }
    // Someone got through: the number leaves the pool.
    const removed = await db.$executeRawUnsafe(
      `UPDATE "call_list_items" i SET "state" = 'REMOVED', "updated_at" = $2
       FROM "contacts" ct
       WHERE i."list_id" = $1::uuid AND i."state" = 'PENDING' AND ct."id" = i."contact_id"
         AND EXISTS (SELECT 1 FROM "calls" c WHERE c."phone_e164" = ct."phone_e164" AND c."started_at" > i."created_at"
           AND c."direction" IN ('OUTGOING', 'INCOMING') AND NOT ${notAnswered("c")})`,
      l.id, now,
    );
    out.removed += removed;
  }
  return out;
}
