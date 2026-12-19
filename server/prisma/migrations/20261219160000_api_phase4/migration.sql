-- Public API phase 4: key expiry, allowed addresses, connect by code.
ALTER TABLE "api_keys" ADD COLUMN "expires_at" TIMESTAMP(3);
ALTER TABLE "api_keys" ADD COLUMN "allowed_ips" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "lead_sources" ADD COLUMN "token_last_used_at" TIMESTAMP(3);
ALTER TABLE "settings" ADD COLUMN "sales_os_token_use" JSONB;

CREATE TABLE "device_codes" (
    "id" UUID NOT NULL,
    "device_hash" TEXT NOT NULL,
    "user_code" TEXT NOT NULL,
    "app_name" TEXT NOT NULL,
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "webhook_url" TEXT,
    "webhook_events" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "lead_source_id" UUID,
    "approved_by_id" UUID,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "last_poll_at" TIMESTAMP(3),
    "api_key_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "device_codes_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "device_codes_device_hash_key" ON "device_codes"("device_hash");
CREATE UNIQUE INDEX "device_codes_user_code_key" ON "device_codes"("user_code");
