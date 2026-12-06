-- Why a recording was not sent to the transcriber (src/calls/junk.ts). Additive, nullable.
ALTER TABLE "calls" ADD COLUMN "skip_reason" TEXT;
