import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { __testing__ } from '../server/worldmonitor/news/v1/list-feed-digest';
import { __resetKeyPrefixCacheForTests, getKeyPrefix } from '../server/_shared/redis';
import { DIGEST_ACCUMULATOR_KEY, DIGEST_ACCUMULATOR_TTL } from '../server/_shared/cache-keys';
import { STORY_ALIAS_PUBLISH_SCRIPT, STORY_ALIAS_SINGLETONS_SCRIPT } from '../shared/story-alias-publish-script.mjs';

const originalFetch = globalThis.fetch;
const originalRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
const originalRedisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
const originalVercelEnv = process.env.VERCEL_ENV;
const originalLocalApiMode = process.env.LOCAL_API_MODE;
const originalDateNow = Date.now;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalRedisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = originalRedisUrl;
  if (originalRedisToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
  else process.env.UPSTASH_REDIS_REST_TOKEN = originalRedisToken;
  if (originalVercelEnv === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = originalVercelEnv;
  if (originalLocalApiMode === undefined) delete process.env.LOCAL_API_MODE;
  else process.env.LOCAL_API_MODE = originalLocalApiMode;
  Date.now = originalDateNow;
  __resetKeyPrefixCacheForTests();
});

function item(index: number) {
  return {
    source: `Farm ${index}`,
    originPublisher: '',
    originPublisherTrusted: false,
    title: `Story headline ${index}`,
    link: `https://example.test/story/${index}`,
    publishedAt: 1_750_000_000_000 + index,
    isAlert: false,
    level: 'medium' as const,
    category: 'general',
    confidence: 0.9,
    classSource: 'keyword' as const,
    importanceScore: 42,
    credibilityScore: 50,
    corroborationCount: 1,
    entityCorroborationCount: 0,
    lang: 'en',
    description: '',
    isOpinion: false,
    isFeelGood: false,
    isEphemeralLiveCoverage: false,
  };
}

describe('news story tracking pipeline command budget', () => {
  function enableRedis(): void {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
    process.env.VERCEL_ENV = 'preview';
    delete process.env.LOCAL_API_MODE;
  }

  function okResponse(commands: Array<Array<string | number>>): Response {
    return new Response(JSON.stringify(commands.map(([verb]) => ({ result: verb === 'EVAL' ? 1 : 'OK' }))), { status: 200 });
  }

  it('indexes each hash in its first batch only, including across a duplicate-only batch', async () => {
    enableRedis();
    Date.now = () => 1_750_000_100_000;
    const batches: Array<Array<Array<string | number>>> = [];
    globalThis.fetch = async (_, init) => {
      const commands = JSON.parse(String(init?.body));
      batches.push(commands);
      return okResponse(commands);
    };
    const first = Array.from({ length: 80 }, (_, i) => `canonical-${i}`);
    const hashes = [...first, ...first, 'last'];
    const items = hashes.map((_, i) => ({ ...item(i), source: 'Reuters' }));
    await __testing__.writeStoryTracking(items, 'tech', 'en', hashes);

    const key = getKeyPrefix() + DIGEST_ACCUMULATOR_KEY('tech', 'en');
    const now = String(Date.now());
    // Keep each index write adjacent to its story, even if a pipeline stops partway.
    assert.deepEqual(batches.slice(0, 3).map(batch => batch.length), [80 * 9, 80 * 4, 9]);
    for (const [i, hash] of first.entries()) {
      assert.deepEqual(batches[0]?.[i * 9 + 4], ['ZADD', key, now, hash]);
    }
    assert.deepEqual(batches.slice(0, 3).map(batch => batch.filter(([, target]) => target === key)), [
      first.map(hash => ['ZADD', key, now, hash]),
      [],
      [['ZADD', key, now, 'last']],
    ]);
    assert.deepEqual(batches[3], [['EXPIRE', key, DIGEST_ACCUMULATOR_TTL]]);
    assert.deepEqual(batches[4]?.[0]?.slice(0, 2), ['ZREMRANGEBYSCORE', key]);
    assert.equal(batches.flat().filter(([verb]) => verb === 'SADD').length, items.length);
  });

  it('stops later batches, aliases and pruning on an accumulator error but still refreshes the TTL', async () => {
    enableRedis();
    const key = getKeyPrefix() + DIGEST_ACCUMULATOR_KEY('tech', 'en');
    const batches: Array<Array<Array<string | number>>> = [];
    globalThis.fetch = async (_, init) => {
      const commands: Array<Array<string | number>> = JSON.parse(String(init?.body));
      batches.push(commands);
      return Response.json(commands.map(([verb, target]) =>
        verb === 'ZADD' && target === key ? { error: 'failed' } : { result: 'OK' }));
    };
    const items = Array.from({ length: 81 }, (_, i) => item(i));
    const hashes = items.map((_, i) => `canonical-${i}`);
    const aliases = new Map([['canonical-0', new Set(['member'])]]);
    await __testing__.writeStoryTracking(items, 'tech', 'en', hashes, aliases);

    assert.equal(batches[0]?.length, 80 * 10);
    assert.equal(batches[0]?.filter(([verb, , field, value]) =>
      verb === 'HSETNX' && field === 'anchorEligible' && value === '0').length, 80);
    assert.deepEqual(batches.slice(1), [[['EXPIRE', key, DIGEST_ACCUMULATOR_TTL]]]);
  });

  it('commits each complete alias group through a fenced atomic script and keeps base pipelines within the command budget', async () => {
    enableRedis();

    const requests: Array<{ url: string; commands: Array<Array<string | number>> }> = [];
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (!url.endsWith('/pipeline') && !url.endsWith('/multi-exec')) {
        throw new Error(`unexpected Redis endpoint: ${url}`);
      }
      const commands = JSON.parse(String(init?.body)) as Array<Array<string | number>>;
      requests.push({ url, commands });
      return okResponse(commands);
    }) as typeof fetch;

    const items = Array.from({ length: 80 }, (_, index) => item(index));
    const hashes = items.map((_, index) => `canonical-${index}`);
    const aliases = new Map<string, Set<string>>(
      hashes.map((hash) => [
        hash,
        new Set(Array.from({ length: 5 }, (_, aliasIndex) => `${hash}-member-${aliasIndex}`)),
      ]),
    );

    await __testing__.writeStoryTracking(items, 'tech', 'en', hashes, aliases);

    const pipelines = requests.filter(({ url }) => url.endsWith('/pipeline'));
    const allCommands = pipelines.flatMap(({ commands }) => commands);
    const aliasScripts = allCommands.filter(([verb]) => verb === 'EVAL');
    const aliasLocks = allCommands.filter(([verb, key]) =>
      verb === 'SET' && String(key).includes('story:alias:publish-lock:v1'));
    const aliasPipelineRequests = pipelines.filter(({ commands }) =>
      commands.some(([verb]) => verb === 'EVAL'));
    assert.ok(
      pipelines.every(({ commands }) => commands.length <= __testing__.MAX_REDIS_PIPELINE_COMMANDS),
      'base tracking pipelines must stay within the hard Redis command limit',
    );
    assert.equal(
      allCommands.filter(([verb, key]) =>
        verb === 'SET' && String(key).includes('story:alias:v1:')).length,
      0,
      'continuity aliases must not be mixed into arbitrary base pipeline chunks',
    );
    assert.equal(aliasLocks.length, 1, 'one fenced lease covers the complete alias publication');
    assert.equal(aliasScripts.length, hashes.length, 'each canonical group gets one atomic alias script');
    assert.equal(aliasPipelineRequests.length, 1, 'independent alias groups share one Redis round-trip');
    assert.equal(aliasPipelineRequests[0]?.commands.length, hashes.length);
    assert.ok(
      aliasScripts.every((command) => {
        const keyCount = Number(command[2]);
        const aliasKeys = command.slice(4, 3 + keyCount);
        return keyCount === 6
          && String(command[3]).includes('story:alias:publish-lock:v1')
          && aliasKeys.length === 5
          && aliasKeys.every((key) => String(key).includes('story:alias:v1:'));
      }),
      'every complete alias group must use one fenced atomic script',
    );
  });

  for (const [sizes, partition] of [
    [[1], [1]], [[1, 1], [1, 1]], [[1, 1, 1], [3]],
    [Array(31).fill(1), [31]], [Array(32).fill(1), [32]],
    [Array(33).fill(1), [32, 1]], [Array(34).fill(1), [32, 1, 1]], [Array(35).fill(1), [32, 3]],
    [[1, 1, 3, 1, 2, 1, 1], [1, 1, 1, 1, 1, 1, 1]],
    [[1, 1, 1, 3, 1, 1, 2, 1, 1, 1], [3, 1, 1, 1, 1, 3]],
  ] as [number[], number[]][]) {
    it(`preserves ordered alias keys and adopted hashes across ${sizes.length} groups`, async () => {
      enableRedis();
      const requests: Array<Array<Array<string | number>>> = [];
      globalThis.fetch = async (_, init) => {
        const commands = JSON.parse(String(init?.body));
        requests.push(commands);
        return okResponse(commands);
      };
      const hashes = sizes.map((_, i) => `canonical-${i}`);
      const aliases = new Map(hashes.map((hash, i) =>
        [hash, new Set(Array.from({ length: sizes[i]! }, (_, j) => `member-${i}-${j}`))]));
      await __testing__.writeStoryTracking(sizes.map((_, i) => item(i)), 'tech', 'en', hashes, aliases);

      const lock = getKeyPrefix() + 'story:alias:publish-lock:v1';
      const token = requests.flat().find(([verb, key]) => verb === 'SET' && key === lock)?.[2];
      assert.match(String(token), /^[0-9a-f-]{36}$/);
      const pipelines = requests.filter(commands => commands[0]?.[0] === 'EVAL');
      let offset = 0;
      const expected = partition.map(count => {
        const targets = hashes.slice(offset, offset + count);
        offset += count;
        const keys = targets.flatMap(hash => [...aliases.get(hash)!].map(m => getKeyPrefix() + 'story:alias:v1:' + m));
        return ['EVAL', count === 1 ? STORY_ALIAS_PUBLISH_SCRIPT : STORY_ALIAS_SINGLETONS_SCRIPT,
          String(keys.length + 1), lock, ...keys, token, ...targets, '604800'];
      });
      assert.deepEqual(pipelines, [expected]);
    });
  }

  it('checks the deadline again after acquiring the publication lease', async () => {
    enableRedis();
    let now = 1000;
    Date.now = () => now;
    const requests: Array<Array<string | number>> = [];
    globalThis.fetch = async (_, init) => {
      const commands = JSON.parse(String(init?.body));
      requests.push(...commands);
      if (commands[0][0] === 'SET') now = 1020;
      return okResponse(commands);
    };
    const hashes = ['a', 'b', 'c'];
    await __testing__.writeStoryTracking([item(0), item(1), item(2)], 'tech', 'en', hashes,
      new Map(hashes.map(hash => [hash, new Set([hash])])), 1020);
    assert.deepEqual(requests.at(-1)?.slice(-3), ['NX', 'PX', 20]);
  });

  it('defers even earlier singleton batches when a later group is oversized', async () => {
    enableRedis();
    const requests: Array<{ url: string; commands: Array<Array<string | number>> }> = [];
    globalThis.fetch = (async (input, init) => {
      const commands = JSON.parse(String(init?.body)) as Array<Array<string | number>>;
      requests.push({ url: String(input), commands });
      return okResponse(commands);
    }) as typeof fetch;

    const hashes = Array.from({ length: 33 }, (_, i) => `canonical-${i}`);
    const items = hashes.map((_, i) => item(i));
    const aliases = new Map(hashes.map(hash => [hash, new Set([hash])]));
    aliases.set(hashes.at(-1)!, new Set(Array.from(
      { length: __testing__.MAX_REDIS_PIPELINE_COMMANDS + 1 },
      (_, index) => `member-${index}`,
    )));

    await __testing__.writeStoryTracking(items, 'tech', 'en', hashes, aliases);

    assert.equal(
      requests.flatMap(({ commands }) => commands).filter(([verb]) => verb === 'EVAL').length,
      0,
      'a group too large for one script must not be split into visible aliases',
    );
    assert.equal(
      requests.flatMap(({ commands }) => commands).filter(([verb, key]) =>
        verb === 'SET' && String(key).includes('story:alias:v1:')).length,
      0,
    );
  });

  it('stops before the next tracking batch when the absolute deadline is spent', async () => {
    enableRedis();
    let now = 10_000;
    const deadlineAt = now + 20;
    Date.now = () => now;
    const requests: Array<{ url: string; commands: Array<Array<string | number>> }> = [];
    let trackingPipelineCount = 0;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const commands = JSON.parse(String(init?.body)) as Array<Array<string | number>>;
      requests.push({ url, commands });
      if (url.endsWith('/pipeline') && commands.some(([verb]) => verb === 'HINCRBY')) {
        trackingPipelineCount += 1;
        if (trackingPipelineCount === 1) now = deadlineAt;
      }
      return okResponse(commands);
    }) as typeof fetch;

    const items = Array.from({ length: 160 }, (_, index) => item(index));
    const hashes = items.map((_, index) => `canonical-${index}`);

    await __testing__.writeStoryTracking(items, 'tech', 'en', hashes, undefined, deadlineAt);

    assert.equal(trackingPipelineCount, 1, 'the expired deadline must stop the second serial batch');
    assert.equal(
      requests.flatMap(({ commands }) => commands).filter(([verb]) => verb === 'EVAL').length,
      0,
      'unconfirmed base tracking must not publish aliases',
    );
  });

  it('keeps a canonical eligible when its display representative is low tier', async () => {
    enableRedis();
    const requests: Array<{ url: string; commands: Array<Array<string | number>> }> = [];
    globalThis.fetch = (async (input, init) => {
      const commands = JSON.parse(String(init?.body)) as Array<Array<string | number>>;
      requests.push({ url: String(input), commands });
      return okResponse(commands);
    }) as typeof fetch;

    const lowTierRepresentative = { ...item(0), source: 'Farm A', importanceScore: 99 };
    const trustedMember = { ...item(1), source: 'Reuters', importanceScore: 1 };
    await __testing__.writeStoryTracking(
      [lowTierRepresentative, trustedMember],
      'tech',
      'en',
      ['canonical', 'canonical'],
    );

    assertEligibleRepresentative(requests.flatMap(({ commands }) => commands));
  });

  it('keeps full-cluster eligibility when the trusted member is outside the displayed slice', async () => {
    enableRedis();
    const requests: Array<{ url: string; commands: Array<Array<string | number>> }> = [];
    globalThis.fetch = (async (input, init) => {
      const commands = JSON.parse(String(init?.body)) as Array<Array<string | number>>;
      requests.push({ url: String(input), commands });
      return okResponse(commands);
    }) as typeof fetch;

    const displayedLowTierMember = { ...item(0), source: 'Farm A', importanceScore: 99 };
    await __testing__.writeStoryTracking(
      [displayedLowTierMember],
      'tech',
      'en',
      ['canonical'],
      undefined,
      Number.POSITIVE_INFINITY,
      new Map([['canonical', true]]),
    );

    assertEligibleRepresentative(requests.flatMap(({ commands }) => commands));
  });

  function assertEligibleRepresentative(commands: Array<Array<string | number>>): void {
    const writes = commands.filter(([verb, key]) =>
      verb === 'HSET' && String(key).includes('story:track:v1:canonical'));
    assert.equal(writes.length, 1);
    const fields = writes[0]!;
    assert.ok(fields.includes('title'));
    assert.equal(fields[fields.indexOf('anchorEligible') + 1], '1');
    assert.ok(!commands.some(([verb, , field]) => verb === 'HSETNX' && field === 'anchorEligible'));
  }

  it('keeps a slow-cadence feed track row alive for its feed window', async () => {
    enableRedis();
    const requests: Array<Array<Array<string | number>>> = [];
    globalThis.fetch = async (_, init) => {
      const commands = JSON.parse(String(init?.body)) as Array<Array<string | number>>;
      requests.push(commands);
      return okResponse(commands);
    };
    const sumlator = { ...item(0), source: 'Sumlator Web CVE' };
    await __testing__.writeStoryTracking([sumlator], 'tech', 'en', ['slow']);
    await __testing__.writeStoryTracking([item(1)], 'tech', 'en', ['fast']);

    const expireFor = (hash: string) => requests.flat().find(([verb, key]) =>
      verb === 'EXPIRE' && String(key).endsWith(`story:track:v1:${hash}`));
    assert.equal(expireFor('slow')?.[2], 2160 * 60 * 60, 'slow feed track row must outlive its 90-day window');
    assert.equal(expireFor('fast')?.[2], 604800, 'ordinary feed track rows keep STORY_TTL');
  });

  it('preserves a slow-cadence hash TTL and maxAgeHours when an ordinary feed mentions it', async () => {
    enableRedis();
    const requests: Array<Array<Array<string | number>>> = [];
    globalThis.fetch = async (_, init) => {
      const commands = JSON.parse(String(init?.body)) as Array<Array<string | number>>;
      requests.push(commands);
      return okResponse(commands);
    };
    const sumlator = { ...item(0), source: 'Sumlator Web CVE' };
    // Same cycle, shared hash written once from a mixed feed set.
    await __testing__.writeStoryTracking([sumlator, item(1)], 'tech', 'en', ['same', 'same']);
    // Later cycle: only the ordinary feed mentions the shared hash, but the
    // persisted slow-feed row keeps its window.
    await __testing__.writeStoryTracking(
      [item(2)],
      'tech',
      'en',
      ['same'],
      undefined,
      Number.POSITIVE_INFINITY,
      undefined,
      undefined,
      undefined,
      new Map([['same', { firstSeen: 1, mentionCount: 1, maxAgeHours: 2160 }]]),
    );
    const sameCommands = requests.flat().filter((command) =>
      command.some((value) => String(value).endsWith('story:track:v1:same')));
    const expires = sameCommands.filter(([verb]) => verb === 'EXPIRE');
    assert.ok(expires.length >= 2);
    assert.ok(expires.every((command) => command[2] === 2160 * 60 * 60),
      'ordinary feed mention must not shrink the shared slow-feed track TTL');
    const hsets = sameCommands.filter(([verb, , ...fields]) => verb === 'HSET' && fields.includes('maxAgeHours'));
    assert.ok(hsets.length >= 2);
    for (const command of hsets) {
      assert.equal(command[command.indexOf('maxAgeHours') + 1], '2160',
        'ordinary feed mention must keep the persisted slow-feed window on the shared row');
    }
  });
});
