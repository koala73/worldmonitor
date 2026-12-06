/**
 * Bounded content-to-product attribution shared by the blog, /pro, and
 * dashboard surfaces.
 *
 * This is intentionally separate from referral-capture.ts. `ref` and
 * `wm_referral` are affiliate codes; content handoffs use `wm_content_*` so
 * internal acquisition metadata can never be mistaken for a referral.
 */

export const CONTENT_ATTRIBUTION_STORAGE_KEY = 'wm-content-attribution-v1';
export const CONTENT_ATTRIBUTION_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
export const CONTENT_ATTRIBUTION_MAX_VALUE_LENGTH = 100;

export const CONTENT_ATTRIBUTION_PARAMS = {
  source: 'wm_content_source',
  medium: 'wm_content_medium',
  campaign: 'wm_content_campaign',
  destination: 'wm_content_destination',
  placement: 'wm_content_placement',
} as const;

export const INBOUND_UTM_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
] as const;

export type ContentDestination = 'dashboard' | 'pro' | 'api' | 'mcp' | 'unknown';
export type ContentLandingPageFamily =
  | 'homepage'
  | 'dashboard'
  | 'pricing'
  | 'documentation'
  | 'docs_zh'
  | 'developer_mcp'
  | 'use-cases'
  | 'use_cases'
  | 'crises'
  | 'tools'
  | 'chokepoints'
  | 'country_pages'
  | 'compare'
  | 'blog'
  | 'sources'
  | 'research'
  | 'unknown';

export interface ContentAttribution {
  source: string;
  medium: string;
  campaign: string;
  destination: ContentDestination;
  placement: string;
  landingPageFamily: ContentLandingPageFamily;
  capturedAt?: number;
}

export interface ContentAttributionInput {
  source?: unknown;
  medium?: unknown;
  campaign?: unknown;
  destination?: unknown;
  placement?: unknown;
  landingPageFamily?: unknown;
}

const UNKNOWN = 'unknown';
const CONTENT_DESTINATIONS = ['dashboard', 'pro', 'api', 'mcp'] as const;
const CONTENT_SOURCES = [
  'worldmonitor-blog',
  'worldmonitor-use-cases',
  'worldmonitor-crises',
  'worldmonitor-tools',
  'worldmonitor-chokepoints',
  'worldmonitor-countries',
  'worldmonitor-compare',
  'worldmonitor-docs',
  'worldmonitor-sources',
] as const;
const CONTENT_MEDIA = ['owned-content'] as const;
const CONTENT_PLACEMENTS = [
  'article-cta-dashboard',
  'article-cta-pro',
  'article-cta-api',
  'article-cta-mcp',
  'content-link',
  'footer-api',
  'footer-dashboard',
  'footer-mcp',
  'footer-pro',
  'header-dashboard',
  'header-primary',
  'header-pro',
  'hub-cta-dashboard',
  'product-link',
  'pro-dashboard-cta',
  'tool-cta-dashboard',
  'use-case-cta-dashboard',
  'use-case-cta-pro',
  'use-case-cta-api',
  'use-case-cta-mcp',
] as const;
const CONTENT_LANDING_PAGE_FAMILIES = [
  'homepage',
  'dashboard',
  'pricing',
  'documentation',
  'docs_zh',
  'developer_mcp',
  'use-cases',
  'use_cases',
  'crises',
  'tools',
  'chokepoints',
  'country_pages',
  'compare',
  'blog',
  'sources',
  'research',
  'unknown',
] as const;
const TOKEN_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ABSOLUTE_URL_PATTERN = /^[a-z][a-z\d+.-]*:\/\//i;

function isMember<T extends string>(values: readonly T[], value: string): value is T {
  return values.includes(value as T);
}

/** Normalize a value without permitting an arbitrary analytics key. */
export function normalizeContentToken(value: unknown, fallback = UNKNOWN): string {
  if (typeof value !== 'string') return fallback;
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, CONTENT_ATTRIBUTION_MAX_VALUE_LENGTH)
    .replace(/-+$/, '');

  return normalized && TOKEN_PATTERN.test(normalized) ? normalized : fallback;
}

function normalizeClosedValue<T extends string>(
  value: unknown,
  values: readonly T[],
): string {
  if (typeof value !== 'string') return UNKNOWN;
  const normalized = value.trim().toLowerCase();
  if (
    normalized.length === 0
    || normalized.length > CONTENT_ATTRIBUTION_MAX_VALUE_LENGTH
  ) return UNKNOWN;
  return isMember(values, normalized) ? normalized : UNKNOWN;
}

function normalizeContentCampaign(value: unknown): string {
  if (typeof value !== 'string') return UNKNOWN;
  const normalized = value.trim().toLowerCase();
  if (
    normalized.length === 0
    || normalized.length > CONTENT_ATTRIBUTION_MAX_VALUE_LENGTH
    || !TOKEN_PATTERN.test(normalized)
  ) return UNKNOWN;
  return normalized;
}

export function normalizeContentDestination(value: unknown): ContentDestination {
  return normalizeClosedValue(value, CONTENT_DESTINATIONS) as ContentDestination;
}

export function normalizeContentLandingPageFamily(value: unknown): ContentLandingPageFamily {
  return normalizeClosedValue(value, CONTENT_LANDING_PAGE_FAMILIES) as ContentLandingPageFamily;
}

export function normalizeContentAttribution(
  input: ContentAttributionInput,
): ContentAttribution {
  return {
    source: normalizeClosedValue(input.source, CONTENT_SOURCES),
    medium: normalizeClosedValue(input.medium, CONTENT_MEDIA),
    campaign: normalizeContentCampaign(input.campaign),
    destination: normalizeContentDestination(input.destination),
    placement: normalizeClosedValue(input.placement, CONTENT_PLACEMENTS),
    landingPageFamily: normalizeContentLandingPageFamily(input.landingPageFamily),
  };
}

const FIRST_TOUCH_COOKIE_NAME = 'wm-acq';
const FIRST_TOUCH_TTL_MS = 90 * 24 * 60 * 60 * 1_000;

export const CONVERSION_LANDING_FAMILY_EVENTS = new Set([
  'sign-up',
  'sign-up-started',
  'sign-up-resumed',
  'checkout-start',
  'checkout-success',
  'checkout-failed',
  'checkout-unavailable',
  'api-action',
  'mcp-connect-success',
  'agent-connect',
  'dashboard-first-interaction',
  'pro-cta',
  'welcome-cta',
  'pro-preview-viewed',
  'pro-activation-exit',
  'content-handoff',
]);

/** Read only the bounded landing family fields from the first-touch `wm-acq` cookie. */
export function readFirstTouchLandingFromCookie(now = Date.now()): { landing?: unknown; path?: unknown } | null {
  try {
    const scope = globalThis as { document?: { cookie?: string } };
    const rawCookie = scope.document?.cookie;
    if (typeof rawCookie !== 'string' || rawCookie === '') return null;
    const prefix = `${FIRST_TOUCH_COOKIE_NAME}=`;
    const match = rawCookie.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
    if (!match) return null;
    const parsed = JSON.parse(decodeURIComponent(match.slice(prefix.length))) as {
      landing?: unknown;
      path?: unknown;
      capturedAt?: unknown;
    };
    const capturedAt = typeof parsed?.capturedAt === 'number' ? parsed.capturedAt : NaN;
    if (!Number.isFinite(capturedAt) || now - capturedAt > FIRST_TOUCH_TTL_MS || capturedAt > now + 60_000) {
      return null;
    }
    return { landing: parsed.landing, path: parsed.path };
  } catch {
    return null;
  }
}

/** Resolve the active browser session's canonical landingPageFamily, if known. */
export function getLandingPageFamilyForAnalytics(
  attribution: ContentAttribution | null = getContentAttributionForAnalytics(),
): ContentLandingPageFamily | undefined {
  const scope = globalThis as { window?: { location?: { pathname?: unknown } } };
  return resolveLandingPageFamilyForEvent({
    acquisition: readFirstTouchLandingFromCookie(),
    contentAttribution: attribution,
    pathname: scope.window?.location?.pathname,
  });
}

/**
 * Enrich an Umami event with stored content attribution and, for conversion
 * and funnel events, the resolved first-touch `landingPageFamily`.
 */
export function withFunnelLandingPageFamily(
  eventName: string,
  data: Record<string, unknown> | undefined,
  attribution: ContentAttribution | null = getContentAttributionForAnalytics(),
): Record<string, unknown> | undefined {
  const base = withContentAttribution(data, attribution);
  if (!attribution && !CONVERSION_LANDING_FAMILY_EVENTS.has(eventName)) return base;
  const family = getLandingPageFamilyForAnalytics(attribution);
  if (!family || family === UNKNOWN) return base;
  return {
    ...base,
    landingPageFamily: family,
  };
}

/** Map the stored record to the only content dimensions sent with product events. */
export function getContentAttributionAnalyticsFields(
  attribution: ContentAttribution,
): Record<string, string> {
  return {
    contentSource: attribution.source,
    contentMedium: attribution.medium,
    contentCampaign: attribution.campaign,
    contentDestination: attribution.destination,
    contentPlacement: attribution.placement,
    landingPageFamily: attribution.landingPageFamily,
  };
}

/** Add the bounded content dimensions to an existing event without overwriting it. */
export function withContentAttribution(
  data: Record<string, unknown> | undefined,
  attribution: ContentAttribution | null,
): Record<string, unknown> | undefined {
  if (!attribution) return data;
  return {
    ...data,
    ...getContentAttributionAnalyticsFields(attribution),
  };
}

function serializeUrl(original: string, parsed: URL): string {
  if (ABSOLUTE_URL_PATTERN.test(original)) return parsed.toString();
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** Add content metadata to a destination URL while preserving its other query parameters. */
export function appendContentAttributionToUrl(
  url: string,
  input: ContentAttributionInput,
): string {
  try {
    const parsed = new URL(url, 'https://www.worldmonitor.app');
    const attribution = normalizeContentAttribution(input);
    parsed.searchParams.set(CONTENT_ATTRIBUTION_PARAMS.source, attribution.source);
    parsed.searchParams.set(CONTENT_ATTRIBUTION_PARAMS.medium, attribution.medium);
    parsed.searchParams.set(CONTENT_ATTRIBUTION_PARAMS.campaign, attribution.campaign);
    parsed.searchParams.set(CONTENT_ATTRIBUTION_PARAMS.destination, attribution.destination);
    parsed.searchParams.set(CONTENT_ATTRIBUTION_PARAMS.placement, attribution.placement);
    return serializeUrl(url, parsed);
  } catch {
    return url;
  }
}

/**
 * Copy only inbound UTM parameters to a handoff URL. Existing destination
 * values win, repeated input values collapse to the first value, and `ref` /
 * `wm_referral` are deliberately not copied here.
 */
export function appendInboundUtmParams(url: string, incomingSearch: string): string {
  try {
    const parsed = new URL(url, 'https://www.worldmonitor.app');
    const incoming = new URLSearchParams(incomingSearch);
    for (const name of INBOUND_UTM_PARAMS) {
      if (parsed.searchParams.has(name)) continue;
      const value = incoming.get(name);
      if (value !== null) {
        parsed.searchParams.set(name, value.slice(0, CONTENT_ATTRIBUTION_MAX_VALUE_LENGTH));
      }
    }
    return serializeUrl(url, parsed);
  } catch {
    return url;
  }
}

/** Read a content attribution record from a query string without touching browser state. */
export function parseContentAttribution(
  search: string,
  pathname: string,
): ContentAttribution | null {
  const params = new URLSearchParams(search);
  const hasContentSignal = Object.values(CONTENT_ATTRIBUTION_PARAMS)
    .some((name) => params.has(name));
  if (!hasContentSignal) return null;

  return normalizeContentAttribution({
    source: params.get(CONTENT_ATTRIBUTION_PARAMS.source),
    medium: params.get(CONTENT_ATTRIBUTION_PARAMS.medium),
    campaign: params.get(CONTENT_ATTRIBUTION_PARAMS.campaign),
    destination: params.get(CONTENT_ATTRIBUTION_PARAMS.destination),
    placement: params.get(CONTENT_ATTRIBUTION_PARAMS.placement),
    landingPageFamily: inferLandingPageFamily(pathname),
  });
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 1 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

const LOCALIZED_HOME_PATHS = new Set(['/es', '/pt', '/ru', '/fr', '/de', '/ar', '/id', '/ja']);

function matchesPathPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** Keep scorecard page-family values closed even for crafted destination URLs. */
export function inferLandingPageFamily(pathname: string): ContentLandingPageFamily {
  const path = stripTrailingSlashes(pathname.toLowerCase()) || '/';
  if (path === '/' || LOCALIZED_HOME_PATHS.has(path)) return 'homepage';
  if (matchesPathPrefix(path, '/dashboard')) return 'dashboard';
  if (matchesPathPrefix(path, '/pro')) return 'pricing';
  if (matchesPathPrefix(path, '/mcp') || matchesPathPrefix(path, '/api')
    || matchesPathPrefix(path, '/agent') || matchesPathPrefix(path, '/reference')) {
    return 'developer_mcp';
  }
  if (matchesPathPrefix(path, '/docs/zh')) return 'docs_zh';
  if (matchesPathPrefix(path, '/docs')) return 'documentation';
  if (matchesPathPrefix(path, '/use-cases')) return 'use-cases';
  if (matchesPathPrefix(path, '/tools')) return 'tools';
  if (matchesPathPrefix(path, '/crises') || matchesPathPrefix(path, '/monitor-the-situation')) return 'crises';
  if (matchesPathPrefix(path, '/chokepoints')) return 'chokepoints';
  if (matchesPathPrefix(path, '/countries') || matchesPathPrefix(path, '/country-instability-index')) {
    return 'country_pages';
  }
  if (matchesPathPrefix(path, '/compare')) return 'compare';
  if (matchesPathPrefix(path, '/blog')) return 'blog';
  if (matchesPathPrefix(path, '/sources')) return 'sources';
  if (matchesPathPrefix(path, '/research') || matchesPathPrefix(path, '/accuracy') || matchesPathPrefix(path, '/trust')) {
    return 'research';
  }
  return 'unknown';
}

const CANONICAL_LANDING_FAMILY_ALIASES: Record<string, ContentLandingPageFamily> = {
  homepage: 'homepage',
  dashboard: 'dashboard',
  pricing: 'pricing',
  documentation: 'documentation',
  docs_zh: 'docs_zh',
  developer_mcp: 'developer_mcp',
  agent: 'developer_mcp',
  'use-cases': 'use_cases',
  use_cases: 'use_cases',
  crises: 'crises',
  tools: 'tools',
  chokepoints: 'chokepoints',
  countries: 'country_pages',
  country_pages: 'country_pages',
  compare: 'compare',
  blog: 'blog',
  sources: 'sources',
  research: 'research',
};

const CONTENT_SOURCE_TO_FAMILY: Record<string, ContentLandingPageFamily> = {
  'worldmonitor-blog': 'blog',
  'worldmonitor-use-cases': 'use_cases',
  'worldmonitor-crises': 'crises',
  'worldmonitor-tools': 'tools',
  'worldmonitor-chokepoints': 'chokepoints',
  'worldmonitor-countries': 'country_pages',
  'worldmonitor-compare': 'compare',
  'worldmonitor-docs': 'documentation',
  'worldmonitor-sources': 'sources',
};

/** Map acquisition/content family aliases onto canonical scorecard PAGE_FAMILIES ids. */
export function canonicalizeLandingPageFamily(value: unknown): ContentLandingPageFamily {
  if (typeof value !== 'string') return UNKNOWN;
  const normalized = value.trim().toLowerCase();
  return CANONICAL_LANDING_FAMILY_ALIASES[normalized] ?? UNKNOWN;
}

/**
 * Resolve the bounded landingPageFamily for conversion/funnel Umami events.
 * Prefers the persistent first-touch `wm-acq` cookie (set by edge middleware
 * on static SEO/content landings), then explicit content-handoff attribution,
 * then the current page path when running in a real browser location.
 */
export function resolveLandingPageFamilyForEvent(input: {
  acquisition?: { landing?: unknown; path?: unknown } | null;
  contentAttribution?: ContentAttribution | null;
  pathname?: unknown;
}): ContentLandingPageFamily | undefined {
  const acqPath = typeof input.acquisition?.path === 'string' ? input.acquisition.path : '';
  if (acqPath) {
    const fromPath = canonicalizeLandingPageFamily(inferLandingPageFamily(acqPath));
    if (fromPath !== UNKNOWN) return fromPath;
  }
  const fromLanding = canonicalizeLandingPageFamily(input.acquisition?.landing);
  if (fromLanding !== UNKNOWN) return fromLanding;

  if (input.contentAttribution) {
    const fromContent = canonicalizeLandingPageFamily(input.contentAttribution.landingPageFamily);
    if (fromContent !== UNKNOWN) return fromContent;
    const fromSource = CONTENT_SOURCE_TO_FAMILY[input.contentAttribution.source];
    if (fromSource) return fromSource;
  }

  if (typeof input.pathname === 'string' && input.pathname.trim() !== '') {
    const fromCurrentPath = canonicalizeLandingPageFamily(inferLandingPageFamily(input.pathname));
    if (fromCurrentPath !== UNKNOWN) return fromCurrentPath;
  }
  return undefined;
}

function readStoredContentAttribution(): ContentAttribution | null {
  try {
    const raw = window.sessionStorage.getItem(CONTENT_ATTRIBUTION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ContentAttributionInput & { capturedAt?: unknown };
    const capturedAt = typeof parsed.capturedAt === 'number' ? parsed.capturedAt : NaN;
    if (!Number.isFinite(capturedAt) || Date.now() - capturedAt > CONTENT_ATTRIBUTION_TTL_MS) {
      window.sessionStorage.removeItem(CONTENT_ATTRIBUTION_STORAGE_KEY);
      return null;
    }
    return { ...normalizeContentAttribution(parsed), capturedAt };
  } catch {
    try { window.sessionStorage.removeItem(CONTENT_ATTRIBUTION_STORAGE_KEY); } catch { /* no-op */ }
    return null;
  }
}

/** Return the active bounded content record, if the browser has one. */
export function getContentAttributionForAnalytics(): ContentAttribution | null {
  if (typeof window === 'undefined') return null;
  return readStoredContentAttribution();
}

/**
 * Capture the current handoff once, remove only `wm_content_*` from the
 * visible URL, and keep inbound UTM/referral parameters intact.
 *
 * Returns only a newly captured record. Callers can use this to fire one
 * landing event without repeating it on every reload.
 */
export function captureContentAttributionFromUrl(): ContentAttribution | null {
  if (typeof window === 'undefined') return null;

  let url: URL;
  try {
    url = new URL(window.location.href);
  } catch {
    return null;
  }

  const attribution = parseContentAttribution(url.search, url.pathname);
  if (!attribution) return null;

  for (const name of Object.values(CONTENT_ATTRIBUTION_PARAMS)) {
    url.searchParams.delete(name);
  }
  try {
    window.history.replaceState(
      {},
      '',
      `${url.pathname}${url.search ? `?${url.searchParams.toString()}` : ''}${url.hash}`,
    );
  } catch {
    // The record is still useful when history is unavailable in an embed.
  }

  const record: ContentAttribution = { ...attribution, capturedAt: Date.now() };
  try {
    window.sessionStorage.setItem(CONTENT_ATTRIBUTION_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Analytics remains best-effort when browser storage is unavailable.
  }
  return record;
}

/** Add the active record to a same-origin handoff and preserve inbound UTMs. */
export function appendStoredContentAttributionToUrl(
  url: string,
  overrides: Pick<ContentAttributionInput, 'destination' | 'placement'>,
): string {
  if (typeof window === 'undefined') return url;
  const attribution = getContentAttributionForAnalytics();
  if (!attribution) return url;
  const withContent = appendContentAttributionToUrl(url, {
    ...attribution,
    ...overrides,
  });
  return appendInboundUtmParams(withContent, window.location.search);
}
