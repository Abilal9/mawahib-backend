import { Prisma } from '@prisma/client';

/**
 * Live story the viewer may know about. Uses the database clock.
 * A non-audience row is absent, which is the same result as having no story.
 * Ordinary reads do not lock.
 */
export function storyVisibleSql(viewerId: string, story = 's', author = 'author'): Prisma.Sql {
  const s = Prisma.raw(story);
  const a = Prisma.raw(author);
  return Prisma.sql`
    ${s}.deleted_at IS NULL
    AND ${s}.expires_at > now()
    AND ${s}.media_removal_reserved_at IS NULL
    AND ${a}.deleted_at IS NULL
    AND ${a}.account_status = 'ACTIVE'
    AND (
      ${s}.author_id = ${viewerId}::uuid
      OR (
        ${s}.staff_hidden_at IS NULL
        AND EXISTS (
          SELECT 1 FROM connections c
          WHERE c.ended_at IS NULL
            AND c.user_low_id = LEAST(${viewerId}::uuid, ${s}.author_id)
            AND c.user_high_id = GREATEST(${viewerId}::uuid, ${s}.author_id)
        )
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks b
          WHERE b.unblocked_at IS NULL
            AND (
              (b.blocker_user_id = ${viewerId}::uuid AND b.blocked_user_id = ${s}.author_id)
              OR (b.blocker_user_id = ${s}.author_id AND b.blocked_user_id = ${viewerId}::uuid)
            )
        )
      )
    )
  `;
}
