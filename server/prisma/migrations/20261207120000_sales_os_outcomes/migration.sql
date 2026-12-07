-- Sales OS: the call outcome sent with each call (src/salesos/sync.ts). Additive, nullable.
ALTER TABLE "sales_os_call_pushes" ADD COLUMN "outcome" TEXT;
ALTER TABLE "sales_os_call_pushes" ADD COLUMN "outcome_activity_id" UUID;
ALTER TABLE "sales_os_call_pushes" ADD COLUMN "outcome_error" TEXT;
