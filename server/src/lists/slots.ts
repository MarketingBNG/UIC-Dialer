import { z } from "zod";

const IST_MS = 330 * 60_000;
const DAY_MS = 24 * 3600_000;
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");

/** One calling window, India time: days 1..7 = Monday..Sunday, start inclusive, end exclusive. */
export const Slot = z
  .object({ days: z.array(z.number().int().min(1).max(7)).min(1).max(7), start: HHMM, end: HHMM })
  .refine((s) => s.start < s.end, { message: "A slot must end after it starts" });
export type Slot = z.infer<typeof Slot>;
export const Slots = z.array(Slot).max(14);

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Open now? Else when it next opens (null: no slots at all = always open). */
export function slotState(slots: Slot[] | null | undefined, now = new Date()): { open: boolean; opensAt: Date | null } {
  if (!slots || slots.length === 0) return { open: true, opensAt: null };
  const ist = new Date(now.getTime() + IST_MS);
  const dayStart = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_MS; // IST midnight, as UTC
  const dow = ((ist.getUTCDay() + 6) % 7) + 1; // Monday = 1
  const nowMin = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (slots.some((s) => s.days.includes(dow) && minutes(s.start) <= nowMin && nowMin < minutes(s.end))) return { open: true, opensAt: null };
  let best: number | null = null;
  for (let d = 0; d <= 7; d++) {
    const day = ((dow - 1 + d) % 7) + 1;
    for (const s of slots) {
      if (!s.days.includes(day)) continue;
      const at = dayStart + d * DAY_MS + minutes(s.start) * 60_000;
      if (at > now.getTime() && (best === null || at < best)) best = at;
    }
    if (best !== null) break;
  }
  return { open: false, opensAt: best === null ? null : new Date(best) };
}

/** "Opens at 15:00" / "Opens Tue 11:00" (India time). */
export function opensText(opensAt: Date | null, now = new Date()): string {
  if (!opensAt) return "This list is closed";
  const t = new Date(opensAt.getTime() + IST_MS);
  const hm = t.toISOString().slice(11, 16);
  const sameDay = new Date(now.getTime() + IST_MS).toISOString().slice(0, 10) === t.toISOString().slice(0, 10);
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][t.getUTCDay()];
  return sameDay ? `Opens at ${hm}` : `Opens ${wd} ${hm}`;
}
