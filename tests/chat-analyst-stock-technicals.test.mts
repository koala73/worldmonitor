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
    assert.match(messages[0]!.content, /cannot be computed rather than saying "no current reporting"/i);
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

  it('classifies Yahoo 429, 5xx, in-flight fetch abort, and body-read abort as transient request-failed', async () => {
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
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        assert.ok(init?.signal, 'signal must reach fetch');
        acFetch.abort();
        assert.equal(init.signal.aborted, true);
        throw new DOMException('Aborted', 'AbortError');
      }) as typeof fetch;
      const abortedInFetch = await fetchYahooHistoryOutcome('NVDA', '2y', acFetch.signal);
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
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('cancelling one caller stops that caller waiting without cancelling the underlying shared fetch', async () => {
    const ac = new AbortController();
    let resolveShared!: (v: StockHistoryResult | null) => void;
    const sharedPromise = new Promise<StockHistoryResult | null>((resolve) => { resolveShared = resolve; });
    let fetchCalls = 0;

    const callerA = loadAnalystStockTechnicals({
      currentTurn: 'Give me NVDA RSI',
      signal: ac.signal,
      fetchHistory: async () => {
        fetchCalls += 1;
        return sharedPromise;
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    const resA = await callerA;
    assert.ok(resA);
    assert.equal(resA.loaded, false);
    assert.equal(fetchCalls, 1);

    const candles = makeCandles(Array.from({ length: 220 }, (_, i) => 100 + i * 0.2));
    resolveShared({ candles, currency: 'USD' });
    const resolved = await sharedPromise;
    assert.ok(resolved);
    assert.equal(resolved.candles.length, 220);
  });
});
