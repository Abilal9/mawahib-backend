import {
  ConflictException,
  GoneException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { assertAssetAttachable } from '../account-deletion/asset-attachment';
import { DeletionCleanupRunner } from '../account-deletion/deletion-cleanup.runner';
import { ReportsService } from '../reports/reports.service';
import { ReportQueueService } from '../staff/report-queue.service';
import { StoriesService } from './stories.service';
import { StoryCleanupRunner } from './story-cleanup.runner';
import { StoryStaffService } from './story-staff.service';

const databaseUrl = process.env.STORY_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

if (!databaseUrl) {
  it('uses a disposable database only when STORY_TEST_DATABASE_URL is set', () => {
    expect(databaseUrl).toBeUndefined();
  });
}

suite('stories on a disposable database', () => {
  if (!databaseUrl) return;
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const files = new Map<string, Buffer>();
  let signedReads = 0;
  const storage = {
    downloadObject: async (_bucket: string, key: string) => files.get(key) ?? null,
    createSignedReadUrl: async () => {
      signedReads += 1;
      throw new Error('stories must not mint a read URL');
    },
    removeStoredObject: async (_bucket: string, key: string) => {
      files.delete(key);
      return 'removed' as const;
    },
  };
  const stories = new StoriesService(prisma as never, storage as never);
  const staff = new StoryStaffService(prisma as never, storage as never);
  const reports = new ReportsService(prisma as never);
  const queue = new ReportQueueService(prisma as never, {} as never, staff);
  const cleanup = new StoryCleanupRunner(prisma as never, storage as never);
  const deletion = new DeletionCleanupRunner(prisma as never, storage as never);
  const actor = { issuer: 'https://staff.test', subjectId: randomUUID() };

  beforeAll(async () => {
    await prisma.staffMember.create({
      data: {
        issuer: actor.issuer,
        subjectId: actor.subjectId,
        role: 'operator',
        status: 'active',
        invitedEmail: 'stories-operator@staff.test',
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  function jpeg(size = 64) {
    const bytes = Buffer.alloc(size, 1);
    bytes[0] = 0xff;
    bytes[1] = 0xd8;
    bytes[2] = 0xff;
    return bytes;
  }

  async function person(label: string) {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        id,
        email: `${label}-${id}@stories.test`,
        accountType: 'talent',
        displayName: `Person ${label}`,
        username: `${label}-${id.slice(0, 8)}`,
      },
    });
    return id;
  }

  async function connect(left: string, right: string) {
    const [userLowId, userHighId] = [left, right].sort();
    await prisma.connection.create({ data: { id: randomUUID(), userLowId, userHighId } });
  }

  async function assetFor(ownerId: string, bytes = jpeg()) {
    const id = randomUUID();
    const objectKey = `${ownerId}/${id}.jpg`;
    files.set(objectKey, bytes);
    await prisma.mediaAsset.create({
      data: {
        id,
        ownerId,
        bucket: 'stories',
        objectKey,
        mimeType: 'image/jpeg',
        byteSize: bytes.length,
        purpose: 'story',
        status: 'pending',
        width: 1600,
        height: 900,
      },
    });
    return id;
  }

  async function publish(authorId: string, clientKey = `client-${randomUUID()}`) {
    const mediaAssetId = await assetFor(authorId);
    const result = await stories.publish(authorId, { mediaAssetId, clientKey });
    return { ...result, mediaAssetId, clientKey };
  }

  function shiftExpiry(id: string, remaining: string) {
    return prisma.$executeRawUnsafe(
      `UPDATE stories
       SET published_at = now() - interval '24 hours' + interval '${remaining}',
           expires_at = now() + interval '${remaining}'
       WHERE id = $1::uuid`,
      id,
    );
  }

  function exceptionCode(error: unknown) {
    if (!(error instanceof ConflictException) && !(error instanceof UnprocessableEntityException) && !(error instanceof NotFoundException) && !(error instanceof GoneException)) {
      return '';
    }
    const body = error.getResponse();
    return typeof body === 'object' && body && 'code' in body ? String((body as { code: string }).code) : '';
  }

  it('shows a story only to the author and a current mutual connection', async () => {
    const author = await person('author');
    const friend = await person('friend');
    const stranger = await person('stranger');
    await connect(author, friend);
    const published = await publish(author);

    const authorFeed = await stories.feed(author, undefined, 20);
    const friendFeed = await stories.feed(friend, undefined, 20);
    const strangerFeed = await stories.feed(stranger, undefined, 20);
    expect(authorFeed.authors.map((item) => item.user.id)).toContain(author);
    expect(friendFeed.authors.map((item) => item.user.id)).toContain(author);
    expect(strangerFeed.authors.map((item) => item.user.id)).not.toContain(author);
    expect(friendFeed.authors.find((item) => item.user.id === author)?.hasHidden).toBeUndefined();

    expect((await stories.listAuthor(friend, author)).items.map((item) => item.id)).toEqual([published.story.id]);
    expect((await stories.listAuthor(stranger, author)).items).toEqual([]);
    expect((await stories.readMedia(friend, published.story.id)).mimeType).toBe('image/jpeg');
    await expect(stories.readMedia(stranger, published.story.id)).rejects.toBeInstanceOf(NotFoundException);
    expect(signedReads).toBe(0);

    await prisma.connection.updateMany({
      where: { OR: [{ userLowId: author }, { userHighId: author }] },
      data: { endedAt: new Date() },
    });
    expect((await stories.listAuthor(friend, author)).items).toEqual([]);
    await prisma.connection.updateMany({
      where: { OR: [{ userLowId: author }, { userHighId: author }] },
      data: { endedAt: null },
    });
    expect((await stories.listAuthor(friend, author)).items).toHaveLength(1);

    await prisma.userBlock.create({
      data: { id: randomUUID(), blockerUserId: author, blockedUserId: friend },
    });
    expect((await stories.listAuthor(friend, author)).items).toEqual([]);
    await prisma.userBlock.updateMany({
      where: { blockerUserId: author, blockedUserId: friend, unblockedAt: null },
      data: { unblockedAt: new Date() },
    });
    expect((await stories.listAuthor(friend, author)).items).toHaveLength(1);

    await prisma.user.update({ where: { id: author }, data: { accountStatus: 'SUSPENDED' } });
    expect((await stories.listAuthor(friend, author)).items).toEqual([]);
    await prisma.user.update({ where: { id: author }, data: { accountStatus: 'ACTIVE' } });
    expect((await stories.listAuthor(friend, author)).items).toHaveLength(1);
  });

  it('expires on the database clock and stops a new media read', async () => {
    const author = await person('expiry');
    const published = await publish(author);
    await shiftExpiry(published.story.id, '1 second');
    expect((await stories.listAuthor(author, author)).items).toHaveLength(1);
    await shiftExpiry(published.story.id, '0 seconds');
    expect((await stories.listAuthor(author, author)).items).toEqual([]);
    await expect(stories.readMedia(author, published.story.id)).rejects.toBeInstanceOf(NotFoundException);
    expect(signedReads).toBe(0);
  });

  it('replays a client key, rejects a bad file without creating a story, and enforces the cap', async () => {
    const author = await person('publish');
    const first = await publish(author, 'client-same-key');
    const secondAsset = await assetFor(author);
    const replay = await stories.publish(author, { mediaAssetId: secondAsset, clientKey: 'client-same-key' });
    expect(replay).toMatchObject({ replayed: true, story: { id: first.story.id } });
    expect(await prisma.story.count({ where: { authorId: author } })).toBe(1);

    const heic = Buffer.alloc(16, 0);
    heic.write('ftyp', 4, 'ascii');
    heic.write('heic', 8, 'ascii');
    const badId = await assetFor(author, heic);
    await expect(stories.publish(author, { mediaAssetId: badId, clientKey: 'client-heic-file' })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(await prisma.story.count({ where: { mediaAssetId: badId } })).toBe(0);
    expect((await prisma.mediaAsset.findUnique({ where: { id: badId } }))?.status).toBe('failed');

    const missing = await assetFor(author);
    files.delete((await prisma.mediaAsset.findUniqueOrThrow({ where: { id: missing } })).objectKey);
    storage.downloadObject = async () => {
      throw new ServiceUnavailableException('storage down');
    };
    await expect(stories.publish(author, { mediaAssetId: missing, clientKey: 'client-storage-down' })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(await prisma.story.count({ where: { mediaAssetId: missing } })).toBe(0);
    expect((await prisma.mediaAsset.findUnique({ where: { id: missing } }))?.status).toBe('pending');
    storage.downloadObject = async (_bucket: string, key: string) => files.get(key) ?? null;

    await expect(prisma.$transaction((tx) => assertAssetAttachable(tx, [first.mediaAssetId]))).rejects.toMatchObject({
      response: { code: 'STORY_MEDIA_IN_USE' },
    });

    while ((await prisma.story.count({ where: { authorId: author, deletedAt: null } })) < 19) {
      await publish(author);
    }
    const [left, right] = await Promise.allSettled([publish(author), publish(author)]);
    const successes = [left, right].filter((item) => item.status === 'fulfilled');
    const failures = [left, right].filter((item) => item.status === 'rejected');
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(exceptionCode((failures[0] as PromiseRejectedResult).reason)).toBe('STORY_LIMIT_REACHED');
    await expect(publish(author)).rejects.toBeInstanceOf(ConflictException);
    expect(await prisma.story.count({ where: { authorId: author, deletedAt: null } })).toBe(20);
  });

  it('lets the author delete and keeps staff hide from overriding deletion or audience rules', async () => {
    const author = await person('owner');
    const friend = await person('viewer');
    await connect(author, friend);
    const published = await publish(author);
    await stories.remove(author, published.story.id);
    await stories.remove(author, published.story.id);
    expect((await stories.listAuthor(author, author)).items).toEqual([]);
    await expect(stories.readMedia(author, published.story.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(stories.remove(friend, published.story.id)).rejects.toBeInstanceOf(NotFoundException);

    const hiddenSource = await publish(author);
    await staff.change(actor, hiddenSource.story.id, { hidden: true, expectedVersion: 0, reason: 'Reviewing this photo' });
    const own = await stories.listAuthor(author, author);
    expect(own.items[0]?.staffHidden).toBe(true);
    expect((await stories.listAuthor(friend, author)).items).toEqual([]);
    await expect(stories.readMedia(friend, hiddenSource.story.id)).rejects.toBeInstanceOf(NotFoundException);
    await staff.change(actor, hiddenSource.story.id, { hidden: false, expectedVersion: 1, reason: 'Visible again' });
    expect((await stories.listAuthor(friend, author)).items).toHaveLength(1);

    await stories.remove(author, hiddenSource.story.id);
    await expect(
      staff.change(actor, hiddenSource.story.id, { hidden: true, expectedVersion: 2, reason: 'Cannot hide a deletion' }),
    ).rejects.toMatchObject({ response: { code: 'CONTENT_DELETED' } });
    const row = await prisma.story.findUniqueOrThrow({ where: { id: hiddenSource.story.id } });
    expect(row.deletedAt).toBeTruthy();
    await staff.change(actor, hiddenSource.story.id, { hidden: false, expectedVersion: 2, reason: 'Restore cannot undelete' });
    expect((await prisma.story.findUniqueOrThrow({ where: { id: hiddenSource.story.id } })).deletedAt).toBeTruthy();
  });

  it('protects reported evidence through resolution, reopening, and cleanup races', async () => {
    const author = await person('reported');
    const friend = await person('reporter');
    const other = await person('second');
    await connect(author, friend);
    await connect(author, other);
    const published = await publish(author);
    await expect(
      reports.submit(author, { targetType: 'story', targetId: published.story.id, reason: 'spam' }),
    ).rejects.toMatchObject({ response: { code: 'REPORT_OWN_CONTENT' } });
    await expect(
      reports.submit(await person('outsider'), { targetType: 'story', targetId: published.story.id, reason: 'spam' }),
    ).rejects.toMatchObject({ response: { code: 'REPORT_TARGET_UNAVAILABLE' } });

    const first = await reports.submit(friend, { targetType: 'story', targetId: published.story.id, reason: 'spam' });
    const second = await reports.submit(other, { targetType: 'story', targetId: published.story.id, reason: 'harassment' });
    await shiftExpiry(published.story.id, '-1 minute');
    await cleanup.runOnce(storage);
    expect((await prisma.story.findUniqueOrThrow({ where: { id: published.story.id } })).mediaRemovedAt).toBeNull();

    await queue.changeStatus(first.reportId, actor, { status: 'resolved', expectedStatus: 'open', note: 'First report closed' });
    const afterFirst = (await prisma.story.findUniqueOrThrow({ where: { id: published.story.id } })).evidenceRetainUntil;
    expect(afterFirst).toBeTruthy();
    await queue.changeStatus(second.reportId, actor, { status: 'dismissed', expectedStatus: 'open', note: 'Second report closed' });
    const afterSecond = (await prisma.story.findUniqueOrThrow({ where: { id: published.story.id } })).evidenceRetainUntil;
    expect(afterSecond!.getTime()).toBeGreaterThanOrEqual(afterFirst!.getTime());

    await stories.remove(author, published.story.id);
    expect((await prisma.story.findUniqueOrThrow({ where: { id: published.story.id } })).evidenceRetainUntil?.toISOString()).toBe(
      afterSecond!.toISOString(),
    );
    await cleanup.runOnce(storage);
    expect((await prisma.story.findUniqueOrThrow({ where: { id: published.story.id } })).mediaRemovedAt).toBeNull();

    await prisma.$executeRaw`
      UPDATE stories
      SET evidence_retain_until = now() - interval '1 second', cleanup_next_attempt_at = NULL
      WHERE id = ${published.story.id}::uuid
    `;
    await cleanup.runOnce(storage);
    const removed = await prisma.story.findUniqueOrThrow({ where: { id: published.story.id } });
    expect(removed.mediaRemovedAt).toBeTruthy();
    await queue.changeStatus(second.reportId, actor, { status: 'open', expectedStatus: 'dismissed', note: 'Reopened after removal' });
    expect((await prisma.story.findUniqueOrThrow({ where: { id: published.story.id } })).mediaRemovedAt).toBeTruthy();
    await expect(staff.readEvidence(published.story.id)).rejects.toBeInstanceOf(GoneException);

    const decision = await (deletion as unknown as {
      reserveUnreferenced(bucket: string, objectKey: string): Promise<string>;
    }).reserveUnreferenced('stories', (await prisma.mediaAsset.findUniqueOrThrow({ where: { id: published.mediaAssetId } })).objectKey);
    expect(decision).toBe('referenced');
    expect((await prisma.mediaAsset.findUniqueOrThrow({ where: { id: published.mediaAssetId } })).deletedAt).toBeTruthy();
  });

  it('removes an abandoned story upload and an unprotected expired story', async () => {
    const author = await person('cleanup');
    const abandoned = await assetFor(author);
    await prisma.$executeRaw`
      UPDATE media_assets SET created_at = now() - interval '7 hours' WHERE id = ${abandoned}::uuid
    `;
    const live = await publish(author);
    await shiftExpiry(live.story.id, '-1 hour');
    const kept = await publish(author);
    await reports.submit(
      await (async () => {
        const friend = await person('kept-friend');
        await connect(author, friend);
        return friend;
      })(),
      { targetType: 'story', targetId: kept.story.id, reason: 'other', details: 'Please review this photo' },
    );
    await shiftExpiry(kept.story.id, '-2 hours');
    await prisma.$executeRaw`UPDATE stories SET cleanup_next_attempt_at = NULL WHERE id = ${kept.story.id}::uuid`;

    await cleanup.runOnce(storage);
    expect(await prisma.mediaAsset.findUnique({ where: { id: abandoned } })).toBeNull();
    expect((await prisma.story.findUniqueOrThrow({ where: { id: live.story.id } })).mediaRemovedAt).toBeTruthy();
    expect((await prisma.story.findUniqueOrThrow({ where: { id: kept.story.id } })).mediaRemovedAt).toBeNull();
    expect((await prisma.story.findUniqueOrThrow({ where: { id: kept.story.id } })).cleanupNextAttemptAt).toBeTruthy();
  });

  it('keeps story tables private to the database owner', async () => {
    const [security] = await prisma.$queryRaw<Array<{ relrowsecurity: boolean }>>`
      SELECT relrowsecurity FROM pg_class WHERE relname = 'stories'
    `;
    const policies = await prisma.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::int AS count FROM pg_policies WHERE tablename = 'stories'
    `;
    const indexes = await prisma.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes
      WHERE indexname IN ('stories_author_live_idx', 'stories_cleanup_pending_idx', 'content_reports_story_open_idx')
    `;
    expect(security.relrowsecurity).toBe(true);
    expect(policies[0].count).toBe(0);
    expect(indexes.map((row) => row.indexname).sort()).toEqual([
      'content_reports_story_open_idx',
      'stories_author_live_idx',
      'stories_cleanup_pending_idx',
    ]);
  });

  it('records unique views, rings, ordering, and author-only viewer lists', async () => {
    const author = await person('view-author');
    const first = await person('view-first');
    const second = await person('view-second');
    const stranger = await person('view-stranger');
    await connect(author, first);
    await connect(author, second);

    const older = await publish(author);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newer = await publish(author);

    await expect(stories.recordView(author, newer.story.id)).resolves.toBeUndefined();
    expect(await prisma.storyView.count({ where: { storyId: newer.story.id } })).toBe(0);

    await stories.recordView(first, older.story.id);
    await stories.recordView(first, older.story.id);
    expect(await prisma.storyView.count({ where: { storyId: older.story.id, viewerId: first } })).toBe(1);

    await expect(stories.recordView(stranger, older.story.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(stories.listViewers(first, older.story.id, undefined, 20)).rejects.toBeInstanceOf(NotFoundException);

    const partial = await stories.feed(first, undefined, 20);
    const authorCard = partial.authors.find((item) => item.user.id === author);
    expect(authorCard?.hasUnviewed).toBe(true);

    await stories.recordView(first, newer.story.id);
    const complete = await stories.feed(first, undefined, 20);
    expect(complete.authors.find((item) => item.user.id === author)?.hasUnviewed).toBe(false);

    const authorList = await stories.listAuthor(author, author);
    expect(authorList.items.find((item) => item.id === older.story.id)?.viewCount).toBe(1);
    expect(authorList.items.find((item) => item.id === older.story.id)?.viewedByMe).toBeUndefined();

    const viewers = await stories.listViewers(author, older.story.id, undefined, 20);
    expect(viewers.viewCount).toBe(1);
    expect(viewers.items[0]?.user.id).toBe(first);
    expect(viewers.items[0]?.user.profileNavigable).toBe(true);

    await prisma.user.update({
      where: { id: first },
      data: { deletedAt: new Date(), displayName: 'Deleted user' },
    });
    const deletedViewers = await stories.listViewers(author, older.story.id, undefined, 20);
    expect(deletedViewers.items[0]?.user.displayName).toBe('Deleted user');
    expect(deletedViewers.items[0]?.user.avatarUrl).toBeNull();
    expect(deletedViewers.items[0]?.user.deleted).toBe(true);
    expect(deletedViewers.items[0]?.user.profileNavigable).toBe(false);

    await stories.remove(author, older.story.id);
    expect(await prisma.storyView.count({ where: { storyId: older.story.id } })).toBe(0);

    await shiftExpiry(newer.story.id, '-1 minute');
    await stories.recordView(second, newer.story.id).catch(() => undefined);
    await cleanup.runOnce(storage);
    expect(await prisma.storyView.count({ where: { storyId: newer.story.id } })).toBe(0);
  });

  it('orders fully viewed authors after unviewed with deterministic completion order', async () => {
    const me = await person('order-me');
    const early = await person('order-early');
    const late = await person('order-late');
    const fresh = await person('order-fresh');
    await connect(me, early);
    await connect(me, late);
    await connect(me, fresh);

    const earlyStory = await publish(early);
    const lateStory = await publish(late);
    const freshStory = await publish(fresh);
    expect(freshStory.story.id).toBeTruthy();

    await stories.recordView(me, earlyStory.story.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await stories.recordView(me, lateStory.story.id);

    // Left→right: unseen first, then viewed by completion time (earliest left, latest right).
    const feed = await stories.feed(me, undefined, 20);
    const ids = feed.authors.filter((item) => !item.isSelf).map((item) => item.user.id);
    expect(ids[0]).toBe(fresh);
    expect(ids.slice(1)).toEqual([early, late]);
    expect(feed.authors.find((item) => item.user.id === fresh)?.hasUnviewed).toBe(true);
    expect(feed.authors.find((item) => item.user.id === early)?.hasUnviewed).toBe(false);

    const again = await publish(early);
    const restored = await stories.feed(me, undefined, 20);
    expect(restored.authors.find((item) => item.user.id === early)?.hasUnviewed).toBe(true);
    expect(restored.authors.filter((item) => !item.isSelf).map((item) => item.user.id)[0]).toBe(
      early,
    );
    expect(again.story.id).toBeTruthy();
  });

  it('continues feed pagination after a self-only page and pages equal viewer timestamps', async () => {
    const me = await person('page-me');
    const peer = await person('page-peer');
    await connect(me, peer);
    await publish(me);
    const peerStory = await publish(peer);

    const first = await stories.feed(me, undefined, 1);
    expect(first.authors).toHaveLength(1);
    expect(first.authors[0]?.isSelf).toBe(true);
    expect(first.nextCursor).toBeTruthy();

    const second = await stories.feed(me, first.nextCursor ?? undefined, 10);
    expect(second.authors.some((item) => item.user.id === peer)).toBe(true);
    expect(second.authors.every((item) => !item.isSelf)).toBe(true);

    const other = await person('page-other');
    await connect(me, other);
    await stories.recordView(peer, (await publish(me)).story.id);
    // Force equal viewed_at for stable keyset pagination.
    const storyId = peerStory.story.id;
    await stories.recordView(other, storyId).catch(async () => {
      // other is not connected to peer; use me's story viewers instead
    });
    const mine = await publish(me);
    await stories.recordView(peer, mine.story.id);
    await stories.recordView(other, mine.story.id);
    await prisma.$executeRaw`
      UPDATE story_views
      SET viewed_at = date_trunc('milliseconds', timestamptz '2026-01-01 00:00:00+00')
      WHERE story_id = ${mine.story.id}::uuid
    `;
    const pageOne = await stories.listViewers(me, mine.story.id, undefined, 1);
    expect(pageOne.items).toHaveLength(1);
    expect(pageOne.hasMore).toBe(true);
    const pageTwo = await stories.listViewers(me, mine.story.id, pageOne.nextCursor ?? undefined, 1);
    expect(pageTwo.items).toHaveLength(1);
    expect(pageTwo.items[0]?.user.id).not.toBe(pageOne.items[0]?.user.id);
    expect(new Set([pageOne.items[0]?.user.id, pageTwo.items[0]?.user.id]).size).toBe(2);

    await Promise.all([
      stories.recordView(me, peerStory.story.id),
      stories.recordView(me, peerStory.story.id),
      stories.recordView(me, peerStory.story.id),
    ]);
    expect(
      await prisma.storyView.count({ where: { storyId: peerStory.story.id, viewerId: me } }),
    ).toBe(1);
    await expect(stories.recordView(peer, peerStory.story.id)).resolves.toBeUndefined();
    expect(
      await prisma.storyView.count({ where: { storyId: peerStory.story.id, viewerId: peer } }),
    ).toBe(0);
  });

});
