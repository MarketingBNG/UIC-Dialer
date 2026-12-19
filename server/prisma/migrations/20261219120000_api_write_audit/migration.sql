-- A connected app changed data through the public API (src/routes/publicData.ts).
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'API_WRITE';
