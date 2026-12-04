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
    const parsed = decodeCursor(cursor);
    const rows = await this.prisma.$queryRaw<FeedRow[]>`
      WITH visible AS (
        SELECT s.author_id,
               count(*)::int AS story_count,
               max(s.published_at) AS latest_published_at,
               bool_or(s.staff_hidden_at IS NOT NULL) AS has_hidden
        FROM stories s
        JOIN users author ON author.id = s.author_id
        WHERE ${storyVisibleSql(viewerId)}
        GROUP BY s.author_id
      )
      SELECT v.author_id::text AS author_id,
             v.story_count,
             v.latest_published_at,
             v.has_hidden,
             u.display_name,
             p.avatar_url,
             now() AS server_now
      FROM visible v
      JOIN users u ON u.id = v.author_id
      LEFT JOIN profiles p ON p.user_id = u.id
      WHERE (
        ${parsed?.at ?? null}::timestamptz IS NULL
        OR (
          v.author_id <> ${viewerId}::uuid
          AND (v.latest_published_at, v.author_id) < (${parsed?.at ?? null}::timestamptz, ${parsed?.id ?? null}::uuid)
        )
      )
      ORDER BY (v.author_id = ${viewerId}::uuid) DESC, v.latest_published_at DESC, v.author_id DESC
      LIMIT ${limit + 1}
    `;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const more = rows.length > limit && last && last.author_id !== viewerId;
    const serverNow = rows[0]?.server_now
      ?? (await this.prisma.$queryRaw<Array<{ now: Date }>>`SELECT now() AS now`)[0].now;
    return {
      serverNow: serverNow.toISOString(),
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
      })),
      nextCursor: more
        ? encodeCursor(last.latest_published_at.toISOString(), last.author_id)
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
             now() AS server_now
      FROM stories s
      JOIN users author ON author.id = s.author_id
      JOIN media_assets a ON a.id = s.media_asset_id
      WHERE s.author_id = ${authorId}::uuid
        AND ${storyVisibleSql(viewerId)}
      ORDER BY s.published_at ASC, s.id ASC
    `;
    const serverNow = rows[0]?.server_now;
    const clock = serverNow
      ? serverNow
      : (await this.prisma.$queryRaw<Array<{ now: Date }>>`SELECT now() AS now`)[0].now;
    return {
      serverNow: clock.toISOString(),
      items: rows.map((row) => ({
        id: row.id,
        publishedAt: row.published_at.toISOString(),
        expiresAt: row.expires_at.toISOString(),
        width: row.width,
        height: row.height,
        staffHidden: row.author_id === viewerId ? row.staff_hidden_at != null : undefined,
        canDelete: row.author_id === viewerId,
        canReport: row.author_id !== viewerId,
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
    });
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

function encodeCursor(at: string, id: string): string {
  return Buffer.from(JSON.stringify({ at, id }), 'utf8').toString('base64url');
}

function decodeCursor(value: string | undefined): { at: string; id: string } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { at?: string; id?: string };
    if (!parsed.at || !parsed.id || !/^[0-9a-f-]{36}$/i.test(parsed.id)) {
      throw new Error('bad cursor');
    }
    if (Number.isNaN(new Date(parsed.at).getTime())) throw new Error('bad cursor');
    return { at: parsed.at, id: parsed.id };
  } catch {
    throw new BadRequestException({ statusCode: 400, code: 'BAD_CURSOR', message: 'That page is not valid.' });
  }
}

type FeedRow = {
  author_id: string;
  story_count: number;
  latest_published_at: Date;
  has_hidden: boolean;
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
  server_now: Date;
};
