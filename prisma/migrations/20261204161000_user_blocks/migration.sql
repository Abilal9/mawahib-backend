-- Directional user blocks. Additive. Does not insert rows for existing users.
-- One active row per blocker and blocked user. Unblocking sets unblocked_at
-- and leaves the row. A later block inserts a new active row.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "user_blocks" (
  "id" UUID NOT NULL,
  "blocker_user_id" UUID NOT NULL,
  "blocked_user_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "unblocked_at" TIMESTAMPTZ(6),
  CONSTRAINT "user_blocks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "user_blocks_not_self" CHECK ("blocker_user_id" <> "blocked_user_id")
);

CREATE UNIQUE INDEX "user_blocks_one_active_direction"
  ON "user_blocks" ("blocker_user_id", "blocked_user_id")
  WHERE "unblocked_at" IS NULL;
CREATE INDEX "user_blocks_blocker_active_idx"
  ON "user_blocks" ("blocker_user_id", "created_at" DESC, "id" DESC)
  WHERE "unblocked_at" IS NULL;
CREATE INDEX "user_blocks_blocked_active_idx"
  ON "user_blocks" ("blocked_user_id")
  WHERE "unblocked_at" IS NULL;

ALTER TABLE "user_blocks"
  ADD CONSTRAINT "user_blocks_blocker_user_id_fkey"
  FOREIGN KEY ("blocker_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_blocks"
  ADD CONSTRAINT "user_blocks_blocked_user_id_fkey"
  FOREIGN KEY ("blocked_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

REVOKE ALL ON TABLE public.user_blocks FROM anon, authenticated;
ALTER TABLE public.user_blocks ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.user_blocks IS
  'Directional product blocks. RLS on, no PostgREST policies. A product response never includes the other person''s row.';

COMMIT;
