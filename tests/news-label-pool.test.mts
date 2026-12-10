// #12282: a local outlet's headline in its own edition (NOS in Dutch) never got
// an LLM label, so it kept the English keyword verdict and never cleared the
// category cap. A non-English build lists those headlines in a label pool; the
// relay labels them under a key only that edition reads.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import {
  LABEL_POOL_MAX_ITEMS,
  __testing__,
  labelPoolClassifyKey,
  labelPoolItems,
  labelPoolKey,
} from '../server/worldmonitor/news/v1/list-feed-digest';
import { buildClassifyCacheKey } from '../server/worldmonitor/intelligence/v1/_shared';

const relay = createRequire(import.meta.url)('../scripts/lib/label-pool.cjs');
const { enrichWithAiCache, computeImportanceScore } = __testing__;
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
async function enrich(items: DigestItem[], lang: string, rows: Record<string, unknown>): Promise<string[]> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  const read: string[] = [];
  delete process.env.LOCAL_API_MODE;
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const commands = JSON.parse(String(init?.body)) as string[][];
    return new Response(JSON.stringify(commands.map(([, key]) => {
      read.push(key);
      return { result: key in rows ? JSON.stringify(rows[key]) : null };
    })), { status: 200 });
  }) as typeof fetch;
  try {
    await enrichWithAiCache(items, lang);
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

  it('does not read a scoped label for a headline in another language', async () => {
    const english = item('Hydrogen fire closes Rotterdam port', { source: 'Reuters World', lang: 'en' });
    const read = await enrich([english], 'nl', {});
    assert.deepEqual(read, [await buildClassifyCacheKey(english.title)]);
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

  async function pass(rows: Record<string, unknown>, answer: (titles: string[]) => unknown) {
    const writes: Array<[string, unknown, number]> = [];
    const skips: string[] = [];
    const asked: string[][] = [];
    const stats = await relay.labelLanguagePools('full', {
      mget: async (keys: string[]) => keys.map((k) => rows[k] ?? null),
      classify: async (titles: string[]) => { asked.push(titles); return answer(titles); },
      isValidLabel: (l: string, c: string) => ['critical', 'high', 'medium', 'low', 'info'].includes(l) && c === 'infrastructure',
      set: async (k: string, v: unknown, ttl: number) => { writes.push([k, v, ttl]); },
      setNx: async (k: string) => { skips.push(k); },
      classifyKey: (t: string) => `classify:sebuf:v6:${t}`,
      batchSize: 2, cacheTtl: 86400, skipTtl: 1800, now,
    });
    return { stats, writes, skips, asked };
  }

  it('labels unlabelled titles under the scoped key, and marks the ones the model skipped', async () => {
    const { stats, writes, skips, asked } = await pass({
      [relay.labelPoolKey('full', 'nl')]: JSON.stringify(pool([nos('a'), nos('b'), nos('c'), nos('d'), nos('e')])),
      'classify:sebuf:v6:a': { level: 'low', category: 'general' },
      'classify:sebuf:v6:b:lang:nl': { level: '_skip' },
    }, (titles) => titles.map((_, i) => ({ i, l: i === 0 ? 'medium' : 'bogus', c: 'infrastructure' })));
    assert.deepEqual(asked, [['c', 'd'], ['e']]);
    assert.deepEqual(writes.map(([k, v, ttl]) => [k, (v as { level: string }).level, ttl]), [
      ['classify:sebuf:v6:c:lang:nl', 'medium', 86400], ['classify:sebuf:v6:e:lang:nl', 'medium', 86400],
    ]);
    assert.deepEqual(skips, ['classify:sebuf:v6:d:lang:nl']);
    assert.deepEqual(stats, { pooled: 5, asked: 3, labelled: 2, skipped: 1 });
  });

  it('spends at most its per-pass budget on the model', async () => {
    const many = Array.from({ length: 500 }, (_, i) => nos(`kop ${i}`));
    const { stats } = await pass({ [relay.labelPoolKey('full', 'nl')]: JSON.stringify(pool(many)) }, () => []);
    assert.equal(stats.asked, relay.LABEL_POOL_MAX_TITLES_PER_PASS);
  });

  it('marks a whole batch skipped when the model fails', async () => {
    const { stats } = await pass({ [relay.labelPoolKey('full', 'nl')]: JSON.stringify(pool([nos('a')])) }, () => null);
    assert.deepEqual(stats, { pooled: 1, asked: 1, labelled: 0, skipped: 1 });
  });
});

describe('the digest and the relay agree', () => {
  it('on the pool and label keys', () => {
    assert.equal(relay.labelPoolKey('full', 'nl'), labelPoolKey('full', 'nl'));
    assert.equal(relay.labelPoolClassifyKey('classify:sebuf:v6:abc', 'nl'), labelPoolClassifyKey('classify:sebuf:v6:abc', 'nl'));
  });

  it('on the languages that can have a pool', () => {
    const src = readFileSync(new URL('../src/shared/public-rpc-cache.ts', import.meta.url), 'utf8');
    const block = src.match(/NEWS_LANGUAGES = new Set\(\[([\s\S]*?)\]\)/)?.[1] ?? '';
    const digest = [...block.matchAll(/'([a-z]+)'/g)].map((m) => m[1]).filter((l) => l !== 'en').sort();
    assert.deepEqual(relay.LABEL_POOL_LANGUAGES, digest);
  });

  it('the relay runs the pass in its classify cycle', () => {
    const src = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');
    assert.match(src, /labelPool\.labelLanguagePools\(CLASSIFY_VARIANTS\[v\]/);
  });
});
