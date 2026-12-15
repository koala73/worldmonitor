import { it } from 'node:test';
import assert from 'node:assert/strict';
import { evalCommand } from './helpers/redis-lua.mjs';
import { pollWeeklyEia, weeklyRelease } from '../scripts/seed-economy.mjs';

const hour = 3_600_000;
const gas = 'NW2_EPG0_SWO_R48_BCF';
const oil = ['WCESTUS1', 'WCSSTUS1', 'WCRRIUS2'];
const spr = 'economic:spr:v1';

it('opens each six-hour window at Eastern publication, including holidays and both DST transitions', () => {
  for (const [source, period, start] of [
    ['oil', '2026-02-27', '2026-03-04T15:30Z'],
    ['oil', '2026-03-06', '2026-03-11T14:30Z'],
    ['oil', '2026-09-04', '2026-09-10T16:00Z'],
    ['oil', '2027-07-02', '2027-07-08T16:00Z'],
    ['gas', '2026-10-23', '2026-10-29T14:30Z'],
    ['gas', '2026-10-30', '2026-11-05T15:30Z'],
    ['gas', '2026-11-06', '2026-11-13T15:30Z'],
    ['gas', '2026-11-20', '2026-11-25T17:00Z'],
    ['gas', '2026-12-18', '2026-12-23T17:00Z'],
    ['gas', '2027-11-05', '2027-11-10T17:00Z'],
  ]) {
    const at = Date.parse(start);
    assert.ok(weeklyRelease(source, at - 1).period < period, start);
    assert.deepEqual(weeklyRelease(source, at), { period, inWindow: true });
    assert.equal(weeklyRelease(source, at + 6 * hour - 1).inWindow, true);
    assert.deepEqual(weeklyRelease(source, at + 6 * hour), { period, inWindow: false });
  }
});

function fixture(t) {
  const cache = new Map();
  const calls = [];
  const state = { period: '2026-03-06', value: 400000, cache, calls };
  const env = { EIA_API_KEY: 'fixture', UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture' };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'api.eia.gov') {
      const series = url.searchParams.get('facets[series][]');
      calls.push(series);
      if (state.fail === series) return new Response(null, { status: 403 });
      const data = Array.from({ length: 5 }, (_, i) => ({
        period: new Date(Date.parse(state.period) - i * 7 * 24 * hour).toISOString().slice(0, 10),
        value: String(state.value - i),
      }));
      if (series === 'WCESTUS1' && state.holdCrude) await state.holdCrude();
      return Response.json({ response: { data } });
    }
    const [op, ...args] = JSON.parse(options.body);
    if (op === 'MGET') return Response.json({ result: args.map(key => cache.get(key) ?? null) });
    assert.equal(op, 'EVAL');
    const result = evalCommand([op, ...args], (verb, [key, value, expiry, ttl]) => {
      if (verb === 'GET') return cache.get(key);
      assert.equal(verb, 'SET');
      assert.equal(expiry, 'EX');
      assert.equal(Number(ttl), 21 * 86400);
      cache.set(key, value);
      return 'OK';
    });
    return Response.json({ result });
  });
  return state;
}

it('checks cold keys immediately, then once per six hours without touching skipped keys', async t => {
  const { calls, cache } = fixture(t);
  const at = Date.parse('2026-03-16T00:00Z');
  await pollWeeklyEia(at);
  assert.equal(cache.size, 8);
  const before = new Map(cache);
  for (let i = 1; i < 24; i++) await pollWeeklyEia(at + i * hour / 4);
  assert.equal(calls.length, 4);
  assert.deepEqual(cache, before);
  await pollWeeklyEia(at + 6 * hour);
  assert.equal(calls.length, 8);
  cache.delete(spr);
  await pollWeeklyEia(at + 7 * hour);
  assert.deepEqual(calls.slice(8), ['WCSSTUS1']);
});

it('makes 24 requests per series in its own release window and accepts revisions', async t => {
  const state = fixture(t);
  for (const [start, active] of [['2026-03-11T14:30Z', oil], ['2026-03-12T14:30Z', [gas]]]) {
    state.cache.clear();
    state.value = 400000;
    const at = Date.parse(start);
    await pollWeeklyEia(at - hour / 4);
    state.calls.length = 0;
    state.value = 420000;
    for (let i = 0; i < 24; i++) await pollWeeklyEia(at + i * hour / 4);
    for (const series of [...oil, gas]) {
      assert.equal(state.calls.filter(id => id === series).length, active.includes(series) ? 24 : 1);
    }
    assert.equal(JSON.parse(state.cache.get(spr)).barrels, 420);
  }
});

it('retries a missing period and a provider failure after the window without advancing metadata', async t => {
  const state = fixture(t);
  const at = Date.parse('2026-03-11T21:00Z');
  state.period = '2026-02-27';
  await pollWeeklyEia(at - 7 * hour);
  const before = new Map(state.cache);
  state.fail = 'WCSSTUS1';
  await pollWeeklyEia(at);
  for (const [key, value] of before) if (!key.includes('nat-gas')) assert.equal(state.cache.get(key), value);
  state.fail = null;
  state.period = '2026-03-06';
  await pollWeeklyEia(at + hour / 4);
  assert.equal(JSON.parse(state.cache.get(spr)).latestPeriod, state.period);
  assert.equal(state.calls.length, 11);
  const current = new Map(state.cache);
  state.period = '2026-02-27';
  await pollWeeklyEia(at + 7 * hour);
  for (const [key, value] of current) if (!key.includes('nat-gas')) assert.equal(state.cache.get(key), value);
});

it('does not replace an early newer snapshot with the normally expected week', async t => {
  const state = fixture(t);
  const at = Date.parse('2026-03-16T00:00Z');
  state.period = '2026-03-13';
  await pollWeeklyEia(at);
  const before = new Map(state.cache);
  state.period = '2026-03-06';
  await pollWeeklyEia(at + 6 * hour);
  assert.equal(state.calls.length, 8);
  assert.deepEqual(state.cache, before);
});

it('retries a missed release even with a recent successful check', async t => {
  const state = fixture(t);
  const at = Date.parse('2026-03-11T21:00Z');
  await pollWeeklyEia(at);
  state.cache.set(spr, JSON.stringify({ latestPeriod: '2026-02-27' }));
  await pollWeeklyEia(at + hour / 4);
  assert.deepEqual(state.calls.slice(4), ['WCSSTUS1']);
  assert.equal(JSON.parse(state.cache.get(spr)).latestPeriod, '2026-03-06');
});

it('rejects late crude writes after a newer week, a revision or a metadata-only refresh', async t => {
  const state = fixture(t);
  const at = Date.parse('2026-03-11T14:30Z');
  const key = 'economic:crude-inventories:v1';
  const meta = 'seed-meta:economic:crude-inventories';
  for (const [period, value, delay] of [
    ['2026-03-13', 420000, hour / 4],
    ['2026-03-06', 420000, 0],
    ['2026-03-06', 400000, hour / 4],
  ]) {
    state.cache.clear();
    state.period = '2026-03-06';
    state.value = 400000;
    await pollWeeklyEia(at);

    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    state.holdCrude = () => {
      started.resolve();
      return release.promise;
    };
    state.value = 410000;
    const late = pollWeeklyEia(at);
    await started.promise;
    state.holdCrude = null;
    state.period = period;
    state.value = value;
    await pollWeeklyEia(at + delay);
    const snapshot = state.cache.get(key);
    const stamp = state.cache.get(meta);
    release.resolve();
    await late;
    assert.equal(JSON.parse(snapshot).latestPeriod, period);
    assert.equal(JSON.parse(snapshot).weeks[0].stocksMb, value / 1000);
    assert.equal(JSON.parse(stamp).fetchedAt, at + delay);
    assert.equal(state.cache.get(key), snapshot);
    assert.equal(state.cache.get(meta), stamp);
  }
});
