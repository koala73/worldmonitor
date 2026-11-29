import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { MAX_FEED_BYTES, fetchFeeds } from '../scripts/record-alert-reference-feeds.mjs';
import { MAX_ITEMS_PER_FEED, parseFeedItems } from '../scripts/lib/alert-reference-capture.mjs';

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

describe('resource bounds', () => {
  it('stops reading a streamed body past the byte cap and reports the feed failed', async () => {
    let pulled = 0;
    const body = new ReadableStream({
      pull(controller) {
        pulled++;
        controller.enqueue(new TextEncoder().encode('x'.repeat(1024 * 1024)));
      },
    });
    const { results } = await fetchFeeds([NATIVE[0]], { now: NOW, fetchGoogle: true, fetchImpl: async () => new Response(body, { status: 200 }) });
    assert.deepEqual(results.get(NATIVE[0].url), { error: 'response too large' });
    assert.ok(pulled <= Math.ceil(MAX_FEED_BYTES / (1024 * 1024)) + 2, `read ${pulled} MiB of an endless body`);
  });

  it('refuses a body whose content-length is over the cap without reading it', async () => {
    const res = new Response(RSS, { status: 200, headers: { 'content-length': String(MAX_FEED_BYTES + 1) } });
    const { results } = await fetchFeeds([NATIVE[0]], { now: NOW, fetchGoogle: true, fetchImpl: async () => res });
    assert.deepEqual(results.get(NATIVE[0].url), { error: 'response too large' });
  });

  it('keeps at most MAX_ITEMS_PER_FEED items, in document order', () => {
    const xml = `<rss>${Array.from({ length: MAX_ITEMS_PER_FEED + 100 }, (_, i) => `<item><title>Story ${i}</title><link>https://x/${i}</link></item>`).join('')}</rss>`;
    const items = parseFeedItems(xml, NOW);
    assert.equal(items.length, MAX_ITEMS_PER_FEED);
    assert.equal(items.at(-1).title, `Story ${MAX_ITEMS_PER_FEED - 1}`);
  });
});
