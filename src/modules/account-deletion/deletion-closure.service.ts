import {
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, StaffMembershipStatus, StaffRole } from '@prisma/client';
import { SELF_ACTION_FORBIDDEN, STAFF_ACCESS_DENIED } from '../../common/auth/admission.codes';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { DeletionEligibilityService } from './deletion-eligibility.service';
import { hasRecentAuthentication } from './recent-auth';

const CONFIRMATION = 'Delete this account';
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The global switch is required. An absent allow-user variable keeps the
 * existing global behavior. A present but blank or non-UUID value allows nobody.
 */
export function closureEnabledFor(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.ACCOUNT_DELETION_CLOSURE_ENABLED !== 'true') return false;
  if (!Object.prototype.hasOwnProperty.call(env, 'ACCOUNT_DELETION_CLOSURE_ALLOW_USER_ID')) {
    return true;
  }
  const configured = env.ACCOUNT_DELETION_CLOSURE_ALLOW_USER_ID?.trim() ?? '';
  if (!USER_ID.test(configured)) return false;
  return configured.toLowerCase() === userId.trim().toLowerCase();
}

type StaffActor = { issuer: string; subjectId: string };

@Injectable()
export class DeletionClosureService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eligibility: DeletionEligibilityService,
  ) {}

  confirmSelf(
    userId: string,
    idempotencyKey: string,
    issuedAtSeconds: number | undefined,
    confirmation: string,
  ) {
    this.requireEnabled(userId);
    if (confirmation !== CONFIRMATION) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CONFIRMATION_REQUIRED',
        message: 'Type the confirmation exactly.',
      });
    }
    if (!hasRecentAuthentication(issuedAtSeconds)) {
      throw new UnauthorizedException({
        statusCode: 401,
        code: 'RECENT_AUTH_REQUIRED',
        message: 'Sign in again before deleting this account.',
      });
    }
    return this.close(userId, {
      origin: 'self',
      idempotencyKey: cleanKey(idempotencyKey),
    });
  }

  confirmStaff(
    actor: StaffActor,
    userId: string,
    body: { reason: string; confirmedEmail: string; idempotencyKey: string },
  ) {
    this.requireEnabled(userId);
    const reason = body.reason.trim();
    if (reason.length < 3 || reason.length > 500) {
      throw new ConflictException({
        statusCode: 409,
        code: 'REASON_REQUIRED',
        message: 'A staff reason is required.',
      });
    }
    return this.close(userId, {
      origin: 'staff',
      idempotencyKey: cleanKey(body.idempotencyKey),
      actor,
      reason,
      confirmedEmail: body.confirmedEmail.trim().toLowerCase(),
    });
  }

  private requireEnabled(userId: string) {
    if (!closureEnabledFor(userId)) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CLOSURE_NOT_ENABLED',
        message: 'Final deletion is not available yet.',
      });
    }
  }

  private async close(
    userId: string,
    input: {
      origin: 'self' | 'staff';
      idempotencyKey: string;
      actor?: StaffActor;
      reason?: string;
      confirmedEmail?: string;
    },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const replay = await tx.accountDeletionRequest.findFirst({
        where: { userId, closureIdempotencyKey: input.idempotencyKey, status: 'closed' },
      });
      if (replay) return { outcome: 'replayed' as const, status: 'processing' as const };

      let staffMemberId: string | null = null;
      if (input.origin === 'staff' && input.actor) {
        const member = await lockStaff(tx, input.actor.issuer, input.actor.subjectId);
        if (
          !member ||
          member.status !== StaffMembershipStatus.active ||
          member.role !== StaffRole.operator
        ) {
          throw new ForbiddenException({
            statusCode: 403,
            code: STAFF_ACCESS_DENIED,
            message: 'Staff access is required.',
          });
        }
        if (member.linkedProductUserId === userId) {
          throw new ForbiddenException({
            statusCode: 403,
            code: SELF_ACTION_FORBIDDEN,
            message: 'An operator cannot delete the linked product account from this session.',
          });
        }
        staffMemberId = member.id;
      }

      // Marketplace order: listings, engagements, requests, applications, users.
      // NO KEY UPDATE leaves room for acceptance's foreign-key check on the listing.
      await tx.$queryRaw`
        SELECT id FROM job_listings
        WHERE poster_id = ${userId}::uuid AND deleted_at IS NULL
        ORDER BY id
        FOR NO KEY UPDATE
      `;
      await tx.$queryRaw`
        SELECT id FROM work_engagements
        WHERE deleted_at IS NULL
          AND (client_id = ${userId}::uuid OR provider_id = ${userId}::uuid)
        ORDER BY id
        FOR UPDATE
      `;
      await tx.$queryRaw`
        SELECT id FROM work_requests
        WHERE deleted_at IS NULL
          AND (sender_user_id = ${userId}::uuid OR recipient_user_id = ${userId}::uuid)
        ORDER BY id
        FOR UPDATE
      `;
      await tx.$queryRaw`
        SELECT a.id FROM job_applications a
        JOIN job_listings l ON l.id = a.listing_id
        WHERE a.applicant_id = ${userId}::uuid OR l.poster_id = ${userId}::uuid
        ORDER BY a.id
        FOR UPDATE OF a
      `;
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
      const user = await tx.user.findUnique({
        where: { id: userId },
        include: { profile: true },
      });
      const closedAgain = await tx.accountDeletionRequest.findFirst({
        where: { userId, closureIdempotencyKey: input.idempotencyKey, status: 'closed' },
      });
      if (closedAgain) return { outcome: 'replayed' as const, status: 'processing' as const };
      if (!user || user.deletedAt) {
        throw new UnauthorizedException({
          statusCode: 401,
          code: 'ACCOUNT_UNAVAILABLE',
          message: 'This account is unavailable.',
        });
      }
      if (input.origin === 'staff' && input.confirmedEmail !== user.email.toLowerCase()) {
        throw new ConflictException({
          statusCode: 409,
          code: 'CONFIRMATION_REQUIRED',
          message: 'Confirm the exact account email.',
        });
      }

      const decision = await this.eligibility.evaluateInTransaction(tx, userId);
      if (decision.status !== 'eligible') {
        throw new ConflictException({
          statusCode: 409,
          code: decision.status === 'unavailable' ? 'ELIGIBILITY_UNAVAILABLE' : 'DELETION_BLOCKED',
          message: 'Deletion cannot proceed.',
          blockers: decision.status === 'blocked' ? decision.blockers : [],
        });
      }
      await requireInvoiceSnapshots(tx, userId);

      const request = await ensureOrigin(tx, userId, input, staffMemberId);
      const reviewAssetIds = await reviewAssetIdsFor(tx, userId);
      await removePersonalContent(tx, userId, user.displayName, user.username);
      const fileKeys = await deletableFileKeys(tx, userId, reviewAssetIds);
      const now = new Date();
      await tx.user.update({
        where: { id: userId },
        data: {
          deletedAt: now,
          email: `deleted+${userId}@invalid.mawahib`,
          username: `deleted_${userId.replaceAll('-', '').slice(0, 24)}`,
          displayName: 'Deleted user',
          isVerified: false,
        },
      });
      if (user.profile) {
        await tx.profile.update({
          where: { userId },
          data: {
            bio: '',
            title: null,
            avatarUrl: null,
            coverUrl: null,
            phoneE164: null,
            phoneVerified: false,
            aboutJson: Prisma.JsonNull,
            locationCity: null,
            locationCountry: null,
            countryCode: null,
            locationCode: null,
          },
        });
      }
      await tx.userSkill.deleteMany({ where: { userId } });
      await tx.accountDeletionRequest.update({
        where: { id: request.id },
        data: {
          status: 'closed',
          closedAt: now,
          closureIdempotencyKey: input.idempotencyKey,
          completionEmail: user.email,
        },
      });
      await tx.accountDeletionCleanupTask.create({
        data: { requestId: request.id, userId, kind: 'auth_user' },
      });
      if (fileKeys.length) {
        await tx.accountDeletionCleanupTask.createMany({
          data: fileKeys.map((file) => ({
            requestId: request.id,
            userId,
            kind: 'storage_object' as const,
            bucket: file.bucket,
            objectKey: file.objectKey,
          })),
        });
      }
      await tx.accountDeletionCleanupTask.create({
        data: { requestId: request.id, userId, kind: 'completion_email' },
      });
      if (fileKeys.length) {
        for (const file of fileKeys) {
          await tx.mediaAsset.updateMany({
            where: { bucket: file.bucket, objectKey: file.objectKey },
            data: { deletedAt: now },
          });
        }
      }
      if (input.origin === 'staff' && staffMemberId && input.actor && input.reason) {
        await tx.staffAuditEvent.create({
          data: {
            action: 'account_deleted',
            targetSubjectId: userId,
            targetAccountId: userId,
            actorSubjectId: input.actor.subjectId,
            actorStaffMemberId: staffMemberId,
            reason: input.reason,
          },
        });
      }
      return { outcome: 'closed' as const, status: 'processing' as const };
    }, { maxWait: 5_000, timeout: 60_000 });
  }
}

function cleanKey(value: string): string {
  const key = value.trim();
  if (!key || key.length > 128) {
    throw new ConflictException({
      statusCode: 409,
      code: 'REQUEST_KEY_REQUIRED',
      message: 'A request key is required.',
    });
  }
  return key;
}

async function lockStaff(
  tx: Prisma.TransactionClient,
  issuer: string,
  subjectId: string,
) {
  const rows = await tx.$queryRaw<
    Array<{
      id: string;
      status: StaffMembershipStatus;
      role: StaffRole;
      linked_product_user_id: string | null;
    }>
  >`
    SELECT id::text AS id,
           status::text AS status,
           role::text AS role,
           linked_product_user_id::text AS linked_product_user_id
    FROM staff_members
    WHERE issuer = ${issuer}
      AND subject_id = CAST(${subjectId} AS uuid)
    FOR UPDATE
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    role: row.role,
    linkedProductUserId: row.linked_product_user_id,
  };
}

async function ensureOrigin(
  tx: Prisma.TransactionClient,
  userId: string,
  input: {
    origin: 'self' | 'staff';
    reason?: string;
    actor?: StaffActor;
  },
  staffMemberId: string | null,
) {
  const pending = await tx.accountDeletionRequest.findFirst({
    where: { userId, status: 'pending' },
  });
  if (input.origin === 'self') {
    if (!pending?.selfRequestedAt) {
      throw new ConflictException({
        statusCode: 409,
        code: 'DELETION_ORIGIN_REQUIRED',
        message: 'Confirm deletion from your own request.',
      });
    }
    return pending;
  }
  if (!staffMemberId) {
    throw new ForbiddenException({
      statusCode: 403,
      code: STAFF_ACCESS_DENIED,
      message: 'Staff access is required.',
    });
  }
  const now = new Date();
  if (!pending) {
    return tx.accountDeletionRequest.create({
      data: {
        userId,
        status: 'pending',
        staffRequestedAt: now,
        staffMemberId,
        staffReason: input.reason,
      },
    });
  }
  if (pending.staffMemberId && pending.staffMemberId !== staffMemberId) {
    throw new ConflictException({
      statusCode: 409,
      code: 'DELETION_ORIGIN_REQUIRED',
      message: 'Another staff request is already active for this account.',
    });
  }
  if (!pending.staffRequestedAt) {
    return tx.accountDeletionRequest.update({
      where: { id: pending.id },
      data: {
        staffRequestedAt: now,
        staffMemberId,
        staffReason: input.reason,
      },
    });
  }
  return pending;
}

async function requireInvoiceSnapshots(tx: Prisma.TransactionClient, userId: string) {
  const payments = await tx.payment.findMany({
    where: {
      status: 'succeeded',
      OR: [{ payerUserId: userId }, { payeeUserId: userId }],
    },
    include: {
      invoice: {
        select: {
          status: true,
          documentMediaAssetId: true,
          payerDisplayName: true,
          payeeDisplayName: true,
          description: true,
        },
      },
    },
  });
  for (const payment of payments) {
    const snapshot = payment.invoice;
    if (snapshot?.status === 'generated' && snapshot.documentMediaAssetId) continue;
    if (
      snapshot?.payerDisplayName &&
      snapshot.payeeDisplayName &&
      snapshot.description != null
    ) {
      continue;
    }
    throw new ConflictException({
      statusCode: 409,
      code: 'INVOICE_SNAPSHOT_UNAVAILABLE',
      message:
        'A succeeded payment has no truthful invoice snapshot. Deletion will not invent historical names.',
      paymentId: payment.id,
    });
  }
}

async function reviewAssetIdsFor(tx: Prisma.TransactionClient, userId: string) {
  const media = await tx.engagementReviewMedia.findMany({
    where: { review: { OR: [{ reviewerId: userId }, { revieweeId: userId }] } },
    select: { mediaAssetId: true },
  });
  return media.map((row) => row.mediaAssetId);
}

async function removePersonalContent(
  tx: Prisma.TransactionClient,
  userId: string,
  displayName: string,
  username: string,
) {
  const now = new Date();
  await tx.conversation.updateMany({
    where: { participants: { some: { userId } } },
    data: { archivedAt: now },
  });
  await tx.connection.updateMany({
    where: { OR: [{ userLowId: userId }, { userHighId: userId }], endedAt: null },
    data: { endedAt: now },
  });
  await tx.connectionRequest.deleteMany({
    where: { OR: [{ fromUserId: userId }, { toUserId: userId }] },
  });
  await eraseListings(tx, userId);
  await eraseServices(tx, userId);
  await tx.workRequest.updateMany({
    where: {
      status: { in: ['pending', 'changes_requested', 'changes_declined'] },
      OR: [{ senderUserId: userId }, { recipientUserId: userId }],
    },
    data: { status: 'withdrawn' },
  });
  await tx.jobApplication.updateMany({
    where: { applicantId: userId, status: { in: ['submitted', 'under_review'] } },
    data: { status: 'withdrawn', coverLetter: '' },
  });
  await tx.jobApplication.updateMany({
    where: { applicantId: userId },
    data: { coverLetter: '' },
  });
  const reviews = await tx.engagementReview.findMany({
    where: { OR: [{ reviewerId: userId }, { revieweeId: userId }] },
    select: { id: true },
  });
  const reviewIds = reviews.map((row) => row.id);
  if (reviewIds.length) {
    await tx.engagementReviewMedia.deleteMany({ where: { reviewId: { in: reviewIds } } });
    await tx.engagementReview.deleteMany({ where: { id: { in: reviewIds } } });
  }
  await tx.postLike.deleteMany({ where: { userId } });
  await tx.postSave.deleteMany({ where: { userId } });
  await tx.postComment.deleteMany({ where: { authorId: userId } });
  // Author-side story views leave with the story audience; viewer-side rows
  // stay until those stories expire and show as Deleted user.
  await tx.storyView.deleteMany({ where: { story: { authorId: userId } } });
  const posts = await tx.post.findMany({ where: { authorId: userId }, select: { id: true } });
  if (posts.length) {
    await tx.post.deleteMany({ where: { id: { in: posts.map((row) => row.id) } } });
  }
  await tx.portfolioProject.deleteMany({ where: { userId } });
  if (displayName.trim()) {
    await tx.$executeRaw`
      UPDATE notifications
      SET title = replace(title, ${displayName}, 'Deleted user'),
          body = replace(body, ${displayName}, 'Deleted user')
      WHERE actor_id = ${userId}::uuid
    `;
  }
  if (username.trim()) {
    await tx.$executeRaw`
      UPDATE notifications
      SET title = replace(title, ${username}, 'Deleted user'),
          body = replace(body, ${username}, 'Deleted user')
      WHERE actor_id = ${userId}::uuid
    `;
  }
  await tx.notification.deleteMany({ where: { recipientId: userId } });
}

async function eraseListings(tx: Prisma.TransactionClient, userId: string) {
  const listings = await tx.jobListing.findMany({
    where: { posterId: userId, deletedAt: null },
    select: { id: true },
  });
  for (const listing of listings) {
    await tx.$queryRaw`SELECT id FROM job_listings WHERE id = ${listing.id}::uuid FOR UPDATE`;
    const [applications, engagements, requests, reports] = await Promise.all([
      tx.jobApplication.count({ where: { listingId: listing.id } }),
      tx.workEngagement.count({ where: { listingId: listing.id } }),
      tx.workRequest.count({ where: { jobListingId: listing.id } }),
      tx.contentReport.count({ where: { targetId: listing.id } }),
    ]);
    if (applications + engagements + requests + reports === 0) {
      await tx.jobListing.delete({ where: { id: listing.id } });
      continue;
    }
    await tx.jobListing.update({
      where: { id: listing.id },
      data: {
        status: 'closed',
        title: 'Removed listing',
        companyName: null,
        description: '',
        skills: [],
        salaryLabel: null,
        location: '',
        customCategory: null,
        exploreTag: null,
      },
    });
    await tx.jobSkill.deleteMany({ where: { listingId: listing.id } });
  }
  await tx.jobSave.deleteMany({ where: { userId } });
}

async function eraseServices(tx: Prisma.TransactionClient, userId: string) {
  const offerings = await tx.serviceOffering.findMany({
    where: { userId, deletedAt: null },
    select: { id: true },
  });
  for (const offering of offerings) {
    await tx.$queryRaw`SELECT id FROM service_offerings WHERE id = ${offering.id}::uuid FOR UPDATE`;
    const [engagements, requests, reports] = await Promise.all([
      tx.workEngagement.count({ where: { serviceOfferingId: offering.id } }),
      tx.workRequest.count({ where: { serviceOfferingId: offering.id } }),
      tx.contentReport.count({ where: { targetId: offering.id } }),
    ]);
    if (engagements + requests + reports === 0) {
      await tx.serviceOffering.delete({ where: { id: offering.id } });
      continue;
    }
    await tx.serviceMedia.deleteMany({ where: { offeringId: offering.id } });
    await tx.servicePackage.deleteMany({ where: { offeringId: offering.id } });
    await tx.serviceAddon.deleteMany({ where: { offeringId: offering.id } });
    await tx.serviceSkill.deleteMany({ where: { offeringId: offering.id } });
    await tx.serviceOffering.update({
      where: { id: offering.id },
      data: {
        status: 'archived',
        title: 'Removed service',
        description: '',
        category: null,
        customCategory: null,
      },
    });
  }
  await tx.serviceSave.deleteMany({ where: { userId } });
}

async function deletableFileKeys(
  tx: Prisma.TransactionClient,
  userId: string,
  reviewAssetIds: string[],
) {
  const owned = await tx.mediaAsset.findMany({
    where: { ownerId: userId, deletedAt: null },
    select: { id: true, bucket: true, objectKey: true },
  });
  const extra = reviewAssetIds.length
    ? await tx.mediaAsset.findMany({
        where: { id: { in: reviewAssetIds }, deletedAt: null },
        select: { id: true, bucket: true, objectKey: true },
      })
    : [];
  const candidates = new Map<string, { id: string; bucket: string; objectKey: string }>();
  for (const row of [...owned, ...extra]) candidates.set(row.id, row);
  const ids = [...candidates.keys()];
  if (!ids.length) return [];
  const kept = new Set<string>();
  const [invoices, messages, workFiles, reviews, services, posts, portfolio, stories] = await Promise.all([
    tx.invoice.findMany({
      where: { documentMediaAssetId: { in: ids } },
      select: { documentMediaAssetId: true },
    }),
    tx.messageAttachment.findMany({
      where: { mediaAssetId: { in: ids } },
      select: { mediaAssetId: true },
    }),
    tx.workRequestAttachment.findMany({
      where: { mediaAssetId: { in: ids } },
      select: { mediaAssetId: true },
    }),
    tx.engagementReviewMedia.findMany({
      where: { mediaAssetId: { in: ids } },
      select: { mediaAssetId: true },
    }),
    tx.serviceMedia.findMany({
      where: { mediaAssetId: { in: ids } },
      select: { mediaAssetId: true },
    }),
    tx.postMedia.findMany({
      where: { mediaAssetId: { in: ids } },
      select: { mediaAssetId: true },
    }),
    tx.portfolioMedia.findMany({
      where: { mediaAssetId: { in: ids } },
      select: { mediaAssetId: true },
    }),
    tx.story.findMany({
      where: { mediaAssetId: { in: ids } },
      select: { mediaAssetId: true },
    }),
  ]);
  for (const row of invoices) if (row.documentMediaAssetId) kept.add(row.documentMediaAssetId);
  for (const row of messages) kept.add(row.mediaAssetId);
  for (const row of workFiles) kept.add(row.mediaAssetId);
  for (const row of reviews) kept.add(row.mediaAssetId);
  for (const row of services) kept.add(row.mediaAssetId);
  for (const row of posts) kept.add(row.mediaAssetId);
  for (const row of portfolio) kept.add(row.mediaAssetId);
  for (const row of stories) kept.add(row.mediaAssetId);
  return [...candidates.values()]
    .filter((row) => !kept.has(row.id))
    .map((row) => ({ bucket: row.bucket, objectKey: row.objectKey }));
}
