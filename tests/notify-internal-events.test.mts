import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isInternalNotifyEventType } from '../api/notify.ts';

describe('/api/notify reserved event types', () => {
  it('reserves relay-control and digest-produced watchlist event types', () => {
    assert.equal(isInternalNotifyEventType('flush_quiet_held'), true);
    assert.equal(isInternalNotifyEventType('channel_welcome'), true);
    assert.equal(isInternalNotifyEventType('watchlist_story_alert'), true);
  });

  it('reserves the relay-produced chokepoint disruption event (#9217)', () => {
    assert.equal(isInternalNotifyEventType('chokepoint_disruption'), true);
  });

  it('reserves the relay-produced national air traffic collapse event', () => {
    assert.equal(isInternalNotifyEventType('aviation_traffic_collapse'), true);
  });

  it('reserves the seeder-produced investigation tripwire triggered event', () => {
    assert.equal(isInternalNotifyEventType('investigation_tripwire_triggered'), true);
  });

  it('does not reserve ordinary user-publishable event types', () => {
    assert.equal(isInternalNotifyEventType('rss_alert'), false);
    assert.equal(isInternalNotifyEventType('market_alert'), false);
  });
});
