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
 */

export const CANONICAL_API_BASE = 'https://api.worldmonitor.app/api';

const DIRECT_API_HOST_RE =
  /^(?:(?:www|app|api|tech|finance|commodity|happy|energy)\.worldmonitor\.app|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.vercel\.app)$/i;

function readLocationHref(locationHref?: string): string | undefined {
  if (typeof locationHref === 'string') return locationHref;
  if (typeof window === 'undefined') return undefined;
  return window.location?.href;
}

function isDirectHttpsApiOrigin(parsed: URL): boolean {
  return parsed.protocol === 'https:' && parsed.port === '' && DIRECT_API_HOST_RE.test(parsed.hostname);
}

/**
 * Resolve the absolute `/api` base URL for the `/pro` page.
 * Returns `${origin}/api` on first-party hosted HTTPS origins (excluding bare
 * apex), and `https://api.worldmonitor.app/api` everywhere else (local dev,
 * non-HTTPS, custom origins).
 */
export function resolveProApiBase(locationHref?: string): string {
  const href = readLocationHref(locationHref);
  if (!href) return CANONICAL_API_BASE;
  try {
    const parsed = new URL(href);
    if (isDirectHttpsApiOrigin(parsed)) {
      return `${parsed.origin}/api`;
    }
  } catch {
    // Unparseable location — fall back to canonical API origin.
  }
  return CANONICAL_API_BASE;
}

/**
 * Alternate host URL for `/pro`'s create-checkout POST. When primary routing
 * uses same-origin (`www.worldmonitor.app/api`), fails over to
 * `https://api.worldmonitor.app/api/create-checkout`; returns `undefined` when
 * primary is already canonical.
 */
export function resolveProCheckoutFallbackUrl(primaryApiBase: string): string | undefined {
  const canonicalUrl = `${CANONICAL_API_BASE}/create-checkout`;
  const primaryUrl = `${primaryApiBase}/create-checkout`;
  return primaryUrl === canonicalUrl ? undefined : canonicalUrl;
}

/**
 * Alternate host URL for the dashboard's create-checkout POST.
 *
 * On web, `installWebApiRedirect()` rewrites relative `/api/create-checkout` to
 * `https://api.worldmonitor.app/api/create-checkout` and does not retry POST on
 * failure. Passing an absolute same-origin URL bypasses the redirect wrapper
 * and hits `${origin}/api/create-checkout` directly if `api.worldmonitor.app`
 * blocks or drops the first attempt.
 */
export function resolveDashboardCheckoutFallbackUrl(
  desktopRuntime: boolean,
  locationHref?: string,
): string | undefined {
  if (desktopRuntime) return undefined;
  const href = readLocationHref(locationHref);
  if (!href) return undefined;
  try {
    const parsed = new URL(href);
    if (!isDirectHttpsApiOrigin(parsed)) return undefined;
    const candidate = `${parsed.origin}/api/create-checkout`;
    return candidate === `${CANONICAL_API_BASE}/create-checkout` ? undefined : candidate;
  } catch {
    return undefined;
  }
}
