-- Enum values only. PostgreSQL cannot use a new enum value in the same
-- transaction that adds it, so the story tables live in the next migration.

ALTER TYPE "MediaPurpose" ADD VALUE IF NOT EXISTS 'story';
ALTER TYPE "ReportTargetType" ADD VALUE IF NOT EXISTS 'story';
ALTER TYPE "StaffAuditAction" ADD VALUE IF NOT EXISTS 'story_hidden';
ALTER TYPE "StaffAuditAction" ADD VALUE IF NOT EXISTS 'story_restored';
