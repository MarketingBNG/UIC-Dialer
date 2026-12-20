-- Super admin: an ADMIN who sees everything, including other admins on the Performance page.
-- Plain admins in a department see only that department there. Only a super admin can grant it (Users > Edit).
ALTER TABLE "users" ADD COLUMN "super_admin" BOOLEAN NOT NULL DEFAULT false;

-- The first super admin: the Digital Marketing account (asked for by name, 20 Dec 2026).
UPDATE "users" SET "super_admin" = true, "role" = 'ADMIN' WHERE lower("email") = 'marketing@usaindiacfo.com';
