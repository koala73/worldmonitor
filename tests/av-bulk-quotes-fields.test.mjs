// Alpha Vantage REALTIME_BULK_QUOTES rows name their fields `close`,
// `previous_close` and `change_percent` (#12048). The parser used to read
// `price` and `previous close`, so every row parsed as NaN and was dropped.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { fetchAvBulkQuotes } from '../scripts/_shared-av.mjs';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function serve(body) {
  globalThis.fetch = async () => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

const ROWS = [
  {
    symbol: 'MSFT', timestamp: '2026-12-04 20:59:58.120', open: '417.61', high: '419.649',
    low: '416.2601', close: '418.16', volume: '17145307', previous_close: '416.72',
    change: '1.44', change_percent: '0.3456',
  },
  {
    symbol: 'URA', timestamp: '2026-12-04 20:59:50.451', open: '30.1', high: '30.5',
    low: '29.9', close: '30.13', volume: '2100000', previous_close: '',
    change: '-1.16', change_percent: '-3.7100',
  },
];

test('reads close, previous_close and change_percent from bulk rows', async () => {
  serve({ endpoint: 'Realtime Bulk Quotes', data: ROWS });
  const quotes = await fetchAvBulkQuotes(['MSFT', 'URA'], 'test-key');

  assert.equal(quotes.size, 2);
  const msft = quotes.get('MSFT');
  assert.equal(msft.price, 418.16);
  assert.equal(msft.prevClose, 416.72);
  assert.equal(msft.volume, 17145307);
  assert.ok(Math.abs(msft.change - ((418.16 - 416.72) / 416.72) * 100) < 1e-9);

  // No previous close: fall back to the row's change_percent.
  const ura = quotes.get('URA');
  assert.equal(ura.price, 30.13);
  assert.equal(ura.prevClose, null);
  assert.equal(ura.change, -3.71);
});

test('rejects the illustration payload a non-premium key receives', async () => {
  serve({
    endpoint: 'Realtime Bulk Quotes',
    message: 'This is a premium endpoint. ***THE SAMPLE DATA SCHEMA BELOW IS ARTIFICIAL AND FOR ILLUSTRATION PURPOSES ONLY***.',
    data: ROWS,
  });
  const quotes = await fetchAvBulkQuotes(['MSFT', 'URA'], 'free-key');
  assert.equal(quotes.size, 0);
});
