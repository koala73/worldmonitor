import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { confirmConfigDrift, extractFeeds, settleRedirectHops, fetchFeed, formatConfigDriftFailure } from '../scripts/validate-rss-feeds.mjs';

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

// L'Express de Madagascar (Blogger) bounced one runner request for /atom.xml
// to www.google.com on 2026-12-11 while the same URL answered 200 directly
// before and after. A redirect hop off the allowlist is drift only when it
// reproduces; a catalog URL off the allowlist never needs a second look.
describe('redirect-hop allowlist misses', () => {
  const feed = { name: 'Redirecting Feed', url: 'https://www.lexpress.mg/atom.xml' };
  const wall = 'https://www.google.com/sorry/index?continue=https://www.lexpress.mg/atom.xml&q=abc';

  it('names the redirect hop, without its query, and marks the error as a hop failure', async (t) => {
    t.mock.method(globalThis, 'fetch', async () =>
      new Response(null, { status: 302, headers: { location: wall } }));
    await assert.rejects(fetchFeed(feed.url, { ci: true }), (err) => {
      assert.equal(err.message,
        'Host not in allowlist (--ci): www.google.com (redirect from www.lexpress.mg to https://www.google.com/sorry/index)');
      assert.equal(err.redirectHop, true);
      return true;
    });
  });

  it('demotes a hop miss that does not reproduce on re-probe', async () => {
    const first = { ...feed, status: 'DEAD', detail: 'Host not in allowlist (--ci): www.google.com (redirect from www.lexpress.mg to https://www.google.com/sorry/index)', redirectHop: true };
    const probes = [];
    const { confirmed, transient } = await confirmConfigDrift([first], async (f) => {
      probes.push(f.url);
      return { ...f, status: 'OK' };
    });
    assert.deepEqual(probes, [feed.url]);
    assert.deepEqual(confirmed, []);
    assert.equal(transient.length, 1);
    assert.equal(transient[0].status, 'OK');
  });

  it('keeps a hop miss that reproduces as drift', async () => {
    const detail = 'Host not in allowlist (--ci): moved.example (redirect from www.lexpress.mg to https://moved.example/feed)';
    const first = { ...feed, status: 'DEAD', detail, redirectHop: true };
    const { confirmed, transient } = await confirmConfigDrift([first], async (f) =>
      ({ ...f, status: 'DEAD', detail, redirectHop: true }));
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].detail, detail);
    assert.deepEqual(transient, []);
  });

  it('keeps a plaintext redirect hop fatal without a re-probe marker', async (t) => {
    t.mock.method(globalThis, 'fetch', async () =>
      new Response(null, { status: 302, headers: { location: 'http://www.lexpress.mg/atom.xml' } }));
    await assert.rejects(fetchFeed(feed.url, { ci: true }), (err) => {
      assert.match(err.message, /^Non-https scheme rejected in --ci mode: http: \(redirect from www\.lexpress\.mg to http:\/\/www\.lexpress\.mg\/atom\.xml\)$/);
      assert.equal(err.redirectHop, undefined);
      return true;
    });
  });

  // The report lists are built from these results, so a recovered feed must
  // land in its re-probe status, not stay DEAD.
  it('settles re-probes into the results before the report is built', async () => {
    const ok = { name: 'Fine', url: 'https://ok.example/rss', status: 'OK' };
    const hop = { ...feed, status: 'DEAD', detail: 'Host not in allowlist (--ci): www.google.com (redirect from www.lexpress.mg to https://www.google.com/sorry/index)', redirectHop: true };
    const { results, configDrift } = await settleRedirectHops([ok, hop], async (f) =>
      ({ ...f, status: 'STALE', detail: '2026-10-01' }));
    assert.deepEqual(configDrift, []);
    assert.equal(results[0], ok);
    assert.equal(results[1].status, 'STALE');
    assert.equal(results[1].url, feed.url);
  });

  it('never re-probes a catalog URL that is off the allowlist', async () => {
    const first = { name: 'Bad Host', url: 'https://not-allowed.example/rss', status: 'DEAD', detail: 'Host not in allowlist (--ci): not-allowed.example' };
    let probed = false;
    const { confirmed } = await confirmConfigDrift([first], async () => { probed = true; return { status: 'OK' }; });
    assert.equal(probed, false);
    assert.deepEqual(confirmed, [first]);
  });
});
