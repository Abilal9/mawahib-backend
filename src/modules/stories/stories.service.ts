import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { MediaPurpose, MediaStatus, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { assertAssetAttachable } from '../account-deletion/asset-attachment';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { SupabaseService } from '../../infrastructure/supabase/supabase.service';
import { PublishStoryDto } from './dto/story.dto';
import { storyVisibleSql } from './story-access';
import { detectStoryImage, mimeForStoryImage, STORY_MAX_BYTES } from './story-bytes';

const ACTIVE_CAP = 20;

export type StoryBytes = { buffer: Buffer; mimeType: string };

@Injectable()
export class StoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly supabase: SupabaseService,
  ) {}

  async feed(viewerId: string, cursor: string | undefined, limitInput: number) {
    const limit = clampLimit(limitInput);
    const parsed = decodeFeedCursor(cursor);
    const rows = await this.prisma.$queryRaw<FeedRow[]>`
      WITH visible AS (
        SELECT s.author_id,
               count(*)::int AS story_count,
               max(s.published_at) AS latest_published_at,
               bool_or(s.staff_hidden_at IS NOT NULL) AS has_hidden,
               count(v.story_id)::int AS viewed_count,
               max(v.viewed_at) AS completed_at,
               min(s.expires_at) AS earliest_expires_at
        FROM stories s
        JOIN users author ON author.id = s.author_id
        LEFT JOIN story_views v
          ON v.story_id = s.id AND v.viewer_id = ${viewerId}::uuid
        WHERE ${storyVisibleSql(viewerId)}
        GROUP BY s.author_id
      ),
      ranked AS (
        SELECT author_id,
               story_count,
               latest_published_at,
               has_hidden,
               viewed_count,
               CASE
                 WHEN author_id = ${viewerId}::uuid THEN 0
                 WHEN viewed_count < story_count THEN 1
                 ELSE 2
               END AS section,
               CASE
                 WHEN author_id <> ${viewerId}::uuid AND viewed_count >= story_count
                 THEN completed_at
                 ELSE NULL
               END AS completed_at,
               earliest_expires_at
        FROM visible
      )
      SELECT r.author_id::text AS author_id,
             r.story_count,
             r.latest_published_at,
             r.has_hidden,
             r.viewed_count,
             r.section,
             r.completed_at,
             r.earliest_expires_at,
             u.display_name,
             p.avatar_url,
             now() AS server_now
      FROM ranked r
      JOIN users u ON u.id = r.author_id
      LEFT JOIN profiles p ON p.user_id = u.id
      WHERE (
        ${parsed?.at ?? null}::timestamptz IS NULL
        OR (
          ${parsed?.s ?? 1} = 1
          AND (
            (r.section = 1 AND (r.latest_published_at, r.author_id) < (${parsed?.at ?? null}::timestamptz, ${parsed?.id ?? null}::uuid))
            OR r.section = 2
          )
        )
        OR (
          ${parsed?.s ?? 1} = 2
          AND r.section = 2
          AND (r.completed_at, r.author_id) > (${parsed?.at ?? null}::timestamptz, ${parsed?.id ?? null}::uuid)
        )
      )
      ORDER BY r.section ASC,
               CASE WHEN r.section = 1 THEN r.latest_published_at END DESC NULLS LAST,
               CASE WHEN r.section = 1 THEN r.author_id END DESC NULLS LAST,
               CASE WHEN r.section = 2 THEN r.completed_at END ASC NULLS LAST,
               CASE WHEN r.section = 2 THEN r.author_id END ASC NULLS LAST
      LIMIT ${limit + 1}
    `;
    const page = rows.slice(0, limit);
    const lastNonSelf = [...page].reverse().find((row) => row.section !== 0) ?? null;
    const more = rows.length > limit;
    const serverNow = rows[0]?.server_now
      ?? (await this.prisma.$queryRaw<Array<{ now: Date }>>`SELECT now() AS now`)[0].now;
    const nextExpiry = page
      .map((row) => row.earliest_expires_at)
      .filter((value): value is Date => value != null)
      .sort((a, b) => a.getTime() - b.getTime())[0];
    // Cursor keys off the last non-self author so a page that is only the
    // viewer's own card (or ends with it under a tiny limit) can still continue.
    const cursorRow = lastNonSelf ?? (more ? page[page.length - 1] : null);
    return {
      serverNow: serverNow.toISOString(),
      nextExpiryAt: nextExpiry ? nextExpiry.toISOString() : null,
      authors: page.map((row) => ({
        user: {
          id: row.author_id,
          displayName: row.display_name,
          avatarUrl: row.avatar_url,
        },
        isSelf: row.author_id === viewerId,
        storyCount: row.story_count,
        latestPublishedAt: row.latest_published_at.toISOString(),
        hasHidden: row.author_id === viewerId ? row.has_hidden : undefined,
        hasUnviewed:
          row.author_id === viewerId ? undefined : row.viewed_count < row.story_count,
      })),
      nextCursor:
        more && cursorRow && cursorRow.section !== 0
          ? encodeFeedCursor(
              cursorRow.section,
              cursorRow.section === 2
                ? (cursorRow.completed_at ?? cursorRow.latest_published_at).toISOString()
                : cursorRow.latest_published_at.toISOString(),
              cursorRow.author_id,
            )
          : more && !lastNonSelf
            // Self-only page under a tiny limit: continue into every non-self section.
            ? encodeFeedCursor(
                1,
                '9999-12-31T23:59:59.999Z',
                'ffffffff-ffff-ffff-ffff-ffffffffffff',
              )
            : null,
    };
  }

  async listAuthor(viewerId: string, authorId: string) {
    const rows = await this.prisma.$queryRaw<AuthorRow[]>`
      SELECT s.id::text AS id,
             s.published_at,
             s.expires_at,
             s.staff_hidden_at,
             s.author_id::text AS author_id,
             a.width,
             a.height,
             (v.story_id IS NOT NULL) AS viewed_by_me,
             (
               SELECT count(*)::int FROM story_views sv WHERE sv.story_id = s.id
             ) AS view_count,
             author.display_name,
             p.avatar_url,
             now() AS server_now
      FROM stories s
      JOIN users author ON author.id = s.author_id
      JOIN media_assets a ON a.id = s.media_asset_id
      LEFT JOIN profiles p ON p.user_id = author.id
      LEFT JOIN story_views v
        ON v.story_id = s.id AND v.viewer_id = ${viewerId}::uuid
      WHERE s.author_id = ${authorId}::uuid
        AND ${storyVisibleSql(viewerId)}
      ORDER BY s.published_at ASC, s.id ASC
    `;
    const serverNow = rows[0]?.server_now;
    const clock = serverNow
      ? serverNow
      : (await this.prisma.$queryRaw<Array<{ now: Date }>>`SELECT now() AS now`)[0].now;
    const isAuthor = authorId === viewerId;
    const author = rows[0]
      ? {
          id: rows[0].author_id,
          displayName: rows[0].display_name,
          avatarUrl: rows[0].avatar_url,
        }
      : null;
    return {
      serverNow: clock.toISOString(),
      author,
      items: rows.map((row) => ({
        id: row.id,
        publishedAt: row.published_at.toISOString(),
        expiresAt: row.expires_at.toISOString(),
        width: row.width,
        height: row.height,
        staffHidden: isAuthor ? row.staff_hidden_at != null : undefined,
        canDelete: isAuthor,
        canReport: !isAuthor,
        viewedByMe: isAuthor ? undefined : Boolean(row.viewed_by_me),
        viewCount: isAuthor ? row.view_count : undefined,
      })),
    };
  }

  async publish(authorId: string, dto: PublishStoryDto) {
    const existing = await this.prisma.story.findUnique({
      where: { authorId_clientKey: { authorId, clientKey: dto.clientKey } },
      select: { id: true, publishedAt: true, expiresAt: true },
    });
    if (existing) return { replayed: true as const, story: publicStory(existing) };

    const asset = await this.prisma.mediaAsset.findFirst({
      where: { id: dto.mediaAssetId, ownerId: authorId, deletedAt: null },
    });
    if (!asset || asset.purpose !== MediaPurpose.story) {
      throw new NotFoundException('Media asset not found');
    }
    await this.verifyStoryFile(asset.id, asset.bucket, asset.objectKey, asset.mimeType, Number(asset.byteSize));

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${authorId}::uuid FOR UPDATE`;
        const author = await tx.user.findUnique({
          where: { id: authorId },
          select: { deletedAt: true, accountStatus: true },
        });
        if (!author || author.deletedAt || author.accountStatus !== 'ACTIVE') {
          throw new ConflictException({
            statusCode: 409,
            code: 'ACCOUNT_UNAVAILABLE',
            message: 'This account is unavailable.',
          });
        }
        const replay = await tx.story.findUnique({
          where: { authorId_clientKey: { authorId, clientKey: dto.clientKey } },
          select: { id: true, publishedAt: true, expiresAt: true },
        });
        if (replay) return { replayed: true as const, story: publicStory(replay) };
        await assertAssetAttachable(tx, [asset.id], { allowStory: true });
        const live = await tx.$queryRaw<Array<{ count: number }>>`
          SELECT count(*)::int AS count
          FROM stories
          WHERE author_id = ${authorId}::uuid
            AND deleted_at IS NULL
            AND expires_at > now()
        `;
        if ((live[0]?.count ?? 0) >= ACTIVE_CAP) {
          throw new ConflictException({
            statusCode: 409,
            code: 'STORY_LIMIT_REACHED',
            message: 'You can have 20 active stories.',
          });
        }
        const id = randomUUID();
        const inserted = await tx.$queryRaw<Array<{ id: string; published_at: Date; expires_at: Date }>>`
          INSERT INTO stories (
            id, author_id, media_asset_id, client_key, published_at, expires_at, created_at, updated_at
          )
          VALUES (
            ${id}::uuid,
            ${authorId}::uuid,
            ${asset.id}::uuid,
            ${dto.clientKey},
            now(),
            now() + interval '24 hours',
            now(),
            now()
          )
          RETURNING id::text AS id, published_at, expires_at
        `;
        const row = inserted[0];
        return {
          replayed: false as const,
          story: { id: row.id, publishedAt: row.published_at.toISOString(), expiresAt: row.expires_at.toISOString() },
        };
      });
      return created;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const replay = await this.prisma.story.findUnique({
          where: { authorId_clientKey: { authorId, clientKey: dto.clientKey } },
          select: { id: true, publishedAt: true, expiresAt: true },
        });
        if (replay) return { replayed: true as const, story: publicStory(replay) };
        throw new ConflictException({
          statusCode: 409,
          code: 'STORY_MEDIA_IN_USE',
          message: 'This file is already a story.',
        });
      }
      throw error;
    }
  }

  async remove(authorId: string, storyId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ author_id: string; deleted_at: Date | null }>>`
        SELECT author_id::text AS author_id, deleted_at
        FROM stories
        WHERE id = ${storyId}::uuid
        FOR UPDATE
      `;
      const row = locked[0];
      if (!row || row.author_id !== authorId) {
        throw new NotFoundException('Story not found');
      }
      if (row.deleted_at) return;
      await tx.$executeRaw`
        UPDATE stories
        SET deleted_at = now(), updated_at = now()
        WHERE id = ${storyId}::uuid AND deleted_at IS NULL
      `;
      await tx.$executeRaw`
        DELETE FROM story_views WHERE story_id = ${storyId}::uuid
      `;
    });
  }

  /**
   * Records a first view after the client has displayed the image.
   * Author self-views are accepted as 204 with no insert.
   */
  async recordView(viewerId: string, storyId: string): Promise<void> {
    const authorRows = await this.prisma.$queryRaw<Array<{ author_id: string }>>`
      SELECT author_id::text AS author_id FROM stories WHERE id = ${storyId}::uuid
    `;
    const authorId = authorRows[0]?.author_id;
    if (!authorId) throw new NotFoundException('Story not found');
    if (authorId === viewerId) return;

    const outcome = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`
      WITH eligible AS (
        SELECT s.id
        FROM stories s
        JOIN users author ON author.id = s.author_id
        JOIN media_assets a ON a.id = s.media_asset_id
        WHERE s.id = ${storyId}::uuid
          AND s.author_id <> ${viewerId}::uuid
          AND a.deleted_at IS NULL
          AND a.status = 'ready'
          AND ${storyVisibleSql(viewerId)}
        FOR SHARE OF s
      ),
      ins AS (
        INSERT INTO story_views (story_id, viewer_id)
        SELECT id, ${viewerId}::uuid FROM eligible
        ON CONFLICT (story_id, viewer_id) DO NOTHING
      )
      SELECT EXISTS (SELECT 1 FROM eligible) AS ok
    `;
    if (!outcome[0]?.ok) {
      throw new NotFoundException('Story not found');
    }
  }

  async listViewers(
    authorId: string,
    storyId: string,
    cursor: string | undefined,
    limitInput: number,
  ) {
    const limit = clampLimit(limitInput);
    const parsed = decodeViewerCursor(cursor);
    const live = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT s.id::text AS id
      FROM stories s
      JOIN users author ON author.id = s.author_id
      WHERE s.id = ${storyId}::uuid
        AND s.author_id = ${authorId}::uuid
        AND ${storyVisibleSql(authorId)}
    `;
    if (!live[0]) throw new NotFoundException('Story not found');

    const countRows = await this.prisma.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::int AS count
      FROM story_views
      WHERE story_id = ${storyId}::uuid
    `;
    const viewCount = countRows[0]?.count ?? 0;

    const rows = await this.prisma.$queryRaw<ViewerRow[]>`
      SELECT v.viewer_id::text AS viewer_id,
             v.viewed_at,
             u.display_name,
             u.deleted_at,
             p.avatar_url,
             EXISTS (
               SELECT 1 FROM user_blocks b
               WHERE b.unblocked_at IS NULL
                 AND (
                   (b.blocker_user_id = ${authorId}::uuid AND b.blocked_user_id = v.viewer_id)
                   OR (b.blocker_user_id = v.viewer_id AND b.blocked_user_id = ${authorId}::uuid)
                 )
             ) AS blocked
      FROM story_views v
      JOIN users u ON u.id = v.viewer_id
      LEFT JOIN profiles p ON p.user_id = u.id
      WHERE v.story_id = ${storyId}::uuid
        AND (
          ${parsed?.at ?? null}::timestamptz IS NULL
          OR (v.viewed_at, v.viewer_id) < (${parsed?.at ?? null}::timestamptz, ${parsed?.id ?? null}::uuid)
        )
      ORDER BY v.viewed_at DESC, v.viewer_id DESC
      LIMIT ${limit + 1}
    `;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const more = rows.length > limit;
    return {
      viewCount,
      items: page.map((row) => {
        const deleted = row.deleted_at != null;
        return {
          user: {
            id: row.viewer_id,
            displayName: deleted ? 'Deleted user' : row.display_name,
            avatarUrl: deleted ? null : row.avatar_url,
            deleted,
            profileNavigable: !deleted && !row.blocked,
          },
        };
      }),
      nextCursor: more && last
        ? encodeViewerCursor(last.viewed_at.toISOString(), last.viewer_id)
        : null,
      hasMore: more,
    };
  }

  async readMedia(viewerId: string, storyId: string): Promise<StoryBytes> {
    const rows = await this.prisma.$queryRaw<Array<{ bucket: string; object_key: string; mime_type: string }>>`
      SELECT a.bucket, a.object_key, a.mime_type
      FROM stories s
      JOIN users author ON author.id = s.author_id
      JOIN media_assets a ON a.id = s.media_asset_id
      WHERE s.id = ${storyId}::uuid
        AND a.deleted_at IS NULL
        AND a.status = 'ready'
        AND ${storyVisibleSql(viewerId)}
    `;
    const row = rows[0];
    if (!row || row.bucket !== 'stories') throw new NotFoundException('Story not found');
    let bytes: Buffer | null;
    try {
      bytes = await this.supabase.downloadObject('stories', row.object_key);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException('Could not read the stored object');
    }
    if (!bytes) throw new NotFoundException('Story not found');
    return { buffer: bytes, mimeType: row.mime_type };
  }

  private async verifyStoryFile(
    assetId: string,
    bucket: string,
    objectKey: string,
    declaredMime: string,
    declaredSize: number,
  ) {
    if (bucket !== 'stories') {
      await this.prisma.mediaAsset.update({ where: { id: assetId }, data: { status: MediaStatus.failed } });
      invalid();
    }
    let bytes: Buffer | null;
    try {
      bytes = await this.supabase.downloadObject('stories', objectKey);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException('Could not read the stored object');
    }
    if (!bytes) {
      await this.prisma.mediaAsset.update({ where: { id: assetId }, data: { status: MediaStatus.failed } });
      invalid();
    }
    const kind = detectStoryImage(bytes);
    if (!kind || bytes.length !== declaredSize || bytes.length > STORY_MAX_BYTES || mimeForStoryImage(kind) !== declaredMime.trim().toLowerCase()) {
      await this.prisma.mediaAsset.update({ where: { id: assetId }, data: { status: MediaStatus.failed } });
      invalid();
    }
    await this.prisma.mediaAsset.update({
      where: { id: assetId },
      data: { status: MediaStatus.ready },
    });
  }
}

function publicStory(row: { id: string; publishedAt: Date; expiresAt: Date }) {
  return {
    id: row.id,
    publishedAt: row.publishedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

function invalid(): never {
  throw new UnprocessableEntityException({
    statusCode: 422,
    code: 'STORY_MEDIA_INVALID',
    message: 'This photo cannot be published as a story.',
  });
}

function clampLimit(value: number): number {
  if (!Number.isFinite(value)) return 20;
  return Math.min(50, Math.max(1, Math.trunc(value)));
}

function encodeFeedCursor(section: number, at: string, id: string): string {
  return Buffer.from(JSON.stringify({ s: section, at, id }), 'utf8').toString('base64url');
}

function decodeFeedCursor(
  value: string | undefined,
): { s: number; at: string; id: string } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as {
      s?: number;
      at?: string;
      id?: string;
    };
    if (!parsed.at || !parsed.id || !/^[0-9a-f-]{36}$/i.test(parsed.id)) {
      throw new Error('bad cursor');
    }
    if (Number.isNaN(new Date(parsed.at).getTime())) throw new Error('bad cursor');
    const section = parsed.s === 2 ? 2 : 1;
    return { s: section, at: parsed.at, id: parsed.id };
  } catch {
    throw new BadRequestException({
      statusCode: 400,
      code: 'BAD_CURSOR',
      message: 'That page is not valid.',
    });
  }
}

function encodeViewerCursor(at: string, id: string): string {
  return Buffer.from(JSON.stringify({ at, id }), 'utf8').toString('base64url');
}

function decodeViewerCursor(
  value: string | undefined,
): { at: string; id: string } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as {
      at?: string;
      id?: string;
    };
    if (!parsed.at || !parsed.id || !/^[0-9a-f-]{36}$/i.test(parsed.id)) {
      throw new Error('bad cursor');
    }
    if (Number.isNaN(new Date(parsed.at).getTime())) throw new Error('bad cursor');
    return { at: parsed.at, id: parsed.id };
  } catch {
    throw new BadRequestException({
      statusCode: 400,
      code: 'BAD_CURSOR',
      message: 'That page is not valid.',
    });
  }
}

type FeedRow = {
  author_id: string;
  story_count: number;
  latest_published_at: Date;
  has_hidden: boolean;
  viewed_count: number;
  section: number;
  completed_at: Date | null;
  earliest_expires_at: Date;
  display_name: string;
  avatar_url: string | null;
  server_now: Date;
};

type AuthorRow = {
  id: string;
  published_at: Date;
  expires_at: Date;
  staff_hidden_at: Date | null;
  author_id: string;
  width: number | null;
  height: number | null;
  viewed_by_me: boolean;
  view_count: number;
  display_name: string;
  avatar_url: string | null;
  server_now: Date;
};

type ViewerRow = {
  viewer_id: string;
  viewed_at: Date;
  display_name: string;
  deleted_at: Date | null;
  avatar_url: string | null;
  blocked: boolean;
};
