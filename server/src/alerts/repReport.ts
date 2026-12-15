import type { User } from "../generated/prisma/client.js";
import type { Db } from "../db.js";
import { repUserScope } from "../activity/service.js";
import { followUpsOverdue } from "../activity/stats.js";
import { type RepDay, repDays, yesterdayIst } from "./callingReport.js";

type Numbers = Omit<RepDay, "name">;
const ZERO: Numbers = { viaUic: 0, viaPhone: 0, answered: 0, notAnswered: 0, missed: 0, talkS: 0 };
const strip = ({ name: _n, userId: _u, ...n }: RepDay & { userId: string }): Numbers => n;

/**
 * GET /v1/me/report: yesterday's (IST) calls for the phone's morning notification, the same numbers as the Cliq
 * calling report. Managers and admins also get their team's totals and the three reps with the fewest calls.
 */
export async function meReport(db: Db, user: User, now = new Date()) {
  const { start, end, day } = yesterdayIst(now);
  const mine = (await repDays(db, start, end, [user.id]))[0];
  const overdue = (await followUpsOverdue(db, [user.id], now)).get(user.id) ?? 0;
  const out = { day, ...(mine ? strip(mine) : ZERO), followUpsOverdue: overdue, team: null as null | TeamPart };
  if (user.role === "MANAGER" || user.role === "ADMIN") {
    const scoped = await db.user.findMany({ where: { ...repUserScope(user), active: true }, select: { id: true, name: true, email: true, role: true } });
    const rows = new Map((await repDays(db, start, end, scoped.map((m) => m.id))).map((r) => [r.userId, r]));
    // The calling team: reps, plus any manager / admin who made calls yesterday (not office staff with no calls).
    const members = scoped.filter((m) => m.role === "AGENT" || rows.has(m.id));
    if (members.length > 1) {
      const all = members.map((m) => {
        const r = rows.get(m.id);
        return { name: m.name ?? m.email, out: r ? r.viaUic + r.viaPhone : 0, n: r ? strip(r) : ZERO };
      });
      const total = { ...ZERO };
      for (const a of all) for (const k of Object.keys(ZERO) as (keyof Numbers)[]) total[k] += a.n[k];
      const lowest = [...all].sort((a, b) => a.out - b.out || a.name.localeCompare(b.name)).slice(0, 3).map((a) => ({ name: a.name, calls: a.out }));
      out.team = { reps: members.length, ...total, lowest };
    }
  }
  return out;
}

type TeamPart = Numbers & { reps: number; lowest: { name: string; calls: number }[] };
