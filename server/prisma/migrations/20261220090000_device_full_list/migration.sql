-- Phones that still download the full hashed lists (older app versions).
ALTER TABLE "devices" ADD COLUMN "full_list_at" TIMESTAMP(3);

-- Daily limit on number lookups, per person (survives restarts; one row per group looked up).
CREATE TABLE "number_lookups" (
    "user_id" UUID NOT NULL,
    "day" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "number_lookups_pkey" PRIMARY KEY ("user_id","day","prefix")
);
