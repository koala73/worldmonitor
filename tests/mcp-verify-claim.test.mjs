// verify_claim (#9092): the real edge handler, with only the digest fetch mocked.
// The verdict must come from assessCorroboration; nothing says true or false.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { HMAC_SECRET, callBody, makeProDeps, proReq } from './helpers/mcp-pro-deps.mjs';
import Ajv2020 from 'ajv/dist/2020.js';
import { outletProfileFields } from '../server/_shared/outlet-profile.ts';
import { __testing__ as claimPool } from '../server/worldmonitor/news/v1/search-claim-headlines.ts';
import { rssFeedCacheKey } from '../server/worldmonitor/news/v1/_rss-cache.ts';
import { runVerifyClaimPhysical, validateVerifyClaimPhysicalInput } from '../server/worldmonitor/news/v1/verify-claim-physical.ts';

// Parsed RSS caches by feed URL, as the digest writes them. Empty: the pool is unavailable.
let feedCaches;
const BBC_WORLD = 'https://feeds.bbci.co.uk/news/world/rss.xml';
const GUARDIAN_WORLD = 'https://www.theguardian.com/world/rss';
const AL_JAZEERA = 'https://www.aljazeera.com/xml/rss/all.xml';

function upstash(url, init) {
  if (feedCaches.size === 0 || new URL(url).pathname !== '/pipeline') return Response.json([{ result: null }]);
  const batch = JSON.parse(String(init?.body));
  const lookup = (key) => {
    const feedUrl = [...feedCaches.keys()].find((u) => String(key).endsWith(rssFeedCacheKey('full', u)));
    return feedUrl ? JSON.stringify(feedCaches.get(feedUrl)) : null;
  };
  return Response.json(batch.map(([command, ...keys]) => {
    if (command === 'SMEMBERS') return { result: [] };
    if (command === 'MGET') return { result: keys.map(lookup) };
    return { result: lookup(keys[0]) };
  }));
}

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

const T0 = Date.parse('2026-10-09T18:00:00Z');
const unavailableDigest = {
  generatedAt: '2026-10-09T21:00:00.000Z',
  feedStatuses: {},
  categories: {},
  coverage: { state: 'unavailable', itemsServed: 0, publisherCount: 0 },
};
let digest;
let factChecks;
// The Google Fact Check Tools API answer for the claim (fields as documented).
const GOOGLE_ANSWER = {
  claims: [{
    text: 'Trump struck a diesel deal with Putin',
    claimReview: [{
      publisher: { name: 'PolitiFact', site: 'politifact.com' },
      url: 'https://www.politifact.com/factchecks/2026/oct/03/x/',
      title: 'No', reviewDate: '2026-10-03T00:00:00Z', textualRating: 'False', languageCode: 'en',
    }],
  }],
};
const FACT_CHECK = {
  publisher: 'PolitiFact', site: 'politifact.com', rating: 'False', reviewedAt: '2026-10-03T00:00:00.000Z',
  url: 'https://www.politifact.com/factchecks/2026/oct/03/x/', title: 'No', claimReviewed: 'Trump struck a diesel deal with Putin',
};
const liveDigest = {
  generatedAt: '2026-10-09T21:00:00.000Z',
  feedStatuses: { Reuters: 'ok' },
  categories: {
    world: {
      items: [
        { source: 'Reuters', title: 'Trump strikes diesel deal with Putin', link: 'https://n/1', publishedAt: T0, isAlert: false },
        { source: 'BBC World', title: 'Trump says Russia will supply diesel in deal with Putin', link: 'https://n/2', publishedAt: T0 + 3_600_000, isAlert: false },
        { source: 'Reuters World', title: 'Panama earthquake: 12 dead, toll expected to rise', link: 'https://n/3', publishedAt: T0, isAlert: false },
        { source: 'Reuters', title: 'Panama earthquake: 12 dead, toll expected to rise', link: 'https://n/4', publishedAt: T0, isAlert: false },
      ],
    },
  },
};

describe('verify_claim MCP tool', () => {
  let mcpHandler;
  let requests;

  beforeEach(async () => {
    process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
    process.env.MCP_TELEMETRY = 'false';
    process.env.UPSTASH_REDIS_REST_URL = 'https://fake-upstash.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'fake-token';
    requests = [];
    digest = liveDigest;
    feedCaches = new Map();
    claimPool.resetPool();
    process.env.GOOGLE_FACT_CHECK_API_KEY = 'test-key';
    factChecks = () => Response.json(GOOGLE_ANSWER);
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      requests.push(url);
      if (new URL(url).hostname === 'fake-upstash.test') return upstash(url, init);
      if (url.includes('/api/news/v1/list-feed-digest')) return Response.json(digest);
      if (url.includes('/api/news/v1/verify-claim-physical')) {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const check = validateVerifyClaimPhysicalInput(body);
        if (!check.valid) {
          return Response.json({ violations: check.violations }, { status: 400 });
        }
        const res = await runVerifyClaimPhysical(check.valid, {
          request: new Request(url, { method: 'POST' }),
          spacetimeDeps: { allowLiveGeocode: false },
        });
        return Response.json(res);
      }
      if (new URL(url).hostname === 'factchecktools.googleapis.com') return factChecks();
      throw new Error(`unexpected fetch: ${url}`);
    };
    const mod = await import(`../api/mcp.ts?verify=${Date.now()}-${Math.random()}`);
    mcpHandler = mod.mcpHandler;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.keys(process.env).forEach((key) => { if (!(key in originalEnv)) delete process.env[key]; });
    Object.assign(process.env, originalEnv);
  });

  async function callTool(args) {
    const { deps } = makeProDeps();
    const response = await mcpHandler(proReq('POST', callBody('verify_claim', args)), deps);
    const body = await response.json();
    return body.result?.content?.[0]?.text ? JSON.parse(body.result.content[0].text) : body;
  }

  // What a strict MCP client does with structuredContent (#10359).
  async function assertAdvertisedShape(claims) {
    const listed = await mcpHandler(new Request('https://worldmonitor.app/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }));
    const publicTool = (await listed.json()).result.tools.find((t) => t.name === 'verify_claim');
    const validateAdvertised = new Ajv2020({
      allErrors: true, allowUnionTypes: true, strict: true, strictRequired: false, validateFormats: false,
    }).compile(publicTool.outputSchema);
    for (const claim of claims) {
      const { deps } = makeProDeps();
      const response = await mcpHandler(proReq('POST', callBody('verify_claim', { claim })), deps);
      const { structuredContent } = (await response.json()).result;
      assert.ok(
        validateAdvertised(structuredContent),
        `${claim}: ${(validateAdvertised.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ')}`,
      );
      for (const headline of structuredContent.headlines) {
        const profile = outletProfileFields(headline.source);
        assert.deepEqual(
          { homeCountry: headline.homeCountry, audience: headline.audience, language: headline.language, ownershipClass: headline.ownershipClass },
          profile,
          `${claim}: ${headline.source} carries its outlet profile`,
        );
        if (profile.homeCountry) assert.ok(headline.summary.endsWith(`Home ${profile.homeCountry}; ${profile.audience} audience; language ${profile.language}; ownership ${profile.ownershipClass}.`));
      }
      if (structuredContent.found) assert.ok(structuredContent.headlines.some((h) => h.homeCountry), `${claim}: at least one headline has a recorded profile`);
    }
  }

  it('is listed with a required, capped claim', async () => {
    const listed = await mcpHandler(new Request('https://worldmonitor.app/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }));
    const tool = (await listed.json()).result.tools.find((t) => t.name === 'verify_claim');
    assert.ok(tool, 'verify_claim must be listed');
    assert.deepEqual(tool.inputSchema.required, ['claim']);
    assert.equal(tool.inputSchema.properties.claim.maxLength, 300);
    assert.equal(tool.annotations.readOnlyHint, true);
  });

  it('two independent publishers: corroborated, with roster, sightings and caveat', async () => {
    const result = await callTool({ claim: 'Trump strikes diesel deal with Putin' });
    assert.equal(result.found, true);
    assert.equal(result.state, 'corroborated');
    assert.deepEqual(result.corroboration, { state: 'corroborated', publishers: 2 });
    assert.deepEqual(result.publishers.map((p) => p.name).sort(), ['BBC', 'Reuters'].sort());
    assert.ok(result.headlines.length >= 2);
    assert.ok(result.headlines.every((h) => typeof h.tier === 'number' || h.tier === null));
    assert.equal(result.firstSeen, new Date(T0).toISOString());
    assert.match(result.caveat, /Coverage, not accuracy/);
    assert.equal(result.claim, 'Trump strikes diesel deal with Putin', 'the claim is echoed as given, not lowercased');
    assert.equal(result.generatedAt, digest.generatedAt);
    assert.ok(requests.some((url) => url.includes('variant=full')));
  });

  it('one publisher on two feeds is single-publisher, and an unstated figure is listed', async () => {
    const result = await callTool({ claim: 'Panama earthquake kills 200' });
    assert.equal(result.found, true);
    assert.equal(result.state, 'single-publisher');
    assert.deepEqual(result.corroboration, { state: 'single-publisher', publishers: 1 });
    assert.deepEqual(result.figures, { claimed: ['200'], grounded: [], ungrounded: ['200'] });
  });

  it('a claim nobody carries is not found, never false', async () => {
    const result = await callTool({ claim: 'Mars colony declares independence from Earth' });
    assert.equal(result.found, false);
    assert.equal(result.state, 'not-found');
    assert.deepEqual(result.corroboration, { state: 'unknown', publishers: null });
    assert.deepEqual(result.headlines, []);
    assert.equal(result.matchedClusters, 0);
    assert.doesNotMatch(JSON.stringify(result), /\bfalse claim\b|\bfake\b|\bdebunked\b/i);
  });

  it('an unavailable digest is unknown, not not-found: nothing was searched', async () => {
    digest = unavailableDigest;
    const result = await callTool({ claim: 'Trump strikes diesel deal with Putin' });
    assert.equal(result.found, false);
    assert.equal(result.state, 'unknown');
    assert.equal(result.digestCoverage?.state, 'unavailable');
  });

  describe('full searches every fresh headline in the feed caches', () => {
    const hourAgo = () => Date.now() - 3_600_000;
    beforeEach(() => {
      // Each feed's first five entries are `items`; later ones are `countryItems`,
      // which the served digest never carries.
      feedCaches.set(BBC_WORLD, {
        items: [{ source: 'BBC World', title: 'Storm hits Manila', link: 'https://www.bbc.co.uk/news/1', publishedAt: hourAgo() }],
        countryItems: [{ source: 'BBC World', title: 'Trump strikes diesel deal with Putin', link: 'https://www.bbc.co.uk/news/2', publishedAt: hourAgo() }],
      });
      feedCaches.set(GUARDIAN_WORLD, {
        items: [],
        countryItems: [{ source: 'Guardian World', title: 'Trump and Putin strike diesel deal', link: 'https://www.theguardian.com/world/3', publishedAt: hourAgo() }],
      });
      feedCaches.set(AL_JAZEERA, {
        items: [{ source: 'Al Jazeera', title: 'Floods close schools across Kerala', link: 'https://www.aljazeera.com/4', publishedAt: hourAgo() }],
      });
    });

    it('finds headlines past the digest cap, in-process, without reading the digest', async () => {
      const result = await callTool({ claim: 'Trump strikes diesel deal with Putin' });
      assert.equal(result.state, 'corroborated');
      assert.deepEqual(result.publishers.map((p) => p.name).sort(), ['BBC', 'The Guardian'].sort());
      assert.equal(result.variant, 'full');
      assert.ok(Number.isFinite(Date.parse(result.generatedAt)));
      assert.equal(requests.filter((url) => url.includes('/api/news/v1/')).length, 0, 'no gateway request: no digest read, no second billed unit');
    });

    it('found and not-found results from the pool validate against the advertised outputSchema', async () => {
      await assertAdvertisedShape(['Trump strikes diesel deal with Putin', 'Mars colony declares independence from Earth']);
      assert.equal(requests.filter((url) => url.includes('list-feed-digest')).length, 0, 'the pool answered, not the digest');
    });

    it('a searched pool with no match is not-found, not unknown', async () => {
      const result = await callTool({ claim: 'Mars colony declares independence from Earth' });
      assert.equal(result.found, false);
      assert.equal(result.state, 'not-found');
      assert.equal(requests.filter((url) => url.includes('list-feed-digest')).length, 0);
    });

    it('the tech variant still searches its own digest', async () => {
      await callTool({ claim: 'Trump strikes diesel deal with Putin', variant: 'tech' });
      assert.ok(requests.some((url) => url.includes('list-feed-digest?variant=tech')));
    });
  });

  it('rejects an empty claim without fetching', async () => {
    const result = await callTool({ claim: '   ' });
    assert.equal(result.error, 'claim is required');
    assert.equal(requests.filter((url) => url.includes('list-feed-digest')).length, 0);
  });

  it('cites published fact-checks beside the coverage result, which they never change (#9094)', async () => {
    const result = await callTool({ claim: 'Trump strikes diesel deal with Putin' });
    assert.equal(result.state, 'corroborated', 'a rating never changes the coverage state');
    assert.equal(result.factChecks.state, 'ok');
    assert.equal(result.factChecks.label, 'A published fact-check of a similar claim');
    assert.match(result.factChecks.caveat, /WorldMonitor does not rate claims/);
    assert.deepEqual(result.factChecks.items, [FACT_CHECK]);
    // The same lookup SearchFactChecks serves /verify, run in-process: no
    // second gateway request (and no second billed unit).
    assert.equal(requests.filter((url) => url.includes('/api/news/v1/search-fact-checks')).length, 0);
    const lookup = requests.find((url) => new URL(url).hostname === 'factchecktools.googleapis.com');
    assert.equal(new URL(lookup).searchParams.get('query'), 'Trump strikes diesel deal with Putin');
  });

  it('a failed fact-check lookup is unavailable and does not fail the tool', async () => {
    factChecks = () => new Response('{}', { status: 503 });
    const failed = await callTool({ claim: 'Trump strikes diesel deal with Putin' });
    assert.equal(failed.state, 'corroborated');
    assert.deepEqual({ state: failed.factChecks.state, items: failed.factChecks.items }, { state: 'unavailable', items: [] });
    factChecks = () => { throw new Error('network'); };
    assert.equal((await callTool({ claim: 'Trump strikes diesel deal with Putin' })).factChecks.state, 'unavailable');
    delete process.env.GOOGLE_FACT_CHECK_API_KEY;
    const unset = await callTool({ claim: 'Trump strikes diesel deal with Putin' });
    assert.deepEqual({ state: unset.factChecks.state, items: unset.factChecks.items }, { state: 'not-configured', items: [] });
  });

  it('the digest read gets only what the fact-check lookup left of the budget', async () => {
    // A cold digest needs most of the 25 s Edge ceiling; the fact-check
    // lookup runs first, so its time comes out of the digest's wait.
    const originalTimeout = AbortSignal.timeout;
    const budgets = new WeakMap();
    AbortSignal.timeout = (ms) => {
      const signal = originalTimeout.call(AbortSignal, ms);
      budgets.set(signal, ms);
      return signal;
    };
    const mocked = globalThis.fetch;
    let digestBudget;
    globalThis.fetch = async (input, init) => {
      if (String(input).includes('/api/news/v1/list-feed-digest')) digestBudget = budgets.get(init?.signal);
      return mocked(input, init);
    };
    factChecks = async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return Response.json(GOOGLE_ANSWER);
    };
    try {
      const result = await callTool({ claim: 'Trump strikes diesel deal with Putin', variant: 'tech' });
      assert.equal(result.state, 'corroborated');
    } finally {
      AbortSignal.timeout = originalTimeout;
    }
    assert.ok(digestBudget > 12_000 && digestBudget <= 18_000 - 50, `digest budget ${digestBudget}`);
  });

  it('a digest that never answers is a retryable source outage', async () => {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (new URL(url).hostname === 'fake-upstash.test') return upstash(url, {});
      if (url.includes('/api/news/v1/list-feed-digest')) {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      if (new URL(url).hostname === 'factchecktools.googleapis.com') return factChecks();
      throw new Error(`unexpected fetch: ${url}`);
    };
    const body = await callTool({ claim: 'Trump strikes diesel deal with Putin', variant: 'tech' });
    assert.equal(body.error?.code, -32003, JSON.stringify(body.error));
    assert.equal(body.error?.data?.retryable, true);
    assert.deepEqual(body.error?.data?.failed_inputs, ['news:digest:v1:tech:en']);
  });

  it('found and not-found results from the digest validate against the advertised outputSchema', async () => {
    await assertAdvertisedShape(['Trump strikes diesel deal with Putin', 'Mars colony declares independence from Earth']);
  });

  it('omits physical verification by default and returns schema-valid physical corroboration when include_physical is true', async () => {
    const baseResult = await callTool({ claim: 'Trump strikes diesel deal with Putin' });
    assert.equal(baseResult.physical, undefined, 'default verify_claim calls must omit physical');

    const listed = await mcpHandler(new Request('https://worldmonitor.app/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }));
    const publicTool = (await listed.json()).result.tools.find((t) => t.name === 'verify_claim');
    const validateAdvertised = new Ajv2020({
      allErrors: true, allowUnionTypes: true, strict: true, strictRequired: false, validateFormats: false,
    }).compile(publicTool.outputSchema);

    const { deps } = makeProDeps();
    const response = await mcpHandler(
      proReq('POST', callBody('verify_claim', {
        claim: 'Refinery fire near Strait of Hormuz',
        include_physical: true,
        lat: 26.56,
        lon: 56.25,
        media_urls: ['https://cdn.example.org/clip.jpg?utm_source=x'],
      })),
      deps,
    );
    const envelope = await response.json();
    const structured = envelope.result?.structuredContent;
    assert.ok(structured, 'structuredContent must be present');
    assert.ok(structured.physical, 'include_physical: true must return physical block');
    assert.ok(
      validateAdvertised(structured),
      `physical validation: ${(validateAdvertised.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ')}`,
    );
    assert.ok(
      Buffer.byteLength(JSON.stringify(structured), 'utf8') < 65536,
      'verify_claim with include_physical must stay under _outputBudgetBytes',
    );
    assert.equal(structured.physical.verdictTrace.locationAbstained, false);
    assert.ok(
      requests.some((u) => u.includes('/api/news/v1/verify-claim-physical')),
      'include_physical: true must proxy /api/news/v1/verify-claim-physical',
    );

    // Rejects invalid coordinate pairs and SSRF URLs when include_physical is true.
    const invalidCoord = await callTool({
      claim: 'Refinery fire near Strait of Hormuz',
      include_physical: true,
      lat: 26.56,
    });
    assert.match(String(invalidCoord.error), /lon/i);

    const ssrfMedia = await callTool({
      claim: 'Refinery fire near Strait of Hormuz',
      include_physical: true,
      media_urls: ['https://169.254.169.254/latest/meta-data'],
    });
    assert.match(String(ssrfMedia.error), /media_urls/i);

    // Domains beginning with "fc" or "fd" must not be false-positived as ULAs by the MCP proxy.
    const validFcDomain = await callTool({
      claim: 'Refinery fire near Strait of Hormuz',
      include_physical: true,
      lat: 26.56,
      lon: 56.25,
      media_urls: ['https://fc-cdn.example.org/photo.jpg'],
    });
    assert.equal(validFcDomain.error, undefined);
    assert.ok(validFcDomain.physical, 'fc-* hostname must pass media_urls check');
  });

  it('starts digest fetch concurrently and preserves headlines when physical check fails', async () => {
    const prevFetch = globalThis.fetch;
    let releasePhysical;
    const physicalGate = new Promise((resolve) => {
      releasePhysical = resolve;
    });
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/api/news/v1/list-feed-digest')) {
        releasePhysical();
      }
      if (url.includes('/api/news/v1/verify-claim-physical')) {
        await physicalGate;
        throw new Error('simulated physical outage');
      }
      return prevFetch(input, init);
    };

    const result = await callTool({
      claim: 'Trump strikes diesel deal with Putin',
      variant: 'tech',
      include_physical: true,
      lat: 26.56,
      lon: 56.25,
    });
    assert.equal(result.found, true);
    assert.ok(result.matchedClusters >= 1);
    assert.equal(result.physical.physicalState, 'unavailable');
    assert.equal(result.physical.degraded, true);
  });
});
