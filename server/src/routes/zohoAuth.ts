/**
 * Each rep's own Zoho sign-in (crm/repZoho.ts).
 * - Dashboard / desktop: GET /auth/zoho with the session cookie.
 * - Phone app: POST /v1/me/zoho/link gives a one-time link (10 min) the app opens in the browser.
 * Both go to Zoho and come back to /auth/zoho/callback, which stores the rep's refresh token (encrypted).
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireDevice, requireSession } from "../auth/guards.js";
import { audit } from "../audit.js";
import { HttpError, currentUser, type Deps } from "../context.js";
import { getCrmSettings } from "../adminSettings/crm.js";
import { WAITING_NOTE, WAITING_ZOHO, WrongZohoUser } from "../crm/repZoho.js";

/**
 * The OAuth state is itself sealed (who, from where, one-time id), not tied to a browser cookie: the desktop app
 * opens Zoho in the system browser, which has none of its cookies. Safe because the callback only accepts the Zoho
 * user whose email is the UIC user's own, so a state can't connect someone else's Zoho.
 */
const STATE_TTL_S = 600;
const LINK_TTL_S = 600;
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const StartQuery = z.object({ t: z.string().min(20).max(4096).optional() });
const CallbackQuery = z.object({
  code: z.string().max(2048).optional(),
  state: z.string().max(4096).optional(),
  error: z.string().max(200).optional(),
  "accounts-server": z.string().max(200).optional(),
});

export const zohoRedirectUri = (publicUrl: string) => `${publicUrl.replace(/\/$/, "")}/auth/zoho/callback`;

/** A rep's Zoho sign-in as the dashboard / app sees it (never the token). */
export async function zohoStatus(deps: Deps, userId: string) {
  const available = !!deps.repZoho;
  const row = available ? await deps.db.zohoConnection.findUnique({ where: { userId } }) : null;
  const { useRepZoho } = await getCrmSettings(deps.db, deps.config);
  // Their leads whose changes wait for this sign-in (status / tags, or a follow-up): never sent as the shared user.
  const ask = available && useRepZoho && (!row || row.failedAt);
  const waiting = ask
    ? await deps.db.contact.count({
        where: { ownerId: userId, OR: [{ crmStatus: WAITING_ZOHO }, { crmFollowUpError: { startsWith: WAITING_NOTE } }] },
      })
    : 0;
  const waitingCalls = ask ? await deps.db.call.count({ where: { userId, crmStatus: WAITING_ZOHO } }) : 0;
  return {
    /** Leads of theirs waiting to go to Zoho until they connect. */
    waiting,
    /** Their calls waiting to go to Zoho until they connect. */
    waitingCalls,
    // Off (no Zoho client set up, or Settings > Zoho CRM switched off): nothing to ask reps to do.
    available: available && useRepZoho,
    connected: !!row && !row.failedAt,
    zohoEmail: row?.zohoEmail ?? null,
    zohoName: row?.zohoName ?? null,
    connectedAt: row?.connectedAt ?? null,
    /** Zoho refused the saved sign-in: connect again. */
    needsReconnect: !!row?.failedAt,
    lastError: row?.failedAt ? row.lastError : null,
  };
}

export async function zohoAuthRoutes(app: FastifyInstance, deps: Deps) {
  const strict = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };
  const anyone = { preHandler: requireSession(deps) };
  const device = { preHandler: requireDevice(deps) };
  const admins = { preHandler: requireSession(deps, ["ADMIN"]) };
  const usedLinks = new Map<string, number>();
  const usedStates = new Map<string, number>();
  /** True the first time a one-time id is seen (entries expire with their token). */
  const firstUse = (seen: Map<string, number>, jti: string, ttlS: number) => {
    const now = Date.now();
    for (const [k, exp] of seen) if (exp < now) seen.delete(k);
    if (seen.has(jti)) return false;
    seen.set(jti, now + ttlS * 1000);
    return true;
  };

  const page = (reply: FastifyReply, title: string, text: string, ok: boolean, back?: string) =>
    reply
      .type("text/html; charset=utf-8")
      .header("cache-control", "no-store")
      .send(resultPage(title, text, ok, back));

  app.get("/api/me/zoho", anyone, async (req) => zohoStatus(deps, currentUser(req).id));
  app.get("/v1/me/zoho", device, async (req) => zohoStatus(deps, currentUser(req).id));

  // Phone app: a one-time link to open in the browser (the browser has no app token).
  app.post("/v1/me/zoho/link", { ...strict, ...device }, async (req) => {
    if (!deps.repZoho) throw new HttpError(409, "Zoho sign-in isn't set up on this server", "ZOHO_OFF");
    const t = await deps.tokens.seal({ typ: "zoho_link", uid: currentUser(req).id, jti: randomUUID() }, LINK_TTL_S);
    return { url: `${deps.config.PUBLIC_URL.replace(/\/$/, "")}/auth/zoho?t=${encodeURIComponent(t)}` };
  });

  app.get("/auth/zoho", strict, async (req, reply) => {
    if (!deps.repZoho) return page(reply, "Zoho sign-in is off", "Zoho sign-in isn't set up on this server yet. Ask your admin.", false);
    const { t } = StartQuery.parse(req.query);
    let uid: string | null = null;
    let from: "app" | "web" = "web";
    if (t) {
      const c = await deps.tokens.unseal(t).catch(() => null);
      if (c?.["typ"] === "zoho_link" && typeof c["uid"] === "string" && typeof c["jti"] === "string" && firstUse(usedLinks, c["jti"], LINK_TTL_S)) {
        uid = c["uid"];
        from = "app";
      }
      if (!uid) return page(reply, "Link expired", "This link has expired or was already used. Open UIC Dialer and tap Connect Zoho again.", false);
    } else {
      try {
        await requireSession(deps)(req);
        uid = currentUser(req).id;
      } catch {
        return reply.redirect("/?error=expired");
      }
    }
    const user = await deps.db.user.findUnique({ where: { id: uid } });
    if (!user?.active) return page(reply, "Not allowed", "This account can't sign in.", false);
    const state = await deps.tokens.seal({ typ: "zoho_state", uid, from, jti: randomUUID() }, STATE_TTL_S);
    return reply.redirect(deps.repZoho.authUrl(state, zohoRedirectUri(deps.config.PUBLIC_URL)));
  });

  app.get("/auth/zoho/callback", strict, async (req, reply) => {
    const q = CallbackQuery.parse(req.query);
    const c = q.state ? await deps.tokens.unseal(q.state).catch(() => null) : null;
    const from = c?.["from"] === "app" ? "app" : "web";
    const back = from === "web" ? "/" : undefined;
    if (!deps.repZoho) return page(reply, "Zoho sign-in is off", "Zoho sign-in isn't set up on this server.", false, back);
    if (!c || c["typ"] !== "zoho_state" || typeof c["uid"] !== "string" || typeof c["jti"] !== "string" || !firstUse(usedStates, c["jti"], STATE_TTL_S)) {
      // Usually Back / Refresh on Zoho's page after a sign-in already went through: not worth an audit row.
      req.log.info({ uid: typeof c?.["uid"] === "string" ? c["uid"] : null }, "zoho sign-in: expired or reused state");
      return page(reply, "Sign-in expired", "The sign-in link has expired or was already used. Start again from UIC Dialer.", false, back);
    }
    const user = await deps.db.user.findUnique({ where: { id: c["uid"] } });
    if (!user?.active) return page(reply, "Not allowed", "This account can't sign in.", false, back);
    req.user = user;
    /** Every sign-in attempt lands in the audit log (Audit page): who, from the phone or the web, and how it ended. */
    const logAttempt = async (result: "connected" | "failed" | "wrong_account" | "declined", more: Record<string, unknown> = {}) => {
      const detail = { zoho: result, from, ...more };
      if (result === "connected") req.log.info({ user: user.email, ...detail }, "zoho sign-in");
      else req.log.warn({ user: user.email, ...detail }, "zoho sign-in");
      await audit(deps, req, "USER_CHANGE", detail);
    };
    if (q.error || !q.code) {
      await logAttempt(q.error === "access_denied" ? "declined" : "failed", { reason: q.error ?? "no code from Zoho" });
      return page(reply, "Zoho not connected", q.error === "access_denied" ? "You chose not to allow access." : "Zoho did not finish the sign-in. Try again.", false, back);
    }
    try {
      const row = await deps.repZoho.connect(user.id, q.code, zohoRedirectUri(deps.config.PUBLIC_URL), q["accounts-server"], user.email);
      await logAttempt("connected", { zohoEmail: row.zohoEmail, zohoUserId: row.zohoUserId, identifiedBy: row.identifiedBy });
      return page(
        reply,
        "Zoho connected",
        `Your calls will now be logged in Zoho under your own name (${escapeHtml(row.zohoName ?? row.zohoEmail)}). ${from === "app" ? "You can close this tab and go back to UIC Dialer." : ""}`,
        true,
        back,
      );
    } catch (e) {
      if (e instanceof WrongZohoUser) {
        await logAttempt("wrong_account", { zohoEmail: e.zohoEmail });
        return page(
          reply,
          "Wrong Zoho account",
          `You signed in to Zoho as ${escapeHtml(e.zohoEmail)}. Sign out of Zoho in this browser, then connect again with ${escapeHtml(user.email)}.`,
          false,
          back,
        );
      }
      await logAttempt("failed", { reason: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
      return page(reply, "Zoho not connected", "Zoho did not accept the sign-in. Try again in a minute.", false, back);
    }
  });

  app.delete("/api/me/zoho", anyone, async (req) => {
    const user = currentUser(req);
    const removed = deps.repZoho ? await deps.repZoho.disconnect(user.id) : false;
    if (removed) await audit(deps, req, "USER_CHANGE", { zoho: "disconnected" });
    return zohoStatus(deps, user.id);
  });

  // Settings > Zoho CRM: who has connected their own Zoho (everyone active, connected first).
  app.get("/api/settings/crm/connections", admins, async () => {
    const users = await deps.db.user.findMany({
      where: { active: true },
      select: { id: true, name: true, email: true, role: true, zohoConnection: { select: { zohoEmail: true, connectedAt: true, lastUsedAt: true, failedAt: true, lastError: true } } },
      orderBy: { name: "asc" },
    });
    return {
      available: !!deps.repZoho,
      users: users.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        connected: !!u.zohoConnection && !u.zohoConnection.failedAt,
        needsReconnect: !!u.zohoConnection?.failedAt,
        zohoEmail: u.zohoConnection?.zohoEmail ?? null,
        connectedAt: u.zohoConnection?.connectedAt ?? null,
        lastUsedAt: u.zohoConnection?.lastUsedAt ?? null,
        lastError: u.zohoConnection?.failedAt ? u.zohoConnection.lastError : null,
      })),
    };
  });
}

export function resultPage(title: string, text: string, ok: boolean, back?: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · UIC Dialer</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f7fb;color:#0f172a;font:15px/1.5 "Segoe UI",system-ui,sans-serif}
.card{background:#fff;border-radius:16px;box-shadow:0 10px 30px rgba(15,23,42,.08);padding:2.25rem 2rem;max-width:26rem;width:calc(100% - 2rem);text-align:center}
.mark{display:grid;place-items:center;width:32px;height:32px;border-radius:50%;color:#fff;font-weight:700;margin:0 auto .5rem;background:${ok ? "#16a34a" : "#dc2626"}}
h1{font-size:1.3rem;margin:.25rem 0}p{margin:.5rem 0;color:#475569}
a.btn{display:inline-block;margin-top:1rem;padding:.6rem 1.4rem;border-radius:999px;background:#1e4f8c;color:#fff;text-decoration:none;font-weight:600}
</style></head><body><main class="card">
<div class="mark">${ok ? "&#10003;" : "!"}</div>
<h1>${escapeHtml(title)}</h1>
<p>${text}</p>
${back ? `<a class="btn" href="${escapeHtml(back)}">Back to UIC Dialer</a>` : ""}
</main></body></html>`;
}
