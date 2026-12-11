-- Sales OS leads: when the lead was created in Zoho (Today shows only recent ones by default).
ALTER TABLE "lead_events" ADD COLUMN "lead_created_at" TIMESTAMP(3);
-- Sales OS leads: the Zoho Lead Status when filed (only "Untouched" ones count as new on Today by default).
ALTER TABLE "lead_events" ADD COLUMN "zoho_status" TEXT;
