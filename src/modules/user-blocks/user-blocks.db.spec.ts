import {
  ConversationType,
  MessageKind,
  PrismaClient,
  WorkEngagementSource,
  WorkEngagementStatus,
  WorkRequestSource,
  WorkRequestStatus,
} from '@prisma/client';
import { ForbiddenException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaConnectionsRepository } from '../connections/repositories/prisma-connections.repository';
import { PrismaMarketplaceRepository } from '../marketplace/repositories/prisma-marketplace.repository';
import { PrismaMessagingRepository } from '../messaging/repositories/prisma-messaging.repository';
import { lockUsersThenPair } from './pair-block';
import { UserBlocksService } from './user-blocks.service';

const databaseUrl = process.env.BLOCK_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

if (!databaseUrl) {
  it('uses a disposable database only when BLOCK_TEST_DATABASE_URL is set', () => {
    expect(databaseUrl).toBeUndefined();
  });
}

suite('user blocks on a disposable database', () => {
  if (!databaseUrl) return;
  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });
  const blocks = new UserBlocksService(prisma as never);
  const connections = new PrismaConnectionsRepository(prisma as never);
  const messages = new PrismaMessagingRepository(prisma as never);
  const marketplace = new PrismaMarketplaceRepository(prisma as never);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function pair(label: string) {
    const first = randomUUID();
    const second = randomUUID();
    const [low, high] = [first, second].sort();
    for (const id of [low, high]) {
      await prisma.user.create({
        data: {
          id,
          email: `${label}-${id}@blocks.test`,
          accountType: 'talent',
          displayName: `Person ${id.slice(0, 4)}`,
          username: `${label}-${id.slice(0, 8)}`,
        },
      });
    }
    return { low, high };
  }

  const terms = {
    title: 'Existing request',
    scope: 'Scope',
    money: null,
    deadline: null,
    notes: '',
  };

  it('keeps each block independent and does not restore the connection', async () => {
    const { low, high } = await pair('solo');
    const connection = await prisma.connection.create({
      data: { id: randomUUID(), userLowId: low, userHighId: high },
    });
    await prisma.connectionRequest.create({
      data: { id: randomUUID(), fromUserId: low, toUserId: high, status: 'pending' },
    });
    await prisma.connectionRequest.create({
      data: { id: randomUUID(), fromUserId: high, toUserId: low, status: 'pending' },
    });

    await blocks.block(low, high);
    await blocks.block(low, high);
    const active = await prisma.userBlock.count({
      where: { blockerUserId: low, blockedUserId: high, unblockedAt: null },
    });
    expect(active).toBe(1);
    expect(
      (await prisma.connection.findUnique({ where: { id: connection.id } }))?.endedAt,
    ).toBeTruthy();
    expect(
      await prisma.connectionRequest.count({
        where: { status: 'pending', OR: [{ fromUserId: low }, { fromUserId: high }] },
      }),
    ).toBe(0);

    await blocks.unblock(low, high);
    expect(await blocks.isBlocked(low, high)).toBe(false);
    expect(
      (await prisma.connection.findUnique({ where: { id: connection.id } }))?.endedAt,
    ).toBeTruthy();
    expect(
      await prisma.connectionRequest.count({
        where: { status: 'pending', fromUserId: low, toUserId: high },
      }),
    ).toBe(0);

    await blocks.block(low, high);
    await blocks.block(high, low);
    await blocks.unblock(low, high);
    expect(await blocks.isBlocked(low, high)).toBe(true);
    const lowList = await blocks.list(low);
    const highList = await blocks.list(high);
    expect(lowList.items).toEqual([]);
    expect(highList.items.map((item) => item.userId)).toEqual([low]);
    expect(highList.items[0]).not.toHaveProperty('accountStatus');
  });

  it('refuses a new social message and a new work request, and keeps history', async () => {
    const { low, high } = await pair('social');
    const connection = await prisma.connection.create({
      data: { id: randomUUID(), userLowId: low, userHighId: high },
    });
    const conversation = await prisma.conversation.create({
      data: {
        id: randomUUID(),
        type: ConversationType.connection,
        connectionId: connection.id,
        participants: {
          create: [
            { id: randomUUID(), userId: low },
            { id: randomUUID(), userId: high },
          ],
        },
      },
    });
    const historical = await messages.createMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      senderId: low,
      kind: MessageKind.user,
      body: 'before the block',
      clientMessageId: null,
      mediaAssetIds: [],
    });
    await blocks.block(high, low);
    await expect(
      messages.createMessage({
        id: randomUUID(),
        conversationId: conversation.id,
        senderId: low,
        kind: MessageKind.user,
        body: 'after the block',
        clientMessageId: null,
        mediaAssetIds: [],
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(await prisma.message.findUnique({ where: { id: historical.id } })).toBeTruthy();

    await expect(
      marketplace.createWorkRequest({
        source: WorkRequestSource.direct_request,
        senderUserId: low,
        recipientUserId: high,
        clientUserId: low,
        providerUserId: high,
        title: 'New work',
        terms,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows an exit from a pending request and leaves an existing engagement writable', async () => {
    const { low, high } = await pair('work');
    const request = await marketplace.createWorkRequest({
      source: WorkRequestSource.direct_request,
      senderUserId: low,
      recipientUserId: high,
      clientUserId: low,
      providerUserId: high,
      title: 'Pending',
      terms,
    });
    const engagement = await prisma.workEngagement.create({
      data: {
        id: randomUUID(),
        clientId: low,
        providerId: high,
        title: 'Awaiting payment',
        status: WorkEngagementStatus.pending_payment,
        source: WorkEngagementSource.direct,
      },
    });
    await blocks.block(low, high);
    const declined = await marketplace.updateWorkRequest({
      id: request.id,
      expectedRevision: request.revision,
      from: WorkRequestStatus.pending,
      to: WorkRequestStatus.rejected,
      actorSide: 'recipient',
      actorId: high,
      event: { type: 'rejected', actorId: high, note: 'Exit' },
    });
    expect(declined.status).toBe(WorkRequestStatus.rejected);
    await expect(
      marketplace.updateWorkRequest({
        id: request.id,
        expectedRevision: declined.revision,
        from: WorkRequestStatus.rejected,
        to: WorkRequestStatus.changes_requested,
        actorSide: 'recipient',
        actorId: high,
        event: { type: 'changes_requested', actorId: high },
        data: { proposedTerms: terms, proposedByUserId: high },
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const paid = await prisma.workEngagement.update({
      where: { id: engagement.id },
      data: { status: WorkEngagementStatus.in_progress },
    });
    expect(paid.status).toBe(WorkEngagementStatus.in_progress);
  });

  it('rolls back a social write when the block check fails, and opposite locks finish', async () => {
    const { low, high } = await pair('race');
    await blocks.block(low, high);
    const requestId = randomUUID();
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.connectionRequest.create({
          data: { id: requestId, fromUserId: high, toUserId: low },
        });
        await lockUsersThenPair(tx, high, low);
        throw new ForbiddenException('stop');
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(await prisma.connectionRequest.findUnique({ where: { id: requestId } })).toBeNull();

    await expect(
      Promise.all([
        prisma.$transaction(async (tx) => {
          await lockUsersThenPair(tx, low, high);
        }),
        prisma.$transaction(async (tx) => {
          await lockUsersThenPair(tx, high, low);
        }),
      ]),
    ).resolves.toBeDefined();

    const submitted = await connections.submitRequest({
      id: randomUUID(),
      fromUserId: high,
      toUserId: low,
      message: 'again',
    });
    expect(submitted.kind).toBe('blocked');
  });

  it('shows a tombstone and does not carry the block to a new user id', async () => {
    const { low, high } = await pair('tomb');
    await blocks.block(low, high);
    await prisma.user.update({
      where: { id: high },
      data: {
        deletedAt: new Date(),
        displayName: 'Deleted user',
        email: `deleted+${high}@invalid.mawahib`,
        username: `deleted-${high.slice(0, 8)}`,
        accountStatus: 'SUSPENDED',
      },
    });
    const listed = await blocks.list(low);
    expect(listed.items).toEqual([
      expect.objectContaining({
        userId: high,
        displayName: 'Deleted user',
        avatarUrl: null,
        deleted: true,
      }),
    ]);
    expect(listed.items[0]).not.toHaveProperty('accountStatus');
    const replacement = randomUUID();
    await prisma.user.create({
      data: {
        id: replacement,
        email: `new-${replacement}@blocks.test`,
        accountType: 'talent',
        displayName: 'New person',
        username: `new-${replacement.slice(0, 8)}`,
      },
    });
    expect(await blocks.isBlocked(low, replacement)).toBe(false);
  });
});
