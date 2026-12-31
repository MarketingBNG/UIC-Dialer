/**
 * Zoho CRM sync: every transcribed call becomes a Call activity (+ a transcript Note) on the
 * matching Contact or Lead. Idempotent: crm_call_id / crm_note_id are updated, never duplicated.
 * See docs/zoho-crm-setup.md.
 */
import { callKind, internalNumbers } from "../calls/internal.js";
import { notifyChange } from "../realtime.js";
import { istKey } from "../activity/stats.js";
import type { Config } from "../config.js";
import type { Db } from "../db.js";
import { numberKey } from "../privacy/clientNumbers.js";
import { toE164 } from "../phone.js";
import { loadFixer, tidyTranscript } from "../calls/tidy.js";
import { type AlertSender, resolveAlert, sendAlert } from "../alerts/cliq.js";
import { Prisma } from "../generated/prisma/client.js";
import { getLeadSettings } from "../leads/tags.js";
import { getAiSettings } from "../adminSettings/ai.js";
import { getCrmSettings } from "../adminSettings/crm.js";
import { SALES_OS_SOURCE } from "../salesos/sync.js";
import { type FillNamesResult, fillNames, fillZohoStatuses, isRealName, nameOf, zohoNameIndex } from "./names.js";
import { type RepZoho, WAITING_NOTE, WAITING_ZOHO, repTokenError } from "./repZoho.js";
import { type ZohoClient, ZohoError, type ZohoModule, type ZohoRecord, isGlobalError } from "./zoho.js";

const MIN = 60_000;
export const CRM_TICK_MS = MIN;
/** Calls whose transcript changed this recently are picked up automatically; older ones need a backfill. */
export const CRM_RECENT_MS = 48 * 60 * MIN;
/** Default: with summaries on, wait this long after the transcript for the summary (Settings > Zoho CRM). */
export const CRM_SUMMARY_WAIT_MS = 30 * MIN;
export const CRM_MAX_ATTEMPTS = 8;
/**
 * Default: a dialer call still waiting for its recording is logged without it after this long (Settings > Zoho CRM),
 * and updated when the recording / transcript arrives. 15 min: managers see calls in Zoho soon, and the Zoho CRM phone
 * app has (in ~95% of cases) logged its own copy by then, which the dialer then updates instead of adding a second.
 */
export const CRM_DIALER_SETTLE_MS = 15 * MIN;
export const CRM_BATCH = 20;
export const CRM_BACKFILL_DAYS = 30;
/** How long a claimed call stays locked to this server (a crashed server frees it after this). */
export const CRM_LEASE_MS = 10 * MIN;
/** Whole-loop backoff after an auth / outage failure: 5, 10, 20, 40, 60 min. */
export const CRM_GLOBAL_BACKOFF_MS = [5, 10, 20, 40, 60].map((m) => m * MIN);
export const CRM_ALERT_KEY = "zoho-crm-sync";
/**
 * Calls already in Zoho before Call_Result / Voice_Recording__s were filled get them from spare loop capacity:
 * at most this many a minute, only when the normal queue leaves room (new calls never wait behind them).
 */
export const CRM_FIELDS_PER_TICK = 5;
/** alert_states row: resolved_at = the cutoff (calls synced before it are filled once). */
export const CRM_FIELDS_BACKFILL_KEY = "backfill:zoho-call-fields-v1";
/** Dialer follow-ups sent to Zoho as scheduled Calls per pass (one Zoho write each, plus a phone search the first time). */
export const CRM_FOLLOW_UPS_PER_TICK = 10;
/** Zoho scheduled Calls (the reps' callbacks set in Zoho) are read this often, for this window around now. */
export const ZOHO_CALLBACKS_EVERY_MS = 10 * MIN;

/** 10 pm to 8 am India time: nobody works the day view, so Zoho callbacks aren't re-read. */
export function isIndiaNight(d: Date): boolean {
  const h = new Date(d.getTime() + 330 * MIN).getUTCHours();
  return h >= 22 || h < 8;
}
const ZOHO_CALLBACK_BACK_MS = 2 * 24 * 60 * MIN;
const ZOHO_CALLBACK_AHEAD_MS = 2 * 24 * 60 * MIN;
/** Caller card: how long a Zoho answer for a number is reused, and how many numbers are kept. */
const WHO_CACHE_MS = 10 * MIN;
const WHO_CACHE_MAX = 500;
/** Zoho Outgoing_Call_Status values of a callback still to make. */
const OPEN_CALL = new Set(["Scheduled", "Overdue"]);

/** A callback a rep scheduled in Zoho ("Call scheduled with X"), for the Today day view. */
export interface ZohoCallback {
  id: string;
  dueAt: Date;
  name: string | null;
  /** The linked Zoho Lead / Contact's number (null: none on the record). */
  phoneE164: string | null;
}
const USERS_TTL_MS = 60 * MIN;
/** Zoho does not publish a Note_Content limit; stay well under the 32k long-text size. */
export const NOTE_MAX_CHARS = 30_000;
export const LEAD_SOURCE = "UIC Dialer";
/** The daily read of every Zoho name and Lead Status: how often, and how soon after a failed try. */
const NAMES_STATE_KEY = "zoho-names-read";
const NAMES_EVERY_MS = 24 * 60 * MIN;
const NAMES_RETRY_MS = 6 * 60 * MIN;
/**
 * The "By UIC Dialer" column in Zoho (made 22 Dec 2026), so people can filter on what UIC added or changed: a checkbox on
 * Leads and Contacts, a Yes picklist on Calls (Zoho has no checkboxes there). Notes can't have custom columns.
 */
export const MARK_FIELD = "By_UIC_Dialer";
/**
 * Tag on every Zoho Call UIC logs: the one filter that finds them all. Zoho only allows custom Call columns in its
 * "outgoing call" section, so MARK_FIELD is silently dropped on incoming and missed calls.
 */
export const CALL_TAG = "UIC Dialer";
const CALL_MARK = { [MARK_FIELD]: "Yes" };
const RECORD_MARK = { [MARK_FIELD]: true };
/** Sends with the mark; if Zoho refuses that column (changed or removed there), sends again without it. */
async function withMark<T>(mark: Record<string, unknown>, send: (mark: Record<string, unknown>) => Promise<T>): Promise<T> {
  try {
    return await send(mark);
  } catch (e) {
    if (e instanceof ZohoError && e.code === "INVALID_DATA" && e.details?.["api_name"] === MARK_FIELD) return send({});
    throw e;
  }
}

export type CrmStatus = "SYNCED" | "NO_MATCH" | "ERROR" | typeof WAITING_ZOHO;
/** A lead change that waits for someone (see ownerWriter): what for, shown as "Waiting for …". */
type Hold = { hold: string };
/** The owner's writer, its name, and what had to be saved with the shared token (for the Note). */
type OwnerWriter = { w: ZohoClient; raw: ZohoClient | null; who: string; viaShared: string[]; evidence?: string[] };
const isHold = (w: OwnerWriter | Hold): w is Hold => "hold" in w;
/** Zoho's own refusal of the rep's sign-in, word for word, for the note: the proof of why the shared name shows. */
function zohoRefusal(err: unknown, at: Date): string {
  const z = err instanceof ZohoError ? err : null;
  const field = z?.details && typeof z.details["api_name"] === "string" ? ` (field: ${z.details["api_name"]})` : "";
  const what = z ? `HTTP ${z.status}${z.code ? ` ${z.code}` : ""}: "${z.message}"${field}` : String(err);
  return `${what}, at ${istStamp(at)}`;
}

/** "21 Dec 2026, 2:30 pm" in India time, for notes in Zoho. */
function istStamp(d: Date): string {
  return d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true });
}

/** In words, for the Note: which change went through the shared token. */
function sharedWhat(method: string, args: unknown[]): string {
  const module = String(args[0] ?? "");
  // create(module, record) · update(module, id, record) · request(method, path, body)
  const raw = method === "create" ? args[1] : args[2];
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
  // Only ticks the "By UIC Dialer" column, next to a change that is named itself.
  if (method === "request" && (args[0] === "PUT" || String(args[1] ?? "").startsWith("Calls/"))) return "";
  if (method === "request") return String(args[1] ?? "").includes("remove_tags") ? "removed tags" : "added tags";
  // UIC's own "changed by" note: not a change to the lead itself.
  if (module === "Notes") return "";
  if (module === "Calls") return rec?.["Outgoing_Call_Status"] === "Cancelled" ? "cancelled the scheduled follow-up call" : "scheduled the follow-up call";
  if (method === "create") return `created this ${module === "Leads" ? "lead" : "record"}`;
  if (rec && "Lead_Status" in rec) return `set Lead Status to ${String(rec["Lead_Status"])}`;
  return "updated this record";
}
class HoldError extends Error {}

/** The admin-editable part of the sync options; read again (cached settings) at the start of every pass. */
export interface CrmLiveOptions {
  summarizeEnabled: boolean;
  createUnknownLeads: boolean;
  /** Minutes a dialer call waits before syncing (default CRM_DIALER_SETTLE_MS). */
  dialerSettleMin?: number;
  /** Minutes a transcribed call waits for its summary (default CRM_SUMMARY_WAIT_MS). */
  summaryWaitMin?: number;
  /** Call_Result + Voice_Recording__s on each Zoho Call (default on; Settings > Zoho CRM). */
  fillCallFields?: boolean;
  /** Contacts show Zoho's own Lead Status (read only; default on; Settings > Zoho CRM). */
  pullZohoLeadStatus?: boolean;
  /** Call_Purpose on each Zoho Call (Settings > Zoho CRM; empty / undefined: not sent). */
  callPurpose?: string;
  /** Callbacks both ways with Zoho scheduled Calls (default on; Settings > Zoho CRM). */
  syncFollowUps?: boolean;
  /** Missed calls from the phone's call log go to Zoho as Missed Calls (default on; Settings > Zoho CRM). */
  syncMissedCalls?: boolean;
  /** Write each rep's calls with their own Zoho sign-in when they have one (default on; Settings > Zoho CRM). */
  useRepZoho?: boolean;
  /** Minutes between reads of Zoho scheduled Calls (default ZOHO_CALLBACKS_EVERY_MS; Settings > Zoho CRM). */
  callbacksEveryMin?: number;
  /** Read them at night (10 pm to 8 am IST) too (default off; Settings > Zoho CRM). */
  callbacksAtNight?: boolean;
  /** Hours a rep's sign-in isn't tried again after Zoho refused it a write (default 6; Settings > Zoho CRM). */
  repRefusedRecheckHours?: number;
}

export interface CrmSyncOptions extends CrmLiveOptions {
  publicUrl: string;
  /** Current settings (Settings > Zoho CRM / AI); when set, they replace the fields above on every pass. */
  live?: () => Promise<CrmLiveOptions>;
  /** Zoho CRM web UI base, for record links. */
  crmWebUrl?: string;
  /** Region for numbers read from Zoho without a country code (default IN). */
  phoneRegion?: string;
  /** Reps' own Zoho sign-ins (crm/repZoho.ts); absent = every call uses the shared client. */
  reps?: RepZoho;
  now?: () => Date;
}

/** Zoho CRM web URL of a record (the UI redirects to the org's own path). */
export function crmRecordUrl(webUrl: string, module: string, id: string) {
  return `${webUrl.replace(/\/$/, "")}/crm/tab/${module}/${id}`;
}

/** "2026-11-14T10:05:00+05:30": Zoho wants ISO 8601 with an offset; shown in IST. */
export function zohoDateTime(d: Date): string {
  const ist = new Date(d.getTime() + 330 * MIN);
  return `${ist.toISOString().slice(0, 19)}+05:30`;
}

/** mm:ss (minutes may exceed 59). Inbound/outbound calls can't be zero. */
export function zohoDuration(seconds: number | null | undefined, missed: boolean): string {
  const s = Math.max(missed ? 0 : 1, Math.round(seconds ?? 0));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

const CALL_TYPE = { INCOMING: "Inbound", OUTGOING: "Outbound", MISSED: "Missed", UNKNOWN: "Outbound" } as const;

/** Most recently modified first. */
const newest = (rs: ZohoRecord[]) =>
  [...rs].sort((a, b) => Date.parse(b.Modified_Time ?? "") - Date.parse(a.Modified_Time ?? "") || 0)[0];

export async function matchRecord(client: ZohoClient, phone: string): Promise<{ module: ZohoModule; record: ZohoRecord } | null> {
  const key = numberKey(phone);
  if (key.length < 6) return null;
  // Contact wins over Lead (a converted lead is usually the contact now).
  const contacts = await client.searchByPhone("Contacts", key);
  if (contacts.length) return { module: "Contacts", record: newest(contacts)! };
  const leads = await client.searchByPhone("Leads", key);
  if (leads.length) return { module: "Leads", record: newest(leads)! };
  return null;
}

/** Who a number is in Zoho, for the caller card of a number UIC has never seen. */
export interface ZohoCaller {
  name: string | null;
  company: string | null;
  ownerName: string | null;
  leadStatus: string | null;
}

/** The caller-card view of a matched Zoho Contact / Lead. */
export function zohoCallerOf(module: ZohoModule, r: ZohoRecord): ZohoCaller {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const obj = (v: unknown) => (v && typeof v === "object" ? (v as { name?: unknown }) : null);
  const name = str(r["Full_Name"]) ?? ([str(r["First_Name"]), str(r["Last_Name"])].filter(Boolean).join(" ") || null);
  return {
    name,
    company: str(r["Company"]) ?? str(obj(r["Account_Name"])?.name),
    ownerName: str(obj(r["Owner"])?.name),
    leadStatus: module === "Leads" ? str(r["Lead_Status"]) : null,
  };
}

/** Lead first, then Contact (the Lead carries Lead_Status). */
export async function matchLeadFirst(client: ZohoClient, phone: string): Promise<{ module: ZohoModule; record: ZohoRecord } | null> {
  const key = numberKey(phone);
  if (key.length < 6) return null;
  const leads = await client.searchByPhone("Leads", key);
  if (leads.length) return { module: "Leads", record: newest(leads)! };
  const contacts = await client.searchByPhone("Contacts", key);
  if (contacts.length) return { module: "Contacts", record: newest(contacts)! };
  return null;
}

/** "Prospect%2FHot,CNR": each tag name encoded, joined by commas. */
/** Zoho v8 add_tags / remove_tags body. */
export const tagBody = (tags: string[]) => ({ tags: tags.map((name) => ({ name })) });

const recordName = (r: ZohoRecord) => (r.Full_Name ?? r.Last_Name ?? "") as string;

/** Text pieces of the transcript note. */
export function noteContent(t: { summary: string | null; actionItems: unknown; text: string; textEn: string | null }, link: string) {
  const parts: string[] = [];
  if (t.summary) parts.push(`Summary:\n${t.summary}`);
  const items = Array.isArray(t.actionItems) ? t.actionItems.filter((x): x is string => typeof x === "string") : [];
  if (items.length) parts.push(`Action items:\n${items.map((i) => `- ${i}`).join("\n")}`);
  parts.push(`Recording: ${link}`);
  const head = parts.join("\n\n");
  const body = `\n\nTranscript (English):\n${t.textEn ?? t.text}`;
  const full = head + body;
  if (full.length <= NOTE_MAX_CHARS) return full;
  const cut = "\n[transcript truncated; full text in UIC Dialer]";
  return full.slice(0, NOTE_MAX_CHARS - cut.length) + cut;
}


export const BASE_LABEL = { INTERESTED: "Interested", CALL_BACK: "Call back", NOT_INTERESTED: "Not interested", NO_ANSWER: "No answer" } as const;

/** "Outcome: <label>" (+ "\nNote: <note>") for the Zoho Call; null when the call has no outcome. */
export function outcomeText(
  a: { outcome: keyof typeof BASE_LABEL | null; note: string | null; outcomeDef: { label: string } | null } | undefined,
) {
  if (!a?.outcome) return null;
  const label = a.outcomeDef?.label ?? BASE_LABEL[a.outcome];
  return { label, text: `Outcome: ${label}${a.note ? `\nNote: ${a.note}` : ""}` };
}

/** Zoho Calls "Call_Result" picklist value for each dialer base outcome (exactly as in Zoho; custom outcomes use their base). */
export const CALL_RESULT = {
  INTERESTED: "Interested",
  NOT_INTERESTED: "Not interested",
  NO_ANSWER: "No response/Busy",
  CALL_BACK: "Requested call back",
} as const;

/** Call fields Zoho may refuse (picklist or field changed in Zoho): the Call is then sent again without them. */
export const OPTIONAL_CALL_FIELDS = ["Call_Result", "Voice_Recording__s", "Call_Purpose"] as const;

/** The Account a matched Zoho Contact belongs to (search results carry Account_Name as { id, name }). */
function accountOf(r: ZohoRecord): string | null {
  const a = r["Account_Name"] as { id?: unknown } | null | undefined;
  return a && typeof a.id === "string" && a.id ? a.id : null;
}

/** Zoho record ids are long numbers; anything else from Sales OS is not used as one. */
const ZOHO_ID = /^\d{6,25}$/;

/** The Zoho CRM phone app's copy of a call starts within this much of ours (seen: same second, or a few seconds off). */
export const ZOHO_APP_MATCH_MS = 2 * MIN;

/** Last 10 digits of the number in the last "(...)" of a Zoho app Subject ("Outgoing call to X (+919876543210)"). */
function subjectNumber(subject: unknown): string | null {
  const m = typeof subject === "string" ? /\(([^()]*)\)\s*$/.exec(subject) : null;
  const key = m ? numberKey(m[1]!) : "";
  return key.length >= 6 ? key : null;
}

/** Zoho datetime for a search criteria value (IST offset, no millis). */
const criteriaTime = (d: Date) => zohoDateTime(d);

/** Thrown out of a tick when Zoho is unusable for every call (auth, scopes, outage). */
export class CrmGlobalError extends Error {}

export class CrmSync {
  private users: { at: number; byEmail: Map<string, string> } | undefined;
  private readonly now: () => Date;
  private cur: CrmLiveOptions;

  constructor(
    private readonly db: Db,
    private readonly client: ZohoClient,
    private readonly o: CrmSyncOptions,
  ) {
    this.now = o.now ?? (() => new Date());
    this.cur = { ...o };
  }

  /** Settings > Zoho CRM "Fill names from Zoho": the running pass and the last result (or error). */
  readonly names: { running: boolean; last: FillNamesResult | null; lastError: string | null } = { running: false, last: null, lastError: null };

  /**
   * Is the daily read of all Zoho Leads and Contacts due? It costs about 190 Zoho requests, so its times are kept in
   * the database (alert_states: first_at = last try, last_sent_at = last success): a restart or update doesn't repeat it.
   */
  async namesDue(): Promise<boolean> {
    const s = await this.db.alertState.findUnique({ where: { key: NAMES_STATE_KEY }, select: { firstAt: true, lastSentAt: true } });
    const ago = (d: Date | null | undefined) => (d ? this.now().getTime() - d.getTime() : Infinity);
    return ago(s?.lastSentAt) >= NAMES_EVERY_MS && ago(s?.firstAt) >= NAMES_RETRY_MS;
  }

  /** Names every dialer contact that has none from Zoho (see crm/names.ts). One pass at a time. */
  async fillNamesFromZoho(o: { names?: boolean; statuses?: boolean } = {}): Promise<FillNamesResult | null> {
    if (this.names.running) return null;
    this.names.running = true;
    try {
      const tried = { firstAt: this.now() };
      await this.db.alertState.upsert({ where: { key: NAMES_STATE_KEY }, create: { key: NAMES_STATE_KEY, ...tried }, update: tried });
      const { index, statuses, read } = await zohoNameIndex(this.client);
      const named = o.names === false ? { at: this.now().toISOString(), withoutName: 0, filled: 0 } : await fillNames(this.db, index, this.now());
      const statusesChanged = o.statuses === false ? 0 : await fillZohoStatuses(this.db, statuses);
      const r = { ...named, zohoRecords: read, statusesChanged };
      await this.db.alertState.update({ where: { key: NAMES_STATE_KEY }, data: { lastSentAt: this.now() } });
      this.names.last = r;
      this.names.lastError = null;
      return r;
    } catch (e) {
      this.names.lastError = e instanceof Error ? e.message : String(e);
      throw e;
    } finally {
      this.names.running = false;
    }
  }

  /** A call matched a Zoho record: its dialer contact takes that name if it has no real one yet. */
  private async nameContact(phoneE164: string | null, module: ZohoModule, r: ZohoRecord): Promise<void> {
    if (phoneE164 && module === "Leads" && this.cur.pullZohoLeadStatus !== false) {
      const src = typeof r["Lead_Source"] === "string" && r["Lead_Source"].trim() ? r["Lead_Source"].trim().slice(0, 100) : null;
      if (src) await this.db.contact.updateMany({ where: { phoneE164, OR: [{ zohoLeadSource: null }, { zohoLeadSource: { not: src } }] }, data: { zohoLeadSource: src } });
      const s = typeof r["Lead_Status"] === "string" && r["Lead_Status"].trim() ? r["Lead_Status"].trim().slice(0, 100) : null;
      if (s) {
        const owner = await this.db.contact.findFirst({ where: { phoneE164, OR: [{ zohoLeadStatus: null }, { zohoLeadStatus: { not: s } }] }, select: { ownerId: true } });
        const n = await this.db.contact.updateMany({ where: { phoneE164, OR: [{ zohoLeadStatus: null }, { zohoLeadStatus: { not: s } }] }, data: { zohoLeadStatus: s } });
        // The owner's phone checks right away and shows "status changed in Zoho".
        if (n.count > 0 && owner?.ownerId) await notifyChange(this.db, { topic: "followups", userId: owner.ownerId });
      }
    }
    const m = phoneE164 ? nameOf(module, r) : null;
    if (!m || !phoneE164) return;
    const c = await this.db.contact.findUnique({ where: { phoneE164 }, select: { id: true, name: true, company: true } });
    if (!c || isRealName(c.name)) return;
    await this.db.contact.update({ where: { id: c.id }, data: { name: m.name, ...(c.company ? {} : { company: m.company }) } });
  }

  /** Picks up admin changes (cached settings, so cheap). */
  private async refresh(): Promise<void> {
    if (this.o.live) this.cur = { ...this.cur, ...(await this.o.live()) };
  }

  /** Zoho user id for a rep's email; undefined = let Zoho use the default owner. Cached for an hour. */
  async ownerId(email: string): Promise<string | undefined> {
    const now = this.now().getTime();
    if (!this.users || now - this.users.at > USERS_TTL_MS) {
      const list = await this.client.activeUsers();
      this.users = { at: now, byEmail: new Map(list.map((u) => [u.email.toLowerCase(), u.id])) };
    }
    return this.users.byEmail.get(email.toLowerCase());
  }

  /**
   * SQL condition for "ready to sync" (see docs/zoho-crm-setup.md "When calls sync"):
   * - transcribed calls (Call + transcript Note), as before;
   * - calls placed from the UIC dialer (laptop or app) even without a recording: logged once the recording had
   *   time to arrive (or there is none), and get their Note later when a transcript lands (SYNCED re-sync).
   */
  private readySql(now: Date): Prisma.Sql {
    const recent = new Date(now.getTime() - CRM_RECENT_MS);
    const summaryCutoff = new Date(now.getTime() - (this.cur.summaryWaitMin != null ? this.cur.summaryWaitMin * MIN : CRM_SUMMARY_WAIT_MS));
    const settled = new Date(now.getTime() - (this.cur.dialerSettleMin != null ? this.cur.dialerSettleMin * MIN : CRM_DIALER_SETTLE_MS));
    // Dialer calls never logged yet are picked up automatically for the whole backfill window (no button needed).
    const dialerWindow = new Date(now.getTime() - CRM_BACKFILL_DAYS * 24 * 60 * MIN);
    return Prisma.sql`
      c."crm_attempts" < ${CRM_MAX_ATTEMPTS}
      -- Waiting for the rep's Zoho sign-in: out of the queue until releaseConnected / releaseWaiting clears it.
      AND c."crm_status" IS DISTINCT FROM ${WAITING_ZOHO}
      AND (c."crm_next_attempt_at" IS NULL OR c."crm_next_attempt_at" <= ${now})
      AND (c."crm_locked_until" IS NULL OR c."crm_locked_until" <= ${now})
      AND NOT EXISTS (
        SELECT 1 FROM "jobs" j WHERE j."call_id" = c."id"
          AND j."kind" IN ('transcribe', 'translate', 'summarize')
          AND j."status" IN ('QUEUED', 'RUNNING'))
      AND ((
        c."status" = 'TRANSCRIBED' AND t."call_id" IS NOT NULL
        -- A transcribed call waits for a translation / summary parked on budget, as before. A dialer call (below)
        -- doesn't: a job waiting for budget can wait days, and its Zoho Call (and recording link) shouldn't.
        AND NOT EXISTS (
          SELECT 1 FROM "jobs" j WHERE j."call_id" = c."id"
            AND j."kind" IN ('transcribe', 'translate', 'summarize') AND j."status" = 'WAITING_BUDGET')
        -- Tagged (voicemail / no talk) calls never get a summary: don't wait for one.
        AND (${!this.cur.summarizeEnabled} OR t."summary" IS NOT NULL OR t."tag" IS NOT NULL OR t."updated_at" <= ${summaryCutoff} OR c."crm_queued_at" IS NOT NULL)
        AND (
          c."crm_queued_at" IS NOT NULL
          OR (c."crm_status" IS NULL AND t."updated_at" >= ${recent})
          OR c."crm_status" = 'ERROR'
          OR (c."crm_status" = 'SYNCED' AND t."updated_at" > c."crm_synced_at"))
      ) OR (
        c."status" <> 'TRANSCRIBED'
        -- A dialer call: dialled from UIC, or its outcome was logged from the UIC dialer (older apps upload such calls
        -- as phone-dialer calls, which then never reached Zoho unless transcribed).
        AND c."direction" <> 'MISSED'
        AND (c."via" IN ('LAPTOP', 'APP') OR EXISTS (
          SELECT 1 FROM "activities" a WHERE a."call_id" = c."id" AND a."via" IN ('LAPTOP', 'APP')))
        AND (c."status" = 'NO_RECORDING' OR c."started_at" <= ${settled})
        AND (
          c."crm_queued_at" IS NOT NULL
          OR (c."crm_status" IS NULL AND c."started_at" >= ${dialerWindow})
          OR c."crm_status" = 'ERROR'
          -- Logged before its recording arrived (and not transcribed, e.g. too short): add the recording link.
          OR (c."crm_status" = 'SYNCED' AND c."uploaded_at" > c."crm_synced_at"))
      ) OR (
        -- Missed calls (phone call log, no recording) from the last 48 h: the Zoho CRM phone app logged these, so it can
        -- be switched off without losing them. Only numbers already in Zoho (no new Lead for a missed call).
        -- Waits like dialer calls (dialerSettleMin): the Zoho CRM app logs its own "Missed call from" a few minutes
        -- later, and the dialer then fills that one in instead of adding a second.
        ${this.cur.syncMissedCalls !== false} AND c."direction" = 'MISSED' AND c."status" = 'NO_RECORDING'
        AND c."started_at" <= ${settled}
        AND (
          c."crm_queued_at" IS NOT NULL
          OR (c."crm_status" IS NULL AND c."started_at" >= ${recent})
          OR c."crm_status" = 'ERROR')
      ))`;
  }

  /** Calls ready to sync (read only; the loop uses claim()). */
  async candidates(limit = CRM_BATCH): Promise<string[]> {
    await this.refresh();
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT c."id" FROM "calls" c LEFT JOIN "transcripts" t ON t."call_id" = c."id"
      WHERE ${this.readySql(this.now())}
      ORDER BY c."started_at" ASC LIMIT ${limit}`;
    return rows.map((r) => r.id);
  }

  /**
   * Atomically leases up to `limit` ready calls to this server. FOR UPDATE SKIP LOCKED plus the lease column mean a
   * second container (rolling deploy) gets different calls, or none, never the same one.
   */
  async claim(limit = CRM_BATCH): Promise<string[]> {
    await this.refresh();
    await this.releaseConnected();
    const now = this.now();
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      UPDATE "calls" SET "crm_locked_until" = ${new Date(now.getTime() + CRM_LEASE_MS)}
      WHERE "id" IN (
        SELECT c."id" FROM "calls" c LEFT JOIN "transcripts" t ON t."call_id" = c."id"
        WHERE ${this.readySql(now)}
        ORDER BY c."started_at" ASC LIMIT ${limit}
        FOR UPDATE OF c SKIP LOCKED)
      RETURNING "id"`;
    return rows.map((r) => r.id);
  }

  /** Leases one call regardless of readiness (admin resync). False if another sync holds it. */
  private async claimOne(callId: string): Promise<boolean> {
    const now = this.now();
    const n = await this.db.$executeRaw`
      UPDATE "calls" SET "crm_locked_until" = ${new Date(now.getTime() + CRM_LEASE_MS)}
      WHERE "id" = ${callId}::uuid AND ("crm_locked_until" IS NULL OR "crm_locked_until" <= ${now})`;
    return n === 1;
  }

  private async release(ids: string[]) {
    if (ids.length) await this.db.call.updateMany({ where: { id: { in: ids } }, data: { crmLockedUntil: null } });
  }

  /**
   * Syncs one call this server has claimed. Per-call errors are stored on the call with backoff.
   * Global errors (auth, outage) leave the call untouched and are rethrown as CrmGlobalError.
   */
  private async syncClaimed(callId: string, fieldsOnly = false): Promise<CrmStatus | "SKIPPED"> {
    try {
      return await this.syncWithRep(callId, fieldsOnly);
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      if (isGlobalError(err)) throw new CrmGlobalError(msg);
      const call = await this.db.call.findUnique({ where: { id: callId }, select: { crmAttempts: true } });
      const attempts = (call?.crmAttempts ?? 0) + 1;
      const delay = Math.min(2 ** attempts * MIN, 6 * 60 * MIN);
      await this.db.call.update({
        where: { id: callId },
        data: {
          crmStatus: "ERROR",
          crmSyncError: msg,
          crmAttempts: attempts,
          crmNextAttemptAt: new Date(this.now().getTime() + delay),
          // Out of tries: no longer "queued"; an admin resync starts again.
          ...(attempts >= CRM_MAX_ATTEMPTS ? { crmQueuedAt: null } : {}),
        },
      });
      return "ERROR";
    } finally {
      await this.release([callId]);
    }
  }

  /** Syncs one call now (admin resync, tests). A global error comes back as ERROR with its message; the call is untouched. */
  async syncCall(callId: string): Promise<{ status: CrmStatus | "BUSY" | "SKIPPED"; error?: string }> {
    await this.refresh();
    if (!(await this.claimOne(callId))) return { status: "BUSY" };
    try {
      return { status: await this.syncClaimed(callId) };
    } catch (err) {
      if (err instanceof CrmGlobalError) return { status: "ERROR", error: err.message };
      throw err;
    }
  }

  /**
   * The writer for a lead's own changes (status, tags, a new Lead, its scheduled follow-up): the owner's own Zoho sign-in,
   * so Zoho shows the rep. No owner, or an owner who hasn't connected Zoho (or whose sign-in Zoho refused), gives a Hold:
   * the change waits until they connect (RepZoho.releaseWaiting); the shared token's user (Karan Narania, 21 Dec 2026)
   * is never used for that. Only when the owner's own Zoho profile may not make a change (NO_PERMISSION / 403) is it
   * saved with the shared token, and noteShared() then adds a Note on the lead saying why that name shows. A rate limit
   * or Zoho busy on their sign-in fails just this lead (retried later, as them). Reps' own sign-ins switched off
   * (Settings > Zoho CRM) or not set up: the shared client, as before (no note: the admin chose that).
   */
  private async ownerWriter(owner: { id: string; name: string | null; email: string } | null): Promise<OwnerWriter | Hold> {
    const reps = this.o.reps;
    if (!reps || this.cur.useRepZoho === false) return { w: this.client, raw: this.client, who: "", viaShared: [] };
    if (!owner) return { hold: "a rep to own this lead (assign it), then their Zoho sign-in" };
    const who = owner.name || owner.email;
    const own = await reps.clientFor(owner.id).catch(() => null);
    if (!own) return { hold: `${who} to connect Zoho` };
    const shared = this.client;
    const viaShared: string[] = [];
    const evidence: string[] = [];
    const now = () => this.now();
    const w = new Proxy(own, {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, recv);
        if (typeof v !== "function") return v;
        return async (...args: unknown[]) => {
          try {
            const r = await v.apply(target, args);
            await reps.markUsed(owner.id).catch(() => {});
            return r;
          } catch (err) {
            const kind = repTokenError(err);
            const busy = err instanceof ZohoError && (err.status === 429 || err.status >= 500);
            if (kind === "auth") {
              await reps.markFailed(owner.id, err instanceof Error ? err.message : String(err));
              throw new HoldError(`${who} to connect Zoho again`);
            }
            if (kind === "permission") {
              const r = await (Reflect.get(shared, prop) as (...a: unknown[]) => unknown).apply(shared, args);
              const what = sharedWhat(String(prop), args);
              viaShared.push(what);
              if (what) evidence.push(`${what}: ${zohoRefusal(err, now())}`);
              return r;
            }
            // Only this lead fails (a plain error: not a global one that would pause everyone).
            if (busy) throw new Error(`Zoho as ${who}: ${err instanceof Error ? err.message : String(err)}`);
            throw err;
          }
        };
      },
    });
    return { w, raw: own, who, viaShared, evidence };
  }

  /** A Note on the lead for changes saved with the shared token (see ownerWriter): why that name shows instead of the rep. */
  private async noteShared(ow: OwnerWriter, module: string, id: string) {
    if (!ow.viaShared.length) return;
    const what = [...new Set(ow.viaShared.filter(Boolean))].join(", ");
    if (!what) return;
    try {
      await this.client.create("Notes", {
        Note_Title: "UIC Dialer: why this change shows the shared Zoho user",
        Note_Content:
          `UIC Dialer made this change for ${ow.who} (${what}). It first tried with ${ow.who}'s own Zoho sign-in, and ` +
          `Zoho refused it, so it was saved through UIC's shared Zoho connection, which is why that user's name shows on it.` +
          (ow.evidence?.length ? `\n\nZoho's answer to ${ow.who}'s sign-in:\n${[...new Set(ow.evidence)].map((x) => `- ${x}`).join("\n")}` : "") +
          `\n\nTo have it saved under ${ow.who}'s name, a Zoho admin turns on API access for their Zoho profile, with ` +
          `permission to create and edit this record and its notes.`,
        Parent_Id: { module: { api_name: module }, id },
      });
    } catch (e) {
      if (isGlobalError(e)) throw e; // the note is extra: anything else doesn't undo the change
    }
  }

  /**
   * A call is written to Zoho only as the rep who made it (their own Zoho sign-in): the shared token's user (the
   * owner, 21 Dec 2026) shows only on what he does himself. Rep not connected, or Zoho refused their sign-in: the call
   * waits (WAITING_ZOHO, "Waiting for …", out of the queue until they connect: releaseConnected / releaseWaiting). Their Zoho
   * profile may not write it (NO_PERMISSION / 403): saved with the shared token plus a Note on the Call saying why. A
   * rate limit / Zoho busy on their sign-in: just this call is retried later (plain error, not a global pause). Reps'
   * own sign-ins switched off (Settings > Zoho CRM) or not set up: the shared client, as before.
   */
  private async syncWithRep(callId: string, fieldsOnly: boolean): Promise<CrmStatus | "SKIPPED"> {
    const reps = this.o.reps;
    if (!reps || this.cur.useRepZoho === false) return this.syncInner(callId, fieldsOnly, this.client);
    const rep = (await this.db.call.findUnique({ where: { id: callId }, select: { user: { select: { id: true, name: true, email: true } } } }))?.user;
    if (!rep) return this.syncInner(callId, fieldsOnly, this.client);
    const who = rep.name || rep.email;
    const own = await reps.clientFor(rep.id).catch(() => null);
    // The older-calls fill skips reps who aren't connected (oldFieldsSql); one who just dropped off is left for later.
    if (!own) return fieldsOnly ? "SKIPPED" : this.holdCall(callId, `${who} to connect Zoho`);
    // Zoho refused this rep's sign-in a write lately (their profile has no API access): don't send the doomed write
    // and redo every search; go straight to the shared connection, with the refusal Zoho gave last time as the reason.
    const known = this.refusedRecently(rep.id);
    if (known) return this.syncShared(callId, fieldsOnly, who, known);
    // Searches still use the shared client: only an error the rep's own client threw is the rep's.
    const fromRep = new WeakSet<object>();
    const tagged = new Proxy(own, {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, recv);
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          try {
            const r = v.apply(target, args);
            return r instanceof Promise ? r.catch((e: unknown) => { if (e && typeof e === "object") fromRep.add(e); throw e; }) : r;
          } catch (e) {
            if (e && typeof e === "object") fromRep.add(e);
            throw e;
          }
        };
      },
    });
    try {
      const r = await this.syncInner(callId, fieldsOnly, tagged);
      await reps.markUsed(rep.id).catch(() => {});
      return r;
    } catch (err) {
      if (!(err && typeof err === "object" && fromRep.has(err))) throw err;
      const kind = repTokenError(err);
      if (kind === "auth") {
        await reps.markFailed(rep.id, err instanceof Error ? err.message : String(err));
        return fieldsOnly ? "SKIPPED" : this.holdCall(callId, `${who} to connect Zoho again`);
      }
      if (kind === "permission") {
        const why = zohoRefusal(err, this.now());
        this.repRefused.set(rep.id, { until: this.now().getTime() + this.refusedHoldMs(), why });
        return this.syncShared(callId, fieldsOnly, who, why);
      }
      const busy = err instanceof ZohoError && (err.status === 429 || err.status >= 500);
      if (busy) throw new Error(`Zoho as ${who}: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  /** Reps whose own Zoho sign-in was refused a write (NO_PERMISSION), until when, and Zoho's words for it. */
  private repRefused = new Map<string, { until: number; why: string }>();
  private refusedHoldMs = () => (this.cur.repRefusedRecheckHours ?? 6) * 60 * MIN;
  private refusedRecently(userId: string): string | null {
    const r = this.repRefused.get(userId);
    if (!r) return null;
    if (r.until > this.now().getTime()) return r.why;
    this.repRefused.delete(userId);
    return null;
  }

  /** A rep's call saved with the shared connection because Zoho won't take it from their sign-in (see syncWithRep). */
  private async syncShared(callId: string, fieldsOnly: boolean, who: string, why: string): Promise<CrmStatus | "SKIPPED"> {
    // The explanation goes on the Call once: when this sync creates it (re-syncs for a transcript / late outcome
    // would add the same note again).
    const before = (await this.db.call.findUnique({ where: { id: callId }, select: { crmCallId: true } }))?.crmCallId ?? null;
    // The older-calls fill only rewrites fields on a Call already in Zoho: not worth the shared name. Marked done so
    // the fill doesn't pick it again.
    if (fieldsOnly) {
      await this.db.call.update({ where: { id: callId }, data: { crmSyncedAt: this.now() } });
      return "SKIPPED";
    }
    const r = await this.syncInner(callId, fieldsOnly, this.client);
    const crmCallId = (await this.db.call.findUnique({ where: { id: callId }, select: { crmCallId: true } }))?.crmCallId;
    if (crmCallId && !before) {
      await this.noteShared({ w: this.client, raw: null, who, viaShared: ["logged this call"], evidence: [`logged this call: ${why}`] }, "Calls", crmCallId);
    }
    return r;
  }

  /** The call waits for its rep's Zoho sign-in (see syncWithRep); no try is counted. */
  private async holdCall(callId: string, what: string): Promise<typeof WAITING_ZOHO> {
    // Kept queued (crm_queued_at), so once released the readiness rules always pick it up again, however old it is
    // by then (else a call held for days could fall outside the recent / 30-day windows and never reach Zoho).
    const cur = await this.db.call.findUnique({ where: { id: callId }, select: { crmQueuedAt: true } });
    await this.db.call.update({
      where: { id: callId },
      data: { crmStatus: WAITING_ZOHO, crmSyncError: `${WAITING_NOTE}${what}`.slice(0, 500), crmNextAttemptAt: null, crmAttempts: 0, crmQueuedAt: cur?.crmQueuedAt ?? this.now() },
    });
    return WAITING_ZOHO;
  }

  /**
   * fieldsOnly: older-calls fill (see CRM_FIELDS_PER_TICK); the Call is rewritten, an existing Note is left alone.
   * w: the client that writes (the rep's own sign-in or the shared one); searches use the shared client.
   */
  private async syncInner(callId: string, fieldsOnly: boolean, w: ZohoClient): Promise<CrmStatus | "SKIPPED"> {
    const call = await this.db.call.findUnique({
      where: { id: callId },
      include: {
        user: { select: { email: true, name: true } },
        transcript: true,
        // The rep's outcome for this call (newest linked activity), sent as text: no Zoho picklist needed.
        activities: {
          orderBy: { occurredAt: "desc" },
          take: 1,
          select: { outcome: true, note: true, outcomeDef: { select: { label: true } } },
        },
      },
    });
    if (!call) return "SKIPPED";
    const now = this.now();
    // crm_queued_at is cleared only if nobody re-queued the call while this sync ran (an outcome logged meanwhile
    // re-queues it, and this run read the activities before that outcome existed).
    const queuedAt = call.crmQueuedAt;
    const done = { crmSyncError: null, crmAttempts: 0, crmNextAttemptAt: null, crmSyncedAt: now };
    const clearQueued = () =>
      this.db.call.updateMany({ where: { id: call.id, crmQueuedAt: queuedAt }, data: { crmQueuedAt: null } });

    // Linked record: keep the one we already used, so re-syncs update the same Call / Note.
    /** account: the matched Contact's Account (What_Id next to the Contact in Who_Id). */
    type Linked = { module: ZohoModule; id: string; account: string | null };
    const stored = call.crmRecordModule && call.crmRecordId ? { module: call.crmRecordModule as ZohoModule, id: call.crmRecordId, account: null } : null;
    // A call to a Sales OS lead goes straight onto that Zoho Lead (Sales OS lead ids are Zoho Lead ids): no phone
    // search that could pick another record.
    const salesOsLead = stored ? null : await this.salesOsLeadId(call);
    const phone = call.phoneE164 ?? call.phoneRaw;
    /** Finds the Contact / Lead by phone (or creates a Lead when allowed); null = the number is not in Zoho. */
    const matchByPhone = async (): Promise<Linked | null> => {
      const m = phone ? await matchRecord(this.client, phone) : null;
      if (m) {
        await this.nameContact(call.phoneE164, m.module, m.record).catch(() => {});
        return { module: m.module, id: m.record.id, account: m.module === "Contacts" ? accountOf(m.record) : null };
      }
      // Settings > Zoho CRM; off: unknown numbers are "not in Zoho". Never for a missed call (spam, personal numbers).
      if (phone && this.cur.createUnknownLeads && call.direction !== "MISSED") {
        const name = call.contactName?.trim() || phone;
        const id = await withMark(RECORD_MARK, (mark) => w.create("Leads", {
          ...mark,
          Last_Name: name,
          Phone: call.phoneE164 ?? phone,
          Lead_Source: LEAD_SOURCE,
          // Who, so anyone in Zoho can see it came from UIC.
          Description: `Created by ${call.user.name ?? call.user.email} from UIC Dialer after a call on ${istStamp(call.startedAt)}.`,
        }));
        // Saved before anything else can fail, so a retry reuses this Lead instead of creating another.
        await this.db.call.update({ where: { id: call.id }, data: { crmRecordModule: "Leads", crmRecordId: id } });
        return { module: "Leads", id, account: null };
      }
      return null;
    };
    const noMatch = async () => {
      await this.db.call.update({ where: { id: call.id }, data: { ...done, crmStatus: "NO_MATCH" } });
      await clearQueued();
      return "NO_MATCH" as const;
    };
    // Between our own people (src/calls/internal.ts): nothing for Zoho, and no search paid for. One already there is kept up to date.
    if (!call.crmCallId && callKind(await internalNumbers(this.db), { ...call, party: call.transcript?.party }) === "INTERNAL") return noMatch();
    let linked: Linked | null = stored ?? (salesOsLead ? { module: "Leads", id: salesOsLead, account: null } : await matchByPhone());
    if (!linked) return noMatch();

    const link = `${this.o.publicUrl.replace(/\/$/, "")}/calls/${call.id}`;
    const owner = await this.ownerId(call.user.email);
    const rep = call.user.name ?? call.user.email;
    const missed = call.direction === "MISSED";
    const unanswered = !missed && call.direction !== "INCOMING" && !call.durationS;
    const t = call.transcript;
    const outcome = outcomeText(call.activities[0]);
    const fillFields = this.cur.fillCallFields !== false;
    const base = call.activities[0]?.outcome;
    const callResult = fillFields && base ? (CALL_RESULT[base as keyof typeof CALL_RESULT] ?? null) : null;
    const hasRecording = !!call.filePath && !call.audioDeletedAt;
    const callRecord = (mod: ZohoModule, id: string, acct: string | null): Record<string, unknown> => {
      const rec: Record<string, unknown> = {
        Subject: `${CALL_TYPE[call.direction]} call by ${rep}${unanswered ? " (not answered)" : ""}${outcome ? ` – ${outcome.label}` : ""}`.slice(0, 255),
        Call_Type: CALL_TYPE[call.direction],
        Call_Start_Time: zohoDateTime(call.startedAt),
        Call_Duration: zohoDuration(call.durationS, missed),
        // The UIC call link also identifies the Call by hand (see the crash-window note below).
        // First line: who logged it, from UIC Dialer (so anyone reading Zoho knows where it came from).
        Description: [`Logged by ${rep} from UIC Dialer.`, outcome?.text, t?.summary, missed ? `Call details: ${link}` : `Recording and transcript: ${link}`].filter(Boolean).join("\n\n"),
        ...(owner ? { Owner: { id: owner } } : {}),
        // A Contact goes in Who_Id, with its Account (when known) in What_Id; a Lead goes in What_Id.
        ...(mod === "Contacts"
          ? { Who_Id: { id }, ...(acct ? { What_Id: { id: acct }, $se_module: "Accounts" } : {}) }
          : { What_Id: { id }, $se_module: mod }),
        ...(callResult ? { Call_Result: callResult } : {}),
        ...(fillFields && hasRecording ? { Voice_Recording__s: link } : {}),
        // Not on missed calls: nobody spoke, so there was no purpose.
        ...(this.cur.callPurpose && !missed ? { Call_Purpose: this.cur.callPurpose } : {}),
      };
      if (!missed && call.direction !== "INCOMING") rec["Outgoing_Call_Status"] = "Completed";
      return rec;
    };

    // Crash window: if the server dies after Zoho creates the Call but before crm_call_id is saved below, the
    // retry creates a second Call. Accepted (rare; both carry the same UIC link in Description) rather than
    // searching Zoho before every create.
    // First write: the rep's Zoho CRM phone app may already have logged this call ("Outgoing call to X"). Update that
    // Call instead of adding a second one.
    const app = !call.crmCallId && owner ? await this.zohoAppCall(call, owner).catch(() => null) : null;
    const firstRecord = (mod: ZohoModule, id: string, acct: string | null) => {
      const rec = callRecord(mod, id, acct);
      if (!app) return rec;
      // The app may have linked another record: clear its link so the Call carries only ours.
      if (mod === "Contacts" && !acct && app.what && app.what !== id) rec["What_Id"] = null;
      if (mod !== "Contacts" && app.who) rec["Who_Id"] = null;
      return rec;
    };
    let crmCallId: string;
    try {
      // The older-calls fill only adds fields: a Call someone deleted in Zoho stays deleted.
      crmCallId = await this.writeCall(w, call.crmCallId ?? app?.id ?? null, firstRecord(linked.module, linked.id, linked.account), !fieldsOnly);
    } catch (err) {
      if (err instanceof GoneInZoho) {
        await this.db.call.update({ where: { id: call.id }, data: { ...done, crmStatus: "SYNCED" } });
        return "SKIPPED";
      }
      if (!(err instanceof ZohoError && err.code === "INVALID_DATA" && ["Who_Id", "What_Id"].includes(String(err.details?.["api_name"])))) throw err;
      // The linked Contact / Lead was deleted or converted in Zoho: forget it so the retry matches again
      // instead of failing on the dead id until the call runs out of attempts.
      await this.db.call.update({ where: { id: call.id }, data: { crmRecordModule: null, crmRecordId: null } });
      // A Sales OS lead Zoho no longer has (converted or deleted): find the record by phone right away instead.
      if (!salesOsLead || stored) throw err;
      linked = await matchByPhone();
      if (!linked) return noMatch();
      crmCallId = await this.writeCall(w, call.crmCallId ?? app?.id ?? null, firstRecord(linked.module, linked.id, linked.account));
    }
    const module = linked.module;
    const record = linked;
    // Saved straight away so a failing note never causes a second Call record.
    await this.db.call.update({ where: { id: call.id }, data: { crmCallId, crmRecordModule: module, crmRecordId: record.id } });

    // New here, or made again because someone deleted it in Zoho.
    if (crmCallId !== call.crmCallId) await this.tagCall(w, crmCallId);

    let crmNoteId = call.crmNoteId;
    // Voicemail / no talk / operator message: the Call is logged, but there is nothing worth a Note.
    if (t && !t.tag && !(fieldsOnly && crmNoteId)) {
      const date = istKey(call.startedAt); // India day: a 2 am call is not "yesterday"
      const note = { Note_Title: `Call transcript – ${date}`, Note_Content: noteContent(tidyTranscript(t, (await loadFixer(this.db))({ agent: call.user.name, customer: call.contactName })), link) };
      crmNoteId = await this.upsert(w, "Notes", crmNoteId, { ...note, Parent_Id: { module: { api_name: module }, id: record.id } });
    }
    await this.db.call.update({ where: { id: call.id }, data: { ...done, crmStatus: "SYNCED", crmNoteId } });
    await clearQueued();
    return "SYNCED";
  }

  /** Tags a Call UIC logged (CALL_TAG). Only for filtering: a failure never fails or repeats the call. */
  private async tagCall(w: ZohoClient, id: string) {
    await w.request("POST", `Calls/${id}/actions/add_tags`, tagBody([CALL_TAG])).catch(() => {});
  }

  /** Creates or updates the Call; if Zoho refuses Call_Result or Voice_Recording__s, sends it again without them. */
  private async writeCall(w: ZohoClient, id: string | null, rec: Record<string, unknown>, recreate = true): Promise<string> {
    try {
      return await withMark(CALL_MARK, (mark) => this.upsert(w, "Calls", id, { ...rec, ...mark }, recreate));
    } catch (err) {
      const field = err instanceof ZohoError && err.code === "INVALID_DATA" ? String(err.details?.["api_name"] ?? "") : "";
      if (!(OPTIONAL_CALL_FIELDS as readonly string[]).includes(field) || !OPTIONAL_CALL_FIELDS.some((k) => k in rec)) throw err;
      const rest = { ...rec };
      for (const k of OPTIONAL_CALL_FIELDS) delete rest[k];
      return withMark(CALL_MARK, (mark) => this.upsert(w, "Calls", id, { ...rest, ...mark }, recreate));
    }
  }

  /**
   * The Zoho Lead id of the Sales OS lead this call was to (Sales OS leads are Zoho Leads with the same id): the lead
   * Sales OS matched the call to, else the newest Sales OS lead filed for this number by the time of the call.
   */
  private async salesOsLeadId(call: { id: string; phoneE164: string | null; startedAt: Date }): Promise<string | null> {
    const push = await this.db.salesOsCallPush.findUnique({ where: { callId: call.id }, select: { salesOsLeadId: true } });
    if (push?.salesOsLeadId && ZOHO_ID.test(push.salesOsLeadId)) return push.salesOsLeadId;
    if (!call.phoneE164) return null;
    const ev = await this.db.leadEvent.findFirst({
      where: { source: { name: SALES_OS_SOURCE }, status: { not: "INVALID" }, contact: { phoneE164: call.phoneE164 }, createdAt: { lte: call.startedAt } },
      orderBy: { createdAt: "desc" },
      select: { externalId: true },
    });
    return ev?.externalId && ZOHO_ID.test(ev.externalId) ? ev.externalId : null;
  }

  /**
   * The Call the rep's Zoho CRM phone app logged for this same call: created by the rep's Zoho user, same call type,
   * starting within ZOHO_APP_MATCH_MS (closest wins; the number in its Subject breaks ties), and not already another
   * dialer call's Zoho Call. what / who: the records the app linked it to.
   */
  private async zohoAppCall(
    call: { id: string; startedAt: Date; direction: keyof typeof CALL_TYPE; phoneE164: string | null; phoneRaw: string | null },
    ownerZohoId: string,
  ): Promise<{ id: string; what: string | null; who: string | null } | null> {
    const from = new Date(call.startedAt.getTime() - ZOHO_APP_MATCH_MS);
    const to = new Date(call.startedAt.getTime() + ZOHO_APP_MATCH_MS);
    const found = await this.client.searchCalls(
      `((Created_By:equals:${ownerZohoId})and(Call_Start_Time:between:${criteriaTime(from)},${criteriaTime(to)}))`,
      ["Subject", "Call_Start_Time", "Call_Type", "What_Id", "Who_Id"],
    );
    const type = CALL_TYPE[call.direction];
    const key = numberKey(call.phoneE164 ?? call.phoneRaw ?? "");
    const lookupId = (v: unknown) => (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : null);
    const cands = found
      .filter((r) => r["Call_Type"] === type && typeof r["Call_Start_Time"] === "string")
      .map((r) => {
        const num = subjectNumber(r["Subject"]);
        return {
          id: r.id,
          what: lookupId(r["What_Id"]),
          who: lookupId(r["Who_Id"]),
          gap: Math.abs(Date.parse(r["Call_Start_Time"] as string) - call.startedAt.getTime()),
          // Another number in the Subject: a different call.
          sameNumber: num === null ? null : key.length >= 6 && num === key,
        };
      })
      .filter((c) => c.gap <= ZOHO_APP_MATCH_MS && c.sameNumber !== false)
      .sort((a, b) => Number(b.sameNumber === true) - Number(a.sameNumber === true) || a.gap - b.gap);
    for (const c of cands) {
      const taken = await this.db.call.findFirst({ where: { crmCallId: c.id, NOT: { id: call.id } }, select: { id: true } });
      if (!taken) return { id: c.id, what: c.what, who: c.who };
    }
    return null;
  }

  /**
   * Updates an existing record; creates a new one only when Zoho says the old one no longer exists (unless recreate is
   * false: then GoneInZoho is thrown).
   */
  private async upsert(w: ZohoClient, module: string, id: string | null, data: Record<string, unknown>, recreate = true): Promise<string> {
    if (id) {
      try {
        // Only Note_Title / Note_Content can change on a note. Zoho refuses any change of a Call's Call_Type
        // ("Call type cannot be modified"), so an existing Call keeps the type it was created with.
        const { Parent_Id: _p, ...rest } = data;
        if (module === "Calls") delete rest["Call_Type"];
        return await w.update(module, id, rest);
      } catch (err) {
        if (!isNotFound(err)) throw err;
        if (!recreate) throw new GoneInZoho();
      }
    }
    return w.create(module, data);
  }

  /** One loop pass: claims a batch and syncs it. Throws CrmGlobalError (remaining claims released) on auth / outage. */
  async tick(): Promise<number> {
    const ids = await this.claim();
    await this.syncAll(ids);
    const room = Math.min(CRM_FIELDS_PER_TICK, CRM_BATCH - ids.length);
    const old = room > 0 ? await this.fillOldCalls(room) : 0;
    const n = ids.length + old + (await this.contactTick()) + (await this.followUpTick());
    // Zoho callbacks for the day view: refreshed every few minutes (Settings > Zoho CRM), not at night unless asked;
    // a failure keeps the last list. The first read after a restart always runs.
    const every = (this.cur.callbacksEveryMin ?? ZOHO_CALLBACKS_EVERY_MS / MIN) * MIN;
    if (
      this.cur.syncFollowUps !== false &&
      (!this.zohoScheduled || (this.now().getTime() - this.zohoScheduled.at >= every && (this.cur.callbacksAtNight || !isIndiaNight(this.now()))))
    ) {
      await this.refreshZohoCallbacks().catch((e: unknown) => {
        if (isGlobalError(e)) throw new CrmGlobalError((e instanceof Error ? e.message : String(e)).slice(0, 500));
      });
    }
    return n;
  }

  /** Older-calls fill: rewrites up to `limit` Calls synced before it started (the Call only, not the Note). */
  async fillOldCalls(limit: number): Promise<number> {
    const ids = await this.claimOldForFields(limit);
    await this.syncAll(ids, true);
    return ids.length;
  }

  private async syncAll(ids: string[], fieldsOnly = false) {
    for (let i = 0; i < ids.length; i++) {
      try {
        await this.syncClaimed(ids[i]!, fieldsOnly);
      } catch (err) {
        await this.release(ids.slice(i + 1));
        throw err;
      }
    }
  }

  /** Leases calls synced before the older-calls fill started that still lack Call_Result / Voice_Recording__s. */
  private async claimOldForFields(limit: number): Promise<string[]> {
    await this.refresh();
    if (this.cur.fillCallFields === false) return [];
    const cutoff = await fieldsBackfillCutoff(this.db);
    if (!cutoff) return [];
    const now = this.now();
    // Rewritten only as the rep who made the call: reps not connected to Zoho wait until they are.
    const repMode = !!this.o.reps && this.cur.useRepZoho !== false;
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      UPDATE "calls" SET "crm_locked_until" = ${new Date(now.getTime() + CRM_LEASE_MS)}
      WHERE "id" IN (
        SELECT c."id" FROM "calls" c
        WHERE ${oldFieldsSql(cutoff)}
          AND (c."crm_locked_until" IS NULL OR c."crm_locked_until" <= ${now})
          ${repMode ? Prisma.sql`AND c."user_id" IN (SELECT "user_id" FROM "zoho_connections" WHERE "failed_at" IS NULL)` : Prisma.empty}
        ORDER BY c."started_at" DESC LIMIT ${limit}
        FOR UPDATE OF c SKIP LOCKED)
      RETURNING "id"`;
    return rows.map((r) => r.id);
  }

  // ---- Contacts: Lead Status / Tags ----

  /** Leases contacts whose leadStatus / tags changed and are due (same lease + backoff rules as calls). */
  async claimContacts(limit = CRM_BATCH): Promise<string[]> {
    const now = this.now();
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      UPDATE "contacts" SET "crm_locked_until" = ${new Date(now.getTime() + CRM_LEASE_MS)}
      WHERE "id" IN (
        SELECT "id" FROM "contacts"
        WHERE "crm_queued_at" IS NOT NULL
          AND "crm_status" IS DISTINCT FROM ${WAITING_ZOHO}
          AND "crm_attempts" < ${CRM_MAX_ATTEMPTS}
          AND ("crm_next_attempt_at" IS NULL OR "crm_next_attempt_at" <= ${now})
          AND ("crm_locked_until" IS NULL OR "crm_locked_until" <= ${now})
        ORDER BY "crm_queued_at" ASC LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
      RETURNING "id"`;
    return rows.map((r) => r.id);
  }

  private async releaseContacts(ids: string[]) {
    if (ids.length) await this.db.contact.updateMany({ where: { id: { in: ids } }, data: { crmLockedUntil: null } });
  }

  // ---- Caller card: numbers UIC has never seen ----

  /** Recent Zoho answers by number (null = not in Zoho), so a caller ringing again doesn't search twice. */
  private whoCache = new Map<string, { at: number; who: ZohoCaller | null }>();

  /**
   * Who a number is in Zoho (Contact, else Lead): name, company, owner, lead status. Cached 10 minutes; null when
   * the number is not in Zoho, or when Zoho can't answer right now (not cached: the next ring asks again).
   */
  async whoIs(phoneE164: string): Promise<ZohoCaller | null> {
    const now = this.now().getTime();
    const hit = this.whoCache.get(phoneE164);
    if (hit && now - hit.at < WHO_CACHE_MS) return hit.who;
    let who: ZohoCaller | null;
    try {
      const m = await matchRecord(this.client, phoneE164);
      who = m ? zohoCallerOf(m.module, m.record) : null;
    } catch {
      return null;
    }
    if (this.whoCache.size >= WHO_CACHE_MAX) this.whoCache.clear();
    this.whoCache.set(phoneE164, { at: now, who });
    return who;
  }

  /** Asks Zoho now, never the cache ("Check Zoho now"): the record this number has, null = none. Throws when Zoho can't answer. */
  async findNow(phoneE164: string): Promise<(ZohoCaller & { module: ZohoModule; id: string }) | null> {
    const m = await matchRecord(this.client, phoneE164);
    const who = m ? zohoCallerOf(m.module, m.record) : null;
    this.whoCache.set(phoneE164, { at: this.now().getTime(), who });
    return m && who ? { ...who, module: m.module, id: m.record.id } : null;
  }

  // ---- Callbacks both ways with Zoho scheduled Calls ----

  /** Last read of Zoho's scheduled Calls (the reps' own callbacks set in Zoho), by owner email (lower case). */
  private zohoScheduled: { at: number; byEmail: Map<string, ZohoCallback[]> } | null = null;

  /** The rep's Zoho callbacks as of the last read (null: never read, or the switch is off). */
  zohoCallbacksFor(email: string): ZohoCallback[] | null {
    if (this.cur.syncFollowUps === false || !this.zohoScheduled) return null;
    return this.zohoScheduled.byEmail.get(email.toLowerCase()) ?? [];
  }

  /**
   * Reads the reps' open scheduled Zoho Calls (status Scheduled or Overdue; Completed / Cancelled ones are left out) from 2 days back to 2 days ahead,
   * with the linked record's phone. Calls the dialer itself scheduled (a contact's crm_follow_up_call_id) are left
   * out: the dialer follow-up already shows.
   */
  async refreshZohoCallbacks(now = this.now()): Promise<void> {
    const from = new Date(now.getTime() - ZOHO_CALLBACK_BACK_MS);
    const to = new Date(now.getTime() + ZOHO_CALLBACK_AHEAD_MS);
    const rows = (
      await this.client.searchCalls(
        `(((Outgoing_Call_Status:equals:Scheduled)or(Outgoing_Call_Status:equals:Overdue))and(Call_Start_Time:between:${criteriaTime(from)},${criteriaTime(to)}))`,
        ["Subject", "Call_Start_Time", "Call_Duration", "Outgoing_Call_Status", "Owner", "What_Id", "Who_Id"],
        200,
      )
    ).filter((r) => OPEN_CALL.has(String(r["Outgoing_Call_Status"])) && !r["Call_Duration"] && typeof r["Call_Start_Time"] === "string");
    const ours = new Set(
      (await this.db.contact.findMany({ where: { crmFollowUpCallId: { in: rows.map((r) => r.id) } }, select: { crmFollowUpCallId: true } })).map((c) => c.crmFollowUpCallId),
    );
    const link = (r: ZohoRecord) => {
      const who = r["Who_Id"] as { id?: string; name?: string } | null;
      const what = r["What_Id"] as { id?: string; name?: string } | null;
      if (who?.id) return { module: "Contacts" as const, id: who.id, name: who.name ?? null };
      if (what?.id && r["$se_module"] === "Leads") return { module: "Leads" as const, id: what.id, name: what.name ?? null };
      return null;
    };
    const mine = rows.filter((r) => !ours.has(r.id));
    const ids = { Leads: new Set<string>(), Contacts: new Set<string>() };
    for (const r of mine) {
      const l = link(r);
      if (l) ids[l.module].add(l.id);
    }
    const phones = new Map<string, string>();
    for (const module of ["Leads", "Contacts"] as const) {
      for (const rec of await this.client.byIds(module, [...ids[module]], ["Phone", "Mobile"])) {
        const p = [rec["Mobile"], rec["Phone"]].find((x): x is string => typeof x === "string" && !!x.trim());
        const e164 = p ? toE164(p, this.o.phoneRegion ?? "IN") : null;
        if (e164) phones.set(rec.id, e164);
      }
    }
    const byEmail = new Map<string, ZohoCallback[]>();
    for (const r of mine) {
      const owner = (r["Owner"] as { email?: string } | null)?.email?.toLowerCase();
      if (!owner) continue;
      const l = link(r);
      const list = byEmail.get(owner) ?? [];
      list.push({
        id: r.id,
        dueAt: new Date(r["Call_Start_Time"] as string),
        name: l?.name ?? String(r["Subject"]).replace(/^Call scheduled with\s*/i, "") ?? null,
        phoneE164: l ? (phones.get(l.id) ?? null) : null,
      });
      byEmail.set(owner, list);
    }
    this.zohoScheduled = { at: now.getTime(), byEmail };
  }

  /**
   * Dialer follow-ups to Zoho: a contact whose next follow-up changed gets a scheduled Call on its Zoho Lead / Contact
   * (created, moved, or set to Cancelled when the follow-up is cleared). A few per pass. Not in Zoho, or refused: noted
   * on the contact and not retried until the follow-up changes again. Auth / outage errors stop the pass (loop backoff).
   */
  async followUpTick(limit = CRM_FOLLOW_UPS_PER_TICK): Promise<number> {
    if (this.cur.syncFollowUps === false) return 0;
    await this.releaseConnected();
    const now = this.now();
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      UPDATE "contacts" SET "crm_locked_until" = ${new Date(now.getTime() + CRM_LEASE_MS)}
      WHERE "id" IN (
        SELECT "id" FROM "contacts"
        WHERE "owner_id" IS NOT NULL
          AND "next_follow_up_at" IS DISTINCT FROM "crm_follow_up_at"
          AND ("crm_follow_up_call_id" IS NOT NULL OR "next_follow_up_at" > ${now})
          AND ("crm_locked_until" IS NULL OR "crm_locked_until" <= ${now})
        ORDER BY "next_follow_up_at" ASC NULLS FIRST LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
      RETURNING "id"`;
    const ids = rows.map((r) => r.id);
    for (let i = 0; i < ids.length; i++) {
      try {
        await this.syncFollowUp(ids[i]!, now);
      } catch (err) {
        await this.releaseContacts(ids.slice(i));
        if (isGlobalError(err)) throw new CrmGlobalError((err instanceof Error ? err.message : String(err)).slice(0, 500));
        throw err;
      }
      await this.releaseContacts([ids[i]!]);
    }
    return ids.length;
  }

  /** "set by X in the UIC Dialer" for the follow-up: the person whose activity set this exact time; unknown: no name. */
  private async followUpAgenda(contactId: string, at: Date): Promise<string> {
    const a = await this.db.activity.findFirst({
      where: { contactId, followUpAt: at },
      orderBy: { occurredAt: "desc" },
      select: { user: { select: { name: true, email: true } } },
    });
    return a ? `Follow-up set by ${a.user.name || a.user.email} in the UIC Dialer.` : "Follow-up set in the UIC Dialer.";
  }

  private async syncFollowUp(contactId: string, now: Date): Promise<void> {
    const c = await this.db.contact.findUnique({ where: { id: contactId }, include: { owner: { select: { id: true, name: true, email: true } } } });
    if (!c) return;
    const next = c.nextFollowUpAt;
    const mark = (data: { crmFollowUpCallId?: string | null; crmFollowUpError?: string | null }) =>
      this.db.contact.update({ where: { id: c.id }, data: { crmFollowUpAt: next, crmFollowUpError: null, ...data } });
    // The scheduled call is written as the lead's owner too (their own Zoho sign-in), like their logged calls; nobody to
    // write as: noted and left until they connect (RepZoho.releaseWaiting) or the follow-up changes.
    const fw = await this.ownerWriter(c.owner);
    if (isHold(fw)) {
      await mark({ crmFollowUpError: `${WAITING_NOTE}${fw.hold}` });
      return;
    }
    const w = fw.w;
    // The Note (changes saved with the shared token) goes on the lead's own record, when the dialer knows it.
    const noteOn = async (r: { module: string; id: string } | null) => {
      if (!fw.viaShared.length) return;
      // Not linked here yet (lead status sync off, say): find the lead by its number for the Note.
      let on = r;
      if (!on) {
        const m = await matchLeadFirst(this.client, c.phoneE164).catch(() => null);
        on = m ? { module: m.module, id: m.record.id } : null;
      }
      if (on) await this.noteShared(fw, on.module, on.id);
    };
    const known = c.crmRecordModule && c.crmRecordId ? { module: c.crmRecordModule, id: c.crmRecordId } : null;
    try {
      if (!next) {
        // Cleared (done, or the outcome needs no follow-up): the Zoho one stops being a pending callback.
        if (c.crmFollowUpCallId) {
          await w.update("Calls", c.crmFollowUpCallId, { Outgoing_Call_Status: "Cancelled" }).catch((e: unknown) => {
            if (isGlobalError(e) || e instanceof HoldError) throw e; // refused (picklist) or gone: nothing more to do
          });
        }
        await noteOn(known);
        await mark({ crmFollowUpCallId: null });
        return;
      }
      const when = { Call_Start_Time: zohoDateTime(next), Outgoing_Call_Status: "Scheduled" };
      if (c.crmFollowUpCallId) {
        try {
          await withMark(CALL_MARK, (mark) => w.update("Calls", c.crmFollowUpCallId!, { ...when, ...mark }));
          await noteOn(known);
          await mark({});
          return;
        } catch (e) {
          if (!isNotFound(e)) throw e; // deleted in Zoho: schedule a new one below
        }
      }
      if (next <= now) {
        await mark({ crmFollowUpCallId: null });
        return;
      }
      let rec = c.crmRecordModule && c.crmRecordId ? { module: c.crmRecordModule as ZohoModule, id: c.crmRecordId } : null;
      if (!rec) {
        const m = await matchLeadFirst(this.client, c.phoneE164);
        rec = m ? { module: m.module, id: m.record.id } : null;
      }
      if (!rec) {
        await mark({ crmFollowUpCallId: null, crmFollowUpError: "Not in Zoho" });
        return;
      }
      const owner = c.owner ? await this.ownerId(c.owner.email) : undefined;
      const name = c.name?.trim() || c.phoneE164;
      const agenda = await this.followUpAgenda(c.id, next);
      const id = await withMark(CALL_MARK, (mark) => w.create("Calls", {
        ...mark,
        Subject: `Call scheduled with ${name}`.slice(0, 255),
        Call_Type: "Outbound",
        ...when,
        // Zoho shows a scheduled call's note as Call Agenda; Description stays empty on scheduled calls.
        Call_Agenda: agenda,
        ...(owner ? { Owner: { id: owner } } : {}),
        ...(rec.module === "Contacts" ? { Who_Id: { id: rec.id } } : { What_Id: { id: rec.id }, $se_module: rec.module }),
      }));
      await this.tagCall(w, id);
      await noteOn(rec);
      await mark({ crmFollowUpCallId: id });
    } catch (e) {
      if (isGlobalError(e)) throw e;
      if (e instanceof HoldError) return void (await mark({ crmFollowUpError: `${WAITING_NOTE}${e.message}` }));
      await mark({ crmFollowUpError: (e instanceof Error ? e.message : String(e)).slice(0, 500) });
    }
  }

  /**
   * Held lead changes (see ownerWriter) whose owner now has a working Zoho sign-in go on this pass: covers a lead moved
   * to a rep who was already connected, and a rep connecting while their lead was being held (else up to an hour late,
   * and a held follow-up never). Cheap: two indexed updates, nothing when nothing is held.
   */
  private async releaseConnected() {
    if (!this.o.reps || this.cur.useRepZoho === false) return;
    await this.db.$executeRaw`
      UPDATE "contacts" SET "crm_status" = NULL, "crm_next_attempt_at" = NULL, "crm_sync_error" = NULL
      WHERE "crm_status" = ${WAITING_ZOHO}
        AND "owner_id" IN (SELECT "user_id" FROM "zoho_connections" WHERE "failed_at" IS NULL)`;
    await this.db.$executeRaw`
      UPDATE "calls" SET "crm_status" = NULL, "crm_next_attempt_at" = NULL, "crm_sync_error" = NULL
      WHERE "crm_status" = ${WAITING_ZOHO}
        AND "user_id" IN (SELECT "user_id" FROM "zoho_connections" WHERE "failed_at" IS NULL)`;
    await this.db.$executeRaw`
      UPDATE "contacts" SET "crm_follow_up_at" = NULL, "crm_follow_up_error" = NULL
      WHERE "crm_follow_up_error" LIKE ${WAITING_NOTE + "%"}
        AND "owner_id" IN (SELECT "user_id" FROM "zoho_connections" WHERE "failed_at" IS NULL)`;
  }

  async contactTick(): Promise<number> {
    await this.refresh();
    await this.releaseConnected();
    const ids = await this.claimContacts();
    for (let i = 0; i < ids.length; i++) {
      try {
        await this.syncContactClaimed(ids[i]!);
      } catch (err) {
        await this.releaseContacts(ids.slice(i + 1));
        throw err;
      }
    }
    return ids.length;
  }

  /** Syncs one contact now (tests, admin). A global error comes back as ERROR; the contact is untouched. */
  async syncContact(contactId: string): Promise<{ status: CrmStatus | "BUSY" | "SKIPPED"; error?: string }> {
    await this.refresh();
    const now = this.now();
    const n = await this.db.$executeRaw`
      UPDATE "contacts" SET "crm_locked_until" = ${new Date(now.getTime() + CRM_LEASE_MS)}
      WHERE "id" = ${contactId}::uuid AND ("crm_locked_until" IS NULL OR "crm_locked_until" <= ${now})`;
    if (n !== 1) return { status: "BUSY" };
    try {
      return { status: await this.syncContactClaimed(contactId) };
    } catch (err) {
      if (err instanceof CrmGlobalError) return { status: "ERROR", error: err.message };
      throw err;
    }
  }

  private async syncContactClaimed(contactId: string): Promise<CrmStatus | "SKIPPED"> {
    try {
      return await this.syncContactInner(contactId);
    } catch (err) {
      if (err instanceof HoldError) return this.holdContact(contactId, err.message);
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      if (isGlobalError(err)) throw new CrmGlobalError(msg);
      const c = await this.db.contact.findUnique({ where: { id: contactId }, select: { crmAttempts: true } });
      const attempts = (c?.crmAttempts ?? 0) + 1;
      await this.db.contact.update({
        where: { id: contactId },
        data: {
          crmStatus: "ERROR",
          crmSyncError: msg,
          crmAttempts: attempts,
          crmNextAttemptAt: new Date(this.now().getTime() + Math.min(2 ** attempts * MIN, 6 * 60 * MIN)),
          ...(attempts >= CRM_MAX_ATTEMPTS ? { crmQueuedAt: null } : {}),
        },
      });
      return "ERROR";
    } finally {
      await this.releaseContacts([contactId]);
    }
  }

  /** Waits (see ownerWriter): out of the queue until the owner has a working sign-in (releaseConnected, every pass). */
  private async holdContact(contactId: string, what: string): Promise<typeof WAITING_ZOHO> {
    await this.db.contact.update({
      where: { id: contactId },
      data: { crmStatus: WAITING_ZOHO, crmSyncError: `${WAITING_NOTE}${what}`.slice(0, 500), crmNextAttemptAt: null },
    });
    return WAITING_ZOHO;
  }

  /**
   * Pushes the contact's Lead Status and tags to its Zoho record (found by phone: Leads first, then Contacts).
   * Leads get Lead_Status (PUT) and tags; Contacts only tags (they have no Lead_Status). Tags removed in UIC are
   * removed in Zoho only when they are on the allowed list (tags added in Zoho by hand are left alone).
   */
  private async syncContactInner(contactId: string): Promise<CrmStatus | "SKIPPED"> {
    const c = await this.db.contact.findUnique({ where: { id: contactId }, include: { owner: { select: { id: true, name: true, email: true } } } });
    if (!c) return "SKIPPED";
    const now = this.now();
    const queuedAt = c.crmQueuedAt;
    const done = { crmSyncError: null, crmAttempts: 0, crmNextAttemptAt: null, crmSyncedAt: now };
    const clearQueued = () =>
      this.db.contact.updateMany({ where: { id: c.id, crmQueuedAt: queuedAt }, data: { crmQueuedAt: null } });

    let module = c.crmRecordModule as ZohoModule | null;
    let id = module ? c.crmRecordId : null;
    let created = false;
    // Writes as the lead's owner (their own Zoho sign-in); searches stay on the shared client. Nobody to write as: wait.
    const ow = await this.ownerWriter(c.owner);
    if (isHold(ow)) return this.holdContact(c.id, ow.hold);
    const w = ow.w;
    // Who made this change in UIC (null: the API, or before this was kept), for the note in Zoho.
    const actor = c.crmChangedById
      ? ((await this.db.user.findUnique({ where: { id: c.crmChangedById }, select: { name: true, email: true } })) ?? null)
      : null;
    const actorName = actor ? actor.name || actor.email : null;
    if (!id) {
      const m = await matchLeadFirst(this.client, c.phoneE164);
      if (m) {
        module = m.module;
        id = m.record.id;
      } else if (this.cur.createUnknownLeads) {
        module = "Leads";
        const owner = c.owner ? await this.ownerId(c.owner.email) : undefined;
        id = await withMark(RECORD_MARK, (mark) => w.create("Leads", {
          ...mark,
          Description: `Created by ${actorName ?? "someone"} from UIC Dialer on ${istStamp(this.now())}.`,
          Last_Name: c.name?.trim() || c.phoneE164,
          Phone: c.phoneE164,
          Lead_Source: LEAD_SOURCE,
          ...(c.company ? { Company: c.company } : {}),
          ...(c.leadStatus ? { Lead_Status: c.leadStatus } : {}),
          ...(owner ? { Owner: { id: owner } } : {}),
        }));
        created = true;
        // Saved before anything else can fail, so a retry reuses this Lead.
        await this.db.contact.update({ where: { id: c.id }, data: { crmRecordModule: module, crmRecordId: id, crmSyncedTags: [] } });
      } else {
        await this.db.contact.update({ where: { id: c.id }, data: { ...done, crmStatus: "NO_MATCH" } });
        await clearQueued();
        return "NO_MATCH";
      }
    }
    if (!module || !id) return "SKIPPED";

    try {
      // Only a status UIC knows: null means "not set here", and sending it would wipe the status Zoho has.
      // Only a status UIC changed since it last sent one (a tag-only change doesn't resend or re-announce it).
      const statusChanged = module === "Leads" && !!c.leadStatus && c.leadStatus !== c.crmSyncedLeadStatus;
      if (!created && statusChanged) {
        const lead = id;
        await withMark(RECORD_MARK, (mark) => w.update("Leads", lead, { Lead_Status: c.leadStatus, ...mark }));
      }
      const synced = new Set(created ? [] : c.crmSyncedTags);
      const add = c.tags.filter((t) => !synced.has(t));
      const allowed = new Set((await getLeadSettings(this.db)).allowedTags);
      const remove = [...synced].filter((t) => !c.tags.includes(t) && allowed.has(t));
      if (add.length) await w.request("POST", `${module}/${id}/actions/add_tags`, tagBody(add));
      if (remove.length) await w.request("POST", `${module}/${id}/actions/remove_tags`, tagBody(remove));
      // A tag-only change ticks the "By UIC Dialer" column on its own. trigger []: no Zoho workflow (some change the
      // lead's owner) may run just because of the tick. Extra: a refusal doesn't undo the tags.
      if (!created && !statusChanged && (add.length || remove.length)) {
        await w.request("PUT", `${module}/${id}`, { data: [RECORD_MARK], trigger: [] }).catch((e: unknown) => {
          if (isGlobalError(e) || e instanceof HoldError) throw e;
        });
      }
      // A note on the lead: what UIC changed, who did it and when, so anyone in Zoho can see where it came from.
      const changes = [
        ...(created ? ["created this lead"] : statusChanged ? [`set Lead Status to ${c.leadStatus}`] : []),
        ...(add.length ? [`added ${add.length === 1 ? "tag" : "tags"} ${add.join(", ")}`] : []),
        ...(remove.length ? [`removed ${remove.length === 1 ? "tag" : "tags"} ${remove.join(", ")}`] : []),
      ];
      if (changes.length) {
        const who = actorName ? `${actorName} from UIC Dialer` : "UIC Dialer";
        await (ow.raw ?? w)
          .create("Notes", {
            Note_Title: `UIC Dialer: changed by ${actorName ?? "UIC Dialer"}`.slice(0, 120),
            Note_Content: `${who} ${changes.join("; ")} on ${istStamp(this.now())}.`,
            Parent_Id: { module: { api_name: module }, id },
          })
          .catch((e: unknown) => {
            if (isGlobalError(e)) throw e; // the note is extra: anything else doesn't undo the change
          });
      }
      await this.noteShared(ow, module, id);
    } catch (err) {
      // A change already saved with the shared token keeps its Note even when a later step failed (the retry may then
      // save the rest as the rep, and the shared name would stay unexplained).
      if (ow.viaShared.length && !isNotFound(err)) await this.noteShared(ow, module, id).catch(() => {});
      // The linked record was deleted or converted in Zoho: forget it so the retry matches by phone again.
      if (isNotFound(err)) {
        await this.db.contact.update({ where: { id: c.id }, data: { crmRecordModule: null, crmRecordId: null, crmSyncedTags: [] } });
      }
      throw err;
    }
    await this.db.contact.update({
      where: { id: c.id },
      data: { ...done, crmStatus: "SYNCED", crmRecordModule: module, crmRecordId: id, crmSyncedTags: c.tags, ...(module === "Leads" ? { crmSyncedLeadStatus: c.leadStatus } : {}) },
    });
    await clearQueued();
    return "SYNCED";
  }

  /** Marks the last N days of transcribed and dialer calls (not yet synced) for the loop. */
  async queueBackfill(days = CRM_BACKFILL_DAYS): Promise<number> {
    const since = new Date(this.now().getTime() - days * 24 * 60 * MIN);
    const r = await this.db.call.updateMany({
      where: {
        startedAt: { gte: since },
        OR: [{ crmStatus: null }, { crmStatus: { not: "SYNCED" } }],
        AND: [{ OR: [{ status: "TRANSCRIBED" }, { via: { in: ["LAPTOP", "APP"] } }] }],
      },
      data: { crmQueuedAt: this.now(), crmAttempts: 0, crmNextAttemptAt: null },
    });
    return r.count;
  }

  /** Admin resync of one call: clears backoff, syncs now. */
  async resync(callId: string) {
    await this.db.call.update({ where: { id: callId }, data: { crmQueuedAt: this.now(), crmAttempts: 0, crmNextAttemptAt: null } });
    return this.syncCall(callId);
  }
}

/** Zoho's "this record id doesn't exist" answers: HTTP 404, or INVALID_DATA on the id field. */
/** The record was deleted in Zoho and the caller asked not to create it again. */
class GoneInZoho extends Error {
  constructor() {
    super("deleted in Zoho");
  }
}

export function isNotFound(err: unknown): boolean {
  return err instanceof ZohoError && (err.status === 404 || (err.code === "INVALID_DATA" && err.details?.["api_name"] === "id"));
}

/** Loop-wide health, shown on the dashboard. */
export interface CrmLoopHealth {
  failingSince: Date | null;
  lastError: string | null;
  nextRunAt: Date | null;
}

/** Starts the older-calls fill once (main.ts): calls synced before now get Call_Result / Voice_Recording__s. */
export async function startFieldsBackfill(db: Db, now = new Date()): Promise<void> {
  await db.alertState.createMany({ data: [{ key: CRM_FIELDS_BACKFILL_KEY, resolvedAt: now }], skipDuplicates: true });
}

async function fieldsBackfillCutoff(db: Db): Promise<Date | null> {
  return (await db.alertState.findUnique({ where: { key: CRM_FIELDS_BACKFILL_KEY } }))?.resolvedAt ?? null;
}

/** Synced before the cutoff, nothing else pending, and something to fill (an outcome or a recording). */
function oldFieldsSql(cutoff: Date): Prisma.Sql {
  return Prisma.sql`
    c."crm_status" = 'SYNCED' AND c."crm_call_id" IS NOT NULL AND c."crm_synced_at" < ${cutoff}
    AND c."crm_queued_at" IS NULL
    AND ((c."file_path" IS NOT NULL AND c."audio_deleted_at" IS NULL)
      OR EXISTS (SELECT 1 FROM "activities" a WHERE a."call_id" = c."id" AND a."outcome" IS NOT NULL))`;
}

/** Older calls still waiting for Call_Result / Voice_Recording__s; null when that fill never started. */
async function oldCallsToFill(db: Db): Promise<number | null> {
  const cutoff = await fieldsBackfillCutoff(db);
  if (!cutoff) return null;
  const [r] = await db.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM "calls" c WHERE ${oldFieldsSql(cutoff)}`;
  return Number(r?.n ?? 0);
}

/** Reps whose calls wait for their Zoho sign-in, most first (Sync health: who to ask to connect). */
async function waitingByRep(db: Db) {
  const g = await db.call.groupBy({ by: ["userId"], where: { crmStatus: WAITING_ZOHO }, _count: true });
  if (!g.length) return [];
  const users = await db.user.findMany({ where: { id: { in: g.map((x) => x.userId) } }, select: { id: true, name: true, email: true, active: true } });
  const by = new Map(users.map((u) => [u.id, u]));
  return g
    .map((x) => ({ name: by.get(x.userId)?.name || by.get(x.userId)?.email || "?", active: by.get(x.userId)?.active ?? false, calls: x._count }))
    .sort((a, b) => b.calls - a.calls);
}

export async function crmStats(db: Db, enabled: boolean, health?: CrmLoopHealth) {
  const [groups, queued, lastError, oldToFill] = await Promise.all([
    db.call.groupBy({ by: ["crmStatus"], _count: true, where: { crmStatus: { not: null } } }),
    // Rows out of attempts won't run again, so they don't count as queued.
    // Calls waiting for their rep's Zoho sign-in aren't a backlog (they show in their own group).
    db.call.count({ where: { crmQueuedAt: { not: null }, crmAttempts: { lt: CRM_MAX_ATTEMPTS }, OR: [{ crmStatus: null }, { crmStatus: { not: WAITING_ZOHO } }] } }),
    db.call.findFirst({ where: { crmStatus: "ERROR" }, orderBy: { updatedAt: "desc" }, select: { crmSyncError: true } }),
    enabled ? oldCallsToFill(db) : Promise.resolve(null),
  ]);
  const n = (s: CrmStatus) => groups.find((g) => g.crmStatus === s)?._count ?? 0;
  return {
    enabled,
    synced: n("SYNCED"),
    noMatch: n("NO_MATCH"),
    errors: n("ERROR"),
    queued,
    // Calls waiting for their rep to connect Zoho (additive), and whose.
    waitingForZoho: n(WAITING_ZOHO),
    waitingByRep: await waitingByRep(db),
    lastError: lastError?.crmSyncError ?? null,
    // Whole sync paused by an auth / outage error (additive).
    failing: !!health?.failingSince,
    globalError: health?.lastError ?? null,
    // Older calls still getting Call_Result / Voice Recording (null: that fill never started).
    oldToFill,
  };
}

export interface CrmLoopOptions {
  db: Db;
  onError: (err: unknown) => void;
  /** Zoho Cliq sender; when set, a global failure raises one deduped alert and success resolves it. */
  alert?: AlertSender | undefined;
  now?: () => Date;
}

/**
 * Drives CrmSync.tick() with a whole-loop backoff after global failures (5 to 60 min).
 * Per-call attempts are not used up while Zoho itself is unusable.
 */
export class CrmLoop {
  readonly health: CrmLoopHealth = { failingSince: null, lastError: null, nextRunAt: null };
  private failures = 0;
  private readonly now: () => Date;

  constructor(
    private readonly sync: CrmSync,
    private readonly o: CrmLoopOptions,
  ) {
    this.now = o.now ?? (() => new Date());
  }

  /** One scheduled run; skipped while backing off. Returns calls processed, or null when skipped / failed. */
  async runOnce(): Promise<number | null> {
    const now = this.now();
    if (this.health.nextRunAt && this.health.nextRunAt > now) return null;
    try {
      const n = await this.sync.tick();
      this.failures = 0;
      this.health.nextRunAt = null;
      if (this.health.failingSince) {
        this.health.failingSince = null;
        this.health.lastError = null;
        if (this.o.alert) await resolveAlert(this.o.db, this.o.alert, CRM_ALERT_KEY, "Zoho CRM sync is working again.", now);
      }
      return n;
    } catch (err) {
      if (!(err instanceof CrmGlobalError)) {
        this.o.onError(err);
        return null;
      }
      const wait = CRM_GLOBAL_BACKOFF_MS[Math.min(this.failures, CRM_GLOBAL_BACKOFF_MS.length - 1)]!;
      this.failures++;
      this.health.failingSince ??= now;
      this.health.lastError = err.message;
      this.health.nextRunAt = new Date(now.getTime() + wait);
      this.o.onError(err);
      if (this.o.alert) {
        const text = `Zoho CRM sync failing: ${err.message}. Next try in ${wait / MIN} min.`;
        await sendAlert(this.o.db, this.o.alert, CRM_ALERT_KEY, text, now).catch((e: unknown) => this.o.onError(e));
      }
      return null;
    }
  }
}

/** Starts the 1-minute CRM loop (main.ts only). stop() stops scheduling and resolves when a running pass ends. */
export function startCrmLoop(loop: CrmLoop): { stop: () => Promise<void> } {
  let current: Promise<unknown> = Promise.resolve();
  let running = false;
  let stopped = false;
  const tick = () => {
    if (running || stopped) return;
    running = true;
    current = loop.runOnce().finally(() => {
      running = false;
    });
  };
  const timer = setInterval(tick, CRM_TICK_MS);
  timer.unref();
  tick();
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await current.catch(() => {});
    },
  };
}

export function crmFromConfig(db: Db, config: Config, client: ZohoClient, reps?: RepZoho) {
  return new CrmSync(db, client, {
    reps,
    publicUrl: config.PUBLIC_URL,
    summarizeEnabled: config.SUMMARIZE_ENABLED,
    createUnknownLeads: config.ZOHO_CREATE_UNKNOWN_LEADS,
    phoneRegion: config.DEFAULT_PHONE_REGION,
    live: () => crmLiveFromSettings(db, config),
  });
}

/** Settings > Zoho CRM + Settings > AI (summaries) as sync options. */
export async function crmLiveFromSettings(db: Db, config: Config): Promise<CrmLiveOptions> {
  const [crm, ai] = await Promise.all([getCrmSettings(db, config), getAiSettings(db, config)]);
  return {
    // AI on click: most calls never get a summary, so Zoho doesn't wait for one (a later summary is re-sent).
    summarizeEnabled: ai.summarize && !ai.onDemand,
    createUnknownLeads: crm.createUnknownLeads,
    dialerSettleMin: crm.dialerSettleMin,
    summaryWaitMin: crm.summaryWaitMin,
    fillCallFields: crm.fillCallFields,
    pullZohoLeadStatus: crm.pullZohoLeadStatus,
    callPurpose: crm.callPurpose,
    syncFollowUps: crm.syncFollowUps,
    syncMissedCalls: crm.syncMissedCalls,
    useRepZoho: crm.useRepZoho,
    callbacksEveryMin: crm.callbacksEveryMin,
    callbacksAtNight: crm.callbacksAtNight,
    repRefusedRecheckHours: crm.repRefusedRecheckHours,
  };
}
