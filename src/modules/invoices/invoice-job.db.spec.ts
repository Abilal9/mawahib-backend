import {
  PaymentMethod,
  PaymentProviderKind,
  PaymentStatus,
  PrismaClient,
  WorkEngagementSource,
  WorkEngagementStatus,
} from '@prisma/client';
import { ConflictException } from '@nestjs/common';
import { InvoiceJobsService } from './invoice-jobs.service';
import {
  INVOICE_GENERATION_IN_PROGRESS,
  INVOICE_SNAPSHOT_UNAVAILABLE,
} from './invoices.service';

const databaseUrl = process.env.PAYMENT_RECOVERY_DATABASE_URL;

describe('invoice generation jobs', () => {
  if (!databaseUrl) {
    it.skip('requires PAYMENT_RECOVERY_DATABASE_URL', () => undefined);
    return;
  }
  if (!isLoopbackDisposable(databaseUrl)) {
    it.skip('refuses a non-loopback PAYMENT_RECOVERY_DATABASE_URL', () => undefined);
    return;
  }

  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function seedSucceededPayment() {
    const clientId = crypto.randomUUID();
    const providerId = crypto.randomUUID();
    const engagementId = crypto.randomUUID();
    const paymentId = crypto.randomUUID();
    await prisma.user.create({
      data: {
        id: clientId,
        email: `${clientId}@invoice-job.test`,
        accountType: 'business',
        displayName: 'Payer',
        username: `c${clientId.slice(0, 12)}`,
      },
    });
    await prisma.user.create({
      data: {
        id: providerId,
        email: `${providerId}@invoice-job.test`,
        accountType: 'talent',
        displayName: 'Payee',
        username: `p${providerId.slice(0, 12)}`,
      },
    });
    await prisma.workEngagement.create({
      data: {
        id: engagementId,
        clientId,
        providerId,
        title: 'Invoice job',
        status: WorkEngagementStatus.in_progress,
        source: WorkEngagementSource.direct,
      },
    });
    await prisma.payment.create({
      data: {
        id: paymentId,
        engagementId,
        payerUserId: clientId,
        payeeUserId: providerId,
        amount: '40.00',
        currency: 'AED',
        method: PaymentMethod.card,
        provider: PaymentProviderKind.mock,
        status: PaymentStatus.succeeded,
        providerReference: 'mock_job',
        settlementKey: engagementId,
        idempotencyKey: crypto.randomUUID(),
        succeededAt: new Date(),
      },
    });
    await prisma.invoiceGenerationJob.create({
      data: { paymentId },
    });
    return { paymentId };
  }

  it('allows only one concurrent claim on a job', async () => {
    const { paymentId } = await seedSucceededPayment();
    const invoices = {
      generateForPayment: jest.fn().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { id: 'inv' };
      }),
    };
    const a = new InvoiceJobsService(prisma as never, invoices as never);
    const b = new InvoiceJobsService(prisma as never, invoices as never);
    const [first, second] = await Promise.all([
      a.runOnce({ paymentId }),
      b.runOnce({ paymentId }),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(invoices.generateForPayment).toHaveBeenCalledTimes(1);
    const job = await prisma.invoiceGenerationJob.findUniqueOrThrow({
      where: { paymentId },
    });
    expect(job.status).toBe('done');
    expect(job.attempts).toBe(1);
  });

  it('defers in-progress and parks snapshot-unavailable', async () => {
    const busy = await seedSucceededPayment();
    const busyInvoices = {
      generateForPayment: jest.fn().mockRejectedValue(
        new ConflictException({
          statusCode: 409,
          code: INVOICE_GENERATION_IN_PROGRESS,
          message: 'busy',
        }),
      ),
    };
    await new InvoiceJobsService(prisma as never, busyInvoices as never).runOnce({
      paymentId: busy.paymentId,
    });
    const deferred = await prisma.invoiceGenerationJob.findUniqueOrThrow({
      where: { paymentId: busy.paymentId },
    });
    expect(deferred.status).toBe('pending');
    expect(deferred.lastError).toBe(INVOICE_GENERATION_IN_PROGRESS);
    expect(deferred.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

    const parkedSeed = await seedSucceededPayment();
    const parkedInvoices = {
      generateForPayment: jest.fn().mockRejectedValue(
        new ConflictException({
          statusCode: 409,
          code: INVOICE_SNAPSHOT_UNAVAILABLE,
          message: 'legacy',
        }),
      ),
    };
    await new InvoiceJobsService(prisma as never, parkedInvoices as never).runOnce({
      paymentId: parkedSeed.paymentId,
    });
    const parked = await prisma.invoiceGenerationJob.findUniqueOrThrow({
      where: { paymentId: parkedSeed.paymentId },
    });
    expect(parked.status).toBe('parked');
    expect(parked.lastError).toBe(INVOICE_SNAPSHOT_UNAVAILABLE);
  });

  it('re-arms a parked job on ensureAndKick without resetting attempts', async () => {
    const { paymentId } = await seedSucceededPayment();
    await prisma.invoiceGenerationJob.update({
      where: { paymentId },
      data: { status: 'parked', attempts: 3, lastError: 'storage down' },
    });
    const invoices = { generateForPayment: jest.fn() };
    const jobs = new InvoiceJobsService(prisma as never, invoices as never);
    jest.spyOn(jobs, 'kick').mockImplementation(() => undefined);
    await jobs.ensureAndKick(paymentId);
    const job = await prisma.invoiceGenerationJob.findUniqueOrThrow({
      where: { paymentId },
    });
    expect(job.status).toBe('pending');
    expect(job.attempts).toBe(3);
    expect(job.lastError).toBeNull();
  });

  it('ignores a stale worker complete after a newer claim wins', async () => {
    const { paymentId } = await seedSucceededPayment();
    const oldToken = crypto.randomUUID();
    const newToken = crypto.randomUUID();
    await prisma.invoiceGenerationJob.update({
      where: { paymentId },
      data: {
        claimToken: newToken,
        claimedAt: new Date(),
        attempts: 2,
        status: 'pending',
      },
    });
    const staleComplete = await prisma.invoiceGenerationJob.updateMany({
      where: { paymentId, claimToken: oldToken },
      data: {
        status: 'done',
        claimToken: null,
        claimedAt: null,
        lastError: null,
      },
    });
    expect(staleComplete.count).toBe(0);
    const job = await prisma.invoiceGenerationJob.findUniqueOrThrow({
      where: { paymentId },
    });
    expect(job.status).toBe('pending');
    expect(job.claimToken).toBe(newToken);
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
