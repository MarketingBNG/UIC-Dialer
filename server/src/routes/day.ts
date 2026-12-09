import type { FastifyInstance } from "fastify";
import { requireDevice, requireSession } from "../auth/guards.js";
import { currentUser, type Deps } from "../context.js";
import { CallbackMarkBody, dayPlan, markCallback } from "../activity/day.js";

/** The day view (dashboard and phone): today's follow-ups and Sales OS callbacks, and Done / Snooze on a callback. */
export async function dayRoutes(app: FastifyInstance, deps: Deps) {
  const anyone = { preHandler: requireSession(deps) };
  const device = { preHandler: requireDevice(deps) };
  const leadParam = (req: { params: unknown }) => String((req.params as { leadId: string }).leadId).slice(0, 200);

  app.get("/api/my/day", anyone, async (req) => dayPlan(deps, currentUser(req).id));
  app.post("/api/my/day/sales-os/:leadId", anyone, async (req) => markCallback(deps, currentUser(req).id, leadParam(req), CallbackMarkBody.parse(req.body)));

  // The phone app's day view.
  app.get("/v1/my/day", device, async (req) => dayPlan(deps, currentUser(req).id));
  app.post("/v1/my/day/sales-os/:leadId", device, async (req) => markCallback(deps, currentUser(req).id, leadParam(req), CallbackMarkBody.parse(req.body)));
}
