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
  // Manager-role Sales OS API key (secret: never returned or logged, see maskSalesOs). It also signs calls sent back.
  apiKey: z.string().trim().min(10).max(300).nullable(),
  // Each rep's open Sales OS leads become dialer contacts with a "New lead" task and the research as a note.
  importLeads: z.boolean(),
  // Dialer calls to Sales OS leads are sent to Sales OS's dialer webhook.
  pushCalls: z.boolean(),
  syncEveryMin: z.number().int().min(1).max(60),
});
export type SalesOsSettings = z.infer<typeof SalesOsSettings>;

export const defaultsSalesOs = (): SalesOsSettings => ({
  enabled: false,
  baseUrl: null,
  apiKey: null,
  importLeads: true,
  pushCalls: true,
  syncEveryMin: 1,
});

export const getSalesOsSettings = (db: Tx, opts?: GetOpts) => loadGroup(db, "salesOs", SalesOsSettings.shape, defaultsSalesOs(), opts);
export const saveSalesOsSettings = (db: Tx, s: SalesOsSettings) => saveGroup(db, "salesOs", s);

/** The key is never sent back: only whether it is set, and its last 4 characters. */
export function maskSalesOs(s: SalesOsSettings) {
  const { apiKey, ...rest } = s;
  return { ...rest, apiKey: { set: !!apiKey, hint: apiKey ? apiKey.slice(-4) : null } };
}
