import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { getFoodPrices } from '../server/worldmonitor/economic/v1/get-food-prices';
import { buildFoodPriceSource } from '../server/worldmonitor/economic/v1/food-prices';
import sources from '../scripts/shared/food-price-sources.json';
import { drainResponseHeaders } from '../server/_shared/response-headers';

const now = Date.parse('2026-10-29T12:00:00Z');
const source = sources.find(source => source.id === 'da')!;
const row = { item: 'Rice', market: 'Market', marketType: 'retail', unit: 'kg', currency: 'PHP', origin: '', date: '2026-10-29', price: 55 };
const snapshot = (observations = [row]) => ({ fetchedAt: '2026-10-29T10:00:00Z', observations, contexts: [], reportUrl: source.url });

test('weekly price compares the same market, product, origin, currency and unit exactly seven days earlier', () => {
  const baseline = { ...row, date: '2026-10-22', price: 50 };
  const data = buildFoodPriceSource(source, snapshot([row, baseline,
    { ...baseline, unit: '20 kg', price: 1000 }, { ...baseline, origin: 'Imported', price: 40 },
    { ...baseline, market: 'Other market', price: 1 }, { ...baseline, currency: 'USD', price: 1 },
    { ...baseline, marketType: 'wholesale', price: 10 },
  ]), now);
  assert.equal(data.prices.length, 1);
  assert.equal(data.prices[0].wowAvailable, true);
  assert.equal(data.prices[0].wowPct, 10);
  assert.equal(data.prices[0].previousDate, '2026-10-22');
  assert.equal(data.status, 'current');
});

test('a missing or invalid baseline is unavailable, including zero prices and dates outside the exact week', () => {
  for (const baseline of [
    { ...row, date: '2026-10-21', price: 50 }, { ...row, date: '2026-10-22', price: 0 },
    { ...row, date: '2026-10-22', price: NaN }, { ...row, date: '2026-02-30', price: 50 },
  ]) {
    const data = buildFoodPriceSource(source, snapshot([row, baseline]), now);
    assert.equal(data.prices[0].wowAvailable, false);
    assert.equal(data.prices[0].previousDate, '');
  }
});

test('PriceCatcher survey items show their own date and latest baseline a week or more back; daily staples stay exact', () => {
  const my = sources.find(source => source.id === 'pricecatcher')!;
  const daily = { item: 'Tomatoes', market: 'Median', marketType: 'retail', unit: 'kg', currency: 'MYR', origin: '', date: '2026-10-29', price: 7 };
  const oil = { ...daily, item: 'Cooking oil, pure palm (Seri Murni)', unit: '5 kg', date: '2026-10-26', price: 31 };
  const chicken = { ...daily, item: 'Chicken (standard, cleaned)' };
  const data = buildFoodPriceSource(my, snapshot([daily, { ...daily, date: '2026-10-22', price: 5 }, { ...daily, date: '2026-10-21', price: 1 },
    chicken, { ...chicken, date: '2026-10-21', price: 1 }, { ...chicken, date: '2026-10-15', price: 1 },
    oil, { ...oil, date: '2026-10-23', price: 1 }, { ...oil, date: '2026-10-15', price: 30 }, { ...oil, date: '2026-10-12', price: 1 }]), now);
  const byItem = new Map(data.prices.map(price => [price.item, price]));
  assert.equal(data.latestReportDate, '2026-10-29');
  assert.deepEqual([byItem.get('Tomatoes')!.date, byItem.get('Tomatoes')!.previousDate, byItem.get('Tomatoes')!.wowPct], ['2026-10-29', '2026-10-22', 40]);
  // A daily staple whose exact week-earlier day is missing has no baseline, even though older rows exist.
  assert.deepEqual([byItem.get('Chicken (standard, cleaned)')!.wowAvailable, byItem.get('Chicken (standard, cleaned)')!.previousDate], [false, '']);
  // The oil survey on 26 October is shown on its own date and compared with the latest survey on or before 19 October.
  const oilPrice = byItem.get('Cooking oil, pure palm (Seri Murni)')!;
  assert.deepEqual([oilPrice.date, oilPrice.previousDate, oilPrice.previousPrice], ['2026-10-26', '2026-10-15', 30]);
  assert.equal(data.prices.length, 3);
  // A survey baseline more than 28 days back is not comparable.
  const gap = buildFoodPriceSource(my, snapshot([daily, { ...oil, date: '2026-10-26' }, { ...oil, date: '2026-09-27', price: 30 }]), now);
  assert.equal(gap.prices.find(price => price.item === oil.item)!.wowAvailable, false);
  const edge = buildFoodPriceSource(my, snapshot([daily, { ...oil, date: '2026-10-26' }, { ...oil, date: '2026-09-28', price: 30 }]), now);
  assert.equal(edge.prices.find(price => price.item === oil.item)!.previousDate, '2026-09-28');
  // A survey dated after the newest daily day does not hide the daily rows.
  const later = buildFoodPriceSource(my, snapshot([daily, { ...daily, date: '2026-10-22', price: 5 }, { ...oil, date: '2026-10-29' }, { ...oil, date: '2026-10-20', price: 30 }]),
    Date.parse('2026-10-30T12:00:00Z'));
  const laterOil = buildFoodPriceSource(my, snapshot([{ ...daily, date: '2026-10-27' }, { ...daily, date: '2026-10-20', price: 5 }, { ...oil, date: '2026-10-29' }]),
    Date.parse('2026-10-30T12:00:00Z'));
  assert.equal(later.prices.length, 2);
  assert.deepEqual(laterOil.prices.map(price => [price.item, price.date]).sort(), [['Cooking oil, pure palm (Seri Murni)', '2026-10-29'], ['Tomatoes', '2026-10-27']]);
  assert.equal(laterOil.latestReportDate, '2026-10-29');
  // Other sources keep one shared latest date and an exact seven-day baseline.
  const shared = buildFoodPriceSource(source, snapshot([row, { ...row, item: 'Oil', date: '2026-10-26' }, { ...row, date: '2026-10-21', price: 50 }]), now);
  assert.deepEqual(shared.prices.map(price => [price.item, price.wowAvailable]), [['Rice', false]]);
});

test('fresh fetch cannot make an old report current, and missing source data is explicit', () => {
  const data = buildFoodPriceSource(source, snapshot([{ ...row, date: '2026-09-01' }]), now);
  assert.equal(data.status, 'stale');
  assert.equal(data.latestReportDate, '2026-09-01');
  const oldFetch = buildFoodPriceSource(source, { ...snapshot(), fetchedAt: '2026-10-20T00:00:00Z' }, now);
  assert.equal(oldFetch.status, 'stale');
  assert.equal(buildFoodPriceSource(source, null, now).status, 'unavailable');
});

test('context-only Tunisia prices never receive weekly changes', () => {
  const tn = sources.find(source => source.id === 'onagri')!;
  const data = buildFoodPriceSource(tn, snapshot([row, { ...row, date: '2026-10-22', price: 50 }]), now);
  assert.equal(data.contextOnly, true);
  assert.equal(data.prices[0].wowAvailable, false);
});

test('monthly and annual additions keep dated context and never invent weekly comparisons', () => {
  for (const id of ['fewssd', 'fewsss', 'fewsye', 'fewsht', 'cso', 'statec', 'foagfruit', 'foagegg', 'foagmilk', 'csblv']) {
    const definition = sources.find(source => source.id === id)!;
    const data = buildFoodPriceSource(definition, snapshot([row, { ...row, date: '2026-10-22', price: 50 }]), now);
    assert.equal(data.prices[0].wowAvailable, false, id);
  }
  const benchmark = sources.find(source => source.id === 'statec')!;
  const data = buildFoodPriceSource(benchmark, snapshot([{ ...row, date: '2026-06-01' }]), now);
  assert.equal(data.cadence, 'annual');
  assert.equal(data.latestReportDate, '2026-06-01');
  assert.equal(data.status, 'current', 'fresh annual benchmark is current for its declared cadence');
  const cpi = sources.find(source => source.id === 'makstat')!;
  const context = { countryCode: 'MK', country: 'North Macedonia', referenceDate: '2026-09-01', title: 'Food CPI: 1.2% m/m (index)', url: cpi.url };
  const result = buildFoodPriceSource(cpi, { ...snapshot([]), contexts: [context] }, now);
  assert.equal(result.prices.length, 0);
  assert.equal(result.contexts[0].title, context.title);
  assert.equal(result.status, 'current');
});

test('the registry attribution reaches the response, empty when the publisher states none', () => {
  const uz = sources.find(source => source.id === 'statuz')!;
  assert.match(buildFoodPriceSource(uz, snapshot(), now).attribution, /CC BY 4\.0/);
  assert.equal(buildFoodPriceSource(source, snapshot(), now).attribution, '');
});

test('a dropped or future observation cannot appear as a current price', () => {
  const data = buildFoodPriceSource(source, snapshot([row, { ...row, item: 'Dropped', date: '2026-10-28' }, { ...row, date: '2026-11-01', price: 100 }]), now);
  assert.deepEqual(data.prices.map(price => price.item), ['Rice']);
});

const originalFetch = globalThis.fetch;
const env = Object.fromEntries(['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'LOCAL_API_MODE'].map(key => [key, process.env[key]]));
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test('RPC uses the real Redis batch reader and preserves unavailable source slots', async () => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://food-redis.example.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test';
  delete process.env.LOCAL_API_MODE;
  let calls = 0;
  const readKeys: string[] = [];
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /\/pipeline$/);
    calls++;
    const commands = JSON.parse(String(init?.body)) as string[][];
    for (const [op, ...keys] of commands) {
      if (op === 'MGET') readKeys.push(...keys);
      else if (keys[0]) readKeys.push(keys[0]);
    }
    const lookup = (key: string) => (key === 'economic:food-prices:da:v1'
      ? JSON.stringify({ _seed: { fetchedAt: now, recordCount: 1, sourceVersion: 'test', schemaVersion: 1, state: 'OK' }, data: snapshot() })
      : null);
    return new Response(JSON.stringify(commands.map(([op, ...keys]) => (
      op === 'MGET' ? { result: keys.map(lookup) } : { result: lookup(keys[0]!) }
    ))));
  };
  const request = new Request('https://www.worldmonitor.app/api/economic/v1/get-food-prices');
  const result = await getFoodPrices({ request } as never, {});
  assert.equal(calls, 1);
  assert.equal(readKeys.includes('economic:food-prices:tcb:v1'), false, 'parked tcb key must not be read (#12290)');
  assert.equal(readKeys.includes('economic:food-prices:gastat:v1'), false, 'parked gastat key must not be read (#12913)');
  assert.equal(readKeys.includes('economic:food-prices:mcba:v1'), false, 'parked mcba key must not be read (#13312)');
  const activeIds = sources.filter(source => !('parkedIssue' in source && source.parkedIssue)).map(source => source.id);
  assert.deepEqual(result.sources.map(source => source.id), activeIds);
  assert.equal(result.sources.some(source => source.id === 'tcb'), false, 'parked tcb source must be hidden (#12290)');
  assert.equal(result.sources.some(source => source.id === 'gastat'), false, 'parked gastat source must be hidden (#12913)');
  assert.equal(result.sources.some(source => source.id === 'mcba'), false, 'parked mcba source must be hidden (#13312)');
  assert.equal(result.sources.find(source => source.id === 'da')?.prices[0]?.price, 55);
  assert.equal(result.sources.find(source => source.id === 'pihps')?.status, 'unavailable');
  assert.equal(result.unavailable, false);
  assert.equal(drainResponseHeaders(request)?.['X-No-Cache'], '1');
});

test('missing Redis returns a non-cacheable unavailable result rather than invented prices', async () => {
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  const request = new Request('https://www.worldmonitor.app/api/economic/v1/get-food-prices');
  const result = await getFoodPrices({ request } as never, {});
  assert.equal(result.unavailable, true);
  assert.ok(result.sources.every(source => source.status === 'unavailable' && source.prices.length === 0));
  assert.equal(drainResponseHeaders(request)?.['X-No-Cache'], '1');
});

test('each country brief retains its own fetch age and incomplete GIEWS coverage is partial', () => {
  const giews = sources.find(source => source.id === 'giews')!;
  const contexts = [
    { countryCode: 'AFG', country: 'Afghanistan', referenceDate: '2026-09-15', title: 'Brief', url: source.url, fetchedAt: '2026-10-01T00:00:00Z', fetchFailed: true },
    { countryCode: 'BGD', country: 'Bangladesh', referenceDate: '2026-09-04', title: 'Brief', url: giews.url, fetchedAt: '2026-10-29T10:00:00Z' },
    { countryCode: 'MYS', country: 'Malaysia', referenceDate: '', title: 'Brief', url: giews.url, fetchedAt: '' },
  ];
  const data = buildFoodPriceSource(giews, { ...snapshot([]), contexts }, now);
  assert.equal(data.status, 'partial');
  assert.deepEqual(data.contexts.map(context => context.status), ['stale', 'current', 'unavailable']);
  assert.equal(data.contexts[0].fetchedAt, '2026-10-01T00:00:00Z');
  assert.equal(data.contexts[0].url, giews.url);
});
