import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, PushDeliveryState, PushEpisodeStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { lockUsersThenPair } from './pair-block';

const TX = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  maxWait: 5000,
  timeout: 10000,
} as const;
const DEFAULT_TAKE = 20;
const BLOCK_CURSOR_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type BlockedAccountItem = {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  deleted: boolean;
  blockedAt: string;
};

export type BlockedAccountPage = {
  items: BlockedAccountItem[];
  nextCursor: string | null;
  hasMore: boolean;
};

type ListedUser = {
  id: string;
  displayName: string;
  deletedAt: Date | null;
  profile: { avatarUrl: string | null } | null;
};

/** Identity allowed on the blocked-accounts list. No suspension and no other block. */
export function blockedAccountIdentity(user: ListedUser): Omit<BlockedAccountItem, 'blockedAt'> {
  const deleted = user.deletedAt != null;
  return {
    userId: user.id,
    displayName: deleted ? 'Deleted user' : user.displayName,
    avatarUrl: deleted ? null : (user.profile?.avatarUrl ?? null),
    deleted,
  };
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ createdAt: createdAt.toISOString(), id }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(raw?: string): { createdAt: Date; id: string } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      createdAt?: string;
      id?: string;
    };
    if (!parsed.createdAt || !parsed.id || !BLOCK_CURSOR_ID.test(parsed.id)) {
      throw new BadRequestException('Invalid cursor');
    }
    const createdAt = new Date(parsed.createdAt);
    if (Number.isNaN(createdAt.getTime())) {
      throw new BadRequestException('Invalid cursor');
    }
    return { createdAt, id: parsed.id };
  } catch (error) {
    if (error instanceof BadRequestException) throw error;
    throw new BadRequestException('Invalid cursor');
  }
}

@Injectable()
export class UserBlocksService {
  constructor(private readonly prisma: PrismaService) {}

  async block(actorId: string, otherUserId: string): Promise<{ blocked: true }> {
    if (actorId === otherUserId) {
      throw new BadRequestException('Cannot block yourself');
    }
    const other = await this.prisma.user.findUnique({
      where: { id: otherUserId },
      select: { id: true, deletedAt: true },
    });
    if (!other || other.deletedAt) {
      throw new NotFoundException('User not found');
    }
    await this.prisma.$transaction(async (tx) => {
      await lockUsersThenPair(tx, actorId, otherUserId);
      const active = await tx.userBlock.findFirst({
        where: {
          blockerUserId: actorId,
          blockedUserId: otherUserId,
          unblockedAt: null,
        },
        select: { id: true },
      });
      if (!active) {
        await tx.userBlock.create({
          data: {
            id: randomUUID(),
            blockerUserId: actorId,
            blockedUserId: otherUserId,
          },
        });
      }
      await this.endSocialPair(tx, actorId, otherUserId);
    }, TX);
    return { blocked: true };
  }

  async unblock(actorId: string, otherUserId: string): Promise<{ blocked: false }> {
    if (actorId === otherUserId) {
      throw new BadRequestException('Cannot unblock yourself');
    }
    await this.prisma.$transaction(async (tx) => {
      await lockUsersThenPair(tx, actorId, otherUserId);
      await tx.userBlock.updateMany({
        where: {
          blockerUserId: actorId,
          blockedUserId: otherUserId,
          unblockedAt: null,
        },
        data: { unblockedAt: new Date() },
      });
    }, TX);
    return { blocked: false };
  }

  async list(actorId: string, cursorRaw?: string, takeRaw?: number): Promise<BlockedAccountPage> {
    const requested = Number.isFinite(takeRaw) ? Math.trunc(takeRaw as number) : DEFAULT_TAKE;
    const take = Math.min(Math.max(requested, 1), 50);
    const cursor = decodeCursor(cursorRaw);
    const rows = await this.prisma.userBlock.findMany({
      where: {
        blockerUserId: actorId,
        unblockedAt: null,
        ...(cursor
          ? {
              OR: [
                { createdAt: { lt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      include: {
        blocked: {
          select: {
            id: true,
            displayName: true,
            deletedAt: true,
            profile: { select: { avatarUrl: true } },
          },
        },
      },
    });
    const page = rows.slice(0, take);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => ({
        ...blockedAccountIdentity(row.blocked),
        blockedAt: row.createdAt.toISOString(),
      })),
      nextCursor: rows.length > take && last ? encodeCursor(last.createdAt, last.id) : null,
      hasMore: rows.length > take,
    };
  }

  /** Either person's active block. No row locks. */
  async isBlocked(userA: string, userB: string): Promise<boolean> {
    if (userA === userB) return false;
    const row = await this.prisma.userBlock.findFirst({
      where: {
        unblockedAt: null,
        OR: [
          { blockerUserId: userA, blockedUserId: userB },
          { blockerUserId: userB, blockedUserId: userA },
        ],
      },
      select: { id: true },
    });
    return row != null;
  }

  /** User ids on either side of an active block. No row locks. */
  async activePeerIds(userId: string): Promise<string[]> {
    const rows = await this.prisma.userBlock.findMany({
      where: {
        unblockedAt: null,
        OR: [{ blockerUserId: userId }, { blockedUserId: userId }],
      },
      select: { blockerUserId: true, blockedUserId: true },
    });
    const ids = new Set<string>();
    for (const row of rows) {
      ids.add(row.blockerUserId === userId ? row.blockedUserId : row.blockerUserId);
    }
    ids.delete(userId);
    return [...ids];
  }

  private async endSocialPair(
    tx: Prisma.TransactionClient,
    actorId: string,
    otherUserId: string,
  ): Promise<void> {
    const [userLowId, userHighId] = [actorId, otherUserId].sort();
    const connection = await tx.connection.findUnique({
      where: { userLowId_userHighId: { userLowId, userHighId } },
      select: { id: true },
    });
    if (connection) {
      await tx.connection.updateMany({
        where: { id: connection.id, endedAt: null },
        data: { endedAt: new Date() },
      });
      const conversation = await tx.conversation.findUnique({
        where: { connectionId: connection.id },
        select: { id: true, type: true },
      });
      if (conversation?.type === 'connection') {
        await this.cancelPendingSocialPushes(tx, conversation.id);
      }
    }
    await tx.connectionRequest.updateMany({
      where: {
        status: 'pending',
        OR: [
          { fromUserId: actorId, toUserId: otherUserId },
          { fromUserId: otherUserId, toUserId: actorId },
        ],
      },
      data: { status: 'cancelled' },
    });
  }

  /**
   * Cancels eligible pending social pushes. A delivery already accepted by
   * Expo is not recalled. The sender does not hold this transaction open
   * across the provider request; a send can still leave after the last check.
   */
  private async cancelPendingSocialPushes(
    tx: Prisma.TransactionClient,
    conversationId: string,
  ): Promise<void> {
    const episodes = await tx.pushEpisode.findMany({
      where: { conversationId, status: PushEpisodeStatus.OPEN },
      select: { id: true },
    });
    if (episodes.length === 0) return;
    const ids = episodes.map((episode) => episode.id);
    await tx.pushDelivery.updateMany({
      where: { episodeId: { in: ids }, state: PushDeliveryState.PENDING },
      data: { state: PushDeliveryState.CANCELLED, lastError: 'pair_blocked' },
    });
    await tx.pushEpisode.updateMany({
      where: { id: { in: ids }, status: PushEpisodeStatus.OPEN },
      data: {
        status: PushEpisodeStatus.CLOSED,
        closedAt: new Date(),
        closeReason: 'pair_blocked',
        openKey: null,
      },
    });
  }
}
