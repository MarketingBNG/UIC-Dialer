import { z } from "zod";
import type { Config } from "../config.js";
import { type GetOpts, type Tx, loadGroup, saveGroup } from "./index.js";

/** Zoho's standard Call Purpose picklist ("" = leave empty). */
export const CALL_PURPOSES = ["", "Prospecting", "Administrative", "Negotiation", "Demo", "Project", "Desk"] as const;

export const CrmSettings = z.object({
  // Unknown numbers become a new Lead (Lead Source "UIC Dialer") instead of "not in Zoho".
  createUnknownLeads: z.boolean(),
  // Dialer calls wait this long before syncing, so reps can pick an outcome and add notes.
  dialerSettleMin: z.number().int().min(0).max(1440),
  // A transcribed call waits up to this long for its AI summary before the Note is sent.
  summaryWaitMin: z.number().int().min(0).max(240),
  // Once a day, dialer contacts without a name take the name of the Zoho Contact / Lead with the same number.
  fillNamesFromZoho: z.boolean(),
  // Once a day (and on each call matched in Zoho), contacts show Zoho's own Lead Status for their number. Read only.
  pullZohoLeadStatus: z.boolean(),
  // Each Zoho Call also gets Call_Result (from the rep's outcome) and Voice_Recording__s (the UIC recording link).
  fillCallFields: z.boolean(),
  // Zoho Calls "Call_Purpose" picklist value on every call UIC logs; "" leaves it empty.
  callPurpose: z.enum(CALL_PURPOSES),
  // Callbacks both ways: dialer follow-ups become Zoho scheduled Calls ("Call scheduled with X"), and Zoho scheduled
  // Calls show in the rep's Today day view.
  syncFollowUps: z.boolean(),
  // Missed calls from the phone's call log (last 48 h) go to Zoho as Missed Calls on the matching Lead / Contact.
  syncMissedCalls: z.boolean(),
  // Calls are written to Zoho with the rep's own Zoho sign-in (Created By = the rep) when they have connected Zoho;
  // otherwise, and when off, with the shared token.
  useRepZoho: z.boolean(),
});
export type CrmSettings = z.infer<typeof CrmSettings>;

export const defaultsCrm = (env: Pick<Config, "ZOHO_CREATE_UNKNOWN_LEADS">): CrmSettings => ({
  createUnknownLeads: env.ZOHO_CREATE_UNKNOWN_LEADS,
  dialerSettleMin: 15,
  summaryWaitMin: 30,
  fillNamesFromZoho: true,
  pullZohoLeadStatus: true,
  fillCallFields: true,
  callPurpose: "Prospecting",
  syncFollowUps: true,
  syncMissedCalls: true,
  useRepZoho: true,
});

export const getCrmSettings = (db: Tx, env: Pick<Config, "ZOHO_CREATE_UNKNOWN_LEADS">, opts?: GetOpts) =>
  loadGroup(db, "crm", CrmSettings.shape, defaultsCrm(env), opts);
export const saveCrmSettings = (db: Tx, s: CrmSettings) => saveGroup(db, "crm", s);
