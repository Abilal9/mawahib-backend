import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { Readable } from 'stream';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { UseGuards } from '@nestjs/common';
import type { JwtPayload } from '../auth/strategies/jwt.strategy';
import { PublishStoryDto } from './dto/story.dto';
import { StoriesService } from './stories.service';

@Controller('stories')
@UseGuards(JwtAuthGuard)
export class StoriesController {
  constructor(private readonly stories: StoriesService) {}

  @Get('feed')
  feed(
    @CurrentUser() user: JwtPayload,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.stories.feed(user.sub, cursor, Number(limit));
  }

  @Get('authors/:userId')
  author(
    @CurrentUser() user: JwtPayload,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    return this.stories.listAuthor(user.sub, userId);
  }

  @Post()
  async publish(
    @CurrentUser() user: JwtPayload,
    @Body() body: PublishStoryDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.stories.publish(user.sub, body);
    response.status(result.replayed ? 200 : 201);
    return result;
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.stories.remove(user.sub, id);
  }

  @Post(':id/views')
  @HttpCode(204)
  async recordView(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.stories.recordView(user.sub, id);
  }

  @Get(':id/viewers')
  listViewers(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.stories.listViewers(user.sub, id, cursor, Number(limit));
  }

  @Get(':id/media')
  async media(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const file = await this.stories.readMedia(user.sub, id);
    applyNoStore(response);
    response.setHeader('Content-Type', file.mimeType);
    response.setHeader('Content-Length', String(file.buffer.length));
    return new StreamableFile(Readable.from(file.buffer));
  }
}

export function applyNoStore(response: Response) {
  response.setHeader('Cache-Control', 'private, no-store, max-age=0');
  response.setHeader('Pragma', 'no-cache');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.removeHeader('ETag');
  response.removeHeader('Last-Modified');
}
