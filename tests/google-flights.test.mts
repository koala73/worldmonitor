import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';

const originalFetch = globalThis.fetch;

process.env.WS_RELAY_URL = 'http://relay.test';
process.env.RELAY_SHARED_SECRET = 'test-secret';
delete process.env.TREG_TOKEN;

const { searchGoogleFlights } = await import('../server/worldmonitor/aviation/v1/search-google-flights.ts');
const { searchGoogleDates } = await import('../server/worldmonitor/aviation/v1/search-google-dates.ts');
const { aviationHandler } = await import('../server/worldmonitor/aviation/v1/handler.ts');
const { serverOptions } = await import('../server/gateway.ts');
const { createAviationServiceRoutes } = await import('../src/generated/server/worldmonitor/aviation/v1/service_server.ts');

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

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (savedRelayUrl === undefined) delete process.env.WS_RELAY_URL;
    else process.env.WS_RELAY_URL = savedRelayUrl;
    if (savedTregToken === undefined) delete process.env.TREG_TOKEN;
    else process.env.TREG_TOKEN = savedTregToken;
  });

  it('calls Treg Parallel endpoint without needing WS_RELAY_URL and normalizes itineraries', async () => {
    delete process.env.WS_RELAY_URL;
    process.env.TREG_TOKEN = 'treg_test_token_123';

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
              departure_time: '2027-04-10 10:40',
              arrival_airport: 'LHR',
              arrival_time: '2027-04-10 14:30',
              duration_minutes: 470,
              stops: 0,
              segments: [
                {
                  airline: 'Etihad',
                  flight_number: 'EY 65',
                  departure_airport: 'AUH',
                  departure_time: '2027-04-10 10:40',
                  arrival_airport: 'LHR',
                  arrival_time: '2027-04-10 14:30',
                  duration_minutes: 470,
                },
              ],
            },
            inbound: {
              departure_airport: 'LHR',
              departure_time: '2027-04-17 15:50',
              arrival_airport: 'AUH',
              arrival_time: '2027-04-18 02:40',
              duration_minutes: 410,
              stops: 0,
              segments: [
                {
                  airline: 'Etihad',
                  flight_number: 'EY 66',
                  departure_airport: 'LHR',
                  departure_time: '2027-04-17 15:50',
                  arrival_airport: 'AUH',
                  arrival_time: '2027-04-18 02:40',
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
                  departure_time: '2027-04-10 23:55',
                  arrival_airport: 'BAH',
                  arrival_time: '2027-04-11 00:15',
                  duration_minutes: 80,
                },
                {
                  flight_number: 'GF7',
                  departure_airport: 'BAH',
                  departure_time: '2027-04-11 02:20',
                  arrival_airport: 'LHR',
                  arrival_time: '2027-04-11 06:35',
                  duration_minutes: 435,
                },
              ],
            },
          },
        ],
      });
    });

    const result = await searchGoogleFlights(mockCtx, {
      origin: 'auh',
      destination: 'lhr',
      departureDate: '2027-04-10',
      returnDate: '2027-04-17',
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
      departure_date: '2027-04-10',
      return_date: '2027-04-17',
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
            departureDatetime: '2027-04-10T10:40',
            arrivalDatetime: '2027-04-10T14:30',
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
            departureDatetime: '2027-04-10T23:55',
            arrivalDatetime: '2027-04-11T00:15',
            durationMinutes: 80,
          },
          {
            airlineCode: 'GF',
            flightNumber: '7',
            departureAirport: 'BAH',
            arrivalAirport: 'LHR',
            departureDatetime: '2027-04-11T02:20',
            arrivalDatetime: '2027-04-11T06:35',
            durationMinutes: 435,
          },
        ],
        price: 737.2,
        durationMinutes: 640,
        stops: 1,
      },
    ]);
  });

  it('treats empty Treg results as a healthy empty search', async () => {
    process.env.TREG_TOKEN = 'treg_test_token_123';
    mockFetch(async () => Response.json({ results: [] }));

    const result = await searchGoogleFlights(mockCtx, {
      origin: 'BTI',
      destination: 'LHR',
      departureDate: '2027-04-11',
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

  it('maps Treg 429 to provider cooldown and sanitizes other HTTP errors', async () => {
    process.env.TREG_TOKEN = 'treg_test_token_123';

    mockFetch(async () => new Response('rate limited', { status: 429 }));
    const throttled = await searchGoogleFlights(mockCtx, {
      origin: 'DXB',
      destination: 'JED',
      departureDate: '2027-04-12',
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });
    assert.deepEqual(throttled, { flights: [], degraded: true, error: 'provider cooldown' });

    mockFetch(async () => new Response('{"detail":"insufficient credit"}', { status: 402 }));
    const paymentErr = await searchGoogleFlights(mockCtx, {
      origin: 'DXB',
      destination: 'CAI',
      departureDate: '2027-04-13',
      returnDate: '',
      cabinClass: '',
      maxStops: '',
      departureWindow: '',
      airlines: [],
      sortBy: '',
      passengers: 1,
    });
    assert.deepEqual(paymentErr, { flights: [], degraded: true, error: 'search failed' });
  });

  it('marks malformed non-empty Treg results as degraded instead of returning empty', async () => {
    process.env.TREG_TOKEN = 'treg_test_token_123';
    mockFetch(async () => Response.json({ results: [{ price: 100 }] }));

    const result = await searchGoogleFlights(mockCtx, {
      origin: 'DXB',
      destination: 'DOH',
      departureDate: '2027-04-14',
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
