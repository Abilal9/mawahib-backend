import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  NotificationType,
  PaymentStatus,
  WorkEngagementStatus,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { MessagingService } from '../messaging/messaging.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  USER_REPOSITORY,
  type UserRepository,
} from '../users/repositories/user.repository';
import {
  JOB_CLAIM_STALE_MS,
  MAX_WORK_START_JOB_ATTEMPTS,
} from './work-start-job.constants';

type ClaimedJob = {
  engagementId: string;
  paymentId: string;
  attempts: number;
  claimToken: string;
};

type WorkStartClass = 'closed' | 'full' | 'late';

@Injectable()
export class WorkStartJobsService {
  private readonly logger = new Logger(WorkStartJobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly messaging: MessagingService,
    private readonly notifications: NotificationsService,
    @Inject(USER_REPOSITORY)
    private readonly users: UserRepository,
  ) {}

  /**
   * Awaited first attempt after payment success. Never throws — durability is
   * the job row and the runner.
   */
  async runInline(engagementId: string): Promise<void> {
    try {
      await this.runOnce({ engagementId });
    } catch (err: unknown) {
      this.logger.error(
        `Work-start inline for ${engagementId} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Re-arms a parked job for another attempt without inserting a new row.
   * Used by payment replay only.
   */
  rearmAndKick(engagementId: string): void {
    void this.rearm(engagementId)
      .then(() => this.runOnce({ engagementId }))
      .catch((err: unknown) => {
        this.logger.error(
          `Work-start rearm for ${engagementId} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
  }

  async runOnce(options: { engagementId?: string } = {}): Promise<boolean> {
    const claimed = await this.claimNext(options.engagementId);
    if (!claimed) return false;
    try {
      await this.execute(claimed);
      return true;
    } catch (err: unknown) {
      await this.mapFailure(claimed, err);
      return true;
    }
  }

  private async rearm(engagementId: string): Promise<void> {
    await this.prisma.workStartJob.updateMany({
      where: { engagementId, status: 'parked' },
      data: {
        status: 'pending',
        nextAttemptAt: new Date(),
        claimToken: null,
        claimedAt: null,
        lastError: null,
      },
    });
  }

  private async claimNext(engagementId?: string): Promise<ClaimedJob | null> {
    const now = new Date();
    const stale = new Date(now.getTime() - JOB_CLAIM_STALE_MS);
    const token = randomUUID();
    const rows = engagementId
      ? await this.prisma.$queryRaw<
          Array<{ engagement_id: string; payment_id: string; attempts: number }>
        >`
          UPDATE work_start_jobs AS j
          SET claim_token = ${token}::uuid,
              claimed_at = ${now},
              attempts = j.attempts + 1,
              updated_at = ${now}
          WHERE j.engagement_id = (
            SELECT engagement_id FROM work_start_jobs
            WHERE status = 'pending'
              AND next_attempt_at <= ${now}
              AND (claim_token IS NULL OR claimed_at < ${stale})
              AND engagement_id = ${engagementId}::uuid
            ORDER BY next_attempt_at ASC
            FOR UPDATE SKIP LOCKED
            LIMIT 1
          )
          RETURNING j.engagement_id::text AS engagement_id,
                    j.payment_id::text AS payment_id,
                    j.attempts
        `
      : await this.prisma.$queryRaw<
          Array<{ engagement_id: string; payment_id: string; attempts: number }>
        >`
          UPDATE work_start_jobs AS j
          SET claim_token = ${token}::uuid,
              claimed_at = ${now},
              attempts = j.attempts + 1,
              updated_at = ${now}
          WHERE j.engagement_id = (
            SELECT engagement_id FROM work_start_jobs
            WHERE status = 'pending'
              AND next_attempt_at <= ${now}
              AND (claim_token IS NULL OR claimed_at < ${stale})
            ORDER BY next_attempt_at ASC
            FOR UPDATE SKIP LOCKED
            LIMIT 1
          )
          RETURNING j.engagement_id::text AS engagement_id,
                    j.payment_id::text AS payment_id,
                    j.attempts
        `;
    const row = rows[0];
    if (!row) return null;
    return {
      engagementId: row.engagement_id,
      paymentId: row.payment_id,
      attempts: row.attempts,
      claimToken: token,
    };
  }

  private async execute(claimed: ClaimedJob): Promise<void> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: claimed.paymentId },
    });
    const engagement = await this.prisma.workEngagement.findUnique({
      where: { id: claimed.engagementId },
      include: {
        events: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 },
      },
    });

    if (
      !payment ||
      payment.status !== PaymentStatus.succeeded ||
      payment.engagementId !== claimed.engagementId ||
      (engagement != null &&
        (payment.payerUserId !== engagement.clientId ||
          payment.payeeUserId !== engagement.providerId))
    ) {
      this.logger.warn(
        `Work-start job parked for engagement ${claimed.engagementId}: payment_mismatch`,
      );
      await this.finish(claimed, 'parked', null, 'payment_mismatch');
      return;
    }

    let classification = this.classify(engagement);
    if (classification === 'closed') {
      await this.finish(claimed, 'skipped', 'closed');
      return;
    }

    const conversation = await this.messaging.ensureWorkStartRecord(
      claimed.engagementId,
      engagement!.clientId,
      engagement!.providerId,
    );
    if (!participantsMatchEngagement(conversation, engagement!)) {
      this.logger.warn(
        `Work-start job parked for engagement ${claimed.engagementId}: participant_mismatch`,
      );
      await this.finish(claimed, 'parked', null, 'participant_mismatch');
      return;
    }

    if (classification === 'full') {
      classification = this.classify(
        await this.prisma.workEngagement.findUnique({
          where: { id: claimed.engagementId },
          include: {
            events: {
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
              take: 1,
            },
          },
        }),
      );
    }

    if (classification === 'closed') {
      await this.finish(claimed, 'skipped', 'closed');
      return;
    }

    if (classification === 'late') {
      await this.finish(claimed, 'done', 'late');
      return;
    }

    await this.messaging.notifyWorkChatStarted(
      conversation,
      claimed.engagementId,
    );
    await this.notifyPaymentWorkStarted(
      engagement!,
      payment.payerUserId,
    );
    await this.finish(claimed, 'done', 'full');
  }

  private classify(
    engagement: {
      deletedAt: Date | null;
      staffClosedAt: Date | null;
      status: WorkEngagementStatus;
      events: Array<{
        fromStatus: WorkEngagementStatus | null;
        toStatus: WorkEngagementStatus;
      }>;
    } | null,
  ): WorkStartClass {
    if (!engagement || engagement.deletedAt || engagement.staffClosedAt) {
      return 'closed';
    }
    const open = new Set<WorkEngagementStatus>([
      WorkEngagementStatus.in_progress,
      WorkEngagementStatus.delivered,
      WorkEngagementStatus.disputed,
    ]);
    if (!open.has(engagement.status)) return 'closed';

    const latest = engagement.events[0];
    const paymentStart =
      latest != null &&
      latest.fromStatus === WorkEngagementStatus.pending_payment &&
      latest.toStatus === WorkEngagementStatus.in_progress;
    if (
      engagement.status === WorkEngagementStatus.in_progress &&
      paymentStart
    ) {
      return 'full';
    }
    return 'late';
  }

  private async notifyPaymentWorkStarted(
    engagement: {
      id: string;
      providerId: string;
      title: string;
    },
    payerUserId: string,
  ): Promise<void> {
    const dedupeKey = `payment_work_started:${engagement.id}`;
    const existing = await this.prisma.notification.findFirst({
      where: {
        recipientId: engagement.providerId,
        type: NotificationType.engagement_status,
        OR: [
          { dedupeKey },
          {
            AND: [
              { body: 'started the job' },
              {
                payload: {
                  path: ['params', 'engagementId'],
                  equals: engagement.id,
                },
              },
              {
                payload: {
                  path: ['params', 'status'],
                  equals: WorkEngagementStatus.in_progress,
                },
              },
            ],
          },
        ],
      },
      select: { id: true },
    });
    if (existing) return;

    const payer = await this.users.findById(payerUserId);
    await this.notifications.createNotification({
      recipientId: engagement.providerId,
      actorId: payerUserId,
      type: NotificationType.engagement_status,
      title: payer?.displayName?.trim() || 'Work update',
      body: 'started the job',
      payload: {
        screen: 'engagement',
        params: {
          engagementId: engagement.id,
          status: WorkEngagementStatus.in_progress,
          jobTitle: engagement.title,
        },
      },
      dedupeKey,
    });
  }

  private async mapFailure(claimed: ClaimedJob, err: unknown): Promise<void> {
    const message = sanitizeError(err);
    if (claimed.attempts >= MAX_WORK_START_JOB_ATTEMPTS) {
      this.logger.warn(
        `Work-start job parked for engagement ${claimed.engagementId} after ${claimed.attempts} attempts`,
      );
      await this.finish(claimed, 'parked', null, message);
      return;
    }
    const delayMs = Math.min(
      6 * 60 * 60 * 1000,
      30_000 * 2 ** Math.max(0, claimed.attempts - 1),
    );
    await this.defer(claimed, new Date(Date.now() + delayMs), message);
  }

  private async finish(
    claimed: ClaimedJob,
    status: 'done' | 'skipped' | 'parked',
    outcome: 'full' | 'late' | 'closed' | null,
    lastError?: string | null,
  ): Promise<void> {
    await this.prisma.workStartJob.updateMany({
      where: {
        engagementId: claimed.engagementId,
        claimToken: claimed.claimToken,
      },
      data: {
        status,
        outcome,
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
    await this.prisma.workStartJob.updateMany({
      where: {
        engagementId: claimed.engagementId,
        claimToken: claimed.claimToken,
      },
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

function participantsMatchEngagement(
  conversation: { participants: Array<{ userId: string }> },
  engagement: { clientId: string; providerId: string },
): boolean {
  const ids = new Set(conversation.participants.map((p) => p.userId));
  return (
    ids.size === 2 &&
    ids.has(engagement.clientId) &&
    ids.has(engagement.providerId)
  );
}

function sanitizeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, 500);
}
