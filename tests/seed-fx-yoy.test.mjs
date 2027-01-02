import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import { fetchFxYoy, fxYoyContentMeta } from '../scripts/seed-fx-yoy.mjs';

const { monthly, tables } = JSON.parse(readFileSync(new URL('./fixtures/fx-yoy-2027-01-02.json', import.meta.url), 'utf8'));
const NOW = Date.UTC(2027, 0, 2, 7, 27);
const CURRENCIES = { SEK: 'SE', PLN: 'PL', UAH: 'UA', QAR: 'QA' };
// With a proxy set, a failed Yahoo request is retried through curl, which the fetch mock cannot stop.
delete process.env.PROXY_URL;
const realFetch = globalThis.fetch;
const realNow = Date.now;
afterEach(() => { globalThis.fetch = realFetch; Date.now = realNow; });

/** Run the seeder's fetch against the recorded responses. Daily quotes are not recorded, so they fail. */
async function run({ snapshots = tables, currencies = CURRENCIES } = {}) {
  const startedAt = realNow();
  Date.now = () => NOW + realNow() - startedAt;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname.endsWith('.currency-api.pages.dev')) {
      const usd = snapshots[url.hostname.split('.')[0]];
      return usd ? Response.json({ usd }) : new Response('', { status: 404 });
    }
    const bars = monthly[decodeURIComponent(url.pathname).match(/([A-Z]{3})USD=X$/)?.[1]];
    if (!bars || url.searchParams.get('interval') !== '1mo') return new Response('', { status: 404 });
    return Response.json({ chart: { result: [{ meta: {}, timestamp: bars.timestamps, indicators: { quote: [{ close: bars.closes }] } }] } });
  };
  const data = await fetchFxYoy({ currencies });
  return { data, row: (currency) => data.rates.find((r) => r.currency === currency) };
}

test('every currency is compared over the same 365 days', async () => {
  const { data, row } = await run();
  // Yahoo had emitted a January bar for SEK and not for the others, which gave SEK an 11-month window.
  assert.deepEqual(new Set(data.rates.map((r) => `${r.yearAgo} → ${r.asOf}`)), new Set(['2026-01-02 → 2027-01-02']));
  assert.equal(data.rates.length, 4);
  assert.equal(row('SEK').yoyChange, -13.6);
  assert.equal(row('PLN').yoyChange, -14.8);
  // Close to the central bank: 42.1701 per dollar on 2 January 2026 and 45.2258 on 31 December 2026, -6.8%. Yahoo gave -3.8%.
  assert.equal(row('UAH').yoyChange, -6.7);
  // The riyal is pegged. Yahoo's closes showed +3.9%.
  assert.equal(row('QAR').yoyChange, 0);
  assert.ok(Math.abs(row('SEK').currentRate - 1 / tables['2027-01-02'].sek) < 1e-12, 'rates are USD per unit');
});

test('the 24-month drawdown still comes from the monthly bars', async () => {
  const { row } = await run();
  assert.equal(row('SEK').drawdown24m, -16.3);
  assert.equal(row('PLN').drawdown24m, -15.2);
  assert.equal(row('UAH').drawdown24m, -7.3);
});

test('a missing table at either end moves both ends, so the window stays 365 days', async () => {
  // Today's table is not published, and the table a year before yesterday's is missing.
  const { '2027-01-02': _today, '2026-01-01': _anchor, ...snapshots } = tables;
  const { data } = await run({ snapshots });
  assert.deepEqual(new Set(data.rates.map((r) => `${r.yearAgo} → ${r.asOf}`)), new Set(['2025-12-31 → 2026-12-31']));
});

test('without both tables the change is null, and health sees no dated content', async () => {
  const { data, row } = await run({ snapshots: {}, currencies: { SEK: 'SE' } });
  assert.equal(row('SEK').yoyChange, null);
  assert.equal(row('SEK').asOf, null);
  assert.equal(row('SEK').drawdown24m, -16.3);
  assert.equal(fxYoyContentMeta(data), null);
});

test('a currency missing from one table has no change rather than another window', async () => {
  const { pln: _pln, ...withoutPln } = tables['2026-01-02'];
  const { row } = await run({ snapshots: { ...tables, '2026-01-02': withoutPln } });
  assert.equal(row('PLN').yoyChange, null);
  assert.equal(row('SEK').yoyChange, -13.6);
});

test('content age follows the staler of the two sources', () => {
  const meta = (asOf, drawdownAsOf) => new Date(fxYoyContentMeta({ rates: [{ asOf, drawdownAsOf }] }).newestItemAt).toISOString().slice(0, 10);
  assert.equal(meta('2026-12-31', '2026-12-20'), '2026-12-20');
  assert.equal(meta('2026-12-20', '2026-12-31'), '2026-12-20');
});
