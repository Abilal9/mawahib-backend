import { ConflictException } from '@nestjs/common';
import {
  PaymentMethod,
  PaymentProviderKind,
  PaymentStatus,
  PrismaClient,
  WorkEngagementSource,
  WorkEngagementStatus,
} from '@prisma/client';
import { PAYMENT_PROCESSING_STALE_MS } from './payment-recovery.constants';
import { PrismaPaymentRepository } from './repositories/prisma-payment.repository';

const databaseUrl = process.env.PAYMENT_RECOVERY_DATABASE_URL;

describe('payment processing recovery', () => {
  if (!databaseUrl) {
    it.skip('requires PAYMENT_RECOVERY_DATABASE_URL', () => undefined);
    return;
  }
  if (!isLoopbackDisposable(databaseUrl)) {
    it.skip('refuses a non-loopback PAYMENT_RECOVERY_DATABASE_URL', () => undefined);
    return;
  }

  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const payments = new PrismaPaymentRepository(prisma as never);

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function seed() {
    const clientId = crypto.randomUUID();
    const providerId = crypto.randomUUID();
    const engagementId = crypto.randomUUID();
    await prisma.user.create({
      data: {
        id: clientId,
        email: `${clientId}@recovery.test`,
        accountType: 'business',
        displayName: 'Client',
        username: `c${clientId.slice(0, 12)}`,
      },
    });
    await prisma.user.create({
      data: {
        id: providerId,
        email: `${providerId}@recovery.test`,
        accountType: 'talent',
        displayName: 'Provider',
        username: `p${providerId.slice(0, 12)}`,
      },
    });
    await prisma.workEngagement.create({
      data: {
        id: engagementId,
        clientId,
        providerId,
        title: 'Recovery',
        status: WorkEngagementStatus.pending_payment,
        source: WorkEngagementSource.direct,
      },
    });
    return { clientId, providerId, engagementId };
  }

  it('reclaims a stale mock processing row so a new key can start', async () => {
    const row = await seed();
    const stuckId = crypto.randomUUID();
    await prisma.payment.create({
      data: {
        id: stuckId,
        engagementId: row.engagementId,
        payerUserId: row.clientId,
        payeeUserId: row.providerId,
        amount: '10.00',
        currency: 'AED',
        method: PaymentMethod.card,
        provider: PaymentProviderKind.mock,
        status: PaymentStatus.processing,
        processingStartedAt: new Date(Date.now() - PAYMENT_PROCESSING_STALE_MS - 1_000),
        idempotencyKey: crypto.randomUUID(),
        mockMethodToken: 'mock_visa_success',
      },
    });

    const next = await payments.create({
      id: crypto.randomUUID(),
      engagementId: row.engagementId,
      payerUserId: row.clientId,
      payeeUserId: row.providerId,
      amount: '10.00',
      currency: 'AED',
      method: PaymentMethod.card,
      provider: PaymentProviderKind.mock,
      idempotencyKey: crypto.randomUUID(),
      mockMethodToken: 'mock_visa_success',
    });

    const stuck = await prisma.payment.findUniqueOrThrow({ where: { id: stuckId } });
    expect(stuck.status).toBe(PaymentStatus.failed);
    expect(stuck.failureCode).toBe('processing_interrupted');
    expect(next.status).toBe(PaymentStatus.processing);
    expect(next.processingStartedAt).toBeTruthy();
  });

  it('does not reclaim a fresh processing row or a null lease', async () => {
    const fresh = await seed();
    const freshId = crypto.randomUUID();
    await prisma.payment.create({
      data: {
        id: freshId,
        engagementId: fresh.engagementId,
        payerUserId: fresh.clientId,
        payeeUserId: fresh.providerId,
        amount: '10.00',
        currency: 'AED',
        method: PaymentMethod.card,
        provider: PaymentProviderKind.mock,
        status: PaymentStatus.processing,
        processingStartedAt: new Date(),
        idempotencyKey: crypto.randomUUID(),
      },
    });
    await expect(
      payments.create({
        id: crypto.randomUUID(),
        engagementId: fresh.engagementId,
        payerUserId: fresh.clientId,
        payeeUserId: fresh.providerId,
        amount: '10.00',
        currency: 'AED',
        method: PaymentMethod.card,
        provider: PaymentProviderKind.mock,
        idempotencyKey: crypto.randomUUID(),
        mockMethodToken: 'mock_visa_success',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    const legacy = await seed();
    const legacyId = crypto.randomUUID();
    await prisma.payment.create({
      data: {
        id: legacyId,
        engagementId: legacy.engagementId,
        payerUserId: legacy.clientId,
        payeeUserId: legacy.providerId,
        amount: '10.00',
        currency: 'AED',
        method: PaymentMethod.card,
        provider: PaymentProviderKind.mock,
        status: PaymentStatus.processing,
        processingStartedAt: null,
        idempotencyKey: crypto.randomUUID(),
      },
    });
    const swept = await payments.sweepStale(
      new Date(Date.now() - PAYMENT_PROCESSING_STALE_MS),
      50,
    );
    const legacyRow = await prisma.payment.findUniqueOrThrow({ where: { id: legacyId } });
    expect(legacyRow.status).toBe(PaymentStatus.processing);
    expect(swept).toBeGreaterThanOrEqual(0);
  });

  it('lets exactly one of reclaim and markSucceeded win', async () => {
    const row = await seed();
    const paymentId = crypto.randomUUID();
    await prisma.payment.create({
      data: {
        id: paymentId,
        engagementId: row.engagementId,
        payerUserId: row.clientId,
        payeeUserId: row.providerId,
        amount: '12.00',
        currency: 'AED',
        method: PaymentMethod.card,
        provider: PaymentProviderKind.mock,
        status: PaymentStatus.processing,
        processingStartedAt: new Date(Date.now() - PAYMENT_PROCESSING_STALE_MS - 5_000),
        idempotencyKey: crypto.randomUUID(),
      },
    });

    const staleBefore = new Date(Date.now() - PAYMENT_PROCESSING_STALE_MS);
    const [reclaimed, succeeded] = await Promise.allSettled([
      payments.reclaimStale(paymentId, staleBefore),
      payments.markSucceeded({
        id: paymentId,
        engagementId: row.engagementId,
        providerReference: 'mock_race',
        actorId: row.clientId,
      }),
    ]);

    const final = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
    const eng = await prisma.workEngagement.findUniqueOrThrow({
      where: { id: row.engagementId },
    });
    const job = await prisma.invoiceGenerationJob.findUnique({
      where: { paymentId },
    });
    const workStart = await prisma.workStartJob.findUnique({
      where: { engagementId: row.engagementId },
    });

    const terminal =
      final.status === PaymentStatus.failed || final.status === PaymentStatus.succeeded;
    expect(terminal).toBe(true);
    if (final.status === PaymentStatus.succeeded) {
      expect(eng.status).toBe(WorkEngagementStatus.in_progress);
      expect(job?.status).toBe('pending');
      expect(workStart?.status).toBe('pending');
      expect(succeeded.status).toBe('fulfilled');
    } else {
      expect(final.failureCode).toBe('processing_interrupted');
      expect(eng.status).toBe(WorkEngagementStatus.pending_payment);
      expect(job).toBeNull();
      expect(workStart).toBeNull();
      expect(reclaimed.status === 'fulfilled' && reclaimed.value != null).toBe(true);
    }
  });

  it('inserts invoice and work-start jobs atomically with markSucceeded', async () => {
    const row = await seed();
    const created = await payments.create({
      id: crypto.randomUUID(),
      engagementId: row.engagementId,
      payerUserId: row.clientId,
      payeeUserId: row.providerId,
      amount: '30.00',
      currency: 'AED',
      method: PaymentMethod.card,
      provider: PaymentProviderKind.mock,
      idempotencyKey: crypto.randomUUID(),
      mockMethodToken: 'mock_visa_success',
    });
    await payments.markProcessing(created.id, 'mock_ok');
    const succeeded = await payments.markSucceeded({
      id: created.id,
      engagementId: row.engagementId,
      providerReference: 'mock_ok',
      actorId: row.clientId,
    });
    const job = await prisma.invoiceGenerationJob.findUniqueOrThrow({
      where: { paymentId: succeeded.id },
    });
    const workStart = await prisma.workStartJob.findUniqueOrThrow({
      where: { engagementId: row.engagementId },
    });
    expect(succeeded.status).toBe(PaymentStatus.succeeded);
    expect(job.status).toBe('pending');
    expect(job.attempts).toBe(0);
    expect(workStart.paymentId).toBe(succeeded.id);
    expect(workStart.status).toBe('pending');
    expect(workStart.attempts).toBe(0);
  });

  it('sweeper fails only stale mock processing rows', async () => {
    const row = await seed();
    const staleId = crypto.randomUUID();
    await prisma.payment.create({
      data: {
        id: staleId,
        engagementId: row.engagementId,
        payerUserId: row.clientId,
        payeeUserId: row.providerId,
        amount: '8.00',
        currency: 'AED',
        method: PaymentMethod.card,
        provider: PaymentProviderKind.mock,
        status: PaymentStatus.processing,
        processingStartedAt: new Date(Date.now() - PAYMENT_PROCESSING_STALE_MS - 2_000),
        idempotencyKey: crypto.randomUUID(),
      },
    });
    const count = await payments.sweepStale(
      new Date(Date.now() - PAYMENT_PROCESSING_STALE_MS),
      50,
    );
    const stale = await prisma.payment.findUniqueOrThrow({ where: { id: staleId } });
    expect(count).toBeGreaterThanOrEqual(1);
    expect(stale.status).toBe(PaymentStatus.failed);
    expect(stale.failureCode).toBe('processing_interrupted');
  });
});

function isLoopbackDisposable(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') return false;
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false;
    const lowered = url.toLowerCase();
    for (const banned of ['supabase', 'amazonaws', 'pooler', 'railway', 'neon.tech']) {
      if (lowered.includes(banned)) return false;
    }
    return true;
  } catch {
    return false;
  }
}
