import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  MGET_CHUNK_SIZE,
  claimDigestDelivery,
  mgetStringsRaw,
  parseCachedDigestAccessRecord,
  parseLastSentAtRaw,
  parseTrialCacheValue,
  prefetchCooldownRowsFailOpen,
  prefetchLastSentAndAccess,
} from '../scripts/lib/digest-redis-batch.mjs';

it('real Redis rejects a stale delivery snapshot and overlapping sends, then allows retry after expiry', async t => {
  const cli = process.env.REDIS_CLI_BIN || 'redis-cli';
  const server = process.env.REDIS_SERVER_BIN || 'redis-server';
  if ([cli, server].some(bin => spawnSync(bin, ['--version']).status !== 0)) {
    return t.skip('redis-server and redis-cli required');
  }
  const dir = mkdtempSync(join(tmpdir(), 'digest-'));
  const socket = join(dir, 'redis.sock');
  t.after(() => {
    spawnSync(cli, ['-s', socket, 'SHUTDOWN', 'NOSAVE']);
    rmSync(dir, { recursive: true, force: true });
  });
  execFileSync(server, ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no',
    '--daemonize', 'yes', '--pidfile', join(dir, 'pid'), '--logfile', join(dir, 'log')]);
  for (let i = 0; i < 50 && spawnSync(cli, ['-s', socket, 'PING']).status !== 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const redis = (...args) => execFileSync(cli, ['-s', socket, '--raw', ...args], { encoding: 'utf8' }).trim();
  const key = 'digest:last-sent:v1:user:full';
  const claim = sentAt => claimDigestDelivery(key, sentAt, async ([cmd], _timeout, raw) => {
    assert.equal(raw, true);
    return [{ result: Number(redis(...cmd)) }];
  });
  redis('SET', key, JSON.stringify({ sentAt: 2000 }));
  assert.equal(await claim(null), false);
  assert.equal(await claim(1000), false);
  assert.equal(await claim(2000), true);
  assert.equal(await claim(2000), false);
  const ttl = Number(redis('TTL', key + ':sending'));
  assert.ok(ttl > 0 && ttl < 1800);
  redis('EXPIRE', key + ':sending', '0');
  assert.equal(await claim(2000), true);
  assert.equal(redis('GET', key), JSON.stringify({ sentAt: 2000 }));
});

describe('mgetStringsRaw', () => {
  it('returns an empty Map without calling redisPipeline when keys are empty or blank', async () => {
    let calls = 0;
    const out = await mgetStringsRaw(['', null, undefined], async () => {
      calls++;
      return [];
    });
    assert.equal(calls, 0);
    assert.deepEqual([...out.entries()], []);
  });

  it('deduplicates keys and chunks >100 keys into raw MGET commands of MGET_CHUNK_SIZE', async () => {
    const keys = [];
    for (let i = 0; i < 250; i++) keys.push(`k:${i}`);
    keys.push('k:0', 'k:100', ''); // duplicates and blank

    const seenCalls = [];
    const out = await mgetStringsRaw(keys, async (commands, timeoutMs, raw) => {
      seenCalls.push({ commands, timeoutMs, raw });
      return commands.map((cmd) => ({
        result: cmd.slice(1).map((k) => (k === 'k:5' ? null : `val:${k}`)),
      }));
    }, 3_500);

    assert.equal(seenCalls.length, 1);
    assert.equal(seenCalls[0].timeoutMs, 3_500);
    assert.equal(seenCalls[0].raw, true);
    assert.equal(seenCalls[0].commands.length, 3);
    assert.equal(seenCalls[0].commands[0][0], 'MGET');
    assert.equal(seenCalls[0].commands[0].length, 1 + MGET_CHUNK_SIZE);
    assert.equal(seenCalls[0].commands[1].length, 1 + MGET_CHUNK_SIZE);
    assert.equal(seenCalls[0].commands[2].length, 1 + 50);

    assert.ok(out instanceof Map);
    assert.equal(out.size, 250);
    assert.equal(out.get('k:0'), 'val:k:0');
    assert.equal(out.get('k:5'), null);
    assert.equal(out.get('k:249'), 'val:k:249');
  });

  it('returns null on pipeline null, wrong length, chunk error, or truncated chunk result', async () => {
    assert.equal(await mgetStringsRaw(['a', 'b'], async () => null), null);
    assert.equal(await mgetStringsRaw(['a', 'b'], async () => []), null);
    assert.equal(
      await mgetStringsRaw(['a', 'b'], async () => [{ error: 'ERR timeout' }]),
      null,
    );
    assert.equal(
      await mgetStringsRaw(['a', 'b'], async () => [{ result: ['only-one'] }]),
      null,
    );
  });
});

describe('parseLastSentAtRaw & parseCachedDigestAccessRecord', () => {
  it('parses valid sentAt timestamps and returns null on miss or malformed JSON', () => {
    assert.equal(parseLastSentAtRaw('{"sentAt":1700000000000}'), 1700000000000);
    assert.equal(parseLastSentAtRaw('{"sentAt":"nope"}'), null);
    assert.equal(parseLastSentAtRaw('{bad json'), null);
    assert.equal(parseLastSentAtRaw(''), null);
    assert.equal(parseLastSentAtRaw(null), null);
  });

  it('parses trial cache payloads including the explicit none sentinel', () => {
    assert.deepEqual(parseTrialCacheValue('none'), {
      hit: true,
      digestTrialStartedAt: null,
      digestTrialEndsAt: null,
    });
    assert.deepEqual(parseTrialCacheValue('{"startedAt":100,"endsAt":200}'), {
      hit: true,
      digestTrialStartedAt: 100,
      digestTrialEndsAt: 200,
    });
    assert.equal(parseTrialCacheValue('{bad').hit, false);
    assert.equal(parseTrialCacheValue(null).hit, false);
  });

  it('resolves paid tiers immediately and requires a trial cache hit for tier 0', () => {
    assert.deepEqual(parseCachedDigestAccessRecord('2', null), {
      tier: 2,
      digestTrialStartedAt: null,
      digestTrialEndsAt: null,
    });
    assert.deepEqual(parseCachedDigestAccessRecord('0', '{"startedAt":10,"endsAt":20}'), {
      tier: 0,
      digestTrialStartedAt: 10,
      digestTrialEndsAt: 20,
    });
    assert.deepEqual(parseCachedDigestAccessRecord('0', 'none'), {
      tier: 0,
      digestTrialStartedAt: null,
      digestTrialEndsAt: null,
    });
    assert.equal(parseCachedDigestAccessRecord('0', null), null);
    assert.equal(parseCachedDigestAccessRecord('0', '{corrupt'), null);
    assert.equal(parseCachedDigestAccessRecord(null, 'none'), null);
  });
});

describe('prefetchLastSentAndAccess', () => {
  it('hydrates lastSentCache (including confirmed misses) and accessCache while leaving tier-0 missing-trial uncached', async () => {
    const groupedRules = [
      ['paid', [{ userId: 'paid', variant: 'full' }]],
      ['trial', [{ userId: 'trial', variant: 'finance' }]],
      ['free-uncached-trial', [{ userId: 'free-uncached-trial', variant: 'full' }]],
      ['brief-only-user', [{ userId: 'brief-only-user', variant: 'full', briefOnly: true }]],
    ];
    const lastSentCache = new Map();
    const accessCache = new Map();
    let requestedKeys = [];

    await prefetchLastSentAndAccess(groupedRules, {
      lastSentCache,
      accessCache,
      mgetStrings: async (keys) => {
        requestedKeys = keys;
        return new Map([
          ['digest:last-sent:v1:paid:full', '{"sentAt":1000}'],
          ['digest:last-sent:v1:trial:finance', null],
          ['digest:last-sent:v1:free-uncached-trial:full', '{"sentAt":2000}'],
          ['relay:entitlement:paid', '2'],
          ['relay:digest-trial:paid', null],
          ['relay:entitlement:trial', '0'],
          ['relay:digest-trial:trial', '{"startedAt":50,"endsAt":9000}'],
          ['relay:entitlement:free-uncached-trial', '0'],
          ['relay:digest-trial:free-uncached-trial', null],
        ]);
      },
    });

    assert.ok(!requestedKeys.some((k) => k.includes('brief-only-user')));
    assert.equal(lastSentCache.get('digest:last-sent:v1:paid:full'), 1000);
    assert.equal(lastSentCache.has('digest:last-sent:v1:trial:finance'), true);
    assert.equal(lastSentCache.get('digest:last-sent:v1:trial:finance'), null);
    assert.deepEqual(accessCache.get('paid'), {
      tier: 2,
      digestTrialStartedAt: null,
      digestTrialEndsAt: null,
    });
    assert.deepEqual(accessCache.get('trial'), {
      tier: 0,
      digestTrialStartedAt: 50,
      digestTrialEndsAt: 9000,
    });
    assert.equal(
      accessCache.has('free-uncached-trial'),
      false,
      'tier=0 with missing trial key must remain uncached so getUserDigestAccessRecord falls through to Convex',
    );
  });

  it('leaves both caches untouched when mgetStrings returns null or throws', async () => {
    const groupedRules = [['u1', [{ userId: 'u1', variant: 'full' }]]];
    const lastSentCache = new Map();
    const accessCache = new Map();

    await prefetchLastSentAndAccess(groupedRules, {
      lastSentCache,
      accessCache,
      mgetStrings: async () => null,
    });
    assert.equal(lastSentCache.size, 0);
    assert.equal(accessCache.size, 0);

    await prefetchLastSentAndAccess(groupedRules, {
      lastSentCache,
      accessCache,
      mgetStrings: async () => { throw new Error('ECONNRESET'); },
    });
    assert.equal(lastSentCache.size, 0);
    assert.equal(accessCache.size, 0);
  });
});

describe('prefetchCooldownRowsFailOpen', () => {
  it('returns the prefetched Map when MGET succeeds', async () => {
    const warnings = [];
    const expected = new Map([['digest:sent:v1:u1:email:r1:c1', '{"sentAt":123}']]);
    const rows = await prefetchCooldownRowsFailOpen(
      ['digest:sent:v1:u1:email:r1:c1'],
      async () => expected,
      { userId: 'u1', warn: (msg) => warnings.push(msg) },
    );
    assert.equal(rows, expected);
    assert.equal(warnings.length, 0);
  });

  it('logs a warning and returns an empty Map (not null) when mgetStrings returns null or throws', async () => {
    const warnings = [];
    const onNull = await prefetchCooldownRowsFailOpen(
      ['digest:sent:v1:u1:email:r1:c1'],
      async () => null,
      { userId: 'u1', warn: (msg) => warnings.push(msg) },
    );
    assert.ok(onNull instanceof Map);
    assert.equal(onNull.size, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /U5 cooldown: MGET failed for user=u1/);

    const onThrow = await prefetchCooldownRowsFailOpen(
      ['digest:sent:v1:u1:email:r1:c1'],
      async () => { throw new Error('boom'); },
      { userId: 'u2', warn: (msg) => warnings.push(msg) },
    );
    assert.ok(onThrow instanceof Map);
    assert.equal(onThrow.size, 0);
    assert.equal(warnings.length, 2);
    assert.match(warnings[1], /user=u2: boom/);
  });
});
