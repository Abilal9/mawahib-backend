-- Durable work-start outbox after payment success + notification dedupe keys.
-- Additive. Nest-owned; revoke PostgREST access on the new table.
-- Does not backfill historical engagements or notifications.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "work_start_jobs" (
  "engagement_id" UUID NOT NULL,
  "payment_id" UUID NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "outcome" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "claim_token" UUID,
  "claimed_at" TIMESTAMPTZ(3),
  "last_error" VARCHAR(500),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "work_start_jobs_pkey" PRIMARY KEY ("engagement_id"),
  CONSTRAINT "work_start_jobs_payment_id_key" UNIQUE ("payment_id"),
  CONSTRAINT "work_start_jobs_status_check"
    CHECK ("status" IN ('pending', 'done', 'skipped', 'parked')),
  CONSTRAINT "work_start_jobs_outcome_check"
    CHECK ("outcome" IS NULL OR "outcome" IN ('full', 'late', 'closed')),
  CONSTRAINT "work_start_jobs_attempts_nonneg"
    CHECK ("attempts" >= 0)
);

CREATE INDEX "work_start_jobs_pending_next_idx"
  ON "work_start_jobs" ("status", "next_attempt_at");

ALTER TABLE "work_start_jobs"
  ADD CONSTRAINT "work_start_jobs_engagement_id_fkey"
  FOREIGN KEY ("engagement_id") REFERENCES "work_engagements"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "work_start_jobs"
  ADD CONSTRAINT "work_start_jobs_payment_id_fkey"
  FOREIGN KEY ("payment_id") REFERENCES "payments"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "notifications"
  ADD COLUMN "dedupe_key" VARCHAR(200);

CREATE UNIQUE INDEX "notifications_recipient_id_dedupe_key_key"
  ON "notifications" ("recipient_id", "dedupe_key");

COMMENT ON TABLE "work_start_jobs" IS
  'Outbox for work chat + start notices after payment success. Inserted in the markSucceeded transaction.';
COMMENT ON COLUMN "notifications"."dedupe_key" IS
  'Optional per-recipient uniqueness for idempotent system notices. NULL rows stay unconstrained.';

REVOKE ALL ON TABLE public.work_start_jobs FROM anon, authenticated;
ALTER TABLE public.work_start_jobs ENABLE ROW LEVEL SECURITY;

COMMIT;
