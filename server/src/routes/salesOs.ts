import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireApiKey } from "../auth/apiKey.js";
import { requireSession } from "../auth/guards.js";
import { requirePage } from "../auth/pages.js";
import { HttpError, currentUser, type Deps } from "../context.js";
import { audit } from "../audit.js";
import { applyPatch, saveGroup, storedGroup } from "../adminSettings/index.js";
import { SALES_OS_SERVER_KEYS, SalesOsSettings, getSalesOsSettings, maskSalesOs } from "../adminSettings/salesOs.js";
import { SalesOsError } from "../salesos/client.js";
import { issueSalesOsKey, withSalesOsKeyLock } from "../salesos/managedKey.js";
import { getApiSettings } from "../adminSettings/api.js";
import { invalidateWebhooks } from "../webhooks/events.js";
import { SpendMonth, spendReport, spendView } from "../spend.js";
import { SALES_OS_SOURCE, SalesOsLoop, readQueues } from "../salesos/sync.js";

/** Settings > Sales OS (ADMIN): the link, a connection test, the sync status and "Sync now". */
export async function salesOsRoutes(app: FastifyInstance, deps: Deps) {
  const admins = { preHandler: requireSession(deps, ["ADMIN"]) };
  const loop = (deps.salesOs ??= new SalesOsLoop(deps));

  const webhookUrl = () => `${deps.config.PUBLIC_URL.replace(/\/$/, "")}/v1/sales-os/events`;
  const view = async () => {
    const s = await getSalesOsSettings(deps.db, { fresh: true });
    const source = await deps.db.leadSource.findUnique({ where: { name: SALES_OS_SOURCE }, select: { id: true } });
    const [leads, pushes] = await Promise.all([
      source ? deps.db.leadEvent.count({ where: { sourceId: source.id, status: { not: "INVALID" } } }) : 0,
      deps.db.salesOsCallPush.groupBy({ by: ["status"], _count: { _all: true } }),
    ]);
    return {
      settings: maskSalesOs(s),
      webhookUrl: webhookUrl(),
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

  /**
   * Checks the address and key: /api/me acting as the signed-in admin, then each dialer user's own queue (which users
   * are Sales OS reps). Spends nothing.
   */
  const check = async (req: FastifyRequest): Promise<{ ok: boolean; message: string; reps: unknown[] }> => {
    const s = await getSalesOsSettings(deps.db, { fresh: true });
    if (!s.baseUrl || !s.apiKey) return { ok: false, message: "Paste the Sales OS API key first.", reps: [] };
    const client = loop.client(s);
    try {
      let note = "";
      try {
        const me = await client.me(currentUser(req).email);
        note = ` (${me.role} access for you)`;
      } catch (e) {
        // The admin needn't be a Sales OS user: a 403 for them alone still means the key itself was accepted.
        if (!(e instanceof SalesOsError) || e.status !== 403) throw e;
      }
      const q = await readQueues(deps, client);
      loop.status.reps = q.reps;
      const reps = q.reps.length
        ? `${q.reps.length} dialer user${q.reps.length === 1 ? " is a Sales OS rep" : "s are Sales OS reps"}, ${q.open.length} open leads.`
        : "No dialer user is a Sales OS rep yet: give each rep's Sales OS profile the email they sign in to the dialer with.";
      return { ok: true, message: `Connected${note}. ${reps}`, reps: q.reps };
    } catch (e) {
      if (e instanceof SalesOsError) return { ok: false, message: e.message, reps: [] };
      throw e;
    }
  };

  /**
   * Sets this dialer as Sales OS's Dialer link (PUT /api/dialer-link with the same key): a new API key secret is made
   * here first (Sales OS sends a test event with it straight away), and put back if Sales OS didn't take it.
   * Nobody copies an address or token by hand. The answer is kept in settings.link for the page.
   */
  const connectLink = async (req: FastifyRequest): Promise<{ ok: boolean; message: string }> => {
    const s = await getSalesOsSettings(deps.db, { fresh: true });
    const url = webhookUrl();
    const remember = async (ok: boolean, status: number, message: string) => {
      const stored = (await storedGroup(deps.db, "salesOs")) ?? {};
      await saveGroup(deps.db, "salesOs", { ...stored, link: { at: new Date().toISOString(), ok, status, message } });
      return { ok, message };
    };
    if (!s.baseUrl || !s.apiKey) return { ok: false, message: "" };
    if (!url.startsWith("https://")) return remember(false, 0, "Instant updates need the dialer on an https address; new leads still come in every minute.");
    // Sales OS gets an API key ("Sales OS" in API & apps). The older token stops only once Sales OS has taken the key.
    return withSalesOsKeyLock(async () => {
      const issued = await issueSalesOsKey(deps, currentUser(req).id, 10 * 60_000);
      let r: Awaited<ReturnType<ReturnType<typeof loop.client>["setDialerLink"]>>;
      try {
        r = await loop.client(s).setDialerLink(url, issued.key);
      } catch (e) {
        const refused = e instanceof SalesOsError && e.status >= 400 && e.status < 500;
        if (refused || issued.rotated) {
          // Sales OS didn't take it: what it already has keeps working.
          await issued.undo();
        } else {
          // No clear answer (timeout, 5xx): Sales OS may have saved the new key. Keep it and the older token both.
          const stored = (await storedGroup(deps.db, "salesOs")) ?? {};
          await saveGroup(deps.db, "salesOs", { ...stored, keyId: issued.id });
        }
        const msg = e instanceof SalesOsError ? (e.status === 403 ? "the key can't act for any person" : e.message) : (e as Error).message;
        return remember(false, e instanceof SalesOsError ? e.status : 0, `Instant updates not set up (${msg}); new leads still come in every minute.`);
      }
      // Sales OS has the key now: from here on it is never undone.
      const stored = (await storedGroup(deps.db, "salesOs")) ?? {};
      await saveGroup(deps.db, "salesOs", { ...stored, keyId: issued.id, webhookTokenHash: null, webhookTokenHint: null });
      invalidateWebhooks(deps.db);
      await audit(deps, req, "SETTINGS_CHANGE", { salesOs: { key: `(…${issued.hint}, sent to Sales OS)`, keyId: issued.id, link: url, test: r.status } }).catch((err: unknown) =>
        req.log.warn({ err }, "Sales OS key audit failed"),
      );
      if (r.ok) return remember(true, r.status, "Instant updates on.");
      const why = r.status === 0 ? "got no answer from the dialer" : r.status >= 300 && r.status < 400 ? `was redirected (${r.status})` : `got ${r.status} from the dialer`;
      return remember(false, r.status, `Instant updates: Sales OS saved the link but its test ${why}; new leads still come in every minute.`);
    });
  };

  /** Settings > API & apps, Older connections: Sales OS moves from its older token to an API key. */
  app.post("/api/settings/salesos/move-to-key", admins, async (req) => {
    const s = await getSalesOsSettings(deps.db, { fresh: true });
    if (!s.enabled || !s.baseUrl || !s.apiKey) throw new HttpError(400, "Switch Sales OS on (Settings > Sales OS) first");
    const r = await connectLink(req);
    const now = await getSalesOsSettings(deps.db, { fresh: true });
    const moved = !!now.keyId && !now.webhookTokenHash;
    return { moved, ok: r.ok, message: moved ? `Sales OS now uses an API key. ${r.message}` : r.message || "Sales OS didn't take the key; its older token keeps working." };
  });

  app.put("/api/settings/salesos", admins, async (req) => {
    const patch = z.record(z.string(), z.unknown()).parse(req.body ?? {});
    const unknown = Object.keys(patch).filter((k) => !(k in SalesOsSettings.shape) || (SALES_OS_SERVER_KEYS as readonly string[]).includes(k));
    if (unknown.length) throw new HttpError(400, `Unknown setting: ${unknown.join(", ")}`);
    // apiKey / baseUrl: a string replaces it, null or "" removes it, absent keeps it.
    for (const k of ["apiKey", "baseUrl", "webUrl"]) if (patch[k] === "") patch[k] = null;
    const r = SalesOsSettings.safeParse(applyPatch(await getSalesOsSettings(deps.db, { fresh: true }), patch));
    if (!r.success) throw new HttpError(400, r.error.issues[0]?.message ?? "Invalid setting");
    if (r.data.enabled && (!r.data.baseUrl || !r.data.apiKey)) throw new HttpError(400, "Add the Sales OS address and API key before switching it on");
    const toStore = Object.fromEntries(Object.keys(patch).map((k) => [k, r.data[k as keyof typeof r.data]]));
    await saveGroup(deps.db, "salesOs", applyPatch((await storedGroup(deps.db, "salesOs")) ?? {}, toStore));
    const logged: Record<string, unknown> = { ...patch };
    if ("apiKey" in logged) logged["apiKey"] = logged["apiKey"] === null ? "(cleared)" : "(changed)";
    await audit(deps, req, "SETTINGS_CHANGE", { salesOs: logged });
    // A new key (or address) is checked at once; when Sales OS accepts it the link switches on and the first sync starts.
    let result: Awaited<ReturnType<typeof check>> | null = null;
    if ((typeof patch["apiKey"] === "string" || typeof patch["baseUrl"] === "string") && r.data.apiKey) {
      result = await check(req);
      if (result.ok && !r.data.enabled) {
        await saveGroup(deps.db, "salesOs", { ...((await storedGroup(deps.db, "salesOs")) ?? {}), enabled: true });
        await audit(deps, req, "SETTINGS_CHANGE", { salesOs: { enabled: true, by: "key check" } });
      }
      // Then the other direction: Sales OS is told where to send its events (instant updates), with a new token.
      if (result.ok) result = { ...result, message: `${result.message} ${(await connectLink(req)).message}` };
      if (result.ok) void loop.runOnce().catch(() => {});
    }
    loop.poke();
    return { ...(await view()), check: result };
  });

  // Check connection also sets up instant updates again when they aren't working.
  app.post("/api/settings/salesos/test", admins, async (req) => {
    const r = await check(req);
    const s = await getSalesOsSettings(deps.db, { fresh: true });
    if (r.ok && s.enabled && !s.link?.ok) return { ...r, message: `${r.message} ${(await connectLink(req)).message}` };
    return r;
  });

  app.post("/api/settings/salesos/sync", admins, async () => {
    const s = await getSalesOsSettings(deps.db, { fresh: true });
    if (!s.enabled) throw new HttpError(400, "Switch Sales OS on first");
    await loop.runOnce();
    return view();
  });
}

const EventBody = z.object({
  event: z.string().trim().max(40).optional(),
  leadId: z.string().trim().max(200).optional(),
});

/** Admin: a new token for the Sales OS event webhook (shown once; the old one stops working). */
export async function salesOsTokenRoutes(app: FastifyInstance, deps: Deps) {
  const admins = { preHandler: requireSession(deps, ["ADMIN"]) };
  app.post("/api/settings/salesos/webhook-token", admins, async (req) => {
    const { rotateGraceHours } = await getApiSettings(deps.db, { fresh: true });
    const issued = await withSalesOsKeyLock(async () => {
      const k = await issueSalesOsKey(deps, currentUser(req).id, rotateGraceHours * 3_600_000);
      const stored = (await storedGroup(deps.db, "salesOs")) ?? {};
      await saveGroup(deps.db, "salesOs", { ...stored, keyId: k.id, webhookTokenHash: null, webhookTokenHint: null });
      return k;
    });
    invalidateWebhooks(deps.db);
    await audit(deps, req, "SETTINGS_CHANGE", { salesOs: { key: `(…${issued.hint}, new)`, keyId: issued.id } });
    return { token: issued.key, webhookUrl: `${deps.config.PUBLIC_URL.replace(/\/$/, "")}/v1/sales-os/events` };
  });

  const monthOf = (req: FastifyRequest) => {
    const m = SpendMonth.safeParse((req.query as { month?: unknown }).month);
    if (!m.success) throw new HttpError(400, "month must be yyyy-mm");
    return m.data;
  };

  /**
   * Read-only, for Sales OS's combined spending view: what UIC spent in a UTC month (src/spend.ts). Same token as the
   * event webhook; works whether or not the Sales OS link is switched on here.
   */
  app.get("/api/integrations/sales-os/spend", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } }, preHandler: requireApiKey(deps, "reports:read", { legacyMessage: "Bad Sales OS token" }) }, async (req) => {
    return spendReport(deps.db, monthOf(req));
  });

  /** Admin Spending page: the same figures, with a total and the Fireflies plan size. */
  app.get("/api/spend", { preHandler: requirePage(deps, "spending") }, async (req) => spendView(deps.db, monthOf(req)));

  /**
   * Sales OS calls this the moment it allocates, moves or closes a lead (any JSON; event + leadId are optional
   * hints). The dialer answers at once and reads Sales OS's board right after, so the lead is on the rep's Today
   * list in well under a second. event "closed" also closes the lead's open "New lead" task here.
   */
  const salesOsEvents = { bodyLimit: 16 * 1024, config: { rateLimit: { max: 600, timeWindow: "1 minute" } }, preHandler: requireApiKey(deps, "salesos:events", { legacyMessage: "Bad Sales OS token" }) };
  app.post("/v1/sales-os/events", salesOsEvents, async (req, reply) => {
    const s = await getSalesOsSettings(deps.db);
    if (!s.enabled) return reply.code(202).send({ ok: true, ignored: "Sales OS is switched off in the dialer" });
    const body = EventBody.safeParse(req.body ?? {});
    const ev = body.success ? body.data : {};
    if (ev.leadId && /^(closed|lead\.closed|deleted)$/i.test(ev.event ?? "")) {
      const source = await deps.db.leadSource.findUnique({ where: { name: SALES_OS_SOURCE }, select: { id: true } });
      if (source) {
        await deps.db.followUpTask.updateMany({
          where: { state: "OPEN", leadEvent: { sourceId: source.id, externalId: ev.leadId } },
          data: { state: "DISMISSED", doneAt: new Date() },
        });
      }
    }
    (deps.salesOs ??= new SalesOsLoop(deps)).notify();
    return reply.code(202).send({ ok: true });
  });
}
