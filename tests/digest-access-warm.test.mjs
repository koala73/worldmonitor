// The compose pre-pass used to resolve entitlement for one user at a time.
// The 900 s cache never survives the 30 min cron gap, so every tick paid two
// GETs, one Convex call and two SETs per user in series before composing.
// This runs the real cron script against a stubbed fetch and counts calls.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/seed-digest-notifications.mjs', import.meta.url));

// USERS: { userId: 'paid' | 'free' | 'trial' | 'expired' | 'cached' | 'down' | 'briefonly' }
const stub = `
import Module from 'node:module';
// scripts/package.json dependencies are not installed in the unit shards.
const load = Module._load;
Module._load = function (request, ...rest) {
  return request === 'resend' ? { Resend: class {} } : load.call(this, request, ...rest);
};
const USERS = JSON.parse(process.env.STUB_USERS);
const stats = { entitlement: [], inFlight: 0, maxInFlight: 0, accessGets: [], accessSets: [] };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const redis = ([cmd, ...args]) => {
  const cached = (key) => (key === 'relay:entitlement:user_cached' ? '1' : null);
  if (cmd === 'MGET') return args.map(cached);
  if (args[0]?.startsWith('relay:')) (cmd === 'GET' ? stats.accessGets : stats.accessSets).push(args[0]);
  return cmd === 'GET' ? cached(args[0]) : null;
};
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  if (url.hostname === 'redis.invalid') {
    if (url.pathname === '/pipeline' || url.pathname === '/multi-exec') {
      return json(JSON.parse(init.body).map((command) => ({ result: redis(command) })));
    }
    return json({ result: redis(url.pathname.slice(1).split('/').map(decodeURIComponent)) });
  }
  if (url.pathname === '/relay/digest-rules') {
    return json(Object.keys(USERS).filter((id) => USERS[id] !== 'briefonly').map((userId) => ({
      userId, variant: 'full', enabled: true, digestMode: 'daily', channels: ['email'],
      digestHour: new Date().getUTCHours(), digestTimezone: 'UTC',
    })));
  }
  if (url.pathname === '/relay/brief-only-users') {
    return json(Object.keys(USERS).filter((id) => USERS[id] === 'briefonly'));
  }
  if (url.pathname === '/relay/entitlement') {
    const { userId } = JSON.parse(init.body);
    stats.entitlement.push(userId);
    stats.maxInFlight = Math.max(stats.maxInFlight, ++stats.inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    stats.inFlight--;
    const kind = USERS[userId];
    if (kind === 'down') return json({}, 503);
    const now = Date.now();
    return json({
      tier: kind === 'paid' ? 1 : 0,
      digestTrialStartedAt: kind === 'trial' ? now - 1000 : kind === 'expired' ? now - 2000 : null,
      digestTrialEndsAt: kind === 'trial' ? now + 3_600_000 : kind === 'expired' ? now - 1000 : null,
    });
  }
  return json({});
};
process.on('exit', () => process.stdout.write('\\nSTATS ' + JSON.stringify(stats) + '\\n'));
`;

function run(users) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(stub)}`, script], {
      env: {
        PATH: process.env.PATH,
        // Keeps loadEnvFile from reading this checkout's .env.local.
        NODE_ENV: 'test',
        STUB_USERS: JSON.stringify(users),
        UPSTASH_REDIS_REST_URL: 'https://redis.invalid',
        UPSTASH_REDIS_REST_TOKEN: 'test',
        CONVEX_SITE_URL: 'https://convex.invalid',
        CONVEX_NOTIFICATION_RELAY_SECRET: 'test',
        BRIEF_URL_SIGNING_SECRET: 'x'.repeat(40),
        RESEND_API_KEY: 'test',
      },
    });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const stats = out.match(/^STATS (.*)$/m);
      if (code !== 0 || !stats) return reject(new Error(`digest exited ${code}\n${out}`));
      resolve({ out, stats: JSON.parse(stats[1]) });
    });
  });
}

const calls = (stats, userId) => stats.entitlement.filter((id) => id === userId).length;
const population = (kind, n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`user_${kind}${i}`, kind]));

test('cache misses resolve a few at a time, without re-reading keys the MGET proved absent', async () => {
  const users = { ...population('paid', 20), ...population('free', 2), ...population('trial', 2),
    ...population('expired', 2), user_cached: 'cached', user_brief: 'briefonly' };
  const { out, stats } = await run(users);

  assert.equal(stats.maxInFlight, 8);
  assert.deepEqual(stats.accessGets, []);
  assert.equal(calls(stats, 'user_cached'), 0);
  for (const userId of Object.keys(users).filter((id) => !['user_cached', 'user_brief'].includes(id))) {
    assert.equal(calls(stats, userId), 1, userId);
  }
  assert.equal(stats.accessSets.length, 2 * 26);
  // Same users composed (20 paid, 2 trial, 1 cached) and skipped as before.
  assert.match(out, /brief: compose_success=0 compose_failed=0 deferred=0 total_users=23\b/);
  for (const userId of ['user_free0', 'user_expired0']) {
    assert.match(out, new RegExp(`Skipping ${userId} — not PRO`));
  }
});

test('a failed lookup stays uncached: compose proceeds, the annotate loop does not retry, send does and skips', async () => {
  const users = population('down', 20);
  const { out, stats } = await run(users);

  assert.match(out, /brief: compose_success=0 compose_failed=0 deferred=0 total_users=20\b/);
  // One lookup before compose and one retry on the send path. A third would
  // mean an outage makes the start of the run slower than it used to be.
  for (const userId of Object.keys(users)) {
    assert.equal(calls(stats, userId), 2, userId);
    assert.match(out, new RegExp(`Skipping ${userId} — not PRO`));
  }
  assert.deepEqual(stats.accessSets, []);
});
