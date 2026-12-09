import type { FastifyInstance } from "fastify";
import { requireSession } from "../auth/guards.js";
import { currentUser, type Deps } from "../context.js";
import { dayPlan } from "../activity/day.js";

/** The dashboard's day view: today's follow-ups and Sales OS callbacks for the signed-in rep. */
export async function dayRoutes(app: FastifyInstance, deps: Deps) {
  app.get("/api/my/day", { preHandler: requireSession(deps) }, async (req) => dayPlan(deps, currentUser(req).id));
}
