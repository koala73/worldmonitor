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

/** Map acquisition/content family aliases onto canonical scorecard PAGE_FAMILIES ids. */
export function canonicalizeLandingPageFamily(value: unknown): ContentLandingPageFamily {
  if (typeof value !== 'string') return UNKNOWN;
  const k = value.trim().toLowerCase();
  switch (k) {
    case 'agent':
      return 'developer_mcp';
    case 'use-cases':
      return 'use_cases';
    case 'countries':
      return 'country_pages';
    case 'docs':
      return 'documentation';
    default:
      return normalizeContentLandingPageFamily(k);
  }
}

/** Read only the bounded landing family fields from the first-touch `wm-acq` cookie. */
export function readFirstTouchLandingFromCookie(
  now = Date.now(),
): { landing?: unknown; path?: unknown } | null {
  try {
    const rawCookie = (globalThis as { document?: { cookie?: string } }).document?.cookie;
    if (typeof rawCookie !== 'string' || !rawCookie) return null;
    for (const part of rawCookie.split(';')) {
      const trimmed = part.trim();
      if (!trimmed.startsWith('wm-acq=')) continue;
      const parsed = JSON.parse(decodeURIComponent(trimmed.slice(7))) as {
        landing?: unknown;
        path?: unknown;
        capturedAt?: unknown;
      };
      const t = parsed?.capturedAt;
      if (typeof t !== 'number' || !Number.isFinite(t) || now - t > 7_776_000_000 || t > now + 60_000) {
        return null;
      }
      return { landing: parsed.landing, path: parsed.path };
    }
    return null;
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
  const pathFamily = (value: unknown) =>
    typeof value === 'string' && value.trim() ? inferLandingPageFamily(value) : undefined;
  const src = input.contentAttribution?.source;
  for (const candidate of [
    pathFamily(input.acquisition?.path),
    input.acquisition?.landing,
    input.contentAttribution?.landingPageFamily,
    src?.startsWith('worldmonitor-') ? src.slice(13) : undefined,
    pathFamily(input.pathname),
  ]) {
    const family = canonicalizeLandingPageFamily(candidate);
    if (family !== UNKNOWN) return family;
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
  return family && family !== UNKNOWN ? { ...base, landingPageFamily: family } : base;
}
