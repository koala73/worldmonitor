import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  asksForStockTechnicals,
  computeMaDistanceMetrics,
  extractStockSymbols,
  loadAnalystStockTechnicals,
  parseDerivedMetricSpec,
  type StockHistoryResult,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-stock-technicals.ts';
import { assembleAnalystContext, buildActiveSources } from '../server/worldmonitor/intelligence/v1/chat-analyst-context.ts';
import {
  buildAnalystMessages,
  buildAnalystPriceGroundText,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-prompt.ts';
import { findUnsupportedPrices } from '../server/worldmonitor/intelligence/v1/chat-analyst-grounding.ts';
import { buildTechnicalSnapshot, fetchYahooHistoryOutcome, type Candle } from '../server/worldmonitor/market/v1/analyze-stock.ts';
import {
  ANALYST_STOCK_DAILY_PROVIDER_QUOTA_LIMIT,
  analystStockProviderQuotaKey,
  reserveAnalystStockProviderQuota,
} from '../server/_shared/analyst-stock-quota.ts';
import { sourceChipLabel } from '../src/utils/analyst-sources.ts';

function makeCandles(closes: number[], startMs = Date.UTC(2025, 0, 2)): Candle[] {
  return closes.map((close, i) => ({
    timestamp: startMs + i * 86_400_000,
    open: close * 0.995,
    high: close * 1.01,
    low: close * 0.99,
    close,
    volume: 1_000_000 + i * 2_500,
  }));
}

/** Independent reference implementation for EMA(period) seeded with SMA(period) and trailing sample z-score. */
function referenceEmaDistanceZScore(closes: number[], period: number, lookback: number) {
  const k = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const distances: number[] = [((closes[period - 1]! - ema) / ema) * 100];
  for (let i = period; i < closes.length; i += 1) {
    ema = closes[i]! * k + ema * (1 - k);
    distances.push(((closes[i]! - ema) / ema) * 100);
  }
  const win = distances.slice(-lookback);
  const mean = win.reduce((a, b) => a + b, 0) / win.length;
  const variance = win.reduce((a, b) => a + (b - mean) ** 2, 0) / (win.length - 1);
  const std = Math.sqrt(variance);
  const latest = win[win.length - 1]!;
  return { ema, distancePct: latest, mean, std, zScore: (latest - mean) / std };
}

describe('#12097 — stock technical intent detection', () => {
  it('triggers on explicit technical indicator and derived metric questions', () => {
    for (const query of [
      'Give me their tickers and z-score of their percentage distance from 200d EMA with a z-score lookback of 21 days',
      'What are NVDA technicals right now?',
      'Give me AAPL RSI, MACD, and support and resistance',
      'Is TSLA overbought or oversold?',
      'How far is MSFT from its 200-day EMA?',
      'What is CRWD ATR and max drawdown?',
      'Does PLTR have a golden cross?',
      'Give me NVDA trend and momentum',
      'What is AAPL Ichimoku cloud setup?',
      'Run stock analysis on 7203.T',
    ]) {
      assert.equal(asksForStockTechnicals(query), true, query);
    }
  });

  // #12106: both answers called a trend from one day's move.
  it('"Is Tesla in an uptrend?" requests Tesla\'s technicals', async () => {
    for (const query of ['Is Tesla in an uptrend?', 'Is NVDA in a downtrend?', 'Is AAPL trending up?']) {
      assert.equal(asksForStockTechnicals(query), true, query);
    }
    const requested: string[] = [];
    await loadAnalystStockTechnicals({
      currentTurn: 'Is Tesla in an uptrend?',
      fetchHistory: async (symbol) => { requested.push(symbol); return null; },
      nowMs: Date.UTC(2026, 11, 7, 16, 0),
    });
    assert.deepEqual(requested, ['TSLA']);

    // Non-stock trend questions must not request any stock history.
    requested.length = 0;
    for (const nonStock of ['Is inflation in an uptrend?', 'What are the global conflict trends?']) {
      await loadAnalystStockTechnicals({
        currentTurn: nonStock,
        fetchHistory: async (symbol) => { requested.push(symbol); return null; },
        nowMs: Date.UTC(2026, 11, 7, 16, 0),
      });
    }
    assert.deepEqual(requested, []);
  });

  it('does not trigger on geopolitical, macro, or ticker-only questions', () => {
    for (const query of [
      "Summarize today's geopolitical situation",
      'Highest risk countries and instability hotspots',
      'Why is the S&P 500 down today?',
      "What's the gold price and what's driving it?",
      'What is NATO support for Ukraine?',
      'Is there armed resistance in Myanmar?',
      'What is the escalation trend in the Red Sea?',
      'Tickers?',
      'Give me 5 cybersecurity companies benefiting from this.',
    ]) {
      assert.equal(asksForStockTechnicals(query), false, query);
    }
  });
});

describe('#12097 — ticker extraction from queries and prior assistant turns', () => {
  it('extracts explicit tickers, exchange-suffixed tickers, and known company names from the current query', () => {
    assert.deepEqual(extractStockSymbols('Compare $NVDA, AAPL, and BRK-B RSI and MACD'), ['NVDA', 'AAPL', 'BRK-B']);
    assert.deepEqual(extractStockSymbols("What is Toyota's 200d EMA and RSI?"), ['7203.T']);
    assert.deepEqual(extractStockSymbols('Give me RELIANCE.NS and 0700.HK technicals'), ['RELIANCE.NS', '0700.HK']);
    assert.deepEqual(extractStockSymbols('Analyze $S and $F technical setup'), ['S', 'F']);
  });

  it('extracts parenthesized tickers and known companies from the previous assistant turn on follow-ups', () => {
    const prevAssistant = [
      '1. **CrowdStrike (CRWD)** — endpoint leader.',
      '2. **Palo Alto Networks (NASDAQ: PANW)** — platform security.',
      '3. **SentinelOne (NYSE: S)** — autonomous defense.',
      '4. **Fortinet (FTNT)** — network firewalls.',
    ].join('\n');
    const query = 'Give me their tickers and z-score of their percentage distance from 200d EMA with a z-score lookback of 21 days';
    assert.deepEqual(extractStockSymbols(query, prevAssistant), ['CRWD', 'PANW', 'S', 'FTNT']);
  });

  it('filters out non-ticker acronyms and prose headers while capping symbol count', () => {
    const prevAssistant = [
      '**SIGNAL**',
      'NATO and US CISA issued an alert affecting EU and UK banks (UTC).',
      '1. CrowdStrike (CRWD), Palo Alto (PANW), Fortinet (FTNT), Zscaler (ZS), Cloudflare (NET), Okta (OKTA), Datadog (DDOG).',
    ].join('\n');
    const extracted = extractStockSymbols('Give me their 200d EMA z-score', prevAssistant);
    assert.deepEqual(extracted, ['CRWD', 'PANW', 'FTNT', 'ZS', 'NET', 'OKTA']);
    assert.ok(!extracted.includes('NATO'));
    assert.ok(!extracted.includes('CISA'));
    assert.ok(!extracted.includes('UTC'));
    assert.ok(!extracted.includes('SIGNAL'));
  });

  it('falls back to the prior user turn when neither current turn nor assistant named a new ticker', () => {
    assert.deepEqual(
      extractStockSymbols('What about its 21-day z-score from 200d EMA?', 'Momentum looks constructive.', "What is NVDA's RSI?"),
      ['NVDA'],
    );
  });
});

describe('#12097 — derived moving-average distance and z-score calculation', () => {
  it('parses moving-average period, type, and z-score lookback from natural questions', () => {
    assert.deepEqual(
      parseDerivedMetricSpec('Give me their tickers and z-score of their percentage distance from 200d EMA with a z-score lookback of 21 days'),
      { maType: 'ema', maPeriod: 200, zLookback: 21, zSeries: 'ma_distance' },
    );
    assert.deepEqual(
      parseDerivedMetricSpec('What is AAPL 50-day SMA distance with a 60d z-score?'),
      { maType: 'sma', maPeriod: 50, zLookback: 60, zSeries: 'ma_distance' },
    );
    assert.deepEqual(
      parseDerivedMetricSpec('How far is MSFT from its 200d EMA?'),
      { maType: 'ema', maPeriod: 200, zLookback: null },
    );
    assert.deepEqual(
      parseDerivedMetricSpec('Give me the 21-day z-score for NVDA'),
      { maType: null, maPeriod: null, zLookback: 21, zSeries: 'price' },
    );
    assert.deepEqual(
      parseDerivedMetricSpec("Give me AAPL's 21-day z-score of daily returns"),
      { maType: null, maPeriod: null, zLookback: 21, zSeries: 'returns' },
    );
    assert.deepEqual(
      parseDerivedMetricSpec("Give me AAPL's 21-day z-score of implied volatility"),
      { maType: null, maPeriod: null, zLookback: 21, zSeries: 'unsupported', unsupportedSeries: 'implied volatility' },
    );
  });

  it('computes textbook SMA-seeded EMA distance and Bessel-corrected rolling z-score', () => {
    const closes = Array.from({ length: 260 }, (_, i) => 100 + i * 0.25 + Math.sin(i / 5) * 3);
    const expected = referenceEmaDistanceZScore(closes, 200, 21);
    const actual = computeMaDistanceMetrics(closes, 'ema', 200, 21);
    assert.ok(actual);
    assert.ok(Math.abs(actual.maValue - expected.ema) < 1e-6);
    assert.ok(Math.abs(actual.distancePct - expected.distancePct) < 1e-6);
    assert.ok(actual.zScore !== null);
    assert.ok(Math.abs(actual.zScore - expected.zScore) < 1e-6);
    assert.ok(actual.zMeanPct !== null && Math.abs(actual.zMeanPct - expected.mean) < 1e-6);
    assert.ok(actual.zStdPct !== null && Math.abs(actual.zStdPct - expected.std) < 1e-6);
  });

  it('reports insufficient bars cleanly when history is shorter than the requested MA or lookback', () => {
    const shortCloses = Array.from({ length: 120 }, (_, i) => 50 + i * 0.2);
    assert.equal(computeMaDistanceMetrics(shortCloses, 'ema', 200, 21), null);

    const barelyEnoughForMa = Array.from({ length: 205 }, (_, i) => 50 + i * 0.2);
    const partial = computeMaDistanceMetrics(barelyEnoughForMa, 'ema', 200, 21);
    assert.ok(partial);
    assert.equal(partial.zScore, null);
    assert.equal(partial.neededBarsForZ, 220);
  });
});

describe('#12097 — end-to-end analyst context, Stock Analysis parity, and price grounding', () => {
  it('loads Stock Analysis technicals and requested 200d EMA 21d z-score, grounds every price, and surfaces the StockAnalysis source chip', async () => {
    const closes = Array.from({ length: 300 }, (_, i) => 120 + i * 0.3 + Math.sin(i / 4) * 2.5);
    const candles = makeCandles(closes);
    const panelSlice = candles.filter((c) => c.timestamp >= candles[candles.length - 1]!.timestamp - 183 * 86_400_000);
    const expectedTech = buildTechnicalSnapshot(panelSlice);
    const expectedZ = referenceEmaDistanceZScore(closes, 200, 21);

    const fetchHistory = async (symbol: string): Promise<StockHistoryResult | null> => {
      if (symbol === 'CRWD') return { candles, currency: 'USD' };
      return null;
    };

    const query = 'Give me their tickers and z-score of their percentage distance from 200d EMA with a z-score lookback of 21 days';
    const prevAssistant = '1. **CrowdStrike (CRWD)** — endpoint security.\n2. **UnknownCo (ZZZZ)** — unlisted.';

    const block = await loadAnalystStockTechnicals({
      currentTurn: query,
      prevAssistantTurn: prevAssistant,
      fetchHistory,
      nowMs: Date.UTC(2026, 11, 7, 16, 0),
    });

    assert.ok(block);
    assert.equal(block.loaded, true);
    assert.match(block.text, /^World Monitor Data: Stock Technicals/);
    assert.match(block.text, new RegExp(`CRWD \\(\\$${expectedTech.currentPrice.toFixed(2)}`));
    assert.match(block.text, new RegExp(`Rating ${expectedTech.signal} \\(score ${expectedTech.signalScore}/100\\)`));
    assert.match(block.text, new RegExp(`RSI\\(6/12/24\\) ${expectedTech.rsi6} / ${expectedTech.rsi12} / ${expectedTech.rsi24}`));
    assert.match(block.text, new RegExp(`MACD ${expectedTech.macdStatus}`));
    assert.match(block.text, new RegExp(`EMA200 \\$${expectedZ.ema.toFixed(2)}`));
    assert.match(block.text, new RegExp(`21d z-score of % distance from 200d EMA = ${expectedZ.zScore >= 0 ? '\\+' : ''}${expectedZ.zScore.toFixed(2)}`));
    assert.match(block.text, /ZZZZ: daily price history unavailable/);
    assert.match(block.text, /In World Monitor: the Stock Analysis panel\./);

    const ctx = await assembleAnalystContext(undefined, 'all', query, query, {
      prevAssistantTurn: prevAssistant,
      stockHistoryFetcher: fetchHistory,
    });
    assert.equal(ctx.stockTechnicalsLoaded, true);
    assert.ok(ctx.stockTechnicals?.includes('CRWD'));
    assert.ok(buildActiveSources(ctx, 'all').includes('StockAnalysis'));
    assert.ok(buildActiveSources(ctx, 'geo').includes('StockAnalysis'), 'no focus hides a question-requested stock block');
    assert.equal(sourceChipLabel('StockAnalysis'), 'Stock analysis');

    const messages = buildAnalystMessages({
      context: ctx,
      domainFocus: 'all',
      history: [{ role: 'assistant', content: prevAssistant }],
      query,
    });
    assert.match(messages[0]!.content, /Stock Analysis panel/);
    assert.match(messages[0]!.content, /state plainly which specific indicators or tickers cannot be computed/i);
    assert.ok(messages[messages.length - 1]!.content.includes('## World Monitor Data: Stock Technicals'));

    const groundText = buildAnalystPriceGroundText({
      context: ctx,
      domainFocus: 'all',
      history: [{ role: 'assistant', content: prevAssistant }],
      query,
    });
    const sampleAnswer = `CrowdStrike (CRWD) trades at $${expectedTech.currentPrice.toFixed(2)} vs its 200d EMA of $${expectedZ.ema.toFixed(2)} (z-score ${expectedZ.zScore.toFixed(2)}).`;
    assert.deepEqual(findUnsupportedPrices(sampleAnswer, groundText), []);
  });

  it('emits an explicit notice when a technical question has no resolvable ticker instead of letting the model say no current reporting', async () => {
    const block = await loadAnalystStockTechnicals({
      currentTurn: 'Give me their tickers and z-score of their percentage distance from 200d EMA with a z-score lookback of 21 days',
      prevAssistantTurn: '1. PrivateDefenseCo — makes drones.',
      fetchHistory: async () => null,
    });
    assert.ok(block);
    assert.equal(block.loaded, false);
    assert.match(block.text, /No public stock ticker was resolved/i);
    assert.match(block.text, /Stock Analysis panel/);
  });

  it('wires prevAssistantTurn from api/chat-analyst.ts into assembleAnalystContext', () => {
    const route = readFileSync(new URL('../api/chat-analyst.ts', import.meta.url), 'utf8');
    assert.match(route, /prevAssistantTurn/);
  });

  it('carries technical intent and derived spec onto a ticker-only follow-up without misfiring on news pivots', async () => {
    const closes = Array.from({ length: 260 }, (_, i) => 150 + i * 0.2 + Math.sin(i / 3) * 2);
    const candles = makeCandles(closes);
    const prevUserTurn = 'Give me NVDA z-score of percentage distance from 200d EMA with a 21-day lookback';

    const followUp = await loadAnalystStockTechnicals({
      currentTurn: 'What about AAPL?',
      prevUserTurn,
      fetchHistory: async (symbol) => (symbol === 'AAPL' ? { candles, currency: 'USD' } : null),
    });
    assert.ok(followUp);
    assert.equal(followUp.loaded, true);
    assert.deepEqual(followUp.symbols, ['AAPL']);
    assert.match(followUp.text, /21d z-score of % distance from 200d EMA/);

    const pivot = await loadAnalystStockTechnicals({
      currentTurn: 'Why is AAPL down today?',
      prevUserTurn,
      fetchHistory: async () => {
        throw new Error('should not fetch on a news pivot');
      },
    });
    assert.equal(pivot, undefined);
  });

  it('notes omitted tickers when a prior turn names more than the per-request cap', async () => {
    const closes = Array.from({ length: 260 }, (_, i) => 100 + i * 0.15 + Math.cos(i / 4));
    const candles = makeCandles(closes);
    const prevAssistant = '1. (CRWD) 2. (PANW) 3. (FTNT) 4. (ZS) 5. (NET) 6. (OKTA) 7. (DDOG) 8. (CHKP)';
    const block = await loadAnalystStockTechnicals({
      currentTurn: 'Give me their 200d EMA z-score',
      prevAssistantTurn: prevAssistant,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(block);
    assert.equal(block.symbols.length, 6);
    assert.match(block.text, /2 additional tickers omitted/i);
  });

  it('maps non-US exchange-prefixed tickers to Yahoo suffixes and allows explicit $TICKER / exchange tickers in NON_TICKER_TOKENS', () => {
    const prevAssistant = [
      '1. BAE Systems (LSE: BA)',
      '2. Rheinmetall (ETR: RHM)',
      '3. Thales (EPA: HO)',
      '4. Trend Micro (TYO: 4704)',
      '5. Tencent (HKEX: 0700)',
      '6. Saudi Aramco (TADAWUL: 2222)',
    ].join('\n');
    assert.deepEqual(
      extractStockSymbols('Give me their 200d EMA z-score', prevAssistant),
      ['BA.L', 'RHM.DE', 'HO.PA', '4704.T', '0700.HK', '2222.SR'],
    );
    assert.deepEqual(
      extractStockSymbols('Compare $NOW, $AI, (NYSE: LOW), (NASDAQ: ON), and (ASX: BHP) RSI'),
      ['NOW', 'AI', 'LOW', 'ON', 'BHP.AX'],
    );
  });

  it('suppresses geopolitical false positives (shell, visa, IAEA, ALL-CAPS prose)', () => {
    for (const query of [
      'What is the momentum of IAEA inspections?',
      'What is the trend in artillery shell production?',
      'What is the trend in visa restrictions?',
      'What is the volatility of meta-analysis estimates?',
      'WHAT IS THE TREND IN GAZA AND IRAN?',
    ]) {
      assert.equal(asksForStockTechnicals(query), false, query);
    }
  });

  it('preserves subunit currency GBp instead of inflating to GBP pound sign', async () => {
    const closes = Array.from({ length: 240 }, (_, i) => 1150 + i * 0.5);
    const candles = makeCandles(closes);
    const block = await loadAnalystStockTechnicals({
      currentTurn: 'Give me BA.L RSI and 200d EMA',
      fetchHistory: async () => ({ candles, currency: 'GBp' }),
    });
    assert.ok(block);
    assert.match(block.text, /BA\.L \(GBp /);
    assert.doesNotMatch(block.text, /£/);
  });

  it('parses MA and spelled-out moving averages, supports multi-hop ticker follow-ups, and reports insufficient bars for z-score-only queries', async () => {
    assert.deepEqual(parseDerivedMetricSpec('What is NVDA 50d MA distance?'), { maType: 'sma', maPeriod: 50, zLookback: null });
    assert.deepEqual(parseDerivedMetricSpec('Distance from 200-day exponential moving average with 21d z-score'), { maType: 'ema', maPeriod: 200, zLookback: 21, zSeries: 'ma_distance' });

    const shortCandles = makeCandles(Array.from({ length: 40 }, (_, i) => 100 + i));
    const shortBlock = await loadAnalystStockTechnicals({
      currentTurn: 'Give me 100d z-score for CRWD',
      fetchHistory: async () => ({ candles: shortCandles, currency: 'USD' }),
    });
    assert.ok(shortBlock);
    assert.match(shortBlock.text, /MA60 unavailable \(<60 daily bars\)/);
    assert.match(shortBlock.text, /100d closing-price z-score unavailable \(only 40 daily bars available; need at least 100\)/);

    const longCandles = makeCandles(Array.from({ length: 260 }, (_, i) => 100 + i * 0.2 + Math.sin(i / 4) * 2));
    const hop3 = await loadAnalystStockTechnicals({
      currentTurn: 'What about MSFT?',
      prevUserTurn: 'What about AAPL?',
      priorUserTurns: [
        'Give me NVDA 200d EMA 21d z-score',
        'What about AAPL?',
      ],
      fetchHistory: async () => ({ candles: longCandles, currency: 'USD' }),
    });
    assert.ok(hop3);
    assert.equal(hop3.loaded, true);
    assert.deepEqual(hop3.symbols, ['MSFT']);
    assert.match(hop3.text, /21d z-score of % distance from 200d EMA/);
  });

  it('rejects dollar prices, preserves M&M.NS, accepts company single-letter tickers, and avoids duplicate listings when an explicit ticker is given', () => {
    const prevWithPrices = [
      'Oil traded at $82.45, gold at $2,650.00, silver at $31.20, copper at $4.15, WTI at $78.90, Brent at $83.10.',
      'Relevant names: CrowdStrike (CRWD), Visa (V), SentinelOne (S), Alibaba (NYSE: BABA).',
      'Option (B) and Section (C) are not tickers.',
    ].join('\n');
    assert.deepEqual(
      extractStockSymbols('Give me their 200d EMA z-score', prevWithPrices),
      ['CRWD', 'V', 'S', 'BABA'],
    );
    assert.deepEqual(extractStockSymbols('Give me M&M.NS RSI'), ['M&M.NS']);
  });

  it('carries prior MA settings onto distance/lookback follow-ups, distinguishes daily-return vs unsupported z-scores, and refuses out-of-range periods without clamping', async () => {
    const closes = Array.from({ length: 260 }, (_, i) => 100 + i * 0.25 + Math.sin(i / 4) * 3);
    const candles = makeCandles(closes);

    const distanceFollowUp = await loadAnalystStockTechnicals({
      currentTurn: 'What is the 21-day z-score of that distance?',
      prevUserTurn: 'Give me AAPL distance from its 50d EMA',
      priorUserTurns: ['Give me AAPL distance from its 50d EMA'],
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(distanceFollowUp);
    assert.match(distanceFollowUp.text, /21d z-score of % distance from 50d EMA/);

    const lookbackAdjust = await loadAnalystStockTechnicals({
      currentTurn: 'Use a 30-day z-score instead',
      prevUserTurn: 'Give me AAPL 21-day z-score of distance from its 200d EMA',
      priorUserTurns: ['Give me AAPL 21-day z-score of distance from its 200d EMA'],
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(lookbackAdjust);
    assert.match(lookbackAdjust.text, /30d z-score of % distance from 200d EMA/);

    const returnsBlock = await loadAnalystStockTechnicals({
      currentTurn: "Give me AAPL's 21-day z-score of daily returns",
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(returnsBlock);
    assert.match(returnsBlock.text, /21d daily-return z-score = /);

    const unsupportedBlock = await loadAnalystStockTechnicals({
      currentTurn: "Give me AAPL's 21-day z-score of implied volatility",
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(unsupportedBlock);
    assert.match(unsupportedBlock.text, /21d z-score of implied volatility: unavailable/);

    const outOfRangeMa = await loadAnalystStockTechnicals({
      currentTurn: 'What is AAPL 400d SMA?',
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(outOfRangeMa);
    assert.match(outOfRangeMa.text, /Requested 400d SMA: unavailable \(supported period range is 2-300 trading days\)/);

    const outOfRangeZ = await loadAnalystStockTechnicals({
      currentTurn: 'What is AAPL 300-day z-score from 200d EMA?',
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(outOfRangeZ);
    assert.match(outOfRangeZ.text, /300d z-score unavailable \(supported lookback range is 2-252 trading days\)/);
  });

  it('classifies Yahoo 429, 5xx, in-flight fetch abort, body-read abort, and body-read timeout as transient request-failed', async () => {
    const origFetch = globalThis.fetch;
    let requestedUrl = '';
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        requestedUrl = String(input);
        return new Response('rate limited', { status: 429 });
      }) as typeof fetch;
      const rateLimited = await fetchYahooHistoryOutcome('NVDA', '2y');
      assert.equal(rateLimited.status, 'request-failed');
      assert.match(requestedUrl, /range=2y/);

      globalThis.fetch = (async () => new Response('upstream error', { status: 503 })) as typeof fetch;
      const serverErr = await fetchYahooHistoryOutcome('NVDA', '2y');
      assert.equal(serverErr.status, 'request-failed');

      const acFetch = new AbortController();
      let receivedSignal: AbortSignal | undefined;
      let signalAbortedInsideStub = false;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        receivedSignal = init?.signal ?? undefined;
        acFetch.abort();
        signalAbortedInsideStub = Boolean(receivedSignal?.aborted);
        throw new DOMException('Aborted', 'AbortError');
      }) as typeof fetch;
      const abortedInFetch = await fetchYahooHistoryOutcome('NVDA', '2y', acFetch.signal);
      assert.ok(receivedSignal, 'caller signal must be propagated to fetch');
      assert.equal(signalAbortedInsideStub, true, 'propagated signal must abort when caller aborts');
      assert.equal(abortedInFetch.status, 'request-failed');

      const acBody = new AbortController();
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        json: async () => {
          acBody.abort();
          throw new DOMException('Aborted during body read', 'AbortError');
        },
      }) as unknown as Response) as typeof fetch;
      const abortedInBody = await fetchYahooHistoryOutcome('NVDA', '2y', acBody.signal);
      assert.equal(abortedInBody.status, 'request-failed');

      // Body-read TimeoutError with NO caller signal must also classify as request-failed.
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new DOMException('Body read timed out', 'TimeoutError');
        },
      }) as unknown as Response) as typeof fetch;
      const timedOutInBody = await fetchYahooHistoryOutcome('NVDA', '2y');
      assert.equal(timedOutInBody.status, 'request-failed');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('cancelling one caller settles immediately before budget expiry without cancelling the underlying shared fetch', async () => {
    const ac = new AbortController();
    let resolveShared!: (v: StockHistoryResult | null) => void;
    let sharedSettled = false;
    const sharedPromise = new Promise<StockHistoryResult | null>((resolve) => {
      resolveShared = (v) => {
        sharedSettled = true;
        resolve(v);
      };
    });
    let fetchCalls = 0;

    const startedAt = Date.now();
    const callerA = loadAnalystStockTechnicals({
      currentTurn: 'Give me NVDA RSI',
      signal: ac.signal,
      // Long budget ensures callerA can only settle immediately via caller abort, not budget expiry.
      budgetMs: 60_000,
      fetchHistory: async () => {
        fetchCalls += 1;
        return sharedPromise;
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    const resA = await callerA;
    const elapsedMs = Date.now() - startedAt;
    assert.ok(resA);
    assert.equal(resA.loaded, false);
    assert.equal(fetchCalls, 1);
    assert.equal(sharedSettled, false, 'shared fetch must still be pending when caller abort settles');
    assert.ok(elapsedMs < 1_000, `abort must settle well before the 60s budget (elapsed=${elapsedMs}ms)`);

    const candles = makeCandles(Array.from({ length: 220 }, (_, i) => 100 + i * 0.2));
    resolveShared({ candles, currency: 'USD' });
    const resolved = await sharedPromise;
    assert.ok(resolved);
    assert.equal(resolved.candles.length, 220);
  });

  it('handles exchange-qualified $tickers once, separates MA from independent z-scores, computes log returns, rejects ATR z-scores, inherits latest series, drops intraday bars, and anchors 6m risk to nowMs', async () => {
    // 1. (LSE: $BA) resolves once to BA.L; standalone $BA stays BA; Agilent (A) resolves while prose-only Option (A) / Section (A) stay empty.
    assert.deepStrictEqual(extractStockSymbols('Analyze (LSE: $BA) RSI'), ['BA.L']);
    assert.deepStrictEqual(extractStockSymbols('Analyze $BA RSI'), ['BA']);
    assert.deepStrictEqual(
      extractStockSymbols('Give me technicals', 'Agilent (A) leads lab instruments.'),
      ['A'],
    );
    assert.deepStrictEqual(
      extractStockSymbols('Give me technicals', 'Compare Option (A) and Section (A).'),
      [],
    );

    const closes = Array.from({ length: 260 }, (_, i) => 100 + i * 0.25 + Math.sin(i * 0.2) * 3);
    const candles = makeCandles(closes);
    const latestTs = candles[candles.length - 1]!.timestamp;

    // 2. Explicit MA + explicit closing-price z-score must return BOTH (not MA-distance z-score).
    const separateBlock = await loadAnalystStockTechnicals({
      currentTurn: "Give me AAPL's 50-day EMA and its 21-day closing-price z-score",
      nowMs: latestTs + 86_400_000,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(separateBlock);
    assert.match(separateBlock.text, /Requested: 50d EMA \$/);
    assert.match(separateBlock.text, /Requested: 21d closing-price z-score = /);
    assert.doesNotMatch(separateBlock.text, /21d z-score of % distance from 50d EMA/);

    // 3. Log-return z-score computes ln(curr/prev)*100 for both "log returns" and "daily log returns",
    // while "volatility of daily log returns" remains unsupported.
    const logRetBlock = await loadAnalystStockTechnicals({
      currentTurn: "What is AAPL's 21-day z-score of log returns?",
      nowMs: latestTs + 86_400_000,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(logRetBlock);
    assert.match(logRetBlock.text, /Requested: 21d log-return z-score = /);

    const dailyLogRetBlock = await loadAnalystStockTechnicals({
      currentTurn: "Give me AAPL's 21-day z-score of daily log returns",
      nowMs: latestTs + 86_400_000,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(dailyLogRetBlock);
    assert.match(dailyLogRetBlock.text, /Requested: 21d log-return z-score = /);

    // Uppercase semantic modifiers like LOG / EXCESS must not be stripped as tickers.
    const upperLogRetBlock = await loadAnalystStockTechnicals({
      currentTurn: "Give me AAPL's 21-day z-score of LOG returns",
      nowMs: latestTs + 86_400_000,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(upperLogRetBlock);
    assert.match(upperLogRetBlock.text, /Requested: 21d log-return z-score = /);

    const excessRetBlock = await loadAnalystStockTechnicals({
      currentTurn: "Give me AAPL's 21-day z-score of EXCESS returns",
      nowMs: latestTs + 86_400_000,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(excessRetBlock);
    assert.match(excessRetBlock.text, /21d z-score of EXCESS returns: unavailable/i);
    assert.doesNotMatch(excessRetBlock.text, /daily-return z-score = /);

    // 3b. "price distance from its 200-day EMA" stays on MA-distance path, and "AAPL closing price" stays on price path.
    const priceDistBlock = await loadAnalystStockTechnicals({
      currentTurn: "Give me AAPL's 21-day z-score of price distance from its 200-day EMA",
      nowMs: latestTs + 86_400_000,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(priceDistBlock);
    assert.match(priceDistBlock.text, /21d z-score of % distance from 200d EMA = /);

    const tickerPrefixedPrice = await loadAnalystStockTechnicals({
      currentTurn: "Give me AAPL's 21-day z-score of AAPL closing price",
      nowMs: latestTs + 86_400_000,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(tickerPrefixedPrice);
    assert.match(tickerPrefixedPrice.text, /Requested: 21d closing-price z-score = /);

    // 4. Indicator operands like ATR and nested-cue operands like "volatility of daily returns"
    // report unavailable rather than substituting closing price or daily returns.
    const atrZBlock = await loadAnalystStockTechnicals({
      currentTurn: "What is AAPL's 21-day z-score of ATR?",
      nowMs: latestTs + 86_400_000,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(atrZBlock);
    assert.match(atrZBlock.text, /21d z-score of ATR: unavailable/i);
    assert.doesNotMatch(atrZBlock.text, /closing-price z-score = /);

    const volOfRetBlock = await loadAnalystStockTechnicals({
      currentTurn: "Give me AAPL's 21-day z-score of volatility of daily returns",
      nowMs: latestTs + 86_400_000,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(volOfRetBlock);
    assert.match(volOfRetBlock.text, /21d z-score of volatility of daily returns: unavailable/i);
    assert.doesNotMatch(volOfRetBlock.text, /daily-return z-score = /);

    // 4b. MA-distance z-score without an MA specification reports unavailable instead of closing-price z-score.
    const unspecifiedMaDist = await loadAnalystStockTechnicals({
      currentTurn: "Give me AAPL's 21-day z-score of distance from its moving average",
      nowMs: latestTs + 86_400_000,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(unspecifiedMaDist);
    assert.match(unspecifiedMaDist.text, /21d moving-average distance z-score unavailable \(specify a moving-average period and type/i);
    assert.doesNotMatch(unspecifiedMaDist.text, /closing-price z-score = /);

    // Preserve closing-price default for "z-score of AAPL".
    const aaplZBlock = await loadAnalystStockTechnicals({
      currentTurn: 'What is the 21-day z-score of AAPL?',
      nowMs: latestTs + 86_400_000,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(aaplZBlock);
    assert.match(aaplZBlock.text, /Requested: 21d closing-price z-score = /);

    // 5. Lookback follow-up inherits the most recent explicit series (daily returns), not an older MA.
    const latestSeriesFollowUp = await loadAnalystStockTechnicals({
      currentTurn: 'Use a 30-day z-score instead',
      priorUserTurns: [
        'Give me AAPL 200-day EMA distance z-score',
        "What is AAPL's 21-day daily-return z-score?",
      ],
      prevUserTurn: "What is AAPL's 21-day daily-return z-score?",
      nowMs: latestTs + 86_400_000,
      fetchHistory: async () => ({ candles, currency: 'USD' }),
    });
    assert.ok(latestSeriesFollowUp);
    assert.match(latestSeriesFollowUp.text, /Requested: 30d daily-return z-score = /);
    assert.doesNotMatch(latestSeriesFollowUp.text, /200d EMA/);

    // 6. Unfinished intraday daily bar (nowMs < regularSessionEndMs) is excluded from latest close.
    const intradayBlock = await loadAnalystStockTechnicals({
      currentTurn: 'Give me AAPL RSI',
      nowMs: latestTs + 3_600_000,
      fetchHistory: async () => ({
        candles,
        currency: 'USD',
        regularSessionStartMs: latestTs,
        regularSessionEndMs: latestTs + 6 * 3_600_000,
      }),
    });
    assert.ok(intradayBlock);
    const prevDate = new Date(candles[candles.length - 2]!.timestamp).toISOString().slice(0, 10);
    assert.match(intradayBlock.text, new RegExp(`latest close ${prevDate}, ${candles.length - 1} daily bars`));

    // 7. Halted listing anchors 6-month risk slice to nowMs (matching panel's Yahoo 6mo window).
    // Spike volatility 200 days before nowMs (inside latestTs-183d when halted 35 days, outside nowMs-183d).
    const haltedCloses = Array.from({ length: 260 }, (_, i) => {
      if (i === 100) return 50; // deep drawdown only inside the older window
      return 100 + i * 0.1;
    });
    const haltedCandles = makeCandles(haltedCloses);
    const haltedLatestTs = haltedCandles[haltedCandles.length - 1]!.timestamp;
    const haltedNowMs = haltedLatestTs + 35 * 86_400_000;
    const haltedBlock = await loadAnalystStockTechnicals({
      currentTurn: 'Give me AAPL RSI',
      nowMs: haltedNowMs,
      fetchHistory: async () => ({ candles: haltedCandles, currency: 'USD' }),
    });
    assert.ok(haltedBlock);
    const expectedPanelSlice = haltedCandles.filter((c) => c.timestamp >= haltedNowMs - 183 * 86_400_000);
    const expectedSnap = buildTechnicalSnapshot(expectedPanelSlice);
    assert.match(
      haltedBlock.text,
      new RegExp(`max drawdown ${(expectedSnap.maxDrawdown * 100).toFixed(1)}%`),
    );

    // 8. Long-halted listing with <30 bars in last 6 months reports Risk (6m) unavailable instead of
    // labeling 2-year full-history risk as "Risk (6m)", while still keeping EMA200.
    const longHaltedNowMs = haltedLatestTs + 163 * 86_400_000; // leaves ~20 bars inside last 183d
    const longHaltedBlock = await loadAnalystStockTechnicals({
      currentTurn: 'Give me AAPL 200d EMA',
      nowMs: longHaltedNowMs,
      fetchHistory: async () => ({ candles: haltedCandles, currency: 'USD' }),
    });
    assert.ok(longHaltedBlock);
    assert.match(longHaltedBlock.text, /Long MAs: EMA200 \$/);
    assert.match(longHaltedBlock.text, /Risk \(6m\): unavailable \(only \d+ daily bars in last 6 months; need at least 30\)/);
  });

  it('enforces per-user daily Yahoo provider-work quota (fail-closed, rolls back on cap/EXPIRE failure)', async () => {
    const fixedDate = new Date('2026-12-07T12:00:00Z');
    assert.match(analystStockProviderQuotaKey('user_1', fixedDate), /provider:analyst-yahoo:user_1:2026-12-07$/);
    assert.equal(ANALYST_STOCK_DAILY_PROVIDER_QUOTA_LIMIT, 60);

    // Missing identity fails closed.
    const missing = await reserveAnalystStockProviderQuota({
      userId: '   ',
      pipeline: async () => [],
      date: fixedDate,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.reason, 'missing-identity');

    // Redis outage fails closed.
    const outage = await reserveAnalystStockProviderQuota({
      userId: 'user_1',
      pipeline: async () => [],
      date: fixedDate,
    });
    assert.equal(outage.ok, false);
    if (!outage.ok) assert.equal(outage.reason, 'redis-unavailable');

    // Failed EXPIRE rolls back with DECR + EXPIRE and fails closed.
    const commandsSeen: Array<Array<string | number>> = [];
    const badExpire = await reserveAnalystStockProviderQuota({
      userId: 'user_1',
      pipeline: async (cmds) => {
        commandsSeen.push(...cmds);
        if (cmds[0]?.[0] === 'INCR') return [{ result: 1 }, { error: 'ERR expire' }];
        return [{ result: 0 }, { result: 1 }];
      },
      date: fixedDate,
    });
    assert.equal(badExpire.ok, false);
    if (!badExpire.ok) assert.equal(badExpire.reason, 'redis-unavailable');
    assert.ok(commandsSeen.some((c) => c[0] === 'DECR'));

    // Counter admits up to limit and rejects + rolls back above limit.
    let count = 0;
    const pipeline = async (cmds: Array<Array<string | number>>) => cmds.map((c) => {
      if (c[0] === 'INCR') { count += 1; return { result: count }; }
      if (c[0] === 'DECR') { count -= 1; return { result: count }; }
      if (c[0] === 'EXPIRE') return { result: 1 };
      return { result: null };
    });
    const r1 = await reserveAnalystStockProviderQuota({ userId: 'user_1', pipeline, limit: 2, date: fixedDate });
    const r2 = await reserveAnalystStockProviderQuota({ userId: 'user_1', pipeline, limit: 2, date: fixedDate });
    const r3 = await reserveAnalystStockProviderQuota({ userId: 'user_1', pipeline, limit: 2, date: fixedDate });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, false);
    if (!r3.ok) assert.equal(r3.reason, 'cap-exceeded');
    assert.equal(count, 2, 'over-cap attempt must roll back to the limit');
  });

  it('bounds uncached Yahoo fetches by daily quota, keeps Redis cache hits free, and stops on abort', async () => {
    const origFetch = globalThis.fetch;
    const origRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
    const origRedisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    const yahooPayload = (closes: number[]) => ({
      chart: {
        result: [{
          meta: { currency: 'USD' },
          timestamp: closes.map((_, i) => Math.floor((Date.UTC(2025, 0, 2) + i * 86_400_000) / 1000)),
          indicators: {
            quote: [{
              open: closes,
              high: closes.map((c) => c * 1.01),
              low: closes.map((c) => c * 0.99),
              close: closes,
              volume: closes.map(() => 1_000_000),
            }],
          },
        }],
      },
    });
    const sampleCloses = Array.from({ length: 220 }, (_, i) => 100 + i * 0.25);

    try {
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;

      // 1. Missing quotaUserId fails closed with zero Yahoo calls.
      let yahooCalls = 0;
      globalThis.fetch = (async () => {
        yahooCalls += 1;
        return new Response(JSON.stringify(yahooPayload(sampleCloses)), { status: 200 });
      }) as typeof fetch;

      const noId = await loadAnalystStockTechnicals({
        currentTurn: 'Give me RSI for $QTSTA',
      });
      assert.ok(noId);
      assert.equal(noId.loaded, false);
      assert.equal(yahooCalls, 0);
      assert.match(noId.text, /quota service unavailable/i);

      // 2. Daily quota limit=1 admits QTSTB (1 Yahoo call) and skips QTSTC with honest notice.
      let used = 0;
      const limitedPipeline = async (cmds: Array<Array<string | number>>) => cmds.map((c) => {
        if (c[0] === 'INCR') { used += 1; return { result: used }; }
        if (c[0] === 'DECR') { used -= 1; return { result: used }; }
        if (c[0] === 'EXPIRE') return { result: 1 };
        return { result: null };
      });
      const quotaBlocked = await loadAnalystStockTechnicals({
        currentTurn: 'Give me RSI for $QTSTB and $QTSTC',
        reserveProviderQuota: () => reserveAnalystStockProviderQuota({
          userId: 'user_cap_test',
          pipeline: limitedPipeline,
          limit: 1,
        }),
      });
      assert.ok(quotaBlocked);
      assert.equal(quotaBlocked.loaded, true);
      assert.equal(yahooCalls, 1, 'second uncached symbol must not call Yahoo once daily cap is reached');
      assert.match(quotaBlocked.text, /QTSTB.*Rating/);
      assert.match(quotaBlocked.text, /QTSTC.*daily stock technical lookup budget reached/i);

      // 3. Redis batch cache hit serves ticker without spending daily quota or calling Yahoo.
      process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
      process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
      let quotaChecks = 0;
      yahooCalls = 0;
      const cachedHistory: StockHistoryResult = {
        candles: makeCandles(sampleCloses),
        currency: 'USD',
      };
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('https://redis.example.test/pipeline')) {
          const cmds = JSON.parse(String(init?.body ?? '[]')) as string[][];
          const encoded = JSON.stringify(cachedHistory);
          const replies = cmds.map((cmd) => (
            cmd[0] === 'MGET'
              ? { result: cmd.slice(1).map(() => encoded) }
              : { result: encoded }
          ));
          return new Response(JSON.stringify(replies), { status: 200 });
        }
        yahooCalls += 1;
        return new Response('unexpected yahoo call', { status: 500 });
      }) as typeof fetch;

      const cachedResult = await loadAnalystStockTechnicals({
        currentTurn: 'Give me RSI for $QCHED',
        reserveProviderQuota: async () => {
          quotaChecks += 1;
          return { ok: false, reason: 'cap-exceeded', retryAfterSec: 60 };
        },
      });
      assert.ok(cachedResult);
      assert.equal(cachedResult.loaded, true);
      assert.equal(quotaChecks, 0, 'cached ticker must not consume daily provider quota');
      assert.equal(yahooCalls, 0, 'cached ticker must not call Yahoo');
      assert.match(cachedResult.text, /QCHED.*Rating/);

      // 4. Aborting while first uncached symbol is in flight prevents second symbol from starting.
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
      const ac = new AbortController();
      let quotaStarted = 0;
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
      globalThis.fetch = (async () => {
        ac.abort();
        await firstGate;
        return new Response(JSON.stringify(yahooPayload(sampleCloses)), { status: 200 });
      }) as typeof fetch;

      const abortedRun = await loadAnalystStockTechnicals({
        currentTurn: 'Give me RSI for $QABTA and $QABTB',
        signal: ac.signal,
        reserveProviderQuota: async () => {
          quotaStarted += 1;
          return { ok: true, newCount: quotaStarted, rollback: async () => {} };
        },
      });
      releaseFirst();
      assert.ok(abortedRun);
      assert.equal(quotaStarted, 1, 'second uncached symbol must not reserve quota or enter yahooGate after caller abort');

      // 5. Two concurrent cold requests for the same symbol charge quota ONCE (coalesced follower pays 0).
      let concurrentQuotaCalls = 0;
      let concurrentYahooCalls = 0;
      let releaseConcurrent!: () => void;
      const concurrentGate = new Promise<void>((resolve) => { releaseConcurrent = resolve; });
      globalThis.fetch = (async () => {
        concurrentYahooCalls += 1;
        await concurrentGate;
        return new Response(JSON.stringify(yahooPayload(sampleCloses)), { status: 200 });
      }) as typeof fetch;

      const req1 = loadAnalystStockTechnicals({
        currentTurn: 'Give me RSI for $QCOAL',
        budgetMs: 5_000,
        reserveProviderQuota: async () => {
          concurrentQuotaCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { ok: true, newCount: concurrentQuotaCalls, rollback: async () => {} };
        },
      });
      const req2 = loadAnalystStockTechnicals({
        currentTurn: 'Give me RSI for $QCOAL',
        budgetMs: 5_000,
        reserveProviderQuota: async () => {
          concurrentQuotaCalls += 1;
          return { ok: true, newCount: concurrentQuotaCalls, rollback: async () => {} };
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      releaseConcurrent();
      const [res1, res2] = await Promise.all([req1, req2]);
      assert.equal(res1?.loaded, true);
      assert.equal(res2?.loaded, true);
      assert.equal(concurrentQuotaCalls, 1, 'concurrent follower must not reserve a second quota slot');
      assert.equal(concurrentYahooCalls, 1, 'concurrent requests must share one Yahoo fetch');

      // 6. Aborting while reserveProviderQuota() is pending refunds the reservation and skips Yahoo.
      const lateAbortAc = new AbortController();
      let lateRollbacks = 0;
      let lateYahooCalls = 0;
      globalThis.fetch = (async () => {
        lateYahooCalls += 1;
        return new Response(JSON.stringify(yahooPayload(sampleCloses)), { status: 200 });
      }) as typeof fetch;
      const lateAbortRes = await loadAnalystStockTechnicals({
        currentTurn: 'Give me RSI for $QLATE',
        signal: lateAbortAc.signal,
        budgetMs: 5_000,
        reserveProviderQuota: async () => {
          lateAbortAc.abort();
          return {
            ok: true,
            newCount: 1,
            rollback: async () => { lateRollbacks += 1; },
          };
        },
      });
      assert.ok(lateAbortRes);
      assert.equal(lateAbortRes.loaded, false);
      assert.equal(lateRollbacks, 1, 'aborted caller during quota await must roll back its reservation');
      assert.equal(lateYahooCalls, 0, 'aborted caller during quota await must not call Yahoo');

      // 7. Pre-close Yahoo fetch strips the in-progress intraday bar BEFORE writing to Redis,
      // so a post-close reader never serves that intraday bar as the day's final close.
      process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
      process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
      const nowSec = Math.floor(Date.now() / 1000);
      const intradayCloses = Array.from({ length: 60 }, (_, i) => 100 + i);
      const intradayTimestamps = intradayCloses.map((_, i) => (
        i === intradayCloses.length - 1
          ? nowSec - 600 // current open session bar
          : nowSec - (intradayCloses.length - i) * 86_400
      ));
      let writtenCachePayload: StockHistoryResult | null = null;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('https://redis.example.test/pipeline')) {
          const cmds = JSON.parse(String(init?.body ?? '[]')) as string[][];
          const replies = cmds.map((cmd) => (
            cmd[0] === 'MGET'
              ? { result: cmd.slice(1).map(() => null) }
              : { result: null }
          ));
          return new Response(JSON.stringify(replies), { status: 200 });
        }
        if (url.startsWith('https://redis.example.test/get/')) {
          return new Response(JSON.stringify({ result: null }), { status: 200 });
        }
        if (url === 'https://redis.example.test/' && init?.method === 'POST') {
          const cmd = JSON.parse(String(init.body)) as string[];
          if (cmd[0] === 'SET' && cmd[2]) {
            writtenCachePayload = JSON.parse(cmd[2]) as StockHistoryResult;
          }
          return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
        }
        return new Response(JSON.stringify({
          chart: {
            result: [{
              meta: {
                currency: 'USD',
                currentTradingPeriod: {
                  regular: { start: nowSec - 3_600, end: nowSec + 3_600 },
                },
              },
              timestamp: intradayTimestamps,
              indicators: {
                quote: [{
                  open: intradayCloses,
                  high: intradayCloses.map((c) => c + 1),
                  low: intradayCloses.map((c) => c - 1),
                  close: intradayCloses,
                  volume: intradayCloses.map(() => 1_000_000),
                }],
              },
            }],
          },
        }), { status: 200 });
      }) as typeof fetch;

      const preCloseRes = await loadAnalystStockTechnicals({
        currentTurn: 'Give me RSI for $QINTR',
        budgetMs: 5_000,
        reserveProviderQuota: async () => ({ ok: true, newCount: 1, rollback: async () => {} }),
      });
      assert.ok(preCloseRes);
      assert.equal(preCloseRes.loaded, true);
      assert.ok(writtenCachePayload, 'settled history must be cached in Redis');
      const cachedSettled = writtenCachePayload as StockHistoryResult;
      assert.equal(
        cachedSettled.candles.length,
        intradayCloses.length - 1,
        'in-progress intraday bar must be stripped before writing to Redis',
      );
      assert.equal(
        cachedSettled.candles.at(-1)?.timestamp,
        intradayTimestamps.at(-2)! * 1000,
        'Redis must store the previous settled session as the final candle, not drop an older bar',
      );
      assert.equal(
        cachedSettled.regularSessionEndMs,
        (nowSec + 3_600) * 1000,
        'cached history must preserve regularSessionEndMs for caller-side nowMs filtering',
      );
    } finally {
      globalThis.fetch = origFetch;
      if (origRedisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = origRedisUrl;
      if (origRedisToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = origRedisToken;
    }
  });
});
