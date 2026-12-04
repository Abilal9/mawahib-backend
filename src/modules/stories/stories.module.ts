import { Module } from '@nestjs/common';
import { StoriesController } from './stories.controller';
import { StoriesService } from './stories.service';
import { StoryCleanupRunner } from './story-cleanup.runner';
import { StoryStaffService } from './story-staff.service';

@Module({
  controllers: [StoriesController],
  providers: [StoriesService, StoryStaffService, StoryCleanupRunner],
  exports: [StoriesService, StoryStaffService, StoryCleanupRunner],
})
export class StoriesModule {}
