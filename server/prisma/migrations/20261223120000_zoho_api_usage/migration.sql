-- CreateTable
CREATE TABLE "zoho_api_usage" (
    "day" DATE NOT NULL,
    "source" TEXT NOT NULL,
    "op" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "zoho_api_usage_pkey" PRIMARY KEY ("day","source","op")
);
