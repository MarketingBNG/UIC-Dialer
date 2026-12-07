-- Sales OS link (src/salesos/). Additive only.
-- Settings > Sales OS (address, key, webhook secret, sync switches).
ALTER TABLE "settings" ADD COLUMN "sales_os" JSONB;

-- One row per dialer call sent (or deliberately not sent) to the Sales OS dialer webhook.
CREATE TABLE "sales_os_call_pushes" (
    "call_id" UUID NOT NULL,
    "status" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "sales_os_lead_id" TEXT,
    "next_attempt_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sales_os_call_pushes_pkey" PRIMARY KEY ("call_id")
);
ALTER TABLE "sales_os_call_pushes" ADD CONSTRAINT "sales_os_call_pushes_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls"("id") ON DELETE CASCADE ON UPDATE CASCADE;
