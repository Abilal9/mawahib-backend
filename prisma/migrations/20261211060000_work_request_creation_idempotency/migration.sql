-- Additive: a sender-scoped key lets a retried service or direct request
-- return the request it already created. Rows without a key are unchanged.
SET lock_timeout = '5s';
-- Every existing row has a null key, so the partial index build has no entries.
SET statement_timeout = '30s';

ALTER TABLE "public"."work_requests"
  ADD COLUMN "creation_idempotency_key" UUID,
  ADD COLUMN "creation_request_hash" CHAR(64);

-- Partial unique index; Prisma cannot express the predicate, so it lives here.
CREATE UNIQUE INDEX "work_requests_sender_idem_key"
  ON "public"."work_requests" ("sender_user_id", "creation_idempotency_key")
  WHERE "creation_idempotency_key" IS NOT NULL;

RESET statement_timeout;
RESET lock_timeout;
