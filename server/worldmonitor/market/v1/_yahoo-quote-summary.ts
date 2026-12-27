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
 *
 * Each quoteSummary call shares one deadline so cookie, crumb, summary, and
 * the single retry cannot consume analyzeStock's 60s cache budget.
 */
import { CHROME_UA, yahooGate } from '../../../_shared/constants';
import { UPSTREAM_TIMEOUT_MS } from './_shared';

// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../../../../api/_sentry-edge.js';

const YAHOO_COOKIE_URL = 'https://fc.yahoo.com';
const YAHOO_CRUMB_URL = 'https://query1.finance.yahoo.com/v1/test/getcrumb';
const YAHOO_SUMMARY_BASE_URL = 'https://query1.finance.yahoo.com/v10/finance/quoteSummary';
const SESSION_TTL_MS = 30 * 60 * 1000;
const QUOTE_SUMMARY_BUDGET_MS = 15_000;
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
const consecutiveFailures: Record<YahooQuoteSummaryOp, number> = { analyst: 0, payout: 0 };
let consecutiveEmptyAnalyst = 0;
let lastAlertAt = 0;
let nowFn = Date.now;
let budgetMs = QUOTE_SUMMARY_BUDGET_MS;
let reporter: SustainedReporter = captureSilentError;

function remainingMs(deadlineAt: number): number {
  return Math.max(1, deadlineAt - nowFn());
}

function deadlineSignal(deadlineAt: number): AbortSignal {
  return AbortSignal.timeout(Math.min(UPSTREAM_TIMEOUT_MS, remainingMs(deadlineAt)));
}

function yahooFetch(url: string, init: RequestInit, deadlineAt: number): Promise<Response> {
  return fetch(url, {
    ...init,
    signal: init.signal ?? deadlineSignal(deadlineAt),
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

function recordSuccess(op: YahooQuoteSummaryOp): void {
  consecutiveFailures[op] = 0;
}

function recordFailure(op: YahooQuoteSummaryOp, reason: string, status?: number): void {
  consecutiveFailures[op] += 1;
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
  const crossedFailure = consecutiveFailures.analyst >= SUSTAINED_FAILURE_THRESHOLD
    || consecutiveFailures.payout >= SUSTAINED_FAILURE_THRESHOLD;
  const crossedEmpty = consecutiveEmptyAnalyst >= SUSTAINED_EMPTY_ANALYST_THRESHOLD;
  if (!crossedFailure && !crossedEmpty) return;

  const now = nowFn();
  if (lastAlertAt > 0 && now - lastAlertAt < ALERT_COOLDOWN_MS) return;
  lastAlertAt = now;

  const payload = {
    consecutiveFailures: Math.max(consecutiveFailures.analyst, consecutiveFailures.payout),
    consecutiveAnalystFailures: consecutiveFailures.analyst,
    consecutivePayoutFailures: consecutiveFailures.payout,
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

async function bootstrapSession(deadlineAt: number): Promise<YahooSession> {
  await yahooGate(deadlineSignal(deadlineAt));
  const cookieResponse = await yahooFetch(YAHOO_COOKIE_URL, {
    headers: { 'User-Agent': CHROME_UA },
  }, deadlineAt);
  const cookie = cookieHeaderFromFetchResponse(cookieResponse);
  if (!cookie) {
    const message = `cookie bootstrap HTTP ${cookieResponse.status}`;
    logYahooQuoteSummary(message);
    throw new Error(message);
  }

  await yahooGate(deadlineSignal(deadlineAt));
  const crumbResponse = await yahooFetch(YAHOO_CRUMB_URL, {
    headers: {
      'User-Agent': CHROME_UA,
      Accept: 'text/plain,*/*',
      Cookie: cookie,
    },
  }, deadlineAt);
  const crumbBody = crumbResponse.ok ? await crumbResponse.text() : '';
  const crumb = crumbResponse.status === 200 ? validCrumb(crumbBody) : null;
  if (!crumb) {
    const message = `crumb bootstrap HTTP ${crumbResponse.status}`;
    logYahooQuoteSummary(message);
    throw new Error(message);
  }

  return { cookie, crumb, fetchedAt: nowFn() };
}

async function getSession(deadlineAt: number, forceRefresh?: boolean): Promise<YahooSession> {
  if (forceRefresh) session = null;
  if (session && nowFn() - session.fetchedAt < SESSION_TTL_MS) return session;
  if (sessionPromise) return sessionPromise;

  sessionPromise = bootstrapSession(deadlineAt);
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
  deadlineAt: number,
): Promise<Response> {
  await yahooGate(deadlineSignal(deadlineAt));
  const url = `${YAHOO_SUMMARY_BASE_URL}/${encodeURIComponent(symbol)}?modules=${modules}&crumb=${encodeURIComponent(active.crumb)}`;
  return yahooFetch(url, {
    headers: {
      'User-Agent': CHROME_UA,
      Accept: 'application/json',
      Cookie: active.cookie,
    },
  }, deadlineAt);
}

async function refreshRejectedSession(
  active: YahooSession,
  deadlineAt: number,
  crumbRejected: boolean,
): Promise<YahooSession> {
  if (session && session !== active) return session;
  invalidateSession();
  return getSession(deadlineAt, crumbRejected);
}

/**
 * Fetch a Yahoo quoteSummary payload with cookie+crumb auth.
 * Returns null on bootstrap failure, non-OK HTTP, deadline expiry, or network error.
 */
export async function fetchYahooQuoteSummaryJson(
  symbol: string,
  modules: string,
  op: YahooQuoteSummaryOp,
): Promise<unknown | null> {
  const deadlineAt = nowFn() + budgetMs;
  try {
    let active = await getSession(deadlineAt);
    let response = await requestQuoteSummary(symbol, modules, active, deadlineAt);

    const crumbRejected = response.status === 401 || response.status === 403;
    if (crumbRejected) {
      logYahooQuoteSummary(`${op} HTTP ${response.status} for ${symbol}; refreshing crumb`);
      active = await refreshRejectedSession(active, deadlineAt, crumbRejected);
      response = await requestQuoteSummary(symbol, modules, active, deadlineAt);
    }

    if (!response.ok) {
      logYahooQuoteSummary(`${op} HTTP ${response.status} for ${symbol}`);
      recordFailure(op, 'http', response.status);
      return null;
    }

    const data = await response.json() as unknown;
    recordSuccess(op);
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
  consecutiveFailures.analyst = 0;
  consecutiveFailures.payout = 0;
  consecutiveEmptyAnalyst = 0;
  lastAlertAt = 0;
  nowFn = Date.now;
  budgetMs = QUOTE_SUMMARY_BUDGET_MS;
  reporter = captureSilentError;
}

export function __setYahooQuoteSummaryReporterForTests(fn: SustainedReporter | null): void {
  reporter = fn ?? captureSilentError;
}

export function __setYahooQuoteSummaryNowForTests(fn: (() => number) | null): void {
  nowFn = fn ?? Date.now;
}

export function __setYahooQuoteSummaryBudgetForTests(ms: number | null): void {
  budgetMs = ms ?? QUOTE_SUMMARY_BUDGET_MS;
}
