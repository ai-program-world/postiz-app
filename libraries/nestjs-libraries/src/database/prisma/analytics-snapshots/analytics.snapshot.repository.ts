import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import {
  AnalyticsSnapshotData,
  StoryInsightData,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';

@Injectable()
export class AnalyticsSnapshotRepository {
  constructor(
    private _integration: PrismaRepository<'integration'>,
    private _analyticsSnapshot: PrismaRepository<'analyticsSnapshot'>,
    private _storyInsight: PrismaRepository<'storyInsight'>,
    private _post: PrismaRepository<'post'>,
    private _postInsightSnapshot: PrismaRepository<'postInsightSnapshot'>
  ) {}

  // Paged by id; for snapshots only channels that have no row for `missingOn`
  getSyncIntegrations(
    providerIdentifiers: string[],
    take: number,
    cursor?: string,
    missingOn?: Date
  ) {
    return this._integration.model.integration.findMany({
      where: {
        providerIdentifier: { in: providerIdentifiers },
        type: 'social',
        deletedAt: null,
        disabled: false,
        inBetweenSteps: false,
        refreshNeeded: false,
        // id > cursor instead of a Prisma cursor: synced channels drop out of
        // the missingOn filter while the walk is still running
        ...(cursor ? { id: { gt: cursor } } : {}),
        ...(missingOn
          ? { analyticsSnapshots: { none: { date: missingOn } } }
          : {}),
      },
      select: {
        id: true,
        organizationId: true,
      },
      orderBy: { id: 'asc' },
      take,
    });
  }

  upsertSnapshot(
    orgId: string,
    integrationId: string,
    date: Date,
    data: AnalyticsSnapshotData
  ) {
    return this._analyticsSnapshot.model.analyticsSnapshot.upsert({
      where: {
        integrationId_date: { integrationId, date },
      },
      create: {
        organizationId: orgId,
        integrationId,
        date,
        followers: data.followers ?? null,
        demographics: data.demographics ?? undefined,
      },
      // keep the earlier value of a field this run could not read
      update: {
        followers: data.followers ?? undefined,
        demographics: data.demographics ?? undefined,
      },
      select: { id: true },
    });
  }

  upsertStoryInsight(
    orgId: string,
    integrationId: string,
    story: StoryInsightData
  ) {
    const fields = {
      permalink: story.permalink || null,
      thumbnail: story.thumbnail || null,
      mediaType: story.mediaType || null,
      publishedAt: new Date(story.publishedAt),
      metrics: story.metrics,
    };
    return this._storyInsight.model.storyInsight.upsert({
      where: {
        integrationId_internalId: { integrationId, internalId: story.id },
      },
      create: {
        organizationId: orgId,
        integrationId,
        internalId: story.id,
        ...fields,
      },
      update: fields,
      select: { id: true },
    });
  }

  getSnapshots(orgId: string, integrationId: string, since: Date) {
    return this._analyticsSnapshot.model.analyticsSnapshot.findMany({
      where: {
        organizationId: orgId,
        integrationId,
        date: { gte: since },
      },
      select: {
        date: true,
        followers: true,
      },
      orderBy: { date: 'asc' },
    });
  }

  getStoryInsights(orgId: string, integrationId: string, since: Date) {
    return this._storyInsight.model.storyInsight.findMany({
      where: {
        organizationId: orgId,
        integrationId,
        publishedAt: { gte: since },
      },
      select: {
        internalId: true,
        permalink: true,
        thumbnail: true,
        mediaType: true,
        publishedAt: true,
        metrics: true,
      },
      orderBy: { publishedAt: 'desc' },
    });
  }

  // Published posts in [publishedAfter, publishedBefore) without a snapshot
  // taken at or after `takenAfter`, paged by id like getSyncIntegrations
  getDuePostInsightPosts(
    providerIdentifiers: string[],
    publishedAfter: Date,
    publishedBefore: Date,
    takenAfter: Date,
    take: number,
    cursor?: string
  ) {
    return this._post.model.post.findMany({
      where: {
        state: 'PUBLISHED',
        deletedAt: null,
        parentPostId: null,
        publishDate: { gte: publishedAfter, lt: publishedBefore },
        AND: [{ releaseId: { not: null } }, { releaseId: { not: 'missing' } }],
        integration: {
          providerIdentifier: { in: providerIdentifiers },
          deletedAt: null,
          disabled: false,
          inBetweenSteps: false,
          refreshNeeded: false,
        },
        ...(cursor ? { id: { gt: cursor } } : {}),
        postInsightSnapshots: { none: { takenAt: { gte: takenAfter } } },
      },
      select: {
        id: true,
        organizationId: true,
      },
      orderBy: { id: 'asc' },
      take,
    });
  }

  createPostInsightSnapshot(
    orgId: string,
    integrationId: string,
    postId: string,
    takenAt: Date,
    metrics: Record<string, number>
  ) {
    return this._postInsightSnapshot.model.postInsightSnapshot.create({
      data: {
        organizationId: orgId,
        integrationId,
        postId,
        takenAt,
        metrics,
      },
      select: { id: true },
    });
  }

  getPostPublishDate(orgId: string, postId: string) {
    return this._post.model.post.findFirst({
      where: { id: postId, organizationId: orgId, deletedAt: null },
      select: { publishDate: true },
    });
  }

  // Every snapshot up to `until`: the one before a range start is its baseline
  getPostInsightSnapshots(orgId: string, postId: string, until: Date) {
    return this._postInsightSnapshot.model.postInsightSnapshot.findMany({
      where: {
        organizationId: orgId,
        postId,
        takenAt: { lte: until },
      },
      select: {
        takenAt: true,
        metrics: true,
      },
      orderBy: { takenAt: 'asc' },
    });
  }
}
