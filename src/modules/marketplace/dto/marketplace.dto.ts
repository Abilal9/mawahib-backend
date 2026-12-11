import {
  EmploymentType,
  JobApplicationStatus,
  JobListingStatus,
  JobPricingType,
  PackageTier,
  WorkEngagementStatus,
  WorkRequestStatus,
} from '@prisma/client';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsDefined,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  ValidateIf,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  Validate,
  ValidateNested,
  ValidatorConstraint,
  type ValidationArguments,
  type ValidatorConstraintInterface,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ExploreIdQuery } from '../../taxonomy/explore-taxonomy-filter';
import {
  DEADLINE_TYPES,
  DURATION_UNITS,
  type DeadlineType,
  type DurationUnit,
  validateDeadline,
} from '../work-request-terms';

export class CreateJobListingDto {
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  @Matches(/\S/)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  companyName?: string;

  @IsEnum(EmploymentType)
  employmentType!: EmploymentType;

  @IsString()
  @MinLength(1)
  @MaxLength(160)
  @Matches(/\S/)
  location!: string;

  /** fixed | range | negotiable. Defaults to negotiable (no payable amount). */
  @IsOptional()
  @IsEnum(JobPricingType)
  pricingType?: JobPricingType;

  /** Required (> 0) when pricingType is fixed. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100_000_000)
  fixedAmount?: number;

  /** Required (> 0) when pricingType is range. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100_000_000)
  minAmount?: number;

  /** Required (>= minAmount) when pricingType is range. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100_000_000)
  maxAmount?: number;

  /** Display-only label — never used as the payable amount. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  salaryLabel?: string;

  @IsOptional()
  @IsString()
  @MaxLength(8000)
  description?: string;

  @IsUUID()
  categoryId!: string;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString()
  @MaxLength(200)
  customCategory?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsUUID('4', { each: true })
  skillIds?: string[];

  /** When true, create as open (published) instead of draft */
  @IsOptional()
  @IsBoolean()
  publish?: boolean;
}

export class UpdateJobListingDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  @Matches(/\S/)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  companyName?: string | null;

  @IsOptional()
  @IsEnum(EmploymentType)
  employmentType?: EmploymentType;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  @Matches(/\S/)
  location?: string;

  @IsOptional()
  @IsEnum(JobPricingType)
  pricingType?: JobPricingType;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100_000_000)
  fixedAmount?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100_000_000)
  minAmount?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100_000_000)
  maxAmount?: number | null;

  /** Display-only label — never used as the payable amount. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  salaryLabel?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(8000)
  description?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsUUID()
  categoryId?: string;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString()
  @MaxLength(200)
  customCategory?: string | null;

  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(10)
  @IsUUID('4', { each: true })
  skillIds?: string[];
}

export class ListingTransitionDto {
  @IsEnum(JobListingStatus)
  @IsIn([
    JobListingStatus.open,
    JobListingStatus.archived,
    JobListingStatus.closed,
  ])
  status!: JobListingStatus;
}

export class ListJobListingsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  q?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  exploreTag?: string;

  @IsOptional()
  @IsEnum(JobListingStatus)
  status?: JobListingStatus;

  @IsOptional()
  @IsEnum(EmploymentType)
  employmentType?: EmploymentType;

  @ExploreIdQuery()
  categoryIds?: string[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  take?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  skip?: number;
}

export class CreateApplicationDto {
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  coverLetter?: string;
}

export class PatchApplicationDto {
  @IsEnum(JobApplicationStatus)
  @IsIn([
    JobApplicationStatus.under_review,
    JobApplicationStatus.accepted,
    JobApplicationStatus.rejected,
    JobApplicationStatus.withdrawn,
  ])
  status!: JobApplicationStatus;
}

export class EngagementTransitionDto {
  @IsEnum(WorkEngagementStatus)
  status!: WorkEngagementStatus;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class CreateEngagementReviewDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  body?: string;

  /** Ready review-purpose image assets. Max 4. Never PDFs. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @IsUUID('4', { each: true })
  mediaAssetIds?: string[];
}

const ISO_DATE_MESSAGE = 'must be an ISO date (YYYY-MM-DD)';

/** Cross-field deadline rules live in one place — see `validateDeadline`. */
@ValidatorConstraint({ name: 'workRequestDeadline', async: false })
export class DeadlineShapeConstraint implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    return validateDeadline(args.object).length === 0;
  }

  defaultMessage(args: ValidationArguments): string {
    return validateDeadline(args.object).join('; ');
  }
}

/** Structured amount + currency. Currency defaults to SAR when omitted. */
export class WorkRequestMoneyDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100_000_000)
  amount!: number;

  @IsOptional()
  @IsIn(['SAR', 'AED'])
  currency?: string;
}

/** Structured deadline: an exact date, a range, a duration, or flexible. */
export class WorkRequestDeadlineDto {
  @IsIn(DEADLINE_TYPES as readonly string[])
  @Validate(DeadlineShapeConstraint)
  type!: DeadlineType;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: `startDate ${ISO_DATE_MESSAGE}` })
  startDate?: string | null;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: `endDate ${ISO_DATE_MESSAGE}` })
  endDate?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  durationValue?: number | null;

  @IsOptional()
  @IsIn(DURATION_UNITS as readonly string[])
  durationUnit?: DurationUnit | null;
}

/** Negotiable terms carried by every work request, whatever its source. */
export class WorkRequestTermsDto {
  @ValidateIf((_obj, value) => value !== undefined)
  @IsString()
  @MaxLength(160)
  @Matches(/\S/)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(8000)
  scope?: string;

  /** `null` clears the agreed amount; a partial object patches it. */
  @IsOptional()
  @ValidateNested()
  @Type(() => WorkRequestMoneyDto)
  money?: WorkRequestMoneyDto | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => WorkRequestDeadlineDto)
  deadline?: WorkRequestDeadlineDto;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;
}

export class CreateServiceWorkRequestDto {
  @IsUUID()
  serviceOfferingId!: string;

  @IsOptional()
  @IsEnum(PackageTier)
  packageTier?: PackageTier;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsUUID('4', { each: true })
  addonIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;

  /** Place text shown on the saved request. Not a URL. */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  location?: string;

  /** Exact Google Maps HTTPS URL. Invalid values are rejected by the service. */
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  mapsUrl?: string;

  /**
   * Optional delivery schedule. Package price is never taken from the client —
   * the server snapshots the selected catalog package.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => WorkRequestDeadlineDto)
  deadline?: WorkRequestDeadlineDto;

  /** @deprecated free-text fallback — send `deadline` instead */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  deadlineLabel?: string;

  /** Retry key for one submission; resending it returns the request it created. */
  @IsOptional()
  @IsUUID()
  idempotencyKey?: string;
}

export class CreateDirectWorkRequestDto {
  @IsUUID()
  recipientUserId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(160)
  @Matches(/\S/)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(8000)
  scope?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => WorkRequestMoneyDto)
  money?: WorkRequestMoneyDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => WorkRequestDeadlineDto)
  deadline?: WorkRequestDeadlineDto;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  message?: string;

  /** @deprecated free-text fallback — send `money` instead */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  price?: string;

  /** @deprecated free-text fallback — send `money.currency` instead */
  @IsOptional()
  @IsString()
  @Length(3, 3)
  currency?: string;

  /** @deprecated free-text fallback — send `deadline` instead */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  deadlineLabel?: string;

  /** Retry key for one submission; resending it returns the request it created. */
  @IsOptional()
  @IsUUID()
  idempotencyKey?: string;
}

/** Optional for current clients; a stale value is refused with WORK_REQUEST_CHANGED. */
export class WorkRequestActionDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedRevision?: number;
}

export class RequestWorkChangesDto extends WorkRequestActionDto {
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => WorkRequestTermsDto)
  proposedTerms!: WorkRequestTermsDto;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;
}

export class WorkRequestCommentDto extends WorkRequestActionDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;
}

export class ListWorkRequestsQueryDto {
  @IsIn(['sent', 'received'])
  direction!: 'sent' | 'received';

  @IsOptional()
  @IsEnum(WorkRequestStatus)
  status?: WorkRequestStatus;
}

export class CreateWorkRequestAttachmentDto {
  /** A ready MediaAsset with purpose `work_request`, owned by the caller. */
  @IsUUID()
  mediaAssetId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(255)
  originalFileName!: string;
}
