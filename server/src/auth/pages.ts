/**
 * Which dashboard pages a user may open. Each role has its pages (today's behaviour); an admin can turn any page off
 * for someone (users.pages_revoked) and turn on view-only pages for reps and managers (users.pages_granted).
 * Settings / Users / Departments can never be granted to a non-admin: they change things company-wide.
 * Dashboard only: the phone app's /v1 routes don't use this.
 */
import type { FastifyRequest } from "fastify";
import type { Role, User } from "../generated/prisma/client.js";
import type { Deps } from "../context.js";
import { HttpError } from "../context.js";
import { requireSession } from "./guards.js";

export const PAGES = ["today", "contacts", "calls", "lists", "team", "health", "users", "departments", "settings", "audit", "spending", "performance"] as const;
export type Page = (typeof PAGES)[number];

export const ROLE_PAGES: Record<Role, readonly Page[]> = {
  ADMIN: PAGES,
  MANAGER: ["today", "contacts", "calls", "lists", "team", "health", "users", "performance"],
  AGENT: ["today", "contacts", "calls", "lists", "performance"],
};
/** Pages an admin may turn on for a rep or manager (view only). Performance is a role page: reps and managers see only their own stats there. */
export const GRANTABLE: readonly Page[] = ["team", "spending", "audit"];

export function effectivePages(u: Pick<User, "role"> & { pagesGranted?: string[] | null; pagesRevoked?: string[] | null }): Page[] {
  const granted = u.role === "ADMIN" ? [] : (u.pagesGranted ?? []).filter((p): p is Page => GRANTABLE.includes(p as Page));
  const revoked = new Set(u.pagesRevoked ?? []);
  return PAGES.filter((p) => (ROLE_PAGES[u.role].includes(p) || granted.includes(p)) && !revoked.has(p));
}

/** Signed in (dashboard or app token), of one of `roles` when given, and allowed this page. */
export function requirePage(deps: Deps, page: Page, roles?: Role[]) {
  const session = requireSession(deps, roles);
  return async (req: FastifyRequest, reply?: Parameters<ReturnType<typeof requireSession>>[1]) => {
    await session(req, reply);
    if (!effectivePages(req.user!).includes(page)) throw new HttpError(403, "You don't have access to this page");
  };
}
