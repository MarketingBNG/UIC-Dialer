-- AI hints: admin switches for coaching / next call plans, and the per-contact plan.
ALTER TABLE "settings" ADD COLUMN "ai" JSONB;

CREATE TABLE "contact_briefs" (
    "contact_id" UUID NOT NULL,
    "based_on_call_id" UUID,
    "calls_used" INTEGER NOT NULL,
    "recap" TEXT NOT NULL,
    "open_items" JSONB NOT NULL,
    "opener" TEXT NOT NULL,
    "talking_points" JSONB NOT NULL,
    "avoid" JSONB NOT NULL,
    "goal" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "cost_usd" DOUBLE PRECISION,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "contact_briefs_pkey" PRIMARY KEY ("contact_id")
);

ALTER TABLE "contact_briefs" ADD CONSTRAINT "contact_briefs_contact_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
