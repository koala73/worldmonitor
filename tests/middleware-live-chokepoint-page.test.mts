import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import middleware from '../middleware';
import {
  CHOKEPOINT_LIVE_START,
  chokepointAnswerHead,
  renderChokepointLiveSection,
  replaceChokepointAnswerHead,
  replaceChokepointLiveSection,
} from '../scripts/crawlable-chokepoint-live.mjs';
import { isPublicSharedRpcRequest } from '../src/shared/public-rpc-cache.ts';

const PAGE_URL = 'https://www.worldmonitor.app/chokepoints/strait-of-hormuz/';
const BUILT_URL = `${PAGE_URL}?wm-built=1`;
const HORMUZ = {
  id: 'hormuz_strait',
  displayName: 'Strait of Hormuz',
};

const PUBLISHED_PULSE = {
  disruptionScore: '85',
  status: 'Red',
  congestion: 'High',
  navigationalWarnings: '0 warnings',
  navigationalWarningsAvailable: true,
  aisDisruptions: '1 AIS disruption',
  aisSnapshotAvailable: true,
  description: null,
  officialLatestDate: '2026-10-08',
  officialLatestTotal: 76,
  officialAvg7d: 70.4,
  baselineAvgDaily: 87.4,
  baselineFrom: '2024-10-12',
  baselineTo: '2025-10-11',
  weekMovement: '-13.6% vs prior week',
  partial: false,
  asOf: '2026-10-12T05:02:00.000Z',
};

function builtPage(): string {
  return `<!doctype html><html><body><main>
      <h1>Strait of Hormuz</h1>
${renderChokepointLiveSection({ chokepoint: HORMUZ, pulse: PUBLISHED_PULSE })}
      <a class="cta" href="/dashboard?chokepoint=hormuz_strait">Open</a>
</main></body></html>`;
}

// A page whose head states its reading, laid out as the corpus build writes it.
function builtAnswerPage(): string {
  const head = chokepointAnswerHead({ displayName: HORMUZ.displayName, pulse: PUBLISHED_PULSE })!;
  const meta = (attribute: string, key: string, value: string) => `<meta ${attribute}="${key}" content="${value}">`;
  const webPage = {
    '@type': 'WebPage',
    '@id': `${PAGE_URL}#webpage`,
    description: head.description,
    dateModified: '2026-10-12',
  };
  const faq = { '@type': 'FAQPage', mainEntity: [] };
  return `<!doctype html><html><head>
    <title>${head.title}</title>
    ${meta('name', 'description', head.description)}
    ${meta('property', 'og:title', head.title)}
    ${meta('property', 'og:description', head.description)}
    ${meta('name', 'twitter:title', head.title)}
    ${meta('name', 'twitter:description', head.description)}
    <script type="application/ld+json">${JSON.stringify(webPage)}</script>
    <script type="application/ld+json">${JSON.stringify(faq)}</script>
  </head><body><main>
      <h1>Is the Strait of Hormuz open?</h1>
${renderChokepointLiveSection({ chokepoint: HORMUZ, pulse: PUBLISHED_PULSE, answerHead: true })}
</main></body></html>`;
}

function serveAnswerPage(url: string, page = builtAnswerPage()): Response {
  if (url === BUILT_URL) {
    return new Response(page, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
  throw new Error(`unexpected fetch ${url}`);
}

function headOf(html: string) {
  const meta = (attribute: string, key: string) => html.match(new RegExp(`<meta ${attribute}="${key}" content="([^"]*)">`))?.[1];
  const webPage = [...html.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/g)]
    .map((match) => JSON.parse(match[1]))
    .find((node) => String(node['@id']).endsWith('#webpage'));
  return {
    title: html.match(/<title>([^<]*)<\/title>/)?.[1],
    description: meta('name', 'description'),
    ogTitle: meta('property', 'og:title'),
    ogDescription: meta('property', 'og:description'),
    twitterTitle: meta('name', 'twitter:title'),
    twitterDescription: meta('name', 'twitter:description'),
    webPageDescription: webPage?.description,
    dateModified: webPage?.dateModified,
  };
}

function statusPayload(fetchedAt = new Date(Date.now() - 60_000).toISOString()) {
  return {
    fetchedAt,
    upstreamUnavailable: false,
    chokepoints: [{
      id: 'hormuz_strait',
      disruptionScore: 62,
      status: 'yellow',
      congestionLevel: 'moderate',
      activeWarnings: 2,
      navigationalWarningsAvailable: true,
      aisDisruptions: 0,
      aisSnapshotAvailable: true,
      description: 'Tanker traffic recovering',
      // todayTotal is the relay's AIS zone-exit count (port traffic included);
      // the page must never present it as transits. The official figures are
      // the IMF PortWatch tail of 2026-10-22.
      transitSummary: {
        dataAvailable: true, todayTotal: 91, todayCountsAvailable: true, wowChangePct: 4.2,
        officialLatestDate: '2026-10-18', officialLatestTotal: 4, officialAvg7d: 3.7,
        baselineAvgDaily: 87.4, baselineFrom: '2024-10-22', baselineTo: '2025-10-21',
      },
    }],
  };
}

function pageRequest(headers: Record<string, string> = {}, method = 'GET', url = PAGE_URL): Request {
  return new Request(url, {
    method,
    headers: { accept: 'text/html,*/*;q=0.8', 'user-agent': 'Mozilla/5.0 (compatible; OAI-SearchBot/1.0)', ...headers },
  });
}

type Route = (input: string, init?: RequestInit) => Response | Promise<Response>;

function stubFetch(route: Route) {
  const calls: { url: string; headers: Headers }[] = [];
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, headers: new Headers(init?.headers) });
    return route(url, init);
  });
  return calls;
}

function servePage(url: string): Response {
  if (url === BUILT_URL) {
    return new Response(builtPage(), {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=3600, must-revalidate',
        'cdn-cache-control': 'public, s-maxage=600, stale-while-revalidate=60',
        'content-length': '999',
        etag: 'W/"built"',
        'last-modified': 'Mon, 12 Oct 2026 05:02:48 GMT',
      },
    });
  }
  throw new Error(`unexpected fetch ${url}`);
}

afterEach(() => mock.restoreAll());

describe('live chokepoint page HTML', () => {
  it('replaces the published pulse with the current reading', async () => {
    const calls = stubFetch((url) => (url.includes('/api/supply-chain/v1/get-chokepoint-status')
      ? Response.json(statusPayload())
      : servePage(url)));

    const response = await middleware(pageRequest());
    assert.ok(response instanceof Response);
    const html = await response.text();

    assert.equal(response.headers.get('x-wm-live-page'), 'chokepoint');
    assert.equal(response.headers.get('content-length'), null, 'stale framing header dropped');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=300, must-revalidate');
    assert.equal(response.headers.get('cdn-cache-control'), 'public, s-maxage=300, stale-while-revalidate=60');
    assert.equal(response.headers.get('etag'), null, 'the built file validator does not describe the live body');
    assert.equal(response.headers.get('last-modified'), null);
    assert.match(html, /data-chokepoint-official-transits>4<\/span><small data-chokepoint-official-date>Oct 18, 2026</);
    assert.match(html, /data-chokepoint-official-average>3\.7 a day · 4% of 87\.4</);
    assert.match(html, /data-chokepoint-movement>\+4\.2% vs prior week</);
    assert.match(
      html,
      /IMF PortWatch counted 4 transits through the Strait of Hormuz on Oct 18, 2026 \(latest published day\)\. The 7-day average is 3\.7 a day, 4% of the 87\.4-a-day average for Oct 2024–Oct 2025\./,
    );
    // The answer directly under the H1 is the request-time reading, not the
    // built pulse, and it states the PortWatch day's age.
    const answer = html.slice(html.indexOf('</h1>')).match(/<p([^>]*)>([^<]*)<\/p>/);
    assert.equal(answer?.[1], ' class="lede answer" data-chokepoint-open-status');
    assert.match(
      answer?.[2] ?? '',
      /^Severely restricted: traffic through the Strait of Hormuz was 4% of its year-earlier level in the seven published days to Oct 18, 2026 \(IMF PortWatch, latest day \d+ days? old\)\. As of .+, 2 navigational warnings and no AIS disruption events are reported for the Strait of Hormuz\. IMF PortWatch counted 4 transits/,
    );
    assert.doesNotMatch(answer?.[2] ?? '', /Oct 8, 2026/, 'the built pulse answer is replaced');
    assert.match(html, /data-chokepoint-score>62</);
    assert.match(html, /Live reading /);
    assert.match(html, /data-live-at-request/);
    assert.doesNotMatch(html, /data-chokepoint-official-transits>76</, 'week-old count is gone');
    assert.doesNotMatch(html, /\b91\b/, 'the relay AIS zone-exit count is not presented as transits');
    assert.doesNotMatch(html, /Today's transits|data-chokepoint-transits\b|data-transit-measurement-note/);
    assert.doesNotMatch(html, /Published pulse/);
    assert.equal(html.split(CHOKEPOINT_LIVE_START).length, 2, 'exactly one live section');

    assert.ok(calls.some((call) => call.url === BUILT_URL), 'the built page is fetched under its own cache key');
    const statusFetch = calls.find((call) => call.url.includes('get-chokepoint-status'));
    assert.equal(new URL(statusFetch!.url).search, '?public=1');
    assert.ok(isPublicSharedRpcRequest(statusFetch!.url), 'the status read is the anonymous public shape');
  });

  it('serves the built page unchanged when the reading is unavailable', async () => {
    stubFetch((url) => (url.includes('get-chokepoint-status')
      ? new Response('nope', { status: 503 })
      : servePage(url)));
    const response = await middleware(pageRequest());
    assert.ok(response instanceof Response);
    assert.equal(await response.text(), builtPage());
    assert.equal(response.headers.get('x-wm-live-page'), null);
    assert.equal(
      response.headers.get('cache-control'),
      'public, max-age=300, must-revalidate',
      'a fallback is not held in the browser for an hour after the reading recovers',
    );
    assert.equal(response.headers.get('cdn-cache-control'), 'public, s-maxage=300, stale-while-revalidate=60');
  });

  it('serves the built page when the reading is too old to vouch for', async () => {
    stubFetch((url) => (url.includes('get-chokepoint-status')
      ? Response.json(statusPayload(new Date(Date.now() - 72 * 3_600_000).toISOString()))
      : servePage(url)));
    const response = await middleware(pageRequest());
    assert.ok(response instanceof Response);
    assert.equal(await response.text(), builtPage());
  });

  it('hands the request back to the origin when the built page cannot be fetched', async () => {
    stubFetch(() => new Response('gone', { status: 404 }));
    const response = await middleware(pageRequest());
    assert.ok(response instanceof Response);
    assert.equal(response.headers.get('x-middleware-next'), '1');
  });

  it('leaves the inner fetch, HEAD and markdown requests on the static path', async () => {
    const calls = stubFetch(servePage);
    assert.equal(await middleware(pageRequest({}, 'GET', BUILT_URL)), undefined);
    assert.equal(await middleware(pageRequest({}, 'HEAD')), undefined);
    assert.equal(await middleware(pageRequest({ accept: 'text/markdown' })), undefined);
    assert.equal(calls.length, 0);
  });

  it('renders 30-minute live AIS monitor flows and Fujairah/STS bypass context when present', async () => {
    const payload = statusPayload();
    (payload.chokepoints[0] as Record<string, unknown>).liveMonitor = {
      in24h: 13,
      out24h: 11,
      oil7d: 0.5,
      bypass7d: 4.66,
      darkOut: 10,
    };
    stubFetch((url) => (url.includes('/api/supply-chain/v1/get-chokepoint-status')
      ? Response.json(payload)
      : servePage(url)));

    const response = await middleware(pageRequest());
    assert.ok(response instanceof Response);
    const html = await response.text();
    assert.match(html, /data-chokepoint-live-crossings>24 \(13 in \/ 11 out · 10 dark\)</);
    assert.match(html, /data-chokepoint-live-oil>0\.50 mb\/d strait \+ 4\.66 mb\/d bypass</);
    assert.match(
      html,
      /data-chokepoint-live-monitor-note>Live 30-minute AIS monitor \(hormuz\.data-tracking\.net, CC BY 4\.0\): 24 vessel crossings in the last 24h \(13 inbound, 11 outbound, 10 dark-gap outbound\); 7-day oil average 0\.50 mb\/d through the strait plus 4\.66 mb\/d via Fujairah pipeline and Gulf of Oman STS bypass \(5\.16 mb\/d measured total\)\. Context only; does not alter the disruption score\.</,
    );
  });

  it('keeps live AIS monitor cells hidden when liveMonitor is absent', async () => {
    stubFetch((url) => (url.includes('/api/supply-chain/v1/get-chokepoint-status')
      ? Response.json(statusPayload())
      : servePage(url)));

    const response = await middleware(pageRequest());
    assert.ok(response instanceof Response);
    const html = await response.text();
    assert.match(html, /<div class="metric" hidden><span>Live AIS crossings \(24h\)<\/span><strong data-chokepoint-live-crossings><\/strong><\/div>/);
    assert.match(html, /<div class="metric" hidden><span>Live AIS oil flow \(7d avg\)<\/span><strong data-chokepoint-live-oil><\/strong><\/div>/);
    assert.match(html, /<p class="tool-note" data-chokepoint-live-monitor-note hidden><\/p>/);
  });
});

describe('live chokepoint answer head', () => {
  it('restates the title, descriptions and WebPage date from the request-time reading', async () => {
    const fetchedAt = new Date(Date.now() - 60_000).toISOString();
    stubFetch((url) => (url.includes('get-chokepoint-status') ? Response.json(statusPayload(fetchedAt)) : serveAnswerPage(url)));
    const response = await middleware(pageRequest());
    assert.ok(response instanceof Response);
    const html = await response.text();
    const head = headOf(html);
    assert.equal(response.headers.get('x-wm-live-page'), 'chokepoint');
    assert.equal(head.title, 'Strait of Hormuz (Oct 18): Severely Restricted, Ships 4% of Normal');
    assert.match(head.description ?? '', /^Severely restricted: Strait of Hormuz ships per day were 4% of normal in the (seven|7) days to Oct 18, 2026 \(IMF PortWatch[^)]*\)\. .*62\/100 \(Yellow\)/);
    assert.equal(head.ogTitle, head.title);
    assert.equal(head.twitterTitle, head.title);
    assert.equal(head.ogDescription, head.description);
    assert.equal(head.twitterDescription, head.description);
    assert.equal(head.webPageDescription, head.description);
    assert.equal(head.dateModified, fetchedAt.slice(0, 10), 'the WebPage date is the day of the reading the page states');
    // The head and the answer under the H1 state the same reading.
    assert.match(html, /<p class="lede answer" data-chokepoint-open-status>Severely restricted: traffic through the Strait of Hormuz was 4% of its year-earlier level in the seven published days to Oct 18, 2026/);
    assert.equal(html.split('<script type="application/ld+json">').length, 3, 'the other JSON-LD block is kept');
  });

  it('serves the built page whole when the live reading cannot fill the head', async () => {
    const payload = statusPayload();
    delete (payload.chokepoints[0].transitSummary as Record<string, unknown>).baselineAvgDaily;
    stubFetch((url) => (url.includes('get-chokepoint-status') ? Response.json(payload) : serveAnswerPage(url)));
    const response = await middleware(pageRequest());
    assert.ok(response instanceof Response);
    assert.equal(await response.text(), builtAnswerPage(), 'a live answer under a built head would disagree with it');
  });

  it('serves the built page whole when the built head lacks a tag it rewrites', async () => {
    const page = builtAnswerPage().replace(/<meta property="og:description" content="[^"]*">/, '');
    assert.notEqual(page, builtAnswerPage());
    stubFetch((url) => (url.includes('get-chokepoint-status') ? Response.json(statusPayload()) : serveAnswerPage(url, page)));
    const response = await middleware(pageRequest());
    assert.ok(response instanceof Response);
    assert.equal(await response.text(), page, 'a head rewritten in part would disagree with itself');
  });

  it('leaves the head of a page without an answer head alone', async () => {
    stubFetch((url) => (url.includes('get-chokepoint-status') ? Response.json(statusPayload()) : servePage(url)));
    const html = await (await middleware(pageRequest()) as Response).text();
    assert.doesNotMatch(html, /<title>/);
    assert.doesNotMatch(html, /data-chokepoint-answer-head/);
  });
});

// The all-or-nothing guard, on a fixed page rather than the rolling weekly
// pulse, so the cases run whatever reading the committed snapshot holds.
describe('replaceChokepointAnswerHead', () => {
  const head = { title: 'T', description: 'D', dateModified: '2026-10-13' };

  it('rewrites every tag of a complete head', () => {
    const rewritten = replaceChokepointAnswerHead(builtAnswerPage(), head);
    assert.ok(rewritten);
    const restated = headOf(rewritten);
    assert.deepEqual(restated, {
      title: 'T', description: 'D', ogTitle: 'T', ogDescription: 'D', twitterTitle: 'T', twitterDescription: 'D',
      webPageDescription: 'D', dateModified: '2026-10-13',
    });
  });

  it('refuses a head it cannot rewrite whole', () => {
    const page = builtAnswerPage();
    const broken = {
      'a repeated title': page.replace(/<title>[^<]*<\/title>/, (tag) => `${tag}${tag}`),
      'a missing og:description': page.replace(/<meta property="og:description" content="[^"]*">/, ''),
      'a missing twitter:title': page.replace(/<meta name="twitter:title" content="[^"]*">/, ''),
      'no WebPage node': page.replace(/("@id":"[^"]*)#webpage"/, '$1#page"'),
      'a WebPage without dateModified': page.replace(/("@type":"WebPage"[^<]*?),"dateModified":"[^"]*"/, '$1'),
    };
    for (const [label, brokenPage] of Object.entries(broken)) {
      assert.notEqual(brokenPage, page, `${label}: the fixture changes the page`);
      assert.equal(replaceChokepointAnswerHead(brokenPage, head), null, `${label}: the middleware serves the built page whole`);
    }
    assert.equal(replaceChokepointAnswerHead(page, { ...head, dateModified: '2026-10' }), null, 'a malformed date leaves the head alone');
  });
});

describe('replaceChokepointLiveSection', () => {
  it('refuses pages without exactly one marked section', () => {
    const section = renderChokepointLiveSection({ chokepoint: HORMUZ, pulse: PUBLISHED_PULSE, live: true });
    assert.equal(replaceChokepointLiveSection('<main></main>', section), null);
    assert.equal(replaceChokepointLiveSection(builtPage() + builtPage(), section), null);
  });
});

describe('chokepoint status public shape', () => {
  it('accepts only the bare public marker', () => {
    const base = 'https://www.worldmonitor.app/api/supply-chain/v1/get-chokepoint-status';
    assert.equal(isPublicSharedRpcRequest(`${base}?public=1`), true);
    assert.equal(isPublicSharedRpcRequest(`${base}?public=1&x=1`), false);
    assert.equal(isPublicSharedRpcRequest(base), false);
    assert.equal(isPublicSharedRpcRequest(`${base}?public=1`, 'POST'), false);
  });
});
