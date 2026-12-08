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
  Leads: ["Full_Name", "First_Name", "Last_Name", "Company", "Phone", "Mobile", "Modified_Time"],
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

export async function zohoNameIndex(client: ZohoClient): Promise<{ index: Map<string, ZohoNameMatch>; read: number }> {
  const index = new Map<string, ZohoNameMatch>();
  let read = 0;
  for (const module of ["Contacts", "Leads"] as const) {
    for await (const page of client.allRecords(module, FIELDS[module])) {
      read += page.length;
      for (const r of page) {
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
  return { index, read };
}

export interface FillNamesResult {
  at: string;
  zohoRecords: number;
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
