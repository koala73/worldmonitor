// The digest reads classification labels and story aliases with MGET, so each
// read is billed per chunk rather than per key.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { buildClassifyCacheKey } from '../server/worldmonitor/intelligence/v1/_shared';
import { classifyByKeyword } from '../server/worldmonitor/news/v1/_classifier';
import { __testing__ } from '../server/worldmonitor/news/v1/list-feed-digest';
import { __resetKeyPrefixCacheForTests } from '../server/_shared/redis';

const require = createRequire(import.meta.url);
const { buildClassifyCandidateMap } = require('../scripts/lib/digest-stale-gate.cjs') as {
  buildClassifyCandidateMap: (
    digest: unknown,
    xCandidates: unknown[],
    variant: string,
    now: number,
    recencyMs: number,
  ) => Map<string, unknown>;
};

const { enrichWithAiCache, readAdoptionState } = __testing__;
type DigestItem = Parameters<typeof enrichWithAiCache>[0][number];
type Command = string[];
type Entry = { result?: unknown; error?: string };

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };
let requests: Array<{ path: string; commands: Command[] }> = [];
let warnings: string[] = [];
const originalWarn = console.warn;

/** A Redis REST fake. `override` may replace the reply to one command. */
function fakeRedis(rows: Map<string, string>, override?: (command: Command, index: number) => Entry | undefined) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const commands = JSON.parse(String(init?.body)) as Command[];
    requests.push({ path: new URL(String(input)).pathname, commands });
    const reply = commands.map((command, index): Entry => {
      const replaced = override?.(command, index);
      if (replaced) return replaced;
      const [verb, ...args] = command;
      if (verb === 'GET') return { result: rows.get(args[0]!) ?? null };
      if (verb === 'MGET') return { result: args.map((key) => rows.get(key) ?? null) };
      if (verb === 'HMGET') return { result: JSON.parse(rows.get(args[0]!) ?? '[null,null,null]') };
      throw new Error(`unexpected command ${verb}`);
    });
    return new Response(JSON.stringify(reply), { status: 200 });
  }) as typeof fetch;
}

beforeEach(() => {
  requests = [];
  warnings = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
  delete process.env.LOCAL_API_MODE;
  delete process.env.VERCEL_ENV;
  __resetKeyPrefixCacheForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.warn = originalWarn;
  process.env = { ...originalEnv };
  __resetKeyPrefixCacheForTests();
});

const items = (count: number) => Array.from({ length: count }, (_, i) => ({
  source: 'Reuters World', title: `Port strike number ${i} halts traffic`, level: 'low',
  category: 'general', confidence: 0.3, classSource: 'keyword', isAlert: false, lang: 'en',
}) as unknown as DigestItem);

const LABEL = JSON.stringify({ level: 'medium', category: 'economic' });

async function labelRows(list: DigestItem[], prefix = ''): Promise<Map<string, string>> {
  const keys = await Promise.all(list.map((item) => buildClassifyCacheKey(item.title)));
  return new Map(keys.map((key) => [`${prefix}${key}`, LABEL]));
}

const labelled = (list: DigestItem[]) => list.filter((item) => item.classSource === 'llm').length;

describe('classification labels are read with MGET', () => {
  for (const [title, level, category] of [
    ['Iran strikes a ceasefire deal with Israel', 'critical', 'diplomatic'],
    ['Russia Strikes Kyiv on Invasion Anniversary', 'critical', 'conflict'],
    ['Anniversary of Russian invasion reopens old wounds in Ukraine', 'info', 'general'],
  ] as const) {
    it(`preserves the correct alert decision after enrichment: ${title}`, async () => {
      const keyword = classifyByKeyword(title);
      const item = items(1)[0]!;
      Object.assign(item, {
        title, level: keyword.level, category: keyword.category,
        confidence: keyword.confidence, classSource: keyword.source,
        isAlert: keyword.level === 'critical' || keyword.level === 'high',
      });
      fakeRedis(new Map([[await buildClassifyCacheKey(title), JSON.stringify({ level, category })]]));
      await enrichWithAiCache([item]);
      assert.equal(item.level, level);
      assert.equal(item.isAlert, level === 'critical');
    });
  }

  it('reads 2,600 labels in one request of six commands', async () => {
    const list = items(2_600);
    fakeRedis(await labelRows(list));
    await enrichWithAiCache(list);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.path, '/pipeline');
    assert.deepEqual(requests[0]!.commands.map((c) => [c[0], c.length - 1]), [
      ['MGET', 500], ['MGET', 500], ['MGET', 500], ['MGET', 500], ['MGET', 500], ['MGET', 100],
    ]);
    assert.equal(labelled(list), 2_600);
    assert.deepEqual(warnings, []);
  });

  it('prefixes every key on a preview deployment', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_GIT_COMMIT_SHA = 'abcdef123456';
    __resetKeyPrefixCacheForTests();
    const list = items(3);
    fakeRedis(await labelRows(list, 'preview:abcdef12:'));
    await enrichWithAiCache(list);
    assert.ok(requests[0]!.commands.flatMap((c) => c.slice(1)).every((key) => key.startsWith('preview:abcdef12:')));
    assert.equal(labelled(list), 3);
  });

  it('loses only the failed chunks and says how many keys', async () => {
    const list = items(1_600);
    fakeRedis(await labelRows(list), (_, index) => {
      if (index === 1) return { error: 'ERR boom' };
      if (index === 2) return { result: [LABEL] };
      return undefined;
    });
    await enrichWithAiCache(list);
    assert.equal(labelled(list), 600);
    assert.ok(warnings.some((line) => line.includes('lost 1000 of 1600 key(s)')), warnings.join('\n'));
  });

  it('skips only the missing or malformed key', async () => {
    const list = items(4);
    const rows = await labelRows(list);
    const keys = [...rows.keys()];
    rows.delete(keys[0]!);
    rows.set(keys[1]!, '{not json');
    rows.set(keys[2]!, JSON.stringify('__WM_NEG__'));
    fakeRedis(rows);
    await enrichWithAiCache(list);
    assert.deepEqual(list.map((item) => item.classSource), ['keyword', 'keyword', 'keyword', 'llm']);
    assert.deepEqual(warnings, []);
  });

  it('does not throw on a reply that is not an array', async () => {
    const list = items(2);
    globalThis.fetch = (async () => new Response('null', { status: 200 })) as typeof fetch;
    await enrichWithAiCache(list);
    assert.equal(labelled(list), 0);
  });

  it('reads the desktop cache in sidecar mode', async () => {
    process.env.LOCAL_API_MODE = 'tauri-sidecar';
    const list = items(2);
    const { sidecarCacheSet } = await import('../server/_shared/sidecar-cache');
    for (const item of list) sidecarCacheSet(await buildClassifyCacheKey(item.title), JSON.parse(LABEL), 60);
    fakeRedis(new Map());
    await enrichWithAiCache(list);
    assert.equal(labelled(list), 2);
    assert.equal(requests.length, 0);
    assert.deepEqual(warnings, []);
  });

  it('keeps keyword labels when the request fails', async () => {
    const list = items(3);
    globalThis.fetch = (async () => new Response('{}', { status: 500 })) as typeof fetch;
    await enrichWithAiCache(list);
    assert.equal(labelled(list), 0);
    assert.ok(warnings.some((line) => line.includes('lost 3 of 3 key(s)')), warnings.join('\n'));
  });
});

describe('story tracking HMGET', () => {
  for (const recordsLabelHistory of [true, false]) {
    const fields = recordsLabelHistory
      ? ['firstSeen', 'mentionCount', 'maxAgeHours', 'corrState']
      : ['firstSeen', 'mentionCount', 'maxAgeHours'];
    it(`reads only ${fields.join(', ')} and distinguishes missing rows from errors`, async () => {
      process.env.VERCEL_ENV = 'preview';
      process.env.VERCEL_GIT_COMMIT_SHA = 'abcdef123456';
      const hashes = ['known', 'missing', 'failed'];
      const unread = new Set<string>();
      fakeRedis(new Map(), (_, i) => [
        { result: ['1000', '4', '2160', 'corroborated|2'].slice(0, fields.length) },
        { result: fields.map(() => null) },
        { error: 'ERR boom' },
      ][i]);
      const tracks = await __testing__.readStoryTracks(hashes, Infinity, unread, recordsLabelHistory);
      assert.deepEqual(requests, [{
        path: '/pipeline',
        commands: hashes.map((h) => ['HMGET', `preview:abcdef12:story:track:v1:${h}`, ...fields]),
      }]);
      assert.deepEqual([...tracks], [['known', {
        firstSeen: 1000, mentionCount: 4, maxAgeHours: 2160,
        ...(recordsLabelHistory ? { label: 'corroborated|2' } : {}),
      }]]);
      assert.deepEqual([...unread], ['failed']);
    });

    it(`marks every hash unread on partial or expired ${fields.length}-field reads`, async () => {
      const hashes = ['a', 'b'];
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return Response.json([{ result: ['1000', '4', null].slice(0, fields.length) }]);
      };
      for (const deadline of [Infinity, 0]) {
        const unread = new Set<string>();
        const tracks = await __testing__.readStoryTracks(hashes, deadline, unread, recordsLabelHistory);
        assert.equal(tracks.size, 0);
        assert.deepEqual([...unread], hashes);
      }
      assert.equal(calls, 1);
    });
  }

  it('keeps lifecycle metadata but protects the previous label when its slot is missing', async () => {
    fakeRedis(new Map(), (_, i) => ({ result: i === 0 ? ['1000', '4'] : ['1000', '4', null, null] }));
    const unread = new Set<string>();
    const tracks = await __testing__.readStoryTracks(['short', 'legacy'], Infinity, unread);
    assert.deepEqual(tracks.get('short'), { firstSeen: 1000, mentionCount: 4 });
    assert.deepEqual(tracks.get('legacy'), tracks.get('short'));
    assert.deepEqual([...unread], ['short']);
  });

  it('does not stamp firstSeen=now for unread tracks so an old story cannot re-enter alert candidates on tracking read failure', async () => {
    const now = Date.parse('2027-01-02T12:00:00Z');
    const oldPublishedAt = now - 48 * 60 * 60 * 1000;
    const unread = new Set<string>();
    // Deadline exceeded (0) marks the hash unread and returns no track row.
    const unreadTracks = await __testing__.readStoryTracks(['old-hash'], 0, unread);
    assert.equal(unread.has('old-hash'), true);
    const unreadMeta = __testing__.buildItemStoryMeta(unreadTracks.get('old-hash'), unread.has('old-hash'), 1, now);
    assert.equal(unreadMeta.firstSeen, 0);
    assert.equal(unreadMeta.phase, 'STORY_PHASE_BREAKING');

    // A clean read returning [null, null, null, null] is a genuinely new story.
    fakeRedis(new Map(), () => ({ result: [null, null, null, null] }));
    const cleanUnread = new Set<string>();
    const cleanTracks = await __testing__.readStoryTracks(['new-hash'], Infinity, cleanUnread);
    assert.equal(cleanUnread.has('new-hash'), false);
    const cleanMeta = __testing__.buildItemStoryMeta(cleanTracks.get('new-hash'), cleanUnread.has('new-hash'), 1, now);
    assert.equal(cleanMeta.firstSeen, now);

    const candidates = buildClassifyCandidateMap(
      {
        categories: {
          middleeast: {
            items: [
              { title: '12h story on unread track', source: 'Reuters', publishedAt: now - 12 * 60 * 60 * 1000, storyMeta: unreadMeta },
              { title: '48h old story on clean read', source: 'Reuters', publishedAt: oldPublishedAt, storyMeta: cleanMeta },
              { title: 'Reheadlined 12h story genuinely first seen now', source: 'Reuters', publishedAt: now - 12 * 60 * 60 * 1000, storyMeta: cleanMeta },
            ],
          },
        },
      },
      [],
      'full',
      now,
      6 * 60 * 60 * 1000,
    );
    assert.equal(candidates.has('12h story on unread track'), false);
    assert.equal(candidates.has('48h old story on clean read'), false);
    assert.equal(candidates.has('Reheadlined 12h story genuinely first seen now'), true);
  });
});

describe('story aliases are read with one MGET per member transaction', () => {
  const members = Array.from({ length: 380 }, (_, i) => `member-${i}`);
  const now = Date.now();
  const track = JSON.stringify(['1000', String(now), '1']);
  function adoptionRows(prefix = ''): Map<string, string> {
    const rows = new Map(members.map((h) => [`${prefix}story:track:v1:${h}`, track]));
    rows.set(`${prefix}story:alias:v1:member-7`, 'canonical');
    rows.set(`${prefix}story:alias:v1:member-9`, 'member-9');
    rows.set(`${prefix}story:track:v1:canonical`, JSON.stringify(['500', String(now), '1']));
    return rows;
  }

  it('sends 381 commands for 380 members and adopts the same aliases', async () => {
    fakeRedis(adoptionRows());
    const state = await readAdoptionState(members, now - 1_000, Date.now() + 6_000);
    assert.deepEqual(requests.map((r) => [r.path, r.commands.length]), [['/multi-exec', 381], ['/multi-exec', 1]]);
    const [aliasRead, ...tracks] = requests[0]!.commands;
    assert.deepEqual(aliasRead, ['MGET', ...members.map((h) => `story:alias:v1:${h}`)]);
    assert.ok(tracks.every((c) => c[0] === 'HMGET'));
    assert.deepEqual([...state.aliasTargetByHash], [['member-9', 'member-9'], ['member-7', 'canonical']]);
    assert.equal(state.trackFirstSeenByHash.size, 380);
    assert.equal(state.incompleteHashes.size, 0);
  });

  it('prefixes every alias key on a preview deployment', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_GIT_COMMIT_SHA = 'abcdef123456';
    __resetKeyPrefixCacheForTests();
    fakeRedis(adoptionRows('preview:abcdef12:'));
    const state = await readAdoptionState(members, now - 1_000, Date.now() + 6_000);
    assert.ok(requests[0]!.commands[0]!.slice(1).every((key) => key.startsWith('preview:abcdef12:story:alias:v1:')));
    assert.equal(state.aliasTargetByHash.get('member-7'), 'canonical');
  });

  for (const [name, entry] of [
    ['errors', { error: 'ERR boom' }],
    ['is not an array', { result: null }],
    ['is short', { result: ['canonical'] }],
    ['holds a non-string', { result: ['canonical', 7] }],
  ] as const) {
    it(`leaves the chunk incomplete when the alias reply ${name}`, async () => {
      fakeRedis(adoptionRows(), (command) => (command[0] === 'MGET' ? entry : undefined));
      const state = await readAdoptionState(['member-0', 'member-1'], 0, Date.now() + 6_000);
      assert.equal(state.aliasTargetByHash.size, 0);
      assert.equal(state.trackFirstSeenByHash.size, 0);
      assert.equal(state.incompleteHashes.size, 2);
      assert.equal(requests.length, 1);
    });
  }
});
