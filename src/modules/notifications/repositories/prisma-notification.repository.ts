import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import {
  notificationListWhere,
  type NotificationCursor,
} from '../notification-page';
import { NotificationType, Prisma } from '@prisma/client';
import {
  CreateNotificationInput,
  NotificationRepository,
  NotificationWithActor,
} from './notification.repository';
import {
  insertNotificationOnce,
  notificationActorInclude as actorInclude,
} from './notification-insert';
import { lockUsersThenPair, pairBlocked } from '../../user-blocks/pair-block';

@Injectable()
export class PrismaNotificationRepository implements NotificationRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(input: CreateNotificationInput): Promise<NotificationWithActor> {
    try {
      return await this.prisma.notification.create({
        data: {
          id: input.id,
          recipientId: input.recipientId,
          actorId: input.actorId ?? null,
          type: input.type,
          title: input.title,
          body: input.body ?? '',
          payload: input.payload ?? {},
          dedupeKey: input.dedupeKey ?? null,
        },
        include: actorInclude,
      });
    } catch (err: unknown) {
      if (
        input.dedupeKey &&
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code: string }).code === 'P2002'
      ) {
        const existing = await this.prisma.notification.findFirst({
          where: {
            recipientId: input.recipientId,
            dedupeKey: input.dedupeKey,
          },
          include: actorInclude,
        });
        if (existing) return existing;
      }
      throw err;
    }
  }

  async createUnlessPairBlocked(
    input: CreateNotificationInput,
    actorId: string,
  ): Promise<NotificationWithActor | null> {
    return this.prisma.$transaction(
      async (tx) => {
        await lockUsersThenPair(tx, actorId, input.recipientId);
        if (await pairBlocked(tx, actorId, input.recipientId)) return null;
        return insertNotificationOnce(tx, input);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: 5_000,
        timeout: 10_000,
      },
    );
  }

  listForUser(
    recipientId: string,
    options: {
      take: number;
      cursor: NotificationCursor | null;
      types: NotificationType[] | null;
    },
  ): Promise<NotificationWithActor[]> {
    return this.prisma.notification.findMany({
      where: notificationListWhere(recipientId, options.cursor, options.types),
      include: actorInclude,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: options.take,
    });
  }

  findOwnedById(
    id: string,
    recipientId: string,
  ): Promise<NotificationWithActor | null> {
    return this.prisma.notification.findFirst({
      where: { id, recipientId },
      include: actorInclude,
    });
  }

  async markRead(
    id: string,
    recipientId: string,
  ): Promise<NotificationWithActor> {
    const result = await this.prisma.notification.updateMany({
      where: { id, recipientId },
      data: { readAt: new Date() },
    });
    if (result.count !== 1) {
      throw new Error('Notification not found');
    }
    const updated = await this.prisma.notification.findFirst({
      where: { id, recipientId },
      include: actorInclude,
    });
    if (!updated) throw new Error('Notification not found');
    return updated;
  }

  async markAllRead(recipientId: string): Promise<number> {
    const result = await this.prisma.notification.updateMany({
      where: { recipientId, readAt: null },
      data: { readAt: new Date() },
    });
    return result.count;
  }

  unreadCount(recipientId: string): Promise<number> {
    return this.prisma.notification.count({
      where: { recipientId, readAt: null },
    });
  }

  async hasWorkChatStarted(
    recipientId: string,
    conversationId: string,
  ): Promise<boolean> {
    const existing = await this.prisma.notification.findFirst({
      where: {
        recipientId,
        AND: [
          {
            payload: {
              path: ['params', 'event'],
              equals: 'work_chat_started',
            },
          },
          {
            payload: {
              path: ['params', 'conversationId'],
              equals: conversationId,
            },
          },
        ],
      },
      select: { id: true },
    });
    return existing != null;
  }
}
