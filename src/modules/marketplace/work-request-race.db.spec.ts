import {
  EmploymentType,
  JobApplicationStatus,
  JobListingStatus,
  MediaPurpose,
  MediaStatus,
  PrismaClient,
  WorkEngagementSource,
  WorkRequestEventType,
  WorkRequestSource,
  WorkRequestStatus,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { DeletionClosureService } from '../account-deletion/deletion-closure.service';
import { DeletionEligibilityService } from '../account-deletion/deletion-eligibility.service';
import { UserBlocksService } from '../user-blocks/user-blocks.service';
import { MarketplaceService } from './marketplace.service';
import { PrismaMarketplaceRepository } from './repositories/prisma-marketplace.repository';
import type { WorkRequestTerms } from './work-request-terms';

const databaseUrl = process.env.WORK_REQUEST_RACE_DATABASE_URL;

function isLoopbackDisposable(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
      return false;
    }
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      return false;
    }
    return !/supabase|amazonaws|pooler|railway|neon\.tech/i.test(url);
  } catch {
    return false;
  }
}

const CHANGED = { response: { code: 'WORK_REQUEST_CHANGED' } };
const MAX = 10;

describe('work request transitions and attachments under concurrency', () => {
  if (!databaseUrl) {
    it.skip('requires WORK_REQUEST_RACE_DATABASE_URL', () => undefined);
    return;
  }
  if (!isLoopbackDisposable(databaseUrl)) {
    it.skip('refuses a non-loopback WORK_REQUEST_RACE_DATABASE_URL', () =>
      undefined);
    return;
  }

  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });
  const repo = new PrismaMarketplaceRepository(prisma as never);
  const blocks = new UserBlocksService(prisma as never);

  afterAll(() => prisma.$disconnect());

  const terms = (title: string, amount: number): WorkRequestTerms => ({
    title,
    scope: 'Scope',
    money: { amount, currency: 'SAR' },
    deadline: null,
    notes: '',
  });

  async function user(label: string) {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        id,
        email: `${label}-${id}@race.test`,
        accountType: 'talent',
        displayName: label,
        username: `${label}-${id.slice(0, 8)}`,
      },
    });
    return id;
  }

  async function direct() {
    const sender = await user('s');
    const recipient = await user('r');
    const wr = await repo.createWorkRequest({
      source: WorkRequestSource.direct_request,
      senderUserId: sender,
      recipientUserId: recipient,
      clientUserId: sender,
      providerUserId: recipient,
      title: 'Race',
      terms: terms('Race', 100),
    });
    return { sender, recipient, wr };
  }

  async function posting() {
    const owner = await user('o');
    const applicant = await user('a');
    const listing = await prisma.jobListing.create({
      data: {
        posterId: owner,
        title: 'Job',
        employmentType: EmploymentType.freelance,
        location: 'Riyadh',
        status: JobListingStatus.open,
      },
    });
    const app = await prisma.jobApplication.create({
      data: { listingId: listing.id, applicantId: applicant },
    });
    const wr = await repo.createWorkRequest({
      source: WorkRequestSource.job_posting,
      senderUserId: applicant,
      recipientUserId: owner,
      clientUserId: owner,
      providerUserId: applicant,
      jobListingId: listing.id,
      jobApplicationId: app.id,
      title: 'Job',
      terms: terms('Job', 100),
    });
    return { owner, applicant, listing, app, wr };
  }

  async function asset(
    owner: string,
    purpose: MediaPurpose = MediaPurpose.work_request,
  ) {
    return prisma.mediaAsset.create({
      data: {
        ownerId: owner,
        bucket: 'work-requests',
        objectKey: `race/${randomUUID()}`,
        mimeType: 'application/pdf',
        byteSize: BigInt(10),
        purpose,
        status: MediaStatus.ready,
      },
    });
  }

  const reject = (
    id: string,
    recipient: string,
    revision: number,
    from = WorkRequestStatus.pending,
  ) =>
    repo.updateWorkRequest({
      id,
      expectedRevision: revision,
      from,
      to: WorkRequestStatus.rejected,
      actorSide: 'recipient',
      actorId: recipient,
      event: { type: WorkRequestEventType.rejected, actorId: recipient },
      applicationStatus: JobApplicationStatus.rejected,
    });

  const withdraw = (
    id: string,
    sender: string,
    revision: number,
    from = WorkRequestStatus.pending,
  ) =>
    repo.updateWorkRequest({
      id,
      expectedRevision: revision,
      from,
      to: WorkRequestStatus.withdrawn,
      actorSide: 'sender',
      actorId: sender,
      event: { type: WorkRequestEventType.withdrawn, actorId: sender },
      applicationStatus: JobApplicationStatus.withdrawn,
    });

  const propose = (
    id: string,
    recipient: string,
    revision: number,
    t: WorkRequestTerms,
    from = WorkRequestStatus.pending,
  ) =>
    repo.updateWorkRequest({
      id,
      expectedRevision: revision,
      from,
      to: WorkRequestStatus.changes_requested,
      actorSide: 'recipient',
      actorId: recipient,
      event: {
        type: WorkRequestEventType.changes_requested,
        actorId: recipient,
      },
      data: {
        proposedTerms: t,
        proposedByUserId: recipient,
        proposalComment: '',
      },
    });

  const cancelProposal = (id: string, recipient: string, revision: number) =>
    repo.updateWorkRequest({
      id,
      expectedRevision: revision,
      from: WorkRequestStatus.changes_requested,
      to: WorkRequestStatus.pending,
      actorSide: 'recipient',
      actorId: recipient,
      event: {
        type: WorkRequestEventType.changes_cancelled,
        actorId: recipient,
      },
      data: {
        proposedTerms: null,
        proposedByUserId: null,
        proposalComment: '',
      },
    });

  const terminalEvents = (workRequestId: string) =>
    prisma.workRequestEvent.count({
      where: {
        workRequestId,
        type: {
          in: [WorkRequestEventType.rejected, WorkRequestEventType.withdrawn],
        },
      },
    });

  it('bumps the revision on negotiation changes only', async () => {
    const { sender, recipient, wr } = await direct();
    expect(wr.revision).toBe(0);
    await repo.markWorkRequestViewed(wr.id, 'sender');
    await prisma.workRequest.update({
      where: { id: wr.id },
      data: { rejectionComment: 'note' },
    });
    await prisma.workRequest.update({
      where: { id: wr.id },
      data: { revision: 42 },
    });
    expect(
      (await prisma.workRequest.findUniqueOrThrow({ where: { id: wr.id } }))
        .revision,
    ).toBe(0);
    const proposed = await propose(wr.id, recipient, 0, terms('A', 500));
    expect(proposed.revision).toBe(1);
    const cancelled = await cancelProposal(wr.id, recipient, 1);
    expect(cancelled.status).toBe(WorkRequestStatus.pending);
    expect(cancelled.revision).toBe(2);
    void sender;
  });

  it('lets one of two competing terminal actions win and refuses the other', async () => {
    const { sender, recipient, wr } = await direct();
    const results = await Promise.allSettled([
      reject(wr.id, recipient, wr.revision),
      withdraw(wr.id, sender, wr.revision),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0].reason).toMatchObject(CHANGED);
    expect(await terminalEvents(wr.id)).toBe(1);
  });

  it('refuses accept-changes after the proposal was swapped back to the same status', async () => {
    const { sender, recipient, wr } = await direct();
    const first = await propose(wr.id, recipient, wr.revision, terms('A', 500));
    const stale = first;
    const back = await cancelProposal(wr.id, recipient, first.revision);
    const second = await propose(
      wr.id,
      recipient,
      back.revision,
      terms('B', 900),
    );
    expect(second.status).toBe(stale.status);

    await expect(
      repo.acceptWorkRequestTransactional({
        workRequestId: wr.id,
        actorId: sender,
        agreedTerms: terms('A', 500),
        eventType: WorkRequestEventType.changes_accepted,
        engagementSource: WorkEngagementSource.direct,
        expectedStatus: stale.status,
        expectedRevision: stale.revision,
        requireSelectedApplication: false,
      }),
    ).rejects.toMatchObject(CHANGED);
    const row = await prisma.workRequest.findUniqueOrThrow({
      where: { id: wr.id },
    });
    expect(row.status).toBe(WorkRequestStatus.changes_requested);
    expect(row.workEngagementId).toBeNull();
    expect(
      await prisma.workEngagement.count({ where: { clientId: sender } }),
    ).toBe(0);

    const accepted = await repo.acceptWorkRequestTransactional({
      workRequestId: wr.id,
      actorId: sender,
      agreedTerms: terms('B', 900),
      eventType: WorkRequestEventType.changes_accepted,
      engagementSource: WorkEngagementSource.direct,
      expectedStatus: second.status,
      expectedRevision: second.revision,
      requireSelectedApplication: false,
    });
    expect(accepted.workRequest.status).toBe(WorkRequestStatus.pending_payment);
  });

  describe('displayed-revision acceptance through the service', () => {
    const inert = () =>
      new Proxy(
        {},
        { get: () => () => Promise.resolve(undefined) },
      ) as never;
    const service = new MarketplaceService(
      repo,
      inert(),
      inert(),
      inert(),
      { get: () => undefined } as never,
      inert(),
      inert(),
      inert(),
      inert(),
    );
    const UPDATE = { status: 426, response: { code: 'APP_UPDATE_REQUIRED' } };

    async function counteroffer() {
      const { sender, recipient, wr } = await direct();
      await service.requestWorkRequestChanges(recipient, wr.id, {
        expectedRevision: wr.revision,
        proposedTerms: { money: { amount: 500, currency: 'SAR' } },
      });
      const shown = await service.getWorkRequest(sender, wr.id);
      return { sender, recipient, wr, shown };
    }

    async function replace(recipient: string, id: string, amount: number) {
      const current = await service.getWorkRequest(recipient, id);
      const back = await service.cancelWorkRequestChanges(recipient, id, {
        expectedRevision: current.revision,
      });
      return service.requestWorkRequestChanges(recipient, id, {
        expectedRevision: back.revision,
        proposedTerms: { money: { amount, currency: 'SAR' } },
      });
    }

    const engagements = (clientId: string) =>
      prisma.workEngagement.count({ where: { clientId } });

    it('refuses the displayed counteroffer once it was replaced, then accepts the reviewed one', async () => {
      const { sender, recipient, wr, shown } = await counteroffer();
      expect(shown.proposedTerms?.money?.amount).toBe(500);
      const replaced = await replace(recipient, wr.id, 900);
      expect(replaced.status).toBe(shown.status);
      expect(replaced.revision).toBeGreaterThan(shown.revision);

      await expect(
        service.acceptWorkRequestChanges(sender, wr.id, {
          expectedRevision: shown.revision,
        }),
      ).rejects.toMatchObject(CHANGED);
      await expect(
        service.declineWorkRequestChanges(sender, wr.id, {
          expectedRevision: shown.revision,
        }),
      ).rejects.toMatchObject(CHANGED);
      expect(await engagements(sender)).toBe(0);
      const unchanged = await prisma.workRequest.findUniqueOrThrow({
        where: { id: wr.id },
      });
      expect(unchanged.revision).toBe(replaced.revision);
      expect(unchanged.agreedTermsJson).toBeNull();

      const reviewed = await service.getWorkRequest(sender, wr.id);
      expect(reviewed.proposedTerms?.money?.amount).toBe(900);
      const accepted = await service.acceptWorkRequestChanges(sender, wr.id, {
        expectedRevision: reviewed.revision,
      });
      expect(accepted.workRequest.status).toBe(
        WorkRequestStatus.pending_payment,
      );
      expect(accepted.workRequest.agreedTerms?.money?.amount).toBe(900);
      expect(await engagements(sender)).toBe(1);
    });

    it('never substitutes a newer revision for the displayed one mid-flight', async () => {
      const { sender, recipient, wr, shown } = await counteroffer();
      const results = await Promise.allSettled([
        replace(recipient, wr.id, 900),
        service.acceptWorkRequestChanges(sender, wr.id, {
          expectedRevision: shown.revision,
        }),
      ]);
      const row = await prisma.workRequest.findUniqueOrThrow({
        where: { id: wr.id },
      });
      if (results[1].status === 'fulfilled') {
        expect(row.status).toBe(WorkRequestStatus.pending_payment);
        expect(
          (row.agreedTermsJson as { money?: { amount?: number } }).money
            ?.amount,
        ).toBe(500);
      } else {
        expect(results[1].reason).toMatchObject(CHANGED);
        expect(row.agreedTermsJson).toBeNull();
        expect(await engagements(sender)).toBe(0);
      }
    });

    it('requires an app update when the displayed revision is missing', async () => {
      const { sender, wr, shown } = await counteroffer();
      await expect(
        service.acceptWorkRequestChanges(sender, wr.id, {}),
      ).rejects.toMatchObject(UPDATE);
      await expect(
        service.declineWorkRequestChanges(sender, wr.id, {}),
      ).rejects.toMatchObject(UPDATE);
      const row = await prisma.workRequest.findUniqueOrThrow({
        where: { id: wr.id },
      });
      expect(row.revision).toBe(shown.revision);
      expect(row.status).toBe(WorkRequestStatus.changes_requested);

      const pending = await direct();
      await expect(
        service.acceptWorkRequest(pending.recipient, pending.wr.id, {}),
      ).rejects.toMatchObject(UPDATE);
      expect(await engagements(pending.sender)).toBe(0);
    });

    it('answers a retried successful acceptance with a conflict and no second engagement', async () => {
      const { sender, wr, shown } = await counteroffer();
      await service.acceptWorkRequestChanges(sender, wr.id, {
        expectedRevision: shown.revision,
      });
      await expect(
        service.acceptWorkRequestChanges(sender, wr.id, {
          expectedRevision: shown.revision,
        }),
      ).rejects.toMatchObject(CHANGED);
      expect(await engagements(sender)).toBe(1);
      expect(
        await prisma.workRequestEvent.count({
          where: {
            workRequestId: wr.id,
            type: WorkRequestEventType.changes_accepted,
          },
        }),
      ).toBe(1);
      const after = await service.getWorkRequest(sender, wr.id);
      expect(after.status).toBe(WorkRequestStatus.pending_payment);
    });
  });

  it('refuses a same-status edit made against a stale revision', async () => {
    const { recipient, wr } = await direct();
    const first = await propose(wr.id, recipient, wr.revision, terms('A', 500));
    await cancelProposal(wr.id, recipient, first.revision);
    // Status is pending again, but the caller read revision 0.
    await expect(
      propose(wr.id, recipient, wr.revision, terms('C', 700)),
    ).rejects.toMatchObject(CHANGED);
  });

  it('refuses the wrong party on the locked row', async () => {
    const { sender, wr } = await direct();
    const stranger = await user('x');
    await expect(reject(wr.id, sender, wr.revision)).rejects.toMatchObject({
      status: 403,
    });
    await expect(withdraw(wr.id, stranger, wr.revision)).rejects.toMatchObject({
      status: 403,
    });
    expect(await terminalEvents(wr.id)).toBe(0);
  });

  it('treats a retried action as a conflict without a second event', async () => {
    const { sender, wr } = await direct();
    await withdraw(wr.id, sender, wr.revision);
    await expect(withdraw(wr.id, sender, wr.revision)).rejects.toMatchObject(
      CHANGED,
    );
    expect(await terminalEvents(wr.id)).toBe(1);
  });

  it('rejects the request and releases the selected applicant in one commit', async () => {
    const { owner, applicant, app, wr } = await posting();
    await repo.updateApplicationStatus({
      id: app.id,
      status: JobApplicationStatus.accepted,
      actorId: owner,
      expectedStatus: JobApplicationStatus.submitted,
      reviewer: true,
      workRequest: { id: wr.id, expectedRevision: wr.revision },
    });
    await reject(wr.id, owner, wr.revision);
    const [row, application] = await Promise.all([
      prisma.workRequest.findUniqueOrThrow({ where: { id: wr.id } }),
      prisma.jobApplication.findUniqueOrThrow({ where: { id: app.id } }),
    ]);
    expect(row.status).toBe(WorkRequestStatus.rejected);
    expect(application.status).toBe(JobApplicationStatus.rejected);
    void applicant;
  });

  it('rolls the request back when the application write fails', async () => {
    const { applicant, app, wr } = await posting();
    const fn = `fail_app_${randomUUID().replace(/-/g, '')}`;
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${app.id}'::uuid THEN RAISE EXCEPTION 'forced application failure'; END IF;
        RETURN NEW;
      END $$`);
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${fn} BEFORE UPDATE ON job_applications FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
    );
    try {
      await expect(
        repo.updateApplicationStatus({
          id: app.id,
          status: JobApplicationStatus.withdrawn,
          actorId: applicant,
          expectedStatus: JobApplicationStatus.submitted,
          reviewer: false,
          workRequest: {
            id: wr.id,
            expectedRevision: wr.revision,
            step: {
              from: WorkRequestStatus.pending,
              to: WorkRequestStatus.withdrawn,
              actorSide: 'sender',
              actorId: applicant,
              event: {
                type: WorkRequestEventType.withdrawn,
                actorId: applicant,
              },
            },
          },
        }),
      ).rejects.toThrow(/forced application failure/);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER ${fn} ON job_applications`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
    }
    const row = await prisma.workRequest.findUniqueOrThrow({
      where: { id: wr.id },
    });
    expect(row.status).toBe(WorkRequestStatus.pending);
    expect(row.revision).toBe(wr.revision);
    expect(await terminalEvents(wr.id)).toBe(0);
  });

  it('never leaves a withdrawn request with a selected application', async () => {
    for (let round = 0; round < 5; round++) {
      const { owner, applicant, app, wr } = await posting();
      const results = await Promise.allSettled([
        repo.updateApplicationStatus({
          id: app.id,
          status: JobApplicationStatus.accepted,
          actorId: owner,
          expectedStatus: JobApplicationStatus.submitted,
          reviewer: true,
          workRequest: { id: wr.id, expectedRevision: wr.revision },
        }),
        repo.updateApplicationStatus({
          id: app.id,
          status: JobApplicationStatus.withdrawn,
          actorId: applicant,
          expectedStatus: JobApplicationStatus.submitted,
          reviewer: false,
          workRequest: {
            id: wr.id,
            expectedRevision: wr.revision,
            step: {
              from: WorkRequestStatus.pending,
              to: WorkRequestStatus.withdrawn,
              actorSide: 'sender',
              actorId: applicant,
              event: {
                type: WorkRequestEventType.withdrawn,
                actorId: applicant,
              },
            },
          },
        }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const lost = results.find(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(lost?.reason).toMatchObject(CHANGED);
      const [row, application] = await Promise.all([
        prisma.workRequest.findUniqueOrThrow({ where: { id: wr.id } }),
        prisma.jobApplication.findUniqueOrThrow({ where: { id: app.id } }),
      ]);
      const pair = `${row.status}/${application.status}`;
      expect(['pending/accepted', 'withdrawn/withdrawn']).toContain(pair);
    }
  });

  it('gives a listing close and an acceptance one consistent outcome', async () => {
    for (let round = 0; round < 5; round++) {
      const { owner, applicant, listing, app, wr } = await posting();
      await repo.updateApplicationStatus({
        id: app.id,
        status: JobApplicationStatus.accepted,
        actorId: owner,
        expectedStatus: JobApplicationStatus.submitted,
        reviewer: true,
        workRequest: { id: wr.id, expectedRevision: wr.revision },
      });
      const [accepted, swept] = await Promise.allSettled([
        repo.acceptWorkRequestTransactional({
          workRequestId: wr.id,
          actorId: applicant,
          agreedTerms: terms('Job', 100),
          eventType: WorkRequestEventType.accepted,
          engagementSource: WorkEngagementSource.listing_application,
          expectedStatus: WorkRequestStatus.pending,
          expectedRevision: wr.revision,
          requireSelectedApplication: true,
        }),
        repo.rejectOpenWorkRequestsForListing({
          listingId: listing.id,
          actorId: owner,
          note: 'Listing closed',
          expectedStatus: JobListingStatus.open,
          listing: { status: JobListingStatus.closed },
        }),
      ]);
      expect(swept.status).toBe('fulfilled');
      const row = await prisma.workRequest.findUniqueOrThrow({
        where: { id: wr.id },
      });
      const application = await prisma.jobApplication.findUniqueOrThrow({
        where: { id: app.id },
      });
      if (accepted.status === 'fulfilled') {
        expect(row.status).toBe(WorkRequestStatus.pending_payment);
        expect(swept.status === 'fulfilled' && swept.value).toBe(0);
        expect(application.status).toBe(JobApplicationStatus.accepted);
      } else {
        expect(accepted.reason).toMatchObject(CHANGED);
        expect(row.status).toBe(WorkRequestStatus.rejected);
        expect(row.workEngagementId).toBeNull();
        expect(application.status).toBe(JobApplicationStatus.rejected);
      }
    }
  });

  it('releases a selected applicant whose open request a listing close rejects', async () => {
    const { owner, listing, app, wr } = await posting();
    await repo.updateApplicationStatus({
      id: app.id,
      status: JobApplicationStatus.accepted,
      actorId: owner,
      expectedStatus: JobApplicationStatus.submitted,
      reviewer: true,
      workRequest: { id: wr.id, expectedRevision: wr.revision },
    });
    expect(
      await repo.rejectOpenWorkRequestsForListing({
        listingId: listing.id,
        actorId: owner,
        note: 'Listing closed',
        expectedStatus: JobListingStatus.open,
        listing: { status: JobListingStatus.closed },
      }),
    ).toBe(1);
    const [row, application] = await Promise.all([
      prisma.workRequest.findUniqueOrThrow({ where: { id: wr.id } }),
      prisma.jobApplication.findUniqueOrThrow({ where: { id: app.id } }),
    ]);
    expect(row.status).toBe(WorkRequestStatus.rejected);
    expect(application.status).toBe(JobApplicationStatus.rejected);
  });

  it('orders a block and an acceptance without deadlock or a post-block engagement', async () => {
    for (let round = 0; round < 5; round++) {
      const { sender, recipient, wr } = await direct();
      const [accepted, blocked] = await Promise.allSettled([
        repo.acceptWorkRequestTransactional({
          workRequestId: wr.id,
          actorId: recipient,
          agreedTerms: terms('Race', 100),
          eventType: WorkRequestEventType.accepted,
          engagementSource: WorkEngagementSource.direct,
          expectedStatus: WorkRequestStatus.pending,
          expectedRevision: wr.revision,
          requireSelectedApplication: false,
        }),
        blocks.block(sender, recipient),
      ]);
      expect(blocked.status).toBe('fulfilled');
      const row = await prisma.workRequest.findUniqueOrThrow({
        where: { id: wr.id },
      });
      if (accepted.status === 'fulfilled') {
        // Existing work survives a later block.
        expect(row.status).toBe(WorkRequestStatus.pending_payment);
        expect(row.workEngagementId).not.toBeNull();
      } else {
        expect(accepted.reason).toMatchObject({ status: 403 });
        expect(row.status).toBe(WorkRequestStatus.pending);
        expect(row.workEngagementId).toBeNull();
      }
    }
  });

  it('keeps parallel attachments within the cap', async () => {
    const { sender, wr } = await direct();
    const assets = await Promise.all(
      Array.from({ length: MAX + 3 }, () => asset(sender)),
    );
    const results = await Promise.allSettled(
      assets.map((a) =>
        repo.createWorkRequestAttachment({
          id: randomUUID(),
          workRequestId: wr.id,
          mediaAssetId: a.id,
          uploadedByUserId: sender,
          originalFileName: 'f.pdf',
          maxAttachments: MAX,
        }),
      ),
    );
    const refused = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(MAX);
    expect(refused).toHaveLength(3);
    for (const r of refused) expect(r.reason).toMatchObject({ status: 400 });
    expect(
      await prisma.workRequestAttachment.count({
        where: { workRequestId: wr.id, deletedAt: null },
      }),
    ).toBe(MAX);
  });

  it('refuses attachments to a closed request, a foreign asset, or a non-party', async () => {
    const { sender, recipient, wr } = await direct();
    const stranger = await user('x');
    const foreign = await asset(stranger);
    const story = await asset(sender, MediaPurpose.story);
    const own = await asset(sender);
    const attach = (assetId: string, by = sender) =>
      repo.createWorkRequestAttachment({
        id: randomUUID(),
        workRequestId: wr.id,
        mediaAssetId: assetId,
        uploadedByUserId: by,
        originalFileName: 'f.pdf',
        maxAttachments: MAX,
      });

    await expect(attach(foreign.id)).rejects.toMatchObject({ status: 400 });
    await expect(attach(story.id)).rejects.toMatchObject({ status: 409 });
    await expect(attach(foreign.id, stranger)).rejects.toMatchObject({
      status: 403,
    });
    const created = await attach(own.id);
    await expect(attach(own.id)).rejects.toMatchObject({ status: 409 });

    await reject(wr.id, recipient, wr.revision);
    const late = await asset(sender);
    await expect(attach(late.id)).rejects.toMatchObject({ status: 403 });
    await expect(
      repo.softDeleteWorkRequestAttachment({
        workRequestId: wr.id,
        attachmentId: created.id,
        actorId: sender,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(
      await prisma.workRequestAttachment.count({
        where: { workRequestId: wr.id },
      }),
    ).toBe(1);
  });

  it('never stores an attachment on a request that a concurrent reject closed first', async () => {
    for (let round = 0; round < 5; round++) {
      const { sender, recipient, wr } = await direct();
      const file = await asset(sender);
      const [attached, rejected] = await Promise.allSettled([
        repo.createWorkRequestAttachment({
          id: randomUUID(),
          workRequestId: wr.id,
          mediaAssetId: file.id,
          uploadedByUserId: sender,
          originalFileName: 'f.pdf',
          maxAttachments: MAX,
        }),
        reject(wr.id, recipient, wr.revision),
      ]);
      expect(rejected.status).toBe('fulfilled');
      const stored = await prisma.workRequestAttachment.count({
        where: { workRequestId: wr.id },
      });
      if (attached.status === 'fulfilled') {
        expect(stored).toBe(1);
      } else {
        expect(attached.reason).toMatchObject({ status: 403 });
        expect(stored).toBe(0);
      }
    }
  });

  it('releases only unresolved applications on reject and withdraw', async () => {
    const reviewed = await posting();
    await prisma.jobApplication.update({
      where: { id: reviewed.app.id },
      data: { status: JobApplicationStatus.under_review },
    });
    await reject(reviewed.wr.id, reviewed.owner, reviewed.wr.revision);
    expect(
      (
        await prisma.jobApplication.findUniqueOrThrow({
          where: { id: reviewed.app.id },
        })
      ).status,
    ).toBe(JobApplicationStatus.rejected);

    const submitted = await posting();
    await withdraw(submitted.wr.id, submitted.applicant, submitted.wr.revision);
    expect(
      (
        await prisma.jobApplication.findUniqueOrThrow({
          where: { id: submitted.app.id },
        })
      ).status,
    ).toBe(JobApplicationStatus.withdrawn);
  });

  it('updates only the application when the linked request is already closed', async () => {
    const { owner, applicant, app, wr } = await posting();
    await withdraw(wr.id, applicant, wr.revision);
    await prisma.jobApplication.update({
      where: { id: app.id },
      data: { status: JobApplicationStatus.under_review },
    });
    const closed = await prisma.workRequest.findUniqueOrThrow({
      where: { id: wr.id },
    });
    await repo.updateApplicationStatus({
      id: app.id,
      status: JobApplicationStatus.rejected,
      actorId: owner,
      expectedStatus: JobApplicationStatus.under_review,
      reviewer: true,
      workRequest: { id: wr.id, expectedRevision: closed.revision },
    });
    const row = await prisma.workRequest.findUniqueOrThrow({
      where: { id: wr.id },
    });
    expect(row.status).toBe(WorkRequestStatus.withdrawn);
    expect(row.revision).toBe(closed.revision);
    expect(await terminalEvents(wr.id)).toBe(1);
  });

  it('sweeps only open requests on a mixed listing and reports the committed count', async () => {
    const owner = await user('o');
    const listing = await prisma.jobListing.create({
      data: {
        posterId: owner,
        title: 'Job',
        employmentType: EmploymentType.freelance,
        location: 'Riyadh',
        status: JobListingStatus.open,
      },
    });
    const make = async () => {
      const applicant = await user('a');
      const app = await prisma.jobApplication.create({
        data: { listingId: listing.id, applicantId: applicant },
      });
      const wr = await repo.createWorkRequest({
        source: WorkRequestSource.job_posting,
        senderUserId: applicant,
        recipientUserId: owner,
        clientUserId: owner,
        providerUserId: applicant,
        jobListingId: listing.id,
        jobApplicationId: app.id,
        title: 'Job',
        terms: terms('Job', 100),
      });
      return { applicant, app, wr };
    };
    const open = await make();
    const gone = await make();
    const paying = await make();
    await withdraw(gone.wr.id, gone.applicant, gone.wr.revision);
    await repo.updateApplicationStatus({
      id: paying.app.id,
      status: JobApplicationStatus.accepted,
      actorId: owner,
      expectedStatus: JobApplicationStatus.submitted,
      reviewer: true,
      workRequest: { id: paying.wr.id, expectedRevision: paying.wr.revision },
    });
    await repo.acceptWorkRequestTransactional({
      workRequestId: paying.wr.id,
      actorId: paying.applicant,
      agreedTerms: terms('Job', 100),
      eventType: WorkRequestEventType.accepted,
      engagementSource: WorkEngagementSource.listing_application,
      expectedStatus: WorkRequestStatus.pending,
      expectedRevision: paying.wr.revision,
      requireSelectedApplication: true,
    });

    const count = await repo.rejectOpenWorkRequestsForListing({
      listingId: listing.id,
      actorId: owner,
      note: 'Listing closed',
      expectedStatus: JobListingStatus.open,
      listing: { status: JobListingStatus.closed },
    });
    expect(count).toBe(1);
    expect(
      (await prisma.jobListing.findUniqueOrThrow({ where: { id: listing.id } }))
        .status,
    ).toBe(JobListingStatus.closed);
    const status = async (id: string) =>
      (await prisma.workRequest.findUniqueOrThrow({ where: { id } })).status;
    const appStatus = async (id: string) =>
      (await prisma.jobApplication.findUniqueOrThrow({ where: { id } })).status;
    expect(await status(open.wr.id)).toBe(WorkRequestStatus.rejected);
    expect(await status(gone.wr.id)).toBe(WorkRequestStatus.withdrawn);
    expect(await status(paying.wr.id)).toBe(WorkRequestStatus.pending_payment);
    expect(await appStatus(open.app.id)).toBe(JobApplicationStatus.rejected);
    expect(await appStatus(gone.app.id)).toBe(JobApplicationStatus.withdrawn);
    expect(await appStatus(paying.app.id)).toBe(JobApplicationStatus.accepted);
  });

  it('refuses a stale close after a reopen and leaves its requests open', async () => {
    const { owner, listing, wr } = await posting();
    await prisma.jobListing.update({
      where: { id: listing.id },
      data: { status: JobListingStatus.closed },
    });
    await prisma.jobListing.update({
      where: { id: listing.id },
      data: { status: JobListingStatus.open },
    });
    // The caller read "open" before a close and reopen; its close still matches.
    // A caller that read "closed" must not sweep the reopened listing.
    await expect(
      repo.rejectOpenWorkRequestsForListing({
        listingId: listing.id,
        actorId: owner,
        note: 'Listing archived',
        expectedStatus: JobListingStatus.closed,
        listing: { status: JobListingStatus.archived },
      }),
    ).rejects.toMatchObject({ response: { code: 'LISTING_CHANGED' } });
    const row = await prisma.workRequest.findUniqueOrThrow({
      where: { id: wr.id },
    });
    expect(row.status).toBe(WorkRequestStatus.pending);
    expect(
      (await prisma.jobListing.findUniqueOrThrow({ where: { id: listing.id } }))
        .status,
    ).toBe(JobListingStatus.open);
  });

  it('refuses a listing close by someone other than the owner', async () => {
    const { applicant, listing, wr } = await posting();
    await expect(
      repo.rejectOpenWorkRequestsForListing({
        listingId: listing.id,
        actorId: applicant,
        note: 'Listing closed',
        expectedStatus: JobListingStatus.open,
        listing: { status: JobListingStatus.closed },
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(
      (await prisma.workRequest.findUniqueOrThrow({ where: { id: wr.id } }))
        .status,
    ).toBe(WorkRequestStatus.pending);
  });

  it('orders account closure and a counteroffer without deadlock', async () => {
    process.env.ACCOUNT_DELETION_CLOSURE_ENABLED = 'true';
    const eligibility = new DeletionEligibilityService(prisma as never);
    const closure = new DeletionClosureService(prisma as never, eligibility);
    for (let round = 0; round < 5; round++) {
      const { sender, recipient, wr } = await direct();
      await prisma.profile.upsert({
        where: { userId: sender },
        create: { userId: sender },
        update: {},
      });
      await prisma.accountDeletionRequest.create({
        data: {
          userId: sender,
          status: 'pending',
          selfRequestedAt: new Date(),
        },
      });
      const [closed, proposed] = await Promise.allSettled([
        closure.confirmSelf(
          sender,
          `race-${sender}`,
          Date.now() / 1000,
          'Delete this account',
        ),
        propose(wr.id, recipient, wr.revision, terms('C', 300)),
      ]);
      for (const outcome of [closed, proposed]) {
        if (outcome.status === 'rejected') {
          expect(String((outcome.reason as Error).message)).not.toMatch(
            /deadlock/i,
          );
        }
      }
      expect(closed.status).toBe('fulfilled');
      const row = await prisma.workRequest.findUniqueOrThrow({
        where: { id: wr.id },
      });
      expect(row.status).toBe(WorkRequestStatus.withdrawn);
      if (proposed.status === 'rejected') {
        expect(proposed.reason).toMatchObject(CHANGED);
      }
    }
  });

  it('lets only the uploader remove an attachment while the request is mutable', async () => {
    const { sender, recipient, wr } = await direct();
    const file = await asset(sender);
    const created = await repo.createWorkRequestAttachment({
      id: randomUUID(),
      workRequestId: wr.id,
      mediaAssetId: file.id,
      uploadedByUserId: sender,
      originalFileName: 'f.pdf',
      maxAttachments: MAX,
    });
    await expect(
      repo.softDeleteWorkRequestAttachment({
        workRequestId: wr.id,
        attachmentId: created.id,
        actorId: recipient,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await repo.softDeleteWorkRequestAttachment({
      workRequestId: wr.id,
      attachmentId: created.id,
      actorId: sender,
    });
    const row = await prisma.workRequestAttachment.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(row.deletedAt).not.toBeNull();
  });
});
