import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RSS_BROWSER_UA, rssFetchHeadersForHost } from '../api/_rss-fetch-headers.js';
import { GOOGLE_REQUEST_DELAY_MS, MAX_FEED_BYTES, fetchFeeds, fileStore, planWrites } from '../scripts/record-alert-reference-feeds.mjs';
import { MAX_ITEMS_PER_FEED, lookupDays, parseFeedItems, recordField } from '../scripts/lib/alert-reference-capture.mjs';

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

  it('after a Google 429 the remaining searches are not requested or slept, and cursor advances past the attempted search', async () => {
    const requested = [];
    const sleeps = [];
    const { results, googleBackoff, googleBudgetExceeded, nextGoogleOffset } = await fetchFeeds([...NATIVE, ...GOOGLE], {
      now: NOW, fetchGoogle: true,
      sleepImpl: async (ms) => { sleeps.push(ms); },
      fetchImpl: async (url) => { requested.push(url); return response(url.includes('news.google.com') ? 429 : 200); },
    });
    assert.equal(googleBackoff, true);
    assert.equal(googleBudgetExceeded, false);
    assert.equal(nextGoogleOffset, 1, 'advances past the attempted throttled search so a persistently failing query cannot starve others');
    assert.equal(requested.filter((u) => u.includes('news.google.com')).length, 1, 'sequential Google worker stops immediately after the first 429');
    assert.equal(sleeps.length, 0, 'held-off searches do not sleep');
    assert.equal(GOOGLE.filter((f) => results.get(f.url)?.error === 'google backoff').length, GOOGLE.length - 1);
    assert.ok(NATIVE.every((f) => results.get(f.url)?.items?.length === 1));
  });

  it('fetches Google searches sequentially with polite inter-request pacing (#11492)', async () => {
    let inFlight = 0;
    let peak = 0;
    const sleeps = [];
    const { googleBackoff, googleBudgetExceeded, nextGoogleOffset } = await fetchFeeds(GOOGLE, {
      now: NOW, fetchGoogle: true,
      googleOffset: 3,
      sleepImpl: async (ms) => { sleeps.push(ms); },
      fetchImpl: async () => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return response(200);
      },
    });
    assert.equal(peak, 1);
    assert.equal(googleBackoff, false);
    assert.equal(googleBudgetExceeded, false);
    assert.equal(nextGoogleOffset, 0, 'completed batch resets cursor to 0');
    assert.deepEqual(sleeps, Array(GOOGLE.length - 1).fill(GOOGLE_REQUEST_DELAY_MS));
  });

  it('stops Google searches at googleBudgetMs without triggering backoff and rotates omitted tail searches across runs (#11492)', async () => {
    const seenAcrossRuns = new Set();
    let offset = 0;
    for (let runIdx = 0; runIdx < 3; runIdx++) {
      let clock = NOW + runIdx * 60 * 60_000;
      const requested = [];
      const sleeps = [];
      const { results, googleBackoff, googleBudgetExceeded, nextGoogleOffset } = await fetchFeeds([...NATIVE, ...GOOGLE], {
        now: clock,
        fetchGoogle: true,
        googleOffset: offset,
        googleBudgetMs: 1_000,
        nowImpl: () => clock,
        sleepImpl: async (ms) => { sleeps.push(ms); clock += ms; },
        fetchImpl: async (url) => {
          requested.push(url);
          if (url.includes('news.google.com')) clock += 600;
          return response(200);
        },
      });
      const googleReq = requested.filter((u) => u.includes('news.google.com'));
      assert.equal(googleBackoff, false, 'budget exhaustion must not trigger cross-run backoff');
      assert.equal(googleBudgetExceeded, true);
      assert.equal(googleReq.length, 2, 'stops once budget is exhausted');
      assert.equal(sleeps.length, 1);
      assert.equal(GOOGLE.filter((f) => results.get(f.url)?.error === 'google budget').length, GOOGLE.length - 2);
      assert.ok(NATIVE.every((f) => results.get(f.url)?.items?.length === 1));
      for (const u of googleReq) seenAcrossRuns.add(u);
      offset = nextGoogleOffset;
    }
    assert.equal(offset, 0, 'wraps back to 0 after covering all 6 searches across 3 runs');
    assert.equal(seenAcrossRuns.size, GOOGLE.length, 'every Google search is eventually captured with zero tail starvation');
  });

  it('retries a Google search interrupted by the clamped batch-deadline abort on the next run (#11492)', async () => {
    let clock = NOW;
    let calls = 0;
    const { results, googleBackoff, googleBudgetExceeded, nextGoogleOffset } = await fetchFeeds(GOOGLE, {
      now: NOW,
      fetchGoogle: true,
      googleBudgetMs: 1_000,
      googleDelayMs: 250,
      nowImpl: () => clock,
      sleepImpl: async (ms) => { clock += ms; },
      fetchImpl: async (_url, init) => {
        calls++;
        if (calls === 1) {
          clock += 600;
          return response(200);
        }
        // Second search starts at +850ms with 150ms left; wait for the clamped abort signal.
        await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            clock = NOW + 1_000;
            reject(init.signal.reason);
          }, { once: true });
        });
      },
    });
    assert.equal(googleBackoff, false);
    assert.equal(googleBudgetExceeded, true);
    assert.equal(results.get(GOOGLE[0].url)?.items?.length, 1);
    assert.equal(results.get(GOOGLE[1].url)?.error, 'timeout');
    assert.equal(results.get(GOOGLE[2].url)?.error, 'google budget');
    assert.equal(nextGoogleOffset, 1, 'interrupted search is retried first next run with a full timeout');
  });

  it('sends the shared browser fetch headers so Akamai-fronted feeds like CBC do not tarpit', async () => {
    const cbc = feed('CBC News', 'https://www.cbc.ca/webfeed/rss/rss-world');
    let sentHeaders;
    const { results } = await fetchFeeds([cbc], {
      now: NOW,
      fetchGoogle: false,
      fetchImpl: async (_url, init) => {
        sentHeaders = init?.headers;
        return response(200);
      },
    });
    assert.equal(results.get(cbc.url)?.items?.length, 1);
    assert.equal(sentHeaders['User-Agent'], RSS_BROWSER_UA);
    assert.equal(sentHeaders['Accept-Language'], rssFetchHeadersForHost('www.cbc.ca')['Accept-Language']);
    assert.doesNotMatch(sentHeaders['User-Agent'], /WorldMonitor\//);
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

  it('refuses a body whose content-length is over the cap and cancels it unread', async () => {
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const res = new Response(body, { status: 200, headers: { 'content-length': String(MAX_FEED_BYTES + 1) } });
    const { results } = await fetchFeeds([NATIVE[0]], { now: NOW, fetchGoogle: true, fetchImpl: async () => res });
    assert.deepEqual(results.get(NATIVE[0].url), { error: 'response too large' });
    assert.equal(cancelled, true, 'the declared-oversize body is cancelled so the connection is released');
  });

  it('keeps at most MAX_ITEMS_PER_FEED items, in document order', () => {
    const xml = `<rss>${Array.from({ length: MAX_ITEMS_PER_FEED + 100 }, (_, i) => `<item><title>Story ${i}</title><link>https://x/${i}</link></item>`).join('')}</rss>`;
    const items = parseFeedItems(xml, NOW);
    assert.equal(items.length, MAX_ITEMS_PER_FEED);
    assert.equal(items.at(-1).title, `Story ${MAX_ITEMS_PER_FEED - 1}`);
  });
});

describe('a record that gains a date', () => {
  const FIRST = Date.parse('2026-11-28T00:20:00Z');
  const LATER = Date.parse('2026-11-28T01:00:00Z');
  const published = Date.parse('2026-11-27T23:50:00Z');
  const source = feed('BBC World', 'https://feeds.bbci.co.uk/news/world/rss.xml');
  const item = (publishedAt) => ({ title: 'Tanker hit by mine', link: 'https://x/1', originPublisher: '', publishedAt, rank: 0 });
  const field = recordField(source.url, 'https://x/1', 'Tanker hit by mine');
  const capture = (publishedAt, now) => ({ feed: source, item: item(publishedAt), field, days: lookupDays(publishedAt, now) });
  const observe = () => ({ state: 'beyondCap', rank: 7, observedAt: 0 });

  it('moves from its capture day to its publication day instead of being duplicated', () => {
    const first = planWrites([capture(null, FIRST)], new Map(), observe, FIRST);
    assert.deepEqual([...first.recordsByDay.keys()], ['2026-11-28']);
    const stored = first.recordsByDay.get('2026-11-28').get(field);
    const second = planWrites([capture(published, LATER)], new Map([[`2026-11-28\n${field}`, stored]]), observe, LATER);
    assert.deepEqual([...second.recordsByDay.keys()], ['2026-11-27']);
    assert.deepEqual([...second.removals].map(([day, fields]) => [day, [...fields]]), [['2026-11-28', [field]]]);
    const moved = second.recordsByDay.get('2026-11-27').get(field);
    assert.equal(moved.firstSeenAt, FIRST);
    assert.equal(moved.lastSeenAt, LATER);
    assert.equal(moved.publishedAt, published);
  });

  it('keeps a dated record under its first publication day when a later capture redates it', () => {
    const first = planWrites([capture(published, FIRST)], new Map(), observe, FIRST);
    const stored = first.recordsByDay.get('2026-11-27').get(field);
    const redated = Date.parse('2026-11-28T00:40:00Z');
    const second = planWrites([capture(redated, LATER)], new Map([[`2026-11-27\n${field}`, stored]]), observe, LATER);
    assert.deepEqual([...second.recordsByDay.keys()], ['2026-11-27']);
    assert.equal(second.removals.size, 0);
    assert.equal(second.recordsByDay.get('2026-11-27').get(field).publishedAt, published);
  });

  it('the file store writes the new day and clears the old one', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'alert-ref-')), 'store.json');
    writeFileSync(path, JSON.stringify({ records: { '2026-11-28': { [field]: { title: 'old' }, other: { title: 'keep' } } }, runs: [] }));
    const store = fileStore(path);
    await store.write(new Map([['2026-11-27', new Map([[field, { title: 'moved' }]])]]), { ts: LATER }, new Map([['2026-11-28', new Set([field])]]));
    const data = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(data.records['2026-11-27'], { [field]: { title: 'moved' } });
    assert.deepEqual(data.records['2026-11-28'], { other: { title: 'keep' } });
  });

  it('the file store persists googleCursor across runs and preserves it on non-Google ticks', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'alert-ref-')), 'store.json');
    const store = fileStore(path);
    const first = await store.claimGoogle(FIRST);
    assert.equal(first.fetch, true);
    assert.equal(first.offset, 0);
    await store.write(new Map(), { ts: FIRST }, new Map(), { googleCursor: 42 });

    const skipped = await store.claimGoogle(FIRST + 20 * 60_000);
    assert.equal(skipped.fetch, false);
    assert.equal(skipped.offset, 42);
    await store.write(new Map(), { ts: FIRST + 20 * 60_000 }, new Map());

    const reloaded = fileStore(path);
    const next = await reloaded.claimGoogle(FIRST + 60 * 60_000);
    assert.equal(next.fetch, true);
    assert.equal(next.offset, 42);
  });
});
