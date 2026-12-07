import { Controller, Get, Param, Query } from '@nestjs/common';
import { Organization } from '@prisma/client';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { ApiTags } from '@nestjs/swagger';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { AnalyticsSnapshotService } from '@gitroom/nestjs-libraries/database/prisma/analytics-snapshots/analytics.snapshot.service';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { GetAnalyticsPostsDto } from '@gitroom/nestjs-libraries/dtos/analytics/get.analytics.posts.dto';
import { GetPostAnalyticsHistoryDto } from '@gitroom/nestjs-libraries/dtos/analytics/get.post.analytics.history.dto';

@ApiTags('Analytics')
@Controller('/analytics')
export class AnalyticsController {
  constructor(
    private _postsService: PostsService,
    private _analyticsSnapshotService: AnalyticsSnapshotService,
    private _integrationService: IntegrationService
  ) {}

  @Get('/:integration')
  async getIntegration(
    @GetOrgFromRequest() org: Organization,
    @Param('integration') integration: string,
    @Query('date') date: string,
    @Query('refresh') refresh?: string
  ) {
    const skipCache = refresh === 'true' || refresh === '1';
    // Stored history is app-only for now, the public API keeps checkAnalytics
    return this._analyticsSnapshotService.checkAnalyticsWithHistory(
      org,
      integration,
      date,
      skipCache
    );
  }

  // Next pages of the platform's posts leaderboard, from the card's
  // postsNextCursor. /:integration/posts lists the posts published with Postiz.
  @Get('/:integration/platform-posts')
  async getIntegrationPlatformPosts(
    @GetOrgFromRequest() org: Organization,
    @Param('integration') integration: string,
    @Query() query: GetAnalyticsPostsDto
  ) {
    return this._integrationService.checkAnalyticsPosts(
      org,
      integration,
      query.date,
      query.limit || 10,
      query.cursor
    );
  }

  @Get('/:integration/posts')
  async getIntegrationPosts(
    @GetOrgFromRequest() org: Organization,
    @Param('integration') integration: string,
    @Query('date') date: string
  ) {
    return this._postsService.getChannelPostsAnalytics(
      org.id,
      integration,
      +date
    );
  }

  // Growth of a post per day of a date range, from stored snapshots
  @Get('/post/:postId/history')
  async getPostAnalyticsHistory(
    @GetOrgFromRequest() org: Organization,
    @Param('postId') postId: string,
    @Query() query: GetPostAnalyticsHistoryDto
  ) {
    return this._analyticsSnapshotService.getPostAnalyticsHistory(
      org.id,
      postId,
      query.startDate,
      query.endDate,
      query.timezone
    );
  }

  @Get('/post/:postId')
  async getPostAnalytics(
    @GetOrgFromRequest() org: Organization,
    @Param('postId') postId: string,
    @Query('date') date: string,
    @Query('refresh') refresh?: string
  ) {
    const skipCache = refresh === 'true' || refresh === '1';
    return this._postsService.checkPostAnalytics(
      org.id,
      postId,
      +date,
      false,
      skipCache
    );
  }
}
