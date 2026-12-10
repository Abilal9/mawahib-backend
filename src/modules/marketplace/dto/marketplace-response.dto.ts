import {
  EmploymentType,
  JobApplicationStatus,
  JobListingStatus,
  JobPricingType,
  WorkEngagementSource,
  WorkEngagementStatus,
  WorkRequestEventType,
  WorkRequestSource,
  WorkRequestStatus,
} from '@prisma/client';
import type {
  JobApplicationWithRelations,
  JobListingWithPoster,
  UserReviewWithRelations,
  WorkEngagementWithRelations,
  WorkRequestAttachmentWithMedia,
  WorkRequestWithRelations,
} from '../repositories/marketplace.repository';
import { publicReviewLabel } from '../public-review-label';
import { getReviewAsOf } from '../../reviews/review-clock';
import { receivedAsRole } from '../../reviews/review-summary';
import {
  buildReviewState,
  type ReviewState,
} from '../../reviews/review-state';
import {
  parseTerms,
  engagementChargeableTotal,
  type WorkRequestTerms,
} from '../work-request-terms';

export class PosterSummaryDto {
  id!: string;
  displayName!: string;
  username!: string;
  accountType!: string;
  isVerified!: boolean;
  avatarUrl!: string | null;
}

export class JobListingResponseDto {
  id!: string;
  posterId!: string;
  title!: string;
  companyName!: string | null;
  employmentType!: EmploymentType;
  location!: string;
  currency!: string;
  /** Structured compensation — the only source for payable amounts. */
  pricingType!: JobPricingType;
  fixedAmount!: number | null;
  minAmount!: number | null;
  maxAmount!: number | null;
  /** Display-only label. */
  salaryLabel!: string | null;
  description!: string;
  skills!: string[];
  exploreTag!: string | null;
  categoryId!: string | null;
  categoryName!: string | null;
  /** Catalog Arabic label. Null when the catalog has no Arabic name. */
  categoryNameAr!: string | null;
  customCategory!: string | null;
  taxonomySkills!: Array<{ id: string; name: string }>;
  status!: JobListingStatus;
  /** Staff visibility restriction. Independent of listing status. */
  staffHidden!: boolean;
  postedAt!: string | null;
  createdAt!: string;
  updatedAt!: string;
  poster!: PosterSummaryDto;
  /** Set on catalog lists, job detail, and saved jobs. Omitted on owner workflow lists. */
  isSaved?: boolean;
  /** Save time. Present on saved-job items. */
  savedAt?: string;
  /** Saved row kept without the restricted description. */
  unavailable?: boolean;

  static fromEntity(entity: JobListingWithPoster): JobListingResponseDto {
    const dto = new JobListingResponseDto();
    dto.id = entity.id;
    dto.posterId = entity.posterId;
    dto.title = entity.title;
    dto.companyName = entity.companyName;
    dto.employmentType = entity.employmentType;
    dto.location = entity.location;
    dto.currency = entity.currency;
    applyListingPricing(dto, entity);
    dto.salaryLabel = entity.salaryLabel;
    dto.description = entity.description;
    dto.skills = entity.skills;
    dto.exploreTag = entity.exploreTag;
    const taxonomy = taxonomyFields(entity);
    dto.categoryId = taxonomy.categoryId;
    dto.categoryName = taxonomy.categoryName;
    dto.categoryNameAr = taxonomy.categoryNameAr;
    dto.customCategory = taxonomy.customCategory;
    dto.taxonomySkills = taxonomy.taxonomySkills;
    dto.status = entity.status;
    dto.staffHidden = entity.staffHiddenAt != null;
    dto.postedAt = entity.postedAt?.toISOString() ?? null;
    dto.createdAt = entity.createdAt.toISOString();
    dto.updatedAt = entity.updatedAt.toISOString();
    dto.poster = {
      id: entity.poster.id,
      displayName: entity.poster.displayName,
      username: entity.poster.username,
      accountType: entity.poster.accountType,
      isVerified: entity.poster.isVerified,
      avatarUrl: entity.poster.profile?.avatarUrl ?? null,
    };
    return dto;
  }
}

type ListingPricingSource = {
  pricingType?: JobPricingType | null;
  fixedAmount?: unknown;
  minAmount?: unknown;
  maxAmount?: unknown;
};

function decimalToNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function optionalArabicName(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function taxonomyFields(listing: {
  categoryId?: string | null;
  customCategory?: string | null;
  taxonomyCategory?: { nameEn: string; nameAr?: string | null } | null;
  taxonomySkills?: Array<{
    position: number;
    skill: { id: string; nameEn: string };
  }>;
}): {
  categoryId: string | null;
  categoryName: string | null;
  categoryNameAr: string | null;
  customCategory: string | null;
  taxonomySkills: Array<{ id: string; name: string }>;
} {
  return {
    categoryId: listing.categoryId ?? null,
    categoryName: listing.taxonomyCategory?.nameEn ?? null,
    categoryNameAr: optionalArabicName(listing.taxonomyCategory?.nameAr),
    customCategory: listing.customCategory ?? null,
    taxonomySkills: [...(listing.taxonomySkills ?? [])]
      .sort((a, b) => a.position - b.position)
      .map((row) => ({ id: row.skill.id, name: row.skill.nameEn })),
  };
}

function pricingFields(source: ListingPricingSource) {
  return {
    pricingType: source.pricingType ?? JobPricingType.negotiable,
    fixedAmount: decimalToNumber(source.fixedAmount),
    minAmount: decimalToNumber(source.minAmount),
    maxAmount: decimalToNumber(source.maxAmount),
  };
}

function applyListingPricing(
  dto: JobListingResponseDto,
  source: ListingPricingSource,
): void {
  Object.assign(dto, pricingFields(source));
}

export class JobListingsPageDto {
  items!: JobListingResponseDto[];
  total!: number;
  take!: number;
  skip!: number;
}

export class PartySummaryDto {
  id!: string;
  displayName!: string;
  username!: string;
  isVerified!: boolean;
  avatarUrl!: string | null;
  title!: string | null;
}

export class JobApplicationResponseDto {
  id!: string;
  listingId!: string;
  applicantId!: string;
  coverLetter!: string;
  status!: JobApplicationStatus;
  createdAt!: string;
  updatedAt!: string;
  applicant!: PartySummaryDto & { accountType: string };
  listing!: JobListingResponseDto | null;

  static fromEntity(
    entity: JobApplicationWithRelations,
  ): JobApplicationResponseDto {
    const dto = new JobApplicationResponseDto();
    dto.id = entity.id;
    dto.listingId = entity.listingId;
    dto.applicantId = entity.applicantId;
    dto.coverLetter = entity.coverLetter;
    dto.status = entity.status;
    dto.createdAt = entity.createdAt.toISOString();
    dto.updatedAt = entity.updatedAt.toISOString();
    dto.applicant = {
      id: entity.applicant.id,
      displayName: entity.applicant.displayName,
      username: entity.applicant.username,
      isVerified: entity.applicant.isVerified,
      avatarUrl: entity.applicant.profile?.avatarUrl ?? null,
      title: entity.applicant.profile?.title ?? null,
      accountType: entity.applicant.accountType,
    };
    // listing may not include poster; map minimal fields if poster missing
    const listing = entity.listing as JobListingWithPoster | undefined;
    dto.listing = listing?.poster
      ? JobListingResponseDto.fromEntity(listing)
      : listing
        ? {
            id: listing.id,
            posterId: listing.posterId,
            title: listing.title,
            companyName: listing.companyName,
            employmentType: listing.employmentType,
            location: listing.location,
            currency: listing.currency ?? 'SAR',
            ...pricingFields(listing),
            salaryLabel: listing.salaryLabel,
            description: listing.description,
            skills: listing.skills,
            exploreTag: listing.exploreTag,
            ...taxonomyFields(listing),
            status: listing.status,
            staffHidden: listing.staffHiddenAt != null,
            postedAt: listing.postedAt?.toISOString() ?? null,
            createdAt: listing.createdAt.toISOString(),
            updatedAt: listing.updatedAt.toISOString(),
            poster: {
              id: listing.posterId,
              displayName: '',
              username: '',
              accountType: 'business',
              isVerified: false,
              avatarUrl: null,
            },
          }
        : null;
    return dto;
  }
}

export class EngagementDetailResponseDto {
  serviceName!: string;
  packageName!: string;
  /** Package/base price only — never the chargeable total when add-ons exist. */
  packagePrice!: string;
  currency!: string;
  /**
   * Canonical chargeable amount: packagePrice + Σ addons.
   * Phase 5 payments must use this, not packagePrice alone.
   */
  chargeableTotal!: string;
  addons!: unknown;
  deadlineLabel!: string | null;
  locationUrl!: string | null;
  locationCity!: string | null;
  locationCountry!: string | null;
  notes!: string;
  coverLetter!: string;
}

export class EngagementEventResponseDto {
  id!: string;
  fromStatus!: WorkEngagementStatus | null;
  toStatus!: WorkEngagementStatus;
  actorId!: string | null;
  note!: string;
  createdAt!: string;
}

export class WorkEngagementResponseDto {
  id!: string;
  listingId!: string | null;
  applicationId!: string | null;
  serviceOfferingId!: string | null;
  clientId!: string;
  providerId!: string;
  title!: string;
  status!: WorkEngagementStatus;
  /** True only when staff closed this disputed work. Ordinary cancellation is false. */
  closedByMawahib!: boolean;
  source!: WorkEngagementSource;
  dueAt!: string | null;
  completedAt!: string | null;
  createdAt!: string;
  updatedAt!: string;
  client!: PartySummaryDto;
  provider!: PartySummaryDto;
  detail!: EngagementDetailResponseDto | null;
  events!: EngagementEventResponseDto[];
  /** Viewer-specific review eligibility. Null when the caller is unknown. */
  reviewState!: ReviewState | null;

  static fromEntity(
    entity: WorkEngagementWithRelations,
    viewerId?: string,
    asOf: Date = getReviewAsOf(),
  ): WorkEngagementResponseDto {
    const dto = new WorkEngagementResponseDto();
    dto.id = entity.id;
    dto.listingId = entity.listingId;
    dto.applicationId = entity.applicationId;
    dto.serviceOfferingId = entity.serviceOfferingId;
    dto.clientId = entity.clientId;
    dto.providerId = entity.providerId;
    dto.title = entity.title;
    dto.status = entity.status;
    dto.closedByMawahib = entity.staffClosedAt != null;
    dto.source = entity.source;
    dto.dueAt = entity.dueAt?.toISOString() ?? null;
    dto.completedAt = entity.completedAt?.toISOString() ?? null;
    dto.createdAt = entity.createdAt.toISOString();
    dto.updatedAt = entity.updatedAt.toISOString();
    dto.client = {
      id: entity.client.id,
      displayName: entity.client.displayName,
      username: entity.client.username,
      isVerified: entity.client.isVerified,
      avatarUrl: entity.client.profile?.avatarUrl ?? null,
      title: entity.client.profile?.title ?? null,
    };
    dto.provider = {
      id: entity.provider.id,
      displayName: entity.provider.displayName,
      username: entity.provider.username,
      isVerified: entity.provider.isVerified,
      avatarUrl: entity.provider.profile?.avatarUrl ?? null,
      title: entity.provider.profile?.title ?? null,
    };
    dto.reviewState = viewerId
      ? buildReviewState({
          status: entity.status,
          deletedAt: entity.deletedAt,
          viewerId,
          clientId: entity.clientId,
          providerId: entity.providerId,
          completedAt: entity.completedAt,
          reviewWindowClosesAt: entity.reviewWindowClosesAt,
          asOf,
          reviews: entity.reviews ?? [],
        })
      : null;
    dto.detail = entity.detail
      ? {
          serviceName: entity.detail.serviceName,
          packageName: entity.detail.packageName,
          packagePrice: entity.detail.packagePrice.toString(),
          currency: entity.detail.currency,
          chargeableTotal: engagementChargeableTotal({
            packagePrice: entity.detail.packagePrice,
            currency: entity.detail.currency,
            addons: entity.detail.addons,
          }).amount.toFixed(2),
          addons: entity.detail.addons,
          deadlineLabel: entity.detail.deadlineLabel,
          locationUrl: entity.detail.locationUrl,
          locationCity: entity.detail.locationCity,
          locationCountry: entity.detail.locationCountry,
          notes: entity.detail.notes,
          coverLetter: entity.detail.coverLetter,
        }
      : null;
    dto.events = (entity.events ?? []).map((e) => ({
      id: e.id,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      actorId: e.actorId,
      note: e.note,
      createdAt: e.createdAt.toISOString(),
    }));
    return dto;
  }
}

export class WorkRequestPartyDto {
  id!: string;
  displayName!: string;
  username!: string;
  accountType!: string;
  isVerified!: boolean;
  avatarUrl!: string | null;
  title!: string | null;
}

export class WorkRequestEventResponseDto {
  id!: string;
  type!: WorkRequestEventType;
  actorId!: string | null;
  fromStatus!: WorkRequestStatus | null;
  toStatus!: WorkRequestStatus | null;
  note!: string;
  payload!: unknown;
  createdAt!: string;
}

export class WorkRequestAttachmentResponseDto {
  id!: string;
  workRequestId!: string;
  mediaAssetId!: string;
  uploadedByUserId!: string;
  originalFileName!: string;
  mimeType!: string;
  byteSize!: number;
  createdAt!: string;

  static fromEntity(
    entity: WorkRequestAttachmentWithMedia,
  ): WorkRequestAttachmentResponseDto {
    const dto = new WorkRequestAttachmentResponseDto();
    dto.id = entity.id;
    dto.workRequestId = entity.workRequestId;
    dto.mediaAssetId = entity.mediaAssetId;
    dto.uploadedByUserId = entity.uploadedByUserId;
    dto.originalFileName = entity.originalFileName;
    dto.mimeType = entity.mediaAsset.mimeType;
    dto.byteSize = Number(entity.mediaAsset.byteSize);
    dto.createdAt = entity.createdAt.toISOString();
    return dto;
  }
}

export class WorkRequestAttachmentUrlResponseDto {
  url!: string;
  originalFileName!: string;
  mimeType!: string;
}

export class WorkRequestResponseDto {
  id!: string;
  source!: WorkRequestSource;
  status!: WorkRequestStatus;
  title!: string;
  senderUserId!: string;
  recipientUserId!: string;
  clientUserId!: string;
  providerUserId!: string;
  jobListingId!: string | null;
  jobApplicationId!: string | null;
  /** Canonical JobApplication status. Null when the request is not an application. */
  jobApplicationStatus!: JobApplicationStatus | null;
  serviceOfferingId!: string | null;
  serviceTitle!: string | null;
  workEngagementId!: string | null;
  workEngagementStatus!: WorkEngagementStatus | null;
  closedByMawahib!: boolean;
  /** Set when the linked engagement first reaches completed. */
  workEngagementCompletedAt!: string | null;
  /**
   * Canonical review eligibility for the viewer. Null until an engagement exists.
   */
  reviewState!: ReviewState | null;
  terms!: WorkRequestTerms;
  proposedTerms!: WorkRequestTerms | null;
  agreedTerms!: WorkRequestTerms | null;
  proposedByUserId!: string | null;
  proposalComment!: string;
  rejectionComment!: string;
  /** Echo as `expectedRevision` so a stale action is refused. */
  revision!: number;
  sender!: WorkRequestPartyDto;
  recipient!: WorkRequestPartyDto;
  /** Viewer-relative helpers so the Jobs inbox does not recompute roles */
  direction!: 'sent' | 'received' | null;
  counterparty!: WorkRequestPartyDto | null;
  unread!: boolean;
  events!: WorkRequestEventResponseDto[];
  attachments!: WorkRequestAttachmentResponseDto[];
  createdAt!: string;
  updatedAt!: string;

  static fromEntity(
    entity: WorkRequestWithRelations,
    viewerId?: string,
    asOf: Date = getReviewAsOf(),
  ): WorkRequestResponseDto {
    const dto = new WorkRequestResponseDto();
    dto.id = entity.id;
    dto.source = entity.source;
    dto.status = entity.status;
    dto.title = entity.title;
    dto.senderUserId = entity.senderUserId;
    dto.recipientUserId = entity.recipientUserId;
    dto.clientUserId = entity.clientUserId;
    dto.providerUserId = entity.providerUserId;
    dto.jobListingId = entity.jobListingId;
    dto.jobApplicationId = entity.jobApplicationId;
    dto.jobApplicationStatus = entity.jobApplication?.status ?? null;
    dto.serviceOfferingId = entity.serviceOfferingId;
    dto.serviceTitle = entity.serviceOffering?.title ?? null;
    dto.workEngagementId = entity.workEngagementId;
    dto.workEngagementStatus = entity.workEngagement?.status ?? null;
    dto.closedByMawahib = entity.workEngagement?.staffClosedAt != null;
    dto.workEngagementCompletedAt =
      entity.workEngagement?.completedAt?.toISOString() ?? null;
    dto.reviewState = entity.workEngagement
      ? buildReviewState({
          status: entity.workEngagement.status,
          deletedAt: entity.workEngagement.deletedAt,
          viewerId,
          clientId: entity.workEngagement.clientId,
          providerId: entity.workEngagement.providerId,
          completedAt: entity.workEngagement.completedAt,
          reviewWindowClosesAt: entity.workEngagement.reviewWindowClosesAt,
          asOf,
          reviews: entity.workEngagement.reviews ?? [],
        })
      : null;
    dto.terms = parseTerms(entity.termsJson);
    dto.proposedTerms = entity.proposedTermsJson
      ? parseTerms(entity.proposedTermsJson)
      : null;
    dto.agreedTerms = entity.agreedTermsJson
      ? parseTerms(entity.agreedTermsJson)
      : null;
    dto.proposedByUserId = entity.proposedByUserId;
    dto.proposalComment = entity.proposalComment;
    dto.rejectionComment = entity.rejectionComment;
    dto.revision = entity.revision ?? 0;
    dto.sender = toWorkRequestParty(entity.sender);
    dto.recipient = toWorkRequestParty(entity.recipient);

    const isSender = viewerId === entity.senderUserId;
    const isRecipient = viewerId === entity.recipientUserId;
    dto.direction = isSender ? 'sent' : isRecipient ? 'received' : null;
    dto.counterparty = isSender
      ? dto.recipient
      : isRecipient
        ? dto.sender
        : null;
    const lastViewedAt = isSender
      ? entity.senderLastViewedAt
      : isRecipient
        ? entity.recipientLastViewedAt
        : null;
    dto.unread =
      dto.direction !== null &&
      (!lastViewedAt || entity.updatedAt.getTime() > lastViewedAt.getTime());

    dto.events = (entity.events ?? []).map((event) => ({
      id: event.id,
      type: event.type,
      actorId: event.actorId,
      fromStatus: event.fromStatus,
      toStatus: event.toStatus,
      note: event.note,
      payload: event.payload ?? null,
      createdAt: event.createdAt.toISOString(),
    }));
    dto.attachments = (entity.attachments ?? []).map((attachment) =>
      WorkRequestAttachmentResponseDto.fromEntity(attachment),
    );
    dto.createdAt = entity.createdAt.toISOString();
    dto.updatedAt = entity.updatedAt.toISOString();
    return dto;
  }
}

function toWorkRequestParty(
  party: WorkRequestWithRelations['sender'],
): WorkRequestPartyDto {
  return {
    id: party.id,
    displayName: party.displayName,
    username: party.username,
    accountType: party.accountType,
    isVerified: party.isVerified,
    avatarUrl: party.profile?.avatarUrl ?? null,
    title: party.profile?.title ?? null,
  };
}

export class WorkRequestUnreadSummaryDto {
  sentUnread!: number;
  receivedUnread!: number;
}

export class ApplyToListingResponseDto {
  application!: JobApplicationResponseDto;
  workRequest!: WorkRequestResponseDto;
}

/**
 * Selecting an applicant does not create an engagement — the talent still
 * has to accept the work request. `engagement` is therefore absent here.
 */
export class AcceptApplicationResponseDto {
  application!: JobApplicationResponseDto;
  engagement?: WorkEngagementResponseDto;
  workRequest!: WorkRequestResponseDto;
}

export class AcceptWorkRequestResponseDto {
  workRequest!: WorkRequestResponseDto;
  engagement!: WorkEngagementResponseDto;
}

export class EngagementReviewResponseDto {
  id!: string;
  engagementId!: string;
  reviewerId!: string;
  rating!: number;
  body!: string;
  createdAt!: string;

  static fromEntity(entity: {
    id: string;
    engagementId: string;
    reviewerId: string;
    rating: number;
    body: string;
    createdAt: Date;
  }): EngagementReviewResponseDto {
    const dto = new EngagementReviewResponseDto();
    dto.id = entity.id;
    dto.engagementId = entity.engagementId;
    dto.reviewerId = entity.reviewerId;
    dto.rating = entity.rating;
    dto.body = entity.body;
    dto.createdAt = entity.createdAt.toISOString();
    return dto;
  }
}

export class CreateEngagementReviewResponseDto {
  review!: EngagementReviewResponseDto;
  conversationId!: string | null;
  /** Present only when the counterpart review is public after this submit. */
  counterpartReview?: EngagementReviewResponseDto;
}

export class UserReviewMediaDto {
  id!: string;
  mimeType!: string;
  url!: string | null;
}

export class UserReviewResponseDto {
  id!: string;
  /** Public-safe context. Never a private engagement id or direct-request title. */
  contextLabel!: string;
  /** Engagement role of the person who received this review. */
  receivedAs!: 'provider' | 'client';
  rating!: number;
  body!: string;
  createdAt!: string;
  reviewer!: PartySummaryDto;
  media!: UserReviewMediaDto[];

  static fromEntity(entity: UserReviewWithRelations): UserReviewResponseDto {
    const dto = new UserReviewResponseDto();
    dto.id = entity.id;
    dto.contextLabel = publicReviewLabel(entity.engagement);
    dto.receivedAs = receivedAsRole({
      reviewerId: entity.reviewerId,
      revieweeId: entity.revieweeId,
      clientId: entity.engagement.clientId,
      providerId: entity.engagement.providerId,
    });
    dto.rating = entity.rating;
    dto.body = entity.body;
    dto.createdAt = entity.createdAt.toISOString();
    dto.reviewer = {
      id: entity.reviewer.id,
      displayName: entity.reviewer.displayName,
      username: entity.reviewer.username,
      isVerified: entity.reviewer.isVerified,
      avatarUrl: entity.reviewer.profile?.avatarUrl ?? null,
      title: entity.reviewer.profile?.title ?? null,
    };
    dto.media = [];
    return dto;
  }
}

export class UserReviewsPageDto {
  items!: UserReviewResponseDto[];
  nextCursor!: string | null;
}
