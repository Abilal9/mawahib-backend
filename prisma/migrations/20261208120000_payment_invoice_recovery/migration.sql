-- Payment processing lease + durable invoice generation jobs.
-- Additive. Nest-owned; revoke PostgREST access on the new table.
-- Does not backfill historical payments or invoices.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "payments"
  ADD COLUMN "processing_started_at" TIMESTAMPTZ(3);

CREATE TABLE "invoice_generation_jobs" (
  "payment_id" UUID NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "claim_token" UUID,
  "claimed_at" TIMESTAMPTZ(3),
  "last_error" VARCHAR(500),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "invoice_generation_jobs_pkey" PRIMARY KEY ("payment_id"),
  CONSTRAINT "invoice_generation_jobs_status_check"
    CHECK ("status" IN ('pending', 'done', 'parked')),
  CONSTRAINT "invoice_generation_jobs_attempts_nonneg"
    CHECK ("attempts" >= 0)
);

CREATE INDEX "invoice_generation_jobs_pending_next_idx"
  ON "invoice_generation_jobs" ("status", "next_attempt_at");

ALTER TABLE "invoice_generation_jobs"
  ADD CONSTRAINT "invoice_generation_jobs_payment_id_fkey"
  FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMENT ON COLUMN "payments"."processing_started_at" IS
  'Set when a payment enters processing. Null on pre-deploy rows; reclaim requires a non-null lease.';
COMMENT ON TABLE "invoice_generation_jobs" IS
  'Outbox for invoice generation after payment success. Inserted in the same transaction as markSucceeded.';

REVOKE ALL ON TABLE public.invoice_generation_jobs FROM anon, authenticated;
ALTER TABLE public.invoice_generation_jobs ENABLE ROW LEVEL SECURITY;

COMMIT;
