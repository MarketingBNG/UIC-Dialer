-- Gmail message metadata of connected reps (gmail/sync.ts): who, when, subject, labels. Never the body.
CREATE TABLE IF NOT EXISTS "email_messages" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "gmail_id" TEXT NOT NULL,
    "thread_id" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "from_addr" TEXT NOT NULL,
    "from_name" TEXT,
    "to_addrs" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "subject" TEXT,
    "sent_at" TIMESTAMP(3) NOT NULL,
    "labels" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "bulk" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "email_messages_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "email_messages_user_id_gmail_id_key" ON "email_messages"("user_id", "gmail_id");
CREATE INDEX IF NOT EXISTS "email_messages_user_id_sent_at_idx" ON "email_messages"("user_id", "sent_at");
CREATE INDEX IF NOT EXISTS "email_messages_user_id_thread_id_idx" ON "email_messages"("user_id", "thread_id");
DO $$ BEGIN
  ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
