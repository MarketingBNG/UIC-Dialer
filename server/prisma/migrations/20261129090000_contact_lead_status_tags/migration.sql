-- Zoho-style Lead Status and Tags on contacts, synced to Zoho CRM (src/crm/sync.ts syncContacts).
ALTER TABLE "contacts" ADD COLUMN "lead_status" TEXT;
ALTER TABLE "contacts" ADD COLUMN "tags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "contacts" ADD COLUMN "crm_status" TEXT;
ALTER TABLE "contacts" ADD COLUMN "crm_sync_error" TEXT;
ALTER TABLE "contacts" ADD COLUMN "crm_attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "contacts" ADD COLUMN "crm_next_attempt_at" TIMESTAMP(3);
ALTER TABLE "contacts" ADD COLUMN "crm_locked_until" TIMESTAMP(3);
ALTER TABLE "contacts" ADD COLUMN "crm_queued_at" TIMESTAMP(3);
ALTER TABLE "contacts" ADD COLUMN "crm_record_module" TEXT;
ALTER TABLE "contacts" ADD COLUMN "crm_record_id" TEXT;
ALTER TABLE "contacts" ADD COLUMN "crm_synced_at" TIMESTAMP(3);
ALTER TABLE "contacts" ADD COLUMN "crm_synced_tags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
CREATE INDEX "contacts_crm_queued_at_idx" ON "contacts"("crm_queued_at");

-- Admin-managed lead settings (allowed tags), see src/leads/tags.ts.
ALTER TABLE "settings" ADD COLUMN "lead" JSONB;
