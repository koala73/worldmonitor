import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';

import {
  DISCOVERY_DROPS_WEEKLY_CAP,
  evaluateDiscoveryDropEligibility,
  isDiscoveryDropsEnabled,
  runDiscoveryDropsPass,
} from '../scripts/lib/discovery-drops.mjs';

const require = createRequire(import.meta.url);
let processTripwireTriggeredEvent;

before(() => {
  process.env.UPSTASH_REDIS_REST_URL ??= 'https://stub.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN ??= 'stub-token';
  process.env.CONVEX_URL ??= 'https://stub.convex.cloud';
  process.env.CONVEX_NOTIFICATION_RELAY_SECRET ??= 'stub-secret';
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, ...rest) {
    if (request === 'resend') return { Resend: class {} };
    if (request === 'convex/browser') return { ConvexHttpClient: class { async query() {} } };
    return originalLoad.call(this, request, parent, ...rest);
  };
  try {
    ({ processTripwireTriggeredEvent } = require('../scripts/notification-relay.cjs'));
  } finally {
    Module._load = originalLoad;
  }
});

const NOW_MS = 1_796_200_000_000;

function makeActiveInvestigation(overrides = {}) {
  return {
    investigationId: 'inv-eg-port-1',
    domain: 'maritime',
    title: 'Port Said anchor queue jump across satellite and port feeds',
    countryIso2: 'EG',
    thesisSummary: 'Suez northbound anchorage dwell rose 38% over baseline across three independent sources.',
    status: 'active',
    shadowOnly: false,
    forecastProbability: 0.72,
    tripwireDeadline: NOW_MS + 24 * 3_600_000,
    tripwireCondition: 'Daily northbound anchorage dwell remains >30% above 14-day mean',
    evidenceItems: [
      {
        evidenceId: 'ev-1',
        verdict: 'verified',
        factText: 'PortWatch anchorage count rose 38% to 64 vessels on Nov 30, 2026.',
      },
    ],
    ...overrides,
  };
}

function makeProRecipient(overrides = {}) {
  return {
    userId: 'user_pro_eg',
    email: 'analyst@example.com',
    isPro: true,
    tier: 1,
    countries: ['EG', 'OM'],
    variant: 'finance',
    discoveryDropOptOut: false,
    marketingSuppressed: false,
    unsubscribeUrl: 'https://example.convex.site/email/unsubscribe?t=v1.drop.sig',
    ...overrides,
  };
}

function createMemoryRedis() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async set(key, val) {
      store.set(key, String(val));
      return 'OK';
    },
    async setNx(key, val) {
      if (store.has(key)) return false;
      store.set(key, String(val));
      return true;
    },
    async del(key) {
      store.delete(key);
      return 1;
    },
  };
}

describe('Discovery Drop composer, audience targeting, and tripwire dispatch', () => {
  it('stays inert by default unless DISCOVERY_DROPS_ENABLED is enabled', async () => {
    assert.equal(isDiscoveryDropsEnabled({}), false);
    assert.equal(isDiscoveryDropsEnabled({ DISCOVERY_DROPS_ENABLED: 'false' }), false);
    assert.equal(isDiscoveryDropsEnabled({ DISCOVERY_DROPS_ENABLED: 'true' }), true);

    let sentCalls = 0;
    const res = await runDiscoveryDropsPass({
      env: {},
      investigations: [makeActiveInvestigation()],
      recipients: [makeProRecipient()],
      redis: createMemoryRedis(),
      sendResendEmail: async () => {
        sentCalls += 1;
        return { ok: true };
      },
    });
    assert.equal(res.enabled, false);
    assert.equal(res.sent, 0);
    assert.equal(sentCalls, 0);
  });

  it('sends Variant-Host Discovery Drop to eligible Pro user in matching Country Scope', async () => {
    const sentPayloads = [];
    const redis = createMemoryRedis();
    const res = await runDiscoveryDropsPass({
      env: { DISCOVERY_DROPS_ENABLED: 'true' },
      nowMs: NOW_MS,
      investigations: [makeActiveInvestigation()],
      recipients: [makeProRecipient({ variant: 'finance', countries: ['EG'] })],
      redis,
      sendResendEmail: async (_client, payload, opts) => {
        sentPayloads.push({ payload, opts });
        return { ok: true };
      },
    });

    assert.equal(res.enabled, true);
    assert.equal(res.sent, 1);
    assert.equal(res.failed, 0);
    assert.equal(sentPayloads.length, 1);

    const { payload, opts } = sentPayloads[0];
    assert.equal(payload.to, 'analyst@example.com');
    assert.match(payload.html, /https:\/\/finance\.worldmonitor\.app\/\?investigation=inv-eg-port-1/);
    assert.doesNotMatch(payload.html, /[?&]ref=/);
    assert.doesNotMatch(payload.html, /[?&]userId=/);
    assert.equal(payload.headers['List-Unsubscribe'], '<https://example.convex.site/email/unsubscribe?t=v1.drop.sig>');
    assert.equal(payload.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.deepEqual(payload.tags, [
      { name: 'wm_uid', value: 'user_pro_eg' },
      { name: 'wm_kind', value: 'discovery_drop' },
    ]);
    assert.equal(opts.idempotencyKey, 'discovery-drop-user_pro_eg-inv-eg-port-1');
  });

  it('fails closed on unattributed investigations, free accounts, opt-outs, suppression, and weekly cap', async () => {
    assert.equal(
      evaluateDiscoveryDropEligibility({
        investigation: makeActiveInvestigation({ countryIso2: '' }),
        recipient: makeProRecipient(),
        nowMs: NOW_MS,
      }).reason,
      'unattributed_investigation',
    );
    assert.equal(
      evaluateDiscoveryDropEligibility({
        investigation: makeActiveInvestigation({ shadowOnly: true }),
        recipient: makeProRecipient(),
        nowMs: NOW_MS,
      }).reason,
      'investigation_not_active_public',
    );
    assert.equal(
      evaluateDiscoveryDropEligibility({
        investigation: makeActiveInvestigation(),
        recipient: makeProRecipient({ isPro: false, tier: 0 }),
        nowMs: NOW_MS,
      }).reason,
      'not_pro',
    );
    assert.equal(
      evaluateDiscoveryDropEligibility({
        investigation: makeActiveInvestigation(),
        recipient: makeProRecipient({ discoveryDropOptOut: true }),
        nowMs: NOW_MS,
      }).reason,
      'discovery_drop_opt_out',
    );
    assert.equal(
      evaluateDiscoveryDropEligibility({
        investigation: makeActiveInvestigation(),
        recipient: makeProRecipient({ marketingSuppressed: true }),
        nowMs: NOW_MS,
      }).reason,
      'marketing_suppressed',
    );
    assert.equal(
      evaluateDiscoveryDropEligibility({
        investigation: makeActiveInvestigation(),
        recipient: makeProRecipient({ countries: [] }),
        nowMs: NOW_MS,
      }).reason,
      'no_country_scope',
    );
    assert.equal(
      evaluateDiscoveryDropEligibility({
        investigation: makeActiveInvestigation({ countryIso2: 'YE' }),
        recipient: makeProRecipient({ countries: ['EG'] }),
        nowMs: NOW_MS,
      }).reason,
      'country_scope_mismatch',
    );

    const redis = createMemoryRedis();
    const sent = [];
    const investigations = [
      makeActiveInvestigation({ investigationId: 'inv-eg-1' }),
      makeActiveInvestigation({ investigationId: 'inv-eg-2' }),
      makeActiveInvestigation({ investigationId: 'inv-eg-3' }),
    ];
    const recipients = [makeProRecipient({ countries: ['EG'] })];

    const firstPass = await runDiscoveryDropsPass({
      env: { DISCOVERY_DROPS_ENABLED: 'true' },
      nowMs: NOW_MS,
      investigations,
      recipients,
      redis,
      sendResendEmail: async (_c, p) => {
        sent.push(p.subject);
        return { ok: true };
      },
    });
    assert.equal(firstPass.sent, DISCOVERY_DROPS_WEEKLY_CAP);
    assert.equal(firstPass.skipped.weekly_cap_reached, 1);

    const replayPass = await runDiscoveryDropsPass({
      env: { DISCOVERY_DROPS_ENABLED: 'true' },
      nowMs: NOW_MS + 60_000,
      investigations,
      recipients,
      redis,
      sendResendEmail: async (_c, p) => {
        sent.push(p.subject);
        return { ok: true };
      },
    });
    assert.equal(replayPass.sent, 0);
    assert.equal(sent.length, DISCOVERY_DROPS_WEEKLY_CAP);
  });

  it('dispatches tripwire crossing alerts to subscribed Pro users with coalesceKey dedup', async () => {
    const seenKeys = new Set();
    const emailed = [];
    const event = {
      eventType: 'investigation_tripwire_triggered',
      severity: 'high',
      investigationId: 'inv-eg-port-1',
      country: 'EG',
      payload: {
        investigationId: 'inv-eg-port-1',
        title: 'Port Said anchor queue jump',
        condition: 'Dwell > 30% above 14d mean',
        domain: 'maritime',
        countryCode: 'EG',
        coalesceKey: 'tripwire:inv-eg-port-1:1796286400000',
        warRoomUrl: 'https://finance.worldmonitor.app/?investigation=inv-eg-port-1',
      },
    };
    const deps = {
      subscribers: [
        {
          userId: 'user_pro_sub',
          channels: [
            {
              channelType: 'email',
              verified: true,
              emailOwnership: 'verified_account',
              email: 'sub@example.com',
              unsubscribeUrls: { alerts: 'https://example.convex.site/email/unsubscribe?t=v1.alerts.sig' },
            },
          ],
        },
        {
          userId: 'user_free_sub',
          channels: [
            {
              channelType: 'email',
              verified: true,
              emailOwnership: 'verified_account',
              email: 'free@example.com',
            },
          ],
        },
      ],
      getUserTier: async (uid) => (uid === 'user_pro_sub' ? 1 : 0),
      checkDedup: async (uid, _type, _subj, coalesceKey) => {
        const k = `${uid}:${coalesceKey}`;
        if (seenKeys.has(k)) return 'duplicate';
        seenKeys.add(k);
        return 'new';
      },
      sendEmail: async (to, subject, text, unsubUrl, idempKey, html, tags) => {
        emailed.push({ to, subject, text, unsubUrl, idempKey, html, tags });
        return true;
      },
    };

    const first = await processTripwireTriggeredEvent(event, deps);
    const ambiguous = await processTripwireTriggeredEvent(event, {
      ...deps,
      subscribers: [{ userId: 'user_pro_sub', channels: [{ channelType: 'telegram', verified: true, telegramOwnership: 'verified_callback', chatId: 'test' }] }],
      checkDedup: async () => 'new',
      sendTelegram: async (_user, _chat, _text, _retry, onUnconfirmed) => { onUnconfirmed(); return false; },
      releaseRealtimeClaim: async () => assert.fail('must retain the claim'),
      requeueAfterFetchFailure: async () => assert.fail('must not requeue'),
    });
    assert.equal(ambiguous.sent, 0);
    assert.equal(ambiguous.requeued, false);
    assert.deepEqual(first, { matched: 2, sent: 1, deduped: 0, skippedFree: 1, failed: 0, quietSuppressed: 0, quietHeld: 0, requeued: false });
    assert.equal(emailed.length, 1);
    assert.equal(emailed[0].to, 'sub@example.com');
    assert.match(emailed[0].html, /https:\/\/finance\.worldmonitor\.app\/\?investigation=inv-eg-port-1/);

    const retry = await processTripwireTriggeredEvent(event, deps);
    assert.deepEqual(retry, { matched: 2, sent: 0, deduped: 1, skippedFree: 1, failed: 0, quietSuppressed: 0, quietHeld: 0, requeued: false });
    assert.equal(emailed.length, 1);

    const callerSubmitted = await processTripwireTriggeredEvent({ ...event, userId: 'attacker_user' }, deps);
    assert.deepEqual(callerSubmitted, { matched: 0, sent: 0, deduped: 0, skippedFree: 0, failed: 0 });
    assert.equal(emailed.length, 1);

    // Webhook nested payload + emailOptedOut skip + failed send releaseClaimFn(dedupDecision, claim)
    const webhooks = [];
    const released = [];
    const optOutRes = await processTripwireTriggeredEvent(event, {
      subscribers: [
        {
          userId: 'user_opted_out',
          emailOptedOut: true,
          channels: [
            { channelType: 'email', verified: true, emailOwnership: 'verified_account', email: 'optout@example.com' },
            { channelType: 'webhook', verified: true, webhookEnvelope: 'enc', webhookSecret: 'sec' },
          ],
        },
        {
          userId: 'user_failing',
          channels: [
            { channelType: 'email', verified: true, emailOwnership: 'verified_account', email: 'fail@example.com' },
          ],
        },
      ],
      getUserTier: async () => 1,
      checkDedup: async () => 'new',
      releaseRealtimeClaim: async (decision, claim) => {
        released.push({ decision, claim });
        return true;
      },
      sendEmail: async () => false,
      sendWebhook: async (_uid, _env, ev) => {
        webhooks.push(ev);
        return true;
      },
    });
    assert.deepEqual(optOutRes, { matched: 2, sent: 1, deduped: 0, skippedFree: 0, failed: 1, quietSuppressed: 0, quietHeld: 0, requeued: false });
    assert.equal(webhooks.length, 1);
    assert.equal(webhooks[0].payload.investigationId, 'inv-eg-port-1');
    assert.equal(webhooks[0].payload.coalesceKey, 'tripwire:inv-eg-port-1:1796286400000');
    assert.equal(webhooks[0].payload.warRoomUrl, 'https://finance.worldmonitor.app/?investigation=inv-eg-port-1');
    assert.equal(released.length, 1);
    assert.equal(released[0].decision.dedupResult, 'new');
    assert.ok(typeof released[0].claim.key === 'string' && typeof released[0].claim.token === 'string');

    // Quiet hours suppress / hold (preserving War Room URL) + subscriber lookup requeue
    const held = [];
    const quietRes = await processTripwireTriggeredEvent(event, {
      subscribers: [
        {
          userId: 'user_quiet_suppress',
          quietPolicy: { quietHoursEnabled: true },
          channels: [{ channelType: 'email', verified: true, emailOwnership: 'verified_account', email: 'qs@example.com' }],
        },
        {
          userId: 'user_quiet_hold',
          quietPolicy: { quietHoursEnabled: true, variant: 'finance' },
          channels: [{ channelType: 'email', verified: true, emailOwnership: 'verified_account', email: 'qh@example.com' }],
        },
      ],
      getUserTier: async () => 1,
      resolveQuietAction: (policy) => (policy.variant === 'finance' ? 'hold' : 'suppress'),
      checkDedup: async () => 'new',
      holdEvent: async (uid, variant, eventJson) => {
        held.push({ uid, variant, parsed: JSON.parse(eventJson) });
        return true;
      },
    });
    assert.deepEqual(quietRes, { matched: 2, sent: 0, deduped: 0, skippedFree: 0, failed: 0, quietSuppressed: 1, quietHeld: 1, requeued: false });
    assert.equal(held.length, 1);
    assert.equal(held[0].uid, 'user_quiet_hold');
    assert.equal(held[0].variant, 'finance');
    assert.equal(held[0].parsed.payload.url, 'https://finance.worldmonitor.app/?investigation=inv-eg-port-1');
    assert.equal(held[0].parsed.payload.link, 'https://finance.worldmonitor.app/?investigation=inv-eg-port-1');

    let requeueArgs = null;
    const lookupFail = await processTripwireTriggeredEvent(event, {
      fetchTripwireSubscribers: async () => {
        throw new Error('timeout');
      },
      requeueAfterFetchFailure: async (_ev, err, opts) => {
        requeueArgs = { err: err.message, opts };
        return true;
      },
    });
    assert.equal(lookupFail.requeued, true);
    assert.equal(requeueArgs.err, 'timeout');
    assert.equal(requeueArgs.opts.counterField, 'tripwireSubscribersFetchAttempts');
  });

  it('fails closed on Discovery Drop weekly Redis outages and honors onlyUserId + CONVEX_URL fallback', async () => {
    const fetchCalls = [];
    const sent = [];
    const brokenRedis = {
      get: async () => { throw new Error('redis down'); },
      set: async () => null,
      setNx: async () => true,
      del: async () => 1,
    };
    const readOutage = await runDiscoveryDropsPass({
      env: { DISCOVERY_DROPS_ENABLED: 'true' },
      nowMs: NOW_MS,
      investigations: [makeActiveInvestigation()],
      recipients: [makeProRecipient()],
      redis: brokenRedis,
      sendResendEmail: async (_c, p) => { sent.push(p); return { ok: true }; },
    });
    assert.equal(readOutage.sent, 0);
    assert.equal(readOutage.skipped.weekly_cap_unavailable, 1);

    const writeOutage = await runDiscoveryDropsPass({
      env: { DISCOVERY_DROPS_ENABLED: 'true' },
      nowMs: NOW_MS,
      investigations: [makeActiveInvestigation()],
      recipients: [makeProRecipient()],
      redis: { ...createMemoryRedis(), set: async () => null },
      sendResendEmail: async (_c, p) => { sent.push(p); return { ok: true }; },
    });
    assert.equal(writeOutage.sent, 0);
    assert.equal(writeOutage.skipped.weekly_cap_unavailable, 1);
    assert.equal(sent.length, 0);

    const scopedPass = await runDiscoveryDropsPass({
      env: {
        DISCOVERY_DROPS_ENABLED: 'true',
        CONVEX_URL: 'https://demo-deployment.convex.cloud',
        CONVEX_NOTIFICATION_RELAY_SECRET: 'relay-secret',
      },
      nowMs: NOW_MS,
      onlyUserId: 'user_pro_1',
      redis: createMemoryRedis(),
      fetchImpl: async (url, init) => {
        fetchCalls.push({ url: String(url), init });
        if (String(url).endsWith('/relay/investigations/delivery-list')) {
          return new Response(JSON.stringify({ investigations: [makeActiveInvestigation()] }), { status: 200 });
        }
        if (String(url).endsWith('/relay/investigations/drop-targets')) {
          return new Response(JSON.stringify({ recipients: [makeProRecipient({ userId: 'user_pro_1' }), makeProRecipient({ userId: 'user_other' })] }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      },
      sendResendEmail: async (_c, p) => { sent.push(p); return { ok: true }; },
    });
    assert.equal(scopedPass.sent, 1);
    assert.equal(sent.length, 1);
    assert.equal(fetchCalls[0].url, 'https://demo-deployment.convex.site/relay/investigations/delivery-list');
    assert.equal(fetchCalls[1].init.body, JSON.stringify({ userId: 'user_pro_1' }));
  });

  it('enqueues tripwire events durably once per occurrence and records live weekly timestamps + isolated hold failure requeue', async () => {
    const { enqueueTripwireTriggeredEvent } = await import('../scripts/seed-investigations.mjs');
    const calls = [];
    let claimSet = false;
    const evalMock = async (script, keys, args, opts) => {
      calls.push({ script, keys, args, opts });
      if (claimSet) return 'EXISTS';
      claimSet = true;
      return 'OK';
    };

    const ok = await enqueueTripwireTriggeredEvent(
      {
        investigationId: 'inv-enqueue-1',
        title: 'Test investigation',
        tripwireCondition: 'AIS > 12',
        domain: 'maritime',
        countryIso2: 'EG',
        forecastProbability: 0.72,
      },
      { coalesceKey: 'tripwire:inv-enqueue-1:100' },
      NOW_MS,
      { restUrl: 'https://redis.example', token: 'tok' },
      { redisEval: evalMock },
    );
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].keys, ['tripwire:enqueued:tripwire:inv-enqueue-1:100:rev1', 'wm:events:queue']);
    assert.deepEqual(calls[0].opts, { timeoutMs: 3_000 });

    // Transition retry on the next tick gets 'EXISTS' without duplicating queue append.
    const dup = await enqueueTripwireTriggeredEvent(
      {
        investigationId: 'inv-enqueue-1',
        title: 'Test investigation',
        tripwireCondition: 'AIS > 12',
        domain: 'maritime',
        countryIso2: 'EG',
      },
      { coalesceKey: 'tripwire:inv-enqueue-1:100' },
      NOW_MS + 60_000,
      { restUrl: 'https://redis.example', token: 'tok' },
      { redisEval: evalMock },
    );
    assert.equal(dup, true);

    // Null/transport failure returns false so next tick retries atomically.
    const fail = await enqueueTripwireTriggeredEvent(
      { investigationId: 'inv-enqueue-2', title: 'Test', tripwireCondition: 'c', domain: 'd', countryIso2: 'EG' },
      { coalesceKey: 'tripwire:inv-enqueue-2:100' },
      NOW_MS,
      { restUrl: 'https://redis.example', token: 'tok' },
      { redisEval: async () => null },
    );
    assert.equal(fail, false);

    // Thrown hold failure is isolated to that subscriber, releases tokenized claim, and triggers bounded requeue while healthy subscribers proceed
    const heldClaims = [];
    const releasedHolds = [];
    const sentFallback = [];
    let holdRequeueOpts = null;
    const holdFailRes = await processTripwireTriggeredEvent(
      {
        eventType: 'investigation_tripwire_triggered',
        investigationId: 'inv-hold-1',
        payload: { investigationId: 'inv-hold-1', title: 'H', condition: 'C', domain: 'd', countryCode: 'EG' },
      },
      {
        subscribers: [
          { userId: 'u_hold_throws', quietPolicy: { quietHoursEnabled: true, variant: 'full' }, channels: [{ channelType: 'telegram', verified: true, telegramOwnership: 'verified_callback', chatId: '1' }] },
          { userId: 'u_healthy', channels: [{ channelType: 'email', verified: true, emailOwnership: 'verified_account', email: 'ok@example.com' }] },
        ],
        getUserTier: async () => 1,
        resolveQuietAction: (policy) => (policy ? 'hold' : 'deliver'),
        checkDedup: async (uid, _e, _t, _c, token) => {
          heldClaims.push({ uid, token });
          return 'new';
        },
        holdEvent: async () => {
          throw new Error('hold transport error');
        },
        sendEmail: async (to) => {
          sentFallback.push(to);
          return true;
        },
        releaseRealtimeClaim: async (decision, claim) => {
          releasedHolds.push({ decision, claim });
          return true;
        },
        requeueAfterFetchFailure: async (_ev, _err, opts) => {
          holdRequeueOpts = opts;
          return true;
        },
      },
    );
    assert.equal(holdFailRes.failed, 1);
    assert.equal(holdFailRes.sent, 1);
    assert.equal(holdFailRes.requeued, true);
    assert.deepEqual(sentFallback, ['ok@example.com']);
    assert.equal(releasedHolds.length, 1);
    assert.equal(releasedHolds[0].claim.token, heldClaims[0].token);
    assert.equal(holdRequeueOpts.counterField, 'tripwireDeliveryRetryAttempts');

    // Clock timestamp at reservation is stored in weekly Redis key instead of pass start time
    let tick = NOW_MS;
    const clockRedis = createMemoryRedis();
    await runDiscoveryDropsPass({
      env: { DISCOVERY_DROPS_ENABLED: 'true' },
      now: () => (tick += 480_000),
      investigations: [makeActiveInvestigation()],
      recipients: [makeProRecipient()],
      redis: clockRedis,
      sendResendEmail: async () => ({ ok: true }),
    });
    const storedWeekly = JSON.parse(await clockRedis.get('discovery-drop:weekly:user_pro_eg'));
    assert.equal(storedWeekly[0], NOW_MS + 960_000);

    // Non-shadow resolution_deferred -> resolved_true enqueues first confirmed trigger while already-triggered does not repeat
    const { EventEmitter } = await import('node:events');
    const { fetchInvestigationsSnapshot } = await import('../scripts/seed-investigations.mjs');
    const okRequestImpl = (_opts, onResponse) => {
      const req = new EventEmitter();
      req.destroyed = false;
      req.destroy = () => { req.destroyed = true; };
      req.setTimeout = () => {};
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { 'content-type': 'application/json' };
        queueMicrotask(() => {
          onResponse(res);
          res.emit('data', Buffer.from(JSON.stringify({
            items: [{ ts: new Date(NOW_MS + 72 * 3_600_000).toISOString(), m: 'dwell', v: 5, u: 'pct', country: 'EG' }],
          })));
          res.emit('end');
        });
      };
      return req;
    };
    const deferredEnqueued = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
    try {
      await fetchInvestigationsSnapshot({}, {
        nowMs: NOW_MS + 72 * 3_600_000,
        env: { SHADOW_ENABLED: 'false', CONVEX_SITE_URL: 'https://example.convex.site', RELAY_SHARED_SECRET: 'secret' },
        creds: null,
        correlationCards: null,
        newsInsights: null,
        candidateProposals: [],
        convexState: {
          investigations: [
            makeActiveInvestigation({
              investigationId: 'inv-deferred-first',
              status: 'resolution_deferred',
              sensorId: 'ukmto-test-sensor',
              tripwireCondition: 'dwell exceeds 1',
              triggeredConfirmed: false,
              tripwireDeadline: NOW_MS + 24 * 3_600_000,
            }),
            makeActiveInvestigation({
              investigationId: 'inv-deferred-already',
              status: 'tripwire_triggered',
              sensorId: 'ukmto-test-sensor',
              tripwireCondition: 'dwell exceeds 1',
              triggeredConfirmed: true,
              tripwireDeadline: NOW_MS + 24 * 3_600_000,
            }),
          ],
          sensors: [{
            sensorId: 'ukmto-test-sensor',
            status: 'active',
            lastRunAt: NOW_MS,
            spec: {
              sensorId: 'ukmto-test-sensor',
              sourceUrl: 'https://feeds.example.org/dwell.json',
              format: 'json',
              pollIntervalMin: 30,
              timeoutMs: 4000,
              maxBytes: 65536,
              attribution: { countryIso2Field: 'country', regionFallback: 'EG' },
              extractor: {
                rowsPath: 'items',
                fields: { observedAt: 'ts', metricName: 'm', metricValue: 'v', unit: 'u', recordUrl: null },
              },
              freshness: { maxContentAgeMin: 180 },
            },
          }],
          tripwires: [
            { investigationId: 'inv-deferred-first', status: 'resolution_deferred', signalTriggeredSince: NOW_MS, deadlineAt: NOW_MS + 24 * 3_600_000, conditionRevision: 1, coalesceKey: 'tripwire:inv-deferred-first:1' },
            { investigationId: 'inv-deferred-already', status: 'triggered', signalTriggeredSince: NOW_MS, triggeredConfirmed: true, deadlineAt: NOW_MS + 24 * 3_600_000, conditionRevision: 1, coalesceKey: 'tripwire:inv-deferred-already:1' },
          ],
          recentBrierRecords: [],
        },
        sensorSandboxOptions: {
          requestImpl: okRequestImpl,
          resolveHostnameRecords: async () => [{ address: '93.184.216.34', family: 4 }],
        },
        enqueueTripwireEvent: async (ev) => { deferredEnqueued.push(ev.investigationId); },
      });
    } finally {
      globalThis.fetch = origFetch;
    }
    assert.deepEqual(deferredEnqueued, ['inv-deferred-first']);

    // Stale condition revision refusal on transition must NOT enqueue a tripwire alert
    const staleEnqueued = [];
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'STALE_CONDITION_REVISION' }), { status: 409 });
    try {
      await fetchInvestigationsSnapshot({}, {
        nowMs: NOW_MS + 72 * 3_600_000,
        env: { SHADOW_ENABLED: 'false', CONVEX_SITE_URL: 'https://example.convex.site', RELAY_SHARED_SECRET: 'secret' },
        creds: null,
        correlationCards: null,
        newsInsights: null,
        candidateProposals: [],
        convexState: {
          investigations: [
            makeActiveInvestigation({
              investigationId: 'inv-stale-rev',
              status: 'resolution_deferred',
              sensorId: 'ukmto-test-sensor',
              tripwireCondition: 'dwell exceeds 1',
              triggeredConfirmed: false,
              tripwireDeadline: NOW_MS + 24 * 3_600_000,
            }),
          ],
          sensors: [{
            sensorId: 'ukmto-test-sensor',
            status: 'active',
            lastRunAt: NOW_MS,
            spec: {
              sensorId: 'ukmto-test-sensor',
              sourceUrl: 'https://feeds.example.org/dwell.json',
              format: 'json',
              pollIntervalMin: 30,
              timeoutMs: 4000,
              maxBytes: 65536,
              attribution: { countryIso2Field: 'country', regionFallback: 'EG' },
              extractor: {
                rowsPath: 'items',
                fields: { observedAt: 'ts', metricName: 'm', metricValue: 'v', unit: 'u', recordUrl: null },
              },
              freshness: { maxContentAgeMin: 180 },
            },
          }],
          tripwires: [
            { investigationId: 'inv-stale-rev', status: 'resolution_deferred', signalTriggeredSince: NOW_MS, deadlineAt: NOW_MS + 24 * 3_600_000, conditionRevision: 1, coalesceKey: 'tripwire:inv-stale-rev:1' },
          ],
          recentBrierRecords: [],
        },
        sensorSandboxOptions: {
          requestImpl: okRequestImpl,
          resolveHostnameRecords: async () => [{ address: '93.184.216.34', family: 4 }],
        },
        enqueueTripwireEvent: async (ev) => { staleEnqueued.push(ev.investigationId); },
      });
    } finally {
      globalThis.fetch = origFetch;
    }
    assert.deepEqual(staleEnqueued, []);
  });
});
