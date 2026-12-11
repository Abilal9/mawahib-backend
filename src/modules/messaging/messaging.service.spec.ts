import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ConversationType,
  MediaPurpose,
  MediaStatus,
  MessageKind,
  WorkEngagementSource,
  WorkEngagementStatus,
} from '@prisma/client';
import { MediaService } from '../media/media.service';
import { NotificationsService } from '../notifications/notifications.service';
import { MarkReadDto } from './dto/messaging.dto';
import { encodeMessageCursor } from './message-cursor';
import { isConversationWritable, MessagingService } from './messaging.service';
import { MESSAGING_REPOSITORY } from './repositories/messaging.repository';
import type { ConversationWithRelations } from './repositories/messaging.repository';

function baseConversation(
  overrides: Partial<ConversationWithRelations> = {},
): ConversationWithRelations {
  return {
    id: 'c1',
    type: ConversationType.connection,
    connectionId: 'conn-1',
    workEngagementId: null,
    archivedAt: null,
    lastMessageAt: null,
    lastMessagePreview: '',
    lastMessageSequence: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    participants: [
      {
        id: 'p1',
        conversationId: 'c1',
        userId: 'u1',
        lastReadAt: null,
        lastReadSequence: null,
        lastDeliveredAt: null,
        mutedAt: null,
        archivedAt: null,
        deletedAt: null,
        joinedAt: new Date(),
        user: {
          id: 'u1',
          displayName: 'Alice',
          username: 'alice',
          isVerified: false,
          profile: null,
        } as never,
      },
      {
        id: 'p2',
        conversationId: 'c1',
        userId: 'u2',
        lastReadAt: null,
        lastReadSequence: null,
        lastDeliveredAt: null,
        mutedAt: null,
        archivedAt: null,
        deletedAt: null,
        joinedAt: new Date(),
        user: {
          id: 'u2',
          displayName: 'Bob',
          username: 'bob',
          isVerified: false,
          profile: null,
        } as never,
      },
    ],
    connection: {
      id: 'conn-1',
      userLowId: 'u1',
      userHighId: 'u2',
      endedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    workEngagement: null,
    ...overrides,
  };
}

function workConversation(
  status: WorkEngagementStatus,
  overrides: Partial<ConversationWithRelations> = {},
): ConversationWithRelations {
  return baseConversation({
    type: ConversationType.work,
    connectionId: null,
    connection: null,
    workEngagementId: 'eng-1',
    workEngagement: {
      id: 'eng-1',
      listingId: null,
      applicationId: null,
      serviceOfferingId: null,
      clientId: 'u1',
      providerId: 'u2',
      title: 'Logo',
      status,
      source: WorkEngagementSource.direct,
      dueAt: null,
      completedAt:
        status === WorkEngagementStatus.completed
          ? new Date('2026-10-01T00:00:00.000Z')
          : null,
      reviewWindowClosesAt:
        status === WorkEngagementStatus.completed
          ? new Date('2026-10-15T00:00:00.000Z')
          : null,
      staffClosedAt: null,
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      detail: null,
      workRequest: null,
      reviews: [],
    },
    ...overrides,
  });
}

describe('isConversationWritable', () => {
  it('allows active connection chats', () => {
    expect(isConversationWritable(baseConversation())).toBe(true);
  });

  it('rejects ended connections and archived chats', () => {
    expect(
      isConversationWritable(
        baseConversation({
          connection: {
            id: 'conn-1',
            userLowId: 'u1',
            userHighId: 'u2',
            endedAt: new Date(),
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        }),
      ),
    ).toBe(false);
    expect(
      isConversationWritable(baseConversation({ archivedAt: new Date() })),
    ).toBe(false);
  });

  it('allows work chat in in_progress, delivered, or disputed', () => {
    const workBase = workConversation(WorkEngagementStatus.in_progress);

    expect(isConversationWritable(workBase)).toBe(true);
    expect(
      isConversationWritable(workConversation(WorkEngagementStatus.delivered)),
    ).toBe(true);
    expect(
      isConversationWritable(workConversation(WorkEngagementStatus.disputed)),
    ).toBe(true);
    expect(
      isConversationWritable(
        workConversation(WorkEngagementStatus.pending_payment),
      ),
    ).toBe(false);
    expect(
      isConversationWritable(workConversation(WorkEngagementStatus.completed)),
    ).toBe(false);
    expect(
      isConversationWritable(
        workConversation(WorkEngagementStatus.completed, {
          archivedAt: new Date(),
        }),
      ),
    ).toBe(false);
  });

  it('does not use per-participant archive for writability', () => {
    const conv = workConversation(WorkEngagementStatus.in_progress, {
      participants: [
        {
          id: 'p1',
          conversationId: 'c1',
          userId: 'u1',
          lastReadAt: null,
          lastReadSequence: null,
          lastDeliveredAt: null,
          mutedAt: null,
          archivedAt: new Date(),
          deletedAt: null,
          joinedAt: new Date(),
          user: {
            id: 'u1',
            displayName: 'Alice',
            username: 'alice',
            isVerified: false,
            profile: null,
          } as never,
        },
        {
          id: 'p2',
          conversationId: 'c1',
          userId: 'u2',
          lastReadAt: null,
          lastReadSequence: null,
          lastDeliveredAt: null,
          mutedAt: null,
          archivedAt: null,
          deletedAt: null,
          joinedAt: new Date(),
          user: {
            id: 'u2',
            displayName: 'Bob',
            username: 'bob',
            isVerified: false,
            profile: null,
          } as never,
        },
      ],
    });
    expect(isConversationWritable(conv)).toBe(true);
  });
});

describe('MessagingService', () => {
  let service: MessagingService;
  const messaging = {
    findConversationById: jest.fn(),
    findMessageByClientId: jest.fn(),
    findSystemMessageByEvent: jest.fn(),
    createMessage: jest.fn(),
    updateConversationPreview: jest.fn(),
    repairMessageEffects: jest.fn(),
    findConversationByConnectionId: jest.fn(),
    findConversationByEngagementId: jest.fn(),
    createConversation: jest.fn(),
    listConversationsForUser: jest.fn(),
    findParticipant: jest.fn(),
    listMessages: jest.fn(),
    listConversationImages: jest.fn(),
    countUserMessages: jest.fn(),
    markParticipantRead: jest.fn(),
    markParticipantDelivered: jest.fn(),
    markInboxDelivered: jest.fn(),
    findParticipantWatermarks: jest.fn(),
    findConversationAccess: jest.fn(),
    archiveConversation: jest.fn(),
    archiveForParticipant: jest.fn(),
    unarchiveForParticipant: jest.fn(),
    softDeleteForParticipant: jest.fn(),
    countUnreadForUser: jest.fn(),
    findMessageForRead: jest.fn(),
    findMessageSequence: jest.fn(),
    unreadConversationIds: jest.fn(),
    findWorkEngagementById: jest.fn(),
    findConnectionById: jest.fn(),
  };
  const notifications = {
    createNotification: jest.fn(),
    hasWorkChatStarted: jest.fn(),
  };
  const mediaService = {
    requireReadyOwnedAssets: jest.fn(),
    getSignedUrlForAsset: jest.fn().mockResolvedValue(null),
    resolveUrlForAsset: jest.fn().mockResolvedValue(null),
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    messaging.findParticipantWatermarks.mockImplementation(async () => {
      const impl = messaging.findConversationById.getMockImplementation();
      const conv = impl ? await impl() : null;
      return (conv?.participants ?? []).map(
        (participant: {
          userId: string;
          lastDeliveredAt: Date | null;
          lastReadSequence: number | null;
        }) => ({
          userId: participant.userId,
          lastDeliveredAt: participant.lastDeliveredAt,
          lastReadSequence: participant.lastReadSequence,
        }),
      );
    });
    messaging.findConversationAccess.mockImplementation(
      async (_conversationId: string, userId: string) => {
        const impl = messaging.findConversationById.getMockImplementation();
        const conv = impl ? await impl() : null;
        if (!conv) return 'missing';
        return conv.participants?.some(
          (participant: { userId: string }) => participant.userId === userId,
        )
          ? 'ok'
          : 'forbidden';
      },
    );
    messaging.unreadConversationIds.mockResolvedValue(new Set());
    mediaService.getSignedUrlForAsset.mockResolvedValue(null);
    mediaService.resolveUrlForAsset.mockResolvedValue(null);
    messaging.findSystemMessageByEvent.mockResolvedValue(null);
    notifications.hasWorkChatStarted.mockResolvedValue(false);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessagingService,
        { provide: MESSAGING_REPOSITORY, useValue: messaging },
        { provide: NotificationsService, useValue: notifications },
        { provide: MediaService, useValue: mediaService },
      ],
    }).compile();
    service = module.get(MessagingService);
  });

  describe('onEngagementBecameInProgress', () => {
    it('creates work chat and notifies both participants once', async () => {
      messaging.findConversationByEngagementId.mockResolvedValue(null);
      const createdConv = workConversation(WorkEngagementStatus.in_progress);
      messaging.createConversation.mockResolvedValue(createdConv);
      messaging.createMessage.mockResolvedValue({
        id: 'sys-start',
        createdAt: new Date(),
      });
      messaging.findConversationById.mockResolvedValue(createdConv);

      await service.onEngagementBecameInProgress('eng-1', 'u1', 'u2');

      expect(messaging.createConversation).toHaveBeenCalled();
      expect(notifications.createNotification).toHaveBeenCalledTimes(2);
      expect(notifications.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          recipientId: 'u1',
          body: 'A work chat has started',
          dedupeKey: expect.stringMatching(/^work_chat_started:/),
        }),
      );
      expect(notifications.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          recipientId: 'u2',
          body: 'A work chat has started',
          dedupeKey: expect.stringMatching(/^work_chat_started:/),
        }),
      );
      const calls = notifications.createNotification.mock.calls as Array<
        [
          {
            payload: { params: { event: string; jobTitle?: string } };
          },
        ]
      >;
      expect(calls[0]).toBeDefined();
      const payload = calls[0][0].payload;
      expect(payload.params.event).toBe('work_chat_started');
      expect(payload.params.jobTitle).toBe('Logo');
    });

    it('does not re-notify when work conversation already exists', async () => {
      messaging.findConversationByEngagementId.mockResolvedValue(
        workConversation(WorkEngagementStatus.in_progress),
      );
      messaging.findSystemMessageByEvent.mockResolvedValue({
        id: 'sys-old',
        createdAt: new Date(),
      });
      notifications.hasWorkChatStarted.mockResolvedValue(true);
      messaging.findConversationById.mockResolvedValue(
        workConversation(WorkEngagementStatus.in_progress),
      );

      await service.onEngagementBecameInProgress('eng-1', 'u1', 'u2');

      expect(messaging.createConversation).not.toHaveBeenCalled();
      expect(messaging.createMessage).not.toHaveBeenCalled();
      expect(messaging.updateConversationPreview).not.toHaveBeenCalled();
      expect(notifications.createNotification).not.toHaveBeenCalled();
    });

    it('finishes the start message when the conversation row already exists', async () => {
      const existing = workConversation(WorkEngagementStatus.in_progress);
      messaging.findConversationByEngagementId.mockResolvedValue(existing);
      messaging.findSystemMessageByEvent.mockResolvedValue(null);
      messaging.createMessage.mockResolvedValue({
        id: 'sys-start',
        createdAt: new Date('2026-10-28T12:00:00Z'),
      });
      messaging.findConversationById.mockResolvedValue(existing);

      await service.onEngagementBecameInProgress('eng-1', 'u1', 'u2');

      expect(messaging.createConversation).not.toHaveBeenCalled();
      expect(messaging.createMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          body: 'Work started',
          clientMessageId: 'work-started:eng-1',
          kind: MessageKind.system,
        }),
      );
      expect(messaging.updateConversationPreview).toHaveBeenCalledWith(
        'c1',
        'Work started',
        new Date('2026-10-28T12:00:00Z'),
      );
      expect(notifications.createNotification).toHaveBeenCalledTimes(2);
    });

    it('does not replace a later preview when repairing a missing start line', async () => {
      const existing = workConversation(WorkEngagementStatus.in_progress, {
        lastMessageAt: new Date('2026-10-28T12:00:00Z'),
        lastMessagePreview: 'Already chatting',
      });
      messaging.findConversationByEngagementId.mockResolvedValue(existing);
      messaging.createMessage.mockResolvedValue({
        id: 'sys-start',
        createdAt: new Date(),
      });
      messaging.findConversationById.mockResolvedValue(existing);

      await service.onEngagementBecameInProgress('eng-1', 'u1', 'u2');

      expect(messaging.createMessage).toHaveBeenCalled();
      expect(messaging.updateConversationPreview).not.toHaveBeenCalled();
    });

    it('returns the winning work chat when creation races', async () => {
      const winner = workConversation(WorkEngagementStatus.in_progress);
      messaging.findConversationByEngagementId
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(winner);
      messaging.createConversation.mockRejectedValue({ code: 'P2002' });
      messaging.findSystemMessageByEvent.mockResolvedValue({
        id: 'sys-old',
        createdAt: new Date(),
      });
      notifications.hasWorkChatStarted.mockResolvedValue(true);
      messaging.findConversationById.mockResolvedValue(winner);

      const result = await service.onEngagementBecameInProgress(
        'eng-1',
        'u1',
        'u2',
      );

      expect(result.id).toBe(winner.id);
      expect(messaging.createMessage).not.toHaveBeenCalled();
      expect(notifications.createNotification).not.toHaveBeenCalled();
    });
  });

  describe('onEngagementStatusChanged', () => {
    it('posts system message on completed but does not conversation-archive', async () => {
      messaging.findConversationByEngagementId.mockResolvedValue(
        workConversation(WorkEngagementStatus.delivered),
      );
      messaging.createMessage.mockResolvedValue({
        id: 'sys-1',
        createdAt: new Date(),
      });

      await service.onEngagementStatusChanged(
        'eng-1',
        WorkEngagementStatus.completed,
      );

      expect(messaging.createMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: MessageKind.system,
          body: 'Work completed',
        }),
      );
      expect(messaging.archiveConversation).not.toHaveBeenCalled();
      expect(messaging.archiveForParticipant).not.toHaveBeenCalled();
    });

    it('posts system message on delivered without archive', async () => {
      messaging.findConversationByEngagementId.mockResolvedValue(
        workConversation(WorkEngagementStatus.in_progress),
      );
      messaging.createMessage.mockResolvedValue({
        id: 'sys-2',
        createdAt: new Date(),
      });

      await service.onEngagementStatusChanged(
        'eng-1',
        WorkEngagementStatus.delivered,
      );

      expect(messaging.createMessage).toHaveBeenCalledWith(
        expect.objectContaining({ body: 'Work delivered' }),
      );
      expect(messaging.archiveConversation).not.toHaveBeenCalled();
    });

    it('posts system message on disputed without archive', async () => {
      messaging.findConversationByEngagementId.mockResolvedValue(
        workConversation(WorkEngagementStatus.delivered),
      );
      messaging.createMessage.mockResolvedValue({
        id: 'sys-3',
        createdAt: new Date(),
      });

      await service.onEngagementStatusChanged(
        'eng-1',
        WorkEngagementStatus.disputed,
      );

      expect(messaging.createMessage).toHaveBeenCalledWith(
        expect.objectContaining({ body: 'Delivery was declined.' }),
      );
      expect(messaging.archiveConversation).not.toHaveBeenCalled();
    });
  });

  describe('list / archive / soft-delete', () => {
    it('passes scope to listConversationsForUser', async () => {
      messaging.listConversationsForUser.mockResolvedValue([]);
      await service.listMyConversations('u1', { scope: 'archived' });
      expect(messaging.listConversationsForUser).toHaveBeenCalledWith(
        'u1',
        undefined,
        'archived',
      );
      expect(messaging.markInboxDelivered).not.toHaveBeenCalled();
    });

    it('advances inbox delivery once, only for conversations behind the latest message', async () => {
      const covered = baseConversation({
        id: 'c-covered',
        lastMessageAt: new Date('2026-08-17T12:00:00.000Z'),
      });
      covered.participants[0].lastDeliveredAt = new Date(
        '2026-08-17T12:00:00.000Z',
      );
      const stale = baseConversation({
        id: 'c-stale',
        lastMessageAt: new Date('2026-08-17T12:05:00.000Z'),
      });
      stale.participants[0].lastDeliveredAt = new Date(
        '2026-08-17T12:00:00.000Z',
      );
      messaging.listConversationsForUser.mockResolvedValue([covered, stale]);

      await service.listMyConversations('u1');

      expect(messaging.markInboxDelivered).toHaveBeenCalledTimes(1);
      expect(messaging.markInboxDelivered).toHaveBeenCalledWith('u1', [
        {
          conversationId: 'c-stale',
          at: new Date('2026-08-17T12:05:00.000Z'),
        },
      ]);
      expect(messaging.markParticipantDelivered).not.toHaveBeenCalled();
    });

    it('archives for the viewer only', async () => {
      const conv = baseConversation();
      messaging.findConversationById.mockResolvedValue(conv);
      await service.archiveConversationForMe('u1', 'c1');
      expect(messaging.archiveForParticipant).toHaveBeenCalledWith(
        'c1',
        'u1',
        expect.any(Date),
      );
    });

    it('unarchives for the viewer', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      await service.unarchiveConversationForMe('u1', 'c1');
      expect(messaging.unarchiveForParticipant).toHaveBeenCalledWith(
        'c1',
        'u1',
      );
    });

    it('soft-deletes for the viewer', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      await service.deleteConversationForMe('u1', 'c1');
      expect(messaging.softDeleteForParticipant).toHaveBeenCalledWith(
        'c1',
        'u1',
        expect.any(Date),
      );
    });
  });

  describe('sendMessage', () => {
    it('rejects non-participants', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      await expect(
        service.sendMessage('stranger', 'c1', { body: 'hi' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects read-only conversations', async () => {
      messaging.findConversationById.mockResolvedValue(
        baseConversation({ archivedAt: new Date() }),
      );
      await expect(
        service.sendMessage('u1', 'c1', { body: 'hi' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('notifies peer only on the first connection message (no body leak)', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      const created = {
        id: 'm1',
        conversationId: 'c1',
        senderId: 'u1',
        kind: MessageKind.user,
        body: 'hello',
        clientMessageId: null,
        systemPayload: null,
        createdAt: new Date(),
        attachments: [],
        sender: {
          id: 'u1',
          displayName: 'Alice',
          username: 'alice',
          isVerified: false,
          profile: null,
        },
      };
      messaging.createMessage.mockResolvedValue(created);

      const result = await service.sendMessage('u1', 'c1', { body: 'hello' });
      expect(result.body).toBe('hello');
      expect(result.receiptStatus).toBe('sent');
      expect(messaging.createMessage).toHaveBeenCalledWith(
        expect.objectContaining({ body: 'hello', senderId: 'u1' }),
        null,
        expect.objectContaining({
          preview: 'hello',
          conversationStarted: expect.objectContaining({
            recipientId: 'u2',
            title: 'Alice',
            body: 'started a conversation with you',
            payload: expect.objectContaining({
              params: expect.objectContaining({
                event: 'conversation_started',
              }),
            }),
          }),
        }),
      );
      expect(notifications.createNotification).not.toHaveBeenCalled();
      expect(messaging.updateConversationPreview).not.toHaveBeenCalled();
    });

    it('does not create in-app notifications for subsequent messages', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      messaging.createMessage.mockResolvedValue({
        id: 'm2',
        conversationId: 'c1',
        senderId: 'u1',
        kind: MessageKind.user,
        body: 'follow up',
        clientMessageId: null,
        systemPayload: null,
        createdAt: new Date(),
        attachments: [],
        sender: {
          id: 'u1',
          displayName: 'Alice',
          username: 'alice',
          isVerified: false,
          profile: null,
        },
      });
      await service.sendMessage('u1', 'c1', { body: 'follow up' });
      expect(notifications.createNotification).not.toHaveBeenCalled();
      expect(messaging.createMessage).toHaveBeenCalledWith(
        expect.anything(),
        null,
        expect.objectContaining({ preview: 'follow up' }),
      );
    });

    it('does not create message notifications for work chat messages', async () => {
      messaging.findConversationById.mockResolvedValue(
        workConversation(WorkEngagementStatus.in_progress),
      );
      messaging.createMessage.mockResolvedValue({
        id: 'm3',
        conversationId: 'c1',
        senderId: 'u1',
        kind: MessageKind.user,
        body: 'hello work',
        clientMessageId: null,
        systemPayload: null,
        createdAt: new Date(),
        attachments: [],
        sender: {
          id: 'u1',
          displayName: 'Alice',
          username: 'alice',
          isVerified: false,
          profile: null,
        },
      });

      await service.sendMessage('u1', 'c1', { body: 'hello work' });
      expect(notifications.createNotification).not.toHaveBeenCalled();
      expect(messaging.createMessage).toHaveBeenCalledWith(
        expect.anything(),
        null,
        expect.objectContaining({
          preview: 'hello work',
          conversationStarted: undefined,
        }),
      );
    });

    it('rejects oversized message bodies', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      const body = 'x'.repeat(1001);
      await expect(service.sendMessage('u1', 'c1', { body })).rejects.toThrow(
        /too long/,
      );
      expect(messaging.createMessage).not.toHaveBeenCalled();
    });

    it('returns delivered receipt when peer delivery watermark covers message', async () => {
      const createdAt = new Date('2026-08-17T12:00:00.000Z');
      messaging.findConversationById.mockResolvedValue(
        baseConversation({
          participants: [
            {
              id: 'p1',
              conversationId: 'c1',
              userId: 'u1',
              lastReadAt: null,
              lastReadSequence: null,
              lastDeliveredAt: null,
              mutedAt: null,
              archivedAt: null,
              deletedAt: null,
              joinedAt: new Date(),
              user: {
                id: 'u1',
                displayName: 'Alice',
                username: 'alice',
                isVerified: false,
                profile: null,
              } as never,
            },
            {
              id: 'p2',
              conversationId: 'c1',
              userId: 'u2',
              lastReadAt: null,
              lastReadSequence: null,
              lastDeliveredAt: new Date('2026-08-17T12:01:00.000Z'),
              mutedAt: null,
              archivedAt: null,
              deletedAt: null,
              joinedAt: new Date(),
              user: {
                id: 'u2',
                displayName: 'Bob',
                username: 'bob',
                isVerified: false,
                profile: null,
              } as never,
            },
          ],
        }),
      );
      messaging.listMessages.mockResolvedValue([
        {
          id: 'm1',
          conversationId: 'c1',
          senderId: 'u1',
          kind: MessageKind.user,
          body: 'hello',
          clientMessageId: null,
          systemPayload: null,
          createdAt,
          attachments: [],
          sender: null,
        },
      ]);

      const page = await service.listMessages('u1', 'c1', { limit: 30 });
      expect(page.items[0].receiptStatus).toBe('delivered');
      expect(messaging.markParticipantDelivered).not.toHaveBeenCalled();
    });

    it('returns read receipt when peer lastReadAt covers message', async () => {
      const createdAt = new Date('2026-08-17T12:00:00.000Z');
      messaging.findConversationById.mockResolvedValue(
        baseConversation({
          participants: [
            {
              id: 'p1',
              conversationId: 'c1',
              userId: 'u1',
              lastReadAt: null,
              lastReadSequence: null,
              lastDeliveredAt: null,
              mutedAt: null,
              archivedAt: null,
              deletedAt: null,
              joinedAt: new Date(),
              user: {
                id: 'u1',
                displayName: 'Alice',
                username: 'alice',
                isVerified: false,
                profile: null,
              } as never,
            },
            {
              id: 'p2',
              conversationId: 'c1',
              userId: 'u2',
              lastReadAt: new Date('2026-08-17T12:02:00.000Z'),
              lastReadSequence: 1,
              lastDeliveredAt: new Date('2026-08-17T12:01:00.000Z'),
              mutedAt: null,
              archivedAt: null,
              deletedAt: null,
              joinedAt: new Date(),
              user: {
                id: 'u2',
                displayName: 'Bob',
                username: 'bob',
                isVerified: false,
                profile: null,
              } as never,
            },
          ],
        }),
      );
      messaging.listMessages.mockResolvedValue([
        {
          id: 'm1',
          conversationId: 'c1',
          senderId: 'u1',
          kind: MessageKind.user,
          body: 'hello',
          clientMessageId: null,
          systemPayload: null,
          sequence: 1,
          createdAt,
          attachments: [],
          sender: null,
        },
      ]);

      const page = await service.listMessages('u1', 'c1', { limit: 30 });
      expect(page.items[0].receiptStatus).toBe('read');
    });

    it('does not write delivery when the viewer watermark already covers the page', async () => {
      const createdAt = new Date('2026-08-17T12:00:00.000Z');
      const conv = baseConversation();
      conv.participants[0].lastDeliveredAt = new Date(
        '2026-08-17T12:01:00.000Z',
      );
      messaging.findConversationById.mockResolvedValue(conv);
      messaging.listMessages.mockResolvedValue([
        {
          id: 'm-in',
          conversationId: 'c1',
          senderId: 'u2',
          kind: MessageKind.user,
          body: 'hello',
          clientMessageId: null,
          systemPayload: null,
          sequence: 2,
          createdAt,
          attachments: [],
          sender: null,
        },
      ]);

      await service.listMessages('u1', 'c1', { limit: 30 });

      expect(messaging.markParticipantDelivered).not.toHaveBeenCalled();
      expect(messaging.findConversationAccess).toHaveBeenCalledWith('c1', 'u1');
    });

    it('writes delivery once when an incoming message is newer than the watermark', async () => {
      const createdAt = new Date('2026-08-17T12:00:00.000Z');
      messaging.findConversationById.mockResolvedValue(baseConversation());
      messaging.listMessages.mockResolvedValue([
        {
          id: 'm-in',
          conversationId: 'c1',
          senderId: 'u2',
          kind: MessageKind.user,
          body: 'hello',
          clientMessageId: null,
          systemPayload: null,
          sequence: 2,
          createdAt,
          attachments: [],
          sender: null,
        },
      ]);

      await service.listMessages('u1', 'c1', { limit: 30 });

      expect(messaging.markParticipantDelivered).toHaveBeenCalledTimes(1);
      expect(messaging.markParticipantDelivered).toHaveBeenCalledWith(
        'c1',
        'u1',
        createdAt,
      );
      expect(messaging.findConversationAccess).toHaveBeenCalledWith('c1', 'u1');
    });

    it('uses a later watermark read for a message already in the page', async () => {
      const createdAt = new Date('2026-08-17T12:00:00.000Z');
      const conv = baseConversation();
      conv.participants[1].lastReadSequence = null;
      messaging.findConversationById.mockResolvedValue(conv);
      messaging.findParticipantWatermarks.mockResolvedValue([
        {
          userId: 'u1',
          lastDeliveredAt: createdAt,
          lastReadSequence: null,
        },
        {
          userId: 'u2',
          lastDeliveredAt: createdAt,
          lastReadSequence: 4,
        },
      ]);
      messaging.listMessages.mockResolvedValue([
        {
          id: 'm1',
          conversationId: 'c1',
          senderId: 'u1',
          kind: MessageKind.user,
          body: 'hello',
          clientMessageId: null,
          systemPayload: null,
          sequence: 4,
          createdAt,
          attachments: [],
          sender: null,
        },
      ]);

      const page = await service.listMessages('u1', 'c1', { limit: 30 });

      expect(page.items[0].receiptStatus).toBe('read');
      expect(messaging.findParticipantWatermarks).toHaveBeenCalledWith('c1');
    });

    it('returns existing message on clientMessageId conflict', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      const existing = {
        id: 'm-existing',
        conversationId: 'c1',
        senderId: 'u1',
        kind: MessageKind.user,
        body: 'retry',
        clientMessageId: 'cid-1',
        systemPayload: null,
        createdAt: new Date(),
        attachments: [],
        sender: null,
      };
      messaging.findMessageByClientId.mockResolvedValue(existing);

      const result = await service.sendMessage('u1', 'c1', {
        body: 'retry',
        clientMessageId: 'cid-1',
      });
      expect(result.id).toBe('m-existing');
      expect(messaging.createMessage).not.toHaveBeenCalled();
    });

    it('repairs preview from the persisted body when the retry body differs', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      const existing = {
        id: 'm-existing',
        conversationId: 'c1',
        senderId: 'u1',
        kind: MessageKind.user,
        body: 'Original text',
        clientMessageId: 'cid-1',
        systemPayload: null,
        createdAt: new Date(),
        attachments: [],
        sender: null,
      };
      messaging.findMessageByClientId.mockResolvedValue(existing);

      const result = await service.sendMessage('u1', 'c1', {
        body: 'Different retry body',
        clientMessageId: 'cid-1',
      });

      expect(result.id).toBe('m-existing');
      expect(result.body).toBe('Original text');
      expect(messaging.createMessage).not.toHaveBeenCalled();
      expect(messaging.repairMessageEffects).toHaveBeenCalledWith(
        expect.objectContaining({
          message: existing,
          preview: 'Original text',
        }),
      );
    });

    it('rejects a clientMessageId that belongs to the other participant', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      messaging.findMessageByClientId.mockResolvedValue({
        id: 'm-other',
        conversationId: 'c1',
        senderId: 'u2',
        kind: MessageKind.user,
        body: 'theirs',
        clientMessageId: 'cid-1',
        systemPayload: null,
        createdAt: new Date(),
        attachments: [],
        sender: null,
      });

      await expect(
        service.sendMessage('u1', 'c1', {
          body: 'mine',
          clientMessageId: 'cid-1',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(messaging.createMessage).not.toHaveBeenCalled();
    });

    it('rejects more attachments than the message maximum', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      const mediaAssetIds = Array.from(
        { length: 11 },
        (_, index) => `media-${index}`,
      );

      await expect(
        service.sendMessage('u1', 'c1', { mediaAssetIds }),
      ).rejects.toThrow(/at most 10/);
      expect(messaging.createMessage).not.toHaveBeenCalled();
    });

    it('stores one attachment when the same media id is repeated', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      mediaService.requireReadyOwnedAssets.mockImplementation(
        async (_owner: string, ids: string[]) =>
          ids.map((id) => ({
            id,
            purpose: MediaPurpose.message,
            status: MediaStatus.ready,
          })),
      );
      messaging.createMessage.mockResolvedValue({
        id: 'm-photo',
        conversationId: 'c1',
        senderId: 'u1',
        kind: MessageKind.user,
        body: '',
        clientMessageId: null,
        systemPayload: null,
        createdAt: new Date(),
        attachments: [],
        sender: null,
      });

      await service.sendMessage('u1', 'c1', {
        mediaAssetIds: ['media-1', 'media-1'],
      });

      expect(mediaService.requireReadyOwnedAssets).toHaveBeenCalledWith('u1', [
        'media-1',
      ]);
      expect(messaging.createMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          mediaAssetIds: ['media-1'],
        }),
        null,
        expect.objectContaining({ preview: '[attachment]' }),
      );
    });

    it('requires message-purpose media', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      mediaService.requireReadyOwnedAssets.mockResolvedValue([
        {
          id: 'media-1',
          purpose: MediaPurpose.portfolio,
          status: MediaStatus.ready,
        },
      ]);

      await expect(
        service.sendMessage('u1', 'c1', {
          mediaAssetIds: ['media-1'],
        }),
      ).rejects.toThrow(/purpose=message/);
    });
  });

  describe('listConversationMedia', () => {
    it('returns signed image URLs with cursor pagination', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      const createdAt = new Date('2026-08-17T12:00:00.000Z');
      messaging.listConversationImages.mockResolvedValue([
        {
          id: 'att-1',
          messageId: 'm1',
          mediaAssetId: 'media-1',
          position: 0,
          mediaAsset: {
            id: 'media-1',
            mimeType: 'image/jpeg',
            bucket: 'messages',
            objectKey: 'msg/a.jpg',
            status: MediaStatus.ready,
            byteSize: BigInt(100),
          },
          message: { id: 'm1', createdAt },
        },
      ]);
      mediaService.resolveUrlForAsset.mockResolvedValue(
        'https://signed.example/a.jpg',
      );

      const page = await service.listConversationMedia('u1', 'c1', {
        limit: 40,
      });

      expect(messaging.listConversationImages).toHaveBeenCalledWith('c1', {
        cursor: undefined,
        limit: 41,
      });
      expect(page.items).toEqual([
        {
          id: 'att-1',
          mediaAssetId: 'media-1',
          messageId: 'm1',
          url: 'https://signed.example/a.jpg',
          mimeType: 'image/jpeg',
          createdAt: createdAt.toISOString(),
        },
      ]);
      expect(page.nextCursor).toBeNull();
      expect(mediaService.resolveUrlForAsset).toHaveBeenCalledWith(
        expect.objectContaining({
          bucket: 'messages',
          objectKey: 'msg/a.jpg',
          status: MediaStatus.ready,
        }),
      );
      expect(mediaService.getSignedUrlForAsset).not.toHaveBeenCalled();
    });
  });

  describe('attachment signing', () => {
    it('signs from the attachment row already loaded with the message', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      mediaService.resolveUrlForAsset.mockResolvedValue(
        'https://signed.example/photo.jpg',
      );
      messaging.listMessages.mockResolvedValue([
        {
          id: 'm1',
          conversationId: 'c1',
          senderId: 'u1',
          kind: MessageKind.user,
          body: 'photo',
          clientMessageId: null,
          systemPayload: null,
          createdAt: new Date('2026-08-17T12:00:00.000Z'),
          sender: null,
          attachments: [
            {
              id: 'att-1',
              messageId: 'm1',
              mediaAssetId: 'media-1',
              position: 0,
              mediaAsset: {
                id: 'media-1',
                bucket: 'messages',
                objectKey: 'user/photo.jpg',
                status: MediaStatus.ready,
                mimeType: 'image/jpeg',
                byteSize: BigInt(1200),
              },
            },
          ],
        },
      ]);

      const page = await service.listMessages('u1', 'c1', { limit: 30 });

      expect(page.items[0].attachments[0].url).toBe(
        'https://signed.example/photo.jpg',
      );
      expect(mediaService.resolveUrlForAsset).toHaveBeenCalledWith(
        expect.objectContaining({
          bucket: 'messages',
          objectKey: 'user/photo.jpg',
        }),
      );
      expect(mediaService.getSignedUrlForAsset).not.toHaveBeenCalled();
    });

    it('does not sign media when the viewer is not a participant', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      await expect(
        service.listMessages('stranger', 'c1', { limit: 30 }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(messaging.listMessages).not.toHaveBeenCalled();
      expect(mediaService.resolveUrlForAsset).not.toHaveBeenCalled();
      expect(mediaService.getSignedUrlForAsset).not.toHaveBeenCalled();
    });
  });

  describe('markRead', () => {
    const createdAt = new Date('2026-08-17T12:00:00.000Z');

    it('rejects a body without the displayed message', async () => {
      const dto = plainToInstance(MarkReadDto, {});
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });

    it('does not write when the caller is not a participant', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      await expect(
        service.markRead(
          'stranger',
          'c1',
          '11111111-1111-4111-8111-111111111111',
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(messaging.markParticipantRead).not.toHaveBeenCalled();
    });

    it('does not write when the message is not in the conversation', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      messaging.findMessageForRead.mockResolvedValue(null);
      await expect(
        service.markRead('u1', 'c1', '11111111-1111-4111-8111-111111111111'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(messaging.markParticipantRead).not.toHaveBeenCalled();
    });

    it('advances to the named message time and sequence, not the current time', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      messaging.findMessageForRead.mockResolvedValue({
        id: 'm-visible',
        sequence: 4,
        createdAt,
      });
      await service.markRead('u1', 'c1', 'm-visible');
      expect(messaging.markParticipantRead).toHaveBeenCalledWith(
        'c1',
        'u1',
        'm-visible',
      );
    });

    it('pages with a sequence cursor and resolves a legacy cursor by message id', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      messaging.listMessages.mockResolvedValue([]);
      await service.listMessages('u1', 'c1', {
        cursor: encodeMessageCursor(7),
        limit: 10,
      });
      expect(messaging.listMessages).toHaveBeenCalledWith('c1', {
        cursor: { sequence: 7 },
        limit: 11,
      });
      expect(messaging.findMessageSequence).not.toHaveBeenCalled();

      messaging.findMessageSequence.mockResolvedValue(3);
      await service.listMessages('u1', 'c1', {
        cursor: Buffer.from(
          JSON.stringify({
            createdAt: createdAt.toISOString(),
            id: '22222222-2222-4222-8222-222222222222',
          }),
        ).toString('base64url'),
        limit: 10,
      });
      expect(messaging.listMessages).toHaveBeenLastCalledWith('c1', {
        cursor: { sequence: 3 },
        limit: 11,
      });
    });

    it('rejects a legacy cursor whose message is not in the conversation', async () => {
      messaging.findConversationById.mockResolvedValue(baseConversation());
      messaging.findMessageSequence.mockResolvedValue(null);
      await expect(
        service.listMessages('u1', 'c1', {
          cursor: Buffer.from(
            JSON.stringify({
              createdAt: createdAt.toISOString(),
              id: '33333333-3333-4333-8333-333333333333',
            }),
          ).toString('base64url'),
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(messaging.listMessages).not.toHaveBeenCalled();
    });
  });
});
