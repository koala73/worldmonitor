import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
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

// Feed Validation reported BleepingComputer (HTTP 403) and both ACSC feeds
// (15 s timeouts) dead on 2026-12-11 while the relay fetched them: the relay
// sends those hosts extra headers that the validator did not (#12339).
describe('per-host request headers shared with the relay', () => {
  const requireCjs = createRequire(import.meta.url);
  const { RSS_HOST_EXTRA_HEADERS } = requireCjs('../scripts/shared/rss-host-headers.cjs');
  const headersOf = (init) => Object.fromEntries(new Headers(init?.headers));
  const lower = (headers) => Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

  for (const [host, extra] of RSS_HOST_EXTRA_HEADERS) {
    for (const ci of [true, false]) {
      it(`sends ${host} its extra headers (ci=${ci})`, async (t) => {
        const sent = [];
        t.mock.method(globalThis, 'fetch', async (_url, init) => {
          sent.push(headersOf(init));
          return new Response('<rss/>');
        });
        assert.equal(await fetchFeed(`https://${host}/feed`, { ci }), '<rss/>');
        for (const [name, value] of Object.entries(lower(extra))) {
          assert.equal(sent[0][name], value, `${host} must get ${name}: ${value}`);
        }
      });
    }
  }

  it('applies the headers of each redirect hop host', async (t) => {
    const sent = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      sent.push({ url, headers: headersOf(init) });
      if (sent.length === 1) return new Response(null, { status: 301, headers: { location: 'https://www.bleepingcomputer.com/feed/' } });
      return new Response('<rss/>');
    });
    assert.equal(await fetchFeed('https://bleepingcomputer.com/feed/', { ci: true }), '<rss/>');
    assert.match(sent[0].headers['user-agent'], /Chrome/);
    assert.equal(sent[1].headers['user-agent'], 'WorldMonitor/1.0 (+https://www.worldmonitor.app)');
  });

  // GitHub's runners got 403, 429 or 402 from these hosts with the Chrome UA
  // and the feed with the honest one, in 2 of 2 runs (#12825).
  for (const host of ['feed.businesswire.com', 'japantoday.com', 'www.mining-technology.com', 'www.rp.pl', 'www.eia.gov', 'www.coindesk.com', 'www.telegraph.co.uk']) {
    it(`identifies itself honestly to ${host} (#12825)`, async (t) => {
      const sent = [];
      t.mock.method(globalThis, 'fetch', async (_url, init) => {
        sent.push(headersOf(init));
        return new Response('<rss/>');
      });
      await fetchFeed(`https://${host}/feed`, { ci: true });
      assert.equal(sent[0]['user-agent'], 'WorldMonitor/1.0 (+https://www.worldmonitor.app)');
    });
  }

  it('leaves other hosts on the default browser headers', async (t) => {
    const sent = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      sent.push(headersOf(init));
      return new Response('<rss/>');
    });
    await fetchFeed('https://feeds.bbci.co.uk/news/rss.xml', { ci: true });
    assert.match(sent[0]['user-agent'], /Chrome/);
    assert.equal(sent[0]['sec-fetch-dest'], undefined);
  });
});
