import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireDevice, requireSession } from "../auth/guards.js";
import { requirePage } from "../auth/pages.js";
import { HttpError, currentUser, type Deps } from "../context.js";
import { contactScope, repUserScope } from "../activity/service.js";
import { interestedNotInZoho, ownerMixups } from "../activity/ownerCheck.js";
import { activityNumbers, daysBetween, meToday, rangeBounds, teamStats, type DayPoint } from "../activity/stats.js";
import { perfRange } from "./performance.js";
import { queueScoreBackfill } from "../jobs/queue.js";
import { audit } from "../audit.js";
import { getAlertSettings } from "../adminSettings/alerts.js";
import { meReport } from "../alerts/repReport.js";
import { getAiSettings } from "../ai/settings.js";

const StatsQuery = z.object({
  range: z.enum(["today", "7d", "30d"]).default("today"),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});
export const TargetFields = {
  targetCallsPerDay: z.number().int().min(0).max(1000).nullable().optional(),
  targetTalkMinPerDay: z.number().int().min(0).max(1440).nullable().optional(),
};
const BulkTargets = z.object({ userIds: z.array(z.uuid()).min(1).max(1000), ...TargetFields });

/** Team dashboard, daily targets, the caller's own today numbers, feature flags, score backfill. */
export async function teamRoutes(app: FastifyInstance, deps: Deps) {
  const device = { preHandler: requireDevice(deps) };
  const anyone = { preHandler: requireSession(deps) };
  const managers = { preHandler: requireSession(deps, ["ADMIN", "MANAGER"]) };
  const admins = { preHandler: requireSession(deps, ["ADMIN"]) };

  /** Customers under one person but worked by another, and Interested ones not in Zoho. Off in Settings > Alerts: null. */
  app.get("/api/team/owner-check", { preHandler: requirePage(deps, "team", ["ADMIN", "MANAGER"]) }, async (req) => {
    const me = currentUser(req);
    const { ownerCheck } = await getAlertSettings(deps.db, deps.config);
    if (!ownerCheck.enabled) return { settings: null, mixups: [], notInZoho: [] };
    const mine = me.role === "ADMIN" ? null : (await deps.db.user.findMany({ where: repUserScope(me), select: { id: true } })).map((u) => u.id);
    const [mixups, notInZoho] = await Promise.all([
      ownerMixups(deps.db, { ...ownerCheck, userIds: mine }),
      interestedNotInZoho(deps.db, { ...ownerCheck, userIds: mine }),
    ]);
    // A manager changes owners inside their own department only (as PATCH /api/contacts/:id allows).
    return { settings: ownerCheck, mixups: mixups.map((m) => ({ ...m, canGive: !mine || mine.includes(m.workerId) })), notInZoho };
  });

  /** "Keep owner": the owner is right; the colleague's calls so far stop counting. */
  app.post("/api/team/owner-check/:id/keep", { preHandler: requirePage(deps, "team", ["ADMIN", "MANAGER"]) }, async (req) => {
    const id = z.uuid().parse((req.params as { id: string }).id);
    const { count } = await deps.db.contact.updateMany({ where: { AND: [{ id }, contactScope(currentUser(req))] }, data: { ownerConfirmedAt: new Date() } });
    if (!count) throw new HttpError(404, "Contact not found");
    return { ok: true };
  });

  app.get("/api/team/stats", { preHandler: requirePage(deps, "team") }, async (req) => {
    const q = StatsQuery.parse(req.query);
    let from: Date;
    let to: Date;
    let days: number;
    if (q.from || q.to) {
      const r = rangeBounds(q.range);
      from = q.from ? new Date(q.from) : r.from;
      to = q.to ? new Date(q.to) : r.to;
      if (to <= from) throw new HttpError(400, "to must be after from");
      days = daysBetween(from, to);
    } else {
      ({ from, to, days } = rangeBounds(q.range));
    }
    const stats = await teamStats(deps.db, repUserScope(currentUser(req)), from, to, days);
    // Live status: ringing / on a call (phone reports), phone app connected now, phone last seen.
    const ids = stats.items.map((i) => i.user.id);
    const devices = ids.length
      ? await deps.db.device.groupBy({ by: ["userId"], where: { userId: { in: ids }, revokedAt: null }, _max: { lastSeenAt: true } })
      : [];
    const seen = new Map(devices.map((d) => [d.userId, d._max.lastSeenAt]));
    const rt = app.realtime;
    const items = stats.items.map((i) => {
      const live = rt?.live.get(i.user.id) ?? null;
      return {
        ...i,
        live: {
          state: live?.state ?? null,
          since: live?.since ?? null,
          phoneOnline: (rt?.phonesFor(i.user.id) ?? 0) > 0,
          phoneLastSeenAt: seen.get(i.user.id) ?? null,
        },
      };
    });
    return { ...stats, items, now: new Date() };
  });

  app.get("/v1/me/today", device, async (req) => meToday(deps.db, currentUser(req)));
  // Morning notification report; null when an admin switched it off (Settings > Alerts).
  app.get("/v1/me/report", device, async (req) => ({
    report: (await getAlertSettings(deps.db, deps.config)).repReport.enabled ? await meReport(deps.db, currentUser(req)) : null,
  }));
  app.get("/api/me/today", anyone, async (req) => meToday(deps.db, currentUser(req)));
  /** The signed-in user's own last 7 India days (calls, answered), for the chart on Today. */
  app.get("/api/me/days", anyone, async (req) => {
    const u = currentUser(req);
    const { from, to, days } = perfRange({});
    const daily = new Map<string, DayPoint>();
    await activityNumbers(deps.db, [u.id], from, to, daily);
    return { days: days.map((d) => ({ day: d, calls: daily.get(d)?.calls ?? 0, connected: daily.get(d)?.connected ?? 0 })) };
  });

  app.put("/api/targets", admins, async (req) => {
    const body = BulkTargets.parse(req.body);
    const data = { targetCallsPerDay: body.targetCallsPerDay, targetTalkMinPerDay: body.targetTalkMinPerDay };
    if (data.targetCallsPerDay === undefined && data.targetTalkMinPerDay === undefined) throw new HttpError(400, "Nothing to set");
    const r = await deps.db.user.updateMany({ where: { id: { in: body.userIds } }, data });
    await audit(deps, req, "TARGET_CHANGE", { userIds: body.userIds, ...data });
    return { updated: r.count };
  });

  /** What the UIs may show: AI scoring, summaries and plans as switched in Settings > AI. */
  app.get("/api/features", anyone, async () => {
    const ai = await getAiSettings(deps.db, deps.config);
    return { scoring: ai.coaching, summaries: ai.summarize, briefs: ai.briefs, onDemand: ai.onDemand };
  });

  /** Queues an AI score for every summarized call without one (counts toward the Claude cap). */
  app.post("/api/admin/score-backfill", admins, async (req) => {
    const queued = await queueScoreBackfill(deps.db);
    req.log.info({ queued, by: currentUser(req).id }, "score backfill queued");
    return { queued };
  });
}
