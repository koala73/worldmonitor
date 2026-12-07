import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { listFeedDigest, sliceDigestCategory } from '../server/worldmonitor/news/v1/list-feed-digest';
import { ValidationError } from '../src/generated/server/worldmonitor/news/v1/service_server';
import type { ListFeedDigestResponse } from '../src/generated/server/worldmonitor/news/v1/service_server';

// `?category=` returns one category of the digest so the dashboard can paint
// its first panel from ~5 KB before the whole ~72 KB body arrives.

const digest = {
  categories: {
    politics: { items: [{ title: 'a' }, { title: 'b' }] },
    tech: { items: [{ title: 'c' }] },
  },
  feedStatuses: { 'BBC World': 'ok' },
  generatedAt: '2026-12-07T10:00:00.000Z',
  coverage: { state: 'ok' },
} as unknown as ListFeedDigestResponse;

describe('sliceDigestCategory', () => {
  it('keeps the one category, the timestamp and the coverage, and drops per-feed statuses', () => {
    const sliced = sliceDigestCategory(digest, 'politics');
    assert.deepEqual(Object.keys(sliced.categories), ['politics']);
    assert.equal(sliced.categories.politics, digest.categories.politics);
    assert.deepEqual(sliced.feedStatuses, {});
    assert.equal(sliced.generatedAt, digest.generatedAt);
    assert.equal(sliced.coverage, digest.coverage);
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
