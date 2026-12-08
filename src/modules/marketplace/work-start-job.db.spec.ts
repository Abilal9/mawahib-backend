import {
  ConversationType,
  MessageKind,
  NotificationType,
  PaymentMethod,
  PaymentProviderKind,
  PaymentStatus,
  PrismaClient,
  WorkEngagementSource,
  WorkEngagementStatus,
} from '@prisma/client';
import { MessagingService } from '../messaging/messaging.service';
import { NotificationsService } from '../notifications/notifications.service';
import type { UserRepository } from '../users/repositories/user.repository';
import { PrismaPaymentRepository } from '../payments/repositories/prisma-payment.repository';
import { MAX_WORK_START_JOB_ATTEMPTS } from './work-start-job.constants';
import { WorkStartJobsService } from './work-start-jobs.service';

const databaseUrl = process.env.PAYMENT_RECOVERY_DATABASE_URL;

describe('work start jobs', () => {
  if (!databaseUrl) {
    it.skip('requires PAYMENT_RECOVERY_DATABASE_URL', () => undefined);
    return;
  }
  if (!isLoopbackDisposable(databaseUrl)) {
    it.skip('refuses a non-loopback PAYMENT_RECOVERY_DATABASE_URL', () => undefined);
    return;
  }

  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const payments = new PrismaPaymentRepository(prisma as never);

  function buildJobs(messaging: MessagingService): WorkStartJobsService {
    const notifications = new NotificationsService(
      {
        create: (input) =>
          prisma.notification
            .create({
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
              include: { actor: { include: { profile: true } } },
            })
            .catch(async (err: unknown) => {
              if (
                input.dedupeKey &&
                typeof err === 'object' &&
                err !== null &&
                'code' in err &&
                (err as { code: string }).code === 'P2002'
              ) {
                const existing = await prisma.notification.findFirst({
                  where: {
                    recipientId: input.recipientId,
                    dedupeKey: input.dedupeKey,
                  },
                  include: { actor: { include: { profile: true } } },
                });
                if (existing) return existing;
              }
              throw err;
            }),
        listForUser: async () => [],
        findOwnedById: async () => null,
        markRead: async () => {
          throw new Error('unused');
        },
        markAllRead: async () => 0,
        unreadCount: async () => 0,
        hasWorkChatStarted: async (recipientId, conversationId) => {
          const existing = await prisma.notification.findFirst({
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
        },
      } as never,
      undefined,
    );
    const users = {
      findById: async (id: string) =>
        prisma.user.findUnique({ where: { id } }),
    } as unknown as UserRepository;
    return new WorkStartJobsService(
      prisma as never,
      messaging,
      notifications,
      users,
    );
  }

  function buildMessaging(): MessagingService {
    const notifications = new NotificationsService(
      {
        create: (input) =>
          prisma.notification
            .create({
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
              include: { actor: { include: { profile: true } } },
            })
            .catch(async (err: unknown) => {
              if (
                input.dedupeKey &&
                typeof err === 'object' &&
                err !== null &&
                'code' in err &&
                (err as { code: string }).code === 'P2002'
              ) {
                const existing = await prisma.notification.findFirst({
                  where: {
                    recipientId: input.recipientId,
                    dedupeKey: input.dedupeKey,
                  },
                  include: { actor: { include: { profile: true } } },
                });
                if (existing) return existing;
              }
              throw err;
            }),
        listForUser: async () => [],
        findOwnedById: async () => null,
        markRead: async () => {
          throw new Error('unused');
        },
        markAllRead: async () => 0,
        unreadCount: async () => 0,
        hasWorkChatStarted: async (recipientId, conversationId) => {
          const existing = await prisma.notification.findFirst({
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
        },
      } as never,
      undefined,
    );

    const messagingRepo = {
      findConversationByEngagementId: (engagementId: string) =>
        prisma.conversation.findFirst({
          where: { workEngagementId: engagementId },
          include: {
            participants: { include: { user: true } },
            workEngagement: true,
          },
        }),
      findConversationById: (id: string) =>
        prisma.conversation.findUnique({
          where: { id },
          include: {
            participants: { include: { user: true } },
            workEngagement: true,
          },
        }),
      createConversation: async (input: {
        id: string;
        type: ConversationType;
        workEngagementId: string;
        participantUserIds: string[];
      }) => {
        await prisma.conversation.create({
          data: {
            id: input.id,
            type: input.type,
            workEngagementId: input.workEngagementId,
            participants: {
              create: input.participantUserIds.map((userId) => ({ userId })),
            },
          },
        });
        return messagingRepo.findConversationById(input.id);
      },
      findSystemMessageByEvent: (conversationId: string, event: string) =>
        prisma.message.findFirst({
          where: {
            conversationId,
            kind: MessageKind.system,
            systemPayload: { path: ['event'], equals: event },
          },
        }),
      createMessage: async (input: {
        id: string;
        conversationId: string;
        senderId: string | null;
        kind: MessageKind;
        body: string;
        clientMessageId: string;
        systemPayload: object;
      }) => {
        const last = await prisma.message.findFirst({
          where: { conversationId: input.conversationId },
          orderBy: { sequence: 'desc' },
          select: { sequence: true },
        });
        return prisma.message.create({
          data: {
            id: input.id,
            conversationId: input.conversationId,
            senderId: input.senderId,
            kind: input.kind,
            body: input.body,
            clientMessageId: input.clientMessageId,
            systemPayload: input.systemPayload,
            sequence: (last?.sequence ?? 0) + 1,
          },
        });
      },
      updateConversationPreview: (
        conversationId: string,
        preview: string,
        at: Date,
      ) =>
        prisma.conversation.update({
          where: { id: conversationId },
          data: { lastMessagePreview: preview, lastMessageAt: at },
        }),
    };

    return new MessagingService(
      messagingRepo as never,
      notifications,
      {} as never,
    );
  }

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function seedPendingPayment() {
    const clientId = crypto.randomUUID();
    const providerId = crypto.randomUUID();
    const engagementId = crypto.randomUUID();
    await prisma.user.create({
      data: {
        id: clientId,
        email: `${clientId}@work-start.test`,
        accountType: 'business',
        displayName: 'Client',
        username: `c${clientId.slice(0, 12)}`,
      },
    });
    await prisma.user.create({
      data: {
        id: providerId,
        email: `${providerId}@work-start.test`,
        accountType: 'talent',
        displayName: 'Provider',
        username: `p${providerId.slice(0, 12)}`,
      },
    });
    await prisma.workEngagement.create({
      data: {
        id: engagementId,
        clientId,
        providerId,
        title: 'Work start',
        status: WorkEngagementStatus.pending_payment,
        source: WorkEngagementSource.direct,
      },
    });
    const created = await payments.create({
      id: crypto.randomUUID(),
      engagementId,
      payerUserId: clientId,
      payeeUserId: providerId,
      amount: '25.00',
      currency: 'AED',
      method: PaymentMethod.card,
      provider: PaymentProviderKind.mock,
      idempotencyKey: crypto.randomUUID(),
      mockMethodToken: 'mock_visa_success',
    });
    await payments.markProcessing(created.id, 'mock_ws');
    const succeeded = await payments.markSucceeded({
      id: created.id,
      engagementId,
      providerReference: 'mock_ws',
      actorId: clientId,
    });
    return { clientId, providerId, engagementId, paymentId: succeeded.id };
  }

  async function counts(engagementId: string, clientId: string, providerId: string) {
    const conversation = await prisma.conversation.findFirst({
      where: { workEngagementId: engagementId },
    });
    const messages = conversation
      ? await prisma.message.count({ where: { conversationId: conversation.id } })
      : 0;
    const workChat = await prisma.notification.count({
      where: {
        type: NotificationType.message_received,
        OR: [{ recipientId: clientId }, { recipientId: providerId }],
        AND: [
          {
            payload: {
              path: ['params', 'event'],
              equals: 'work_chat_started',
            },
          },
        ],
      },
    });
    const started = await prisma.notification.findMany({
      where: {
        type: NotificationType.engagement_status,
        OR: [{ recipientId: clientId }, { recipientId: providerId }],
      },
    });
    return { conversation, messages, workChat, started };
  }

  it('recovers after interruption without a client retry (W1)', async () => {
    const row = await seedPendingPayment();
    const before = await counts(row.engagementId, row.clientId, row.providerId);
    expect(before.conversation).toBeNull();
    expect(before.messages).toBe(0);
    expect(before.workChat).toBe(0);
    expect(before.started).toHaveLength(0);

    const job = await prisma.workStartJob.findUniqueOrThrow({
      where: { engagementId: row.engagementId },
    });
    expect(job.status).toBe('pending');

    const jobs = buildJobs(buildMessaging());
    await jobs.runOnce({ engagementId: row.engagementId });

    const after = await counts(row.engagementId, row.clientId, row.providerId);
    expect(after.conversation).toBeTruthy();
    expect(after.messages).toBe(1);
    expect(after.workChat).toBe(2);
    expect(after.started).toHaveLength(1);
    expect(after.started[0].recipientId).toBe(row.providerId);
    expect(after.started[0].actorId).toBe(row.clientId);
    expect(after.started[0].body).toBe('started the job');

    const done = await prisma.workStartJob.findUniqueOrThrow({
      where: { engagementId: row.engagementId },
    });
    expect(done.status).toBe('done');
    expect(done.outcome).toBe('full');
  });

  it('does not duplicate under concurrent workers', async () => {
    const row = await seedPendingPayment();
    const jobsA = buildJobs(buildMessaging());
    const jobsB = buildJobs(buildMessaging());
    const [a, b] = await Promise.all([
      jobsA.runOnce({ engagementId: row.engagementId }),
      jobsB.runOnce({ engagementId: row.engagementId }),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);

    const after = await counts(row.engagementId, row.clientId, row.providerId);
    expect(after.messages).toBe(1);
    expect(after.workChat).toBe(2);
    expect(after.started).toHaveLength(1);
    const conversations = await prisma.conversation.count({
      where: { workEngagementId: row.engagementId },
    });
    expect(conversations).toBe(1);
  });

  it('completes partial recovery without duplicating E1/E2', async () => {
    const row = await seedPendingPayment();
    const messaging = buildMessaging();
    await messaging.ensureWorkStartRecord(
      row.engagementId,
      row.clientId,
      row.providerId,
    );
    const mid = await counts(row.engagementId, row.clientId, row.providerId);
    expect(mid.messages).toBe(1);
    expect(mid.workChat).toBe(0);

    await buildJobs(messaging).runOnce({ engagementId: row.engagementId });
    const after = await counts(row.engagementId, row.clientId, row.providerId);
    expect(after.messages).toBe(1);
    expect(after.workChat).toBe(2);
    expect(after.started).toHaveLength(1);
  });

  it('respects older work_chat_started notices without a dedupe key', async () => {
    const row = await seedPendingPayment();
    const messaging = buildMessaging();
    const conversation = await messaging.ensureWorkStartRecord(
      row.engagementId,
      row.clientId,
      row.providerId,
    );
    await prisma.notification.create({
      data: {
        id: crypto.randomUUID(),
        recipientId: row.clientId,
        actorId: row.providerId,
        type: NotificationType.message_received,
        title: 'Provider',
        body: 'A work chat has started',
        payload: {
          screen: 'conversation',
          params: {
            conversationId: conversation.id,
            event: 'work_chat_started',
            engagementId: row.engagementId,
          },
        },
      },
    });

    await buildJobs(messaging).runOnce({ engagementId: row.engagementId });
    const after = await counts(row.engagementId, row.clientId, row.providerId);
    expect(after.workChat).toBe(2);
  });

  it('parks after max attempts and re-arms from parked', async () => {
    const row = await seedPendingPayment();
    const messaging = buildMessaging();
    const jobs = buildJobs(messaging);
    jest
      .spyOn(messaging, 'ensureWorkStartRecord')
      .mockRejectedValue(new Error('boom'));

    for (let i = 0; i < MAX_WORK_START_JOB_ATTEMPTS; i++) {
      await jobs.runOnce({ engagementId: row.engagementId });
      await prisma.workStartJob.update({
        where: { engagementId: row.engagementId },
        data: { nextAttemptAt: new Date(0) },
      });
    }
    const parked = await prisma.workStartJob.findUniqueOrThrow({
      where: { engagementId: row.engagementId },
    });
    expect(parked.status).toBe('parked');

    jest.restoreAllMocks();
    await prisma.workStartJob.updateMany({
      where: { engagementId: row.engagementId, status: 'parked' },
      data: {
        status: 'pending',
        nextAttemptAt: new Date(),
        claimToken: null,
        claimedAt: null,
        lastError: null,
      },
    });
    const healthy = buildJobs(buildMessaging());
    await healthy.runOnce({ engagementId: row.engagementId });

    const done = await prisma.workStartJob.findUniqueOrThrow({
      where: { engagementId: row.engagementId },
    });
    expect(done.status).toBe('done');
    expect(done.outcome).toBe('full');
  });

  it('skips closed work and only opens chat for late work', async () => {
    const closed = await seedPendingPayment();
    await prisma.workEngagement.update({
      where: { id: closed.engagementId },
      data: {
        status: WorkEngagementStatus.cancelled,
        staffClosedAt: new Date(),
      },
    });
    await buildJobs(buildMessaging()).runOnce({
      engagementId: closed.engagementId,
    });
    const closedJob = await prisma.workStartJob.findUniqueOrThrow({
      where: { engagementId: closed.engagementId },
    });
    expect(closedJob.status).toBe('skipped');
    expect(closedJob.outcome).toBe('closed');
    expect(
      await prisma.conversation.findFirst({
        where: { workEngagementId: closed.engagementId },
      }),
    ).toBeNull();

    const late = await seedPendingPayment();
    await prisma.engagementEvent.create({
      data: {
        engagementId: late.engagementId,
        fromStatus: WorkEngagementStatus.in_progress,
        toStatus: WorkEngagementStatus.delivered,
        actorId: late.providerId,
        note: 'delivered',
      },
    });
    await prisma.workEngagement.update({
      where: { id: late.engagementId },
      data: { status: WorkEngagementStatus.delivered },
    });
    await buildJobs(buildMessaging()).runOnce({
      engagementId: late.engagementId,
    });
    const lateCounts = await counts(
      late.engagementId,
      late.clientId,
      late.providerId,
    );
    expect(lateCounts.messages).toBe(1);
    expect(lateCounts.workChat).toBe(0);
    expect(lateCounts.started).toHaveLength(0);
    const lateJob = await prisma.workStartJob.findUniqueOrThrow({
      where: { engagementId: late.engagementId },
    });
    expect(lateJob.status).toBe('done');
    expect(lateJob.outcome).toBe('late');
  });

  it('sends E5 only to the provider and keeps work notices under a block', async () => {
    const row = await seedPendingPayment();
    await prisma.userBlock.create({
      data: {
        id: crypto.randomUUID(),
        blockerUserId: row.providerId,
        blockedUserId: row.clientId,
      },
    });
    await buildJobs(buildMessaging()).runOnce({
      engagementId: row.engagementId,
    });
    const after = await counts(row.engagementId, row.clientId, row.providerId);
    expect(after.workChat).toBe(2);
    expect(after.started).toHaveLength(1);
    expect(after.started[0].recipientId).toBe(row.providerId);
    const clientStatus = after.started.filter(
      (n) => n.recipientId === row.clientId,
    );
    expect(clientStatus).toHaveLength(0);
  });

  it('does not duplicate a legacy unkeyed provider start notice', async () => {
    const row = await seedPendingPayment();
    await prisma.notification.create({
      data: {
        id: crypto.randomUUID(),
        recipientId: row.providerId,
        actorId: row.clientId,
        type: NotificationType.engagement_status,
        title: 'Client',
        body: 'started the job',
        payload: {
          screen: 'engagement',
          params: {
            engagementId: row.engagementId,
            status: WorkEngagementStatus.in_progress,
            jobTitle: 'Work start',
          },
        },
      },
    });
    await buildJobs(buildMessaging()).runOnce({
      engagementId: row.engagementId,
    });
    const after = await counts(row.engagementId, row.clientId, row.providerId);
    expect(after.started).toHaveLength(1);
    expect(after.workChat).toBe(2);
  });
});

function isLoopbackDisposable(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
      return false;
    }
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      return false;
    }
    const lowered = url.toLowerCase();
    for (const banned of [
      'supabase',
      'amazonaws',
      'pooler',
      'railway',
      'neon.tech',
    ]) {
      if (lowered.includes(banned)) return false;
    }
    return true;
  } catch {
    return false;
  }
}
