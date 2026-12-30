import assert from 'node:assert/strict';
import { afterEach, beforeEach, it, mock } from 'node:test';
import { mapErrorToResponse } from '../server/error-mapper';
import { __resetKeyPrefixCacheForTests, getKeyPrefix } from '../server/_shared/redis';
import { sidecarCacheSet } from '../server/_shared/sidecar-cache';
import { listWebcams } from '../server/worldmonitor/webcam/v1/list-webcams';
import { createWebcamServiceRoutes } from '../src/generated/server/worldmonitor/webcam/v1/service_server';

const originalEnv = { ...process.env };
let failure = '';
let version: string | number;
let commands: unknown[][];
let responseKeys: string[];
let cache: Map<string, unknown>;
let cameras: Array<{ webcamId: string; title: string; lat: number; lng: number; category: string; country: string }>;
const empty = { webcams: [], clusters: [], totalInView: 0 };
const route = createWebcamServiceRoutes({ listWebcams, getWebcamImage: async () => { throw new Error('not used'); } }, { onError: mapErrorToResponse })[0]!;
beforeEach(() => {
  failure = '';
  version = 'seed-v1';
  commands = [];
  responseKeys = [];
  cache = new Map();
  cameras = [];
  process.env.VERCEL_ENV = 'production';
  delete process.env.LOCAL_API_MODE;
  process.env.UPSTASH_REDIS_REST_URL = 'https://webcam-redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'synthetic';
  mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'webcam-redis.invalid');
    if (url.pathname.startsWith('/get/')) {
      const key = decodeURIComponent(url.pathname.slice(5));
      commands.push(['GET', key]);
      if (key === 'webcam:cameras:active' && failure === 'pointer') return new Response('', { status: 503 });
      if (key === 'webcam:cameras:active' && failure === 'missing') return Response.json({ result: null });
      if (key === 'webcam:cameras:active') return Response.json({ result: JSON.stringify(version) });
      responseKeys.push(key);
      return Response.json({ result: cache.has(key) ? JSON.stringify(cache.get(key)) : null });
    }
    const body = JSON.parse(String(init?.body));
    if (url.pathname === '/pipeline') {
      commands.push(...body);
      if (failure === 'omitted' && body[0][0] === 'GET') return Response.json([{ result: '[]' }]);
      if (failure === body[0][0]) return Response.json([{ error: 'fixture failure' }]);
      if (body[0][0] === 'EXISTS') {
        assert.deepEqual(body[0], ['EXISTS', `webcam:cameras:geo:${version}`, `webcam:cameras:meta:${version}`]);
        return Response.json([{ result: failure === 'expired-seed' ? 0 : 2 }]);
      }
      if (body[0][0] === 'GET') {
        responseKeys.push(...body.map((c: string[]) => c[1]));
        return Response.json(body.map((c: string[]) => ({ result: cache.has(c[1]) ? JSON.stringify(cache.get(c[1])) : null })));
      }
      if (body[0][0] === 'SET' && failure === 'SET') return Response.json(body.map(() => ({ error: 'OOM command not allowed when used memory > maxmemory' })));
      if (body[0][0] === 'SET') {
        for (const c of body) { assert.equal(c[0], 'SET'); cache.set(c[1], JSON.parse(c[2])); }
        return Response.json(body.map(() => ({ result: 'OK' })));
      }
      if (failure === 'partial' && body[0][0] === 'HMGET') return Response.json([{ result: body[0].slice(2).map(() => null) }]);
      if (body[0][0] === 'HMGET') {
        assert.equal(body[0][1], `webcam:cameras:meta:${version}`);
        return Response.json([{ result: body[0].slice(2).map((id: string) => JSON.stringify(cameras.find(c => c.webcamId === id))) }]);
      }
      assert.equal(body[0][0], 'GEOSEARCH');
      return Response.json([{ result: cameras.map(c => c.webcamId) }]);
    }
    commands.push(body);
    assert.equal(body[0], 'SET');
    cache.set(body[1], JSON.parse(body[2]));
    return Response.json({ result: 'OK' });
  });
});
afterEach(() => {
  mock.restoreAll();
  __resetKeyPrefixCacheForTests();
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
});
async function request(overrides: Record<string, string | number> = {}) {
  const params = new URLSearchParams(Object.entries({ zoom: 5, bound_w: 10.2, bound_s: 20.2, bound_e: 15.2, bound_n: 25.2, ...overrides }).map(([k,v]) => [k,String(v)]));
  return route.handler(new Request(`https://worldmonitor.invalid/api/webcam/v1/list-webcams?${params}`));
}
const searches = () => commands.filter(c => c[0] === 'GEOSEARCH');
for (const field of ['zoom', 'bound_w', 'bound_s', 'bound_e', 'bound_n']) {
  for (const value of ['NaN', 'Infinity', '-Infinity', 'not-a-number']) {
    it(`rejects ${field}=${value} before Redis`, async () => {
      const response = await request({ [field]: value });
      assert.equal(response.status, 400);
      assert.deepEqual((await response.json()).violations.map((v: {field: string}) => v.field), [{ zoom:'zoom',bound_w:'boundW',bound_s:'boundS',bound_e:'boundE',bound_n:'boundN' }[field]]);
      assert.deepEqual(commands, []);
    });
  }
}
const camera = (webcamId: string, lat: number, lng: number) => ({ webcamId, title: webcamId, lat, lng, category: 'city', country: 'XX' });
const tileSets = () => commands.filter(c => c[0] === 'SET');

let timestamp = 1_800_000_000_000;
function seedTile() {
  version = ++timestamp;
  mock.method(Date, 'now', () => timestamp);
  const key = `webcam:tile:${version}:6:3`;
  cache.set(key, [camera('one', 22, 13)]);
  return key;
}

it('reuses a complete tile subset but still filters, sorts and clusters each view', async () => {
  const key = seedTile();
  cache.set(key, [camera('far', 22, 13.4), camera('near', 22, 13), camera('outside', 22, 17)]);
  cache.set(`webcam:tile:${version}:7:3`, []);
  const wide = { bound_e: 35 };
  const first = await (await request(wide)).json();
  assert.equal(first.totalInView, 3);
  assert.deepEqual((await (await request()).json()).clusters.map((c: { count: number }) => c.count), [2]);
  const detail = await (await request({ zoom: 10 })).json();
  assert.deepEqual(detail.webcams, [camera('near', 22, 13), camera('far', 22, 13.4)]);
  assert.deepEqual(await (await request(wide)).json(), first);
  assert.equal(responseKeys.length, 2);
  assert.equal(commands.filter(c => c[1] === 'webcam:cameras:active').length, 4);
});

it('breaks distance ties in the requested tile order after an antimeridian view', async () => {
  seedTile();
  for (let col = 0; col < 12; col++) cache.set(`webcam:tile:${version}:${col}:3`, []);
  const west = camera('west', 23, -2);
  const east = camera('east', 23, 2);
  cache.set(`webcam:tile:${version}:5:3`, [west]);
  cache.set(`webcam:tile:${version}:6:3`, [east]);
  const crossing = await (await request({ zoom: 10, bound_w: 1, bound_e: -1 })).json();
  assert.deepEqual(crossing.webcams, [east, west]);
  const middle = await (await request({ zoom: 10, bound_w: -5, bound_e: 5 })).json();
  assert.deepEqual(middle.webcams, [west, east]);
  assert.equal(responseKeys.length, 12);
});

it('discards the previous batch on version change, pointer loss or read failure', async () => {
  const key = seedTile();
  const original = version;
  await request();
  version = ++timestamp;
  cache.set(`webcam:tile:${version}:6:3`, []);
  assert.deepEqual(await (await request()).json(), empty);
  version = original;
  cache.set(key, []);
  assert.deepEqual(await (await request()).json(), empty);
  for (const fault of ['missing', 'pointer']) {
    failure = fault;
    assert.equal((await request()).status, 503);
    failure = '';
    assert.equal((await request()).status, 200);
  }
  assert.equal(responseKeys.length, 5);
});

it('expires from load time without sliding and stops at the 24h seed lifetime', async () => {
  seedTile();
  const start = timestamp;
  for (const [age, reads] of [[0, 1], [59_999, 1], [60_000, 2], [86_399_999, 3], [86_400_000, 4], [86_400_001, 5]] as const) {
    timestamp = start + age;
    assert.equal((await request()).status, 200);
    assert.equal(responseKeys.length, reads, `age ${age}ms`);
  }
});

it('bypasses future and non-timestamp versions and isolates deployment prefixes and the sidecar', async () => {
  const key = seedTile();
  const original = version;
  for (version of [timestamp + 1000, `${timestamp}x`, 'seed-v1']) {
    cache.set(`webcam:tile:${version}:6:3`, []);
    await request();
    await request();
  }
  assert.equal(responseKeys.length, 6);
  version = original;
  await request();
  process.env.VERCEL_ENV = 'preview';
  __resetKeyPrefixCacheForTests();
  cache.set(getKeyPrefix() + key, []);
  assert.deepEqual(await (await request()).json(), empty);
  process.env.LOCAL_API_MODE = 'tauri-sidecar';
  sidecarCacheSet('webcam:cameras:active', version, 60);
  sidecarCacheSet(key, [camera('local', 22, 13)], 60);
  assert.equal((await (await request()).json()).webcams[0].webcamId, 'local');
  sidecarCacheSet(key, [], 60);
  assert.deepEqual(await (await request()).json(), empty);
});

it('never retains a batch with an invalid camera', async () => {
  const key = seedTile();
  cache.set(key, [camera('one', 22, 13), { ...camera('bad', 22, 14), country: 42 }]);
  await request();
  cache.set(key, []);
  assert.deepEqual(await (await request()).json(), empty);
  assert.equal(responseKeys.length, 2);
});

for (const fault of ['GET', 'omitted', 'SET']) {
  it(`drops the old set and retries Redis after a wider view encounters ${fault}`, async () => {
    seedTile();
    await request();
    failure = fault;
    cameras = [camera('rebuilt', 22, 13)];
    const response = await request({ bound_e: 35 });
    assert.deepEqual((await response.json()).webcams, cameras);
    assert.equal(searches().length, 1);
    cache.clear();
    failure = '';
    cameras = [camera('retry', 22, 13)];
    assert.deepEqual((await (await request()).json()).webcams, cameras);
    assert.equal(searches().length, 2);
  });
}

it('reads the catalog once, caches it as fixed tiles and filters each viewport to its outward-rounded box', async () => {
  cameras = [camera('inside', 22, 13), camera('edge', 25.9, 15.9), camera('outside-east', 22, 16.5), camera('outside-north', 26.5, 13)];
  const first = await (await request()).json();
  assert.deepEqual(first.webcams.map((w: {webcamId: string}) => w.webcamId).sort(), ['edge', 'inside']);
  assert.equal(first.totalInView, 2);
  assert.equal(searches().length, 1);
  assert.deepEqual(searches()[0], ['GEOSEARCH','webcam:cameras:geo:seed-v1','FROMLONLAT','0','0','BYBOX',String(360*111.32),String(180*111.32),'km','ASC','COUNT','20000']);
  assert.equal(tileSets().length, 72);
  assert.ok(tileSets().every(c => /^webcam:tile:seed-v1:\d+:\d+$/.test(String(c[1])) && c[3] === 'EX' && c[4] === 3600));
  const second = await (await request({ bound_w: 10.8, bound_s: 20.8, bound_e: 15.8, bound_n: 25.8 })).json();
  assert.deepEqual(second, first);
  assert.equal(searches().length, 1);
  assert.equal(tileSets().length, 72);
});
it('orders cameras nearest the viewport centre first, as the cluster popup takes the first 20', async () => {
  cameras = [camera('far', 0.9, 0.9), camera('near', 0.1, 0.05), camera('mid', 0.5, 0.4)];
  const result = await (await request({ zoom: 10, bound_w: -1, bound_s: -1, bound_e: 1, bound_n: 1 })).json();
  assert.deepEqual(result.webcams.map((w: {webcamId: string}) => w.webcamId), ['near', 'mid', 'far']);
});
it('clamps fractional and excessive zoom without new cache entries', async () => {
  cameras = [camera('one', 22, 13)];
  for (const zoom of [5, 4.01, 4.99, 22, 1e200, Number.MAX_VALUE, 0, -1e200, -Number.MAX_VALUE]) {
    const response = await request({ zoom });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).totalInView, 1);
  }
  assert.equal(searches().length, 1);
  assert.equal(tileSets().length, 72);
});
it('constrains extreme bounds to the full globe', async () => {
  cameras = [camera('north', 89, 179), camera('south', -89, -179), camera('middle', 0, 0)];
  const full = await (await request({ bound_w:-180,bound_s:-90,bound_e:180,bound_n:90 })).json();
  const extreme = await (await request({ bound_w:-Number.MAX_VALUE,bound_s:-Number.MAX_VALUE,bound_e:Number.MAX_VALUE,bound_n:Number.MAX_VALUE })).json();
  assert.equal(full.totalInView, 3);
  assert.deepEqual(extreme, full);
  assert.equal(searches().length, 1);
});
it('returns both sides of an antimeridian-crossing viewport, west side first', async () => {
  cameras = [camera('east-of-line', 0, -175), camera('west-of-line', 0, 175), camera('elsewhere', 0, 0)];
  const result = await (await request({ zoom: 10, bound_w:170.2,bound_e:-170.2,bound_s:-5.2,bound_n:5.2 })).json();
  assert.deepEqual(result.webcams.map((w: {webcamId: string}) => w.webcamId), ['west-of-line', 'east-of-line']);
});

for (const [zoom, singles, clusterSize] of [[2,0,5],[2.99,0,5],[3,1,4],[4,1,4],[4.01,2,3],[6,2,3],[6.01,3,2],[8,3,2],[8.01,5,0],[10,5,0],[22,5,0]]) {
  it(`preserves seeded-camera clustering at zoom ${zoom}`, async () => {
    cameras = [0.1,0.2,0.6,2.1,5.1].map((lat,i) => ({ webcamId: `camera-${i}`, title: `Camera ${i}`, lat, lng:0.1, category:'city', country:'XX' }));
    const response = await request({ zoom: zoom!, bound_w: -1, bound_s: -1, bound_e: 1, bound_n: 6 });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.totalInView, 5);
    assert.equal(result.webcams.length, singles);
    assert.deepEqual(result.clusters.map((c: {count:number}) => c.count), clusterSize ? [clusterSize] : []);
    if (!clusterSize) assert.deepEqual([...result.webcams].sort((a: {webcamId: string}, b: {webcamId: string}) => a.webcamId.localeCompare(b.webcamId)), cameras);
  });
}
it('bounds every extreme-coordinate combination before forming geometry or cache identity', async () => {
  for (let mask=0; mask<16; mask++) {
    const bounds = Object.fromEntries(['bound_w','bound_s','bound_e','bound_n'].map((field,i) => [field, (mask & (1 << i) ? 1 : -1) * Number.MAX_VALUE]));
    assert.equal((await request(bounds)).status, 200);
  }
  for (const command of searches()) {
    const [lon,lat,width,height] = [3,4,6,7].map(i => Number(command[i]));
    assert.ok([lon,lat,width,height].every(Number.isFinite));
    assert.ok(Math.abs(lon!) <=180 && Math.abs(lat!) <=90);
    assert.ok(width! >=0 && width! <=360*111.32);
    assert.ok(height! >=0 && height! <=180*111.32);
  }
  for (const key of [...responseKeys, ...tileSets().map(c => String(c[1]))]) assert.doesNotMatch(key, /Infinity|NaN|e\+/);
});

for (const unavailable of ['pointer', 'GEOSEARCH', 'HMGET', 'partial', 'expired-seed']) {
  it(`does not cache webcam data after ${unavailable} failure`, async () => {
    cameras = unavailable === 'expired-seed' ? [] : [{ webcamId: 'one', title: 'One', lat: 22, lng: 13, category: 'city', country: 'XX' }];
    failure = unavailable;
    const response = await request();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(commands.some(command => command[0] === 'SET'), false);
    failure = '';
    cameras = [{ webcamId: 'one', title: 'One', lat: 22, lng: 13, category: 'city', country: 'XX' }];
    const recovered = await request();
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).totalInView, 1);
  });
}

it('reads the numeric timestamp version written by the webcam seeder', async () => {
  version = 1789756800000;
  cameras = [{ webcamId: 'one', title: 'One', lat: 22, lng: 13, category: 'city', country: 'XX' }];
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).totalInView, 1);
  assert.equal(searches()[0]?.[1], `webcam:cameras:geo:${version}`);
});

it('bounds the shared cache to a fixed tile set however callers shift the viewport or zoom', async () => {
  cameras = [{ webcamId: 'one', title: 'One', lat: 22, lng: 13, category: 'city', country: 'XX' }];
  for (let zoom = 9; zoom <= 22; zoom++) {
    for (let shift = 0; shift < 20; shift++) {
      assert.equal((await request({ zoom, bound_w: -180 + shift, bound_e: -170 + shift, bound_s: 80 - shift, bound_n: 90 })).status, 200);
    }
  }
  const written = new Set(commands.filter(c => c[0] === 'SET').map(c => String(c[1])));
  assert.ok(written.size <= 72, `wrote ${written.size} distinct cache keys`);
  assert.equal(searches().length, 1);
});

it('refuses and caches nothing when the catalog reaches the tile ceiling', async () => {
  cameras = Array.from({ length: 20000 }, (_, i) => camera(`c${i}`, 22, 13));
  const errors = mock.method(console, 'error', () => {});
  const response = await request();
  assert.equal(response.status, 503);
  assert.equal(commands.some(c => c[0] === 'SET' || c[0] === 'HMGET'), false);
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /tile ceiling/);
});

it('serves the cameras and warns when Redis rejects the tile writes', async () => {
  cameras = [camera('one', 22, 13)];
  failure = 'SET';
  const warnings = mock.method(console, 'warn', () => {});
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).totalInView, 1);
  assert.ok(warnings.mock.calls.some(call => /tile cache write rejected/.test(String(call.arguments[0]))));
});

it('shares one catalog rebuild between concurrent requests and retries after it settles', async () => {
  cameras = [camera('one', 22, 13)];
  const results = await Promise.all([request(), request({ bound_w: -20, bound_e: -10 }), request({ zoom: 10 })]);
  assert.deepEqual(results.map(r => r.status), [200, 200, 200]);
  assert.equal(searches().length, 1);
  assert.equal(tileSets().length, 72);
  cache.clear();
  await request();
  assert.equal(searches().length, 2);
});
