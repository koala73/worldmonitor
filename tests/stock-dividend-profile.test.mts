import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
  fetchDividendProfile,
  buildAnalysisResponse,
  buildTechnicalSnapshot,
  getFallbackOverlay,
  type AnalystData,
  type DividendProfile,
} from '../server/worldmonitor/market/v1/analyze-stock.ts';
import { withYahooQuoteSummaryAuth } from './helpers/yahoo-quote-summary-auth.mts';
import { __resetYahooQuoteSummaryForTests } from '../server/worldmonitor/market/v1/_yahoo-quote-summary.ts';

const emptyAnalystData: AnalystData = {
  analystConsensus: { strongBuy: 0, buy: 0, hold: 0, sell: 0, strongSell: 0, total: 0, period: '' },
  priceTarget: { numberOfAnalysts: 0 },
  recentUpgrades: [],
};

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  __resetYahooQuoteSummaryForTests();
});

function makeDividendChartPayload(dividends: Record<string, { amount: number; date: number }>) {
  return {
    chart: {
      result: [
        {
          meta: { currency: 'USD' },
          // First monthly bar of a `range=5y` chart: five years before today.
          timestamp: [Math.floor(Date.now() / 1000) - 5 * 365 * 24 * 3600],
          events: { dividends },
          indicators: { quote: [{ open: [100], high: [101], low: [99], close: [100], volume: [1_000_000] }] },
        },
      ],
    },
  };
}

function makeQuarterlyDividends(): Record<string, { amount: number; date: number }> {
  const now = Math.floor(Date.now() / 1000);
  const oneYear = 365.25 * 24 * 3600;
  const divs: Record<string, { amount: number; date: number }> = {};
  for (let y = 0; y < 5; y++) {
    for (let q = 0; q < 4; q++) {
      const ts = Math.floor(now - (y * oneYear) + (q * oneYear / 4));
      const amount = 0.5 + y * 0.05;
      divs[String(ts)] = { amount, date: ts };
    }
  }
  return divs;
}

function makeCalendarQuartersThroughNow(
  nowMs: number,
  completedPriorYears: number,
): Record<string, { amount: number; date: number }> {
  const currentYear = new Date(nowMs).getFullYear();
  const startYear = currentYear - completedPriorYears;
  const divs: Record<string, { amount: number; date: number }> = {};
  for (let yearIndex = 0; yearIndex <= completedPriorYears; yearIndex++) {
    const year = startYear + yearIndex;
    const amount = 0.50 + yearIndex * 0.05;
    for (let q = 0; q < 4; q++) {
      const tsMs = Date.UTC(year, q * 3, 15);
      if (tsMs > nowMs) continue;
      const ts = Math.floor(tsMs / 1000);
      divs[String(ts)] = { amount, date: ts };
    }
  }
  return divs;
}

describe('fetchDividendProfile', () => {
  it('returns empty profile when no dividend events', async () => {
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => {
      return new Response(JSON.stringify({ chart: { result: [{ meta: {}, events: {} }] } }), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('GOOG', 170);
    assert.equal(profile.dividendYield, 0);
    assert.equal(profile.dividendFrequency, '');
    assert.equal(profile.dividendCagr, 0);
  });

  it('returns empty profile on fetch failure', async () => {
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => {
      return new Response('', { status: 500 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('FAIL', 100);
    assert.equal(profile.dividendYield, 0);
  });

  it('computes yield, frequency, and CAGR from quarterly dividends', async () => {
    const divs = makeQuarterlyDividends();
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => {
      return new Response(JSON.stringify(makeDividendChartPayload(divs)), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('JNJ', 160);
    assert.ok(profile.dividendYield > 0, 'yield should be positive');
    assert.equal(profile.dividendFrequency, 'Quarterly');
    assert.ok(profile.exDividendDate > 0, 'ex-dividend date should be set');
    assert.ok(profile.trailingAnnualDividendRate > 0, 'trailing rate should be positive');
  });

  it('produces a non-zero CAGR for a quarterly payer with several full calendar years', async () => {
    const divs = makeCalendarQuartersThroughNow(Date.now(), 4);
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => {
      return new Response(JSON.stringify(makeDividendChartPayload(divs)), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('KO', 100);
    assert.equal(profile.dividendFrequency, 'Quarterly');
    assert.ok(
      profile.dividendCagr > 0,
      `quarterly payer should have non-zero CAGR; got ${profile.dividendCagr}`,
    );
    // (0.65 / 0.50) ^ (1/3) - 1 ~= 9.14% — round to 1dp.
    assert.ok(
      profile.dividendCagr > 8 && profile.dividendCagr < 10,
      `CAGR should be roughly 9%; got ${profile.dividendCagr}`,
    );
  });

  // Yahoo's `range=5y` is a rolling window: its first monthly bar is five years
  // before today, not January 1, so the oldest calendar year holds only the
  // payments after that bar.
  function flatQuarterlyPayments(fromMs: number, toMs: number): Record<string, { amount: number; date: number }> {
    const divs: Record<string, { amount: number; date: number }> = {};
    for (let year = new Date(fromMs).getUTCFullYear(); year <= new Date(toMs).getUTCFullYear(); year++) {
      for (const month of [2, 5, 8, 11]) {
        const tsMs = Date.UTC(year, month, 15, 12);
        if (tsMs <= fromMs || tsMs > toMs) continue;
        divs[String(tsMs / 1000)] = { amount: 0.5, date: tsMs / 1000 };
      }
    }
    return divs;
  }

  it('ignores the partial first year of the rolling window (flat payer has 0% CAGR)', async () => {
    const currentYear = new Date().getFullYear();
    const windowStartMs = Date.UTC(currentYear - 5, 6, 1, 4);
    const payload = makeDividendChartPayload(flatQuarterlyPayments(windowStartMs, Date.now()));
    payload.chart.result[0].timestamp = [windowStartMs / 1000];
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => new Response(JSON.stringify(payload), { status: 200 }))) as typeof fetch;
    const profile = await fetchDividendProfile('FLAT', 100);
    // The window's first year has only the Sep and Dec payments ($1.00 vs $2.00
    // in every full year); counting it as complete reports ~18.92% growth.
    assert.equal(profile.dividendCagr, 0);
  });

  it('keeps the oldest year when the window starts on January 1', async () => {
    const currentYear = new Date().getFullYear();
    const windowStartMs = Date.UTC(currentYear - 4, 0, 1, 5); // a New York bar: 00:00 ET
    const payload = makeDividendChartPayload(makeCalendarQuartersThroughNow(Date.now(), 4));
    payload.chart.result[0].timestamp = [windowStartMs / 1000];
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => new Response(JSON.stringify(payload), { status: 200 }))) as typeof fetch;
    const profile = await fetchDividendProfile('KO', 100);
    // (0.65 / 0.50) ^ (1/3) - 1 = 9.14%: currentYear - 4 is complete and counted.
    assert.equal(profile.dividendCagr, 9.14);
  });

  it('starts the window at the first bar, so a recent listing skips its partial first year', async () => {
    // Listed in July three years ago: Yahoo's 5y chart starts at the listing.
    const currentYear = new Date().getFullYear();
    const listedMs = Date.UTC(currentYear - 3, 6, 1, 13);
    const payload = makeDividendChartPayload(flatQuarterlyPayments(listedMs, Date.now()));
    payload.chart.result[0].timestamp = [listedMs / 1000];
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => new Response(JSON.stringify(payload), { status: 200 }))) as typeof fetch;
    const profile = await fetchDividendProfile('IPO', 100);
    assert.equal(profile.dividendCagr, 0);
  });

  // A flat monthly payer whose history starts five years before the real
  // clock. Payments land on the 2nd at 13:00 UTC, after midnight of January 2
  // in every time zone, so while the window start is within the one-day
  // tolerance of January 1 (that year then counts as complete) it still holds
  // all 12 payments. Otherwise the first year holds at least one payment but
  // fewer than 12, so tests built on it catch a counted partial year all year.
  // (Freezing Date instead would stall yahooGate(), which spaces requests by
  // Date.now() against the previous test's real timestamp.)
  function flatMonthlyPaymentsSinceFiveYearsAgo(): { fiveYearsAgo: Date; divs: Record<string, { amount: number; date: number }> } {
    const nowMs = Date.now();
    const fiveYearsAgo = new Date(nowMs);
    fiveYearsAgo.setFullYear(fiveYearsAgo.getFullYear() - 5);
    const divs: Record<string, { amount: number; date: number }> = {};
    const add = (tsMs: number) => {
      const ts = Math.floor(tsMs / 1000);
      divs[String(ts)] = { amount: 0.5, date: ts };
    };
    let firstYearPayments = 0;
    for (let year = fiveYearsAgo.getUTCFullYear(); year <= new Date(nowMs).getUTCFullYear(); year++) {
      for (let month = 0; month < 12; month++) {
        const tsMs = Date.UTC(year, month, 2, 13);
        if (tsMs <= fiveYearsAgo.getTime() || tsMs > nowMs) continue;
        if (new Date(tsMs).getFullYear() === fiveYearsAgo.getFullYear()) firstYearPayments++;
        add(tsMs);
      }
    }
    // After the December payment the window's first year would be empty and
    // drop out on its own; keep one payment in it so it stays a partial year.
    const extraMs = fiveYearsAgo.getTime() + 60_000;
    if (firstYearPayments === 0 && new Date(extraMs).getFullYear() === fiveYearsAgo.getFullYear()) add(extraMs);
    return { fiveYearsAgo, divs };
  }

  it('falls back to a window starting five years ago when the chart has no bars', async () => {
    const { divs } = flatMonthlyPaymentsSinceFiveYearsAgo();
    const payload = makeDividendChartPayload(divs);
    delete (payload.chart.result[0] as { timestamp?: number[] }).timestamp;
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => new Response(JSON.stringify(payload), { status: 200 }))) as typeof fetch;
    const profile = await fetchDividendProfile('FLAT', 100);
    assert.equal(profile.dividendCagr, 0);
  });

  it('never starts the window before five years ago, even when the first bar is earlier', async () => {
    // A monthly bar is stamped at the start of its month, but the dividends
    // only reach back five years. In January the first bar is January 1, so
    // trusting it alone would count the oldest year as complete although its
    // payments before the five-year cutoff are missing.
    const { fiveYearsAgo, divs } = flatMonthlyPaymentsSinceFiveYearsAgo();
    const payload = makeDividendChartPayload(divs);
    payload.chart.result[0].timestamp = [Date.UTC(fiveYearsAgo.getFullYear(), 0, 1, 5) / 1000];
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => new Response(JSON.stringify(payload), { status: 200 }))) as typeof fetch;
    const profile = await fetchDividendProfile('FLAT', 100);
    assert.equal(profile.dividendCagr, 0);
  });

  it('classifies an annual payer between scheduled payments (last payment just past the 1-year mark)', async () => {
    // Regression for the anniversary-boundary bug: an annual payer whose most
    // recent payment fell just OUTSIDE the trailing-365-day window — i.e. the
    // next annual payment is still a few weeks away — must read as 'Annual',
    // not collapse to '' as if the program were suspended, and must still
    // produce a positive CAGR across its full prior calendar years.
    //
    // Anchored to `now` (last payment 380 days ago) so the recent=0 path is
    // exercised DETERMINISTICALLY on every run. The previous calendar-year
    // anchoring made this assertion depend on where today's date sat relative
    // to a fixed prior-June payment, so it began failing once the real date
    // rolled >365 days past that synthetic payment.
    const nowSec = Math.floor(Date.now() / 1000);
    const DAY = 24 * 3600;
    const divs: Record<string, { amount: number; date: number }> = {};
    for (let k = 0; k < 5; k++) {
      // newest payment 380d ago (just past the 365d window), then yearly back
      const ts = nowSec - (380 + k * 365) * DAY;
      const amount = 2.0 + (4 - k) * 0.25; // newest highest -> positive CAGR
      divs[String(ts)] = { amount, date: ts };
    }
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => {
      return new Response(JSON.stringify(makeDividendChartPayload(divs)), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('EU', 50);
    assert.equal(profile.dividendFrequency, 'Annual');
    assert.ok(
      profile.dividendCagr > 0,
      `annual payer should have non-zero CAGR; got ${profile.dividendCagr}`,
    );
    // Coherence: an 'Annual' badge must not ship alongside a $0 rate / 0% yield.
    // The trailing-12-month window is empty here, so rate/yield must be
    // backfilled from the indicated annual rate (the most recent payment).
    assert.ok(
      profile.trailingAnnualDividendRate > 0,
      `Annual badge must carry a non-zero rate; got ${profile.trailingAnnualDividendRate}`,
    );
    assert.ok(
      profile.dividendYield > 0,
      `Annual badge must carry a non-zero yield; got ${profile.dividendYield}`,
    );
  });

  it('identifies monthly frequency', async () => {
    const now = Math.floor(Date.now() / 1000);
    const divs: Record<string, { amount: number; date: number }> = {};
    for (let m = 0; m < 12; m++) {
      const ts = now - (m * 30 * 24 * 3600);
      divs[String(ts)] = { amount: 0.10, date: ts };
    }
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => {
      return new Response(JSON.stringify(makeDividendChartPayload(divs)), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('MAIN', 40);
    assert.equal(profile.dividendFrequency, 'Monthly');
  });

  it('identifies annual frequency', async () => {
    const now = Math.floor(Date.now() / 1000);
    const divs: Record<string, { amount: number; date: number }> = {};
    for (let y = 0; y < 5; y++) {
      const ts = now - (y * 366 * 24 * 3600);
      divs[String(ts)] = { amount: 2.00, date: ts };
    }
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => {
      return new Response(JSON.stringify(makeDividendChartPayload(divs)), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('EU', 50);
    assert.equal(profile.dividendFrequency, 'Annual');
  });

  it('emits empty frequency when the dividend program has been suspended', async () => {
    // 3 years of quarterly history, then silence for the last 18 months.
    // dividendYield and trailingAnnualDividendRate are both 0; emitting
    // 'Quarterly' from the historical median gap would contradict them.
    const now = Math.floor(Date.now() / 1000);
    const quarterSec = Math.floor((365.25 / 4) * 24 * 3600);
    const silenceSec = 18 * 30 * 24 * 3600;
    const divs: Record<string, { amount: number; date: number }> = {};
    for (let q = 0; q < 12; q++) {
      const ts = now - silenceSec - q * quarterSec;
      divs[String(ts)] = { amount: 0.50, date: ts };
    }
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => {
      return new Response(JSON.stringify(makeDividendChartPayload(divs)), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('SUSP', 100);
    assert.equal(profile.dividendYield, 0);
    assert.equal(profile.trailingAnnualDividendRate, 0);
    assert.equal(profile.dividendFrequency, '');
  });

  it('detects a recent monthly → quarterly cadence change', async () => {
    // 12 monthly payments in year -2..-1 (all outside trailing 12 months)
    // plus 4 quarterly payments inside the trailing year. A 2-year median
    // gap is ~30d (Monthly dominates the history), but current cadence
    // is clearly quarterly. The classifier must look at trailing-year
    // gaps only when there are enough of them.
    const now = Math.floor(Date.now() / 1000);
    const day = 24 * 3600;
    const divs: Record<string, { amount: number; date: number }> = {};
    // Monthly leg: 12 payments from month -24 to month -13.
    for (let m = 13; m <= 24; m++) {
      const ts = now - m * 30 * day;
      divs[String(ts)] = { amount: 0.10, date: ts };
    }
    // Quarterly leg: 4 payments in the last year at ~ -30, -120, -210, -300 days.
    for (let q = 0; q < 4; q++) {
      const ts = now - (30 + q * 90) * day;
      divs[String(ts)] = { amount: 0.30, date: ts };
    }
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => {
      return new Response(JSON.stringify(makeDividendChartPayload(divs)), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('SHIFT', 100);
    assert.equal(profile.dividendFrequency, 'Quarterly');
  });

  it('detects a recent quarterly → annual cadence change', async () => {
    // 3 years of quarterly history (12 entries, ~91d gap) followed by
    // a single annual payment in the last year. Whole-series median
    // would still report ~91d (Quarterly); the recent-window median
    // correctly reports ~365d (Annual).
    const now = Math.floor(Date.now() / 1000);
    const quarterSec = Math.floor((365.25 / 4) * 24 * 3600);
    const divs: Record<string, { amount: number; date: number }> = {};
    // Keep the newest historical payment one day before the inclusive trailing-year cutoff.
    for (let q = 0; q < 12; q++) {
      const ts = now - (365.25 + 1) * 24 * 3600 - q * quarterSec;
      divs[String(ts)] = { amount: 0.50, date: Math.floor(ts) };
    }
    // One payment inside the trailing year at roughly T-60d.
    const recentTs = now - 60 * 24 * 3600;
    divs[String(recentTs)] = { amount: 0.50, date: recentTs };
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => {
      return new Response(JSON.stringify(makeDividendChartPayload(divs)), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('SLOW', 100);
    // Exactly one payment in trailing 12 months → paymentsPerYear ≈ 1 → Annual.
    assert.equal(profile.dividendFrequency, 'Annual');
  });

  it('filters out zero-amount dividends', async () => {
    const now = Math.floor(Date.now() / 1000);
    const divs: Record<string, { amount: number; date: number }> = {
      [String(now)]: { amount: 0, date: now },
      [String(now - 100)]: { amount: 0, date: now - 100 },
    };
    globalThis.fetch = withYahooQuoteSummaryAuth((async () => {
      return new Response(JSON.stringify(makeDividendChartPayload(divs)), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('ZERO', 100);
    assert.equal(profile.dividendYield, 0);
  });

  it('populates payoutRatio from the quoteSummary summaryDetail module', async () => {
    const divs = makeQuarterlyDividends();
    const chartPayload = makeDividendChartPayload(divs);
    const summaryPayload = {
      quoteSummary: {
        result: [
          { summaryDetail: { payoutRatio: { raw: 0.42 } } },
        ],
      },
    };
    globalThis.fetch = withYahooQuoteSummaryAuth((async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/v10/finance/quoteSummary/')) {
        return new Response(JSON.stringify(summaryPayload), { status: 200 });
      }
      return new Response(JSON.stringify(chartPayload), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('JNJ', 160);
    assert.equal(profile.payoutRatio, 0.42);
  });

  it('leaves payoutRatio undefined when summaryDetail fetch fails', async () => {
    const divs = makeQuarterlyDividends();
    const chartPayload = makeDividendChartPayload(divs);
    globalThis.fetch = withYahooQuoteSummaryAuth((async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/v10/finance/quoteSummary/')) {
        return new Response('', { status: 500 });
      }
      return new Response(JSON.stringify(chartPayload), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('JNJ', 160);
    assert.equal(profile.payoutRatio, undefined);
    assert.ok(profile.dividendYield > 0, 'dividend yield should still be computed even if payoutRatio fetch failed');
  });

  it('treats non-positive raw payoutRatio as missing', async () => {
    const divs = makeQuarterlyDividends();
    const chartPayload = makeDividendChartPayload(divs);
    const summaryPayload = {
      quoteSummary: {
        result: [
          { summaryDetail: { payoutRatio: { raw: 0 } } },
        ],
      },
    };
    globalThis.fetch = withYahooQuoteSummaryAuth((async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/v10/finance/quoteSummary/')) {
        return new Response(JSON.stringify(summaryPayload), { status: 200 });
      }
      return new Response(JSON.stringify(chartPayload), { status: 200 });
    })) as typeof fetch;
    const profile = await fetchDividendProfile('JNJ', 160);
    assert.equal(profile.payoutRatio, undefined);
  });
});

describe('buildAnalysisResponse with dividend', () => {
  const candles = Array.from({ length: 80 }, (_, i) => ({
    timestamp: 1_700_000_000_000 + i * 86_400_000,
    open: 100 + i * 0.4,
    high: 101 + i * 0.4,
    low: 99 + i * 0.4,
    close: 100 + i * 0.4,
    volume: 1_000_000 + i * 5_000,
  }));
  const technical = buildTechnicalSnapshot(candles);
  const overlay = getFallbackOverlay('Test', technical, []);

  it('includes dividend fields when profile provided', () => {
    const dividend: DividendProfile = {
      dividendYield: 2.3,
      trailingAnnualDividendRate: 1.92,
      exDividendDate: 1_700_000_000_000,
      payoutRatio: 0.35,
      dividendFrequency: 'Quarterly',
      dividendCagr: 8.2,
    };
    const resp = buildAnalysisResponse({
      symbol: 'KO',
      name: 'Coca-Cola',
      currency: 'USD',
      technical,
      headlines: [],
      overlay,
      analystData: emptyAnalystData,
      includeNews: false,
      analysisAt: Date.now(),
      generatedAt: new Date().toISOString(),
      dividend,
    });
    assert.equal(resp.dividendYield, 2.3);
    assert.equal(resp.trailingAnnualDividendRate, 1.92);
    assert.equal(resp.exDividendDate, 1_700_000_000_000);
    assert.equal(resp.payoutRatio, 0.35);
    assert.equal(resp.dividendFrequency, 'Quarterly');
    assert.equal(resp.dividendCagr, 8.2);
    assert.ok(!('fiveYearAvgDividendYield' in resp), 'fiveYearAvgDividendYield should be removed from the response shape');
  });

  it('omits payoutRatio entirely when the dividend profile lacks it', () => {
    const dividend: DividendProfile = {
      dividendYield: 1.4,
      trailingAnnualDividendRate: 0.96,
      exDividendDate: 1_700_000_000_000,
      dividendFrequency: 'Quarterly',
      dividendCagr: 5.0,
    };
    const resp = buildAnalysisResponse({
      symbol: 'NVDA',
      name: 'NVIDIA',
      currency: 'USD',
      technical,
      headlines: [],
      overlay,
      analystData: emptyAnalystData,
      includeNews: false,
      analysisAt: Date.now(),
      generatedAt: new Date().toISOString(),
      dividend,
    });
    assert.equal(resp.payoutRatio, undefined);
  });

  it('defaults dividend fields to zero when no profile', () => {
    const resp = buildAnalysisResponse({
      symbol: 'GOOG',
      name: 'Alphabet',
      currency: 'USD',
      technical,
      headlines: [],
      overlay,
      analystData: emptyAnalystData,
      includeNews: false,
      analysisAt: Date.now(),
      generatedAt: new Date().toISOString(),
    });
    assert.equal(resp.dividendYield, 0);
    assert.equal(resp.trailingAnnualDividendRate, 0);
    assert.equal(resp.dividendFrequency, '');
    assert.equal(resp.dividendCagr, 0);
    assert.equal(resp.payoutRatio, undefined);
  });
});
