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
    assert.deepEqual(first, { matched: 2, sent: 1, deduped: 0, skippedFree: 1, failed: 0 });
    assert.equal(emailed.length, 1);
    assert.equal(emailed[0].to, 'sub@example.com');
    assert.match(emailed[0].html, /https:\/\/finance\.worldmonitor\.app\/\?investigation=inv-eg-port-1/);

    const retry = await processTripwireTriggeredEvent(event, deps);
    assert.deepEqual(retry, { matched: 2, sent: 0, deduped: 1, skippedFree: 1, failed: 0 });
    assert.equal(emailed.length, 1);
  });
});
