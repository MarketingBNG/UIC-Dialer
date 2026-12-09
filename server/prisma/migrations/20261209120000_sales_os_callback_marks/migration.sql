-- Day view: a rep's Done / Snooze on a Sales OS callback (dialer only; Sales OS is not changed). Additive only.
-- A mark applies while Sales OS still has the callback at callback_at; a new callback time shows it again.
CREATE TABLE "sales_os_callback_marks" (
    "user_id" UUID NOT NULL,
    "lead_id" TEXT NOT NULL,
    "callback_at" TIMESTAMP(3) NOT NULL,
    "action" TEXT NOT NULL,
    "until" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sales_os_callback_marks_pkey" PRIMARY KEY ("user_id", "lead_id")
);
ALTER TABLE "sales_os_callback_marks" ADD CONSTRAINT "sales_os_callback_marks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
