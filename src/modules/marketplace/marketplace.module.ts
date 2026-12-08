import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { MessagingModule } from '../messaging/messaging.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ReviewsModule } from '../reviews/reviews.module';
import { TaxonomyModule } from '../taxonomy/taxonomy.module';
import { UsersModule } from '../users/users.module';
import {
  ApplicationsController,
  EngagementsController,
  JobListingsController,
  MyMarketplaceController,
  UserReviewsController,
  WorkRequestsController,
} from './marketplace.controller';
import { MarketplaceService } from './marketplace.service';
import { MARKETPLACE_REPOSITORY } from './repositories/marketplace.repository';
import { PrismaMarketplaceRepository } from './repositories/prisma-marketplace.repository';
import { WorkStartJobRunner } from './work-start-job.runner';
import { WorkStartJobsService } from './work-start-jobs.service';

@Module({
  imports: [
    UsersModule,
    MediaModule,
    MessagingModule,
    NotificationsModule,
    TaxonomyModule,
    ReviewsModule,
  ],
  controllers: [
    JobListingsController,
    ApplicationsController,
    EngagementsController,
    WorkRequestsController,
    MyMarketplaceController,
    UserReviewsController,
  ],
  providers: [
    MarketplaceService,
    WorkStartJobsService,
    WorkStartJobRunner,
    {
      provide: MARKETPLACE_REPOSITORY,
      useClass: PrismaMarketplaceRepository,
    },
  ],
  exports: [MarketplaceService, WorkStartJobsService],
})
export class MarketplaceModule {}
