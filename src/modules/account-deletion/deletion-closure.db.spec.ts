import { PrismaClient } from '@prisma/client';
import { DeletionCleanupRunner } from './deletion-cleanup.runner';
import { DeletionClosureService } from './deletion-closure.service';
import { DeletionEligibilityService } from './deletion-eligibility.service';
import { refuseNewObligation } from './deletion-obligation';
import { REVIEW_WINDOW_MS } from '../reviews/review-window';

/** Completed engagements must carry both timestamps (work_engagements_completed_timestamps_check). */
function completedTimestamps(completedAt = new Date()) {
  return { completedAt, reviewWindowClosesAt: new Date(completedAt.getTime() + REVIEW_WINDOW_MS) };
}

const databaseUrl = localClosureDatabaseUrl(process.env.DELETION_CLOSURE_DATABASE_URL);

function localClosureDatabaseUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let hostname = '';
  let database = '';
  try {
    const parsed = new URL(value);
    hostname = parsed.hostname;
    database = parsed.pathname.replace(/^\//, '');
  } catch {
    throw new Error('DELETION_CLOSURE_DATABASE_URL is not a valid database URL.');
  }
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
    throw new Error('DELETION_CLOSURE_DATABASE_URL must point at a local disposable database.');
  }
  if (!/(race|test|tests|suites?|disposable|scratch)$/i.test(database)) {
    throw new Error('DELETION_CLOSURE_DATABASE_URL must name a disposable database (…_test, …_race, …_suites).');
  }
  return value;
}

describe('account closure on disposable postgres', () => {
  if (!databaseUrl) {
    it.skip('requires DELETION_CLOSURE_DATABASE_URL', () => undefined);
    return;
  }

  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const eligibility = new DeletionEligibilityService(prisma as never);
  const closure = new DeletionClosureService(prisma as never, eligibility);
  const removed: string[] = [];
  const deletedAuth: string[] = [];
  const runner = new DeletionCleanupRunner(prisma as never, {
    deleteAuthUser: async (userId: string) => {
      deletedAuth.push(userId);
      return 'missing';
    },
    removeStoredObject: async (bucket: string, objectKey: string) => {
      removed.push(`${bucket}/${objectKey}`);
      return 'removed';
    },
  } as never);

  beforeAll(async () => {
    process.env.ACCOUNT_DELETION_CLOSURE_ENABLED = 'true';
    await prisma.$connect();
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION account_deletion_audit_fail() RETURNS trigger AS $$
      BEGIN
        IF NEW.reason = 'force-audit-fail' THEN
          RAISE EXCEPTION 'audit failed';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER account_deletion_audit_fail
      BEFORE INSERT ON staff_audit_events
      FOR EACH ROW EXECUTE FUNCTION account_deletion_audit_fail()
    `);
  });

  afterAll(async () => {
    try {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS account_deletion_audit_fail ON staff_audit_events`);
    } finally {
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS account_deletion_audit_fail() CASCADE');
      await prisma.$disconnect();
    }
  });

  async function person(status: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE') {
    const id = crypto.randomUUID();
    const email = `synthetic-${id}@example.test`;
    await prisma.user.create({
      data: {
        id,
        email,
        accountType: 'talent',
        displayName: 'Synthetic Person',
        username: `u${id.replaceAll('-', '').slice(0, 20)}`,
        accountStatus: status,
        profile: { create: { bio: 'private bio', phoneE164: `+1555${id.replaceAll('-', '').slice(0, 7)}`, phoneVerified: true } },
      },
    });
    return { id, email };
  }

  async function staff(linkedProductUserId?: string) {
    const id = crypto.randomUUID();
    const subjectId = crypto.randomUUID();
    await prisma.staffMember.create({
      data: {
        id,
        issuer: 'https://staff.example',
        subjectId,
        status: 'active',
        role: 'operator',
        linkedProductUserId,
      },
    });
    return { id, subjectId, issuer: 'https://staff.example' };
  }

  it('closes an eligible account once, frees identity, and retries cleanup by the original id', async () => {
    const subject = await person();
    const other = await person();
    await prisma.userSkill.create({ data: { userId: subject.id, skill: 'Design' } });
    await prisma.post.create({ data: { authorId: subject.id, text: 'personal post' } });
    const engagement = await prisma.workEngagement.create({
      data: {
        clientId: other.id,
        providerId: subject.id,
        title: 'Finished work',
        status: 'completed',
        source: 'direct',
        ...completedTimestamps(),
      },
    });
    const review = await prisma.engagementReview.create({
      data: {
        engagementId: engagement.id,
        reviewerId: other.id,
        revieweeId: subject.id,
        rating: 5,
        body: 'private review text',
      },
    });
    const conversation = await prisma.conversation.create({
      data: { type: 'work', workEngagementId: engagement.id },
    });
    await prisma.conversationParticipant.createMany({
      data: [
        { conversationId: conversation.id, userId: subject.id },
        { conversationId: conversation.id, userId: other.id },
      ],
    });
    const kept = await prisma.mediaAsset.create({
      data: {
        ownerId: subject.id,
        bucket: 'chat',
        objectKey: `${subject.id}/kept-chat.jpg`,
        mimeType: 'image/jpeg',
        byteSize: 10,
        purpose: 'message',
        status: 'ready',
      },
    });
    const personal = await prisma.mediaAsset.create({
      data: {
        ownerId: subject.id,
        bucket: 'avatars',
        objectKey: `${subject.id}/avatar.jpg`,
        mimeType: 'image/jpeg',
        byteSize: 10,
        purpose: 'avatar',
        status: 'ready',
      },
    });
    const message = await prisma.message.create({
      data: { conversationId: conversation.id, senderId: subject.id, body: 'kept message text' },
    });
    await prisma.messageAttachment.create({
      data: { messageId: message.id, mediaAssetId: kept.id },
    });
    await prisma.notification.create({
      data: {
        recipientId: other.id,
        actorId: subject.id,
        type: 'system',
        title: 'Synthetic Person sent a note',
        body: 'Synthetic Person is here',
      },
    });
    await prisma.accountDeletionRequest.create({
      data: { userId: subject.id, status: 'pending', selfRequestedAt: new Date(), selfIdempotencyKey: 'self' },
    });

    const key = `close-${subject.id}`;
    const first = await closure.confirmSelf(subject.id, key, Date.now() / 1000, 'Delete this account');
    const replay = await closure.confirmSelf(subject.id, key, Date.now() / 1000, 'Delete this account');
    expect(first.outcome).toBe('closed');
    expect(replay.outcome).toBe('replayed');

    const tombstone = await prisma.user.findUniqueOrThrow({ where: { id: subject.id }, include: { profile: true } });
    expect(tombstone.deletedAt).not.toBeNull();
    expect(tombstone.email).toBe(`deleted+${subject.id}@invalid.mawahib`);
    expect(tombstone.displayName).toBe('Deleted user');
    expect(tombstone.profile?.bio).toBe('');
    expect(tombstone.profile?.phoneE164).toBeNull();
    expect(await prisma.post.count({ where: { authorId: subject.id } })).toBe(0);
    expect(await prisma.engagementReview.count({ where: { id: review.id } })).toBe(0);
    expect(await prisma.userSkill.count({ where: { userId: subject.id } })).toBe(0);
    const archived = await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
    expect(archived.archivedAt).not.toBeNull();
    expect((await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).body).toBe('kept message text');
    const note = await prisma.notification.findFirstOrThrow({ where: { recipientId: other.id } });
    expect(note.title).not.toContain('Synthetic Person');
    const tasks = await prisma.accountDeletionCleanupTask.findMany({ where: { userId: subject.id } });
    expect(tasks.map((task) => task.kind).sort()).toEqual(['auth_user', 'completion_email', 'storage_object']);
    expect(tasks.find((task) => task.kind === 'storage_object')?.objectKey).toBe(personal.objectKey);
    expect(tasks.some((task) => task.objectKey === kept.objectKey)).toBe(false);
    const request = await prisma.accountDeletionRequest.findFirstOrThrow({ where: { userId: subject.id } });
    expect(request.completionEmail).toBe(subject.email);
    expect(request.status).toBe('closed');

    await expect(closure.confirmSelf(subject.id, 'close-2', Date.now() / 1000, 'Delete this account')).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'ACCOUNT_UNAVAILABLE' }) as object,
    });
    await expect(prisma.$transaction((tx) => refuseNewObligation(tx, [subject.id, other.id]))).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'ACCOUNT_UNAVAILABLE' }) as object,
    });

    const reborn = await prisma.user.create({
      data: {
        id: crypto.randomUUID(),
        email: subject.email,
        accountType: 'talent',
        displayName: 'New Person',
        username: `n${subject.id.replaceAll('-', '').slice(0, 20)}`,
      },
    });
    expect(reborn.id).not.toBe(subject.id);

    // runOnce claims the oldest due task database-wide; drain everything due now.
    const now = new Date();
    const due = await prisma.accountDeletionCleanupTask.count({
      where: { status: 'pending', OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
    });
    for (let pass = 0; pass < due; pass += 1) await runner.runOnce();
    const subjectTasks = await prisma.accountDeletionCleanupTask.findMany({
      where: { userId: subject.id, kind: { in: ['auth_user', 'storage_object'] } },
    });
    expect(subjectTasks.map((task) => task.status)).toEqual(['succeeded', 'succeeded']);
    expect(deletedAuth.filter((id) => id === subject.id)).toEqual([subject.id]);
    expect(deletedAuth).not.toContain(reborn.id);
    expect(removed.filter((key) => key.includes(subject.id))).toEqual([`avatars/${subject.id}/avatar.jpg`]);
    expect(removed).not.toContain(`chat/${kept.objectKey}`);
    const emailTask = await prisma.accountDeletionCleanupTask.findFirstOrThrow({
      where: { userId: subject.id, kind: 'completion_email' },
    });
    expect(emailTask.status).toBe('pending');
    expect(emailTask.lastError).toBe('mail_transport_not_configured');
    const retained = await prisma.accountDeletionRequest.findFirstOrThrow({ where: { userId: subject.id } });
    expect(retained.completionEmail).toBe(subject.email);
    expect(retained.completionEmailExpiresAt).toBeNull();
    expect(await prisma.user.findUnique({ where: { id: reborn.id } })).not.toBeNull();
  });

  it('refuses unresolved work and a succeeded payment without a snapshot, then keeps a real snapshot', async () => {
    const subject = await person();
    const other = await person();
    const blocked = await prisma.workEngagement.create({
      data: { clientId: other.id, providerId: subject.id, title: 'Open work', status: 'in_progress', source: 'direct' },
    });
    await prisma.accountDeletionRequest.create({
      data: { userId: subject.id, status: 'pending', selfRequestedAt: new Date() },
    });
    await expect(closure.confirmSelf(subject.id, `blocked-${subject.id}`, Date.now() / 1000, 'Delete this account')).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'DELETION_BLOCKED' }) as object,
    });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: subject.id } })).deletedAt).toBeNull();
    await prisma.workEngagement.update({ where: { id: blocked.id }, data: { status: 'completed', ...completedTimestamps() } });
    await prisma.payment.create({
      data: {
        engagementId: blocked.id,
        payerUserId: other.id,
        payeeUserId: subject.id,
        amount: '25.00',
        currency: 'SAR',
        method: 'card',
        status: 'succeeded',
        idempotencyKey: `pay-${blocked.id}`,
      },
    });
    await expect(closure.confirmSelf(subject.id, `no-snapshot-${subject.id}`, Date.now() / 1000, 'Delete this account')).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'DELETION_BLOCKED',
        blockers: [expect.objectContaining({ code: 'invoice_snapshot_unavailable' })],
      }) as object,
    });
    const payment = await prisma.payment.findFirstOrThrow({ where: { engagementId: blocked.id } });
    await prisma.invoice.create({
      data: {
        engagementId: blocked.id,
        paymentId: payment.id,
        invoiceNumber: `INV-${blocked.id}`,
        currency: 'SAR',
        subtotal: '25.00',
        total: '25.00',
        payerDisplayName: 'Other',
        payeeDisplayName: 'Synthetic Person',
        description: 'Finished work',
        paymentReference: '',
      },
    });
    await closure.confirmSelf(subject.id, `with-snapshot-${subject.id}`, Date.now() / 1000, 'Delete this account');
    expect(await prisma.invoice.count({ where: { paymentId: payment.id } })).toBe(1);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: other.id } })).deletedAt).toBeNull();
  });

  it('lets staff close a suspended account, rejects linked-self, and rolls back when the audit fails', async () => {
    const subject = await person('SUSPENDED');
    const operator = await staff();
    const linked = await staff(subject.id);
    await expect(
      closure.confirmStaff(linked, subject.id, {
        reason: 'Terms',
        confirmedEmail: subject.email,
        idempotencyKey: `linked-${subject.id}`,
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'SELF_ACTION_FORBIDDEN' }) as object,
    });
    await expect(
      closure.confirmStaff(operator, subject.id, {
        reason: 'force-audit-fail',
        confirmedEmail: subject.email,
        idempotencyKey: `audit-fail-${subject.id}`,
      }),
    ).rejects.toThrow('audit failed');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: subject.id } })).deletedAt).toBeNull();
    expect(await prisma.accountDeletionRequest.count({ where: { userId: subject.id } })).toBe(0);
    await closure.confirmStaff(operator, subject.id, {
      reason: 'Terms violation',
      confirmedEmail: subject.email,
      idempotencyKey: `staff-close-${subject.id}`,
    });
    const closed = await prisma.user.findUniqueOrThrow({ where: { id: subject.id } });
    expect(closed.deletedAt).not.toBeNull();
    expect(closed.accountStatus).toBe('SUSPENDED');
    const audit = await prisma.staffAuditEvent.findFirstOrThrow({
      where: { targetAccountId: subject.id, action: 'account_deleted' },
    });
    expect(audit.actorStaffMemberId).toBe(operator.id);
    expect(await prisma.staffMember.count({ where: { id: operator.id } })).toBe(1);
  });

  it('does not delete a referenced object and drops an expired unsent address', async () => {
    const subject = await person();
    const request = await prisma.accountDeletionRequest.create({
      data: {
        userId: subject.id,
        status: 'closed',
        closedAt: new Date(),
        completionEmail: subject.email,
        completionEmailExpiresAt: new Date(Date.now() - 1000),
        closureIdempotencyKey: `expired-${subject.id}`,
      },
    });
    const asset = await prisma.mediaAsset.create({
      data: {
        ownerId: subject.id,
        bucket: 'invoices',
        objectKey: `${subject.id}/invoice.pdf`,
        mimeType: 'application/pdf',
        byteSize: 10,
        purpose: 'invoice',
        status: 'ready',
        deletedAt: new Date(),
      },
    });
    const engagement = await prisma.workEngagement.create({
      data: { clientId: subject.id, providerId: (await person()).id, title: 'Paid', status: 'completed', source: 'direct', ...completedTimestamps() },
    });
    const payment = await prisma.payment.create({
      data: {
        engagementId: engagement.id,
        payerUserId: subject.id,
        payeeUserId: engagement.providerId,
        amount: '10.00',
        currency: 'SAR',
        method: 'card',
        status: 'succeeded',
        idempotencyKey: `invoice-${subject.id}`,
      },
    });
    await prisma.invoice.create({
      data: {
        engagementId: engagement.id,
        paymentId: payment.id,
        invoiceNumber: `PDF-${subject.id}`,
        currency: 'SAR',
        subtotal: '10.00',
        total: '10.00',
        documentMediaAssetId: asset.id,
        payerDisplayName: 'Payer',
        payeeDisplayName: 'Payee',
        description: 'Paid',
        paymentReference: '',
      },
    });
    await prisma.accountDeletionCleanupTask.create({
      data: { requestId: request.id, userId: subject.id, kind: 'storage_object', bucket: 'invoices', objectKey: asset.objectKey },
    });
    await prisma.accountDeletionCleanupTask.create({
      data: { requestId: request.id, userId: subject.id, kind: 'completion_email' },
    });
    await prisma.accountDeletionCleanupTask.updateMany({
      where: { userId: { not: subject.id }, status: 'pending' },
      data: { nextAttemptAt: new Date(Date.now() + 24 * 60 * 60 * 1000) },
    });
    const sent: string[] = [];
    const before = removed.length;
    const capture = {
      send: async (input: { to: string; idempotencyKey: string }) => {
        sent.push(input.idempotencyKey);
        return 'accepted' as const;
      },
    };
    await runner.runOnce(undefined, capture);
    await runner.runOnce(undefined, capture);
    expect(removed.length).toBe(before);
    expect(sent).toEqual([]);
    const storage = await prisma.accountDeletionCleanupTask.findFirstOrThrow({
      where: { userId: subject.id, kind: 'storage_object' },
    });
    expect(storage.status).toBe('succeeded');
    expect(storage.lastError).toBe('reference_retained');
    expect((await prisma.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } })).deletedAt).toBeNull();
    const email = await prisma.accountDeletionCleanupTask.findFirstOrThrow({
      where: { userId: subject.id, kind: 'completion_email' },
    });
    expect(email.lastError).toBe('window_elapsed_unsent');
    expect((await prisma.accountDeletionRequest.findUniqueOrThrow({ where: { id: request.id } })).completionEmail).toBeNull();
  });

  it('erases listing and service copy and sends completion mail only after cleanup', async () => {
    const subject = await person();
    const other = await person();
    const keptListing = await prisma.jobListing.create({
      data: {
        posterId: subject.id,
        title: 'Private role',
        companyName: 'Private company',
        employmentType: 'gig',
        location: 'Riyadh',
        description: 'Personal listing description',
        skills: ['Private skill'],
      },
    });
    await prisma.jobApplication.create({
      data: { listingId: keptListing.id, applicantId: other.id, coverLetter: 'Applicant history' },
    });
    await prisma.jobListing.create({
      data: {
        posterId: subject.id,
        title: 'Unused role',
        employmentType: 'gig',
        location: 'Jeddah',
        description: 'Unused description',
      },
    });
    const keptService = await prisma.serviceOffering.create({
      data: { userId: subject.id, title: 'Private service', description: 'Personal service description' },
    });
    const keptImage = await prisma.mediaAsset.create({
      data: {
        ownerId: subject.id,
        bucket: 'services',
        objectKey: `${subject.id}/service.jpg`,
        mimeType: 'image/jpeg',
        byteSize: 10,
        purpose: 'service',
        status: 'ready',
      },
    });
    await prisma.serviceMedia.create({
      data: { offeringId: keptService.id, mediaAssetId: keptImage.id, position: 0 },
    });
    await prisma.workEngagement.create({
      data: {
        clientId: other.id,
        providerId: subject.id,
        serviceOfferingId: keptService.id,
        title: 'Finished service work',
        status: 'completed',
        source: 'service_request',
        ...completedTimestamps(),
      },
    });
    const freeService = await prisma.serviceOffering.create({
      data: { userId: subject.id, title: 'Unused service', description: 'Also personal' },
    });
    await prisma.accountDeletionRequest.create({
      data: { userId: subject.id, status: 'pending', selfRequestedAt: new Date() },
    });
    await closure.confirmSelf(subject.id, `content-${subject.id}`, Date.now() / 1000, 'Delete this account');

    const listing = await prisma.jobListing.findUniqueOrThrow({ where: { id: keptListing.id } });
    expect(listing.title).toBe('Removed listing');
    expect(listing.description).toBe('');
    expect(listing.companyName).toBeNull();
    expect(listing.skills).toEqual([]);
    expect(await prisma.jobApplication.count({ where: { listingId: keptListing.id } })).toBe(1);
    expect(await prisma.jobListing.count({ where: { posterId: subject.id, title: 'Unused role' } })).toBe(0);
    const service = await prisma.serviceOffering.findUniqueOrThrow({ where: { id: keptService.id } });
    expect(service.title).toBe('Removed service');
    expect(service.description).toBe('');
    expect(service.status).toBe('archived');
    expect(await prisma.serviceMedia.count({ where: { offeringId: keptService.id } })).toBe(0);
    expect(await prisma.serviceOffering.count({ where: { id: freeService.id } })).toBe(0);
    const work = await prisma.workEngagement.findFirstOrThrow({ where: { serviceOfferingId: keptService.id } });
    expect(work.title).toBe('Finished service work');
    const fileTask = await prisma.accountDeletionCleanupTask.findFirstOrThrow({
      where: { userId: subject.id, kind: 'storage_object', objectKey: keptImage.objectKey },
    });
    expect(fileTask.bucket).toBe('services');

    await prisma.accountDeletionCleanupTask.updateMany({
      where: { userId: { not: subject.id }, status: 'pending' },
      data: { nextAttemptAt: new Date(Date.now() + 24 * 60 * 60 * 1000) },
    });
    const sent: string[] = [];
    let attempts = 0;
    const capture = {
      send: async (input: { to: string; idempotencyKey: string }) => {
        sent.push(input.idempotencyKey);
        attempts += 1;
        if (input.to !== subject.email) throw new Error('wrong destination');
        return attempts === 1 ? 'retry' as const : 'accepted' as const;
      },
    };
    for (let step = 0; step < 6; step += 1) {
      const email = await prisma.accountDeletionCleanupTask.findFirstOrThrow({
        where: { userId: subject.id, kind: 'completion_email' },
      });
      if (email.status === 'succeeded') break;
      if (email.nextAttemptAt && email.nextAttemptAt.getTime() > Date.now()) {
        await prisma.accountDeletionCleanupTask.update({
          where: { id: email.id },
          data: { nextAttemptAt: new Date(), claimedAt: null, claimToken: null },
        });
      }
      await runner.runOnce(undefined, capture);
    }
    const emailTask = await prisma.accountDeletionCleanupTask.findFirstOrThrow({
      where: { userId: subject.id, kind: 'completion_email' },
    });
    expect(emailTask.status).toBe('succeeded');
    expect(emailTask.lastError).toBe('provider_accepted');
    expect(sent).toHaveLength(2);
    expect(new Set(sent).size).toBe(1);
    expect((await prisma.accountDeletionRequest.findFirstOrThrow({ where: { userId: subject.id } })).completionEmail).toBeNull();
    const authTask = await prisma.accountDeletionCleanupTask.findFirstOrThrow({
      where: { userId: subject.id, kind: 'auth_user' },
    });
    expect(authTask.status).toBe('succeeded');
    expect(await prisma.user.count({ where: { email: subject.email } })).toBe(0);
  });

  it('updates only the deleted actor’s notifications and rolls the closure back on failure', async () => {
    const subject = await person();
    const other = await person();
    const bystander = await person();
    const engagement = await prisma.workEngagement.create({
      data: {
        clientId: other.id,
        providerId: subject.id,
        title: 'Shared history',
        status: 'completed',
        source: 'direct',
        ...completedTimestamps(),
      },
    });
    const payment = await prisma.payment.create({
      data: {
        engagementId: engagement.id,
        payerUserId: other.id,
        payeeUserId: subject.id,
        amount: '40.00',
        currency: 'SAR',
        method: 'card',
        status: 'succeeded',
        idempotencyKey: `shared-pay-${subject.id}`,
        succeededAt: new Date(),
      },
    });
    const invoice = await prisma.invoice.create({
      data: {
        engagementId: engagement.id,
        paymentId: payment.id,
        invoiceNumber: `INV-SHARED-${subject.id.slice(0, 8)}`,
        currency: 'SAR',
        subtotal: '40.00',
        total: '40.00',
        status: 'generated',
        payerDisplayName: 'Other',
        payeeDisplayName: 'Synthetic Person',
        description: 'Shared history',
        paymentReference: '',
      },
    });
    await prisma.engagementReview.create({
      data: {
        engagementId: engagement.id,
        reviewerId: subject.id,
        revieweeId: other.id,
        rating: 4,
        body: 'written by subject',
      },
    });
    const conversation = await prisma.conversation.create({
      data: { type: 'work', workEngagementId: engagement.id },
    });
    await prisma.conversationParticipant.createMany({
      data: [
        { conversationId: conversation.id, userId: subject.id },
        { conversationId: conversation.id, userId: other.id },
      ],
    });
    const kept = await prisma.mediaAsset.create({
      data: {
        ownerId: subject.id,
        bucket: 'chat',
        objectKey: `${subject.id}/shared-chat.jpg`,
        mimeType: 'image/jpeg',
        byteSize: 10,
        purpose: 'message',
        status: 'ready',
      },
    });
    const message = await prisma.message.create({
      data: { conversationId: conversation.id, senderId: subject.id, body: 'shared message' },
    });
    await prisma.messageAttachment.create({
      data: { messageId: message.id, mediaAssetId: kept.id },
    });
    const actorNote = await prisma.notification.create({
      data: {
        recipientId: other.id,
        actorId: subject.id,
        type: 'system',
        title: 'Synthetic Person replied',
        body: `Hello ${subject.id.slice(0, 4)}`,
      },
    });
    const username = (await prisma.user.findUniqueOrThrow({ where: { id: subject.id } })).username;
    await prisma.notification.update({
      where: { id: actorNote.id },
      data: { body: `Hello ${username}` },
    });
    const inbox = await prisma.notification.create({
      data: {
        recipientId: subject.id,
        actorId: other.id,
        type: 'system',
        title: 'For the subject only',
        body: 'inbox',
      },
    });
    const unrelated = await prisma.notification.create({
      data: {
        recipientId: bystander.id,
        actorId: other.id,
        type: 'system',
        title: 'Synthetic Person replied',
        body: `Hello ${username}`,
      },
    });
    await prisma.accountDeletionRequest.create({
      data: { userId: subject.id, status: 'pending', selfRequestedAt: new Date(), selfIdempotencyKey: `req-${subject.id}` },
    });

    const key = `shared-${subject.id}`;
    const closed = await closure.confirmSelf(subject.id, key, Date.now() / 1000, 'Delete this account');
    const replay = await closure.confirmSelf(subject.id, key, Date.now() / 1000, 'Delete this account');
    expect(closed.outcome).toBe('closed');
    expect(replay.outcome).toBe('replayed');

    const scrubbed = await prisma.notification.findUniqueOrThrow({ where: { id: actorNote.id } });
    expect(scrubbed.recipientId).toBe(other.id);
    expect(scrubbed.actorId).toBe(subject.id);
    expect(scrubbed.title).toBe('Deleted user replied');
    expect(scrubbed.body).toBe('Hello Deleted user');
    expect(await prisma.notification.findUnique({ where: { id: inbox.id } })).toBeNull();
    const untouched = await prisma.notification.findUniqueOrThrow({ where: { id: unrelated.id } });
    expect(untouched.title).toBe('Synthetic Person replied');
    expect(untouched.body).toBe(`Hello ${username}`);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).body).toBe('shared message');
    expect(await prisma.messageAttachment.count({ where: { messageId: message.id, mediaAssetId: kept.id } })).toBe(1);
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } })).archivedAt).not.toBeNull();
    expect(await prisma.engagementReview.count({ where: { engagementId: engagement.id } })).toBe(0);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('succeeded');
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe('generated');
    expect(await prisma.accountDeletionCleanupTask.count({ where: { userId: subject.id } })).toBe(2);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: other.id } })).deletedAt).toBeNull();

    const doomed = await person('SUSPENDED');
    const doomedNote = await prisma.notification.create({
      data: {
        recipientId: other.id,
        actorId: doomed.id,
        type: 'system',
        title: 'Synthetic Person must remain',
        body: 'unchanged',
      },
    });
    const operator = await staff();
    await expect(
      closure.confirmStaff(operator, doomed.id, {
        reason: 'force-audit-fail',
        confirmedEmail: doomed.email,
        idempotencyKey: `rollback-${doomed.id}`,
      }),
    ).rejects.toThrow('audit failed');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: doomed.id } })).deletedAt).toBeNull();
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: doomedNote.id } })).title).toBe('Synthetic Person must remain');
    expect(await prisma.accountDeletionCleanupTask.count({ where: { userId: doomed.id } })).toBe(0);
    expect(await prisma.accountDeletionRequest.count({ where: { userId: doomed.id, status: 'closed' } })).toBe(0);
  });
});
