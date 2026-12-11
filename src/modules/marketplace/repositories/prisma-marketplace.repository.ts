import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { refuseNewObligation } from '../../account-deletion/deletion-obligation';
import { assertPairOpen } from '../../user-blocks/pair-block';
import { assertAssetAttachable } from '../../account-deletion/asset-attachment';
import {
  JobApplicationStatus,
  JobListingStatus,
  JobPricingType,
  MediaPurpose,
  MediaStatus,
  Prisma,
  WorkEngagementSource,
  WorkEngagementStatus,
  WorkRequestEventType,
  WorkRequestSource,
  WorkRequestStatus,
  type EngagementReview,
  type WorkRequest,
} from '@prisma/client';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { canSaveJob, SAVED_JOB_CLOSED_FAMILY, savedJobWhere } from '../saved-job.query';
import { resolveCanonicalTaxonomy } from '../../taxonomy/canonical-taxonomy';
import {
  resolveCustomCategory,
  taxonomyColumnPatch,
} from '../../taxonomy/custom-category';
import {
  DEFAULT_CURRENCY,
  businessTodayIso,
  formatDeadline,
  toJson,
  type WorkRequestTerms,
} from '../work-request-terms';
import {
  CALENDAR_SCHEDULED_LIMIT,
  CALENDAR_SCHEDULED_STATUSES,
  CALENDAR_UNSCHEDULED_LIMIT,
  CALENDAR_UNSCHEDULED_STATUSES,
  type CalendarScheduleQuery,
  type CalendarScheduleRow,
  type CalendarUnscheduledQuery,
  type CalendarUnscheduledRow,
  type EngagementScheduleStateRow,
} from '../calendar-read';
import {
  deadlineFromAgreedTerms,
  scheduleCreateData,
  scheduleFromAgreedDeadline,
  scheduleFromDuration,
} from '../engagement-schedule';
import { attachmentsLocked } from '../review-state';
import { asWorkRequestConflict, workRequestChanged } from '../work-request-conflict';
import type {
  ApplicationStatusChange,
  CreateListingInput,
  CreateWorkRequestInput,
  JobApplicationWithRelations,
  JobListingWithPoster,
  ListListingsFilter,
  ListWorkRequestsFilter,
  MarketplaceRepository,
  ServiceOfferingSnapshot,
  UpdateListingInput,
  UserReviewWithRelations,
  WorkEngagementWithRelations,
  WorkRequestAttachmentWithMedia,
  WorkRequestEventInput,
  WorkRequestStep,
  WorkRequestTransitionInput,
  WorkRequestUnreadSummary,
  WorkRequestWithRelations,
} from './marketplace.repository';

const posterSelect = {
  id: true,
  displayName: true,
  username: true,
  accountType: true,
  accountStatus: true,
  deletedAt: true,
  isVerified: true,
  profile: { select: { avatarUrl: true } },
} as const;

const taxonomySkillInclude = {
  orderBy: { position: 'asc' as const },
  select: {
    position: true,
    skill: { select: { id: true, nameEn: true } },
  },
} as const;

const listingInclude = {
  poster: { select: posterSelect },
  taxonomyCategory: { select: { id: true, nameEn: true, nameAr: true } },
  taxonomySkills: taxonomySkillInclude,
} as const;

const applicationListingInclude = {
  taxonomyCategory: { select: { id: true, nameEn: true, nameAr: true } },
  taxonomySkills: taxonomySkillInclude,
} as const;

const partySelect = {
  id: true,
  displayName: true,
  username: true,
  isVerified: true,
  profile: { select: { avatarUrl: true, title: true } },
} as const;

/** Calendar counterpart. Profile title stays off this select. */
const calendarPartySelect = {
  id: true,
  displayName: true,
  username: true,
  isVerified: true,
  profile: { select: { avatarUrl: true } },
} as const;

const calendarEngagementSelect = {
  id: true,
  title: true,
  status: true,
  clientId: true,
  providerId: true,
  client: { select: calendarPartySelect },
  provider: { select: calendarPartySelect },
  workRequest: { select: { id: true, deletedAt: true } },
} as const;

const workRequestPartySelect = {
  ...partySelect,
  accountType: true,
} as const;

const workRequestInclude = {
  sender: { select: workRequestPartySelect },
  recipient: { select: workRequestPartySelect },
  jobListing: true,
  jobApplication: true,
  serviceOffering: { select: { id: true, title: true } },
  workEngagement: {
    include: {
      reviews: {
        select: {
          id: true,
          reviewerId: true,
          rating: true,
          body: true,
          createdAt: true,
          staffHiddenAt: true,
          media: {
            orderBy: { position: 'asc' as const },
            select: {
              id: true,
              mediaAssetId: true,
              mediaAsset: { select: { mimeType: true } },
            },
          },
        },
      },
    },
  },
  events: { orderBy: { createdAt: 'asc' as const } },
  attachments: {
    where: { deletedAt: null },
    orderBy: { createdAt: 'asc' as const },
    include: { mediaAsset: { select: { mimeType: true, byteSize: true } } },
  },
} as const;

const attachmentInclude = {
  mediaAsset: { select: { mimeType: true, byteSize: true } },
} as const;

@Injectable()
export class PrismaMarketplaceRepository implements MarketplaceRepository {
  private readonly logger = new Logger(PrismaMarketplaceRepository.name);
  constructor(private readonly prisma: PrismaService) {}

  createListing(input: CreateListingInput): Promise<JobListingWithPoster> {
    return this.prisma.$transaction(async (tx) => {
      if ((input.status ?? JobListingStatus.draft) === JobListingStatus.open) {
        await refuseNewObligation(tx, [input.posterId]);
      }
      const taxonomy = await resolveCanonicalTaxonomy(tx, {
        categoryId: input.categoryId,
        skillIds: input.skillIds ?? [],
        requireCategory: true,
      });
      const custom = await resolveCustomCategory(tx, {
        resultingCategoryId: taxonomy.category!.id,
        customCategory: input.customCategory,
        existingCustomCategory: null,
      });
      const columns = taxonomyColumnPatch({
        category: taxonomy.category,
        custom,
        existingCustomCategory: null,
      });
      return tx.jobListing.create({
        data: {
          posterId: input.posterId,
          title: input.title,
          companyName: input.companyName ?? null,
          employmentType: input.employmentType,
          location: input.location,
          currency: input.currency ?? 'SAR',
          pricingType: input.pricingType ?? JobPricingType.negotiable,
          fixedAmount: input.fixedAmount ?? null,
          minAmount: input.minAmount ?? null,
          maxAmount: input.maxAmount ?? null,
          salaryLabel: input.salaryLabel ?? null,
          description: input.description ?? '',
          categoryId: columns.categoryId,
          customCategory: columns.customCategory ?? null,
          exploreTag: columns.legacyLabel,
          skills: (taxonomy.skills ?? []).map((skill) => skill.nameEn),
          taxonomySkills: {
            create: (taxonomy.skills ?? []).map((skill) => ({
              skillId: skill.id,
              position: skill.position,
            })),
          },
          status: input.status ?? JobListingStatus.draft,
          postedAt: input.postedAt ?? null,
        },
        include: listingInclude,
      });
    });
  }

  updateListing(
    id: string,
    input: UpdateListingInput,
  ): Promise<JobListingWithPoster> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        SELECT id FROM job_listings
        WHERE id = ${id}::uuid AND deleted_at IS NULL
        FOR UPDATE
      `;
      const current = await tx.jobListing.findFirst({
        where: { id, deletedAt: null },
        include: { taxonomySkills: { select: { skillId: true } } },
      });
      if (!current) throw new NotFoundException('Job listing not found');
      const nextStatus = input.status ?? current.status;
      if (nextStatus === JobListingStatus.open && current.status !== JobListingStatus.open) {
        await refuseNewObligation(tx, [current.posterId]);
      }
      const taxonomy = await resolveCanonicalTaxonomy(tx, {
        categoryId: input.categoryId,
        skillIds: input.skillIds,
        existingCategoryId: current.categoryId,
        existingSkillIds: current.taxonomySkills.map((row) => row.skillId),
        requireCategory: false,
      });
      const custom = await resolveCustomCategory(tx, {
        resultingCategoryId: taxonomy.category?.id ?? current.categoryId,
        customCategory: input.customCategory,
        existingCustomCategory: current.customCategory,
      });
      const columns = taxonomyColumnPatch({
        category: taxonomy.category,
        custom,
        existingCustomCategory: current.customCategory,
      });
      if (taxonomy.skills) {
        await tx.jobSkill.deleteMany({ where: { listingId: id } });
        if (taxonomy.skills.length > 0) {
          await tx.jobSkill.createMany({
            data: taxonomy.skills.map((skill) => ({
              listingId: id,
              skillId: skill.id,
              position: skill.position,
            })),
          });
        }
      }
      return tx.jobListing.update({
      where: { id },
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.companyName !== undefined
          ? { companyName: input.companyName }
          : {}),
        ...(input.employmentType !== undefined
          ? { employmentType: input.employmentType }
          : {}),
        ...(input.location !== undefined ? { location: input.location } : {}),
        ...(input.pricingType !== undefined
          ? { pricingType: input.pricingType }
          : {}),
        ...(input.fixedAmount !== undefined
          ? { fixedAmount: input.fixedAmount }
          : {}),
        ...(input.minAmount !== undefined
          ? { minAmount: input.minAmount }
          : {}),
        ...(input.maxAmount !== undefined
          ? { maxAmount: input.maxAmount }
          : {}),
        ...(input.salaryLabel !== undefined
          ? { salaryLabel: input.salaryLabel }
          : {}),
        ...(input.description !== undefined
          ? { description: input.description }
          : {}),
        ...(columns.categoryId
          ? {
              categoryId: columns.categoryId,
              exploreTag: columns.legacyLabel,
            }
          : columns.legacyLabel
            ? { exploreTag: columns.legacyLabel }
            : {}),
        ...(columns.customCategory !== undefined
          ? { customCategory: columns.customCategory }
          : {}),
        ...(taxonomy.skills
          ? { skills: taxonomy.skills.map((skill) => skill.nameEn) }
          : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.postedAt !== undefined ? { postedAt: input.postedAt } : {}),
      },
      include: listingInclude,
    });
    });
  }

  async softDeleteListing(id: string): Promise<void> {
    await this.prisma.jobListing.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  findListingById(id: string): Promise<JobListingWithPoster | null> {
    return this.prisma.jobListing.findFirst({
      where: { id, deletedAt: null },
      include: listingInclude,
    });
  }

  private async listingWhere(
    filter: ListListingsFilter,
  ): Promise<Prisma.JobListingWhereInput> {
    const statuses = filter.status
      ? Array.isArray(filter.status)
        ? filter.status
        : [filter.status]
      : undefined;
    const q = filter.q?.trim();
    const legacySkillMatchIds = q ? await this.skillMatchIds(q) : [];
    const taxonomy: Prisma.JobListingWhereInput[] = [];
    if (filter.filterCategoryIds?.length) {
      taxonomy.push({ categoryId: { in: filter.filterCategoryIds } });
    }
    return {
      deletedAt: null,
      ...(filter.posterId
        ? { posterId: filter.posterId }
        : {
            staffHiddenAt: null,
            poster: { deletedAt: null, accountStatus: 'ACTIVE' as const },
            ...(filter.excludePosterIds?.length
              ? { posterId: { notIn: filter.excludePosterIds } }
              : {}),
          }),
      ...(statuses ? { status: { in: statuses } } : {}),
      ...(filter.exploreTag ? { exploreTag: filter.exploreTag } : {}),
      ...(filter.employmentType
        ? { employmentType: filter.employmentType }
        : {}),
      ...(q
        ? {
            OR: [
              { title: { contains: q, mode: 'insensitive' as const } },
              { description: { contains: q, mode: 'insensitive' as const } },
              { companyName: { contains: q, mode: 'insensitive' as const } },
              { location: { contains: q, mode: 'insensitive' as const } },
              { exploreTag: { contains: q, mode: 'insensitive' as const } },
              ...(legacySkillMatchIds.length > 0
                ? [{ id: { in: legacySkillMatchIds } }]
                : []),
              ...(filter.searchSkillIds?.length
                ? [
                    {
                      taxonomySkills: {
                        some: { skillId: { in: filter.searchSkillIds } },
                      },
                    },
                  ]
                : []),
            ],
          }
        : {}),
      ...(taxonomy.length > 0 ? { AND: taxonomy } : {}),
    };
  }

  private async skillMatchIds(q: string): Promise<string[]> {
    const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM job_listings
      WHERE deleted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM unnest(skills) AS sk
          WHERE sk ILIKE ${like} ESCAPE ${'\\'}
        )
    `;
    return rows.map((row) => row.id);
  }

  async listListings(
    filter: ListListingsFilter,
  ): Promise<JobListingWithPoster[]> {
    return this.prisma.jobListing.findMany({
      where: await this.listingWhere(filter),
      include: listingInclude,
      orderBy: [{ postedAt: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
      take: filter.take ?? 50,
      skip: filter.skip ?? 0,
    });
  }

  async countListings(filter: ListListingsFilter): Promise<number> {
    return this.prisma.jobListing.count({
      where: await this.listingWhere(filter),
    });
  }

  async createApplicationWithWorkRequest(input: {
    listingId: string;
    applicantId: string;
    posterId: string;
    coverLetter: string;
    title: string;
    terms: WorkRequestTerms;
  }): Promise<{
    application: JobApplicationWithRelations;
    workRequest: WorkRequestWithRelations;
  }> {
    return this.prisma.$transaction(async (tx) => {
      const openRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT l.id::text AS id
        FROM job_listings l
        JOIN users u ON u.id = l.poster_id
        WHERE l.id = ${input.listingId}::uuid
          AND l.status = 'open'
          AND l.deleted_at IS NULL
          AND l.staff_hidden_at IS NULL
          AND u.deleted_at IS NULL
          AND u.account_status = CAST('ACTIVE' AS "AccountStatus")
        FOR UPDATE OF l
      `;
      if (!openRows[0]) {
        throw new ConflictException('Listing is not open for applications');
      }
      await refuseNewObligation(tx, [input.applicantId, input.posterId]);
      await assertPairOpen(tx, input.applicantId, input.posterId);
      const application = await tx.jobApplication.create({
        data: {
          listingId: input.listingId,
          applicantId: input.applicantId,
          coverLetter: input.coverLetter,
          status: JobApplicationStatus.submitted,
        },
        include: {
          applicant: { select: { ...partySelect, accountType: true } },
          listing: { include: applicationListingInclude },
        },
      });

      const workRequest = await tx.workRequest.create({
        data: {
          source: 'job_posting',
          senderUserId: input.applicantId,
          recipientUserId: input.posterId,
          clientUserId: input.posterId,
          providerUserId: input.applicantId,
          jobListingId: input.listingId,
          jobApplicationId: application.id,
          title: input.title,
          status: WorkRequestStatus.pending,
          termsJson: toJson(input.terms),
          // The sender has obviously seen their own request; the recipient has not.
          senderLastViewedAt: new Date(),
          events: {
            create: {
              type: WorkRequestEventType.created,
              actorId: input.applicantId,
              toStatus: WorkRequestStatus.pending,
              note: 'Application submitted',
            },
          },
        },
        include: workRequestInclude,
      });

      return { application, workRequest };
    });
  }

  findApplicationById(id: string): Promise<JobApplicationWithRelations | null> {
    return this.prisma.jobApplication.findFirst({
      where: { id, deletedAt: null },
      include: {
        applicant: { select: { ...partySelect, accountType: true } },
        listing: { include: applicationListingInclude },
      },
    });
  }

  findApplicationByListingAndApplicant(listingId: string, applicantId: string) {
    return this.prisma.jobApplication.findFirst({
      where: { listingId, applicantId, deletedAt: null },
    });
  }

  listApplicationsForListing(
    listingId: string,
  ): Promise<JobApplicationWithRelations[]> {
    return this.prisma.jobApplication.findMany({
      where: { listingId, deletedAt: null },
      include: {
        applicant: { select: { ...partySelect, accountType: true } },
        listing: { include: applicationListingInclude },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  listApplicationsForApplicant(
    applicantId: string,
  ): Promise<JobApplicationWithRelations[]> {
    return this.prisma.jobApplication.findMany({
      where: { applicantId, deletedAt: null },
      include: {
        applicant: { select: { ...partySelect, accountType: true } },
        listing: { include: applicationListingInclude },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async updateApplicationStatus(
    input: ApplicationStatusChange,
  ): Promise<JobApplicationWithRelations> {
    await this.workRequestTransaction(async (tx) => {
      const owner = await tx.jobApplication.findUnique({
        where: { id: input.id },
        select: { listingId: true },
      });
      if (!owner) throw new NotFoundException('Application not found');
      if (input.reviewer) {
        const listings = await tx.$queryRaw<
          Array<{ poster_id: string; status: JobListingStatus }>
        >`
          SELECT poster_id::text AS poster_id, status::text AS status
          FROM job_listings
          WHERE id = ${owner.listingId}::uuid
          FOR SHARE
        `;
        const listing = listings[0];
        if (!listing || listing.poster_id !== input.actorId) {
          throw new ForbiddenException(
            'Only the listing owner can review applications',
          );
        }
        if (
          listing.status === JobListingStatus.archived ||
          listing.status === JobListingStatus.closed
        ) {
          throw workRequestChanged();
        }
      }

      let request: WorkRequest | null = null;
      if (input.workRequest) {
        request = await this.lockWorkRequest(tx, input.workRequest.id);
        if (
          request.jobApplicationId !== input.id ||
          request.revision !== input.workRequest.expectedRevision
        ) {
          throw workRequestChanged();
        }
      }

      const application = await this.lockApplication(tx, input.id);
      if (!application) throw new NotFoundException('Application not found');
      if (!input.reviewer && application.applicant_id !== input.actorId) {
        throw new ForbiddenException('Only the applicant can withdraw');
      }
      if (application.status !== input.expectedStatus) throw workRequestChanged();
      if (input.status === JobApplicationStatus.accepted) {
        await assertPairOpen(tx, application.applicant_id, application.poster_id);
      }

      if (request && input.workRequest?.step) {
        await this.applyWorkRequestStep(
          tx,
          request,
          input.workRequest.expectedRevision,
          input.workRequest.step,
        );
      }
      const moved = await tx.jobApplication.updateMany({
        where: { id: input.id, status: input.expectedStatus },
        data: { status: input.status },
      });
      if (moved.count !== 1) throw workRequestChanged();
    });
    return this.prisma.jobApplication.findUniqueOrThrow({
      where: { id: input.id },
      include: {
        applicant: { select: { ...partySelect, accountType: true } },
        listing: { include: applicationListingInclude },
      },
    });
  }

  private async workRequestTransaction<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(fn, {
        maxWait: 5_000,
        timeout: 10_000,
      });
    } catch (err) {
      throw asWorkRequestConflict(err);
    }
  }

  /** Row lock first, then the full row, so every decision reads committed state. */
  private async lockWorkRequest(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<WorkRequest> {
    await tx.$executeRaw`
      SELECT id FROM work_requests
      WHERE id = ${id}::uuid AND deleted_at IS NULL
      FOR UPDATE
    `;
    const request = await tx.workRequest.findFirst({
      where: { id, deletedAt: null },
    });
    if (!request) throw new NotFoundException('Work request not found');
    return request;
  }

  private async lockApplication(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<
    | { status: JobApplicationStatus; applicant_id: string; poster_id: string }
    | null
  > {
    const rows = await tx.$queryRaw<
      Array<{ status: JobApplicationStatus; applicant_id: string; poster_id: string }>
    >`
      SELECT a.status::text AS status,
             a.applicant_id::text AS applicant_id,
             l.poster_id::text AS poster_id
      FROM job_applications a
      JOIN job_listings l ON l.id = a.listing_id
      WHERE a.id = ${id}::uuid
      FOR UPDATE OF a
    `;
    return rows[0] ?? null;
  }

  /**
   * Party, status, and revision are rechecked on the locked row. Parties and
   * source never change, and the revision covers every negotiation field, so
   * a match means the caller's role and turn decisions still hold.
   */
  private async applyWorkRequestStep(
    tx: Prisma.TransactionClient,
    request: WorkRequest,
    expectedRevision: number,
    step: WorkRequestStep,
  ): Promise<void> {
    const sideUserId =
      step.actorSide === 'sender' ? request.senderUserId : request.recipientUserId;
    if (sideUserId !== step.actorId) {
      throw new ForbiddenException('You are not a party to this request');
    }
    if (request.revision !== expectedRevision || request.status !== step.from) {
      throw workRequestChanged();
    }
    if (step.to === WorkRequestStatus.changes_requested) {
      await assertPairOpen(tx, request.clientUserId, request.providerUserId);
    }
    const data = step.data;
    const moved = await tx.workRequest.updateMany({
      where: {
        id: request.id,
        status: step.from,
        revision: expectedRevision,
        deletedAt: null,
      },
      data: {
        status: step.to,
        // The actor has seen what they just did; only the other side is unread.
        ...(step.actorSide === 'sender'
          ? { senderLastViewedAt: new Date() }
          : { recipientLastViewedAt: new Date() }),
        ...(data?.proposedTerms !== undefined
          ? {
              proposedTermsJson:
                data.proposedTerms === null
                  ? Prisma.DbNull
                  : toJson(data.proposedTerms),
            }
          : {}),
        ...(data?.agreedTerms
          ? { agreedTermsJson: toJson(data.agreedTerms) }
          : {}),
        ...(data?.proposedByUserId !== undefined
          ? { proposedByUserId: data.proposedByUserId }
          : {}),
        ...(data?.proposalComment !== undefined
          ? { proposalComment: data.proposalComment }
          : {}),
        ...(data?.rejectionComment !== undefined
          ? { rejectionComment: data.rejectionComment }
          : {}),
      },
    });
    if (moved.count !== 1) throw workRequestChanged();
    await tx.workRequestEvent.create({
      data: {
        workRequestId: request.id,
        ...this.workRequestEventData(step.event, step.from, step.to),
      },
    });
  }

  private engagementInclude() {
    return {
      client: { select: partySelect },
      provider: { select: partySelect },
      detail: true,
      events: { orderBy: { createdAt: 'asc' as const } },
      listing: true,
      reviews: {
        select: {
          id: true,
          reviewerId: true,
          rating: true,
          body: true,
          createdAt: true,
          staffHiddenAt: true,
          media: {
            orderBy: { position: 'asc' as const },
            select: {
              id: true,
              mediaAssetId: true,
              mediaAsset: { select: { mimeType: true } },
            },
          },
        },
      },
    };
  }

  findEngagementById(id: string): Promise<WorkEngagementWithRelations | null> {
    return this.prisma.workEngagement.findFirst({
      where: { id, deletedAt: null },
      include: this.engagementInclude(),
    });
  }

  listEngagementsForUser(
    userId: string,
  ): Promise<WorkEngagementWithRelations[]> {
    return this.prisma.workEngagement.findMany({
      where: {
        deletedAt: null,
        OR: [{ clientId: userId }, { providerId: userId }],
      },
      include: this.engagementInclude(),
      orderBy: { updatedAt: 'desc' },
    });
  }

  listCalendarSchedules(
    input: CalendarScheduleQuery,
  ): Promise<CalendarScheduleRow[]> {
    return this.prisma.engagementSchedule.findMany({
      where: {
        startDate: { lte: input.to },
        endDate: { gte: input.from },
        engagement: {
          deletedAt: null,
          status: { in: [...CALENDAR_SCHEDULED_STATUSES] },
          OR: [{ clientId: input.userId }, { providerId: input.userId }],
        },
      },
      select: {
        kind: true,
        startDate: true,
        endDate: true,
        source: true,
        engagement: { select: calendarEngagementSelect },
      },
      orderBy: [
        { startDate: 'asc' },
        { endDate: 'asc' },
        { engagementId: 'asc' },
      ],
      take: CALENDAR_SCHEDULED_LIMIT + 1,
    });
  }

  listUnscheduledCalendarEngagements(
    input: CalendarUnscheduledQuery,
  ): Promise<CalendarUnscheduledRow[]> {
    return this.prisma.workEngagement.findMany({
      where: {
        deletedAt: null,
        status: { in: [...CALENDAR_UNSCHEDULED_STATUSES] },
        OR: [{ clientId: input.userId }, { providerId: input.userId }],
        schedule: { is: null },
      },
      select: {
        id: true,
        title: true,
        status: true,
        clientId: true,
        providerId: true,
        createdAt: true,
        client: { select: calendarPartySelect },
        provider: { select: calendarPartySelect },
        workRequest: { select: { id: true, deletedAt: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: CALENDAR_UNSCHEDULED_LIMIT + 1,
    });
  }

  findEngagementScheduleState(
    id: string,
  ): Promise<EngagementScheduleStateRow | null> {
    return this.prisma.workEngagement.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        status: true,
        clientId: true,
        providerId: true,
        schedule: {
          select: {
            kind: true,
            startDate: true,
            endDate: true,
            source: true,
          },
        },
      },
    });
  }

  async transitionEngagement(input: {
    id: string;
    from: WorkEngagementStatus;
    to: WorkEngagementStatus;
    actorId: string;
    note?: string;
  }): Promise<WorkEngagementWithRelations> {
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      let movedCount = 0;
      if (input.to === WorkEngagementStatus.completed) {
        movedCount = await tx.$executeRaw`
          UPDATE work_engagements
          SET status = CAST(${input.to} AS "WorkEngagementStatus"),
              completed_at = COALESCE(completed_at, ${now}),
              review_window_closes_at = COALESCE(
                review_window_closes_at,
                COALESCE(completed_at, ${now}) + interval '14 days'
              ),
              updated_at = ${now}
          WHERE id = ${input.id}::uuid
            AND status = CAST(${input.from} AS "WorkEngagementStatus")
            AND deleted_at IS NULL
        `;
      } else {
        const moved = await tx.workEngagement.updateMany({
          where: {
            id: input.id,
            status: input.from,
            deletedAt: null,
          },
          data: { status: input.to },
        });
        movedCount = moved.count;
      }
      if (movedCount !== 1) {
        throw new ConflictException(
          'Engagement was updated by another request — refresh and try again',
        );
      }
      const resolvingDuration =
        input.from === WorkEngagementStatus.pending_payment &&
        input.to === WorkEngagementStatus.in_progress;
      const startedAt = resolvingDuration ? new Date() : null;
      await tx.engagementEvent.create({
        data: {
          engagementId: input.id,
          fromStatus: input.from,
          toStatus: input.to,
          actorId: input.actorId,
          note: input.note ?? '',
          ...(startedAt ? { createdAt: startedAt } : {}),
        },
      });
      if (startedAt) {
        await this.insertDurationSchedule(tx, input.id, startedAt);
      }
      const updated = await tx.workEngagement.findFirst({
        where: { id: input.id, deletedAt: null },
        include: this.engagementInclude(),
      });
      if (!updated) throw new NotFoundException('Work engagement not found');
      return updated;
    });
  }

  /**
   * First work start only. A duration with no trustworthy shape is skipped
   * so a succeeded payment cannot get stuck in pending_payment. An existing
   * agreed date is left alone. Revisions never call this.
   */
  private async insertDurationSchedule(
    tx: Prisma.TransactionClient,
    engagementId: string,
    startedAt: Date,
  ): Promise<void> {
    const existing = await tx.engagementSchedule.findUnique({
      where: { engagementId },
      select: { engagementId: true },
    });
    if (existing) return;

    const request = await tx.workRequest.findFirst({
      where: { workEngagementId: engagementId },
      select: { agreedTermsJson: true },
    });
    const deadline = deadlineFromAgreedTerms(request?.agreedTermsJson);
    if (!deadline || deadline.type !== 'duration') return;

    const draft = scheduleFromDuration(deadline, businessTodayIso(startedAt));
    if (!draft) {
      this.logger.warn(
        `Duration schedule skipped for engagement ${engagementId}`,
      );
      return;
    }
    await tx.engagementSchedule.create({
      data: { engagementId, ...scheduleCreateData(draft) },
    });
  }

  findServiceOfferingById(id: string): Promise<ServiceOfferingSnapshot | null> {
    return this.prisma.serviceOffering.findFirst({
      where: { id, deletedAt: null },
      include: {
        packages: true,
        addons: { orderBy: { position: 'asc' } },
      },
    });
  }

  private workRequestData(input: CreateWorkRequestInput) {
    return {
      source: input.source,
      senderUserId: input.senderUserId,
      recipientUserId: input.recipientUserId,
      clientUserId: input.clientUserId,
      providerUserId: input.providerUserId,
      jobListingId: input.jobListingId ?? null,
      jobApplicationId: input.jobApplicationId ?? null,
      serviceOfferingId: input.serviceOfferingId ?? null,
      creationIdempotencyKey: input.creation?.key ?? null,
      creationRequestHash: input.creation?.hash ?? null,
      title: input.title,
      status: WorkRequestStatus.pending,
      termsJson: toJson(input.terms),
      senderLastViewedAt: new Date(),
      events: {
        create: {
          type: WorkRequestEventType.created,
          actorId: input.senderUserId,
          toStatus: WorkRequestStatus.pending,
          note: 'Request sent',
        },
      },
    };
  }

  createWorkRequest(
    input: CreateWorkRequestInput,
  ): Promise<WorkRequestWithRelations> {
    if (input.serviceOfferingId) {
      return this.prisma.$transaction(async (tx) => {
        const openRows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT so.id::text AS id
          FROM service_offerings so
          JOIN users u ON u.id = so.user_id
          WHERE so.id = ${input.serviceOfferingId}::uuid
            AND so.status = 'published'
            AND so.deleted_at IS NULL
            AND so.staff_hidden_at IS NULL
            AND u.deleted_at IS NULL
            AND u.account_status = CAST('ACTIVE' AS "AccountStatus")
          FOR UPDATE OF so
        `;
        if (!openRows[0]) throw new NotFoundException('Service offering not found');
        await refuseNewObligation(tx, [input.senderUserId, input.recipientUserId]);
        await assertPairOpen(tx, input.senderUserId, input.recipientUserId);
        return tx.workRequest.create({
          data: this.workRequestData(input),
          include: workRequestInclude,
        });
      });
    }
    return this.prisma.$transaction(async (tx) => {
      await refuseNewObligation(tx, [input.senderUserId, input.recipientUserId]);
      await assertPairOpen(tx, input.senderUserId, input.recipientUserId);
      return tx.workRequest.create({
        data: this.workRequestData(input),
        include: workRequestInclude,
      });
    });
  }

  findWorkRequestByCreationKey(
    senderUserId: string,
    key: string,
  ): Promise<WorkRequestWithRelations | null> {
    return this.prisma.workRequest.findFirst({
      where: { senderUserId, creationIdempotencyKey: key },
      include: workRequestInclude,
    });
  }

  findWorkRequestById(id: string): Promise<WorkRequestWithRelations | null> {
    return this.prisma.workRequest.findFirst({
      where: { id, deletedAt: null },
      include: workRequestInclude,
    });
  }

  findWorkRequestByApplicationId(
    applicationId: string,
  ): Promise<WorkRequestWithRelations | null> {
    return this.prisma.workRequest.findFirst({
      where: { jobApplicationId: applicationId, deletedAt: null },
      include: workRequestInclude,
    });
  }

  listWorkRequests(
    filter: ListWorkRequestsFilter,
  ): Promise<WorkRequestWithRelations[]> {
    return this.prisma.workRequest.findMany({
      where: {
        deletedAt: null,
        ...(filter.direction === 'sent'
          ? { senderUserId: filter.userId }
          : { recipientUserId: filter.userId }),
        ...(filter.status ? { status: filter.status } : {}),
      },
      include: workRequestInclude,
      orderBy: { updatedAt: 'desc' },
    });
  }

  async countUnreadWorkRequests(
    userId: string,
  ): Promise<WorkRequestUnreadSummary> {
    // Column-to-column comparison is not expressible in the Prisma query API.
    const rows = await this.prisma.$queryRaw<
      Array<{ sent_unread: bigint; received_unread: bigint }>
    >(Prisma.sql`
      SELECT
        COUNT(*) FILTER (
          WHERE "sender_user_id" = ${userId}::uuid
            AND "updated_at" > COALESCE("sender_last_viewed_at", to_timestamp(0))
        ) AS sent_unread,
        COUNT(*) FILTER (
          WHERE "recipient_user_id" = ${userId}::uuid
            AND "updated_at" > COALESCE("recipient_last_viewed_at", to_timestamp(0))
        ) AS received_unread
      FROM "work_requests"
      WHERE "deleted_at" IS NULL
        AND ("sender_user_id" = ${userId}::uuid OR "recipient_user_id" = ${userId}::uuid)
    `);
    const row = rows[0];
    return {
      sentUnread: Number(row?.sent_unread ?? 0),
      receivedUnread: Number(row?.received_unread ?? 0),
    };
  }

  async markWorkRequestViewed(
    id: string,
    side: 'sender' | 'recipient',
  ): Promise<WorkRequestWithRelations> {
    // Raw update so Prisma's @updatedAt does not fire — a view is not activity,
    // and bumping updated_at would mark the request unread for the other party.
    if (side === 'sender') {
      await this.prisma.$executeRaw`
        UPDATE "work_requests" SET "sender_last_viewed_at" = NOW() WHERE "id" = ${id}::uuid
      `;
    } else {
      await this.prisma.$executeRaw`
        UPDATE "work_requests" SET "recipient_last_viewed_at" = NOW() WHERE "id" = ${id}::uuid
      `;
    }
    const updated = await this.findWorkRequestById(id);
    if (!updated) throw new NotFoundException('Work request not found');
    return updated;
  }

  async updateWorkRequest(
    input: WorkRequestTransitionInput,
  ): Promise<WorkRequestWithRelations> {
    await this.workRequestTransaction(async (tx) => {
      const request = await this.lockWorkRequest(tx, input.id);
      const application = request.jobApplicationId
        ? await this.lockApplication(tx, request.jobApplicationId)
        : null;
      await this.applyWorkRequestStep(tx, request, input.expectedRevision, input);
      if (input.applicationStatus && application && request.jobApplicationId) {
        // A selected applicant who never reached an engagement is still
        // unresolved, so reject/withdraw must release it too.
        const unresolved =
          application.status === JobApplicationStatus.submitted ||
          application.status === JobApplicationStatus.under_review ||
          (application.status === JobApplicationStatus.accepted &&
            !request.workEngagementId);
        if (unresolved) {
          await tx.jobApplication.updateMany({
            where: { id: request.jobApplicationId, status: application.status },
            data: { status: input.applicationStatus },
          });
        }
      }
    });
    const updated = await this.findWorkRequestById(input.id);
    if (!updated) throw new NotFoundException('Work request not found');
    return updated;
  }

  private workRequestEventData(
    event: WorkRequestEventInput,
    from: WorkRequestStatus,
    to: WorkRequestStatus,
  ) {
    return {
      type: event.type,
      actorId: event.actorId ?? null,
      fromStatus: event.fromStatus === undefined ? from : event.fromStatus,
      toStatus: event.toStatus === undefined ? to : event.toStatus,
      note: event.note ?? '',
      ...(event.payload !== undefined ? { payload: event.payload } : {}),
    };
  }

  async acceptWorkRequestTransactional(input: {
    workRequestId: string;
    actorId: string;
    agreedTerms: WorkRequestTerms;
    eventType: WorkRequestEventType;
    engagementSource: WorkEngagementSource;
    expectedStatus: WorkRequestStatus;
    expectedRevision: number;
    requireSelectedApplication: boolean;
    note?: string;
  }): Promise<{
    workRequest: WorkRequestWithRelations;
    engagement: WorkEngagementWithRelations;
  }> {
    // Writes only. Response graphs are loaded after commit so pooler latency
    // on nested reads cannot expire the interactive transaction.
    const ids = await this.workRequestTransaction(async (tx) => {
      // Row lock prevents double-accept from creating two engagements.
      const request = await this.lockWorkRequest(tx, input.workRequestId);
      const application = request.jobApplicationId
        ? await this.lockApplication(tx, request.jobApplicationId)
        : null;
      // Proposed changes are accepted by the sender; original terms by the
      // recipient, except job postings where only the applicant accepts.
      const acceptorId =
        request.status === WorkRequestStatus.changes_requested ||
        request.source === WorkRequestSource.job_posting
          ? request.senderUserId
          : request.recipientUserId;
      if (acceptorId !== input.actorId) {
        throw new ForbiddenException('You are not a party to this request');
      }
      if (request.workEngagementId) {
        throw new ConflictException('This request already has an engagement');
      }
      if (
        request.status !== input.expectedStatus ||
        request.revision !== input.expectedRevision
      ) {
        throw workRequestChanged();
      }
      if (
        input.requireSelectedApplication &&
        application?.status !== JobApplicationStatus.accepted
      ) {
        throw workRequestChanged();
      }
      await refuseNewObligation(tx, [request.clientUserId, request.providerUserId]);
      await assertPairOpen(tx, request.clientUserId, request.providerUserId);
      if (
        request.status !== WorkRequestStatus.pending &&
        request.status !== WorkRequestStatus.changes_requested &&
        request.status !== WorkRequestStatus.changes_declined
      ) {
        throw new ConflictException(
          'This request is no longer open for acceptance',
        );
      }

      const terms = input.agreedTerms;
      const agreedSchedule = scheduleFromAgreedDeadline(terms.deadline);
      const engagement = await tx.workEngagement.create({
        data: {
          listingId: request.jobListingId,
          applicationId: request.jobApplicationId,
          serviceOfferingId: request.serviceOfferingId,
          clientId: request.clientUserId,
          providerId: request.providerUserId,
          title: terms.title || request.title,
          // Accepted terms still owe payment — Phase 5 moves this to in_progress.
          status: WorkEngagementStatus.pending_payment,
          source: input.engagementSource,
          ...(agreedSchedule
            ? { schedule: { create: scheduleCreateData(agreedSchedule) } }
            : {}),
          detail: {
            create: {
              serviceName: terms.title || request.title,
              packageName: terms.packageName ?? '',
              packagePrice: terms.money?.amount ?? 0,
              currency: terms.money?.currency ?? DEFAULT_CURRENCY,
              addons: (terms.addons ?? []) as unknown as Prisma.InputJsonValue,
              deadlineLabel: formatDeadline(terms.deadline) || null,
              locationCity: terms.location ?? null,
              notes: terms.notes,
              coverLetter: terms.notes,
            },
          },
          events: {
            create: {
              fromStatus: null,
              toStatus: WorkEngagementStatus.pending_payment,
              actorId: input.actorId,
              note: input.note ?? 'Created from accepted work request',
            },
          },
        },
      });

      if (request.jobApplicationId) {
        await tx.jobApplication.updateMany({
          where: {
            id: request.jobApplicationId,
            status: {
              in: [
                JobApplicationStatus.submitted,
                JobApplicationStatus.under_review,
              ],
            },
          },
          data: { status: JobApplicationStatus.accepted },
        });
      }

      const actorIsSender = request.senderUserId === input.actorId;
      const claimed = await tx.workRequest.updateMany({
        where: {
          id: request.id,
          status: request.status,
          revision: request.revision,
          workEngagementId: null,
        },
        data: {
          status: WorkRequestStatus.pending_payment,
          agreedTermsJson: toJson(terms),
          workEngagementId: engagement.id,
          ...(actorIsSender
            ? { senderLastViewedAt: new Date() }
            : { recipientLastViewedAt: new Date() }),
        },
      });
      if (claimed.count !== 1) {
        throw new ConflictException(
          'This request was already accepted or closed',
        );
      }

      await tx.workRequestEvent.create({
        data: {
          workRequestId: request.id,
          type: input.eventType,
          actorId: input.actorId,
          fromStatus: request.status,
          toStatus: WorkRequestStatus.pending_payment,
          note: input.note ?? '',
        },
      });

      return { workRequestId: request.id, engagementId: engagement.id };
    });

    return this.loadAcceptedGraphs(ids.workRequestId, ids.engagementId);
  }

  /** Reads after commit. One retry covers a pooler hiccup without rolling back. */
  private async loadAcceptedGraphs(
    workRequestId: string,
    engagementId: string,
  ): Promise<{
    workRequest: WorkRequestWithRelations;
    engagement: WorkEngagementWithRelations;
  }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const [workRequest, engagement] = await Promise.all([
        this.findWorkRequestById(workRequestId),
        this.findEngagementById(engagementId),
      ]);
      if (workRequest && engagement) return { workRequest, engagement };
    }
    throw new ConflictException(
      'This request was accepted. Refresh and continue.',
    );
  }

  async withdrawPendingPaymentTransactional(input: {
    workRequestId: string;
    engagementId: string;
    actorId: string;
    actorSide?: 'sender' | 'recipient';
    note?: string;
    jobApplicationId?: string | null;
    jobApplicationStatus?: JobApplicationStatus | null;
  }): Promise<WorkRequestWithRelations> {
    return this.prisma.$transaction(async (tx) => {
      const engagement = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT status::text AS status
        FROM work_engagements
        WHERE id = ${input.engagementId}::uuid
          AND deleted_at IS NULL
        FOR UPDATE
      `;
      if (!engagement[0] || engagement[0].status !== 'pending_payment') {
        throw new ConflictException(
          'Engagement was updated by another request — refresh and try again',
        );
      }
      const attempts = await tx.$queryRaw<Array<{
        id: string;
        status: string;
        provider: string;
        provider_reference: string | null;
      }>>`
        SELECT id::text AS id,
               status::text AS status,
               provider::text AS provider,
               provider_reference
        FROM payments
        WHERE engagement_id = ${input.engagementId}::uuid
        FOR UPDATE
      `;
      if (attempts.some((row) => row.status === 'processing' || row.status === 'succeeded')) {
        throw new ConflictException('A payment is in progress or has succeeded');
      }
      const pending = attempts.filter((row) => row.status === 'pending');
      if (pending.some((row) => row.provider !== 'mock' || row.provider_reference)) {
        throw new ConflictException('A payment attempt is already in progress');
      }
      if (pending.length > 0) {
        await tx.payment.updateMany({
          where: {
            id: { in: pending.map((row) => row.id) },
            status: 'pending',
            provider: 'mock',
            providerReference: null,
          },
          data: {
            status: 'cancelled',
            failedAt: new Date(),
            failureCode: 'cancelled_before_start',
            failureMessage: 'Cancelled before the payment started.',
          },
        });
      }
      await tx.$executeRaw`
        SELECT id FROM work_requests
        WHERE id = ${input.workRequestId}::uuid AND deleted_at IS NULL
        FOR UPDATE
      `;

      const engMoved = await tx.workEngagement.updateMany({
        where: {
          id: input.engagementId,
          status: WorkEngagementStatus.pending_payment,
          deletedAt: null,
        },
        data: { status: WorkEngagementStatus.cancelled },
      });
      if (engMoved.count !== 1) {
        throw new ConflictException(
          'Engagement was updated by another request — refresh and try again',
        );
      }
      await tx.engagementEvent.create({
        data: {
          engagementId: input.engagementId,
          fromStatus: WorkEngagementStatus.pending_payment,
          toStatus: WorkEngagementStatus.cancelled,
          actorId: input.actorId,
          note: input.note ?? 'Work request cancelled before payment',
        },
      });

      const wrMoved = await tx.workRequest.updateMany({
        where: {
          id: input.workRequestId,
          status: WorkRequestStatus.pending_payment,
          deletedAt: null,
        },
        data: {
          status: WorkRequestStatus.withdrawn,
          ...(input.actorSide === 'recipient'
            ? { recipientLastViewedAt: new Date() }
            : { senderLastViewedAt: new Date() }),
        },
      });
      if (wrMoved.count !== 1) {
        throw new ConflictException(
          'Work request was updated by another request — refresh and try again',
        );
      }
      await tx.workRequestEvent.create({
        data: {
          workRequestId: input.workRequestId,
          type: WorkRequestEventType.withdrawn,
          actorId: input.actorId,
          fromStatus: WorkRequestStatus.pending_payment,
          toStatus: WorkRequestStatus.withdrawn,
          note: input.note ?? '',
        },
      });

      if (
        input.jobApplicationId &&
        input.jobApplicationStatus &&
        (input.jobApplicationStatus === JobApplicationStatus.submitted ||
          input.jobApplicationStatus === JobApplicationStatus.under_review ||
          input.jobApplicationStatus === JobApplicationStatus.accepted)
      ) {
        await tx.jobApplication.updateMany({
          where: {
            id: input.jobApplicationId,
            status: {
              in: [
                JobApplicationStatus.submitted,
                JobApplicationStatus.under_review,
                JobApplicationStatus.accepted,
              ],
            },
          },
          data: { status: JobApplicationStatus.withdrawn },
        });
      }

      const updated = await tx.workRequest.findFirst({
        where: { id: input.workRequestId, deletedAt: null },
        include: workRequestInclude,
      });
      if (!updated) throw new NotFoundException('Work request not found');
      return updated;
    });
  }

  async rejectOpenWorkRequestsForListing(input: {
    listingId: string;
    actorId: string;
    note: string;
    expectedStatus: JobListingStatus;
    listing: { status: JobListingStatus } | { deleted: true };
  }): Promise<number> {
    return this.workRequestTransaction(async (tx) => {
      const listings = await tx.$queryRaw<
        Array<{ poster_id: string; status: JobListingStatus; deleted_at: Date | null }>
      >`
        SELECT poster_id::text AS poster_id, status::text AS status, deleted_at
        FROM job_listings
        WHERE id = ${input.listingId}::uuid
        FOR NO KEY UPDATE
      `;
      const listing = listings[0];
      if (!listing || listing.deleted_at) {
        throw new NotFoundException('Job listing not found');
      }
      if (listing.poster_id !== input.actorId) {
        throw new ForbiddenException('You do not own this listing');
      }
      if (listing.status !== input.expectedStatus) {
        throw new ConflictException({
          statusCode: 409,
          code: 'LISTING_CHANGED',
          message: 'This listing changed. Refresh and try again.',
        });
      }
      await tx.jobListing.update({
        where: { id: input.listingId },
        data:
          'deleted' in input.listing
            ? { deletedAt: new Date() }
            : { status: input.listing.status },
      });

      const open = await tx.$queryRaw<
        Array<{
          id: string;
          status: WorkRequestStatus;
          revision: number;
          job_application_id: string | null;
        }>
      >`
        SELECT id::text AS id,
               status::text AS status,
               revision,
               job_application_id::text AS job_application_id
        FROM work_requests
        WHERE job_listing_id = ${input.listingId}::uuid
          AND deleted_at IS NULL
          AND status IN ('pending', 'changes_requested', 'changes_declined')
        ORDER BY id
        FOR UPDATE
      `;
      const applicationIds = open
        .map((row) => row.job_application_id)
        .filter((id): id is string => id !== null)
        .sort();
      for (const applicationId of applicationIds) {
        await this.lockApplication(tx, applicationId);
      }

      let rejected = 0;
      for (const request of open) {
        const moved = await tx.workRequest.updateMany({
          where: {
            id: request.id,
            status: request.status,
            revision: request.revision,
            deletedAt: null,
          },
          data: {
            status: WorkRequestStatus.rejected,
            rejectionComment: input.note,
          },
        });
        if (moved.count !== 1) continue;
        rejected += 1;
        await tx.workRequestEvent.create({
          data: {
            workRequestId: request.id,
            type: WorkRequestEventType.listing_closed,
            actorId: input.actorId,
            fromStatus: request.status,
            toStatus: WorkRequestStatus.rejected,
            note: input.note,
          },
        });

        // An open request has no engagement, so a selected applicant is
        // released along with the unreviewed ones.
        if (request.job_application_id) {
          await tx.jobApplication.updateMany({
            where: {
              id: request.job_application_id,
              status: {
                in: [
                  JobApplicationStatus.submitted,
                  JobApplicationStatus.under_review,
                  JobApplicationStatus.accepted,
                ],
              },
            },
            data: { status: JobApplicationStatus.rejected },
          });
        }
      }

      return rejected;
    });
  }

  findEngagementReview(
    engagementId: string,
    reviewerId: string,
  ): Promise<EngagementReview | null> {
    return this.prisma.engagementReview.findUnique({
      where: {
        engagementId_reviewerId: { engagementId, reviewerId },
      },
    });
  }

  async createEngagementReview(input: {
    id: string;
    engagementId: string;
    reviewerId: string;
    revieweeId: string;
    rating: number;
    body: string;
    mediaAssetIds?: string[];
  }): Promise<EngagementReview> {
    return this.prisma.$transaction(async (tx) => {
      // A duplicate (engagement, reviewer) fails here with P2002 before any
      // aggregate is touched, so a rating is never counted twice.
      return tx.engagementReview.create({
        data: {
          id: input.id,
          engagementId: input.engagementId,
          reviewerId: input.reviewerId,
          revieweeId: input.revieweeId,
          rating: input.rating,
          body: input.body,
          ...(input.mediaAssetIds?.length
            ? {
                media: {
                  create: input.mediaAssetIds.map((mediaAssetId, position) => ({
                    mediaAssetId,
                    position,
                  })),
                },
              }
            : {}),
        },
      });
    });
  }

  async listReviewsForReviewee(
    userId: string,
    page: { take: number; skip: number },
  ): Promise<{ items: UserReviewWithRelations[]; total: number }> {
    // Reviewers are always engagement parties, so "reviewer is not the user"
    // on an engagement the user belongs to means the user was the reviewee.
    const where = {
      reviewerId: { not: userId },
      engagement: {
        deletedAt: null,
        OR: [{ clientId: userId }, { providerId: userId }],
      },
    };
    const [items, total] = await Promise.all([
      this.prisma.engagementReview.findMany({
        where,
        include: {
          reviewer: { select: partySelect },
          engagement: {
            select: {
              id: true,
              title: true,
              source: true,
              clientId: true,
              providerId: true,
              listing: {
                select: { title: true, status: true, deletedAt: true },
              },
              serviceOffering: {
                select: { title: true, status: true, deletedAt: true },
              },
            },
          },
          media: {
            orderBy: { position: 'asc' },
            include: { mediaAsset: { select: { mimeType: true } } },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: page.take,
        skip: page.skip,
      }),
      this.prisma.engagementReview.count({ where }),
    ]);
    return { items, total };
  }

  /**
   * Engagement, then request, then asset — the same order accept, payment,
   * and cancellation use — so the mutability and cap checks read locked rows.
   */
  private async lockMutableAttachmentTarget(
    tx: Prisma.TransactionClient,
    workRequestId: string,
    actorId: string,
    verb: 'added' | 'removed',
  ): Promise<WorkRequest> {
    const head = await tx.workRequest.findFirst({
      where: { id: workRequestId, deletedAt: null },
      select: { workEngagementId: true },
    });
    if (!head) throw new NotFoundException('Work request not found');
    let engagementStatus: WorkEngagementStatus | null = null;
    if (head.workEngagementId) {
      const rows = await tx.$queryRaw<Array<{ status: WorkEngagementStatus }>>`
        SELECT status::text AS status FROM work_engagements
        WHERE id = ${head.workEngagementId}::uuid
        FOR SHARE
      `;
      engagementStatus = rows[0]?.status ?? null;
    }
    const request = await this.lockWorkRequest(tx, workRequestId);
    if (request.workEngagementId !== head.workEngagementId) throw workRequestChanged();
    if (request.senderUserId !== actorId && request.recipientUserId !== actorId) {
      throw new ForbiddenException('You are not a party to this request');
    }
    if (attachmentsLocked(engagementStatus)) {
      throw new ForbiddenException('Attachments are locked for this work');
    }
    if (
      request.status !== WorkRequestStatus.pending &&
      request.status !== WorkRequestStatus.changes_requested &&
      request.status !== WorkRequestStatus.changes_declined &&
      request.status !== WorkRequestStatus.pending_payment
    ) {
      throw new ForbiddenException(
        verb === 'added'
          ? 'Attachments can no longer be added to this request'
          : 'Attachments can no longer be removed from this request',
      );
    }
    return request;
  }

  async createWorkRequestAttachment(input: {
    id: string;
    workRequestId: string;
    mediaAssetId: string;
    uploadedByUserId: string;
    originalFileName: string;
    maxAttachments: number;
  }): Promise<WorkRequestAttachmentWithMedia> {
    return this.workRequestTransaction(async (tx) => {
      await this.lockMutableAttachmentTarget(
        tx,
        input.workRequestId,
        input.uploadedByUserId,
        'added',
      );
      await assertAssetAttachable(tx, [input.mediaAssetId]);
      const asset = await tx.mediaAsset.findUnique({
        where: { id: input.mediaAssetId },
        select: { ownerId: true, status: true, purpose: true, deletedAt: true },
      });
      if (
        !asset ||
        asset.ownerId !== input.uploadedByUserId ||
        asset.status !== MediaStatus.ready ||
        asset.deletedAt
      ) {
        throw new BadRequestException(
          'One or more media assets are missing, not ready, or not owned by you',
        );
      }
      if (asset.purpose !== MediaPurpose.work_request) {
        throw new BadRequestException(
          'Media asset must be uploaded with purpose work_request',
        );
      }
      const live = await tx.workRequestAttachment.findMany({
        where: { workRequestId: input.workRequestId, deletedAt: null },
        select: { mediaAssetId: true },
      });
      if (live.some((row) => row.mediaAssetId === input.mediaAssetId)) {
        throw new ConflictException('This file is already attached');
      }
      if (live.length >= input.maxAttachments) {
        throw new BadRequestException(
          `A work request can have at most ${input.maxAttachments} attachments`,
        );
      }
      return tx.workRequestAttachment.create({
        data: {
          id: input.id,
          workRequestId: input.workRequestId,
          mediaAssetId: input.mediaAssetId,
          uploadedByUserId: input.uploadedByUserId,
          originalFileName: input.originalFileName,
        },
        include: attachmentInclude,
      });
    });
  }

  listWorkRequestAttachments(
    workRequestId: string,
  ): Promise<WorkRequestAttachmentWithMedia[]> {
    return this.prisma.workRequestAttachment.findMany({
      where: { workRequestId, deletedAt: null },
      include: attachmentInclude,
      orderBy: { createdAt: 'asc' },
    });
  }

  findWorkRequestAttachment(
    workRequestId: string,
    attachmentId: string,
  ): Promise<WorkRequestAttachmentWithMedia | null> {
    return this.prisma.workRequestAttachment.findFirst({
      where: { id: attachmentId, workRequestId, deletedAt: null },
      include: attachmentInclude,
    });
  }

  async softDeleteWorkRequestAttachment(input: {
    workRequestId: string;
    attachmentId: string;
    actorId: string;
  }): Promise<void> {
    await this.workRequestTransaction(async (tx) => {
      await this.lockMutableAttachmentTarget(
        tx,
        input.workRequestId,
        input.actorId,
        'removed',
      );
      const attachment = await tx.workRequestAttachment.findFirst({
        where: {
          id: input.attachmentId,
          workRequestId: input.workRequestId,
          deletedAt: null,
        },
        select: { uploadedByUserId: true },
      });
      if (!attachment) throw new NotFoundException('Attachment not found');
      if (attachment.uploadedByUserId !== input.actorId) {
        throw new ForbiddenException('Only the uploader can remove this file');
      }
      await tx.workRequestAttachment.updateMany({
        where: { id: input.attachmentId, deletedAt: null },
        data: { deletedAt: new Date() },
      });
    });
  }

  findListingSaveTarget(id: string) {
    return this.prisma.jobListing.findFirst({
      where: { id },
      select: {
        id: true,
        posterId: true,
        status: true,
        deletedAt: true,
        staffHiddenAt: true,
        poster: { select: { deletedAt: true, accountStatus: true } },
      },
    });
  }

  async viewerHasLiveApplication(
    listingId: string,
    applicantId: string,
  ): Promise<boolean> {
    const row = await this.prisma.jobApplication.findFirst({
      where: { listingId, applicantId, deletedAt: null },
      select: { id: true },
    });
    return row !== null;
  }

  async createJobSave(jobId: string, userId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{
        status: JobListingStatus;
        deleted_at: Date | null;
        staff_hidden_at: Date | null;
        poster_id: string;
        poster_deleted_at: Date | null;
        poster_status: string;
      }>>`
        SELECT l.status::text AS status,
               l.deleted_at,
               l.staff_hidden_at,
               l.poster_id::text AS poster_id,
               u.deleted_at AS poster_deleted_at,
               u.account_status::text AS poster_status
        FROM job_listings l
        JOIN users u ON u.id = l.poster_id
        WHERE l.id = ${jobId}::uuid
        FOR UPDATE OF l
      `;
      const row = rows[0];
      const hasLiveApplication = row && SAVED_JOB_CLOSED_FAMILY.includes(row.status)
        ? await tx.jobApplication.findFirst({
            where: { listingId: jobId, applicantId: userId, deletedAt: null },
            select: { id: true },
          })
        : null;
      if (
        !row ||
        row.poster_status !== 'ACTIVE' ||
        !canSaveJob({
          status: row.status,
          deletedAt: row.deleted_at,
          posterDeletedAt: row.poster_deleted_at,
          posterId: row.poster_id,
          viewerId: userId,
          hasLiveApplication: hasLiveApplication !== null,
          staffHiddenAt: row.staff_hidden_at,
        })
      ) {
        throw new NotFoundException('Job listing not found');
      }
      if (row.poster_id !== userId) {
        await assertPairOpen(tx, userId, row.poster_id);
      }
      await tx.jobSave.create({ data: { jobId, userId } });
    });
  }

  async deleteJobSave(jobId: string, userId: string): Promise<void> {
    await this.prisma.jobSave.deleteMany({ where: { jobId, userId } });
  }

  findJobSave(jobId: string, userId: string) {
    return this.prisma.jobSave.findUnique({
      where: { jobId_userId: { jobId, userId } },
      select: { jobId: true },
    });
  }

  async listJobSaveIds(userId: string, jobIds: string[]): Promise<string[]> {
    if (jobIds.length === 0) return [];
    const rows = await this.prisma.jobSave.findMany({
      where: { userId, jobId: { in: jobIds } },
      select: { jobId: true },
    });
    return rows.map((row) => row.jobId);
  }

  listSavedJobs(
    viewerId: string,
    cursor: { createdAt: string; id: string } | null,
    take: number,
  ) {
    return this.prisma.jobSave.findMany({
      where: savedJobWhere(viewerId, cursor),
      include: { job: { include: listingInclude } },
      orderBy: [{ createdAt: 'desc' }, { jobId: 'desc' }],
      take,
    });
  }
}
