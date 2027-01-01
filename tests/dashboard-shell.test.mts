// The first HTML of www /dashboard carries the World Brief, so it paints with
// the page instead of after the app has fetched it. api/dashboard-shell.ts adds
// it to the built page; middleware.ts sends www /dashboard there.
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import handler from '../api/dashboard-shell.ts';
import middleware from '../middleware.ts';
import { SHELL_BRIEF_MARKER } from '../shared/shell-brief.ts';
import { DASHBOARD_EDGE_CACHE_CONTROL } from './helpers/edge-cache-control.mjs';

const ROOT = new URL('..', import.meta.url);
const INDEX_HTML = readFileSync(new URL('index.html', ROOT), 'utf8');
const SHELL_URL = 'https://www.worldmonitor.app/api/dashboard-shell';
const REDIS_URL = 'https://redis.test';
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
const ENV_KEYS = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'VERCEL_ENV', 'VERCEL_SKEW_PROTECTION_ENABLED', 'VERCEL_DEPLOYMENT_ID'] as const;
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

function insights(overrides: Record<string, unknown> = {}) {
  return {
    worldBrief: '**SITUATION NOW**\nCeasefire holds in the north [1].',
    topStories: [{ primaryTitle: 'Ceasefire holds' }],
    generatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    status: 'ok',
    ...overrides,
  };
}

type Upstreams = { page?: () => Response | Promise<Response>; redis?: (signal?: AbortSignal | null) => Response | Promise<Response> };

function stubUpstreams({ page, redis }: Upstreams = {}) {
  const calls: string[] = [];
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    assert.ok(new Headers(init?.headers).get('user-agent') || url.startsWith(REDIS_URL), `${url} needs a User-Agent`);
    if (url.startsWith(REDIS_URL)) {
      return (redis ?? (() => Response.json({ result: JSON.stringify(insights()) })))(init?.signal);
    }
    return (page ?? (() => new Response(INDEX_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })))();
  });
  return calls;
}

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.UPSTASH_REDIS_REST_URL = REDIS_URL;
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
});
afterEach(() => {
  mock.restoreAll();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const injected = (html: string) => html.match(/<script nonce="wm-static-bootstrap" data-wm-shell-brief>[\s\S]*?<\/script>/g) ?? [];
const rawBriefData = (script: string) => script.slice(script.lastIndexOf('})({') + 3, script.lastIndexOf(')</script>'));
const briefData = (script: string): { text: string; at: number; title: string } => JSON.parse(rawBriefData(script));
const sMaxAge = (response: Response) => Number(response.headers.get('vercel-cdn-cache-control')?.match(/s-maxage=(\d+)/)?.[1]);

describe('GET /api/dashboard-shell', () => {
  it('adds the cleaned World Brief to the built page', async () => {
    const calls = stubUpstreams();
    const response = await handler(new Request(SHELL_URL));
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('x-wm-shell-brief'), 'included');
    const [script, ...others] = injected(html);
    assert.equal(others.length, 0);
    assert.equal(briefData(script!).text, 'Ceasefire holds in the north.');
    assert.equal(briefData(script!).title, 'AI Insights');
    // Nothing else on the page changes.
    assert.equal(html.replace(script!, SHELL_BRIEF_MARKER), INDEX_HTML);
    assert.deepEqual(calls.sort(), [`${REDIS_URL}/get/news%3Ainsights%3Av1`, 'https://www.worldmonitor.app/dashboard.html']);
  });

  it('tells both CDNs a page with a brief is fresh for at most a minute (#13100)', async () => {
    // The seeder rewrites the brief about every ten minutes. A page cached for
    // ten minutes showed one brief in the skeleton and a different one when
    // the panel hydrated. This bounds the advertised freshness, not the age of
    // every served copy: Vercel can still serve one stale copy while it
    // refreshes.
    stubUpstreams();
    const response = await handler(new Request(SHELL_URL));
    assert.equal(response.headers.get('x-wm-shell-brief'), 'included');
    for (const header of ['cdn-cache-control', 'vercel-cdn-cache-control']) {
      const value = response.headers.get(header) ?? '';
      const maxAge = Number(value.match(/s-maxage=(\d+)/)?.[1]);
      assert.ok(maxAge > 0 && maxAge <= 60, `${header}: ${value}`);
      assert.match(value, /stale-while-revalidate=\d+/, `${header} must serve stale while it refreshes`);
    }
  });

  it('sends the edge cache header the live sweep expects from production', async () => {
    stubUpstreams();
    const response = await handler(new Request(SHELL_URL));
    assert.equal(response.headers.get('cdn-cache-control'), DASHBOARD_EDGE_CACHE_CONTROL);
  });

  for (const [variant, title] of [
    ['tech', 'AI Insights'],
    ['finance', 'AI Market Insights'],
    ['commodity', 'AI Commodity Insights'],
    ['energy', 'AI Energy Insights'],
  ] as const) {
    it(`serves the ${variant} page with its panel title`, async () => {
      const calls = stubUpstreams();
      const response = await handler(new Request(`https://${variant}.worldmonitor.app/api/dashboard-shell`));
      const html = await response.text();

      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-wm-shell-brief'), 'included');
      const [script, ...others] = injected(html);
      assert.equal(others.length, 0);
      assert.equal(briefData(script!).text, 'Ceasefire holds in the north.');
      assert.equal(briefData(script!).title, title);
      assert.equal(html.replace(script!, SHELL_BRIEF_MARKER), INDEX_HTML);
      assert.deepEqual(calls.sort(), [
        `${REDIS_URL}/get/news%3Ainsights%3Av1`,
        `https://${variant}.worldmonitor.app/dashboard-${variant}.html`,
      ].sort());
    });
  }

  it('leaves the happy page unchanged without reading Redis', async () => {
    const calls = stubUpstreams();
    const response = await handler(new Request('https://happy.worldmonitor.app/api/dashboard-shell'));

    assert.equal(response.status, 200);
    assert.equal(await response.text(), INDEX_HTML);
    assert.equal(response.headers.get('x-wm-shell-brief'), 'none');
    assert.deepEqual(calls, ['https://happy.worldmonitor.app/dashboard-happy.html']);
  });

  it('keeps brief text that looks like markup or a replacement pattern inside the script', async () => {
    const worldBrief = 'Oil is $& up $1 billion</script><img src=x onerror=alert(1)><!-- now\u2028end.';
    stubUpstreams({ redis: () => Response.json({ result: JSON.stringify(insights({ worldBrief })) }) });
    const html = await (await handler(new Request(SHELL_URL))).text();
    const [script] = injected(html);
    assert.ok(script);
    const raw = rawBriefData(script);
    assert.doesNotMatch(raw, /[<\u2028]/);
    assert.equal(briefData(script).text, 'Oil is $& up $1 billion</script><img src=x onerror=alert(1)><!-- now\u2028end.');
    assert.equal(html.replace(script, () => SHELL_BRIEF_MARKER), INDEX_HTML);
  });

  it('reads the seeder key verbatim on a preview deployment', async () => {
    process.env.VERCEL_ENV = 'preview';
    const calls = stubUpstreams();
    await handler(new Request(SHELL_URL));
    assert.ok(calls.includes(`${REDIS_URL}/get/news%3Ainsights%3Av1`));
  });

  it('asks for the built page of its own deployment', async () => {
    process.env.VERCEL_SKEW_PROTECTION_ENABLED = '1';
    process.env.VERCEL_DEPLOYMENT_ID = 'dpl_abc123';
    const calls = stubUpstreams();
    await handler(new Request(SHELL_URL));
    assert.ok(calls.includes('https://www.worldmonitor.app/dashboard.html?dpl=dpl_abc123'), calls.join('\n'));
  });

  it('passes the visitor\'s access on to a protected preview, and never in production', async () => {
    for (const [env, expected] of [['preview', ['_vercel_jwt=abc', 'bypass']], ['production', [null, null]]] as const) {
      process.env.VERCEL_ENV = env;
      stubUpstreams();
      await handler(new Request(SHELL_URL, { headers: { cookie: '_vercel_jwt=abc', 'x-vercel-protection-bypass': 'bypass' } }));
      const fetchMock = globalThis.fetch as unknown as { mock: { calls: Array<{ arguments: [URL, RequestInit] }> } };
      const page = fetchMock.mock.calls.find((call) => String(call.arguments[0]).includes('/dashboard.html'));
      const sent = new Headers(page!.arguments[1].headers);
      assert.deepEqual([sent.get('cookie'), sent.get('x-vercel-protection-bypass')], expected, env);
      mock.restoreAll();
    }
  });

  for (const [name, redis] of [
    ['Redis fails', () => new Response('no', { status: 500 })],
    ['Redis is unreachable', () => Promise.reject(new TypeError('network'))],
    ['there is no snapshot', () => Response.json({ result: null })],
    ['the snapshot is stale', () => Response.json({ result: JSON.stringify(insights({ generatedAt: new Date(Date.now() - 61 * 60_000).toISOString() })) })],
    ['the brief is empty', () => Response.json({ result: JSON.stringify(insights({ worldBrief: '' })) })],
  ] as const) {
    it(`serves the built page unchanged, cached briefly, when ${name}`, async () => {
      stubUpstreams({ redis });
      const response = await handler(new Request(SHELL_URL));
      assert.equal(response.status, 200);
      assert.equal(await response.text(), INDEX_HTML);
      assert.equal(response.headers.get('x-wm-shell-brief'), 'none');
      assert.ok(sMaxAge(response) <= 60);
    });
  }

  it('does not hold the page back for a slow Redis', async () => {
    // Like fetch, answers only when the caller's deadline aborts it. The timer
    // keeps the process alive, because AbortSignal.timeout does not.
    stubUpstreams({ redis: (signal) => new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('no deadline')), 5_000);
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); });
    }) });
    const started = performance.now();
    const response = await handler(new Request(SHELL_URL));
    const waited = performance.now() - started;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-wm-shell-brief'), 'none');
    assert.ok(waited < 1_500, `waited ${Math.round(waited)} ms`);
  });

  for (const [name, page] of [
    ['errors', () => new Response('bad gateway', { status: 502 })],
    ['is not HTML', () => Response.json({ error: 'nope' })],
    ['is unreachable', () => Promise.reject(new TypeError('network'))],
  ] as const) {
    it(`sends the visitor to the static page, uncached, when the built page ${name}`, async () => {
      stubUpstreams({ page });
      const response = await handler(new Request(SHELL_URL));
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), '/dashboard.html');
      for (const header of ['cache-control', 'cdn-cache-control', 'vercel-cdn-cache-control']) {
        assert.match(response.headers.get(header) ?? '', /no-store/, header);
      }
    });
  }

  it('keeps the map state of a shared link when it falls back to the static page', async () => {
    const search = '?lat=20&lon=10&view=mena&q=%E2%82%AC';
    const rewritten = middleware(new Request(`https://www.worldmonitor.app/dashboard${search}`, { headers: { 'user-agent': BROWSER_UA } })) as Response;
    const forwarded = rewritten.headers.get('x-middleware-request-x-wm-dashboard-search');
    stubUpstreams({ page: () => new Response('missing', { status: 404 }) });
    const response = await handler(new Request(SHELL_URL, { headers: { 'x-wm-dashboard-search': forwarded! } }));
    assert.equal(response.headers.get('location'), `/dashboard.html${search}`);
  });

  it('falls back to the variant static page with the map state', async () => {
    const search = '?lat=20&lon=10';
    const rewritten = middleware(new Request(`https://finance.worldmonitor.app/dashboard${search}`, { headers: { 'user-agent': BROWSER_UA } })) as Response;
    const forwarded = rewritten.headers.get('x-middleware-request-x-wm-dashboard-search');
    stubUpstreams({ page: () => new Response('missing', { status: 404 }) });
    const response = await handler(new Request('https://finance.worldmonitor.app/api/dashboard-shell', { headers: { 'x-wm-dashboard-search': forwarded! } }));
    assert.equal(response.headers.get('location'), `/dashboard-finance.html${search}`);
  });

  it('ignores a forwarded value that is not a query', async () => {
    stubUpstreams({ page: () => new Response('missing', { status: 404 }) });
    const response = await handler(new Request(SHELL_URL, { headers: { 'x-wm-dashboard-search': '.evil.test/' } }));
    assert.equal(response.headers.get('location'), '/dashboard.html');
  });

  it('answers HEAD without a body and refuses other methods', async () => {
    stubUpstreams();
    const head = await handler(new Request(SHELL_URL, { method: 'HEAD' }));
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    const post = await handler(new Request(SHELL_URL, { method: 'POST' }));
    assert.equal(post.status, 405);
  });
});

describe('www /dashboard routing', () => {
  const visit = async (url: string, { method = 'GET', ua = BROWSER_UA } = {}) => middleware(new Request(url, {
    method,
    headers: { 'user-agent': ua, accept: 'text/html', host: new URL(url).host, 'sec-fetch-dest': 'document' },
  }));
  const rewriteOf = (response: Response | undefined) => response?.headers.get('x-middleware-rewrite') ?? null;

  it('drops the query, so every map state shares one cached page', async () => {
    for (const url of [
      'https://www.worldmonitor.app/dashboard',
      'https://www.worldmonitor.app/dashboard?lat=20.1&lon=1.2&zoom=3&layers=conflicts',
    ]) {
      assert.equal(rewriteOf(await visit(url)), SHELL_URL, url);
    }
    assert.equal(rewriteOf(await visit('https://www.worldmonitor.app/dashboard', { method: 'HEAD' })), SHELL_URL);
  });

  it('still records the first touch', async () => {
    const response = await visit('https://www.worldmonitor.app/dashboard?utm_source=x');
    assert.equal(rewriteOf(response), SHELL_URL);
    assert.match(response!.headers.get('set-cookie') ?? '', /^wm-acq=/);
  });

  it('sends the covered variant hosts to the shell and leaves happy on its static page', async () => {
    for (const host of ['tech', 'finance', 'commodity', 'energy']) {
      assert.equal(
        rewriteOf(await visit(`https://${host}.worldmonitor.app/dashboard`)),
        `https://${host}.worldmonitor.app/api/dashboard-shell`,
        host,
      );
    }
    for (const url of [
      'https://happy.worldmonitor.app/dashboard',
      'https://worldmonitor-abc.vercel.app/dashboard',
      'https://www.worldmonitor.app/stocks',
      'https://www.worldmonitor.app/story',
    ]) {
      assert.equal(rewriteOf(await visit(url)), null, url);
    }
    assert.equal(rewriteOf(await visit('https://www.worldmonitor.app/dashboard', { method: 'POST' })), null);
  });

  it('serves the same page on preview deployments, where it can be checked', async () => {
    process.env.VERCEL_ENV = 'preview';
    assert.equal(
      rewriteOf(await visit('https://worldmonitor-abc.vercel.app/dashboard?lat=1')),
      'https://worldmonitor-abc.vercel.app/api/dashboard-shell',
    );
  });
});

describe('the marker the brief replaces', () => {
  it('is in the page source once, after the skeleton and inside #app', () => {
    assert.equal(INDEX_HTML.split(SHELL_BRIEF_MARKER).length, 2);
    const at = INDEX_HTML.indexOf(SHELL_BRIEF_MARKER);
    assert.ok(at > INDEX_HTML.lastIndexOf('class="skeleton-panel"'));
    assert.ok(at < INDEX_HTML.indexOf('id="country-deep-dive-panel"'));
  });

  it('survives the build', (t) => {
    const built = new URL('dist/dashboard.html', ROOT);
    if (!existsSync(built)) {
      assert.notEqual(process.env.WM_EXPECT_BUILT_OUTPUT, '1', 'dist/dashboard.html is missing');
      return t.skip('needs a build');
    }
    assert.equal(readFileSync(built, 'utf8').split(SHELL_BRIEF_MARKER).length, 2);
    for (const variant of ['tech', 'finance', 'commodity', 'happy', 'energy']) {
      const page = new URL(`dist/dashboard-${variant}.html`, ROOT);
      if (!existsSync(page)) continue;
      assert.equal(readFileSync(page, 'utf8').split(SHELL_BRIEF_MARKER).length, 2, variant);
    }
  });
});
