// The Railway relay checks feed hosts with an exact Set.has (scripts/ais-relay.cjs,
// `RSS_ALLOWED_DOMAINS.has(parsed.hostname)`), while the Vercel edge proxy accepts
// either the apex or the www. form. A catalog host allowlisted only in its other
// form passes the edge and every www-tolerant test, but its relay fallback answers
// 403, so the feed goes empty whenever the direct fetch fails (PR #11522 review).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (path) => JSON.parse(readFileSync(join(repoRoot, path), 'utf8'));

const RELAY_ALLOWED = new Set(readJson('scripts/shared/rss-allowed-domains.json'));
const catalog = readJson('scripts/shared/news-catalog.json');

function urlsOf(value) {
  if (!value) return [];
  return typeof value === 'string' ? [value] : Object.values(value);
}

function directFetchHosts() {
  const hosts = new Map();
  for (const feed of catalog.feeds) {
    for (const url of [...urlsOf(feed.url), ...urlsOf(feed.browser?.url)]) {
      // Same-origin paths (/api/...) are served by our own endpoints, not the relay.
      if (!/^https?:\/\//.test(url)) continue;
      const { hostname } = new URL(url);
      // Google News is the aggregator, and our own API host is never relayed.
      if (hostname === 'news.google.com' || hostname.endsWith('worldmonitor.app')) continue;
      if (!hosts.has(hostname)) hosts.set(hostname, feed.name);
    }
  }
  return hosts;
}

describe('Railway relay RSS allowlist', () => {
  it('lists every directly fetched catalog host in the exact form the catalog uses', () => {
    const missing = [...directFetchHosts()]
      .filter(([host]) => !RELAY_ALLOWED.has(host))
      .map(([host, name]) => `${host} (${name})`);
    assert.deepEqual(missing, [], 'relay fallback would 403 for these hosts');
  });
});
