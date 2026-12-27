/**
 * Authenticated Yahoo quoteSummary client for analyze-stock.
 *
 * Yahoo rejects unauthenticated v10/quoteSummary calls (typically 401 Invalid
 * Crumb). This helper bootstraps the same fc.yahoo.com cookie + getcrumb
 * session used by the sector-valuation seeder, caches it in-process, coalesces
 * concurrent bootstraps, and retries once after a 401/403.
 *
 * The session stays in memory: a crumb is bound to the cookie and the egress
 * IP that minted it, so sharing one across Vercel isolates or Redis would
 * send a crumb from the wrong exit.
 */
import { CHROME_UA, yahooGate } from '../../../_shared/constants';
import { UPSTREAM_TIMEOUT_MS } from './_shared';

// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../../../../api/_sentry-edge.js';

const YAHOO_COOKIE_URL = 'https://fc.yahoo.com';
const YAHOO_CRUMB_URL = 'https://query1.finance.yahoo.com/v1/test/getcrumb';
const YAHOO_SUMMARY_BASE_URL = 'https://query1.finance.yahoo.com/v10/finance/quoteSummary';
const SESSION_TTL_MS = 30 * 60 * 1000;
const SUSTAINED_FAILURE_THRESHOLD = 5;
const SUSTAINED_EMPTY_ANALYST_THRESHOLD = 5;
const ALERT_COOLDOWN_MS = 15 * 60 * 1000;

export type YahooQuoteSummaryOp = 'analyst' | 'payout';

type YahooSession = {
  cookie: string;
  crumb: string;
  fetchedAt: number;
};

type SustainedReporter = (
  error: Error,
  opts: {
    tags?: Record<string, string | number | boolean>;
    extra?: Record<string, unknown>;
    fingerprint?: string[];
    level?: 'warning' | 'info' | 'error' | 'fatal';
  },
) => unknown;

let session: YahooSession | null = null;
let sessionPromise: Promise<YahooSession> | null = null;
let consecutiveFailures = 0;
let consecutiveEmptyAnalyst = 0;
let lastAlertAt = 0;
let nowFn = Date.now;
let reporter: SustainedReporter = captureSilentError;

function yahooFetch(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
}

function cookieHeaderFromFetchResponse(response: Response): string {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const values = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers.get('set-cookie') ?? ''];
  return values
    .map((value) => value.split(';', 1)[0]?.trim() ?? '')
    .filter((value) => value.includes('='))
    .join('; ');
}

function validCrumb(body: string): string | null {
  const crumb = body.trim();
  if (!crumb || crumb.length > 256 || crumb.startsWith('<')) return null;
  return crumb;
}

function logYahooQuoteSummary(message: string, extra?: Record<string, unknown>): void {
  if (extra) {
    console.warn(`[yahoo-quote-summary] ${message}`, extra);
    return;
  }
  console.warn(`[yahoo-quote-summary] ${message}`);
}

function recordSuccess(): void {
  consecutiveFailures = 0;
}

function recordFailure(op: YahooQuoteSummaryOp, reason: string, status?: number): void {
  consecutiveFailures += 1;
  maybeReportSustained({ op, reason, status, kind: 'failure' });
}

export function recordYahooAnalystEmpty(): void {
  consecutiveEmptyAnalyst += 1;
  maybeReportSustained({ op: 'analyst', reason: 'empty', kind: 'empty' });
}

export function recordYahooAnalystPresent(): void {
  consecutiveEmptyAnalyst = 0;
}

function maybeReportSustained(detail: {
  op: YahooQuoteSummaryOp;
  reason: string;
  status?: number;
  kind: 'failure' | 'empty';
}): void {
  const crossedFailure = consecutiveFailures >= SUSTAINED_FAILURE_THRESHOLD;
  const crossedEmpty = consecutiveEmptyAnalyst >= SUSTAINED_EMPTY_ANALYST_THRESHOLD;
  if (!crossedFailure && !crossedEmpty) return;

  const now = nowFn();
  if (lastAlertAt > 0 && now - lastAlertAt < ALERT_COOLDOWN_MS) return;
  lastAlertAt = now;

  const payload = {
    consecutiveFailures,
    consecutiveEmptyAnalyst,
    threshold: SUSTAINED_FAILURE_THRESHOLD,
    emptyThreshold: SUSTAINED_EMPTY_ANALYST_THRESHOLD,
    ...detail,
  };
  logYahooQuoteSummary('sustained quoteSummary failure or empty analyst responses', payload);
  reporter(
    new Error('Yahoo quoteSummary sustained failure or empty analyst responses'),
    {
      level: 'warning',
      tags: { route: 'analyze-stock', step: 'yahoo-quote-summary' },
      extra: payload,
      fingerprint: ['yahoo-quote-summary-sustained'],
    },
  );
}

async function bootstrapSession(): Promise<YahooSession> {
  await yahooGate();
  const cookieResponse = await yahooFetch(YAHOO_COOKIE_URL, {
    headers: { 'User-Agent': CHROME_UA },
  });
  const cookie = cookieHeaderFromFetchResponse(cookieResponse);
  if (!cookie) {
    const message = `cookie bootstrap HTTP ${cookieResponse.status}`;
    logYahooQuoteSummary(message);
    throw new Error(message);
  }

  await yahooGate();
  const crumbResponse = await yahooFetch(YAHOO_CRUMB_URL, {
    headers: {
      'User-Agent': CHROME_UA,
      Accept: 'text/plain,*/*',
      Cookie: cookie,
    },
  });
  const crumbBody = crumbResponse.ok ? await crumbResponse.text() : '';
  const crumb = crumbResponse.status === 200 ? validCrumb(crumbBody) : null;
  if (!crumb) {
    const message = `crumb bootstrap HTTP ${crumbResponse.status}`;
    logYahooQuoteSummary(message);
    throw new Error(message);
  }

  return { cookie, crumb, fetchedAt: nowFn() };
}

async function getSession(forceRefresh?: boolean): Promise<YahooSession> {
  if (forceRefresh) session = null;
  if (session && nowFn() - session.fetchedAt < SESSION_TTL_MS) return session;
  if (sessionPromise) return sessionPromise;

  sessionPromise = bootstrapSession();
  try {
    session = await sessionPromise;
    return session;
  } catch (err) {
    session = null;
    throw err;
  } finally {
    sessionPromise = null;
  }
}

function invalidateSession(): void {
  session = null;
}

async function requestQuoteSummary(
  symbol: string,
  modules: string,
  active: YahooSession,
): Promise<Response> {
  await yahooGate();
  const url = `${YAHOO_SUMMARY_BASE_URL}/${encodeURIComponent(symbol)}?modules=${modules}&crumb=${encodeURIComponent(active.crumb)}`;
  return yahooFetch(url, {
    headers: {
      'User-Agent': CHROME_UA,
      Accept: 'application/json',
      Cookie: active.cookie,
    },
  });
}

/**
 * Fetch a Yahoo quoteSummary payload with cookie+crumb auth.
 * Returns null on bootstrap failure, non-OK HTTP, or network error.
 */
export async function fetchYahooQuoteSummaryJson(
  symbol: string,
  modules: string,
  op: YahooQuoteSummaryOp,
): Promise<unknown | null> {
  try {
    let active = await getSession();
    let response = await requestQuoteSummary(symbol, modules, active);

    const crumbRejected = response.status === 401 || response.status === 403;
    if (crumbRejected) {
      logYahooQuoteSummary(`${op} HTTP ${response.status} for ${symbol}; refreshing crumb`);
      invalidateSession();
      active = await getSession(crumbRejected);
      response = await requestQuoteSummary(symbol, modules, active);
    }

    if (!response.ok) {
      logYahooQuoteSummary(`${op} HTTP ${response.status} for ${symbol}`);
      recordFailure(op, 'http', response.status);
      return null;
    }

    const data = await response.json() as unknown;
    recordSuccess();
    return data;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.startsWith('cookie bootstrap') && !message.startsWith('crumb bootstrap')) {
      logYahooQuoteSummary(`${op} request failed for ${symbol}: ${message}`);
    } else {
      logYahooQuoteSummary(`${op} bootstrap failed for ${symbol}: ${message}`);
    }
    recordFailure(op, 'bootstrap-or-network');
    return null;
  }
}

export function __resetYahooQuoteSummaryForTests(): void {
  session = null;
  sessionPromise = null;
  consecutiveFailures = 0;
  consecutiveEmptyAnalyst = 0;
  lastAlertAt = 0;
  nowFn = Date.now;
  reporter = captureSilentError;
}

export function __setYahooQuoteSummaryReporterForTests(fn: SustainedReporter | null): void {
  reporter = fn ?? captureSilentError;
}

export function __setYahooQuoteSummaryNowForTests(fn: (() => number) | null): void {
  nowFn = fn ?? Date.now;
}
