import { z } from "zod";
import type { Config } from "../config.js";
import { type GetOpts, type Tx, loadGroup, saveGroup } from "./index.js";

// Kept local: this module is evaluated during the settings.ts <-> adminSettings import cycle.
const hour = () => z.number().int().min(0).max(23);

const CLIQ_DOMAINS = ["zoho.com", "zoho.in", "zoho.eu", "zohocloud.ca"];

/** A Zoho Cliq incoming webhook: https on a Zoho host only (the link carries a key, so never any other host). */
export function isCliqUrl(v: string): boolean {
  try {
    const u = new URL(v);
    const host = u.hostname.toLowerCase();
    return u.protocol === "https:" && CLIQ_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

export const CliqUrl = z
  .string()
  .trim()
  .max(2000)
  .refine(isCliqUrl, { message: "Use the Zoho Cliq channel link (https://cliq.zoho...)" });

/** Warning levels: 1 to 4 distinct whole percentages, ascending, ending at 100. */
const Pcts = z
  .array(z.number().int().min(1).max(100))
  .min(1)
  .max(4)
  .refine((a) => a.every((v, i) => i === 0 || v > a[i - 1]!), { message: "Levels must be different and in order" })
  .refine((a) => a.includes(100), { message: "Include 100%" });

const Report = z.object({ enabled: z.boolean(), hour: hour() });

export const AlertSettings = z.object({
  enabled: z.boolean(),
  cliqWebhookUrl: CliqUrl.nullable(),
  phoneSilentHours: z.number().int().min(6).max(720),
  repeatHours: z.number().int().min(1).max(168),
  claudeBudgetPcts: Pcts,
  firefliesBudgetPcts: Pcts,
  callingReport: Report,
  systemReport: Report,
  // Yesterday's own calls in each rep's morning phone notification (managers also get their team's). Not Cliq.
  repReport: z.object({ enabled: z.boolean() }),
  // Team page "Who owns this customer?" and its line in the daily calling report (activity/ownerCheck.ts).
  ownerCheck: z.object({ enabled: z.boolean(), days: z.number().int().min(7).max(90), minCalls: z.number().int().min(1).max(10) }),
});
export type AlertSettings = z.infer<typeof AlertSettings>;

/**
 * Today's behaviour. Fireflies alerts fire at 80% and 100% today (alerts/checks.ts), so that is the default; the
 * 50% level in fireflies/budget.ts only marks the usage bar.
 */
export const defaultsAlerts = (env: Pick<Config, "CLIQ_WEBHOOK_URL">): AlertSettings => ({
  enabled: true,
  cliqWebhookUrl: env.CLIQ_WEBHOOK_URL ?? null,
  phoneSilentHours: 48,
  repeatHours: 6,
  claudeBudgetPcts: [80, 100],
  firefliesBudgetPcts: [80, 100],
  callingReport: { enabled: true, hour: 9 },
  systemReport: { enabled: true, hour: 10 },
  repReport: { enabled: true },
  ownerCheck: { enabled: true, days: 30, minCalls: 2 },
});

export const getAlertSettings = (db: Tx, env: Pick<Config, "CLIQ_WEBHOOK_URL">, opts?: GetOpts) =>
  loadGroup(db, "alerts", AlertSettings.shape, defaultsAlerts(env), opts);
export const saveAlertSettings = (db: Tx, s: AlertSettings) => saveGroup(db, "alerts", s);

/** The channel link holds a key: responses only say whether it is set, and on which host. */
export function maskAlerts(s: AlertSettings) {
  const { cliqWebhookUrl, ...rest } = s;
  let host: string | null = null;
  try {
    host = cliqWebhookUrl ? new URL(cliqWebhookUrl).host : null;
  } catch {
    host = null;
  }
  return { ...rest, cliqWebhook: { set: !!cliqWebhookUrl, host } };
}

/** The URL alerts go to right now, or null when alerts are off or no channel is set. */
export const activeCliqUrl = (s: AlertSettings) => (s.enabled && s.cliqWebhookUrl ? s.cliqWebhookUrl : null);
