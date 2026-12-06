import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { MediaStatus } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { SupabaseService } from '../../infrastructure/supabase/supabase.service';

const POLL_MS = 5 * 60 * 1000;
const BATCH = 50;

type StorageClient = {
  removeStoredObject(bucket: string, objectKey: string): Promise<'removed' | 'missing' | 'unavailable'>;
};

/**
 * Physical removal is not the access check. Product reads already refuse an
 * expired or author-deleted story. This runner deletes unprotected files.
 */
@Injectable()
export class StoryCleanupRunner implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StoryCleanupRunner.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly supabase: SupabaseService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => {
      void this.runOnce().catch((error: unknown) => {
        this.logger.warn(`Story cleanup failed: ${error instanceof Error ? error.name : 'unknown'}`);
      });
    }, POLL_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce(client: StorageClient = this.supabase): Promise<void> {
    await this.purgeExpiredViews();
    for (let index = 0; index < BATCH; index += 1) {
      const story = await this.reserveStory();
      if (story === 'protected') continue;
      if (!story) break;
      await this.removeStory(story, client);
    }
    for (let index = 0; index < BATCH; index += 1) {
      const asset = await this.reserveAbandoned();
      if (!asset) break;
      await this.removeAbandoned(asset, client);
    }
  }

  /**
   * Drop view rows once a story leaves the live set. Views are not kept for
   * report evidence — image evidence and viewer tracking are separate.
   */
  private async purgeExpiredViews(): Promise<void> {
    for (let batch = 0; batch < 10; batch += 1) {
      const deleted = await this.prisma.$executeRaw`
        DELETE FROM story_views WHERE ctid IN (
          SELECT v.ctid
          FROM story_views v
          JOIN stories s ON s.id = v.story_id
          JOIN users u ON u.id = s.author_id
          WHERE s.expires_at <= now()
             OR s.deleted_at IS NOT NULL
             OR s.media_removal_reserved_at IS NOT NULL
             OR u.deleted_at IS NOT NULL
          LIMIT 5000
        )
      `;
      if (Number(deleted) === 0) break;
    }
  }

  private async reserveStory() {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string; bucket: string; object_key: string }>>`
        SELECT s.id::text AS id, a.bucket, a.object_key
        FROM stories s
        JOIN media_assets a ON a.id = s.media_asset_id
        JOIN users u ON u.id = s.author_id
        WHERE s.media_removed_at IS NULL
          AND (s.cleanup_next_attempt_at IS NULL OR s.cleanup_next_attempt_at <= now())
          AND (
            s.expires_at <= now()
            OR s.deleted_at IS NOT NULL
            OR u.deleted_at IS NOT NULL
          )
        ORDER BY s.expires_at ASC
        FOR UPDATE OF s SKIP LOCKED
        LIMIT 1
      `;
      const candidate = rows[0];
      if (!candidate) return null;
      const protectedRow = await tx.$queryRaw<Array<{ keep: boolean }>>`
        SELECT (
          EXISTS (
            SELECT 1 FROM content_reports r
            WHERE r.target_type = 'story'
              AND r.target_id = ${candidate.id}::uuid
              AND r.status = 'open'
          )
          OR EXISTS (
            SELECT 1 FROM stories s
            WHERE s.id = ${candidate.id}::uuid
              AND s.evidence_retain_until IS NOT NULL
              AND s.evidence_retain_until > now()
          )
        ) AS keep
      `;
      if (protectedRow[0]?.keep) {
        await tx.$executeRaw`
          UPDATE stories
          SET cleanup_next_attempt_at = now() + interval '1 hour', updated_at = now()
          WHERE id = ${candidate.id}::uuid
        `;
        return 'protected' as const;
      }
      await tx.$executeRaw`
        UPDATE media_assets
        SET deleted_at = now(), updated_at = now()
        WHERE id = (SELECT media_asset_id FROM stories WHERE id = ${candidate.id}::uuid)
      `;
      await tx.$executeRaw`
        UPDATE stories
        SET media_removal_reserved_at = now(),
            cleanup_next_attempt_at = now() + interval '10 minutes',
            updated_at = now()
        WHERE id = ${candidate.id}::uuid
          AND media_removal_reserved_at IS NULL
      `;
      return candidate;
    });
  }

  private async removeStory(
    story: { id: string; bucket: string; object_key: string },
    client: StorageClient,
  ) {
    try {
      const result = await client.removeStoredObject(story.bucket, story.object_key);
      if (result === 'unavailable') {
        await this.deferStory(story.id, 'storage_unavailable');
        return;
      }
      await this.prisma.$executeRaw`
        UPDATE stories
        SET media_removed_at = now(), cleanup_last_error = NULL, updated_at = now()
        WHERE id = ${story.id}::uuid
      `;
    } catch (error) {
      await this.deferStory(story.id, error instanceof Error ? error.message : 'cleanup_failed');
    }
  }

  private async deferStory(id: string, message: string) {
    await this.prisma.$executeRaw`
      UPDATE stories
      SET cleanup_attempts = cleanup_attempts + 1,
          cleanup_last_error = ${message.slice(0, 500)},
          cleanup_next_attempt_at = now() + interval '10 minutes',
          updated_at = now()
      WHERE id = ${id}::uuid
    `;
  }

  private async reserveAbandoned() {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string; bucket: string; object_key: string }>>`
        SELECT a.id::text AS id, a.bucket, a.object_key
        FROM media_assets a
        WHERE a.purpose = 'story'
          AND a.created_at < now() - interval '6 hours'
          AND NOT EXISTS (SELECT 1 FROM stories s WHERE s.media_asset_id = a.id)
        ORDER BY a.created_at ASC
        FOR UPDATE OF a SKIP LOCKED
        LIMIT 1
      `;
      const asset = rows[0];
      if (!asset) return null;
      const still = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT a.id::text AS id
        FROM media_assets a
        WHERE a.id = ${asset.id}::uuid
          AND NOT EXISTS (SELECT 1 FROM stories s WHERE s.media_asset_id = a.id)
      `;
      if (!still[0]) return null;
      await tx.mediaAsset.update({
        where: { id: asset.id },
        data: { deletedAt: new Date(), status: MediaStatus.failed },
      });
      return asset;
    });
  }

  private async removeAbandoned(
    asset: { id: string; bucket: string; object_key: string },
    client: StorageClient,
  ) {
    const result = await client.removeStoredObject(asset.bucket, asset.object_key);
    if (result === 'unavailable') return;
    await this.prisma.$transaction(async (tx) => {
      const still = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id::text AS id FROM media_assets
        WHERE id = ${asset.id}::uuid
          AND NOT EXISTS (SELECT 1 FROM stories s WHERE s.media_asset_id = media_assets.id)
        FOR UPDATE
      `;
      if (!still[0]) return;
      await tx.mediaAsset.delete({ where: { id: asset.id } });
    });
  }
}
