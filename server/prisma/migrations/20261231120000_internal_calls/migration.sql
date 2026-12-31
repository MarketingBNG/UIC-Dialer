-- Who the other person was and how clear the transcript is, both from the AI summary (src/calls/internal.ts, scoreGate.ts).
ALTER TABLE "transcripts" ADD COLUMN "party" TEXT, ADD COLUMN "clarity" INTEGER;

-- An admin or manager's word on a number: internal = a colleague, false = a customer whatever the saved name says.
CREATE TABLE "internal_numbers" (
  "key" TEXT NOT NULL,
  "internal" BOOLEAN NOT NULL,
  "set_by_id" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "internal_numbers_pkey" PRIMARY KEY ("key")
);
