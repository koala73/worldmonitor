// #12039: every stock row in market:stocks-bootstrap:v1 carries its provider
// observation time (`priceAt`, epoch ms), and a row kept from last-good keeps
// the time it was observed. Without it, the analyst labelled a Friday row kept
// into Tuesday's session as "today; market open".

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';

import { fetchYahooQuoteChart } from '../scripts/_yahoo-fetch.mjs';
import {
  fetchAuthorizedEquityQuotes,
  fetchFinnhubEquityQuote,
  toSeedQuote,
} from '../scripts/shared/market-quote-provider.mjs';
import marketQuoteRefresh from '../scripts/shared/market-quote-refresh.cjs';

const { mergeLastGoodQuotes } = marketQuoteRefresh;

const GC_LIVE_1D = JSON.parse(readFileSync(new URL('./fixtures/yahoo-closed-session/gc-f-1d-2026-11-02.json', import.meta.url), 'utf8'));

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function stubFinnhub(bodyBySymbol) {
  globalThis.fetch = async (url) => {
    const symbol = new URL(String(url)).searchParams.get('symbol');
    return new Response(JSON.stringify(bodyBySymbol[symbol] ?? {}), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

describe('Finnhub stock quotes carry the trade time', () => {
  it('reads the quote time `t` (seconds) as priceAt in ms', async () => {
    stubFinnhub({ AAPL: { c: 345.87, dp: -0.28, h: 350, l: 340, o: 347, pc: 346.84, t: 1796418000 } });
    const quote = await fetchFinnhubEquityQuote('AAPL', 'test-key');
    assert.equal(quote.priceAt, 1796418000_000);
  });

  it('leaves priceAt out when Finnhub sends no usable time', async () => {
    stubFinnhub({ AAPL: { c: 345.87, dp: -0.28, h: 350, l: 340, t: 0 } });
    const quote = await fetchFinnhubEquityQuote('AAPL', 'test-key');
    assert.ok(quote && !('priceAt' in quote), JSON.stringify(quote));
  });

  it('fetchAuthorizedEquityQuotes publishes the time on each seed row', async () => {
    stubFinnhub({ MSFT: { c: 450, dp: -3.66, h: 460, l: 449, t: 1796418000 } });
    const { quotes } = await fetchAuthorizedEquityQuotes({ symbols: ['MSFT'], finnhubKey: 'test-key', alphaVantageKey: '' });
    assert.deepEqual(quotes, [{ symbol: 'MSFT', name: 'MSFT', display: 'MSFT', price: 450, change: -3.66, sparkline: [], priceAt: 1796418000_000 }]);
  });
});

describe('toSeedQuote', () => {
  it('keeps a valid observation time and drops an invalid one', () => {
    assert.equal(toSeedQuote('AAPL', { price: 1, change: 0, sparkline: [], priceAt: 1796418000_000 }).priceAt, 1796418000_000);
    for (const priceAt of [undefined, 0, -1, Number.NaN, '1796418000000']) {
      assert.ok(!('priceAt' in toSeedQuote('AAPL', { price: 1, change: 0, sparkline: [], priceAt })), String(priceAt));
    }
  });
});

describe('Yahoo residual quotes for the stock seed', () => {
  const stub = (symbol) => async (url) => {
    assert.ok(url.endsWith(`/${encodeURIComponent(symbol)}`), `unexpected Yahoo request ${url}`);
    const chart = structuredClone(GC_LIVE_1D);
    chart.chart.result[0].meta.symbol = symbol;
    return chart;
  };

  it('stamps the last trade time on any symbol when asked', async () => {
    const quote = await fetchYahooQuoteChart('AAPL', { fetchJson: stub('AAPL'), delayMs: 0, stampPriceAt: true });
    assert.equal(quote.priceAt, GC_LIVE_1D.chart.result[0].meta.regularMarketTime * 1000);
  });

  it('leaves the commodity seed shape alone: no time on a non-energy quote unless asked', async () => {
    const quote = await fetchYahooQuoteChart('AAPL', { fetchJson: stub('AAPL'), delayMs: 0 });
    assert.ok(!('priceAt' in quote), JSON.stringify(Object.keys(quote)));
  });

  it('the stock seeder asks for it', () => {
    const source = readFileSync(new URL('../scripts/seed-market-quotes.mjs', import.meta.url), 'utf8');
    assert.match(source, /fetchYahooQuoteChart\(symbol, \{[^}]*\bstampPriceAt: true\b/);
  });
});

describe('a kept row keeps the time it was observed', () => {
  it('mergeLastGoodQuotes keeps the previous row and its priceAt; a fresh row brings its own', () => {
    const friday = Date.parse('2026-12-04T21:00:00Z');
    const tuesday = Date.parse('2026-12-08T15:00:00Z');
    const merged = mergeLastGoodQuotes(
      ['AAPL', 'MSFT'],
      [{ symbol: 'AAPL', price: 350, change: 1.2, priceAt: tuesday }],
      [{ symbol: 'AAPL', price: 345, change: -0.3, priceAt: friday }, { symbol: 'MSFT', price: 450, change: -3.66, priceAt: friday }],
    );
    assert.deepEqual(merged.map((q) => [q.symbol, q.priceAt]), [['AAPL', tuesday], ['MSFT', friday]]);
  });
});
