-- Photo stories. Additive. Does not insert rows.
-- Partial indexes stay SQL-only so Prisma does not generate a stray migration.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "stories" (
  "id" UUID NOT NULL,
  "author_id" UUID NOT NULL,
  "media_asset_id" UUID NOT NULL,
  "client_key" VARCHAR(128) NOT NULL,
  "published_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "deleted_at" TIMESTAMPTZ(6),
  "staff_hidden_at" TIMESTAMPTZ(6),
  "moderation_version" INTEGER NOT NULL DEFAULT 0,
  "evidence_retain_until" TIMESTAMPTZ(6),
  "media_removal_reserved_at" TIMESTAMPTZ(6),
  "media_removed_at" TIMESTAMPTZ(6),
  "cleanup_attempts" INTEGER NOT NULL DEFAULT 0,
  "cleanup_next_attempt_at" TIMESTAMPTZ(6),
  "cleanup_last_error" VARCHAR(500),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "stories_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "stories_media_asset_id_key" UNIQUE ("media_asset_id"),
  CONSTRAINT "stories_author_client_key_key" UNIQUE ("author_id", "client_key"),
  CONSTRAINT "stories_expiry_24h" CHECK ("expires_at" = "published_at" + interval '24 hours'),
  CONSTRAINT "stories_client_key_len" CHECK (char_length("client_key") BETWEEN 8 AND 128),
  CONSTRAINT "stories_removed_after_reserved" CHECK ("media_removed_at" IS NULL OR "media_removal_reserved_at" IS NOT NULL),
  CONSTRAINT "stories_version_nonneg" CHECK ("moderation_version" >= 0)
);

CREATE INDEX "stories_author_live_idx"
  ON "stories" ("author_id", "published_at" DESC, "id" DESC)
  WHERE "deleted_at" IS NULL;
CREATE INDEX "stories_cleanup_pending_idx"
  ON "stories" ("expires_at")
  WHERE "media_removed_at" IS NULL;
CREATE INDEX "stories_deleted_cleanup_idx"
  ON "stories" ("deleted_at")
  WHERE "media_removed_at" IS NULL AND "deleted_at" IS NOT NULL;
CREATE INDEX "content_reports_story_open_idx"
  ON "content_reports" ("target_id")
  WHERE "target_type" = 'story' AND "status" = 'open';
CREATE INDEX "media_assets_story_unattached_idx"
  ON "media_assets" ("created_at")
  WHERE "purpose" = 'story';

ALTER TABLE "stories"
  ADD CONSTRAINT "stories_author_id_fkey"
  FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stories"
  ADD CONSTRAINT "stories_media_asset_id_fkey"
  FOREIGN KEY ("media_asset_id") REFERENCES "media_assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "staff_audit_events" ADD COLUMN "target_story_id" UUID;
CREATE INDEX "staff_audit_events_target_story_id_created_at_idx"
  ON "staff_audit_events" ("target_story_id", "created_at" DESC);

REVOKE ALL ON TABLE public.stories FROM anon, authenticated;
ALTER TABLE public.stories ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.stories IS
  'Photo stories. RLS on, no PostgREST policies. Product bytes are streamed by the API after each request is authorized. Partial indexes: stories_author_live_idx, stories_cleanup_pending_idx, stories_deleted_cleanup_idx, content_reports_story_open_idx, media_assets_story_unattached_idx.';

COMMIT;
