/**
 * Gmail sign-in for the Performance page (gmail/auth.ts). Dashboard: GET /auth/gmail with the session cookie goes to
 * Google and comes back to /auth/gmail/callback, which stores the rep's refresh token (encrypted).
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireSession } from "../auth/guards.js";
import { audit } from "../audit.js";
import { currentUser, type Deps } from "../context.js";
import { WrongGoogleUser } from "../gmail/auth.js";
import { resultPage } from "./zohoAuth.js";

const STATE_TTL_S = 600;
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const CallbackQuery = z.object({ code: z.string().max(2048).optional(), state: z.string().max(4096).optional(), error: z.string().max(200).optional() });

export const gmailRedirectUri = (publicUrl: string) => `${publicUrl.replace(/\/$/, "")}/auth/gmail/callback`;

/** A user's Gmail sign-in as the dashboard sees it (never the token). `wanted`: someone watches them on Performance. */
export async function gmailStatus(deps: Deps, userId: string) {
  const [row, watchers] = await Promise.all([
    deps.db.gmailConnection.findUnique({ where: { userId } }),
    deps.db.user.count({ where: { active: true, perfViewIds: { has: userId } } }),
  ]);
  return {
    available: !!deps.gmailAuth,
    wanted: watchers > 0,
    connected: !!row && !row.failedAt,
    email: row?.email ?? null,
    connectedAt: row?.connectedAt ?? null,
    lastSyncAt: row?.lastSyncAt ?? null,
    needsReconnect: !!row?.failedAt,
  };
}

export async function gmailAuthRoutes(app: FastifyInstance, deps: Deps) {
  const strict = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };
  const anyone = { preHandler: requireSession(deps) };
  const usedStates = new Map<string, number>();
  const firstUse = (jti: string) => {
    const now = Date.now();
    for (const [k, exp] of usedStates) if (exp < now) usedStates.delete(k);
    if (usedStates.has(jti)) return false;
    usedStates.set(jti, now + STATE_TTL_S * 1000);
    return true;
  };
  const page = (reply: FastifyReply, title: string, text: string, ok: boolean) =>
    reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(resultPage(title, text, ok, "/"));

  app.get("/api/me/gmail", anyone, async (req) => gmailStatus(deps, currentUser(req).id));

  app.get("/auth/gmail", strict, async (req, reply) => {
    if (!deps.gmailAuth) return page(reply, "Gmail is off", "Gmail sign-in isn't set up on this server yet. Ask your admin.", false);
    try {
      await requireSession(deps)(req);
    } catch {
      return reply.redirect("/?error=expired");
    }
    const user = currentUser(req);
    const state = await deps.tokens.seal({ typ: "gmail_state", uid: user.id, jti: randomUUID() }, STATE_TTL_S);
    return reply.redirect(deps.gmailAuth.authUrl(state, gmailRedirectUri(deps.config.PUBLIC_URL), user.email));
  });

  app.get("/auth/gmail/callback", strict, async (req, reply) => {
    const q = CallbackQuery.parse(req.query);
    if (!deps.gmailAuth) return page(reply, "Gmail is off", "Gmail sign-in isn't set up on this server.", false);
    const c = q.state ? await deps.tokens.unseal(q.state).catch(() => null) : null;
    if (!c || c["typ"] !== "gmail_state" || typeof c["uid"] !== "string" || typeof c["jti"] !== "string" || !firstUse(c["jti"])) {
      return page(reply, "Sign-in expired", "The sign-in link has expired or was already used. Start again from UIC Dialer.", false);
    }
    const user = await deps.db.user.findUnique({ where: { id: c["uid"] } });
    if (!user?.active) return page(reply, "Not allowed", "This account can't sign in.", false);
    req.user = user;
    const log = (result: string, more: Record<string, unknown> = {}) => audit(deps, req, "USER_CHANGE", { gmail: result, ...more });
    if (q.error || !q.code) {
      await log(q.error === "access_denied" ? "declined" : "failed", { reason: q.error ?? "no code" });
      return page(reply, "Gmail not connected", q.error === "access_denied" ? "You chose not to allow access." : "Google did not finish the sign-in. Try again.", false);
    }
    try {
      const row = await deps.gmailAuth.connect(user.id, q.code, gmailRedirectUri(deps.config.PUBLIC_URL), user.email);
      await log("connected", { email: row.email });
      return page(reply, "Gmail connected", `UIC Dialer can now see when you get and answer email in ${escapeHtml(row.email)} (who, when and the subject, never what it says).`, true);
    } catch (e) {
      if (e instanceof WrongGoogleUser) {
        await log("wrong_account", { email: e.email });
        return page(reply, "Wrong Google account", `You picked ${escapeHtml(e.email)}. Connect again and pick ${escapeHtml(user.email)}.`, false);
      }
      await log("failed", { reason: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
      return page(reply, "Gmail not connected", "Google did not accept the sign-in. Try again in a minute.", false);
    }
  });

  app.delete("/api/me/gmail", anyone, async (req) => {
    const user = currentUser(req);
    if (deps.gmailAuth && (await deps.gmailAuth.disconnect(user.id))) await audit(deps, req, "USER_CHANGE", { gmail: "disconnected" });
    return gmailStatus(deps, user.id);
  });
}
