import { createHash } from "node:crypto";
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
 * When both files fit the shared call (back-to-back calls to one number), the recordings' lengths decide: see
 * decideByLength. Anything unclear is left alone. On by default; admins pause it in Settings > Privacy & data (settings.data.nightlyRepair).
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

/** Estimated audio length within max(5 s, 15%) of a call's duration. */
export function lenMatches(est: number, durationS: number | null): boolean {
  return durationS !== null && Math.abs(est - durationS) <= Math.max(5, 0.15 * durationS);
}

/** Total length error of the chosen pairing must beat the swapped one by this much. */
const LEN_MARGIN_S = 10;

/** File time fits the candidate (and, for a name-only file, the candidate carries that name). */
const timeFits = (info: NameInfo, c: Candidate) =>
  fitsCall(info.at, c.startedAt, c.durationS) &&
  (!!info.e164 || (!!info.contactName && nameKey(c.contactName) === nameKey(info.contactName)));

export type LengthFix = { kind: "fix"; wrongIsK: boolean; target: string } | { kind: "skip"; reason: "length_unknown" | "length_unclear" };

/**
 * Both files (r's and k's) fit call k. Which one is k's? Each file has an estimated audio length (s); the other file
 * must go to a candidate call-log row whose time fits that file's name. One pairing must match both lengths, the
 * swapped pairing must not, it must be the only matching pairing, and its target must have no file.
 * r's own duration is ignored: it was copied from k.
 */
export function decideByLength(
  k: { durationS: number | null },
  r: { info: NameInfo; est: number | null },
  kf: { info: NameInfo; est: number | null },
  candidates: Candidate[],
): LengthFix {
  if (r.est === null || kf.est === null || k.durationS === null) return { kind: "skip", reason: "length_unknown" };
  const dk = k.durationS;
  const opts: Candidate[] = [];
  const wrong: boolean[] = [];
  for (const [keep, moved, wrongIsK] of [[kf.est, r, false], [r.est, kf, true]] as const) {
    if (!lenMatches(keep, dk)) continue;
    for (const c of candidates) {
      if (c.durationS === null || !timeFits(moved.info, c) || !lenMatches(moved.est!, c.durationS)) continue;
      // The swapped pairing (kept file on c, moved file on k) must clearly fail.
      if (lenMatches(keep, c.durationS) && lenMatches(moved.est!, dk)) continue;
      const cost = Math.abs(keep - dk) + Math.abs(moved.est! - c.durationS);
      const swapped = Math.abs(keep - c.durationS) + Math.abs(moved.est! - dk);
      if (swapped - cost < LEN_MARGIN_S) continue;
      opts.push(c);
      wrong.push(wrongIsK);
    }
  }
  if (opts.length !== 1 || opts[0]!.hasFile) return { kind: "skip", reason: "length_unclear" };
  return { kind: "fix", wrongIsK: wrong[0]!, target: opts[0]!.id };
}

/** Transcripts end at the last speech, a little before the audio ends. */
const TX_TAIL_S = 2.5;
/** Fewest correctly matched recordings a device/format needs before its size model is trusted. */
const MIN_MODEL_ROWS = 20;

type SizeModels = Map<string, { a: number; b: number; n: number }>;
const modelKey = (deviceId: string | null, mime: string | null, compressed: boolean) => `${deviceId}|${mime}|${compressed}`;

/**
 * Per device + format (+ compressed or not): file_size ≈ a + b·seconds, fitted on recordings matched by the call
 * log (> 10 s), after dropping rows whose bytes/s is far from that group's median (wrong matches, odd files).
 */
async function loadSizeModels(db: Db): Promise<SizeModels> {
  const rows = await db.$queryRaw<{ device_id: string; mime_type: string | null; cz: boolean; a: number; b: number; n: bigint }[]>`
    WITH base AS (
      SELECT device_id, mime_type, compressed_at IS NOT NULL AS cz, file_size::float8 AS fs, duration_s::float8 AS d FROM calls
      WHERE call_log_key IS NOT NULL AND file_path IS NOT NULL AND file_size > 0 AND duration_s > 10 AND device_id IS NOT NULL
    ), med AS (
      SELECT device_id, mime_type, cz, percentile_cont(0.5) WITHIN GROUP (ORDER BY fs / d) AS m FROM base GROUP BY 1, 2, 3
    )
    SELECT device_id::text, mime_type, cz, regr_intercept(fs, d) AS a, regr_slope(fs, d) AS b, count(*) AS n
    FROM base JOIN med USING (device_id, mime_type, cz) WHERE fs / d BETWEEN 0.5 * m AND 2 * m GROUP BY 1, 2, 3`;
  return new Map(rows.map((x) => [modelKey(x.device_id, x.mime_type, x.cz), { a: Number(x.a), b: Number(x.b), n: Number(x.n) }]));
}

/** Audio length (s): transcript end when transcribed, else from file size; null when neither is trustworthy. */
async function estimateLengths(db: Db, rows: FullRow[], models: SizeModels): Promise<Map<string, number | null>> {
  const ids = rows.map((x) => x.id);
  const tx = await db.$queryRaw<{ call_id: string; e: number | null }[]>`
    SELECT call_id::text, (SELECT max((s->>'end')::float8) FROM jsonb_array_elements(segments) s) AS e FROM transcripts
    WHERE call_id = ANY(${ids}::uuid[]) AND jsonb_typeof(segments) = 'array'`;
  const ends = new Map(tx.map((x) => [x.call_id, x.e === null ? null : Number(x.e)]));
  const out = new Map<string, number | null>();
  for (const row of rows) {
    const end = ends.get(row.id);
    if (end != null && end > 0) {
      out.set(row.id, end + TX_TAIL_S);
      continue;
    }
    const m = models.get(modelKey(row.deviceId, row.mimeType, row.compressedAt !== null));
    const est = m && m.n >= MIN_MODEL_ROWS && m.b > 0 && row.fileSize ? (Number(row.fileSize) - m.a) / m.b : null;
    out.set(row.id, est !== null && est > 0 ? est : null);
  }
  return out;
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
  /** Fixes decided by recording length (both file names fit the shared call). */
  byLength: number;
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
  const rep: RepairReport = { pairs: 0, meta: 0, move: 0, swap: 0, byLength: 0, skipped: {}, zohoCallsDeleted: 0, zohoNotesDeleted: 0, samples: [] };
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
  let models: SizeModels | undefined;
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
    // Call-log rows near a file's time with its number (any number for a name-only file), other than r and k.
    const near = async (info: NameInfo): Promise<Candidate[]> =>
      (
        await db.$queryRaw<{ id: string; started_at: Date; duration_s: number | null; has_file: boolean; contact_name: string | null }[]>`
          SELECT id, started_at, duration_s, file_path IS NOT NULL AS has_file, contact_name FROM calls
          WHERE user_id = ${r.userId}::uuid AND call_log_key IS NOT NULL AND id <> ${k.id}::uuid AND id <> ${r.id}::uuid
            AND started_at BETWEEN ${new Date(info.at.getTime() - 6 * 3600_000)} AND ${new Date(info.at.getTime() + NEAR_MS)}
            AND (${info.e164 === null} OR right(regexp_replace(coalesce(phone_e164, phone_raw, ''), '[^0-9]', '', 'g'), 10) = ${last10(info.e164)})`
      ).map((x) => ({ id: x.id, startedAt: x.started_at, durationS: x.duration_s, hasFile: x.has_file, contactName: x.contact_name }));
    let c = classifyPair(r, k, o.region, infos);
    let fix: Fix;
    let lenNote = "";
    if (c.kind === "skip" && c.reason === "both_fit") {
      // Both file names fit k: the recordings' lengths decide which one is k's and where the other goes.
      const ri = infos.get(r.id)!;
      const ki = infos.get(k.id)!;
      models ??= await loadSizeModels(db);
      const est = await estimateLengths(db, [r, k], models);
      const seen = new Set<string>();
      const cands = [...(await near(ri)), ...(await near(ki))].filter((x) => !seen.has(x.id) && !!seen.add(x.id));
      const d = decideByLength(k, { info: ri, est: est.get(r.id) ?? null }, { info: ki, est: est.get(k.id) ?? null }, cands);
      if (d.kind === "skip") { skip(d.reason); continue; }
      c = d.wrongIsK
        ? { kind: "fix", wrong: k, info: ki, sameNumber: true, giveKeyTo: r }
        : { kind: "fix", wrong: r, info: ri, sameNumber: true };
      fix = { kind: "move", target: d.target };
      const t = cands.find((x) => x.id === d.target)!;
      const [we, ke] = d.wrongIsK ? [est.get(k.id)!, est.get(r.id)!] : [est.get(r.id)!, est.get(k.id)!];
      lenNote = ` len=${Math.round(we)}s->target ${t.durationS}s, other file len=${Math.round(ke)}s->k ${k.durationS}s`;
    } else {
      if (c.kind === "skip") { skip(c.reason); continue; }
      fix = chooseFix(c.info, c.sameNumber, await near(c.info));
    }
    if (fix.kind === "skip") { skip(fix.reason); continue; }
    const w = c.wrong as FullRow;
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
    if (!done) {
      // Its Zoho log may already be deleted above: queue it again so the call isn't left out of Zoho.
      if (w.crmCallId || w.crmNoteId) await db.call.updateMany({ where: { id: w.id }, data: { crmStatus: null, crmSyncedAt: null, crmAttempts: 0, crmNextAttemptAt: null, crmQueuedAt: now } });
      skip("changed");
      continue;
    }
    used.add(r.id).add(k.id);
    if (fix.kind === "move") { used.add(fix.target); rep.move++; } else rep.meta++;
    if (c.giveKeyTo) rep.swap++;
    if (lenNote) rep.byLength++;
    const action = `${fix.kind}${c.giveKeyTo ? "+swap" : ""}${lenNote ? "+len" : ""}${c.info.contactName && !parseCallName(w.originalName, o.region)?.e164 ? "+name" : ""}`;
    if (rep.samples.filter((x) => x.action === action).length < 10) {
      const after = await db.call.findUnique({ where: { id: w.id } });
      rep.samples.push({
        id: w.id,
        action,
        before: `${fmt(w)} file=${w.originalName}${lenNote}`,
        after: after ? fmt(after) : "(gone)",
      });
    }
  }
  return rep;
}

export interface WrongNumberReport {
  found: number;
  fixed: number;
  skipped: Record<string, number>;
  zohoCallsDeleted: number;
  zohoNotesDeleted: number;
  samples: { id: string; before: string; after: string }[];
}

/** File time may sit this far after its call's start + talk time: the ring before the answer (prod p99 44 s). */
const RING_AFTER_MS = 120_000;

/**
 * Recordings sitting on a call-log row for another number: apps before 1.0.20 matched by time alone, so a file went
 * to the next (or previous) number dialled, nearly always an unanswered 0 s call, while its own call showed
 * "No recording". The file name names the number. When exactly one answered "No recording" row of that number fits
 * the file time (and it fits no other file), the recording takes that row over (moveOnto) and the call it was on
 * gets back a "No recording" row of its own. Zoho Calls/Notes logged on the wrong lead are deleted first, then the
 * recording is re-queued for sync. Bounded, idempotent, last 30 days.
 */
export async function repairWrongNumberFiles(db: Db, o: RepairOptions): Promise<WrongNumberReport> {
  const now = o.now ?? new Date();
  const since = new Date(now.getTime() - 30 * 24 * 3600_000);
  const rep: WrongNumberReport = { found: 0, fixed: 0, skipped: {}, zohoCallsDeleted: 0, zohoNotesDeleted: 0, samples: [] };
  const skip = (reason: string) => (rep.skipped[reason] = (rep.skipped[reason] ?? 0) + 1);
  // Cheap pre-filter: the row's own 10 digits are nowhere in the file name's digits.
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM calls
    WHERE call_log_key IS NOT NULL AND file_path IS NOT NULL AND status <> 'PENDING_UPLOAD' AND started_at > ${since}
      AND original_name ~ '[0-9]{7}'
      AND length(right(regexp_replace(coalesce(phone_e164, phone_raw, ''), '[^0-9]', '', 'g'), 10)) = 10
      AND strpos(regexp_replace(original_name, '[^0-9]', '', 'g'), right(regexp_replace(coalesce(phone_e164, phone_raw, ''), '[^0-9]', '', 'g'), 10)) = 0
    ORDER BY started_at LIMIT ${MAX_PAIRS}`;
  const plans: { w: FullRow; n: string; info: NameInfo }[] = [];
  const claims = new Map<string, number>();
  for (const { id } of rows) {
    const w = (await loadRows(db, [id])).get(id);
    if (!w) continue;
    const info = parseCallName(w.originalName, o.region);
    if (!info?.e164 || last10(info.e164) === last10(w.phoneE164 ?? w.phoneRaw)) continue;
    rep.found++;
    const at = info.at.getTime();
    const targets = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM calls
      WHERE user_id = ${w.userId}::uuid AND id <> ${w.id}::uuid AND status = 'NO_RECORDING' AND file_path IS NULL
        AND call_log_key IS NOT NULL AND duration_s > 0
        AND right(regexp_replace(coalesce(phone_e164, phone_raw, ''), '[^0-9]', '', 'g'), 10) = ${last10(info.e164)}
        AND started_at BETWEEN ${new Date(at - RING_AFTER_MS - 6 * 3600_000)} AND ${new Date(at + SLACK_MS)}
        AND ${info.at} <= started_at + duration_s * interval '1 second' + ${RING_AFTER_MS / 1000} * interval '1 second'`;
    if (targets.length !== 1) { skip(targets.length ? "ambiguous" : "no_target"); continue; }
    const n = targets[0]!.id;
    claims.set(n, (claims.get(n) ?? 0) + 1);
    plans.push({ w, n, info });
  }
  for (const { w, n, info } of plans) {
    if (rep.fixed >= MAX_FIXES) break;
    // Two files both pointing at one call: leave both alone.
    if (claims.get(n)! > 1) { skip("target_claimed_twice"); continue; }
    const t = await db.call.findUnique({ where: { id: n } });
    if (!t) { skip("changed"); continue; }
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
      const lock = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM calls WHERE (id = ${w.id}::uuid AND call_log_key = ${w.callLogKey} AND file_path IS NOT NULL)
          OR (id = ${n}::uuid AND status = 'NO_RECORDING' AND file_path IS NULL)
        FOR UPDATE`;
      if (lock.length !== 2) return false;
      // The call the file was wrongly on keeps its own call-log entry, as "No recording", with what was logged
      // against that call (outcome, dial); then the recording takes over its own call's row.
      await tx.call.update({ where: { id: w.id }, data: { callLogKey: null } });
      const back = await tx.call.create({
        data: {
          userId: w.userId, deviceId: w.deviceId, source: w.source, phoneRaw: w.phoneRaw, phoneE164: w.phoneE164,
          contactName: null, direction: w.direction, startedAt: w.startedAt, durationS: w.durationS, via: w.via,
          simKey: w.simKey, simSlot: w.simSlot, simCarrier: w.simCarrier, status: "NO_RECORDING",
          originalSha256: createHash("sha256").update(`calllog:${w.callLogKey}`).digest("hex"),
          callLogKey: w.callLogKey, logType: w.logType,
          // The real call to this number: its Zoho log was deleted above (it carried the other call's recording).
          crmQueuedAt: now,
        },
      });
      await tx.$executeRaw`UPDATE activities SET call_id = ${back.id}::uuid WHERE call_id = ${w.id}::uuid`;
      await tx.$executeRaw`UPDATE dial_intents SET call_id = ${back.id}::uuid WHERE call_id = ${w.id}::uuid`;
      await moveOnto(tx, w.id, n);
      // The recording's own call may already be in Zoho (logged as "no recording"): keep that record, else re-sync.
      await tx.call.update({
        where: { id: w.id },
        data: t.crmCallId
          ? {
              crmStatus: t.crmStatus, crmCallId: t.crmCallId, crmNoteId: t.crmNoteId, crmRecordModule: t.crmRecordModule,
              crmRecordId: t.crmRecordId, crmSyncedAt: t.crmSyncedAt, crmSyncError: null, crmAttempts: 0,
              crmNextAttemptAt: null, crmLockedUntil: null, crmQueuedAt: now,
            }
          : {
              crmStatus: null, crmCallId: null, crmNoteId: null, crmRecordModule: null, crmRecordId: null, crmSyncedAt: null,
              crmSyncError: null, crmAttempts: 0, crmNextAttemptAt: null, crmLockedUntil: null, crmQueuedAt: now,
            },
      });
      return true;
    });
    if (!done) {
      // Its Zoho log may already be deleted above: queue it again so the call isn't left out of Zoho.
      if (w.crmCallId || w.crmNoteId) await db.call.updateMany({ where: { id: w.id }, data: { crmStatus: null, crmSyncedAt: null, crmAttempts: 0, crmNextAttemptAt: null, crmQueuedAt: now } });
      skip("changed");
      continue;
    }
    rep.fixed++;
    if (rep.samples.length < 20) {
      const after = await db.call.findUnique({ where: { id: w.id } });
      rep.samples.push({ id: w.id, before: `${fmt(w)} file=${w.originalName}`, after: after ? fmt(after) : "(gone)" });
    }
  }
  return rep;
}
