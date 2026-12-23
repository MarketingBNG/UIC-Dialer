-- Team > "Who owns this customer?": when a manager last said the current owner is right ("Keep owner"); a colleague's
-- calls before it no longer count.
ALTER TABLE "contacts" ADD COLUMN "owner_confirmed_at" TIMESTAMP(3);
