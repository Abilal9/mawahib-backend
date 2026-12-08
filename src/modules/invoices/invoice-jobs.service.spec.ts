import { ConflictException, NotFoundException } from '@nestjs/common';
import {
  INVOICE_GENERATION_IN_PROGRESS,
  INVOICE_PAYMENT_NOT_SUCCEEDED,
  INVOICE_SNAPSHOT_UNAVAILABLE,
  InvoicesService,
} from './invoices.service';
import { InvoiceJobsService } from './invoice-jobs.service';
import { MAX_INVOICE_JOB_ATTEMPTS } from './invoice-job.constants';

describe('InvoiceJobsService', () => {
  const prisma = {
    invoiceGenerationJob: {
      createMany: jest.fn(),
      updateMany: jest.fn(),
    },
    $queryRaw: jest.fn(),
  };
  const invoices = {
    generateForPayment: jest.fn(),
  };

  let service: InvoiceJobsService;

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.invoiceGenerationJob.createMany.mockResolvedValue({ count: 1 });
    prisma.invoiceGenerationJob.updateMany.mockResolvedValue({ count: 1 });
    service = new InvoiceJobsService(prisma as never, invoices as unknown as InvoicesService);
  });

  function claim(attempts = 1) {
    prisma.$queryRaw.mockResolvedValue([
      { payment_id: 'pay-1', attempts },
    ]);
  }

  it('marks the job done when generation returns an invoice', async () => {
    claim(1);
    invoices.generateForPayment.mockResolvedValue({ id: 'inv-1' });

    await expect(service.runOnce({ paymentId: 'pay-1' })).resolves.toBe(true);
    expect(prisma.invoiceGenerationJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ paymentId: 'pay-1' }),
        data: expect.objectContaining({ status: 'done', claimToken: null }),
      }),
    );
  });

  it('defers when generation reports in progress', async () => {
    claim(2);
    invoices.generateForPayment.mockRejectedValue(
      new ConflictException({
        statusCode: 409,
        code: INVOICE_GENERATION_IN_PROGRESS,
        message: 'busy',
      }),
    );

    await service.runOnce({ paymentId: 'pay-1' });
    expect(prisma.invoiceGenerationJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'pending',
          lastError: INVOICE_GENERATION_IN_PROGRESS,
        }),
      }),
    );
  });

  it('parks non-retryable snapshot and payment errors', async () => {
    claim(1);
    invoices.generateForPayment.mockRejectedValue(
      new ConflictException({
        statusCode: 409,
        code: INVOICE_SNAPSHOT_UNAVAILABLE,
        message: 'no snapshot',
      }),
    );
    await service.runOnce({ paymentId: 'pay-1' });
    expect(prisma.invoiceGenerationJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'parked',
          lastError: INVOICE_SNAPSHOT_UNAVAILABLE,
        }),
      }),
    );

    jest.resetAllMocks();
    prisma.invoiceGenerationJob.updateMany.mockResolvedValue({ count: 1 });
    claim(1);
    invoices.generateForPayment.mockRejectedValue(
      new ConflictException({
        statusCode: 409,
        code: INVOICE_PAYMENT_NOT_SUCCEEDED,
        message: 'not paid',
      }),
    );
    await service.runOnce({ paymentId: 'pay-1' });
    expect(prisma.invoiceGenerationJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'parked',
          lastError: INVOICE_PAYMENT_NOT_SUCCEEDED,
        }),
      }),
    );
  });

  it('parks after max attempts and on not found', async () => {
    claim(MAX_INVOICE_JOB_ATTEMPTS);
    invoices.generateForPayment.mockRejectedValue(new Error('storage down'));
    await service.runOnce({ paymentId: 'pay-1' });
    expect(prisma.invoiceGenerationJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'parked' }),
      }),
    );

    jest.resetAllMocks();
    prisma.invoiceGenerationJob.updateMany.mockResolvedValue({ count: 1 });
    claim(1);
    invoices.generateForPayment.mockRejectedValue(new NotFoundException('Payment not found'));
    await service.runOnce({ paymentId: 'pay-1' });
    expect(prisma.invoiceGenerationJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'parked', lastError: 'not_found' }),
      }),
    );
  });

  it('ensureAndKick inserts, re-arms parked jobs, and kicks', async () => {
    const kick = jest.spyOn(service, 'kick').mockImplementation(() => undefined);
    await service.ensureAndKick('pay-1');
    expect(prisma.invoiceGenerationJob.createMany).toHaveBeenCalledWith({
      data: [{ paymentId: 'pay-1' }],
      skipDuplicates: true,
    });
    expect(prisma.invoiceGenerationJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { paymentId: 'pay-1', status: 'parked' },
        data: expect.objectContaining({ status: 'pending' }),
      }),
    );
    expect(kick).toHaveBeenCalledWith('pay-1');
  });
});
