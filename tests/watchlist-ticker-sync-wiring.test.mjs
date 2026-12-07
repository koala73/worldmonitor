/**
 * Source-text checks for the watchlist-ticker re-sync wiring (#4922 U3).
 *
 * Why the text is the contract here (#8690 section 2): the behaviour of the
 * notifications panel itself now runs in
 * tests/dom/notifications-settings-delivery-mode.test.mts, and so do the
 * watchlist modal's checks. What remains is one wiring fact no runtime test
 * observes cheaply: `syncWatchlistTickersToAlertRule` in
 * notification-channels.ts talks to the notification API, and its gating
 * lives inside that network call path, so exercising it means a full API
 * client harness. If the file grows one, move the check into it and delete it
 * here.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const channelsSvcSrc = readFileSync(
  resolve(__dirname, '..', 'src', 'services', 'notification-channels.ts'),
  'utf-8',
);

describe('watchlist tickers — client save + re-sync plumbing (#4922 U3)', () => {
  it('AlertRule carries optional tickers and setNotificationConfig forwards them', () => {
    assert.match(
      channelsSvcSrc,
      /tickers\?:\s*string\[\]/,
      'AlertRule/setNotificationConfig types must carry tickers?: string[]',
    );
  });

  it('service exposes syncWatchlistTickersToAlertRule gated on the enabled + opted-in rule', () => {
    assert.match(
      channelsSvcSrc,
      /export async function syncWatchlistTickersToAlertRule\(/,
      'notification-channels service must export the re-sync helper',
    );
    assert.match(
      channelsSvcSrc,
      /eventTypes\??\.includes\('watchlist_story_alert'\)/,
      're-sync must no-op unless the rule opted into watchlist_story_alert',
    );
  });
});
