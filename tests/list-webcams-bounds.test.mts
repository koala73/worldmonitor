import assert from 'node:assert/strict';
import { afterEach, beforeEach, it, mock } from 'node:test';
import { mapErrorToResponse } from '../server/error-mapper';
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
      if (key === 'webcam:cameras:active') return Response.json({ result: JSON.stringify(version) });
      responseKeys.push(key);
      return Response.json({ result: cache.has(key) ? JSON.stringify(cache.get(key)) : null });
    }
    const body = JSON.parse(String(init?.body));
    if (url.pathname === '/pipeline') {
      commands.push(...body);
      if (failure === body[0][0]) return Response.json([{ error: 'fixture failure' }]);
      if (body[0][0] === 'EXISTS') {
        assert.deepEqual(body[0], ['EXISTS', `webcam:cameras:geo:${version}`, `webcam:cameras:meta:${version}`]);
        return Response.json([{ result: failure === 'expired-seed' ? 0 : 2 }]);
      }
      if (body[0][0] === 'MGET') {
        return Response.json(body.map(([, ...keys]: string[]) => {
          responseKeys.push(...keys);
          return { result: keys.map(key => cache.has(key) ? JSON.stringify(cache.get(key)) : null) };
        }));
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
