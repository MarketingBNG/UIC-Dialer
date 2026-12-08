-- What the phone itself reports for troubleshooting (src/devices/problems.ts). Additive, nullable.
ALTER TABLE "devices" ADD COLUMN "diag" JSONB, ADD COLUMN "diag_at" TIMESTAMP(3);
