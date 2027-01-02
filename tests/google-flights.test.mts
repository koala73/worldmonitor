import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';

const originalFetch = globalThis.fetch;

process.env.WS_RELAY_URL = 'http://relay.test';
process.env.RELAY_SHARED_SECRET = 'test-secret';
delete process.env.TREG_TOKEN;

const { searchGoogleFlights } = await import('../server/worldmonitor/aviation/v1/search-google-flights.ts');
const { __resetTregGuardsForTest } = await import('../server/worldmonitor/aviation/v1/_providers/treg_flights.ts');
const { searchGoogleDates } = await import('../server/worldmonitor/aviation/v1/search-google-dates.ts');
const { aviationHandler } = await import('../server/worldmonitor/aviation/v1/handler.ts');
const { serverOptions } = await import('../server/gateway.ts');
const { ApiError, ValidationError, createAviationServiceRoutes } = await import('../src/generated/server/worldmonitor/aviation/v1/service_server.ts');

type MockFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function mockFetch(fn: MockFn) {
  globalThis.fetch = fn as typeof globalThis.fetch;
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return (input as Request).url;
}

const mockCtx = { request: new Request('http://localhost'), pathParams: {}, headers: {} } as never;

describe('searchGoogleFlights — multi-airline filtering', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('forwards multiple airlines as repeated query params to the relay', async () => {
    let capturedUrl = '';
    mockFetch(async (input) => {
      capturedUrl = urlOf(input);
      return new Response(JSON.stringify({ flights: [] }), { status: 200 });
    });

    await searchGoogleFlights(mockCtx, {
      origin: 'JFK',
      destination: 'LHR',
      departureDate: '2026-05-01',
      airlines: ['BA', 'AA'],
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      sortBy: '',
      passengers: 1,
    });

    const url = new URL(capturedUrl);
    const airlines = url.searchParams.getAll('airlines');
    assert.deepEqual(airlines.sort(), ['AA', 'BA'], 'each airline should be a separate airlines= param');
    assert.equal(url.searchParams.get('airlines'), 'AA', 'airlines use canonical order');
  });

  it('forwards a single airline correctly', async () => {
    let capturedUrl = '';
    mockFetch(async (input) => {
      capturedUrl = urlOf(input);
      return new Response(JSON.stringify({ flights: [] }), { status: 200 });
    });

    await searchGoogleFlights(mockCtx, {
      origin: 'DXB',
      destination: 'CDG',
      departureDate: '2026-06-01',
      airlines: ['EK'],
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      sortBy: '',
      passengers: 1,
    });

    const url = new URL(capturedUrl);
    assert.deepEqual(url.searchParams.getAll('airlines'), ['EK']);
  });

  it('sends no airlines param when array is empty', async () => {
    let capturedUrl = '';
    mockFetch(async (input) => {
      capturedUrl = urlOf(input);
      return new Response(JSON.stringify({ flights: [] }), { status: 200 });
    });

    await searchGoogleFlights(mockCtx, {
      origin: 'ORD',
      destination: 'NRT',
      departureDate: '2026-07-01',
      airlines: [],
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      sortBy: '',
      passengers: 1,
    });

    const url = new URL(capturedUrl);
    assert.equal(url.searchParams.has('airlines'), false, 'no airlines param when array is empty');
  });

  it('handles comma-joined string from codegen (parseStringArray path)', async () => {
    let capturedUrl = '';
    mockFetch(async (input) => {
      capturedUrl = urlOf(input);
      return new Response(JSON.stringify({ flights: [] }), { status: 200 });
    });

    // Simulate what the generated server stub produces: a comma-joined string assigned to string[]
    await searchGoogleFlights(mockCtx, {
      origin: 'SFO',
      destination: 'HKG',
      departureDate: '2026-08-01',
      airlines: 'UA,CX' as unknown as string[],
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      sortBy: '',
      passengers: 1,
    });

    const url = new URL(capturedUrl);
    const airlines = url.searchParams.getAll('airlines');
    assert.deepEqual(airlines.sort(), ['CX', 'UA'], 'comma-joined string should be split into separate params');
  });
});

describe('searchGoogleDates — multi-airline filtering', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('forwards multiple airlines as repeated query params to the relay', async () => {
    let capturedUrl = '';
    mockFetch(async (input) => {
      capturedUrl = urlOf(input);
      return new Response(JSON.stringify({ dates: [], partial: false }), { status: 200 });
    });

    await searchGoogleDates(mockCtx, {
      origin: 'LAX',
      destination: 'SYD',
      startDate: '2026-05-01',
      endDate: '2026-05-30',
      airlines: ['QF', 'UA'],
      isRoundTrip: false,
      tripDuration: 0,
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      sortByPrice: false,
      passengers: 1,
    });

    const url = new URL(capturedUrl);
    const airlines = url.searchParams.getAll('airlines');
    assert.deepEqual(airlines.sort(), ['QF', 'UA'], 'each airline should be a separate airlines= param');
  });

  it('sets degraded: true when relay returns partial: true', async () => {
    mockFetch(async () =>
      new Response(JSON.stringify({ dates: [{ date: '2026-05-01', return_date: '', price: 450 }], partial: true }), { status: 200 }),
    );

    const result = await searchGoogleDates(mockCtx, {
      origin: 'MIA',
      destination: 'MAD',
      startDate: '2026-05-01',
      endDate: '2026-05-30',
      airlines: [],
      isRoundTrip: false,
      tripDuration: 0,
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      sortByPrice: false,
      passengers: 1,
    });

    assert.equal(result.degraded, true, 'partial chunk failure should set degraded: true');
    assert.equal(result.dates.length, 1, 'partial results still returned');
  });

  it('sets degraded: false when relay returns complete results', async () => {
    mockFetch(async () =>
      new Response(JSON.stringify({ dates: [{ date: '2026-06-01', return_date: '', price: 380 }], partial: false }), { status: 200 }),
    );

    const result = await searchGoogleDates(mockCtx, {
      origin: 'BOS',
      destination: 'LIS',
      startDate: '2026-06-01',
      endDate: '2026-06-30',
      airlines: [],
      isRoundTrip: false,
      tripDuration: 0,
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      sortByPrice: false,
      passengers: 1,
    });

    assert.equal(result.degraded, false);
    assert.equal(result.dates.length, 1);
  });
});

describe('Google Flights passenger normalization', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('defaults a non-finite flight-search passenger count before relay and cache use', async () => {
    let capturedUrl = '';
    mockFetch(async (input) => {
      capturedUrl = urlOf(input);
      return new Response(JSON.stringify({ flights: [] }), { status: 200 });
    });

    await searchGoogleFlights(mockCtx, {
      origin: 'NAN',
      destination: 'FIN',
      departureDate: '2026-10-01',
      airlines: [],
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      sortBy: '',
      passengers: Number.NaN,
    });

    assert.equal(new URL(capturedUrl).searchParams.get('passengers'), '1');
    assert.doesNotMatch(capturedUrl, /NaN/);
  });

  it('defaults a non-finite date-search passenger count before relay and cache use', async () => {
    let capturedUrl = '';
    mockFetch(async (input) => {
      capturedUrl = urlOf(input);
      return new Response(JSON.stringify({ dates: [], partial: false }), { status: 200 });
    });

    await searchGoogleDates(mockCtx, {
      origin: 'NAN',
      destination: 'FIN',
      startDate: '2026-10-01',
      endDate: '2026-10-08',
      airlines: [],
      isRoundTrip: false,
      tripDuration: 0,
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      sortByPrice: false,
      passengers: Number.NaN,
    });

    assert.equal(new URL(capturedUrl).searchParams.get('passengers'), '1');
    assert.doesNotMatch(capturedUrl, /NaN/);
  });

  it('normalizes passengers=abc through both generated REST routes', async () => {
    const capturedUrls: string[] = [];
    mockFetch(async (input) => {
      const url = urlOf(input);
      capturedUrls.push(url);
      const body = url.includes('search-dates')
        ? { dates: [], partial: false }
        : { flights: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const routes = createAviationServiceRoutes(aviationHandler, serverOptions);
    const requests = [
      '/api/aviation/v1/search-google-flights?origin=ABC&destination=DEF&departure_date=2026-11-01&passengers=abc',
      '/api/aviation/v1/search-google-dates?origin=GHI&destination=JKL&start_date=2026-11-01&end_date=2026-11-08&passengers=abc',
    ];

    for (const requestPath of requests) {
      const path = new URL(requestPath, 'https://worldmonitor.app').pathname;
      const route = routes.find((candidate) => candidate.path === path);
      assert.ok(route);
      const response = await route.handler(new Request(`https://worldmonitor.app${requestPath}`));
      assert.equal(response.status, 200);
    }

    assert.equal(capturedUrls.length, 2);
    for (const url of capturedUrls) {
      assert.equal(new URL(url).searchParams.get('passengers'), '1');
      assert.doesNotMatch(url, /NaN/);
    }
  });
});

// Arbitrary exceptions (DNS failures, Redis backoff errors carrying internal
// cache-key names, JSON parse errors) must not be echoed to clients. Only the
// crafted relay contract ('relay returned <status>: <reason>', 'no results',
// 'provider cooldown') passes through — pinned by the boundary suites.
describe('search error sanitization', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('searchGoogleFlights hides arbitrary exception text behind "search failed"', async () => {
    mockFetch(async () => {
      throw new Error('getaddrinfo ENOTFOUND relay.internal.example key=synthetic-secret');
    });

    const result = await searchGoogleFlights(mockCtx, {
      origin: 'ZZA',
      destination: 'ZZB',
      departureDate: '2027-01-05',
      airlines: [],
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      sortBy: '',
      passengers: 1,
    });

    assert.deepEqual(result, { flights: [], degraded: true, error: 'search failed' });
  });

  it('searchGoogleDates hides arbitrary exception text behind "search failed"', async () => {
    mockFetch(async () => {
      throw new Error('unexpected pipeline failure for key aviation:gf:synthetic-internal');
    });

    const result = await searchGoogleDates(mockCtx, {
      origin: 'ZZC',
      destination: 'ZZD',
      startDate: '2027-02-01',
      endDate: '2027-02-07',
      tripDuration: 0,
      isRoundTrip: false,
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortByPrice: false,
      passengers: 1,
    });

    assert.deepEqual(result, { dates: [], degraded: true, error: 'search failed' });
  });

  it('keeps the crafted relay failure contract intact', async () => {
    mockFetch(async () => new Response(JSON.stringify({ error: 'Google Flights returned 503' }), { status: 502 }));

    const result = await searchGoogleFlights(mockCtx, {
      origin: 'ZZE',
      destination: 'ZZF',
      departureDate: '2027-03-05',
      airlines: [],
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      sortBy: '',
      passengers: 1,
    });

    assert.equal(result.error, 'relay returned 502: Google Flights returned 503');
    assert.equal(result.degraded, true);
  });
});

describe('searchGoogleFlights — Treg / Parallel backend', () => {
  const savedRelayUrl = process.env.WS_RELAY_URL;
  const savedTregToken = process.env.TREG_TOKEN;
  const savedTregBudget = process.env.TREG_FLIGHTS_DAILY_BUDGET;
  const savedValidKeys = process.env.WORLDMONITOR_VALID_KEYS;
  const savedRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const savedRedisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

  const TREG_API_KEY = 'treg-test-enterprise-key';
  const entitledCtx = () => ({
    request: new Request('https://api.worldmonitor.app/api/aviation/v1/search-google-flights', {
      headers: { 'X-WorldMonitor-Key': TREG_API_KEY },
    }),
    pathParams: {},
    headers: {},
  }) as never;

  const futureDate = (daysFromNow: number): string => {
    const ms = Date.parse(new Date().toISOString().slice(0, 10) + 'T00:00:00Z') + daysFromNow * 86_400_000;
    return new Date(ms).toISOString().slice(0, 10);
  };

  beforeEach(() => {
    __resetTregGuardsForTest();
    delete process.env.WS_RELAY_URL;
    process.env.WORLDMONITOR_VALID_KEYS = TREG_API_KEY;
    delete process.env.TREG_FLIGHTS_DAILY_BUDGET;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
  });

  afterEach(() => {
    __resetTregGuardsForTest();
    globalThis.fetch = originalFetch;
    if (savedRelayUrl === undefined) delete process.env.WS_RELAY_URL;
    else process.env.WS_RELAY_URL = savedRelayUrl;
    if (savedTregToken === undefined) delete process.env.TREG_TOKEN;
    else process.env.TREG_TOKEN = savedTregToken;
    if (savedTregBudget === undefined) delete process.env.TREG_FLIGHTS_DAILY_BUDGET;
    else process.env.TREG_FLIGHTS_DAILY_BUDGET = savedTregBudget;
    if (savedValidKeys === undefined) delete process.env.WORLDMONITOR_VALID_KEYS;
    else process.env.WORLDMONITOR_VALID_KEYS = savedValidKeys;
    if (savedRedisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = savedRedisUrl;
    if (savedRedisToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = savedRedisToken;
  });

  it('rejects anonymous callers with 403 when TREG_TOKEN is set and no relay is configured', async () => {
    delete process.env.WS_RELAY_URL;
    process.env.TREG_TOKEN = 'treg_test_token_123';
    let tregCalls = 0;
    mockFetch(async (input) => {
      if (urlOf(input).includes('treg.to')) tregCalls++;
      return Response.json({ results: [] });
    });

    await assert.rejects(
      searchGoogleFlights(mockCtx, {
        origin: 'AUH',
        destination: 'LHR',
        departureDate: futureDate(10),
        returnDate: '',
        cabinClass: '',
        maxStops: '',
        departureWindow: '',
        airlines: [],
        sortBy: '',
        passengers: 1,
      }),
      (err: unknown) => err instanceof ApiError && err.statusCode === 403,
    );
    assert.equal(tregCalls, 0);
  });

  it('routes anonymous callers to the relay and entitled callers to Treg when both are configured', async () => {
    process.env.WS_RELAY_URL = 'http://relay.test';
    process.env.TREG_TOKEN = 'treg_test_token_123';
    const depDate = futureDate(11);
    const seenUrls: string[] = [];
    mockFetch(async (input) => {
      const url = urlOf(input);
      seenUrls.push(url);
      if (url.includes('treg.to')) {
        return Response.json({
          results: [{
            price: 650,
            outbound: {
              duration_minutes: 470,
              stops: 0,
              segments: [{
                flight_number: 'EY 65',
                departure_airport: 'AUH',
                departure_time: `${depDate} 10:40`,
                arrival_airport: 'LHR',
                arrival_time: `${depDate} 14:30`,
                duration_minutes: 470,
              }],
            },
          }],
        });
      }
      return Response.json({
        flights: [{
          legs: [{
            airlineCode: 'BA',
            flightNumber: '106',
            departureAirport: 'AUH',
            arrivalAirport: 'LHR',
            departureDatetime: `${depDate}T09:00`,
            arrivalDatetime: `${depDate}T13:30`,
            durationMinutes: 510,
          }],
          price: 700,
          durationMinutes: 510,
          stops: 0,
        }],
      });
    });

    const query = {
      origin: 'AUH',
      destination: 'LHR',
      departureDate: depDate,
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    };

    const anonResult = await searchGoogleFlights(mockCtx, query);
    assert.equal(anonResult.degraded, false);
    assert.equal(anonResult.flights[0]?.legs[0]?.airlineCode, 'BA');
    assert.equal(seenUrls.filter(u => u.includes('treg.to')).length, 0);
    assert.equal(seenUrls.filter(u => u.includes('relay.test/google-flights/search')).length, 1);

    const proResult = await searchGoogleFlights(entitledCtx(), query);
    assert.equal(proResult.degraded, false);
    assert.equal(proResult.flights[0]?.legs[0]?.airlineCode, 'EY');
    assert.equal(seenUrls.filter(u => u.includes('treg.to')).length, 1);
  });

  it('rejects out-of-horizon dates before any Treg call when no relay is configured', async () => {
    delete process.env.WS_RELAY_URL;
    process.env.TREG_TOKEN = 'treg_test_token_123';
    let tregCalls = 0;
    mockFetch(async (input) => {
      if (urlOf(input).includes('treg.to')) tregCalls++;
      return Response.json({ results: [] });
    });

    await assert.rejects(
      searchGoogleFlights(entitledCtx(), {
        origin: 'AUH',
        destination: 'LHR',
        departureDate: futureDate(400),
        returnDate: '',
        cabinClass: '',
        maxStops: '',
        departureWindow: '',
        airlines: [],
        sortBy: '',
        passengers: 1,
      }),
      (err: unknown) => err instanceof ValidationError && err.violations[0]?.field === 'departure_date',
    );
    assert.equal(tregCalls, 0);
  });

  it('falls back to the relay when entitlement verification returns 503', async () => {
    process.env.WS_RELAY_URL = 'http://relay.test';
    process.env.TREG_TOKEN = 'treg_test_token_123';
    const savedConvexUrl = process.env.CONVEX_SITE_URL;
    const savedConvexSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
    process.env.CONVEX_SITE_URL = 'https://convex.test';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'convex-test-secret';
    const depDate = futureDate(12);

    const {
      INTERNAL_MCP_VERIFIED_HEADER,
      TRUSTED_USER_ID_HEADER,
      getInternalMcpVerifiedNonce,
    } = await import('../server/_shared/mcp-internal-hmac.ts');
    const signedUserCtx = {
      request: new Request('https://api.worldmonitor.app/api/aviation/v1/search-google-flights', {
        headers: {
          [INTERNAL_MCP_VERIFIED_HEADER]: getInternalMcpVerifiedNonce(),
          [TRUSTED_USER_ID_HEADER]: 'user_entitlement_outage',
        },
      }),
      pathParams: {},
      headers: {},
    } as never;

    const seenUrls: string[] = [];
    mockFetch(async (input) => {
      const url = urlOf(input);
      seenUrls.push(url);
      if (url.includes('convex.test')) {
        return new Response('outage', { status: 503 });
      }
      if (url.includes('relay.test/google-flights/search')) {
        return Response.json({
          flights: [{
            legs: [{
              airlineCode: 'LH',
              flightNumber: '631',
              departureAirport: 'DXB',
              arrivalAirport: 'FRA',
              departureDatetime: `${depDate}T01:45`,
              arrivalDatetime: `${depDate}T06:20`,
              durationMinutes: 395,
            }],
            price: 520,
            durationMinutes: 395,
            stops: 0,
          }],
        });
      }
      return Response.json({ results: [] });
    });

    try {
      const query = {
        origin: 'DXB',
        destination: 'FRA',
        departureDate: depDate,
        returnDate: '',
        cabinClass: '',
        maxStops: '',
        departureWindow: '',
        airlines: [],
        sortBy: '',
        passengers: 1,
      };
      const result = await searchGoogleFlights(signedUserCtx, query);
      assert.equal(result.degraded, false);
      assert.equal(result.flights[0]?.legs[0]?.airlineCode, 'LH');
      assert.ok(seenUrls.some(u => u.includes('convex.test')), 'verified identity must trigger entitlement lookup');
      assert.equal(seenUrls.filter(u => u.includes('treg.to')).length, 0);
      assert.equal(seenUrls.filter(u => u.includes('relay.test/google-flights/search')).length, 1);

      // Without a relay configured, the same 503 entitlement outage fails closed.
      delete process.env.WS_RELAY_URL;
      await assert.rejects(
        searchGoogleFlights(signedUserCtx, query),
        (err: unknown) => err instanceof ApiError && err.statusCode === 503,
      );
    } finally {
      if (savedConvexUrl === undefined) delete process.env.CONVEX_SITE_URL;
      else process.env.CONVEX_SITE_URL = savedConvexUrl;
      if (savedConvexSecret === undefined) delete process.env.CONVEX_SERVER_SHARED_SECRET;
      else process.env.CONVEX_SERVER_SHARED_SECRET = savedConvexSecret;
    }
  });

  it('falls back to the relay under the relay cache key when Treg budget is exhausted', async () => {
    const { installRedis } = await import('./helpers/fake-upstash-redis.mts');
    const fakeRedis = installRedis({});
    process.env.WS_RELAY_URL = 'http://relay.test';
    process.env.TREG_TOKEN = 'treg_test_token_123';
    process.env.TREG_FLIGHTS_DAILY_BUDGET = '1';
    const depDate1 = futureDate(13);
    const depDate2 = futureDate(14);

    let tregCalls = 0;
    let relayCalls = 0;
    mockFetch(async (input, init) => {
      const url = urlOf(input);
      if (new URL(url).hostname === 'redis.example') {
        return fakeRedis.fetchImpl(input, init);
      }
      if (url.includes('treg.to')) {
        tregCalls++;
        return Response.json({
          results: [{
            price: 610,
            outbound: {
              duration_minutes: 470,
              stops: 0,
              segments: [{
                flight_number: 'EY 61',
                departure_airport: 'AUH',
                departure_time: `${depDate1} 02:45`,
                arrival_airport: 'LHR',
                arrival_time: `${depDate1} 06:40`,
                duration_minutes: 470,
              }],
            },
          }],
        });
      }
      relayCalls++;
      return Response.json({
        flights: [{
          legs: [{
            airlineCode: 'BA',
            flightNumber: '108',
            departureAirport: 'AUH',
            arrivalAirport: 'LHR',
            departureDatetime: `${depDate2}T09:00`,
            arrivalDatetime: `${depDate2}T13:30`,
            durationMinutes: 510,
          }],
          price: 720,
          durationMinutes: 510,
          stops: 0,
        }],
      });
    });

    const first = await searchGoogleFlights(entitledCtx(), {
      origin: 'AUH',
      destination: 'LHR',
      departureDate: depDate1,
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });
    assert.equal(first.degraded, false);
    assert.equal(first.flights[0]?.legs[0]?.airlineCode, 'EY');
    assert.equal(tregCalls, 1);
    assert.equal(relayCalls, 0);

    const secondQuery = {
      origin: 'AUH',
      destination: 'LHR',
      departureDate: depDate2,
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    };

    // Budget is now spent: entitled search falls back to the relay with 0 extra Treg calls.
    const second = await searchGoogleFlights(entitledCtx(), secondQuery);
    assert.equal(second.degraded, false);
    assert.equal(second.flights[0]?.legs[0]?.airlineCode, 'BA');
    assert.equal(tregCalls, 1, 'fallback must never exceed the Treg daily budget');
    assert.equal(relayCalls, 1);

    // Fallback result must be persisted ONLY under the relay cache key, never the Treg key.
    const tregKeys = [...fakeRedis.redis.keys()].filter(k => /^aviation:gf:treg:[a-f0-9]{64}:v1$/.test(k));
    const relayKeys = [...fakeRedis.redis.keys()].filter(k => /^aviation:gf:[a-f0-9]{64}:v2$/.test(k));
    assert.equal(tregKeys.length, 1, 'only the first Treg-served query should occupy a Treg cache key');
    assert.equal(relayKeys.length, 1, 'fallback query should be cached under the relay cache key');

    // A relay-routed anonymous caller for the same second query reuses that cached relay entry.
    const reused = await searchGoogleFlights(mockCtx, secondQuery);
    assert.equal(reused.degraded, false);
    assert.equal(reused.flights[0]?.legs[0]?.airlineCode, 'BA');
    assert.equal(relayCalls, 1, 'anonymous relay caller should hit the cached relay entry');
    assert.equal(tregCalls, 1);
  });

  it('arms a short cooldown when Treg times out and falls back to the relay', async () => {
    process.env.WS_RELAY_URL = 'http://relay.test';
    process.env.TREG_TOKEN = 'treg_test_token_123';
    const depDate1 = futureDate(15);
    const depDate2 = futureDate(16);

    let tregCalls = 0;
    let relayCalls = 0;
    mockFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('treg.to')) {
        tregCalls++;
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      relayCalls++;
      return Response.json({ flights: [] });
    });

    const first = await searchGoogleFlights(entitledCtx(), {
      origin: 'DXB',
      destination: 'LHR',
      departureDate: depDate1,
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });
    assert.equal(first.degraded, false);
    assert.equal(tregCalls, 1);
    assert.equal(relayCalls, 1);

    // Timeout armed cooldown: next entitled search skips Treg immediately and uses relay.
    const second = await searchGoogleFlights(entitledCtx(), {
      origin: 'DXB',
      destination: 'LHR',
      departureDate: depDate2,
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });
    assert.equal(second.degraded, false);
    assert.equal(tregCalls, 1, 'timeout cooldown should suppress repeated stalling Treg calls');
    assert.equal(relayCalls, 2);
  });

  it('calls Treg Parallel endpoint for entitled callers without WS_RELAY_URL and normalizes itineraries', async () => {
    delete process.env.WS_RELAY_URL;
    process.env.TREG_TOKEN = 'treg_test_token_123';
    const depDate = futureDate(20);
    const retDate = futureDate(27);

    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    mockFetch(async (input, init) => {
      capturedUrl = urlOf(input);
      capturedInit = init;
      return Response.json({
        results: [
          {
            url: 'https://digital.etihad.com/book',
            price: 799.8,
            outbound: {
              departure_airport: 'AUH',
              departure_time: `${depDate} 10:40`,
              arrival_airport: 'LHR',
              arrival_time: `${depDate} 14:30`,
              duration_minutes: 470,
              stops: 0,
              segments: [
                {
                  airline: 'Etihad',
                  flight_number: 'EY 65',
                  departure_airport: 'AUH',
                  departure_time: `${depDate} 10:40`,
                  arrival_airport: 'LHR',
                  arrival_time: `${depDate} 14:30`,
                  duration_minutes: 470,
                },
              ],
            },
            inbound: {
              departure_airport: 'LHR',
              departure_time: `${retDate} 15:50`,
              arrival_airport: 'AUH',
              arrival_time: `${retDate} 23:40`,
              duration_minutes: 410,
              stops: 0,
              segments: [
                {
                  airline: 'Etihad',
                  flight_number: 'EY 66',
                  departure_airport: 'LHR',
                  departure_time: `${retDate} 15:50`,
                  arrival_airport: 'AUH',
                  arrival_time: `${retDate} 23:40`,
                  duration_minutes: 410,
                },
              ],
            },
          },
          {
            price: 737.2,
            outbound: {
              duration_minutes: 640,
              stops: 1,
              segments: [
                {
                  flight_number: '3L 125',
                  departure_airport: 'AUH',
                  departure_time: `${depDate} 23:55`,
                  arrival_airport: 'BAH',
                  arrival_time: `${depDate} 23:59`,
                  duration_minutes: 80,
                },
                {
                  flight_number: 'GF7',
                  departure_airport: 'BAH',
                  departure_time: `${depDate} 02:20`,
                  arrival_airport: 'LHR',
                  arrival_time: `${depDate} 06:35`,
                  duration_minutes: 435,
                },
              ],
            },
          },
        ],
      });
    });

    const result = await searchGoogleFlights(entitledCtx(), {
      origin: 'auh',
      destination: 'lhr',
      departureDate: depDate,
      returnDate: retDate,
      cabinClass: 'BUSINESS',
      maxStops: '1',
      departureWindow: '18-24',
      airlines: ['gf', 'EY'],
      sortBy: 'PRICE',
      passengers: 2,
    });

    assert.equal(capturedUrl, 'https://treg.to/call/parallel.travel.flights.search');
    assert.equal(capturedInit?.method, 'POST');
    const headers = capturedInit?.headers as Record<string, string>;
    assert.equal(headers['X-Treg-Token'], 'treg_test_token_123');
    assert.equal(headers['X-Treg-Route-Max-Cost'], '0.01');
    assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
      origin: 'AUH',
      destination: 'LHR',
      departure_date: depDate,
      return_date: retDate,
      adults: 2,
      cabin: 'business',
      max_stops: 1,
      departure_hours: { earliest: 18, latest: 23 },
      include_airlines: ['EY', 'GF'],
      sort: 'price',
      advanced_settings: { max_results: 20 },
    });

    assert.equal(result.degraded, false);
    assert.equal(result.error, '');
    assert.deepEqual(result.flights, [
      {
        legs: [
          {
            airlineCode: 'EY',
            flightNumber: '65',
            departureAirport: 'AUH',
            arrivalAirport: 'LHR',
            departureDatetime: `${depDate}T10:40`,
            arrivalDatetime: `${depDate}T14:30`,
            durationMinutes: 470,
          },
        ],
        price: 799.8,
        durationMinutes: 470,
        stops: 0,
      },
      {
        legs: [
          {
            airlineCode: '3L',
            flightNumber: '125',
            departureAirport: 'AUH',
            arrivalAirport: 'BAH',
            departureDatetime: `${depDate}T23:55`,
            arrivalDatetime: `${depDate}T23:59`,
            durationMinutes: 80,
          },
          {
            airlineCode: 'GF',
            flightNumber: '7',
            departureAirport: 'BAH',
            arrivalAirport: 'LHR',
            departureDatetime: `${depDate}T02:20`,
            arrivalDatetime: `${depDate}T06:35`,
            durationMinutes: 435,
          },
        ],
        price: 737.2,
        durationMinutes: 640,
        stops: 1,
      },
    ]);
  });

  it('rejects unpriced, zero, or negative fare rows instead of inventing $0', async () => {
    process.env.TREG_TOKEN = 'treg_test_token_123';
    const depDate = futureDate(21);
    const validSegment = [{
      flight_number: 'EY 65',
      departure_airport: 'AUH',
      departure_time: `${depDate} 10:40`,
      arrival_airport: 'LHR',
      arrival_time: `${depDate} 14:30`,
      duration_minutes: 470,
    }];

    // All unpriced/non-positive rows fail degraded instead of returning $0 fares.
    mockFetch(async () => Response.json({
      results: [
        { outbound: { duration_minutes: 470, stops: 0, segments: validSegment } },
        { price: 0, outbound: { duration_minutes: 470, stops: 0, segments: validSegment } },
        { price: -50, outbound: { duration_minutes: 470, stops: 0, segments: validSegment } },
      ],
    }));

    const result = await searchGoogleFlights(entitledCtx(), {
      origin: 'AUH',
      destination: 'LHR',
      departureDate: depDate,
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });
    assert.deepEqual(result, { flights: [], degraded: true, error: 'search failed' });
  });

  it('includes layovers or rejects connecting flights when outbound.duration_minutes is omitted', async () => {
    process.env.TREG_TOKEN = 'treg_test_token_123';
    const depDate = futureDate(22);
    const segments = [
      {
        flight_number: 'GF 547',
        departure_airport: 'AUH',
        departure_time: `${depDate} 10:00`,
        arrival_airport: 'BAH',
        arrival_time: `${depDate} 11:20`,
        duration_minutes: 80,
      },
      {
        flight_number: 'GF 7',
        departure_airport: 'BAH',
        departure_time: `${depDate} 13:25`,
        arrival_airport: 'LHR',
        arrival_time: `${depDate} 18:40`,
        duration_minutes: 435,
      },
    ];

    mockFetch(async () => Response.json({
      results: [
        {
          // Omitted group duration AND omitted layovers -> must be rejected.
          price: 500,
          outbound: { stops: 1, segments },
        },
        {
          // Omitted group duration WITH complete layovers -> total includes layover (80 + 435 + 125 = 640).
          price: 650,
          outbound: { stops: 1, segments, layovers: [{ airport: 'BAH', duration_minutes: 125 }] },
        },
      ],
    }));

    const result = await searchGoogleFlights(entitledCtx(), {
      origin: 'AUH',
      destination: 'LHR',
      departureDate: depDate,
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });

    assert.equal(result.degraded, false);
    assert.equal(result.flights.length, 1);
    assert.equal(result.flights[0]?.price, 650);
    assert.equal(result.flights[0]?.durationMinutes, 640);
  });

  it('treats empty Treg results as a healthy empty search', async () => {
    process.env.TREG_TOKEN = 'treg_test_token_123';
    mockFetch(async () => Response.json({ results: [] }));

    const result = await searchGoogleFlights(entitledCtx(), {
      origin: 'BTI',
      destination: 'LHR',
      departureDate: futureDate(23),
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });

    assert.deepEqual(result, { flights: [], degraded: false, error: '' });
  });

  it('enforces the daily Treg spend budget and arms cooldown on 429/402', async () => {
    process.env.TREG_TOKEN = 'treg_test_token_123';
    process.env.TREG_FLIGHTS_DAILY_BUDGET = '1';

    let tregCalls = 0;
    mockFetch(async () => {
      tregCalls++;
      return Response.json({ results: [] });
    });

    const first = await searchGoogleFlights(entitledCtx(), {
      origin: 'DXB',
      destination: 'JED',
      departureDate: futureDate(24),
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });
    assert.equal(first.degraded, false);
    assert.equal(tregCalls, 1);

    const second = await searchGoogleFlights(entitledCtx(), {
      origin: 'DXB',
      destination: 'RUH',
      departureDate: futureDate(25),
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });
    assert.deepEqual(second, { flights: [], degraded: true, error: 'provider cooldown' });
    assert.equal(tregCalls, 1, 'budget exhaustion must block further Treg calls');

    // Reset guards and verify HTTP 402 arms cooldown so the next call does not hit Treg.
    __resetTregGuardsForTest();
    process.env.TREG_FLIGHTS_DAILY_BUDGET = '10';
    let callsAfterReset = 0;
    mockFetch(async () => {
      callsAfterReset++;
      return new Response('{"detail":"insufficient credit"}', { status: 402 });
    });

    const paymentErr = await searchGoogleFlights(entitledCtx(), {
      origin: 'DXB',
      destination: 'CAI',
      departureDate: futureDate(26),
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });
    assert.deepEqual(paymentErr, { flights: [], degraded: true, error: 'search failed' });
    assert.equal(callsAfterReset, 1);

    const cooled = await searchGoogleFlights(entitledCtx(), {
      origin: 'DXB',
      destination: 'MCT',
      departureDate: futureDate(27),
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });
    assert.deepEqual(cooled, { flights: [], degraded: true, error: 'provider cooldown' });
    assert.equal(callsAfterReset, 1, '402 cooldown must suppress subsequent Treg calls');
  });

  it('marks malformed non-empty Treg results as degraded instead of returning empty', async () => {
    process.env.TREG_TOKEN = 'treg_test_token_123';
    mockFetch(async () => Response.json({ results: [{ price: 100 }] }));

    const result = await searchGoogleFlights(entitledCtx(), {
      origin: 'DXB',
      destination: 'DOH',
      departureDate: futureDate(28),
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });
    assert.deepEqual(result, { flights: [], degraded: true, error: 'search failed' });
  });
});
