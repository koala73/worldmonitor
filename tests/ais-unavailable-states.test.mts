// A lost AIS feed must read as "unavailable", never as zero ships (#11665).
//
// The relay keeps answering 200 while its AIS feed is disabled, disconnected or
// silent, so every consumer has to read `status.currentPositionReady`. The
// relay-side surfaces are covered in ais-relay-feeds.test.mjs and
// scripts/ais-relay-ais-gaps.test.cjs, the anomaly baseline in
// temporal-anomalies-cache.test.mts, and the MCP tool in mcp.test.mjs.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { getVesselSnapshot } from '../server/worldmonitor/maritime/v1/get-vessel-snapshot.ts';
import { fetchLiveTankers } from '../src/services/live-tankers.ts';

const MINUTE = 60_000;
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
const originalRelayUrl = process.env.WS_RELAY_URL;
let clock = originalNow();

beforeEach(() => {
  // Each test starts an hour later, past every module-level cache.
  clock += 60 * MINUTE;
  Date.now = () => clock;
  process.env.WS_RELAY_URL = 'wss://relay.test';
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  if (originalRelayUrl === undefined) delete process.env.WS_RELAY_URL;
  else process.env.WS_RELAY_URL = originalRelayUrl;
});

const relaySnapshot = (ready: boolean, rows: object[] = []) => ({
  snapshotAt: clock,
  status: { connected: ready, vessels: ready ? 10 : 0, messages: 20, currentPositionReady: ready },
  sources: ready ? ['openwaters'] : [],
  density: [],
  disruptions: [],
  candidateReports: rows,
  tankerReports: rows,
});
const tanker = { mmsi: '230123456', name: 'EXAMPLE', lat: 26.5, lon: 56.5, shipType: 80, timestamp: 1 };

describe('GetVesselSnapshot', () => {
  const read = (relay: () => object) => {
    globalThis.fetch = (async () => Response.json(relay())) as typeof fetch;
    return getVesselSnapshot({} as never, {
      neLat: 0, neLon: 0, swLat: 0, swLon: 0, includeCandidates: true, includeTankers: true,
    });
  };

  it('reports unavailable when the relay answers without current positions', async () => {
    const response = await read(() => relaySnapshot(false));
    assert.equal(response.dataAvailable, false);
    assert.equal(response.snapshot, undefined);
  });

  it('keeps a real empty sea available, and names the providers', async () => {
    const response = await read(() => relaySnapshot(true));
    assert.equal(response.dataAvailable, true);
    assert.deepEqual(response.snapshot?.tankerReports, []);
    assert.deepEqual(response.snapshot?.status?.sources, ['openwaters']);
  });

  it('rides out a short outage on the last snapshot, then says unavailable', async () => {
    const good = await read(() => relaySnapshot(true, [tanker]));
    clock += 5 * MINUTE;
    const during = await read(() => relaySnapshot(false));
    assert.equal(during.dataAvailable, true);
    assert.equal(during.snapshot?.tankerReports.length, 1);
    assert.equal(during.snapshot?.snapshotAt, good.snapshot?.snapshotAt, 'the clock stays that of the old data');
    clock += 6 * MINUTE;
    const after = await read(() => relaySnapshot(false));
    assert.equal(after.dataAvailable, false);
    assert.equal(after.snapshot, undefined);
  });
});

describe('GetVesselSnapshot under concurrent requests', () => {
  it('gives every caller the same answer from one refresh', async () => {
    const request = { neLat: 0, neLon: 0, swLat: 0, swLon: 0, includeCandidates: true, includeTankers: true };
    const read = () => getVesselSnapshot({} as never, request);
    globalThis.fetch = (async () => Response.json(relaySnapshot(true, [tanker]))) as typeof fetch;
    await read();
    clock += 5 * MINUTE;
    globalThis.fetch = (async () => Response.json(relaySnapshot(false))) as typeof fetch;
    const answers = await Promise.all([read(), read()]);
    assert.deepEqual(answers.map((answer) => answer.dataAvailable), [true, true]);
  });
});

describe('live tanker layer', () => {
  const zone = [{ id: 'hormuz_strait', lat: 26.5, lon: 56.5 }] as unknown as Parameters<typeof fetchLiveTankers>[0];
  const serve = (body: object) => { globalThis.fetch = (async () => Response.json(body)) as typeof fetch; };
  const available = { dataAvailable: true, snapshot: { tankerReports: [tanker] } };

  it('omits a zone it has no AIS data for instead of showing it empty', async () => {
    serve({ dataAvailable: false });
    assert.deepEqual(await fetchLiveTankers(zone), []);
  });

  it('serves the last positions as stale for ten minutes only', async () => {
    serve(available);
    assert.equal((await fetchLiveTankers(zone))[0]?.stale, false);
    serve({ dataAvailable: false });
    clock += 5 * MINUTE;
    const [during] = await fetchLiveTankers(zone);
    assert.deepEqual([during?.stale, during?.tankers.length], [true, 1]);
    clock += 6 * MINUTE;
    assert.deepEqual(await fetchLiveTankers(zone), []);
  });

  it('checks the age after a slow request fails, and when the request was cancelled', async () => {
    serve(available);
    await fetchLiveTankers(zone);
    clock += 9 * MINUTE;
    globalThis.fetch = (async () => { clock += 2 * MINUTE; throw new Error('timed out'); }) as typeof fetch;
    assert.deepEqual(await fetchLiveTankers(zone), []);
    assert.deepEqual(await fetchLiveTankers(zone, { signal: AbortSignal.abort() }), []);
  });

  it('bounds staleness by upstream snapshotAt so server and client stale windows do not compound', async () => {
    const agedSnapshotAt = clock - 8 * MINUTE;
    serve({ dataAvailable: true, fetchedAt: agedSnapshotAt, snapshot: { snapshotAt: agedSnapshotAt, tankerReports: [tanker] } });
    assert.equal((await fetchLiveTankers(zone))[0]?.tankers.length, 1);
    serve({ dataAvailable: false });
    clock += 3 * MINUTE; // 11 minutes after upstream snapshotAt, even though only 3 minutes since client fetch
    assert.deepEqual(await fetchLiveTankers(zone), []);
  });

  it('prevents a slow older tanker fetch from overwriting a newer cache slot', async () => {
    const olderTanker = { ...tanker, mmsi: '111000111' };
    const newerTanker = { ...tanker, mmsi: '222000222' };
    let resolveOlder!: (res: Response) => void;
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      if (call === 1) {
        return new Promise<Response>((resolve) => { resolveOlder = resolve; });
      }
      return Response.json({ dataAvailable: true, snapshot: { snapshotAt: clock, tankerReports: [newerTanker] } });
    }) as typeof fetch;

    const first = fetchLiveTankers(zone);
    clock += 1_000;
    const second = await fetchLiveTankers(zone);
    assert.equal(second[0]?.tankers[0]?.mmsi, '222000222');

    resolveOlder(Response.json({ dataAvailable: true, snapshot: { snapshotAt: clock - 1_000, tankerReports: [olderTanker] } }));
    await first;

    // Subsequent cache hit within 60s TTL must return the newer tanker, not the slow older response.
    const cached = await fetchLiveTankers(zone);
    assert.equal(cached[0]?.tankers[0]?.mmsi, '222000222');
  });
});

describe('military CII job', { concurrency: 4 }, () => {
  const KEY = 'intelligence:military-cii:v1';
  const flight = { operatorCountry: 'USA', lat: 35.7, lon: 51.4 }; // over Tehran
  const warship = { mmsi: '338000001', name: 'USS EXAMPLE', shipType: 35, lat: 29.0, lon: 52.0 };
  const row = {
    ownFlights: 0, foreignFlights: 7, ownVessels: 0, foreignVessels: 4,
    aisDisruptionHigh: 1, aisDisruptionElevated: 0, aisDisruptionLow: 0,
  };

  async function listen(t: TestContext, handler: RequestListener) {
    const server = createServer(handler).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return `127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /** Run the real job once and return the payload it left in Redis. */
  async function run(t: TestContext, { ready, storedAgeMin, stored, flights = [flight], failStoredRead = false }: {
    ready: boolean; storedAgeMin?: number; stored?: object; flights?: object[]; failStoredRead?: boolean;
  }) {
    const store = new Map<string, string>([['military:flights:v1', JSON.stringify({ flights })]]);
    if (storedAgeMin !== undefined) {
      store.set(KEY, JSON.stringify({ assessedAt: originalNow() - storedAgeMin * MINUTE, byCountry: { IR: row }, stats: {} }));
    }
    if (stored) store.set(KEY, JSON.stringify(stored));
    const redis = await listen(t, async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const [command, key, value] = body ? JSON.parse(body) : [];
      if (failStoredRead && command === 'GET' && key === KEY) { res.statusCode = 500; res.end('{"error":"down"}'); return; }
      let result: unknown = 1;
      if (command === 'GET') result = store.get(key) ?? null;
      if (command === 'SET') { store.set(key, value); result = 'OK'; }
      res.end(JSON.stringify({ result }));
    });
    const relay = await listen(t, (_req, res) => res.end(JSON.stringify(relaySnapshot(ready, ready ? [warship] : []))));
    const job = spawn(process.execPath, [fileURLToPath(new URL('../scripts/seed-military-cii.mjs', import.meta.url))], {
      env: {
        ...process.env,
        UPSTASH_REDIS_REST_URL: `http://${redis}`, UPSTASH_REDIS_REST_TOKEN: 'test', WS_RELAY_URL: `ws://${relay}`,
      },
    });
    let output = '';
    job.stdout.on('data', (chunk) => { output += chunk; });
    job.stderr.on('data', (chunk) => { output += chunk; });
    const [code] = await once(job, 'close');
    assert.equal(code, 0, output);
    return JSON.parse(store.get(KEY) ?? 'null');
  }

  it('publishes vessel counts with their provider while AIS is live', async (t) => {
    const payload = await run(t, { ready: true });
    assert.equal(payload.aisAvailable, true);
    assert.deepEqual(payload.aisSources, ['openwaters']);
    assert.equal(payload.byCountry.IR.foreignVessels, 1);
    assert.equal(payload.byCountry.FR.foreignVessels, 0, 'watched and saw none');
  });

  it('keeps recent vessel counts through a short outage', async (t) => {
    const payload = await run(t, { ready: false, storedAgeMin: 10 });
    assert.deepEqual(payload.byCountry.IR, row);
  });

  it('publishes fresh flights without vessel fields once the counts are old', async (t) => {
    const payload = await run(t, { ready: false, storedAgeMin: 41 });
    assert.equal(payload.aisAvailable, false);
    assert.deepEqual(payload.byCountry.IR, { ownFlights: 0, foreignFlights: 1 });
    assert.doesNotMatch(JSON.stringify(payload), /vessel|disruption/i);
  });

  it('keeps publishing fresh flights on every later run of the same outage', async (t) => {
    const first = await run(t, { ready: false, storedAgeMin: 41, flights: [] });
    assert.equal(first.aisAvailable, false);
    assert.equal(first.byCountry.IR.foreignFlights, 7);
    const second = await run(t, { ready: false, stored: { ...first, assessedAt: originalNow() } });
    assert.deepEqual(second.byCountry.IR, { ownFlights: 0, foreignFlights: 1 });
    assert.equal(second.aisAvailable, false);
  });

  it('leaves the stored counts alone when it cannot read them during an outage', async (t) => {
    const payload = await run(t, { ready: false, storedAgeMin: 10, failStoredRead: true });
    assert.deepEqual(payload.byCountry, { IR: row }, 'a failed read is not a missing key');
  });

  it('drops old vessel counts even when the flights read is what failed', async (t) => {
    const payload = await run(t, { ready: false, storedAgeMin: 41, flights: [] });
    assert.deepEqual(payload.byCountry.IR, { ownFlights: 0, foreignFlights: 7 });
    assert.equal(payload.aisAvailable, false);
  });
});
