export type Role = "ADMIN" | "MANAGER" | "AGENT";
export type Direction = "INCOMING" | "OUTGOING" | "MISSED" | "UNKNOWN";
export type CallStatus = "PENDING_UPLOAD" | "UPLOADED" | "TRANSCRIBING" | "TRANSCRIBED" | "FAILED" | "NO_RECORDING";
/** How an outgoing call was dialled; null for incoming calls and older rows. */
export type DialVia = "LAPTOP" | "APP" | "PHONE_DIALER";

export interface Me {
  id: string;
  email: string;
  name: string | null;
  role: Role;
  team: string | null;
  isHead?: boolean;
  /** An admin who sees everything, other admins included on Performance (older servers leave it out). */
  superAdmin?: boolean;
  pictureUrl: string | null;
  /** Settings > Calling: a connected call's outcome must be picked (older servers leave it out: optional). */
  outcomeRequired?: boolean;
  /** May open the Performance page. */
  perfViewer?: boolean;
  /** Dashboard pages this user may open (role defaults, changed per person in Users > Edit > Pages). */
  pages?: string[];
}

export type PageKey = "today" | "contacts" | "calls" | "lists" | "team" | "health" | "users" | "departments" | "settings" | "audit" | "spending" | "performance";
export const ROLE_PAGES: Record<Role, PageKey[]> = {
  ADMIN: ["today", "contacts", "calls", "lists", "team", "health", "users", "departments", "settings", "audit", "spending", "performance"],
  MANAGER: ["today", "contacts", "calls", "lists", "team", "health", "users", "performance"],
  AGENT: ["today", "contacts", "calls", "lists", "performance"],
};
export const PAGE_LABEL: Record<PageKey, string> = {
  today: "Today", contacts: "Contacts", calls: "Calls", lists: "Call lists", team: "Team", health: "Sync health", users: "Users",
  departments: "Departments", settings: "Settings", audit: "Audit log", spending: "Spending", performance: "Performance",
};
/** View pages an admin may turn on for a rep or manager (server: auth/pages.ts GRANTABLE). */
export const GRANTABLE_PAGES: PageKey[] = ["team", "spending", "audit"];
/** Whether this user may open a page (older servers send no list: role defaults). */
export const canOpen = (me: Pick<Me, "role" | "pages">, page: PageKey) => (me.pages ?? ROLE_PAGES[me.role]).includes(page);
export interface UserRef {
  id: string;
  name: string | null;
  email: string;
}
export interface CallItem {
  id: string;
  phoneE164: string | null;
  phoneRaw: string | null;
  contactName: string | null;
  direction: Direction;
  startedAt: string;
  durationS: number | null;
  status: CallStatus;
  /** The phone's call-log type (MISSED, REJECTED, ...); null for calls known only from a recording. */
  logType?: string | null;
  /** Why the recording was not sent for transcription: NOT_CONNECTED | TOO_SHORT; null = sent. */
  skipReason?: string | null;
  via?: DialVia | null;
  /** The rep's own number the call used (from its SIM); absent on older servers/apps. */
  fromNumber?: string | null;
  simSlot?: number | null;
  simCarrier?: string | null;
  user: UserRef;
  /** tag: VOICEMAIL / NO_SPEECH / NETWORK_MESSAGE when there was no real talk (not translated or summarized). */
  transcript: { language: string | null; tag?: string | null } | null;
  /** Overall AI score (0..100); absent on older servers. */
  score?: number | null;
  /** A call between our own people: no coaching, no next call plan, not sent to Zoho. */
  internal?: boolean;
  /** The lead (CRM contact) with this number: its name and owner; null when the number isn't a lead. */
  lead?: { id: string; name: string | null; company: string | null; owner: UserRef | null } | null;
}
export interface CallPage {
  items: CallItem[];
  nextCursor: string | null;
}
export interface JobState {
  status: "QUEUED" | "RUNNING" | "DONE" | "FAILED" | "WAITING_BUDGET";
  lastError: string | null;
  runAfter: string;
}
export interface CallDetail extends Omit<CallItem, "transcript" | "score"> {
  /** Latest transcription job when there is no transcript; latest summary job when there is no summary. */
  transcribeJob?: JobState | null;
  summaryJob?: JobState | null;
  score?: ScoreDto | null;
  scorePending?: boolean;
  /** AI on click (Settings > AI): what the page offers, and whether a clicked summary / score is on its way. */
  ai?: CallAi;
  filePath: string | null;
  /** Set when the retention setting deleted the audio (transcript kept). */
  audioDeletedAt?: string | null;
  crm?: CallCrm;
  mimeType: string | null;
  fileSize: string | null;
  transcript: {
    text: string;
    language: string | null;
    provider: string | null;
    /** VOICEMAIL / NO_SPEECH / NETWORK_MESSAGE: no real talk, so no translation or summary. */
    tag?: string | null;
    /** Provider segments; after translation each object also carries `en`. */
    segments: unknown;
    textEn?: string | null;
    /** The call was in English: both versions say the same, so one is enough. */
    sameInEnglish?: boolean;
    translationModel?: string | null;
    translationPending?: boolean;
    /** AI summary (Milestone 5); absent on older servers, null until summarized. */
    summary?: string | null;
    actionItems?: string[] | null;
    sentiment?: Sentiment | null;
    tags?: string[] | null;
    speakerRoles?: SpeakerRole[] | null;
    summaryModel?: string | null;
    summaryPending?: boolean;
  } | null;
}
export interface CallAi {
  onDemand: boolean;
  summaries: boolean;
  scoring: boolean;
  /** Why this call gets no coaching score, in plain words (internal, too short, too unclear); null when it can have one. */
  noScore?: string | null;
  /** The call is still being transcribed (a clicked summary / score follows). */
  transcribing: boolean;
  summaryWorking: boolean;
  scoreWorking: boolean;
}
export type AiRequest = { state: "done" | "working" } | { state: "unavailable"; reason: string };
export type Sentiment = "positive" | "neutral" | "negative" | "mixed";
export interface SpeakerRole {
  speaker: string;
  role: "Agent" | "Customer" | "Colleague" | "Unknown";
}
export interface CompressionStats {
  compressedCalls: number;
  bytesSaved: number;
  /** Transcribed recordings above 40 kbps not compressed or queued yet. */
  eligibleCalls: number;
  queuedJobs: number;
}
export interface TranslateBackfillResult {
  queued: number;
}
export interface User {
  id: string;
  email: string;
  name: string | null;
  role: Role;
  team: string | null;
  /** Head of their department (a MANAGER). Sees the whole department. */
  isHead?: boolean;
  /** Super admin: sees everything; only another super admin can change them. */
  superAdmin?: boolean;
  /** The manager a member reports to; that manager sees the member's calls. */
  managerId?: string | null;
  active: boolean;
  excludedNumbers: string[];
  lastLoginAt: string | null;
  createdAt: string;
  _count?: { calls: number };
  targetCallsPerDay?: number | null;
  targetTalkMinPerDay?: number | null;
  /** Performance page: the reps this user may see there (empty = no access). */
  perfViewIds?: string[];
  pagesGranted?: string[];
  pagesRevoked?: string[];
}
export interface DeviceSim {
  key: string;
  slot: number | null;
  carrier: string | null;
  number: string | null;
  /** SIM | USER | ADMIN */
  numberSetBy: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  isNew: boolean;
}
export interface Device {
  id: string;
  userId: string;
  installId: string;
  model: string | null;
  androidVersion: string | null;
  appVersion: string | null;
  lastSeenAt: string | null;
  lastSyncAt: string | null;
  pendingCount: number;
  permissionsOk: boolean;
  freeBytes: string | null;
  revokedAt: string | null;
  createdAt: string;
  user: UserRef;
  /** M4 heartbeat fields; absent/null on older servers or apps. */
  standbyBucket?: number | null;
  standbyBucketName?: string | null;
  lastStopReason?: number | null;
  calls7d?: number | null;
  recordings7d?: number | null;
  autostartIntent?: string | null;
  defaultDialer?: string | null;
  /** Android refused the older-recordings foreground notification; uploads run in short bursts. */
  backlogFgsError?: string | null;
  gaveUpCount?: number | null;
  uploadError?: string | null;
  throttled?: boolean;
  callsWithoutRecordings?: boolean;
  /** Recorded under half of 10+ calls this week. */
  fewRecordings?: boolean;
  sims?: DeviceSim[];
  /** What the phone reports about itself (newer apps): the Today tiles it last loaded, and when. */
  diag?: {
    shownCalls?: number | null; shownTalkS?: number | null; shownAt?: string | null; updateLog?: string[] | null;
    /** Recording folders unticked / extra ticked in the phone's setup; files its scan sees; where recent audio really is. */
    excludedFolders?: string[] | null; foundFolders?: string[] | null; seen7d?: number | null;
    audioFolders7d?: Record<string, number> | null;
  } | null;
  /** Plain-words problems worked out by the server; "info" lines only explain the numbers. */
  problems?: { level: "danger" | "warning" | "info"; text: string }[];
}
export interface Stats {
  calls: Partial<Record<CallStatus, number>>;
  jobs: Record<string, number>;
  disk: { freeBytes: number; totalBytes: number; usedPct: number };
  staleDevices: number;
  fireflies?: FirefliesAlert;
  /** Absent on servers before alerting (M1). */
  throughput?: Throughput;
  alertsEnabled?: boolean;
  /** Absent on servers before cost tracking (M2). */
  translation?: TranslationAlert;
  /** Absent on servers before recording compression (M2b). */
  compression?: CompressionStats;
}
export interface TranslationAlert {
  month: string;
  spentUsd: number;
  budgetUsd: number;
  pct: number;
  capped: boolean;
}
export interface TranslationUsage extends TranslationAlert {
  translatedThisMonth: number;
  /** AI summaries this month (same Claude cap); absent on older servers. */
  summarizedThisMonth?: number;
  avgCostUsd: number | null;
  queuedJobs: number;
}
export interface CostSettingsPatch {
  translateBudgetUsd?: number;
}
export interface Throughput {
  jobsPerHour: number;
  doneLastHour: number;
  failureRatePct: number;
  failureRatePctLastHour: number;
  avgJobSeconds: number | null;
  backlogCalls: number;
  backlogMinutes: number;
  backlogEtaMonths: number | null;
  backlogEtaHours: number | null;
}
export interface FirefliesAlert {
  month: string;
  pct: number;
  thresholds: number[];
  blocked: boolean;
  lastError: string | null;
  backlogGateReached: boolean;
  waitingBudgetJobs: number;
}
export interface FirefliesUsage {
  month: string;
  enabled: boolean;
  budgetMinutes: number;
  liveReservePct: number;
  usedMinutes: number;
  reservedMinutes: number;
  pct: number;
  thresholds: number[];
  approvedBacklogCount: number;
  backlogSent: number;
  deleteAfterFetch: boolean;
  blocked: boolean;
  blockedUntil: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  waitingBudgetJobs: number;
}
export interface FirefliesSettingsPatch {
  enabled?: boolean;
  budgetMinutes?: number;
  liveReservePct?: number;
  approvedBacklogCount?: number;
  deleteAfterFetch?: boolean;
  clearBlock?: boolean;
}
export interface DeviceConfig {
  recorderFolders: string[];
  liveNetwork: "any" | "wifi";
  backlogEnabled: boolean;
  backlogCutoffDays: number;
  maxParallelUploads: number;
  compressAudio: boolean;
  businessOnly: boolean;
  /** Legacy update floor, kept as saved (updates are now required automatically). */
  minVersionCode: number | null;
  /** Filled from Settings > Calling / Phones; read-only here (device-config PUT never stores them). */
  callbackDefaultHour?: number;
  callbackSlotHours?: { morning: number; afternoon: number; evening: number };
  morningReminderHour?: number;
  headsUpMin?: number;
  recordingCheck?: Record<string, number>;
  outcomeRequired?: boolean;
}
/** Admin privacy settings: retentionMonths null = keep audio forever (default). */
export interface PrivacySettings {
  retentionMonths: number | null;
  maskPii: boolean;
  /** Stage 3: days win over months; null = off. */
  retentionDays?: number | null;
  /** Stage 3: also blank transcript text (summary and score kept). */
  retentionDeleteTranscript?: boolean;
}
export interface ClientNumber {
  id: string;
  raw: string;
  label: string | null;
  createdAt: string;
}
export interface ClientImportResult {
  added: number;
  updated: number;
  rejected: number;
  rejectedSample: string[];
}
export type AuditAction =
  | "PLAY"
  | "DOWNLOAD"
  | "SEARCH"
  | "DELETE"
  | "USER_CHANGE"
  | "DEVICE_REVOKE"
  | "SETTINGS_CHANGE"
  | "CLIENT_LIST_CHANGE"
  | "RETENTION_DELETE"
  | "EXPORT"
  | "CRM_SYNC"
  | "CALL_LIST_CHANGE"
  | "CONTACT_IMPORT"
  | "DNC_CHANGE"
  | "LEAD_SOURCE_CHANGE"
  | "OUTCOME_CHANGE"
  | "TEMPLATE_CHANGE"
  | "TARGET_CHANGE"
  | "DNC_OVERRIDE";
/** Zoho CRM sync state of one call (absent on older servers). */
export interface CallCrm {
  enabled: boolean;
  /** WAITING_ZOHO: held until the rep / lead owner connects Zoho (error says who). */
  status: "SYNCED" | "NO_MATCH" | "ERROR" | "WAITING_ZOHO" | null;
  module: string | null;
  recordId: string | null;
  recordUrl: string | null;
  syncedAt: string | null;
  error: string | null;
  attempts: number;
}
export interface CrmStats {
  enabled: boolean;
  synced: number;
  noMatch: number;
  errors: number;
  queued: number;
  lastError: string | null;
  /** Whole sync paused by an auth / Zoho outage error (retries with backoff). */
  failing?: boolean;
  globalError?: string | null;
  /** Older calls still getting Call Result / Voice Recording in Zoho; null when that fill never started. */
  oldToFill?: number | null;
  /** Calls waiting for their rep to connect Zoho (never sent as the shared user). */
  waitingForZoho?: number;
  /** Whose calls wait (most first); a rep who left stays here until switched to another rep or reps' sign-ins go off. */
  waitingByRep?: { name: string; active: boolean; calls: number }[];
}
export interface AuditEntry {
  id: string;
  action: AuditAction | string;
  callId: string | null;
  detail: unknown;
  ip: string | null;
  createdAt: string;
  user: UserRef | null;
}
export interface AuditPage {
  items: AuditEntry[];
  nextCursor: string | null;
}
export interface Settings {
  deviceConfig: DeviceConfig;
  latestApp: { versionCode: number; versionName: string; sha256: string; fileName: string; publishedAt?: string } | null;
  lead?: LeadOptions;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** Machine-readable error code (DNC, LIST_PAUSED, NOT_ASSIGNED, OUTCOME_NEEDS_DATE, EXISTS). */
    public code?: string,
    /** The parsed JSON error body (e.g. contactId on EXISTS). */
    public body?: Record<string, unknown>,
    /** 429 only: seconds until the server takes requests again. */
    public retryAfter?: number,
  ) {
    super(message);
  }
}

/** The server itself isn't there (it restarts for a few seconds at every update) or the network dropped: worth waiting for. */
export const isServerAway = (err: unknown) =>
  err instanceof ApiError ? err.status >= 502 && err.status <= 504 && !err.body : err instanceof TypeError && /fetch|network|load failed/i.test(err.message);

/** Too many requests from this person in a minute: it clears by itself. */
export const isRateLimited = (err: unknown): err is ApiError => err instanceof ApiError && err.status === 429;

/** Called on any 401 so the app drops back to the sign-in page. */
let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (fn: () => void) => {
  onUnauthorized = fn;
};

/**
 * Same-origin fetch: the browser sends the session cookie and, for non-GET requests,
 * the Origin header the server's CSRF check expects. Content-Type is set only with a
 * body, because Fastify rejects an empty JSON body.
 */
export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, {
    method: init.method ?? "GET",
    credentials: "same-origin",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (res.status === 401) {
    onUnauthorized();
    throw new ApiError(401, "Your session has ended. Sign in again.");
  }
  if (!res.ok) {
    let msg = res.status >= 502 && res.status <= 504 ? "UIC Dialer isn't answering right now. Try again in a few seconds." : `Request failed (${res.status})`;
    let code: string | undefined;
    let body: Record<string, unknown> | undefined;
    try {
      const j = (await res.json()) as { error?: string; code?: string; issues?: { message?: string }[] };
      body = j as Record<string, unknown>;
      if (j.error) msg = j.error;
      // A rule's own message ("Include 100%") says more than the generic "Invalid request".
      const first = Array.isArray(j.issues) ? j.issues[0]?.message : undefined;
      if (typeof first === "string" && first) msg = first;
      if (typeof j.code === "string") code = j.code;
    } catch {
      /* not JSON */
    }
    if (res.status === 429) {
      const wait = Number(res.headers.get("retry-after"));
      const secs = Number.isFinite(wait) && wait > 0 ? Math.min(Math.ceil(wait), 60) : 5;
      if (/^Rate limit exceeded/i.test(msg)) msg = `Too many requests just now. Try again in ${secs} second${secs === 1 ? "" : "s"}.`;
      throw new ApiError(res.status, msg, code, body, secs);
    }
    throw new ApiError(res.status, msg, code, body);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Builds a query string, dropping empty values (the server rejects e.g. "direction="). */
/** One problem a staff phone / laptop / browser reported (Health page). */
export interface ClientErrorDto {
  id: string;
  user: { id: string; name: string };
  source: "android" | "desktop" | "web";
  device: string | null;
  kind: string;
  message: string;
  createdAt: string;
}

/** Tells admins about a problem on this computer. Fire-and-forget: a failed report is ignored. */
export function reportClientError(kind: string, message: string) {
  api("/v1/client-errors", { method: "POST", body: { kind, message: message.slice(0, 300) } }).catch(() => {});
}

export function qs(params: Record<string, string | number | undefined | null>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

export const isManager = (r?: Role) => r === "ADMIN" || r === "MANAGER";

// Activity tracker (dialer plan): contacts are keyed by phone number and owned by the
// rep who first logged an activity for them.
export type ContactStatus = "NEW" | "INTERESTED" | "CALL_BACK" | "NOT_INTERESTED" | "NO_ANSWER";
export type ActivityType = "CALL" | "WHATSAPP" | "NOTE";
export type CallOutcome = "INTERESTED" | "CALL_BACK" | "NOT_INTERESTED" | "NO_ANSWER";
export interface Contact {
  id: string;
  phoneE164: string;
  name: string | null;
  company: string | null;
  status: ContactStatus;
  nextFollowUpAt: string | null;
  lastActivityAt: string | null;
  owner: UserRef | null;
  city?: string | null;
  source?: string | null;
  dnc?: DncInfo | null;
  /** Zoho's own Lead Status for this number (read only, refreshed daily). */
  zohoLeadStatus?: string | null;
  /** Zoho's Lead Source (fb, ig, …), read only. */
  zohoLeadSource?: string | null;
  leadStatus?: string | null;
  tags?: string[];
  crm?: ContactCrm;
}
/** Zoho sync state for a contact's lead status and tags. */
export interface ContactCrm {
  /** WAITING_ZOHO: held until the rep / lead owner connects Zoho (error says who). */
  status: "SYNCED" | "NO_MATCH" | "ERROR" | "WAITING_ZOHO" | null;
  error: string | null;
  syncedAt: string | null;
  queued: boolean;
}
export interface LeadOptions {
  leadStatuses: string[];
  allowedTags: string[];
}
export interface DncInfo {
  reason: string | null;
  createdAt: string;
}
export interface ContactListItem extends Contact {
  activityCount: number;
}
export interface ContactPage {
  items: ContactListItem[];
  nextCursor: string | null;
}
export interface Activity {
  id: string;
  clientId: string;
  type: ActivityType;
  outcome: CallOutcome | null;
  note: string | null;
  followUpAt: string | null;
  durationS: number | null;
  occurredAt: string;
  callId: string | null;
  via?: DialVia | null;
  outcomeId?: string | null;
  outcomeLabel?: string | null;
  outcomeColor?: string | null;
  callListItemId?: string | null;
  channel?: MessageChannel | null;
  templateId?: string | null;
}
export type MessageChannel = "WHATSAPP" | "SMS";
export type TimelineItem =
  | (Activity & {
      kind: "activity";
      user: UserRef;
      call?: { id: string; status: CallStatus; summary: string | null; hasAudio: boolean } | null;
    })
  | {
      kind: "call";
      id: string;
      direction: Direction;
      startedAt: string;
      durationS: number | null;
      status: CallStatus;
      via?: DialVia | null;
      user: UserRef;
      hasAudio: boolean;
      summary: string | null;
    };
/** Research Sales OS filed with a lead (server/src/salesos/research.ts). */
export interface SalesOsResearch {
  leadId: string | null;
  tier: string | null;
  text: string;
  /** The lead's page in Sales OS (missing on older servers). */
  url?: string | null;
}
export interface ContactDetail {
  contact: Contact;
  timeline: TimelineItem[];
  /** Missing on older servers; null when the contact is not a Sales OS lead. */
  salesOs?: SalesOsResearch | null;
}
export interface ContactPatch {
  name?: string | null;
  company?: string | null;
  status?: ContactStatus;
  nextFollowUpAt?: string | null;
  ownerId?: string;
  city?: string | null;
  leadStatus?: string | null;
  tags?: string[];
}
export interface RepStats {
  user: UserRef;
  callsMade: number;
  answered: number;
  talkTimeS: number;
  whatsapp: number;
  followUpsDueToday: number;
  overdue: number;
}

// Stage 1: today's follow-ups (contact follow-ups + missed-call tasks) and the rep's phone heartbeat.
export interface FollowUpItem {
  key: string;
  kind: "FOLLOW_UP" | "MISSED_CALL" | "NEW_LEAD";
  contactId: string | null;
  taskId: string | null;
  phoneE164: string;
  name: string | null;
  company: string | null;
  status: ContactStatus | null;
  dueAt: string;
  overdue: boolean;
  lastNote: string | null;
  /** Contact source ("Website", "csv", "manual"); absent on older servers. */
  source?: string | null;
  /** New Sales OS leads: Sales OS's call-by time and when it takes the lead away (absent otherwise). */
  slaDueAt?: string | null;
  reassignAt?: string | null;
}
export type LeadAge = "month" | "3months" | "all";
export interface FollowUpsToday {
  items: FollowUpItem[];
  upcoming: FollowUpItem[];
  counts: { overdue: number; today: number };
  /** New Sales OS leads shown: created this month / in the last 3 months / all (older servers: missing). */
  leadAge?: LeadAge;
  /** Open new Sales OS leads created before that period (left out). */
  olderLeads?: number;
  /** Open Sales OS leads no longer Untouched in Zoho (Not Reachable, Follow-up, …), left out. */
  notNewLeads?: number;
  /** Customers this rep marked Interested that Zoho doesn't have (older servers: missing). */
  notInZoho?: NotInZohoItem[];
}
export interface NotInZohoItem {
  contactId: string;
  name: string | null;
  phoneE164: string;
  by: string;
  at: string;
}
/** GET /api/contacts/:id/handled */
export interface HandledBy {
  first: { at: string; who: string; direction: string; durationS: number | null } | null;
  people: { userId: string; who: string; isOwner: boolean; calls: number; answered: number; talkS: number; messages: number; firstAt: string; lastAt: string }[];
  ownerChanges: { at: string; from: string | null; to: string | null; by: string | null }[];
  salesOsLeadAt: string | null;
  zohoOn: boolean;
}
/** POST /api/contacts/:id/zoho-check */
export interface ZohoCheck {
  found: { module: "Leads" | "Contacts"; name: string | null; company: string | null; owner: string | null; leadStatus: string | null; url: string } | null;
}
/** GET /api/team/owner-check; settings null = switched off. */
export interface OwnerCheck {
  settings: { enabled: boolean; days: number; minCalls: number } | null;
  mixups: { contactId: string; name: string | null; phoneE164: string; ownerId: string; owner: string; workerId: string; worker: string; calls: number; lastAt: string; canGive: boolean }[];
  notInZoho: NotInZohoItem[];
}
/** A callback the rep set in Sales OS that the dialer has no follow-up for (day view). */
export interface SalesOsCallbackItem {
  key: string;
  kind: "SALES_OS_CALLBACK";
  leadId: string;
  contactId: string | null;
  /** Null when the lead isn't in the dialer yet. */
  phoneE164: string | null;
  name: string | null;
  company: string | null;
  tier: string | null;
  dueAt: string;
  overdue: boolean;
}
/** A callback the rep scheduled in Zoho ("Call scheduled with X") that the dialer has no follow-up for (day view). */
export interface ZohoCallbackItem {
  key: string;
  kind: "ZOHO_CALLBACK";
  zohoCallId: string;
  contactId: string | null;
  /** Null when the Zoho record has no number. */
  phoneE164: string | null;
  name: string | null;
  company: string | null;
  dueAt: string;
  overdue: boolean;
}
export type DayItem = FollowUpItem | SalesOsCallbackItem | ZohoCallbackItem;
/** GET /api/my/day: today's follow-ups and Sales OS callbacks, oldest first. */
export interface DayPlan {
  date: string;
  items: DayItem[];
  salesOs: { state: "off" | "waiting" | "ok" | "stale"; at: string | null };
}
export interface PhoneStatus {
  lastSeenAt: string | null;
  online: boolean;
  model: string | null;
  appVersion: string | null;
}

// Stage 2 + 3 ------------------------------------------------------------------------------------

export type ContactFilterKey = "interested" | "callback" | "never" | "mine" | "dnc";
export type OutcomeRule = "NONE" | "ASK_FOLLOW_UP" | "ASK_MEETING" | "ASK_CALLBACK" | "CLOSE_LEAD" | "RETRY" | "REMOVE_FROM_LISTS";
export interface OutcomeDto {
  id: string;
  key: string | null;
  label: string;
  color: string;
  sortOrder: number;
  active: boolean;
  baseOutcome: CallOutcome;
  rule: OutcomeRule;
  retryHours: number | null;
  addToDnc: boolean;
}
export interface OutcomeInput {
  label: string;
  color: string;
  baseOutcome: CallOutcome;
  rule: OutcomeRule;
  retryHours?: number | null;
  addToDnc?: boolean;
  active?: boolean;
}
export interface ScriptSection {
  heading: string;
  text: string;
}
export interface ScriptDto {
  id: string;
  name: string;
  sections: ScriptSection[];
  active: boolean;
  updatedAt: string;
}
export interface TemplateDto {
  id: string;
  name: string;
  body: string;
  whatsapp: boolean;
  sms: boolean;
  active: boolean;
  sortOrder: number;
  /** Suggested after this outcome is saved; null = never. */
  outcomeId: string | null;
}

export type CallListState = "ACTIVE" | "PAUSED" | "ARCHIVED";
export type CallListItemState = "PENDING" | "IN_PROGRESS" | "DONE" | "SKIPPED" | "REMOVED";
export interface ListProgress {
  total: number;
  done: number;
  pending: number;
  inProgress: number;
  skipped: number;
  removed: number;
}
export interface ListResult {
  outcomeId: string | null;
  label: string;
  color: string;
  count: number;
}
export interface ListSummary {
  id: string;
  name: string;
  state: CallListState;
  script: { id: string; name: string } | null;
  assignees: UserRef[];
  createdAt: string;
  progress: ListProgress;
  results: ListResult[];
  slots?: PoolSlot[];
  feed?: "CNR" | null;
  maxTries?: number | null;
  retryGapHours?: number | null;
  /** Outside its calling hours: when it opens next. */
  opensAt?: string | null;
}
/** Calling hours, India time: days 1..7 = Monday..Sunday, "HH:MM". */
export interface PoolSlot {
  days: number[];
  start: string;
  end: string;
}
export interface PoolSettings {
  slots: PoolSlot[];
  feed: "CNR" | null;
  maxTries: number | null;
  retryGapHours: number | null;
}
export interface ContactFilter {
  q?: string;
  status?: ContactStatus;
  filter?: ContactFilterKey;
  ownerId?: string;
  leadStatus?: string;
  sentiment?: Sentiment;
}
export const SENTIMENT_LABEL: Record<Sentiment, string> = { positive: "Positive", neutral: "Neutral", negative: "Negative", mixed: "Mixed" };
export interface CreateList {
  name: string;
  scriptId?: string | null;
  assigneeIds: string[];
  contactIds?: string[];
  filter?: ContactFilter;
  slots?: PoolSlot[];
  feed?: "CNR" | null;
  maxTries?: number | null;
  retryGapHours?: number | null;
}
export interface AddItemsResult {
  added: number;
  excludedDnc: number;
  excludedDuplicate: number;
}
export interface ListItemDto {
  id: string;
  position: number;
  state: CallListItemState;
  attempts: number;
  retryAt: string | null;
  lastOutcome: { id: string; label: string; color: string } | null;
  lastActivityAt: string | null;
  claimedBy: UserRef | null;
  doneBy: UserRef | null;
  contact: Contact;
}
export interface ListDetail {
  list: ListSummary;
  items: ListItemDto[];
  nextCursor: string | null;
}
export interface MyList extends Omit<ListSummary, "assignees" | "script"> {
  script: ScriptDto | null;
  createdBy?: UserRef | null;
}
export interface NextResponse {
  item: ListItemDto | null;
  progress: ListProgress;
  results: ListResult[];
  code?: "LIST_EMPTY";
}

export interface ImportMapping {
  name: number | null;
  phone: number;
  company: number | null;
  city: number | null;
}
export interface ImportPreview {
  columns: string[];
  hasHeader: boolean;
  mapping: ImportMapping;
  total: number;
  new: number;
  existing: number;
  /** Of `existing`: contacts outside your scope (another team's). The import leaves them alone. */
  existingElsewhere: number;
  bad: number;
  duplicateInFile: number;
  dnc: number;
  badSample: string[];
  sample: { name: string | null; phoneE164: string | null; company: string | null; city: string | null; status: "new" | "existing" | "bad" | "dnc" }[];
}
export interface ImportResult {
  created: number;
  updated: number;
  skipped: number;
  /** Numbers that are already another team's contacts: not changed, not added to the list. */
  ownedElsewhere: number;
  dncSkippedFromList: number;
  contactIds: string[];
}
export interface NewLeadResult {
  contact: Contact;
  leadId: string | null;
  assignedTo: UserRef | null;
}

export type DncSource = "MANUAL" | "OUTCOME" | "IMPORT";
export interface DncDto {
  id: string;
  phoneE164: string | null;
  raw: string;
  reason: string | null;
  source: DncSource;
  createdBy: UserRef | null;
  createdAt: string;
}
export interface DncPage {
  items: DncDto[];
  nextCursor: string | null;
  count: number;
}

export interface TeamStatsRow {
  user: UserRef;
  calls: number;
  connected: number;
  talkTimeS: number;
  connectRate: number | null;
  firstCallAt: string | null;
  lastCallAt: string | null;
  messages: number;
  outgoing: number;
  incoming: number;
  missed: number;
  followUpsDone: number;
  followUpsOverdue: number;
  live: { state: "ringing" | "onCall" | null; since: string | null; phoneOnline: boolean; phoneLastSeenAt: string | null };
  target: { callsPerDay: number | null; talkMinPerDay: number | null };
  vsTarget: { callsPct: number | null; talkPct: number | null };
}
export interface TeamStats {
  from: string;
  to: string;
  days: number;
  totals: { calls: number; connected: number; talkTimeS: number; connectRate: number | null; messages: number; outgoing: number; incoming: number; missed: number; followUpsDone: number; followUpsOverdue: number };
  items: TeamStatsRow[];
  now: string;
  leaderboard: { userId: string; rank: number; calls: number; connected: number; talkTimeS: number }[];
  /** Calls per IST day across the range (older servers leave it out). */
  daily?: { day: string; calls: number; connected: number }[];
}
export interface MeToday {
  calls: number;
  connected: number;
  talkTimeS: number;
  messages: number;
  target: { callsPerDay: number | null; talkMinPerDay: number | null };
  progress: { callsPct: number | null; talkPct: number | null };
}

export interface FieldMap {
  name?: string;
  phone?: string;
  company?: string;
  city?: string;
  note?: string;
}
export interface LeadSourceDto {
  id: string;
  name: string;
  active: boolean;
  repPool: UserRef[];
  fieldMap: FieldMap | null;
  tokenHint: string;
  webhookUrl: string;
  createdAt: string;
  stats: { last7d: number; lastAt: string | null };
}
export interface LeadEventDto {
  id: string;
  source: { id: string; name: string } | null;
  externalId: string | null;
  contact: { id: string; name: string | null; phoneE164: string } | null;
  assignedTo: UserRef | null;
  status: string;
  payload: unknown;
  createdAt: string;
}

export interface ScoreDto {
  overall: number;
  scriptAdherence: number | null;
  sentiment: Sentiment;
  objections: { objection: string; handled: boolean }[];
  nextStep: string | null;
  strengths: string[];
  improvements: string[];
  model: string;
  createdAt: string;
}
export interface Features {
  scoring: boolean;
  summaries: boolean;
  /** Next call plans are on (older servers leave it out). */
  briefs?: boolean;
  /** Summaries and scores are made only on click. */
  onDemand?: boolean;
}

/** One unresolved thing from earlier calls, shown as a chip on the next call plan. */
export interface BriefOpenItem {
  text: string;
  kind: "objection" | "promise" | "question";
}
/** Per-contact "next call plan" built by the worker after each summarized call. */
export interface ContactBrief {
  recap: string;
  openItems: BriefOpenItem[];
  opener: string;
  talkingPoints: string[];
  avoid: string[];
  goal: string;
  callsUsed: number;
  basedOnCallId: string | null;
  updatedAt: string;
  /** A newer summarized call exists than the one the plan was built from. */
  stale: boolean;
}
/** Coaching from the newest scored call on the number that this user may see. */
export interface LastCoaching {
  callId: string;
  startedAt: string;
  overall: number;
  strengths: string[];
  improvements: string[];
  nextStep: string | null;
}
export interface BriefResponse {
  enabled: boolean;
  pending: boolean;
  brief: ContactBrief | null;
  lastCoaching: LastCoaching | null;
}
/** Admin AI switches; worker* = a worker claimed that kind of job in the last 10 minutes. */
export interface AiSettings {
  coaching: boolean;
  briefs: boolean;
  workerScoring?: boolean;
  workerBriefs?: boolean;
}
export const getContactBrief = (id: string) => api<BriefResponse>(`/api/contacts/${id}/brief`);
export const refreshContactBrief = (id: string) => api<{ pending: boolean }>(`/api/contacts/${id}/brief/refresh`, { method: "POST" });
export const getAiSettings = () => api<AiSettings>("/api/settings/ai");
export const saveAiSettings = (s: { coaching: boolean; briefs: boolean }) => api<AiSettings>("/api/settings/ai", { method: "PUT", body: s });

/**
 * Template rendering, identical on the server and Android: {name} = first word of the contact name (else "there"),
 * {rep} = the rep's first name. Case-sensitive; unknown placeholders stay. split/join keeps "$" in names literal.
 * Vectors: ("Hi {name}, {rep} here","Priya Shah","Kirti Arora") → "Hi Priya, Kirti here"; ("Hi {name}",null,"Kirti") →
 * "Hi there"; ("{x} {name}","A","B") → "{x} A".
 */
export function renderTemplate(body: string, contactName: string | null | undefined, repName: string | null | undefined) {
  const first = (s: string | null | undefined) => (s ?? "").trim().split(/\s+/)[0] ?? "";
  const name = first(contactName) || "there";
  const rep = first(repName);
  return body.split("{name}").join(name).split("{rep}").join(rep);
}
/** A user's display name for {rep}: the name, else the email local part. */
export const repName = (u: { name: string | null; email: string }) => (u.name?.trim() ? u.name : (u.email.split("@")[0] ?? ""));

/** The signed-in user, or null when signed out (the ["me"] query; App and Reminders share it). */
export async function fetchMe(): Promise<Me | null> {
  try {
    return await api<Me>("/api/me");
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return null;
    throw e;
  }
}
