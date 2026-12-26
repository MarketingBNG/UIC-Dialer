import { z } from "zod";
import { type GetOpts, type Tx, loadGroup, saveGroup } from "./index.js";

/** Sales OS service address: https (http only for localhost, in dev), no path, query or credentials. */
export function isSalesOsUrl(v: string): boolean {
  try {
    const u = new URL(v);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    return (u.protocol === "https:" || (local && u.protocol === "http:")) && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

const BaseUrl = z
  .string()
  .trim()
  .max(300)
  .refine(isSalesOsUrl, { message: "Use the Sales OS service address (https://...)" })
  .transform((v) => v.replace(/\/+$/, ""));

export const SalesOsSettings = z.object({
  // Master switch: off = no Sales OS calls at all.
  enabled: z.boolean(),
  baseUrl: BaseUrl.nullable(),
  // Where people open Sales OS in the browser (not the service address): "Open in Sales OS" links go to <webUrl>/leads/<id>.
  webUrl: BaseUrl.nullable(),
  // Manager-role Sales OS API key (secret: never returned or logged, see maskSalesOs). It also signs calls sent back.
  apiKey: z.string().trim().min(10).max(300).nullable(),
  // Each rep's open Sales OS leads become dialer contacts with a "New lead" task and the research as a note.
  importLeads: z.boolean(),
  // While importLeads is off: these dialer users (ids) still get their Sales OS leads (a tester, or one rep first).
  importOnlyFor: z.array(z.string().uuid()).max(100),
  // Today shows a rep's new Sales OS leads created in this period (Zoho created time, India time) unless the rep picks
  // another: month = this calendar month, 3months = this and the 2 before, all = every open lead.
  todayLeadAge: z.enum(["month", "3months", "all"]),
  // Only leads whose Zoho Lead Status is still "Untouched" show as new leads on Today; Not Reachable / Follow-up ones
  // Sales OS lists as open are filed (contact, note) but left off the new-lead list.
  onlyUntouched: z.boolean(),
  // Dialer calls to Sales OS leads are sent to Sales OS's dialer webhook.
  pushCalls: z.boolean(),
  syncEveryMin: z.number().int().min(1).max(60),
  // Speed-to-lead: a second phone alert when a new Sales OS lead reaches its call-by time still not called.
  leadReminder: z.boolean(),
  // Speed-to-lead: a Zoho Cliq alert (Settings > Alerts channel) when a new Sales OS lead is still not called this many
  // minutes before Sales OS takes it away (or at its call-by time when Sales OS sends no reassign time).
  leadManagerAlert: z.boolean(),
  leadAlertMinBefore: z.number().int().min(0).max(240),
  // Departments whose new leads run on the dialer's own clock: working hours only, nothing while the rep is on a call,
  // and the manager alert leadWarnMin working minutes after the lead was given (Sales OS's times aren't needed).
  leadTeams: z.array(z.string().trim().min(1).max(100)).max(50),
  leadWarnMin: z.number().int().min(5).max(600),
  // Working time (India): days 0 = Sunday … 6 = Saturday, minutes of the day.
  leadHours: z
    .object({
      days: z.array(z.number().int().min(0).max(6)).min(1, "Pick at least one working day").max(7),
      startMin: z.number().int().min(0).max(1439),
      endMin: z.number().int().min(1).max(1440),
    })
    .refine((h) => h.endMin > h.startMin, { message: "Working hours must end after they start" }),
  // A dialer user Sales OS refused (not a Sales OS user, or not a rep) is asked again only after this many hours,
  // or at once when Sales OS sends an event. 0 = ask on every pass.
  recheckUnknownHours: z.number().int().min(0).max(24),
  // Token Sales OS sends with its event webhook (sha256 hex + last 4; made by "New token", never by a settings save).
  webhookTokenHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  webhookTokenHint: z.string().max(8).nullable(),
  // The API key ("Sales OS" in Settings > API & apps) the dialer made and handed to Sales OS for its events and the
  // spending report. Once set, the older token above is cleared.
  keyId: z.uuid().nullable(),
  // The last time the dialer set its own Dialer link in Sales OS (on a key save or Check connection): Sales OS's answer.
  link: z
    .object({ at: z.string().max(40), ok: z.boolean(), status: z.number().int(), message: z.string().max(300) })
    .nullable(),
});
/** Keys only the server sets (token, link registration); a settings save may not send them. */
export const SALES_OS_SERVER_KEYS = ["webhookTokenHash", "webhookTokenHint", "keyId", "link"] as const;
export type SalesOsSettings = z.infer<typeof SalesOsSettings>;

/** USA India CFO's Sales OS service. Built in so an admin only pastes the API key; Settings > Advanced can override it. */
export const DEFAULT_SALES_OS_URL = "https://xnbyl7gvxpocbz9aew9khga2.usaindiacfo.us";
/** The Sales OS site people sign in to. */
export const DEFAULT_SALES_OS_WEB_URL = "https://leads.usaindiacfo.us";

export const defaultsSalesOs = (): SalesOsSettings => ({
  enabled: false,
  baseUrl: DEFAULT_SALES_OS_URL,
  webUrl: DEFAULT_SALES_OS_WEB_URL,
  apiKey: null,
  importLeads: true,
  importOnlyFor: [],
  todayLeadAge: "month",
  onlyUntouched: true,
  pushCalls: true,
  syncEveryMin: 1,
  leadReminder: true,
  leadManagerAlert: true,
  // Sales OS itself warns the manager in-app at 80% of the window (12 min before a 60-min move): just before the move.
  leadAlertMinBefore: 5,
  leadTeams: ["CFO 3"],
  leadWarnMin: 50,
  leadHours: { days: [1, 2, 3, 4, 5, 6], startMin: 10 * 60 + 30, endMin: 19 * 60 },
  recheckUnknownHours: 3,
  webhookTokenHash: null,
  webhookTokenHint: null,
  keyId: null,
  link: null,
});

export const getSalesOsSettings = async (db: Tx, opts?: GetOpts): Promise<SalesOsSettings> => {
  const s = await loadGroup(db, "salesOs", SalesOsSettings.shape, defaultsSalesOs(), opts);
  // A cleared address falls back to the built-in one.
  return { ...s, baseUrl: s.baseUrl || DEFAULT_SALES_OS_URL, webUrl: s.webUrl || DEFAULT_SALES_OS_WEB_URL };
};
/** This user's Sales OS leads are added and shown: for everyone, or only for the people picked while it is off. */
export const salesOsLeadsFor = (s: Pick<SalesOsSettings, "enabled" | "importLeads" | "importOnlyFor">, userId: string) =>
  s.enabled && (s.importLeads || s.importOnlyFor.includes(userId));

export const saveSalesOsSettings = (db: Tx, s: SalesOsSettings) => saveGroup(db, "salesOs", s);

/** The key is never sent back: only whether it is set, and its last 4 characters. */
export function maskSalesOs(s: SalesOsSettings) {
  const { apiKey, webhookTokenHash, webhookTokenHint, keyId, ...rest } = s;
  return {
    ...rest,
    apiKey: { set: !!apiKey, hint: apiKey ? apiKey.slice(-4) : null },
    webhookToken: { set: !!webhookTokenHash || !!keyId, hint: webhookTokenHash ? webhookTokenHint : null },
    // Sales OS sends a normal API key (managed here), not the older token.
    usesKey: !!keyId && !webhookTokenHash,
  };
}
