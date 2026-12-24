import { IST_OFFSET_MS } from "../activity/service.js";

/** Working time for new-lead reminders, India time. days: 0 = Sunday … 6 = Saturday; minutes of the day. */
export interface LeadHours {
  days: number[];
  startMin: number;
  endMin: number;
}

const MIN = 60_000;
const DAY_MS = 24 * 60 * MIN;

/** `minutes` of working time after `from`: a lead that arrives at night or on a day off starts at the next opening. */
export function addWorkMinutes(from: Date, minutes: number, h: LeadHours): Date {
  if (h.days.length === 0 || h.endMin <= h.startMin) return new Date(from.getTime() + minutes * MIN);
  let left = minutes * MIN;
  let t = from.getTime() + IST_OFFSET_MS;
  for (;;) {
    const day = Math.floor(t / DAY_MS) * DAY_MS;
    const open = day + h.startMin * MIN;
    const close = day + h.endMin * MIN;
    if (h.days.includes(new Date(day).getUTCDay()) && t < close) {
      const start = Math.max(t, open);
      if (start + left <= close) return new Date(start + left - IST_OFFSET_MS);
      left -= close - start;
    }
    t = day + DAY_MS;
  }
}

/** Department names compared as in Users: spaces and capitals don't matter ("CFO3" = "CFO 3"). */
const key = (t: string) => t.replace(/\s+/g, "").toLowerCase();
export const inLeadTeams = (team: string | null | undefined, teams: string[]) => !!team && teams.some((x) => key(x) === key(team));
