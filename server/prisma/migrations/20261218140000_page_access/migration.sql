-- Per-user page access (auth/pages.ts): pages turned on beyond the role, and pages turned off.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "pages_granted" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "pages_revoked" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
