import { isDesktopRuntime, toApiUrl } from '@/services/runtime';
import { addPublicSharedRpcMarker } from '@/shared/public-rpc-cache';
import { SITE_VARIANT } from '@/config/variant';
import { getCurrentLanguage } from '@/services/i18n';

/**
 * Starts the news digest from App.init, as soon as i18n has picked the
 * language, so the first news panel no longer waits for its own chunk and then
 * a cold digest request in series. The data loader adopts the request instead
 * of issuing its own (see bootstrap-prefetch.ts for the same pattern).
 *
 * Priming from the entry chunk instead added 1.7 KB gz to the initial JS and
 * delayed app startup by about 400 ms on the throttled mobile profile, because
 * the digest then competed with the App chunk for bandwidth.
 */

const UNADOPTED_PRE_HEADER_TIMEOUT_MS = 30_000;

interface PrimedDigest {
  url: string;
  startedAt: number;
  /** Set once response headers arrive; the request has then delivered. */
  respondedAt: number | null;
  response: Promise<Response>;
  controller: AbortController;
  preHeaderTimer: ReturnType<typeof setTimeout> | null;
}

let primed: PrimedDigest | null = null;

function clearPreHeaderTimer(entry: PrimedDigest): void {
  if (entry.preHeaderTimer !== null) {
    clearTimeout(entry.preHeaderTimer);
    entry.preHeaderTimer = null;
  }
}

export function newsDigestUrl(variant: string, language: string): string {
  return toApiUrl(`/api/news/v1/list-feed-digest?variant=${variant}&lang=${language}`);
}

export function primeNewsDigest(): void {
  if (primed || typeof fetch !== 'function') return;
  // Desktop waits for its local sidecar before fetching; offline boots read
  // the persisted digest instead of the network.
  if (isDesktopRuntime()) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

  // The data loader builds its digest URL from the same call.
  const url = newsDigestUrl(SITE_VARIANT, getCurrentLanguage());
  let publicUrl: string;
  try {
    publicUrl = addPublicSharedRpcMarker(url);
  } catch {
    return;
  }

  const controller = new AbortController();
  const startedAt = performance.now();
  // Same public, credential-less GET as publicRpcFetch, without its 30 s
  // AbortSignal.timeout: App.init can spend >30 s loading panel chunks before
  // tryFetchDigest adopts the response, and a timeout firing after headers
  // arrive aborts the unread body stream so resp.json() throws AbortError
  // while the loader's own deadline is still unexpired (Sentry WORLDMONITOR-1D5).
  // Once adopted, the loader's deadline owns the abort; preHeaderTimer only
  // bounds an unadopted request whose headers never arrive.
  let response: Promise<Response>;
  try {
    response = globalThis.fetch(publicUrl, {
      method: 'GET',
      credentials: 'omit',
      signal: controller.signal,
    });
  } catch {
    return;
  }

  const entry: PrimedDigest = {
    url,
    startedAt,
    respondedAt: null,
    response,
    controller,
    preHeaderTimer: null,
  };
  entry.preHeaderTimer = setTimeout(() => {
    entry.preHeaderTimer = null;
    if (primed !== entry || entry.respondedAt !== null) return;
    primed = null;
    controller.abort();
  }, UNADOPTED_PRE_HEADER_TIMEOUT_MS);

  // A failed request is dropped so the loader fetches afresh instead of
  // adopting a stale rejection (the connection may have recovered). This
  // handler also keeps an unadopted failure from surfacing as unhandled.
  response.then(() => {
    clearPreHeaderTimer(entry);
    entry.respondedAt = performance.now();
  }, () => {
    clearPreHeaderTimer(entry);
    if (primed === entry) primed = null;
  });
  primed = entry;
}

/**
 * How much of the digest deadline the primed request for `url` has already
 * used. Once headers have arrived the request has delivered and its body read
 * gets the whole budget. A request for another digest (a language switch)
 * aborts the prime and fetches afresh, so it gets the whole budget too.
 */
export function primedNewsDigestBudgetUsedMs(url: string): number {
  if (!primed || primed.url !== url || primed.respondedAt !== null) return 0;
  return performance.now() - primed.startedAt;
}

/**
 * Hands over the primed digest request once. A request for another variant or
 * language aborts it and returns null, so the caller fetches what it needs.
 * An abort of `signal` aborts the primed request with the same reason.
 */
export function adoptPrimedNewsDigest(url: string, signal: AbortSignal): Promise<Response> | null {
  const current = primed;
  primed = null;
  if (!current) return null;
  clearPreHeaderTimer(current);
  if (current.url !== url) {
    current.controller.abort();
    return null;
  }
  const forwardAbort = () => current.controller.abort(signal.reason);
  if (signal.aborted) forwardAbort();
  else signal.addEventListener('abort', forwardAbort, { once: true });
  return current.response;
}

/**
 * Aborts and clears any unadopted primed digest request, e.g. on App teardown
 * so a destroyed instance never leaves a request running or a stale response
 * behind for a subsequent App.init().
 */
export function cancelPrimedNewsDigest(): void {
  if (!primed) return;
  clearPreHeaderTimer(primed);
  primed.controller.abort();
  primed = null;
}

export function resetPrimedNewsDigestForTests(): void {
  cancelPrimedNewsDigest();
}
