import assert from 'node:assert/strict';
import { it } from 'node:test';
import { tsImport } from 'tsx/esm/api';
import { seedEnergyCapacity } from '../scripts/seed-economy.mjs';

const key = 'economic:capacity:v1:COL,SUN,WND:20';
const last = new Date().getUTCFullYear() - 1;

function history(end = last) {
  return Object.entries({ SOL: '153350', WND: '159032.1', COL: '168598.5' }).flatMap(
    ([energysourceid, capability]) => Array.from({ length: end - last + 21 }, (_, i) => ({
      period: String(end - i), stateId: 'US', producertypeid: 'TOT', energysourceid,
      capability, 'capability-units': 'megawatts',
    })),
  );
}

function fixture(t) {
  const env = process.env;
  process.env = { ...env,
    EIA_API_KEY: 'fixture', UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture',
  };
  t.after(() => { process.env = env; });
  const state = { rows: history(), writes: 0, cache: null };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const { hostname, pathname, searchParams } = new URL(input);
    if (hostname === 'api.eia.gov') {
      assert.equal(pathname, '/v2/electricity/state-electricity-profiles/capability/data/');
      assert.equal(searchParams.get('facets[stateId][]'), 'US');
      assert.equal(searchParams.get('facets[producertypeid][]'), 'TOT');
      assert.deepEqual(searchParams.getAll('facets[energysourceid][]').sort(), ['COL', 'SOL', 'WND']);
      if (state.failed) return new Response(null, { status: 429 });
      return Response.json({ response: {
        frequency: 'annual', total: String(state.total ?? state.rows.length), data: state.rows,
      } });
    }
    assert.equal(hostname, 'redis.invalid');
    if (pathname === '/get/' + encodeURIComponent(key)) {
      if (state.readFailed) return new Response(null, { status: 403 });
      return Response.json({ result: state.cache && JSON.stringify(state.cache) });
    }
    assert.equal(pathname, '/multi-exec');
    const [data, meta] = JSON.parse(options.body);
    assert.equal(data[1], key);
    assert.equal(meta[1], 'seed-meta:' + key);
    assert.equal(JSON.parse(meta[2]).recordCount, 3);
    state.cache = JSON.parse(data[2]);
    state.writes++;
    return Response.json([{ result: 'OK' }, { result: 'OK' }]);
  });
  return state;
}

it('leaves a cold cache empty until all US totals arrive, then rolls forward together', async t => {
  const state = fixture(t);
  state.rows = state.rows.filter(row => row.energysourceid !== 'SOL');
  await assert.rejects(seedEnergyCapacity());
  assert.equal(state.writes, 0);
  const { getEnergyCapacity } = await tsImport('../server/worldmonitor/economic/v1/get-energy-capacity.ts', import.meta.url);
  const solar = () => getEnergyCapacity({ request: new Request('https://example.test/') }, { energySources: ['SUN'] });
  assert.deepEqual(await solar(), { series: [] });
  state.rows = history(last - 1);
  await seedEnergyCapacity();
  assert.equal(state.cache.series[0].data.at(-1).year, last - 1);
  state.rows = history();
  await seedEnergyCapacity();
  assert.equal(state.writes, 2);
  assert.deepEqual(await solar(), { series: [state.cache.series[0]] });
  assert.deepEqual(state.cache.series.map(s => [s.energySource, s.data.length, s.data[0].year, s.data.at(-1)]), [
    ['SUN', 20, last - 19, { year: last, capacityMw: 153350 }],
    ['WND', 20, last - 19, { year: last, capacityMw: 159032.1 }],
    ['COL', 20, last - 19, { year: last, capacityMw: 168598.5 }],
  ]);
});

it('preserves data and metadata on quota, truncation, gaps, duplicate rows, invalid totals and rollback', async t => {
  const state = fixture(t);
  await seedEnergyCapacity();
  for (const change of [
    { failed: true }, { rows: [] }, { total: 64 }, { readFailed: true }, { rows: history(last - 1) },
    { rows: history().slice(1) }, { rows: history().filter((_, i) => i !== 30) },
    { rows: [...history(), history()[0]] },
    ...[{ stateId: 'CA' }, { producertypeid: 'EU' }, { 'capability-units': 'kilowatts' },
      { capability: '12abc' }, { capability: null }, { capability: [1] }, { capability: '0' }, { period: '2025x' }]
      .map(patch => ({ rows: [{ ...history()[0], ...patch }, ...history().slice(1)] })),
  ]) {
    Object.assign(state, { rows: history(), failed: false, readFailed: false, total: undefined }, change);
    await assert.rejects(seedEnergyCapacity());
    assert.equal(state.writes, 1);
  }
});
