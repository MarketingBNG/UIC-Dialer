-- A contact's dialer follow-up mirrored to Zoho as a scheduled Call (src/crm/sync.ts followUpTick): the Zoho Call id,
-- the follow-up time last sent (differs from next_follow_up_at = to send), and the last refusal. Additive only.
ALTER TABLE "contacts" ADD COLUMN "crm_follow_up_call_id" TEXT;
ALTER TABLE "contacts" ADD COLUMN "crm_follow_up_at" TIMESTAMP(3);
ALTER TABLE "contacts" ADD COLUMN "crm_follow_up_error" TEXT;
CREATE INDEX "contacts_crm_follow_up_call_id_idx" ON "contacts"("crm_follow_up_call_id");
