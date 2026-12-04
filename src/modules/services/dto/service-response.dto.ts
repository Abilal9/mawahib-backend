import { PackageTier, ServiceOfferingStatus } from '@prisma/client';
import type { ReviewAggregate } from '../../reviews/review-summary';
import { EMPTY_AGGREGATE } from '../../reviews/review-summary';
import { formatMoneyDisplay } from '../../../common/location/geo';
import { ServiceOfferingWithDetails } from '../repositories/service-offering.repository';

const TIER_LABEL: Record<PackageTier, 'Basic' | 'Standard' | 'Premium'> = {
  basic: 'Basic',
  standard: 'Standard',
  premium: 'Premium',
};

function formatMoney(amount: number, currency: string): string {
  return formatMoneyDisplay({ amount, currency });
}

export class ServiceOfferingResponseDto {
  id!: string;
  title!: string;
  description!: string;
  category!: string | null;
  categoryId!: string | null;
  categoryName!: string | null;
  categoryNameAr!: string | null;
  customCategory!: string | null;
  taxonomySkills!: Array<{ id: string; name: string }>;
  /** Snapshotted at create time from the owner's country default. Frozen on edit. */
  currency!: string;
  reviewSummary!: ReviewAggregate;
  images!: string[];
  mediaAssetIds!: string[];
  packages!: Array<{
    name: 'Basic' | 'Standard' | 'Premium';
    priceLabel: string;
    delivery: string;
    includes: string[];
    price: number;
    currency: string;
  }>;
  addons!: Array<{
    id: string;
    title: string;
    priceLabel: string;
    price: number;
    currency: string;
  }>;
  position!: number;
  status!: ServiceOfferingStatus;
  /** Staff visibility restriction. Independent of offering status. */
  staffHidden!: boolean;
  userId?: string;
  ownerDisplayName?: string;
  ownerUsername?: string;
  ownerAvatarUrl?: string | null;
  ownerIsVerified?: boolean;
  isSaved?: boolean;
  savedAt?: string;
  /** Saved row kept without the restricted description or media. */
  unavailable?: boolean;
  createdAt!: string;
  updatedAt!: string;

  static fromEntity(
    offering: ServiceOfferingWithDetails,
    urlsByAssetId: Map<string, string | null>,
    reviewSummary: ReviewAggregate = EMPTY_AGGREGATE,
  ): ServiceOfferingResponseDto {
    const dto = new ServiceOfferingResponseDto();
    dto.id = offering.id;
    dto.title = offering.title;
    dto.description = offering.description;
    dto.category = offering.category;
    dto.categoryId = offering.categoryId ?? null;
    dto.categoryName = offering.taxonomyCategory?.nameEn ?? null;
    dto.categoryNameAr = offering.taxonomyCategory?.nameAr?.trim() || null;
    dto.customCategory = offering.customCategory ?? null;
    dto.taxonomySkills = [...(offering.taxonomySkills ?? [])]
      .sort((a, b) => a.position - b.position)
      .map((row) => ({ id: row.skill.id, name: row.skill.nameEn }));
    dto.currency = offering.currency;
    dto.reviewSummary = reviewSummary;
    dto.position = offering.position;
    dto.status = offering.status;
    dto.staffHidden = offering.staffHiddenAt != null;
    dto.userId = offering.userId;
    dto.mediaAssetIds = offering.media.map((m) => m.mediaAssetId);
    dto.images = offering.media
      .map((m) => urlsByAssetId.get(m.mediaAssetId) ?? null)
      .filter((url): url is string => Boolean(url));
    dto.packages = offering.packages.map((p) => {
      const price = Number(p.price);
      return {
        name: TIER_LABEL[p.tier],
        priceLabel: formatMoney(price, p.currency),
        delivery: p.deliveryLabel,
        includes: Array.isArray(p.includes) ? (p.includes as string[]) : [],
        price,
        currency: p.currency,
      };
    });
    dto.addons = offering.addons.map((a) => {
      const price = Number(a.price);
      return {
        id: a.id,
        title: a.title,
        priceLabel: `+ ${formatMoney(price, a.currency)}`,
        price,
        currency: a.currency,
      };
    });
    dto.createdAt = offering.createdAt.toISOString();
    dto.updatedAt = offering.updatedAt.toISOString();
    return dto;
  }
}
