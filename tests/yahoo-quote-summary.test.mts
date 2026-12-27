import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
  fetchPayoutRatio,
  fetchYahooAnalystData,
} from '../server/worldmonitor/market/v1/analyze-stock.ts';
import {
  __resetYahooQuoteSummaryForTests,
  __setYahooQuoteSummaryBudgetForTests,
  __setYahooQuoteSummaryNowForTests,
  __setYahooQuoteSummaryReporterForTests,
} from '../server/worldmonitor/market/v1/_yahoo-quote-summary.ts';
import { yahooGate } from '../server/_shared/constants.ts';
import {
  requestUrl,
  YAHOO_TEST_COOKIE,
  YAHOO_TEST_CRUMB,
  yahooQuoteSummaryAuthResponse,
} from './helpers/yahoo-quote-summary-auth.mts';

const originalFetch = globalThis.fetch;
const originalWarn = console.warn;

const analystPayload = {
  quoteSummary: {
    result: [{
      recommendationTrend: {
        trend: [{ period: '0m', strongBuy: 4, buy: 6, hold: 2, sell: 1, strongSell: 0 }],
      },
      financialData: {
        targetMeanPrice: { raw: 210.5 },
        numberOfAnalystOpinions: { raw: 13 },
        profitMargins: { raw: 0.25 },
      },
      upgradeDowngradeHistory: {
        history: [{ firm: 'Example Desk', toGrade: 'Buy', fromGrade: 'Hold', action: 'up', epochGradeDate: 1_700_000_000 }],
      },
    }],
  },
};

const payoutPayload = {
  quoteSummary: {
    result: [{ summaryDetail: { payoutRatio: { raw: 0.42 } } }],
  },
};

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.warn = originalWarn;
  __resetYahooQuoteSummaryForTests();
});

function headerValue(init: RequestInit | undefined, name: string): string {
  const headers = init?.headers;
  if (!headers) return '';
  if (headers instanceof Headers) return headers.get(name) ?? '';
  if (Array.isArray(headers)) {
    const match = headers.find(([key]) => key.toLowerCase() === name.toLowerCase());
    return match?.[1] ?? '';
  }
  const record = headers as Record<string, string>;
  return record[name] ?? record[name.toLowerCase()] ?? '';
}

describe('Yahoo quoteSummary cookie + crumb session', () => {
  it('bootstraps cookie and crumb, then reuses the session across analyst and payout fetches', async () => {
    const calls: Array<{ url: string; cookie: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input);
      calls.push({ url, cookie: headerValue(init, 'Cookie') });
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      if (url.includes('modules=recommendationTrend')) {
        assert.match(url, new RegExp(`crumb=${YAHOO_TEST_CRUMB}`));
        return new Response(JSON.stringify(analystPayload), { status: 200 });
      }
      if (url.includes('modules=summaryDetail')) {
        assert.match(url, new RegExp(`crumb=${YAHOO_TEST_CRUMB}`));
        return new Response(JSON.stringify(payoutPayload), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const analyst = await fetchYahooAnalystData('AAPL');
    const payout = await fetchPayoutRatio('AAPL');

    assert.equal(analyst.analystConsensus.total, 13);
    assert.equal(analyst.priceTarget.mean, 210.5);
    assert.equal(analyst.fundamentals.profitMargin, 0.25);
    assert.equal(payout, 0.42);

    const cookieCalls = calls.filter((call) => call.url.includes('fc.yahoo.com'));
    const crumbCalls = calls.filter((call) => call.url.includes('/v1/test/getcrumb'));
    const summaryCalls = calls.filter((call) => call.url.includes('/v10/finance/quoteSummary/'));
    assert.equal(cookieCalls.length, 1);
    assert.equal(crumbCalls.length, 1);
    assert.equal(summaryCalls.length, 2);
    assert.equal(crumbCalls[0]?.cookie, YAHOO_TEST_COOKIE);
    assert.equal(summaryCalls[0]?.cookie, YAHOO_TEST_COOKIE);
    assert.equal(summaryCalls[1]?.cookie, YAHOO_TEST_COOKIE);
  });

  it('reads Yahoo cookies from get(set-cookie) when getSetCookie is unavailable', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input);
      if (url.includes('fc.yahoo.com')) {
        const response = new Response('', { status: 404 });
        Object.defineProperty(response.headers, 'getSetCookie', { value: undefined });
        response.headers.set('set-cookie', `${YAHOO_TEST_COOKIE}; Path=/`);
        return response;
      }
      if (url.includes('/v1/test/getcrumb')) {
        assert.equal(headerValue(init, 'Cookie'), YAHOO_TEST_COOKIE);
        return new Response(YAHOO_TEST_CRUMB, { status: 200 });
      }
      if (url.includes('/v10/finance/quoteSummary/')) {
        return new Response(JSON.stringify(analystPayload), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const data = await fetchYahooAnalystData('AAPL');
    assert.equal(data.analystConsensus.total, 13);
  });

  it('coalesces concurrent cookie+crumb bootstraps', async () => {
    let cookieCalls = 0;
    let crumbCalls = 0;
    let releaseCookie: (() => void) | undefined;
    const cookieGate = new Promise<void>((resolve) => {
      releaseCookie = resolve;
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      if (url.includes('fc.yahoo.com')) {
        cookieCalls += 1;
        await cookieGate;
        return yahooQuoteSummaryAuthResponse(url)!;
      }
      if (url.includes('/v1/test/getcrumb')) {
        crumbCalls += 1;
        return yahooQuoteSummaryAuthResponse(url)!;
      }
      if (url.includes('modules=recommendationTrend')) {
        return new Response(JSON.stringify(analystPayload), { status: 200 });
      }
      if (url.includes('modules=summaryDetail')) {
        return new Response(JSON.stringify(payoutPayload), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const pending = Promise.all([
      fetchYahooAnalystData('AAPL'),
      fetchPayoutRatio('MSFT'),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseCookie?.();
    const [analyst, payout] = await pending;

    assert.equal(analyst.analystConsensus.total, 13);
    assert.equal(payout, 0.42);
    assert.equal(cookieCalls, 1);
    assert.equal(crumbCalls, 1);
  });

  it('invalidates an expired crumb on 401 and retries quoteSummary once', async () => {
    let summaryCalls = 0;
    let cookieCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      if (url.includes('fc.yahoo.com')) {
        cookieCalls += 1;
        return yahooQuoteSummaryAuthResponse(url)!;
      }
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      if (url.includes('/v10/finance/quoteSummary/')) {
        summaryCalls += 1;
        if (summaryCalls === 1) return new Response('Invalid Crumb', { status: 401 });
        return new Response(JSON.stringify(analystPayload), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const data = await fetchYahooAnalystData('AAPL');
    assert.equal(data.analystConsensus.total, 13);
    assert.equal(summaryCalls, 2);
    assert.equal(cookieCalls, 2);
  });

  it('invalidates an expired crumb on 403 for payout fetches and retries once', async () => {
    let summaryCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      if (url.includes('/v10/finance/quoteSummary/')) {
        summaryCalls += 1;
        if (summaryCalls === 1) return new Response('Forbidden', { status: 403 });
        return new Response(JSON.stringify(payoutPayload), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    assert.equal(await fetchPayoutRatio('JNJ'), 0.42);
    assert.equal(summaryCalls, 2);
  });

  it('logs non-OK HTTP status codes for analyst and payout fetches', async () => {
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      return new Response('nope', { status: 503 });
    }) as typeof fetch;

    const analyst = await fetchYahooAnalystData('AAPL');
    const payout = await fetchPayoutRatio('AAPL');
    assert.equal(analyst.analystConsensus.total, 0);
    assert.equal(payout, undefined);
    assert.ok(warnings.some((line) => line.includes('analyst HTTP 503 for AAPL')));
    assert.ok(warnings.some((line) => line.includes('payout HTTP 503 for AAPL')));
  });

  it('logs crumb bootstrap failures and falls back to empty data', async () => {
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      if (url.includes('fc.yahoo.com')) {
        return yahooQuoteSummaryAuthResponse(url)!;
      }
      if (url.includes('/v1/test/getcrumb')) {
        return new Response('Too Many Requests', { status: 429 });
      }
      throw new Error(`quoteSummary must not run after crumb failure: ${url}`);
    }) as typeof fetch;

    const analyst = await fetchYahooAnalystData('AAPL');
    const payout = await fetchPayoutRatio('AAPL');
    assert.equal(analyst.analystConsensus.total, 0);
    assert.equal(analyst.recentUpgrades.length, 0);
    assert.equal(payout, undefined);
    assert.ok(warnings.some((line) => line.includes('crumb bootstrap HTTP 429')));
    assert.ok(warnings.some((line) => line.includes('analyst bootstrap failed')));
    assert.ok(warnings.some((line) => line.includes('payout bootstrap failed')));
  });

  it('cancels unused cookie and non-OK crumb bodies before releasing bootstrap signals', async () => {
    const cancelled: string[] = [];
    const trackedResponse = (label: string, body: string, init: ResponseInit) => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
        cancel() {
          cancelled.push(label);
        },
      }),
      init,
    );

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      if (url.includes('fc.yahoo.com')) {
        return trackedResponse('cookie', '', {
          status: 404,
          headers: { 'set-cookie': `${YAHOO_TEST_COOKIE}; Path=/` },
        });
      }
      if (url.includes('/v1/test/getcrumb')) {
        return trackedResponse('crumb-fail', 'Too Many Requests', { status: 429 });
      }
      throw new Error(`quoteSummary must not run after crumb failure: ${url}`);
    }) as typeof fetch;

    assert.equal((await fetchYahooAnalystData('AAPL')).analystConsensus.total, 0);
    assert.deepEqual(cancelled, ['cookie', 'crumb-fail']);

    cancelled.length = 0;
    __resetYahooQuoteSummaryForTests();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      if (url.includes('fc.yahoo.com')) {
        return trackedResponse('cookie', '', {
          status: 404,
          headers: { 'set-cookie': `${YAHOO_TEST_COOKIE}; Path=/` },
        });
      }
      if (url.includes('/v1/test/getcrumb')) {
        return trackedResponse('crumb-ok', YAHOO_TEST_CRUMB, { status: 200 });
      }
      if (url.includes('/v10/finance/quoteSummary/')) {
        return new Response(JSON.stringify(analystPayload), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    assert.equal((await fetchYahooAnalystData('AAPL')).analystConsensus.total, 13);
    assert.deepEqual(cancelled, ['cookie']);
  });

  it('falls back to empty data when Yahoo stays unavailable after the crumb retry', async () => {
    let summaryCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      if (url.includes('/v10/finance/quoteSummary/')) {
        summaryCalls += 1;
        return new Response('Invalid Crumb', { status: 401 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const analyst = await fetchYahooAnalystData('AAPL');
    assert.equal(analyst.analystConsensus.total, 0);
    assert.equal(analyst.priceTarget.numberOfAnalysts, 0);
    assert.deepEqual(analyst.fundamentals, {});
    assert.equal(summaryCalls, 2);
  });

  it('emits a sustained-failure warning once, then cools down', async () => {
    const warnings: string[] = [];
    const reports: Array<{ extra?: Record<string, unknown>; level?: string }> = [];
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    __setYahooQuoteSummaryReporterForTests((_error, opts) => {
      reports.push({ extra: opts.extra, level: opts.level });
    });

    let now = 1_000_000;
    __setYahooQuoteSummaryNowForTests(() => now);

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      return new Response('unavailable', { status: 502 });
    }) as typeof fetch;

    for (let i = 0; i < 4; i++) {
      await fetchYahooAnalystData('AAPL');
    }
    assert.equal(reports.length, 0, 'a short burst of failures must stay below the threshold');

    await fetchYahooAnalystData('AAPL');
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.level, 'warning');
    assert.equal(reports[0]?.extra?.consecutiveFailures, 5);
    assert.ok(warnings.some((line) => line.includes('sustained quoteSummary failure')));

    await fetchYahooAnalystData('AAPL');
    await fetchPayoutRatio('AAPL');
    assert.equal(reports.length, 1, 'cooldown must suppress repeat alerts');

    now += 15 * 60 * 1000;
    await fetchYahooAnalystData('AAPL');
    assert.equal(reports.length, 2, 'a later sustained failure after cooldown must alert again');
  });

  it('treats consecutive empty analyst payloads as a sustained visibility signal', async () => {
    const reports: unknown[] = [];
    __setYahooQuoteSummaryReporterForTests(() => { reports.push('sustained'); });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      return new Response(JSON.stringify({ quoteSummary: { result: [{}] } }), { status: 200 });
    }) as typeof fetch;

    for (let i = 0; i < 5; i++) {
      const data = await fetchYahooAnalystData('ZZZZ');
      assert.equal(data.analystConsensus.total, 0);
    }
    assert.equal(reports.length, 1);
  });

  it('treats a financialCurrency-only payload as empty and a low or median target as present', async () => {
    const reports: unknown[] = [];
    __setYahooQuoteSummaryReporterForTests(() => { reports.push('sustained'); });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      return new Response(JSON.stringify({
        quoteSummary: {
          result: [{ financialData: { financialCurrency: 'USD' } }],
        },
      }), { status: 200 });
    }) as typeof fetch;

    for (let i = 0; i < 5; i++) {
      const data = await fetchYahooAnalystData('AAPL');
      assert.equal(data.fundamentals.financialCurrency, 'USD');
      assert.equal(data.priceTarget.low, undefined);
    }
    assert.equal(reports.length, 1, 'currency-only fundamentals must count as empty');

    __resetYahooQuoteSummaryForTests();
    reports.length = 0;
    __setYahooQuoteSummaryReporterForTests(() => { reports.push('sustained'); });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      return new Response(JSON.stringify({
        quoteSummary: {
          result: [{
            financialData: {
              targetLowPrice: { raw: 140 },
              targetMedianPrice: { raw: 180 },
            },
          }],
        },
      }), { status: 200 });
    }) as typeof fetch;

    for (let i = 0; i < 5; i++) {
      const data = await fetchYahooAnalystData('AAPL');
      assert.equal(data.priceTarget.low, 140);
      assert.equal(data.priceTarget.median, 180);
    }
    assert.equal(reports.length, 0, 'low and median targets must count as present analyst data');
  });

  it('records HTTP 200 JSON null as empty analyst data without counting a transport failure', async () => {
    const reports: Array<{ extra?: Record<string, unknown> }> = [];
    __setYahooQuoteSummaryReporterForTests((_error, opts) => {
      reports.push({ extra: opts.extra });
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      return new Response('null', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    for (let i = 0; i < 5; i++) {
      const data = await fetchYahooAnalystData('AAPL');
      assert.equal(data.analystConsensus.total, 0);
    }
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.extra?.consecutiveEmptyAnalyst, 5);
    assert.equal(reports[0]?.extra?.consecutiveAnalystFailures, 0);
  });

  it('keeps analyst failure counts when a later payout fetch succeeds', async () => {
    const reports: Array<{ extra?: Record<string, unknown> }> = [];
    __setYahooQuoteSummaryReporterForTests((_error, opts) => {
      reports.push({ extra: opts.extra });
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      if (url.includes('modules=recommendationTrend')) {
        return new Response('unavailable', { status: 502 });
      }
      if (url.includes('modules=summaryDetail')) {
        return new Response(JSON.stringify(payoutPayload), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    for (let i = 0; i < 5; i++) {
      const analyst = await fetchYahooAnalystData('AAPL');
      assert.equal(analyst.analystConsensus.total, 0);
      assert.equal(await fetchPayoutRatio('AAPL'), 0.42);
    }
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.extra?.consecutiveAnalystFailures, 5);
    assert.equal(reports[0]?.extra?.consecutivePayoutFailures, 0);
  });

  it('reuses a newer session when a late 401 arrives after another caller refreshed', async () => {
    let cookieCalls = 0;
    let crumbCalls = 0;
    let summaryCalls = 0;
    let releaseLate: (() => void) | undefined;
    const lateGate = new Promise<void>((resolve) => {
      releaseLate = resolve;
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      if (url.includes('fc.yahoo.com')) {
        cookieCalls += 1;
        return yahooQuoteSummaryAuthResponse(url)!;
      }
      if (url.includes('/v1/test/getcrumb')) {
        crumbCalls += 1;
        return yahooQuoteSummaryAuthResponse(url)!;
      }
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      if (url.includes('/v10/finance/quoteSummary/')) {
        summaryCalls += 1;
        if (summaryCalls === 1) return new Response('Invalid Crumb', { status: 401 });
        if (summaryCalls === 2) {
          await lateGate;
          return new Response('Invalid Crumb', { status: 401 });
        }
        if (url.includes('modules=recommendationTrend')) {
          return new Response(JSON.stringify(analystPayload), { status: 200 });
        }
        return new Response(JSON.stringify(payoutPayload), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const pending = Promise.all([
      fetchYahooAnalystData('AAPL'),
      fetchPayoutRatio('MSFT'),
    ]);
    for (let i = 0; i < 50 && cookieCalls < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // The second cookie fetch starts before bootstrap stores the replacement
    // session. Wait until the replacement crumb is served, then yield a
    // macrotask so getSession can publish that session before the late 401.
    for (let i = 0; i < 50 && crumbCalls < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseLate?.();
    const [analyst, payout] = await pending;

    assert.equal(analyst.analystConsensus.total, 13);
    assert.equal(payout, 0.42);
    assert.equal(cookieCalls, 2);
  });

  it('aborts a slow cookie+crumb bootstrap when the shared deadline expires', async () => {
    __setYahooQuoteSummaryBudgetForTests(40);
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input);
      if (url.includes('fc.yahoo.com') || url.includes('/v1/test/getcrumb') || url.includes('/v10/finance/quoteSummary/')) {
        return new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error('missing abort signal'));
            return;
          }
          if (signal.aborted) {
            reject(signal.reason ?? new Error('aborted'));
            return;
          }
          signal.addEventListener('abort', () => {
            reject(signal.reason ?? new Error('aborted'));
          }, { once: 1 });
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const started = Date.now();
    const analyst = await fetchYahooAnalystData('AAPL');
    assert.equal(analyst.analystConsensus.total, 0);
    assert.ok(Date.now() - started < 1_000, 'shared deadline must stop a hung Yahoo bootstrap');
  });

  it('releases a queued Yahoo gate wait when the quoteSummary deadline expires', async () => {
    const held: Array<Promise<void>> = [];
    for (let i = 0; i < 80; i++) held.push(yahooGate());

    __setYahooQuoteSummaryBudgetForTests(30);
    let summaryCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      summaryCalls += 1;
      return new Response(JSON.stringify(analystPayload), { status: 200 });
    }) as typeof fetch;

    const started = Date.now();
    const analyst = await fetchYahooAnalystData('AAPL');
    const elapsed = Date.now() - started;
    assert.equal(analyst.analystConsensus.total, 0);
    assert.equal(summaryCalls, 0);
    assert.ok(elapsed < 70, `gate wait must honor the caller deadline, waited ${elapsed}ms`);

    await Promise.all(held);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('lets a joining caller time out without aborting the shared bootstrap', async () => {
    let cookieCalls = 0;
    let releaseCookie: (() => void) | undefined;
    const cookieGate = new Promise<void>((resolve) => {
      releaseCookie = resolve;
    });

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input);
      if (url.includes('fc.yahoo.com')) {
        cookieCalls += 1;
        return new Promise<Response>((resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () => reject(signal?.reason ?? new Error('aborted'));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort);
          void cookieGate.then(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve(yahooQuoteSummaryAuthResponse(url)!);
          });
        });
      }
      const auth = yahooQuoteSummaryAuthResponse(url);
      if (auth) return auth;
      if (url.includes('modules=recommendationTrend')) {
        return new Response(JSON.stringify(analystPayload), { status: 200 });
      }
      if (url.includes('modules=summaryDetail')) {
        return new Response(JSON.stringify(payoutPayload), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    __setYahooQuoteSummaryBudgetForTests(40);
    const first = fetchYahooAnalystData('AAPL');
    for (let i = 0; i < 50 && cookieCalls < 1; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    __setYahooQuoteSummaryBudgetForTests(400);
    const second = fetchPayoutRatio('MSFT');

    const firstStarted = Date.now();
    const analyst = await first;
    assert.equal(analyst.analystConsensus.total, 0);
    assert.ok(Date.now() - firstStarted < 500, 'joining caller must use its own deadline');

    releaseCookie?.();
    assert.equal(await second, 0.42);
    assert.equal(cookieCalls, 1);
  });
});
