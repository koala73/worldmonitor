import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractFeeds, fetchFeed, formatConfigDriftFailure } from '../scripts/validate-rss-feeds.mjs';

describe('CI guardrail failure report', () => {
  it('names every failing feed with its URL and the full reason', () => {
    const reason = 'Host not in allowlist (--ci): feed.example.test';
    const text = formatConfigDriftFailure([
      { name: 'Asia-Plus', url: 'https://asiaplus.example/rss', detail: reason },
      { name: 'Korea Times', url: 'https://www.example.test/rss.xml', detail: 'Non-https scheme rejected in --ci mode: http:' },
    ]);

    assert.match(text, /^FAIL: 2 feed\(s\) violate the CI guardrails/);
    assert.match(text, /Asia-Plus \| Host not in allowlist \(--ci\): feed\.example\.test \| https:\/\/asiaplus\.example\/rss/);
    assert.match(text, /Korea Times \| Non-https scheme rejected in --ci mode: http: \| https:\/\/www\.example\.test\/rss\.xml/);
    assert.equal(text.includes('Host not in allowli…'), false);
  });
});

// TelQuel's origin sends about half of desktop requests for /feed to
// mobile.telquel.ma, which redirects back to /feed. Requests that carry a query
// string are not redirected, so the catalog URL keeps one. Feed Validation
// failed on this on 2026-11-25, 11-29, 11-30 and 12-02.
describe('TelQuel mobile redirect', () => {
  const feedUrl = 'https://telquel.ma/feed';
  const mobile = 'https://mobile.telquel.ma/feed';

  it('requests the feed with a query string so the origin does not redirect it', () => {
    const feed = extractFeeds().find((f) => f.name === 'TelQuel');
    const url = new URL(feed.url);
    assert.equal(`${url.origin}${url.pathname}`, feedUrl);
    assert.notEqual(url.search, '');
  });

  // Already-open tabs still request the bare URL; the mobile hop must pass the
  // per-hop allowlist re-check so the bounce back to /feed can succeed.
  it('allows the mobile-host bounce back to the main feed', async (t) => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      calls.push(url);
      if (calls.length === 1) return new Response(null, { status: 302, headers: { location: mobile } });
      if (calls.length === 2) return new Response(null, { status: 302, headers: { location: feedUrl } });
      return new Response('<rss/>');
    });
    assert.equal(await fetchFeed(feedUrl, { ci: true }), '<rss/>');
    assert.deepEqual(calls, [feedUrl, mobile, feedUrl]);
  });
});
