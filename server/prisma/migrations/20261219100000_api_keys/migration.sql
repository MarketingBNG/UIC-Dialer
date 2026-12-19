-- Public API keys (Settings > API & apps; src/auth/apiKey.ts).
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'API_KEY_CHANGE';
ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "api" JSONB;

CREATE TABLE "api_keys" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "hint" TEXT NOT NULL,
    "prev_hash" TEXT,
    "prev_until" TIMESTAMP(3),
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "lead_source_id" UUID,
    "rate_limit_per_min" INTEGER NOT NULL DEFAULT 120,
    "last_used_at" TIMESTAMP(3),
    "last_used_ip" TEXT,
    "revoked_at" TIMESTAMP(3),
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "api_keys_prefix_key" ON "api_keys"("prefix");
CREATE UNIQUE INDEX "api_keys_hash_key" ON "api_keys"("hash");
CREATE UNIQUE INDEX "api_keys_prev_hash_key" ON "api_keys"("prev_hash");
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_lead_source_id_fkey" FOREIGN KEY ("lead_source_id") REFERENCES "lead_sources"("id") ON DELETE SET NULL ON UPDATE CASCADE;
