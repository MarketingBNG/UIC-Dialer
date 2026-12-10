-- CreateTable
CREATE TABLE "zoho_connections" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "zoho_user_id" TEXT NOT NULL,
    "zoho_email" TEXT NOT NULL,
    "zoho_name" TEXT,
    "refresh_token_enc" TEXT NOT NULL,
    "accounts_url" TEXT NOT NULL,
    "api_url" TEXT NOT NULL,
    "connected_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMP(3),
    "failed_at" TIMESTAMP(3),
    "last_error" TEXT,

    CONSTRAINT "zoho_connections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "zoho_connections_user_id_key" ON "zoho_connections"("user_id");

-- AddForeignKey
ALTER TABLE "zoho_connections" ADD CONSTRAINT "zoho_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
