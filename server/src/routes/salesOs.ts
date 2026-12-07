import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireSession } from "../auth/guards.js";
import { HttpError, type Deps } from "../context.js";
import { audit } from "../audit.js";
import { applyPatch, saveGroup, storedGroup } from "../adminSettings/index.js";
import { SalesOsSettings, getSalesOsSettings, maskSalesOs } from "../adminSettings/salesOs.js";
import { SalesOsClient, SalesOsError } from "../salesos/client.js";
import { SALES_OS_SOURCE, SalesOsLoop, matchReps } from "../salesos/sync.js";

/** Settings > Sales OS (ADMIN): the link, a connection test, the sync status and "Sync now". */
export async function salesOsRoutes(app: FastifyInstance, deps: Deps) {
  const admins = { preHandler: requireSession(deps, ["ADMIN"]) };
  const loop = (deps.salesOs ??= new SalesOsLoop(deps));

  const view = async () => {
    const s = await getSalesOsSettings(deps.db, { fresh: true });
    const source = await deps.db.leadSource.findUnique({ where: { name: SALES_OS_SOURCE }, select: { id: true } });
    const [leads, pushes] = await Promise.all([
      source ? deps.db.leadEvent.count({ where: { sourceId: source.id, status: { not: "INVALID" } } }) : 0,
      deps.db.salesOsCallPush.groupBy({ by: ["status"], _count: { _all: true } }),
    ]);
    return {
      settings: maskSalesOs(s),
      status: loop.status,
      totals: {
        leads,
        callsSent: pushes.find((p) => p.status === "SENT")?._count._all ?? 0,
        callsNoLead: pushes.find((p) => p.status === "NO_LEAD")?._count._all ?? 0,
        callsFailing: pushes.find((p) => p.status === "ERROR")?._count._all ?? 0,
      },
    };
  };

  app.get("/api/settings/salesos", admins, view);

  app.put("/api/settings/salesos", admins, async (req) => {
    const patch = z.record(z.string(), z.unknown()).parse(req.body ?? {});
    const unknown = Object.keys(patch).filter((k) => !(k in SalesOsSettings.shape));
    if (unknown.length) throw new HttpError(400, `Unknown setting: ${unknown.join(", ")}`);
    // apiKey / baseUrl: a string replaces it, null or "" removes it, absent keeps it.
    for (const k of ["apiKey", "baseUrl"]) if (patch[k] === "") patch[k] = null;
    const r = SalesOsSettings.safeParse(applyPatch(await getSalesOsSettings(deps.db, { fresh: true }), patch));
    if (!r.success) throw new HttpError(400, r.error.issues[0]?.message ?? "Invalid setting");
    if (r.data.enabled && (!r.data.baseUrl || !r.data.apiKey)) throw new HttpError(400, "Add the Sales OS address and API key before switching it on");
    const toStore = Object.fromEntries(Object.keys(patch).map((k) => [k, r.data[k as keyof typeof r.data]]));
    await saveGroup(deps.db, "salesOs", applyPatch((await storedGroup(deps.db, "salesOs")) ?? {}, toStore));
    const logged: Record<string, unknown> = { ...patch };
    if ("apiKey" in logged) logged["apiKey"] = logged["apiKey"] === null ? "(cleared)" : "(changed)";
    await audit(deps, req, "SETTINGS_CHANGE", { salesOs: logged });
    loop.poke();
    return view();
  });

  /** Checks the address and key (and the key's role), and lists how Sales OS reps match dialer users. Spends nothing. */
  app.post("/api/settings/salesos/test", admins, async () => {
    const s = await getSalesOsSettings(deps.db, { fresh: true });
    if (!s.baseUrl || !s.apiKey) throw new HttpError(400, "Add the Sales OS address and API key first");
    const client = new SalesOsClient({ baseUrl: s.baseUrl, apiKey: s.apiKey });
    try {
      const me = await client.me();
      if (me.role !== "manager" && me.role !== "ops_admin") {
        return { ok: false, message: `This key has the ${me.role} role. Create a manager key in Sales OS (Admin > API keys).`, reps: [] };
      }
      const reps = await matchReps(deps, await client.reps());
      return { ok: true, message: `Connected (${me.role} key).`, reps };
    } catch (e) {
      if (e instanceof SalesOsError) return { ok: false, message: e.message, reps: [] };
      throw e;
    }
  });

  app.post("/api/settings/salesos/sync", admins, async () => {
    const s = await getSalesOsSettings(deps.db, { fresh: true });
    if (!s.enabled) throw new HttpError(400, "Switch Sales OS on first");
    await loop.runOnce();
    return view();
  });
}
