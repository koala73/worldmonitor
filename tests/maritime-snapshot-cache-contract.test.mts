import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterEach, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, type PluginBuild } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const originalNow = Date.now;
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

type SnapshotResponse = {
  dataAvailable: boolean;
  fetchedAt: number;
  snapshot?: {
    sequence: number;
    status: { connected: boolean; vessels: number; messages: number };
    disruptions: never[];
    densityZones: never[];
    candidateReports: Array<{
      mmsi: string;
      name: string;
      lat: number;
      lon: number;
      shipType: number;
      heading: number;
      speed: number;
      course: number;
      timestamp: number;
    }>;
  };
};

type RuntimeGlobals = typeof globalThis & {
  __maritimeQueue?: Array<SnapshotResponse | Promise<SnapshotResponse>>;
  __maritimeRequests?: boolean[];
  __maritimePersistent?: Map<string, { data: unknown; updatedAt: number }>;
  __maritimeFreshnessUpdates?: number[];
};

const runtime = globalThis as RuntimeGlobals;
let bundledSource = '';

function response(sequence: number, candidates = false): SnapshotResponse {
  return {
    dataAvailable: true,
    fetchedAt: Date.now(),
    snapshot: {
      sequence,
      status: { connected: true, vessels: candidates ? 1 : 0, messages: sequence },
      disruptions: [],
      densityZones: [],
      candidateReports: candidates
        ? [{
          mmsi: '123456789', name: 'Test Vessel', lat: 25, lon: 55,
          shipType: 35, heading: 90, speed: 12, course: 91, timestamp: sequence,
        }]
        : [],
    },
  };
}

function maritimeStubs() {
  return {
    name: 'maritime-cache-runtime-stubs',
    setup(builder: PluginBuild) {
      builder.onResolve({ filter: /^@\/utils$/ }, () => ({
        path: resolve(root, 'src/utils/circuit-breaker.ts'),
      }));
      for (const [filter, path] of [
        [/services\/generated-rpc-clients$/, 'stub:rpc'],
        [/services\/rpc-client$/, 'stub:rpc-base'],
        [/services\/persistent-cache$/, 'stub:persistent'],
        [/\.\.\/data-freshness$/, 'stub:freshness'],
        [/\.\.\/runtime-config$/, 'stub:runtime-config'],
        [/\.\.\/runtime$/, 'stub:runtime'],
      ] as const) {
        builder.onResolve({ filter }, () => ({ path, namespace: 'maritime-stub' }));
      }
      builder.onLoad({ filter: /.*/, namespace: 'maritime-stub' }, (args) => {
        if (args.path === 'stub:rpc') {
          return { loader: 'js', contents: `
            export class MaritimeServiceClient {
              async getVesselSnapshot(request) {
                globalThis.__maritimeRequests.push(request.includeCandidates);
                const value = globalThis.__maritimeQueue.shift();
                if (!value) throw new Error('Missing maritime fixture');
                return value;
              }
            }
          ` };
        }
        if (args.path === 'stub:rpc-base') {
          return { loader: 'js', contents: `export function getRpcBaseUrl() { return 'https://test.invalid'; }` };
        }
        if (args.path === 'stub:persistent') {
          return { loader: 'js', contents: `
            export async function getPersistentCache(key) { return globalThis.__maritimePersistent.get(key) ?? null; }
            export async function setPersistentCache(key, data) { globalThis.__maritimePersistent.set(key, { data, updatedAt: Date.now() }); }
            export async function deletePersistentCache(key) { globalThis.__maritimePersistent.delete(key); }
            export async function deletePersistentCacheByPrefix(prefix) {
              for (const key of globalThis.__maritimePersistent.keys()) if (key.startsWith(prefix)) globalThis.__maritimePersistent.delete(key);
            }
          ` };
        }
        if (args.path === 'stub:freshness') {
          return { loader: 'js', contents: `export const dataFreshness = { recordUpdate(_source, count) { globalThis.__maritimeFreshnessUpdates?.push(count); } };` };
        }
        if (args.path === 'stub:runtime-config') {
          return { loader: 'js', contents: `export function isFeatureAvailable() { return true; }` };
        }
        return { loader: 'js', contents: `export function startSmartPollLoop() { return { stop() {} }; }` };
      });
      builder.onLoad({ filter: /src\/services\/maritime\/index\.ts$/ }, (args) => ({
        loader: 'ts',
        contents: `${readFileSync(args.path, 'utf8')}\nexport { fetchSnapshotPayload, pollSnapshot, snapshotBreaker as testBreaker };`,
      }));
    },
  };
}

type Harness = {
  fetchSnapshotPayload(includeCandidates: boolean): Promise<{ sequence: number } | null>;
  pollSnapshot(force?: boolean): Promise<void>;
  registerAisCallback(callback: (data: { mmsi: string }) => void): Promise<void>;
  initAisStream(): void;
  getAisStatus(): { connected: boolean; vessels: number; messages: number };
  fetchAisSignals(): Promise<{ disruptions: unknown[]; density: unknown[] }>;
  unregisterAisCallback(callback: (data: { mmsi: string }) => void): void;
  disconnectAisStream(): void;
};

before(async () => {
  const result = await build({
    stdin: {
      contents: `export { fetchSnapshotPayload, pollSnapshot, registerAisCallback, unregisterAisCallback, initAisStream, getAisStatus, fetchAisSignals, getAisCandidateDataState, disconnectAisStream, testBreaker } from './src/services/maritime/index.ts';`,
      loader: 'ts',
      resolveDir: root,
      sourcefile: 'maritime-cache-runtime-entry.ts',
    },
    bundle: true,
    define: { 'import.meta.env': '{"VITE_ENABLE_AIS":"true","DEV":false}' },
    format: 'esm',
    logLevel: 'silent',
    platform: 'node',
    target: 'node20',
    write: false,
    plugins: [maritimeStubs()],
  });
  bundledSource = result.outputFiles[0]?.text ?? '';
  assert.ok(bundledSource);
});

afterEach(() => {
  Date.now = originalNow;
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
  delete runtime.__maritimeQueue;
  delete runtime.__maritimeRequests;
  delete runtime.__maritimePersistent;
  delete runtime.__maritimeFreshnessUpdates;
});

function setup(queue: Array<SnapshotResponse | Promise<SnapshotResponse>>): void {
  runtime.__maritimeQueue = [...queue];
  runtime.__maritimeRequests = [];
  runtime.__maritimePersistent = new Map();
  runtime.__maritimeFreshnessUpdates = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
}

async function loadHarness(): Promise<Harness> {
  return import(`data:text/javascript;base64,${Buffer.from(bundledSource).toString('base64')}#${Math.random()}`) as Promise<Harness>;
}

async function settleBackgroundWork(): Promise<void> {
  await new Promise<void>((resolveWait) => setImmediate(resolveWait));
  await new Promise<void>((resolveWait) => setImmediate(resolveWait));
}

test('maritime snapshots keep explicit cache policy contracts', () => {
  const source = readFileSync(new URL('../src/services/maritime/index.ts', import.meta.url), 'utf8');
  const start = source.indexOf('async function fetchSnapshotPayload');
  const end = source.indexOf('// ---- Callback Emission ----', start);
  const fn = source.slice(start, end);
  assert.match(fn, /cacheKey: includeCandidates \? 'candidates' : 'density'/);
  assert.match(fn, /shouldCache: \(result\) => result\.dataAvailable && result\.snapshot !== undefined && \(!includeCandidates \|\| !result\.positionsWithheld\)/);
  assert.match(fn, /evictOnRefreshFailure: includeCandidates/);
  assert.match(fn, /persist: !includeCandidates/);
});

test('a density sequence does not suppress the first candidate snapshot', async () => {
  setup([response(7), response(7, true)]);
  const harness = await loadHarness();
  await harness.pollSnapshot(true);

  const delivered: string[] = [];
  const callback = (data: { mmsi: string }) => delivered.push(data.mmsi);
  harness.registerAisCallback(callback);
  await settleBackgroundWork();

  assert.deepEqual(runtime.__maritimeRequests, [false, true]);
  assert.deepEqual(delivered, ['123456789']);
  harness.unregisterAisCallback(callback);
  harness.disconnectAisStream();
});

// #8634: the density layer starts polling before the military layer registers,
// and polling used to fetch candidates only at the next 5-minute tick.
test('the first callback fetches candidates immediately when polling already runs', async () => {
  setup([response(7), response(8, true)]);
  const harness = await loadHarness();
  harness.initAisStream();
  await settleBackgroundWork();
  assert.deepEqual(runtime.__maritimeRequests, [false]);

  const delivered: string[] = [];
  const callback = (data: { mmsi: string }) => delivered.push(data.mmsi);
  await harness.registerAisCallback(callback);

  assert.deepEqual(runtime.__maritimeRequests, [false, true]);
  assert.deepEqual(delivered, ['123456789'], 'registration resolves after the first candidates are delivered');

  const secondCallback = () => {};
  await harness.registerAisCallback(secondCallback);
  assert.deepEqual(runtime.__maritimeRequests, [false, true], 'later callbacks share the running candidate poll');
  harness.unregisterAisCallback(secondCallback);
  harness.unregisterAisCallback(callback);
  harness.disconnectAisStream();
});

test('a density poll that finishes after a newer candidate poll does not overwrite shared status', async () => {
  let releaseDensity!: (value: SnapshotResponse) => void;
  const pendingDensity = new Promise<SnapshotResponse>((resolveResponse) => { releaseDensity = resolveResponse; });
  setup([pendingDensity, response(9, true)]);
  const harness = await loadHarness();
  harness.initAisStream();
  await settleBackgroundWork();

  const callback = () => {};
  await harness.registerAisCallback(callback);
  assert.equal(harness.getAisStatus().messages, 9);

  releaseDensity(response(7));
  await settleBackgroundWork();

  assert.equal(harness.getAisStatus().messages, 9, 'the older density response must not replace newer status');
  harness.unregisterAisCallback(callback);
  harness.disconnectAisStream();
});

test('a candidate response does not advance the watermark after its callback is removed', async () => {
  let releaseResponse!: (value: SnapshotResponse) => void;
  const pendingResponse = new Promise<SnapshotResponse>((resolveResponse) => {
    releaseResponse = resolveResponse;
  });
  setup([pendingResponse]);
  const harness = await loadHarness();

  const firstDelivered: string[] = [];
  const firstCallback = (data: { mmsi: string }) => firstDelivered.push(data.mmsi);
  harness.registerAisCallback(firstCallback);
  await settleBackgroundWork();
  harness.unregisterAisCallback(firstCallback);
  releaseResponse(response(9, true));
  await settleBackgroundWork();

  const secondDelivered: string[] = [];
  const secondCallback = (data: { mmsi: string }) => secondDelivered.push(data.mmsi);
  harness.registerAisCallback(secondCallback);
  await harness.pollSnapshot(true);

  assert.deepEqual(firstDelivered, []);
  assert.deepEqual(secondDelivered, ['123456789']);
  assert.deepEqual(runtime.__maritimeRequests, [true]);
  harness.unregisterAisCallback(secondCallback);
  harness.disconnectAisStream();
});

test('a callback that unregisters during delivery resets the candidate watermark', async () => {
  setup([response(10, true)]);
  const harness = await loadHarness();

  const firstDelivered: string[] = [];
  const firstCallback = (data: { mmsi: string }) => {
    firstDelivered.push(data.mmsi);
    harness.unregisterAisCallback(firstCallback);
  };
  harness.registerAisCallback(firstCallback);
  await settleBackgroundWork();

  const secondDelivered: string[] = [];
  const secondCallback = (data: { mmsi: string }) => secondDelivered.push(data.mmsi);
  harness.registerAisCallback(secondCallback);
  await harness.pollSnapshot(true);

  assert.deepEqual(firstDelivered, ['123456789']);
  assert.deepEqual(secondDelivered, ['123456789']);
  assert.deepEqual(runtime.__maritimeRequests, [true]);
  harness.unregisterAisCallback(secondCallback);
  harness.disconnectAisStream();
});

test('a degraded candidate refresh cannot pin the stale candidate entry', async () => {
  let now = 1_000_000;
  Date.now = () => now;
  setup([
    response(1, true),
    { dataAvailable: false, fetchedAt: 0, snapshot: undefined },
    response(2, true),
  ]);
  const harness = await loadHarness();

  assert.equal((await harness.fetchSnapshotPayload(true))?.sequence, 1);
  now += 11 * 60 * 1000;
  assert.equal((await harness.fetchSnapshotPayload(true))?.sequence, 1, 'stale data is returned while refresh runs');
  await settleBackgroundWork();

  assert.equal((await harness.fetchSnapshotPayload(true))?.sequence, 2, 'degraded refresh must evict the stale candidate entry');
  assert.deepEqual(runtime.__maritimeRequests, [true, true, true]);
});

function deferredSnapshot() {let resolve!: (v:SnapshotResponse)=>void,reject!: (e:Error)=>void;const promise=new Promise<SnapshotResponse>((ok,bad)=>{resolve=ok;reject=bad;});return {promise,resolve,reject};}
test('candidate confirmation is current only for accepted live empty and expires at existing freshness limit',async()=>{
 let now=1791296400000;Date.now=()=>now;setup([response(1)]);const h=await loadHarness() as any;const callback=()=>{};await h.registerAisCallback(callback);assert.equal(h.getAisCandidateDataState().mode,'live');now+=6*60*1000+1;assert.equal(h.getAisCandidateDataState().mode,'unavailable');h.unregisterAisCallback(callback);h.disconnectAisStream();
});
test('dataAvailable false with a snapshot preserves callback admission but cannot confirm absence',async()=>{
 setup([{...response(1,true),dataAvailable:false}]);const h=await loadHarness() as any;const delivered:string[]=[];const callback=(p:any)=>delivered.push(p.mmsi);await h.registerAisCallback(callback);assert.deepEqual(delivered,['123456789']);assert.equal(h.getAisCandidateDataState().mode,'unavailable');h.unregisterAisCallback(callback);h.disconnectAisStream();
});
test('density-only success cannot restore failed candidate evidence',async()=>{
 const fail=deferredSnapshot();setup([response(1),fail.promise,response(2)]);const h=await loadHarness() as any;await h.pollSnapshot(true);const callback=()=>{};const first=h.registerAisCallback(callback);await settleBackgroundWork();fail.reject(Error('fixture candidate failed'));await first;assert.equal(h.getAisCandidateDataState().mode,'unavailable');h.unregisterAisCallback(callback);await h.pollSnapshot(true);assert.equal(h.getAisCandidateDataState().mode,'unavailable');h.disconnectAisStream();
});
test('older candidate success after newer failure cannot certify zero while callbacks still deliver unchanged',async()=>{
 const old=deferredSnapshot(),recent=deferredSnapshot();setup([old.promise,recent.promise]);const h=await loadHarness() as any;const delivered:string[]=[];const callback=(p:any)=>delivered.push(p.mmsi);const first=h.registerAisCallback(callback);await settleBackgroundWork();const second=h.pollSnapshot(true);await settleBackgroundWork();recent.reject(Error('newer fixture failed'));await second;old.resolve(response(9,true));await first;assert.deepEqual(delivered,['123456789']);assert.equal(h.getAisCandidateDataState().mode,'unavailable');h.unregisterAisCallback(callback);h.disconnectAisStream();
});
test('duplicate or older sequence cannot renew candidate confirmation; later accepted sequence recovers',async()=>{
 let now=1791296400000;Date.now=()=>now;setup([response(7),response(7),response(6),response(8)]);const h=await loadHarness() as any;const callback=()=>{};await h.registerAisCallback(callback);assert.equal(h.getAisCandidateDataState().mode,'live');for(const expected of ['unavailable','unavailable','live']){h.testBreaker.clearCache();await settleBackgroundWork();now+=1000;await h.pollSnapshot(true);assert.equal(h.getAisCandidateDataState().mode,expected);}h.unregisterAisCallback(callback);assert.equal(h.getAisCandidateDataState().mode,'unavailable');h.disconnectAisStream();
});
test('cached candidate sample cannot be upgraded by a density live read or new callback lifecycle',async()=>{
 setup([response(7)]);const h=await loadHarness() as any;const callback=()=>{};await h.registerAisCallback(callback);assert.equal(h.getAisCandidateDataState().mode,'live');h.unregisterAisCallback(callback);await h.registerAisCallback(callback);assert.equal(h.getAisCandidateDataState().mode,'cached');assert.equal(h.getAisCandidateDataState().timestamp,null);h.disconnectAisStream();assert.equal(h.getAisCandidateDataState().mode,'unavailable');h.unregisterAisCallback(callback);
});

for (const sequence of [0, null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
  test(`unknown candidate sequence ${String(sequence)} cannot confirm absence or suppress callback delivery`, async () => {
    let now = 1791296400000;
    Date.now = () => now;
    const samples = [response(sequence as number, true), response(sequence as number, true), response(1, true)];
    samples.forEach((sample, index) => { sample.snapshot!.candidateReports[0]!.timestamp = now + index * 1000; });
    setup(samples);
    const h = await loadHarness() as any;
    const delivered: string[] = [];
    const callback = (p: { mmsi: string }) => delivered.push(p.mmsi);
    await h.registerAisCallback(callback);
    assert.deepEqual(h.getAisCandidateDataState(), { mode: 'unavailable', timestamp: null, offline: false });
    assert.deepEqual(delivered, ['123456789']);
    h.testBreaker.clearCache();
    await settleBackgroundWork();
    now += 1000;
    await h.pollSnapshot(true);
    assert.deepEqual(h.getAisCandidateDataState(), { mode: 'unavailable', timestamp: null, offline: false });
    const repeatedDeliveries = sequence === 0 ? 2 : 1;
    assert.equal(delivered.length, repeatedDeliveries, 'retain existing callback watermark policy');
    h.testBreaker.clearCache();
    await settleBackgroundWork();
    now += 1000;
    await h.pollSnapshot(true);
    if (sequence === 0 || sequence === null) {
      assert.deepEqual(h.getAisCandidateDataState(), { mode: 'live', timestamp: now, offline: false });
      assert.equal(delivered.length, repeatedDeliveries + 1);
    } else {
      assert.equal(h.getAisCandidateDataState().mode, 'unavailable', 'invalid callback watermark must not be reset by metadata');
      assert.equal(delivered.length, repeatedDeliveries);
    }
    h.unregisterAisCallback(callback);
    assert.equal(h.getAisCandidateDataState().mode, 'unavailable');
    h.disconnectAisStream();
    assert.equal(h.getAisCandidateDataState().mode, 'unavailable');
  });
}

function responseWithSignals(): SnapshotResponse {
  const withSignals = response(7);
  Object.assign(withSignals.snapshot!, {
    densityZones: [{ id: 'z', name: 'Zone', location: { latitude: 1, longitude: 1 }, intensity: 1, deltaPct: 0, shipsPerDay: 5, note: '' }],
  });
  return withSignals;
}

test('density and disruptions from before an AIS outage are not handed out as current (#11665)', async () => {
  setup([responseWithSignals(), { dataAvailable: false, fetchedAt: 0 }, { dataAvailable: false, fetchedAt: 0 }]);
  const harness = await loadHarness();
  await harness.pollSnapshot(true);
  assert.equal((await harness.fetchAisSignals()).density.length, 1);

  await settleBackgroundWork();
  const later = originalNow() + 16 * 60_000;
  Date.now = () => later;
  assert.deepEqual(await harness.fetchAisSignals(), { disruptions: [], density: [] });
  assert.equal(harness.getAisStatus().connected, false);
  harness.disconnectAisStream();
});

test('copied arrays expire with the snapshot, not with the last cached poll', async () => {
  const unavailable = { dataAvailable: false, fetchedAt: 0 };
  setup([responseWithSignals(), unavailable, unavailable, unavailable, unavailable, unavailable, unavailable]);
  const harness = await loadHarness();
  await harness.pollSnapshot(true);
  for (const minutes of [5, 10]) {
    Date.now = () => originalNow() + minutes * 60_000;
    await harness.pollSnapshot(true);
    await settleBackgroundWork();
  }
  assert.equal((await harness.fetchAisSignals()).density.length, 1, 'still inside the serve limit');
  Date.now = () => originalNow() + 15.2 * 60_000;
  await harness.pollSnapshot(true);
  await settleBackgroundWork();
  assert.deepEqual(await harness.fetchAisSignals(), { disruptions: [], density: [] });
  harness.disconnectAisStream();
});

test('a cancelled poll leaves the connection status and candidate state alone', async () => {
  const pending = deferredSnapshot();
  setup([response(7, true), pending.promise]);
  const h = await loadHarness() as any;
  const callback = () => {};
  await h.registerAisCallback(callback);
  assert.equal(h.getAisStatus().connected, true);
  assert.equal(h.getAisCandidateDataState().mode, 'live');

  h.testBreaker.clearCache();
  const controller = new AbortController();
  const poll = h.pollSnapshot(true, controller.signal);
  await settleBackgroundWork();
  controller.abort();
  pending.reject(new DOMException('aborted', 'AbortError'));
  await poll;

  assert.equal(h.getAisStatus().connected, true, 'cancelling says nothing about the feed');
  assert.equal(h.getAisCandidateDataState().mode, 'live');
  h.unregisterAisCallback(callback);
  h.disconnectAisStream();
});

test('an older in-flight poll resolving after a newer failed poll cannot revive cleared status', async () => {
  const older = deferredSnapshot();
  const newer = deferredSnapshot();
  setup([older.promise, newer.promise]);
  const h = await loadHarness() as any;
  const first = h.pollSnapshot(true);
  await settleBackgroundWork();
  const second = h.pollSnapshot(true);
  await settleBackgroundWork();
  newer.reject(new Error('outage'));
  await second;
  assert.equal(h.getAisStatus().connected, false);
  older.resolve(responseWithSignals());
  await first;
  assert.equal(h.getAisStatus().connected, false, 'stale pre-outage poll must not overwrite newer failure');
  assert.deepEqual(await h.fetchAisSignals(), { disruptions: [], density: [] });
  h.disconnectAisStream();
});

test('a server-aged snapshot expires against its upstream snapshotAt instead of compounding client TTL', async () => {
  const baseNow = originalNow();
  let now = baseNow;
  Date.now = () => now;
  const aged = responseWithSignals();
  aged.fetchedAt = baseNow - 9 * 60_000;
  setup([aged, { dataAvailable: false, fetchedAt: 0 }, { dataAvailable: false, fetchedAt: 0 }]);
  const h = await loadHarness();
  await h.pollSnapshot(true);
  assert.equal((await h.fetchAisSignals()).density.length, 1);
  // 7 minutes later -> 16 minutes past upstream fetchedAt (exceeds 15m serve limit)
  now = baseNow + 7 * 60_000;
  await h.pollSnapshot(true);
  await settleBackgroundWork();
  assert.deepEqual(await h.fetchAisSignals(), { disruptions: [], density: [] });
  h.disconnectAisStream();
});

// A desktop app with an API-scope key, or a browser with a tester cookie,
// gets a connected snapshot with positions withheld. Its empty report list is
// not evidence that no ships are present, and it must not be cached for the
// next caller that can receive positions.
test('a withheld candidate snapshot is not cached and cannot suppress later recovery', async () => {
  const withheld = { ...response(5), positionsWithheld: true } as SnapshotResponse;
  setup([withheld, response(5, true)]);
  const h = await loadHarness() as any;
  const delivered: string[] = [];
  const callback = (p: { mmsi: string }) => delivered.push(p.mmsi);
  await h.registerAisCallback(callback);
  assert.deepEqual(h.getAisCandidateDataState(), { mode: 'unavailable', timestamp: null, offline: false });
  assert.equal(h.getAisStatus().connected, true, 'aggregate status still refreshes');
  await settleBackgroundWork();
  // No manual clearCache(): the withheld reply must not have been cached.
  await h.pollSnapshot(true);
  assert.deepEqual(delivered, ['123456789'], 'the same sequence delivered later is not suppressed by the withheld one');
  assert.equal(h.getAisCandidateDataState().mode, 'live');
  assert.deepEqual(runtime.__maritimeRequests, [true, true]);
  assert.equal(runtime.__maritimePersistent?.size, 0, 'position-bearing candidate snapshots are never written to persistent storage');
  h.unregisterAisCallback(callback);
  h.disconnectAisStream();
});

test('density snapshots still persist to IndexedDB while candidate snapshots stay memory-only', async () => {
  setup([response(1, false), response(2, true)]);
  const h = await loadHarness();
  await h.fetchSnapshotPayload(false);
  await h.fetchSnapshotPayload(true);
  await settleBackgroundWork();
  const keys = [...(runtime.__maritimePersistent?.keys() ?? [])];
  assert.ok(keys.some((k) => k.endsWith(':density')), `expected density key in persistent cache, got ${JSON.stringify(keys)}`);
  assert.equal(keys.some((k) => k.endsWith(':candidates')), false, `candidate positions must never persist, got ${JSON.stringify(keys)}`);
});

test('cached fallback polls do not stamp dataFreshness or extend signals past SNAPSHOT_MAX_SERVE_AGE_MS', async () => {
  const baseNow = originalNow();
  let now = baseNow;
  Date.now = () => now;
  const unavailable = { dataAvailable: false, fetchedAt: 0 };
  setup([responseWithSignals(), unavailable, unavailable, unavailable]);
  const harness = await loadHarness();

  await harness.pollSnapshot(true);
  assert.equal(runtime.__maritimeFreshnessUpdates?.length, 1, 'live snapshot records freshness once');

  // At 10m the breaker serves cached density; must not record a live freshness update.
  now = baseNow + 10 * 60_000;
  await harness.pollSnapshot(true);
  await settleBackgroundWork();
  assert.equal(runtime.__maritimeFreshnessUpdates?.length, 1, 'cached fallback must not stamp dataFreshness');

  // At 15.5m (only 5.5m after lastPollAt, still inside 6m SNAPSHOT_STALE_MS), upstream serve limit has expired.
  now = baseNow + 15.5 * 60_000;
  assert.equal(harness.getAisStatus().connected, false, 'expired cached snapshot must not read connected');
  assert.deepEqual(await harness.fetchAisSignals(), { disruptions: [], density: [] });
  harness.disconnectAisStream();
});

test('overlapping forced poll finishing early does not let a non-forced poll bypass an earlier in-flight poll', async () => {
  const first = deferredSnapshot();
  const second = deferredSnapshot();
  setup([first.promise, second.promise, response(3)]);
  const harness = await loadHarness();

  const p1 = harness.pollSnapshot(false);
  await settleBackgroundWork();
  const p2 = harness.pollSnapshot(true);
  await settleBackgroundWork();
  second.resolve(response(2, true));
  await p2;

  assert.equal(runtime.__maritimeFreshnessUpdates?.length, 1, 'newer live nonempty poll records one freshness update');
  // p1 is still in flight; a non-forced poll must be skipped instead of starting a 3rd RPC.
  await harness.pollSnapshot(false);
  assert.equal(runtime.__maritimeRequests?.length, 2);

  // Resolving older p1 must not call dataFreshness.recordUpdate out of order.
  first.resolve(responseWithSignals());
  await p1;
  assert.equal(runtime.__maritimeFreshnessUpdates?.length, 1);
  harness.disconnectAisStream();
});
