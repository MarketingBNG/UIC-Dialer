-- SDR pool lists: time slots (India time), auto-feed of not-answered calls, retries.
ALTER TABLE "call_lists" ADD COLUMN "slots" JSONB;
ALTER TABLE "call_lists" ADD COLUMN "feed" TEXT;
ALTER TABLE "call_lists" ADD COLUMN "max_tries" INTEGER;
ALTER TABLE "call_lists" ADD COLUMN "retry_gap_hours" INTEGER;
ALTER TABLE "call_lists" ADD COLUMN "feed_since" TIMESTAMP(3);
