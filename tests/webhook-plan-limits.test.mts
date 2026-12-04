import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { describe, it } from 'node:test';

import { PRODUCT_CATALOG } from '../convex/config/productCatalog.ts';
import {
  API_BUSINESS_WEBHOOK_LIMITS,
  API_STARTER_WEBHOOK_LIMITS,
  ENTERPRISE_DEFAULT_WEBHOOK_LIMITS,
  FREE_WEBHOOK_LIMITS,
  PRO_BUSINESS_WEBHOOK_LIMITS,
  PRO_WEBHOOK_LIMITS,
  resolveWebhookPlanLimits,
} from '../shared/webhook-limits.ts';
import { registerWebhook } from '../server/worldmonitor/shipping/v2/register-webhook.ts';
import { ALL_INDEX_KEY, webhookKey } from '../server/worldmonitor/shipping/v2/webhook-shared.ts';
import {
  CHOKEPOINT_STATUS_KEY,
  LOCK_KEY,
  dailyCounterKey,
  runTick,
} from '../scripts/shipping-webhook-worker.mjs';
import { fakeRedis } from './_lib/fake-webhook-redis.mjs';

const require = createRequire(import.meta.url);
const {
  WEBHOOK_PLAN_DAILY_CAPS,
  resolveDailyDeliveryLimitByTier,
  resolveOwnerDailyLimitFromRecord,
  userWebhookQuotaTag,
  utcDayKey,
} = require('../scripts/lib/webhook-delivery-quota.cjs');

describe('webhook plan limits — catalog, shared, and worker parity', () => {
  it('pins productCatalog.ts, shared/webhook-limits.ts, and scripts/lib/webhook-delivery-quota.cjs together', () => {
    const expectedByPlan: Record<string, { maxSubscriptions: number; dailyDeliveries: number }> = {
      free: FREE_WEBHOOK_LIMITS as { maxSubscriptions: number; dailyDeliveries: number },
      pro_monthly: PRO_WEBHOOK_LIMITS as { maxSubscriptions: number; dailyDeliveries: number },
      pro_annual: PRO_WEBHOOK_LIMITS as { maxSubscriptions: number; dailyDeliveries: number },
      pro_monthly_mcp: PRO_WEBHOOK_LIMITS as { maxSubscriptions: number; dailyDeliveries: number },
      pro_business_monthly: PRO_BUSINESS_WEBHOOK_LIMITS as { maxSubscriptions: number; dailyDeliveries: number },
      pro_business_annual: PRO_BUSINESS_WEBHOOK_LIMITS as { maxSubscriptions: number; dailyDeliveries: number },
      api_starter: API_STARTER_WEBHOOK_LIMITS as { maxSubscriptions: number; dailyDeliveries: number },
      api_starter_annual: API_STARTER_WEBHOOK_LIMITS as { maxSubscriptions: number; dailyDeliveries: number },
      api_business: API_BUSINESS_WEBHOOK_LIMITS as { maxSubscriptions: number; dailyDeliveries: number },
      api_business_annual: API_BUSINESS_WEBHOOK_LIMITS as { maxSubscriptions: number; dailyDeliveries: number },
      enterprise: ENTERPRISE_DEFAULT_WEBHOOK_LIMITS as { maxSubscriptions: number; dailyDeliveries: number },
    };

    for (const [planKey, expected] of Object.entries(expectedByPlan)) {
      const entry = PRODUCT_CATALOG[planKey];
      assert.ok(entry, `missing catalog entry ${planKey}`);
      assert.equal(entry.features.planLimits?.webhookSubscriptionsMax, expected.maxSubscriptions, `${planKey} maxSubscriptions`);
      assert.equal(entry.features.planLimits?.webhookDeliveriesPerDay, expected.dailyDeliveries, `${planKey} dailyDeliveries`);
      assert.equal(WEBHOOK_PLAN_DAILY_CAPS[planKey], expected.dailyDeliveries, `${planKey} CJS daily cap`);
      assert.deepEqual(
        resolveWebhookPlanLimits({ planKey, features: entry.features }),
        expected,
        `${planKey} resolveWebhookPlanLimits`,
      );
    }
  });

  it('replaces "Real-time data streams" in API Starter marketing copy', () => {
    const starterFeatures = PRODUCT_CATALOG.api_starter!.marketingFeatures;
    assert.equal(
      starterFeatures.some((line) => /real-time data streams/i.test(line)),
      false,
      'API Starter must not advertise "Real-time data streams"',
    );
    assert.ok(
      starterFeatures.some((line) => /event webhooks & scheduled alerts/i.test(line)),
      'API Starter must advertise "Event webhooks & scheduled alerts"',
    );
  });

  it('falls back safely by planKey or tier when cached entitlements omit webhook limits', () => {
    assert.deepEqual(resolveWebhookPlanLimits({ planKey: 'api_starter', features: { tier: 2 } }), API_STARTER_WEBHOOK_LIMITS);
    assert.deepEqual(resolveWebhookPlanLimits({ planKey: 'api_business', features: { tier: 2 } }), API_BUSINESS_WEBHOOK_LIMITS);
    assert.deepEqual(resolveWebhookPlanLimits({ planKey: 'pro_monthly', features: { tier: 1 } }), PRO_WEBHOOK_LIMITS);
    assert.deepEqual(resolveWebhookPlanLimits({ planKey: 'pro_business_monthly', features: { tier: 1 } }), PRO_BUSINESS_WEBHOOK_LIMITS);
    assert.deepEqual(resolveWebhookPlanLimits({ planKey: 'legacy_api', features: { tier: 2 } }), API_STARTER_WEBHOOK_LIMITS);
    assert.equal(resolveDailyDeliveryLimitByTier(0), 0);
    assert.equal(resolveDailyDeliveryLimitByTier(1), 25);
    assert.equal(resolveDailyDeliveryLimitByTier(2), 500);
    assert.equal(resolveDailyDeliveryLimitByTier(3), 5_000);
    assert.equal(resolveOwnerDailyLimitFromRecord({ dailyDeliveryLimit: 500 }), 500);
    assert.equal(resolveOwnerDailyLimitFromRecord({ planKey: 'api_starter' }), 500);
    assert.equal(resolveOwnerDailyLimitFromRecord({ ownerTag: 'op-hash', quotaTag: 'op-hash' }), 5_000);
    assert.equal(resolveOwnerDailyLimitFromRecord({ ownerTag: 'legacy-key', quotaTag: 'legacy-acct' }), 5_000);
  });
});

describe('registerWebhook — plan-tiered subscription limits', () => {
  async function runRegistrationScenario(planKey: string, maxExpected: number) {
    const originalEnv = { ...process.env };
    const originalFetch = globalThis.fetch;
    const store = new Map<string, string>();
    const sets = new Map<string, Set<string>>();
    const userKey = `wm_${planKey === 'api_starter' ? '1' : '2'}`.padEnd(43, 'a');
    const entEntry = PRODUCT_CATALOG[planKey]!;

    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'fake';
    process.env.CONVEX_SITE_URL = 'https://convex.test';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'fake';
    delete process.env.WORLDMONITOR_VALID_KEYS;
    delete process.env.VERCEL_ENV;
    delete process.env.LOCAL_API_MODE;

    const runCmd = (cmd: (string | number)[]) => {
      const [verb, ...rest] = cmd;
      if (verb === 'GET') return { result: store.get(String(rest[0])) ?? null };
      if (verb === 'SET') {
        store.set(String(rest[0]), String(rest[1]));
        return { result: 'OK' };
      }
      if (verb === 'SSCAN') {
        const set = sets.get(String(rest[0])) ?? new Set();
        return { result: ['0', [...set]] };
      }
      if (verb === 'MGET') {
        return { result: rest.map((k) => store.get(String(k)) ?? null) };
      }
      if (verb === 'EVAL') {
        const script = String(rest[0]);
        const numKeys = Number(rest[1]);
        const keys = rest.slice(2, 2 + numKeys).map(String);
        const argv = rest.slice(2 + numKeys).map(String);
        if (script.includes('SCARD')) {
          const cap = Number(argv[3]);
          const ownerSet = sets.get(keys[1]) ?? new Set();
          const quotaSet = sets.get(keys[3]) ?? new Set();
          if (ownerSet.size >= cap || quotaSet.size >= cap) return { result: 0 };
          store.set(keys[0], argv[0]);
          ownerSet.add(argv[1]);
          sets.set(keys[1], ownerSet);
          quotaSet.add(argv[1]);
          sets.set(keys[3], quotaSet);
          const allSet = sets.get(keys[2]) ?? new Set();
          allSet.add(argv[1]);
          sets.set(keys[2], allSet);
          return { result: 1 };
        }
      }
      return { result: 1 };
    };

    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/internal-validate-api-key')) {
          return Response.json({ id: `key-${planKey}`, userId: `user-${planKey}`, keyKind: 'api', activeKeyRank: 0 });
        }
        if (url.endsWith('/api/internal-entitlements')) {
          return Response.json({
            planKey,
            validUntil: Date.now() + 86_400_000,
            features: entEntry.features,
          });
        }
        if (url.startsWith('https://redis.test/')) {
          if (url.includes('/get/')) {
            const key = decodeURIComponent(url.split('/get/')[1]!);
            return Response.json({ result: store.get(key) ?? null });
          }
          const body = JSON.parse(String(init?.body));
          return Response.json(url.endsWith('/pipeline') ? body.map(runCmd) : runCmd(body));
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      const created = [];
      for (let i = 0; i < maxExpected; i += 1) {
        const req = new Request('https://worldmonitor.app/api/v2/shipping/webhooks', {
          method: 'POST',
          headers: { 'X-WorldMonitor-Key': userKey },
        });
        created.push(await registerWebhook({ request: req, pathParams: {}, headers: {} }, {
          callbackUrl: 'https://8.8.8.8/hook',
          chokepointIds: [],
          alertThreshold: 50,
        }));
      }

      const firstRecord = JSON.parse(store.get(webhookKey(created[0]!.subscriberId))!);
      assert.equal(firstRecord.planKey, planKey);
      assert.equal(firstRecord.ownerUserId, `user-${planKey}`);
      assert.equal(firstRecord.dailyDeliveryLimit, entEntry.features.planLimits!.webhookDeliveriesPerDay);

      const overflowReq = new Request('https://worldmonitor.app/api/v2/shipping/webhooks', {
        method: 'POST',
        headers: { 'X-WorldMonitor-Key': userKey },
      });
      await assert.rejects(
        registerWebhook({ request: overflowReq, pathParams: {}, headers: {} }, {
          callbackUrl: 'https://8.8.8.8/hook',
          chokepointIds: [],
          alertThreshold: 50,
        }),
        (err: { statusCode: number; message: string }) =>
          err.statusCode === 429 && err.message.includes(`(${maxExpected})`),
      );
    } finally {
      globalThis.fetch = originalFetch;
      process.env = originalEnv;
    }
  }

  it('caps API Starter at 5 subscriptions and stamps dailyDeliveryLimit=500', async () => {
    await runRegistrationScenario('api_starter', 5);
  });

  it('caps API Business at 25 subscriptions and stamps dailyDeliveryLimit=5000', async () => {
    await runRegistrationScenario('api_business', 25);
  });
});

describe('shipping-webhook-worker — per-account UTC-day delivery cap', () => {
  const NOW = Date.parse('2026-10-17T12:00:00Z');
  const CHOKES = {
    chokepoints: [
      { id: 'suez', name: 'Suez Canal', disruptionScore: 80, status: 'red', activeWarnings: 1, aisDisruptions: 0, congestionLevel: 'high' },
      { id: 'hormuz_strait', name: 'Strait of Hormuz', disruptionScore: 80, status: 'red', activeWarnings: 1, aisDisruptions: 0, congestionLevel: 'high' },
      { id: 'panama', name: 'Panama Canal', disruptionScore: 80, status: 'red', activeWarnings: 1, aisDisruptions: 0, congestionLevel: 'high' },
    ],
    fetchedAt: '2026-10-17T11:58:00.000Z',
  };

  const makeLock = (fake: ReturnType<typeof fakeRedis>) => ({
    async acquire() {
      fake.store.set(LOCK_KEY, 'tok-test');
      return true;
    },
    async release() {
      fake.store.delete(LOCK_KEY);
    },
    fence() {
      return { key: LOCK_KEY, token: 'tok-test' };
    },
  });

  it('enforces a shared daily delivery cap across subscriptions without incrementing failureCount', async () => {
    const rec1 = {
      subscriberId: 'wh_cap_1',
      ownerTag: 'owner-hash-1',
      quotaTag: 'account-hash-1',
      ownerUserId: 'user-starter',
      planKey: 'api_starter',
      dailyDeliveryLimit: 2,
      callbackUrl: 'https://hooks.example.com/1',
      chokepointIds: ['suez', 'hormuz_strait'],
      alertThreshold: 60,
      createdAt: '2026-10-17T00:00:00.000Z',
      active: true,
      secret: 'a'.repeat(64),
    };
    const rec2 = {
      ...rec1,
      subscriberId: 'wh_cap_2',
      chokepointIds: ['panama'],
    };

    const fake = fakeRedis({
      [CHOKEPOINT_STATUS_KEY]: JSON.stringify(CHOKES),
      [ALL_INDEX_KEY]: new Set([rec1.subscriberId, rec2.subscriberId]),
      [webhookKey(rec1.subscriberId)]: JSON.stringify(rec1),
      [webhookKey(rec2.subscriberId)]: JSON.stringify(rec2),
    });

    const delivered: string[] = [];
    const deliver = async (rec: { subscriberId: string }) => {
      delivered.push(rec.subscriberId);
      return { ok: true, status: 200 };
    };

    const summary = await runTick({
      redis: fake.redis,
      lock: makeLock(fake),
      deliver,
      fetchImpl: async () => new Response(null, { status: 500 }),
      env: {},
      now: () => NOW,
    });

    assert.equal(summary.deliveries, 2);
    assert.equal(summary.ownerDailyCapDeferred, 1);
    assert.equal(summary.failures, 0);
    assert.equal(delivered.length, 2);
    assert.equal(fake.store.get(dailyCounterKey('account-hash-1', utcDayKey(NOW))), '2');

    const stored1 = JSON.parse(fake.store.get(webhookKey(rec1.subscriberId)) as string);
    const stored2 = JSON.parse(fake.store.get(webhookKey(rec2.subscriberId)) as string);
    assert.equal(stored1.active, true);
    assert.equal(stored1.failureCount ?? 0, 0);
    assert.equal(stored2.active, true);
    assert.equal(stored2.failureCount ?? 0, 0);
  });

  it('stops outbound deliveries when live entitlement downgrades to free (webhookDeliveriesPerDay=0)', async () => {
    const rec = {
      subscriberId: 'wh_lapsed_1',
      ownerTag: 'owner-lapsed',
      quotaTag: 'account-lapsed',
      ownerUserId: 'user-lapsed',
      planKey: 'api_starter',
      dailyDeliveryLimit: 500,
      callbackUrl: 'https://hooks.example.com/lapsed',
      chokepointIds: ['suez'],
      alertThreshold: 60,
      createdAt: '2026-10-17T00:00:00.000Z',
      active: true,
      secret: 'b'.repeat(64),
    };

    const fake = fakeRedis({
      [CHOKEPOINT_STATUS_KEY]: JSON.stringify(CHOKES),
      [ALL_INDEX_KEY]: new Set([rec.subscriberId]),
      [webhookKey(rec.subscriberId)]: JSON.stringify(rec),
    });

    let sentCount = 0;
    const summary = await runTick({
      redis: fake.redis,
      lock: makeLock(fake),
      deliver: async () => {
        sentCount += 1;
        return { ok: true, status: 200 };
      },
      fetchImpl: async (url: string, init?: RequestInit) => {
        assert.equal(String(url), 'https://demo.convex.site/relay/entitlement');
        const headers = init?.headers as Record<string, string>;
        assert.equal(headers.Authorization, 'Bearer delivery-secret');
        return Response.json({ tier: 0, planKey: 'free', webhookSubscriptionsMax: 0, webhookDeliveriesPerDay: 0 });
      },
      env: { CONVEX_URL: 'https://demo.convex.cloud', CONVEX_NOTIFICATION_RELAY_SECRET: 'delivery-secret' },
      now: () => NOW,
    });

    assert.equal(sentCount, 0);
    assert.equal(summary.deliveries, 0);
    assert.equal(summary.ownerDailyCapDeferred, 1);
    assert.equal(summary.failures, 0);
  });

  it('fails closed on /relay/entitlement 401 instead of silently serving a stale snapshot', async () => {
    const rec = {
      subscriberId: 'wh_auth_err_1',
      ownerTag: 'owner-auth-err',
      quotaTag: userWebhookQuotaTag('user-auth-err'),
      ownerUserId: 'user-auth-err',
      planKey: 'api_business',
      dailyDeliveryLimit: 5000,
      callbackUrl: 'https://hooks.example.com/auth-err',
      chokepointIds: ['suez'],
      alertThreshold: 60,
      createdAt: '2026-10-17T00:00:00.000Z',
      active: true,
      secret: 'd'.repeat(64),
    };

    const fake = fakeRedis({
      [CHOKEPOINT_STATUS_KEY]: JSON.stringify(CHOKES),
      [ALL_INDEX_KEY]: new Set([rec.subscriberId]),
      [webhookKey(rec.subscriberId)]: JSON.stringify(rec),
    });

    let sentCount = 0;
    const summary = await runTick({
      redis: fake.redis,
      lock: makeLock(fake),
      deliver: async () => {
        sentCount += 1;
        return { ok: true, status: 200 };
      },
      fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
      env: { CONVEX_URL: 'https://demo.convex.cloud', CONVEX_NOTIFICATION_RELAY_SECRET: 'wrong-secret' },
      now: () => NOW,
    });

    assert.equal(sentCount, 0);
    assert.equal(summary.deliveries, 0);
    assert.equal(summary.ownerDailyCapDeferred, 1);
    assert.equal(summary.failures, 0);
  });

  it('stops v2 API webhook deliveries when an account downgrades from API plan to Pro', async () => {
    const rec = {
      subscriberId: 'wh_downgraded_pro',
      ownerTag: 'owner-pro',
      quotaTag: userWebhookQuotaTag('user-downgraded-pro'),
      ownerUserId: 'user-downgraded-pro',
      planKey: 'api_starter',
      dailyDeliveryLimit: 500,
      callbackUrl: 'https://hooks.example.com/downgraded',
      chokepointIds: ['suez'],
      alertThreshold: 60,
      createdAt: '2026-10-17T00:00:00.000Z',
      active: true,
      secret: 'c'.repeat(64),
    };

    const fake = fakeRedis({
      [CHOKEPOINT_STATUS_KEY]: JSON.stringify(CHOKES),
      [ALL_INDEX_KEY]: new Set([rec.subscriberId]),
      [webhookKey(rec.subscriberId)]: JSON.stringify(rec),
    });

    let sentCount = 0;
    const summary = await runTick({
      redis: fake.redis,
      lock: makeLock(fake),
      deliver: async () => {
        sentCount += 1;
        return { ok: true, status: 200 };
      },
      fetchImpl: async (_url: string, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>;
        assert.equal(headers.Authorization, 'Bearer delivery-secret');
        return Response.json({
          tier: 1,
          planKey: 'pro_monthly',
          webhookSubscriptionsMax: 0,
          webhookDeliveriesPerDay: 25,
        });
      },
      env: { CONVEX_SITE_URL: 'https://convex.test', CONVEX_NOTIFICATION_RELAY_SECRET: 'delivery-secret' },
      now: () => NOW,
    });

    assert.equal(sentCount, 0);
    assert.equal(summary.deliveries, 0);
    assert.equal(summary.ownerDailyCapDeferred, 1);
    assert.equal(summary.failures, 0);
  });
});

describe('notification-relay — per-plan custom webhook daily cap', () => {
  it('shares the exact same daily Redis counter key as shipping-webhook-worker and flags transient Redis errors as unavailable', async () => {
    const originalEnv = { ...process.env };
    const originalFetch = globalThis.fetch;
    const originalLoad = (Module as unknown as { _load: (...args: unknown[]) => unknown })._load;
    const redisStore = new Map<string, string>();
    const relayModulePath = require.resolve('../scripts/notification-relay.cjs');
    delete require.cache[relayModulePath];

    process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
    process.env.CONVEX_SITE_URL = 'https://convex.test';
    process.env.RELAY_SHARED_SECRET = 'sec';
    process.env.CONVEX_URL ??= 'https://stub.convex.cloud';
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET ??= 'stub-secret';

    (Module as unknown as { _load: (...args: unknown[]) => unknown })._load = function patchedLoad(
      request: unknown,
      parent: unknown,
      ...rest: unknown[]
    ) {
      if (request === 'resend') return { Resend: class {} };
      if (request === 'convex/browser') return { ConvexHttpClient: class { async query() {} } };
      return originalLoad.call(this, request, parent, ...rest);
    };

    let failEval = false;
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === 'https://convex.test/relay/entitlement') {
          return Response.json({ tier: 2, planKey: 'api_starter', webhookSubscriptionsMax: 5, webhookDeliveriesPerDay: 500 });
        }
        if (url.startsWith('https://upstash.test/')) {
          const parts = url.slice('https://upstash.test/'.length).split('/').map(decodeURIComponent);
          const [verb, key, value] = parts;
          if (verb === 'GET') return Response.json({ result: redisStore.get(key!) ?? null });
          if (verb === 'SET') {
            redisStore.set(key!, value!);
            return Response.json({ result: 'OK' });
          }
        }
        if (url === 'https://upstash.test') {
          if (failEval) return new Response('unavailable', { status: 503 });
          const [verb, ...args] = JSON.parse(String(init?.body));
          if (verb === 'EVAL') {
            const key = String(args[2]);
            const limit = Number(args[3]);
            const current = Number(redisStore.get(key) ?? '0');
            if (current >= limit) return Response.json({ result: 0 });
            const nextVal = current + 1;
            redisStore.set(key, String(nextVal));
            return Response.json({ result: nextVal });
          }
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      const relay = require('../scripts/notification-relay.cjs');
      const nowMs = Date.parse('2026-10-17T12:00:00Z');
      const sharedKey = dailyCounterKey(userWebhookQuotaTag('starter-user-shared'), utcDayKey(nowMs));
      // Simulate 499 deliveries already consumed by shipping-webhook-worker.
      redisStore.set(sharedKey, '499');

      const lastAllowed = await relay.tryReserveRelayWebhookSlot('starter-user-shared', 2, nowMs);
      assert.equal(lastAllowed.allowed, true);
      assert.equal(lastAllowed.unavailable, false);
      assert.equal(lastAllowed.count, 500);

      const exhausted = await relay.tryReserveRelayWebhookSlot('starter-user-shared', 2, nowMs);
      assert.equal(exhausted.allowed, false);
      assert.equal(exhausted.unavailable, false);

      failEval = true;
      const transient = await relay.tryReserveRelayWebhookSlot('starter-user-shared', 2, nowMs);
      assert.equal(transient.allowed, false);
      assert.equal(transient.unavailable, true);
    } finally {
      (Module as unknown as { _load: (...args: unknown[]) => unknown })._load = originalLoad;
      delete require.cache[relayModulePath];
      globalThis.fetch = originalFetch;
      process.env = originalEnv;
    }
  });
  it('caps Pro custom webhook deliveries at 25/UTC day using live entitlement response', async () => {
    const originalEnv = { ...process.env };
    const originalFetch = globalThis.fetch;
    const originalLoad = (Module as unknown as { _load: (...args: unknown[]) => unknown })._load;
    const redisStore = new Map<string, string>();
    const relayModulePath = require.resolve('../scripts/notification-relay.cjs');
    delete require.cache[relayModulePath];

    process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
    process.env.CONVEX_SITE_URL = 'https://convex.test';
    process.env.RELAY_SHARED_SECRET = 'sec';
    process.env.CONVEX_URL ??= 'https://stub.convex.cloud';
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET ??= 'stub-secret';

    (Module as unknown as { _load: (...args: unknown[]) => unknown })._load = function patchedLoad(
      request: unknown,
      parent: unknown,
      ...rest: unknown[]
    ) {
      if (request === 'resend') return { Resend: class {} };
      if (request === 'convex/browser') return { ConvexHttpClient: class { async query() {} } };
      return originalLoad.call(this, request, parent, ...rest);
    };

    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === 'https://convex.test/relay/entitlement') {
          return Response.json({ tier: 1, planKey: 'pro_monthly', webhookDeliveriesPerDay: 25 });
        }
        if (url.startsWith('https://upstash.test/')) {
          const parts = url.slice('https://upstash.test/'.length).split('/').map(decodeURIComponent);
          const [verb, key, value] = parts;
          if (verb === 'GET') return Response.json({ result: redisStore.get(key!) ?? null });
          if (verb === 'SET') {
            redisStore.set(key!, value!);
            return Response.json({ result: 'OK' });
          }
        }
        if (url === 'https://upstash.test') {
          const [verb, ...args] = JSON.parse(String(init?.body));
          if (verb === 'EVAL') {
            const key = String(args[2]);
            const limit = Number(args[3]);
            const current = Number(redisStore.get(key) ?? '0');
            if (current >= limit) return Response.json({ result: 0 });
            const nextVal = current + 1;
            redisStore.set(key, String(nextVal));
            return Response.json({ result: nextVal });
          }
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      const relay = require('../scripts/notification-relay.cjs');
      const nowMs = Date.parse('2026-10-17T12:00:00Z');
      for (let i = 1; i <= 25; i += 1) {
        const res = await relay.tryReserveRelayWebhookSlot('pro-user-1', 1, nowMs);
        assert.equal(res.allowed, true, `delivery #${i} should be allowed`);
        assert.equal(res.limit, 25);
        assert.equal(res.count, i);
      }
      const blocked = await relay.tryReserveRelayWebhookSlot('pro-user-1', 1, nowMs);
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.limit, 25);
    } finally {
      (Module as unknown as { _load: (...args: unknown[]) => unknown })._load = originalLoad;
      delete require.cache[relayModulePath];
      globalThis.fetch = originalFetch;
      process.env = originalEnv;
    }
  });
});
