import { isDesktopRuntime, toApiUrl } from '@/services/runtime';
import { paintShellWorldBriefFromResponse } from '@/bootstrap/shell-world-brief';

/**
 * Starts the fast bootstrap tier from the dashboard entry script, before the
 * App chunk downloads and evaluates. `fetchBootstrapData()` adopts the request
 * instead of issuing its own, so the first dashboard data no longer waits
 * behind the largest chunk on the page.
 *
 * Kept free of bootstrap.ts imports so the entry chunk only gains this file
 * and the shell brief painter.
 */

const FAST_TIER_PATH = '/api/bootstrap?tier=fast&public=1';

interface PrimedTier {
  url: string;
  startedAt: number;
  /** Set once response headers arrive; the request has then delivered. */
  respondedAt: number | null;
  response: Promise<Response>;
  controller: AbortController;
}

let primed: PrimedTier | null = null;

export function primeBootstrapFastTier(): void {
  if (primed || typeof fetch !== 'function') return;
  // Desktop waits for its local sidecar before bootstrap; offline boots read
  // the cached tier instead of the network.
  if (isDesktopRuntime()) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

  const controller = new AbortController();
  const url = toApiUrl(FAST_TIER_PATH);
  const startedAt = performance.now();
  // Same credential-less shape fetchTier uses: the session interceptor and the
  // edge CORS policy both depend on it.
  const response = fetch(url, { signal: controller.signal, credentials: 'omit' });
  // The adopter observes the rejection; this branch only keeps an unadopted
  // failure from surfacing as an unhandled rejection.
  const entry: PrimedTier = { url, startedAt, respondedAt: null, response, controller };
  response.then((resp) => {
    entry.respondedAt = performance.now();
    paintShellBriefFrom(resp);
  }, () => undefined);
  primed = entry;
}

/**
 * The App reads this response only once its init runs, then replaces the boot
 * skeleton in the same pass, so the World Brief would never reach the shell.
 * Clone it now, before the adopter consumes the body (this handler is attached
 * first), and paint from the copy. The painter ships in the entry chunk: a
 * lazy chunk queues behind the App chunk and lands after the skeleton is gone.
 */
function paintShellBriefFrom(resp: Response): void {
  if (!resp.ok || typeof document === 'undefined' || !document.querySelector('.skeleton-shell')) return;
  let copy: Response;
  try {
    copy = resp.clone();
  } catch {
    return;
  }
  paintShellWorldBriefFromResponse(copy)
    .catch(() => { /* the hydrated panel still paints the brief */ });
}

/**
 * How much of the fast-tier abort budget the primed request has already used.
 * While it is still waiting for a response, that is the time since it started,
 * so boot never waits longer for the tier than it did before the request moved
 * to the entry script. Once headers have arrived the request has delivered;
 * its body read gets the whole budget, because aborting it would throw away a
 * response that is already here (App can load after the budget on slow devices).
 */
export function primedBootstrapTierBudgetUsedMs(): number {
  if (!primed || primed.respondedAt !== null) return 0;
  return performance.now() - primed.startedAt;
}

/**
 * Hands over the primed fast-tier request once. An abort of `signal` aborts the
 * primed request, so the caller's timeout budget still applies.
 */
export function adoptPrimedBootstrapTier(
  url: string,
  signal: AbortSignal,
): { response: Promise<Response>; startedAt: number } | null {
  const current = primed;
  primed = null;
  if (!current) return null;
  if (current.url !== url) {
    current.controller.abort();
    return null;
  }
  if (signal.aborted) current.controller.abort();
  else signal.addEventListener('abort', () => current.controller.abort(), { once: true });
  return { response: current.response, startedAt: current.startedAt };
}

export function resetPrimedBootstrapTierForTests(): void {
  primed?.controller.abort();
  primed = null;
}
