import type { Db } from "../db.js";
import { SALES_OS_SOURCE } from "../salesos/sync.js";
import { callContactAllowedSql } from "./callContacts.js";

/**
 * Customers that could fall between two people (23 Dec 2026: a caller to one rep's phone, worked by a colleague, under
 * the first rep's name and not in Zoho). Only shown to managers and counted in the daily report: nobody's owner changes
 * by itself. Staff SIMs, "BNG …" colleagues, personal and do-not-call numbers are left out.
 */
export interface OwnerMixup {
  contactId: string;
  name: string | null;
  phoneE164: string;
  ownerId: string;
  owner: string;
  workerId: string;
  worker: string;
  /** Answered calls the colleague had with them in the period, and the latest. */
  calls: number;
  lastAt: Date;
}
export interface NotInZoho {
  contactId: string;
  name: string | null;
  phoneE164: string;
  /** Who marked them Interested last, and when. */
  by: string;
  at: Date;
}
export interface OwnerCheckOpts {
  /** Look back this many days. */
  days: number;
  /** Answered calls a colleague needs before it counts. */
  minCalls: number;
  /** Only customers one of these people owns (as contactScope: a manager sees their department's); null = everyone. */
  userIds?: string[] | null;
}
/** A pick-up shorter than this isn't a conversation. */
const TALK_S = 20;
const DAY = 24 * 3600_000;
export const OWNER_CHECK_MAX = 100;

/** Contacts a colleague has talked to at least minCalls times since the owner's last answered call (or "Keep owner"). */
export async function ownerMixups(db: Db, o: OwnerCheckOpts, now = new Date()): Promise<OwnerMixup[]> {
  const since = new Date(now.getTime() - o.days * DAY);
  const ids = o.userIds ?? null;
  return db.$queryRaw<OwnerMixup[]>`
    WITH worked AS (
      SELECT ct.id, ct.name, ct.phone_e164, ct.owner_id, c.user_id, count(*)::int AS calls, max(c.started_at) AS last_at
      FROM contacts ct JOIN calls c ON c.phone_e164 = ct.phone_e164 JOIN users wu ON wu.id = c.user_id AND wu.active
      WHERE c.started_at >= ${since} AND c.duration_s >= ${TALK_S} AND c.direction IN ('INCOMING', 'OUTGOING')
        AND ct.owner_id IS NOT NULL AND c.user_id <> ct.owner_id
        AND (ct.owner_confirmed_at IS NULL OR c.started_at > ct.owner_confirmed_at)
        AND (${ids}::uuid[] IS NULL OR ct.owner_id = ANY(${ids}::uuid[]))
        AND NOT EXISTS (
          SELECT 1 FROM calls oc WHERE oc.phone_e164 = ct.phone_e164 AND oc.user_id = ct.owner_id
            AND oc.started_at > c.started_at AND oc.duration_s >= ${TALK_S})
      GROUP BY ct.id, c.user_id
      HAVING count(*) >= ${o.minCalls}
    ), latest AS (SELECT DISTINCT ON (id) * FROM worked ORDER BY id, last_at DESC)
    SELECT w.id::text AS "contactId", w.name, w.phone_e164 AS "phoneE164", w.owner_id::text AS "ownerId", coalesce(ow.name, ow.email) AS owner,
      w.user_id::text AS "workerId", coalesce(u.name, u.email) AS worker, w.calls, w.last_at AS "lastAt"
    FROM latest w JOIN users ow ON ow.id = w.owner_id JOIN users u ON u.id = w.user_id
    WHERE ${callContactAllowedSql("w")}
    ORDER BY w.last_at DESC LIMIT ${OWNER_CHECK_MAX}`;
}

/**
 * Customers whose status is Interested (marked so in the period) that Zoho didn't have when their latest call was
 * checked. Someone added to Zoho by hand since leaves the list with "Check Zoho now" on their page, once UIC reads their
 * Zoho Lead Status, or at their next call.
 */
export async function interestedNotInZoho(db: Db, o: Pick<OwnerCheckOpts, "days" | "userIds"> & { markedBy?: string }, now = new Date()): Promise<NotInZoho[]> {
  const since = new Date(now.getTime() - o.days * DAY);
  const ids = o.userIds ?? null;
  return db.$queryRaw<NotInZoho[]>`
    SELECT ct.id::text AS "contactId", ct.name, ct.phone_e164 AS "phoneE164", coalesce(u.name, u.email) AS by, a.occurred_at AS at
    FROM contacts ct
    JOIN LATERAL (
      SELECT user_id, occurred_at FROM activities WHERE contact_id = ct.id AND outcome = 'INTERESTED' AND occurred_at >= ${since}
      ORDER BY occurred_at DESC LIMIT 1) a ON true
    JOIN users u ON u.id = a.user_id
    WHERE ct.status = 'INTERESTED' AND ct.crm_record_id IS NULL AND ct.zoho_lead_status IS NULL
      -- "Check Zoho now" found them: quiet until a later check of a call misses them again (deleted in Zoho).
      AND (SELECT c.crm_status = 'NO_MATCH' AND (ct.zoho_found_at IS NULL OR c.crm_synced_at > ct.zoho_found_at)
           FROM calls c WHERE c.phone_e164 = ct.phone_e164 AND c.crm_status IN ('NO_MATCH', 'SYNCED')
           ORDER BY c.started_at DESC LIMIT 1)
      AND NOT EXISTS (
        -- A Sales OS lead is a Zoho lead (same id); other sources keep their own ids.
        SELECT 1 FROM lead_events e JOIN lead_sources ls ON ls.id = e.source_id
        WHERE e.contact_id = ct.id AND ls.name = ${SALES_OS_SOURCE} AND e.status <> 'INVALID')
      AND ${callContactAllowedSql("ct")}
      AND (${ids}::uuid[] IS NULL OR ct.owner_id = ANY(${ids}::uuid[]))
      AND (${o.markedBy ?? null}::uuid IS NULL OR a.user_id = ${o.markedBy ?? null}::uuid)
    ORDER BY a.occurred_at DESC LIMIT ${OWNER_CHECK_MAX}`;
}

/** The daily report's extra lines; empty when there is nothing to sort out. */
export function ownerCheckText(mix: OwnerMixup[], noZoho: NotInZoho[]): string {
  const n = (k: number, one: string, many: string) => `${k >= OWNER_CHECK_MAX ? `${OWNER_CHECK_MAX}+` : k} ${k === 1 ? one : many}`;
  const out: string[] = [];
  if (mix.length) out.push(`${n(mix.length, "customer is", "customers are")} under one person but worked by another.`);
  if (noZoho.length) out.push(`${n(noZoho.length, "customer", "customers")} marked Interested ${noZoho.length === 1 ? "isn't" : "aren't"} in Zoho.`);
  return out.length ? `To sort out (Team page in UIC Dialer): ${out.join(" ")}` : "";
}
