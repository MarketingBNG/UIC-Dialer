-- Sales OS speed-to-lead: when Sales OS gave the lead to the rep, its call-by time and when it takes the lead away
-- (refreshed every leads pass), and when the manager alert for a not-yet-called lead went out. Additive only.
ALTER TABLE "lead_events" ADD COLUMN "assigned_at" TIMESTAMP(3);
ALTER TABLE "lead_events" ADD COLUMN "sla_due_at" TIMESTAMP(3);
ALTER TABLE "lead_events" ADD COLUMN "reassign_at" TIMESTAMP(3);
ALTER TABLE "lead_events" ADD COLUMN "sla_alerted_at" TIMESTAMP(3);
