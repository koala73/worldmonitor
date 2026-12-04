import { scheduleAfterFirstPaint } from '@/utils/after-paint';
import { isAnalyticsOptedOut } from '@/utils/analytics-opt-out';
import type { BeforeSendEvent } from '@vercel/analytics';
import {
  STRIPPABLE_AT_BOOT_RE,
  redactSensitiveUrl,
  scrubUrl,
} from '../../shared/sensitive-url-params';

let vercelAnalyticsScheduled = false;
let dashboardFontsScheduled = false;
let analyticsInitPromise: Promise<typeof import('@/services/analytics') | null> | null = null;

export interface DashboardFontContext {
  variant?: string | null;
  lang?: string | null;
  dir?: string | null;
}

export type DashboardFontFamily = 'nunito' | 'tajawal';

// Which web-font families the dashboard actually needs for a given variant/locale.
// The default (full variant, LTR/non-Arabic) needs none — its body font is the
// system/mono stack — so those users download zero web fonts.
export function dashboardFontFamilies(context: DashboardFontContext = {}): DashboardFontFamily[] {
  const variant = (context.variant || 'full').toLowerCase();
  const lang = (context.lang || 'en').split('-')[0]?.toLowerCase() || 'en';
  const dir = (context.dir || '').toLowerCase();
  const families: DashboardFontFamily[] = [];

  if (variant === 'happy') families.push('nunito');             // happy theme body font
  if (dir === 'rtl' || lang === 'ar') families.push('tajawal'); // Arabic body font

  return families;
}

// Self-hosted WOFF2-only @fontsource loaders — Vite bundles these to hashed
// /assets/*.woff2 (dropping legacy .woff fallbacks), served immutable
// (vercel.json) and therefore cached at the CDN/Cloudflare edge. Each family
// pulls only the weights the UI actually uses with unicode-range subsetting.
const DASHBOARD_FONT_LOADERS: Record<DashboardFontFamily, () => Promise<unknown>> = {
  nunito: () => import('./fonts-nunito.css'),
  tajawal: () => import('./fonts-tajawal.css'),
};

function getBuildVariant(): string {
  try {
    return import.meta.env.VITE_VARIANT || 'full';
  } catch {
    return 'full';
  }
}

let dashboardFontsLoaded = false;

function loadDeferredDashboardFonts(): void {
  if (typeof document === 'undefined' || dashboardFontsLoaded) return;

  const root = document.documentElement;
  const families = dashboardFontFamilies({
    variant: root.dataset.variant || getBuildVariant(),
    lang: root.lang || 'en',
    dir: root.dir || '',
  });
  if (families.length === 0) return;

  dashboardFontsLoaded = true;
  void Promise.all(families.map((family) => DASHBOARD_FONT_LOADERS[family]())).catch(() => {
    // Self-hosted fonts are best-effort; the system fallback stack covers failures.
  });
}

export function initDeferredDashboardFonts(): void {
  if (dashboardFontsScheduled) return;
  dashboardFontsScheduled = true;
  scheduleAfterFirstPaint(loadDeferredDashboardFonts, 3000);
}

export function initAnalytics(options?: { waitForAccountRestore?: boolean }): void {
  analyticsInitPromise = import('@/services/analytics')
    .then((m) => {
      m.initAnalytics(options);
      return m;
    })
    .catch(() => null);
}

export function trackContentHandoff(): void {
  void import('@/services/analytics')
    .then((m) => { m.trackContentHandoff(); })
    .catch(() => {
      // Analytics is best-effort; never fail dashboard boot.
    });
}

export function initVercelAnalytics(): void {
  if (vercelAnalyticsScheduled || typeof window === 'undefined') return;
  vercelAnalyticsScheduled = true;
  scheduleAfterFirstPaint(() => {
    // Wait for the same account restore as Umami, so a signed-in account's
    // stored opt-out is in place before the first pageview can leave.
    // Await analyticsInitPromise first so initAnalytics({ waitForAccountRestore: true })
    // has armed the gate before whenAccountRestoreSettled() checks it.
    void (analyticsInitPromise ?? import('@/services/analytics').catch(() => null))
      .then(async (analytics) => {
        if (!analytics) return;
        const { whenAccountRestoreSettled, isAnalyticsHeldForAccountRestore } = analytics;
        await whenAccountRestoreSettled();
        const { inject } = await import('@vercel/analytics');
        inject({
          beforeSend: (event) => {
            if (isAnalyticsOptedOut() || isAnalyticsHeldForAccountRestore()) return null;
            const redacted = redactAnalyticsUrl(event);
            // Sampling is a cost control, not a privacy control: redaction
            // must hold for every event that is kept.
            return Math.random() > 0.1 ? null : redacted;
          },
        });
      })
      .catch(() => {
        // Analytics is best-effort. Ad blockers/offline users should not affect boot.
      });
  }, 3000);
}

/** Vercel's beforeSend exists to redact event.url before ingest. */
export function redactAnalyticsUrl(event: BeforeSendEvent): BeforeSendEvent {
  const raw = event.url;
  if (typeof raw !== 'string') return event;
  const origin = typeof window !== 'undefined' ? window.location.origin : undefined;
  const url = redactSensitiveUrl(raw, origin);
  return url === raw ? event : { ...event, url };
}

/**
 * Strip params nobody reads (STRIPPABLE_AT_BOOT_RE) from the live URL before
 * analytics/RUM init. Params with a deferred reader stay; their consumers
 * delete them after reading, and DebugBear holds its collector until then.
 */
export function stripSensitiveParamsFromUrl(): void {
  if (typeof window === 'undefined') return;
  let url: URL;
  try {
    url = new URL(window.location.href);
  } catch {
    return;
  }
  if (!scrubUrl(url, STRIPPABLE_AT_BOOT_RE)) return;
  const query = url.searchParams.toString();
  try {
    window.history.replaceState({}, '', url.pathname + (query ? `?${query}` : '') + url.hash);
  } catch {
    // History API unavailable (extreme embed cases). Vercel and Umami still
    // redact per event.
  }
}
