-- Additive: a negotiation revision so stale actions are refused even when the
-- status returns to an earlier value. Views, rejection comments, and
-- attachments do not change it.
SET lock_timeout = '5s';

ALTER TABLE "public"."work_requests" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION "public"."work_requests_bump_revision"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW."status" IS DISTINCT FROM OLD."status"
    OR NEW."terms_json" IS DISTINCT FROM OLD."terms_json"
    OR NEW."proposed_terms_json" IS DISTINCT FROM OLD."proposed_terms_json"
    OR NEW."agreed_terms_json" IS DISTINCT FROM OLD."agreed_terms_json"
    OR NEW."proposed_by_user_id" IS DISTINCT FROM OLD."proposed_by_user_id"
    OR NEW."proposal_comment" IS DISTINCT FROM OLD."proposal_comment"
    OR NEW."work_engagement_id" IS DISTINCT FROM OLD."work_engagement_id"
    OR NEW."title" IS DISTINCT FROM OLD."title"
    OR NEW."deleted_at" IS DISTINCT FROM OLD."deleted_at"
  THEN
    NEW."revision" := OLD."revision" + 1;
  ELSE
    NEW."revision" := OLD."revision";
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION "public"."work_requests_bump_revision"() FROM PUBLIC;

CREATE TRIGGER "work_requests_bump_revision"
BEFORE UPDATE ON "public"."work_requests"
FOR EACH ROW EXECUTE FUNCTION "public"."work_requests_bump_revision"();

RESET lock_timeout;
