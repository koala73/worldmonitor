import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { collectFoodSource } from '../scripts/lib/food-prices-fetch.mjs';
import { mergeFoodSnapshot } from '../scripts/lib/food-prices-seed.mjs';
import { buildFoodPriceSource, FOOD_PRICE_SOURCES } from '../server/worldmonitor/economic/v1/food-prices.ts';

// Five original IPC-PM-2015 series from 2026-12-11, including diesel and annual bread.
const xml = readFileSync(new URL('./fixtures/food-prices/insee.xml', import.meta.url), 'utf8');
const url = 'https://bdm.insee.fr/series/sdmx/data/IPC-PM-2015?lastNObservations=1';
const now = new Date('2026-12-11T10:21:00Z');
const collect = (body = xml, at = now) => collectFoodSource('insee', {
  now: at,
  fetchFn: async target => {
    assert.equal(target, url);
    return new Response(body, { headers: { 'Content-Type': 'application/xml' } });
  },
});

test('the food-price card receives three metropolitan French retail prices with their month and publisher update', async () => {
  const definition = FOOD_PRICE_SOURCES.find(source => source.id === 'insee');
  assert.ok(definition, 'France must be registered with GetFoodPrices');
  const snapshot = mergeFoodSnapshot(undefined, await collect());
  const source = buildFoodPriceSource(definition, snapshot, now.getTime());
  assert.equal(source.countryCode, 'FR');
  assert.equal(source.cadence, 'monthly');
  assert.equal(source.contextOnly, true);
  assert.equal(source.status, 'current');
  assert.equal(source.url, url);
  assert.equal(source.latestReportDate, '2026-11-01');
  assert.match(source.attribution, /Insee/i);
  assert.deepEqual(source.prices.map(p => [p.item, p.price]), [['Apples', 3.14], ['Baguette', 4.13], ['Tomatoes', 4.24]]);
  assert.ok(source.prices.every(p => p.date === '2026-11-01' && p.market === 'Metropolitan France' && p.marketType === 'retail'
    && p.currency === 'EUR' && p.unit === '1 kg' && !p.wowAvailable));
  assert.equal(source.contexts.length, 1);
  assert.match(source.contexts[0].title, /Insee.*2026-12-11/i);
  assert.equal(source.contexts[0].referenceDate, '2026-11-01');
  const card = JSON.parse(readFileSync(new URL('./fixtures/food-prices/insee-card.json', import.meta.url), 'utf8'));
  assert.deepEqual(card.sources, [source], 'the browser fixture must match the public reader');
});

test('a withdrawn or lagging price is absent from the latest report and a revised price replaces its previous value', async () => {
  const previous = await collect();
  const revised = xml.replace('OBS_VALUE="4.13" OBS_STATUS="A"', 'OBS_STATUS="O"')
    .replace('TIME_PERIOD="2026-11" OBS_VALUE="4.24"', 'TIME_PERIOD="2026-10" OBS_VALUE="4.24"')
    .replace('OBS_VALUE="3.14"', 'OBS_VALUE="3.21"');
  const merged = mergeFoodSnapshot(previous, await collect(revised));
  assert.deepEqual(merged.observations.map(row => [row.item, row.price]), [['Apples', 3.21]]);
});

test('a monthly report can lag by three calendar months across New Year, but older or future prices cannot refresh it', async () => {
  const at = new Date('2027-02-01T00:00:00Z');
  assert.equal((await collect(xml, at)).observations.length, 3);
  await assert.rejects(collect(xml, new Date('2027-03-01T00:00:00Z')), /no .*prices/i);
  await assert.rejects(collect(xml.replaceAll('TIME_PERIOD="2026-11"', 'TIME_PERIOD="2027-01"')), /future/i);
});

test('a changed unit, ambiguous observations or a truncated feed cannot publish a price', async () => {
  await assert.rejects(collect(xml.replace('Tomatoes (1 kg)', 'Tomatoes (500 g)')), /unit|metadata/i);
  const obs = /<Obs [^>]*OBS_VALUE="4.13"[^>]*\/>/.exec(xml)[0];
  await assert.rejects(collect(xml.replace(obs, obs + obs)), /observation/i);
  await assert.rejects(collect(xml.slice(0, -80)));
});

test('non-decimal prices and impossible publisher updates never become valid releases', async () => {
  await assert.rejects(collect(xml.replace('OBS_VALUE="4.13"', 'OBS_VALUE="0x10"')), /price/i);
  await assert.rejects(collect(xml.replaceAll('LAST_UPDATE="2026-12-11"', 'LAST_UPDATE="2026-11-31"')), /update/i);
});
