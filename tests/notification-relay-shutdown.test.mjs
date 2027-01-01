// What a deploy does to the alert being sent: each test runs the real relay
// process, signals it, and reads what was sent, claimed and left on the queue.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const file = (path) => fileURLToPath(new URL(path, import.meta.url));
const rule = (userId, extra = {}) => ({
  userId, digestMode: 'realtime', eventTypes: ['incident_update'], sensitivity: 'all', channels: ['telegram'], variant: 'full', ...extra,
});
const users = (count) => Array.from({ length: count }, (_, i) => `u${i}`);
const event = (title, extra = {}) => JSON.stringify({
  eventType: 'incident_update', severity: 'critical', payload: { title, source: 'Reuters' }, ...extra,
});

// Runs the relay until it exits. `onLine(line, signal)` may send SIGTERM.
async function runRelay(world, onLine) {
  const child = spawn(process.execPath, ['-r', file('./helpers/notification-relay-process.cjs'), file('../scripts/notification-relay.cjs')], {
    env: {
      PATH: process.env.PATH, RELAY_WORLD: JSON.stringify(world),
      UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'test',
      CONVEX_URL: 'https://convex.test', CONVEX_SITE_URL: 'https://convex.test',
      CONVEX_NOTIFICATION_RELAY_SECRET: 'test', TELEGRAM_BOT_TOKEN: 'test',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const giveUp = setTimeout(() => child.kill('SIGKILL'), 20_000);
  let summary = null;
  let signalledAt = 0;
  let rest = '';
  const signal = () => { signalledAt ||= performance.now(); child.kill('SIGTERM'); };
  child.stdout.on('data', (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      if (line.startsWith('summary ')) summary = JSON.parse(line.slice(8));
      else onLine(line, signal);
    }
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  clearTimeout(giveUp);
  assert.equal(code, 0);
  return { ...summary, exitMs: performance.now() - signalledAt };
}
const once = (text) => {
  let done = false;
  return (line, signal) => { if (!done && line.startsWith(text)) { done = true; signal(); } };
};

test('SIGTERM lets the event being sent finish and pops no other', async () => {
  const world = { rules: users(8).map((u) => rule(u)), queue: [event('next'), event('running')] };
  const { sent, claimed, popped, queue } = await runRelay(world, once('sending'));
  assert.deepEqual(sent.sort(), users(8));
  assert.equal(claimed, 8);
  assert.equal(popped, 1);
  assert.deepEqual(queue, [event('next')]);
});

test('an event whose pop is under way at SIGTERM is still delivered', async () => {
  const world = { rules: users(3).map((u) => rule(u)), queue: [event('popped')], popMs: 200 };
  const { sent } = await runRelay(world, once('popped'));
  assert.deepEqual(sent.sort(), users(3));
});

test('an idle relay exits at once', async () => {
  const { exitMs } = await runRelay({}, once('idle'));
  assert.ok(exitMs < 700, `took ${exitMs} ms`);
});

test('a second SIGTERM exits at once', async () => {
  const world = { rules: users(8).map((u) => rule(u)), queue: [event('running')], sendMs: 200 };
  let sends = 0;
  const { sent } = await runRelay(world, (line, signal) => {
    if (!line.startsWith('sending')) return;
    sends += 1;
    if (sends <= 2) signal();
  });
  assert.equal(sent.length, 1, 'the first signal waits, the second does not');
});

test('an event nobody was claimed for by the deadline goes back on the queue and is not delivered here', async () => {
  const world = { rules: [rule('u0')], queue: [event('slow')], channels: 'late' };
  const { sent, claimed, queue } = await runRelay(world, once('reading channels'));
  assert.deepEqual(queue, [event('slow')], 'the next relay delivers it');
  assert.deepEqual([sent, claimed], [[], 0]);
});

test('an event already being sent at the deadline stays off the queue, so nobody is alerted twice', async () => {
  const world = { rules: users(20).map((u) => rule(u)), queue: [event('long')], sendMs: 60 };
  const { sent, claimed, queue } = await runRelay(world, once('sending'));
  assert.ok(sent.length > 1 && sent.length < 20, `sent ${sent.length}`);
  assert.ok(claimed - sent.length <= 1, `${claimed} claimed, ${sent.length} sent`);
  assert.deepEqual(queue, []);
});

for (const [action, extra] of [['send', {}], ['quiet-hours hold', { quietHoursEnabled: true, quietHoursStart: 0, quietHoursEnd: 24, quietHoursOverride: 'batch_on_wake' }]]) {
  test(`a claim pending at the deadline keeps the event off the queue, because it may still end in a ${action}`, async () => {
    const world = { rules: [rule('u0', extra)], queue: [event('late')], lateClaim: true };
    const { queue } = await runRelay(world, once('claiming'));
    assert.deepEqual(queue, []);
  });
}

test('an event re-queued after a failed channel read is not queued a second time at the deadline', async () => {
  const world = { rules: [rule('u0')], queue: [event('unread')], channels: 'down' };
  const { queue } = await runRelay(world, once('requeued'));
  assert.deepEqual(queue.map((raw) => JSON.parse(raw).channelsFetchAttempts), [1]);
});

test('a channel read that fails after the deadline does not queue the event a second time', async () => {
  const world = { rules: [rule('u0')], queue: [event('unread')], channels: 'late, then down' };
  const { queue } = await runRelay(world, once('reading channels'));
  assert.deepEqual(queue, [event('unread')]);
});

test('SIGTERM waits for an earlier quiet-hours drain that a newer one has overtaken', async () => {
  const awake = { quietHoursEnabled: true, quietHoursStart: 0, quietHoursEnd: 0, quietHoursOverride: 'batch_on_wake' };
  // The newer drain skips u0, whose batch is still being sent, and overtakes it with u1.
  const held = Object.fromEntries(users(2).map((u) => [`digest:quiet-held:${u}:full`, [event(`held for ${u}`)]]));
  const world = { rules: users(2).map((u) => rule(u, awake)), held, pollEveryMs: 6 * 60_000, firstSendMs: 1200 };
  let sends = 0;
  const { sent } = await runRelay(world, (line, signal) => {
    if (line.startsWith('sending') && ++sends === 2) signal();
  });
  assert.deepEqual(sent, ['u1', 'u0'], 'both sends finished, each once');
});

test('a quiet-hours batch being sent is taken off the held list, and no other batch is started', async () => {
  const awake = { quietHoursEnabled: true, quietHoursStart: 0, quietHoursEnd: 0, quietHoursOverride: 'batch_on_wake' };
  const held = Object.fromEntries(users(2).map((u) => [`digest:quiet-held:${u}:full`, [event(`held for ${u}`)]]));
  const { sent, held: left } = await runRelay({ rules: users(2).map((u) => rule(u, awake)), held, sendMs: 200 }, once('sending'));
  assert.deepEqual(sent, ['u0']);
  assert.deepEqual(Object.values(left).map((items) => items.length), [0, 1]);
});

test('a settings flush that could not be re-queued goes back on the queue at SIGTERM', async () => {
  const flush = JSON.stringify({ eventType: 'flush_quiet_held', userId: 'u0', variant: 'full' });
  const world = {
    rules: [rule('u0')], queue: [flush], held: { 'digest:quiet-held:u0:full': [event('held')] },
    claimed: { 'digest:quiet-held-drain:u0:full': 'other-relay' }, failedPushes: 1,
  };
  const { sent, queue } = await runRelay(world, once('popped'));
  assert.deepEqual(sent, []);
  assert.deepEqual(queue, [flush]);
});

test('SIGTERM while a settings flush is being re-queued queues it once and pops nothing more', async () => {
  const flush = JSON.stringify({ eventType: 'flush_quiet_held', userId: 'u0', variant: 'full' });
  const world = {
    rules: [rule('u0')], queue: [event('next'), flush], held: { 'digest:quiet-held:u0:full': [event('held')] },
    claimed: { 'digest:quiet-held-drain:u0:full': 'other-relay' }, failedPushes: 1, pushMs: 200,
  };
  const { sent, popped, queue } = await runRelay(world, once('requeued'));
  assert.equal(popped, 1);
  assert.deepEqual(sent, []);
  assert.deepEqual(queue, [flush, event('next')]);
});

test('Railway runs node directly', () => {
  // Under `npm run`, npm signals its shell, which dies without passing SIGTERM to node.
  const services = JSON.parse(readFileSync(file('../scripts/railway-services.json'), 'utf8'));
  const relay = services.find(({ service }) => service === 'notification-relay');
  assert.equal(relay.startCommand, 'node notification-relay.cjs');
});
