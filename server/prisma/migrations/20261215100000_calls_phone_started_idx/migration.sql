-- Pool feed / list lookups by number: btree on (phone_e164, started_at); the trigram index serves only searches.
CREATE INDEX IF NOT EXISTS "calls_phone_e164_started_at_idx" ON "calls"("phone_e164", "started_at");
