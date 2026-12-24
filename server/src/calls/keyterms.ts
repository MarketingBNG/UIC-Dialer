/**
 * Words and names the transcriber should get right (ElevenLabs "keyterms"), sent with every transcribe job:
 * the two people on this call, the admin's list (Settings > AI) and the staff's first names.
 * The whole staff is sent on purpose: given only some names, the model writes the nearest one it knows
 * ("Sanskar" became "Sanchit" until Sanskar was on the list; 12 real calls, 24 Dec 2026).
 */

/** ElevenLabs bills at least 20 s per call above 100 terms. */
export const MAX_KEYTERMS = 100;
/** Room left for the people on the call and staff names. */
export const MAX_WORDS = 75;
export const MAX_WORD_CHARS = 50;
/** ElevenLabs' rules: up to 5 words, 50 characters, none of < > { } [ ] \ */
export const isKeyterm = (s: string) => s.length > 0 && s.length <= MAX_WORD_CHARS && s.split(/\s+/).length <= 5 && !/[<>{}[\]\\]/.test(s);

export const DEFAULT_WORDS: string[] = [
  "USA India CFO", "US India CFO", "VCFO", "BNG", "LLC", "LLP", "C-Corp", "Pvt Ltd", "EIN", "ITIN", "SSN", "IRS", "CPA",
  "BOI report", "BE-13", "B-13", "FinCEN", "Form 5472", "Form 1120", "1040-NR", "W-8BEN", "W-9", "SS-4", "FBAR", "franchise tax",
  "registered agent", "operating agreement", "transfer pricing", "nexus", "ODI", "FDI", "FEMA", "RBI", "DTAA", "TDS", "GST",
  "ITR", "MCA", "ROC", "DSC", "MOA", "L1 visa", "B1 visa", "H1B visa", "Mercury", "Payoneer", "Skydo", "QuickBooks",
];

/** Words staff add to a saved contact that are not part of the name ("UIC Imran Ali Inco"). */
const NOISE = new Set(
  ("uic bng us usa usco co incorp inco inc incorporation incorporations team office sir maam madam ji personal number business " +
    "consultant usaindiacfo com crm meta fb linkedin whatsapp google client big official new hello head senior manager controller " +
    "lead sales tax compliance accountant accounts finance marketing digital reg corporate ca cs dr mr mrs ms llc ltd pvt the and of company").split(" "),
);

/** The person's name in a saved contact name (at most 3 words), or null when nothing name-like is left. */
export function personName(raw: string | null | undefined): string | null {
  const words = ((raw ?? "").replace(/\.com\b/gi, " ").match(/[\p{L}\p{M}]+/gu) ?? []).filter((w) => w.length > 2 && !NOISE.has(w.toLowerCase()));
  const name = words.slice(0, 3).join(" ");
  return isKeyterm(name) ? name : null;
}

function companyName(raw: string | null | undefined): string | null {
  const name = (raw ?? "").replace(/[<>{}[\]\\]/g, " ").trim().split(/\s+/).slice(0, 5).join(" ");
  return isKeyterm(name) && /\p{L}{2}/u.test(name) ? name : null;
}

export interface KeytermInput {
  words: string[];
  /** Settings > AI: also send the names of the people on the call and of the staff. */
  names: boolean;
  agent?: string | null | undefined;
  customer?: string | null | undefined;
  company?: string | null | undefined;
  staff?: string[];
}

export function callKeyterms(i: KeytermInput): string[] {
  const own = i.names ? [personName(i.agent), personName(i.customer), companyName(i.company)] : [];
  const staff = i.names ? (i.staff ?? []).map((n) => personName(n)?.split(" ")[0]) : [];
  const out = new Map<string, string>();
  for (const t of [...own, ...i.words, ...staff]) {
    if (t && isKeyterm(t) && !out.has(t.toLowerCase())) out.set(t.toLowerCase(), t);
    if (out.size >= MAX_KEYTERMS) break;
  }
  return [...out.values()];
}
