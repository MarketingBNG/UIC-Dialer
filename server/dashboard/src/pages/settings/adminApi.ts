import { api } from "../../api";

/** Admin Settings groups (server/src/routes/adminSettings.ts). GET returns effective values; PUT takes a partial. */
export type ModelId = "claude-opus-5-5" | "claude-sonnet-5-5" | "claude-haiku-5-5";
export interface AiModels {
  translate: ModelId;
  summary: ModelId;
  score: ModelId;
  brief: ModelId;
}
export interface AiGroup {
  summarize: boolean;
  coaching: boolean;
  briefs: boolean;
  /** Plans are made when someone opens the contact, not after every call. */
  briefsOnOpen: boolean;
  translate: boolean;
  /** Summaries and coaching only when someone clicks "Summarise" / "Score this call". */
  onDemand: boolean;
  /** Older (backlog / import) calls are transcribed automatically; off: only on a tap. */
  backlogAuto: boolean;
  models: AiModels;
  transcribeLanguage: string | null;
  /** Words and names the transcriber should spell right. */
  transcribeWords: string[];
  /** Also send the names of the people on the call and of the staff. */
  transcribeNames: boolean;
  /** Transcripts are tidied when shown: cut sentences joined, our names spelled right. */
  tidyTranscripts: boolean;
  /** Shorter calls get no coaching score; 0 = score every call. */
  scoreMinSeconds: number;
  /** Calls whose transcript is less clear than this (0-100) get no coaching score; 0 = score all. */
  scoreMinClarity: number;
  /** Calls between our own people get a summary too (besides transcript and translation). */
  internalSummaries: boolean;
  skipShortSeconds: number;
  skipNotConnected: boolean;
  tagJunkTranscripts: boolean;
}
export interface AiGroupView extends AiGroup {
  /** Features whose model an admin saved; the others follow the server's own default. */
  savedModels?: (keyof AiModels)[];
  modelChoices: { id: ModelId; label: string }[];
  languages: string[];
  provider: string | null;
  workerScoring?: boolean;
  workerBriefs?: boolean;
}
export interface ReportTime {
  enabled: boolean;
  hour: number;
}
export interface AlertsGroup {
  enabled: boolean;
  phoneSilentHours: number;
  repeatHours: number;
  claudeBudgetPcts: number[];
  firefliesBudgetPcts: number[];
  callingReport: ReportTime;
  systemReport: ReportTime;
  repReport: { enabled: boolean };
  ownerCheck: { enabled: boolean; days: number; minCalls: number };
}
export interface AlertsView extends AlertsGroup {
  cliqWebhook: { set: boolean; host: string | null };
}
/** cliqWebhookUrl: a string replaces the link, null removes it, absent keeps it. */
export type AlertsPatch = Partial<AlertsGroup> & { cliqWebhookUrl?: string | null };
export interface CrmGroup {
  createUnknownLeads: boolean;
  dialerSettleMin: number;
  summaryWaitMin: number;
  fillNamesFromZoho: boolean;
  pullZohoLeadStatus: boolean;
  fillCallFields: boolean;
  callPurpose: string;
  syncFollowUps: boolean;
  syncMissedCalls: boolean;
  useRepZoho: boolean;
  callbacksEveryMin: number;
  callbacksAtNight: boolean;
  repRefusedRecheckHours: number;
  apiDailyAllowance: number;
}
export interface RecordingRules {
  flagNoRecCalls: number;
  flagLowRecMinCalls: number;
  flagLowRecPct: number;
  nagCalls: number;
  nagDays: number;
  minCallSec: number;
}
export interface CallingGroup {
  callbackDefaultHour: number;
  slotHours: { morning: number; afternoon: number; evening: number };
  listHoldMin: number;
  morningReminderHour: number;
  headsUpMin: number;
  recording: RecordingRules;
  flagWaiting: number;
  leadStatusPriority: string[];
  outcomeRequired: boolean;
}
export interface SecurityGroup {
  sessionIdleDays: number;
  sessionMaxDays: number;
}
export interface SecurityView extends SecurityGroup {
  info: { autoAddDomain: string | null; defaultCountry: string };
}
export interface DataGroup {
  autoCompress: boolean;
  nightlyRepair: boolean;
  repairEveryMin: number;
  exportMaxRows: number;
  uploadsPerHour: number;
  firefliesMaxInFlight: number;
  maxUploadMb: number;
  fullListsForOldPhones: boolean;
  numberLookupsPerDay: number;
}

export interface ApiGroup {
  enabled: boolean;
  rotateGraceHours: number;
  defaultRateLimitPerMin: number;
  webhooksEnabled: boolean;
  webhookMaxAttempts: number;
  webhookTimeoutSec: number;
  webhookPauseAfterFailures: number;
  connectEnabled: boolean;
  legacyTokensEnabled: boolean;
  defaultKeyExpiryDays: number;
}

export interface GroupTypes {
  ai: { view: AiGroupView; patch: Partial<Omit<AiGroup, "models">> & { models?: Partial<AiModels> } };
  alerts: { view: AlertsView; patch: AlertsPatch };
  crm: { view: CrmGroup; patch: Partial<CrmGroup> };
  calling: { view: CallingGroup; patch: Partial<CallingGroup> };
  security: { view: SecurityView; patch: Partial<SecurityGroup> };
  data: { view: DataGroup; patch: Partial<DataGroup> };
  api: { view: ApiGroup; patch: Partial<ApiGroup> };
}
export type Group = keyof GroupTypes;

export const getGroup = <G extends Group>(g: G) => api<GroupTypes[G]["view"]>(`/api/settings/${g}`);
export const saveGroup = <G extends Group>(g: G, patch: GroupTypes[G]["patch"]) =>
  api<GroupTypes[G]["view"]>(`/api/settings/${g}`, { method: "PUT", body: patch });
