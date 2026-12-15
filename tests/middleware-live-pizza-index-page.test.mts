import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import middleware from '../middleware';
import { isPublicSharedRpcRequest } from '../src/shared/public-rpc-cache.ts';
import { PIZZINT_LEVEL_LABELS } from '../scripts/crawlable-live-tools.mjs';
import { MAX_PUBLISHED_PIZZA_INDEX_AGE_MS, pizzaIndexLiveMeta, renderPizzaIndexSection } from '../scripts/live-pages/pentagon-pizza-index.mjs';

const PAGE_URL = 'https://www.worldmonitor.app/blog/glossary/pentagon-pizza-index/';
const BUILT_URL = `${PAGE_URL}?wm-built=1`;
const STATUS_BASE = 'https://www.worldmonitor.app/api/intelligence/v1/get-pizzint-status';
const START = '<!--wm-live:pentagon-pizza-index-->';
const END = '<!--/wm-live:pentagon-pizza-index-->';
const STATIC_TITLE = 'Pentagon Pizza Index: Live Tracker &amp; Method | World Monitor';
const STATIC_DESC = 'Live Pentagon Pizza Index: the current DEFCON-style level from pizza-shop busyness near the Pentagon, how the index is scored, and why it is not a forecast.';

// The blog build ships the loading state when no reading is published, and
// the dated published reading when one is. Head tags match blog-site/src/layouts/Base.astro.
function builtPage(liveSection: string = renderPizzaIndexSection(null), { withHead = true } = {}): string {
  const head = withHead
    ? `<head><meta charset="UTF-8"><title>${STATIC_TITLE}</title><meta name="description" content="${STATIC_DESC}"><link rel="canonical" href="${PAGE_URL}"><meta property="og:title" content="${STATIC_TITLE}"><meta property="og:description" content="${STATIC_DESC}"><meta name="twitter:title" content="${STATIC_TITLE}"><meta name="twitter:description" content="${STATIC_DESC}"></head>`
    : '';
  return `<!doctype html><html>${head}<body><main>
<h1>Pentagon Pizza Index</h1>
<p>The definition.</p>
${liveSection}
<section class="faq">FAQ</section>
</main></body></html>`;
}

function venue(name: string, percentageOfUsual: number, extra: Record<string, unknown> = {}) {
  return {
    name,
    currentPopularity: 40,
    percentageOfUsual,
    hasBaseline: true,
    noLiveSignal: false,
    isSpike: false,
    dataFreshness: 'DATA_FRESHNESS_FRESH',
    isClosedNow: false,
    ...extra,
  };
}

function statusPayload(overrides: Record<string, unknown> = {}) {
  return {
    pizzint: {
      defconLevel: 3,
      defconLabel: 'Elevated Activity',
      locationsMonitored: 6,
      updatedAt: Date.now() - 10 * 60_000,
      dataFreshness: 'DATA_FRESHNESS_FRESH',
      locations: [
        venue('Domino\'s <Pentagon City>', 190, { isSpike: true }),
        venue('Quiet Pizza', 100),
      ],
      ...overrides,
    },
    tensionPairs: [],
  };
}

type Route = (url: string) => Response | Promise<Response>;

function stubFetch(route: Route) {
  const calls: string[] = [];
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    return route(url);
  });
  return calls;
}

function route(status: () => Response, built: string = builtPage()): Route {
  return (url) => {
    if (url.startsWith(STATUS_BASE)) return status();
    if (url === BUILT_URL) {
      return new Response(built, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '999', etag: 'W/"built"' },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

function pageRequest(method = 'GET', url = PAGE_URL, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method,
    headers: { accept: 'text/html,*/*;q=0.8', 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)', ...headers },
  });
}

function section(html: string): string {
  const from = html.indexOf(START);
  const to = html.indexOf(END, from);
  assert.ok(from !== -1 && to !== -1, 'the live section is marked');
  assert.equal(html.indexOf(START, from + 1), -1, 'the live section appears once');
  return html.slice(from, to + END.length);
}

async function serve(status: () => Response, built?: string) {
  const calls = stubFetch(route(status, built));
  const response = await middleware(pageRequest());
  assert.ok(response instanceof Response);
  return { response, html: await response.text(), calls };
}

afterEach(() => mock.restoreAll());

describe('live Pentagon Pizza Index page HTML', () => {
  it('puts the current level into the page a crawler fetches', async () => {
    const { response, html, calls } = await serve(() => Response.json(statusPayload()));

    assert.equal(response.headers.get('x-wm-live-page'), 'pentagon-pizza-index');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=300, must-revalidate');
    assert.equal(response.headers.get('etag'), null);
    assert.equal(response.headers.get('content-length'), null);

    const live = section(html);
    assert.doesNotMatch(live, /Loading the live level/);
    assert.match(live, /data-state="ready"/);
    assert.match(live, /data-published-pulse/);
    assert.match(live, /<p class="live-reading-answer" data-live-answer>As of .+ UTC, the Pentagon Pizza Index is at level 3, Elevated Activity\.<\/p>/);
    assert.match(live, /<strong data-pizzint-level>3<\/strong>/);
    assert.match(live, /<li>Domino&#39;s &lt;Pentagon City&gt; · Spike \+90%<\/li>/, 'venue names are escaped');
    assert.match(live, /<time data-live-updated datetime="\d{4}-\d\d-\d\dT[^"]+Z">Updated .+<\/time>/);
    assert.match(live, /data-live-fallback hidden/);
    assert.match(html, /<section class="faq">FAQ<\/section>/, 'the rest of the page is untouched');

    const expectedTitle = 'Pentagon Pizza Index: Level 3 (Elevated Activity)';
    const expectedDesc = 'Pentagon Pizza Index at Level 3 (Elevated Activity): live busyness at pizza venues near the Pentagon vs usual, how it is scored, and why it is not a forecast.';
    assert.equal(html.match(/<title>([^<]+)<\/title>/)?.[1], expectedTitle);
    assert.equal(html.match(/<meta name="description" content="([^"]+)"/)?.[1], expectedDesc);
    assert.equal(html.match(/<meta property="og:title" content="([^"]+)"/)?.[1], expectedTitle);
    assert.equal(html.match(/<meta property="og:description" content="([^"]+)"/)?.[1], expectedDesc);
    assert.equal(html.match(/<meta name="twitter:title" content="([^"]+)"/)?.[1], expectedTitle);
    assert.equal(html.match(/<meta name="twitter:description" content="([^"]+)"/)?.[1], expectedDesc);
    assert.match(html, new RegExp(`<link rel="canonical" href="${PAGE_URL}">`));

    assert.ok(calls.includes(BUILT_URL), 'the built page is fetched under its own cache key');
    const statusCall = calls.find((url) => url.startsWith(STATUS_BASE));
    assert.ok(statusCall && isPublicSharedRpcRequest(statusCall), `the reading is the anonymous public shape: ${statusCall}`);
  });

  for (const [label, status] of [
    ['the seed has expired', () => Response.json({ tensionPairs: [] })],
    ['the reading is over an hour old', () => Response.json(statusPayload({ updatedAt: Date.now() - 61 * 60_000 }))],
    ['every venue is closed', () => Response.json(statusPayload({ locations: [venue('Shut', 0, { isClosedNow: true })] }))],
    ['the level is malformed', () => Response.json(statusPayload({ defconLevel: 9 }))],
    ['the API fails', () => new Response('nope', { status: 503 })],
  ] as const) {
    it(`serves the built page unchanged when ${label}`, async () => {
      const { response, html } = await serve(status);
      assert.equal(html, builtPage());
      assert.equal(response.headers.get('x-wm-live-page'), null);
    });
  }

  const published = (ageMs: number) => renderPizzaIndexSection({
    updatedAt: new Date(Date.now() - ageMs).toISOString(),
    level: '4',
    label: 'Above Normal',
    venues: [{ name: 'Venue A', status: 'Busier than usual' }],
  }, { live: false });

  for (const [label, status] of [
    ['the feed has no current level', () => Response.json({ tensionPairs: [] })],
    ['the API fails', () => new Response('nope', { status: 503 })],
  ] as const) {
    it(`keeps a published reading within the age limit when ${label}`, async () => {
      const built = builtPage(published(2 * 86_400_000));
      const { html } = await serve(status, built);
      assert.equal(html, built);
    });

    it(`drops a published reading past the age limit when ${label}`, async () => {
      const { html } = await serve(status, builtPage(published(MAX_PUBLISHED_PIZZA_INDEX_AGE_MS + 60_000)));
      assert.equal(section(html), renderPizzaIndexSection(null));
      assert.doesNotMatch(html, /data-published-reading|Above Normal/);
      assert.equal(html.match(/<title>([^<]+)<\/title>/)?.[1], STATIC_TITLE, 'keeps static glossary title on fallback');
      assert.equal(html.match(/<meta name="description" content="([^"]+)"/)?.[1], STATIC_DESC, 'keeps static glossary description on fallback');
      assert.match(html, /<section class="faq">FAQ<\/section>/, 'the rest of the page is untouched');
    });
  }

  it('fails open and still swaps the live section when expected head tags are missing', async () => {
    const { response, html } = await serve(() => Response.json(statusPayload()), builtPage(renderPizzaIndexSection(null), { withHead: false }));
    assert.equal(response.headers.get('x-wm-live-page'), 'pentagon-pizza-index');
    assert.match(section(html), /<strong data-pizzint-level>3<\/strong>/);
    assert.doesNotMatch(html, /<title>/);
  });

  it('leaves the inner fetch, HEAD and other glossary pages on the static path', async () => {
    const calls = stubFetch(route(() => Response.json(statusPayload())));
    assert.equal(await middleware(pageRequest('GET', BUILT_URL)), undefined);
    assert.equal(await middleware(pageRequest('HEAD')), undefined);
    assert.equal(await middleware(pageRequest('GET', 'https://www.worldmonitor.app/blog/glossary/osint/')), undefined);
    assert.equal(calls.length, 0);
  });
});

describe('Pizza Index status public shape', () => {
  it('accepts only the bare public marker', () => {
    assert.equal(isPublicSharedRpcRequest(`${STATUS_BASE}?public=1`), true);
    assert.equal(isPublicSharedRpcRequest(`${STATUS_BASE}?public=1&rpc=get-pizzint-status`), true, 'the router echo is stripped');
    // include_gdelt widens the read to the tension pairs; it stays credentialed.
    assert.equal(isPublicSharedRpcRequest(`${STATUS_BASE}?public=1&include_gdelt=true`), false);
    assert.equal(isPublicSharedRpcRequest(`${STATUS_BASE}?include_gdelt=true&public=1`), false);
    assert.equal(isPublicSharedRpcRequest(`${STATUS_BASE}?public=1&public=1`), false);
    assert.equal(isPublicSharedRpcRequest(STATUS_BASE), false);
    assert.equal(isPublicSharedRpcRequest(`${STATUS_BASE}?public=1`, 'POST'), false);
  });
});

describe('pizzaIndexLiveMeta', () => {
  it('builds bounded live title and description for every labelled level', () => {
    for (const [level, label] of Object.entries(PIZZINT_LEVEL_LABELS)) {
      const meta = pizzaIndexLiveMeta({
        available: true,
        level,
        label,
        updatedAt: Date.now(),
        venues: [],
      });
      assert.ok(meta, `level ${level} returns live meta`);
      assert.equal(meta!.title, `Pentagon Pizza Index: Level ${level} (${label})`);
      assert.ok(meta!.title.length <= 60, `level ${level} title length ${meta!.title.length}`);
      assert.ok(meta!.description.length >= 120 && meta!.description.length <= 160, `level ${level} desc length ${meta!.description.length}`);
      assert.match(meta!.description, /not a forecast\.$/, `level ${level} description is not truncated`);
      assert.equal(meta!.title.includes('\u2014'), false);
      assert.equal(meta!.description.includes('\u2014'), false);
    }
  });

  it('returns null for missing, mismatched, unknown, or inherited levels', () => {
    assert.equal(pizzaIndexLiveMeta(null), null);
    assert.equal(pizzaIndexLiveMeta({ available: true, level: '3', label: 'Normal Activity', updatedAt: 0, venues: [] }), null);
    assert.equal(pizzaIndexLiveMeta({ available: true, level: '6', label: 'Elevated Activity', updatedAt: 0, venues: [] }), null);
    assert.equal(pizzaIndexLiveMeta({ available: true, level: 'constructor', label: String(Object.prototype.constructor), updatedAt: 0, venues: [] }), null);
  });
});
