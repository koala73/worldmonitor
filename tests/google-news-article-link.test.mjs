// #12377: an alert read through a Google News search feed linked a
// news.google.com/rss/articles/… redirect and disclosed "(source:
// news.google.com)". The relay now asks Google for the publisher URL before it
// queues the alert. Responses below were recorded from news.google.com on
// 2026-12-12; no test reaches the network.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createGoogleNewsTransport,
  googleNewsArticleId,
  googleNewsSiteHosts,
  payloadWithResolvedLink,
  resolveGoogleNewsArticleLink,
} = require('../scripts/lib/google-news-article-link.cjs');

const ID = 'CBMikAFBVV95cUxPRVh1ZW9iY3ZXVHl0aVVudlg5SjRpRUlUOElJbXRvdUxZbjhTRGQyeDV0RXhEQjJneGFzUUt1VkNfOE1sWXpMOS1KU25mTWxOdktyd0l6SDBlRVMxS0ZTUkNSZDdVd25QXzFRZGwwdnJMMW9hX1YyLU1WbkJGTnVzWDNxaS01V242Y0tBV1BwWTk';
const GOOGLE_LINK = `https://news.google.com/rss/articles/${ID}?oc=5`;
const PUBLISHER_URL = 'https://www.middleeasteye.net/news/why-india-has-snubbed-navi-pillays-nobel-peace-prize';
const ARTICLE_PAGE = `<html><body><c-wiz><div jscontroller="aLI87" jsaction="rcuQ6b:npT2md" data-n-a-id="${ID}" data-n-a-ts="1797104573" data-n-a-sg="AcrgZTC5DJzML4sK9ffM0rcvGgSn" data-n-dnlg="false"></div></c-wiz></body></html>`;
const batchResponse = (url) => `)]}'\n\n[["wrb.fr","Fbv4je","[\\"garturlres\\",\\"${url}\\",1]",null,null,null,"generic"],["di",8],["af.httprm",8,"4265990052503384213",17]]`;

const catalog = JSON.parse(readFileSync(new URL('../scripts/shared/news-catalog.json', import.meta.url), 'utf8'));
const CATALOG_HOSTS = googleNewsSiteHosts(catalog);

/** A transport that answers the article page and batchexecute, and records each request. */
function googleTransport({ page = ARTICLE_PAGE, batch = batchResponse(PUBLISHER_URL), pageStatus = 200, batchStatus = 200 } = {}) {
  const calls = [];
  const transport = async (url, init = {}) => {
    calls.push({ url, ...init });
    if (url.startsWith('https://news.google.com/_/DotsSplashUi/data/batchexecute')) return { status: batchStatus, text: batch };
    return { status: pageStatus, text: page };
  };
  return { transport, calls };
}

describe('googleNewsArticleId', () => {
  it('reads the article id from a Google News RSS article link', () => {
    assert.equal(googleNewsArticleId(GOOGLE_LINK), ID);
    assert.equal(googleNewsArticleId(`https://news.google.com/articles/${ID}`), ID);
  });

  it('ignores publisher links, other Google paths and non-https links', () => {
    assert.equal(googleNewsArticleId(PUBLISHER_URL), null);
    assert.equal(googleNewsArticleId('https://news.google.com/rss/search?q=site%3Amiddleeasteye.net'), null);
    assert.equal(googleNewsArticleId(`http://news.google.com/rss/articles/${ID}`), null);
    assert.equal(googleNewsArticleId(`https://news.google.com.evil.example/rss/articles/${ID}`), null);
    assert.equal(googleNewsArticleId(''), null);
    assert.equal(googleNewsArticleId(undefined), null);
  });
});

describe('googleNewsSiteHosts', () => {
  it('collects the site: hosts of the catalog Google News searches', () => {
    for (const host of ['middleeasteye.net', 'reuters.com', 'apnews.com', 'timesofisrael.com', 'english.alarabiya.net']) {
      assert.ok(CATALOG_HOSTS.has(host), host);
    }
    assert.ok(!CATALOG_HOSTS.has('news.google.com'));
  });

  it('reads encoded, plus-joined and path-scoped site: clauses', () => {
    const hosts = googleNewsSiteHosts({
      feeds: [
        { url: 'https://news.google.com/rss/search?q=site%3Awww.15min.lt+when%3A7d&hl=lt' },
        { url: 'https://news.google.com/rss/search?q=site:reuters.com%2Fscience%20when%3A7d' },
        { url: 'https://news.google.com/rss/search?q=(site:a.example OR site:B.example) when:1d' },
        { url: 'https://news.google.com/rss/search?q=reuters+crypto+when:1d' },
        { url: 'https://example.org/feed?q=site:not-google.example' },
      ],
    });
    assert.deepEqual([...hosts].sort(), ['15min.lt', 'a.example', 'b.example', 'reuters.com']);
  });
});

describe('resolveGoogleNewsArticleLink', () => {
  it('returns the publisher URL Google names for the article', async () => {
    const { transport, calls } = googleTransport();
    const result = await resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport, allowedHosts: CATALOG_HOSTS });
    assert.deepEqual(result, { link: PUBLISHER_URL, outcome: 'resolved' });
    assert.equal(calls.length, 2);
    // Google 302s the bare article path to this spelling; the proxy would not follow it.
    assert.equal(calls[0].url, `https://news.google.com/rss/articles/${ID}?hl=en-US&gl=US&ceid=US:en`);
    assert.equal(calls[1].method, 'POST');
    const [[[rpc, args]]] = JSON.parse(decodeURIComponent(calls[1].body.replace(/^f\.req=/, '')));
    const request = JSON.parse(args);
    assert.equal(rpc, 'Fbv4je');
    assert.deepEqual([request[0], ...request.slice(2)], ['garturlreq', ID, 1797104573, 'AcrgZTC5DJzML4sK9ffM0rcvGgSn']);
    for (const call of calls) assert.ok(call.headers['User-Agent']);
  });

  it('leaves a link that is not a Google News article alone, without a request', async () => {
    const { transport, calls } = googleTransport();
    assert.deepEqual(await resolveGoogleNewsArticleLink(PUBLISHER_URL, { transport, allowedHosts: CATALOG_HOSTS }), { link: PUBLISHER_URL, outcome: 'not-google' });
    assert.deepEqual(await resolveGoogleNewsArticleLink('', { transport, allowedHosts: CATALOG_HOSTS }), { link: '', outcome: 'not-google' });
    assert.equal(calls.length, 0);
  });

  it('keeps the Google link when the decoded host is not a catalog site', async () => {
    const { transport } = googleTransport({ batch: batchResponse('https://evil.example/middleeasteye.net/news') });
    assert.deepEqual(await resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport, allowedHosts: CATALOG_HOSTS }), { link: GOOGLE_LINK, outcome: 'off-catalog' });
  });

  it('accepts a subdomain of a catalog site but not a look-alike host', async () => {
    const sub = 'https://news.middleeasteye.net/a';
    assert.equal((await resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport: googleTransport({ batch: batchResponse(sub) }).transport, allowedHosts: CATALOG_HOSTS })).link, sub);
    const lookAlike = 'https://notmiddleeasteye.net/a';
    assert.equal((await resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport: googleTransport({ batch: batchResponse(lookAlike) }).transport, allowedHosts: CATALOG_HOSTS })).link, GOOGLE_LINK);
  });

  it('keeps the Google link when the decoded URL is not https or points back at Google', async () => {
    for (const url of ['http://www.middleeasteye.net/news/x', `https://news.google.com/rss/articles/${ID}`, 'javascript:alert(1)']) {
      const { transport } = googleTransport({ batch: batchResponse(url) });
      assert.equal((await resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport, allowedHosts: new Set(['middleeasteye.net', 'news.google.com']) })).link, GOOGLE_LINK, url);
    }
  });

  it('keeps the Google link when Google throttles, changes its page, or returns junk', async () => {
    const cases = [
      [{ pageStatus: 429 }, 'page-http-429'],
      [{ page: '<html>consent.google.com</html>' }, 'no-signature'],
      [{ batchStatus: 503 }, 'batch-http-503'],
      [{ batch: ")]}'\n\nnot json" }, 'no-url'],
      [{ batch: ")]}'\n\n[[\"wrb.fr\",\"Fbv4je\",null]]" }, 'no-url'],
    ];
    for (const [options, outcome] of cases) {
      const { transport } = googleTransport(options);
      assert.deepEqual(await resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport, allowedHosts: CATALOG_HOSTS }), { link: GOOGLE_LINK, outcome }, outcome);
    }
  });

  it('keeps the Google link when the transport throws', async () => {
    const transport = async () => { throw new Error('socket hang up'); };
    assert.deepEqual(await resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport, allowedHosts: CATALOG_HOSTS }), { link: GOOGLE_LINK, outcome: 'error' });
  });

  it('reuses a resolved link from the cache without another request', async () => {
    const cache = new Map();
    const first = googleTransport();
    await resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport: first.transport, allowedHosts: CATALOG_HOSTS, cache });
    const second = googleTransport();
    assert.deepEqual(await resolveGoogleNewsArticleLink(`https://news.google.com/rss/articles/${ID}?oc=5&hl=en-US`, { transport: second.transport, allowedHosts: CATALOG_HOSTS, cache }), { link: PUBLISHER_URL, outcome: 'cached' });
    assert.equal(second.calls.length, 0);
  });

  it('remembers an off-catalog answer, so a story republished each cycle asks Google once', async () => {
    const cache = new Map();
    const offCatalog = batchResponse('https://evil.example/a');
    await resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport: googleTransport({ batch: offCatalog }).transport, allowedHosts: CATALOG_HOSTS, cache });
    const second = googleTransport({ batch: offCatalog });
    assert.deepEqual(await resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport: second.transport, allowedHosts: CATALOG_HOSTS, cache }), { link: GOOGLE_LINK, outcome: 'cached' });
    assert.equal(second.calls.length, 0);
    const otherSpelling = `https://news.google.com/rss/articles/${ID}?oc=5&hl=en-US`;
    assert.deepEqual(await resolveGoogleNewsArticleLink(otherSpelling, { transport: second.transport, allowedHosts: CATALOG_HOSTS, cache }), { link: otherSpelling, outcome: 'cached' }, 'a cached refusal hands each caller its own link back');
  });

  it('shares one lookup between overlapping sightings of the same article', async () => {
    const cache = new Map();
    const { transport, calls } = googleTransport();
    const results = await Promise.all([
      resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport, allowedHosts: CATALOG_HOSTS, cache }),
      resolveGoogleNewsArticleLink(`https://news.google.com/rss/articles/${ID}?oc=5&hl=en-US`, { transport, allowedHosts: CATALOG_HOSTS, cache }),
    ]);
    assert.equal(calls.length, 2, 'one page request and one batchexecute call');
    assert.deepEqual(results.map((r) => r.link), [PUBLISHER_URL, PUBLISHER_URL]);
  });

  it('does not cache a failure, so the next sighting tries again', async () => {
    const cache = new Map();
    await resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport: googleTransport({ pageStatus: 429 }).transport, allowedHosts: CATALOG_HOSTS, cache });
    assert.equal((await resolveGoogleNewsArticleLink(GOOGLE_LINK, { transport: googleTransport().transport, allowedHosts: CATALOG_HOSTS, cache })).link, PUBLISHER_URL);
  });
});

describe('createGoogleNewsTransport', () => {
  const PROXY = { host: 'proxy.example', port: 7000 };
  const response = (status, text) => ({ status, text: async () => text });
  const proxied = (status, text) => {
    const calls = [];
    const impl = async (url, proxy, options) => {
      calls.push({ url, proxy, options });
      return { ok: status === 200, status, buffer: Buffer.from(text) };
    };
    return { impl, calls };
  };
  const init = { method: 'POST', headers: { 'User-Agent': 'UA', Accept: 'text/html' }, body: 'f.req=1' };

  it('answers from the direct fetch when Google serves it', async () => {
    const proxy = proxied(200, 'via proxy');
    const transport = createGoogleNewsTransport({ fetchImpl: async () => response(200, 'direct'), proxyFetchImpl: proxy.impl, proxy: PROXY });
    assert.deepEqual(await transport('https://news.google.com/x', init), { status: 200, text: 'direct' });
    assert.equal(proxy.calls.length, 0);
  });

  it('retries through the proxy when Google throttles the direct request', async () => {
    for (const status of [403, 429, 503]) {
      const proxy = proxied(200, 'via proxy');
      const transport = createGoogleNewsTransport({ fetchImpl: async () => response(status, ''), proxyFetchImpl: proxy.impl, proxy: PROXY });
      assert.deepEqual(await transport('https://news.google.com/x', init), { status: 200, text: 'via proxy' }, String(status));
      assert.equal(proxy.calls[0].proxy, PROXY);
      assert.equal(proxy.calls[0].options.method, 'POST');
      assert.equal(proxy.calls[0].options.body, 'f.req=1');
      assert.equal(proxy.calls[0].options.headers['User-Agent'], 'UA');
      const budget = proxy.calls[0].options.timeoutMs;
      assert.ok(budget > 9_000 && budget <= 10_000, `the first hop gets the whole proxy budget, got ${budget}`);
    }
  });

  it('retries through the proxy when the direct request throws', async () => {
    const proxy = proxied(200, 'via proxy');
    const transport = createGoogleNewsTransport({ fetchImpl: async () => { throw new Error('ETIMEDOUT'); }, proxyFetchImpl: proxy.impl, proxy: PROXY });
    assert.deepEqual(await transport('https://news.google.com/x', init), { status: 200, text: 'via proxy' });
  });

  it('returns the direct answer, or throws, when no proxy is configured', async () => {
    const throttled = createGoogleNewsTransport({ fetchImpl: async () => response(429, '') });
    assert.deepEqual(await throttled('https://news.google.com/x', init), { status: 429, text: '' });
    const failing = createGoogleNewsTransport({ fetchImpl: async () => { throw new Error('ETIMEDOUT'); } });
    await assert.rejects(failing('https://news.google.com/x', init), /ETIMEDOUT/);
  });

  it('follows Google\'s same-host redirect through the proxy, and no other', async () => {
    const hops = [];
    const proxyFetchImpl = async (url) => {
      hops.push(url);
      if (url === 'https://news.google.com/a') return { status: 302, location: '/a?hl=en-US', buffer: Buffer.from('') };
      if (url === 'https://news.google.com/a?hl=en-US') return { status: 200, location: '', buffer: Buffer.from('page') };
      return { status: 302, location: 'https://evil.example/', buffer: Buffer.from('') };
    };
    const transport = createGoogleNewsTransport({ fetchImpl: async () => response(429, ''), proxyFetchImpl, proxy: PROXY });
    assert.deepEqual(await transport('https://news.google.com/a', init), { status: 200, text: 'page' });
    assert.deepEqual(await transport('https://news.google.com/b', init), { status: 302, text: '' });
    assert.deepEqual(hops, ['https://news.google.com/a', 'https://news.google.com/a?hl=en-US', 'https://news.google.com/b']);
  });

  it('bounds the whole proxied attempt, redirects included, by one deadline', async () => {
    const slowHop = (delayMs, res) => (_url, _proxy, options) => new Promise((done) => setTimeout(() => done({ ...res, budget: options.timeoutMs }), delayMs));
    const stalled = createGoogleNewsTransport({ fetchImpl: async () => response(429, ''), proxyFetchImpl: slowHop(200, { status: 200, location: '', buffer: Buffer.from('late') }), proxy: PROXY, proxyTimeoutMs: 40 });
    const started = Date.now();
    await assert.rejects(stalled('https://news.google.com/a', init), /deadline/);
    assert.ok(Date.now() - started < 150, 'a stage that ignores its own timeout cannot stretch the attempt');

    const budgets = [];
    const redirecting = async (url, _proxy, options) => {
      budgets.push(options.timeoutMs);
      await new Promise((done) => setTimeout(done, 25));
      return { status: 302, location: `${url}x`, buffer: Buffer.from('') };
    };
    const chain = createGoogleNewsTransport({ fetchImpl: async () => response(429, ''), proxyFetchImpl: redirecting, proxy: PROXY, proxyTimeoutMs: 60 });
    await assert.rejects(chain('https://news.google.com/a', init), /deadline/);
    assert.ok(budgets.length >= 2 && budgets[1] < budgets[0], 'each hop gets what is left, not a fresh budget');
  });

  it('cancels the hop in flight at the deadline and starts no hop after it', async () => {
    const hops = [];
    let inFlight;
    const proxyFetchImpl = (url, _proxy, options) => {
      hops.push(url);
      inFlight = options.signal;
      return new Promise((done) => setTimeout(() => done({ status: 302, location: `${url}x`, buffer: Buffer.from('') }), 60));
    };
    const transport = createGoogleNewsTransport({ fetchImpl: async () => response(429, ''), proxyFetchImpl, proxy: PROXY, proxyTimeoutMs: 30 });
    await assert.rejects(transport('https://news.google.com/a', init), /deadline/);
    assert.equal(inFlight?.aborted, true, 'the hop running at the deadline is aborted');
    await new Promise((done) => setTimeout(done, 80));
    assert.equal(hops.length, 1, 'a hop that answers after the deadline does not start another');
  });

  it('stops reading a direct answer past 2 MB, and the proxy is tried instead', async () => {
    const chunk = new Uint8Array(512 * 1024).fill(97);
    let pulled = 0;
    const huge = () => ({
      status: 200,
      body: new ReadableStream({ pull(c) { pulled += 1; c.enqueue(chunk); } }),
      text: async () => { throw new Error('read the stream, not text()'); },
    });
    const bare = createGoogleNewsTransport({ fetchImpl: async () => huge() });
    await assert.rejects(bare('https://news.google.com/x', init), /2097152 bytes/);
    assert.ok(pulled <= 6, `stopped after ${pulled} chunks`);
    const proxy = proxied(200, 'via proxy');
    const withProxy = createGoogleNewsTransport({ fetchImpl: async () => huge(), proxyFetchImpl: proxy.impl, proxy: PROXY });
    assert.deepEqual(await withProxy('https://news.google.com/x', init), { status: 200, text: 'via proxy' });
  });

  it('does not retry an answer that is not a block', async () => {
    const proxy = proxied(200, 'via proxy');
    const transport = createGoogleNewsTransport({ fetchImpl: async () => response(404, 'gone'), proxyFetchImpl: proxy.impl, proxy: PROXY });
    assert.deepEqual(await transport('https://news.google.com/x', init), { status: 404, text: 'gone' });
    assert.equal(proxy.calls.length, 0);
  });
});

describe('payloadWithResolvedLink', () => {
  const payload = { title: 'T', link: GOOGLE_LINK, eventId: 'news-abc' };

  it('swaps in the resolved link, keeps the Google link as url, and keeps every other field', async () => {
    assert.deepEqual(await payloadWithResolvedLink(payload, async () => PUBLISHER_URL), { ...payload, link: PUBLISHER_URL, url: GOOGLE_LINK });
    assert.equal(payload.link, GOOGLE_LINK, 'the caller payload is not mutated');
  });

  it('keeps the payload when the resolver rejects, returns nothing, or there is no link', async () => {
    assert.equal(await payloadWithResolvedLink(payload, async () => { throw new Error('boom'); }), payload);
    assert.equal(await payloadWithResolvedLink(payload, () => { throw new Error('sync boom'); }), payload);
    assert.equal(await payloadWithResolvedLink(payload, async () => ''), payload);
    const noLink = { title: 'T' };
    assert.equal(await payloadWithResolvedLink(noLink, async () => PUBLISHER_URL), noLink);
  });
});

describe('a resolved rss_alert in the notification relay', () => {
  for (const [key, value] of Object.entries({
    UPSTASH_REDIS_REST_URL: 'https://stub.upstash.io', UPSTASH_REDIS_REST_TOKEN: 'stub-token',
    CONVEX_URL: 'https://stub.convex.cloud', CONVEX_NOTIFICATION_RELAY_SECRET: 'stub-secret',
  })) process.env[key] ??= value;
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, ...rest) {
    return request === 'resend' ? { Resend: class {} } : originalLoad.call(this, request, parent, ...rest);
  };
  let relay;
  try { relay = require('../scripts/notification-relay.cjs'); } finally { Module._load = originalLoad; }

  const resolvedEvent = async () => ({
    eventType: 'rss_alert',
    severity: 'critical',
    payload: await payloadWithResolvedLink({ title: 'Strike on tents in Gaza', source: 'Middle East Eye', link: GOOGLE_LINK }, async () => PUBLISHER_URL),
  });

  it('still offers the Google link to link suppression, so a block on it holds', async () => {
    assert.deepEqual(relay.eventLinks(await resolvedEvent()), [PUBLISHER_URL, GOOGLE_LINK]);
  });

  it('sends only the publisher link on every sink', async () => {
    const event = await resolvedEvent();
    const text = relay.formatMessage(event, 'telegram');
    assert.match(text, /middleeasteye\.net\/news\/why-india/);
    assert.match(text, /\(source: www\.middleeasteye\.net\)/);
    assert.doesNotMatch(text, /news\.google\.com/);
    const webhook = relay.shapeEventForWebhook(event).payload;
    assert.equal(webhook.link, PUBLISHER_URL);
    assert.equal(webhook.url, PUBLISHER_URL);
    assert.doesNotMatch(relay.formatPushClickUrl(event), /news\.google\.com/);
  });

  it('hands the Google link to the post-delivery block checks, never as a target (#12377)', async () => {
    assert.equal(relay.formatEventSourceLink(await resolvedEvent()), GOOGLE_LINK);
    assert.equal(relay.formatEventSourceLink({ eventType: 'rss_alert', payload: { title: 't', link: PUBLISHER_URL } }), '');
    assert.equal(relay.formatEventSourceLink({ eventType: 'rss_alert', payload: { title: 't', url: GOOGLE_LINK } }), '', 'a lone url is the delivered link');
  });
});
