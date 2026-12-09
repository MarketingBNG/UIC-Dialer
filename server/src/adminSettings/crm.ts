import { z } from "zod";
import type { Config } from "../config.js";
import { type GetOpts, type Tx, loadGroup, saveGroup } from "./index.js";

export const CrmSettings = z.object({
  // Unknown numbers become a new Lead (Lead Source "UIC Dialer") instead of "not in Zoho".
  createUnknownLeads: z.boolean(),
  // Dialer calls wait this long before syncing, so reps can pick an outcome and add notes.
  dialerSettleMin: z.number().int().min(0).max(1440),
  // A transcribed call waits up to this long for its AI summary before the Note is sent.
  summaryWaitMin: z.number().int().min(0).max(240),
  // Once a day, dialer contacts without a name take the name of the Zoho Contact / Lead with the same number.
  fillNamesFromZoho: z.boolean(),
  // Each Zoho Call also gets Call_Result (from the rep's outcome) and Voice_Recording__s (the UIC recording link).
  fillCallFields: z.boolean(),
  // Callbacks both ways: dialer follow-ups become Zoho scheduled Calls ("Call scheduled with X"), and Zoho scheduled
  // Calls show in the rep's Today day view.
  syncFollowUps: z.boolean(),
});
export type CrmSettings = z.infer<typeof CrmSettings>;

export const defaultsCrm = (env: Pick<Config, "ZOHO_CREATE_UNKNOWN_LEADS">): CrmSettings => ({
  createUnknownLeads: env.ZOHO_CREATE_UNKNOWN_LEADS,
  dialerSettleMin: 15,
  summaryWaitMin: 30,
  fillNamesFromZoho: true,
  fillCallFields: true,
  syncFollowUps: true,
});

export const getCrmSettings = (db: Tx, env: Pick<Config, "ZOHO_CREATE_UNKNOWN_LEADS">, opts?: GetOpts) =>
  loadGroup(db, "crm", CrmSettings.shape, defaultsCrm(env), opts);
export const saveCrmSettings = (db: Tx, s: CrmSettings) => saveGroup(db, "crm", s);
