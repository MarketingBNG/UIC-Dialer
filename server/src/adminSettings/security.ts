import { z } from "zod";
import type { Config } from "../config.js";
import { type GetOpts, type Tx, loadGroup, saveGroup } from "./index.js";

export const SecuritySettings = z.object({
  // Dashboard sign-in ends after this many days without use...
  sessionIdleDays: z.number().int().min(1).max(90),
  // ...and this many days after sign-in at the latest.
  sessionMaxDays: z.number().int().min(1).max(365),
});
export type SecuritySettings = z.infer<typeof SecuritySettings>;

export const SecuritySettingsSave = SecuritySettings.refine((s) => s.sessionMaxDays >= s.sessionIdleDays, {
  message: "The sign-in-again period can't be shorter than the idle period",
  path: ["sessionMaxDays"],
});

export const DEFAULT_SECURITY: SecuritySettings = { sessionIdleDays: 30, sessionMaxDays: 90 };

export const getSecuritySettings = (db: Tx, opts?: GetOpts) => loadGroup(db, "security", SecuritySettings.shape, { ...DEFAULT_SECURITY }, opts);
export const saveSecuritySettings = (db: Tx, s: SecuritySettings) => saveGroup(db, "security", s);

/**
 * Read-only on purpose: changing the sign-in domain could open sign-up to outsiders or lock staff out, and the
 * default country decides how numbers are stored (changing it would split contacts and break DNC / Zoho matching).
 */
export const securityInfo = (env: Pick<Config, "ALLOWED_DOMAIN" | "DEFAULT_PHONE_REGION">) => ({
  autoAddDomain: env.ALLOWED_DOMAIN ?? null,
  defaultCountry: env.DEFAULT_PHONE_REGION,
});
