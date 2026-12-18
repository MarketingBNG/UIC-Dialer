import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireSession } from "../auth/guards.js";
import { HttpError, currentUser, type Deps } from "../context.js";
import { audit } from "../audit.js";
import { activityNumbers, followUpsDone, istKey, type DayPoint } from "../activity/stats.js";

const PerfView = z.object({ userIds: z.array(z.uuid()).max(200) });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** India days, both ends included (default: the last 7 days up to today). */
const RangeQuery = z.object({ from: day.optional(), to: day.optional() });
const DAY_MS = 86_400_000;
const istStart = (d: string) => new Date(`${d}T00:00:00+05:30`);

/** [from, to) as moments plus the list of India days, from "YYYY-MM-DD" days (inclusive). */
export function perfRange(q: { from?: string; to?: string }, now = new Date()) {
  const toDay = q.to ?? istKey(now);
  const fromDay = q.from ?? istKey(new Date(istStart(toDay).getTime() - 6 * DAY_MS));
  const from = istStart(fromDay);
  const to = new Date(istStart(toDay).getTime() + DAY_MS);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw new HttpError(400, "from must be on or before to");
  const n = Math.round((to.getTime() - from.getTime()) / DAY_MS);
  if (n > 92) throw new HttpError(400, "Pick at most 92 days");
  const days = Array.from({ length: n }, (_, i) => istKey(new Date(from.getTime() + i * DAY_MS)));
  return { from, to, days };
}

/**
 * Performance page: only for users an admin has given reps to watch (users.perf_view_ids). Not role-based on
 * purpose: other admins don't get it unless given reps too.
 */
export async function performanceRoutes(app: FastifyInstance, deps: Deps) {
  const anyone = { preHandler: requireSession(deps) };
  const admins = { preHandler: requireSession(deps, ["ADMIN"]) };

  /** The reps the signed-in user may see on the Performance page; 403 when none. */
  const viewable = async (req: FastifyRequest) => {
    const ids = currentUser(req).perfViewIds ?? [];
    if (!ids.length) throw new HttpError(403, "You don't have access to the Performance page");
    return deps.db.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true, active: true }, orderBy: { name: "asc" } });
  };

  app.put("/api/users/:id/performance-view", admins, async (req) => {
    const id = z.uuid().parse((req.params as { id: string }).id);
    const { userIds } = PerfView.parse(req.body);
    const ids = [...new Set(userIds)];
    if (!(await deps.db.user.findUnique({ where: { id }, select: { id: true } }))) throw new HttpError(404, "User not found");
    if ((await deps.db.user.count({ where: { id: { in: ids } } })) !== ids.length) throw new HttpError(400, "Unknown user in the list");
    const u = await deps.db.user.update({ where: { id }, data: { perfViewIds: ids }, select: { id: true, perfViewIds: true } });
    await audit(deps, req, "USER_CHANGE", { userId: id, performanceView: ids });
    return u;
  });

  app.get("/api/performance/reps", anyone, async (req) => ({ items: await viewable(req) }));

  /** Per India day: calls, answered, talk time and the outcomes picked; plus the period's totals. */
  app.get("/api/performance/:userId/summary", anyone, async (req) => {
    const repId = z.uuid().parse((req.params as { userId: string }).userId);
    assertViewable(currentUser(req), repId);
    const { from, to, days } = perfRange(RangeQuery.parse(req.query));
    const daily = new Map<string, DayPoint>();
    const [nums, done, acts] = await Promise.all([
      activityNumbers(deps.db, [repId], from, to, daily),
      followUpsDone(deps.db, [repId], from, to),
      deps.db.activity.findMany({
        where: { userId: repId, occurredAt: { gte: from, lt: to }, OR: [{ outcome: { not: null } }, { outcomeId: { not: null } }] },
        select: { occurredAt: true, outcome: true, outcomeDef: { select: { label: true } } },
      }),
    ]);
    const outcomes = new Map<string, Record<string, number>>();
    const totalOutcomes: Record<string, number> = {};
    for (const a of acts) {
      const label = a.outcomeDef?.label ?? a.outcome!;
      const k = istKey(a.occurredAt);
      const o = outcomes.get(k) ?? {};
      o[label] = (o[label] ?? 0) + 1;
      outcomes.set(k, o);
      totalOutcomes[label] = (totalOutcomes[label] ?? 0) + 1;
    }
    const n = nums.get(repId)!;
    return {
      from: days[0],
      to: days.at(-1),
      totals: { ...n, followUpsDone: done.get(repId) ?? 0, outcomes: totalOutcomes },
      days: days.map((d) => ({ day: d, calls: daily.get(d)?.calls ?? 0, connected: daily.get(d)?.connected ?? 0, outcomes: outcomes.get(d) ?? {} })),
    };
  });
}

/** For other routes of this page: the rep ids this viewer may see (403 when none or not allowed). */
export function assertViewable(viewer: { perfViewIds?: string[] | null }, repId: string) {
  if (!(viewer.perfViewIds ?? []).includes(repId)) throw new HttpError(403, "Not one of your reps on the Performance page");
}
