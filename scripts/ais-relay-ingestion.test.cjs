'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const zlib = require('node:zlib');
const { gzipSync, gunzipSync } = zlib;
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { WebSocketServer } = require('ws');
// Node 24 loads the shared TypeScript module directly (type stripping), so the
// emergency codes have one source of truth across TS, ESM and CommonJS.
const { EMERGENCY_CODES } = require('../shared/aircraft-emergencies.ts');

function get(port, requestPath, headers) {
  return new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port, path: requestPath, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString(),
      }));
    });
    request.on('error', reject);
  });
}

async function stop(child) {
  if (child.exitCode != null) return;
  child.kill('SIGTERM');
  await Promise.race([
    once(child, 'exit'),
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  ]);
  if (child.exitCode == null) child.kill('SIGKILL');
}

// Spawns the relay with the test preload and resolves { child, port } once
// test mode is ready. extraEnv layers on top of the shared baseline.
function spawnRelay(extraEnv) {
  const preload = path.join(__dirname, 'ais-relay-test-preload.cjs');
  const relay = path.join(__dirname, 'ais-relay.cjs');
  const child = spawn(process.execPath, [relay], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: '0',
      RELAY_TEST_MODE: 'true',
      TELEGRAM_RPC_MIN_INTERVAL_MS: '1',
      TELEGRAM_SNAPSHOT_GZIP: undefined,
      RELAY_SHARED_SECRET: '',
      I_UNDERSTAND_THIS_DISABLES_AUTH: 'true',
      RELAY_RATE_LIMIT_MAX: '1000',
      RELAY_OPENSKY_RATE_LIMIT_MAX: '1000',
      OPENSKY_429_COOLDOWN_MS: '60000',
      OPENSKY_REQUEST_SPACING_MS: '1',
      OPENSKY_CLIENT_ID: 'test-client',
      OPENSKY_CLIENT_SECRET: 'test-secret',
      NODE_OPTIONS: `--require=${preload}`,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  let port;
  const ready = new Promise((resolve, reject) => {
    const onData = (chunk) => {
      output += chunk.toString();
      const portMatch = output.match(/WebSocket relay on port (\d+)/);
      if (portMatch) port = Number(portMatch[1]);
      if (port && output.includes('Test mode enabled')) resolve();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code !== null && code !== 0) reject(new Error(`relay exited ${code}: ${output}`));
    });
  });

  return {
    child,
    getOutput: () => output,
    ready: ready.then(() => ({ child, port })),
  };
}

test('Telegram custom lookups honor the relay startup delay', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '5000',
    RELAY_TEST_TELEGRAM: 'true',
  });
  const { child, port } = await relay.ready;

  try {
    const response = await get(port, '/telegram/resolve?username=test_channel');
    assert.equal(response.status, 503);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.ok(Number(response.headers['retry-after']) >= 1);
    // Public copy only: the relay's internal phrasing ('startup delay active',
    // 'session invalidated (AUTH_KEY_DUPLICATED)', raw MTProto text) must not
    // reach a browser holding a free session token.
    assert.match(response.body, /temporarily unavailable/);
    assert.doesNotMatch(response.body, /startup delay/);
    assert.doesNotMatch(relay.getOutput(), /Telegram client connected/);
  } finally {
    await stop(child);
  }
});

test('concurrent Telegram custom lookups share one cold connection', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_CONNECT_DELAY_MS: '100',
  });
  const { child, port } = await relay.ready;

  try {
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => get(port, '/telegram/resolve?username=test_channel')),
    );
    assert.deepEqual(responses.map(response => response.status), [200, 200, 200, 200, 200, 200]);
    assert.equal(
      (relay.getOutput().match(/Telegram client connected/g) || []).length,
      1,
      'all cold requests must await one connection attempt',
    );
    assert.equal((relay.getOutput().match(/getEntity test_channel/g) || []).length, 1);
    assert.equal((relay.getOutput().match(/getFullChannel test_channel/g) || []).length, 1);
  } finally {
    await stop(child);
  }
});

test('Telegram channel lookups coalesce and normalize representative posts', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_RPC_DELAY_MS: '20',
    RELAY_TEST_TELEGRAM_MESSAGES: JSON.stringify([
      { id: 1, date: 1_700_000_000, message: 'Older update' },
      { id: 2, date: 1_700_000_100, message: '' },
      { id: 3, date: 1_700_000_200, message: 'Newer update' },
    ]),
  });
  const { child, port } = await relay.ready;

  try {
    const responses = await Promise.all(
      Array.from({ length: 4 }, () => get(port, '/telegram/channel?username=test_channel&limit=20')),
    );
    assert.deepEqual(responses.map(response => response.status), [200, 200, 200, 200]);
    const payload = JSON.parse(responses[0].body);
    assert.equal(responses[0].headers['cache-control'], 'no-store');
    assert.equal(responses[0].headers['cdn-cache-control'], 'no-store');
    assert.equal(payload.count, 2);
    assert.deepEqual(payload.items.map(item => item.id), ['test_channel:3', 'test_channel:1']);
    assert.equal(payload.items[0].url, 'https://t.me/test_channel/3');
    assert.equal(payload.items[0].topic, 'osint');
    assert.equal((relay.getOutput().match(/getEntity test_channel/g) || []).length, 1);
    assert.equal((relay.getOutput().match(/getMessages 20/g) || []).length, 1);
  } finally {
    await stop(child);
  }
});

test('timed-out Telegram RPCs reset the client and allow a clean reconnect', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    TELEGRAM_CHANNEL_TIMEOUT_MS: '25',
    TELEGRAM_RPC_MAX_CONCURRENCY: '1',
    // A client reset now needs a RUN of timeouts, so pin the threshold to 1 to
    // keep exercising the reset-and-reconnect path this test is about. The
    // "one slow channel fails alone" test covers the below-threshold case.
    TELEGRAM_MAX_CONSECUTIVE_RPC_TIMEOUTS: '1',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_RPC_NEVER_USERNAMES: 'stuck_channel',
    RELAY_TEST_TELEGRAM_DISCONNECT_DELAY_MS: '60',
    RELAY_TEST_TELEGRAM_DISCONNECT_REJECT: 'true',
    RELAY_TEST_TELEGRAM_SKIP_FULL_CHANNEL: 'true',
  });
  const { child, port } = await relay.ready;
  const closed = once(child, 'close');

  try {
    const timedOut = await get(port, '/telegram/resolve?username=stuck_channel');
    const recovered = await get(port, '/telegram/resolve?username=recovery_channel');
    // 504, not 502: a timeout is a gateway timeout, and the explicit status is
    // what lets the negative cache back a chronically slow channel off.
    assert.equal(timedOut.status, 504);
    assert.equal(recovered.status, 200);
  } finally {
    await stop(child);
    await closed;
  }
  const [beforeShutdown] = relay.getOutput().split('[Relay] SIGTERM received');
  const events = [...beforeShutdown.matchAll(/\[Relay\]\[TestTelegram\] (connect \d+|disconnect rejected|getEntity recovery_channel)/g)]
    .map(match => match[1]);
  assert.deepEqual(events, ['connect 1', 'disconnect rejected', 'connect 2', 'getEntity recovery_channel']);
});

test('a hung member-count lookup degrades to null instead of failing the channel', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    TELEGRAM_CHANNEL_TIMEOUT_MS: '25',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_FULL_NEVER_USERNAMES: 'stuck_channel',
    RELAY_TEST_TELEGRAM_MESSAGES: JSON.stringify([
      { id: 1, date: 1_700_000_000, message: 'Still readable' },
    ]),
  });
  const { child, port } = await relay.ready;

  try {
    const stuck = await get(port, '/telegram/channel?username=stuck_channel&limit=20');
    // getFullChannel is explicitly best-effort (it only decorates the preview
    // with a member count), so its timeout must not fail the read. Previously
    // it tore the shared client down and surfaced as a 503.
    assert.equal(stuck.status, 200);
    const payload = JSON.parse(stuck.body);
    assert.equal(payload.count, 1);
    assert.equal(payload.items[0].text, 'Still readable');
    assert.equal((relay.getOutput().match(/getMessages 20 stuck_channel/g) || []).length, 1);

    const recovered = await get(port, '/telegram/channel?username=recovery_channel&limit=20');
    assert.equal(recovered.status, 200);
    // No teardown, so no reconnect: one connect for the whole test.
    assert.equal((relay.getOutput().match(/\[Relay\]\[TestTelegram\] connect/g) || []).length, 1);
  } finally {
    await stop(child);
  }
});

test('Telegram RPC queue rejects excess and expired work with 429', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    TELEGRAM_CHANNEL_TIMEOUT_MS: '500',
    TELEGRAM_RPC_MAX_CONCURRENCY: '1',
    TELEGRAM_RPC_MAX_QUEUE: '1',
    TELEGRAM_RPC_QUEUE_TIMEOUT_MS: '25',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_RPC_DELAY_MS: '100',
    RELAY_TEST_TELEGRAM_SKIP_FULL_CHANNEL: 'true',
  });
  const { child, port } = await relay.ready;

  try {
    const responses = await Promise.all([
      get(port, '/telegram/resolve?username=first_channel'),
      get(port, '/telegram/resolve?username=second_channel'),
      get(port, '/telegram/resolve?username=third_channel'),
    ]);
    assert.equal(responses.filter(response => response.status === 200).length, 1);
    assert.equal(responses.filter(response => response.status === 429).length, 2);
    assert.ok(responses.filter(response => response.status === 429)
      .every(response => Number(response.headers['retry-after']) >= 1));
  } finally {
    await stop(child);
  }
});

test('Telegram lookup failures are negative-cached by username', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_INVALID_USERNAMES: 'missing_channel',
  });
  const { child, port } = await relay.ready;

  try {
    const first = await get(port, '/telegram/resolve?username=missing_channel');
    const second = await get(port, '/telegram/resolve?username=missing_channel');
    assert.equal(first.status, 404);
    assert.equal(second.status, 404);
    assert.equal((relay.getOutput().match(/getEntity missing_channel/g) || []).length, 1);
  } finally {
    await stop(child);
  }
});

test('Telegram FLOOD_WAIT opens a relay-wide cooldown with Retry-After', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_FLOOD_USERNAME: 'flood_channel',
    RELAY_TEST_TELEGRAM_FLOOD_SECONDS: '3',
  });
  const { child, port } = await relay.ready;

  try {
    const first = await get(port, '/telegram/resolve?username=flood_channel');
    await new Promise(resolve => setTimeout(resolve, 1_100));
    const cached = await get(port, '/telegram/resolve?username=flood_channel');
    const duringCooldown = await get(port, '/telegram/resolve?username=other_channel');
    assert.equal(first.status, 429);
    assert.equal(cached.status, 429);
    assert.equal(duringCooldown.status, 429);
    assert.ok(Number(first.headers['retry-after']) >= 2);
    assert.ok(Number(cached.headers['retry-after']) < Number(first.headers['retry-after']));
    assert.ok(Number(duringCooldown.headers['retry-after']) >= 1);
    assert.doesNotMatch(relay.getOutput(), /getEntity other_channel/);
  } finally {
    await stop(child);
  }
});

test('Telegram connect timeout clears the shared initializer for recovery', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    TELEGRAM_CONNECT_TIMEOUT_MS: '25',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_CONNECT_HANG_ATTEMPTS: '1',
  });
  const { child, port } = await relay.ready;

  try {
    const timedOut = await get(port, '/telegram/resolve?username=test_channel');
    const recovered = await get(port, '/telegram/resolve?username=test_channel');
    // A connect timeout is a gateway timeout like any other; getTelegramErrorStatus
    // now classifies the shared TIMEOUT shape explicitly instead of defaulting to 502.
    assert.equal(timedOut.status, 504);
    assert.equal(recovered.status, 200);
    assert.equal((relay.getOutput().match(/\[Relay\]\[TestTelegram\] connect/g) || []).length, 2);
  } finally {
    await stop(child);
  }
});

// Regression: a username is attacker-controlled and gramjs interpolates it
// verbatim into its lookup errors, so parsing a flood duration out of
// error.message let one GET park the process-wide cooldown ~31 trillion years
// out and permanently stop the curated poll along with every lookup.
// Guards the curated poll's REQUEST RATE against the shared Telegram account.
// The RPC queue paces start-to-start, so a poll that leans on the queue alone
// rests only `max(interval, pair latency)` per channel instead of
// `pair latency + interval` — roughly 1.75x main's rate, on the one account
// whose FLOOD_WAIT takes the whole curated feed down. A lower bound is used
// deliberately: it cannot flake upward on a slow machine.
test('the curated poll rests after each channel, not merely between RPC dispatches', async () => {
  const intervalMs = 25;
  const rpcDelayMs = 25;
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    TELEGRAM_RPC_MIN_INTERVAL_MS: String(intervalMs),
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_POLL: 'true',
    RELAY_TEST_TELEGRAM_RPC_DELAY_MS: String(rpcDelayMs),
  });
  const { child } = await relay.ready;

  try {
    let summary = null;
    for (let attempt = 0; attempt < 200; attempt++) {
      summary = relay.getOutput().match(/Telegram poll: (\d+)\/\d+ channels.*?\(([\d.]+)s\)/);
      if (summary) break;
      await sleep(100);
    }
    assert.ok(summary, 'the poll cycle must log a summary');

    const channelsPolled = Number(summary[1]);
    const elapsedMs = Number(summary[2]) * 1000;
    assert.ok(channelsPolled > 5, `expected a real channel set, polled ${channelsPolled}`);

    // Two RPCs run inside one queue entry, then the loop rests.
    const perChannelWithRest = (2 * rpcDelayMs) + intervalMs;
    const perChannelWithoutRest = Math.max(intervalMs, 2 * rpcDelayMs);
    // Midpoint between the two regimes, so the assertion sits ~20% clear of
    // both: a 0.7x-of-expected floor left only a 40ms gap over 56 channels,
    // which is flake territory rather than a real discriminator. (Verified by
    // mutation: removing the post-channel rest drops the cycle below this.)
    const floor = channelsPolled * ((perChannelWithRest + perChannelWithoutRest) / 2);

    assert.ok(
      perChannelWithRest > perChannelWithoutRest,
      'the test constants must be able to tell the two pacing regimes apart',
    );
    assert.ok(
      elapsedMs >= floor,
      `poll cycle took ${elapsedMs}ms for ${channelsPolled} channels; expected >= ${Math.round(floor)}ms `
      + `(~${perChannelWithRest}ms/channel with the post-channel rest, vs ~${perChannelWithoutRest}ms without it)`,
    );
  } finally {
    await stop(child);
  }
});

test('the curated poll rests after recoverable channel failures', async () => {
  const intervalMs = 25;
  const rpcDelayMs = 25;
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    TELEGRAM_RPC_MIN_INTERVAL_MS: String(intervalMs),
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_POLL: 'true',
    RELAY_TEST_TELEGRAM_RPC_DELAY_MS: String(rpcDelayMs),
    RELAY_TEST_TELEGRAM_RPC_REJECT_USERNAMES: '*',
  });
  const { child } = await relay.ready;

  try {
    let summary = null;
    for (let attempt = 0; attempt < 200; attempt++) {
      summary = relay.getOutput().match(/Telegram poll: (\d+)\/(\d+) channels.*?, (\d+) errors.*?\(([\d.]+)s\)/);
      if (summary) break;
      await sleep(100);
    }
    assert.ok(summary, 'the failed poll cycle must log a summary');

    const channelsPolled = Number(summary[1]);
    const totalChannels = Number(summary[2]);
    const channelsFailed = Number(summary[3]);
    const elapsedMs = Number(summary[4]) * 1000;
    assert.equal(channelsPolled, 0);
    assert.equal(channelsFailed, totalChannels);
    assert.ok(channelsFailed > 5, `expected a real failed channel set, got ${channelsFailed}`);

    const perFailureWithRest = rpcDelayMs + intervalMs;
    const perFailureWithoutRest = Math.max(intervalMs, rpcDelayMs);
    const floor = channelsFailed * ((perFailureWithRest + perFailureWithoutRest) / 2);
    assert.ok(
      elapsedMs >= floor,
      `failed poll cycle took ${elapsedMs}ms for ${channelsFailed} errors; expected >= ${Math.round(floor)}ms `
      + `(~${perFailureWithRest}ms/failure with the post-channel rest, vs ~${perFailureWithoutRest}ms without it)`,
    );
  } finally {
    await stop(child);
  }
});

test('a stuck curated poll never starts a second poll owner', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    TELEGRAM_POLL_INTERVAL_MS: '20',
    TELEGRAM_CHANNEL_TIMEOUT_MS: '500',
    TELEGRAM_RPC_MIN_INTERVAL_MS: '1',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_POLL: 'true',
    RELAY_TEST_TELEGRAM_POLL_STUCK_AFTER_MS: '40',
    RELAY_TEST_TELEGRAM_RPC_NEVER_USERNAMES: 'abualiexpress',
  });
  const { child } = await relay.ready;

  try {
    await sleep(180);
    const output = relay.getOutput();
    assert.match(output, /Telegram poll stuck/);
    assert.equal(
      (output.match(/\[Relay\]\[TestTelegram\] getEntity VahidOnline/g) || []).length,
      1,
      'the unresolved poll must keep sole ownership of the scheduler slot',
    );
  } finally {
    await stop(child);
  }
});

test('a username shaped like FLOOD_WAIT cannot open a cooldown', async () => {
  const hostile = 'flood_wait_999999999';
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_INVALID_USERNAMES: hostile,
  });
  const { child, port } = await relay.ready;

  try {
    const attack = await get(port, `/telegram/resolve?username=${hostile}`);
    assert.equal(attack.status, 404, 'a non-existent username is a 404, never a flood');
    assert.equal(attack.headers['retry-after'], undefined, 'no cooldown may be derived from the username');

    // The real proof: an unrelated lookup still reaches Telegram afterwards.
    // Before the fix this returned 429 'FLOOD_WAIT cooldown active' forever.
    const bystander = await get(port, '/telegram/resolve?username=healthy_channel');
    assert.equal(bystander.status, 200);
    assert.match(relay.getOutput(), /getEntity healthy_channel/);
  } finally {
    await stop(child);
  }
});

test('a genuine FLOOD_WAIT is capped so one upstream value cannot wedge the relay', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    TELEGRAM_MAX_FLOOD_WAIT_MS: '2000',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_FLOOD_USERNAME: 'flood_channel',
    RELAY_TEST_TELEGRAM_FLOOD_SECONDS: '86400',
  });
  const { child, port } = await relay.ready;

  try {
    const flooded = await get(port, '/telegram/resolve?username=flood_channel');
    assert.equal(flooded.status, 429);
    assert.ok(
      Number(flooded.headers['retry-after']) <= 2,
      `expected the cap to clamp a 24h flood, got ${flooded.headers['retry-after']}s`,
    );
  } finally {
    await stop(child);
  }
});

test('non-channel and private entities are rejected without revealing which', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_USER_USERNAMES: 'a_real_person',
    RELAY_TEST_TELEGRAM_PRIVATE_USERNAMES: 'private_channel',
    RELAY_TEST_TELEGRAM_INVALID_USERNAMES: 'never_existed',
  });
  const { child, port } = await relay.ready;

  try {
    const user = await get(port, '/telegram/resolve?username=a_real_person');
    const private_ = await get(port, '/telegram/resolve?username=private_channel');
    const missing = await get(port, '/telegram/resolve?username=never_existed');

    assert.equal(user.status, 404, 'a user account is not a public channel');
    assert.equal(private_.status, 404, 'a channel with no public username is not resolvable');
    // Identical status AND body: a distinct 400 here was a username-existence
    // oracle paid for out of the shared account's resolve budget.
    assert.equal(missing.status, 404);
    assert.equal(user.body, missing.body);
    assert.equal(private_.body, missing.body);
  } finally {
    await stop(child);
  }
});

test('a Telegram disconnect that never settles does not wedge later lookups', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    TELEGRAM_CHANNEL_TIMEOUT_MS: '25',
    TELEGRAM_MAX_CONSECUTIVE_RPC_TIMEOUTS: '1',
    TELEGRAM_DISCONNECT_TIMEOUT_MS: '50',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_RPC_NEVER_USERNAMES: 'stuck_channel',
    RELAY_TEST_TELEGRAM_DISCONNECT_NEVER: 'true',
    RELAY_TEST_TELEGRAM_SKIP_FULL_CHANNEL: 'true',
  });
  const { child, port } = await relay.ready;

  try {
    const timedOut = await get(port, '/telegram/resolve?username=stuck_channel');
    assert.equal(timedOut.status, 504);

    // initTelegramClientIfNeeded awaits the disconnect promise before anything
    // else, so an unbounded await here blocked every future request forever.
    const recovered = await get(port, '/telegram/resolve?username=recovery_channel');
    assert.equal(recovered.status, 200);
  } finally {
    await stop(child);
  }
});

test('one slow channel fails alone instead of resetting the shared client', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    TELEGRAM_CHANNEL_TIMEOUT_MS: '25',
    TELEGRAM_MAX_CONSECUTIVE_RPC_TIMEOUTS: '3',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_RPC_NEVER_USERNAMES: 'stuck_channel',
    RELAY_TEST_TELEGRAM_SKIP_FULL_CHANNEL: 'true',
  });
  const { child, port } = await relay.ready;

  try {
    const timedOut = await get(port, '/telegram/resolve?username=stuck_channel');
    assert.equal(timedOut.status, 504);
    const recovered = await get(port, '/telegram/resolve?username=healthy_channel');
    assert.equal(recovered.status, 200);
    // A single timeout must not have torn the client down: exactly one connect.
    assert.equal(
      (relay.getOutput().match(/\[Relay\]\[TestTelegram\] connect/g) || []).length,
      1,
      'one slow channel must not reconnect the shared client',
    );
  } finally {
    await stop(child);
  }
});

test('the relay rejects a malformed username on its own, independent of the edge', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    RELAY_TEST_TELEGRAM: 'true',
  });
  const { child, port } = await relay.ready;

  try {
    const bad = await get(port, '/telegram/resolve?username=bad%20handle');
    const short = await get(port, '/telegram/channel?username=abc&limit=20');
    assert.equal(bad.status, 400);
    assert.equal(short.status, 400);
    assert.doesNotMatch(relay.getOutput(), /getEntity bad/);
  } finally {
    await stop(child);
  }
});

test('the Telegram routes require the relay shared secret', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_SHARED_SECRET: 'test-relay-secret',
    I_UNDERSTAND_THIS_DISABLES_AUTH: '',
  });
  const { child, port } = await relay.ready;

  try {
    // Every other Telegram test runs with auth disabled, so nothing pinned
    // these routes behind the gate. They are R4 post bodies on a public host.
    for (const route of ['/telegram/resolve?username=test_channel', '/telegram/channel?username=test_channel&limit=5', '/telegram/feed?limit=5']) {
      const anonymous = await get(port, route);
      assert.equal(anonymous.status, 401, `${route} must not be publicly readable`);
    }

    const authorized = await get(port, '/telegram/resolve?username=test_channel', {
      'x-relay-key': 'test-relay-secret',
    });
    assert.equal(authorized.status, 200);
  } finally {
    await stop(child);
  }
});

test('malformed Telegram startup delay keeps the safe default', async () => {
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: 'not-a-number',
    RELAY_TEST_TELEGRAM: 'true',
  });
  const { child, port } = await relay.ready;

  try {
    const response = await get(port, '/telegram/resolve?username=test_channel');
    assert.equal(response.status, 503);
    assert.ok(Number(response.headers['retry-after']) >= 100);
    assert.doesNotMatch(relay.getOutput(), /\[Relay\]\[TestTelegram\] connect/);
  } finally {
    await stop(child);
  }
});

// Mock Upstash REST endpoint: records every command, acknowledges writes, and
// can return a deterministic response sequence for a specific Redis key.
async function createUpstashMock({ setResponses = {}, getValues = {}, rawGetValues = {} } = {}) {
  const commands = [];
  const responseQueues = new Map(Object.entries(setResponses).map(([key, responses]) => [
    key,
    Array.isArray(responses) ? [...responses] : [responses],
  ]));
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let command = null;
      try { command = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* non-JSON body */ }
      commands.push({ path: req.url, command });
      res.setHeader('Content-Type', 'application/json');
      if (req.url.startsWith('/get/')) {
        const key = decodeURIComponent(req.url.slice('/get/'.length));
        // SET command[2] is already serialized. Replay it without a second JSON layer.
        res.end(JSON.stringify({ result: rawGetValues[key] ?? JSON.stringify(getValues[key]) ?? null }));
        return;
      }
      if (req.url === '/pipeline') {
        res.end(JSON.stringify((Array.isArray(command) ? command : []).map(() => ({ result: null }))));
        return;
      }
      const key = Array.isArray(command) ? command[1] : null;
      const queue = responseQueues.get(key);
      const response = queue?.length
        ? queue.shift()
        : (command?.[0] === 'EVAL' ? { result: 1 } : { result: 'OK' });
      res.end(JSON.stringify(response));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    commands,
    setsFor: (key) => commands.filter(
      (entry) => Array.isArray(entry.command) && entry.command[0] === 'SET' && entry.command[1] === key,
    ),
    env: {
      UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${server.address().port}`,
      UPSTASH_REDIS_REST_TOKEN: 'test-upstash-token',
      UPSTASH_ALLOW_INSECURE_HTTP: 'true',
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('relay handlers expose bounded Google/OpenSky cooldowns and RSS fallback metrics', async () => {
  const { child, ready } = spawnRelay({
    RELAY_GOOGLE_FLIGHTS_RATE_LIMIT_MAX: '1000',
    RELAY_RSS_RATE_LIMIT_MAX: '1000',
    RELAY_TEST_RSS_CACHE_TTL_MS: '10',
    GF_429_COOLDOWN_MS: '60000',
    RELAY_TEST_GOOGLE_STATUS_SEQUENCE: '429',
    RELAY_TEST_OPENSKY_STATUS_SEQUENCE: '429,200',
    RELAY_TEST_OPENSKY_RETRY_AFTER_SECONDS: '999999',
    RELAY_TEST_OPENSKY_REMAINING_CREDITS: '0',
    RELAY_TEST_OPENSKY_MALFORMED_ENCODING: '1',
    RELAY_METRICS_WINDOW_SECONDS: '10',
  });

  try {
    const { port } = await ready;

    const googleFirst = await get(port, '/google-flights/search?origin=DXB&destination=LHR&departure_date=2026-08-03');
    assert.equal(googleFirst.status, 502);
    assert.match(googleFirst.body, /Google Flights returned 429/);

    const googleDuringCooldown = await get(port, '/google-flights/search?origin=JFK&destination=LAX&departure_date=2026-08-04');
    assert.equal(googleDuringCooldown.status, 200);
    assert.equal(JSON.parse(googleDuringCooldown.body).cooldown, true);
    assert.ok(Number(googleDuringCooldown.headers['retry-after']) >= 1);

    const [openskyFirst, openskyQueued] = await Promise.all([
      get(port, '/opensky/states/all?lamin=1&lomin=1&lamax=2&lomax=2'),
      get(port, '/opensky/states/all?lamin=3&lomin=3&lamax=4&lomax=4'),
    ]);
    assert.equal(openskyFirst.status, 429);
    assert.equal(openskyQueued.headers['x-cache'], 'RATE-LIMITED', 'queued bbox must stop before a second upstream debit');
    assert.ok(Number(openskyFirst.headers['retry-after']) >= 86_000, 'relay must honor the bounded provider reset window');
    assert.ok(Number(openskyFirst.headers['retry-after']) <= 86_400, 'provider reset must be capped at 24 hours');
    assert.ok(Number(openskyQueued.headers['retry-after']) >= 86_000, 'queued response must share the provider reset window');

    const openskyDuringCooldown = await get(port, '/opensky/states/all?lamin=5&lomin=5&lamax=6&lomax=6');
    assert.equal(openskyDuringCooldown.status, 200);
    assert.equal(openskyDuringCooldown.headers['x-cache'], 'RATE-LIMITED');
    assert.ok(Number(openskyDuringCooldown.headers['retry-after']) >= 86_000);

    const noCacheFeed = 'https://feeds.bbci.co.uk/news/world/rss.xml?test=no-cache';
    const rssFirstFailure = await get(port, `/rss?url=${encodeURIComponent(noCacheFeed)}`);
    assert.equal(rssFirstFailure.status, 502);
    assert.ok(Number(rssFirstFailure.headers['retry-after']) >= 1);
    const rssBackoffFailure = await get(port, `/rss?url=${encodeURIComponent(noCacheFeed)}`);
    assert.equal(rssBackoffFailure.status, 503);
    assert.ok(Number(rssBackoffFailure.headers['retry-after']) >= 1);

    const staleFeed = 'https://feeds.bbci.co.uk/news/world/rss.xml?test=stale';
    const rssFresh = await get(port, `/rss?url=${encodeURIComponent(staleFeed)}`);
    assert.equal(rssFresh.status, 200);
    await sleep(25);
    const rssStale = await get(port, `/rss?url=${encodeURIComponent(staleFeed)}`);
    assert.equal(rssStale.status, 200);
    assert.equal(rssStale.headers['x-cache'], 'STALE');
    const rssBackoffStale = await get(port, `/rss?url=${encodeURIComponent(staleFeed)}`);
    assert.equal(rssBackoffStale.status, 200);
    assert.equal(rssBackoffStale.headers['x-cache'], 'BACKOFF-STALE');

    const aisEmpty = await get(port, '/ais/snapshot');
    assert.equal(aisEmpty.status, 200);

    const health = JSON.parse((await get(port, '/health')).body);
    assert.equal(health.status, 'degraded', 'top-level JSON status must not hide degraded ingestion');
    assert.equal(health.ingestion.status, 'degraded');
    assert.equal(health.ingestion.aisSnapshot.served, 0);
    assert.equal(health.ingestion.aisSnapshot.connected, false);
    assert.ok(!('theaterPosture' in health.ingestion), 'public /health must not expose theaterPosture (#3802 surface discipline)');

    const metrics = JSON.parse((await get(port, '/metrics')).body);
    assert.equal(metrics.googleFlights.requests, 2);
    assert.ok(metrics.googleFlights.throttle >= 2);
    assert.equal(metrics.googleFlights.fallback, 0, 'cooldown-only empty results are not usable fallback data');
    assert.ok(metrics.googleFlights.cooldownRemainingMs > 0);
    assert.equal(metrics.opensky.requests, 3);
    assert.ok(metrics.opensky.throttle >= 3);
    assert.equal(metrics.opensky.upstreamFetches, 1, 'one upstream 429 must atomically stop queued bbox work');
    assert.equal(metrics.opensky.rateLimitRemaining, 0);
    assert.ok(metrics.opensky.global429CooldownRemainingMs >= 86_000_000);
    assert.ok(metrics.rss.requests >= 5);
    assert.ok(metrics.rss.fallback >= 1);
    assert.ok(metrics.rss.backoffActiveFeeds >= 2);
    assert.ok(metrics.rss.maxBackoffRemainingMs > 0);
    assert.equal(metrics.aisSnapshot.success, 0);
    assert.equal(metrics.aisSnapshot.served, 0);
    assert.ok(metrics.aisSnapshot.terminalFailure >= 1);

    await new Promise((resolve) => setTimeout(resolve, 11_000));
    const agedHealth = JSON.parse((await get(port, '/health')).body);
    assert.equal(agedHealth.ingestion.aviation.coverage.requests, 0, 'request samples must age out of the rolling window');
    assert.equal(agedHealth.ingestion.aviation.coverage.status, 'degraded', 'active provider reset must remain visible after samples age out');
  } finally {
    await stop(child);
  }
});

test('RSS keeps serving the last good body after an upstream 403 enters backoff', async () => {
  const { child, ready } = spawnRelay({
    RELAY_RSS_RATE_LIMIT_MAX: '1000',
    RELAY_TEST_RSS_CACHE_TTL_MS: '10',
    RELAY_METRICS_WINDOW_SECONDS: '10',
  });

  try {
    const { port } = await ready;
    const feedUrl = 'https://feeds.bbci.co.uk/news/world/rss.xml?test=forbidden';
    const requestPath = `/rss?url=${encodeURIComponent(feedUrl)}`;

    const fresh = await get(port, requestPath);
    assert.equal(fresh.status, 200);

    await new Promise((resolve) => setTimeout(resolve, 25));

    const stale = await get(port, requestPath);
    assert.equal(stale.status, 200, stale.body);
    assert.equal(stale.headers['x-cache'], 'STALE');
    assert.match(stale.body, /<rss>/);

    const backoffStale = await get(port, requestPath);
    assert.equal(backoffStale.status, 200, backoffStale.body);
    assert.equal(backoffStale.headers['x-cache'], 'BACKOFF-STALE');
    assert.match(backoffStale.body, /<rss>/);

    const metrics = JSON.parse((await get(port, '/metrics')).body);
    assert.ok(metrics.rss.authRejection >= 1, 'the upstream 403 must remain observable');
    assert.ok(metrics.rss.fallback >= 2, 'both stale responses must be counted as fallback');
    assert.equal(metrics.rss.served, 3, 'fresh plus both stale responses must be served');
  } finally {
    await stop(child);
  }
});

test('RSS keeps serving the last good body after upstream 5xx and timeout failures', async () => {
  for (const [mode, outcome] of [['server-error', 'terminalFailure'], ['timeout', 'timeout']]) {
    const { child, ready } = spawnRelay({
      RELAY_RSS_RATE_LIMIT_MAX: '1000',
      RELAY_TEST_RSS_CACHE_TTL_MS: '10',
      RELAY_METRICS_WINDOW_SECONDS: '10',
    });

    try {
      const { port } = await ready;
      const feedUrl = `https://feeds.bbci.co.uk/news/world/rss.xml?test=${mode}`;
      const requestPath = `/rss?url=${encodeURIComponent(feedUrl)}`;

      assert.equal((await get(port, requestPath)).status, 200);
      await sleep(25);

      const stale = await get(port, requestPath);
      assert.equal(stale.status, 200, stale.body);
      assert.equal(stale.headers['x-cache'], 'STALE');
      assert.match(stale.body, /<rss>/);

      const metrics = JSON.parse((await get(port, '/metrics')).body);
      assert.ok(metrics.rss[outcome] >= 1, `${mode} must remain observable`);
      assert.ok(metrics.rss.fallback >= 1, `${mode} must serve stale fallback`);
    } finally {
      await stop(child);
    }
  }
});

test('RSS counts concurrent stale deduplication as fallback', async () => {
  const { child, ready } = spawnRelay({
    RELAY_RSS_RATE_LIMIT_MAX: '1000',
    RELAY_TEST_RSS_CACHE_TTL_MS: '10',
    RELAY_METRICS_WINDOW_SECONDS: '10',
  });

  try {
    const { port } = await ready;
    const feedUrl = 'https://feeds.bbci.co.uk/news/world/rss.xml?test=dedup';
    const requestPath = `/rss?url=${encodeURIComponent(feedUrl)}`;
    assert.equal((await get(port, requestPath)).status, 200);
    await sleep(25);

    const responses = await Promise.all([get(port, requestPath), get(port, requestPath)]);
    assert.ok(responses.every((response) => response.status === 200), responses.map((response) => response.body).join('\n'));
    assert.deepEqual(new Set(responses.map((response) => response.headers['x-cache'])), new Set(['STALE', 'DEDUP-STALE']));

    const metrics = JSON.parse((await get(port, '/metrics')).body);
    assert.ok(metrics.rss.authRejection >= 2, 'leader and dedup follower must retain the upstream rejection outcome');
    assert.ok(metrics.rss.fallback >= 2, 'leader and dedup follower must count as fallback');
    assert.equal(metrics.rss.served, 3, 'fresh, stale leader, and stale dedup follower must be served');
  } finally {
    await stop(child);
  }
});

test('RSS keeps concurrent timeout followers on the stale no-store path', async () => {
  const { child, ready } = spawnRelay({
    RELAY_RSS_RATE_LIMIT_MAX: '1000',
    RELAY_TEST_RSS_CACHE_TTL_MS: '10',
    RELAY_METRICS_WINDOW_SECONDS: '10',
  });

  try {
    const { port } = await ready;
    const feedUrl = 'https://feeds.bbci.co.uk/news/world/rss.xml?test=dedup-timeout';
    const requestPath = `/rss?url=${encodeURIComponent(feedUrl)}`;
    assert.equal((await get(port, requestPath)).status, 200);
    await sleep(25);

    const responses = await Promise.all([get(port, requestPath), get(port, requestPath)]);
    assert.ok(responses.every((response) => response.status === 200), responses.map((response) => response.body).join('\n'));
    assert.deepEqual(new Set(responses.map((response) => response.headers['x-cache'])), new Set(['STALE', 'DEDUP-STALE']));

    const metrics = JSON.parse((await get(port, '/metrics')).body);
    assert.ok(metrics.rss.timeout >= 2, 'leader and dedup follower must retain the timeout outcome');
    assert.ok(metrics.rss.fallback >= 2, 'leader and dedup follower must count as fallback');
    assert.equal(metrics.rss.served, 3, 'fresh, stale leader, and stale dedup follower must be served');
  } finally {
    await stop(child);
  }
});

test('RSS retains stale bodies while cleanup runs during active backoff', async () => {
  const { child, ready } = spawnRelay({
    RELAY_RSS_RATE_LIMIT_MAX: '1000',
    RELAY_TEST_RSS_CACHE_TTL_MS: '10',
    RELAY_TEST_RSS_CACHE_CLEANUP_INTERVAL_MS: '1000',
    RELAY_METRICS_WINDOW_SECONDS: '10',
  });

  try {
    const { port } = await ready;
    const feedUrl = 'https://feeds.bbci.co.uk/news/world/rss.xml?test=forbidden';
    const requestPath = `/rss?url=${encodeURIComponent(feedUrl)}`;
    assert.equal((await get(port, requestPath)).status, 200);
    await sleep(25);
    assert.equal((await get(port, requestPath)).headers['x-cache'], 'STALE');

    await sleep(1200);
    const backoffStale = await get(port, requestPath);
    assert.equal(backoffStale.status, 200, backoffStale.body);
    assert.equal(backoffStale.headers['x-cache'], 'BACKOFF-STALE');
  } finally {
    await stop(child);
  }
});

test('Wingbits bbox relay tiles wide viewports without silently clipping coverage', async () => {
  const { child, ready } = spawnRelay({
    WINGBITS_API_KEY: 'test-wingbits-key',
    RELAY_TEST_WINGBITS_ECHO_AREAS: '1',
  });

  try {
    const { port } = await ready;
    const response = await get(port, '/wingbits/track?lamin=0&lomin=0&lamax=60&lomax=60');
    assert.equal(response.status, 200, response.body);
    const payload = JSON.parse(response.body);
    assert.equal(payload.positions.length, 4, '60 by 60 degrees must be covered by four bounded tiles');
    assert.ok(payload.positions.every((position) =>
      position.lat >= 0 && position.lat <= 60 && position.lon >= 0 && position.lon <= 60
    ));
  } finally {
    await stop(child);
  }
});

test('theater-posture Wingbits fallback publication is attributed to Wingbits, not OpenSky recovery', async () => {
  const upstash = await createUpstashMock();
  const { child, ready } = spawnRelay({
    WINGBITS_API_KEY: 'test-wingbits-key',
    ...upstash.env,
  });

  try {
    const { port } = await ready;

    // adsb.lol is stubbed to 503, so Wingbits carries the cycle without
    // consulting OpenSky. Two cycles prove the per-source counter accumulates.
    for (let cycle = 1; cycle <= 2; cycle += 1) {
      const trigger = await get(port, '/__test/seed-theater-posture');
      assert.equal(trigger.status, 200, `trigger ${cycle} failed: ${trigger.body}`);
      assert.equal(JSON.parse(trigger.body).ok, true);
    }

    const seedMetaSets = upstash.setsFor('seed-meta:theater-posture');
    assert.equal(seedMetaSets.length, 2, `expected two seed-meta writes, saw: ${JSON.stringify(upstash.commands.map((e) => e.command?.[1]))}`);
    for (const entry of seedMetaSets) {
      const seedMeta = JSON.parse(entry.command[2]);
      assert.equal(seedMeta.sourceVersion, 'wingbits', 'seed-meta must attribute the publishing source');
      assert.equal(seedMeta.producer, 'ais-relay', 'seed-meta must name which of the two writers produced it');
      assert.ok(seedMeta.recordCount >= 1);
    }

    const canonicalSets = upstash.setsFor('theater-posture:sebuf:v1');
    assert.equal(canonicalSets.length, 2, 'canonical theater posture must still publish');
    for (let i = 0; i < canonicalSets.length; i += 1) {
      const canonical = JSON.parse(canonicalSets[i].command[2]);
      const meta = JSON.parse(seedMetaSets[i].command[2]);
      assert.equal(canonical._seed.groupId, meta.publicationId, 'canonical envelope and seed-meta must identify one publication');
    }

    const metrics = JSON.parse((await get(port, '/metrics')).body);
    assert.ok(metrics.theaterPosture, '/metrics must expose a theaterPosture section');
    assert.equal(metrics.theaterPosture.lastRun.source, 'wingbits');
    assert.equal(metrics.theaterPosture.lastRun.flightCount, 1);
    assert.equal(metrics.theaterPosture.lastRun.redisOk, true);
    assert.equal(metrics.theaterPosture.lastRun.seedMetaOk, true);
    assert.deepEqual(metrics.theaterPosture.sourceCountsSinceBoot, { opensky: 0, adsbLol: 0, wingbits: 2, vesselOnly: 0 });

    // The acceptance gate itself: fallback publication must not read as OpenSky recovery.
    assert.equal(metrics.opensky.success, 0);
    assert.equal(metrics.opensky.served, 0);
    assert.equal(metrics.opensky.requests, 0);
    assert.equal(metrics.opensky.upstreamFetches, 0);
  } finally {
    await stop(child);
    await upstash.close();
  }
});

for (const source of ['adsb.lol', 'wingbits', 'opensky']) {
  // Emergency squawks stay in theater posture (Elie's decision); the
  // emergency layer reads its own feed and shows them as well.
  test(`theater-posture keeps synthetic 7500/7600/7700 military records from ${source}`, async () => {
    const upstash = await createUpstashMock();
    const { child, ready } = spawnRelay({
      ...upstash.env,
      RELAY_TEST_EMERGENCY_ROWS: '1',
      RELAY_TEST_ADSB_MODE_SEQUENCE: source === 'adsb.lol' ? 'flight' : 'error',
      WINGBITS_API_KEY: source === 'wingbits' ? 'test-wingbits-key' : '',
      RELAY_TEST_OPENSKY_STATUS_SEQUENCE: source === 'opensky' ? '200' : '429',
    });
    try {
      const { port } = await ready;
      const response = await get(port, '/__test/seed-theater-posture');
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(response.body).ok, true);
      const metrics = JSON.parse((await get(port, '/metrics')).body);
      assert.equal(metrics.theaterPosture.lastRun.flightCount, 1 + EMERGENCY_CODES.length);
      assert.equal(upstash.setsFor('theater-posture:sebuf:v1').length, 1);
    } finally {
      await stop(child);
      await upstash.close();
    }
  });
}

test('theater-posture rejects Wingbits rows without usable theater coordinates', async () => {
  const upstash = await createUpstashMock();
  const { child, ready } = spawnRelay({
    WINGBITS_API_KEY: 'test-wingbits-key',
    RELAY_TEST_WINGBITS_GHOST_ROWS: '1',
    ...upstash.env,
  });

  try {
    const { port } = await ready;
    const trigger = await get(port, '/__test/seed-theater-posture');
    assert.equal(trigger.status, 200, `trigger failed: ${trigger.body}`);

    assert.equal(upstash.setsFor('theater-posture:sebuf:v1').length, 0);
    assert.equal(upstash.setsFor('theater_posture:sebuf:stale:v1').length, 0);
    assert.equal(upstash.setsFor('theater-posture:sebuf:backup:v1').length, 0);
    assert.equal(upstash.setsFor('seed-meta:theater-posture').length, 0);

    const metrics = JSON.parse((await get(port, '/metrics')).body);
    assert.equal(metrics.theaterPosture.lastRun.source, 'vessel-only');
    assert.equal(metrics.theaterPosture.lastRun.flightCount, 0);
    assert.equal(metrics.theaterPosture.lastRun.published, false);
    assert.equal(metrics.theaterPosture.lastRun.reason, 'no-input-records');
    assert.equal(metrics.theaterPosture.emptyRejectionsSinceBoot, 1);
    assert.deepEqual(metrics.theaterPosture.sourceCountsSinceBoot, { opensky: 0, adsbLol: 0, wingbits: 0, vesselOnly: 0 });
  } finally {
    await stop(child);
    await upstash.close();
  }
});

test('theater-posture keeps AIS ships through a reconnect, and says so once AIS is really down', async () => {
  const upstash = await createUpstashMock();
  const aisstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(aisstream, 'listening');
  aisstream.on('connection', (socket) => socket.on('message', () => socket.send(JSON.stringify({
    MessageType: 'PositionReport',
    MetaData: { MMSI: 338123456, ShipName: 'USS TEST', latitude: 30, longitude: 45 },
    Message: { PositionReport: { Latitude: 30, Longitude: 45, TrueHeading: 90, Sog: 12, Cog: 91 } },
  }))));
  const { child, ready } = spawnRelay({
    RELAY_TEST_ADSB_MODE_SEQUENCE: 'flight,flight',
    AIS_FEED_PROVIDER: 'aisstream',
    AIS_SECONDARY_FEED_PROVIDER: '',
    AISSTREAM_API_KEY: 'as_test',
    AISSTREAM_URL: `ws://127.0.0.1:${aisstream.address().port}`,
    AIS_POSITION_FRESHNESS_MS: '4000',
    AIS_RECONNECT_BASE_MS: '60000',
    AIS_RECONNECT_MAX_MS: '60000',
    ...upstash.env,
  });
  try {
    const { port } = await ready;
    const until = async (check, what) => {
      const deadline = Date.now() + 10_000;
      while (!(await check())) {
        assert.ok(Date.now() < deadline, what);
        await sleep(25);
      }
    };
    const aisReady = async () => JSON.parse((await get(port, '/ais/snapshot')).body).status?.currentPositionReady === true;
    const publish = async () => {
      assert.equal((await get(port, '/__test/seed-theater-posture')).status, 200);
      const payload = JSON.parse(upstash.setsFor('theater-posture:sebuf:v1').at(-1).command[2]).data;
      return { aisAvailable: payload.aisAvailable, vessels: payload.theaters.reduce((sum, t) => sum + t.trackedVessels, 0) };
    };
    await until(aisReady, 'the relay never saw the mock AIS position');
    for (const socket of aisstream.clients) socket.terminate();
    await until(async () => !(await aisReady()), 'the relay never noticed the dropped socket');
    assert.deepEqual(await publish(), { aisAvailable: true, vessels: 1 }, 'a position seconds old still counts');
    await sleep(4_100);
    assert.deepEqual(await publish(), { aisAvailable: false, vessels: 0 }, 'past the freshness budget only the roster counts');
  } finally {
    await stop(child);
    for (const socket of aisstream.clients) socket.terminate();
    await new Promise((resolve) => aisstream.close(resolve));
    await upstash.close();
  }
});

test('theater-posture publishes valid vessel-only evidence', async () => {
  const upstash = await createUpstashMock();
  // Vessel counts need a live feed: contacts kept from before an outage are not scored.
  const aisstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(aisstream, 'listening');
  aisstream.on('connection', (socket) => socket.on('message', () => socket.send(JSON.stringify({
    MessageType: 'PositionReport',
    MetaData: { MMSI: 338123456, ShipName: 'USS TEST', latitude: 30, longitude: 45 },
    Message: { PositionReport: { Latitude: 30, Longitude: 45, TrueHeading: 90, Sog: 12, Cog: 91 } },
  }))));
  const { child, ready } = spawnRelay({
    RELAY_TEST_ADSB_MODE_SEQUENCE: 'empty',
    AIS_FEED_PROVIDER: 'aisstream',
    AIS_SECONDARY_FEED_PROVIDER: '',
    AISSTREAM_API_KEY: 'as_test',
    AISSTREAM_URL: `ws://127.0.0.1:${aisstream.address().port}`,
    ...upstash.env,
  });

  try {
    const { port } = await ready;
    const deadline = Date.now() + 10_000;
    while (!JSON.parse((await get(port, '/ais/snapshot')).body).status?.currentPositionReady) {
      assert.ok(Date.now() < deadline, 'the relay never saw the mock AIS position');
      await sleep(25);
    }
    const trigger = await get(port, '/__test/seed-theater-posture');
    assert.equal(trigger.status, 200, `trigger failed: ${trigger.body}`);

    const seedMetaSets = upstash.setsFor('seed-meta:theater-posture');
    assert.equal(seedMetaSets.length, 1);
    const seedMeta = JSON.parse(seedMetaSets[0].command[2]);
    assert.equal(seedMeta.sourceVersion, 'vessel-only');
    assert.equal(seedMeta.recordCount, 1);
    assert.equal(upstash.setsFor('theater-posture:sebuf:v1').length, 1);
    assert.equal(upstash.setsFor('theater_posture:sebuf:stale:v1').length, 1);
    assert.equal(upstash.setsFor('theater-posture:sebuf:backup:v1').length, 1);
    const live = JSON.parse(upstash.setsFor('theater-posture:sebuf:v1')[0].command[2]).data;
    assert.equal(live.aisAvailable, true);
    assert.deepEqual(live.aisSources, ['aisstream']);

    const metrics = JSON.parse((await get(port, '/metrics')).body);
    assert.equal(metrics.theaterPosture.lastRun.source, 'vessel-only');
    assert.equal(metrics.theaterPosture.lastRun.flightCount, 0);
    assert.equal(metrics.theaterPosture.lastRun.vesselCount, 1);
    assert.equal(metrics.theaterPosture.lastRun.published, true);
    assert.equal(metrics.theaterPosture.emptyRejectionsSinceBoot, 0);
    assert.deepEqual(metrics.theaterPosture.sourceCountsSinceBoot, { opensky: 0, adsbLol: 0, wingbits: 0, vesselOnly: 1 });
  } finally {
    await stop(child);
    for (const socket of aisstream.clients) socket.terminate();
    await new Promise((resolve) => aisstream.close(resolve));
    await upstash.close();
  }
});

test('theater-posture reports a canonical envelope write failure separately', async () => {
  const upstash = await createUpstashMock({
    setResponses: {
      'theater-posture:sebuf:v1': [{ result: 'ERR canonical unavailable' }],
    },
  });
  const { child, ready } = spawnRelay({
    WINGBITS_API_KEY: 'test-wingbits-key',
    ...upstash.env,
  });

  try {
    const { port } = await ready;
    const trigger = await get(port, '/__test/seed-theater-posture');
    assert.equal(trigger.status, 200, `trigger failed: ${trigger.body}`);

    const metrics = JSON.parse((await get(port, '/metrics')).body);
    assert.equal(metrics.theaterPosture.lastRun.redisOk, false);
    assert.equal(metrics.theaterPosture.lastRun.seedMetaOk, false);
    assert.equal(metrics.theaterPosture.lastRun.published, false);
    assert.equal(metrics.theaterPosture.lastRun.reason, 'write-failed');
    assert.ok(metrics.theaterPosture.lastRun.attemptedAt);
    assert.ok(!('seededAt' in metrics.theaterPosture.lastRun));
    assert.equal(upstash.setsFor('seed-meta:theater-posture').length, 0);
    assert.deepEqual(metrics.theaterPosture.sourceCountsSinceBoot, { opensky: 0, adsbLol: 0, wingbits: 0, vesselOnly: 0 });
  } finally {
    await stop(child);
    await upstash.close();
  }
});

test('theater-posture reports a seed-meta write failure separately', async () => {
  const upstash = await createUpstashMock({
    setResponses: {
      'seed-meta:theater-posture': [{ result: 'ERR seed-meta unavailable' }],
    },
  });
  const { child, ready } = spawnRelay({
    WINGBITS_API_KEY: 'test-wingbits-key',
    ...upstash.env,
  });

  try {
    const { port } = await ready;
    const trigger = await get(port, '/__test/seed-theater-posture');
    assert.equal(trigger.status, 200, `trigger failed: ${trigger.body}`);

    const metrics = JSON.parse((await get(port, '/metrics')).body);
    assert.equal(metrics.theaterPosture.lastRun.redisOk, true);
    assert.equal(metrics.theaterPosture.lastRun.seedMetaOk, false);
    assert.equal(metrics.theaterPosture.lastRun.published, false);
    assert.equal(metrics.theaterPosture.lastRun.reason, 'write-failed');
    assert.ok(metrics.theaterPosture.lastRun.attemptedAt);
    assert.ok(!('seededAt' in metrics.theaterPosture.lastRun));
    assert.deepEqual(metrics.theaterPosture.sourceCountsSinceBoot, { opensky: 0, adsbLol: 0, wingbits: 0, vesselOnly: 0 });
  } finally {
    await stop(child);
    await upstash.close();
  }
});

test('theater-posture does not publish while the shared producer lock is held', async () => {
  const upstash = await createUpstashMock({
    setResponses: {
      'seed-lock:theater-posture': [{ result: null }],
    },
  });
  const { child, ready } = spawnRelay({
    WINGBITS_API_KEY: 'test-wingbits-key',
    ...upstash.env,
  });

  try {
    const { port } = await ready;
    const trigger = await get(port, '/__test/seed-theater-posture');
    assert.equal(trigger.status, 200, `trigger failed: ${trigger.body}`);
    assert.equal(upstash.setsFor('theater-posture:sebuf:v1').length, 0);
    assert.equal(upstash.setsFor('seed-meta:theater-posture').length, 0);
  } finally {
    await stop(child);
    await upstash.close();
  }
});

test('theater-posture OpenSky success is attributed to opensky, and /metrics stays auth-gated', async () => {
  const upstash = await createUpstashMock();
  const { child, ready } = spawnRelay({
    RELAY_SHARED_SECRET: 'test-relay-secret',
    I_UNDERSTAND_THIS_DISABLES_AUTH: '',
    // One 200 is all a cycle should need — the seed issues a single global query.
    RELAY_TEST_OPENSKY_STATUS_SEQUENCE: '200',
    ...upstash.env,
  });
  const auth = { 'x-relay-key': 'test-relay-secret' };

  try {
    const { port } = await ready;

    // theaterPosture attribution must never ship on an unauthenticated surface.
    const unauthorized = await get(port, '/metrics');
    assert.equal(unauthorized.status, 401, '/metrics must stay auth-gated');

    // The seed cycle's own /opensky self-request runs through the authed
    // route (x-relay-key), matching the production configuration.
    const trigger = await get(port, '/__test/seed-theater-posture', auth);
    assert.equal(trigger.status, 200, `trigger failed: ${trigger.body}`);

    const seedMetaSets = upstash.setsFor('seed-meta:theater-posture');
    assert.equal(seedMetaSets.length, 1);
    assert.equal(JSON.parse(seedMetaSets[0].command[2]).sourceVersion, 'opensky');

    const metrics = JSON.parse((await get(port, '/metrics', auth)).body);
    assert.equal(metrics.theaterPosture.lastRun.source, 'opensky');
    assert.equal(metrics.theaterPosture.lastRun.flightCount, 1);
    assert.deepEqual(metrics.theaterPosture.sourceCountsSinceBoot, { opensky: 1, adsbLol: 0, wingbits: 0, vesselOnly: 0 });
    assert.ok(metrics.opensky.success >= 1, 'a real OpenSky 200 must be recorded as opensky success');
    // Credit budget (#6222): one seed cycle must debit exactly ONE upstream
    // /states/all. Every bbox above 400 sq° costs the same 4 credits as a
    // global query, so a per-region loop multiplies spend against the
    // 4,000/day quota while seeing less. upstreamFetches is the credit
    // counter — cache hits and dedup do not increment it.
    assert.equal(
      metrics.opensky.upstreamFetches, 1,
      `theater-posture debited ${metrics.opensky.upstreamFetches} OpenSky upstream fetches in one ` +
      'cycle; expected exactly 1 global query.',
    );
  } finally {
    await stop(child);
    await upstash.close();
  }
});

test('theater-posture uses adsb.lol, then Wingbits, without routine OpenSky debits', async () => {
  const upstash = await createUpstashMock();
  const { child, ready } = spawnRelay({
    RELAY_TEST_ADSB_MODE_SEQUENCE: 'flight,empty,malformed',
    WINGBITS_API_KEY: 'test-wingbits-key',
    ...upstash.env,
  });

  try {
    const { port } = await ready;

    // Cycle 1: adsb.lol serves one military aircraft — the win must be
    // attributed to adsb.lol, not Wingbits (catches swapped fallback arms).
    const first = await get(port, '/__test/seed-theater-posture');
    assert.equal(first.status, 200, `trigger 1 failed: ${first.body}`);
    let metrics = JSON.parse((await get(port, '/metrics')).body);
    assert.equal(metrics.theaterPosture.lastRun.source, 'adsb.lol');
    assert.equal(metrics.theaterPosture.lastRun.flightCount, 1);

    // Cycle 2: adsb.lol answers an authoritative empty — the chain stops
    // without consulting Wingbits, but no evidence means there is no valid
    // posture publication. Preserve the last-known-good Redis envelopes and
    // metadata instead of replacing them with a fresh zero-record snapshot.
    const second = await get(port, '/__test/seed-theater-posture');
    assert.equal(second.status, 200, `trigger 2 failed: ${second.body}`);

    const seedMetaSets = upstash.setsFor('seed-meta:theater-posture');
    assert.equal(seedMetaSets.length, 1);
    assert.equal(JSON.parse(seedMetaSets[0].command[2]).sourceVersion, 'adsb.lol');
    assert.equal(upstash.setsFor('theater-posture:sebuf:v1').length, 1);
    assert.equal(upstash.setsFor('theater_posture:sebuf:stale:v1').length, 1);
    assert.equal(upstash.setsFor('theater-posture:sebuf:backup:v1').length, 1);

    const metricsAfterQuiet = JSON.parse((await get(port, '/metrics')).body);
    assert.equal(
      metricsAfterQuiet.opensky.requests,
      0,
      'healthy adsb.lol cycles must not debit the authenticated OpenSky budget',
    );

    metrics = JSON.parse((await get(port, '/metrics')).body);
    assert.equal(metrics.theaterPosture.lastRun.source, 'vessel-only');
    assert.equal(metrics.theaterPosture.lastRun.published, false);
    assert.equal(metrics.theaterPosture.lastRun.reason, 'no-input-records');
    assert.equal(metrics.theaterPosture.emptyRejectionsSinceBoot, 1);
    // The Wingbits stub would have contributed a flight had the chain
    // consulted it: adsb.lol's authoritative empty answer stops the chain.
    assert.equal(metrics.theaterPosture.lastRun.flightCount, 0);
    assert.deepEqual(metrics.theaterPosture.sourceCountsSinceBoot, { opensky: 0, adsbLol: 1, wingbits: 0, vesselOnly: 0 });

    // Cycle 3: adsb.lol returns malformed success, so Wingbits is the recovery source. OpenSky is
    // last-resort only and must not be touched while Wingbits is usable.
    const third = await get(port, '/__test/seed-theater-posture');
    assert.equal(third.status, 200, `trigger 3 failed: ${third.body}`);
    metrics = JSON.parse((await get(port, '/metrics')).body);
    assert.equal(metrics.theaterPosture.lastRun.source, 'wingbits');
    assert.equal(metrics.theaterPosture.lastRun.published, true);
    assert.equal(metrics.theaterPosture.lastRun.flightCount, 1);
    assert.equal(metrics.opensky.requests, 0, 'Wingbits recovery must precede authenticated OpenSky');
    assert.equal(metrics.theaterPosture.emptyRejectionsSinceBoot, 1);
    assert.deepEqual(metrics.theaterPosture.sourceCountsSinceBoot, { opensky: 0, adsbLol: 1, wingbits: 1, vesselOnly: 0 });
  } finally {
    await stop(child);
    await upstash.close();
  }
});

// Google answers a rejected RPC with HTTP 200 and a `wrb.fr` row whose payload
// slot is null and whose error slot holds the RPC status. Captured verbatim
// from GetShoppingResults on 2026-10-16, when every search returned this.
// Results-page bodies in the live framing: the shopping payload is the `ds:1`
// block, and a rejected search carries `errorHasStatus: true` instead.
const googlePage = (dataJson) => `<script>AF_initDataCallback({key: 'ds:1', hash: '9', data:${dataJson}, sideChannel: {}});</script>`;
const GOOGLE_PAGE_REJECTION = `<script>AF_initDataCallback({key: 'ds:1',  data:[3,null,[["type.googleapis.com/travel.frontend.flights.ErrorResponse",[]]]],errorHasStatus: true,});</script>`;
const googleShoppingPage = (items) => googlePage(JSON.stringify([null, null, items, null]));
const googleFlightRow = () => {
  const leg = [];
  Object.assign(leg, { 3: 'JFK', 6: 'LHR', 8: [18, 30], 10: [6, 45], 11: 435, 20: [2026, 11, 15], 21: [2026, 11, 16], 22: ['BA', '178'] });
  const flight = [];
  Object.assign(flight, { 2: [leg], 9: 435 });
  return [flight, [[null, 512]]];
};

test('Google Flights rejections fail the relay call instead of reading as zero flights', async () => {
  const { child, ready } = spawnRelay({
    RELAY_GOOGLE_FLIGHTS_RATE_LIMIT_MAX: '1000',
    RELAY_TEST_GOOGLE_STATUS_SEQUENCE: Array(11).fill('200').join(','),
    RELAY_TEST_GOOGLE_BODY_SEQUENCE: JSON.stringify([
      GOOGLE_PAGE_REJECTION,
      ...Array(8).fill(GOOGLE_PAGE_REJECTION),
      googleShoppingPage(null),
      googleShoppingPage([[googleFlightRow()]]),
    ]),
  });

  try {
    const { port } = await ready;

    const rejected = await get(port, '/google-flights/search?origin=JFK&destination=LHR&departure_date=2026-11-15');
    assert.equal(rejected.status, 502, 'an error page is an upstream failure, not an empty result');
    assert.match(JSON.parse(rejected.body).error, /Google Flights rejected the search/);

    const rejectedDates = await get(port, '/google-flights/search-dates?origin=JFK&destination=LHR&start_date=2026-11-15&end_date=2026-11-22');
    assert.equal(rejectedDates.status, 502);
    assert.match(JSON.parse(rejectedDates.body).error, /Google Flights rejected the search/);

    const empty = await get(port, '/google-flights/search?origin=JFK&destination=LHR&departure_date=2026-11-16');
    assert.equal(empty.status, 200, 'a well-formed payload without flight rows is a genuine empty result');
    assert.deepEqual(JSON.parse(empty.body).flights, []);

    const found = await get(port, '/google-flights/search?origin=JFK&destination=LHR&departure_date=2026-11-17');
    assert.equal(found.status, 200);
    const [flight] = JSON.parse(found.body).flights;
    assert.equal(flight.price, 512);
    assert.equal(flight.legs[0].flightNumber, '178');
  } finally {
    await stop(child);
  }
});

test('Google Flights pages or rows in an unexpected shape fail instead of reading as results', async () => {
  const { child, ready } = spawnRelay({
    RELAY_GOOGLE_FLIGHTS_RATE_LIMIT_MAX: '1000',
    RELAY_TEST_GOOGLE_STATUS_SEQUENCE: '200,200,200,200',
    RELAY_TEST_GOOGLE_BODY_SEQUENCE: JSON.stringify([
      '<html><body>Our systems have detected unusual traffic</body></html>',
      googlePage('{}'),
      googlePage('[1,'),
      googleShoppingPage([[[[], []]]]),
    ]),
  });

  try {
    const { port } = await ready;
    for (const [day, reason] of [
      ['15', /Google Flights returned a page without flight results/],
      ['16', /Google Flights returned an unrecognized payload/],
      ['17', /Google Flights returned an unreadable results page/],
      ['18', /Google Flights returned flight rows in an unrecognized shape/],
    ]) {
      const response = await get(port, `/google-flights/search?origin=JFK&destination=LHR&departure_date=2026-11-${day}`);
      assert.equal(response.status, 502, `departure 2026-11-${day} must not read as a successful search`);
      assert.match(JSON.parse(response.body).error, reason);
    }
  } finally {
    await stop(child);
  }
});

// From the relay's Railway address Google serves the results page with the
// shopping payload cut to its two header entries (2027-01-02: every route,
// both IP families). A genuine no-flights page keeps ~24 entries. The single
// search retries through the residential proxy; the 31-page date search does
// not, because each page is 2-3 MB of proxy traffic.
const GOOGLE_WITHHELD_PAGE = googlePage('[[null,null,0,"token"],[[8]]]');

test('a withheld Google Flights page is a failure, and a single search retries it through the proxy', async () => {
  const noProxy = spawnRelay({
    RELAY_GOOGLE_FLIGHTS_RATE_LIMIT_MAX: '1000',
    RELAY_TEST_GOOGLE_STATUS_SEQUENCE: '200',
    RELAY_TEST_GOOGLE_BODY_SEQUENCE: JSON.stringify([GOOGLE_WITHHELD_PAGE]),
    PROXY_URL: '',
  });
  try {
    const { port } = await noProxy.ready;
    const withheld = await get(port, '/google-flights/search?origin=LHR&destination=DXB&departure_date=2026-11-15');
    assert.equal(withheld.status, 502, 'a withheld page must not read as zero flights');
    assert.match(JSON.parse(withheld.body).error, /Google Flights withheld the results/);
  } finally {
    await stop(noProxy.child);
  }

  const proxyLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gf-proxy-')), 'calls.jsonl');
  const proxyCalls = () => (fs.existsSync(proxyLog) ? fs.readFileSync(proxyLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
  const proxied = spawnRelay({
    RELAY_GOOGLE_FLIGHTS_RATE_LIMIT_MAX: '1000',
    RELAY_TEST_GOOGLE_STATUS_SEQUENCE: Array(9).fill('200').join(','),
    RELAY_TEST_GOOGLE_BODY_SEQUENCE: JSON.stringify(Array(9).fill(GOOGLE_WITHHELD_PAGE)),
    // A plain-HTTP proxy keeps its connection type: forcing TLS would fail it.
    PROXY_URL: 'http://127.0.0.1:9',
    RELAY_TEST_GOOGLE_PROXY_LOG: proxyLog,
    // A consent redirect first, then the full page: one redirect is retried.
    RELAY_TEST_GOOGLE_PROXY_SEQUENCE: JSON.stringify([
      { status: 302, location: 'https://www.google.com/sgsync?url=x' },
      { status: 200, body: googleShoppingPage([[googleFlightRow()]]) },
    ]),
  });
  try {
    const { port } = await proxied.ready;
    const found = await get(port, '/google-flights/search?origin=LHR&destination=DXB&departure_date=2026-11-16');
    assert.equal(found.status, 200, found.body);
    const [flight] = JSON.parse(found.body).flights;
    assert.equal(flight.price, 512);
    assert.deepEqual(proxyCalls(), [{ tls: false }, { tls: false }], 'one redirect retried, over the configured plain-HTTP proxy');

    const dates = await get(port, '/google-flights/search-dates?origin=LHR&destination=DXB&start_date=2026-11-15&end_date=2026-11-22');
    assert.equal(dates.status, 502, 'the date search reports the withheld pages instead of buying 8 proxied pages');
    assert.match(JSON.parse(dates.body).error, /Google Flights withheld the results/);
    assert.equal(proxyCalls().length, 2, 'the date search sends no page through the proxy');
  } finally {
    await stop(proxied.child);
  }

  // Credentials on a plain-HTTP proxy would cross the network in the clear,
  // in the CONNECT request: refuse before anything is sent.
  const cleartextLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gf-proxy-')), 'calls.jsonl');
  const cleartext = spawnRelay({
    RELAY_GOOGLE_FLIGHTS_RATE_LIMIT_MAX: '1000',
    RELAY_TEST_GOOGLE_STATUS_SEQUENCE: '200',
    RELAY_TEST_GOOGLE_BODY_SEQUENCE: JSON.stringify([GOOGLE_WITHHELD_PAGE]),
    PROXY_URL: 'http://user:pass@127.0.0.1:9',
    RELAY_TEST_GOOGLE_PROXY_SEQUENCE: JSON.stringify([{ status: 200, body: googleShoppingPage([[googleFlightRow()]]) }]),
    RELAY_TEST_GOOGLE_PROXY_LOG: cleartextLog,
  });
  try {
    const { port } = await cleartext.ready;
    const refused = await get(port, '/google-flights/search?origin=LHR&destination=DXB&departure_date=2026-11-17');
    assert.equal(refused.status, 502);
    assert.match(JSON.parse(refused.body).error, /plain-HTTP proxy with credentials/);
    assert.equal(fs.existsSync(cleartextLog), false, 'no request goes to a proxy that would receive the credentials in the clear');
  } finally {
    await stop(cleartext.child);
  }
});

// A relay deploy starts with an empty in-memory feed and waits
// TELEGRAM_STARTUP_DELAY_MS before its first poll. On 2026-10-27 that left
// /telegram/feed answering `enabled: true, items: []` for 3 minutes, and every
// open dashboard replaced 50 posts with "No messages available" on its next
// refresh. The last good poll is snapshotted to Redis and served until the new
// container polls.
const TELEGRAM_ITEMS_SNAPSHOT_KEY = 'intelligence:telegram-feed:items:v1';

test('a restarted relay serves the last Telegram snapshot before its first poll', async () => {
  const savedAt = new Date(Date.now() - 90_000).toISOString();
  const snapshotItems = [
    { id: 'clashreport:41', source: 'telegram', channel: 'clashreport', channelTitle: 'Clash Report', text: 'Tanker on fire near Hormuz', ts: savedAt, topic: 'conflict', tags: [], earlySignal: true, mediaUrls: [] },
    { id: 'witness:7', source: 'telegram', channel: 'witness', channelTitle: 'Witness', text: 'Second post', ts: savedAt, topic: 'breaking', tags: [], earlySignal: true, mediaUrls: [] },
  ];
  const upstash = await createUpstashMock({
    getValues: { [TELEGRAM_ITEMS_SNAPSHOT_KEY]: { savedAt, items: snapshotItems } },
  });
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '600000',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_POLL: 'true',
    ...upstash.env,
  });
  const { child, port } = await relay.ready;

  try {
    let feed = null;
    for (let attempt = 0; attempt < 50; attempt++) {
      feed = JSON.parse((await get(port, '/telegram/feed?limit=50')).body);
      if (feed.items.length) break;
      await sleep(100);
    }
    assert.deepEqual(feed.items.map(item => item.id), ['clashreport:41', 'witness:7']);
    assert.equal(feed.enabled, true);
    // updatedAt is when those posts were last polled, not the restart time.
    assert.equal(feed.updatedAt, savedAt);
    assert.doesNotMatch(relay.getOutput(), /Telegram poll loop started/, 'the snapshot must arrive before any poll');
  } finally {
    await stop(child);
    await upstash.close();
  }
});

test('a restored Telegram snapshot drops entries that are not feed items', async () => {
  const savedAt = new Date(Date.now() - 90_000).toISOString();
  const upstash = await createUpstashMock({
    getValues: {
      [TELEGRAM_ITEMS_SNAPSHOT_KEY]: {
        savedAt,
        items: [
          null,
          { text: 'no id' },
          { id: 'bad:1', ts: { toString: null } },
          { id: 'bad:2', ts: 'not a date' },
          { id: 'bad:3', ts: savedAt, topic: { toString: null } },
          { id: 'clashreport:41', source: 'telegram', channel: 'clashreport', channelTitle: 'Clash Report', text: 'Tanker on fire near Hormuz', ts: savedAt, topic: 'conflict', tags: [], earlySignal: true, mediaUrls: [] },
        ],
      },
    },
  });
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '600000',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_POLL: 'true',
    ...upstash.env,
  });
  const { child, port } = await relay.ready;

  try {
    let feed = null;
    for (let attempt = 0; attempt < 50; attempt++) {
      feed = JSON.parse((await get(port, '/telegram/feed?limit=50')).body);
      if (feed.items.length) break;
      await sleep(100);
    }
    assert.deepEqual(feed.items.map(item => item.id), ['clashreport:41']);
    // A null entry used to reach the topic filter and fail the request.
    const filtered = await get(port, '/telegram/feed?limit=50&topic=conflict');
    assert.equal(filtered.status, 200);
    assert.deepEqual(JSON.parse(filtered.body).items.map(item => item.id), ['clashreport:41']);
  } finally {
    await stop(child);
    await upstash.close();
  }
});

test('a successful Telegram poll snapshots its items to Redis', async () => {
  const upstash = await createUpstashMock();
  const relay = spawnRelay({
    TELEGRAM_API_ID: '123',
    TELEGRAM_API_HASH: 'test-hash',
    TELEGRAM_SESSION: 'test-session',
    TELEGRAM_STARTUP_DELAY_MS: '0',
    RELAY_TEST_TELEGRAM: 'true',
    RELAY_TEST_TELEGRAM_POLL: 'true',
    RELAY_TEST_TELEGRAM_MESSAGES: JSON.stringify([{ id: 9, message: 'Strait of Hormuz update', date: Math.floor(Date.now() / 1000) }]),
    ...upstash.env,
  });
  const { child } = await relay.ready;

  try {
    let sets = [];
    for (let attempt = 0; attempt < 200; attempt++) {
      sets = upstash.setsFor(TELEGRAM_ITEMS_SNAPSHOT_KEY);
      if (sets.length) break;
      await sleep(100);
    }
    assert.ok(sets.length, 'the poll must write the items snapshot');
    const [, , value, ex, ttl] = sets[0].command;
    const snapshot = JSON.parse(value);
    assert.ok(snapshot.items.length > 0);
    assert.ok(snapshot.items.every(item => item.text === 'Strait of Hormuz update'));
    assert.ok(Number.isFinite(Date.parse(snapshot.savedAt)));
    assert.equal(ex, 'EX');
    assert.equal(ttl, '1800');
  } finally {
    await stop(child);
    await upstash.close();
  }
});

const telegramSnapshotEnv = {
  TELEGRAM_API_ID: '123',
  TELEGRAM_API_HASH: 'test-hash',
  TELEGRAM_SESSION: 'test-session',
  TELEGRAM_STARTUP_DELAY_MS: '0',
  TELEGRAM_SNAPSHOT_GZIP: 'true',
  RELAY_TEST_TELEGRAM: 'true',
  RELAY_TEST_TELEGRAM_POLL: 'true',
};
const telegramHealthKey = 'intelligence:telegram-feed:v1';
const telegramMetaKey = 'seed-meta:' + telegramHealthKey;
const telegramText = 'تحديث الملاحة 🌍 航行消息 • Звіт — '.repeat(12);
const telegramMessages = JSON.stringify(Array.from({ length: 6 }, (_, id) => ({
  id: id + 1, message: telegramText, date: 1796000000 + id,
})));

test('Telegram compressed SET survives a restart with writes disabled and a plain rewrite', async t => {
  const rawGetValues = {};
  const redis = await createUpstashMock({ rawGetValues });
  const writer = spawnRelay({ ...telegramSnapshotEnv, ...redis.env, RELAY_TEST_TELEGRAM_MESSAGES: telegramMessages });
  const { port } = await writer.ready;
  try {
    await t.waitFor(() => {
      for (const key of [TELEGRAM_ITEMS_SNAPSHOT_KEY, telegramHealthKey, telegramMetaKey]) {
        assert.equal(redis.setsFor(key).length, 1);
      }
    });
    const { command } = redis.setsFor(TELEGRAM_ITEMS_SNAPSHOT_KEY)[0];
    const stored = command[2];
    assert.match(stored, /^"gz64:[A-Za-z0-9+/]+=*"$/);
    assert.deepEqual(command.slice(3), ['EX', '1800']);
    const json = gunzipSync(Buffer.from(JSON.parse(stored).slice(5), 'base64')).toString();
    const snapshot = JSON.parse(json);
    assert.ok(Buffer.byteLength(JSON.stringify(command)) < Buffer.byteLength(JSON.stringify(command.with(2, json))));
    const live = JSON.parse((await get(port, '/telegram/feed?limit=200')).body);
    assert.deepEqual(snapshot, { savedAt: live.updatedAt, items: live.items });
    assert.equal(live.items.length, 200);
    assert.equal(live.items[0].text, telegramText);
    const health = redis.setsFor(telegramHealthKey)[0].command;
    const meta = redis.setsFor(telegramMetaKey)[0].command;
    assert.equal(JSON.parse(health[2]).count, 200);
    assert.deepEqual(health.slice(3), ['EX', '1800']);
    assert.equal(JSON.parse(meta[2]).recordCount, 200);
    assert.deepEqual(meta.slice(3), ['EX', '900']);
    await stop(writer.child);

    rawGetValues[TELEGRAM_ITEMS_SNAPSHOT_KEY] = stored;
    const reader = spawnRelay({
      ...telegramSnapshotEnv, ...redis.env, TELEGRAM_SNAPSHOT_GZIP: 'false',
      TELEGRAM_STARTUP_DELAY_MS: '600000', TELEGRAM_MAX_FEED_ITEMS: '50',
    });
    try {
      const restart = await reader.ready;
      await t.waitFor(() => assert.match(reader.getOutput(), /Telegram feed restored/));
      const feed = JSON.parse((await get(restart.port, '/telegram/feed?limit=200')).body);
      assert.equal(feed.updatedAt, live.updatedAt);
      assert.deepEqual(feed.items, live.items.slice(0, 50));
      const channel = feed.items[0].channel;
      const filtered = JSON.parse((await get(restart.port, '/telegram/feed?channel=' + channel)).body);
      assert.deepEqual(filtered.items, feed.items.filter(item => item.channel === channel));
      assert.equal(redis.setsFor(TELEGRAM_ITEMS_SNAPSHOT_KEY).length, 1);
    } finally {
      await stop(reader.child);
    }

    const rollback = spawnRelay({
      ...telegramSnapshotEnv, ...redis.env, TELEGRAM_SNAPSHOT_GZIP: 'false',
      RELAY_TEST_TELEGRAM_MESSAGES: telegramMessages,
    });
    try {
      await rollback.ready;
      await t.waitFor(() => assert.equal(redis.setsFor(TELEGRAM_ITEMS_SNAPSHOT_KEY).length, 2));
      const plain = JSON.parse(redis.setsFor(TELEGRAM_ITEMS_SNAPSHOT_KEY)[1].command[2]);
      assert.deepEqual(plain.items, live.items);
      assert.ok(Date.parse(plain.savedAt) > Date.parse(live.updatedAt));
    } finally {
      await stop(rollback.child);
    }
  } finally {
    await stop(writer.child);
    await redis.close();
  }
});

test('a failed Telegram snapshot SET does not suppress the live feed or health', async t => {
  const redis = await createUpstashMock({ setResponses: { [TELEGRAM_ITEMS_SNAPSHOT_KEY]: { error: 'private failure' } } });
  const relay = spawnRelay({ ...telegramSnapshotEnv, ...redis.env, RELAY_TEST_TELEGRAM_MESSAGES: telegramMessages });
  try {
    const { port } = await relay.ready;
    await t.waitFor(() => assert.match(relay.getOutput(), /Telegram snapshot write failed/));
    assert.doesNotMatch(relay.getOutput(), /private failure|تحديث الملاحة/);
    assert.equal(JSON.parse((await get(port, '/telegram/feed')).body).items[0].text, telegramText);
    assert.equal(redis.setsFor(telegramHealthKey).length, 1);
    assert.equal(redis.setsFor(telegramMetaKey).length, 1);
  } finally {
    await stop(relay.child);
    await redis.close();
  }
});

test('zero successful Telegram channels write neither snapshot nor health', async t => {
  const redis = await createUpstashMock();
  const relay = spawnRelay({ ...telegramSnapshotEnv, ...redis.env, RELAY_TEST_TELEGRAM_RPC_REJECT_USERNAMES: '*' });
  try {
    await relay.ready;
    await t.waitFor(() => assert.match(relay.getOutput(), /Telegram poll: 0\//));
    for (const key of [TELEGRAM_ITEMS_SNAPSHOT_KEY, telegramHealthKey, telegramMetaKey]) {
      assert.equal(redis.setsFor(key).length, 0);
    }
  } finally {
    await stop(relay.child);
    await redis.close();
  }
});

// Requiring the relay starts the server. Isolate the real snapshot code so we
// can stop gzip/gunzip mid-flight and inspect the private freshness clock.
function snapshotHarness(overrides = {}) {
  const source = readFileSync(path.join(__dirname, 'ais-relay.cjs'), 'utf8');
  const config = source.slice(source.indexOf('const TELEGRAM_ITEMS_SNAPSHOT_KEY'), source.indexOf('const TELEGRAM_RESOLVE_CACHE_TTL_MS'));
  const functions = source.slice(source.indexOf('async function encodeTelegramSnapshot'), source.indexOf('function startTelegramPollLoop'));
  const state = { items: [], lastPollAt: 0, lastSuccessfulPollAt: 0 };
  const writes = [];
  const load = new Function('zlib', 'promisify', 'process', 'telegramState', 'writes', `
    const UPSTASH_ENABLED = true, TELEGRAM_MAX_FEED_ITEMS = 200;
    const upstashSet = async (_, value) => { writes.push(value); return true; };
    let stored;
    const upstashGet = async () => stored;
    ${config}
    ${functions}
    return { state: telegramState, writes, encode: encodeTelegramSnapshot,
      save(value) { saveTelegramSnapshot(value); return telegramSnapshotWrite; },
      restore(value) { stored = value; return restoreTelegramSnapshot(); } };
  `);
  return load({ ...zlib, ...overrides }, require('node:util').promisify, { env: telegramSnapshotEnv }, state, writes);
}

test('Telegram snapshot compression bounds match the reader and preserve plain fallback', async () => {
  const { encode, restore, state } = snapshotHarness();
  const savedAt = new Date().toISOString();
  const snapshot = { savedAt, items: [{ id: 'a:1', ts: savedAt, text: '' }] };
  const limit = 1024 * 1024;
  snapshot.items[0].text = 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(snapshot)));
  const encoded = await encode(snapshot);
  assert.match(encoded, /^gz64:/);
  snapshot.items[0].text += 'x';
  assert.equal(await encode(snapshot), snapshot);
  const gzip = text => 'gz64:' + gzipSync(text).toString('base64');
  await assert.rejects(restore(gzip(JSON.stringify(snapshot))), { code: 'ERR_BUFFER_TOO_LARGE' });
  await assert.rejects(restore(gzip('private invalid JSON')), SyntaxError);
  await assert.rejects(restore('gz64:YWJj'));
  await restore('gz64:' + 'A'.repeat(512 * 1024 + 4));
  await restore(encoded + '!');
  assert.equal(state.lastPollAt, 0);
  assert.equal(state.items.length, 0);
  await restore(encoded);
  assert.equal(state.items[0].text.length, snapshot.items[0].text.length - 1);
  assert.equal(state.lastPollAt, Date.parse(savedAt));
  assert.equal(state.lastSuccessfulPollAt, 0);
  const empty = { savedAt, items: [] };
  assert.equal(await encode(empty), empty);
  snapshot.items[0].text = require('node:crypto').randomBytes(450_000).toString('base64');
  assert.equal(await encode(snapshot), snapshot, 'oversized gzip must fall back to legacy JSON');
  snapshot.items[0].text = telegramText;
  const failed = snapshotHarness({ gzip: (_, opts, cb) => cb(new Error('gzip failed')) });
  assert.equal(await failed.encode(snapshot), snapshot);
});

test('a completed empty poll wins while Telegram gunzip is pending', async () => {
  const pending = Promise.withResolvers();
  const { state, restore } = snapshotHarness({ gunzip: (...args) => pending.resolve(args) });
  const savedAt = new Date().toISOString();
  const value = { savedAt, items: [{ id: 'a:1', ts: savedAt }] };
  const restoring = restore('gz64:' + gzipSync(JSON.stringify(value)).toString('base64'));
  const args = await pending.promise;
  state.lastPollAt = Date.now() + 1;
  zlib.gunzip(...args);
  await restoring;
  assert.deepEqual(state.items, []);
  assert.equal(state.lastSuccessfulPollAt, 0);
});

test('a slow Telegram gzip cannot overwrite a later snapshot', async () => {
  const pending = Promise.withResolvers();
  let calls = 0;
  const { save, writes } = snapshotHarness({
    gzip: (...args) => {
      if (++calls > 1) return zlib.gzip(...args);
      pending.resolve(args);
    },
  });
  const earlier = save({ savedAt: 'first', items: [] });
  const later = save({ savedAt: 'second', items: [] });
  const args = await pending.promise;
  assert.equal(calls, 1);
  zlib.gzip(...args);
  await Promise.all([earlier, later]);
  assert.deepEqual(writes.map(value => value.savedAt), ['first', 'second']);
});
