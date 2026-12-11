import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import type { JwtPayload } from '../auth/strategies/jwt.strategy';
import { CalendarQueryDto } from './dto/calendar.dto';
import type {
  CalendarResponseDto,
  EngagementScheduleResponseDto,
} from './dto/calendar.dto';
import {
  CreateApplicationDto,
  CreateDirectWorkRequestDto,
  CreateEngagementReviewDto,
  CreateJobListingDto,
  CreateServiceWorkRequestDto,
  CreateWorkRequestAttachmentDto,
  EngagementTransitionDto,
  ListJobListingsQueryDto,
  ListWorkRequestsQueryDto,
  ListingTransitionDto,
  PatchApplicationDto,
  RequestWorkChangesDto,
  UpdateJobListingDto,
  WorkRequestActionDto,
  WorkRequestCommentDto,
} from './dto/marketplace.dto';
import {
  AcceptApplicationResponseDto,
  AcceptWorkRequestResponseDto,
  ApplyToListingResponseDto,
  CreateEngagementReviewResponseDto,
  EngagementEventResponseDto,
  JobApplicationResponseDto,
  JobListingResponseDto,
  JobListingsPageDto,
  UserReviewsPageDto,
  WorkEngagementResponseDto,
  WorkRequestAttachmentResponseDto,
  WorkRequestAttachmentUrlResponseDto,
  WorkRequestResponseDto,
  WorkRequestUnreadSummaryDto,
} from './dto/marketplace-response.dto';
import { ListReceivedReviewsQueryDto } from '../reviews/dto/list-reviews.dto';
import {
  MarketplaceService,
  type WorkRequestCreation,
} from './marketplace.service';

@Controller('job-listings')
@UseGuards(JwtAuthGuard)
export class JobListingsController {
  constructor(private readonly marketplace: MarketplaceService) {}

  @Post()
  create(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateJobListingDto,
  ): Promise<JobListingResponseDto> {
    return this.marketplace.createListing(user.sub, dto);
  }

  @Get()
  list(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListJobListingsQueryDto,
  ): Promise<JobListingsPageDto> {
    return this.marketplace.listListings(user.sub, query);
  }

  @Get(':id')
  getOne(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<JobListingResponseDto> {
    return this.marketplace.getListing(user.sub, id);
  }

  @Post(':id/saves')
  @HttpCode(200)
  save(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ isSaved: true }> {
    return this.marketplace.saveJob(user.sub, id);
  }

  @Delete(':id/saves')
  @HttpCode(200)
  unsave(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ isSaved: false }> {
    return this.marketplace.unsaveJob(user.sub, id);
  }

  @Patch(':id')
  update(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: UpdateJobListingDto,
  ): Promise<JobListingResponseDto> {
    return this.marketplace.updateListing(user.sub, id, dto);
  }

  @Post(':id/transitions')
  transition(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: ListingTransitionDto,
  ): Promise<JobListingResponseDto> {
    return this.marketplace.transitionListing(user.sub, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<void> {
    await this.marketplace.softDeleteListing(user.sub, id);
  }

  @Post(':id/applications')
  apply(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: CreateApplicationDto,
  ): Promise<ApplyToListingResponseDto> {
    return this.marketplace.apply(user.sub, id, dto);
  }

  @Get(':id/applications')
  listApplications(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<JobApplicationResponseDto[]> {
    return this.marketplace.listApplicationsForListing(user.sub, id);
  }
}

@Controller('applications')
@UseGuards(JwtAuthGuard)
export class ApplicationsController {
  constructor(private readonly marketplace: MarketplaceService) {}

  @Patch(':id')
  patch(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: PatchApplicationDto,
  ): Promise<JobApplicationResponseDto | AcceptApplicationResponseDto> {
    return this.marketplace.patchApplication(user.sub, id, dto);
  }
}

@Controller('engagements')
@UseGuards(JwtAuthGuard)
export class EngagementsController {
  constructor(private readonly marketplace: MarketplaceService) {}

  @Get(':id')
  getOne(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<WorkEngagementResponseDto> {
    return this.marketplace.getEngagement(user.sub, id);
  }

  @Get(':id/schedule')
  schedule(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<EngagementScheduleResponseDto> {
    return this.marketplace.getEngagementSchedule(user.sub, id);
  }

  @Post(':id/transitions')
  transition(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: EngagementTransitionDto,
  ): Promise<WorkEngagementResponseDto> {
    return this.marketplace.transitionEngagement(user.sub, id, dto);
  }

  @Post(':id/reviews')
  createReview(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateEngagementReviewDto,
  ): Promise<CreateEngagementReviewResponseDto> {
    return this.marketplace.createEngagementReview(user.sub, id, dto);
  }

  /**
   * DEV-ONLY, deprecated — see docs/DEV_START_WORK.md. Use POST /payments
   * (MockPaymentProvider) for the normal pending_payment → in_progress path.
   */
  @Post(':id/dev-start-work')
  devStartWork(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WorkEngagementResponseDto> {
    return this.marketplace.devStartWork(user.sub, id);
  }

  @Get(':id/events')
  events(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<EngagementEventResponseDto[]> {
    return this.marketplace.listEngagementEvents(user.sub, id);
  }
}

/** A key replay answers 200 with the original request instead of 201. */
function creationResponse(
  response: Response,
  result: WorkRequestCreation,
): WorkRequestResponseDto {
  if (result.replayed) {
    response.status(200);
    response.setHeader('Idempotency-Replayed', 'true');
  }
  return result.workRequest;
}

@Controller('work-requests')
@UseGuards(JwtAuthGuard)
export class WorkRequestsController {
  constructor(private readonly marketplace: MarketplaceService) {}

  @Post('service')
  async createServiceRequest(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateServiceWorkRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<WorkRequestResponseDto> {
    return creationResponse(
      response,
      await this.marketplace.createServiceWorkRequest(user.sub, dto),
    );
  }

  @Post('direct')
  async createDirectRequest(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateDirectWorkRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<WorkRequestResponseDto> {
    return creationResponse(
      response,
      await this.marketplace.createDirectWorkRequest(user.sub, dto),
    );
  }

  @Get(':id')
  getOne(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<WorkRequestResponseDto> {
    return this.marketplace.getWorkRequest(user.sub, id);
  }

  @Post(':id/view')
  markViewed(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<WorkRequestResponseDto> {
    return this.marketplace.markWorkRequestViewed(user.sub, id);
  }

  @Post(':id/attachments')
  addAttachment(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateWorkRequestAttachmentDto,
  ): Promise<WorkRequestAttachmentResponseDto> {
    return this.marketplace.addWorkRequestAttachment(user.sub, id, dto);
  }

  @Get(':id/attachments')
  listAttachments(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WorkRequestAttachmentResponseDto[]> {
    return this.marketplace.listWorkRequestAttachments(user.sub, id);
  }

  @Delete(':id/attachments/:attachmentId')
  @HttpCode(204)
  removeAttachment(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('attachmentId', ParseUUIDPipe) attachmentId: string,
  ): Promise<void> {
    return this.marketplace.removeWorkRequestAttachment(
      user.sub,
      id,
      attachmentId,
    );
  }

  @Get(':id/attachments/:attachmentId/url')
  attachmentUrl(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('attachmentId', ParseUUIDPipe) attachmentId: string,
  ): Promise<WorkRequestAttachmentUrlResponseDto> {
    return this.marketplace.getWorkRequestAttachmentUrl(
      user.sub,
      id,
      attachmentId,
    );
  }

  /**
   * Accept: service/direct → recipient; job_posting → the selected applicant
   * (sender) only.
   */
  @Post(':id/accept')
  accept(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: WorkRequestActionDto,
  ): Promise<AcceptWorkRequestResponseDto> {
    return this.marketplace.acceptWorkRequest(user.sub, id, dto);
  }

  @Post(':id/request-changes')
  requestChanges(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: RequestWorkChangesDto,
  ): Promise<WorkRequestResponseDto> {
    return this.marketplace.requestWorkRequestChanges(user.sub, id, dto);
  }

  @Post(':id/accept-changes')
  acceptChanges(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: WorkRequestActionDto,
  ): Promise<AcceptWorkRequestResponseDto> {
    return this.marketplace.acceptWorkRequestChanges(user.sub, id, dto);
  }

  @Post(':id/decline-changes')
  declineChanges(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: WorkRequestCommentDto,
  ): Promise<WorkRequestResponseDto> {
    return this.marketplace.declineWorkRequestChanges(user.sub, id, dto);
  }

  /** Withdraw Change Request — secondary overflow; restores prior open status. */
  @Post(':id/cancel-changes')
  cancelChanges(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: WorkRequestActionDto,
  ): Promise<WorkRequestResponseDto> {
    return this.marketplace.cancelWorkRequestChanges(user.sub, id, dto);
  }

  @Post(':id/reject')
  reject(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: WorkRequestCommentDto,
  ): Promise<WorkRequestResponseDto> {
    return this.marketplace.rejectWorkRequest(user.sub, id, dto);
  }

  @Post(':id/withdraw')
  withdraw(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: WorkRequestCommentDto,
  ): Promise<WorkRequestResponseDto> {
    return this.marketplace.withdrawWorkRequest(user.sub, id, dto);
  }
}

/** Reviews a user received from the other party of completed engagements. */
@Controller('users')
@UseGuards(JwtAuthGuard)
export class UserReviewsController {
  constructor(private readonly marketplace: MarketplaceService) {}

  @Get(':userId/reviews')
  list(
    @CurrentUser() user: JwtPayload,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query() query: ListReceivedReviewsQueryDto,
  ): Promise<UserReviewsPageDto> {
    return this.marketplace.listReviewsForUser(userId, query, user.sub);
  }
}

@Controller('users/me')
@UseGuards(JwtAuthGuard)
export class MyMarketplaceController {
  constructor(private readonly marketplace: MarketplaceService) {}

  @Get('work-requests/unread-summary')
  workRequestsUnreadSummary(
    @CurrentUser() user: JwtPayload,
  ): Promise<WorkRequestUnreadSummaryDto> {
    return this.marketplace.workRequestUnreadSummary(user.sub);
  }

  @Get('work-requests')
  myWorkRequests(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListWorkRequestsQueryDto,
  ): Promise<WorkRequestResponseDto[]> {
    return this.marketplace.listMyWorkRequests(user.sub, query);
  }

  @Get('job-listings')
  myListings(
    @CurrentUser() user: JwtPayload,
  ): Promise<JobListingResponseDto[]> {
    return this.marketplace.listMyListings(user.sub);
  }

  @Get('applications')
  myApplications(
    @CurrentUser() user: JwtPayload,
  ): Promise<JobApplicationResponseDto[]> {
    return this.marketplace.listMyApplications(user.sub);
  }

  @Get('engagements')
  myEngagements(
    @CurrentUser() user: JwtPayload,
  ): Promise<WorkEngagementResponseDto[]> {
    return this.marketplace.listMyEngagements(user.sub);
  }

  @Get('calendar')
  calendar(
    @CurrentUser() user: JwtPayload,
    @Query() query: CalendarQueryDto,
  ): Promise<CalendarResponseDto> {
    return this.marketplace.getMyCalendar(user.sub, query);
  }
}
