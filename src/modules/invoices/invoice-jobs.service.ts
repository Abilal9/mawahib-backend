import { HttpException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import {
  INVOICE_JOB_IN_PROGRESS_DELAY_MS,
  JOB_CLAIM_STALE_MS,
  MAX_INVOICE_JOB_ATTEMPTS,
} from './invoice-job.constants';
import {
  INVOICE_GENERATION_IN_PROGRESS,
  INVOICE_PAYMENT_NOT_SUCCEEDED,
  INVOICE_SNAPSHOT_UNAVAILABLE,
  InvoicesService,
} from './invoices.service';

type ClaimedJob = { paymentId: string; attempts: number; claimToken: string };

@Injectable()
export class InvoiceJobsService {
  private readonly logger = new Logger(InvoiceJobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly invoices: InvoicesService,
  ) {}

  /** Non-blocking first attempt after payment success. Durability is the job row. */
  kick(paymentId: string): void {
    try {
      void this.runOnce({ paymentId }).catch((err: unknown) => {
        this.logger.error(
          `Invoice job kick for ${paymentId} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    } catch (err: unknown) {
      this.logger.error(
        `Invoice job kick for ${paymentId} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Ensures a job exists for a succeeded payment (replay heal). Re-arms a
   * parked job for one more attempt without resetting the attempt counter.
   */
  async ensureAndKick(paymentId: string): Promise<void> {
    await this.prisma.invoiceGenerationJob.createMany({
      data: [{ paymentId }],
      skipDuplicates: true,
    });
    await this.prisma.invoiceGenerationJob.updateMany({
      where: { paymentId, status: 'parked' },
      data: {
        status: 'pending',
        nextAttemptAt: new Date(),
        claimToken: null,
        claimedAt: null,
        lastError: null,
      },
    });
    this.kick(paymentId);
  }

  async runOnce(options: { paymentId?: string } = {}): Promise<boolean> {
    const claimed = await this.claimNext(options.paymentId);
    if (!claimed) return false;
    try {
      const invoice = await this.invoices.generateForPayment(claimed.paymentId);
      if (invoice) {
        await this.complete(claimed, 'done');
      }
      return true;
    } catch (err: unknown) {
      await this.mapFailure(claimed, err);
      return true;
    }
  }

  private async claimNext(paymentId?: string): Promise<ClaimedJob | null> {
    const now = new Date();
    const stale = new Date(now.getTime() - JOB_CLAIM_STALE_MS);
    const token = randomUUID();
    const rows = paymentId
      ? await this.prisma.$queryRaw<Array<{ payment_id: string; attempts: number }>>`
          UPDATE invoice_generation_jobs AS j
          SET claim_token = ${token}::uuid,
              claimed_at = ${now},
              attempts = j.attempts + 1,
              updated_at = ${now}
          WHERE j.payment_id = (
            SELECT payment_id FROM invoice_generation_jobs
            WHERE status = 'pending'
              AND next_attempt_at <= ${now}
              AND (claim_token IS NULL OR claimed_at < ${stale})
              AND payment_id = ${paymentId}::uuid
            ORDER BY next_attempt_at ASC
            FOR UPDATE SKIP LOCKED
            LIMIT 1
          )
          RETURNING j.payment_id::text AS payment_id, j.attempts
        `
      : await this.prisma.$queryRaw<Array<{ payment_id: string; attempts: number }>>`
          UPDATE invoice_generation_jobs AS j
          SET claim_token = ${token}::uuid,
              claimed_at = ${now},
              attempts = j.attempts + 1,
              updated_at = ${now}
          WHERE j.payment_id = (
            SELECT payment_id FROM invoice_generation_jobs
            WHERE status = 'pending'
              AND next_attempt_at <= ${now}
              AND (claim_token IS NULL OR claimed_at < ${stale})
            ORDER BY next_attempt_at ASC
            FOR UPDATE SKIP LOCKED
            LIMIT 1
          )
          RETURNING j.payment_id::text AS payment_id, j.attempts
        `;
    const row = rows[0];
    if (!row) return null;
    return {
      paymentId: row.payment_id,
      attempts: row.attempts,
      claimToken: token,
    };
  }

  private async mapFailure(claimed: ClaimedJob, err: unknown): Promise<void> {
    const code = conflictCode(err);
    if (code === INVOICE_GENERATION_IN_PROGRESS) {
      await this.defer(
        claimed,
        new Date(Date.now() + INVOICE_JOB_IN_PROGRESS_DELAY_MS),
        code,
      );
      return;
    }
    if (
      code === INVOICE_SNAPSHOT_UNAVAILABLE ||
      code === INVOICE_PAYMENT_NOT_SUCCEEDED ||
      isNotFound(err)
    ) {
      await this.complete(claimed, 'parked', code ?? 'not_found');
      return;
    }
    const message = sanitizeError(err);
    if (claimed.attempts >= MAX_INVOICE_JOB_ATTEMPTS) {
      await this.complete(claimed, 'parked', message);
      return;
    }
    const delayMs = Math.min(
      6 * 60 * 60 * 1000,
      30_000 * 2 ** Math.max(0, claimed.attempts - 1),
    );
    await this.defer(claimed, new Date(Date.now() + delayMs), message);
  }

  private async complete(
    claimed: ClaimedJob,
    status: 'done' | 'parked',
    lastError?: string | null,
  ): Promise<void> {
    await this.prisma.invoiceGenerationJob.updateMany({
      where: { paymentId: claimed.paymentId, claimToken: claimed.claimToken },
      data: {
        status,
        claimToken: null,
        claimedAt: null,
        lastError: lastError ?? null,
        updatedAt: new Date(),
      },
    });
  }

  private async defer(
    claimed: ClaimedJob,
    nextAttemptAt: Date,
    lastError: string,
  ): Promise<void> {
    await this.prisma.invoiceGenerationJob.updateMany({
      where: { paymentId: claimed.paymentId, claimToken: claimed.claimToken },
      data: {
        status: 'pending',
        claimToken: null,
        claimedAt: null,
        nextAttemptAt,
        lastError,
        updatedAt: new Date(),
      },
    });
  }
}

function conflictCode(err: unknown): string | null {
  if (!(err instanceof HttpException) || err.getStatus() !== 409) return null;
  const body = err.getResponse();
  if (typeof body === 'object' && body !== null && 'code' in body) {
    const code = (body as { code?: unknown }).code;
    return typeof code === 'string' ? code : null;
  }
  return null;
}

function isNotFound(err: unknown): boolean {
  return err instanceof HttpException && err.getStatus() === 404;
}

function sanitizeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, 500);
}
