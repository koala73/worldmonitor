/**
 * API origin resolution shared by the /pro marketing surface and the dashboard
 * checkout flow.
 *
 * Hosted WorldMonitor origins (www/app/variant subdomains and Vercel previews)
 * serve `/api/*` directly from the same Vercel deployment as
 * `api.worldmonitor.app`. Routing `/pro` same-origin first (and giving the
 * dashboard checkout POST a same-origin fallback) prevents checkout failures
 * when a buyer's VPN, corporate proxy, browser extension, or edge challenge
 * blocks `api.worldmonitor.app` while `www.worldmonitor.app/api/*` works.
 *
 * Bare apex `worldmonitor.app` is deliberately excluded because it 301-redirects
 * to `www.worldmonitor.app`, which breaks POST requests.
 *
 * Vercel previews (`*.vercel.app`) route same-origin to stay within the preview
 * deployment, and do NOT fail over cross-deployment to production
 * `api.worldmonitor.app` because preview Redis idempotency keys are prefixed
 * (`preview:<sha>:`) separately from production.
 */

export const CANONICAL_API_BASE = 'https://api.worldmonitor.app/api';

const PRODUCTION_DIRECT_API_HOST_RE =
  /^(?:www|app|api|tech|finance|commodity|happy|energy)\.worldmonitor\.app$/i;

const PREVIEW_API_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.vercel\.app$/i;

function readLocationHref(locationHref?: string): string | undefined {
  if (typeof locationHref === 'string') return locationHref;
  if (typeof window === 'undefined') return undefined;
  return window.location?.href;
}

function isProductionDirectHttpsOrigin(parsed: URL): boolean {
  return parsed.protocol === 'https:' && parsed.port === '' && PRODUCTION_DIRECT_API_HOST_RE.test(parsed.hostname);
}

function isPreviewHttpsOrigin(parsed: URL): boolean {
  return parsed.protocol === 'https:' && parsed.port === '' && PREVIEW_API_HOST_RE.test(parsed.hostname);
}

/**
 * Resolve the absolute `/api` base URL for the `/pro` page.
 * Returns `${origin}/api` on first-party hosted HTTPS origins and Vercel
 * previews (excluding bare apex), and `https://api.worldmonitor.app/api`
 * everywhere else (local dev, non-HTTPS, custom origins).
 */
export function resolveProApiBase(locationHref?: string): string {
  const href = readLocationHref(locationHref);
  if (!href) return CANONICAL_API_BASE;
  try {
    const parsed = new URL(href);
    if (isProductionDirectHttpsOrigin(parsed) || isPreviewHttpsOrigin(parsed)) {
      return `${parsed.origin}/api`;
    }
  } catch {
    // Unparseable location — fall back to canonical API origin.
  }
  return CANONICAL_API_BASE;
}

/**
 * Alternate host URL for any `/pro` API endpoint (`endpointPath` like
 * `'/create-checkout'`, `'/customer-portal'`, `'/me/entitlement'`).
 *
 * Only production `*.worldmonitor.app` origins fail over to
 * `https://api.worldmonitor.app/api<endpointPath>` (same deployment & Redis
 * idempotency namespace). Preview (`*.vercel.app`) and already-canonical bases
 * return `undefined`.
 */
export function resolveProEndpointFallbackUrl(
  primaryApiBase: string,
  endpointPath: string,
): string | undefined {
  const normalizedPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  const canonicalUrl = `${CANONICAL_API_BASE}${normalizedPath}`;
  const primaryUrl = `${primaryApiBase}${normalizedPath}`;
  if (primaryUrl === canonicalUrl) return undefined;
  try {
    const parsed = new URL(primaryApiBase);
    if (!isProductionDirectHttpsOrigin(parsed)) return undefined;
  } catch {
    return undefined;
  }
  return canonicalUrl;
}

/**
 * HTTP statuses that indicate a host-specific edge/WAF/origin failure where
 * failing over to the alternate WorldMonitor host can still succeed.
 */
export function isRetryableProFailoverStatus(status: number): boolean {
  return status === 403
    || status === 502
    || status === 503
    || status === 504
    || status === 520
    || status === 521
    || status === 522
    || status === 523
    || status === 525;
}

function isAbortOrTimeoutError(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/**
 * Execute a `/pro` API request against `primaryUrl`, failing over at most once
 * to `fallbackUrl` when the primary host returns a retryable edge/WAF/origin
 * status or throws a fast non-abort network error.
 *
 * Timeout/AbortError rejections stay single-shot so a slow backend never doubles
 * latency or duplicates an in-flight request. When `fallbackUrl` is undefined,
 * this runs `send(primaryUrl)` once and preserves its response or error.
 */
export async function fetchWithProFailover(
  primaryUrl: string,
  fallbackUrl: string | undefined,
  send: (url: string) => Promise<Response>,
  shouldRetryResponse: (resp: Response) => boolean | Promise<boolean> = (r) => isRetryableProFailoverStatus(r.status),
): Promise<Response> {
  let resp: Response | undefined;
  let primaryErr: unknown;
  try {
    resp = await send(primaryUrl);
  } catch (err) {
    primaryErr = err;
  }
  if (
    fallbackUrl
    && ((resp && await shouldRetryResponse(resp))
      || (primaryErr !== undefined && !isAbortOrTimeoutError(primaryErr)))
  ) {
    return send(fallbackUrl);
  }
  if (primaryErr !== undefined) {
    throw primaryErr;
  }
  return resp!;
}

/**
 * Alternate host URL for `/pro`'s create-checkout POST.
 */
export function resolveProCheckoutFallbackUrl(primaryApiBase: string): string | undefined {
  return resolveProEndpointFallbackUrl(primaryApiBase, '/create-checkout');
}

/**
 * Alternate same-origin URL for a dashboard API POST (e.g. `'/create-checkout'`
 * or `'/user-api-keys'`).
 *
 * On production web hosts, `installWebApiRedirect()` rewrites relative
 * `/api/...` calls to `https://api.worldmonitor.app/api/...` and does not retry
 * POST on failure. Passing an absolute same-origin URL bypasses the redirect
 * wrapper and hits `${origin}/api<endpointPath>` directly if
 * `api.worldmonitor.app` blocks or drops the first attempt.
 *
 * Disabled on desktop runtimes, bare apex (301 redirect), and Vercel previews.
 */
export function resolveDashboardApiFallbackUrl(
  endpointPath: string,
  desktopRuntime: boolean,
  locationHref?: string,
): string | undefined {
  if (desktopRuntime) return undefined;
  const href = readLocationHref(locationHref);
  if (!href) return undefined;
  try {
    const parsed = new URL(href);
    if (!isProductionDirectHttpsOrigin(parsed)) return undefined;
    const normalizedPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const candidate = `${parsed.origin}/api${normalizedPath}`;
    return candidate === `${CANONICAL_API_BASE}${normalizedPath}` ? undefined : candidate;
  } catch {
    return undefined;
  }
}

/**
 * Alternate host URL for the dashboard's create-checkout POST.
 */
export function resolveDashboardCheckoutFallbackUrl(
  desktopRuntime: boolean,
  locationHref?: string,
): string | undefined {
  return resolveDashboardApiFallbackUrl('/create-checkout', desktopRuntime, locationHref);
}
