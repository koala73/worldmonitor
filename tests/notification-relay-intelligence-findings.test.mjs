/**
 * Intelligence findings (#11687) reach every channel of a rule that opted in,
 * and nothing else. Drives the REAL processEvent from
 * scripts/notification-relay.cjs with the loader and network stubs of
 * notification-relay-orbital-scope.test.mjs and
 * notification-relay-delivery-failure.test.mjs.
 */

import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';

import { findingEvent } from '../scripts/seed-intelligence-findings.mjs';

const require = createRequire(import.meta.url);

process.env.UPSTASH_REDIS_REST_URL ??= 'https://stub.upstash.io';
process.env.UPSTASH_REDIS_REST_TOKEN ??= 'stub-token';
process.env.CONVEX_URL ??= 'https://stub.convex.cloud';
process.env.CONVEX_NOTIFICATION_RELAY_SECRET ??= 'stub-secret';
process.env.TELEGRAM_BOT_TOKEN ??= 'stub-bot-token';
process.env.RESEND_API_KEY ??= 'stub-resend';
process.env.NOTIFICATION_ENCRYPTION_KEY ??= Buffer.alloc(32, 8).toString('base64');

let sent = [];
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, ...rest) {
  if (request === 'resend') {
    return { Resend: class { emails = { send: async (msg) => { sent.push(['email', msg.to]); return { data: { id: 'email-1' }, error: null }; } }; } };
  }
  if (request === 'convex/browser') return { ConvexHttpClient: class { async query() {} } };
  return originalLoad.call(this, request, parent, ...rest);
};

const ssrf = require('../scripts/lib/notification-webhook-ssrf.cjs');
const originalSafe = ssrf.assertNotificationWebhookDeliveryUrlSafe;
const originalPost = ssrf.postJsonWithPinnedAddress;
ssrf.assertNotificationWebhookDeliveryUrlSafe = async (url) => ({ url, resolvedAddresses: ['93.184.216.34'] });
ssrf.postJsonWithPinnedAddress = async (url) => {
  sent.push(['slack', String(url)]);
  return { status: 200, ok: true };
};

let relay;
let encrypt;
let originalFetch;
before(() => {
  relay = require('../scripts/notification-relay.cjs');
  ({ encrypt } = require('../scripts/lib/crypto.cjs'));
  originalFetch = globalThis.fetch;
});
afterEach(() => { globalThis.fetch = originalFetch; });
after(() => {
  Module._load = originalLoad;
  ssrf.assertNotificationWebhookDeliveryUrlSafe = originalSafe;
  ssrf.postJsonWithPinnedAddress = originalPost;
});

let seq = 0;
function finding(overrides = {}) {
  seq += 1;
  return findingEvent({
    findingId: `finding-${seq}`,
    findingType: 'triangulation',
    edition: 'full',
    title: 'Intel Triangulation',
    description: `Wire + Gov + Intel aligned: "Story ${seq}..."`,
    confidence: 0.9,
    severity: 'critical',
    detectedAt: Date.now(),
    ...overrides,
  });
}

const rule = (userId, overrides = {}) => ({
  userId, digestMode: 'realtime', eventTypes: ['intelligence_finding'], sensitivity: 'critical', countries: [], tickers: [],
  channels: ['telegram'], variant: 'full', ...overrides,
});

function channelsFor(userId) {
  return [
    { channelType: 'telegram', verified: true, telegramOwnership: 'verified_callback', chatId: `chat-${userId}` },
    { channelType: 'slack', verified: true, webhookEnvelope: encrypt("https://hooks.slack.com/services/T123/B456/secret") },
    { channelType: 'email', verified: true, emailOwnership: 'verified_account', email: `${userId}@example.com` },
  ];
}

/** Every delivery as [channel, target]. */
async function deliveries(rules, event) {
  sent = [];
  const silence = [console.log, console.warn, console.error];
  if (!process.env.DEBUG_FINDINGS) console.log = console.warn = console.error = () => {};
  globalThis.fetch = async (url, init) => {
    const parsed = new URL(String(url));
    const path = parsed.pathname;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    if (path.includes('/relay/enabled-rules')) return { ok: true, json: async () => rules };
    if (path.includes('/relay/entitlement')) return { ok: true, json: async () => ({ tier: 1 }) };
    if (path.includes('/relay/channels')) {
      const wanted = body?.deliveryChannels;
      return { ok: true, json: async () => channelsFor(body?.userId).filter((c) => !wanted || wanted.includes(c.channelType)) };
    }
    if (parsed.hostname === 'api.telegram.org') {
      sent.push(['telegram', body?.chat_id]);
      return { status: 200, ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
    }
    if (path.endsWith('/pipeline')) return { ok: true, json: async () => [] };
    if (String(url).includes('/SET/')) return { ok: true, json: async () => ({ result: 'OK' }) };
    return { ok: true, json: async () => ({ result: null }) };
  };
  try {
    await relay.processEvent(event);
  } finally {
    [console.log, console.warn, console.error] = silence;
  }
  return sent.map(([channel]) => channel).sort();
}

describe('intelligence_finding delivery', () => {
  it('reaches every channel the opted-in rule lists', async () => {
    const rules = [rule('user-1', { channels: ['slack', 'email', 'telegram'] })];
    assert.deepEqual(await deliveries(rules, finding()), ['email', 'slack', 'telegram']);
  });

  it('reaches no rule that did not opt in, including a broadcast rule with no event types', async () => {
    assert.deepEqual(await deliveries([rule('user-1', { eventTypes: ['rss_alert'] })], finding()), []);
    assert.deepEqual(await deliveries([rule('user-1', { eventTypes: [] })], finding()), []);
  });

  it('a military finding reaches every listed channel, and its country does not narrow who gets it', async () => {
    const presence = finding({ findingType: 'foreign_presence', title: '🚨 Russia Military in Baltic Region', countryCode: 'RU' });
    assert.equal(presence.payload.countryCode, 'RU');
    assert.deepEqual(await deliveries([rule('user-1', { channels: ['slack', 'email', 'telegram'] })], presence), ['email', 'slack', 'telegram']);
    assert.deepEqual(await deliveries([rule('user-1', { countries: ['UA'] })], presence), ['telegram']);
  });

  it('two distinct findings of the same type both deliver', async () => {
    const rules = [rule('user-1')];
    assert.deepEqual(await deliveries(rules, finding()), ['telegram']);
    assert.deepEqual(await deliveries(rules, finding()), ['telegram']);
  });

  it("keeps the rule's sensitivity: a realtime rule does not get a non-critical finding", async () => {
    assert.deepEqual(await deliveries([rule('user-1')], finding({ severity: 'high', confidence: 0.8 })), []);
  });

  it('a rule for another edition receives nothing', async () => {
    assert.deepEqual(await deliveries([rule('user-1', { variant: 'tech' })], finding()), []);
  });

  it("keeps the rule's quiet hours: silence_all stops a critical finding that otherwise delivers", async () => {
    const hour = new Date().getUTCHours();
    const quiet = { quietHoursStart: hour, quietHoursEnd: (hour + 2) % 24, quietHoursTimezone: 'UTC', quietHoursOverride: 'silence_all' };
    assert.deepEqual(await deliveries([rule('user-1', { ...quiet, quietHoursEnabled: false })], finding()), ['telegram']);
    assert.deepEqual(await deliveries([rule('user-1', { ...quiet, quietHoursEnabled: true })], finding()), []);
    assert.deepEqual(await deliveries([rule('user-1', { ...quiet, quietHoursEnabled: true, quietHoursOverride: 'critical_only' })], finding()), ['telegram']);
  });

  it('tags web pushes per finding, so a second finding does not replace the first notification', () => {
    const first = finding();
    const second = finding();
    assert.equal(relay.webPushTagFor(first, 'u1'), `intelligence_finding:${first.payload.findingId}:u1`);
    assert.notEqual(relay.webPushTagFor(first, 'u1'), relay.webPushTagFor(second, 'u1'));
  });
});
