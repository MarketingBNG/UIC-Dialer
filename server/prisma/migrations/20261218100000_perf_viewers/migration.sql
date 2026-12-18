-- Performance page: the reps this user may see there (empty = not a viewer). Set by an admin in Users.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "perf_view_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];
