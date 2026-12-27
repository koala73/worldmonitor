import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WARM_PING_API_BASE,
  resolveWarmPingApiBase,
  warmPingSkipReason,
} from '../scripts/lib/warm-ping-api.mjs';

describe('warm-ping API target', () => {
  it('defaults to production and honours API_BASE_URL', () => {
    assert.equal(resolveWarmPingApiBase({}), DEFAULT_WARM_PING_API_BASE);
    assert.equal(resolveWarmPingApiBase({ API_BASE_URL: '  http://localhost:3000/  ' }), 'http://localhost:3000');
    assert.equal(resolveWarmPingApiBase({ API_BASE_URL: 'https://gateway.example/api/' }), 'https://gateway.example/api');
  });

  it('skips production warm-pings without a relay key', () => {
    assert.match(warmPingSkipReason({}), /WORLDMONITOR_RELAY_KEY is not set/);
    assert.match(warmPingSkipReason({ WORLDMONITOR_RELAY_KEY: '   ' }), /would answer 401/);
    assert.equal(warmPingSkipReason({ WORLDMONITOR_RELAY_KEY: 'relay-key' }), null);
    assert.equal(warmPingSkipReason({ API_BASE_URL: 'http://localhost:3000' }), null);
  });
});