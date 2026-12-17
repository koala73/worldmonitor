#!/usr/bin/env node
import { createHash, randomInt } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { loadEnvFile } from './_env-file.mjs';
import { readCachedJson, setCachedJson } from '../server/_shared/redis.ts';
import { getIncidentDataSource } from '../server/worldmonitor/incidents/v1/store.ts';
import { dispatchIncidentWebhookCycle, parseChangeFilter } from '../server/worldmonitor/incidents/v1/webhooks.ts';
import { decrypt } from './lib/crypto.cjs';
import { resolveWebhookSigningSecret } from './lib/notification-webhook-signing.cjs';
import transport from './lib/notification-webhook-ssrf.cjs';

const require = createRequire(import.meta.url);
const progressKey = id => `incidents:webhooks:v1:progress:${id}`;

const READ_ATTEMPTS = 3;
const READ_TIMEOUT_MS = 10_000;

// Convex reads change nothing, so a stalled or 5xx read is safe to repeat.
// A 4xx other than 429 is an answer and fails at once. No retry starts
// within one read timeout of the run deadline.
async function retryRead(read, { now, sleep, deadline }) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      const delayMs = attempt * 1_000;
      if (attempt === READ_ATTEMPTS
        || /HTTP (?!429)4\d\d$/.test(error?.message)
        || now() + delayMs + READ_TIMEOUT_MS > deadline) throw error;
      console.warn(`[incident-webhooks] Convex read attempt ${attempt}/${READ_ATTEMPTS} failed (${error?.name}), retrying in ${delayMs}ms`);
      await sleep(delayMs);
    }
  }
}

async function relayRead(path, userId) {
  const site = process.env.CONVEX_SITE_URL ?? process.env.CONVEX_URL?.replace('.convex.cloud', '.convex.site');
  const response = await fetch(`${site}/relay/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.CONVEX_NOTIFICATION_RELAY_SECRET}`,
      'Content-Type': 'application/json',
      'User-Agent': 'worldmonitor-relay/1.0',
    },
    body: JSON.stringify({ userId }),
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Incident ${path} HTTP ${response.status}`);
  return response.json();
}

async function subscriptionFor(rule, retry) {
  const { userId, variant } = rule;
  // Retry both reads together so a slow channel read cannot outlive the tier it was authorized with.
  const access = await retryRead(async () => {
    const { tier } = await relayRead('entitlement', userId);
    if (!Number.isInteger(tier) || tier < 1) return null;
    // Read without deliveryChannels. Merely polling must not start a delivery attempt.
    return { tier, channels: await relayRead('channels', userId) };
  }, retry);
  if (!access) return null;
  const { tier, channels } = access;
  const channel = channels.find(c => c.channelType === 'webhook' && c.verified === true && c.userId === userId);
  if (!channel?.webhookSecret || !channel.webhookEnvelope) return null;
  const signingSecret = resolveWebhookSigningSecret(decrypt, channel.webhookSecret);
  if (!signingSecret) return null;
  const filter = parseChangeFilter({ countries: rule.countries });
  const identity = [userId, variant, channel._id, channel.linkedAt];
  const subscriptionId = createHash('sha256').update(JSON.stringify([...identity, filter.countries])).digest('hex');
  const progressId = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const read = await readCachedJson(progressKey(progressId));
  if (read.status === 'error') throw read.error;
  let progress = read.status === 'hit' ? read.value : null;
  if (progress !== null && (!progress?.checkpoint || typeof progress.state?.enabled !== 'boolean')) {
    throw new Error('Invalid incident webhook progress');
  }
  // Keep one active baseline per rule/channel. Returning to an earlier selection
  // must not resurrect a stale checkpoint from before the intervening edit.
  if (progress && JSON.stringify(progress.countries) !== JSON.stringify(filter.countries)
    && (progress.state.enabled || progress.state.disabledReason === 'resync_required')) {
    progress = null;
  }
  const ruleUpdatedAt = typeof rule.updatedAt === 'number' ? rule.updatedAt : null;
  if (
    progress !== null
    && !progress.state.enabled
    && progress.state.disabledReason === 'resync_required'
    && ruleUpdatedAt !== null
    && typeof progress.ruleUpdatedAt === 'number'
    && ruleUpdatedAt > progress.ruleUpdatedAt
  ) {
    progress = null;
  }
  return {
    progressId, subscriptionId, userId, variant, webhookUrl: decrypt(channel.webhookEnvelope), signingSecret, filter,
    ruleUpdatedAt,
    accessScope: { tier, principalScope: `user:${userId}`, commercialRedistributionAllowed: tier >= 2 },
    checkpoint: progress?.checkpoint ?? '',
    state: progress?.state ?? { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
  };
}

async function saveProgress({ progressId, checkpoint, state, ruleUpdatedAt, filter }) {
  const payload = typeof ruleUpdatedAt === 'number'
    ? { checkpoint, state, ruleUpdatedAt }
    : { checkpoint, state };
  const saved = await setCachedJson(progressKey(progressId), { ...payload, countries: filter.countries }, 30 * 86400);
  if (!saved) throw new Error('Incident webhook progress write failed');
}

async function postWebhook(url, init) {
  const safe = await transport.assertNotificationWebhookDeliveryUrlSafe(url, undefined, init.signal);
  return transport.postJsonWithPinnedAddress(safe.url, init.body, init.headers, safe.resolvedAddresses, {
    signal: init.signal,
    statusOnly: true,
  });
}

export async function runIncidentWebhookDispatch(opts = {}) {
  const now = opts.now ?? Date.now;
  const deadline = now() + 240_000;
  const retry = { now, deadline, sleep: opts.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))) };
  const dataSource = opts.dataSource ?? getIncidentDataSource();
  const rules = opts.loadSubscriptions ? await opts.loadSubscriptions()
    : (await retryRead(() => require('./notification-relay.cjs').fetchEnabledRules(), retry)).filter(rule =>
      rule.enabled === true && rule.channels?.includes('webhook') && rule.eventTypes?.includes('incident_update'));
  if (!rules.length) return { summaries: [], snapshotUnavailable: false };
  const snapshot = await dataSource.loadSnapshot(now());
  if (snapshot.storeUnavailable) return { summaries: [], snapshotUnavailable: true };

  const summaries = [];
  const failures = [];
  const refunds = [];
  // Rotate the first rule so a saturated run cannot always defer the same tail.
  const start = randomInt(rules.length);
  let next = 0;
  async function dispatchRule(rule) {
    try {
      const sub = opts.loadSubscriptions ? rule : await subscriptionFor(rule, retry);
      if (!sub) return;
      if (!opts.loadSubscriptions && !sub.state.enabled) {
        await saveProgress(sub);
        return;
      }
      // Leave the last second for a one-shot refund if quota arrives too late.
      const ruleDeadline = Math.min(deadline, now() + 30_000);
      const stopAt = ruleDeadline - 1_000;
      const budget = AbortSignal.timeout(Math.max(0, ruleDeadline - now()));
      const result = await dispatchIncidentWebhookCycle([sub], snapshot, {
        now, sleep: opts.sleep, retryPolicy: opts.retryPolicy ?? { maxAttempts: 1 },
        stopAt,
        fetchImpl: opts.fetchImpl ?? postWebhook,
        reserveDelivery: opts.loadSubscriptions ? undefined : async () => {
          const { tryReserveRelayWebhookSlot } = require('./notification-relay.cjs');
          const slot = await tryReserveRelayWebhookSlot(sub.userId, sub.accessScope.tier, now(), budget);
          if (!slot.release) return slot;
          // Start cleanup immediately without holding a worker past its rule deadline.
          return { allowed: slot.allowed, release: async () => { refunds.push(slot.release()); } };
        },
        saveProgress: opts.saveSubscriptions ? undefined : saveProgress,
      });
      if (opts.saveSubscriptions) await opts.saveSubscriptions(result.updatedSubscriptions);
      summaries.push(...result.summaries);
    } catch (error) {
      failures.push(error);
    }
  }
  async function worker() {
    while (next < rules.length && now() < deadline) {
      await dispatchRule(rules[(start + next++) % rules.length]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, rules.length) }, worker));
  // Drain concurrent one-shot refunds before exit, at most two seconds after the last start.
  await Promise.all(refunds);
  if (next < rules.length) failures.push(new Error('Incident webhook run budget exhausted'));
  if (failures.length) throw new AggregateError(failures, 'Incident webhook dispatch failed');
  return { summaries, snapshotUnavailable: false };
}

function sanitizeErrorMeta(err) {
  if (err instanceof AggregateError) {
    return {
      name: err.name,
      count: err.errors.length,
      errors: err.errors.map((sub) => ({
        name: typeof sub?.name === 'string' ? sub.name : 'Error',
        ...(typeof sub?.code === 'string' ? { code: sub.code } : {}),
      })),
    };
  }
  return {
    name: typeof err?.name === 'string' ? err.name : 'Error',
    ...(typeof err?.code === 'string' ? { code: err.code } : {}),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  loadEnvFile(import.meta.url);
  try {
    const { summaries, snapshotUnavailable } = await runIncidentWebhookDispatch();
    const failed = summaries.reduce((n, s) => n + s.failedCount, 0);
    const ok = !snapshotUnavailable;
    console.log(JSON.stringify({ ok, snapshotUnavailable, subscriptions: summaries.length, failed }));
    if (!ok) process.exitCode = 1;
  } catch (err) {
    console.error(JSON.stringify({
      ok: false,
      error: 'Incident webhook dispatch failed',
      meta: sanitizeErrorMeta(err),
    }));
    process.exitCode = 1;
  }
}
