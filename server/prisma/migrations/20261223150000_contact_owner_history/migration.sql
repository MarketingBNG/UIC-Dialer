-- First, so this migration takes its strongest lock on contacts once (the old server is still running).
-- "Check Zoho now" on the contact page found them there (Lead or Contact): no longer "Interested but not in Zoho".
ALTER TABLE "contacts" ADD COLUMN "zoho_found_at" TIMESTAMP(3);

-- Who owned a customer before: every change of contacts.owner_id, whatever made it (dashboard, lead assignment, Sales OS,
-- import, a user's deletion). A trigger, so no code path can forget it. changed_by: the signed-in person, passed by the
-- dashboard as the transaction setting uic.actor; NULL = the app itself. User ids carry no foreign key: deleting a user
-- clears owner_id, which fires this trigger while that user row is going away.
CREATE TABLE "contact_owner_changes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "contact_id" UUID NOT NULL,
  "from_id" UUID,
  "to_id" UUID,
  "changed_by" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "contact_owner_changes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "contact_owner_changes_contact_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "contact_owner_changes_contact_id_created_at_idx" ON "contact_owner_changes"("contact_id", "created_at");

CREATE FUNCTION "log_contact_owner_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "contact_owner_changes" ("contact_id", "from_id", "to_id", "changed_by", "created_at")
  VALUES (NEW."id", OLD."owner_id", NEW."owner_id", NULLIF(current_setting('uic.actor', true), '')::uuid, now() AT TIME ZONE 'UTC');
  RETURN NULL;
END $$;
CREATE TRIGGER "contacts_owner_change" AFTER UPDATE OF "owner_id" ON "contacts"
  FOR EACH ROW WHEN (OLD."owner_id" IS DISTINCT FROM NEW."owner_id") EXECUTE FUNCTION "log_contact_owner_change"();
