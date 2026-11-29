import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { fetchFeeds } from '../scripts/record-alert-reference-feeds.mjs';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const RSS = '<rss><item><title>Tanker hit by mine</title><link>https://x/1</link></item></rss>';
const feed = (name, url) => ({ name, url, lang: 'en', editions: ['full'] });
const NATIVE = [feed('BBC World', 'https://feeds.bbci.co.uk/news/world/rss.xml'), feed('Le Monde', 'https://www.lemonde.fr/rss/une.xml')];
const GOOGLE = Array.from({ length: 6 }, (_, i) => feed(`Reuters ${i}`, `https://news.google.com/rss/search?q=reuters${i}`));
const response = (status, body = RSS) => ({ ok: status >= 200 && status < 300, status, text: async () => body });

describe('fetchFeeds', () => {
  it('a 200 that parses to no item is empty, neither fetched nor failed', async () => {
    const { results } = await fetchFeeds([NATIVE[0]], { now: NOW, fetchGoogle: true, fetchImpl: async () => response(200, '<html>maintenance</html>') });
    assert.deepEqual(results.get(NATIVE[0].url), { empty: true });
  });

  it('a non-OK status is a failure', async () => {
    const { results } = await fetchFeeds([NATIVE[0]], { now: NOW, fetchGoogle: true, fetchImpl: async () => response(503) });
    assert.deepEqual(results.get(NATIVE[0].url), { error: 'HTTP 503' });
  });

  it('skips every Google search when the schedule says so, and still fetches native feeds', async () => {
    const requested = [];
    const { results } = await fetchFeeds([...NATIVE, ...GOOGLE], { now: NOW, fetchGoogle: false, fetchImpl: async (url) => { requested.push(url); return response(200); } });
    assert.deepEqual(requested.sort(), NATIVE.map((f) => f.url).sort());
    assert.equal(results.size, NATIVE.length);
  });

  it('after a Google 429 the remaining searches are not requested', async () => {
    const requested = [];
    const { results, googleBackoff } = await fetchFeeds([...NATIVE, ...GOOGLE], {
      now: NOW, fetchGoogle: true,
      fetchImpl: async (url) => { requested.push(url); return response(url.includes('news.google.com') ? 429 : 200); },
    });
    assert.equal(googleBackoff, true);
    assert.ok(requested.filter((u) => u.includes('news.google.com')).length <= 2, 'at most the in-flight pair hit the throttle');
    assert.equal(GOOGLE.filter((f) => results.get(f.url)?.error === 'google backoff').length >= GOOGLE.length - 2, true);
    assert.ok(NATIVE.every((f) => results.get(f.url)?.items?.length === 1));
  });

  it('fetches Google searches at most two at a time', async () => {
    let inFlight = 0;
    let peak = 0;
    await fetchFeeds(GOOGLE, {
      now: NOW, fetchGoogle: true,
      fetchImpl: async () => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return response(200);
      },
    });
    assert.equal(peak, 2);
  });
});
