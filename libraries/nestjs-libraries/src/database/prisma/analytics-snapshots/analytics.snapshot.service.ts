import { Injectable } from '@nestjs/common';
import { Organization } from '@prisma/client';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import { AnalyticsSnapshotRepository } from '@gitroom/nestjs-libraries/database/prisma/analytics-snapshots/analytics.snapshot.repository';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import {
  AnalyticsData,
  AnalyticsPostItem,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  buildBreakdown,
  computeSeriesTrend,
} from '@gitroom/nestjs-libraries/integrations/social/analytics.helper';

dayjs.extend(utc);
dayjs.extend(timezone);

export type AnalyticsSyncKind = 'snapshot' | 'story' | 'post';

// Post numbers are stored hourly in a post's first week, when most of them
// come in, then every 6 hours until it is 90 days old
const POST_HISTORY_TIERS = [
  { fromDays: 0, toDays: 7, everyHours: 1 },
  { fromDays: 7, toDays: 90, everyHours: 6 },
];
// A snapshot older than this says nothing about an instant (tracking stopped)
const POST_HISTORY_MAX_GAP = 7 * 3600 * 1000;

// Stories cost API calls every hour, so they are only stored for
// organizations that opened analytics in the last 30 days
const VIEWED_TTL = 30 * 24 * 3600;
const viewedKey = (orgId: string) => `analytics:viewed:${orgId}`;

@Injectable()
export class AnalyticsSnapshotService {
  constructor(
    private _analyticsSnapshotRepository: AnalyticsSnapshotRepository,
    private _integrationService: IntegrationService,
    private _integrationManager: IntegrationManager,
    private _postsService: PostsService
  ) {}

  private supportsSync(provider: SocialProvider, kind: AnalyticsSyncKind) {
    if (kind === 'post') {
      return (
        !!provider?.postAnalyticsHistory &&
        typeof provider?.postAnalytics === 'function'
      );
    }
    const method = kind === 'snapshot' ? 'analyticsSnapshot' : 'storyInsights';
    return typeof provider?.[method] === 'function';
  }

  // Walks every channel in pages so the list never has to fit in one
  // Temporal payload; channels run 10 at a time. Snapshots skip channels that
  // already have today's row, so hourly runs fill in the ones that failed.
  async syncAll(kind: AnalyticsSyncKind) {
    const identifiers = this._integrationManager
      .getAllowedSocialsIntegrations()
      .filter((identifier) =>
        this.supportsSync(
          this._integrationManager.getSocialIntegration(identifier),
          kind
        )
      );
    const missingOn =
      kind === 'snapshot' ? dayjs.utc().startOf('day').toDate() : undefined;

    const viewed = new Map<string, boolean>();
    const isViewed = async (orgId: string) => {
      if (!viewed.has(orgId)) {
        try {
          viewed.set(orgId, !!(await ioRedis.get(viewedKey(orgId))));
        } catch (err) {
          viewed.set(orgId, false);
        }
      }
      return viewed.get(orgId)!;
    };

    if (kind === 'post') {
      return this.syncPosts(identifiers, isViewed);
    }

    let cursor: string | undefined;
    let synced = 0;
    while (true) {
      const page = await this._analyticsSnapshotRepository.getSyncIntegrations(
        identifiers,
        100,
        cursor,
        missingOn
      );
      if (!page.length) {
        break;
      }
      cursor = page[page.length - 1].id;
      const targets: typeof page = [];
      for (const p of page) {
        if (kind !== 'story' || (await isViewed(p.organizationId))) {
          targets.push(p);
        }
      }
      for (let i = 0; i < targets.length; i += 10) {
        const results = await Promise.all(
          targets
            .slice(i, i + 10)
            .map((p) => this.syncIntegration(p.organizationId, p.id, kind))
        );
        synced += results.filter(Boolean).length;
      }
    }
    return synced;
  }

  // Runs in the background for every channel: never throws, a failure only
  // skips this channel until the next run
  async syncIntegration(
    orgId: string,
    integrationId: string,
    kind: AnalyticsSyncKind
  ) {
    try {
      const integration = await this._integrationService.getIntegrationById(
        orgId,
        integrationId
      );
      if (
        !integration ||
        integration.deletedAt ||
        integration.disabled ||
        integration.inBetweenSteps ||
        integration.refreshNeeded ||
        // Token refresh stays with the posting and refresh flows
        (integration.tokenExpiration &&
          dayjs(integration.tokenExpiration).isBefore(dayjs()))
      ) {
        return false;
      }

      const provider: SocialProvider =
        this._integrationManager.getSocialIntegration(
          integration.providerIdentifier
        );

      if (kind === 'snapshot' && provider?.analyticsSnapshot) {
        const data = await provider.analyticsSnapshot(
          integration.internalId,
          integration.token
        );
        if (!data) {
          return false;
        }
        await this._analyticsSnapshotRepository.upsertSnapshot(
          orgId,
          integrationId,
          dayjs.utc().startOf('day').toDate(),
          data
        );
        return true;
      }

      if (kind === 'story' && provider?.storyInsights) {
        const stories = await provider.storyInsights(
          integration.internalId,
          integration.token
        );
        for (const story of stories) {
          await this._analyticsSnapshotRepository.upsertStoryInsight(
            orgId,
            integrationId,
            story
          );
        }
        return true;
      }
    } catch (err: any) {
      console.warn(
        `[AnalyticsSnapshot] ${kind} sync skipped for ${integrationId}:`,
        err?.message || err
      );
    }
    return false;
  }

  // Posts cost one call each per run, so like stories they are only stored for
  // organizations that opened analytics in the last 30 days
  private async syncPosts(
    identifiers: string[],
    isViewed: (orgId: string) => Promise<boolean>
  ) {
    let synced = 0;
    for (const tier of POST_HISTORY_TIERS) {
      const now = dayjs.utc();
      const publishedAfter = now.subtract(tier.toDays, 'day').toDate();
      const publishedBefore = now.subtract(tier.fromDays, 'day').toDate();
      // a few minutes early, so an hourly run that starts late is not skipped
      const takenAfter = now
        .subtract(tier.everyHours * 60 - 5, 'minute')
        .toDate();

      let cursor: string | undefined;
      while (true) {
        const page =
          await this._analyticsSnapshotRepository.getDuePostInsightPosts(
            identifiers,
            publishedAfter,
            publishedBefore,
            takenAfter,
            100,
            cursor
          );
        if (!page.length) {
          break;
        }
        cursor = page[page.length - 1].id;
        const targets: typeof page = [];
        for (const p of page) {
          if (await isViewed(p.organizationId)) {
            targets.push(p);
          }
        }
        for (let i = 0; i < targets.length; i += 10) {
          const results = await Promise.all(
            targets
              .slice(i, i + 10)
              .map((p) => this.syncPostInsight(p.organizationId, p.id))
          );
          synced += results.filter(Boolean).length;
        }
      }
    }
    return synced;
  }

  // Never throws, a failure only skips this post until the next run
  async syncPostInsight(orgId: string, postId: string) {
    try {
      const post = await this._postsService.getPostById(postId, orgId);
      const integration = post?.integration;
      if (
        !post?.releaseId ||
        !integration ||
        integration.deletedAt ||
        integration.disabled ||
        integration.inBetweenSteps ||
        integration.refreshNeeded ||
        // Token refresh stays with the posting and refresh flows
        (integration.tokenExpiration &&
          dayjs(integration.tokenExpiration).isBefore(dayjs()))
      ) {
        return false;
      }

      const provider: SocialProvider =
        this._integrationManager.getSocialIntegration(
          integration.providerIdentifier
        );
      if (!this.supportsSync(provider, 'post')) {
        return false;
      }

      const { releaseId, pending, unavailable } =
        await this._postsService.resolveRelease(orgId, post);
      if (pending || unavailable) {
        return false;
      }

      const takenAt = new Date();
      const analytics = await provider.postAnalytics!(
        integration.internalId,
        integration.token,
        releaseId,
        7
      );
      const metrics = this.cumulativeMetrics(analytics || []);
      if (!Object.keys(metrics).length) {
        return false;
      }
      await this._analyticsSnapshotRepository.createPostInsightSnapshot(
        orgId,
        integration.id,
        post.id,
        takenAt,
        metrics
      );
      return true;
    } catch (err: any) {
      console.warn(
        `[AnalyticsSnapshot] post sync skipped for ${postId}:`,
        err?.message || err
      );
    }
    return false;
  }

  // Only plain counts can be subtracted between two snapshots: rates,
  // averages, durations, breakdown splits and curves are left out
  private cumulativeMetrics(analytics: AnalyticsData[]) {
    const metrics: Record<string, number> = {};
    for (const item of analytics) {
      if (
        (item.unit && item.unit !== 'number') ||
        item.average ||
        (item.aggregation && item.aggregation === 'average') ||
        item.curve ||
        item.posts?.length ||
        item.label.includes(' by ') ||
        metrics[item.label] !== undefined
      ) {
        continue;
      }
      const value = Number(item.data?.[item.data.length - 1]?.total);
      if (Number.isFinite(value)) {
        metrics[item.label] = value;
      }
    }
    return metrics;
  }

  // Growth of a post per day of [startDate, endDate], with days cut at
  // midnight in `tz`. A count at an instant is the last snapshot before it
  // (0 before the post was published); days without a known value are left out
  async getPostAnalyticsHistory(
    orgId: string,
    postId: string,
    startDate: string,
    endDate: string,
    tz: string
  ): Promise<AnalyticsData[]> {
    const isDay = (day: string) =>
      dayjs.utc(day).isValid() && dayjs.utc(day).format('YYYY-MM-DD') === day;
    if (!isDay(startDate) || !isDay(endDate) || startDate > endDate) {
      return [];
    }
    try {
      // opening a post's numbers keeps them tracked, like the analytics page
      await ioRedis.set(viewedKey(orgId), '1', 'EX', VIEWED_TTL);
    } catch (err) {
      /** only affects which organizations get post sync **/
    }

    const zone = this.validTimezone(tz);
    const post = await this._analyticsSnapshotRepository.getPostPublishDate(
      orgId,
      postId
    );
    if (!post) {
      return [];
    }

    const days: string[] = [];
    for (
      let day = dayjs.utc(startDate);
      // a range is at most 92 days, like the longest preset
      !day.isAfter(dayjs.utc(endDate)) && days.length < 92;
      day = day.add(1, 'day')
    ) {
      days.push(day.format('YYYY-MM-DD'));
    }
    const boundaries = [
      ...days,
      dayjs.utc(days[days.length - 1]).add(1, 'day').format('YYYY-MM-DD'),
    ].map((day) => dayjs.tz(`${day}T00:00:00`, zone).valueOf());

    const now = Date.now();
    const snapshots =
      await this._analyticsSnapshotRepository.getPostInsightSnapshots(
        orgId,
        postId,
        new Date(Math.min(boundaries[boundaries.length - 1], now))
      );
    if (!snapshots.length) {
      return [];
    }

    const published = post.publishDate.getTime();
    const valueAt = (label: string, instant: number) => {
      if (instant <= published) {
        return 0;
      }
      let value: number | undefined;
      let takenAt = 0;
      for (const snapshot of snapshots) {
        if (snapshot.takenAt.getTime() > instant) {
          break;
        }
        const metric = (snapshot.metrics as Record<string, number>)?.[label];
        if (typeof metric === 'number') {
          value = metric;
          takenAt = snapshot.takenAt.getTime();
        }
      }
      return instant - takenAt > POST_HISTORY_MAX_GAP ? undefined : value;
    };

    // Posts published before tracking began miss their early days
    const firstTaken = snapshots[0].takenAt.getTime();
    const note =
      firstTaken > Math.max(boundaries[0], published + 6 * 3600 * 1000)
        ? `Tracked since ${dayjs(firstTaken)
            .tz(zone)
            .format('YYYY-MM-DD HH:mm')}`
        : undefined;

    // every label seen, so one failed call in a snapshot hides nothing
    const labels = [
      ...new Set(
        snapshots.flatMap((snapshot) =>
          Object.keys((snapshot.metrics as Record<string, number>) || {})
        )
      ),
    ];
    return labels
      .map((label): AnalyticsData => {
        const data: AnalyticsData['data'] = [];
        days.forEach((day, i) => {
          if (boundaries[i] > now) {
            return;
          }
          const start = valueAt(label, boundaries[i]);
          const end = valueAt(label, Math.min(boundaries[i + 1], now));
          if (start !== undefined && end !== undefined) {
            data.push({ date: day, total: String(end - start) });
          }
        });
        return {
          label,
          percentageChange: 0,
          unit: 'number',
          aggregation: 'sum',
          category: 'overview',
          note,
          total: String(data.reduce((sum, point) => sum + Number(point.total), 0)),
          data,
        };
      })
      .filter((item) => item.data.length > 0);
  }

  private validTimezone(tz: string) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    } catch (err) {
      return 'UTC';
    }
  }

  async checkAnalyticsWithHistory(
    org: Organization,
    integration: string,
    date: string,
    skipCache = false
  ): Promise<AnalyticsData[]> {
    try {
      await ioRedis.set(viewedKey(org.id), '1', 'EX', VIEWED_TTL);
    } catch (err) {
      /** only affects which organizations get story sync **/
    }

    const analytics = await this._integrationService.checkAnalytics(
      org,
      integration,
      date,
      false,
      skipCache
    );
    if (!analytics.length) {
      return analytics;
    }

    const days = Number(date) > 0 ? Number(date) : 7;
    const since = dayjs.utc().subtract(days, 'day').startOf('day').toDate();
    const [snapshots, stories] = await Promise.all([
      this._analyticsSnapshotRepository.getSnapshots(org.id, integration, since),
      this._analyticsSnapshotRepository.getStoryInsights(
        org.id,
        integration,
        since
      ),
    ]);

    return [
      ...analytics,
      ...this.followerHistoryCards(snapshots),
      ...this.storyCards(stories),
    ];
  }

  private followerHistoryCards(
    snapshots: Array<{ date: Date; followers: number | null }>
  ): AnalyticsData[] {
    const points = snapshots
      .filter((s) => s.followers !== null)
      .map((s) => ({
        date: dayjs.utc(s.date).format('YYYY-MM-DD'),
        total: String(s.followers),
      }));
    if (points.length < 2) {
      return [];
    }
    return [
      {
        label: 'Follower History',
        percentageChange: computeSeriesTrend(points, 'latest'),
        aggregation: 'latest',
        unit: 'number',
        category: 'audience',
        data: points,
      },
    ];
  }

  private storyCards(
    stories: Array<{
      internalId: string;
      permalink: string | null;
      thumbnail: string | null;
      mediaType: string | null;
      publishedAt: Date;
      metrics: any;
    }>
  ): AnalyticsData[] {
    if (!stories.length) {
      return [];
    }
    const today = dayjs.utc().format('YYYY-MM-DD');
    const navigation: Record<string, number> = {};
    const posts: AnalyticsPostItem[] = stories.map((story) => {
      const m: Record<string, number> = story.metrics || {};
      for (const [key, value] of Object.entries(m)) {
        if (key.startsWith('navigation_')) {
          const action = key.replace('navigation_', '').toUpperCase();
          navigation[action] = (navigation[action] || 0) + (Number(value) || 0);
        }
      }
      const reach = Number(m.reach) || 0;
      return {
        id: story.internalId,
        title: 'Story',
        url: story.permalink || undefined,
        thumbnail: story.thumbnail || undefined,
        publishedAt: dayjs.utc(story.publishedAt).toISOString(),
        mediaType: 'STORY',
        views: m.views,
        reach: m.reach,
        comments: m.replies,
        shares: m.shares,
        engagementRate:
          reach > 0
            ? Number((((Number(m.total_interactions) || 0) / reach) * 100).toFixed(2))
            : undefined,
      };
    });

    const result: AnalyticsData[] = [
      {
        label: 'Stories Performance',
        percentageChange: 0,
        category: 'posts',
        posts,
        data: [
          {
            total: String(posts.reduce((s, p) => s + (p.views || 0), 0)),
            date: today,
          },
        ],
      },
    ];

    const navigationBd = buildBreakdown(navigation, 6);
    if (navigationBd.length > 0) {
      result.push({
        label: 'Story Navigation',
        percentageChange: 0,
        category: 'retention',
        breakdown: navigationBd,
        data: [
          {
            total: String(navigationBd.reduce((s, b) => s + b.value, 0)),
            date: today,
          },
        ],
      });
    }
    return result;
  }
}
