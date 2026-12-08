import { ConflictException, Injectable } from '@nestjs/common';
import { PAYMENT_DELETION_MESSAGE, refuseNewObligation } from '../../account-deletion/deletion-obligation';
import { PaymentProviderKind, PaymentStatus, Prisma, WorkEngagementStatus } from '@prisma/client';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import {
  deadlineFromAgreedTerms,
  scheduleCreateData,
  scheduleFromDuration,
} from '../../marketplace/engagement-schedule';
import { businessTodayIso } from '../../marketplace/work-request-terms';
import { PAYMENT_PROCESSING_STALE_MS } from '../payment-recovery.constants';
import type {
  CreatePaymentInput,
  PaymentRepository,
  PaymentWithInvoice,
} from './payment.repository';

const include = {
  invoice: { select: { id: true, invoiceNumber: true, status: true } },
} as const;

const INTERRUPTED_CODE = 'processing_interrupted';
const INTERRUPTED_MESSAGE =
  'The payment was interrupted and no charge was made. Please try again.';

@Injectable()
export class PrismaPaymentRepository implements PaymentRepository {
  constructor(private readonly prisma: PrismaService) {}

  create(input: CreatePaymentInput): Promise<PaymentWithInvoice> {
    return this.prisma.$transaction(async (tx) => {
      const engagement = await lockEngagement(tx, input.engagementId);
      if (!engagement || engagement.status !== WorkEngagementStatus.pending_payment) {
        throw new ConflictException('Payment is not accepted for this job');
      }
      await refuseNewObligation(tx, [input.payerUserId], PAYMENT_DELETION_MESSAGE);
      await lockPayments(tx, input.engagementId);
      const staleBefore = new Date(Date.now() - PAYMENT_PROCESSING_STALE_MS);
      await reclaimStaleForEngagement(tx, input.engagementId, staleBefore);
      const attempts = await lockPayments(tx, input.engagementId);
      if (attempts.some((row) => row.status === PaymentStatus.processing || row.status === PaymentStatus.succeeded)) {
        throw new ConflictException('This job has already been paid or a payment is in progress');
      }
      const created = await tx.payment.create({
        data: {
          id: input.id,
          engagementId: input.engagementId,
          payerUserId: input.payerUserId,
          payeeUserId: input.payeeUserId,
          amount: input.amount,
          currency: input.currency,
          method: input.method,
          provider: input.provider,
          idempotencyKey: input.idempotencyKey,
          mockMethodToken: input.mockMethodToken,
          status: PaymentStatus.pending,
        },
        include,
      });
      const startedAt = new Date();
      const claimed = await tx.payment.updateMany({
        where: { id: created.id, status: PaymentStatus.pending },
        data: {
          status: PaymentStatus.processing,
          processingStartedAt: startedAt,
        },
      });
      if (claimed.count !== 1) {
        throw new ConflictException('Payment could not be started');
      }
      return tx.payment.findUniqueOrThrow({ where: { id: created.id }, include });
    });
  }

  findById(id: string): Promise<PaymentWithInvoice | null> {
    return this.prisma.payment.findUnique({ where: { id }, include });
  }

  findByIdempotencyKey(key: string): Promise<PaymentWithInvoice | null> {
    return this.prisma.payment.findUnique({
      where: { idempotencyKey: key },
      include,
    });
  }

  findSucceededForEngagement(
    engagementId: string,
  ): Promise<PaymentWithInvoice | null> {
    return this.prisma.payment.findFirst({
      where: { engagementId, status: PaymentStatus.succeeded },
      include,
    });
  }

  async findLatestForEngagement(
    engagementId: string,
  ): Promise<PaymentWithInvoice | null> {
    const succeeded = await this.findSucceededForEngagement(engagementId);
    if (succeeded) return succeeded;
    return this.prisma.payment.findFirst({
      where: { engagementId },
      orderBy: { createdAt: 'desc' },
      include,
    });
  }

  async markProcessing(
    id: string,
    providerReference: string,
  ): Promise<PaymentWithInvoice> {
    const updated = await this.prisma.payment.updateMany({
      where: { id, status: PaymentStatus.processing },
      data: { providerReference },
    });
    const current = await this.prisma.payment.findUnique({ where: { id }, include });
    if (!current) throw new ConflictException('Payment not found');
    if (updated.count !== 1) {
      throw new ConflictException('This payment is no longer in progress');
    }
    return current;
  }

  async markSucceeded(input: {
    id: string;
    engagementId: string;
    providerReference: string;
    actorId: string;
  }): Promise<PaymentWithInvoice> {
    try {
      const settled = await this.prisma.$transaction(async (tx) => {
        const engagement = await lockEngagement(tx, input.engagementId);
        const attempts = await lockPayments(tx, input.engagementId);
        const current = attempts.find((row) => row.id === input.id);
        if (!current) throw new ConflictException('Payment not found');
        if (current.status === PaymentStatus.succeeded) {
          return tx.payment.findUniqueOrThrow({ where: { id: input.id }, include });
        }
        const otherSucceeded = attempts.some(
          (row) => row.id !== input.id && row.status === PaymentStatus.succeeded,
        );
        const payable = engagement?.status === WorkEngagementStatus.pending_payment;
        if (current.status !== PaymentStatus.processing || !payable || otherSucceeded) {
          await tx.payment.updateMany({
            where: { id: input.id, status: PaymentStatus.processing },
            data: {
              status: PaymentStatus.failed,
              failedAt: new Date(),
              providerReference: input.providerReference,
              failureCode: !payable ? 'engagement_not_payable' : 'duplicate_settlement',
              failureMessage: !payable
                ? 'This job is no longer awaiting payment.'
                : 'This job has already been paid.',
            },
          });
          return null;
        }
        const won = await tx.payment.updateMany({
          where: { id: input.id, status: PaymentStatus.processing },
          data: {
            status: PaymentStatus.succeeded,
            providerReference: input.providerReference,
            succeededAt: new Date(),
            failureCode: null,
            failureMessage: null,
            settlementKey: input.engagementId,
          },
        });
        if (won.count !== 1) {
          throw new ConflictException('This payment was already finished');
        }
        const started = await tx.workEngagement.updateMany({
          where: {
            id: input.engagementId,
            status: WorkEngagementStatus.pending_payment,
            deletedAt: null,
          },
          data: { status: WorkEngagementStatus.in_progress },
        });
        if (started.count !== 1) {
          throw new ConflictException('Engagement was updated by another request — refresh and try again');
        }
        const startedAt = new Date();
        await tx.engagementEvent.create({
          data: {
            engagementId: input.engagementId,
            fromStatus: WorkEngagementStatus.pending_payment,
            toStatus: WorkEngagementStatus.in_progress,
            actorId: input.actorId,
            note: 'Payment received — work started',
            createdAt: startedAt,
          },
        });
        await insertDurationSchedule(tx, input.engagementId, startedAt);
        await tx.invoiceGenerationJob.createMany({
          data: [{ paymentId: input.id }],
          skipDuplicates: true,
        });
        await tx.workStartJob.createMany({
          data: [{ engagementId: input.engagementId, paymentId: input.id }],
          skipDuplicates: true,
        });
        return tx.payment.findUniqueOrThrow({ where: { id: input.id }, include });
      });
      if (!settled) {
        throw new ConflictException('This job is no longer awaiting payment');
      }
      return settled;
    } catch (err: unknown) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException('This engagement already has a successful payment');
      }
      throw err;
    }
  }

  async markFailed(
    id: string,
    failure: {
      providerReference?: string | null;
      failureCode: string;
      failureMessage: string;
    },
  ): Promise<PaymentWithInvoice> {
    await this.prisma.payment.updateMany({
      where: { id, status: { in: [PaymentStatus.pending, PaymentStatus.processing] } },
      data: {
        status: PaymentStatus.failed,
        failedAt: new Date(),
        failureCode: failure.failureCode,
        failureMessage: failure.failureMessage,
        ...(failure.providerReference
          ? { providerReference: failure.providerReference }
          : {}),
      },
    });
    const current = await this.prisma.payment.findUnique({ where: { id }, include });
    if (!current) throw new ConflictException('Payment not found');
    return current;
  }

  async reclaimStale(
    id: string,
    staleBefore: Date,
  ): Promise<PaymentWithInvoice | null> {
    const updated = await this.prisma.payment.updateMany({
      where: {
        id,
        status: PaymentStatus.processing,
        provider: PaymentProviderKind.mock,
        processingStartedAt: { not: null, lt: staleBefore },
      },
      data: {
        status: PaymentStatus.failed,
        failedAt: new Date(),
        failureCode: INTERRUPTED_CODE,
        failureMessage: INTERRUPTED_MESSAGE,
      },
    });
    if (updated.count !== 1) return null;
    return this.prisma.payment.findUnique({ where: { id }, include });
  }

  async sweepStale(staleBefore: Date, limit: number): Promise<number> {
    const safeLimit = Math.max(1, Math.min(limit, 50));
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      WITH candidates AS (
        SELECT id
        FROM payments
        WHERE status = 'processing'::"PaymentStatus"
          AND provider = 'mock'::"PaymentProviderKind"
          AND processing_started_at IS NOT NULL
          AND processing_started_at < ${staleBefore}
        ORDER BY processing_started_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${safeLimit}
      )
      UPDATE payments AS p
      SET status = 'failed'::"PaymentStatus",
          failed_at = NOW(),
          failure_code = ${INTERRUPTED_CODE},
          failure_message = ${INTERRUPTED_MESSAGE},
          updated_at = NOW()
      FROM candidates
      WHERE p.id = candidates.id
        AND p.status = 'processing'::"PaymentStatus"
        AND p.provider = 'mock'::"PaymentProviderKind"
        AND p.processing_started_at IS NOT NULL
        AND p.processing_started_at < ${staleBefore}
      RETURNING p.id::text AS id
    `;
    return rows.length;
  }
}

async function reclaimStaleForEngagement(
  tx: Prisma.TransactionClient,
  engagementId: string,
  staleBefore: Date,
): Promise<void> {
  await tx.payment.updateMany({
    where: {
      engagementId,
      status: PaymentStatus.processing,
      provider: PaymentProviderKind.mock,
      processingStartedAt: { not: null, lt: staleBefore },
    },
    data: {
      status: PaymentStatus.failed,
      failedAt: new Date(),
      failureCode: INTERRUPTED_CODE,
      failureMessage: INTERRUPTED_MESSAGE,
    },
  });
}

async function lockEngagement(
  tx: Prisma.TransactionClient,
  engagementId: string,
): Promise<{ status: string } | null> {
  const rows = await tx.$queryRaw<Array<{ status: string }>>`
    SELECT status::text AS status
    FROM work_engagements
    WHERE id = ${engagementId}::uuid
      AND deleted_at IS NULL
    FOR UPDATE
  `;
  return rows[0] ?? null;
}

async function lockPayments(
  tx: Prisma.TransactionClient,
  engagementId: string,
): Promise<Array<{ id: string; status: string }>> {
  return tx.$queryRaw`
    SELECT id::text AS id, status::text AS status
    FROM payments
    WHERE engagement_id = ${engagementId}::uuid
    FOR UPDATE
  `;
}

async function insertDurationSchedule(
  tx: Prisma.TransactionClient,
  engagementId: string,
  startedAt: Date,
): Promise<void> {
  const existing = await tx.engagementSchedule.findUnique({
    where: { engagementId },
    select: { engagementId: true },
  });
  if (existing) return;
  const request = await tx.workRequest.findFirst({
    where: { workEngagementId: engagementId },
    select: { agreedTermsJson: true },
  });
  const deadline = deadlineFromAgreedTerms(request?.agreedTermsJson);
  if (!deadline || deadline.type !== 'duration') return;
  const draft = scheduleFromDuration(deadline, businessTodayIso(startedAt));
  if (!draft) return;
  await tx.engagementSchedule.create({
    data: { engagementId, ...scheduleCreateData(draft) },
  });
}
