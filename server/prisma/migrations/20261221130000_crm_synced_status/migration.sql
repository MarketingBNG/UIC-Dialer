-- The Lead Status last sent to Zoho: a sync sends (and notes) the status only when it changed.
ALTER TABLE "contacts" ADD COLUMN "crm_synced_lead_status" TEXT;
