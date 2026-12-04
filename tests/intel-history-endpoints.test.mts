// Tests for the three Pro-gated historical-intelligence RPCs (#5694):
//   POST /api/intelligence/v1/search-intel-history
//   GET /api/intelligence/v1/get-intel-timeline
//   POST /api/intelligence/v1/get-similar-events
//
// Two layers, mirroring the sibling suites:
//   - behavioural handler tests (fetch stubbed) modelled on
//     tests/china-decision-signals-handler.test.mts
//   - structural wiring assertions (proto → handler → registries) modelled on
//     tests/regional-snapshot-weekly-brief.test.mjs
//
// No network: every test stubs globalThis.fetch. Run via `npm run test:data`.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';

// The client resolves every environment variable at call time, so setting them
// here (module body runs after the import graph is evaluated, before any test
// callback) is sufficient.
process.env.CONVEX_SITE_URL = 'https://fake-convex.convex.site';
process.env.CONVEX_SERVER_SHARED_SECRET = 'test-shared-secret';
process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
process.env.UPSTASH_REDIS_REST_URL = 'https://fake-upstash.upstash.io';
process.env.UPSTASH_REDIS_REST_TOKEN = 'test-upstash-token';

import { normalizeForEmbedding } from '../scripts/lib/brief-embedding.mjs';
import {
  EMBED_DIMS,
  EMBED_MODEL,
  OPENROUTER_EMBEDDINGS_URL,
} from '../scripts/lib/brief-dedup-consts.mjs';
import { normalizeQueryText } from '../server/_shared/intel-history-embed';
import { PREMIUM_RPC_PATHS } from '../src/shared/premium-paths.ts';
import { HISTORY_DOMAINS } from '../server/_shared/intel-history-contract';
import { getIntelTimeline } from '../server/worldmonitor/intelligence/v1/get-intel-timeline';
import { getSimilarEvents } from '../server/worldmonitor/intelligence/v1/get-similar-events';
import { searchIntelHistory } from '../server/worldmonitor/intelligence/v1/search-intel-history';
import { validationFailure } from './helpers/validation-failure.mts';
import { isLimiterCommand } from './helpers/upstash-limiter-wire.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');

const ctx = { request: new Request('https://worldmonitor.test/api/intelligence/v1/get-intel-timeline') } as never;

const CONVEX_SEARCH_URL = 'https://fake-convex.convex.site/api/internal-intel-search';
const CONVEX_TIMELINE_URL = 'https://fake-convex.convex.site/api/internal-intel-timeline';

// ── fetch harness ───────────────────────────────────────────────────────────

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

const realFetch = globalThis.fetch;
let calls: RecordedCall[] = [];

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function vector(fill = 0.5): number[] {
  return new Array(EMBED_DIMS).fill(fill);
}

/**
 * Install a fetch stub that routes by URL. Each route is a function so a test
 * can throw (network failure) or return a non-ok Response.
 */
function stubFetch(routes: Record<string, (call: RecordedCall) => Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[k.toLowerCase()] = v;
    }
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === 'string') body = JSON.parse(init.body);
    const call: RecordedCall = { url, method: init?.method ?? 'GET', headers, body };
    calls.push(call);
    const route = routes[url];
    if (!route && url.startsWith('https://fake-upstash.upstash.io/get/')) return jsonResponse({ result: null });
    // Scoped rate limits (the regional miss budget): allow, with tokens to spare.
    if (!route && url === 'https://fake-upstash.upstash.io/pipeline') {
      return jsonResponse((body as unknown as unknown[][] ?? []).map((cmd) => (
        isLimiterCommand(cmd) ? { result: [4, 60_000] } : { result: null })));
    }
    if (!route && url === 'https://fake-upstash.upstash.io/') return jsonResponse({ result: 'OK' });
    if (!route) throw new Error(`unstubbed fetch: ${url}`);
    return route(call);
  }) as typeof globalThis.fetch;
}

function embeddingsOk(): Response {
  return jsonResponse({ data: [{ index: 0, embedding: vector() }] });
}

const convexRecord = {
  id: 'doc-1',
  domain: 'conflict',
  resource: 'acled-events',
  country: 'UA',
  category: 'battle',
  title: 'Shelling near Kharkiv',
  summary: 'Sustained artillery fire reported overnight.',
  sourceUrl: 'https://example.test/a',
  occurredAt: 1_750_000_000_000,
  ingestedAt: 1_750_000_060_000,
  _score: 0.83,
};

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

// ── normalization parity ────────────────────────────────────────────────────

describe('query-time normalization parity', () => {
  // The seed writer embeds normalizeForEmbedding(title + summary); the query
  // side must apply the identical transform or recall silently degrades.
  // normalizeForEmbedding itself lives in a node:crypto-importing module that
  // cannot load on the Vercel Edge runtime, so the edge copy is re-derived —
  // this test is the drift guard for that duplication.
  const fixtures = [
    'Shelling near Kharkiv',
    '  MULTIPLE   spaces\tand\ntabs  ',
    'Oil tanker seized in the Strait of Hormuz - Reuters',
    'Cyber incident at a utility — bbc.com',
    'Port strike in Rotterdam',
    '',
  ];

  for (const fixture of fixtures) {
    it(`matches normalizeForEmbedding for ${JSON.stringify(fixture)}`, () => {
      assert.equal(normalizeQueryText(fixture), normalizeForEmbedding(fixture));
    });
  }
});

// ── SearchIntelHistory ──────────────────────────────────────────────────────

// ── scope normalization ─────────────────────────────────────────────────────

describe('scope normalization', () => {
  // Convex compares scope values with eq against what the seeders wrote, so a
  // lower-case or padded country silently matches nothing — indistinguishable,
  // to the caller, from "we have no history for that country".
  it('upper-cases and trims country before querying', async () => {
    stubFetch({
      [CONVEX_TIMELINE_URL]: () => jsonResponse({ records: [convexRecord], nextCursor: '' }),
    });

    await getIntelTimeline(ctx, { domain: '', country: ' ua ', from: 0, to: 0, limit: 0 });

    const call = calls.find((c) => c.url === CONVEX_TIMELINE_URL);
    assert.equal(call?.body?.country, 'UA');
  });

  it('lower-cases and trims domain before querying', async () => {
    stubFetch({
      [CONVEX_TIMELINE_URL]: () => jsonResponse({ records: [], nextCursor: '' }),
    });

    await getIntelTimeline(ctx, { domain: ' Conflict ', country: '', from: 0, to: 0, limit: 0 });

    const call = calls.find((c) => c.url === CONVEX_TIMELINE_URL);
    assert.equal(call?.body?.domain, 'conflict');
  });

  it('rejects negative bounds before contacting Convex', async () => {
    stubFetch({ [CONVEX_TIMELINE_URL]: () => jsonResponse({ records: [], nextCursor: '' }) });
    await assert.rejects(getIntelTimeline(ctx, {
      domain: 'conflict',
      country: '',
      from: -86_400_000,
      to: 0,
      limit: 0,
    }), validationFailure('from', /must be an integer/i));
    assert.equal(calls.length, 0);
  });

  // Whitespace must not satisfy the "at least one scope" requirement and then
  // match nothing downstream.
  it('rejects a whitespace-only scope as unscoped', async () => {
    stubFetch({});
    await assert.rejects(
      getIntelTimeline(ctx, { domain: '   ', country: '  ', from: 0, to: 0, limit: 0 }),
      validationFailure('domain', /at least one of domain or country/i),
    );
    assert.equal(calls.length, 0, 'no upstream call for an unscoped read');
  });

  it('rejects invalid domains, countries, inverted bounds, and excessive limits', async () => {
    stubFetch({});
    const invalidRequests = [
      ['domain', { domain: 'sports', country: '', from: 0, to: 0, limit: 0 }],
      ['country', { domain: 'conflict', country: 'U1', from: 0, to: 0, limit: 0 }],
      ['from', { domain: 'conflict', country: '', from: 2, to: 1, limit: 0 }],
      ['limit', { domain: 'conflict', country: '', from: 0, to: 0, limit: 201 }],
    ] as const;
    for (const [field, request] of invalidRequests) {
      await assert.rejects(getIntelTimeline(ctx, request), validationFailure(field));
    }
    assert.equal(calls.length, 0);
  });
});

// ── regional scope ──────────────────────────────────────────────────────────

describe('regional timeline', () => {
  const regionReq = (region: string, extra: Record<string, unknown> = {}) =>
    ({ domain: '', country: '', from: 0, to: 0, limit: 0, region, ...extra }) as never;

  it('fans out one scoped read per member country and merges newest-first', async () => {
    stubFetch({
      [CONVEX_TIMELINE_URL]: (call) => {
        const country = String(call.body?.country);
        const at: Record<string, number> = { ZA: 300, NA: 200, BW: 100 };
        return jsonResponse({
          records: at[country] ? [{ ...convexRecord, id: `r-${country}`, country, occurredAt: at[country] }] : [],
          nextCursor: '',
        });
      },
    });

    const res = await getIntelTimeline(ctx, regionReq('southern-africa'));

    const queried = calls.filter((c) => c.url === CONVEX_TIMELINE_URL).map((c) => c.body?.country).sort();
    assert.deepEqual(queried, ['BW', 'LS', 'NA', 'SZ', 'ZA']);
    assert.deepEqual(res.records.map((r) => r.country), ['ZA', 'NA', 'BW']);
    assert.equal(res.upstreamUnavailable, false);
    // One snapshot: per-country success-cache entries (of differing ages) are never read.
    assert.equal(calls.filter((c) => /timeline-page/.test(decodeURIComponent(c.url))).length, 0);
    assert.ok(calls.some((c) => /timeline-region/.test(decodeURIComponent(c.url))), 'regional snapshot key consulted');
    assert.equal(res.nextCursor, '');
  });

  it('degrades to the reachable countries when some reads fail', async () => {
    stubFetch({
      [CONVEX_TIMELINE_URL]: (call) => call.body?.country === 'ZA'
        ? jsonResponse({ records: [{ ...convexRecord, id: 'za', country: 'ZA' }], nextCursor: '' })
        : new Response('boom', { status: 500 }),
    });
    const res = await getIntelTimeline(ctx, regionReq('southern-africa'));
    assert.deepEqual(res.records.map((r) => r.country), ['ZA']);
    assert.equal(res.partial, true);
    assert.equal(res.upstreamUnavailable, true, 'degraded feeds must not be cached');
  });

  it('is not partial when every country answered in full, even if the merge drops rows', async () => {
    stubFetch({
      [CONVEX_TIMELINE_URL]: (call) => {
        if (call.body?.country === 'ZA') return jsonResponse({ records: [{ ...convexRecord, id: 'za', country: 'ZA' }], nextCursor: '' });
        // An out-of-region row the merge filters out is not truncation.
        if (call.body?.country === 'BW') return jsonResponse({ records: [{ ...convexRecord, id: 'ke', country: 'KE' }], nextCursor: '' });
        return jsonResponse({ records: [], nextCursor: '' });
      },
    });
    // Distinct `from` per test: a failed read leaves an isolate-local backoff on its cache key.
    const res = await getIntelTimeline(ctx, regionReq('southern-africa', { from: 11 }));
    assert.deepEqual(res.records.map((r) => r.id), ['za']);
    assert.equal(res.partial, false);
    assert.equal(res.upstreamUnavailable, false);
  });

  it('is partial when the merge cuts eligible records or a country has more pages', async () => {
    stubFetch({
      [CONVEX_TIMELINE_URL]: (call) => {
        const country = String(call.body?.country);
        if (country === 'ZA') return jsonResponse({ records: [{ ...convexRecord, id: 'za', country, occurredAt: 2 }], nextCursor: '' });
        if (country === 'NA') return jsonResponse({ records: [{ ...convexRecord, id: 'na', country, occurredAt: 1 }], nextCursor: '' });
        return jsonResponse({ records: [], nextCursor: '' });
      },
    });
    const cut = await getIntelTimeline(ctx, regionReq('southern-africa', { from: 12, limit: 1 }));
    assert.deepEqual(cut.records.map((r) => r.id), ['za']);
    assert.equal(cut.partial, true, 'eligible record past the limit');

    stubFetch({
      [CONVEX_TIMELINE_URL]: (call) => jsonResponse({ records: [], nextCursor: call.body?.country === 'BW' ? 'more' : '' }),
    });
    const more = await getIntelTimeline(ctx, regionReq('southern-africa', { from: 13 }));
    assert.equal(more.partial, true, 'a member country has more history');
    assert.equal(more.nextCursor, '');
  });

  it('reports an outage, not a partial feed, when every country fails', async () => {
    stubFetch({ [CONVEX_TIMELINE_URL]: () => new Response('boom', { status: 500 }) });
    const res = await getIntelTimeline(ctx, regionReq('southern-africa', { from: 14 }));
    assert.deepEqual(res.records, []);
    assert.equal(res.partial, false);
    assert.equal(res.upstreamUnavailable, true);
  });

  it('refuses a regional cache miss once the caller miss budget is spent, before reading Convex', async () => {
    stubFetch({
      // Upstash rate-limit script reply: no tokens left in this window.
      'https://fake-upstash.upstash.io/pipeline': (call) => jsonResponse(
        (call.body as unknown as unknown[][]).map((cmd) => (isLimiterCommand(cmd) ? { result: [-1, 60_000] } : { result: null })),
      ),
    });
    await assert.rejects(
      getIntelTimeline(ctx, regionReq('southern-africa', { from: 15 })),
      (err: unknown) => err instanceof Error && (err as { statusCode?: number }).statusCode === 429,
    );
    assert.equal(calls.filter((c) => c.url === CONVEX_TIMELINE_URL).length, 0);
  });

  it('stays available when the miss budget cannot be checked (self-hosted Redis 6, no Upstash)', async () => {
    stubFetch({
      'https://fake-upstash.upstash.io/pipeline': () => new Response('down', { status: 500 }),
      [CONVEX_TIMELINE_URL]: () => jsonResponse({ records: [], nextCursor: '' }),
    });
    // Its own caller: the limiter's in-process cache remembers the caller the previous test exhausted.
    const otherCaller = { request: new Request('https://worldmonitor.test/x', { headers: { 'x-real-ip': '198.51.100.7' } }) } as never;
    const res = await getIntelTimeline(otherCaller, regionReq('southern-africa', { from: 17 }));
    assert.equal(res.upstreamUnavailable, false);
    assert.equal(calls.filter((c) => c.url === CONVEX_TIMELINE_URL).length, 5);
  });

  it('serves a cached regional snapshot without charging the budget or reading Convex', async () => {
    const snapshot = {
      records: [{ ...convexRecord, id: 'cached', country: 'ZA', score: 0 }],
      partial: false, upstreamUnavailable: false, nextCursor: '',
    };
    stubFetch({});
    const stubbed = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://fake-upstash.upstash.io/get/intel-history%3Aread%3Av1%3Atimeline-region')
        || url.startsWith('https://fake-upstash.upstash.io/get/intel-history:read:v1:timeline-region')) {
        calls.push({ url, method: 'GET', headers: {}, body: null });
        return jsonResponse({ result: JSON.stringify(snapshot) });
      }
      return stubbed(input, init);
    }) as typeof globalThis.fetch;
    const res = await getIntelTimeline(ctx, regionReq('southern-africa', { from: 16 }));
    assert.deepEqual(res.records.map((r) => r.id), ['cached']);
    assert.ok(calls.some((c) => c.url.includes('timeline-region')), 'read the regional snapshot key');
    assert.equal(calls.filter((c) => c.url.endsWith('/pipeline') || c.url === CONVEX_TIMELINE_URL).length, 0);
  });

  it('rejects unknown, oversized, and conflicting region requests before contacting Convex', async () => {
    stubFetch({});
    await assert.rejects(getIntelTimeline(ctx, regionReq('atlantis')), validationFailure('region', /unknown region/i));
    await assert.rejects(getIntelTimeline(ctx, regionReq('africa')), validationFailure('region', /sub-region such as eastern-africa/i));
    await assert.rejects(getIntelTimeline(ctx, regionReq('latam')), validationFailure('region', /south-america/));
    await assert.rejects(getIntelTimeline(ctx, regionReq('southern-africa', { country: 'ZA' })), validationFailure('region'));
    await assert.rejects(getIntelTimeline(ctx, regionReq('southern-africa', { cursor: 'abc' })), validationFailure('cursor'));
    assert.equal(calls.length, 0);
  });
});

// ── domain allowlist parity (#11245) ────────────────────────────────────────
//
// A collector that writes a domain the read side rejects stores rows no caller
// can filter to, and nothing fails: the append succeeds and the RPC 400s. The
// allowlist is spelled out in four places (contract, three protos, the MCP
// enum), so pin every copy to the set of domains the collectors actually write.

function writtenHistoryDomains(): string[] {
  const scriptsDir = resolve(root, 'scripts');
  const domains = new Set<string>();
  for (const name of readdirSync(scriptsDir)) {
    if (!name.endsWith('.mjs')) continue;
    const source = readFileSync(resolve(scriptsDir, name), 'utf8');
    for (const match of source.matchAll(/makeSeedHistoryAfterPublish\(\{\s*domain:\s*'([a-z-]+)'/g)) {
      domains.add(match[1]);
    }
  }
  return [...domains].sort();
}

describe('intel-history domain allowlist', () => {
  const written = writtenHistoryDomains();

  it('finds the collectors it is meant to guard', () => {
    // A regex that silently matched nothing would make every check below vacuous.
    assert.ok(written.includes('conflict') && written.includes('aviation'), `scanned: ${written.join(', ')}`);
  });

  it('the handler contract accepts exactly the domains collectors write', () => {
    assert.deepEqual([...HISTORY_DOMAINS].sort(), written);
  });

  it('each proto domain pattern matches the contract', () => {
    const expected = `^(${[...HISTORY_DOMAINS].join('|')})?$`;
    for (const file of ['search_intel_history.proto', 'get_intel_timeline.proto', 'get_similar_events.proto']) {
      const proto = readFileSync(resolve(root, 'proto/worldmonitor/intelligence/v1', file), 'utf8');
      const pattern = /string domain = \d+ \[[^\]]*?string\.pattern = "([^"]+)"/s.exec(proto)?.[1];
      assert.equal(pattern?.replace(/\\\\/g, '\\'), expected, file);
    }
  });

  it('the MCP tool enum matches the contract', () => {
    const source = readFileSync(resolve(root, 'api/mcp/registry/rpc-tools.ts'), 'utf8');
    const literal = /const INTEL_HISTORY_DOMAINS = \[([^\]]+)\]/.exec(source)?.[1] ?? '';
    const domains = [...literal.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
    assert.deepEqual(domains, [...HISTORY_DOMAINS]);
  });

  it('a timeline read accepts every written domain', async () => {
    stubFetch({ [CONVEX_TIMELINE_URL]: () => jsonResponse({ records: [], nextCursor: '' }) });
    for (const domain of written) {
      await getIntelTimeline(ctx, { domain, country: '', from: 0, to: 0, limit: 0 });
    }
    assert.deepEqual(
      calls.filter((c) => c.url === CONVEX_TIMELINE_URL).map((c) => c.body?.domain),
      written,
    );
  });
});

// ── embedding dimension parity ──────────────────────────────────────────────

describe('embedding dimension contract', () => {
  // Three independent literals must agree or the store silently breaks: the
  // seeder embeds at EMBED_DIMS, Convex validates against
  // INTEL_HISTORY_EMBED_DIMS, and the vector index is declared with a hardcoded
  // `dimensions:`. A mismatch is not a type error — it surfaces as every insert
  // being rejected at runtime, after deploy.
  it('pins EMBED_DIMS, INTEL_HISTORY_EMBED_DIMS, and the vector index together', () => {
    const convexSrc = readFileSync(resolve(root, 'convex/intelHistory.ts'), 'utf8');
    const convexDims = convexSrc.match(/INTEL_HISTORY_EMBED_DIMS\s*=\s*(\d+)/);
    assert.ok(convexDims, 'INTEL_HISTORY_EMBED_DIMS must be a numeric literal');
    assert.equal(Number(convexDims[1]), EMBED_DIMS);

    const schemaSrc = readFileSync(resolve(root, 'convex/schema.ts'), 'utf8');
    const indexBlock = schemaSrc.match(
      /vectorIndex\("by_embedding",\s*\{[\s\S]*?dimensions:\s*(\d+)/,
    );
    assert.ok(indexBlock, 'the by_embedding vector index must declare dimensions');
    assert.equal(Number(indexBlock[1]), EMBED_DIMS);
  });

  // The per-row stamp (#5742) names the space every stored vector lives in.
  // It must be the seeder's model@dims literally, or a model swap on one side
  // would stamp rows as current while embedding them in another space.
  it('pins INTEL_HISTORY_EMBED_MODEL to the seeder model and dimension', () => {
    const convexSrc = readFileSync(resolve(root, 'convex/intelHistory.ts'), 'utf8');
    const stamp = convexSrc.match(/INTEL_HISTORY_EMBED_MODEL\s*=\s*"([^"]+)"/);
    assert.ok(stamp, 'INTEL_HISTORY_EMBED_MODEL must be a string literal');
    assert.equal(stamp[1], `${EMBED_MODEL}@${EMBED_DIMS}`);
  });
});

// ── query-vector cache ──────────────────────────────────────────────────────

describe('query-vector cache', () => {
  // Every miss spends a paid OpenRouter call on an interactive request, so the
  // hit path has to actually skip the provider — and a cache entry that no
  // longer matches the index contract has to be ignored rather than forwarded
  // to Convex, which would reject it and surface as a false outage.
  const upstashGet = (key: string) =>
    `https://fake-upstash.upstash.io/get/${encodeURIComponent(key)}`;
  // The query text is hashed into the key, never stored verbatim — what an
  // analyst searches for must not be readable from a Redis key listing.
  const sha256Hex = async (text: string) => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  };
  const cacheKeyFor = async (text: string) =>
    `intel-history:embed:v1:openai/text-embedding-3-small:${EMBED_DIMS}:${await sha256Hex(normalizeQueryText(text))}`;

  it('serves a cached vector without calling the embeddings provider', async () => {
    const query = 'artillery strikes near Kharkiv';
    stubFetch({
      [upstashGet(await cacheKeyFor(query))]: () =>
        jsonResponse({ result: JSON.stringify(vector(0.25)) }),
      [CONVEX_SEARCH_URL]: () => jsonResponse({ records: [convexRecord] }),
    });

    const res = await searchIntelHistory(ctx, {
      query,
      domain: '',
      country: '',
      from: 0,
      to: 0,
      limit: 0,
    });

    assert.equal(res.upstreamUnavailable, false);
    assert.equal(
      calls.filter((c) => c.url === OPENROUTER_EMBEDDINGS_URL).length,
      0,
      'a cache hit must not reach the embeddings provider',
    );
    const search = calls.find((c) => c.url === CONVEX_SEARCH_URL);
    assert.deepEqual(search?.body?.embedding, vector(0.25));
  });

  it('writes the provider vector back to the cache on a miss', async () => {
    const query = 'port strike in Rotterdam';
    // setCachedJson issues an atomic `SET key value EX ttl` as a command array
    // POSTed to the Upstash base URL (not a /set/ path), so match on that.
    const writes: unknown[][] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://fake-upstash.upstash.io/get/')) {
        return jsonResponse({ result: null });
      }
      if (url === 'https://fake-upstash.upstash.io/' && init?.method === 'POST') {
        writes.push(JSON.parse(String(init.body)) as unknown[]);
        return jsonResponse({ result: 'OK' });
      }
      if (url === OPENROUTER_EMBEDDINGS_URL) return embeddingsOk();
      if (url === CONVEX_SEARCH_URL) return jsonResponse({ records: [] });
      throw new Error(`unstubbed fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const res = await searchIntelHistory(ctx, {
      query,
      domain: '',
      country: '',
      from: 0,
      to: 0,
      limit: 0,
    });

    assert.equal(res.upstreamUnavailable, false);
    const embedWrites = writes.filter((write) => String(write[1]).startsWith('intel-history:embed:'));
    assert.equal(embedWrites.length, 1, 'a miss must populate the embedding cache');
    const [verb, key, value, ex, ttl] = embedWrites[0] as string[];
    assert.equal(verb, 'SET');
    assert.equal(key, await cacheKeyFor(query), 'key carries hashed query, model, dimension');
    assert.ok(!key.includes('rotterdam'), 'raw query text must never appear in the cache key');
    assert.deepEqual(JSON.parse(value), vector());
    assert.equal(ex, 'EX');
    assert.equal(Number(ttl), 6 * 60 * 60);
  });

  it('re-embeds when the cached entry has the wrong dimension', async () => {
    const query = 'cyber incident at a utility';
    stubFetch({
      [upstashGet(await cacheKeyFor(query))]: () =>
        jsonResponse({ result: JSON.stringify([0.1, 0.2, 0.3]) }),
      [OPENROUTER_EMBEDDINGS_URL]: embeddingsOk,
      [CONVEX_SEARCH_URL]: () => jsonResponse({ records: [] }),
    });

    const res = await searchIntelHistory(ctx, {
      query,
      domain: '',
      country: '',
      from: 0,
      to: 0,
      limit: 0,
    });

    assert.equal(res.upstreamUnavailable, false);
    assert.equal(
      calls.filter((c) => c.url === OPENROUTER_EMBEDDINGS_URL).length,
      1,
      'an unusable cache entry must fall through to the provider',
    );
    const search = calls.find((c) => c.url === CONVEX_SEARCH_URL);
    assert.equal((search?.body?.embedding as number[])?.length, EMBED_DIMS);
  });
});

describe('searchIntelHistory handler', () => {
  it('rejects missing or oversized query text before invoking paid upstreams', async () => {
    stubFetch({});
    await assert.rejects(searchIntelHistory(ctx, {
      query: '', domain: '', country: '', from: 0, to: 0, limit: 0,
    }), validationFailure('query', /must be between/i));
    await assert.rejects(searchIntelHistory(ctx, {
      query: 'x'.repeat(501), domain: '', country: '', from: 0, to: 0, limit: 0,
    }), validationFailure('query', /must be between/i));
    assert.equal(calls.length, 0);
  });
  it('embeds the query and maps Convex records onto the proto shape', async () => {
    stubFetch({
      [OPENROUTER_EMBEDDINGS_URL]: embeddingsOk,
      [CONVEX_SEARCH_URL]: () => jsonResponse({ records: [convexRecord] }),
    });

    const res = await searchIntelHistory(ctx, {
      query: 'artillery strikes near Kharkiv',
      domain: 'conflict',
      country: 'UA',
      from: 0,
      to: 0,
      limit: 0,
    });

    assert.equal(res.upstreamUnavailable, false);
    assert.equal(res.query, 'artillery strikes near Kharkiv');
    assert.equal(res.records.length, 1);
    assert.deepEqual(res.records[0], {
      id: 'doc-1',
      domain: 'conflict',
      resource: 'acled-events',
      country: 'UA',
      category: 'battle',
      title: 'Shelling near Kharkiv',
      summary: 'Sustained artillery fire reported overnight.',
      sourceUrl: 'https://example.test/a',
      occurredAt: 1_750_000_000_000,
      ingestedAt: 1_750_000_060_000,
      score: 0.83,
    });
  });

  it('sends the shared secret and the resolved scope to the Convex search route', async () => {
    stubFetch({
      [OPENROUTER_EMBEDDINGS_URL]: embeddingsOk,
      [CONVEX_SEARCH_URL]: () => jsonResponse({ records: [] }),
    });

    await searchIntelHistory(ctx, {
      query: 'grain corridor disruption',
      domain: 'conflict',
      country: 'UA',
      from: 1_700_000_000_000,
      to: 1_760_000_000_000,
      limit: 5,
    });

    const convexCall = calls.find((c) => c.url === CONVEX_SEARCH_URL);
    assert.ok(convexCall, 'expected a Convex search call');
    assert.equal(convexCall.method, 'POST');
    assert.equal(convexCall.headers['x-convex-shared-secret'], 'test-shared-secret');
    assert.deepEqual(convexCall.body, {
      embedding: vector(),
      domain: 'conflict',
      country: 'UA',
      from: 1_700_000_000_000,
      to: 1_760_000_000_000,
      limit: 5,
    });
  });

  it('defaults limit to 20 and rejects values above 64', async () => {
    stubFetch({
      [OPENROUTER_EMBEDDINGS_URL]: embeddingsOk,
      [CONVEX_SEARCH_URL]: () => jsonResponse({ records: [] }),
    });

    await searchIntelHistory(ctx, { query: 'ab', domain: '', country: '', from: 0, to: 0, limit: 0 });
    assert.equal(calls.find((c) => c.url === CONVEX_SEARCH_URL)?.body?.limit, 20);

    calls = [];
    await assert.rejects(
      searchIntelHistory(ctx, { query: 'ab', domain: '', country: '', from: 0, to: 0, limit: 999 }),
      validationFailure('limit', /must be an integer/i),
    );
  });

  it('omits empty optional scope fields from the Convex body', async () => {
    stubFetch({
      [OPENROUTER_EMBEDDINGS_URL]: embeddingsOk,
      [CONVEX_SEARCH_URL]: () => jsonResponse({ records: [] }),
    });

    await searchIntelHistory(ctx, { query: 'anything', domain: '', country: '', from: 0, to: 0, limit: 3 });

    assert.deepEqual(Object.keys(calls.find((c) => c.url === CONVEX_SEARCH_URL)?.body ?? {}).sort(), [
      'embedding',
      'limit',
    ]);
  });

  it('reports upstreamUnavailable when the embeddings provider fails', async () => {
    stubFetch({
      [OPENROUTER_EMBEDDINGS_URL]: () => jsonResponse({ error: 'nope' }, 502),
      [CONVEX_SEARCH_URL]: () => jsonResponse({ records: [convexRecord] }),
    });

    const res = await searchIntelHistory(ctx, {
      query: 'artillery strikes',
      domain: '',
      country: '',
      from: 0,
      to: 0,
      limit: 0,
    });

    assert.equal(res.upstreamUnavailable, true);
    assert.deepEqual(res.records, []);
    // The Convex read must never run on an embedding failure — a zero vector
    // would return arbitrary "most similar" rows presented as real matches.
    assert.equal(calls.some((c) => c.url === CONVEX_SEARCH_URL), false);
  });

  it('reports upstreamUnavailable when the Convex read is non-ok', async () => {
    stubFetch({
      [OPENROUTER_EMBEDDINGS_URL]: embeddingsOk,
      [CONVEX_SEARCH_URL]: () => jsonResponse({ error: 'UNAUTHORIZED' }, 401),
    });

    const res = await searchIntelHistory(ctx, {
      query: 'artillery strikes',
      domain: '',
      country: '',
      from: 0,
      to: 0,
      limit: 0,
    });

    assert.equal(res.upstreamUnavailable, true);
    assert.deepEqual(res.records, []);
  });

  it('reports upstreamUnavailable when the Convex read throws (timeout/network)', async () => {
    stubFetch({
      [OPENROUTER_EMBEDDINGS_URL]: embeddingsOk,
      [CONVEX_SEARCH_URL]: () => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      },
    });

    const res = await searchIntelHistory(ctx, {
      query: 'artillery strikes',
      domain: '',
      country: '',
      from: 0,
      to: 0,
      limit: 0,
    });

    assert.equal(res.upstreamUnavailable, true);
    assert.deepEqual(res.records, []);
  });

  it('rejects a wrong-dimension embedding rather than sending it to Convex', async () => {
    stubFetch({
      [OPENROUTER_EMBEDDINGS_URL]: () => jsonResponse({ data: [{ index: 0, embedding: [1, 2, 3] }] }),
      [CONVEX_SEARCH_URL]: () => jsonResponse({ records: [convexRecord] }),
    });

    const res = await searchIntelHistory(ctx, {
      query: 'artillery strikes',
      domain: '',
      country: '',
      from: 0,
      to: 0,
      limit: 0,
    });

    assert.equal(res.upstreamUnavailable, true);
    assert.equal(calls.some((c) => c.url === CONVEX_SEARCH_URL), false);
  });
});

// ── GetIntelTimeline ────────────────────────────────────────────────────────

describe('getIntelTimeline handler', () => {
  it('forwards continuation cursors and returns the next page cursor', async () => {
    stubFetch({
      [CONVEX_TIMELINE_URL]: () => jsonResponse({ records: [convexRecord], partial: true, nextCursor: 'next-page' }),
    });
    const res = await getIntelTimeline(ctx, {
      domain: 'conflict', country: '', from: 0, to: 0, limit: 2, cursor: 'previous-page',
    });
    assert.equal(calls.find((call) => call.url === CONVEX_TIMELINE_URL)?.body?.cursor, 'previous-page');
    assert.equal(res.nextCursor, 'next-page');
    assert.equal(res.partial, true);
  });

  it('rejects oversized cursors before any upstream call', async () => {
    stubFetch({});
    await assert.rejects(getIntelTimeline(ctx, {
      domain: 'conflict', country: '', from: 0, to: 0, limit: 0, cursor: 'x'.repeat(4097),
    }), validationFailure('cursor', /4096/));
    assert.equal(calls.length, 0);
  });

  it('reports an invalid store cursor as a request error', async () => {
    stubFetch({ [CONVEX_TIMELINE_URL]: () => jsonResponse({ error: 'INVALID_CURSOR' }, 400) });
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(getIntelTimeline(ctx, {
        domain: 'conflict', country: '', from: 0, to: 0, limit: 0, cursor: 'invalid',
      }), validationFailure('cursor', /invalid/i));
    }
  });

  it('rejects a malformed cursor and still paginates a valid one', async () => {
    stubFetch({
      [CONVEX_TIMELINE_URL]: (call) => {
        if (call.body?.cursor === 'not-a-cursor') return jsonResponse({ error: 'INVALID_CURSOR' }, 400);
        if (call.body?.cursor === 'page-2') {
          return jsonResponse({ records: [{ ...convexRecord, title: 'older' }], partial: false, nextCursor: '' });
        }
        return jsonResponse({ records: [convexRecord], partial: true, nextCursor: 'page-2' });
      },
    });

    await assert.rejects(getIntelTimeline(ctx, {
      domain: 'conflict', country: 'UA', from: 0, to: 0, limit: 1, cursor: 'not-a-cursor',
    }), validationFailure('cursor', /invalid/i));

    const first = await getIntelTimeline(ctx, {
      domain: 'conflict', country: 'UA', from: 0, to: 0, limit: 1, cursor: '',
    });
    assert.equal(first.upstreamUnavailable, false);
    assert.equal(first.partial, true);
    assert.equal(first.nextCursor, 'page-2');
    assert.deepEqual(first.records.map((record) => record.title), ['Shelling near Kharkiv']);

    const second = await getIntelTimeline(ctx, {
      domain: 'conflict', country: 'UA', from: 0, to: 0, limit: 1, cursor: first.nextCursor,
    });
    assert.equal(second.upstreamUnavailable, false);
    assert.equal(second.partial, false);
    assert.equal(second.nextCursor, '');
    assert.deepEqual(second.records.map((record) => record.title), ['older']);
  });

  it('keeps continuation pages in separate opaque cache keys', async () => {
    stubFetch({ [CONVEX_TIMELINE_URL]: () => jsonResponse({ records: [], partial: false, nextCursor: '' }) });
    const scope = { domain: 'conflict', country: 'UA', from: 0, to: 0, limit: 2 };
    await getIntelTimeline(ctx, scope);
    await getIntelTimeline(ctx, { ...scope, cursor: 'opaque-next' });
    const cacheKeys = calls.filter((call) => call.url.startsWith('https://fake-upstash.upstash.io/get/')).map((call) => call.url);
    assert.equal(cacheKeys.length, 2);
    assert.notEqual(cacheKeys[0], cacheKeys[1]);
    assert.ok(cacheKeys.every((key) => !key.includes('opaque-next')));
  });

  it('preserves continuation after an empty bounded page', async () => {
    stubFetch({ [CONVEX_TIMELINE_URL]: () => jsonResponse({ records: [], partial: true, nextCursor: 'older-events' }) });
    const res = await getIntelTimeline(ctx, { domain: 'conflict', country: 'UA', from: 0, to: 0, limit: 1 });
    assert.equal(res.upstreamUnavailable, false);
    assert.deepEqual(res.records, []);
    assert.equal(res.nextCursor, 'older-events');
  });

  it('fails closed when an older store omits continuation metadata', async () => {
    stubFetch({ [CONVEX_TIMELINE_URL]: () => jsonResponse({ records: [convexRecord], partial: false }) });
    const res = await getIntelTimeline(ctx, { domain: 'conflict', country: '', from: 0, to: 0, limit: 2 });
    assert.deepEqual(res, { records: [], partial: false, upstreamUnavailable: true, nextCursor: '' });
  });

  it('reads Convex chronologically without paying for an embedding', async () => {
    const { _score, ...timelineRecord } = convexRecord;
    stubFetch({
      [CONVEX_TIMELINE_URL]: () => jsonResponse({ records: [timelineRecord], nextCursor: '' }),
    });

    const res = await getIntelTimeline(ctx, {
      domain: 'conflict',
      country: '',
      from: 0,
      to: 0,
      limit: 0,
    });

    assert.equal(res.upstreamUnavailable, false);
    assert.equal(res.records.length, 1);
    // No similarity applies to a chronological read.
    assert.equal(res.records[0]?.score, 0);
    const convexCall = calls.find((call) => call.url === CONVEX_TIMELINE_URL);
    assert.equal(convexCall?.headers['x-convex-shared-secret'], 'test-shared-secret');
    assert.deepEqual(convexCall?.body, { domain: 'conflict', limit: 50 });
  });

  it('rejects an unscoped read with a field-level validation error before any upstream call', async () => {
    stubFetch({});

    await assert.rejects(
      () => getIntelTimeline(ctx, { domain: '', country: '', from: 0, to: 0, limit: 0 }),
      validationFailure('domain', /domain or country/i),
    );
    assert.equal(calls.length, 0);
  });

  it('accepts a country-only scope', async () => {
    stubFetch({ [CONVEX_TIMELINE_URL]: () => jsonResponse({ records: [], nextCursor: '' }) });

    await getIntelTimeline(ctx, { domain: '', country: 'UA', from: 0, to: 0, limit: 0 });
    assert.deepEqual(calls.find((call) => call.url === CONVEX_TIMELINE_URL)?.body, { country: 'UA', limit: 50 });
  });

  it('defaults limit to 50 and rejects values above 200', async () => {
    stubFetch({ [CONVEX_TIMELINE_URL]: () => jsonResponse({ records: [], nextCursor: '' }) });

    await getIntelTimeline(ctx, { domain: 'energy', country: '', from: 0, to: 0, limit: 0 });
    assert.equal(calls.find((call) => call.url === CONVEX_TIMELINE_URL)?.body?.limit, 50);

    calls = [];
    await assert.rejects(
      getIntelTimeline(ctx, { domain: 'energy', country: '', from: 0, to: 0, limit: 5_000 }),
      validationFailure('limit', /must be an integer/i),
    );
  });

  it('reports upstreamUnavailable when the Convex read is non-ok', async () => {
    stubFetch({ [CONVEX_TIMELINE_URL]: () => jsonResponse({ error: 'MISSING_SCOPE' }, 400) });

    const res = await getIntelTimeline(ctx, {
      domain: 'energy',
      country: '',
      from: 0,
      to: 0,
      limit: 0,
    });
    assert.equal(res.upstreamUnavailable, true);
    assert.deepEqual(res.records, []);
  });
});

// ── GetSimilarEvents ────────────────────────────────────────────────────────

describe('getSimilarEvents handler', () => {
  it('rejects missing or oversized situation text before invoking paid upstreams', async () => {
    stubFetch({});
    await assert.rejects(getSimilarEvents(ctx, {
      situation: 'short', domain: '', country: '', limit: 0,
    }), validationFailure('situation', /must be between/i));
    await assert.rejects(getSimilarEvents(ctx, {
      situation: 'x'.repeat(1001), domain: '', country: '', limit: 0,
    }), validationFailure('situation', /must be between/i));
    assert.equal(calls.length, 0);
  });
  it('embeds the situation text and echoes it back with the matches', async () => {
    stubFetch({
      [OPENROUTER_EMBEDDINGS_URL]: embeddingsOk,
      [CONVEX_SEARCH_URL]: () => jsonResponse({ records: [convexRecord] }),
    });

    const situation = 'A naval blockade closes a major grain export corridor for several weeks.';
    const res = await getSimilarEvents(ctx, { situation, domain: '', country: '', limit: 0 });

    assert.equal(res.situation, situation);
    assert.equal(res.upstreamUnavailable, false);
    assert.equal(res.records.length, 1);
    assert.equal(res.records[0]?.score, 0.83);
    // Default limit is 10 — half of search's default, since precedent lookups
    // are read by a human or an LLM rather than scrolled.
    assert.equal(calls.find((c) => c.url === CONVEX_SEARCH_URL)?.body?.limit, 10);
    assert.equal(calls.find((c) => c.url === CONVEX_SEARCH_URL)?.body?.minScore, 0.55);
  });

  it('rejects limits above 32', async () => {
    stubFetch({
      [OPENROUTER_EMBEDDINGS_URL]: embeddingsOk,
      [CONVEX_SEARCH_URL]: () => jsonResponse({ records: [] }),
    });

    await assert.rejects(getSimilarEvents(ctx, {
      situation: 'A naval blockade closes a grain export corridor.',
      domain: '',
      country: '',
      limit: 512,
    }), validationFailure('limit', /must be an integer/i));
  });

  it('reports upstreamUnavailable when the embeddings provider fails', async () => {
    stubFetch({
      [OPENROUTER_EMBEDDINGS_URL]: () => {
        throw new TypeError('fetch failed');
      },
      [CONVEX_SEARCH_URL]: () => jsonResponse({ records: [convexRecord] }),
    });

    const res = await getSimilarEvents(ctx, {
      situation: 'A naval blockade closes a grain export corridor.',
      domain: '',
      country: '',
      limit: 0,
    });
    assert.equal(res.upstreamUnavailable, true);
    assert.deepEqual(res.records, []);
  });
});

// ── Structural wiring ───────────────────────────────────────────────────────

const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf-8');

const serviceProtoSrc = read('proto/worldmonitor/intelligence/v1/service.proto');
const recordProtoSrc = read('proto/worldmonitor/intelligence/v1/intel_history_record.proto');
const searchProtoSrc = read('proto/worldmonitor/intelligence/v1/search_intel_history.proto');
const timelineProtoSrc = read('proto/worldmonitor/intelligence/v1/get_intel_timeline.proto');
const similarProtoSrc = read('proto/worldmonitor/intelligence/v1/get_similar_events.proto');
const handlerIndexSrc = read('server/worldmonitor/intelligence/v1/handler.ts');
const premiumPathsSrc = read('src/shared/premium-paths.ts');
const entitlementSrc = read('server/_shared/entitlement-check.ts');
const gatewaySrc = read('server/gateway.ts');
const rateLimitSrc = read('server/_shared/rate-limit.ts');
const openApiJson = JSON.parse(read('docs/api/IntelligenceService.openapi.json')) as {
  paths: Record<string, Record<string, unknown>>;
};

const RPCS = [
  {
    rpc: 'SearchIntelHistory',
    file: 'search_intel_history',
    path: '/api/intelligence/v1/search-intel-history',
  },
  {
    rpc: 'GetIntelTimeline',
    file: 'get_intel_timeline',
    path: '/api/intelligence/v1/get-intel-timeline',
  },
  {
    rpc: 'GetSimilarEvents',
    file: 'get_similar_events',
    path: '/api/intelligence/v1/get-similar-events',
  },
] as const;

describe('proto definitions', () => {
  it('defines the shared IntelHistoryRecord once', () => {
    assert.match(recordProtoSrc, /message IntelHistoryRecord/);
    assert.match(recordProtoSrc, /int64 occurred_at = 9 \[\(sebuf\.http\.int64_encoding\) = INT64_ENCODING_NUMBER\]/);
    assert.match(recordProtoSrc, /int64 ingested_at = 10 \[\(sebuf\.http\.int64_encoding\) = INT64_ENCODING_NUMBER\]/);
    assert.match(recordProtoSrc, /double score = 11/);
    // Defined once, reused by all three request files (satellite.proto pattern).
    assert.equal(/message IntelHistoryRecord/.test(searchProtoSrc), false);
    for (const src of [searchProtoSrc, timelineProtoSrc, similarProtoSrc]) {
      assert.match(src, /import "worldmonitor\/intelligence\/v1\/intel_history_record\.proto"/);
    }
  });

  for (const { rpc, file } of RPCS) {
  it(`declares ${rpc} in service.proto`, () => {
      assert.match(
        serviceProtoSrc,
        new RegExp(`rpc ${rpc}\\(${rpc}Request\\) returns \\(${rpc}Response\\)`),
      );
      assert.match(serviceProtoSrc, new RegExp(`import "worldmonitor/intelligence/v1/${file}\\.proto"`));
    });
  }

  it('signals upstream failure with a declared proto field, not an out-of-band cast', () => {
    for (const src of [searchProtoSrc, timelineProtoSrc, similarProtoSrc]) {
      assert.match(src, /bool upstream_unavailable = \d+/);
    }
  });

  it('constrains the free-text inputs', () => {
    assert.match(searchProtoSrc, /\(buf\.validate\.field\)\.string\.min_len = 2/);
    assert.match(searchProtoSrc, /\(buf\.validate\.field\)\.string\.max_len = 500/);
    assert.match(similarProtoSrc, /\(buf\.validate\.field\)\.string\.min_len = 10/);
    assert.match(similarProtoSrc, /\(buf\.validate\.field\)\.string\.max_len = 1000/);
  });

  it('caps limit at the ceilings convex/intelHistory.ts enforces', () => {
    assert.match(searchProtoSrc, /\(buf\.validate\.field\)\.int32\.lte = 64/);
    assert.match(timelineProtoSrc, /\(buf\.validate\.field\)\.int32\.lte = 200/);
    assert.match(similarProtoSrc, /\(buf\.validate\.field\)\.int32\.lte = 32/);
  });
});

describe('handler registration', () => {
  it('registers all three handlers in handler.ts', () => {
    for (const name of ['searchIntelHistory', 'getIntelTimeline', 'getSimilarEvents']) {
      assert.match(handlerIndexSrc, new RegExp(`import \\{ ${name} \\} from`));
      assert.match(handlerIndexSrc, new RegExp(`\\s+${name},`));
    }
  });
});

describe('gateway wiring', () => {
  for (const { path } of RPCS) {
    it(`gates ${path} behind Pro in both registries`, () => {
      // Membership in the real Set is what gates the route; a grep of the
      // module text also matches a path sitting in a comment.
      assert.ok(PREMIUM_RPC_PATHS.has(path), `${path} missing from PREMIUM_RPC_PATHS`);
      assert.match(entitlementSrc, new RegExp(`'${path}': 1`));
    });
  }

  it('assigns the GET timeline route a slow gateway cache tier', () => {
    assert.match(
      gatewaySrc,
      /'\/api\/intelligence\/v1\/get-intel-timeline':\s*'slow'/,
    );
  });

  it('does not register POST semantic reads in the GET-only gateway cache tier map', () => {
    for (const path of [
      '/api/intelligence/v1/search-intel-history',
      '/api/intelligence/v1/get-similar-events',
    ]) {
      assert.doesNotMatch(gatewaySrc, new RegExp(`'${path}':\\s*'slow'`));
    }
  });

  it('fails closed on the two embedding-backed routes', () => {
    for (const path of [
      '/api/intelligence/v1/search-intel-history',
      '/api/intelligence/v1/get-similar-events',
    ]) {
      const policyIdx = rateLimitSrc.indexOf('export const ENDPOINT_RATE_POLICIES');
      const failClosedIdx = rateLimitSrc.indexOf('export const FAIL_CLOSED_ENDPOINT_RATE_POLICY_REQUIRED');
      assert.ok(rateLimitSrc.slice(policyIdx, failClosedIdx).includes(`'${path}'`), `${path} needs an endpoint policy`);
      assert.ok(rateLimitSrc.slice(failClosedIdx).includes(`'${path}'`), `${path} needs a fail-closed requirement`);
    }
  });
});

describe('generated OpenAPI', () => {
  for (const { path } of RPCS) {
  it(`publishes the expected method for ${path}`, () => {
      assert.ok(openApiJson.paths[path], `${path} missing from IntelligenceService.openapi.json`);
      const method = path.includes('search-intel-history') || path.includes('get-similar-events') ? 'post' : 'get';
      assert.ok(openApiJson.paths[path]?.[method], `${path} must be a ${method.toUpperCase()} operation`);
    });
  }
});

// captureSilentError is a no-op under NODE_TEST_CONTEXT, so pin the timeout
// warning gate in source the same way api/miit-news.test.mjs does. Envelope
// delivery for this gate is covered by tests/intel-history-sentry.test.mjs.
describe('Sentry TimeoutError warning gate', () => {
  it('downgrades AbortSignal.timeout captures on the Convex read path', () => {
    const src = readFileSync(resolve(root, 'server/_shared/intel-history-client.ts'), 'utf8');
    assert.match(src, /errName === 'AbortError' \|\| errName === 'TimeoutError'/);
    assert.match(src, /isTransientTimeout \? \{ level: 'warning' \} : \{\}/);
    assert.match(src, /stage: 'convex-read'/);
  });

  it('downgrades AbortSignal.timeout captures on the embeddings path', () => {
    const src = readFileSync(resolve(root, 'server/_shared/intel-history-embed.ts'), 'utf8');
    assert.match(src, /errName === 'AbortError' \|\| errName === 'TimeoutError'/);
    assert.match(src, /isTransientTimeout \? \{ level: 'warning' \} : \{\}/);
    assert.match(src, /stage: 'embed'/);
  });
});
