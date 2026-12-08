/**
 * set-quiet-hours flushes the held batch only when the save abandons
 * batch_on_wake. A save that omits quietHoursOverride keeps the stored
 * override (convex/alertRules.ts setQuietHoursForUser), so it must not flush:
 * the relay delivers held alerts at once, inside the user's quiet window.
 *
 * Run: node --import tsx --test tests/notification-channels-quiet-hours-flush.test.mts
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

const originalEnv = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

async function installDeps() {
  process.env.CONVEX_SITE_URL = 'https://convex.test';
  process.env.CONVEX_TENANT_RELAY_SECRET = 'relay-secret';
  process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-token';
  const mod = await import(`../api/notification-channels.ts?test=${Date.now()}-${Math.random()}`);
  const flushes: string[] = [];
  mod.__setNotificationChannelsDepsForTests({
    validateBearerToken: async () => ({ valid: true, userId: 'user_quiet' }),
    getEntitlements: async () => ({
      planKey: 'pro_monthly',
      features: { tier: 1, apiAccess: false, apiRateLimit: 0, maxDashboards: 3, prioritySupport: false, exportFormats: ['csv'], mcpAccess: false },
      validUntil: Date.now() + 86_400_000,
    }),
    checkScopedRateLimit: async () => ({ allowed: true, limit: 30, reset: 0, degraded: false }),
    fetch: async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/lpush/') && decodeURIComponent(url).includes('flush_quiet_held')) flushes.push(url);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  return { mod, flushes };
}

async function save(body: Record<string, unknown>): Promise<string[]> {
  const { mod, flushes } = await installDeps();
  const pending: Array<Promise<unknown>> = [];
  const res = await mod.default(new Request('https://worldmonitor.app/api/notification-channels', {
    method: 'POST',
    headers: { Origin: 'https://worldmonitor.app', Authorization: 'Bearer clerk-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set-quiet-hours', variant: 'full', ...body }),
  }), { waitUntil: (p: Promise<unknown>) => { pending.push(p); } });
  assert.equal(res.status, 200);
  await Promise.all(pending);
  return flushes;
}

describe('/api/notification-channels set-quiet-hours held-batch flush', () => {
  it('a save that omits the override keeps batching and does not flush', async () => {
    assert.equal((await save({ quietHoursEnabled: true, quietHoursStart: 0 })).length, 0);
  });

  it('a save that keeps batch_on_wake does not flush', async () => {
    assert.equal((await save({ quietHoursEnabled: true, quietHoursOverride: 'batch_on_wake' })).length, 0);
  });

  it('switching the override away from batch_on_wake flushes', async () => {
    assert.equal((await save({ quietHoursEnabled: true, quietHoursOverride: 'critical_only' })).length, 1);
  });

  it('turning quiet hours off flushes, with or without an override', async () => {
    assert.equal((await save({ quietHoursEnabled: false })).length, 1);
    assert.equal((await save({ quietHoursEnabled: false, quietHoursOverride: 'batch_on_wake' })).length, 1);
  });
});
