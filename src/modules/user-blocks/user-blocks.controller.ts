import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import type { JwtPayload } from '../auth/strategies/jwt.strategy';
import { UserBlocksService } from './user-blocks.service';

@Controller('users')
@UseGuards(JwtAuthGuard)
export class UserBlocksController {
  constructor(private readonly blocks: UserBlocksService) {}

  @Get('me/blocks')
  list(
    @CurrentUser() user: JwtPayload,
    @Query('cursor') cursor?: string,
    @Query('take') take?: string,
  ) {
    const parsed = take == null || take === '' ? undefined : Number(take);
    return this.blocks.list(user.sub, cursor, Number.isFinite(parsed) ? parsed : undefined);
  }

  @Post(':userId/block')
  @HttpCode(200)
  block(
    @CurrentUser() user: JwtPayload,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    return this.blocks.block(user.sub, userId);
  }

  @Delete(':userId/block')
  @HttpCode(200)
  unblock(
    @CurrentUser() user: JwtPayload,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    return this.blocks.unblock(user.sub, userId);
  }
}
