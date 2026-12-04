import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { AccountStatus, AccountType, Prisma } from '@prisma/client';
import {
  ACCOUNT_SUSPENDED_CODE,
  ACCOUNT_UNAVAILABLE_CODE,
} from '../../common/auth/admission.codes';
import { locationDisplayFields } from '../../common/location/geo';
import {
  DEFAULT_PROFILE_TITLE,
  normalizeProfileTitle,
} from '../../common/profile/profile-title';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { UserBlocksService } from '../user-blocks/user-blocks.service';
import { SupabaseService } from '../../infrastructure/supabase/supabase.service';
import { activePeerIds, countVisiblePosts } from '../posts/visible-post-count';
import { BootstrapAuthDto, UpdateMeDto } from './dto/user.dto';
import { ReviewClock } from '../reviews/review-clock';
import { ReviewsService } from '../reviews/reviews.service';
import { EMPTY_REVIEW_SUMMARY } from '../reviews/review-summary';
import { PublicProfileDto } from './dto/public-profile.dto';
import { UserResponseDto } from './dto/user-response.dto';
import { USER_REPOSITORY } from './repositories/user.repository';
import type {
  UserRepository,
  UserWithProfile,
} from './repositories/user.repository';

export interface AuthIdentity {
  sub: string;
  email?: string;
}

function normalizeEmail(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed || null;
}

function normalizePhone(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed || null;
}

function phonesMatch(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const left = normalizePhone(a);
  const right = normalizePhone(b);
  return Boolean(left && right && left === right);
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @Inject(USER_REPOSITORY)
    private readonly users: UserRepository,
    private readonly supabase: SupabaseService,
    private readonly reviews: ReviewsService,
    private readonly reviewClock: ReviewClock,
    private readonly prisma: PrismaService,
    @Optional() private readonly blocks?: UserBlocksService,
  ) {}

  async getMe(identity: AuthIdentity): Promise<UserResponseDto> {
    // The user row, the provider verification read, and the viewer's own
    // post count do not depend on each other. Review totals stay after this
    // because they use two connections of their own. Peak here is two.
    const [user, trusted, postsCount] = await Promise.all([
      this.requireUser(identity.sub),
      this.supabase.getAuthVerification(identity.sub),
      this.visiblePostCount(identity.sub, identity.sub),
    ]);
    const dto = await this.syncTrustedVerification(user, trusted);
    dto.postsCount = postsCount;
    return dto;
  }

  /**
   * Visitor / discovery profile — public fields only (no email / phone).
   * Prefer GET /users/:id/public; GET /users/:id returns the same DTO.
   */
  async getPublicById(userId: string, viewerId: string): Promise<PublicProfileDto> {
    if (viewerId !== userId && (await this.blocks?.isBlocked(viewerId, userId))) {
      throw new NotFoundException('User not found');
    }
    const admission = await this.users.findAdmissionRow(userId);
    if (admission?.deletedAt) return PublicProfileDto.deleted(userId);
    const user = await this.requireUser(userId);
    const [summary, connectionsCount, postsCount] = await Promise.all([
      this.summaryFor(user.id),
      this.users.countActiveConnections(userId),
      this.visiblePostCount(userId, viewerId),
    ]);
    const dto = PublicProfileDto.fromEntity(user, summary);
    dto.connectionsCount = connectionsCount;
    dto.postsCount = postsCount;
    return dto;
  }

  /** @deprecated Use getPublicById — kept for callers that still name getById. */
  async getById(userId: string, viewerId: string): Promise<PublicProfileDto> {
    return this.getPublicById(userId, viewerId);
  }

  async bootstrap(
    identity: AuthIdentity,
    dto: BootstrapAuthDto,
  ): Promise<UserResponseDto> {
    const admission = await this.users.findAdmissionRow(identity.sub);
    if (admission?.deletedAt) {
      throw new UnauthorizedException({
        statusCode: 401,
        code: ACCOUNT_UNAVAILABLE_CODE,
        message: 'This account is unavailable.',
      });
    }
    if (admission?.accountStatus === AccountStatus.SUSPENDED) {
      throw new ForbiddenException({
        statusCode: 403,
        code: ACCOUNT_SUSPENDED_CODE,
        message: 'This account is suspended.',
      });
    }

    const existing = await this.users.findById(identity.sub);
    if (existing) {
      return this.syncBootstrapFields(existing, dto);
    }

    const trusted = await this.supabase.getAuthVerification(identity.sub);
    const email = this.resolveTrustedEmail(identity, trusted, dto.email);

    const byEmail = await this.users.findByEmail(email);
    if (byEmail) {
      throw new ConflictException('A user with this email already exists');
    }

    const phoneE164 = normalizePhone(dto.phoneE164);
    if (!phoneE164) {
      throw new ConflictException(
        'Phone number (E.164) is required to bootstrap a Mawahib user',
      );
    }
    await this.assertVerifiedPhoneAvailable(phoneE164, identity.sub);

    const username = await this.resolveUsername(
      dto.username,
      dto.displayName,
      email,
    );

    const location = this.resolveOptionalLocation(dto);
    const phoneVerified = this.boundPhoneVerified(trusted, phoneE164);

    const created = await this.users.createWithProfile({
      id: identity.sub,
      email,
      accountType: dto.accountType,
      displayName: dto.displayName.trim(),
      username,
      title: DEFAULT_PROFILE_TITLE,
      countryCode: location?.countryCode ?? null,
      locationCode: location?.locationCode ?? null,
      locationCity: location?.locationCity ?? dto.locationCity?.trim() ?? null,
      locationCountry: location?.locationCountry ?? null,
      phoneE164,
      phoneVerified,
      emailVerified: trusted.trusted ? trusted.emailVerified : false,
    });

    return UserResponseDto.fromEntity(created, await this.summaryFor(created.id));
  }

  async updateMe(
    identity: AuthIdentity,
    dto: UpdateMeDto,
  ): Promise<UserResponseDto> {
    const existing = await this.requireUser(identity.sub);

    if (dto.username) {
      const taken = await this.users.findByUsername(dto.username);
      if (taken && taken.id !== identity.sub) {
        throw new ConflictException('Username is already taken');
      }
    }

    if (dto.phoneE164) {
      const normalized = normalizePhone(dto.phoneE164);
      if (normalized) {
        await this.assertVerifiedPhoneAvailable(normalized, identity.sub);
      }
    }

    const locationPatch =
      dto.countryCode !== undefined
        ? this.requireLocationPair(dto.countryCode, dto.locationCode)
        : null;

    const nextPhone =
      dto.phoneE164 !== undefined
        ? normalizePhone(dto.phoneE164)
        : undefined;
    const phoneChanged =
      nextPhone !== undefined &&
      !phonesMatch(nextPhone, existing.profile?.phoneE164);

    // Client must never set emailVerified / phoneVerified via DTO.
    const aboutJson: Prisma.InputJsonValue | null | undefined =
      dto.about === undefined
        ? undefined
        : dto.about === null
          ? null
          : ({
              languages: dto.about.languages ?? [],
              education: dto.about.education ?? [],
              experience: dto.about.experience ?? [],
              certifications: dto.about.certifications ?? [],
            } as unknown as Prisma.InputJsonValue);

    const updated = await this.users.updateOwn(identity.sub, {
      displayName: dto.displayName?.trim(),
      username: dto.username?.trim().toLowerCase(),
      title:
        dto.title === undefined ? undefined : normalizeProfileTitle(dto.title),
      bio: dto.bio,
      ...(locationPatch
        ? {
            countryCode: locationPatch.countryCode,
            locationCode: locationPatch.locationCode,
            locationCity: locationPatch.locationCity,
            locationCountry: locationPatch.locationCountry,
          }
        : {
            locationCity: dto.locationCity,
            locationCountry: dto.locationCountry,
          }),
      avatarUrl: dto.avatarUrl,
      coverUrl: dto.coverUrl,
      ...this.skillPatch(dto),
      ...(aboutJson !== undefined ? { aboutJson } : {}),
      phoneE164: dto.phoneE164,
      // Changing the stored number clears Nest verification until rebound to Auth.
      ...(phoneChanged ? { phoneVerified: false } : {}),
    });

    return this.syncTrustedVerification(updated);
  }

  /**
   * Idempotent bootstrap: fill missing phone / location; verification always
   * comes from Supabase Auth, never from the client DTO.
   */
  private async syncBootstrapFields(
    existing: UserWithProfile,
    dto: BootstrapAuthDto,
  ): Promise<UserResponseDto> {
    const patch: {
      phoneE164?: string | null;
      phoneVerified?: boolean;
      countryCode?: string | null;
      locationCode?: string | null;
      locationCity?: string | null;
      locationCountry?: string | null;
    } = {};

    const phoneE164 = normalizePhone(dto.phoneE164);
    if (phoneE164 && !existing.profile?.phoneE164) {
      await this.assertVerifiedPhoneAvailable(phoneE164, existing.id);
      patch.phoneE164 = phoneE164;
      // New stored phone starts unverified; syncTrustedVerification may promote
      // only if it exactly matches Auth's confirmed phone.
      patch.phoneVerified = false;
    }

    if (!existing.profile?.countryCode) {
      const location = this.resolveOptionalLocation(dto);
      if (location) {
        patch.countryCode = location.countryCode;
        patch.locationCode = location.locationCode;
        patch.locationCity = location.locationCity;
        patch.locationCountry = location.locationCountry;
      }
    }

    const base =
      Object.keys(patch).length === 0
        ? existing
        : await this.users.updateOwn(existing.id, patch);

    return this.syncTrustedVerification(base);
  }

  private skillPatch(dto: UpdateMeDto): {
    skills?: string[];
    skillSelections?: { skillId?: string; text?: string }[];
  } {
    if (dto.skills !== undefined && dto.skillSelections !== undefined) {
      throw new BadRequestException('Send skills or skillSelections, not both');
    }
    if (dto.skillSelections !== undefined) {
      const skillSelections: { skillId?: string; text?: string }[] = [];
      for (const item of dto.skillSelections) {
        const skillId = item.skillId;
        const hasText = item.text != null && item.text.trim() !== '';
        if (!skillId && !hasText) continue;
        if (skillId && hasText) {
          throw new BadRequestException(
            'Each skill selection needs a skillId or text, not both',
          );
        }
        skillSelections.push(skillId ? { skillId } : { text: item.text ?? '' });
      }
      return { skillSelections };
    }
    if (dto.skills !== undefined) {
      return {
        skills: dto.skills.map((skill) => skill.trim()).filter(Boolean),
      };
    }
    return {};
  }

  /**
   * Align Nest verification flags with Supabase Auth.
   * phoneVerified is true only when Auth says confirmed AND phones match exactly.
   */
  private async syncTrustedVerification(
    user: UserWithProfile,
    alreadyRead?: Awaited<ReturnType<SupabaseService['getAuthVerification']>>,
  ): Promise<UserResponseDto> {
    const trusted =
      alreadyRead ?? (await this.supabase.getAuthVerification(user.id));
    if (!trusted.trusted) {
      return UserResponseDto.fromEntity(user, await this.summaryFor(user.id));
    }

    const emailVerified = trusted.emailVerified;
    const phoneVerified = this.boundPhoneVerified(
      trusted,
      user.profile?.phoneE164,
    );

    const emailMismatch =
      emailVerified !== Boolean(user.profile?.emailVerified);
    const phoneMismatch =
      phoneVerified !== Boolean(user.profile?.phoneVerified);

    if (!emailMismatch && !phoneMismatch) {
      return UserResponseDto.fromEntity(user, await this.summaryFor(user.id));
    }

    this.logger.debug(
      `Syncing verification for ${user.id}: email=${emailVerified} phone=${phoneVerified}`,
    );

    const updated = await this.users.updateOwn(user.id, {
      emailVerified,
      phoneVerified,
    });
    return UserResponseDto.fromEntity(updated, await this.summaryFor(updated.id));
  }

  /**
   * Canonical Nest email must match authenticated identity (JWT and/or Auth admin).
   * Client dto.email cannot redefine identity; mismatch → 400.
   */
  private resolveTrustedEmail(
    identity: AuthIdentity,
    trusted: { email: string | null; trusted: boolean },
    dtoEmail?: string,
  ): string {
    const jwtEmail = normalizeEmail(identity.email);
    const authEmail = trusted.trusted ? normalizeEmail(trusted.email) : null;
    const canonical = authEmail ?? jwtEmail;
    if (!canonical) {
      throw new ConflictException(
        'Email is required to bootstrap a Mawahib user',
      );
    }

    const clientEmail = normalizeEmail(dtoEmail);
    if (clientEmail && clientEmail !== canonical) {
      throw new BadRequestException(
        'Email must match the authenticated Supabase identity',
      );
    }

    return canonical;
  }

  /**
   * Unverified copies of a number may exist so signup can collect a phone
   * before OTP. Only a verified holder blocks the canonical number.
   */
  private async assertVerifiedPhoneAvailable(
    phoneE164: string,
    userId: string,
  ): Promise<void> {
    const holder = await this.users.findVerifiedPhoneHolder(phoneE164);
    if (holder && holder.id !== userId) {
      throw new ConflictException(
        'A user with this phone number already exists',
      );
    }
  }

  /** Auth phoneVerified applies only when Nest phone equals Auth phone. */
  private boundPhoneVerified(
    trusted: {
      trusted: boolean;
      phoneVerified: boolean;
      phone: string | null;
    },
    nestPhone: string | null | undefined,
  ): boolean {
    if (!trusted.trusted || !trusted.phoneVerified) return false;
    return phonesMatch(trusted.phone, nestPhone);
  }

  private resolveOptionalLocation(dto: {
    countryCode?: string | null;
    locationCode?: string | null;
  }): ReturnType<typeof locationDisplayFields> | null {
    if (!dto.countryCode && !dto.locationCode) return null;
    return this.requireLocationPair(dto.countryCode, dto.locationCode);
  }

  private requireLocationPair(
    countryCode: string | null | undefined,
    locationCode: string | null | undefined,
  ): ReturnType<typeof locationDisplayFields> {
    if (!countryCode || !locationCode) {
      throw new BadRequestException(
        'countryCode and locationCode must be provided together',
      );
    }
    return locationDisplayFields(countryCode as 'SA' | 'AE', locationCode);
  }

  private async summaryFor(userId: string) {
    const summaries = await this.reviews.summarizeUsers(
      [userId],
      this.reviewClock.now(),
    );
    return summaries.get(userId) ?? EMPTY_REVIEW_SUMMARY;
  }

  private async visiblePostCount(profileId: string, viewerId: string): Promise<number> {
    const peers = profileId === viewerId ? [] : await activePeerIds(this.prisma, viewerId);
    const counts = await countVisiblePosts(this.prisma, [profileId], viewerId, peers);
    return counts.get(profileId) ?? 0;
  }

  private async requireUser(id: string): Promise<UserWithProfile> {
    const user = await this.users.findById(id);
    if (!user) {
      throw new NotFoundException(
        'User profile not found. Call POST /auth/bootstrap first.',
      );
    }
    return user;
  }

  private async resolveUsername(
    requested: string | undefined,
    displayName: string,
    email: string,
  ): Promise<string> {
    const base = this.slugify(
      requested || displayName || email.split('@')[0] || 'user',
    );
    let candidate = base;
    let i = 0;
    while (await this.users.findByUsername(candidate)) {
      i += 1;
      candidate = `${base}${i}`;
      if (i > 50) {
        candidate = `${base}${Date.now().toString(36)}`;
        break;
      }
    }
    return candidate;
  }

  private slugify(value: string): string {
    const slug = value
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 24);
    return slug.length >= 3 ? slug : `user_${slug || 'x'}`;
  }
}

export type { AccountType };
