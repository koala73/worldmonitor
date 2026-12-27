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

  it('recognises production through default ports and host casing', () => {
    assert.match(
      warmPingSkipReason({ API_BASE_URL: 'https://api.worldmonitor.app:443' }),
      /would answer 401/,
    );
    assert.match(
      warmPingSkipReason({ API_BASE_URL: 'HTTPS://API.WorldMonitor.App' }),
      /would answer 401/,
    );
  });

  it('refuses to send the relay key over cleartext HTTP to a remote host', () => {
    assert.match(
      warmPingSkipReason({
        API_BASE_URL: 'http://gateway.example',
        WORLDMONITOR_RELAY_KEY: 'relay-key',
      }),
      /cleartext HTTP/,
    );
  });

  it('keeps keyed local and Compose HTTP targets working', () => {
    for (const base of [
      'http://worldmonitor:8080',
      'http://localhost:3000',
      'http://127.0.0.1:8080',
      'https://gateway.example',
    ]) {
      assert.equal(warmPingSkipReason({ API_BASE_URL: base, WORLDMONITOR_RELAY_KEY: 'relay-key' }), null);
    }
  });

  it('rejects a base URL that is not absolute', () => {
    assert.match(warmPingSkipReason({ API_BASE_URL: 'gateway.example' }), /not a valid absolute URL/);
  });
});
