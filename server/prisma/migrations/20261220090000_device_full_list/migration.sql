-- Phones that still download the full hashed lists (older app versions).
ALTER TABLE "devices" ADD COLUMN "full_list_at" TIMESTAMP(3);
