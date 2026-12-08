import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { WorkStartJobsService } from './work-start-jobs.service';

const POLL_MS = 20_000;
const DRAIN_LIMIT = 10;

@Injectable()
export class WorkStartJobRunner implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkStartJobRunner.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly jobs: WorkStartJobsService) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => {
      void this.drain().catch((error: unknown) => {
        this.logger.warn(
          `Work-start job pass failed: ${
            error instanceof Error ? error.name : 'unknown'
          }`,
        );
      });
    }, POLL_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async drain(): Promise<void> {
    for (let i = 0; i < DRAIN_LIMIT; i++) {
      const ran = await this.jobs.runOnce();
      if (!ran) return;
    }
  }

  runOnce(options?: { engagementId?: string }): Promise<boolean> {
    return this.jobs.runOnce(options);
  }
}
