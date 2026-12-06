-- Story view records for unique viewers and seen/unseen rings.
-- Additive. Views are Nest-owned; revoke PostgREST access.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "story_views" (
  "story_id" UUID NOT NULL,
  "viewer_id" UUID NOT NULL,
  "viewed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT date_trunc('milliseconds', CURRENT_TIMESTAMP),
  CONSTRAINT "story_views_pkey" PRIMARY KEY ("story_id", "viewer_id")
);

CREATE INDEX "story_views_story_order_idx"
  ON "story_views" ("story_id", "viewed_at" DESC, "viewer_id" DESC);
CREATE INDEX "story_views_viewer_idx"
  ON "story_views" ("viewer_id");

ALTER TABLE "story_views"
  ADD CONSTRAINT "story_views_story_id_fkey"
  FOREIGN KEY ("story_id") REFERENCES "stories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "story_views"
  ADD CONSTRAINT "story_views_viewer_id_fkey"
  FOREIGN KEY ("viewer_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMENT ON TABLE "story_views" IS
  'First successful display of a story by a non-author viewer. Idempotent per story/viewer.';

REVOKE ALL ON TABLE public.story_views FROM anon, authenticated;
ALTER TABLE public.story_views ENABLE ROW LEVEL SECURITY;

COMMIT;
