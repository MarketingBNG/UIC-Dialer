-- Departments: one Head (sees the whole department), Managers (see the members who report to them), Members.
ALTER TABLE "users" ADD COLUMN "is_head" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "users" ADD COLUMN "manager_id" UUID;
ALTER TABLE "users" ADD CONSTRAINT "users_manager_id_fkey" FOREIGN KEY ("manager_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "users_manager_id_idx" ON "users"("manager_id");

-- Today's managers all see their whole department: keep that by making them heads. Admins tidy up on the Departments page.
UPDATE "users" SET "is_head" = true WHERE "role" = 'MANAGER' AND "team" IS NOT NULL;
