/**
 * The client half of the watchlist story-alert scope sync: the real
 * notification-channels service with its transport stubbed.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  __setNotificationChannelsClientDepsForTests,
  saveWatchlistAlertScope,
  syncWatchlistTickersToAlertRule,
} from '../src/services/notification-channels.ts';

function installTransport(responses: unknown[]) {
  const calls: Array<{ method: string; body: unknown }> = [];
  let i = 0;
  __setNotificationChannelsClientDepsForTests({
    getClerkToken: async () => 'token-abc',
    getCurrentClerkUser: () => ({ id: 'user_1' }) as never,
    fetch: (async (_path: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const body = responses[Math.min(i, responses.length - 1)];
      i += 1;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as never,
    sleep: async () => {},
  });
  return calls;
}

const opted = (over: Record<string, unknown> = {}) => ({
  channels: [],
  alertRules: [{ variant: 'full', enabled: true, eventTypes: ['watchlist_story_alert'], tickers: ['NVDA'], ...over }],
});

afterEach(() => __setNotificationChannelsClientDepsForTests(null));

describe('saveWatchlistAlertScope', () => {
  for (const [body, stored] of [
    [{ ok: true, tickers: ['msft', 'NVDA', 'bad ticker'] }, ['MSFT', 'NVDA']],
    [{ ok: true, tickers: null }, null],
    [{ ok: true }, null],
  ] as const) {
    it(`returns the stored scope ${JSON.stringify(stored)} for ${JSON.stringify(body)}`, async () => {
      const calls = installTransport([body]);
      assert.deepEqual(await saveWatchlistAlertScope({ variant: 'full', tickers: ['NVDA'], expectedWatchlistTickers: [] }, 'user_1'), stored);
      assert.deepEqual(calls[0]?.body, { action: 'sync-watchlist-tickers', variant: 'full', tickers: ['NVDA'], expectedWatchlistTickers: [] });
    });
  }
});

describe('syncWatchlistTickersToAlertRule', () => {
  const preferences = { catalogSelection: ['MSFT'], entries: [{ symbol: 'PLTR' }] };

  it('writes the watchlist scope to an enabled opted-in rule', async () => {
    const calls = installTransport([opted(), { ok: true, tickers: ['PLTR', 'MSFT'] }]);
    await syncWatchlistTickersToAlertRule(preferences, 'user_1');
    assert.deepEqual(calls.map((call) => call.method), ['GET', 'POST']);
    assert.deepEqual(calls[1]?.body, { action: 'sync-watchlist-tickers', variant: 'full', tickers: ['PLTR', 'MSFT'] });
  });

  for (const [scenario, data] of [
    ['a disabled rule', opted({ enabled: false })],
    ['a rule without watchlist alerts', opted({ eventTypes: [] })],
    ['an unchanged scope', opted({ tickers: ['msft', 'PLTR'] })],
  ] as const) {
    it(`leaves ${scenario} alone`, async () => {
      const calls = installTransport([data]);
      await syncWatchlistTickersToAlertRule(preferences, 'user_1');
      assert.deepEqual(calls.map((call) => call.method), ['GET']);
    });
  }
});
