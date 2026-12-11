import { PackageTier } from '@prisma/client';
import {
  creationKeyFor,
  creationRequestHash,
  isCreationKeyViolation,
} from './work-request-creation-key';

const OFFERING = '0b7f2a3e-3c1d-4d8e-9f00-1a2b3c4d5e6f';
const RECIPIENT = '6f5e4d3c-2b1a-4f00-9e8d-1c3d3e2a7f0b';
const KEY = 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D';

describe('work request creation key', () => {
  it('ignores whitespace the server trims and treats blank text as absent', () => {
    expect(
      creationRequestHash('direct_request', {
        recipientUserId: RECIPIENT,
        title: 'Edit',
        message: '',
      }),
    ).toBe(
      creationRequestHash('direct_request', {
        recipientUserId: RECIPIENT,
        title: ' Edit ',
        message: '   ',
      }),
    );
  });

  it('ignores add-on order and duplicates, and treats missing add-ons as none', () => {
    const base = {
      serviceOfferingId: OFFERING,
      packageTier: PackageTier.basic,
    };
    expect(
      creationRequestHash('service_request', {
        ...base,
        addonIds: ['b', 'a', 'b'],
      }),
    ).toBe(
      creationRequestHash('service_request', { ...base, addonIds: ['a', 'b'] }),
    );
    expect(creationRequestHash('service_request', base)).toBe(
      creationRequestHash('service_request', { ...base, addonIds: [] }),
    );
  });

  it('distinguishes payload changes, nested values, and operations', () => {
    const direct = { recipientUserId: RECIPIENT, title: 'Edit' };
    const hash = creationRequestHash('direct_request', direct);
    expect(
      creationRequestHash('direct_request', { ...direct, title: 'Edit 2' }),
    ).not.toBe(hash);
    expect(
      creationRequestHash('direct_request', {
        ...direct,
        money: { amount: 100, currency: 'SAR' },
      }),
    ).not.toBe(
      creationRequestHash('direct_request', {
        ...direct,
        money: { amount: 101, currency: 'SAR' },
      }),
    );
    expect(
      creationRequestHash('direct_request', {
        ...direct,
        money: { currency: 'SAR', amount: 100 },
      }),
    ).toBe(
      creationRequestHash('direct_request', {
        ...direct,
        money: { amount: 100, currency: 'SAR' },
      }),
    );
    expect(
      creationRequestHash('service_request', { serviceOfferingId: RECIPIENT }),
    ).not.toBe(
      creationRequestHash('direct_request', {
        recipientUserId: RECIPIENT,
        title: '',
      }),
    );
  });

  it('keys only submissions that carry a key, normalized to lower case', () => {
    expect(
      creationKeyFor('direct_request', {
        recipientUserId: RECIPIENT,
        title: 'Edit',
      }),
    ).toBeNull();
    expect(
      creationKeyFor('direct_request', {
        recipientUserId: RECIPIENT,
        title: 'Edit',
        idempotencyKey: KEY,
      })?.key,
    ).toBe(KEY.toLowerCase());
  });

  it('treats an omitted package tier and null nested fields as their normalized form', () => {
    const base = { serviceOfferingId: RECIPIENT, idempotencyKey: KEY };
    expect(creationKeyFor('service_request', base)?.hash).toBe(
      creationKeyFor('service_request', {
        ...base,
        packageTier: PackageTier.basic,
      })?.hash,
    );
    expect(
      creationKeyFor('direct_request', {
        recipientUserId: RECIPIENT,
        title: 'Edit',
        idempotencyKey: KEY,
        deadline: { type: 'flexible' },
      } as never)?.hash,
    ).toBe(
      creationKeyFor('direct_request', {
        recipientUserId: RECIPIENT,
        title: 'Edit',
        idempotencyKey: KEY,
        deadline: { type: 'flexible', startDate: null, endDate: null },
      } as never)?.hash,
    );
  });

  it('recognizes only the creation-key unique violation', () => {
    expect(
      isCreationKeyViolation({
        code: 'P2002',
        meta: { target: ['sender_user_id', 'creation_idempotency_key'] },
      }),
    ).toBe(true);
    expect(
      isCreationKeyViolation({
        code: 'P2002',
        meta: { target: 'work_requests_sender_idem_key' },
      }),
    ).toBe(true);
    expect(
      isCreationKeyViolation({
        code: 'P2002',
        meta: { target: ['job_application_id'] },
      }),
    ).toBe(false);
    expect(isCreationKeyViolation({ code: 'P2002' })).toBe(false);
    expect(
      isCreationKeyViolation({
        code: 'P2034',
        meta: { target: ['creation_idempotency_key'] },
      }),
    ).toBe(false);
    expect(isCreationKeyViolation(null)).toBe(false);
  });
});
