#!/usr/bin/env node
/**
 * Production incident webhook dispatch worker (#12540).
 * Reads the unified public safety incident snapshot via defaultIncidentDataSource,
 * evaluates active incident webhook subscriptions stored in Redis, delivers signed
 * HMAC-SHA256 `incident_update` webhooks, and persists updated checkpoints/states.
 */
import { fileURLToPath } from 'node:url';
import { getCachedJson, setCachedJson } from '../server/_shared/redis.ts';
import { getIncidentDataSource } from '../server/worldmonitor/incidents/v1/store.ts';
import {
  dispatchIncidentWebhookCycle,
  parseChangeFilter,
} from '../server/worldmonitor/incidents/v1/webhooks.ts';

export const INCIDENT_WEBHOOK_SUBSCRIPTIONS_REDIS_KEY = 'incidents:webhooks:v1:subscriptions';
const SUBSCRIPTIONS_TTL_SECONDS = 30 * 24 * 60 * 60;

export async function runIncidentWebhookDispatch(opts = {}) {
  const now = opts.now ?? (() => Date.now());
  const dataSource = opts.dataSource ?? getIncidentDataSource();
  const loadSubscriptions = opts.loadSubscriptions ?? (async () => {
    const raw = await getCachedJson(INCIDENT_WEBHOOK_SUBSCRIPTIONS_REDIS_KEY, true);
    return Array.isArray(raw) ? raw : [];
  });
  const saveSubscriptions = opts.saveSubscriptions ?? (async (subs) => {
    await setCachedJson(INCIDENT_WEBHOOK_SUBSCRIPTIONS_REDIS_KEY, subs, SUBSCRIPTIONS_TTL_SECONDS);
  });

  const snapshot = await dataSource.loadSnapshot(now());
  const rawSubs = await loadSubscriptions();
  const normalizedSubs = rawSubs.map((sub) => ({
    ...sub,
    filter: typeof sub.filter?.emptyCountryIntersection === 'boolean' ? sub.filter : parseChangeFilter(sub.filter ?? {}),
  }));

  const { summaries, updatedSubscriptions } = await dispatchIncidentWebhookCycle(
    normalizedSubs,
    snapshot,
    {
      now,
      fetchImpl: opts.fetchImpl,
      sleep: opts.sleep,
      retryPolicy: opts.retryPolicy,
    },
  );

  if (updatedSubscriptions.length > 0) {
    await saveSubscriptions(updatedSubscriptions);
  }

  return { summaries, snapshotUnavailable: snapshot.storeUnavailable };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = await runIncidentWebhookDispatch();
  console.log(JSON.stringify({
    ok: true,
    snapshotUnavailable: result.snapshotUnavailable,
    subscriptions: result.summaries.length,
    delivered: result.summaries.reduce((acc, s) => acc + s.deliveredCount, 0),
    failed: result.summaries.reduce((acc, s) => acc + s.failedCount, 0),
  }));
}
