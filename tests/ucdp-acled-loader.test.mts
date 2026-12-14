import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ensureHydrated, getHydratedData, __testing__ as bootstrapTesting } from '../src/services/bootstrap.ts';
import { fetchUcdpEvents } from '../src/services/conflict/index.ts';

const source = readFileSync(new URL('../src/app/data-loader.ts', import.meta.url), 'utf8');
const start = source.lastIndexOf('tasks.push((async () => {', source.indexOf('const wantsFullUcdpSet'));
const end = source.indexOf('})());', start) + '})());'.length;
const closure = source.slice(start, end)
  .replace('(this.ctx.panels[\'ucdp-events\'] as UcdpEventsPanel)', "this.ctx.panels['ucdp-events']")
  .replace(" as import('@/services/conflict').HydratedUcdpPayload | undefined", '')
  .replace('const { fetchUcdpEvents } = await conflictModPromise;', '');
const conflictStart = source.indexOf('const conflictsTask = (async () => {');
const conflictEnd = source.indexOf('tasks.push(conflictsTask.then(() => undefined));', conflictStart)
  + 'tasks.push(conflictsTask.then(() => undefined));'.length;
const conflictsBlock = source.slice(conflictStart, conflictEnd)
  .replace('const { fetchConflictEvents } = await conflictModPromise;', '');
const run = new Function('tasks', 'fetchConflictEvents', 'ingestConflictsForCountryData', 'fetchUcdpEvents', 'ensureHydrated', 'getHydratedData', 'dataFreshness',
  'let ucdpReceived, ucdpFromCache, ucdpSuperseded;\n' + conflictsBlock + '\n' + closure);
const dateMs = Date.parse('2026-09-16T00:00:00Z');
const type = 'UCDP_VIOLENCE_TYPE_STATE_BASED';

for (const mapEnabled of [false, true]) {
  for (const deaths of [0, 10]) {
    test(`overlapping ACLED and UCDP claims retain attribution and totals: map=${mapEnabled}, deaths=${deaths}`, async () => {
      const row = { id: 'ucdp-1', source_original: 'UCDP source report', latitude: 12, longitude: 24,
        date_start: '2026-09-16', deaths_best: deaths };
      const comparison = { id: 'acled-1', source: 'ACLED source report', lat: 12, lon: 24,
        time: new Date(dateMs), fatalities: deaths ? 12 : 0 };
      // Counts include rows beyond the capped panel projection; overlap must not subtract from them.
      const aggregates = {[type]: {count: 80, totalDeaths: deaths * 80}};
      const hydrated = {events: [row], aggregates};
      const intelligenceCache = {conflicts: [] as unknown[]};
      let rendered: unknown[] = [];
      let mapped: unknown[] = [];
      let ingested: unknown[] = [];
      let ensureCalls = 0;
      let discardCalls = 0;
      const tasks: Promise<void>[] = [];
      run.call({ucdpLoadGeneration: 0, ctx: {intelligenceCache, mapLayers: {ucdpEvents: mapEnabled},
        panels: {'ucdp-events': {setEvents: (...args: unknown[]) => {rendered = args;}}},
        map: {setUcdpEvents: (events: unknown[]) => {mapped = events;}}}, callbacks: {}},
      tasks, async () => ({events: [comparison], count: 1}), (events: unknown[]) => {ingested = events;},
      async (payload: unknown) => {
        assert.equal(payload, mapEnabled ? undefined : hydrated);
        return {success: true, data: [row], aggregates: mapEnabled ? undefined : aggregates};
      }, async (key: string) => {
        assert.equal(key, 'ucdpEvents');
        ensureCalls += 1;
        return hydrated;
      }, (key: string) => {
        assert.equal(key, 'ucdpEvents');
        discardCalls += 1;
        return undefined;
      }, {recordUpdate() {}, recordError() {assert.fail('unexpected loader failure');}});
      await Promise.all(tasks);
      assert.equal(ensureCalls, mapEnabled ? 0 : 1);
      assert.equal(discardCalls, mapEnabled ? 1 : 0);
      assert.deepEqual(intelligenceCache.conflicts, [comparison]);
      assert.deepEqual(ingested, [comparison]);
      assert.deepEqual(rendered, [[row], mapEnabled ? undefined : aggregates]);
      assert.deepEqual(mapped, mapEnabled ? [row] : []);
    });
  }
}

test('UCDP loading does not wait for ACLED', async () => {
  let rendered = false;
  const tasks: Promise<void>[] = [];
  run.call({ucdpLoadGeneration: 0, ctx: {intelligenceCache: {}, mapLayers: {ucdpEvents: false},
    panels: {'ucdp-events': {setEvents: () => {rendered = true;}}}}, callbacks: {}},
  tasks, () => new Promise(() => {}), () => {}, async () => ({success: true, data: [], aggregates: {[type]: {count: 0, totalDeaths: 0}}}),
  async () => ({aggregates: {[type]: {count: 0, totalDeaths: 0}}}),
  () => undefined,
  {recordUpdate() {}, recordError() {assert.fail('unexpected loader failure');}});
  await tasks[1];
  assert.equal(rendered, true);
});

test('dashboard refreshes stay on the CDN-shielded UCDP projection when the map layer is off (#12508)', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; credentials: RequestCredentials | undefined }> = [];
  const protoEvent = {
    id: 'ucdp-proj-1',
    dateStart: dateMs,
    dateEnd: dateMs,
    location: { latitude: 15.5, longitude: 32.5 },
    hasPreciseLocation: true,
    locationName: 'Khartoum',
    country: 'Sudan',
    sideA: 'Government of Sudan',
    sideB: 'RSF',
    deathsBest: 14,
    deathsLow: 10,
    deathsHigh: 20,
    violenceType: type,
    sourceOriginal: 'Reuters',
  };
  const aggregates = { [type]: { count: 412, totalDeaths: 5200 } };
  const refreshedAggregates = { [type]: { count: 418, totalDeaths: 5240 } };

  bootstrapTesting.resetBootstrapForTests();
  bootstrapTesting.seedHydrationCacheForTests({
    ucdpEvents: { events: [protoEvent], aggregates },
  });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, credentials: init?.credentials });
    if (url.includes('/api/bootstrap?keys=ucdpEvents&public=1')) {
      return new Response(JSON.stringify({
        data: { ucdpEvents: { events: [protoEvent], aggregates: refreshedAggregates } },
        missing: [],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`unexpected fetch to ${url}`);
  }) as typeof fetch;

  try {
    const renderedCalls: unknown[][] = [];
    const runOnce = async () => {
      const tasks: Promise<void>[] = [];
      const ctx = {
        intelligenceCache: {},
        mapLayers: { ucdpEvents: false },
        panels: { 'ucdp-events': { setEvents: (...args: unknown[]) => { renderedCalls.push(args); } } },
        map: { setUcdpEvents: () => { assert.fail('map layer is off; setUcdpEvents must not be called'); } },
      };
      run.call(
        { ucdpLoadGeneration: 0, ctx, callbacks: {}, showColdLoadError() {} },
        tasks,
        async () => ({ events: [], count: 0 }),
        () => {},
        fetchUcdpEvents,
        ensureHydrated,
        getHydratedData,
        { recordUpdate() {}, recordError(src: string, err: string) { assert.fail(`${src}: ${err}`); } },
      );
      await Promise.all(tasks);
    };

    // First load consumes the slow-tier hydration cache with zero network requests.
    await runOnce();
    assert.equal(requests.length, 0);
    assert.deepEqual(renderedCalls[0]?.[1], aggregates);

    // Second load (15-min refresh) re-reads the projection via the public bootstrap URL, never list-ucdp-events.
    await runOnce();
    assert.equal(requests.length, 1);
    assert.match(requests[0]!.url, /\/api\/bootstrap\?keys=ucdpEvents&public=1$/);
    assert.equal(requests[0]!.credentials, 'omit');
    assert.deepEqual(renderedCalls[1]?.[1], refreshedAggregates);
  } finally {
    globalThis.fetch = originalFetch;
    bootstrapTesting.resetBootstrapForTests();
  }
});

test('full-feed path discards boot projection so disabling the map layer later fetches fresh projection', async () => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  const bootEvent = {
    id: 'ucdp-boot-stale',
    dateStart: dateMs,
    dateEnd: dateMs,
    location: { latitude: 15.5, longitude: 32.5 },
    hasPreciseLocation: true,
    locationName: 'Khartoum',
    country: 'Sudan',
    sideA: 'Government of Sudan',
    sideB: 'RSF',
    deathsBest: 1,
    deathsLow: 1,
    deathsHigh: 1,
    violenceType: type,
    sourceOriginal: 'Reuters',
  };
  const freshAggregates = { [type]: { count: 500, totalDeaths: 6000 } };

  bootstrapTesting.resetBootstrapForTests();
  bootstrapTesting.seedHydrationCacheForTests({
    ucdpEvents: { events: [bootEvent], aggregates: { [type]: { count: 1, totalDeaths: 1 } } },
  });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push(url);
    if (url.includes('/api/bootstrap?keys=ucdpEvents&public=1')) {
      return new Response(JSON.stringify({
        data: { ucdpEvents: { events: [{ ...bootEvent, id: 'ucdp-fresh' }], aggregates: freshAggregates } },
        missing: [],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`unexpected fetch to ${url}`);
  }) as typeof fetch;

  try {
    const renderedCalls: unknown[][] = [];
    const runWithLayer = async (mapEnabled: boolean) => {
      const tasks: Promise<void>[] = [];
      const ctx = {
        intelligenceCache: {},
        mapLayers: { ucdpEvents: mapEnabled },
        panels: { 'ucdp-events': { setEvents: (...args: unknown[]) => { renderedCalls.push(args); } } },
        map: { setUcdpEvents: () => {} },
      };
      run.call(
        { ucdpLoadGeneration: 0, ctx, callbacks: {}, showColdLoadError() {} },
        tasks,
        async () => ({ events: [], count: 0 }),
        () => {},
        mapEnabled
          ? async () => ({ success: true, data: [{ id: 'full-1' }], fromCache: false, exposure: { source: 'full-feed', events: [] }, aggregates: undefined })
          : fetchUcdpEvents,
        ensureHydrated,
        getHydratedData,
        { recordUpdate() {}, recordError(src: string, err: string) { assert.fail(`${src}: ${err}`); } },
      );
      await Promise.all(tasks);
    };

    // Map layer starts on: full-feed path discards the boot projection.
    await runWithLayer(true);
    assert.equal(requests.length, 0);

    // Later, user turns the map layer off: refresh must fetch fresh projection, not the discarded boot snapshot.
    await runWithLayer(false);
    assert.equal(requests.length, 1);
    assert.match(requests[0]!, /\/api\/bootstrap\?keys=ucdpEvents&public=1$/);
    assert.deepEqual(renderedCalls[1]?.[1], freshAggregates);
  } finally {
    globalThis.fetch = originalFetch;
    bootstrapTesting.resetBootstrapForTests();
  }
});

test('missing or empty projection falls back to full RPC without leaking projection aggregates (#12508)', async () => {
  const originalFetch = globalThis.fetch;
  const fullEvent = {
    id: 'ucdp-rpc-1',
    dateStart: dateMs,
    dateEnd: dateMs,
    location: { latitude: 15.5, longitude: 32.5 },
    hasPreciseLocation: true,
    locationName: 'Khartoum',
    country: 'Sudan',
    sideA: 'Government of Sudan',
    sideB: 'RSF',
    deathsBest: 7,
    deathsLow: 5,
    deathsHigh: 9,
    violenceType: type,
    sourceOriginal: 'Reuters',
  };
  let rpcCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/api/conflict/v1/list-ucdp-events')) {
      rpcCalls += 1;
      return new Response(JSON.stringify({ events: [fullEvent], candidateVersion: '26.0.10' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch to ${url}`);
  }) as typeof fetch;

  try {
    const result = await fetchUcdpEvents({
      events: [],
      pagination: undefined,
      candidateVersion: '',
      aggregates: { [type]: { count: 999, totalDeaths: 9999 } },
    });
    assert.equal(rpcCalls, 1);
    assert.equal(result.success, true);
    assert.equal(result.exposure.source, 'full-feed');
    assert.equal(result.aggregates, undefined, 'full-feed fallback must not carry rejected projection aggregates');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
