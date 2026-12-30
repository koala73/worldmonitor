// RELAY_NOTIFICATIONS_ENABLED=false (#12779): an install without a notification
// worker must not fill wm:events:queue, and a skipped alert must not advance the
// state that decides what alerts after the switch is turned back on.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import { publishWatchlistNotificationEvent } from '../scripts/lib/watchlist-story-scan.mjs';
import { enqueueTripwireTriggeredEvent } from '../scripts/seed-investigations.mjs';
import { redisSiteAlerts } from '../scripts/seed-orbital-sites.mjs';
import { publishLevelAlerts } from '../scripts/seed-reservoir-levels.mjs';

const saved = process.env.RELAY_NOTIFICATIONS_ENABLED;
const realFetch = globalThis.fetch;
let requests;
beforeEach(() => {
  requests = [];
  globalThis.fetch = async (url, init) => { requests.push(init?.body ?? String(url)); return Response.json({ result: null }); };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (saved === undefined) delete process.env.RELAY_NOTIFICATIONS_ENABLED;
  else process.env.RELAY_NOTIFICATIONS_ENABLED = saved;
});

const creds = { url: 'https://redis.invalid', restUrl: 'https://redis.invalid', token: 'test-token' };
const RESERVOIR = { id: 'r1', name: 'Lake Test', country: 'EG', latest: { date: '2026-09-14', levelM: 160.2 } };

// Each runs one publisher and returns how many Redis commands it sent.
const PUBLISHERS = {
  watchlist: async () => {
    const commands = [];
    await publishWatchlistNotificationEvent(
      { eventType: 'watchlist_story_alert', severity: 'high', payload: { title: 'Story', tickers: ['AAPL'] } },
      { upstashRest: async (...command) => { commands.push(command); return command[0] === 'SET' ? 'OK' : 1; }, logger: {} },
    );
    return commands.length;
  },
  tripwire: async () => {
    const commands = [];
    await enqueueTripwireTriggeredEvent(
      { investigationId: 'inv-1', title: 'Test', countryIso2: 'EG' }, { coalesceKey: 'tripwire:inv-1:1' }, 0, creds,
      { redisEval: async (...args) => { commands.push(args); return 'OK'; } },
    );
    return commands.length;
  },
  orbital: async () => {
    await redisSiteAlerts({ credentials: () => creds, publish: async () => ({ enqueued: true }) })([{ siteId: 's1' }], { shadow: false });
    return requests.length;
  },
  reservoir: async () => {
    await publishLevelAlerts({ reservoirs: [RESERVOIR] }, creds, async () => ({ enqueued: true }));
    return requests.length;
  },
};

for (const [name, publish] of Object.entries(PUBLISHERS)) {
  test(`${name} alerts touch Redis only when notifications are enabled`, async () => {
    process.env.RELAY_NOTIFICATIONS_ENABLED = 'false';
    assert.equal(await publish(), 0, 'disabled: no queue write, claim or alert state');
    delete process.env.RELAY_NOTIFICATIONS_ENABLED;
    assert.ok(await publish() > 0, 'enabled: the same call reaches Redis');
  });
}
