import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireSession } from "../auth/guards.js";
import { HttpError, currentUser, type Deps } from "../context.js";
import { audit } from "../audit.js";

const PerfView = z.object({ userIds: z.array(z.uuid()).max(200) });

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
}

/** For other routes of this page: the rep ids this viewer may see (403 when none or not allowed). */
export function assertViewable(viewer: { perfViewIds?: string[] | null }, repId: string) {
  if (!(viewer.perfViewIds ?? []).includes(repId)) throw new HttpError(403, "Not one of your reps on the Performance page");
}
