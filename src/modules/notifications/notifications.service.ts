import { Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { NotificationType, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import {
  MarkAllReadResponseDto,
  NotificationPageDto,
  NotificationResponseDto,
  NotificationUnreadSummaryDto,
} from './dto/notification-response.dto';
import { ListNotificationsQueryDto } from './dto/notification.dto';
import { notificationTypesForCategory } from './notification-category';
import {
  decodeNotificationCursor,
  encodeNotificationCursor,
  notificationPageSize,
} from './notification-page';
import {
  NOTIFICATION_REPOSITORY,
  type NotificationRepository,
} from './repositories/notification.repository';
import { UserBlocksService } from '../user-blocks/user-blocks.service';

export interface CreateNotificationParams {
  recipientId: string;
  actorId?: string | null;
  type: NotificationType;
  title: string;
  body?: string;
  payload?: Prisma.InputJsonValue;
  /** Set for a connection-chat message. Work-chat notices stay deliverable. */
  social?: boolean;
  /** Optional per-recipient uniqueness for idempotent system notices. */
  dedupeKey?: string | null;
}

@Injectable()
export class NotificationsService {
  constructor(
    @Inject(NOTIFICATION_REPOSITORY)
    private readonly notifications: NotificationRepository,
    @Optional() private readonly blocks?: UserBlocksService,
  ) {}

  async createNotification(
    params: CreateNotificationParams,
  ): Promise<NotificationResponseDto> {
    if (await this.suppressSocial(params)) {
      const skipped = new NotificationResponseDto();
      skipped.id = '00000000-0000-0000-0000-000000000000';
      skipped.type = params.type;
      skipped.title = params.title;
      skipped.body = params.body ?? '';
      skipped.payload = params.payload ?? null;
      skipped.readAt = null;
      skipped.createdAt = new Date().toISOString();
      skipped.actor = null;
      return skipped;
    }
    const created = await this.notifications.create({
      id: randomUUID(),
      recipientId: params.recipientId,
      actorId: params.actorId ?? null,
      type: params.type,
      title: params.title,
      body: params.body ?? '',
      payload: params.payload,
      dedupeKey: params.dedupeKey ?? null,
    });
    return NotificationResponseDto.fromEntity(created);
  }

  async listForUser(
    userId: string,
    query: ListNotificationsQueryDto = {},
  ): Promise<NotificationPageDto> {
    const take = notificationPageSize(query.take);
    const cursor = decodeNotificationCursor(query.cursor);
    const types = query.category ? notificationTypesForCategory(query.category) : null;
    const rows = await this.notifications.listForUser(userId, {
      take: take + 1,
      cursor,
      types,
    });
    const page = rows.length > take ? rows.slice(0, take) : rows;
    const last = page[page.length - 1];
    return {
      items: page.map((item) => NotificationResponseDto.fromEntity(item)),
      nextCursor:
        rows.length > take && last
          ? encodeNotificationCursor(last.createdAt, last.id)
          : null,
    };
  }

  async markRead(
    userId: string,
    notificationId: string,
  ): Promise<NotificationResponseDto> {
    const existing = await this.notifications.findOwnedById(
      notificationId,
      userId,
    );
    if (!existing) throw new NotFoundException('Notification not found');
    if (existing.readAt) {
      return NotificationResponseDto.fromEntity(existing);
    }
    const updated = await this.notifications.markRead(notificationId, userId);
    return NotificationResponseDto.fromEntity(updated);
  }

  async markAllRead(userId: string): Promise<MarkAllReadResponseDto> {
    const updatedCount = await this.notifications.markAllRead(userId);
    return { updatedCount };
  }

  async unreadCount(userId: string): Promise<NotificationUnreadSummaryDto> {
    const unreadCount = await this.notifications.unreadCount(userId);
    return { unreadCount };
  }

  private async suppressSocial(params: CreateNotificationParams): Promise<boolean> {
    if (!this.blocks || !params.actorId || params.actorId === params.recipientId) return false;
    const social =
      params.type === NotificationType.connection_request ||
      params.type === NotificationType.connection_accepted ||
      params.type === NotificationType.post_liked ||
      params.type === NotificationType.post_commented ||
      (params.type === NotificationType.message_received && params.social === true);
    if (!social) return false;
    return this.blocks.isBlocked(params.actorId, params.recipientId);
  }

  hasWorkChatStarted(
    recipientId: string,
    conversationId: string,
  ): Promise<boolean> {
    return this.notifications.hasWorkChatStarted(recipientId, conversationId);
  }
}
