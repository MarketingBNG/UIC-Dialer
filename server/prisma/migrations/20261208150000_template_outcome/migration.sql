-- A template can be suggested after an outcome (e.g. "Tried to reach you" after No answer).
ALTER TABLE "message_templates" ADD COLUMN "outcome_id" UUID;
ALTER TABLE "message_templates" ADD CONSTRAINT "message_templates_outcome_id_fkey" FOREIGN KEY ("outcome_id") REFERENCES "outcome_defs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- If an admin already made it by hand, link theirs.
UPDATE "message_templates" SET "outcome_id" = (SELECT "id" FROM "outcome_defs" WHERE "key" = 'no_answer')
WHERE "name" = 'Tried to reach you' AND "outcome_id" IS NULL;

-- Otherwise add it (WhatsApp only).
INSERT INTO "message_templates" ("id", "name", "body", "whatsapp", "sms", "active", "sort_order", "outcome_id", "created_at", "updated_at")
SELECT '00000000-0000-7000-8000-000000000101', 'Tried to reach you',
       'Hi {name}, this is {rep} from UIC. We tried to reach you but couldn''t get through. If you''re interested, you can call us back on this number.',
       true, false, true, COALESCE((SELECT MAX("sort_order") FROM "message_templates"), 0) + 10,
       (SELECT "id" FROM "outcome_defs" WHERE "key" = 'no_answer'), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "message_templates" WHERE "name" = 'Tried to reach you');
