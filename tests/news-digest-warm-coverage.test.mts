// The relay warms both shared feed rows and language-specific digest outputs.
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

  it('schedules Japanese and Swahili history even when English fetches all their feeds', () => {
    // Cmd+K reads the edition and language it requested. An English build
    // cannot populate a different language's history or classification pool.
    for (const lang of ['ja', 'sw']) {
      assert.ok(cells.some(cell => cell.edition === 'full' && cell.lang === lang), lang);
    }
  });
});
