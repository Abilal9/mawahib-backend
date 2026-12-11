import {
  PackageTier,
  PrismaClient,
  WorkRequestEventType,
  WorkRequestStatus,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaUserRepository } from '../users/repositories/prisma-user.repository';
import { MarketplaceService } from './marketplace.service';
import { PrismaMarketplaceRepository } from './repositories/prisma-marketplace.repository';

const databaseUrl = localDisposableUrl(
  process.env.WORK_REQUEST_CREATE_DATABASE_URL,
);

function localDisposableUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new URL(value);
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(
      'WORK_REQUEST_CREATE_DATABASE_URL must point at a local disposable database.',
    );
  }
  if (
    !/(race|test|tests|suites?|disposable|scratch)$/i.test(
      parsed.pathname.replace(/^\//, ''),
    )
  ) {
    throw new Error(
      'WORK_REQUEST_CREATE_DATABASE_URL must name a disposable database (…_test).',
    );
  }
  return value;
}

const REUSED = { response: { code: 'IDEMPOTENCY_KEY_REUSED' } };
const UNAVAILABLE = { response: { code: 'IDEMPOTENT_REQUEST_UNAVAILABLE' } };

describe('service and direct work-request creation', () => {
  if (!databaseUrl) {
    it.skip('requires WORK_REQUEST_CREATE_DATABASE_URL', () => undefined);
    return;
  }

  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });
  const notified: Array<{ recipientId: string; workRequestId?: string }> = [];
  let notificationFailure: Error | null = null;
  const inert = () =>
    new Proxy({}, { get: () => () => Promise.resolve(undefined) }) as never;
  const repo = new PrismaMarketplaceRepository(prisma as never);
  const service = new MarketplaceService(
    repo,
    new PrismaUserRepository(prisma as never),
    inert(),
    {
      createNotification: (input: {
        recipientId: string;
        payload?: { params?: { workRequestId?: string } };
      }) => {
        if (notificationFailure) return Promise.reject(notificationFailure);
        notified.push({
          recipientId: input.recipientId,
          workRequestId: input.payload?.params?.workRequestId,
        });
        return Promise.resolve();
      },
    } as never,
    { get: () => undefined } as never,
    {
      requireReadyOwnedAssets: (ownerId: string, ids: string[]) =>
        prisma.mediaAsset.findMany({ where: { ownerId, id: { in: ids } } }),
    } as never,
    inert(),
    inert(),
    inert(),
  );

  afterAll(() => prisma.$disconnect());

  async function user(label: string) {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        id,
        email: `${label}-${id}@create.test`,
        accountType: 'talent',
        displayName: label,
        username: `${label}-${id.slice(0, 8)}`,
      },
    });
    return id;
  }

  async function offering() {
    const provider = await user('p');
    const client = await user('c');
    const row = await prisma.serviceOffering.create({
      data: {
        userId: provider,
        title: 'Logo',
        status: 'published',
        packages: {
          create: {
            tier: PackageTier.basic,
            price: 500,
            deliveryLabel: '3 days',
            includes: [],
          },
        },
        addons: {
          create: [
            { title: 'Cards', price: 50 },
            { title: 'Mockup', price: 80 },
          ],
        },
      },
      include: { addons: true },
    });
    return {
      provider,
      client,
      offeringId: row.id,
      addonIds: row.addons.map((a) => a.id),
    };
  }

  async function pair() {
    return { client: await user('c'), recipient: await user('r') };
  }

  const requestsFrom = (senderUserId: string) =>
    prisma.workRequest.findMany({
      where: { senderUserId },
      include: { events: true },
    });
  const createdEvents = (rows: Awaited<ReturnType<typeof requestsFrom>>) =>
    rows
      .flatMap((r) => r.events)
      .filter((e) => e.type === WorkRequestEventType.created);
  const notificationsFor = (recipientId: string) =>
    notified.filter((n) => n.recipientId === recipientId);

  it('keeps the unkeyed legacy path unchanged: a duplicated submission creates two requests', async () => {
    const { client, offeringId } = await offering();
    const dto = {
      serviceOfferingId: offeringId,
      packageTier: PackageTier.basic,
      notes: 'Hi',
    };
    await Promise.all([
      service.createServiceWorkRequest(client, dto),
      service.createServiceWorkRequest(client, dto),
    ]);
    expect(await requestsFrom(client)).toHaveLength(2);
  });

  it('creates one service request, event, and notification for parallel submissions of one key', async () => {
    const { client, provider, offeringId } = await offering();
    const idempotencyKey = randomUUID();
    const dto = {
      serviceOfferingId: offeringId,
      packageTier: PackageTier.basic,
      notes: 'Hi',
      idempotencyKey,
    };
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        service.createServiceWorkRequest(client, dto),
      ),
    );
    const rows = await requestsFrom(client);
    expect(rows).toHaveLength(1);
    expect(createdEvents(rows)).toHaveLength(1);
    expect(new Set(results.map((r) => r.workRequest.id))).toEqual(
      new Set([rows[0].id]),
    );
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(notificationsFor(provider)).toEqual([
      { recipientId: provider, workRequestId: rows[0].id },
    ]);
  });

  it('creates one direct request, event, and notification for parallel submissions of one key', async () => {
    const { client, recipient } = await pair();
    const idempotencyKey = randomUUID();
    const dto = {
      recipientUserId: recipient,
      title: 'Edit video',
      message: 'Hello',
      idempotencyKey,
    };
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        service.createDirectWorkRequest(client, dto),
      ),
    );
    const rows = await requestsFrom(client);
    expect(rows).toHaveLength(1);
    expect(createdEvents(rows)).toHaveLength(1);
    expect(new Set(results.map((r) => r.workRequest.id))).toEqual(
      new Set([rows[0].id]),
    );
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(notificationsFor(recipient)).toHaveLength(1);
  });

  it('returns the committed request when a retry follows a lost response', async () => {
    const { client, recipient } = await pair();
    const dto = {
      recipientUserId: recipient,
      title: 'Edit video',
      idempotencyKey: randomUUID(),
    };
    const first = await service.createDirectWorkRequest(client, dto);
    // Whitespace the server trims belongs to the same submission.
    const retry = await service.createDirectWorkRequest(client, {
      ...dto,
      title: '  Edit video ',
    });
    expect(first.replayed).toBe(false);
    expect(retry).toMatchObject({
      replayed: true,
      workRequest: { id: first.workRequest.id },
    });
    expect(await requestsFrom(client)).toHaveLength(1);
    expect(notificationsFor(recipient)).toHaveLength(1);
  });

  it('treats reordered add-ons as the same service submission', async () => {
    const { client, offeringId, addonIds } = await offering();
    const idempotencyKey = randomUUID();
    const first = await service.createServiceWorkRequest(client, {
      serviceOfferingId: offeringId,
      addonIds,
      idempotencyKey,
    });
    const retry = await service.createServiceWorkRequest(client, {
      serviceOfferingId: offeringId,
      addonIds: [...addonIds].reverse(),
      idempotencyKey,
    });
    expect(retry).toMatchObject({
      replayed: true,
      workRequest: { id: first.workRequest.id },
    });
  });

  it('refuses a key reused with a different payload or for the other operation', async () => {
    const { client, offeringId, provider } = await offering();
    const idempotencyKey = randomUUID();
    await service.createDirectWorkRequest(client, {
      recipientUserId: provider,
      title: 'One',
      idempotencyKey,
    });
    await expect(
      service.createDirectWorkRequest(client, {
        recipientUserId: provider,
        title: 'Two',
        idempotencyKey,
      }),
    ).rejects.toMatchObject(REUSED);
    await expect(
      service.createServiceWorkRequest(client, {
        serviceOfferingId: offeringId,
        idempotencyKey,
      }),
    ).rejects.toMatchObject(REUSED);
    expect(await requestsFrom(client)).toHaveLength(1);
    expect(notificationsFor(provider)).toHaveLength(1);
  });

  it('replays the current state of a request withdrawn since it was created', async () => {
    const { client, recipient } = await pair();
    const dto = {
      recipientUserId: recipient,
      title: 'Edit video',
      idempotencyKey: randomUUID(),
    };
    const first = await service.createDirectWorkRequest(client, dto);
    await service.withdrawWorkRequest(client, first.workRequest.id, {});
    const retry = await service.createDirectWorkRequest(client, dto);
    expect(retry.replayed).toBe(true);
    expect(retry.workRequest.status).toBe(WorkRequestStatus.withdrawn);
    expect(await requestsFrom(client)).toHaveLength(1);
  });

  it('replays a committed service request after its offering was unpublished', async () => {
    const { client, offeringId } = await offering();
    const dto = { serviceOfferingId: offeringId, idempotencyKey: randomUUID() };
    const first = await service.createServiceWorkRequest(client, dto);
    await prisma.serviceOffering.update({
      where: { id: offeringId },
      data: { status: 'archived' },
    });
    const retry = await service.createServiceWorkRequest(client, dto);
    expect(retry).toMatchObject({
      replayed: true,
      workRequest: { id: first.workRequest.id },
    });
  });

  it('reports a deleted request as unavailable instead of creating another', async () => {
    const { client, recipient } = await pair();
    const dto = {
      recipientUserId: recipient,
      title: 'Edit video',
      idempotencyKey: randomUUID(),
    };
    const first = await service.createDirectWorkRequest(client, dto);
    await prisma.workRequest.update({
      where: { id: first.workRequest.id },
      data: { deletedAt: new Date() },
    });
    await expect(
      service.createDirectWorkRequest(client, dto),
    ).rejects.toMatchObject(UNAVAILABLE);
    expect(await requestsFrom(client)).toHaveLength(1);
  });

  it('scopes keys to the sender', async () => {
    const recipient = await user('r');
    const a = await user('a');
    const b = await user('b');
    const idempotencyKey = randomUUID();
    const dto = {
      recipientUserId: recipient,
      title: 'Edit video',
      idempotencyKey,
    };
    const first = await service.createDirectWorkRequest(a, dto);
    const second = await service.createDirectWorkRequest(b, dto);
    expect(second.replayed).toBe(false);
    expect(second.workRequest.id).not.toBe(first.workRequest.id);
  });

  it('still returns the committed request when its notification fails', async () => {
    const { client, recipient } = await pair();
    const key = randomUUID();
    notificationFailure = new Error('notification store down');
    try {
      const first = await service.createDirectWorkRequest(client, {
        recipientUserId: recipient,
        title: 'Edit video',
        idempotencyKey: key,
      });
      expect(first.replayed).toBe(false);
    } finally {
      notificationFailure = null;
    }
    const retry = await service.createDirectWorkRequest(client, {
      recipientUserId: recipient,
      title: 'Edit video',
      idempotencyKey: key,
    });
    expect(retry.replayed).toBe(true);
    expect(
      await prisma.workRequest.count({ where: { senderUserId: client } }),
    ).toBe(1);
  });

  it('returns the existing attachment when a retry registers the same uploaded file', async () => {
    const { client, recipient } = await pair();
    const { workRequest } = await service.createDirectWorkRequest(client, {
      recipientUserId: recipient,
      title: 'Edit video',
      idempotencyKey: randomUUID(),
    });
    const file = await prisma.mediaAsset.create({
      data: {
        ownerId: client,
        bucket: 'work-requests',
        objectKey: `create/${randomUUID()}`,
        mimeType: 'application/pdf',
        byteSize: BigInt(10),
        purpose: 'work_request',
        status: 'ready',
      },
    });
    const dto = { mediaAssetId: file.id, originalFileName: 'brief.pdf' };
    const first = await service.addWorkRequestAttachment(
      client,
      workRequest.id,
      dto,
    );
    const retry = await service.addWorkRequestAttachment(
      client,
      workRequest.id,
      dto,
    );
    expect(retry.id).toBe(first.id);
    expect(
      await prisma.workRequestAttachment.count({
        where: { workRequestId: workRequest.id },
      }),
    ).toBe(1);
  });

  describe('a duplicate that misses the committed row', () => {
    async function sleepingPids(): Promise<number[]> {
      const rows = await prisma.$queryRaw<Array<{ pid: number }>>`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event = 'PgSleep'`;
      return rows.map((row) => row.pid);
    }
    async function blockedBy(holder: number): Promise<boolean> {
      const rows = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND ${holder}::int = ANY(pg_blocking_pids(pid))`;
      return (rows[0]?.n ?? 0) > 0;
    }
    async function poll<T>(probe: () => Promise<T | null | false>): Promise<T> {
      const started = Date.now();
      while (Date.now() - started < 5_000) {
        const found = await probe();
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('interleaving did not reach the expected state');
    }

    // Test-only: an inserted request titled 'race-hold' sleeps inside its
    // transaction, holding its uncommitted key.
    beforeAll(async () => {
      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION create_race_hold() RETURNS trigger AS $$
        BEGIN
          IF NEW.title = 'race-hold' THEN PERFORM pg_sleep(1); END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`);
      await prisma.$executeRawUnsafe(
        'DROP TRIGGER IF EXISTS create_race_hold ON work_requests',
      );
      await prisma.$executeRawUnsafe(
        'CREATE TRIGGER create_race_hold AFTER INSERT ON work_requests FOR EACH ROW EXECUTE FUNCTION create_race_hold()',
      );
    });

    afterAll(async () => {
      try {
        await prisma.$executeRawUnsafe(
          'DROP TRIGGER IF EXISTS create_race_hold ON work_requests',
        );
      } finally {
        await prisma.$executeRawUnsafe(
          'DROP FUNCTION IF EXISTS create_race_hold() CASCADE',
        );
      }
    });

    it('waits on the uncommitted key, then returns the winner without notifying again', async () => {
      const { client, recipient } = await pair();
      const dto = {
        recipientUserId: recipient,
        title: 'race-hold',
        idempotencyKey: randomUUID(),
      };
      const idle = new Set(await sleepingPids());
      const first = service.createDirectWorkRequest(client, dto);
      const holder = await poll(async () => {
        const fresh = (await sleepingPids()).filter((pid) => !idle.has(pid));
        return fresh.length === 1 ? fresh[0] : null;
      });
      const lookup = jest.spyOn(repo, 'findWorkRequestByCreationKey');
      const second = service.createDirectWorkRequest(client, dto);
      await poll(() => blockedBy(holder));
      const [a, b] = await Promise.all([first, second]);
      // The second caller's first lookup missed; it found the row only after the unique violation.
      expect(lookup).toHaveBeenCalledTimes(2);
      lookup.mockRestore();
      expect(a.replayed).toBe(false);
      expect(b).toMatchObject({
        replayed: true,
        workRequest: { id: a.workRequest.id },
      });
      const rows = await requestsFrom(client);
      expect(rows).toHaveLength(1);
      expect(createdEvents(rows)).toHaveLength(1);
      expect(notificationsFor(recipient)).toHaveLength(1);
    });
  });
});
