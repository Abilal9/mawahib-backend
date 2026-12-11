/**
 * Social notice vs block: the notice insert and the block check share the
 * pair lock so a block that commits first cannot leave a new social row.
 */
import { NotificationType, PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { NotificationsService } from './notifications.service';
import { PrismaNotificationRepository } from './repositories/prisma-notification.repository';
import { lockUsersThenPair } from '../user-blocks/pair-block';
import { UserBlocksService } from '../user-blocks/user-blocks.service';

const databaseUrl = process.env.NOTIFY_BLOCK_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

if (!databaseUrl) {
  it('uses a disposable database only when NOTIFY_BLOCK_DATABASE_URL is set', () => {
    expect(databaseUrl).toBeUndefined();
  });
}

suite('social notification vs block on a disposable database', () => {
  if (!databaseUrl) return;
  if (
    !/(_test|test_)/.test(databaseUrl) ||
    /prod|production|staging/i.test(databaseUrl)
  ) {
    throw new Error(
      'NOTIFY_BLOCK_DATABASE_URL must name a disposable database (…_test).',
    );
  }

  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });
  const notifications = new NotificationsService(
    new PrismaNotificationRepository(prisma as never),
  );
  const blocks = new UserBlocksService(prisma as never);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function pair(label: string) {
    const a = randomUUID();
    const b = randomUUID();
    for (const id of [a, b].sort()) {
      await prisma.user.create({
        data: {
          id,
          email: `${label}-${id}@notify-block.test`,
          accountType: 'talent',
          displayName: `Person ${id.slice(0, 4)}`,
          username: `${label}-${id.slice(0, 8)}`,
        },
      });
    }
    return { a, b };
  }

  const social = (
    recipientId: string,
    actorId: string,
    type: NotificationType,
  ) =>
    notifications.createNotification({
      recipientId,
      actorId,
      type,
      title: 'Social',
      social: type === NotificationType.message_received ? true : undefined,
    });

  it('stores no social notice after a block has already committed', async () => {
    const { a, b } = await pair('after');
    await blocks.block(a, b);
    for (const type of [
      NotificationType.post_liked,
      NotificationType.post_commented,
      NotificationType.connection_request,
      NotificationType.connection_accepted,
      NotificationType.message_received,
    ] as const) {
      const result = await social(a, b, type);
      expect(result.id).toBe('00000000-0000-0000-0000-000000000000');
    }
    expect(await prisma.notification.count({ where: { recipientId: a } })).toBe(
      0,
    );
  });

  it('keeps a social notice that committed before the block', async () => {
    const { a, b } = await pair('before');
    const created = await social(a, b, NotificationType.post_liked);
    expect(created.id).not.toBe('00000000-0000-0000-0000-000000000000');
    await blocks.block(a, b);
    expect(await prisma.notification.count({ where: { recipientId: a } })).toBe(
      1,
    );
  });

  it('still stores a work notice while the pair is blocked', async () => {
    const { a, b } = await pair('work');
    await blocks.block(a, b);
    await notifications.createNotification({
      recipientId: a,
      actorId: b,
      type: NotificationType.work_request_event,
      title: 'Work',
    });
    await notifications.createNotification({
      recipientId: a,
      actorId: b,
      type: NotificationType.message_received,
      title: 'Work chat',
    });
    expect(await prisma.notification.count({ where: { recipientId: a } })).toBe(
      2,
    );
  });

  it('refuses a notice that waits behind an uncommitted block', async () => {
    const { a, b } = await pair('race');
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

    // Give the block transaction time to hold the pair lock.
    await new Promise((r) => setTimeout(r, 50));
    const notice = social(a, b, NotificationType.post_liked);
    await new Promise((r) => setTimeout(r, 50));
    release();
    await blocking;
    const result = await notice;
    expect(result.id).toBe('00000000-0000-0000-0000-000000000000');
    expect(await prisma.notification.count({ where: { recipientId: a } })).toBe(
      0,
    );
  });

  it('stores a notice that commits before a waiting block', async () => {
    const { a, b } = await pair('race-reverse');
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const notifying = prisma.$transaction(
      async (tx) => {
        await lockUsersThenPair(tx, a, b);
        await tx.notification.create({
          data: {
            id: randomUUID(),
            recipientId: a,
            actorId: b,
            type: NotificationType.post_liked,
            title: 'Held',
            body: '',
            payload: {},
          },
        });
        await held;
      },
      { maxWait: 5_000, timeout: 15_000 },
    );
    await new Promise((r) => setTimeout(r, 50));
    const blockPromise = blocks.block(a, b);
    await new Promise((r) => setTimeout(r, 50));
    release();
    await notifying;
    await blockPromise;
    expect(await prisma.notification.count({ where: { recipientId: a } })).toBe(
      1,
    );
  });

  it('returns the existing row for a duplicate dedupeKey without aborting', async () => {
    const { a, b } = await pair('dedupe');
    const key = `conversation_started:${randomUUID()}`;
    const first = await notifications.createNotification({
      recipientId: a,
      actorId: b,
      type: NotificationType.message_received,
      social: true,
      title: 'Ada',
      body: 'started a conversation with you',
      dedupeKey: key,
    });
    const second = await notifications.createNotification({
      recipientId: a,
      actorId: b,
      type: NotificationType.message_received,
      social: true,
      title: 'Ada',
      body: 'started a conversation with you',
      dedupeKey: key,
    });
    expect(second.id).toBe(first.id);
    expect(await prisma.notification.count({ where: { recipientId: a } })).toBe(
      1,
    );
  });
});
