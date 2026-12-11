import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  ConversationType,
  MediaPurpose,
  MessageKind,
  NotificationType,
  WorkEngagementStatus,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { MediaService } from '../media/media.service';
import { NotificationsService } from '../notifications/notifications.service';
import { pushNotificationsEnabled } from '../push/push-policy';
import { CHAT_PUSH_RECORDER, PushService } from '../push/push.service';
import {
  ConversationMediaPageDto,
  ConversationResponseDto,
  ConversationUnreadSummaryDto,
  MessageResponseDto,
  MessagesPageDto,
} from './dto/messaging-response.dto';
import {
  ListConversationMediaQueryDto,
  ListConversationsQueryDto,
  ListMessagesQueryDto,
  SendMessageDto,
} from './dto/messaging.dto';
import { decodeMessageCursor, encodeMessageCursor } from './message-cursor';
import {
  MAX_MESSAGE_ATTACHMENTS,
  MESSAGE_BODY_MAX_LENGTH,
  computeMessageReceiptStatus,
  deliveryWatermarkIsCurrent,
} from './message-receipts';
import {
  MESSAGING_REPOSITORY,
  type ConversationWithRelations,
  type CreateConversationInput,
  type MessageWithAttachments,
  type MessagingRepository,
} from './repositories/messaging.repository';

const WRITABLE_WORK_STATUSES: WorkEngagementStatus[] = [
  WorkEngagementStatus.in_progress,
  WorkEngagementStatus.delivered,
  WorkEngagementStatus.disputed,
];

/**
 * Writable rules:
 * - conversation.archivedAt (legacy conversation-level) still blocks
 * - connection ended → read-only
 * - work engagement completed/cancelled (not in WRITABLE_WORK_STATUSES) → read-only
 * Per-participant archivedAt does NOT block writing by itself (inbox hide only).
 */
export function isConversationWritable(
  conversation: ConversationWithRelations,
): boolean {
  if (conversation.archivedAt) return false;

  if (conversation.type === ConversationType.connection) {
    return conversation.connection?.endedAt == null;
  }

  if (conversation.type === ConversationType.work) {
    const status = conversation.workEngagement?.status;
    if (!status) return false;
    return WRITABLE_WORK_STATUSES.includes(status);
  }

  return false;
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ createdAt: createdAt.toISOString(), id }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: Date; id: string } | null {
  try {
    const raw = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as { createdAt?: string; id?: string };
    if (!raw.createdAt || !raw.id) return null;
    const createdAt = new Date(raw.createdAt);
    if (Number.isNaN(createdAt.getTime())) return null;
    return { createdAt, id: raw.id };
  } catch {
    return null;
  }
}

function fileNameFromObjectKey(objectKey: string): string | null {
  const segment = objectKey.split('/').pop();
  return segment && segment.length > 0 ? segment : null;
}

@Injectable()
export class MessagingService {
  constructor(
    @Inject(MESSAGING_REPOSITORY)
    private readonly messaging: MessagingRepository,
    private readonly notifications: NotificationsService,
    private readonly mediaService: MediaService,
    @Optional()
    @Inject(CHAT_PUSH_RECORDER)
    private readonly chatPush?: PushService,
  ) {}

  async ensureConnectionConversation(
    connectionId: string,
    userA: string,
    userB: string,
  ): Promise<ConversationWithRelations> {
    return this.createConversationOnce(
      {
        id: randomUUID(),
        type: ConversationType.connection,
        connectionId,
        participantUserIds: [userA, userB],
      },
      () => this.messaging.findConversationByConnectionId(connectionId),
    );
  }

  async ensureWorkConversation(
    engagementId: string,
    clientId: string,
    providerId: string,
  ): Promise<ConversationWithRelations> {
    return this.createConversationOnce(
      {
        id: randomUUID(),
        type: ConversationType.work,
        workEngagementId: engagementId,
        participantUserIds: [clientId, providerId],
      },
      () => this.messaging.findConversationByEngagementId(engagementId),
    );
  }

  /**
   * Called when an engagement enters in_progress (payment settled / Phase 5,
   * or DEV-ONLY start-work). Creates the work conversation and a system message.
   * Emits one in-app notification per participant that the work chat is available
   * (not per subsequent message).
   */
  async onEngagementBecameInProgress(
    engagementId: string,
    clientId: string,
    providerId: string,
  ): Promise<ConversationWithRelations> {
    const conversation = await this.ensureWorkStartRecord(
      engagementId,
      clientId,
      providerId,
    );
    await this.notifyWorkChatStarted(conversation, engagementId);
    return (
      (await this.messaging.findConversationById(conversation.id)) ??
      conversation
    );
  }

  /**
   * Work conversation + "Work started" system line (E1/E2). Idempotent.
   * Does not send participant notifications.
   */
  async ensureWorkStartRecord(
    engagementId: string,
    clientId: string,
    providerId: string,
  ): Promise<ConversationWithRelations> {
    const conversation = await this.createConversationOnce(
      {
        id: randomUUID(),
        type: ConversationType.work,
        workEngagementId: engagementId,
        participantUserIds: [clientId, providerId],
      },
      () => this.messaging.findConversationByEngagementId(engagementId),
    );
    await this.ensureWorkStartedSystemLine(conversation, engagementId);
    return (
      (await this.messaging.findConversationById(conversation.id)) ??
      conversation
    );
  }

  /**
   * Participant work_chat_started notices (E3/E4). Idempotent via lookup +
   * dedupe_key.
   */
  async notifyWorkChatStarted(
    conversation: ConversationWithRelations,
    engagementId: string,
  ): Promise<void> {
    const fresh =
      (await this.messaging.findConversationById(conversation.id)) ??
      conversation;
    const jobTitle = fresh.workEngagement?.title ?? null;
    for (const participant of fresh.participants) {
      const already = await this.notifications.hasWorkChatStarted(
        participant.userId,
        fresh.id,
      );
      if (already) continue;
      const peer = fresh.participants.find(
        (p) => p.userId !== participant.userId,
      );
      const peerName = peer?.user?.displayName?.trim() || 'the other party';
      await this.notifications.createNotification({
        recipientId: participant.userId,
        actorId: peer?.userId ?? null,
        type: NotificationType.message_received,
        title: peerName,
        body: 'A work chat has started',
        payload: {
          screen: 'conversation',
          params: {
            conversationId: fresh.id,
            event: 'work_chat_started',
            engagementId,
            ...(jobTitle ? { jobTitle } : {}),
          },
        },
        dedupeKey: `work_chat_started:${fresh.id}`,
      });
    }
  }

  /**
   * One work chat per engagement. A concurrent insert loses the unique
   * workEngagementId race and returns the row that won.
   */
  private async createConversationOnce(
    input: CreateConversationInput,
    reload: () => Promise<ConversationWithRelations | null>,
  ): Promise<ConversationWithRelations> {
    const existing = await reload();
    if (existing) return existing;
    try {
      return await this.messaging.createConversation(input);
    } catch (err) {
      if (!this.isUniqueConflict(err)) throw err;
      const winner = await reload();
      if (!winner) throw err;
      return winner;
    }
  }

  /**
   * Post "Work started" once. A retry after a partial create finishes the
   * missing line. A revision that already announced does not add another line
   * or replace a later inbox preview.
   */
  private async ensureWorkStartedSystemLine(
    conversation: ConversationWithRelations,
    engagementId: string,
  ): Promise<void> {
    const clientMessageId = `work-started:${engagementId}`;
    let announced = await this.messaging.findSystemMessageByEvent(
      conversation.id,
      'engagement_in_progress',
    );
    if (!announced) {
      try {
        announced = await this.messaging.createMessage({
          id: randomUUID(),
          conversationId: conversation.id,
          senderId: null,
          kind: MessageKind.system,
          body: 'Work started',
          clientMessageId,
          systemPayload: {
            event: 'engagement_in_progress',
            engagementId,
            projection: 'payment_completed',
          },
        });
        if (!conversation.lastMessageAt) {
          await this.messaging.updateConversationPreview(
            conversation.id,
            'Work started',
            announced.createdAt,
          );
        }
      } catch (err) {
        if (!this.isUniqueConflict(err)) throw err;
        announced = await this.messaging.findSystemMessageByEvent(
          conversation.id,
          'engagement_in_progress',
        );
        if (!announced) throw err;
      }
    }
  }

  private isUniqueConflict(err: unknown): boolean {
    return (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code: string }).code === 'P2002'
    );
  }

  async onEngagementStatusChanged(
    engagementId: string,
    toStatus: WorkEngagementStatus,
  ): Promise<void> {
    const conversation =
      await this.messaging.findConversationByEngagementId(engagementId);
    if (!conversation) return;

    let body: string | null = null;
    if (toStatus === WorkEngagementStatus.delivered) {
      body = 'Work delivered';
    } else if (toStatus === WorkEngagementStatus.disputed) {
      body = 'Delivery was declined.';
    } else if (toStatus === WorkEngagementStatus.completed) {
      body = 'Work completed';
    }

    if (body) {
      const message = await this.messaging.createMessage({
        id: randomUUID(),
        conversationId: conversation.id,
        senderId: null,
        kind: MessageKind.system,
        body,
        systemPayload: {
          event: 'engagement_status',
          engagementId,
          toStatus,
        },
      });
      await this.messaging.updateConversationPreview(
        conversation.id,
        body,
        message.createdAt,
      );
    }

    // Completed chats stay in inbox (read-only) until the user rates.
    // Per-participant archive happens via EngagementReview → archiveConversationForMe.
  }

  async listMyConversations(
    userId: string,
    query: ListConversationsQueryDto = {},
  ): Promise<ConversationResponseDto[]> {
    const scope = query.scope ?? 'inbox';
    const items = await this.messaging.listConversationsForUser(
      userId,
      query.type,
      scope,
    );

    // One statement for every listed conversation whose delivery watermark
    // is behind lastMessageAt. A steady inbox poll writes nothing.
    const staleDelivery = items
      .filter((item) => {
        if (!item.lastMessageAt) return false;
        const me = item.participants.find((p) => p.userId === userId);
        return !deliveryWatermarkIsCurrent(
          me?.lastDeliveredAt,
          item.lastMessageAt,
        );
      })
      .map((item) => ({
        conversationId: item.id,
        at: item.lastMessageAt as Date,
      }));
    if (staleDelivery.length > 0) {
      await this.messaging.markInboxDelivered(userId, staleDelivery);
    }

    const unread = await this.messaging.unreadConversationIds(
      userId,
      items.map((item) => item.id),
    );
    return items.map((item) =>
      ConversationResponseDto.fromEntity(
        item,
        userId,
        isConversationWritable(item),
        unread.has(item.id),
      ),
    );
  }

  async getConversation(
    userId: string,
    conversationId: string,
  ): Promise<ConversationResponseDto> {
    const conversation = await this.requireParticipant(userId, conversationId);
    const unread = await this.messaging.unreadConversationIds(userId, [
      conversation.id,
    ]);
    return ConversationResponseDto.fromEntity(
      conversation,
      userId,
      isConversationWritable(conversation),
      unread.has(conversation.id),
    );
  }

  async listMessages(
    userId: string,
    conversationId: string,
    query: ListMessagesQueryDto = {},
  ): Promise<MessagesPageDto> {
    await this.requireConversationAccess(userId, conversationId);
    const limit = query.limit ?? 30;
    let sequence: number | undefined;
    if (query.cursor) {
      const decoded = decodeMessageCursor(query.cursor);
      if (!decoded) throw new BadRequestException('Invalid cursor');
      if (decoded.kind === 'sequence') {
        sequence = decoded.sequence;
      } else {
        const resolved = await this.messaging.findMessageSequence(
          conversationId,
          decoded.id,
        );
        if (resolved == null) throw new BadRequestException('Invalid cursor');
        sequence = resolved;
      }
    }

    const items = await this.messaging.listMessages(conversationId, {
      cursor: sequence == null ? undefined : { sequence },
      limit: limit + 1,
    });
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;

    // Thread fetch advances delivery for incoming messages only
    // (existing chat poll — no separate receipt poll).
    const newestIncoming = page
      .filter(
        (m) =>
          m.kind === MessageKind.user &&
          m.senderId != null &&
          m.senderId !== userId,
      )
      .reduce<Date | null>((acc, m) => {
        if (!acc || m.createdAt > acc) return m.createdAt;
        return acc;
      }, null);
    // Markers are read after the page query so a read committed while the
    // page was loading is included. This is not the authorization snapshot.
    const watermarks =
      await this.messaging.findParticipantWatermarks(conversationId);
    const me = watermarks.find((p) => p.userId === userId);
    if (
      newestIncoming &&
      !deliveryWatermarkIsCurrent(me?.lastDeliveredAt, newestIncoming)
    ) {
      await this.messaging.markParticipantDelivered(
        conversationId,
        userId,
        newestIncoming,
      );
    }

    const peer = watermarks.find((p) => p.userId !== userId);
    const mapped = await Promise.all(
      page.map((m) =>
        this.toMessageDto(
          m,
          userId,
          peer?.lastDeliveredAt,
          peer?.lastReadSequence,
        ),
      ),
    );
    return {
      items: mapped,
      nextCursor:
        hasMore && page[page.length - 1]
          ? encodeMessageCursor(page[page.length - 1].sequence)
          : null,
    };
  }

  async listConversationMedia(
    userId: string,
    conversationId: string,
    query: ListConversationMediaQueryDto = {},
  ): Promise<ConversationMediaPageDto> {
    await this.requireParticipant(userId, conversationId);
    const limit = query.limit ?? 40;
    let cursor: { createdAt: Date; id: string } | undefined;
    if (query.cursor) {
      const decoded = decodeCursor(query.cursor);
      if (!decoded) throw new BadRequestException('Invalid cursor');
      cursor = decoded;
    }

    const items = await this.messaging.listConversationImages(conversationId, {
      cursor,
      limit: limit + 1,
    });
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;

    const mapped = await Promise.all(
      page.map(async (a) => {
        const url = await this.mediaService.resolveUrlForAsset(a.mediaAsset);
        return {
          id: a.id,
          mediaAssetId: a.mediaAssetId,
          messageId: a.messageId,
          url,
          mimeType: a.mediaAsset.mimeType,
          createdAt: a.message.createdAt.toISOString(),
        };
      }),
    );

    const last = page[page.length - 1];
    return {
      items: mapped,
      nextCursor:
        hasMore && last ? encodeCursor(last.message.createdAt, last.id) : null,
    };
  }

  async sendMessage(
    userId: string,
    conversationId: string,
    dto: SendMessageDto,
  ): Promise<MessageResponseDto> {
    const conversation = await this.requireParticipant(userId, conversationId);

    if (!isConversationWritable(conversation)) {
      throw new ForbiddenException('Conversation is read-only');
    }

    // Work chat must not be usable before in_progress.
    if (
      conversation.type === ConversationType.work &&
      conversation.workEngagement &&
      !WRITABLE_WORK_STATUSES.includes(conversation.workEngagement.status)
    ) {
      throw new ForbiddenException(
        'Work chat is only available after work has started',
      );
    }

    const body = dto.body?.trim() ?? '';
    const mediaAssetIds = [...new Set(dto.mediaAssetIds ?? [])];
    if (!body && mediaAssetIds.length === 0) {
      throw new BadRequestException('body or mediaAssetIds is required');
    }
    if (body.length > MESSAGE_BODY_MAX_LENGTH) {
      throw new BadRequestException(
        `Message is too long (max ${MESSAGE_BODY_MAX_LENGTH} characters)`,
      );
    }
    if (mediaAssetIds.length > MAX_MESSAGE_ATTACHMENTS) {
      throw new BadRequestException(
        `A message can include at most ${MAX_MESSAGE_ATTACHMENTS} attachments`,
      );
    }

    if (dto.clientMessageId) {
      const existing = await this.messaging.findMessageByClientId(
        conversationId,
        dto.clientMessageId,
      );
      if (existing) {
        if (existing.senderId !== userId) {
          throw new ConflictException(
            'clientMessageId was already used in this conversation',
          );
        }
        await this.repairPushIntent(userId, conversationId, existing);
        await this.repairMessageEffects(userId, conversation, existing);
        return this.toMessageDtoForViewer(existing, userId, conversation);
      }
    }

    if (mediaAssetIds.length > 0) {
      const assets = await this.mediaService.requireReadyOwnedAssets(
        userId,
        mediaAssetIds,
      );
      if (assets.some((a) => a.purpose !== MediaPurpose.message)) {
        throw new BadRequestException(
          'All attachments must be ready media assets with purpose=message',
        );
      }
    }

    const peerId =
      conversation.participants.find((p) => p.userId !== userId)?.userId ??
      null;
    const senderName =
      conversation.participants.find((p) => p.userId === userId)?.user
        ?.displayName ?? 'Someone';
    const preview = body || '[attachment]';
    const effects = {
      preview,
      conversationStarted:
        conversation.type === ConversationType.connection && peerId
          ? {
              recipientId: peerId,
              title: senderName,
              body: 'started a conversation with you',
              payload: {
                screen: 'conversation',
                params: {
                  conversationId,
                  event: 'conversation_started',
                },
              },
            }
          : undefined,
    };

    try {
      // Preview and the first-conversation notice commit with the message so a
      // lost response cannot leave the row saved without them.
      const message = await this.messaging.createMessage(
        {
          id: randomUUID(),
          conversationId,
          senderId: userId,
          kind: MessageKind.user,
          body,
          clientMessageId: dto.clientMessageId ?? null,
          mediaAssetIds,
        },
        pushNotificationsEnabled() ? { id: randomUUID() } : null,
        effects,
      );

      return this.toMessageDtoForViewer(message, userId, conversation);
    } catch (err: unknown) {
      // Idempotent retry race: unique (conversationId, clientMessageId).
      if (
        dto.clientMessageId &&
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code: string }).code === 'P2002'
      ) {
        const existing = await this.messaging.findMessageByClientId(
          conversationId,
          dto.clientMessageId,
        );
        if (existing) {
          if (existing.senderId !== userId) {
            throw new ConflictException(
              'clientMessageId was already used in this conversation',
            );
          }
          await this.repairPushIntent(userId, conversationId, existing);
          await this.repairMessageEffects(userId, conversation, existing);
          return this.toMessageDtoForViewer(existing, userId, conversation);
        }
      }
      throw err;
    }
  }

  private async repairMessageEffects(
    userId: string,
    conversation: {
      id: string;
      type: ConversationType;
      participants: Array<{
        userId: string;
        user?: { displayName?: string | null } | null;
      }>;
    },
    existing: MessageWithAttachments,
  ): Promise<void> {
    // Preview must come from the persisted row. A retry with a different body
    // still returns the original message and must not rewrite its preview.
    const preview =
      existing.body.trim() ||
      (existing.attachments.length > 0 ? '[attachment]' : '');
    const peerId =
      conversation.participants.find((p) => p.userId !== userId)?.userId ??
      null;
    const senderName =
      conversation.participants.find((p) => p.userId === userId)?.user
        ?.displayName ?? 'Someone';
    await this.messaging.repairMessageEffects({
      conversationId: conversation.id,
      conversationType: conversation.type,
      senderId: userId,
      peerId,
      message: existing,
      preview: preview || '[attachment]',
      conversationStarted:
        conversation.type === ConversationType.connection && peerId
          ? {
              recipientId: peerId,
              title: senderName,
              body: 'started a conversation with you',
              payload: {
                screen: 'conversation',
                params: {
                  conversationId: conversation.id,
                  event: 'conversation_started',
                },
              },
            }
          : undefined,
    });
  }

  private async repairPushIntent(
    userId: string,
    conversationId: string,
    existing: { id: string; senderId: string | null; createdAt: Date },
  ): Promise<void> {
    await this.chatPush?.repairOutbox({
      callerId: userId,
      messageId: existing.id,
      conversationId,
      senderId: existing.senderId,
      messageCreatedAt: existing.createdAt,
    });
  }

  async markRead(
    userId: string,
    conversationId: string,
    throughMessageId: string,
  ): Promise<ConversationResponseDto> {
    await this.requireParticipant(userId, conversationId);
    const boundary = await this.messaging.findMessageForRead(
      conversationId,
      throughMessageId,
    );
    if (!boundary) throw new NotFoundException('Message not found');
    await this.messaging.markParticipantRead(
      conversationId,
      userId,
      boundary.id,
    );
    if (typeof boundary.sequence === 'number') {
      await this.chatPush
        ?.closeRead({ userId, conversationId, sequence: boundary.sequence })
        .catch(() => undefined);
    }
    return this.getConversation(userId, conversationId);
  }

  async archiveConversationForMe(
    userId: string,
    conversationId: string,
  ): Promise<ConversationResponseDto> {
    await this.requireParticipant(userId, conversationId);
    await this.messaging.archiveForParticipant(
      conversationId,
      userId,
      new Date(),
    );
    return this.getConversation(userId, conversationId);
  }

  async unarchiveConversationForMe(
    userId: string,
    conversationId: string,
  ): Promise<ConversationResponseDto> {
    await this.requireParticipant(userId, conversationId);
    await this.messaging.unarchiveForParticipant(conversationId, userId);
    return this.getConversation(userId, conversationId);
  }

  async deleteConversationForMe(
    userId: string,
    conversationId: string,
  ): Promise<void> {
    await this.requireParticipant(userId, conversationId);
    await this.messaging.softDeleteForParticipant(
      conversationId,
      userId,
      new Date(),
    );
  }

  /**
   * After a party submits an engagement review, archive the work chat for them.
   * Returns conversationId when a work conversation exists.
   */
  async archiveWorkConversationForReviewer(
    userId: string,
    engagementId: string,
  ): Promise<string | null> {
    const conversation =
      await this.messaging.findConversationByEngagementId(engagementId);
    if (!conversation) return null;
    const isParticipant = conversation.participants.some(
      (p) => p.userId === userId,
    );
    if (!isParticipant) return conversation.id;
    await this.messaging.archiveForParticipant(
      conversation.id,
      userId,
      new Date(),
    );
    return conversation.id;
  }

  async getUnreadSummary(
    userId: string,
  ): Promise<ConversationUnreadSummaryDto> {
    const unreadCount = await this.messaging.countUnreadForUser(userId);
    return { unreadCount };
  }

  private async toMessageDtoForViewer(
    message: MessageWithAttachments,
    viewerId: string,
    conversation: ConversationWithRelations,
  ): Promise<MessageResponseDto> {
    const peer = conversation.participants.find((p) => p.userId !== viewerId);
    return this.toMessageDto(
      message,
      viewerId,
      peer?.lastDeliveredAt,
      peer?.lastReadSequence,
    );
  }

  private async toMessageDto(
    message: MessageWithAttachments,
    viewerId: string,
    peerLastDeliveredAt: Date | null | undefined,
    peerLastReadSequence: number | null | undefined,
  ): Promise<MessageResponseDto> {
    const receiptStatus = computeMessageReceiptStatus({
      kind: message.kind,
      senderId: message.senderId,
      sequence: message.sequence,
      createdAt: message.createdAt,
      viewerId,
      peerLastDeliveredAt,
      peerLastReadSequence,
    });
    const attachmentExtras = await Promise.all(
      message.attachments.map(async (a) => {
        const url = await this.mediaService.resolveUrlForAsset(a.mediaAsset);
        return {
          url,
          byteSize: Number(a.mediaAsset.byteSize),
          fileName: fileNameFromObjectKey(a.mediaAsset.objectKey),
        };
      }),
    );
    return MessageResponseDto.fromEntity(
      message,
      receiptStatus,
      attachmentExtras,
    );
  }

  private async requireConversationAccess(
    userId: string,
    conversationId: string,
  ): Promise<void> {
    const access = await this.messaging.findConversationAccess(
      conversationId,
      userId,
    );
    if (access === 'missing') {
      throw new NotFoundException('Conversation not found');
    }
    if (access === 'forbidden') {
      throw new ForbiddenException('You are not a participant');
    }
  }

  private async requireParticipant(
    userId: string,
    conversationId: string,
  ): Promise<ConversationWithRelations> {
    const conversation =
      await this.messaging.findConversationById(conversationId);
    if (!conversation) throw new NotFoundException('Conversation not found');
    const isParticipant = conversation.participants.some(
      (p) => p.userId === userId,
    );
    if (!isParticipant) {
      throw new ForbiddenException('You are not a participant');
    }
    return conversation;
  }
}
