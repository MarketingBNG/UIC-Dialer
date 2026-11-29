import type { Db } from "../db.js";
import type { Call } from "../generated/prisma/client.js";
import { ZohoError, type ZohoClient } from "../crm/zoho.js";
import { isNotFound } from "../crm/sync.js";
import { toE164 } from "../phone.js";
import { moveOnto } from "./dedupe.js";

/**
 * Repair of recordings attached to the wrong call (old app CallLogMatcher, fixed by NAME_SLACK_MS).
 * Signature: a recording row r without call_log_key sharing user + started_at with exactly one call-log row k,
 * having copied k's number/time/duration. The file name ("Name(number)_YYYYMMDDHHMMSS.ext", IST) says which call
 * a recording really belongs to. The transcript always stays with its file; metadata moves:
 * - r's file fits k but k's file does not: r takes k's call_log_key and k becomes the wrong row ("swap");
 * - the wrong row w moves onto an existing call-log row without a file for its number/time ("move", n deleted),
 *   else (different number only) gets its number/time from the file name ("meta").
 * Zoho Calls/Notes w logged on the wrong lead are deleted first, then w is re-queued for sync.
 * Anything unclear is left alone. Off unless REPAIR_MISATTACHED=true.
 */
const IST_MS = 5.5 * 3600_000;
const SLACK_MS = 30_000;
/** Name-only file whose name can't be resolved: a call-log row starting this close to the file time. */
const NEAR_MS = 120_000;
const MAX_PAIRS = 2000;
const MAX_FIXES = 500;

export interface NameInfo {
  /** null for Samsung names that carry a contact name instead of the number. */
  digits: string | null;
  e164: string | null;
  contactName: string | null;
  at: Date;
}

const NAME_RE = /^(.*?)\s?\((\+?\d{7,15})\)_(20\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.[a-z0-9]{2,5}$/i;
// "Call ", "Call recording " or no prefix; the label is a number or a contact name (may hold dots/spaces).
const SAMSUNG_RE = /^(?:Call(?: recording)?\s+)?(.+?)_(\d{2})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.[a-z0-9]{2,5}$/i;

/**
 * IST time plus number and/or contact name from the two recorder shapes seen in prod; null for anything else:
 *   "UIC Nilesh Sangh(00919251026409)_20260131152111.mp3", "7395984590(7395984590)_20260130144751.mp3"
 *   Samsung "Call +918658050611_260930_111641.m4a" / "Call Mahendra Kumar Bookan_260905_104551.m4a" (name only),
 *   "Call recording Ravi_260905_104551.m4a", "Ravi.Kumar.Jain_260905_104551.m4a" (name only).
 */
export function parseCallName(name: string | null, region: string): NameInfo | null {
  const t = name?.trim() ?? "";
  let label: string;
  let num: string | null;
  let parts: number[];
  const a = NAME_RE.exec(t);
  const b = a ? null : SAMSUNG_RE.exec(t);
  if (a) {
    label = a[1]!.trim();
    num = a[2]!;
    parts = a.slice(3).map(Number);
  } else if (b) {
    const who = b[1]!.trim();
    const isNum = /^\+?\d{7,15}$/.test(who);
    label = isNum ? "" : who;
    num = isNum ? who : null;
    parts = b.slice(2).map(Number);
    parts[0] = 2000 + parts[0]!;
  } else return null;
  const [y, mo, d, h, mi, s] = parts as [number, number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const e164 = num ? toE164(num, region) : null;
  if (num && !e164) return null;
  return {
    digits: num,
    e164: e164 ?? null,
    contactName: label && /[a-z]/i.test(label) ? label : null,
    at: new Date(Date.UTC(y, mo - 1, d, h, mi, s) - IST_MS),
  };
}

export const nameKey = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export const last10 = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "").slice(-10);

/** The file-name time falls inside the call (30 s slack each side). */
export function fitsCall(at: Date, startedAt: Date, durationS: number | null): boolean {
  const t = at.getTime();
  const s = startedAt.getTime();
  return t >= s - SLACK_MS && t <= s + (durationS ?? 0) * 1000 + SLACK_MS;
}

export interface CallRow {
  id: string;
  phoneRaw: string | null;
  phoneE164: string | null;
  startedAt: Date;
  durationS: number | null;
  originalName: string | null;
  hasFile: boolean;
  callLogKey: string | null;
}

/** Does this row's own file name agree with the row? null when the name can't be read. */
export function rowFits(
  row: CallRow,
  region: string,
  info: NameInfo | null = parseCallName(row.originalName, region),
): { info: NameInfo; ok: boolean; sameNumber: boolean } | null {
  if (!info) return null;
  // Name-only files: the number is unknown, so only the time can disagree.
  const sameNumber = info.e164 ? last10(info.e164) === last10(row.phoneE164 ?? row.phoneRaw) : true;
  return { info, sameNumber, ok: sameNumber && fitsCall(info.at, row.startedAt, row.durationS) };
}

export type PairOutcome =
  | { kind: "fix"; wrong: CallRow; info: NameInfo; sameNumber: boolean; giveKeyTo?: CallRow }
  | { kind: "skip"; reason: "unparsed" | "both_fit" | "keyed_unparsed" | "keyed_no_file" };

/** r: recording without call_log_key; k: the call-log row sharing its started_at. */
export function classifyPair(
  r: CallRow,
  k: CallRow,
  region: string,
  infos: Map<string, NameInfo | null> = new Map(),
): PairOutcome {
  const parsed = (row: CallRow) => (infos.has(row.id) ? infos.get(row.id)! : parseCallName(row.originalName, region));
  const rf = rowFits(r, region, parsed(r));
  if (!rf) return { kind: "skip", reason: "unparsed" };
  if (!rf.ok) return { kind: "fix", wrong: r, info: rf.info, sameNumber: rf.sameNumber };
  if (!k.hasFile) return { kind: "skip", reason: "keyed_no_file" };
  const kf = rowFits(k, region, parsed(k));
  if (!kf) return { kind: "skip", reason: "keyed_unparsed" };
  if (kf.ok) return { kind: "skip", reason: "both_fit" };
  return { kind: "fix", wrong: k, info: kf.info, sameNumber: kf.sameNumber, giveKeyTo: r };
}

export interface Candidate {
  id: string;
  startedAt: Date;
  durationS: number | null;
  hasFile: boolean;
  contactName?: string | null;
}

export type Fix =
  | { kind: "move"; target: string }
  | { kind: "meta" }
  | { kind: "skip"; reason: "ambiguous" | "same_number_no_target" | "name_only_no_target" };

/**
 * candidates: call-log rows of the same user near the file time, with the file's number (or, for a name-only
 * file, any number: rows whose contact name equals the file's name, else the one row starting within 2 min).
 */
export function chooseFix(info: NameInfo, sameNumber: boolean, candidates: Candidate[]): Fix {
  const fit = candidates.filter(
    (c) => fitsCall(info.at, c.startedAt, c.durationS) && (info.e164 || (info.contactName && nameKey(c.contactName) === nameKey(info.contactName))),
  );
  if (!info.e164) {
    if (fit.length === 1 && !fit[0]!.hasFile) return { kind: "move", target: fit[0]!.id };
    if (fit.length) return { kind: "skip", reason: "ambiguous" };
    // A row named after someone else is a different call, however close in time.
    const near = candidates.filter(
      (c) =>
        Math.abs(c.startedAt.getTime() - info.at.getTime()) <= NEAR_MS &&
        (!c.contactName || !info.contactName || nameKey(c.contactName) === nameKey(info.contactName)),
    );
    if (near.length === 1 && !near[0]!.hasFile) return { kind: "move", target: near[0]!.id };
    return near.length ? { kind: "skip", reason: "ambiguous" } : { kind: "skip", reason: "name_only_no_target" };
  }
  if (fit.some((c) => c.hasFile) || fit.length > 1) return { kind: "skip", reason: "ambiguous" };
  if (fit.length === 1) return { kind: "move", target: fit[0]!.id };
  return sameNumber ? { kind: "skip", reason: "same_number_no_target" } : { kind: "meta" };
}

export type ZohoDeleter = Pick<ZohoClient, "request">;

export interface RepairOptions {
  region: string;
  /** Needed for rows already logged to Zoho; without it those rows are skipped. */
  zoho?: ZohoDeleter;
  now?: Date;
}

export interface RepairReport {
  pairs: number;
  meta: number;
  move: number;
  swap: number;
  skipped: Record<string, number>;
  zohoCallsDeleted: number;
  zohoNotesDeleted: number;
  samples: { id: string; action: string; before: string; after: string }[];
}

/** Deletes one Zoho record; true when gone (deleted now or already missing). */
async function zohoDelete(zoho: ZohoDeleter, module: "Calls" | "Notes", id: string): Promise<boolean> {
  try {
    const r = await zoho.request<{ data?: { status?: string; code?: string }[] }>("DELETE", `${module}/${id}`);
    const row = r?.data?.[0];
    return !row || row.status === "success" || row.code === "INVALID_DATA";
  } catch (err) {
    return isNotFound(err) || (err instanceof ZohoError && err.code === "INVALID_DATA");
  }
}

type FullRow = Call & { hasFile: boolean };

/**
 * Name-only file: the one number this rep's call-log rows or contacts carry under that name (case, spaces and
 * punctuation ignored). The info is returned with that number, or unchanged when none or several match.
 */
async function resolveName(db: Db, userId: string, info: NameInfo, region: string): Promise<NameInfo> {
  if (info.e164 || !info.contactName) return info;
  const key = nameKey(info.contactName);
  // Phone labels, not people: many numbers share them.
  if (!key || /^(suspected spam|spam|unknown|private number|no caller id)$/.test(key)) return info;
  const rows = await db.$queryRaw<{ d: string }[]>`
    SELECT DISTINCT d FROM (
      SELECT right(regexp_replace(coalesce(phone_e164, phone_raw, ''), '[^0-9]', '', 'g'), 10) AS d FROM calls
      WHERE user_id = ${userId}::uuid AND call_log_key IS NOT NULL AND contact_name IS NOT NULL
        AND btrim(regexp_replace(lower(contact_name), '[^a-z0-9]+', ' ', 'g')) = ${key}
      UNION ALL
      SELECT right(regexp_replace(ct.phone_e164, '[^0-9]', '', 'g'), 10) FROM contacts ct
      WHERE ct.name IS NOT NULL AND btrim(regexp_replace(lower(ct.name), '[^a-z0-9]+', ' ', 'g')) = ${key}
        AND (ct.owner_id = ${userId}::uuid OR EXISTS (SELECT 1 FROM calls c WHERE c.user_id = ${userId}::uuid AND c.phone_e164 = ct.phone_e164))
    ) x WHERE length(d) = 10`;
  if (rows.length !== 1) return info;
  const e164 = toE164(rows[0]!.d, region);
  return e164 ? { ...info, digits: rows[0]!.d, e164 } : info;
}

async function loadRows(db: Db, ids: string[]): Promise<Map<string, FullRow>> {
  const rows = await db.call.findMany({ where: { id: { in: ids } } });
  return new Map(rows.map((c) => [c.id, { ...c, hasFile: c.filePath !== null }]));
}

const fmt = (r: { phoneE164: string | null; startedAt: Date; durationS: number | null }) =>
  `${r.phoneE164 ?? "-"} ${r.startedAt.toISOString()} ${r.durationS ?? "-"}s`;

/** One bounded, idempotent pass. One transaction per pair; Zoho deletes happen just before it. */
export async function repairMisattached(db: Db, o: RepairOptions): Promise<RepairReport> {
  const now = o.now ?? new Date();
  const rep: RepairReport = { pairs: 0, meta: 0, move: 0, swap: 0, skipped: {}, zohoCallsDeleted: 0, zohoNotesDeleted: 0, samples: [] };
  const skip = (reason: string) => (rep.skipped[reason] = (rep.skipped[reason] ?? 0) + 1);
  const pairs = await db.$queryRaw<{ r: string; k: string }[]>`
    SELECT r.id AS r, k.id AS k FROM calls r
    JOIN calls k ON k.user_id = r.user_id AND k.started_at = r.started_at AND k.id <> r.id AND k.call_log_key IS NOT NULL
    WHERE r.call_log_key IS NULL AND r.file_path IS NOT NULL AND r.status <> 'PENDING_UPLOAD'
      AND (SELECT count(*) FROM calls k2 WHERE k2.user_id = r.user_id AND k2.started_at = r.started_at AND k2.call_log_key IS NOT NULL) = 1
    ORDER BY r.started_at, r.id
    LIMIT ${MAX_PAIRS}`;
  rep.pairs = pairs.length;
  const used = new Set<string>();
  for (const p of pairs) {
    if (rep.meta + rep.move >= MAX_FIXES) break;
    if (used.has(p.r) || used.has(p.k)) { skip("already_handled"); continue; }
    const rows = await loadRows(db, [p.r, p.k]);
    const r = rows.get(p.r);
    const k = rows.get(p.k);
    if (!r || !k || r.callLogKey || !k.callLogKey || r.startedAt.getTime() !== k.startedAt.getTime()) { skip("changed"); continue; }
    const infos = new Map<string, NameInfo | null>();
    for (const row of [r, k]) {
      const info = parseCallName(row.originalName, o.region);
      infos.set(row.id, info && (await resolveName(db, row.userId, info, o.region)));
    }
    const c = classifyPair(r, k, o.region, infos);
    if (c.kind === "skip") { skip(c.reason); continue; }
    const w = c.wrong as FullRow;
    const lo = new Date(c.info.at.getTime() - 6 * 3600_000);
    const hi = new Date(c.info.at.getTime() + NEAR_MS);
    const cands = (
      await db.$queryRaw<{ id: string; started_at: Date; duration_s: number | null; has_file: boolean; contact_name: string | null }[]>`
        SELECT id, started_at, duration_s, file_path IS NOT NULL AS has_file, contact_name FROM calls
        WHERE user_id = ${w.userId}::uuid AND call_log_key IS NOT NULL AND id <> ${w.id}::uuid AND id <> ${r.id}::uuid
          AND started_at BETWEEN ${lo} AND ${hi}
          AND (${c.info.e164 === null} OR right(regexp_replace(coalesce(phone_e164, phone_raw, ''), '[^0-9]', '', 'g'), 10) = ${last10(c.info.e164)})`
    ).map((x) => ({ id: x.id, startedAt: x.started_at, durationS: x.duration_s, hasFile: x.has_file, contactName: x.contact_name }));
    const fix = chooseFix(c.info, c.sameNumber, cands);
    if (fix.kind === "skip") { skip(fix.reason); continue; }
    if (fix.kind === "move" && used.has(fix.target)) { skip("target_taken"); continue; }

    // Zoho: remove what w logged on the wrong lead (ids no other row shares).
    if (w.crmCallId || w.crmNoteId) {
      if (!o.zoho) { skip("needs_zoho"); continue; }
      let ok = true;
      for (const [module, id] of [["Calls", w.crmCallId], ["Notes", w.crmNoteId]] as const) {
        if (!id) continue;
        const shared = await db.call.count({ where: { id: { not: w.id }, OR: [{ crmCallId: id }, { crmNoteId: id }] } });
        if (shared) continue;
        if (await zohoDelete(o.zoho, module, id)) {
          if (module === "Calls") rep.zohoCallsDeleted++;
          else rep.zohoNotesDeleted++;
          await db.call.update({ where: { id: w.id }, data: module === "Calls" ? { crmCallId: null } : { crmNoteId: null } });
        } else ok = false;
      }
      if (!ok) { skip("zoho_delete_failed"); continue; }
    }

    const done = await db.$transaction(async (tx) => {
      // Re-check under lock: nothing moved since we looked.
      const lock = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM calls WHERE id IN (${r.id}::uuid, ${k.id}::uuid) AND started_at = ${r.startedAt}
          AND ((id = ${r.id}::uuid AND call_log_key IS NULL) OR (id = ${k.id}::uuid AND call_log_key = ${k.callLogKey}))
        FOR UPDATE`;
      if (lock.length !== 2) return false;
      let inherit: Record<string, unknown> | null = null;
      if (fix.kind === "move") {
        const [n] = await tx.$queryRaw<{ ok: number }[]>`
          SELECT 1 AS ok FROM calls WHERE id = ${fix.target}::uuid AND file_path IS NULL AND call_log_key IS NOT NULL FOR UPDATE`;
        if (!n) return false;
        const t = await tx.call.findUniqueOrThrow({ where: { id: fix.target } });
        if (t.crmCallId) {
          inherit = {
            crmStatus: t.crmStatus, crmCallId: t.crmCallId, crmNoteId: t.crmNoteId, crmRecordModule: t.crmRecordModule,
            crmRecordId: t.crmRecordId, crmSyncedAt: t.crmSyncedAt, crmSyncError: null, crmAttempts: 0,
            crmNextAttemptAt: null, crmLockedUntil: null, crmQueuedAt: now,
          };
        }
      }
      if (c.giveKeyTo) {
        await tx.call.update({ where: { id: k.id }, data: { callLogKey: null } });
        await tx.call.update({ where: { id: r.id }, data: { callLogKey: k.callLogKey, direction: k.direction, logType: k.logType, via: k.via } });
      }
      if (fix.kind === "move") {
        await moveOnto(tx, w.id, fix.target);
      } else {
        await tx.call.update({
          where: { id: w.id },
          data: {
            callLogKey: null, phoneRaw: c.info.digits, phoneE164: c.info.e164, contactName: c.info.contactName,
            startedAt: c.info.at, durationS: null, direction: "UNKNOWN", logType: null, via: null,
          },
        });
      }
      if (inherit) await tx.call.update({ where: { id: w.id }, data: inherit });
      else if (w.crmStatus || w.crmCallId || w.crmNoteId) {
        await tx.call.update({
          where: { id: w.id },
          data: {
            crmStatus: null, crmCallId: null, crmNoteId: null, crmRecordModule: null, crmRecordId: null, crmSyncedAt: null,
            crmSyncError: null, crmAttempts: 0, crmNextAttemptAt: null, crmLockedUntil: null, crmQueuedAt: now,
          },
        });
      }
      return true;
    });
    if (!done) { skip("changed"); continue; }
    used.add(r.id).add(k.id);
    if (fix.kind === "move") { used.add(fix.target); rep.move++; } else rep.meta++;
    if (c.giveKeyTo) rep.swap++;
    const action = `${fix.kind}${c.giveKeyTo ? "+swap" : ""}${c.info.contactName && !parseCallName(w.originalName, o.region)?.e164 ? "+name" : ""}`;
    if (rep.samples.filter((x) => x.action === action).length < 10) {
      const after = await db.call.findUnique({ where: { id: w.id } });
      rep.samples.push({
        id: w.id,
        action,
        before: `${fmt(w)} file=${w.originalName}`,
        after: after ? fmt(after) : "(gone)",
      });
    }
  }
  return rep;
}
