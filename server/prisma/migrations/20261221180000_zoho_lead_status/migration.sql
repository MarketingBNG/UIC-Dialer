-- Zoho's own Lead Status for the lead with this number (read from Zoho, never sent back).
ALTER TABLE "contacts" ADD COLUMN "zoho_lead_status" TEXT;
