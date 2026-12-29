import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readRegionalEnergyFeeds } from '../server/worldmonitor/intelligence/v1/_regional-energy-feeds';
import { fetchRegionalEnergyFeed, regionalEnergyContentMeta } from '../scripts/_regional-energy-source.mjs';
import { buildEnvelope } from '../scripts/_seed-envelope-source.mjs';
import { getCountryEnergyProfile } from '../server/worldmonitor/intelligence/v1/get-country-energy-profile';
import { installRedis } from './helpers/fake-upstash-redis.mts';
import { drainResponseHeaders } from '../server/_shared/response-headers';
import { emsLoadUrl } from '../scripts/lib/regional-energy-feeds.mjs';

const now = Date.parse('2026-10-29T16:00:00Z');
const snapshot = (sourceId = 'pgcb', overrides = {}) => ({
  sourceId, fetchedAt: '2026-10-29T15:00:00.000Z', observedAt: '2026-10-29T14:00:00.000Z',
  dataUrls: ['https://erp.powergrid.gov.bd/w/generations/view_generations'],
  observations: [{ metric: 'generation.solar', period: '2026-10-29T14:00:00.000Z', value: 0, unit: 'MW', area: '' }],
  ...overrides,
});

test('country profile reads only its source keys and preserves observed zero', async () => {
  const keys: string[] = [];
  const feeds = await readRegionalEnergyFeeds('BD', async key => {
    keys.push(key);
    return key.includes('pgcb') ? snapshot() : null;
  }, now);
  assert.deepEqual(keys.sort(), ['energy:regional:petrobangla:v1', 'energy:regional:pgcb:v1']);
  assert.equal(feeds[0].status, 'available');
  assert.equal(feeds[0].observations[0].value, 0);
  assert.equal(feeds[1].status, 'unavailable');
  assert.deepEqual(feeds[1].observations, []);
  assert.equal(feeds[0].fetchedAt, Date.parse('2026-10-29T15:00:00Z'));
  assert.equal(feeds[0].observedAt, Date.parse('2026-10-29T14:00:00Z'));
  assert.equal(feeds[1].fetchedAt, 0);
  assert.equal(feeds[1].observedAt, 0);
});

test('countries without these feeds perform no optional reads', async () => {
  assert.deepEqual(await readRegionalEnergyFeeds('DE', async () => { throw new Error('unexpected read'); }, now), []);
});

test('a parked feed is not listed or read (searg, #11154)', async () => {
  const reads: string[] = [];
  const feeds = await readRegionalEnergyFeeds('AR', async key => { reads.push(key); return null; }, now);
  assert.deepEqual(reads, ['energy:regional:cammesa:v1']);
  assert.deepEqual(feeds.map(feed => feed.name), ['CAMMESA SADI']);
});

test('old source data stays stale after a fresh fetch', async () => {
  const feeds = await readRegionalEnergyFeeds('NG', async () => snapshot('niso', {
    observedAt: '2026-09-01T00:00:00.000Z',
    observations: [{ metric: 'generation.peak', period: '2026-09-01', value: 4000, unit: 'MW', area: '' }],
  }), now);
  assert.equal(feeds[0].status, 'stale');
  assert.equal(feeds[0].observations[0].stale, true);
});

test('a series budget from the feed registry overrides the feed budget for that metric only', async () => {
  const feeds = await readRegionalEnergyFeeds('BR', async key => key.includes('anp') ? snapshot('anp', {
    observedAt: '2026-09-30T23:59:59.999Z',
    observations: [
      // Weekly price 29 days old: past its 21-day series budget.
      { metric: 'fuel.retail_price', period: '2026-09-30', value: 6.2, unit: 'BRL/l', area: 'GASOLINA COMUM' },
      // Monthly trade of the same age: inside the feed's 120-day budget.
      { metric: 'fuel.imports', period: '2026-09', value: 1000, unit: 'm3', area: 'DIESEL' },
    ],
  }) : null, now);
  const anp = feeds.find(feed => feed.sourceId === 'anp')!;
  assert.equal(anp.observations.find(p => p.metric === 'fuel.retail_price')!.stale, true);
  assert.equal(anp.observations.find(p => p.metric === 'fuel.imports')!.stale, false);
  assert.equal(anp.status, 'partial');
});

test('a metric|unit series budget gives the monthly LPG survey its own limit beside the weekly prices', async () => {
  const lpg = (period: string) => ({ metric: 'fuel.retail_price', period, value: 768, unit: 'TWD/20kg', area: 'LPG 20 kg cylinder' });
  const weekly = (period: string) => ({ metric: 'fuel.retail_price', period, value: 31.1, unit: 'TWD/l', area: 'Unleaded 92' });
  const read = (observations: object[]) => readRegionalEnergyFeeds('TW', async () => snapshot('oil111', {
    dataUrls: ['https://www2.moeaea.gov.tw/oil111/Gasoline/CountyCityAvg/load'], observations,
  }), now);
  // 28 days after the first of its month, the current LPG survey is fresh; a weekly price that old is not.
  const [current] = await read([weekly('2026-10-25'), lpg('2026-10-01')]);
  assert.equal(current.status, 'available');
  const [old] = await read([weekly('2026-10-01'), lpg('2026-08-01')]);
  assert.deepEqual(old.observations.map(p => p.stale), [true, true]);
});

test('a local-calendar feed serves a date that has started in its own time zone', async () => {
  // 1 November in Fiji (UTC+12) began at 12:00Z on 31 October.
  const feeds = await readRegionalEnergyFeeds('FJ', async () => snapshot('fccc', {
    fetchedAt: '2026-10-31T12:20:00.000Z',
    dataUrls: ['https://fccc.gov.fj/x.pdf'],
    observations: [{ metric: 'fuel.retail_price', period: '2026-11-01', value: 3.7, unit: 'FJD/l', area: 'Motor Spirit; Schedule 1' }],
  }), Date.parse('2026-10-31T12:30:00Z'));
  assert.equal(feeds[0].status, 'available');
  assert.equal(feeds[0].observations[0].stale, false);
});

test('a cache failure is distinct from a source with no seed and does not discard peer feeds', async () => {
  const feeds = await readRegionalEnergyFeeds('BD', async key => {
    if (key.includes('petrobangla')) throw new Error('redis unavailable');
    return snapshot();
  }, now);
  assert.equal(feeds[0].status, 'available');
  assert.equal(feeds[1].status, 'error');
  assert.equal(feeds[1].error, 'cache_read_failed');
});

test('malformed, cross-source, and future records are not served', async () => {
  for (const record of [snapshot('niso'), snapshot('pgcb', { observations: [] }), snapshot('pgcb', { fetchedAt: '2099-01-01' }), snapshot('pgcb', {
    observations: [{ metric: 'demand', period: '2099-01-01', unit: 'MW', value: 1, area: '' }],
  })]) {
    const feeds = await readRegionalEnergyFeeds('BD', async key => key.includes('pgcb') ? record : null, now);
    assert.equal(feeds[0].status, 'error');
    assert.deepEqual(feeds[0].observations, []);
  }
});

test('fresh ANP prices do not conceal stale monthly trade', async () => {
  const feeds = await readRegionalEnergyFeeds('BR', async key => key.includes('anp') ? snapshot('anp', {
    observations: [
      { metric: 'fuel.imports', period: '2025-12', value: 500, unit: 'm3', area: 'DIESEL' },
      { metric: 'fuel.retail_price', period: '2026-10-24', value: 6.49, unit: 'BRL/l', area: 'GASOLINA COMUM' },
    ],
  }) : null, now);
  const anp = feeds.find(f => f.sourceId === 'anp')!;
  assert.equal(anp.status, 'partial');
  assert.equal(anp.observations.find(p => p.metric === 'fuel.imports')!.stale, true);
  assert.equal(anp.observations.find(p => p.metric === 'fuel.retail_price')!.stale, false);
});

test('a provider response survives publication envelope, Redis decoding and both profile paths', async t => {
  const html = readFileSync(new URL('./fixtures/regional-energy/pgcb.html', import.meta.url), 'utf8');
  const data = await fetchRegionalEnergyFeed('pgcb', {
    nowMs: now,
    fetchFn: async (url, options) => {
      assert.equal(url, 'https://erp.powergrid.gov.bd/w/generations/view_generations');
      assert.match(options.headers['User-Agent'], /WorldMonitor/);
      assert.equal(options.redirect, 'manual');
      return new Response(html);
    },
  });
  const published = buildEnvelope({ fetchedAt: now, recordCount: data.observations.length,
    sourceVersion: 'regional-energy-pgcb-v1', schemaVersion: 1, state: 'OK', data,
    ...regionalEnergyContentMeta(data), maxContentAgeMin: 720 });
  const savedEnv = { ...process.env }, savedFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = savedFetch;
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  });
  delete process.env.LOCAL_API_MODE;
  for (const spine of [null, { coverage: { hasMix: true }, sources: { mixYear: 2025 }, mix: { coalShare: 10 } }]) {
    installRedis({ 'energy:regional:pgcb:v1': published, 'energy:spine:v1:BD': spine });
    const response = await getCountryEnergyProfile({ request: new Request('https://www.worldmonitor.app'), pathParams: {}, headers: {} }, { countryCode: 'BD' });
    assert.equal(response.mixAvailable, spine !== null);
    const pgcb = response.regionalEnergyFeeds.find(f => f.sourceId === 'pgcb')!;
    assert.equal(pgcb.observations.find(p => p.metric === 'generation')!.value, 15636);
    assert.equal(pgcb.observations.find(p => p.metric === 'generation.solar')!.value, 0);
    assert.equal(pgcb.observedAt, Date.parse(data.observedAt));
    assert.equal(pgcb.licence, 'Unconfirmed');
    assert.deepEqual(pgcb.dataUrls, data.dataUrls);
    assert.equal(response.regionalEnergyFeeds.find(f => f.sourceId === 'petrobangla')!.status, 'unavailable');
    assert.ok(!JSON.stringify(response).includes('"_seed"'));
  }
});

test('optional cache failures disable response caching and recovery clears the marker on both profile paths', async t => {
  const savedEnv = { ...process.env }, savedFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = savedFetch;
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  });
  delete process.env.LOCAL_API_MODE;
  for (const spine of [null, { coverage: { hasMix: true }, sources: { mixYear: 2025 }, mix: { coalShare: 10 } }]) {
    const redis = installRedis({ 'energy:regional:pgcb:v1': snapshot(), 'energy:spine:v1:BD': spine });
    let failing = true;
    globalThis.fetch = async (input, init) => {
      if (failing && decodeURIComponent(String(input)).includes('/get/energy:regional:petrobangla:v1')) return new Response('unavailable', { status: 503 });
      return redis.fetchImpl(input, init);
    };
    for (const expectedError of [true, false]) {
      failing = expectedError;
      const request = new Request('https://www.worldmonitor.app');
      const response = await getCountryEnergyProfile({ request, pathParams: {}, headers: {} }, { countryCode: 'BD' });
      assert.equal(response.mixAvailable, spine !== null);
      assert.equal(response.regionalEnergyFeeds[0].sourceId, 'pgcb');
      assert.equal(response.regionalEnergyFeeds[0].error, '');
      const petrobangla = response.regionalEnergyFeeds.find(feed => feed.sourceId === 'petrobangla')!;
      assert.equal(petrobangla.error, expectedError ? 'cache_read_failed' : '');
      assert.equal(drainResponseHeaders(request)?.['X-No-Cache'], expectedError ? '1' : undefined);
    }
  }
});

test('Serbia does not present live hours as current once the live part stops updating', async () => {
  // Every partial run renews fetchedAt, so age alone must take the kept hours out.
  const fixture = (name: string) => readFileSync(new URL(`./fixtures/regional-energy/${name}`, import.meta.url), 'utf8');
  const start = Date.parse('2026-11-26T03:11:00Z');
  let liveBroken = false;
  const fetchFn = async (url: string) => new Response(
    url === emsLoadUrl('2026-11-26') ? (liveBroken ? '<html>maintenance</html>' : fixture('ems-live-2026-11-26.json'))
      : url === emsLoadUrl('2026-11-24') ? fixture('ems-live-2026-11-24-consolidated.json') : 'null');
  let snapshot: unknown = null;
  const liveHours: number[] = [];
  for (let run = 0; run <= 4; run++) {
    const nowMs = start + run * 3600000;
    const previous = snapshot;
    snapshot = await fetchRegionalEnergyFeed('ems', { fetchFn, nowMs, readSnapshot: async () => previous });
    const [feed] = await readRegionalEnergyFeeds('RS', async () => snapshot, nowMs);
    assert.equal(feed.status, 'available');
    assert.equal(feed.observations.filter(p => p.area === '').length, 8, `run ${run}: the consolidated day stays`);
    liveHours.push(feed.observations.filter(p => p.area === 'provisional').length);
    liveBroken = true;
  }
  // The newest live hour starts at 01:00Z: 2 h 11 min old at the first run, over five hours at the fourth.
  assert.deepEqual(liveHours, [3, 3, 3, 0, 0]);
});
