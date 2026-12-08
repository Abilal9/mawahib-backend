import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PAYMENT_PROCESSING_STALE_MS } from './payment-recovery.constants';
import {
  PAYMENT_REPOSITORY,
  type PaymentRepository,
} from './repositories/payment.repository';

const POLL_MS = 20_000;
const SWEEP_LIMIT = 50;

@Injectable()
export class PaymentProcessingSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentProcessingSweeper.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(PAYMENT_REPOSITORY)
    private readonly payments: PaymentRepository,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => {
      void this.runOnce().catch((error: unknown) => {
        this.logger.warn(
          `Payment processing sweep failed: ${
            error instanceof Error ? error.name : 'unknown'
          }`,
        );
      });
    }, POLL_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce(): Promise<number> {
    const staleBefore = new Date(Date.now() - PAYMENT_PROCESSING_STALE_MS);
    const count = await this.payments.sweepStale(staleBefore, SWEEP_LIMIT);
    if (count > 0) {
      this.logger.log(`Reclaimed ${count} interrupted mock payment attempt(s)`);
    }
    return count;
  }
}
