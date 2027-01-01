// The relay serves the users of one event at the same time, up to a bound.
// These tests drive the real processEvent against an in-memory Redis, Convex,
// Resend and Telegram, and pin what must not change with the concurrency: one
// user's rules stay in order, claims stay exactly-once, a throw ends the event
// where a plain loop would, and only one user at a time is claimed but unsent.
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import Module, { createRequire } from 'node:module';
import { COMPARE_AND_DELETE_SCRIPT } from '../scripts/shared/compare-and-delete-script.cjs';

const require = createRequire(import.meta.url);
const savedEnv = { ...process.env };
const savedFetch = globalThis.fetch;
Object.assign(process.env, {
  UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'test',
  CONVEX_URL: 'https://convex.test', CONVEX_SITE_URL: 'https://convex.test',
  CONVEX_NOTIFICATION_RELAY_SECRET: 'test', RESEND_API_KEY: 'test', TELEGRAM_BOT_TOKEN: 'test',
  NOTIFICATION_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString('base64'),
});
delete process.env.OPENROUTER_API_KEY;

const LATENCY_MS = 5;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let world;
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'resend') {
    return { Resend: class { emails = { send: (payload) => atProvider(async () => {
      await wait(LATENCY_MS);
      world.sent.push(payload.to);
      return { data: { id: 'x' } };
    }) }; } };
  }
  return originalLoad.call(this, request, ...rest);
};
const ssrf = require('../scripts/lib/notification-webhook-ssrf.cjs');
const { assertNotificationWebhookDeliveryUrlSafe, postJsonWithPinnedAddress } = ssrf;
ssrf.assertNotificationWebhookDeliveryUrlSafe = async (url) => ({ url, resolvedAddresses: ['93.184.216.34'] });
ssrf.postJsonWithPinnedAddress = async () => {
  await wait(LATENCY_MS);
  return { ok: true, status: 200 };
};
async function atProvider(send) {
  world.requests += 1;
  world.openRequests += 1;
  world.peakRequests = Math.max(world.peakRequests, world.openRequests);
  try { return await send(); } finally { world.openRequests -= 1; }
}
const relay = require('../scripts/notification-relay.cjs');
const { encrypt } = require('../scripts/lib/crypto.cjs');

after(() => {
  Module._load = originalLoad;
  Object.assign(ssrf, { assertNotificationWebhookDeliveryUrlSafe, postJsonWithPinnedAddress });
  globalThis.fetch = savedFetch;
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

function redis(command) {
  const [name, key, value] = command;
  world.redis.push(command);
  switch (String(name).toUpperCase()) {
    case 'SET':
      if (command.includes('NX') && world.keys.has(key)) return null;
      if (command.includes('XX') && !world.keys.has(key)) return null;
      world.keys.set(key, value);
      world.peakClaimedUnsent = Math.max(world.peakClaimedUnsent, claimedUnsent());
      world.peakClaimedUnheld = Math.max(world.peakClaimedUnheld, claims() - commands('RPUSH').length);
      return 'OK';
    case 'GET': return key.startsWith('relay:entitlement:') ? '1' : world.keys.get(key) ?? null;
    case 'MGET': return command.slice(1).map((name) => world.keys.get(name) ?? null);
    case 'EVAL':
      if (value !== '1' || command[1] !== COMPARE_AND_DELETE_SCRIPT) return null;
      if (world.keys.get(command[3]) !== command[4]) return 0;
      world.keys.delete(command[3]);
      return 1;
    case 'RPUSH': case 'LPUSH': return 1;
    default: return null;
  }
}

beforeEach(() => {
  world = {
    rules: [], keys: new Map(), redis: [], sent: [], requests: 0, openRequests: 0, peakRequests: 0,
    peakClaimedUnsent: 0, peakClaimedUnheld: 0,
    channelCalls: [], inFlight: new Map(), peakUsers: 0, peakPerUser: 0, channelsDown: false, brokenUser: null,
    telegramRefuses: () => false,
  };
  relay.__resetBlockedLinkCacheForTests();
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.telegram.org') {
      const chatId = JSON.parse(init.body).chat_id;
      return atProvider(async () => {
        const refused = world.telegramRefuses();
        await wait(LATENCY_MS);
        if (refused) return Response.json({ ok: false, parameters: { retry_after: 0 } }, { status: 429 });
        world.sent.push(chatId);
        return Response.json({ ok: true, result: { message_id: 1 } });
      });
    }
    if (url.hostname === 'redis.test') {
      const body = init?.body ? JSON.parse(init.body) : url.pathname.slice(1).split('/').map(decodeURIComponent);
      if (Array.isArray(body[0])) return Response.json(body.map((command) => ({ result: redis(command) })));
      await wait(LATENCY_MS);
      return Response.json({ result: redis(body) });
    }
    if (url.pathname === '/relay/enabled-rules') return Response.json(world.rules);
    if (url.pathname === '/relay/channels') {
      const { userId, deliveryChannels } = JSON.parse(init.body);
      world.channelCalls.push({ userId, channels: deliveryChannels, claimed: claims(userId) > 0 });
      world.inFlight.set(userId, (world.inFlight.get(userId) ?? 0) + 1);
      world.peakUsers = Math.max(world.peakUsers, world.inFlight.size);
      world.peakPerUser = Math.max(world.peakPerUser, world.inFlight.get(userId));
      await wait(LATENCY_MS);
      world.onChannels?.();
      const left = world.inFlight.get(userId) - 1;
      if (left) world.inFlight.set(userId, left); else world.inFlight.delete(userId);
      if (world.channelsDown) return new Response('down', { status: 503 });
      if (userId === world.brokenUser) return Response.json({ not: 'a list' });
      return Response.json([
        { channelType: 'telegram', verified: true, telegramOwnership: 'verified_callback', chatId: userId },
        { channelType: 'email', verified: true, emailOwnership: 'verified_account', email: userId },
        { channelType: 'discord', verified: true, webhookEnvelope: encrypt('https://discord.com/api/webhooks/1/token') },
      ]);
    }
    return Response.json({ ok: true });
  };
});

const rule = (userId, extra = {}) => ({
  userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', channels: ['telegram'], variant: 'full', ...extra,
});
const event = (title, extra = {}) => ({
  eventType: 'rss_alert', severity: 'critical', payload: { title, source: 'Reuters', importanceScore: 90 }, ...extra,
});
const commands = (name) => world.redis.filter(([command]) => command === name);
const claims = (userId = '') => [...world.keys.keys()].filter((key) => key.startsWith(`wm:notif:dedup:${userId && `${userId}:`}`)).length;
async function outcome() {
  await relay.drainShadowLog(1000);
  return JSON.parse(commands('ZADD').at(-1)[3]).outcome;
}

test('users are served at the same time, at most five, and each is sent the alert once', async () => {
  world.rules = Array.from({ length: 25 }, (_, i) => rule(`u${i}`));
  await relay.processEvent(event('fan-out'));
  assert.equal(world.peakUsers, 5);
  assert.deepEqual([...world.sent].sort(), world.rules.map((r) => r.userId).sort());
  assert.deepEqual(await outcome(), { matched: 25, sent: 25 });
  await relay.processEvent(event('fan-out'));
  assert.equal(world.sent.length, 25, 'a repeat of the event finds every claim');
  assert.deepEqual(await outcome(), { matched: 25, dedup: 25 });
});

test("one user's rules run one by one in list order", async () => {
  const variants = ['full', 'tech', 'finance'];
  world.rules = variants.flatMap((variant) => ['a', 'b', 'c'].map((userId) => rule(userId, { variant })));
  await relay.processEvent(event('several editions'));
  assert.deepEqual([...world.sent].sort(), ['a', 'b', 'c'], 'the first rule claims the alert, the others find the claim');
  assert.deepEqual(await outcome(), { matched: 9, sent: 3, dedup: 6 });

  // Each released claim lets the next rule try, and its channels name the rule.
  const order = [['telegram'], ['email'], ['discord']];
  world.rules = order.flatMap((channels, i) => ['a', 'b', 'c'].map((userId) => rule(userId, { variant: variants[i], channels })));
  world.channelsDown = true;
  world.channelCalls = [];
  await relay.processEvent(event('several editions, no channels', { channelsFetchAttempts: 5 }));
  for (const userId of ['a', 'b', 'c']) {
    assert.deepEqual(world.channelCalls.filter((call) => call.userId === userId).map((call) => call.channels), order);
  }
  assert.equal(world.peakPerUser, 1);
});

test('a user is claimed only once their channels are read, so a kill during the read loses no claim', async () => {
  world.rules = ['a', 'b', 'c'].map((userId) => rule(userId));
  await relay.processEvent(event('claimed late'));
  assert.deepEqual(world.channelCalls.map((call) => call.claimed), [false, false, false]);
  assert.equal(claims(), 3);
  await relay.processEvent(event('claimed late'));
  assert.equal(world.channelCalls.length, 3, 'a repeat reads no channels');
  assert.equal(world.sent.length, 3);
});

test('a claim that appears after the event started still stops a second send', async () => {
  world.rules = [rule('a')];
  world.onChannels = () => world.keys.set([...world.redis].find(([name]) => name === 'MGET')[1], 'other-worker');
  await relay.processEvent(event('claimed elsewhere'));
  assert.deepEqual(world.sent, []);
  assert.deepEqual(await outcome(), { matched: 1, dedup: 1 });
});

test('a Convex outage leaves no claim and puts the event back once', async () => {
  world.rules = Array.from({ length: 25 }, (_, i) => rule(`u${i}`));
  world.channelsDown = true;
  await relay.processEvent(event('outage'));
  assert.equal(claims(), 0);
  assert.equal(commands('LPUSH').length, 1);
  const requeued = JSON.parse(commands('LPUSH')[0][2]);
  assert.equal(requeued.channelsFetchAttempts, 1);
  assert.deepEqual(await outcome(), { matched: 25, channelsRequeued: 25 });
  world.channelsDown = false;
  await relay.processEvent(requeued);
  assert.equal(new Set(world.sent).size, 25);
  assert.equal(world.sent.length, 25);
});

test('a throw ends the event after the rules listed before it, without a requeue', async () => {
  // u3's channel list is malformed, which throws. In a plain loop u0's second
  // rule comes first and runs; u3's second rule and the later users do not.
  world.rules = [
    rule('u0', { channels: ['email'] }), rule('u1'), rule('u2'), rule('u0', { variant: 'tech' }),
    rule('u3'), rule('u3', { variant: 'tech' }),
    ...Array.from({ length: 40 }, (_, i) => rule(`late${i}`)),
  ];
  world.brokenUser = 'u3';
  await assert.rejects(relay.processEvent(event('malformed channels')), TypeError);
  assert.ok(['u0', 'u1', 'u2'].every((userId) => world.sent.includes(userId)));
  assert.equal((await outcome()).dedup, 1, 'the earlier rule still ran and found the claim');
  assert.equal(world.channelCalls.filter((call) => call.userId === 'u3').length, 1, "the failing user's next rule did not");
  assert.equal(claims('u3'), 0, 'nor is the failing user left with a claim');
  const extra = world.sent.length - 3;
  // Every rule takes equally long here, so only users started before the throw finish.
  assert.ok(extra <= 4, `no later user may start after the throw, got ${extra}`);
  assert.equal(commands('LPUSH').length, 0);
  assert.equal((await outcome()).stopped, 'error');
  const settled = world.redis.length + world.sent.length;
  await wait(100);
  assert.equal(world.redis.length + world.sent.length, settled, 'nothing runs after the event has ended');
});

// Users holding a claim whose alert no provider has accepted: what a kill at
// that moment would leave suppressed for the whole dedup window.
const claimedUnsent = () => claims() - world.sent.length;

test('at most one user is claimed and not yet sent to, so a kill costs no more than a plain loop', async () => {
  world.rules = Array.from({ length: 20 }, (_, i) => rule(`u${i}`, { channels: [i % 2 ? 'telegram' : 'email'] }));
  world.telegramRefuses = () => world.requests === 4;
  await relay.processEvent(event('killed anywhere'));
  assert.deepEqual(await outcome(), { matched: 20, sent: 20 });
  assert.equal(world.peakUsers, 5, 'channels are still read for several users at once');
  assert.equal(world.peakClaimedUnsent, 1);
  assert.equal(world.peakRequests, 1, 'providers get one request at a time, retries included');
});

test('a quiet-hours hold takes the same turn', async () => {
  const quiet = { quietHoursEnabled: true, quietHoursStart: 0, quietHoursEnd: 24, quietHoursOverride: 'batch_on_wake' };
  world.rules = Array.from({ length: 10 }, (_, i) => rule(`u${i}`, quiet));
  await relay.processEvent({ eventType: 'aviation_traffic_collapse', severity: 'high', payload: { kind: 'recovery', title: 'held' } });
  assert.equal(commands('RPUSH').length, 10);
  assert.equal(world.peakClaimedUnheld, 1);
});
