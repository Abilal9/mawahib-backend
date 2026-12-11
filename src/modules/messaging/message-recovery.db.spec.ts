/**
 * Ordinary message recovery: preview and first-conversation notice commit with
 * the message, and a retry repairs older partial rows without duplicating.
 */
import {
  ConversationType,
  MessageKind,
  NotificationType,
  PrismaClient,
} from '@prisma/client';
import { ForbiddenException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { MessagingService } from './messaging.service';
import { PrismaMessagingRepository } from './repositories/prisma-messaging.repository';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaNotificationRepository } from '../notifications/repositories/prisma-notification.repository';
import { UserBlocksService } from '../user-blocks/user-blocks.service';
import { lockUsersThenPair } from '../user-blocks/pair-block';

const databaseUrl = process.env.MESSAGE_RECOVERY_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

if (!databaseUrl) {
  it('uses a disposable database only when MESSAGE_RECOVERY_DATABASE_URL is set', () => {
    expect(databaseUrl).toBeUndefined();
  });
}

suite('ordinary message recovery on a disposable database', () => {
  if (!databaseUrl) return;
  if (
    !/(_test|test_)/.test(databaseUrl) ||
    /prod|production|staging/i.test(databaseUrl)
  ) {
    throw new Error(
      'MESSAGE_RECOVERY_DATABASE_URL must name a disposable database (…_test).',
    );
  }

  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });
  const messagingRepo = new PrismaMessagingRepository(prisma as never);
  const notifications = new NotificationsService(
    new PrismaNotificationRepository(prisma as never),
  );
  const media = {
    requireReadyOwnedAssets: async () => [],
  } as never;
  const service = new MessagingService(messagingRepo, notifications, media);
  const blocks = new UserBlocksService(prisma as never);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function connectedPair(label: string) {
    const a = randomUUID();
    const b = randomUUID();
    const [low, high] = [a, b].sort();
    for (const id of [low, high]) {
      await prisma.user.create({
        data: {
          id,
          email: `${label}-${id}@msg-recovery.test`,
          accountType: 'talent',
          displayName: `Person ${id.slice(0, 4)}`,
          username: `${label}-${id.slice(0, 8)}`,
        },
      });
    }
    const connection = await prisma.connection.create({
      data: {
        id: randomUUID(),
        userLowId: low,
        userHighId: high,
      },
    });
    const conversation = await prisma.conversation.create({
      data: {
        id: randomUUID(),
        type: ConversationType.connection,
        connectionId: connection.id,
        participants: {
          create: [
            { id: randomUUID(), userId: a },
            { id: randomUUID(), userId: b },
          ],
        },
      },
    });
    return { a, b, conversationId: conversation.id };
  }

  it('commits preview and first notice with the message', async () => {
    const { a, b, conversationId } = await connectedPair('atomic');
    const key = randomUUID();
    await service.sendMessage(a, conversationId, {
      body: 'Hello',
      clientMessageId: key,
    });
    const conversation = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversationId },
    });
    expect(conversation.lastMessagePreview).toBe('Hello');
    expect(
      await prisma.notification.count({
        where: {
          recipientId: b,
          dedupeKey: `conversation_started:${conversationId}`,
        },
      }),
    ).toBe(1);
    expect(await prisma.message.count({ where: { conversationId } })).toBe(1);
  });

  it('rolls the message back when the first notice insert fails mid-transaction', async () => {
    const { a, conversationId } = await connectedPair('rollback');
    const key = randomUUID();
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION fail_forced_notice() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.title = 'FORCE_FAIL' THEN
          RAISE EXCEPTION 'forced notice failure';
        END IF;
        RETURN NEW;
      END;
      $$;
    `);
    await prisma.$executeRawUnsafe(
      `DROP TRIGGER IF EXISTS fail_forced_notice ON notifications`,
    );
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER fail_forced_notice
        BEFORE INSERT ON notifications
        FOR EACH ROW EXECUTE FUNCTION fail_forced_notice()
    `);
    try {
      // Force the notice title path by using a sender display name that the service
      // would not use; instead call createMessage effects with FORCE_FAIL title.
      await expect(
        messagingRepo.createMessage(
          {
            id: randomUUID(),
            conversationId,
            senderId: a,
            kind: MessageKind.user,
            body: 'Hello',
            clientMessageId: key,
          },
          null,
          {
            preview: 'Hello',
            conversationStarted: {
              recipientId: (
                await prisma.conversationParticipant.findFirstOrThrow({
                  where: { conversationId, userId: { not: a } },
                })
              ).userId,
              title: 'FORCE_FAIL',
              body: 'started a conversation with you',
              payload: {
                screen: 'conversation',
                params: { conversationId, event: 'conversation_started' },
              },
            },
          },
        ),
      ).rejects.toThrow(/forced notice failure/);
      expect(await prisma.message.count({ where: { conversationId } })).toBe(0);
      expect(
        await prisma.notification.count({
          where: { dedupeKey: `conversation_started:${conversationId}` },
        }),
      ).toBe(0);
      const conversation = await prisma.conversation.findUniqueOrThrow({
        where: { id: conversationId },
      });
      expect(conversation.lastMessagePreview).toBe('');
      expect(conversation.lastMessageSequence).toBe(0);
    } finally {
      await prisma.$executeRawUnsafe(
        `DROP TRIGGER IF EXISTS fail_forced_notice ON notifications`,
      );
      await prisma.$executeRawUnsafe(
        `DROP FUNCTION IF EXISTS fail_forced_notice()`,
      );
    }

    await service.sendMessage(a, conversationId, {
      body: 'Hello',
      clientMessageId: key,
    });
    expect(await prisma.message.count({ where: { conversationId } })).toBe(1);
    expect(
      await prisma.notification.count({
        where: { dedupeKey: `conversation_started:${conversationId}` },
      }),
    ).toBe(1);
  });

  it('repairs an older partial row on retry and is idempotent on a second retry', async () => {
    const { a, b, conversationId } = await connectedPair('repair');
    const key = randomUUID();
    const message = await prisma.message.create({
      data: {
        id: randomUUID(),
        conversationId,
        senderId: a,
        kind: MessageKind.user,
        body: 'Hello',
        clientMessageId: key,
        sequence: 1,
      },
    });
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { lastMessageSequence: 1 },
    });

    await service.sendMessage(a, conversationId, {
      body: 'Hello',
      clientMessageId: key,
    });
    const conversation = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversationId },
    });
    expect(conversation.lastMessagePreview).toBe('Hello');
    expect(
      await prisma.notification.count({
        where: {
          recipientId: b,
          dedupeKey: `conversation_started:${conversationId}`,
        },
      }),
    ).toBe(1);

    await service.sendMessage(a, conversationId, {
      body: 'Hello',
      clientMessageId: key,
    });
    expect(await prisma.message.count({ where: { conversationId } })).toBe(1);
    expect(
      await prisma.notification.count({
        where: { recipientId: b },
      }),
    ).toBe(1);
    expect(message.id).toBeTruthy();
  });

  it('does not overwrite preview with a mismatched retry body', async () => {
    const { a, conversationId } = await connectedPair('mismatch');
    const key = randomUUID();
    await prisma.message.create({
      data: {
        id: randomUUID(),
        conversationId,
        senderId: a,
        kind: MessageKind.user,
        body: 'Persisted original',
        clientMessageId: key,
        sequence: 1,
      },
    });
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { lastMessageSequence: 1 },
    });

    const result = await service.sendMessage(a, conversationId, {
      body: 'Attacker rewrite',
      clientMessageId: key,
    });
    expect(result.body).toBe('Persisted original');
    expect(await prisma.message.count({ where: { conversationId } })).toBe(1);
    const conversation = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversationId },
    });
    expect(conversation.lastMessagePreview).toBe('Persisted original');
  });

  it('does not move the preview backward when a newer message already owns it', async () => {
    const { a, conversationId } = await connectedPair('newer');
    const olderKey = randomUUID();
    await prisma.message.create({
      data: {
        id: randomUUID(),
        conversationId,
        senderId: a,
        kind: MessageKind.user,
        body: 'Older',
        clientMessageId: olderKey,
        sequence: 1,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    });
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { lastMessageSequence: 1 },
    });
    await service.sendMessage(a, conversationId, {
      body: 'Newer',
      clientMessageId: randomUUID(),
    });
    const afterNewer = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversationId },
    });
    expect(afterNewer.lastMessagePreview).toBe('Newer');

    await service.sendMessage(a, conversationId, {
      body: 'Older',
      clientMessageId: olderKey,
    });
    const afterRepair = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversationId },
    });
    expect(afterRepair.lastMessagePreview).toBe('Newer');
  });

  it('does not create a second notice for an older notice without a dedupe key', async () => {
    const { a, b, conversationId } = await connectedPair('legacy');
    const key = randomUUID();
    await prisma.message.create({
      data: {
        id: randomUUID(),
        conversationId,
        senderId: a,
        kind: MessageKind.user,
        body: 'Hello',
        clientMessageId: key,
        sequence: 1,
      },
    });
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { lastMessageSequence: 1 },
    });
    await prisma.notification.create({
      data: {
        id: randomUUID(),
        recipientId: b,
        actorId: a,
        type: NotificationType.message_received,
        title: 'Person',
        body: 'started a conversation with you',
        payload: {
          screen: 'conversation',
          params: { conversationId, event: 'conversation_started' },
        },
      },
    });

    await service.sendMessage(a, conversationId, {
      body: 'Hello',
      clientMessageId: key,
    });
    expect(await prisma.notification.count({ where: { recipientId: b } })).toBe(
      1,
    );
  });

  it('collapses concurrent retries of the same clientMessageId', async () => {
    const { a, b, conversationId } = await connectedPair('concurrent');
    const key = randomUUID();
    await Promise.all(
      Array.from({ length: 5 }, () =>
        service.sendMessage(a, conversationId, {
          body: 'Hello',
          clientMessageId: key,
        }),
      ),
    );
    expect(await prisma.message.count({ where: { conversationId } })).toBe(1);
    expect(
      await prisma.notification.count({
        where: {
          recipientId: b,
          dedupeKey: `conversation_started:${conversationId}`,
        },
      }),
    ).toBe(1);
    const conversation = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversationId },
    });
    expect(conversation.lastMessagePreview).toBe('Hello');
  });

  it('keeps read state when an older message is repaired', async () => {
    const { a, b, conversationId } = await connectedPair('read');
    const olderKey = randomUUID();
    await prisma.message.create({
      data: {
        id: randomUUID(),
        conversationId,
        senderId: a,
        kind: MessageKind.user,
        body: 'Older',
        clientMessageId: olderKey,
        sequence: 1,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    });
    const newer = await service.sendMessage(a, conversationId, {
      body: 'Newer',
      clientMessageId: randomUUID(),
    });
    await service.markRead(b, conversationId, newer.id);
    const before = await prisma.conversationParticipant.findFirstOrThrow({
      where: { conversationId, userId: b },
    });
    await service.sendMessage(a, conversationId, {
      body: 'Older',
      clientMessageId: olderKey,
    });
    const after = await prisma.conversationParticipant.findFirstOrThrow({
      where: { conversationId, userId: b },
    });
    expect(after.lastReadSequence).toBe(before.lastReadSequence);
    expect(after.lastReadAt?.toISOString()).toBe(
      before.lastReadAt?.toISOString(),
    );
  });

  it('refuses a send after a block with no message and no notice', async () => {
    const { a, b, conversationId } = await connectedPair('block-first');
    await blocks.block(a, b);
    await expect(
      service.sendMessage(a, conversationId, {
        body: 'Hello',
        clientMessageId: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(await prisma.message.count({ where: { conversationId } })).toBe(0);
    expect(
      await prisma.notification.count({
        where: { dedupeKey: `conversation_started:${conversationId}` },
      }),
    ).toBe(0);
  });

  it('keeps the notice when the send commits before the block', async () => {
    const { a, b, conversationId } = await connectedPair('send-first');
    await service.sendMessage(a, conversationId, {
      body: 'Hello',
      clientMessageId: randomUUID(),
    });
    await blocks.block(a, b);
    expect(
      await prisma.notification.count({
        where: {
          recipientId: b,
          dedupeKey: `conversation_started:${conversationId}`,
        },
      }),
    ).toBe(1);
  });

  it('skips notice repair while a concurrent block holds the pair', async () => {
    const { a, b, conversationId } = await connectedPair('repair-block');
    const key = randomUUID();
    await prisma.message.create({
      data: {
        id: randomUUID(),
        conversationId,
        senderId: a,
        kind: MessageKind.user,
        body: 'Hello',
        clientMessageId: key,
        sequence: 1,
      },
    });
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { lastMessageSequence: 1 },
    });

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocking = prisma.$transaction(
      async (tx) => {
        await lockUsersThenPair(tx, a, b);
        await tx.userBlock.create({
          data: {
            id: randomUUID(),
            blockerUserId: a,
            blockedUserId: b,
          },
        });
        await held;
      },
      { maxWait: 5_000, timeout: 15_000 },
    );
    await new Promise((r) => setTimeout(r, 50));
    const repair = service.sendMessage(a, conversationId, {
      body: 'Hello',
      clientMessageId: key,
    });
    await new Promise((r) => setTimeout(r, 50));
    release();
    await blocking;
    // The conversation is still writable (block row only); repair skips the notice.
    await repair;
    expect(
      await prisma.notification.count({
        where: { dedupeKey: `conversation_started:${conversationId}` },
      }),
    ).toBe(0);
  });

  it('isolates recipient: another user cannot repair with the same client key', async () => {
    const { a, b, conversationId } = await connectedPair('isolate');
    const key = randomUUID();
    await service.sendMessage(a, conversationId, {
      body: 'Hello',
      clientMessageId: key,
    });
    await expect(
      service.sendMessage(b, conversationId, {
        body: 'Hello',
        clientMessageId: key,
      }),
    ).rejects.toThrow(/already used/);
    expect(
      await prisma.notification.count({
        where: { recipientId: a },
      }),
    ).toBe(0);
  });
});
