-- Sales OS leads: when Sales OS stopped listing the lead as open (called anywhere, or taken off the board): no
-- "not called yet" alarm on the phone. NULL while it is open there, and for every other lead source.
ALTER TABLE "lead_events" ADD COLUMN "left_open_at" TIMESTAMP(3);
