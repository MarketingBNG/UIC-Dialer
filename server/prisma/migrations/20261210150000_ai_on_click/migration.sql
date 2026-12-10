-- AI on click (Settings > AI): when someone asks for a call's summary or coaching score. A call without a transcript
-- yet keeps the request and gets it once transcribed.
ALTER TABLE "calls" ADD COLUMN "summary_requested_at" TIMESTAMP(3);
ALTER TABLE "calls" ADD COLUMN "score_requested_at" TIMESTAMP(3);
