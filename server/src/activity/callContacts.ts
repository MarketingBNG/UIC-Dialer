import { Prisma } from "../generated/prisma/client.js";
import type { Db } from "../db.js";

/**
 * Every called number is a contact (source "call"). Only fills gaps: a name the contact doesn't have yet, an owner when
 * it has none, a newer lastActivityAt. Never touches status, follow-ups, lead status, tags or Zoho, and never creates
 * tasks, lead events or notifications.
 *
 * Skipped: numbers shorter than 10 digits, our own SIM numbers (staff/colleagues, device_sims.number), numbers any rep
 * saved as "BNG …" (colleagues without the app), numbers on the
 * DNC list (an existing DNC contact stays as it is) and any user's excluded (personal) numbers.
 */

/** Reps save colleagues as "BNG <name>" (the group's prefix); on prod every such number is staff. Clients use "UIC …". */
const STAFF_NAME_RE = "^\\s*bng\\M";

const key = (col: string) => `right(regexp_replace(${col}, '\\D', '', 'g'), 10)`;

/** SQL condition on a calls alias: this call's number may become / update a contact. */
export const callContactAllowedSql = (alias: string) =>
  Prisma.raw(`${alias}."phone_e164" IS NOT NULL
  AND length(regexp_replace(${alias}."phone_e164", '\\D', '', 'g')) >= 10
  AND NOT EXISTS (SELECT 1 FROM "device_sims" s WHERE s."number" IS NOT NULL AND ${key('s."number"')} = ${key(`${alias}."phone_e164"`)})
  AND NOT EXISTS (SELECT 1 FROM "calls" k WHERE k."phone_e164" = ${alias}."phone_e164" AND k."contact_name" ~* '${STAFF_NAME_RE}')
  AND NOT EXISTS (SELECT 1 FROM "dnc_numbers" d WHERE d."key" = ${key(`${alias}."phone_e164"`)})
  AND NOT EXISTS (SELECT 1 FROM "users" u2, unnest(u2."excluded_numbers") x WHERE ${key("x")} = ${key(`${alias}."phone_e164"`)})`);

const ON_CONFLICT = Prisma.raw(`ON CONFLICT ("phone_e164") DO UPDATE SET
  "name" = COALESCE(NULLIF(btrim("contacts"."name"), ''), EXCLUDED."name"),
  "owner_id" = COALESCE("contacts"."owner_id", EXCLUDED."owner_id"),
  "last_activity_at" = GREATEST("contacts"."last_activity_at", EXCLUDED."last_activity_at"),
  "updated_at" = now()
WHERE (NULLIF(btrim("contacts"."name"), '') IS NULL AND EXCLUDED."name" IS NOT NULL)
   OR ("contacts"."owner_id" IS NULL AND EXCLUDED."owner_id" IS NOT NULL)
   OR "contacts"."last_activity_at" IS NULL
   OR "contacts"."last_activity_at" < EXCLUDED."last_activity_at"`);

/** Creates or fills the contact for one call. Returns 1 when a row was written. Never throws into the upload path. */
export async function contactFromCall(db: Db, callId: string): Promise<number> {
  return db.$executeRaw`
    INSERT INTO "contacts" ("id", "phone_e164", "name", "owner_id", "last_activity_at", "source", "updated_at")
    SELECT gen_random_uuid(), c."phone_e164", NULLIF(btrim(c."contact_name"), ''), CASE WHEN u."active" THEN c."user_id" END,
           c."started_at", 'call', now()
    FROM "calls" c JOIN "users" u ON u."id" = c."user_id"
    WHERE c."id" = ${callId}::uuid AND ${callContactAllowedSql("c")}
    ${ON_CONFLICT}`;
}

export const BACKFILL_KEY = "backfill:contacts-from-calls";
const BATCH = 1000;

/**
 * One-time backfill from existing calls, in batches of numbers. Owner = the active user with the most calls to the
 * number; name = the newest non-empty name a rep's phone had. Idempotent; marked done in alert_states.
 */
export async function backfillContactsFromCalls(
  db: Db,
  log: (msg: string) => void = () => {},
  opts: { force?: boolean } = {},
): Promise<{ numbers: number; written: number } | null> {
  if (!opts.force && (await db.alertState.findUnique({ where: { key: BACKFILL_KEY } }))) return null;
  const phones = (
    await db.$queryRaw<{ p: string }[]>`SELECT DISTINCT "phone_e164" AS p FROM "calls" WHERE "phone_e164" IS NOT NULL ORDER BY 1`
  ).map((r) => r.p);
  let written = 0;
  for (let i = 0; i < phones.length; i += BATCH) {
    const chunk = phones.slice(i, i + BATCH);
    written += await db.$executeRaw`
      INSERT INTO "contacts" ("id", "phone_e164", "name", "owner_id", "last_activity_at", "source", "updated_at")
      SELECT gen_random_uuid(), a.phone, a.name, a.owner, a.last_at, 'call', now()
      FROM (
        SELECT c."phone_e164" AS phone,
               max(c."started_at") AS last_at,
               (array_agg(NULLIF(btrim(c."contact_name"), '') ORDER BY c."started_at" DESC)
                  FILTER (WHERE NULLIF(btrim(c."contact_name"), '') IS NOT NULL))[1] AS name,
               mode() WITHIN GROUP (ORDER BY c."user_id") FILTER (WHERE u."active") AS owner
        FROM "calls" c JOIN "users" u ON u."id" = c."user_id"
        WHERE c."phone_e164" = ANY(${chunk}::text[]) AND ${callContactAllowedSql("c")}
        GROUP BY c."phone_e164"
      ) a
      ${ON_CONFLICT}`;
  }
  await db.alertState.createMany({ data: [{ key: BACKFILL_KEY, resolvedAt: new Date() }], skipDuplicates: true });
  log(`contacts from calls backfill: ${phones.length} numbers, ${written} contacts created or filled`);
  return { numbers: phones.length, written };
}
