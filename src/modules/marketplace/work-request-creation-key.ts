import { ConflictException } from '@nestjs/common';
import { PackageTier } from '@prisma/client';
import { createHash } from 'crypto';
import type {
  CreateDirectWorkRequestDto,
  CreateServiceWorkRequestDto,
} from './dto/marketplace.dto';

export type CreationOperation = 'service_request' | 'direct_request';

export type CreationKey = { key: string; hash: string };

/** Sorted keys, undefined dropped, so equal payloads always serialize equally. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
}

const text = (value: string | undefined): string | null =>
  value?.trim() || null;

/** Plain copy of a validated nested DTO; null fields carry no meaning and are dropped. */
const plain = (value: object | undefined | null): unknown =>
  value == null
    ? null
    : (JSON.parse(
        JSON.stringify(value, (_key, entry: unknown) =>
          entry === null ? undefined : entry,
        ),
      ) as unknown);

/**
 * Hash of the caller's own create fields after the server's normalization.
 * Derived data (offering title, package price, recipient currency) is left out
 * because it may change between a submission and its retry.
 */
export function creationRequestHash(
  op: 'service_request',
  dto: CreateServiceWorkRequestDto,
): string;
export function creationRequestHash(
  op: 'direct_request',
  dto: CreateDirectWorkRequestDto,
): string;
export function creationRequestHash(
  op: CreationOperation,
  dto: CreateServiceWorkRequestDto | CreateDirectWorkRequestDto,
): string {
  const fields =
    op === 'service_request'
      ? (() => {
          const d = dto as CreateServiceWorkRequestDto;
          return {
            serviceOfferingId: d.serviceOfferingId,
            packageTier: d.packageTier ?? PackageTier.basic,
            addonIds: [...new Set(d.addonIds ?? [])].sort(),
            notes: text(d.notes),
            location: text(d.location),
            mapsUrl: text(d.mapsUrl),
            deadline: plain(d.deadline),
            deadlineLabel: text(d.deadlineLabel),
          };
        })()
      : (() => {
          const d = dto as CreateDirectWorkRequestDto;
          return {
            recipientUserId: d.recipientUserId,
            title: text(d.title),
            scope: text(d.scope),
            money: plain(d.money),
            deadline: plain(d.deadline),
            message: text(d.message),
            price: text(d.price),
            currency: text(d.currency),
            deadlineLabel: text(d.deadlineLabel),
          };
        })();
  return createHash('sha256')
    .update(canonicalJson({ op, ...fields }))
    .digest('hex');
}

export function creationKeyFor(
  op: 'service_request',
  dto: CreateServiceWorkRequestDto,
): CreationKey | null;
export function creationKeyFor(
  op: 'direct_request',
  dto: CreateDirectWorkRequestDto,
): CreationKey | null;
export function creationKeyFor(
  op: CreationOperation,
  dto: CreateServiceWorkRequestDto | CreateDirectWorkRequestDto,
): CreationKey | null {
  if (!dto.idempotencyKey) return null;
  const hash =
    op === 'service_request'
      ? creationRequestHash(op, dto as CreateServiceWorkRequestDto)
      : creationRequestHash(op, dto as CreateDirectWorkRequestDto);
  return { key: dto.idempotencyKey.toLowerCase(), hash };
}

/** P2002 raised by the sender/key partial index, not by any other unique constraint. */
export function isCreationKeyViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, meta } = error as {
    code?: unknown;
    meta?: { target?: unknown };
  };
  if (code !== 'P2002') return false;
  const target = meta?.target;
  const names = (Array.isArray(target) ? target : [target]).filter(
    (name): name is string => typeof name === 'string',
  );
  return names.some(
    (name) =>
      name.includes('work_requests_sender_idem_key') ||
      name.includes('creation_idempotency_key') ||
      name.includes('creationIdempotencyKey'),
  );
}

export function creationKeyReused(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    code: 'IDEMPOTENCY_KEY_REUSED',
    message: 'This request key was already used for a different request.',
  });
}

export function creationUnavailable(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    code: 'IDEMPOTENT_REQUEST_UNAVAILABLE',
    message: 'This request was already sent and is no longer available.',
  });
}
