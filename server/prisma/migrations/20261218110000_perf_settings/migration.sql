-- Performance page thresholds (when a new lead / reply counts as late), edited on that page by its viewers.
ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "performance" JSONB;
