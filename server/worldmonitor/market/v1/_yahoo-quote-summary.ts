/**
 * Authenticated Yahoo quoteSummary client for analyze-stock.
 *
 * Yahoo rejects unauthenticated v10/quoteSummary calls (typically 401 Invalid
 * Crumb). This helper bootstraps a fc.yahoo.com cookie + getcrumb session with
 * the same authentication method used by the sector-valuation seeder, caches it
 * in-process, coalesces concurrent bootstraps, and retries once after a 401/403.
 *
 * The session stays in memory: a crumb is bound to the cookie and the egress
 * IP that minted it, so sharing one across Vercel isolates or Redis would
 * send a crumb from the wrong exit.
 *
 * Each quoteSummary call shares one deadline so cookie, crumb, summary, and
 * the single retry cannot consume analyzeStock's 60s cache budget. Shared
 * bootstrap work uses its own budget so one caller's expiry does not abort
 * other waiters that still have time left.
 */
import { CHROME_UA, yahooGate } from '../../../_shared/constants';
import { UPSTREAM_TIMEOUT_MS } from './_shared';
import { linkAbortSignals } from '../../../../api/_abort-signal.js';

// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../../../../api/_sentry-edge.js';

const YAHOO_COOKIE_URL = 'https://fc.yahoo.com';
const YAHOO_CRUMB_URL = 'https://query1.finance.yahoo.com/v1/test/getcrumb';
const YAHOO_SUMMARY_BASE_URL = 'https://query1.finance.yahoo.com/v10/finance/quoteSummary';
const SESSION_TTL_MS = 30 * 60 * 1000;
const QUOTE_SUMMARY_BUDGET_MS = 15_000;
const BOOTSTRAP_BUDGET_MS = UPSTREAM_TIMEOUT_MS * 2;
const SUSTAINED_FAILURE_THRESHOLD = 5;
const SUSTAINED_EMPTY_ANALYST_THRESHOLD = 5;
const ALERT_COOLDOWN_MS = 15 * 60 * 1000;
const SESSION_DEADLINE_MESSAGE = 'Yahoo quoteSummary session deadline exceeded';

export type YahooQuoteSummaryOp = 'analyst' | 'payout';

export type YahooQuoteSummaryPayload =
  | { status: 'ok'; data: unknown }
  | { status: 'failed' };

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
let bootstrapController: AbortController | null = null;
const consecutiveFailures: Record<YahooQuoteSummaryOp, number> = { analyst: 0, payout: 0 };
let consecutiveEmptyAnalyst = 0;
let lastAlertAt = 0;
let nowFn = Date.now;
let budgetMs = QUOTE_SUMMARY_BUDGET_MS;
let bootstrapBudgetMs = BOOTSTRAP_BUDGET_MS;
let reporter: SustainedReporter = captureSilentError;

function remainingMs(deadlineAt: number): number {
  return Math.max(1, deadlineAt - nowFn());
}

function deadlineSignal(deadlineAt: number): AbortSignal {
  return AbortSignal.timeout(Math.min(UPSTREAM_TIMEOUT_MS, remainingMs(deadlineAt)));
}

function callerDeadlineSignal(deadlineAt: number): AbortSignal {
  return AbortSignal.timeout(remainingMs(deadlineAt));
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function yahooFetch(url: string, init: RequestInit, deadlineAt: number): Promise<Response> {
  return fetch(url, {
    ...init,
    signal: init.signal ?? deadlineSignal(deadlineAt),
  });
}

async function bootstrapFetch(
  url: string,
  init: RequestInit,
  deadlineAt: number,
  abortSignal: AbortSignal,
): Promise<{ response: Response; release: () => void }> {
  const linked = linkAbortSignals([deadlineSignal(deadlineAt), abortSignal]);
  try {
    const response = await fetch(url, {
      ...init,
      signal: linked.signal,
    });
    return { response, release: linked.release };
  } catch (err) {
    linked.release();
    throw err;
  }
}

async function cancelUnusedBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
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

async function waitForYahooGate(signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw abortError(signal);

  const turn = yahooGate(signal);
  // The queued turn still runs later and must observe the aborted signal
  // without starting a request or becoming an unhandled rejection.
  void turn.then(() => undefined, () => undefined);

  await new Promise<void>((resolve, reject) => {
    let settled = 0;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = 1;
      signal.removeEventListener('abort', onAbort);
      complete();
    };
    const onAbort = () => finish(() => reject(abortError(signal)));
    signal.addEventListener('abort', onAbort);
    turn.then(
      () => finish(() => resolve()),
      (err) => finish(() => reject(err)),
    );
  });
}

function waitUntilDeadline<T>(pending: Promise<T>, deadlineAt: number): Promise<T> {
  const remaining = deadlineAt - nowFn();
  if (remaining <= 0) return Promise.reject(new Error(SESSION_DEADLINE_MESSAGE));

  return new Promise<T>((resolve, reject) => {
    let settled = 0;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = 1;
      reject(new Error(SESSION_DEADLINE_MESSAGE));
    }, remaining);
    pending.then(
      (value) => {
        if (settled) return;
        settled = 1;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = 1;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function bootstrapSession(abortSignal: AbortSignal): Promise<YahooSession> {
  const deadlineAt = nowFn() + bootstrapBudgetMs;
  const cookieGate = linkAbortSignals([callerDeadlineSignal(deadlineAt), abortSignal]);
  try {
    await waitForYahooGate(cookieGate.signal);
  } finally {
    cookieGate.release();
  }

  const cookieFetch = await bootstrapFetch(YAHOO_COOKIE_URL, {
    headers: { 'User-Agent': CHROME_UA },
  }, deadlineAt, abortSignal);
  let cookie = '';
  try {
    cookie = cookieHeaderFromFetchResponse(cookieFetch.response);
    if (!cookie) {
      const message = `cookie bootstrap HTTP ${cookieFetch.response.status}`;
      logYahooQuoteSummary(message);
      throw new Error(message);
    }
  } finally {
    await cancelUnusedBody(cookieFetch.response);
    cookieFetch.release();
  }

  const crumbGate = linkAbortSignals([callerDeadlineSignal(deadlineAt), abortSignal]);
  try {
    await waitForYahooGate(crumbGate.signal);
  } finally {
    crumbGate.release();
  }

  const crumbFetch = await bootstrapFetch(YAHOO_CRUMB_URL, {
    headers: {
      'User-Agent': CHROME_UA,
      Accept: 'text/plain,*/*',
      Cookie: cookie,
    },
  }, deadlineAt, abortSignal);
  let crumb = '';
  try {
    const crumbBody = crumbFetch.response.ok ? await crumbFetch.response.text() : '';
    const parsed = crumbFetch.response.status === 200 ? validCrumb(crumbBody) : null;
    if (!parsed) {
      const message = `crumb bootstrap HTTP ${crumbFetch.response.status}`;
      logYahooQuoteSummary(message);
      throw new Error(message);
    }
    crumb = parsed;
  } finally {
    if (!crumbFetch.response.ok) await cancelUnusedBody(crumbFetch.response);
    crumbFetch.release();
  }

  return { cookie, crumb, fetchedAt: nowFn() };
}

function startBootstrap(): Promise<YahooSession> {
  const controller = new AbortController();
  bootstrapController = controller;
  const pending = bootstrapSession(controller.signal)
    .then((next) => {
      session = next;
      return next;
    })
    .catch((err) => {
      session = null;
      throw err;
    })
    .finally(() => {
      if (sessionPromise === pending) sessionPromise = null;
      if (bootstrapController === controller) bootstrapController = null;
    });
  sessionPromise = pending;
  // Callers may time out and stop awaiting this promise; a later bootstrap
  // failure must not become an unhandled rejection.
  void pending.then(() => undefined, () => undefined);
  return pending;
}

async function getSession(deadlineAt: number, forceRefresh?: boolean): Promise<YahooSession> {
  if (forceRefresh) session = null;
  if (session && nowFn() - session.fetchedAt < SESSION_TTL_MS) return session;
  const pending = sessionPromise ?? startBootstrap();
  return waitUntilDeadline(pending, deadlineAt);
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
  await waitForYahooGate(callerDeadlineSignal(deadlineAt));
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
 * `status: 'failed'` means bootstrap failure, non-OK HTTP, deadline expiry, or network error.
 * `status: 'ok'` with `data: null` means Yahoo returned HTTP 200 with a JSON null body.
 */
export async function fetchYahooQuoteSummaryJson(
  symbol: string,
  modules: string,
  op: YahooQuoteSummaryOp,
): Promise<YahooQuoteSummaryPayload> {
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
      return { status: 'failed' };
    }

    const data = await response.json() as unknown;
    recordSuccess(op);
    return { status: 'ok', data };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.startsWith('cookie bootstrap') && !message.startsWith('crumb bootstrap')) {
      logYahooQuoteSummary(`${op} request failed for ${symbol}: ${message}`);
    } else {
      logYahooQuoteSummary(`${op} bootstrap failed for ${symbol}: ${message}`);
    }
    recordFailure(op, 'bootstrap-or-network');
    return { status: 'failed' };
  }
}

export function __resetYahooQuoteSummaryForTests(): void {
  bootstrapController?.abort();
  bootstrapController = null;
  session = null;
  sessionPromise = null;
  consecutiveFailures.analyst = 0;
  consecutiveFailures.payout = 0;
  consecutiveEmptyAnalyst = 0;
  lastAlertAt = 0;
  nowFn = Date.now;
  budgetMs = QUOTE_SUMMARY_BUDGET_MS;
  bootstrapBudgetMs = BOOTSTRAP_BUDGET_MS;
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
