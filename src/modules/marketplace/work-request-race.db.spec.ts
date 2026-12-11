import {
  EmploymentType,
  JobApplicationStatus,
  JobListingStatus,
  MediaPurpose,
  MediaStatus,
  PrismaClient,
  WorkEngagementSource,
  WorkEngagementStatus,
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
    if (
      !/(race|test|tests|suites?|disposable|scratch)$/i.test(
        parsed.pathname.replace(/^\//, ''),
      )
    ) {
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
    it.skip('refuses a WORK_REQUEST_RACE_DATABASE_URL that is not a local disposable database', () =>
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

  async function posting(coverLetter = '') {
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
      data: { listingId: listing.id, applicantId: applicant, coverLetter },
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
      new Proxy({}, { get: () => () => Promise.resolve(undefined) }) as never;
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
    expect(
      (await prisma.jobApplication.findUniqueOrThrow({ where: { id: app.id } }))
        .status,
    ).toBe(JobApplicationStatus.submitted);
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

  describe('owner, selection, freeze, and attachment races', () => {
    const inert = () =>
      new Proxy({}, { get: () => () => Promise.resolve(undefined) }) as never;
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
    const HOLD_TRIGGERS: Array<[string, string, string]> = [
      ['race_hold_engagement_events', 'AFTER INSERT', 'engagement_events'],
      ['race_hold_work_request_events', 'AFTER INSERT', 'work_request_events'],
      [
        'race_hold_attachments',
        'BEFORE INSERT OR UPDATE',
        'work_request_attachments',
      ],
      ['race_hold_work_requests', 'AFTER INSERT', 'work_requests'],
      ['race_hold_applications', 'BEFORE UPDATE', 'job_applications'],
    ];

    // Test-only fault injection: a marked row sleeps inside its real
    // transaction (holding that transaction's locks), and 'race-fail' then
    // aborts it, so each interleaving below is forced rather than hoped for.
    beforeAll(async () => {
      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION race_hold() RETURNS trigger AS $$
        DECLARE marker text;
        BEGIN
          IF TG_TABLE_NAME = 'work_request_attachments' THEN
            marker := NEW.original_file_name;
          ELSIF TG_TABLE_NAME = 'work_requests' THEN
            marker := NEW.title;
          ELSIF TG_TABLE_NAME = 'job_applications' THEN
            marker := NEW.cover_letter;
          ELSE
            marker := NEW.note;
          END IF;
          IF marker IN ('race-hold', 'race-hold.pdf', 'race-fail') THEN
            PERFORM pg_sleep(1);
          END IF;
          IF marker = 'race-fail' THEN
            RAISE EXCEPTION 'race-fail';
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql
      `);
      for (const [name, timing, table] of HOLD_TRIGGERS) {
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS ${name} ON ${table}`,
        );
        await prisma.$executeRawUnsafe(
          `CREATE TRIGGER ${name} ${timing} ON ${table} FOR EACH ROW EXECUTE FUNCTION race_hold()`,
        );
      }
    });

    afterAll(async () => {
      try {
        for (const [name, , table] of HOLD_TRIGGERS) {
          await prisma.$executeRawUnsafe(
            `DROP TRIGGER IF EXISTS ${name} ON ${table}`,
          );
        }
      } finally {
        await prisma.$executeRawUnsafe(
          'DROP FUNCTION IF EXISTS race_hold() CASCADE',
        );
      }
    });

    async function sleepingPids(): Promise<number[]> {
      const rows = await prisma.$queryRaw<Array<{ pid: number }>>`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event = 'PgSleep'`;
      return rows.map((row) => row.pid);
    }

    /** True once some session waits on a lock that `holder` holds. */
    async function blockedBy(holder: number): Promise<boolean> {
      const rows = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND ${holder}::int = ANY(pg_blocking_pids(pid))`;
      return (rows[0]?.n ?? 0) > 0;
    }

    async function poll<T>(
      probe: () => Promise<T | null | false>,
      timeoutMs = 5_000,
    ): Promise<T> {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        const found = await probe();
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('interleaving did not reach the expected state');
    }

    function track(promise: Promise<unknown>) {
      const state = { settled: false };
      void promise.then(
        () => {
          state.settled = true;
        },
        () => {
          state.settled = true;
        },
      );
      return state;
    }

    /**
     * Starts `first`, waits until its own session sleeps inside its
     * transaction, then proves `second` waits on a lock held by that session.
     */
    async function interleave<A, B>(
      first: () => Promise<A>,
      second: () => Promise<B>,
    ) {
      const idle = new Set(await sleepingPids());
      const a = first();
      const aState = track(a);
      const holder = await poll(async () => {
        const fresh = (await sleepingPids()).filter((pid) => !idle.has(pid));
        return fresh.length === 1 ? fresh[0] : null;
      });
      const b = second();
      const bState = track(b);
      await poll(() => blockedBy(holder));
      expect(bState.settled).toBe(false);
      expect(aState.settled).toBe(false);
      return Promise.allSettled([a, b]);
    }

    const applicationEvents = (
      workRequestId: string,
      type: WorkRequestEventType,
    ) => prisma.workRequestEvent.count({ where: { workRequestId, type } });

    async function select(p: Awaited<ReturnType<typeof posting>>) {
      await repo.updateApplicationStatus({
        id: p.app.id,
        status: JobApplicationStatus.accepted,
        actorId: p.owner,
        expectedStatus: JobApplicationStatus.submitted,
        reviewer: true,
        workRequest: { id: p.wr.id, expectedRevision: p.wr.revision },
      });
    }

    const applicantAccepts = (
      p: Awaited<ReturnType<typeof posting>>,
      note?: string,
    ) =>
      repo.acceptWorkRequestTransactional({
        note,
        workRequestId: p.wr.id,
        actorId: p.applicant,
        agreedTerms: terms('Job', 100),
        eventType: WorkRequestEventType.accepted,
        engagementSource: WorkEngagementSource.listing_application,
        expectedStatus: WorkRequestStatus.pending,
        expectedRevision: p.wr.revision,
        requireSelectedApplication: true,
      });

    async function postingState(p: Awaited<ReturnType<typeof posting>>) {
      const [row, application, engagements, accepted, rejected] =
        await Promise.all([
          prisma.workRequest.findUniqueOrThrow({ where: { id: p.wr.id } }),
          prisma.jobApplication.findUniqueOrThrow({ where: { id: p.app.id } }),
          prisma.workEngagement.count({ where: { applicationId: p.app.id } }),
          applicationEvents(p.wr.id, WorkRequestEventType.accepted),
          applicationEvents(p.wr.id, WorkRequestEventType.rejected),
        ]);
      return { row, application, engagements, accepted, rejected };
    }

    const ownerRejects = (
      p: Awaited<ReturnType<typeof posting>>,
      note: string,
    ) =>
      repo.updateWorkRequest({
        id: p.wr.id,
        expectedRevision: p.wr.revision,
        from: WorkRequestStatus.pending,
        to: WorkRequestStatus.rejected,
        actorSide: 'recipient',
        actorId: p.owner,
        event: { type: WorkRequestEventType.rejected, actorId: p.owner, note },
        applicationStatus: JobApplicationStatus.rejected,
      });

    it('refuses the selected applicant an accept that waited behind a committed owner reject', async () => {
      const p = await posting();
      await select(p);
      const [rejected, accepted] = await interleave(
        () => ownerRejects(p, 'race-hold'),
        () => applicantAccepts(p),
      );
      expect(rejected.status).toBe('fulfilled');
      expect(accepted.status === 'rejected' && accepted.reason).toMatchObject(
        CHANGED,
      );
      const state = await postingState(p);
      expect(state.row.status).toBe(WorkRequestStatus.rejected);
      expect(state.row.workEngagementId).toBeNull();
      expect(state.application.status).toBe(JobApplicationStatus.rejected);
      expect([state.engagements, state.accepted, state.rejected]).toEqual([
        0, 0, 1,
      ]);
    });

    it("refuses an owner reject that waited behind the selected applicant's committed accept", async () => {
      const p = await posting();
      await select(p);
      const [accepted, rejected] = await interleave(
        () => applicantAccepts(p, 'race-hold'),
        () => ownerRejects(p, ''),
      );
      expect(accepted.status).toBe('fulfilled');
      expect(rejected.status === 'rejected' && rejected.reason).toMatchObject(
        CHANGED,
      );
      const state = await postingState(p);
      expect(state.row.status).toBe(WorkRequestStatus.pending_payment);
      expect(state.row.workEngagementId).not.toBeNull();
      expect(state.application.status).toBe(JobApplicationStatus.accepted);
      expect([state.engagements, state.accepted, state.rejected]).toEqual([
        1, 1, 0,
      ]);
    });

    it.each([JobApplicationStatus.under_review, JobApplicationStatus.rejected])(
      'refuses an applicant accept that waited behind the owner moving the application to %s',
      async (target) => {
        const p = await posting('race-hold');
        const [owner, accepted] = await interleave(
          () =>
            repo.updateApplicationStatus({
              id: p.app.id,
              status: target,
              actorId: p.owner,
              expectedStatus: JobApplicationStatus.submitted,
              reviewer: true,
              workRequest:
                target === JobApplicationStatus.rejected
                  ? {
                      id: p.wr.id,
                      expectedRevision: p.wr.revision,
                      step: {
                        from: WorkRequestStatus.pending,
                        to: WorkRequestStatus.rejected,
                        actorSide: 'recipient',
                        actorId: p.owner,
                        event: {
                          type: WorkRequestEventType.rejected,
                          actorId: p.owner,
                        },
                      },
                    }
                  : undefined,
            }),
          () => applicantAccepts(p),
        );
        expect(owner.status).toBe('fulfilled');
        expect(accepted.status === 'rejected' && accepted.reason).toMatchObject(
          CHANGED,
        );
        const state = await postingState(p);
        expect(state.application.status).toBe(target);
        expect(state.row.workEngagementId).toBeNull();
        if (target === JobApplicationStatus.rejected) {
          expect(state.row.status).toBe(WorkRequestStatus.rejected);
          expect([state.engagements, state.accepted, state.rejected]).toEqual([
            0, 0, 1,
          ]);
        } else {
          expect(state.row.status).toBe(WorkRequestStatus.pending);
          expect(state.row.revision).toBe(p.wr.revision);
          expect([state.engagements, state.accepted, state.rejected]).toEqual([
            0, 0, 0,
          ]);
        }
      },
    );

    it('lets an applicant accept that waited behind the owner selection act on the committed selection', async () => {
      const p = await posting('race-hold');
      const [selected, accepted] = await interleave(
        () => select(p),
        () => applicantAccepts(p),
      );
      expect(selected.status).toBe('fulfilled');
      expect(accepted.status).toBe('fulfilled');
      const state = await postingState(p);
      expect(state.row.status).toBe(WorkRequestStatus.pending_payment);
      expect(state.application.status).toBe(JobApplicationStatus.accepted);
      expect([state.engagements, state.accepted, state.rejected]).toEqual([
        1, 1, 0,
      ]);
    });

    it('refuses an owner status change made from a pre-selection view once the applicant accepted', async () => {
      const p = await posting();
      await select(p);
      await applicantAccepts(p);
      await expect(
        repo.updateApplicationStatus({
          id: p.app.id,
          status: JobApplicationStatus.under_review,
          actorId: p.owner,
          expectedStatus: JobApplicationStatus.submitted,
          reviewer: true,
        }),
      ).rejects.toMatchObject(CHANGED);
      const state = await postingState(p);
      expect(state.application.status).toBe(JobApplicationStatus.accepted);
      expect([state.engagements, state.accepted, state.rejected]).toEqual([
        1, 1, 0,
      ]);
    });

    async function applicationWithoutRequest(title = 'Legacy job') {
      const owner = await user('o');
      const applicant = await user('a');
      const listing = await prisma.jobListing.create({
        data: {
          posterId: owner,
          title,
          employmentType: EmploymentType.freelance,
          location: 'Riyadh',
          status: JobListingStatus.open,
        },
      });
      const app = await prisma.jobApplication.create({
        data: {
          listingId: listing.id,
          applicantId: applicant,
          coverLetter: 'Hello',
        },
      });
      return { owner, applicant, listing, app };
    }

    const requestsFor = (applicationId: string) =>
      prisma.workRequest.findMany({
        where: { jobApplicationId: applicationId },
        include: { events: true },
      });

    it('recovers when a selection inserts its request while a competing insert is still uncommitted', async () => {
      const { owner, listing, app } =
        await applicationWithoutRequest('race-hold');
      const [first, second] = await interleave(
        () =>
          service.patchApplication(owner, app.id, {
            status: JobApplicationStatus.accepted,
          }),
        () =>
          service.patchApplication(owner, app.id, {
            status: JobApplicationStatus.accepted,
          }),
      );
      // Both callers found no request and inserted; the second waited on the
      // first's uncommitted key, hit the unique violation, and re-read the row.
      const outcomes = [first, second];
      expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const lost = outcomes.find(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(lost?.reason).toMatchObject(CHANGED);
      const requests = await requestsFor(app.id);
      expect(requests).toHaveLength(1);
      expect(requests[0].status).toBe(WorkRequestStatus.pending);
      expect(
        requests[0].events.filter(
          (e) => e.type === WorkRequestEventType.created,
        ),
      ).toHaveLength(1);
      expect(
        await prisma.workRequest.count({ where: { jobListingId: listing.id } }),
      ).toBe(1);
      expect(
        (
          await prisma.jobApplication.findUniqueOrThrow({
            where: { id: app.id },
          })
        ).status,
      ).toBe(JobApplicationStatus.accepted);
    });

    it('recovers from the duplicate key when a competing selection creates the request first', async () => {
      const { owner, applicant, listing, app } =
        await applicationWithoutRequest();
      let competitor: { id: string } | null = null;
      const lookup = jest.spyOn(repo, 'findWorkRequestByApplicationId');
      lookup.mockImplementationOnce(async () => {
        // The competitor commits between this caller's check and its insert.
        competitor = await repo.createWorkRequest({
          source: WorkRequestSource.job_posting,
          senderUserId: applicant,
          recipientUserId: owner,
          clientUserId: owner,
          providerUserId: applicant,
          jobListingId: listing.id,
          jobApplicationId: app.id,
          title: listing.title,
          terms: terms('Legacy job', 100),
        });
        return null;
      });
      try {
        const result = await service.patchApplication(owner, app.id, {
          status: JobApplicationStatus.accepted,
        });
        expect(competitor).not.toBeNull();
        expect('workRequest' in result && result.workRequest.id).toBe(
          competitor!.id,
        );
        expect(lookup).toHaveBeenCalledTimes(2);
      } finally {
        lookup.mockRestore();
      }
      const requests = await requestsFor(app.id);
      expect(requests.map((r) => r.id)).toEqual([competitor!.id]);
      expect(
        await prisma.workRequest.count({ where: { jobListingId: listing.id } }),
      ).toBe(1);
      expect(
        (
          await prisma.jobApplication.findUniqueOrThrow({
            where: { id: app.id },
          })
        ).status,
      ).toBe(JobApplicationStatus.accepted);
    });

    async function engagementAt(status: WorkEngagementStatus) {
      const { sender, recipient, wr } = await direct();
      const { engagement } = await repo.acceptWorkRequestTransactional({
        workRequestId: wr.id,
        actorId: recipient,
        agreedTerms: terms('Race', 100),
        eventType: WorkRequestEventType.accepted,
        engagementSource: WorkEngagementSource.direct,
        expectedStatus: WorkRequestStatus.pending,
        expectedRevision: wr.revision,
        requireSelectedApplication: false,
      });
      if (status !== WorkEngagementStatus.pending_payment) {
        await prisma.workEngagement.update({
          where: { id: engagement.id },
          data: { status },
        });
      }
      return { sender, recipient, wr, engagementId: engagement.id };
    }
    type Engaged = Awaited<ReturnType<typeof engagementAt>>;

    async function attachTo(workRequestId: string, by: string, name = 'f.pdf') {
      const file = await asset(by);
      return repo.createWorkRequestAttachment({
        id: randomUUID(),
        workRequestId,
        mediaAssetId: file.id,
        uploadedByUserId: by,
        originalFileName: name,
        maxAttachments: MAX,
      });
    }

    const liveAttachments = (workRequestId: string) =>
      prisma.workRequestAttachment.findMany({
        where: { workRequestId, deletedAt: null },
        select: { id: true },
      });

    const FREEZES = [
      {
        label: 'delivery (in_progress → delivered)',
        from: WorkEngagementStatus.in_progress,
        to: WorkEngagementStatus.delivered,
        run: (ctx: Engaged, note: string): Promise<unknown> =>
          repo.transitionEngagement({
            id: ctx.engagementId,
            from: WorkEngagementStatus.in_progress,
            to: WorkEngagementStatus.delivered,
            actorId: ctx.recipient,
            note,
          }),
      },
      {
        label: 'cancellation before payment (pending_payment → cancelled)',
        from: WorkEngagementStatus.pending_payment,
        to: WorkEngagementStatus.cancelled,
        run: (ctx: Engaged, note: string): Promise<unknown> =>
          repo.withdrawPendingPaymentTransactional({
            workRequestId: ctx.wr.id,
            engagementId: ctx.engagementId,
            actorId: ctx.sender,
            actorSide: 'sender',
            note,
          }),
      },
    ];

    async function freezeEvents(
      engagementId: string,
      to: WorkEngagementStatus,
    ) {
      return prisma.engagementEvent.count({
        where: { engagementId, toStatus: to },
      });
    }

    it.each(FREEZES)(
      'refuses an attachment that waits behind a committed $label',
      async (f) => {
        const ctx = await engagementAt(f.from);
        const before = await attachTo(ctx.wr.id, ctx.sender);
        const [froze, late] = await interleave(
          () => f.run(ctx, 'race-hold'),
          () => attachTo(ctx.wr.id, ctx.sender, 'late.pdf'),
        );
        expect(froze.status).toBe('fulfilled');
        expect(late.status === 'rejected' && late.reason).toMatchObject({
          status: 403,
        });
        expect((await liveAttachments(ctx.wr.id)).map((a) => a.id)).toEqual([
          before.id,
        ]);
        const engagement = await prisma.workEngagement.findUniqueOrThrow({
          where: { id: ctx.engagementId },
        });
        expect(engagement.status).toBe(f.to);
        expect(await freezeEvents(ctx.engagementId, f.to)).toBe(1);
        await expect(
          repo.softDeleteWorkRequestAttachment({
            workRequestId: ctx.wr.id,
            attachmentId: before.id,
            actorId: ctx.sender,
          }),
        ).rejects.toMatchObject({ status: 403 });
      },
    );

    it.each(FREEZES)(
      'lets an attachment that holds its locks first commit before a $label',
      async (f) => {
        const ctx = await engagementAt(f.from);
        const [attached, froze] = await interleave(
          () => attachTo(ctx.wr.id, ctx.sender, 'race-hold.pdf'),
          () => f.run(ctx, ''),
        );
        expect(attached.status).toBe('fulfilled');
        expect(froze.status).toBe('fulfilled');
        expect(await liveAttachments(ctx.wr.id)).toHaveLength(1);
        const engagement = await prisma.workEngagement.findUniqueOrThrow({
          where: { id: ctx.engagementId },
        });
        expect(engagement.status).toBe(f.to);
        expect(await freezeEvents(ctx.engagementId, f.to)).toBe(1);
        await expect(
          attachTo(ctx.wr.id, ctx.sender, 'after.pdf'),
        ).rejects.toMatchObject({ status: 403 });
      },
    );

    it('lets a waiting attachment through when the delivery it waited on rolls back', async () => {
      const ctx = await engagementAt(WorkEngagementStatus.in_progress);
      const [froze, attached] = await interleave(
        () => FREEZES[0].run(ctx, 'race-fail'),
        () => attachTo(ctx.wr.id, ctx.sender),
      );
      expect(froze.status).toBe('rejected');
      expect(attached.status).toBe('fulfilled');
      const engagement = await prisma.workEngagement.findUniqueOrThrow({
        where: { id: ctx.engagementId },
      });
      expect(engagement.status).toBe(WorkEngagementStatus.in_progress);
      expect(
        await freezeEvents(ctx.engagementId, WorkEngagementStatus.delivered),
      ).toBe(0);
      expect(await liveAttachments(ctx.wr.id)).toHaveLength(1);
    });

    it('lets a waiting delivery through when the attachment it waited on rolls back', async () => {
      const ctx = await engagementAt(WorkEngagementStatus.in_progress);
      const [attached, froze] = await interleave(
        () => attachTo(ctx.wr.id, ctx.sender, 'race-fail'),
        () => FREEZES[0].run(ctx, ''),
      );
      expect(attached.status).toBe('rejected');
      expect(froze.status).toBe('fulfilled');
      expect(
        await prisma.workRequestAttachment.count({
          where: { workRequestId: ctx.wr.id },
        }),
      ).toBe(0);
      const engagement = await prisma.workEngagement.findUniqueOrThrow({
        where: { id: ctx.engagementId },
      });
      expect(engagement.status).toBe(WorkEngagementStatus.delivered);
      expect(
        await freezeEvents(ctx.engagementId, WorkEngagementStatus.delivered),
      ).toBe(1);
    });

    it.each([
      WorkEngagementStatus.delivered,
      WorkEngagementStatus.disputed,
      WorkEngagementStatus.completed,
      WorkEngagementStatus.cancelled,
    ])(
      'refuses attachment changes while the engagement is %s',
      async (status) => {
        const ctx = await engagementAt(WorkEngagementStatus.in_progress);
        const kept = await attachTo(ctx.wr.id, ctx.sender);
        await prisma.workEngagement.update({
          where: { id: ctx.engagementId },
          data:
            status === WorkEngagementStatus.completed
              ? {
                  status,
                  completedAt: new Date(),
                  reviewWindowClosesAt: new Date(Date.now() + 86_400_000),
                }
              : { status },
        });
        await expect(attachTo(ctx.wr.id, ctx.sender)).rejects.toMatchObject({
          status: 403,
        });
        await expect(
          repo.softDeleteWorkRequestAttachment({
            workRequestId: ctx.wr.id,
            attachmentId: kept.id,
            actorId: ctx.sender,
          }),
        ).rejects.toMatchObject({ status: 403 });
        expect((await liveAttachments(ctx.wr.id)).map((a) => a.id)).toEqual([
          kept.id,
        ]);
      },
    );

    const closeRequest = (
      kind: 'reject' | 'withdraw',
      ctx: {
        sender: string;
        recipient: string;
        wr: { id: string; revision: number };
      },
      note: string,
    ) =>
      repo.updateWorkRequest({
        id: ctx.wr.id,
        expectedRevision: ctx.wr.revision,
        from: WorkRequestStatus.pending,
        to:
          kind === 'reject'
            ? WorkRequestStatus.rejected
            : WorkRequestStatus.withdrawn,
        actorSide: kind === 'reject' ? 'recipient' : 'sender',
        actorId: kind === 'reject' ? ctx.recipient : ctx.sender,
        event: {
          type:
            kind === 'reject'
              ? WorkRequestEventType.rejected
              : WorkRequestEventType.withdrawn,
          actorId: kind === 'reject' ? ctx.recipient : ctx.sender,
          note,
        },
      });

    it.each(['reject', 'withdraw'] as const)(
      'keeps the attachment when a %s commits before a waiting removal',
      async (kind) => {
        const ctx = await direct();
        const file = await attachTo(ctx.wr.id, ctx.sender);
        const [closed, removed] = await interleave(
          () => closeRequest(kind, ctx, 'race-hold'),
          () =>
            repo.softDeleteWorkRequestAttachment({
              workRequestId: ctx.wr.id,
              attachmentId: file.id,
              actorId: ctx.sender,
            }),
        );
        expect(closed.status).toBe('fulfilled');
        expect(removed.status === 'rejected' && removed.reason).toMatchObject({
          status: 403,
        });
        expect((await liveAttachments(ctx.wr.id)).map((a) => a.id)).toEqual([
          file.id,
        ]);
        expect(await terminalEvents(ctx.wr.id)).toBe(1);
      },
    );

    it.each(['reject', 'withdraw'] as const)(
      'lets a removal that holds its locks first commit before a %s',
      async (kind) => {
        const ctx = await direct();
        const file = await attachTo(ctx.wr.id, ctx.sender, 'race-hold.pdf');
        const [removed, closed] = await interleave(
          () =>
            repo.softDeleteWorkRequestAttachment({
              workRequestId: ctx.wr.id,
              attachmentId: file.id,
              actorId: ctx.sender,
            }),
          () => closeRequest(kind, ctx, ''),
        );
        expect(removed.status).toBe('fulfilled');
        expect(closed.status).toBe('fulfilled');
        expect(await liveAttachments(ctx.wr.id)).toHaveLength(0);
        const row = await prisma.workRequest.findUniqueOrThrow({
          where: { id: ctx.wr.id },
        });
        expect(row.status).toBe(
          kind === 'reject'
            ? WorkRequestStatus.rejected
            : WorkRequestStatus.withdrawn,
        );
        expect(await terminalEvents(ctx.wr.id)).toBe(1);
      },
    );

    const sweep = (p: Awaited<ReturnType<typeof posting>>, note: string) =>
      repo.rejectOpenWorkRequestsForListing({
        listingId: p.listing.id,
        actorId: p.owner,
        note,
        expectedStatus: JobListingStatus.open,
        listing: { status: JobListingStatus.closed },
      });

    async function sweptState(p: Awaited<ReturnType<typeof posting>>) {
      const row = await prisma.workRequest.findUniqueOrThrow({
        where: { id: p.wr.id },
      });
      expect(row.status).toBe(WorkRequestStatus.rejected);
      expect(
        await applicationEvents(p.wr.id, WorkRequestEventType.listing_closed),
      ).toBe(1);
      expect(await terminalEvents(p.wr.id)).toBe(0);
      expect(
        (
          await prisma.jobListing.findUniqueOrThrow({
            where: { id: p.listing.id },
          })
        ).status,
      ).toBe(JobListingStatus.closed);
    }

    it('keeps the attachment when a listing-close sweep commits before a waiting removal', async () => {
      const p = await posting();
      const file = await attachTo(p.wr.id, p.applicant);
      const [swept, removed] = await interleave(
        () => sweep(p, 'race-hold'),
        () =>
          repo.softDeleteWorkRequestAttachment({
            workRequestId: p.wr.id,
            attachmentId: file.id,
            actorId: p.applicant,
          }),
      );
      expect(swept.status === 'fulfilled' && swept.value).toBe(1);
      expect(removed.status === 'rejected' && removed.reason).toMatchObject({
        status: 403,
      });
      expect((await liveAttachments(p.wr.id)).map((a) => a.id)).toEqual([
        file.id,
      ]);
      await sweptState(p);
    });

    it('lets a removal that holds its locks first commit before a listing-close sweep', async () => {
      const p = await posting();
      const file = await attachTo(p.wr.id, p.applicant, 'race-hold.pdf');
      const [removed, swept] = await interleave(
        () =>
          repo.softDeleteWorkRequestAttachment({
            workRequestId: p.wr.id,
            attachmentId: file.id,
            actorId: p.applicant,
          }),
        () => sweep(p, 'Listing closed'),
      );
      expect(removed.status).toBe('fulfilled');
      expect(swept.status === 'fulfilled' && swept.value).toBe(1);
      expect(await liveAttachments(p.wr.id)).toHaveLength(0);
      await sweptState(p);
    });

    async function filledTo(count: number) {
      const { sender, wr } = await direct();
      const existing = [];
      for (let i = 0; i < count; i++)
        existing.push(
          await attachTo(wr.id, sender, i === 0 ? 'race-hold.pdf' : 'f.pdf'),
        );
      return { sender, wr, existing };
    }

    const removeFrom = (
      ctx: { sender: string; wr: { id: string } },
      attachmentId: string,
    ) =>
      repo.softDeleteWorkRequestAttachment({
        workRequestId: ctx.wr.id,
        attachmentId,
        actorId: ctx.sender,
      });

    it('lets an addition at the cap use the slot freed by a removal it waited behind', async () => {
      const ctx = await filledTo(MAX);
      const [removed, added] = await interleave(
        () => removeFrom(ctx, ctx.existing[0].id),
        () => attachTo(ctx.wr.id, ctx.sender),
      );
      expect(removed.status).toBe('fulfilled');
      expect(added.status).toBe('fulfilled');
      const live = (await liveAttachments(ctx.wr.id)).map((a) => a.id);
      expect(live).toHaveLength(MAX);
      expect(live).not.toContain(ctx.existing[0].id);
    });

    it('refuses an addition that waited behind another addition taking the last slot', async () => {
      const ctx = await filledTo(MAX - 1);
      const [first, second] = await interleave(
        () => attachTo(ctx.wr.id, ctx.sender, 'race-hold.pdf'),
        () => attachTo(ctx.wr.id, ctx.sender),
      );
      expect(first.status).toBe('fulfilled');
      expect(second.status === 'rejected' && second.reason).toMatchObject({
        status: 400,
      });
      expect(await liveAttachments(ctx.wr.id)).toHaveLength(MAX);
      expect(
        await prisma.workRequestAttachment.count({
          where: { workRequestId: ctx.wr.id },
        }),
      ).toBe(MAX);
    });

    it('applies a removal that waited behind the addition taking the last slot', async () => {
      const ctx = await filledTo(MAX - 1);
      const [added, removed] = await interleave(
        () => attachTo(ctx.wr.id, ctx.sender, 'race-hold.pdf'),
        () => removeFrom(ctx, ctx.existing[1].id),
      );
      expect(added.status).toBe('fulfilled');
      expect(removed.status).toBe('fulfilled');
      const live = (await liveAttachments(ctx.wr.id)).map((a) => a.id);
      expect(live).toHaveLength(MAX - 1);
      expect(live).not.toContain(ctx.existing[1].id);
    });

    it('keeps a burst of concurrent additions and removals within the cap with an exact final count', async () => {
      for (let round = 0; round < 3; round++) {
        const { sender, wr } = await direct();
        const existing = [];
        for (let i = 0; i < MAX; i++)
          existing.push(await attachTo(wr.id, sender));
        const additions = await Promise.all(
          Array.from({ length: 5 }, () => asset(sender)),
        );
        const removing = existing.slice(0, 3);
        const results = await Promise.allSettled([
          ...removing.map((a) =>
            repo.softDeleteWorkRequestAttachment({
              workRequestId: wr.id,
              attachmentId: a.id,
              actorId: sender,
            }),
          ),
          ...additions.map((a) =>
            repo.createWorkRequestAttachment({
              id: randomUUID(),
              workRequestId: wr.id,
              mediaAssetId: a.id,
              uploadedByUserId: sender,
              originalFileName: 'f.pdf',
              maxAttachments: MAX,
            }),
          ),
        ]);
        const removals = results.slice(0, removing.length);
        const adds = results.slice(removing.length);
        expect(removals.every((r) => r.status === 'fulfilled')).toBe(true);
        const added = adds.filter((r) => r.status === 'fulfilled').length;
        for (const r of adds) {
          if (r.status === 'rejected')
            expect(r.reason).toMatchObject({ status: 400 });
        }
        expect(added).toBeLessThanOrEqual(removing.length);
        const live = await liveAttachments(wr.id);
        expect(live).toHaveLength(MAX - removing.length + added);
        expect(live.length).toBeLessThanOrEqual(MAX);
        expect(
          await prisma.workRequestAttachment.count({
            where: {
              workRequestId: wr.id,
              id: { in: removing.map((a) => a.id) },
              deletedAt: { not: null },
            },
          }),
        ).toBe(removing.length);
      }
    });
  });
});
