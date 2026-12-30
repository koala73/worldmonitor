import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { listNavigationalWarnings } from '../server/worldmonitor/maritime/v1/list-navigational-warnings.ts';
import { NGA_BROADCAST_WARN_URL, NGA_DAILY_MEMO_MAX_AGE_MS, NGA_DAILY_MEMO_URLS } from '../server/_shared/nga-broadcast-warnings.ts';
import { CHOKEPOINTS, getChokepointStatus } from '../server/worldmonitor/supply-chain/v1/get-chokepoint-status.ts';

const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;
const ENV_KEYS = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'WS_RELAY_URL'] as const;
const originalEnv = new Map<string, string | undefined>();

function redisHarness(externalFetch: (url: string) => Promise<Response>) {
  const values = new Map<string, string>();
  const writes: Array<unknown[]> = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.startsWith('https://redis.test/get/')) {
      const key = decodeURIComponent(new URL(url).pathname.slice('/get/'.length));
      return Response.json({ result: values.get(key) ?? null });
    }
    if (url === 'https://redis.test/') {
      const command = JSON.parse(String(init?.body || '[]')) as unknown[];
      writes.push(command);
      if (command[0] === 'SET') {
        values.set(String(command[1]), String(command[2]));
        return Response.json({ result: 'OK' });
      }
      return Response.json({ result: null });
    }
    return externalFetch(url);
  };
  return { values, writes, fetchImpl };
}

function completeTransitSummaries() {
  return Object.fromEntries(CHOKEPOINTS.map(({ id }) => [id, {
    todayTotal: 4,
    todayTanker: 1,
    todayCargo: 2,
    todayOther: 1,
    wowChangePct: 0,
    riskLevel: '',
    incidentCount7d: 0,
    disruptionPct: 0,
    riskSummary: '',
    riskReportAction: '',
    dataAvailable: true,
  }]));
}

beforeEach(() => {
  for (const key of ENV_KEYS) originalEnv.set(key, process.env[key]);
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  process.env.WS_RELAY_URL = 'https://relay.test';
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalDateNow;
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  originalEnv.clear();
});

describe('chokepoint source availability', () => {
  it('uses append-only proto fields and the private NGA cache key', async () => {
    const maritimeProto = await readFile('proto/worldmonitor/maritime/v1/list_navigational_warnings.proto', 'utf8');
    const supplyChainProto = await readFile('proto/worldmonitor/supply_chain/v1/supply_chain_data.proto', 'utf8');
    const maritimeHandler = await readFile('server/worldmonitor/maritime/v1/list-navigational-warnings.ts', 'utf8');
    const cableHealthHandler = await readFile('server/worldmonitor/infrastructure/v1/get-cable-health.ts', 'utf8');

    assert.match(maritimeProto, /bool data_available = 3;/);
    assert.match(supplyChainProto, /bool navigational_warnings_available = 17;/);
    assert.match(supplyChainProto, /bool ais_snapshot_available = 18;/);
    assert.match(supplyChainProto, /"normal" is an observed AIS level/);
    assert.match(maritimeHandler, /maritime:navwarnings:v3/);
    assert.match(cableHealthHandler, /cable-health-nga-warnings-v3/);
  });

  it('marks a successful empty NGA response available and caches it', async () => {
    let ngaRequests = 0;
    const harness = redisHarness(async (url) => {
      assert.match(url, /msi\.nga\.mil/);
      ngaRequests += 1;
      return Response.json([]);
    });
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const first = await listNavigationalWarnings({} as never, { area: '', pageSize: 0, cursor: '' });
    const second = await listNavigationalWarnings({} as never, { area: '', pageSize: 0, cursor: '' });

    assert.deepEqual(first.warnings, []);
    assert.equal(first.dataAvailable, true);
    assert.deepEqual(second.warnings, []);
    assert.equal(second.dataAvailable, true);
    assert.equal(ngaRequests, 1);
    assert.ok(harness.values.has('maritime:navwarnings:v3'));
  });

  it('expires cached daily memoranda no later than their maximum age', async () => {
    // The memo fixtures are "IN FORCE AS OF 061440Z NOV 26".
    Date.now = () => Date.UTC(2026, 10, 6, 14, 40) + NGA_DAILY_MEMO_MAX_AGE_MS - 10 * 60_000;
    const memos = new Map(await Promise.all(NGA_DAILY_MEMO_URLS.map(async (url) => [
      url,
      await readFile(`tests/fixtures/nga-daily-memos/${url.slice(url.lastIndexOf('/') + 1)}`, 'utf8'),
    ] as const)));
    const harness = redisHarness(async (url) => url === NGA_BROADCAST_WARN_URL
      ? new Response('maintenance', { status: 503 })
      : new Response(memos.get(url)));
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const response = await listNavigationalWarnings({} as never, { area: '', pageSize: 0, cursor: '' });

    assert.equal(response.dataAvailable, true);
    assert.equal(response.warnings.length, 9);
    const write = harness.writes.find((command) => command[1] === 'maritime:navwarnings:v3');
    assert.deepEqual(write?.slice(3), ['EX', '600']);
  });

  it('filters one canonical broadcast for distinct area queries without refetching', async () => {
    let ngaRequests = 0;
    const harness = redisHarness(async () => {
      ngaRequests++;
      return Response.json({ 'broadcast-warn': [
        { navArea: 'P', text: 'HORMUZ hazard', msgYear: 2026, msgNumber: 1 },
        { navArea: 'A', text: 'ATLANTIC hazard', msgYear: 2026, msgNumber: 2 },
      ] });
    });
    globalThis.fetch = harness.fetchImpl as typeof fetch;
    const read = (area: string) => listNavigationalWarnings({} as never, { area, pageSize: 0, cursor: '' });
    assert.deepEqual((await read('hormuz')).warnings.map(w => w.id), ['P-2026-1']);
    assert.deepEqual((await read('ATLANTIC')).warnings.map(w => w.id), ['A-2026-2']);
    assert.equal((await read('')).warnings.length, 2);
    for (let i = 0; i < 30; i++) {
      const result = await read(`unknown-${i}`);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.dataAvailable, true);
    }
    assert.equal(ngaRequests, 1);
    assert.deepEqual([...harness.values.keys()], ['maritime:navwarnings:v3']);
  });

  it('accepts the live NGA broadcast-warn response envelope', async () => {
    const harness = redisHarness(async () => Response.json({
      'broadcast-warn': [{
        msgYear: 2026,
        msgNumber: 321,
        navArea: 'P',
        subregion: '62',
        text: 'PERSIAN GULF. STRAIT OF HORMUZ. NAVIGATIONAL HAZARD.',
        issueDate: '021200Z SEP 2026',
        authority: 'NGA NAVSAFETY',
      }],
    }));
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const response = await listNavigationalWarnings({} as never, { area: '', pageSize: 0, cursor: '' });

    assert.equal(response.dataAvailable, true);
    assert.equal(response.warnings.length, 1);
    assert.equal(response.warnings[0]?.id, 'P-2026-321');
    assert.equal(response.warnings[0]?.area, 'P 62');
    assert.equal(response.warnings[0]?.text, 'PERSIAN GULF. STRAIT OF HORMUZ. NAVIGATIONAL HAZARD.');
  });

  it('marks an NGA fetch failure unavailable', async () => {
    const harness = redisHarness(async () => new Response('unavailable', { status: 503 }));
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const response = await listNavigationalWarnings({} as never, { area: 'failure-case', pageSize: 0, cursor: '' });

    assert.deepEqual(response, { warnings: [], pagination: undefined, dataAvailable: false });
  });

  it('marks malformed NGA payloads unavailable instead of treating them as empty', async () => {
    const malformedPayloads = [
      { area: 'malformed-envelope', body: { broadcast_warn: {} } },
      { area: 'malformed-live-envelope', body: { 'broadcast-warn': {} } },
      { area: 'malformed-entry', body: [null] },
    ];

    for (const { area, body } of malformedPayloads) {
      const harness = redisHarness(async () => Response.json(body));
      globalThis.fetch = harness.fetchImpl as typeof fetch;

      const response = await listNavigationalWarnings({} as never, { area, pageSize: 0, cursor: '' });

      assert.deepEqual(response, { warnings: [], pagination: undefined, dataAvailable: false });
    }
  });

  it('fails closed for legacy cached chokepoints while preserving sibling metrics', async () => {
    const harness = redisHarness(async (url) => {
      throw new Error(`unexpected fetch: ${url}`);
    });
    harness.values.set('supply_chain:chokepoints:v4', JSON.stringify({
      chokepoints: [{
        id: 'suez',
        name: 'Suez Canal',
        activeWarnings: 4,
        aisDisruptions: 2,
        congestionLevel: 'elevated',
        transitSummary: {
          todayTotal: 0,
          todayCountsAvailable: true,
          dataAvailable: true,
        },
      }],
      fetchedAt: '2026-09-02T00:00:00.000Z',
      upstreamUnavailable: false,
    }));
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const response = await getChokepointStatus({} as never, {});

    assert.equal(response.chokepoints.length, 1);
    const [suez] = response.chokepoints;
    assert.equal(suez?.navigationalWarningsAvailable, false);
    assert.equal(suez?.aisSnapshotAvailable, false);
    assert.equal(suez?.activeWarnings, 4);
    assert.equal(suez?.aisDisruptions, 2);
    assert.equal(suez?.congestionLevel, 'elevated');
    assert.equal(suez?.transitSummary?.todayTotal, 0);
    assert.equal(suez?.transitSummary?.todayCountsAvailable, true);
    assert.equal(suez?.transitSummary?.dataAvailable, true);
  });

  it('keeps AIS rows and advisories when NGA and transit data are unavailable', async () => {
    Date.now = () => Date.parse('2026-09-02T00:00:00.000Z');
    const harness = redisHarness(async (url) => {
      if (url.includes('msi.nga.mil')) return new Response('unavailable', { status: 503 });
      if (url.startsWith('https://relay.test/ais/snapshot')) {
        return Response.json({
          density: [],
          disruptions: [{
            id: 'hormuz-congestion',
            name: 'Strait of Hormuz congestion',
            type: 'chokepoint_congestion',
            lat: 26.56,
            lon: 56.25,
            severity: 'high',
            region: 'Strait of Hormuz',
            description: 'Observed AIS congestion.',
          }],
          snapshotAt: Date.now(),
          status: { connected: true, vessels: 10, messages: 20, currentPositionReady: true },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const response = await getChokepointStatus({} as never, {});

    assert.equal(response.chokepoints.length, 13);
    assert.equal(response.upstreamUnavailable, true);
    assert.ok(response.chokepoints.every((row) => row.navigationalWarningsAvailable === false));
    assert.ok(response.chokepoints.every((row) => row.aisSnapshotAvailable === true));
    assert.ok(response.chokepoints.every((row) => row.transitSummary?.dataAvailable === false));
    const hormuz = response.chokepoints.find((row) => row.id === 'hormuz_strait');
    assert.equal(hormuz?.aisDisruptions, 1);
    assert.equal(hormuz?.congestionLevel, 'high');
    assert.match(hormuz?.description || '', /US\/Israel-Iran war/);
    const quietRow = response.chokepoints.find((row) => row.description.includes('source coverage incomplete'));
    assert.ok(quietRow, 'quiet rows must qualify the all-clear when any source is unavailable');
    assert.doesNotMatch(quietRow.description, /^No active disruptions$/);

    const cachedResponse = await getChokepointStatus({} as never, {});
    assert.equal(cachedResponse.chokepoints.length, 13, 'partial rows must survive the outer cache');
    assert.equal(cachedResponse.upstreamUnavailable, true);
    assert.equal(cachedResponse.chokepoints.find((row) => row.id === 'hormuz_strait')?.aisDisruptions, 1);

    await new Promise<void>((resolve) => setImmediate(resolve));
    const meta = JSON.parse(harness.values.get('seed-meta:supply_chain:chokepoints') || '{}');
    assert.deepEqual(meta.missingInputs, ['navigationalWarnings', 'transit']);
    assert.equal(meta.recordCount, 0);
    assert.equal(meta.uncoveredChokepoints?.length, 13);
  });

  it('reports global source outages as incomplete health coverage', async () => {
    const harness = redisHarness(async (url) => {
      if (url.includes('msi.nga.mil')) return new Response('unavailable', { status: 503 });
      if (url.startsWith('https://relay.test/ais/snapshot')) {
        return Response.json({
          density: [],
          disruptions: [],
          snapshotAt: Date.now(),
          status: { connected: true, vessels: 10, messages: 20, currentPositionReady: true },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    harness.values.set('supply_chain:transit-summaries:v1', JSON.stringify({
      summaries: completeTransitSummaries(),
    }));
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const response = await getChokepointStatus({} as never, {});

    assert.equal(response.chokepoints.length, 13);
    assert.equal(response.upstreamUnavailable, true);
    assert.ok(response.chokepoints.every((row) => row.transitSummary?.dataAvailable === true));
    assert.ok(response.chokepoints.every((row) => row.navigationalWarningsAvailable === false));
    assert.ok(response.chokepoints.every((row) => row.aisSnapshotAvailable === true));

    await new Promise<void>((resolve) => setImmediate(resolve));
    const meta = JSON.parse(harness.values.get('seed-meta:supply_chain:chokepoints') || '{}');
    assert.equal(meta.usableCount, 13);
    assert.deepEqual(meta.missingInputs, ['navigationalWarnings']);
    assert.equal(meta.recordCount, 0, 'health must count rows with complete source coverage');
    assert.equal(meta.uncoveredChokepoints?.length, 13);
  });

  it('reports complete health coverage for the live NGA response envelope', async () => {
    const harness = redisHarness(async (url) => {
      if (url.includes('msi.nga.mil')) {
        return Response.json({
          'broadcast-warn': [{
            msgYear: 2026,
            msgNumber: 321,
            navArea: 'P',
            subregion: '62',
            text: 'PERSIAN GULF. STRAIT OF HORMUZ. NAVIGATIONAL HAZARD.',
            issueDate: '021200Z SEP 2026',
            authority: 'NGA NAVSAFETY',
          }],
        });
      }
      if (url.startsWith('https://relay.test/ais/snapshot')) {
        return Response.json({
          density: [],
          disruptions: [],
          snapshotAt: Date.now(),
          status: { connected: true, vessels: 10, messages: 20, currentPositionReady: true },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    harness.values.set('supply_chain:transit-summaries:v1', JSON.stringify({
      summaries: completeTransitSummaries(),
    }));
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const response = await getChokepointStatus({} as never, {});

    assert.equal(response.chokepoints.length, 13);
    assert.equal(response.upstreamUnavailable, false);
    assert.ok(response.chokepoints.every((row) => row.navigationalWarningsAvailable === true));

    await new Promise<void>((resolve) => setImmediate(resolve));
    const meta = JSON.parse(harness.values.get('seed-meta:supply_chain:chokepoints') || '{}');
    assert.deepEqual(meta.missingInputs, []);
    assert.equal(meta.usableCount, 13);
    assert.equal(meta.recordCount, 13);
    assert.equal(meta.uncoveredChokepoints, undefined);
  });

  it('reads chokepoint warnings from the daily memoranda while the MSI API is in maintenance', async () => {
    const memoDir = new URL('./fixtures/nga-daily-memos/', import.meta.url);
    // Fixtures are "IN FORCE AS OF 061440Z NOV 26".
    Date.now = () => Date.UTC(2026, 10, 6, 20, 0);
    const harness = redisHarness(async (url) => {
      if (url.startsWith('https://msi.nga.mil/apology_objects/')) {
        return new Response(await readFile(new URL(url.slice(url.lastIndexOf('/') + 1), memoDir), 'utf8'));
      }
      if (url.includes('msi.nga.mil')) return new Response('MSI IS CURRENTLY UNDER MAINTENANCE', { status: 503 });
      if (url.startsWith('https://relay.test/ais/snapshot')) {
        return Response.json({
          density: [],
          disruptions: [],
          snapshotAt: Date.now(),
          status: { connected: true, vessels: 10, messages: 20, currentPositionReady: true },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    harness.values.set('supply_chain:transit-summaries:v1', JSON.stringify({
      summaries: completeTransitSummaries(),
    }));
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const response = await getChokepointStatus({} as never, {});

    assert.equal(response.chokepoints.length, 13);
    assert.equal(response.upstreamUnavailable, false);
    assert.ok(response.chokepoints.every((row) => row.navigationalWarningsAvailable === true));
    assert.equal(response.chokepoints.find((row) => row.id === 'hormuz_strait')?.activeWarnings, 1);
  });

  it('qualifies quiet rows that are missing from a partial transit payload', async () => {
    Date.now = () => Date.parse('2026-03-05T00:00:00.000Z');
    const harness = redisHarness(async (url) => {
      if (url.includes('msi.nga.mil')) return Response.json([]);
      if (url.startsWith('https://relay.test/ais/snapshot')) {
        return Response.json({
          density: [],
          disruptions: [],
          snapshotAt: Date.now(),
          status: { connected: true, vessels: 10, messages: 20, currentPositionReady: true },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    harness.values.set('supply_chain:transit-summaries:v1', JSON.stringify({
      summaries: {
        malacca_strait: {
          todayTotal: 4,
          todayTanker: 1,
          todayCargo: 2,
          todayOther: 1,
          wowChangePct: 0,
          riskLevel: '',
          incidentCount7d: 0,
          disruptionPct: 0,
          riskSummary: '',
          riskReportAction: '',
          dataAvailable: true,
        },
      },
    }));
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const response = await getChokepointStatus({} as never, {});

    assert.equal(response.chokepoints.find((row) => row.id === 'malacca_strait')?.description, 'No active disruptions');
    assert.match(
      response.chokepoints.find((row) => row.id === 'panama')?.description || '',
      /source coverage incomplete/,
    );
  });
  it('withholds legacy generated prose while preserving the captured risk observations', async () => {
    const capture = JSON.parse(await readFile('tests/fixtures/chokepoints-routing-advice-2026-09-10.json', 'utf8'));
    const harness = redisHarness(async (url) => { throw new Error(`unexpected fetch: ${url}`); });
    harness.values.set('supply_chain:chokepoints:v4', JSON.stringify(capture.body));
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const response = await getChokepointStatus({} as never, {});
    const expected = structuredClone(capture.body);
    for (const cp of expected.chokepoints) {
      cp.transitSummary.riskSummary = '';
      cp.transitSummary.riskReportAction = '';
      // The capture predates flowEstimate.latestDate; a cached response is
      // served with the field's empty default rather than without the field.
      if (cp.flowEstimate) cp.flowEstimate.latestDate = '';
      // Likewise for the AIS coverage flag and feed list.
      cp.aisCoverageGap = false;
    }
    expected.aisSources = [];
    assert.deepEqual(response, expected);
    assert.doesNotMatch(JSON.stringify(response), /REROUTE|50-80K|Salalah/);
  });

  it('maps the IMF PortWatch official figures onto the wire and carries absence as empty, not as a flag', async () => {
    const harness = redisHarness(async (url) => {
      if (url.includes('msi.nga.mil')) return Response.json([]);
      if (url.startsWith('https://relay.test/ais/snapshot')) return Response.json({
        density: [], disruptions: [], snapshotAt: Date.now(), status: { connected: true, vessels: 10, messages: 20, currentPositionReady: true },
      });
      throw new Error(`unexpected fetch: ${url}`);
    });
    const summaries = completeTransitSummaries();
    // Hormuz 2026-10-22: the relay counted 38 zone exits; PortWatch published 4.
    Object.assign(summaries.hormuz_strait!, {
      todayTotal: 38, todayTanker: 20, todayCargo: 10, todayOther: 8, wowChangePct: -10.3,
      officialLatestDate: '2026-10-18', officialLatestTotal: 4, officialAvg7d: 3.7,
      baselineAvgDaily: 87.4, baselineFrom: '2024-10-22', baselineTo: '2025-10-21',
    });
    // A chokepoint whose baseline query failed keeps its latest day.
    Object.assign(summaries.suez!, {
      officialLatestDate: '2026-10-18', officialLatestTotal: 35, officialAvg7d: 36.9,
      baselineAvgDaily: null, baselineFrom: null, baselineTo: null,
    });
    // Review on #9550: a short PortWatch history has a latest day but fewer
    // than 7 days, so no 7-day mean. It must stay absent, not become 0.
    Object.assign(summaries.taiwan_strait!, {
      officialLatestDate: '2026-10-18', officialLatestTotal: 6, officialAvg7d: null,
      baselineAvgDaily: 30, baselineFrom: '2024-10-22', baselineTo: '2025-10-21',
    });
    // A relay row written before the fields existed carries none of them.
    // (panama keeps the completeTransitSummaries shape untouched.)
    // A chokepoint PortWatch dropped this cycle: null official figures.
    Object.assign(summaries.kerch_strait!, {
      dataAvailable: false, todayTotal: null, todayTanker: null, todayCargo: null, todayOther: null, wowChangePct: 0,
      officialLatestDate: null, officialLatestTotal: null, officialAvg7d: null,
      baselineAvgDaily: null, baselineFrom: null, baselineTo: null,
    });
    harness.values.set('supply_chain:transit-summaries:v1', JSON.stringify({ summaries, fetchedAt: Date.now() }));
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const response = await getChokepointStatus({} as never, {});
    const row = (id: string) => response.chokepoints.find((cp) => cp.id === id)?.transitSummary;

    assert.deepEqual(
      [row('hormuz_strait')!].map(({ officialLatestDate, officialLatestTotal, officialAvg7d, baselineAvgDaily, baselineFrom, baselineTo, todayTotal }) => ({
        officialLatestDate, officialLatestTotal, officialAvg7d, baselineAvgDaily, baselineFrom, baselineTo, todayTotal,
      }))[0],
      {
        officialLatestDate: '2026-10-18', officialLatestTotal: 4, officialAvg7d: 3.7,
        baselineAvgDaily: 87.4, baselineFrom: '2024-10-22', baselineTo: '2025-10-21',
        todayTotal: 38,
      },
      'the relay count and the official figures travel side by side; the page chooses the official one',
    );
    assert.equal(row('taiwan_strait')?.officialLatestTotal, 6);
    assert.equal(row('taiwan_strait')?.officialAvg7d, undefined, 'a missing 7-day mean is absent on the wire, not 0');
    assert.equal(row('suez')?.officialLatestTotal, 35);
    assert.equal(row('suez')?.baselineAvgDaily, 0, 'a null baseline is the proto zero');
    assert.equal(row('suez')?.baselineFrom, '', 'with an empty window, which is the withhold signal');
    assert.equal(row('suez')?.baselineTo, '');
    for (const id of ['panama', 'kerch_strait']) {
      const ts = row(id)!;
      assert.equal(ts.officialLatestDate, '', `${id}: empty date is the withhold signal for the latest count`);
      assert.equal(ts.officialLatestTotal, 0);
      assert.equal(ts.officialAvg7d, undefined);
      assert.equal(ts.baselineAvgDaily, 0);
      assert.equal(ts.baselineFrom, '');
      assert.equal(ts.baselineTo, '');
    }
    assert.equal(row('kerch_strait')?.dataAvailable, false);
    assert.equal(row('panama')?.dataAvailable, true, 'a pre-field writer row is still covered');
  });

  it('withholds generated prose from old transit summaries before caching a fresh response', async () => {
    const capture = JSON.parse(await readFile('tests/fixtures/chokepoints-routing-advice-2026-09-10.json', 'utf8'));
    const original = capture.body.chokepoints.find((cp: { id: string }) => cp.id === 'hormuz_strait');
    const harness = redisHarness(async (url) => {
      if (url.includes('msi.nga.mil')) return Response.json([]);
      if (url.startsWith('https://relay.test/ais/snapshot')) return Response.json({
        density: [], disruptions: [], snapshotAt: Date.now(), status: { connected: true, vessels: 10, messages: 20, currentPositionReady: true },
      });
      throw new Error(`unexpected fetch: ${url}`);
    });
    const summaries = completeTransitSummaries();
    const cases = [original.transitSummary.riskReportAction, undefined, null, { route: 'Suez', cost: '$50-80K' }];
    for (const [index, advice] of cases.entries()) {
      Object.assign(summaries[CHOKEPOINTS[index]!.id]!, {
        riskSummary: advice, riskReportAction: advice, riskLevel: 'critical', incidentCount7d: 628,
        todayTotal: null, todayTanker: null, todayCargo: null, todayOther: null,
      });
    }
    harness.values.set('supply_chain:transit-summaries:v1', JSON.stringify({ summaries, fetchedAt: capture.retrievedAt }));
    globalThis.fetch = harness.fetchImpl as typeof fetch;

    const response = await getChokepointStatus({} as never, {});
    assert.equal(response.upstreamUnavailable, false);
    for (const cp of response.chokepoints.slice(0, cases.length)) {
      assert.equal(cp.transitSummary?.riskReportAction, '');
      assert.equal(cp.transitSummary?.riskSummary, '');
      assert.equal(cp.transitSummary?.riskLevel, 'critical');
      assert.equal(cp.transitSummary?.incidentCount7d, 628);
      assert.equal(cp.transitSummary?.todayCountsAvailable, false);
      assert.equal(cp.transitSummary?.dataAvailable, true);
    }
    const cached = harness.values.get('supply_chain:chokepoints:v4');
    assert.ok(cached, 'the fresh response must be written to the shared cache');
    assert.doesNotMatch(cached, /REROUTE|50-80K|Salalah/);
  });

  describe('chokepoints the active AIS feeds cannot see', () => {
    // A congestion event at Malacca, which the Pelyr feed does cover.
    const malaccaCongestion = {
      id: 'cp-malacca', name: 'Malacca Strait', type: 'chokepoint_congestion', lat: 2.5, lon: 101.5,
      severity: 'high', changePct: 40, windowHours: 6, darkShips: 0, vesselCount: 50, region: 'Malacca Strait', description: 'Malacca Strait congestion',
    };

    // Each call starts an hour later, past the vessel snapshot's in-memory cache.
    let clock = originalDateNow();
    async function statusFor(sources: string[] | undefined) {
      clock += 60 * 60_000;
      Date.now = () => clock;
      const harness = redisHarness(async (url) => {
        if (url.includes('msi.nga.mil')) return Response.json([]);
        if (url.startsWith('https://relay.test/ais/snapshot')) return Response.json({
          density: [], disruptions: [malaccaCongestion], snapshotAt: Date.now(),
          status: { connected: true, vessels: 10, messages: 20, currentPositionReady: true },
          ...(sources ? { sources } : {}),
        });
        throw new Error(`unexpected fetch: ${url}`);
      });
      const summaries = completeTransitSummaries();
      Object.assign(summaries.hormuz_strait!, {
        todayTotal: 0, todayTanker: 0, todayCargo: 0, todayOther: 0, wowChangePct: -10.3,
        officialLatestDate: '2026-12-20', officialLatestTotal: 4, officialAvg7d: 3.7,
      });
      harness.values.set('supply_chain:transit-summaries:v1', JSON.stringify({ summaries, fetchedAt: Date.now() }));
      globalThis.fetch = harness.fetchImpl as typeof fetch;
      const response = await getChokepointStatus({} as never, {});
      await new Promise<void>((resolve) => setImmediate(resolve));
      const meta = JSON.parse(harness.values.get('seed-meta:supply_chain:chokepoints') || '{}');
      return { response, meta, row: (id: string) => response.chokepoints.find((cp) => cp.id === id)! };
    }

    it('withholds the AIS figures for Hormuz, Suez and Bab el-Mandeb on a Pelyr-only feed', async () => {
      const { response, row } = await statusFor(['pelyr']);
      for (const id of ['hormuz_strait', 'suez', 'bab_el_mandeb']) {
        const cp = row(id);
        assert.equal(cp.aisCoverageGap, true, `${id}: flagged`);
        assert.equal(cp.aisSnapshotAvailable, false, `${id}: AIS fields fail closed for consumers that predate the flag`);
        assert.equal(cp.aisDisruptions, 0);
        assert.equal(cp.congestionLevel, '', `${id}: no "normal" congestion from an empty sea`);
        assert.equal(cp.transitSummary?.todayCountsAvailable, false, `${id}: no AIS transit count`);
        const { todayTotal, todayTanker, todayCargo, todayOther } = cp.transitSummary!;
        assert.deepEqual([todayTotal, todayTanker, todayCargo, todayOther], [0, 0, 0, 0], `${id}: no count from before the gap`);
        assert.match(cp.description, /No AIS coverage/);
      }
      const hormuz = row('hormuz_strait').transitSummary!;
      assert.equal(hormuz.officialLatestTotal, 4, 'PortWatch figures stay');
      assert.equal(hormuz.wowChangePct, -10.3, 'PortWatch week-on-week stays');
      assert.equal(hormuz.dataAvailable, true);

      const malacca = row('malacca_strait');
      assert.equal(malacca.aisCoverageGap, false);
      assert.equal(malacca.aisSnapshotAvailable, true);
      assert.equal(malacca.aisDisruptions, 1);
      assert.equal(malacca.congestionLevel, 'high');
      assert.equal(malacca.transitSummary?.todayCountsAvailable, true);
      assert.doesNotMatch(malacca.description, /No AIS coverage/);
      assert.equal(response.upstreamUnavailable, false, 'a known coverage gap is not an outage');
      assert.deepEqual(response.aisSources, ['pelyr'], 'callers learn which feeds to credit');
    });

    it('does not count a known coverage gap against source health', async () => {
      const { meta } = await statusFor(['pelyr']);
      assert.deepEqual(meta.missingInputs, []);
      assert.equal(meta.recordCount, 13);
      assert.equal(meta.uncoveredChokepoints, undefined);
    });

    for (const sources of [['aisstream'], ['pelyr', 'aisstream'], [], undefined]) {
      it(`reports coverage for sources ${JSON.stringify(sources)}`, async () => {
        const { response, row } = await statusFor(sources);
        assert.deepEqual(response.aisSources, sources ?? []);
        const cp = row('hormuz_strait');
        assert.equal(cp.aisCoverageGap, false);
        assert.equal(cp.aisSnapshotAvailable, true);
        assert.equal(cp.congestionLevel, 'normal');
        assert.equal(cp.transitSummary?.todayCountsAvailable, true);
        assert.doesNotMatch(cp.description, /No AIS coverage/);
      });
    }
  });

});
