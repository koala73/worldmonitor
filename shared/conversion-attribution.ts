/**
 * Conversion & funnel landing-page attribution loaded in deferred analytics
 * and checkout bundles so the initial dashboard `landing-utm` chunk stays small.
 */

import {
  type ContentAttribution,
  type ContentLandingPageFamily,
  getContentAttributionForAnalytics,
  inferLandingPageFamily,
  normalizeContentLandingPageFamily,
  withContentAttribution,
} from './content-attribution';

const UNKNOWN = 'unknown';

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

const CANONICAL_ALIASES = new Map<string, ContentLandingPageFamily>([
  ['agent', 'developer_mcp'],
  ['use-cases', 'use_cases'],
  ['countries', 'country_pages'],
  ['docs', 'documentation'],
]);

/** Map acquisition/content family aliases onto canonical scorecard PAGE_FAMILIES ids. */
export function canonicalizeLandingPageFamily(value: unknown): ContentLandingPageFamily {
  if (typeof value !== 'string') return UNKNOWN;
  const k = value.trim().toLowerCase();
  return CANONICAL_ALIASES.get(k) ?? normalizeContentLandingPageFamily(k);
}

/** Read only the bounded landing family fields from the first-touch `wm-acq` cookie. */
export function readFirstTouchLandingFromCookie(
  now = Date.now(),
): { landing?: unknown; path?: unknown } | null {
  try {
    const rawCookie = (globalThis as { document?: { cookie?: string } }).document?.cookie;
    if (typeof rawCookie !== 'string' || !rawCookie) return null;
    const match = rawCookie.split(';').map((p) => p.trim()).find((p) => p.startsWith('wm-acq='));
    if (!match) return null;
    const parsed = JSON.parse(decodeURIComponent(match.slice(7))) as {
      landing?: unknown;
      path?: unknown;
      capturedAt?: unknown;
    };
    const capturedAt = typeof parsed?.capturedAt === 'number' ? parsed.capturedAt : NaN;
    if (!Number.isFinite(capturedAt) || now - capturedAt > 7_776_000_000 || capturedAt > now + 60_000) {
      return null;
    }
    return { landing: parsed.landing, path: parsed.path };
  } catch {
    return null;
  }
}

/** Resolve the bounded landingPageFamily for conversion/funnel Umami events. */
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
    if (input.contentAttribution.source.startsWith('worldmonitor-')) {
      const fromSource = canonicalizeLandingPageFamily(input.contentAttribution.source.slice(13));
      if (fromSource !== UNKNOWN) return fromSource;
    }
  }

  if (typeof input.pathname === 'string' && input.pathname.trim() !== '') {
    const fromCurrentPath = canonicalizeLandingPageFamily(inferLandingPageFamily(input.pathname));
    if (fromCurrentPath !== UNKNOWN) return fromCurrentPath;
  }
  return undefined;
}

/** Resolve the active browser session's canonical landingPageFamily, if known. */
export function getLandingPageFamilyForAnalytics(
  attribution: ContentAttribution | null = getContentAttributionForAnalytics(),
): ContentLandingPageFamily | undefined {
  const pathname = (globalThis as { window?: { location?: { pathname?: unknown } } }).window?.location?.pathname;
  return resolveLandingPageFamilyForEvent({
    acquisition: readFirstTouchLandingFromCookie(),
    contentAttribution: attribution,
    pathname,
  });
}

/** Attach resolved `landingPageFamily` onto conversion/funnel Umami events. */
export function withFunnelLandingPageFamily(
  eventName: string,
  data: Record<string, unknown> | undefined,
  attribution: ContentAttribution | null = getContentAttributionForAnalytics(),
): Record<string, unknown> | undefined {
  const base = withContentAttribution(data, attribution);
  if (!CONVERSION_LANDING_FAMILY_EVENTS.has(eventName)) return base;
  const replayed = data?.replayed === true ? canonicalizeLandingPageFamily(data.landingPageFamily) : UNKNOWN;
  const family = replayed !== UNKNOWN ? replayed : getLandingPageFamilyForAnalytics(attribution);
  if (!family || family === UNKNOWN) return base;
  return {
    ...base,
    landingPageFamily: family,
  };
}
