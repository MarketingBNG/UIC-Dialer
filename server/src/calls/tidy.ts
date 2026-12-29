import { type Tx, mergeStored, settingsCache, settingsVersion, storedGroup } from "../adminSettings/index.js";
import { AiSettings } from "../adminSettings/ai.js";
import { DEFAULT_WORDS, personName } from "./keyterms.js";

/**
 * Tidies a transcript when it is READ (call page, phone app, summary / coaching, Zoho note, export). The stored
 * transcript is never changed: the original stays in the database, old calls are tidied too, and the switch in
 * Settings > AI ("Tidy transcripts") shows the raw text again.
 *
 * Fireflies cuts sentences apart ("... the us company, ma'." + "Am."), writes one row per sentence, and has no list of
 * our names. Measured on 892 calls, 15-29 Dec 2026: 101 cut "ma'am", 41% of rows continue the speaker above.
 */

type Row = Record<string, unknown>;

/** Rows of one speaker are joined up to this many characters, so a long answer keeps places to click and play. */
const MAX_TURN_CHARS = 300;
/** A longer silence starts a new row. */
const MAX_GAP_S = 2;

const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whole word in any script (\b only knows Latin letters). */
const word = (s: string, flags = "giu") => new RegExp(`(?<![\\p{L}\\p{N}'’])${s}(?![\\p{L}\\p{M}\\p{N}])`, flags);
/** The words only, to tell whether two texts say the same. */
const bare = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

// ---- ma'am ----------------------------------------------------------------

/** "am" that belongs to a cut "ma'", but not the start of "Am I speaking to ...". */
const AM = String.raw`am(?![\p{L}'’])(?!\s+i\b)([.,?!]?)`;
const CUT_MAAM = new RegExp(String.raw`(?<!\p{L})(ma)['’]([.,?!]?)\s+${AM}`, "giu");
const OPEN_MA = /(?<!\p{L})ma['’][.,?!]*$/iu;
const LEADING_AM = new RegExp(String.raw`^${AM}\s*`, "iu");

const fixMaam = (s: string) =>
  s
    .replace(CUT_MAAM, (_m, ma: string, p1: string, p2: string) => `${ma}'am${p2 || p1}`)
    // Cut with the second half lost.
    .replace(/(?<!\p{L})(ma)['’](?=[\s.,?!]|$)/giu, "$1'am");

// ---- names and capitals ------------------------------------------------------

/** What a name sounds like, with the letters a transcriber mixes up on a phone line made equal (Nabim = Naveen). */
export function soundKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/ph/g, "f")
    .replace(/([bdgkjst])h/g, "$1")
    .replace(/[wv]/g, "b")
    .replace(/m/g, "n")
    .replace(/ee|ea|ie|y/g, "i")
    .replace(/oo|ou/g, "u")
    .replace(/ck|q/g, "k")
    .replace(/z/g, "j")
    .replace(/(.)\1+/g, "$1");
}

/** Words that come right before a name: only there is a near miss put right. */
const CUE = String.raw`(?:(?:mr|mrs|ms|miss|dr)\.?|hi|hello|hey|myself|speaking (?:to|with)|talking (?:to|with)|this is|name is)`;

export interface TidyInput {
  /** Settings > AI > Words and names to get right. */
  words: string[];
  agent?: string | null | undefined;
  customer?: string | null | undefined;
  /** Everyone on UIC (their first names). */
  staff?: string[];
}
/** `english`: the line is English. Names like Samay or Nidhi are ordinary Hindi words, so other lines only get the company name. */
export type Fixer = (text: string, english: boolean) => string;

/** The person in a saved contact name: "NaveenVarma" -> "Naveen Varma", "UIC Kavitha Incorp" -> "Kavitha". */
export const contactPerson = (raw: string | null | undefined) => personName((raw ?? "").replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2"));
const nameWords = (raw: string | null | undefined) => contactPerson(raw)?.split(" ").filter((w) => w.length >= 4) ?? [];
/** Contacts are often saved as "RAVI KUMAR" or "ravi kumar". */
const capital = (w: string) => w[0]!.toUpperCase() + (w === w.toUpperCase() ? w.slice(1).toLowerCase() : w.slice(1));

export function fixer(i: TidyInput): Fixer {
  const agent = nameWords(i.agent);
  const customer = nameWords(i.customer);
  // Listed spelling by its lower-case form. Entries without a capital ("nexus") say nothing about spelling.
  const spelling = new Map<string, string>();
  for (const w of [...i.words, ...agent, ...(i.staff ?? []).flatMap((n) => nameWords(n).slice(0, 1))]) if (/\p{Lu}/u.test(w)) spelling.set(w.toLowerCase(), w);
  const listed = spelling.size > 0 ? word(`(?:${[...spelling.keys()].sort((a, b) => b.length - a.length).map(escape).join("|")})`) : null;
  const heard = new Map<string, string>();
  for (const w of [...agent, ...customer]) if (soundKey(w).length >= 4 && !heard.has(soundKey(w))) heard.set(soundKey(w), capital(w));
  const exact = new Set([...agent, ...customer, ...spelling.keys()].map((w) => w.toLowerCase()));
  const near = heard.size > 0 ? new RegExp(String.raw`(?<!\p{L})(${CUE}\s+(?:mr|mrs|ms|miss|dr)?\.?\s*)(\p{L}{4,})(?!\p{L})`, "giu") : null;

  return (text, english) => {
    let s = fixMaam(text)
      .replace(word("(usa?) india cfo"), (_m, us: string) => `${us.toUpperCase()} India CFO`)
      .replace(word("india cfo"), "India CFO");
    if (!english) return s;
    s = s.replace(word("usa"), "USA").replace(word("(the|a|your|my|our) us"), "$1 US");
    if (listed) s = s.replace(listed, (m) => (m === m.toLowerCase() || /^\p{Lu}\p{Ll}+$/u.test(m) ? spelling.get(m.toLowerCase())! : m));
    if (near)
      s = s.replace(near, (m, before: string, name: string) => {
        const right = heard.get(soundKey(name));
        if (!right || right === name) return m;
        // Someone else's real name, or the same name in small letters.
        return exact.has(name.toLowerCase()) && name.toLowerCase() !== right.toLowerCase() ? m : before + right;
      });
    return s;
  };
}

// ---- rows --------------------------------------------------------------------

/** Moves an "Am." that was cut off a "ma'" back to the row above. Returns [row above, what is left of the row]. */
function joinMaam(above: string, here: string): [string, string] | null {
  if (!OPEN_MA.test(above)) return null;
  const m = LEADING_AM.exec(here);
  return m ? [fixMaam(`${above} ${m[0].trim()}`), here.slice(m[0].length)] : null;
}

/** Tidied copies of a transcript's rows. Rows without a speaker or times are never joined. */
export function tidyRows(raw: Row[], fix: Fixer): Row[] {
  const rows: Row[] = [];
  for (const src of raw) {
    const row = { ...src };
    const prev = rows.at(-1);
    if (prev) {
      const t = joinMaam(str(prev["text"]), str(row["text"]));
      if (t) {
        [prev["text"], row["text"]] = t;
        const e = joinMaam(str(prev["en"]), str(row["en"]));
        if (e) [prev["en"], row["en"]] = e;
        if (!str(row["text"]).trim()) {
          // Nothing but the cut "Am.": the row is gone. A translation that says more than that is kept above.
          const left = str(row["en"]).trim();
          if (left && !/^(?:ma['’]?)?am[.,?!]?$/i.test(left)) prev["en"] = `${str(prev["en"])} ${left}`;
          if (num(row["end"]) !== null) prev["end"] = row["end"];
          continue;
        }
      }
    }
    rows.push(row);
  }
  const out: Row[] = [];
  for (const row of rows) {
    const text = str(row["text"]);
    const en = str(row["en"]);
    if (text) row["text"] = fix(text, !!en && bare(en) === bare(text));
    if (en) row["en"] = fix(en, true);
    const prev = out.at(-1);
    if (prev && sameTurn(prev, row)) {
      const both = str(prev["en"]) || str(row["en"]);
      if (both) prev["en"] = `${str(prev["en"]) || str(prev["text"])} ${str(row["en"]) || str(row["text"])}`;
      prev["text"] = `${str(prev["text"])} ${str(row["text"])}`;
      prev["end"] = row["end"];
    } else out.push(row);
  }
  return out;
}

function sameTurn(a: Row, b: Row): boolean {
  const speaker = str(a["speaker"]).trim();
  const [end, start] = [num(a["end"]), num(b["start"])];
  if (!speaker || speaker !== str(b["speaker"]).trim() || end === null || start === null || num(b["end"]) === null) return false;
  if (!str(a["text"]).trim() || !str(b["text"]).trim() || start - end > MAX_GAP_S) return false;
  const len = (k: string) => str(a[k]).length + str(b[k]).length;
  return Math.max(len("text"), len("en")) < MAX_TURN_CHARS;
}

const isRows = (v: unknown): v is Row[] => Array.isArray(v) && v.length > 0 && v.every((r) => r && typeof r === "object" && !Array.isArray(r));
const lines = (rows: Row[], pick: (r: Row) => string) => rows.map(pick).filter(Boolean).join("\n");
const original = (r: Row) => str(r["text"]);
const english = (r: Row) => str(r["en"]) || str(r["text"]);

/** The English version says the same as the original (the call was in English): one text is enough on screen. */
export function sameInEnglish(segments: unknown): boolean {
  return isRows(segments) && segments.every((r) => bare(english(r)) === bare(original(r)));
}

/** A transcript ready to show or to read by AI. `text` / `textEn` follow the rows when they were made from them. */
export function tidyTranscript<T extends { text: string; textEn?: string | null; segments?: unknown }>(t: T, fix: Fixer | null): T {
  if (!fix) return t;
  const isEnglish = t.textEn != null && bare(t.textEn) === bare(t.text);
  const plain = { ...t, text: fix(t.text, isEnglish), ...(t.textEn ? { textEn: fix(t.textEn, true) } : {}) };
  if (!isRows(t.segments)) return plain;
  const rows = tidyRows(t.segments, fix);
  return {
    ...plain,
    segments: rows,
    ...(t.text === lines(t.segments, original) ? { text: lines(rows, original) } : {}),
    ...(t.textEn && t.textEn === lines(t.segments, english) ? { textEn: lines(rows, english) } : {}),
  };
}

// ---- settings -----------------------------------------------------------------

const RULES_SHAPE = {
  tidyTranscripts: AiSettings.shape.tidyTranscripts,
  transcribeWords: AiSettings.shape.transcribeWords,
  transcribeNames: AiSettings.shape.transcribeNames,
};
type Rules = { tidyTranscripts: boolean; transcribeWords: string[]; transcribeNames: boolean };
let cache: { rules: Rules; staff: string[]; at: number; v: number } | null = null;

/** Builds the fixer for each call; null when an admin switched tidying off. */
export async function loadFixer(db: Tx): Promise<(people: { agent?: string | null | undefined; customer?: string | null | undefined }) => Fixer | null> {
  const v = settingsVersion.n;
  if (!cache || cache.v !== v || settingsCache.ttlMs <= 0 || Date.now() - cache.at >= settingsCache.ttlMs) {
    const rules: Rules = mergeStored(RULES_SHAPE, { tidyTranscripts: true, transcribeWords: DEFAULT_WORDS, transcribeNames: true }, await storedGroup(db, "ai"));
    const staff = rules.tidyTranscripts && rules.transcribeNames ? await db.user.findMany({ where: { active: true, name: { not: null } }, select: { name: true } }) : [];
    cache = { rules, staff: staff.flatMap((u) => (u.name ? [u.name] : [])), at: Date.now(), v };
  }
  const { rules, staff } = cache;
  if (!rules.tidyTranscripts) return () => null;
  return (p) => fixer({ words: rules.transcribeWords, ...(rules.transcribeNames ? { ...p, staff } : {}) });
}
