import type { Db } from "../db.js";
import { numberKey } from "../privacy/clientNumbers.js";
import type { ZohoClient, ZohoModule, ZohoRecord } from "./zoho.js";

/**
 * Fills dialer contacts that have no name (or only a number as a name) with the name and company of the Zoho
 * Contact or Lead with the same number (last 10 digits). Zoho Contacts win over Leads, then the newest record.
 * Names already in the dialer are never changed. Reads Zoho in pages of 200 (about 180 requests for 36k records).
 */

const FIELDS: Record<ZohoModule, string[]> = {
  Contacts: ["Full_Name", "First_Name", "Last_Name", "Account_Name", "Phone", "Mobile", "Home_Phone", "Other_Phone", "Modified_Time"],
  Leads: ["Full_Name", "First_Name", "Last_Name", "Company", "Phone", "Mobile", "Modified_Time", "Lead_Status", "Lead_Source"],
};
const PHONE_FIELDS = ["Phone", "Mobile", "Home_Phone", "Other_Phone"];

/** A real name: has a letter (the dialer's own "unknown number" Leads are named after the number). */
export const isRealName = (v: unknown): v is string => typeof v === "string" && /\p{L}/u.test(v) && v.trim().length > 0;

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

export interface ZohoNameMatch {
  name: string;
  company: string | null;
  module: ZohoModule;
  modified: number;
}

export function nameOf(module: ZohoModule, r: ZohoRecord): ZohoNameMatch | null {
  const full = str(r.Full_Name) ?? [str(r["First_Name"]), str(r.Last_Name)].filter(Boolean).join(" ");
  if (!isRealName(full)) return null;
  const acc = r["Account_Name"];
  const company = module === "Leads" ? str(r["Company"]) : str(typeof acc === "object" && acc ? (acc as { name?: unknown }).name : acc);
  return { name: full.slice(0, 200), company: company && isRealName(company) ? company.slice(0, 200) : null, module, modified: Date.parse(r.Modified_Time ?? "") || 0 };
}

/** Keeps the better of two matches for one number: Contacts before Leads, then the newer one. */
export const better = (a: ZohoNameMatch | undefined, b: ZohoNameMatch) =>
  !a || (a.module === b.module ? b.modified > a.modified : b.module === "Contacts") ? b : a;

/** The newest Zoho Lead for a number: its Lead Status and Lead Source. */
export interface ZohoLeadInfo {
  status: string | null;
  source: string | null;
  modified: number;
}

export async function zohoNameIndex(
  client: ZohoClient,
): Promise<{ index: Map<string, ZohoNameMatch>; statuses: Map<string, ZohoLeadInfo>; read: number }> {
  const index = new Map<string, ZohoNameMatch>();
  // Number -> Lead Status and Lead Source of the newest Zoho Lead with it.
  const statuses = new Map<string, ZohoLeadInfo>();
  let read = 0;
  for (const module of ["Contacts", "Leads"] as const) {
    for await (const page of client.allRecords(module, FIELDS[module])) {
      read += page.length;
      for (const r of page) {
        const status = module === "Leads" ? str(r["Lead_Status"]) : null;
        const source = module === "Leads" ? str(r["Lead_Source"]) : null;
        if (status || source) {
          const modified = Date.parse(r.Modified_Time ?? "") || 0;
          for (const f of PHONE_FIELDS) {
            const v = r[f];
            const key = typeof v === "string" ? numberKey(v) : "";
            if (key.length < 6) continue;
            const had = statuses.get(key);
            if (!had || modified > had.modified) statuses.set(key, { status: status?.slice(0, 100) ?? null, source: source?.slice(0, 100) ?? null, modified });
          }
        }
        const m = nameOf(module, r);
        if (!m) continue;
        for (const f of PHONE_FIELDS) {
          const v = r[f];
          if (typeof v !== "string") continue;
          const key = numberKey(v);
          if (key.length < 6) continue;
          index.set(key, better(index.get(key), m));
        }
      }
    }
  }
  return { index, statuses, read };
}

/** Every contact takes Zoho's Lead Status and Lead Source for its number (null when no Zoho Lead has it). Returns how many changed. */
export async function fillZohoStatuses(db: Db, statuses: Map<string, { status: string | null; source?: string | null }>): Promise<number> {
  const rows = await db.$queryRaw<{ id: string; phone: string; cur: string | null; src: string | null }[]>`
    select id::text, phone_e164 as phone, zoho_lead_status as cur, zoho_lead_source as src from contacts`;
  const ids: string[] = [];
  const vals: (string | null)[] = [];
  const srcs: (string | null)[] = [];
  for (const r of rows) {
    const m = statuses.get(numberKey(r.phone));
    const v = m?.status ?? null;
    const src = m?.source ?? null;
    if (v === r.cur && src === r.src) continue;
    ids.push(r.id);
    vals.push(v);
    srcs.push(src);
  }
  let n = 0;
  for (let i = 0; i < ids.length; i += 1000) {
    n += await db.$executeRaw`
      update contacts c set zoho_lead_status = v.s, zoho_lead_source = v.src
      from unnest(${ids.slice(i, i + 1000)}::uuid[], ${vals.slice(i, i + 1000)}::text[], ${srcs.slice(i, i + 1000)}::text[]) as v(id, s, src)
      where c.id = v.id`;
  }
  return n;
}

export interface FillNamesResult {
  at: string;
  zohoRecords: number;
  /** Contacts whose Zoho Lead Status changed in this pass. */
  statusesChanged?: number;
  withoutName: number;
  filled: number;
}

/** Contacts without a real name whose number is in the index get its name (and company when they have none). */
export async function fillNames(db: Db, index: Map<string, ZohoNameMatch>, now = new Date()): Promise<Omit<FillNamesResult, "zohoRecords">> {
  const rows = await db.$queryRaw<{ id: string; phone: string }[]>`
    select id::text, phone_e164 as phone from contacts where name is null or name !~ '[[:alpha:]]'`;
  const ids: string[] = [];
  const names: string[] = [];
  const companies: (string | null)[] = [];
  for (const r of rows) {
    const m = index.get(numberKey(r.phone));
    if (!m) continue;
    ids.push(r.id);
    names.push(m.name);
    companies.push(m.company);
  }
  let filled = 0;
  for (let i = 0; i < ids.length; i += 1000) {
    filled += await db.$executeRaw`
      update contacts c set name = v.name, company = coalesce(nullif(c.company, ''), v.company), updated_at = now()
      from unnest(${ids.slice(i, i + 1000)}::uuid[], ${names.slice(i, i + 1000)}::text[], ${companies.slice(i, i + 1000)}::text[]) as v(id, name, company)
      where c.id = v.id and (c.name is null or c.name !~ '[[:alpha:]]')`;
  }
  return { at: now.toISOString(), withoutName: rows.length, filled };
}
