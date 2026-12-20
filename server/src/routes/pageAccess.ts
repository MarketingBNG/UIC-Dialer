import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { audit } from "../audit.js";
import { GRANTABLE, PAGES, ROLE_PAGES, effectivePages, requirePage } from "../auth/pages.js";
import { HttpError, currentUser, type Deps } from "../context.js";

const PageList = z.array(z.enum(PAGES)).max(PAGES.length);
const Body = z.object({ granted: PageList, revoked: PageList });

/** Users > Edit > Pages: which dashboard pages each person may open (auth/pages.ts). */
export async function pageAccessRoutes(app: FastifyInstance, deps: Deps) {
  const admins = { preHandler: requirePage(deps, "users", ["ADMIN"]) };

  app.get("/api/pages", admins, async () => ({ pages: PAGES, roles: ROLE_PAGES, grantable: GRANTABLE }));

  app.put("/api/users/:id/pages", admins, async (req) => {
    const id = z.uuid().parse((req.params as { id: string }).id);
    const body = Body.parse(req.body);
    const target = await deps.db.user.findUnique({ where: { id } });
    if (!target) throw new HttpError(404, "User not found");
    if (target.superAdmin && !currentUser(req).superAdmin) throw new HttpError(403, "Only a super admin can change a super admin");
    // Only view pages can go beyond a rep's or manager's role; anything else in `granted` is ignored.
    const granted = [...new Set(body.granted)].filter((p) => target.role !== "ADMIN" && GRANTABLE.includes(p) && !ROLE_PAGES[target.role].includes(p));
    const revoked = [...new Set(body.revoked)].filter((p) => ROLE_PAGES[target.role].includes(p) || granted.includes(p));
    const after = effectivePages({ role: target.role, pagesGranted: granted, pagesRevoked: revoked });
    // Nobody locks the access screen away from everyone: not from yourself, and one active admin always keeps it.
    if (!after.includes("users") && target.role === "ADMIN") {
      if (id === currentUser(req).id) throw new HttpError(400, "You can't take the Users page away from yourself");
      const others = await deps.db.user.findMany({ where: { role: "ADMIN", active: true, id: { not: id } }, select: { role: true, pagesGranted: true, pagesRevoked: true } });
      if (!others.some((u) => effectivePages(u).includes("users"))) throw new HttpError(400, "At least one admin must keep the Users page");
    }
    const u = await deps.db.user.update({ where: { id }, data: { pagesGranted: granted, pagesRevoked: revoked } });
    await audit(deps, req, "USER_CHANGE", { userId: id, pages: { granted, revoked } });
    return { id: u.id, pagesGranted: u.pagesGranted, pagesRevoked: u.pagesRevoked, pages: effectivePages(u) };
  });
}
