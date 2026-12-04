import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma, StaffAuditAction, StaffMembershipStatus, StaffRole } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { SupabaseService } from '../../infrastructure/supabase/supabase.service';
import { SELF_ACTION_FORBIDDEN, STAFF_ACCESS_DENIED } from '../../common/auth/admission.codes';

const CONTENT_MODERATION_CONFLICT = 'CONTENT_MODERATION_CONFLICT';
const CONTENT_DELETED = 'CONTENT_DELETED';
import type { StoryBytes } from './stories.service';

const STORY_ACTIONS = [StaffAuditAction.story_hidden, StaffAuditAction.story_restored] as const;

@Injectable()
export class StoryStaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly supabase: SupabaseService,
  ) {}

  async change(
    actor: { issuer: string; subjectId: string },
    storyId: string,
    body: Record<string, unknown>,
  ) {
    const requestedHidden = parseHidden(body.hidden);
    const expectedVersion = parseVersion(body.expectedVersion);
    const reason = parseReason(body.reason);
    return this.prisma.$transaction(async (tx) => {
      const member = await lockActor(tx, actor.issuer, actor.subjectId);
      if (!member || member.status !== StaffMembershipStatus.active || member.role !== StaffRole.operator) {
        throw new ForbiddenException({
          statusCode: 403,
          code: STAFF_ACCESS_DENIED,
          message: 'Staff access is required.',
        });
      }
      const rows = await tx.$queryRaw<Array<{
        author_id: string;
        deleted_at: Date | null;
        staff_hidden_at: Date | null;
        moderation_version: number;
      }>>`
        SELECT author_id::text AS author_id,
               deleted_at,
               staff_hidden_at,
               moderation_version
        FROM stories
        WHERE id = ${storyId}::uuid
        FOR UPDATE
      `;
      const current = rows[0];
      if (!current) throw new NotFoundException('Content not found.');
      if (member.linkedProductUserId === current.author_id) {
        throw new ForbiddenException({
          statusCode: 403,
          code: SELF_ACTION_FORBIDDEN,
          message: 'An operator cannot moderate their own linked content from this session.',
        });
      }
      const hidden = current.staff_hidden_at !== null;
      if (hidden === requestedHidden) {
        return {
          outcome: 'unchanged' as const,
          hidden,
          hiddenAt: current.staff_hidden_at?.toISOString() ?? null,
          version: current.moderation_version,
        };
      }
      if (current.moderation_version !== expectedVersion) {
        throw new ConflictException({
          statusCode: 409,
          code: CONTENT_MODERATION_CONFLICT,
          message: 'This content changed. Refresh it before trying again.',
        });
      }
      if (requestedHidden && current.deleted_at) {
        throw new ConflictException({
          statusCode: 409,
          code: CONTENT_DELETED,
          message: 'Deleted content cannot be hidden.',
        });
      }
      const hiddenAt = requestedHidden ? new Date() : null;
      const updated = await tx.story.updateMany({
        where: {
          id: storyId,
          moderationVersion: current.moderation_version,
          ...(requestedHidden
            ? { staffHiddenAt: null, deletedAt: null }
            : { staffHiddenAt: { not: null } }),
        },
        data: { staffHiddenAt: hiddenAt, moderationVersion: { increment: 1 } },
      });
      if (updated.count !== 1) {
        throw new ConflictException({
          statusCode: 409,
          code: CONTENT_MODERATION_CONFLICT,
          message: 'This content changed. Refresh it before trying again.',
        });
      }
      await tx.staffAuditEvent.create({
        data: {
          action: requestedHidden ? StaffAuditAction.story_hidden : StaffAuditAction.story_restored,
          targetSubjectId: storyId,
          targetStoryId: storyId,
          actorSubjectId: member.subjectId,
          actorStaffMemberId: member.id,
          unverifiedProcessUser: null,
          reason,
        },
      });
      return {
        outcome: 'changed' as const,
        hidden: requestedHidden,
        hiddenAt: hiddenAt?.toISOString() ?? null,
        version: current.moderation_version + 1,
      };
    });
  }

  async readForReport(storyId: string) {
    const story = await this.prisma.story.findUnique({
      where: { id: storyId },
      select: {
        id: true,
        staffHiddenAt: true,
        moderationVersion: true,
        deletedAt: true,
      },
    });
    if (!story) return null;
    const history = await this.history(story.id, 20, null);
    return {
      kind: 'story' as const,
      targetId: story.id,
      hidden: story.staffHiddenAt !== null,
      hiddenAt: story.staffHiddenAt?.toISOString() ?? null,
      version: story.moderationVersion,
      deleted: story.deletedAt !== null,
      history: history.items,
    };
  }

  async context(storyId: string) {
    const rows = await this.prisma.$queryRaw<Array<{
      id: string;
      author_id: string;
      display_name: string;
      published_at: Date;
      expires_at: Date;
      deleted_at: Date | null;
      staff_hidden_at: Date | null;
      moderation_version: number;
      evidence_retain_until: Date | null;
      media_removal_reserved_at: Date | null;
      media_removed_at: Date | null;
      open_reports: number;
      report_count: number;
      db_now: Date;
    }>>`
      SELECT s.id::text AS id,
             s.author_id::text AS author_id,
             u.display_name,
             s.published_at,
             s.expires_at,
             s.deleted_at,
             s.staff_hidden_at,
             s.moderation_version,
             s.evidence_retain_until,
             s.media_removal_reserved_at,
             s.media_removed_at,
             (SELECT count(*)::int FROM content_reports r
               WHERE r.target_type = 'story' AND r.target_id = s.id AND r.status = 'open') AS open_reports,
             (SELECT count(*)::int FROM content_reports r
               WHERE r.target_type = 'story' AND r.target_id = s.id) AS report_count,
             now() AS db_now
      FROM stories s
      JOIN users u ON u.id = s.author_id
      WHERE s.id = ${storyId}::uuid
    `;
    const row = rows[0];
    if (!row) return { state: 'missing' as const };
    return {
      state: row.deleted_at ? ('deleted' as const) : ('available' as const),
      story: {
        id: row.id,
        authorId: row.author_id,
        authorName: row.display_name,
        publishedAt: row.published_at.toISOString(),
        expiresAt: row.expires_at.toISOString(),
        deleted: row.deleted_at != null,
        hidden: row.staff_hidden_at != null,
        version: row.moderation_version,
        evidence: evidenceState(row, row.db_now),
      },
    };
  }

  async readEvidence(storyId: string): Promise<StoryBytes> {
    const rows = await this.prisma.$queryRaw<Array<{
      bucket: string;
      object_key: string;
      mime_type: string;
      open_reports: number;
      report_count: number;
      retained: boolean;
      reserved: boolean;
      removed: boolean;
    }>>`
      SELECT a.bucket,
             a.object_key,
             a.mime_type,
             (SELECT count(*)::int FROM content_reports r
               WHERE r.target_type = 'story' AND r.target_id = s.id AND r.status = 'open') AS open_reports,
             (SELECT count(*)::int FROM content_reports r
               WHERE r.target_type = 'story' AND r.target_id = s.id) AS report_count,
             (s.evidence_retain_until IS NOT NULL AND s.evidence_retain_until > now()) AS retained,
             s.media_removal_reserved_at IS NOT NULL AS reserved,
             (s.media_removed_at IS NOT NULL OR a.deleted_at IS NOT NULL) AS removed
      FROM stories s
      JOIN media_assets a ON a.id = s.media_asset_id
      WHERE s.id = ${storyId}::uuid
    `;
    const row = rows[0];
    if (!row || row.report_count < 1) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'EVIDENCE_UNAVAILABLE',
        message: 'Evidence is not available.',
      });
    }
    if (row.reserved || row.removed) {
      throw new GoneException({
        statusCode: 410,
        code: 'EVIDENCE_REMOVED',
        message: 'This evidence has been removed.',
      });
    }
    if (row.open_reports < 1 && !row.retained) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'EVIDENCE_UNAVAILABLE',
        message: 'Evidence is not available.',
      });
    }
    let bytes: Buffer | null;
    try {
      bytes = await this.supabase.downloadObject('stories', row.object_key);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException('Could not read the stored object');
    }
    if (!bytes) {
      throw new GoneException({
        statusCode: 410,
        code: 'EVIDENCE_REMOVED',
        message: 'This evidence has been removed.',
      });
    }
    return { buffer: bytes, mimeType: row.mime_type };
  }

  async listAudit(query: Record<string, unknown>) {
    const id = optionalId(query.storyId);
    if (!id) throw new BadRequestException('Choose one story.');
    const limit = Math.min(50, Math.max(1, Math.trunc(Number(query.limit) || 20)));
    return this.history(id, limit, null);
  }

  private async history(id: string, limit: number, cursor: { at: string; id: string } | null) {
    const rows = await this.prisma.staffAuditEvent.findMany({
      where: {
        action: { in: [...STORY_ACTIONS] },
        targetStoryId: id,
        ...(cursor
          ? {
              OR: [
                { createdAt: { lt: new Date(cursor.at) } },
                { createdAt: new Date(cursor.at), id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: {
        id: true,
        action: true,
        reason: true,
        createdAt: true,
        actor: { select: { invitedEmail: true } },
        actorStaffMemberId: true,
      },
    });
    const page = rows.slice(0, limit);
    return {
      items: page.map((row) => ({
        id: row.id,
        action: row.action,
        actorLabel: row.actor?.invitedEmail ?? (row.actorStaffMemberId ? 'Staff operator' : null),
        reason: row.reason,
        createdAt: row.createdAt.toISOString(),
      })),
      nextCursor: null,
    };
  }
}

function evidenceState(row: {
  open_reports: number;
  report_count: number;
  evidence_retain_until: Date | null;
  media_removal_reserved_at: Date | null;
  media_removed_at: Date | null;
}, now: Date) {
  if (row.media_removed_at) {
    return { state: 'removed' as const, retainUntil: row.evidence_retain_until?.toISOString() ?? null };
  }
  if (row.media_removal_reserved_at) {
    return { state: 'removal_pending' as const, retainUntil: row.evidence_retain_until?.toISOString() ?? null };
  }
  const retained = row.evidence_retain_until != null && row.evidence_retain_until.getTime() > now.getTime();
  if (row.report_count > 0 && (row.open_reports > 0 || retained)) {
    return { state: 'available' as const, retainUntil: row.evidence_retain_until?.toISOString() ?? null };
  }
  return { state: 'outside_window' as const, retainUntil: row.evidence_retain_until?.toISOString() ?? null };
}

async function lockActor(tx: Prisma.TransactionClient, issuer: string, subjectId: string) {
  const rows = await tx.$queryRaw<Array<{
    id: string;
    status: StaffMembershipStatus;
    role: StaffRole;
    linked_product_user_id: string | null;
  }>>`
    SELECT id::text AS id,
           status::text AS status,
           role::text AS role,
           linked_product_user_id::text AS linked_product_user_id
    FROM staff_members
    WHERE issuer = ${issuer} AND subject_id = ${subjectId}::uuid
    FOR UPDATE
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    role: row.role,
    subjectId,
    linkedProductUserId: row.linked_product_user_id,
  };
}

function parseHidden(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new BadRequestException('Choose whether to hide or restore this content.');
  return value;
}

function parseVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new BadRequestException('Refresh this content before trying again.');
  }
  return value;
}

function parseReason(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestException('A reason is required.');
  const reason = value.trim();
  if (reason.length < 1 || reason.length > 500) throw new BadRequestException('A reason is required.');
  return reason;
}

function optionalId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) {
    throw new BadRequestException('That content filter is not valid.');
  }
  return value;
}
