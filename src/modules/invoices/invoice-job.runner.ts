import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InvoiceJobsService } from './invoice-jobs.service';

const POLL_MS = 20_000;

@Injectable()
export class InvoiceJobRunner implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InvoiceJobRunner.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly jobs: InvoiceJobsService) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => {
      void this.runOnce().catch((error: unknown) => {
        this.logger.warn(
          `Invoice job pass failed: ${
            error instanceof Error ? error.name : 'unknown'
          }`,
        );
      });
    }, POLL_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  runOnce(options?: { paymentId?: string }): Promise<boolean> {
    return this.jobs.runOnce(options);
  }
}
