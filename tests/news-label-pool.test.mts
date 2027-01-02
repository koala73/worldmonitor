// #12282: a local outlet's headline in its own edition (NOS in Dutch) never got
// an LLM label, so it kept the English keyword verdict and never cleared the
// category cap. A non-English build lists those headlines in a label pool; the
// relay labels them under a key only that edition reads.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import {
  LABEL_POOL_MAX_ITEMS,
  __testing__,
  labelPoolClassifyKey,
  labelPoolItems,
  LABEL_POOL_TTL_SECONDS,
  LABEL_POOL_WINDOW_MS,
  labelPoolKey,
} from '../server/worldmonitor/news/v1/list-feed-digest';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';
import { buildClassifyCacheKey } from '../server/worldmonitor/intelligence/v1/_shared';

const relay = createRequire(import.meta.url)('../scripts/lib/label-pool.cjs');
const { enrichWithAiCache, computeImportanceScore, recordLabelPool } = __testing__;
type DigestItem = Parameters<typeof enrichWithAiCache>[0][number];

const now = Date.now();
const FIRE = 'Mogelijke opzet bij waterstofbrand Maasvlakte zorgwekkend';

function item(title: string, extra: Partial<Record<string, unknown>> = {}): DigestItem {
  return {
    source: 'NOS Nieuws', originPublisher: '', originPublisherTrusted: false, title,
    link: `https://nos.nl/artikel/${encodeURIComponent(title)}`, publishedAt: now - 60_000,
    isAlert: false, level: 'info', category: 'general', confidence: 0.3, classSource: 'keyword',
    importanceScore: 0, credibilityScore: 0, corroborationCount: 1, entityCorroborationCount: 0,
    lang: 'nl', description: '', ...extra,
  } as unknown as DigestItem;
}

const ENV_KEYS = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'LOCAL_API_MODE'] as const;

/** Runs enrichWithAiCache against a Redis holding `rows`; returns the keys it read. */
async function enrich(items: DigestItem[], lang: string, rows: Record<string, unknown>, variant?: string): Promise<string[]> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  const read: string[] = [];
  delete process.env.LOCAL_API_MODE;
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const commands = JSON.parse(String(init?.body)) as string[][];
    return new Response(JSON.stringify(commands.map(([, ...keys]) => ({
      result: keys.map((key) => {
        read.push(key);
        return key in rows ? JSON.stringify(rows[key]) : null;
      }),
    }))), { status: 200 });
  }) as typeof fetch;
  try {
    await enrichWithAiCache(items, lang, variant);
    return read;
  } finally {
    globalThis.fetch = originalFetch;
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

describe('label pool (digest side)', () => {
  it('lists an edition\'s unlabelled in-language headlines, best tier first, once each', () => {
    const servable = [
      item('RTL tier 2', { source: 'RTL Nieuws' }),
      item('NOS older', { publishedAt: now - 3_600_000 }),
      item('NOS newer'),
      item('NOS newer', { source: 'RTL Nieuws' }),
      item('Already labelled', { classSource: 'llm' }),
      item('Keyword sure', { level: 'critical', confidence: 0.9 }),
      item('Too old', { publishedAt: now - 13 * 3_600_000 }),
      item('Reuters in English', { source: 'Reuters World', lang: 'en' }),
    ];
    assert.deepEqual(labelPoolItems(servable, now, 'nl').map((i) => [i.title, i.source]), [
      ['NOS newer', 'NOS Nieuws'], ['NOS older', 'NOS Nieuws'], ['RTL tier 2', 'RTL Nieuws'],
    ]);
  });

  it('is empty for the English edition, which the relay already labels', () => {
    assert.deepEqual(labelPoolItems([item('x', { source: 'Reuters World', lang: 'en' })], now, 'en'), []);
  });

  it('is bounded', () => {
    const servable = Array.from({ length: LABEL_POOL_MAX_ITEMS + 20 }, (_, i) => item(`t${i}`));
    assert.equal(labelPoolItems(servable, now, 'nl').length, LABEL_POOL_MAX_ITEMS);
  });
});

describe('enrichWithAiCache reads the edition-scoped label', () => {
  it('lifts a Dutch headline in the Dutch edition past the cap it never cleared', async () => {
    const fire = item(FIRE);
    const scoped = labelPoolClassifyKey(await buildClassifyCacheKey(FIRE), 'nl');
    await enrich([fire], 'nl', { [scoped]: { level: 'high', category: 'infrastructure' } });
    // info + 2 is the LLM upgrade cap.
    assert.equal(fire.level, 'medium');
    assert.equal(fire.classSource, 'llm');
    // Production cutoff for the Dutch Europe list on 2026-12-10 was 51.
    const score = (level: DigestItem['level']) => computeImportanceScore(level, 'NOS Nieuws', 1, now, { title: FIRE });
    assert.ok(score('info') < 51, `unlabelled ${score('info')}`);
    assert.ok(score(fire.level) > 51, `labelled ${score(fire.level)}`);
  });

  it('leaves the English edition on the shared key only, so its ranking is unchanged', async () => {
    const fire = item(FIRE, { source: 'RTL Nieuws' });
    const scoped = labelPoolClassifyKey(await buildClassifyCacheKey(FIRE), 'nl');
    const read = await enrich([fire], 'en', { [scoped]: { level: 'high', category: 'infrastructure' } });
    assert.deepEqual(read, [await buildClassifyCacheKey(FIRE)]);
    assert.equal(fire.level, 'info');
  });

  it('prefers the shared label when the English pass already wrote one', async () => {
    const fire = item(FIRE);
    const shared = await buildClassifyCacheKey(FIRE);
    await enrich([fire], 'nl', {
      [shared]: { level: 'low', category: 'infrastructure' },
      [labelPoolClassifyKey(shared, 'nl')]: { level: 'high', category: 'conflict' },
    });
    assert.deepEqual([fire.level, fire.category], ['low', 'infrastructure']);
  });

  it('never raises an alert from an edition-scoped label', async () => {
    const fire = item(FIRE, { level: 'low', category: 'infrastructure' });
    const scoped = labelPoolClassifyKey(await buildClassifyCacheKey(FIRE), 'nl');
    await enrich([fire], 'nl', { [scoped]: { level: 'high', category: 'infrastructure' } });
    assert.deepEqual([fire.level, fire.classSource, fire.isAlert], ['high', 'llm', false]);
  });

  it('still alerts from the shared label, as before', async () => {
    const fire = item(FIRE, { level: 'low', category: 'infrastructure' });
    await enrich([fire], 'nl', { [await buildClassifyCacheKey(FIRE)]: { level: 'high', category: 'infrastructure' } });
    assert.deepEqual([fire.level, fire.isAlert], ['high', true]);
  });

  it('does not read a scoped label for a headline in another language', async () => {
    const english = item('Hydrogen fire closes Rotterdam port', { source: 'Reuters World', lang: 'en' });
    const read = await enrich([english], 'nl', {});
    assert.deepEqual(read, [await buildClassifyCacheKey(english.title)]);
  });

  it('reads an edition alert-pool LLM label when the shared key is absent, and prefers the shared key when present', async () => {
    const title = 'Abu Dhabi: 1 injured by falling debris after air defence interception';
    const pooled = item(title, { source: 'Gulf News', lang: 'en', level: 'low', category: 'conflict' });
    const shared = await buildClassifyCacheKey(title);
    const poolKey = `${shared}:pool:full`;
    await enrich([pooled], 'en', { [poolKey]: { level: 'high', category: 'conflict' } }, 'full');
    assert.deepEqual([pooled.level, pooled.classSource, pooled.isAlert], ['high', 'llm', true]);

    const both = item(title, { source: 'Gulf News', lang: 'en', level: 'low', category: 'conflict' });
    await enrich([both], 'en', {
      [shared]: { level: 'medium', category: 'military' },
      [poolKey]: { level: 'critical', category: 'conflict' },
    }, 'full');
    assert.deepEqual([both.level, both.category], ['medium', 'military']);
  });
});

describe('label pool (relay side)', () => {
  const pool = (items: unknown[], generatedAt = now) => ({ generatedAt, items });
  const nos = (title: string, ageMs = 60_000) => ({ title, source: 'NOS Nieuws', publishedAt: now - ageMs });

  it('takes one title from each language in turn, and only headlines not in English', () => {
    const picks = relay.selectLabelPoolTitles([
      { lang: 'nl', pool: pool([nos('Brand in waterstofleiding'), nos('Kabinet valt'), { title: 'Fire in Rotterdam', source: 'Reuters World', publishedAt: now }]) },
      { lang: 'de', pool: pool([{ title: 'Brand im Hafen von Rotterdam', source: 'Tagesschau', publishedAt: now }]) },
      { lang: 'fr', pool: pool([nos('Stale pool')], now - 31 * 60_000) },
      { lang: 'it', pool: null },
    ], now);
    assert.deepEqual(picks, [
      { lang: 'nl', title: 'Brand in waterstofleiding' },
      { lang: 'de', title: 'Brand im Hafen von Rotterdam' },
      { lang: 'nl', title: 'Kabinet valt' },
    ]);
  });

  async function pass(
    pools: Record<string, string>,
    answer: (titles: string[]) => unknown,
    { recent = new Map<string, number>(), deadlineAt = Infinity, clock = () => now, failWrites = false } = {},
  ) {
    const writes: Array<[string, string, number]> = [];
    const asked: string[][] = [];
    const stats = await relay.labelLanguagePools('full', {
      pipeline: async (commands: string[][]) => {
        if (commands[0][0] === 'MGET') return [{ result: commands[0].slice(1).map((k) => pools[k] ?? null) }];
        for (const [, key, value, , ttl] of commands) writes.push([key, JSON.parse(value).level, Number(ttl)]);
        return commands.map(() => (failWrites ? { error: 'ERR' } : { result: 'OK' }));
      },
      classify: async (titles: string[]) => { asked.push(titles); await null; return answer(titles); },
      isValidLabel: (l: string, c: string) => ['critical', 'high', 'medium', 'low', 'info'].includes(l) && c === 'infrastructure',
      classifyKey: (t: string) => `classify:sebuf:v6:${t}`,
      batchSize: 2, cacheTtl: 86400, recent, deadlineAt, clock,
    });
    return { stats, writes, asked, recent };
  }
  const nl = (items: unknown[]) => ({ [relay.labelPoolKey('full', 'nl')]: JSON.stringify(pool(items)) });

  it('labels pooled titles under the scoped key and remembers every title it asked about', async () => {
    const { stats, writes, asked, recent } = await pass(
      nl([nos('a'), nos('b'), nos('c')]),
      (titles) => titles.map((_, i) => ({ i, l: i === 0 ? 'medium' : 'bogus', c: 'infrastructure' })),
    );
    assert.deepEqual(asked.flat().sort(), ['a', 'b', 'c']);
    assert.deepEqual(writes.sort(), [['classify:sebuf:v6:a:lang:nl', 'medium', 86400], ['classify:sebuf:v6:c:lang:nl', 'medium', 86400]]);
    assert.deepEqual(stats, { pooled: 3, asked: 3, labelled: 2, skipped: 1, deferred: 0, failed: 0 });
    // The skipped title is asked again sooner than a labelled one.
    assert.ok(recent.get('classify:sebuf:v6:b:lang:nl')! < recent.get('classify:sebuf:v6:a:lang:nl')!);
  });

  it('keys a label on the title exactly as the digest hashes it, padding included', async () => {
    // Feed ingest trims before it decodes entities, so &#160; padding survives,
    // and a title with marks keeps its exact text in the classify identity.
    const padded = ' حَرِيق في ميناء روتردام ';
    const ar = { [relay.labelPoolKey('full', 'ar')]: JSON.stringify(pool([{ title: padded, source: 'Al Jazeera Arabic', publishedAt: now }])) };
    const { writes, asked } = await pass(ar, () => [{ i: 0, l: 'high', c: 'infrastructure' }]);
    assert.deepEqual(asked, [[padded]]);
    assert.deepEqual(writes, [[relay.labelPoolClassifyKey(`classify:sebuf:v6:${padded}`, 'ar'), 'high', 86400]]);
  });

  it('does not ask again about a title it just labelled, until that memory expires', async () => {
    const recent = new Map([['classify:sebuf:v6:a:lang:nl', now + 1], ['classify:sebuf:v6:b:lang:nl', now]]);
    const { asked } = await pass(nl([nos('a'), nos('b')]), () => [], { recent });
    assert.deepEqual(asked, [['b']]);
    assert.equal(recent.has('classify:sebuf:v6:a:lang:nl'), true);
  });

  it('does not pay again for a title already labelled, as after a relay restart', async () => {
    const { stats, asked, recent } = await pass(
      { ...nl([nos('a'), nos('b')]), 'classify:sebuf:v6:a:lang:nl': JSON.stringify({ level: 'low', category: 'infrastructure' }) },
      (titles) => titles.map((_, i) => ({ i, l: 'low', c: 'infrastructure' })),
    );
    assert.deepEqual(asked, [['b']]);
    assert.equal(stats.pooled, 1);
    assert.equal(recent.has('classify:sebuf:v6:a:lang:nl'), true);
  });

  it('counts a label Redis did not store as skipped', async () => {
    const { stats } = await pass(nl([nos('a')]), () => [{ i: 0, l: 'high', c: 'infrastructure' }], { failWrites: true });
    assert.deepEqual(stats, { pooled: 1, asked: 1, labelled: 0, skipped: 1, deferred: 0, failed: 0 });
  });

  it('spends at most its per-pass budget on the model', async () => {
    const many = Array.from({ length: relay.LABEL_POOL_MAX_TITLES_PER_PASS + 100 }, (_, i) => nos(`kop ${i}`));
    const { stats } = await pass(nl(many), () => []);
    assert.equal(stats.asked, relay.LABEL_POOL_MAX_TITLES_PER_PASS);
  });

  it('starts no model call too close to its deadline', async () => {
    let t = now;
    const { stats } = await pass(nl([nos('a'), nos('b'), nos('c'), nos('d'), nos('e'), nos('f'), nos('g'), nos('h'), nos('i'), nos('j')]), (titles) => {
      t += 20_000;
      return titles.map((_, i) => ({ i, l: 'low', c: 'infrastructure' }));
    }, { clock: () => t, deadlineAt: now + relay.LABEL_POOL_CALL_RESERVE_MS + 10_000 });
    // Four calls start at once; after they return the deadline is too close.
    assert.deepEqual([stats.asked, stats.deferred], [8, 2]);
  });

  it('runs one pass per edition at a time, and never makes its caller wait', async () => {
    let release!: () => void;
    const runs: string[] = [];
    const run = relay.createLabelPoolRunner((variant: string) => {
      runs.push(variant);
      return new Promise<void>((r) => { release = r; });
    });
    assert.equal(run('full', 0), undefined);
    run('full', 0);
    run('tech', 0);
    assert.deepEqual(runs, ['full', 'tech']);
    release();
    await new Promise((r) => setTimeout(r, 0));
    run('tech', 0);
    assert.deepEqual(runs, ['full', 'tech', 'tech']);
  });

  it('stops asking the model for the rest of the pass once a call fails', async () => {
    for (const failure of [() => null, () => { throw new Error('provider chain down'); }]) {
      const { stats, asked } = await pass(nl([nos('a'), nos('b'), nos('c'), nos('d'), nos('e'), nos('f'), nos('g'), nos('h'), nos('i'), nos('j'), nos('k'), nos('l')]), failure);
      // The four calls already started settle; no new call starts.
      assert.equal(asked.length, 4);
      assert.deepEqual(stats, { pooled: 12, asked: 8, labelled: 0, skipped: 8, deferred: 4, failed: 4 });
    }
  });

  it('reads nothing more when the pools cannot be read', async () => {
    const stats = await relay.labelLanguagePools('full', {
      pipeline: async () => null, classify: async () => { throw new Error('asked'); },
      isValidLabel: () => true, classifyKey: (t: string) => t, batchSize: 2, cacheTtl: 1, recent: new Map(),
    });
    assert.deepEqual(stats, { pooled: 0, asked: 0, labelled: 0, skipped: 0, deferred: 0, failed: 0 });
  });
});

describe('the digest and the relay agree', () => {
  it('on the pool and label keys', () => {
    assert.equal(relay.labelPoolKey('full', 'nl'), labelPoolKey('full', 'nl'));
    assert.equal(relay.labelPoolClassifyKey('classify:sebuf:v6:abc', 'nl'), labelPoolClassifyKey('classify:sebuf:v6:abc', 'nl'));
  });

  it('on the classify key, for headlines in any script', async () => {
    const { classifyCacheIdentity } = createRequire(import.meta.url)('../scripts/lib/news-story-key.cjs');
    const relayKey = (t: string) => `classify:sebuf:v6:${createHash('sha256').update(classifyCacheIdentity(t)).digest('hex').slice(0, 16)}`;
    const titles = [FIRE, 'Brand in waterstofleiding Maasvlakte is uit', 'حريق في ميناء روتردام', 'انفجار في بيروت',
      'Пожар в порту Роттердама', 'Взрыв в Москве', '鹿特丹港口发生火灾', '北京发生地震', 'ロッテルダム港で火災'];
    const keys = await Promise.all(titles.map((t) => buildClassifyCacheKey(t)));
    assert.deepEqual(titles.map(relayKey), keys);
    assert.equal(new Set(keys).size, titles.length);
  });

  it('on how long a pool lives and how far back it reaches', () => {
    assert.equal(relay.LABEL_POOL_MAX_AGE_MS, LABEL_POOL_TTL_SECONDS * 1000);
    assert.equal(relay.LABEL_POOL_WINDOW_MS, LABEL_POOL_WINDOW_MS);
  });

  it('on the pool payload: what a Dutch build writes, the relay picks up', async () => {
    const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    const originalFetch = globalThis.fetch;
    const fake = createRedisFetch({});
    delete process.env.LOCAL_API_MODE;
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
    globalThis.fetch = fake.fetchImpl;
    try {
      await recordLabelPool([item(FIRE), item('Reuters in English', { source: 'Reuters World', lang: 'en' })], 'full', 'nl', now, Date.now() + 10_000);
    } finally {
      globalThis.fetch = originalFetch;
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
    const written = fake.redis.get(relay.labelPoolKey('full', 'nl'));
    assert.ok(written, 'the build wrote its pool');
    assert.equal(fake.expires.get(relay.labelPoolKey('full', 'nl')), LABEL_POOL_TTL_SECONDS);
    assert.deepEqual(relay.selectLabelPoolTitles([{ lang: 'nl', pool: JSON.parse(written) }], now), [{ lang: 'nl', title: FIRE }]);
  });

  it('on the languages that can have a pool', () => {
    const src = readFileSync(new URL('../src/shared/public-rpc-cache.ts', import.meta.url), 'utf8');
    const block = src.match(/NEWS_LANGUAGES = new Set\(\[([\s\S]*?)\]\)/)?.[1] ?? '';
    const digest = [...block.matchAll(/'([a-z]+)'/g)].map((m) => m[1]).filter((l) => l !== 'en').sort();
    assert.deepEqual(relay.LABEL_POOL_LANGUAGES, digest);
  });

  it('the relay runs the pass in its classify cycle', () => {
    const src = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');
    assert.match(src, /labelEditionPools\(CLASSIFY_VARIANTS\[v - 1\], Date\.now\(\) \+ CLASSIFY_VARIANT_STAGGER_MS\)/);
    assert.match(src, /labelEditionPools\(CLASSIFY_VARIANTS\[CLASSIFY_VARIANTS\.length - 1\]/);
    // Never awaited: a slow model call cannot hold the next edition or the cycle.
    assert.doesNotMatch(src, /await[^;\n]*labelEditionPools\(|Promise\.all\(\[[^\]]*labelEditionPools/);
    // Off the exclusive queue, so a fresh English build's alert pass never waits on it.
    assert.doesNotMatch(src, /runClassifyExclusive\(\(\) => labelPool\./);
  });
});
