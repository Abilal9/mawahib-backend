import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Res, StreamableFile } from '@nestjs/common';
import { Readable } from 'stream';
import type { Response } from 'express';
import { CurrentStaff } from '../../common/decorators/current-staff.decorator';
import { StaffOnly } from '../../common/decorators/staff-only.decorator';
import { applyNoStore } from '../stories/stories.controller';
import { StoryStaffService } from '../stories/story-staff.service';
import { ContentModerationService, requireStaffActor } from './content-moderation.service';
import type { StaffIdentity } from './staff-jwt.strategy';

@Controller('admin')
export class ContentModerationController {
  constructor(
    private readonly moderation: ContentModerationService,
    private readonly stories: StoryStaffService,
  ) {}

  @Post('posts/:id/moderation')
  @StaffOnly()
  changePost(
    @CurrentStaff() actor: StaffIdentity | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.moderation.changePost(requireStaffActor(actor), id, body ?? {});
  }

  @Post('post-comments/:id/moderation')
  @StaffOnly()
  changeComment(
    @CurrentStaff() actor: StaffIdentity | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.moderation.changeComment(requireStaffActor(actor), id, body ?? {});
  }

  @Post('job-listings/:id/moderation')
  @StaffOnly()
  changeJob(
    @CurrentStaff() actor: StaffIdentity | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.moderation.changeJob(requireStaffActor(actor), id, body ?? {});
  }

  @Post('service-offerings/:id/moderation')
  @StaffOnly()
  changeService(
    @CurrentStaff() actor: StaffIdentity | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.moderation.changeService(requireStaffActor(actor), id, body ?? {});
  }

  @Post('engagement-reviews/:id/moderation')
  @StaffOnly()
  changeReview(
    @CurrentStaff() actor: StaffIdentity | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.moderation.changeReview(requireStaffActor(actor), id, body ?? {});
  }

  @Post('stories/:id/moderation')
  @StaffOnly()
  changeStory(
    @CurrentStaff() actor: StaffIdentity | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.stories.change(requireStaffActor(actor), id, body ?? {});
  }

  @Get('stories/:id/evidence')
  @StaffOnly()
  async evidence(
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const file = await this.stories.readEvidence(id);
    applyNoStore(response);
    response.setHeader('Content-Type', file.mimeType);
    response.setHeader('Content-Length', String(file.buffer.length));
    return new StreamableFile(Readable.from(file.buffer));
  }

  @Get('content-actions')
  @StaffOnly()
  list(@Query() query: Record<string, unknown>) {
    if (query.storyId) return this.stories.listAudit(query);
    return this.moderation.list(query);
  }
}
