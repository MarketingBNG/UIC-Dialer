-- Admin Settings groups (alerts, Zoho CRM, calling, security, data). Nullable: null = today's defaults.
ALTER TABLE "settings" ADD COLUMN "alerts" JSONB,
ADD COLUMN "crm" JSONB,
ADD COLUMN "calling" JSONB,
ADD COLUMN "security" JSONB,
ADD COLUMN "data" JSONB;
