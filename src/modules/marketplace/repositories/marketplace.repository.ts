import {
  EmploymentType,
  JobApplication,
  JobApplicationStatus,
  JobListing,
  JobListingStatus,
  JobPricingType,
  JobSave,
  MediaAsset,
  Prisma,
  ServiceAddon,
  ServiceOffering,
  ServiceOfferingStatus,
  ServicePackage,
  User,
  WorkEngagement,
  WorkEngagementSource,
  WorkEngagementStatus,
  EngagementDetail,
  EngagementEvent,
  EngagementReview,
  WorkRequest,
  WorkRequestAttachment,
  WorkRequestEvent,
  WorkRequestEventType,
  WorkRequestSource,
  WorkRequestStatus,
} from '@prisma/client';
import type {
  CalendarScheduleQuery,
  CalendarScheduleRow,
  CalendarUnscheduledQuery,
  CalendarUnscheduledRow,
  EngagementScheduleStateRow,
} from '../calendar-read';
import type { WorkRequestTerms } from '../work-request-terms';

export type JobListingWithPoster = JobListing & {
  poster: Pick<
    User,
    'id' | 'displayName' | 'username' | 'accountType' | 'accountStatus' | 'deletedAt' | 'isVerified'
  > & {
    profile: { avatarUrl: string | null } | null;
  };
  taxonomyCategory?: { id: string; nameEn: string } | null;
  taxonomySkills?: Array<{
    position: number;
    skill: { id: string; nameEn: string };
  }>;
};

export type JobApplicationWithRelations = JobApplication & {
  applicant: Pick<
    User,
    'id' | 'displayName' | 'username' | 'accountType' | 'isVerified'
  > & {
    profile: { avatarUrl: string | null; title: string | null } | null;
  };
  listing: JobListing & {
    taxonomyCategory?: { id: string; nameEn: string } | null;
    taxonomySkills?: Array<{
      position: number;
      skill: { id: string; nameEn: string };
    }>;
  };
};

/** Review columns needed to build viewer-specific review state in one query. */
export type EngagementReviewSnapshot = {
  id: string;
  reviewerId: string;
  rating: number;
  body: string;
  createdAt: Date;
};

export type WorkEngagementWithRelations = WorkEngagement & {
  client: Pick<User, 'id' | 'displayName' | 'username' | 'isVerified'> & {
    profile: { avatarUrl: string | null; title: string | null } | null;
  };
  provider: Pick<User, 'id' | 'displayName' | 'username' | 'isVerified'> & {
    profile: { avatarUrl: string | null; title: string | null } | null;
  };
  detail: EngagementDetail | null;
  events: EngagementEvent[];
  listing: JobListing | null;
  reviews?: EngagementReviewSnapshot[];
};

/** Attachment row plus the media facts the UI needs (type / size). */
export type WorkRequestAttachmentWithMedia = WorkRequestAttachment & {
  mediaAsset: Pick<MediaAsset, 'mimeType' | 'byteSize'>;
};

/** A review as shown on the reviewee's profile. */
export type UserReviewWithRelations = EngagementReview & {
  reviewer: Pick<User, 'id' | 'displayName' | 'username' | 'isVerified'> & {
    profile: { avatarUrl: string | null; title: string | null } | null;
  };
  engagement: Pick<
    WorkEngagement,
    'id' | 'title' | 'source' | 'clientId' | 'providerId'
  > & {
    listing?: {
      title: string;
      status: JobListingStatus;
      deletedAt: Date | null;
    } | null;
    serviceOffering?: {
      title: string;
      status: ServiceOfferingStatus;
      deletedAt: Date | null;
    } | null;
  };
  media?: Array<{
    id: string;
    mediaAssetId: string;
    position: number;
    mediaAsset: { mimeType: string };
  }>;
};

export type WorkRequestWithRelations = WorkRequest & {
  sender: PartyUser;
  recipient: PartyUser;
  jobListing: JobListing | null;
  jobApplication: JobApplication | null;
  serviceOffering: { id: string; title: string } | null;
  workEngagement:
    | (WorkEngagement & { reviews?: EngagementReviewSnapshot[] })
    | null;
  events: WorkRequestEvent[];
  attachments?: WorkRequestAttachmentWithMedia[];
};

type PartyUser = Pick<
  User,
  'id' | 'displayName' | 'username' | 'accountType' | 'isVerified'
> & {
  profile: { avatarUrl: string | null; title: string | null } | null;
};

/** Just enough of a service offering to snapshot its terms. */
export type ServiceOfferingSnapshot = ServiceOffering & {
  packages: ServicePackage[];
  addons: ServiceAddon[];
};

export interface CreateWorkRequestInput {
  source: WorkRequestSource;
  senderUserId: string;
  recipientUserId: string;
  clientUserId: string;
  providerUserId: string;
  title: string;
  terms: WorkRequestTerms;
  jobListingId?: string | null;
  jobApplicationId?: string | null;
  serviceOfferingId?: string | null;
  /** Sender-scoped retry key and payload hash for service/direct creation. */
  creation?: { key: string; hash: string } | null;
}

export interface WorkRequestEventInput {
  type: WorkRequestEventType;
  actorId?: string | null;
  fromStatus?: WorkRequestStatus | null;
  toStatus?: WorkRequestStatus | null;
  note?: string;
  payload?: Prisma.InputJsonValue;
}

/** A negotiation step decided against one read of the request. */
export interface WorkRequestStep {
  from: WorkRequestStatus;
  to: WorkRequestStatus;
  /** The acting party; the locked row must still name `actorId` on this side. */
  actorSide: 'sender' | 'recipient';
  actorId: string;
  event: WorkRequestEventInput;
  data?: {
    /** Set to clear the active proposal after a decline (history lives on events). */
    proposedTerms?: WorkRequestTerms | null;
    agreedTerms?: WorkRequestTerms;
    proposedByUserId?: string | null;
    proposalComment?: string;
    rejectionComment?: string;
  };
}

export interface WorkRequestTransitionInput extends WorkRequestStep {
  id: string;
  /** Revision the caller decided against. */
  expectedRevision: number;
  /** Linked application status written in the same commit while it is unresolved. */
  applicationStatus?: JobApplicationStatus;
}

export interface ApplicationStatusChange {
  id: string;
  status: JobApplicationStatus;
  actorId: string;
  /** Application status the caller decided against. */
  expectedStatus: JobApplicationStatus;
  /** Listing-owner review: the listing must stay reviewable for this poster. */
  reviewer: boolean;
  workRequest?: {
    id: string;
    expectedRevision: number;
    /** Omitted when the request was already closed and stays as it is. */
    step?: WorkRequestStep;
  };
}

export interface ListWorkRequestsFilter {
  userId: string;
  direction: 'sent' | 'received';
  status?: WorkRequestStatus;
}

export interface WorkRequestUnreadSummary {
  sentUnread: number;
  receivedUnread: number;
}

export interface CreateListingInput {
  posterId: string;
  title: string;
  companyName?: string | null;
  employmentType: EmploymentType;
  location: string;
  currency?: string;
  pricingType?: JobPricingType;
  fixedAmount?: number | null;
  minAmount?: number | null;
  maxAmount?: number | null;
  salaryLabel?: string | null;
  description?: string;
  categoryId: string;
  customCategory?: string | null;
  skillIds?: string[];
  status?: JobListingStatus;
  postedAt?: Date | null;
}

export interface UpdateListingInput {
  title?: string;
  companyName?: string | null;
  employmentType?: EmploymentType;
  location?: string;
  pricingType?: JobPricingType;
  fixedAmount?: number | null;
  minAmount?: number | null;
  maxAmount?: number | null;
  salaryLabel?: string | null;
  description?: string;
  categoryId?: string;
  customCategory?: string | null;
  skillIds?: string[];
  status?: JobListingStatus;
  postedAt?: Date | null;
}

export interface ListListingsFilter {
  status?: JobListingStatus | JobListingStatus[];
  posterId?: string;
  q?: string;
  exploreTag?: string;
  employmentType?: EmploymentType;
  /** Canonical category ids. Not the legacy exploreTag string. */
  filterCategoryIds?: string[];
  /**
   * Canonical skills resolved from `q`.
   * Used only inside the text OR. Not a public skill filter.
   */
  searchSkillIds?: string[];
  /** Signed-in discovery hides people the viewer has blocked or who blocked them. */
  excludePosterIds?: string[];
  take?: number;
  skip?: number;
}

export interface MarketplaceRepository {
  createListing(input: CreateListingInput): Promise<JobListingWithPoster>;
  updateListing(
    id: string,
    input: UpdateListingInput,
  ): Promise<JobListingWithPoster>;
  softDeleteListing(id: string): Promise<void>;
  findListingById(id: string): Promise<JobListingWithPoster | null>;
  listListings(filter: ListListingsFilter): Promise<JobListingWithPoster[]>;
  countListings(filter: ListListingsFilter): Promise<number>;

  /** Application + its work request are always created together. */
  createApplicationWithWorkRequest(input: {
    listingId: string;
    applicantId: string;
    posterId: string;
    coverLetter: string;
    title: string;
    terms: WorkRequestTerms;
  }): Promise<{
    application: JobApplicationWithRelations;
    workRequest: WorkRequestWithRelations;
  }>;
  findApplicationById(id: string): Promise<JobApplicationWithRelations | null>;
  findApplicationByListingAndApplicant(
    listingId: string,
    applicantId: string,
  ): Promise<JobApplication | null>;
  listApplicationsForListing(
    listingId: string,
  ): Promise<JobApplicationWithRelations[]>;
  listApplicationsForApplicant(
    applicantId: string,
  ): Promise<JobApplicationWithRelations[]>;
  /**
   * One commit for the application and, when given, its linked work request.
   * Locks listing (reviewer actions), request, then application, and refuses
   * with WORK_REQUEST_CHANGED when either moved since the caller read them.
   */
  updateApplicationStatus(
    input: ApplicationStatusChange,
  ): Promise<JobApplicationWithRelations>;

  findEngagementById(id: string): Promise<WorkEngagementWithRelations | null>;
  listEngagementsForUser(
    userId: string,
  ): Promise<WorkEngagementWithRelations[]>;
  /**
   * Scheduled work overlapping a civil-date window. Party and status filters
   * are part of the query. At most the scheduled cap plus one row.
   */
  listCalendarSchedules(
    input: CalendarScheduleQuery,
  ): Promise<CalendarScheduleRow[]>;
  /**
   * Accepted work with no schedule row. Not limited by the calendar window.
   * At most the unscheduled cap plus one row.
   */
  listUnscheduledCalendarEngagements(
    input: CalendarUnscheduledQuery,
  ): Promise<CalendarUnscheduledRow[]>;
  /** Lean schedule state. Soft-deleted engagements are omitted. */
  findEngagementScheduleState(
    id: string,
  ): Promise<EngagementScheduleStateRow | null>;
  /**
   * Status change. The first pending_payment → in_progress transition also
   * resolves a duration into EngagementSchedule inside the same transaction.
   * delivered → in_progress does not.
   */
  transitionEngagement(input: {
    id: string;
    from: WorkEngagementStatus;
    to: WorkEngagementStatus;
    actorId: string;
    note?: string;
  }): Promise<WorkEngagementWithRelations>;

  findServiceOfferingById(id: string): Promise<ServiceOfferingSnapshot | null>;
  createWorkRequest(
    input: CreateWorkRequestInput,
  ): Promise<WorkRequestWithRelations>;
  findWorkRequestById(id: string): Promise<WorkRequestWithRelations | null>;
  /** Includes soft-deleted rows so a replay can report them as unavailable. */
  findWorkRequestByCreationKey(
    senderUserId: string,
    key: string,
  ): Promise<WorkRequestWithRelations | null>;
  findWorkRequestByApplicationId(
    applicationId: string,
  ): Promise<WorkRequestWithRelations | null>;
  listWorkRequests(
    filter: ListWorkRequestsFilter,
  ): Promise<WorkRequestWithRelations[]>;
  countUnreadWorkRequests(userId: string): Promise<WorkRequestUnreadSummary>;
  markWorkRequestViewed(
    id: string,
    side: 'sender' | 'recipient',
  ): Promise<WorkRequestWithRelations>;
  /**
   * Status change + timeline event + optional negotiation fields + linked
   * application sync, in one transaction against the locked row.
   */
  updateWorkRequest(
    input: WorkRequestTransitionInput,
  ): Promise<WorkRequestWithRelations>;
  /**
   * Accept: work request → pending_payment, engagement created at
   * pending_payment, linked application synced to accepted.
   */
  acceptWorkRequestTransactional(input: {
    workRequestId: string;
    actorId: string;
    agreedTerms: WorkRequestTerms;
    eventType: WorkRequestEventType;
    engagementSource: WorkEngagementSource;
    /** Status the caller decided against. The locked row must still match. */
    expectedStatus: WorkRequestStatus;
    /** Revision the caller decided against. The locked row must still match. */
    expectedRevision: number;
    /** Job postings: the locked application must still be selected. */
    requireSelectedApplication: boolean;
    note?: string;
  }): Promise<{
    workRequest: WorkRequestWithRelations;
    engagement: WorkEngagementWithRelations;
  }>;
  /**
   * Cancel at pending_payment: engagement → cancelled, work request → withdrawn,
   * optional linked application sync — one transaction.
   */
  withdrawPendingPaymentTransactional(input: {
    workRequestId: string;
    engagementId: string;
    actorId: string;
    actorSide?: 'sender' | 'recipient';
    note?: string;
    jobApplicationId?: string | null;
    jobApplicationStatus?: JobApplicationStatus | null;
  }): Promise<WorkRequestWithRelations>;
  /**
   * Closes, archives, or deletes the listing and rejects every still-open
   * work request on it in one commit. The locked listing must still have
   * `expectedStatus` and belong to the actor.
   */
  rejectOpenWorkRequestsForListing(input: {
    listingId: string;
    actorId: string;
    note: string;
    expectedStatus: JobListingStatus;
    listing: { status: JobListingStatus } | { deleted: true };
  }): Promise<number>;

  findEngagementReview(
    engagementId: string,
    reviewerId: string,
  ): Promise<EngagementReview | null>;
  /**
   * Inserts one review. Public averages are derived later and are not
   * updated here.
   */
  createEngagementReview(input: {
    id: string;
    engagementId: string;
    reviewerId: string;
    revieweeId: string;
    rating: number;
    body: string;
    mediaAssetIds?: string[];
  }): Promise<EngagementReview>;
  /** Reviews where `userId` was the reviewee (the other party of the engagement). */
  listReviewsForReviewee(
    userId: string,
    page: { take: number; skip: number },
  ): Promise<{ items: UserReviewWithRelations[]; total: number }>;

  /**
   * Rechecks party, mutability, asset ownership, and the cap under the
   * engagement, request, and asset locks before inserting.
   */
  createWorkRequestAttachment(input: {
    id: string;
    workRequestId: string;
    mediaAssetId: string;
    uploadedByUserId: string;
    originalFileName: string;
    maxAttachments: number;
  }): Promise<WorkRequestAttachmentWithMedia>;
  listWorkRequestAttachments(
    workRequestId: string,
  ): Promise<WorkRequestAttachmentWithMedia[]>;
  findWorkRequestAttachment(
    workRequestId: string,
    attachmentId: string,
  ): Promise<WorkRequestAttachmentWithMedia | null>;
  /** Rechecks party, mutability, and uploader under the same locks as create. */
  softDeleteWorkRequestAttachment(input: {
    workRequestId: string;
    attachmentId: string;
    actorId: string;
  }): Promise<void>;

  findListingSaveTarget(id: string): Promise<{
    id: string;
    posterId: string;
    status: JobListingStatus;
    deletedAt: Date | null;
    staffHiddenAt: Date | null;
    poster: { deletedAt: Date | null; accountStatus: string };
  } | null>;
  viewerHasLiveApplication(
    listingId: string,
    applicantId: string,
  ): Promise<boolean>;
  createJobSave(jobId: string, userId: string): Promise<void>;
  deleteJobSave(jobId: string, userId: string): Promise<void>;
  findJobSave(jobId: string, userId: string): Promise<{ jobId: string } | null>;
  listJobSaveIds(userId: string, jobIds: string[]): Promise<string[]>;
  listSavedJobs(
    viewerId: string,
    cursor: { createdAt: string; id: string } | null,
    take: number,
  ): Promise<Array<JobSave & { job: JobListingWithPoster }>>;
}

export const MARKETPLACE_REPOSITORY = Symbol('MARKETPLACE_REPOSITORY');

export type { Prisma };
