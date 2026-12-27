-- Append-only audit trail for API key lifecycle, admin credential lifecycle,
-- and failed admin authentication attempts. Never stores plaintext keys,
-- key hashes, or admin tokens.
-- CreateTable
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "target_key_id" TEXT,
    "admin_id" TEXT,
    "admin_name" TEXT,
    "source_ip" TEXT,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "details" JSONB,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "audit_logs_timestamp_idx" ON "audit_logs"("timestamp" DESC);
