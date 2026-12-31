import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { type Tx, settingsCache, settingsVersion } from "../adminSettings/index.js";

/**
 * Calls between our own people. They are transcribed and translated (and summarised, Settings > AI), nothing more: no
 * coaching, no next call plan, nothing to Zoho. 5% of all scores were on such calls, coached as if a colleague were a
 * customer (31 Dec 2026).
 *
 * A number is internal when an admin or manager said so, when it is a SIM in one of our phones, or when anyone saved
 * it as a colleague: "BNG" in the name, or a job title or team ("Business Consultant UsaIndiaCFO", "Incorp. Team").
 * "UIC ..." and "... USAIndiaCFO" alone are customers. Checked on every saved name in production.
 */
const COLLEAGUE_NAME =
  "(^|[^a-z0-9])bng([^a-z0-9]|$)" +
  "|(business consultant|crm|(^|[^a-z])hr|personal number|(^|[^a-z])official|(^|[^a-z])head)[^a-z].{0,12}usa ?india ?cfo" +
  "|(sales|marketing|compliance|registration|reg\\.?|tax|incorp\\.?|incorporation|finance|vcfo|gst|itr|crm) team([^a-z]|$)" +
  "|office boy";
const colleagueName = new RegExp(COLLEAGUE_NAME, "i");
export const isColleagueName = (name: string | null | undefined) => !!name && colleagueName.test(name);

/** Last 10 digits: the same number whatever its prefix. Null for short codes. */
export function phoneKey(phone: string | null | undefined): string | null {
  const d = (phone ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : null;
}

/** What a summary may say about the other person on the call. */
export const PARTIES = ["CUSTOMER", "COLLEAGUE", "PERSONAL", "UNKNOWN"] as const;

interface Numbers {
  internal: Set<string>;
  /** Marked "not internal" by a person: wins over names, SIMs and the AI. */
  customer: Set<string>;
  /** The internal numbers as they are stored on calls, for SQL filters. */
  phones: string[];
}

const TTL_MS = 5 * 60_000;
let cache: { value: Numbers; at: number; v: number } | null = null;

/** Our own people's numbers. Kept for 5 minutes (a scan of every saved name); a mark or saved setting drops it at once. */
export async function internalNumbers(db: Db | Tx): Promise<Numbers> {
  const v = settingsVersion.n;
  if (cache && cache.v === v && settingsCache.ttlMs > 0 && Date.now() - cache.at < TTL_MS) return cache.value;
  const key = Prisma.raw(`right(regexp_replace("phone_e164", '\\D', '', 'g'), 10)`);
  const [saved, sims, marks] = [
    await db.$queryRaw<{ key: string }[]>`
      WITH d AS MATERIALIZED (
        SELECT DISTINCT "phone_e164", "contact_name" AS "name" FROM "calls" WHERE "phone_e164" IS NOT NULL AND "contact_name" IS NOT NULL
        UNION SELECT "phone_e164", "name" FROM "contacts" WHERE "name" IS NOT NULL
      ), n AS MATERIALIZED (SELECT DISTINCT "name" FROM d), hit AS MATERIALIZED (SELECT "name" FROM n WHERE "name" ~* ${COLLEAGUE_NAME})
      SELECT DISTINCT ${key} AS "key" FROM d JOIN hit USING ("name")`,
    await db.deviceSim.findMany({ where: { number: { not: null } }, select: { number: true } }),
    await db.internalNumber.findMany({ select: { key: true, internal: true } }),
  ];
  const internal = new Set<string>();
  for (const r of saved) if (r.key.length === 10) internal.add(r.key);
  for (const s of sims) {
    const k = phoneKey(s.number);
    if (k) internal.add(k);
  }
  const customer = new Set<string>();
  for (const m of marks) {
    if (m.internal) internal.add(m.key);
    else {
      internal.delete(m.key);
      customer.add(m.key);
    }
  }
  const phones = internal.size
    ? (await db.$queryRaw<{ p: string }[]>`SELECT DISTINCT "phone_e164" AS "p" FROM "calls" WHERE "phone_e164" IS NOT NULL AND ${key} = ANY(${[...internal]})`).map((r) => r.p)
    : [];
  const value = { internal, customer, phones };
  cache = { value, at: Date.now(), v };
  return value;
}

/** INTERNAL: with a colleague. PERSONAL: the summary found neither a customer nor work on it. Null: a normal call. */
export type CallKind = "INTERNAL" | "PERSONAL" | null;
export type KindInput = { phoneE164: string | null; contactName?: string | null; party?: string | null | undefined };

export function callKind(numbers: Numbers, c: KindInput): CallKind {
  const k = phoneKey(c.phoneE164);
  if (k && numbers.customer.has(k)) return null;
  // The call's own name too: a colleague saved a minute ago is not in the kept list yet.
  if ((k && numbers.internal.has(k)) || isColleagueName(c.contactName)) return "INTERNAL";
  return c.party === "COLLEAGUE" ? "INTERNAL" : c.party === "PERSONAL" ? "PERSONAL" : null;
}

/** Same rule for one stored call. */
export async function kindOfCall(db: Db | Tx, callId: string): Promise<CallKind> {
  const c = await db.call.findUnique({ where: { id: callId }, select: { phoneE164: true, contactName: true, transcript: { select: { party: true } } } });
  return c ? callKind(await internalNumbers(db), { ...c, party: c.transcript?.party }) : null;
}

/**
 * Calls list filter: calls with colleagues (true) or the rest (false), by number or by what the summary found. Both are
 * written out: SQL's NOT over an empty number, transcript or answer would drop those calls from the rest.
 */
export async function internalWhere(db: Db, internal: boolean): Promise<Prisma.CallWhereInput> {
  const n = await internalNumbers(db);
  const marked = [...n.customer].map((k) => ({ phoneE164: { endsWith: k } }));
  if (internal) {
    const notMarked: Prisma.CallWhereInput = marked.length ? { OR: [{ phoneE164: null }, { NOT: { OR: marked } }] } : {};
    return { OR: [{ phoneE164: { in: n.phones } }, { AND: [{ transcript: { is: { party: "COLLEAGUE" } } }, notMarked] }] };
  }
  return {
    AND: [
      { OR: [{ phoneE164: null }, { phoneE164: { notIn: n.phones } }] },
      { OR: [{ transcript: { is: null } }, { transcript: { is: { party: null } } }, { transcript: { is: { party: { not: "COLLEAGUE" } } } }, ...marked] },
    ],
  };
}

/**
 * What the summary said about the other person, as kept. Someone who came in as a lead stays a customer: the AI must
 * not take a lead's coaching and call plan away. (Being in Zoho proves nothing: colleagues are in there too.)
 */
export async function partyToKeep(tx: Tx, callId: string, party: string | null | undefined): Promise<string | null> {
  if (party !== "COLLEAGUE" && party !== "PERSONAL") return party ?? null;
  const call = await tx.call.findUnique({ where: { id: callId }, select: { phoneE164: true } });
  if (!call?.phoneE164) return party;
  const lead = await tx.leadEvent.findFirst({ where: { contact: { phoneE164: call.phoneE164 } }, select: { id: true } });
  return lead ? "CUSTOMER" : party;
}
