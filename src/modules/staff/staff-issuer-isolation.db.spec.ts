/**
 * Staff issuer isolation: directory, assignee picker, assignment write, and
 * display of a case held by another issuer's reviewer.
 */
import {
  PrismaClient,
  StaffMembershipStatus,
  StaffRole,
  WorkEngagementStatus,
} from '@prisma/client';
import { AdminReadService } from './admin-read.service';
import { DisputeCaseActionsService } from './dispute-case-actions.service';
import { DisputeCaseService } from './dispute-case.service';

const ISSUER_A = 'https://staff-a.example/auth/v1';
const ISSUER_B = 'https://staff-b.example/auth/v1';

const databaseUrl = localDatabaseUrl(process.env.STAFF_ISSUER_ISOLATION_DATABASE_URL);

function localDatabaseUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let hostname = '';
  let database = '';
  try {
    const parsed = new URL(value);
    hostname = parsed.hostname;
    database = parsed.pathname.replace(/^\//, '');
  } catch {
    throw new Error(
      'STAFF_ISSUER_ISOLATION_DATABASE_URL is not a valid database URL.',
    );
  }
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
    throw new Error(
      'STAFF_ISSUER_ISOLATION_DATABASE_URL must point at a local disposable database.',
    );
  }
  if (!/(race|test|tests|suites?|disposable|scratch)$/i.test(database)) {
    throw new Error(
      'STAFF_ISSUER_ISOLATION_DATABASE_URL must name a disposable database (…_test).',
    );
  }
  return value;
}

describe('staff issuer isolation on a disposable database', () => {
  if (!databaseUrl) {
    it.skip('requires STAFF_ISSUER_ISOLATION_DATABASE_URL', () => undefined);
    return;
  }

  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const admin = new AdminReadService(prisma as never);
  const cases = new DisputeCaseService(prisma as never);
  const actions = new DisputeCaseActionsService(prisma as never);

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE dispute_case_events, dispute_cases, engagement_events, work_engagements, staff_audit_events, staff_members, users CASCADE',
    );
  });

  async function seedUsers() {
    const clientId = crypto.randomUUID();
    const providerId = crypto.randomUUID();
    await prisma.user.create({
      data: {
        id: clientId,
        email: `${clientId}@issuer.test`,
        accountType: 'business',
        displayName: 'Client',
        username: `c${clientId.slice(0, 12)}`,
      },
    });
    await prisma.user.create({
      data: {
        id: providerId,
        email: `${providerId}@issuer.test`,
        accountType: 'talent',
        displayName: 'Provider',
        username: `p${providerId.slice(0, 12)}`,
      },
    });
    return { clientId, providerId };
  }

  async function seedStaff(input: {
    issuer: string;
    subjectId?: string;
    email?: string | null;
    status?: StaffMembershipStatus;
    linkedProductUserId?: string | null;
  }) {
    return prisma.staffMember.create({
      data: {
        issuer: input.issuer,
        subjectId: input.subjectId ?? crypto.randomUUID(),
        status: input.status ?? StaffMembershipStatus.active,
        role: StaffRole.operator,
        invitedEmail: input.email === undefined ? `${crypto.randomUUID()}@staff.test` : input.email,
        linkedProductUserId: input.linkedProductUserId ?? null,
      },
    });
  }

  async function openCase(clientId: string, providerId: string) {
    const engagementId = crypto.randomUUID();
    await prisma.workEngagement.create({
      data: {
        id: engagementId,
        clientId,
        providerId,
        title: 'Issuer isolation case',
        status: WorkEngagementStatus.disputed,
        source: 'direct',
      },
    });
    const opening = await prisma.engagementEvent.create({
      data: {
        engagementId,
        fromStatus: WorkEngagementStatus.in_progress,
        toStatus: WorkEngagementStatus.disputed,
        actorId: clientId,
        note: 'Please review',
      },
    });
    return prisma.disputeCase.findUniqueOrThrow({
      where: { openedEventId: opening.id },
    });
  }

  it('scopes the directory to the signed-in issuer across matching subjects and emails', async () => {
    const sharedSubject = crypto.randomUUID();
    const sharedEmail = 'same@example.com';
    const a = await seedStaff({
      issuer: ISSUER_A,
      subjectId: sharedSubject,
      email: sharedEmail,
    });
    await seedStaff({
      issuer: ISSUER_B,
      subjectId: sharedSubject,
      email: sharedEmail,
    });
    await seedStaff({ issuer: ISSUER_A, status: StaffMembershipStatus.pending });
    await seedStaff({ issuer: ISSUER_A, status: StaffMembershipStatus.inactive });
    await seedStaff({ issuer: ISSUER_A, status: StaffMembershipStatus.recovery });
    await seedStaff({ issuer: ISSUER_B, status: StaffMembershipStatus.active });

    const directory = await admin.listStaffDirectory(ISSUER_A, {});
    expect(directory.total).toBe(4);
    expect(directory.items.every((item) => item.id !== undefined)).toBe(true);
    expect(directory.items.map((item) => item.id)).toContain(a.id);
    expect(directory.items).toHaveLength(4);
    expect(JSON.stringify(directory)).not.toContain(ISSUER_B);
  });

  it('lists only same-issuer assignees and rejects a foreign active operator ID', async () => {
    const { clientId, providerId } = await seedUsers();
    const actor = await seedStaff({ issuer: ISSUER_A, email: 'actor@a.example' });
    const peer = await seedStaff({ issuer: ISSUER_A, email: 'peer@a.example' });
    const foreign = await seedStaff({ issuer: ISSUER_B, email: 'foreign@b.example' });
    const inactive = await seedStaff({
      issuer: ISSUER_A,
      email: 'inactive@a.example',
      status: StaffMembershipStatus.inactive,
    });
    const dispute = await openCase(clientId, providerId);

    const picker = await cases.assignees(dispute.id, {
      issuer: ISSUER_A,
      subjectId: actor.subjectId,
    });
    expect(picker.items.map((item) => item.staffMemberId).sort()).toEqual(
      [actor.id, peer.id].sort(),
    );
    expect(picker.items.some((item) => item.staffMemberId === foreign.id)).toBe(
      false,
    );
    expect(picker.items.some((item) => item.staffMemberId === inactive.id)).toBe(
      false,
    );

    await expect(
      actions.changeAssignment(
        dispute.id,
        { issuer: ISSUER_A, subjectId: actor.subjectId },
        {
          assigneeStaffMemberId: foreign.id,
          note: 'Foreign',
          expectedRevision: dispute.revision,
          idempotencyKey: crypto.randomUUID(),
        },
      ),
    ).rejects.toMatchObject({ response: { code: 'ASSIGNEE_UNAVAILABLE' } });

    const unchanged = await prisma.disputeCase.findUniqueOrThrow({
      where: { id: dispute.id },
    });
    expect(unchanged.assigneeStaffMemberId).toBeNull();
    expect(unchanged.revision).toBe(dispute.revision);
    expect(
      await prisma.disputeCaseEvent.count({ where: { caseId: dispute.id } }),
    ).toBe(0);

    await expect(
      actions.changeAssignment(
        dispute.id,
        { issuer: ISSUER_A, subjectId: actor.subjectId },
        {
          assigneeStaffMemberId: inactive.id,
          note: 'Inactive',
          expectedRevision: dispute.revision,
          idempotencyKey: crypto.randomUUID(),
        },
      ),
    ).rejects.toMatchObject({ response: { code: 'ASSIGNEE_UNAVAILABLE' } });

    const assigned = await actions.changeAssignment(
      dispute.id,
      { issuer: ISSUER_A, subjectId: actor.subjectId },
      {
        assigneeStaffMemberId: peer.id,
        note: 'Same issuer',
        expectedRevision: dispute.revision,
        idempotencyKey: crypto.randomUUID(),
      },
    );
    expect(assigned.case.assigneeStaffMemberId).toBe(peer.id);
  });

  it('marks a foreign current assignee unavailable and allows reassignment without rewriting history labels', async () => {
    const { clientId, providerId } = await seedUsers();
    const actor = await seedStaff({ issuer: ISSUER_A, email: 'actor@a.example' });
    const peer = await seedStaff({ issuer: ISSUER_A, email: 'peer@a.example' });
    const foreign = await seedStaff({
      issuer: ISSUER_B,
      email: 'held@b.example',
    });
    const dispute = await openCase(clientId, providerId);
    await prisma.disputeCase.update({
      where: { id: dispute.id },
      data: { assigneeStaffMemberId: foreign.id, assignedAt: new Date() },
    });

    const list = await cases.list(
      { issuer: ISSUER_A, subjectId: actor.subjectId },
      {},
    );
    expect(list.items[0].assignee).toMatchObject({
      staffMemberId: foreign.id,
      label: 'held@b.example',
      membershipStatus: 'unavailable',
      isSelf: false,
    });

    const detail = await cases.detail(dispute.id, {
      issuer: ISSUER_A,
      subjectId: actor.subjectId,
    });
    expect(detail.assignment.assignee).toMatchObject({
      staffMemberId: foreign.id,
      membershipStatus: 'unavailable',
      isSelf: false,
    });
    expect(detail.viewer.allowedActions).toEqual(
      expect.arrayContaining(['assign', 'unassign']),
    );
    expect(detail.viewer.allowedActions).not.toEqual(
      expect.arrayContaining(['start_review', 'close', 'note']),
    );

    await expect(
      actions.changeAssignment(
        dispute.id,
        { issuer: ISSUER_A, subjectId: actor.subjectId },
        {
          assigneeStaffMemberId: foreign.id,
          note: 'Same foreign id again',
          expectedRevision: dispute.revision,
          idempotencyKey: crypto.randomUUID(),
        },
      ),
    ).rejects.toMatchObject({ response: { code: 'ASSIGNEE_UNAVAILABLE' } });

    const cleared = await actions.changeAssignment(
      dispute.id,
      { issuer: ISSUER_A, subjectId: actor.subjectId },
      {
        assigneeStaffMemberId: null,
        note: 'Clear foreign holder',
        expectedRevision: dispute.revision,
        idempotencyKey: crypto.randomUUID(),
      },
    );
    expect(cleared.case.assigneeStaffMemberId).toBeNull();
    const unassigned = await prisma.disputeCaseEvent.findFirstOrThrow({
      where: { caseId: dispute.id, action: 'unassigned' },
    });
    expect(unassigned.previousAssigneeStaffMemberId).toBe(foreign.id);
    expect(unassigned.resultingAssigneeStaffMemberId).toBeNull();

    const afterClear = await prisma.disputeCase.findUniqueOrThrow({
      where: { id: dispute.id },
    });
    const reassigned = await actions.changeAssignment(
      dispute.id,
      { issuer: ISSUER_A, subjectId: actor.subjectId },
      {
        assigneeStaffMemberId: peer.id,
        note: 'Take over',
        expectedRevision: afterClear.revision,
        idempotencyKey: crypto.randomUUID(),
      },
    );
    expect(reassigned.case.assigneeStaffMemberId).toBe(peer.id);
    const event = await prisma.disputeCaseEvent.findFirstOrThrow({
      where: { caseId: dispute.id, action: 'assigned' },
    });
    expect(event.previousAssigneeStaffMemberId).toBeNull();
    expect(event.resultingAssigneeStaffMemberId).toBe(peer.id);
  });

  it('still refuses a same-issuer participant-linked assignee', async () => {
    const { clientId, providerId } = await seedUsers();
    const actor = await seedStaff({ issuer: ISSUER_A });
    const linked = await seedStaff({
      issuer: ISSUER_A,
      linkedProductUserId: providerId,
    });
    const dispute = await openCase(clientId, providerId);

    await expect(
      actions.changeAssignment(
        dispute.id,
        { issuer: ISSUER_A, subjectId: actor.subjectId },
        {
          assigneeStaffMemberId: linked.id,
          note: 'Participant',
          expectedRevision: dispute.revision,
          idempotencyKey: crypto.randomUUID(),
        },
      ),
    ).rejects.toMatchObject({ response: { code: 'ASSIGNEE_IS_PARTICIPANT' } });
  });
});
