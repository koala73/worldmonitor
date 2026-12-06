// The relay's warm cycle is the only scheduled writer of feed cache rows, so
// pruning a warm cell is safe only if some kept cell's digest still fetches
// every feed. Checked with the server's own reachability rule rather than a
// copy of the pruning predicate.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { INTEL_SOURCES, VARIANT_FEEDS, isServerFeedReachableForLanguage, type ServerFeed } from '../server/worldmonitor/news/v1/_feeds';

const cells = JSON.parse(readFileSync(new URL('../scripts/shared/news-digest-warm-cells.json', import.meta.url), 'utf8')) as Array<{ edition: string; lang: string }>;

function editionFeeds(edition: string): ServerFeed[] {
  const feeds = Object.values(VARIANT_FEEDS[edition] ?? {}).flat();
  return edition === 'full' ? [...feeds, ...INTEL_SOURCES] : feeds;
}

function uncovered(kept: Array<{ edition: string; lang: string }>): string[] {
  const missing: string[] = [];
  for (const edition of Object.keys(VARIANT_FEEDS)) {
    for (const feed of editionFeeds(edition)) {
      const fetched = kept.some((cell) => cell.edition === edition && isServerFeedReachableForLanguage(feed, cell.lang));
      if (!fetched) missing.push(`${edition}:${feed.name}`);
    }
  }
  return missing;
}

describe('digest warm cell coverage', () => {
  it('warms a digest that fetches every server feed of every edition', () => {
    assert.deepEqual(uncovered(cells), []);
  });

  // Digest notifications read digest:accumulator:v1:<variant>:en
  // (scripts/seed-digest-notifications.mjs), which only an en build writes.
  it('keeps an en cell for every edition, so the accumulator notifications read stays fresh', () => {
    const withEn = new Set(cells.filter((cell) => cell.lang === 'en').map((cell) => cell.edition));
    assert.deepEqual(Object.keys(VARIANT_FEEDS).filter((edition) => !withEn.has(edition)), []);
  });

  it('keeps no other-language cell whose feeds another kept cell already fetches', () => {
    const redundant = cells.filter((cell, i) => cell.lang !== 'en'
      && uncovered(cells.filter((_, j) => j !== i)).length === 0);
    assert.deepEqual(redundant, []);
  });
});
