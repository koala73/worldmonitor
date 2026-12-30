import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { __testing__ as digestTesting, listFeedDigest, sliceDigestCategory, suppressRevoked } from '../server/worldmonitor/news/v1/list-feed-digest';
import { ValidationError } from '../src/generated/server/worldmonitor/news/v1/service_server';
import type { ListFeedDigestResponse } from '../src/generated/server/worldmonitor/news/v1/service_server';

// `?category=` returns one category of the digest so the dashboard can paint
// its first panel from ~5 KB before the whole ~72 KB body arrives.

const digest = {
  categories: {
    politics: { items: [{ title: 'a', source: 'BBC World' }, { title: 'b', source: 'BBC World' }] },
    tech: { items: [{ title: 'c', source: 'Reuters World' }] },
  },
  feedStatuses: { 'BBC World': 'ok' },
  generatedAt: '2026-12-07T10:00:00.000Z',
  coverage: { state: 'complete', itemsServed: 3, publisherCount: 2, feedsOk: 9 },
} as unknown as ListFeedDigestResponse;

describe('documented category example', () => {
  it('is a value the handler accepts, in both OpenAPI formats', async () => {
    const { readFileSync } = await import('node:fs');
    const spec = JSON.parse(readFileSync(new URL('../docs/api/NewsService.openapi.json', import.meta.url), 'utf8'));
    const param = spec.paths['/api/news/v1/list-feed-digest'].get.parameters.find((p: { name: string }) => p.name === 'category');
    assert.equal(param.example, 'politics');
    for (const file of ['NewsService.openapi.yaml', 'worldmonitor.openapi.yaml']) {
      const yaml = readFileSync(new URL(`../docs/api/${file}`, import.meta.url), 'utf8');
      const block = yaml.slice(yaml.indexOf('Return this one category bucket only'));
      assert.match(block.slice(0, 900), /example: "?politics"?/, file);
    }
  });
});

describe('sliceDigestCategory', () => {
  it('keeps the one category and the timestamp, and drops per-feed statuses', () => {
    const sliced = sliceDigestCategory(digest, 'politics');
    assert.deepEqual(Object.keys(sliced.categories), ['politics']);
    assert.equal(sliced.categories.politics, digest.categories.politics);
    assert.deepEqual(sliced.feedStatuses, {});
    assert.equal(sliced.generatedAt, digest.generatedAt);
  });

  it('counts the items and publishers of the response it returns, per the DigestCoverage contract', () => {
    const sliced = sliceDigestCategory(digest, 'politics');
    assert.deepEqual(sliced.coverage, { state: 'complete', itemsServed: 2, publisherCount: 1, feedsOk: 9 });
    assert.deepEqual(sliceDigestCategory(digest, 'sports').coverage, { state: 'complete', itemsServed: 0, publisherCount: 0, feedsOk: 9 });
    assert.deepEqual(digest.coverage, { state: 'complete', itemsServed: 3, publisherCount: 2, feedsOk: 9 });
    const bare = { ...digest, coverage: undefined } as ListFeedDigestResponse;
    // An aggregator feed carries several publishers under one feed label; the
    // whole digest counts them by the trusted publisher name, and so must a slice.
    const aggregated = {
      ...digest,
      categories: {
        energy: {
          items: [
            { title: 'a', source: 'Oil & Gas', publisherName: 'Reuters' },
            { title: 'b', source: 'Oil & Gas', publisherName: 'Al Jazeera' },
            { title: 'c', source: 'Oil & Gas', publisherName: '' },
            { title: 'd', source: 'Oil & Gas' },
          ],
        },
      },
    } as unknown as ListFeedDigestResponse;
    assert.equal(sliceDigestCategory(aggregated, 'energy').coverage?.publisherCount, 3);
    assert.equal(sliceDigestCategory(bare, 'politics').coverage, undefined);
  });

  it('never changes the digest it was cut from, which is what the cache holds', () => {
    sliceDigestCategory(digest, 'politics');
    assert.deepEqual(Object.keys(digest.categories), ['politics', 'tech']);
    assert.deepEqual(digest.feedStatuses, { 'BBC World': 'ok' });
  });

  it('returns no categories for a name the digest does not carry, including inherited ones', () => {
    for (const name of ['sports', 'constructor', 'toString', '__proto__']) {
      assert.deepEqual(sliceDigestCategory(digest, name).categories, {}, name);
    }
  });
});

describe('listFeedDigest category validation', () => {
  it('rejects a malformed category before doing any work', async () => {
    for (const category of ['../politics', 'a b', 'politics,tech', '1abc', 'x'.repeat(41), 'pol%69tics']) {
      await assert.rejects(
        listFeedDigest({} as never, { variant: 'full', lang: 'en', category }),
        (error: unknown) => error instanceof ValidationError && error.violations[0]?.field === 'category',
        category,
      );
    }
  });
});

// An aggregator feed carries several publishers under one feed label. Every
// path that recounts publishers must count by the trusted publisherName, as
// the whole digest does, not by the feed label.
describe('publisher recount on serving paths', () => {
  const aggregated = () => ({
    categories: {
      energy: {
        items: [
          { title: 'a', link: 'https://x.test/a', source: 'Oil & Gas', publisherName: 'Reuters' },
          { title: 'b', link: 'https://x.test/b', source: 'Oil & Gas', publisherName: 'Al Jazeera' },
          { title: 'c', link: 'https://x.test/c', source: 'Oil & Gas', publisherName: '' },
          { title: 'd', link: 'https://x.test/d', source: 'Oil & Gas' },
        ],
      },
    },
    feedStatuses: {},
    coverage: { state: 'complete', itemsServed: 4, publisherCount: 3 },
  }) as unknown as ListFeedDigestResponse;

  it('counts trusted publishers after revocation drops an item', () => {
    const { data, dropped } = suppressRevoked(aggregated(), new Set(['https://x.test/d']));
    assert.equal(dropped, 1);
    assert.equal(data.coverage?.itemsServed, 3);
    assert.equal(data.coverage?.publisherCount, 3);
  });

  it('counts trusted publishers on a stale fallback', () => {
    const legacy = { ...aggregated(), coverage: undefined } as ListFeedDigestResponse;
    const stale = digestTesting.markFallbackCoverageStale(legacy, '2026-12-07T14:00:00.000Z');
    assert.equal(stale.coverage?.publisherCount, 3);
    assert.equal(stale.coverage?.publishersConsidered, 3);
  });
});
