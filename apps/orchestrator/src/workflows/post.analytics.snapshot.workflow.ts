import { continueAsNew, proxyActivities, sleep } from '@temporalio/workflow';
import { AnalyticsActivity } from '@gitroom/orchestrator/activities/analytics.activity';

// Same budget as analyticsSnapshotWorkflow: the activity heartbeats
const { syncAnalytics } = proxyActivities<AnalyticsActivity>({
  startToCloseTimeout: '55 minute',
  heartbeatTimeout: '5 minute',
  retry: {
    maximumAttempts: 2,
    backoffCoefficient: 1,
    initialInterval: '2 minutes',
  },
});

// Every hour: store the lifetime numbers of published posts that are due
// (hourly in their first week, then every 6 hours until 90 days old), so the
// growth of a post in any date range can be shown later
export async function postAnalyticsSnapshotWorkflow() {
  for (let hour = 0; hour < 24; hour++) {
    try {
      await syncAnalytics('post');
    } catch (err) {
      // a failed hour must not end the cron, the next hour tries again
    }
    await sleep('1 hour');
  }
  return await continueAsNew<typeof postAnalyticsSnapshotWorkflow>();
}
