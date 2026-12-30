import { Component, useState, useEffect, useRef, createContext, useContext, lazy, Suspense, type ReactElement, type ReactNode } from 'react';
import type { ClerkUserResource as UserResource } from './services/clerk';
import * as Sentry from '@sentry/react';
import {
  Globe, ShieldAlert, Terminal, Database,
  Send, Mail, MessageSquare, ChevronDown,
  ArrowRight, Lock, Server, Cpu, Layers,
  Bell, Brain, Key, Plug, PanelTop, ExternalLink,
  BarChart3, Clock, TrendingUp,
  Boxes, Filter, SlidersHorizontal, Telescope,
  LineChart, Search, Building2,
  Landmark, Fuel, Compass, Bot, Users
} from 'lucide-react';
import { t } from './i18n';
import {
  ensureClerk,
  startCheckout,
  showCheckoutErrorToast,
  trackProAuthUnavailable,
  tryResumeCheckoutFromUrl,
} from './services/checkout';
import { withVisitContext } from './services/checkout-intent-url';
import { signupIntentProps } from '../../shared/clerk-signup-intent';
import { scheduleClerkLoad, setAuthReturnUrls, SITE_DATA_BLOCKED_MESSAGE, SiteDataBlockedError, subscribeClerkLoaded } from './services/clerk';
import { startClerkUserStateSync, type ClerkUserState } from './services/clerk-user-state';
import { ensureProUserRecord } from './services/ensure-user';
import { hasLiveClientSession } from './services/clerk-session';
import { createTimeoutSignal, isTimeoutOrAbortError } from './services/timeout-signal';
import { PricingSection } from './components/PricingSection';
import copyStats from './generated/copy-stats.json';
import depthProofStats from './generated/depth-stats.json';
import { WhatsNew } from './components/WhatsNew';
import { Logo } from './components/Logo';
import { WiredBadge } from './components/WiredBadge';
import { Footer } from './components/Footer';
import {
  DASHBOARD_SCREENSHOT_JPG,
  DASHBOARD_SCREENSHOT_AVIF_SRCSET,
  DASHBOARD_SCREENSHOT_WEBP_SRCSET,
} from './assets/dashboard-screenshot';
import { ensureTurnstileScript } from './turnstile';
import { VoiceCards } from './components/Voices';
// The ?review= page replaces the whole view; if its chunk fails, offer the plan grid.
const CheckoutReview = lazy(() => import('./components/CheckoutReview').catch(() => ({
  default: () => <main className="p-12 text-center">
    <a className="text-wm-green underline" href={withVisitContext('/pro#pricing', window.location.search)}>{t('pricing.review.compare')}</a>
  </main>,
})));
// Below the fold: loaded on demand so the published-pulse JSON, the live
// feed client and the plan table stay out of the initial /pro chunk.
const LiveBriefCard = lazy(() => import('./components/LiveBriefCard').then((m) => ({ default: m.LiveBriefCard })));
// A failed lazy import (stale deploy hash, flaky network) must not unmount the
// whole page with its pricing cards and checkout; the section just goes missing.
class LazySectionBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  declare props: { children: ReactNode };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? null : this.props.children; }
}
const PlanComparisonTable = lazy(() => import('./components/PlanComparisonTable').then((m) => ({ default: m.PlanComparisonTable })));
import {
  DASHBOARD_EMBED_PREVIEW_URL,
  DASHBOARD_PATH,
  DASHBOARD_URL,
} from './routes';
import { appendStoredContentAttributionToUrl } from '../../shared/content-attribution';
import { isInternalSourceTag } from '../../shared/referral-namespaces';
import { readMcpAttributionFromSearch } from '../../shared/mcp-attribution';
import { LegalFooterNav } from './components/LegalFooterNav';
import { PressNav } from './components/PressNav';
import { ABOUT_DOCS_PATH, SILICON_CANALS_2M_URL } from '../../shared/press';
import { parseMissionPreviewAttributionFromSearch } from '../../shared/checkout-attribution';
import { parseDesktopCheckoutHandoff } from '../../shared/desktop-checkout-handoff';
import {
  fetchWithProFailover,
  resolveProApiBase,
  resolveProEndpointFallbackUrl,
} from '../../shared/checkout-api-origin';
import {
  AUTH_BLOCKED_HINT,
  classifyAuthUnavailableThrown,
  isChineseInAppBrowserUserAgent,
} from '../../shared/checkout-unavailable-telemetry';

const TURNSTILE_SITE_KEY = '0x4AAAAAACnaYgHIyxclu8Tj';

declare global {
  interface Window {
    turnstile?: {
      render: (container: string | HTMLElement, opts: Record<string, unknown>) => string;
      getResponse: (widgetOrId?: string | HTMLElement) => string | undefined;
      reset: (widgetOrId?: string | HTMLElement) => void;
    };
  }
}

export function renderTurnstileWidgets(): number {
  if (!window.turnstile) return 0;
  let count = 0;
  document.querySelectorAll<HTMLElement>('.cf-turnstile:not([data-rendered])').forEach(el => {
    const widgetId = window.turnstile!.render(el, {
      sitekey: TURNSTILE_SITE_KEY,
      size: 'flexible',
      callback: (token: string) => { el.dataset.token = token; },
      'expired-callback': () => { delete el.dataset.token; },
      'error-callback': () => { delete el.dataset.token; },
    });
    el.dataset.rendered = 'true';
    el.dataset.widgetId = String(widgetId);
    count++;
  });
  return count;
}

/**
 * The single entry point for this page's inbound referral code. Every
 * consumer goes through it — the dashboard CTAs via appendRefToUrl and
 * beginCheckout, which hands the value to startCheckout and from there to
 * Dodo as `affonso_referral`.
 *
 * Internal source tags are rejected here rather than at each consumer: an
 * internal tag is not an affiliate code on this surface either, and this page
 * reaches checkout without ever passing through the dashboard's
 * referral-capture guard (#6493).
 */
function getRefCode(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const params = new URLSearchParams(window.location.search);
  const code = params.get('ref') || undefined;
  if (!code || isInternalSourceTag(code)) return undefined;
  return code;
}

function getMcpAttributionSource(): string | undefined {
  // Uses the shared allowlist rather than an inline literal so the /pro page,
  // the checkout edge function, and the Convex webhook reader can never disagree
  // about what the campaign marker is (#6716).
  if (typeof window === 'undefined') return undefined;
  return readMcpAttributionFromSearch(window.location.search);
}

/**
 * Carry the current visit's referral code into a dashboard-target URL.
 * Ensures `/pro?ref=X` → hero "try the dashboard" click propagates the
 * code to the dashboard, where captureReferralFromUrl() in App.ts
 * persists it to localStorage for a later in-dashboard upgrade. Writes
 * with the `wm_referral=` name because the dashboard uses that going
 * forward; the /pro page itself still accepts `ref=` for inbound
 * compatibility with existing share links.
 *
 * Validates against the same charset as the dashboard's `isValidCode`
 * (alphanumeric + `-` + `_`, ≤64 chars) so a hostile `/pro?ref=` value
 * doesn't briefly appear in the dashboard URL on arrival before the
 * dashboard-side validator strips it. Invalid codes return the URL
 * unchanged so the link still works without attribution.
 */
const REFERRAL_CODE_REGEX = /^[a-zA-Z0-9_-]+$/;
function isValidRefCode(code: string): boolean {
  return code.length > 0 && code.length <= 64 && REFERRAL_CODE_REGEX.test(code);
}

function appendRefToUrl(url: string, refCode: string | undefined): string {
  let nextUrl = appendStoredContentAttributionToUrl(url, {
    destination: 'dashboard',
    placement: 'pro-dashboard-cta',
  });
  if (!refCode || !isValidRefCode(refCode)) return nextUrl;
  try {
    const parsed = new URL(nextUrl, window.location.href);
    parsed.searchParams.set('wm_referral', refCode);
    nextUrl = parsed.toString();
  } catch {
    const sep = nextUrl.includes('?') ? '&' : '?';
    nextUrl = `${nextUrl}${sep}wm_referral=${encodeURIComponent(refCode)}`;
  }
  return nextUrl;
}

function openSignIn(): void {
  let clerkLoaded = false;
  ensureClerk().then((c) => {
    clerkLoaded = true;
    // Nav sign-in: no checkout to resume, so drop any earlier checkout's URLs.
    setAuthReturnUrls(null);
    c.openSignIn(signupIntentProps('other'));
  }).catch((err) => {
    if (err instanceof SiteDataBlockedError) {
      trackProAuthUnavailable('pro-nav', 'site_data_blocked', 'open-sign-in');
      showCheckoutErrorToast(SITE_DATA_BLOCKED_MESSAGE);
      return;
    }
    console.error('[auth] Failed to open sign in:', err);
    const reason = clerkLoaded ? 'auth_open_failed' : classifyAuthUnavailableThrown(err);
    trackProAuthUnavailable('pro-nav', reason, 'open-sign-in');
    if (clerkLoaded || !isChineseInAppBrowserUserAgent()) {
      const errorName = err instanceof Error && err.name ? err.name : 'Error';
      Sentry.captureException(err, {
        tags: { surface: 'pro-marketing', action: 'open-sign-in', kind: 'auth_surface_failed' },
        fingerprint: ['pro-auth-failed', 'pro-marketing', 'open-sign-in', errorName],
      });
    }
    showCheckoutErrorToast(
      clerkLoaded
        ? 'Sign-in could not open. Please try again.'
        : `Sign-in could not load. ${AUTH_BLOCKED_HINT}`,
    );
  });
}

/**
 * Lightweight /pro auth state. The live __session JWT gives us an immediate
 * signed-in signal without loading Clerk; the real Clerk user is filled in only
 * after the SDK is loaded from an auth action or an idle signed-in load.
 *
 * Used by the Navbar to swap the SIGN IN button for Clerk's UserButton avatar
 * once the visitor is authenticated, and by the Hero to hide its redundant
 * SIGN IN CTA. Single source of truth for "is the /pro visitor signed in".
 */
function useClerkUser(): ClerkUserState {
  const [state, setState] = useState<ClerkUserState>(() => ({
    user: null,
    isLoaded: true,
    signedIn: hasLiveClientSession(),
  }));

  useEffect(() => {
    return startClerkUserStateSync(setState, {
      hasLiveClientSession,
      subscribeClerkLoaded,
      scheduleClerkLoad,
      onLoadError(err) {
        console.error('[auth] Failed to load Clerk for nav auth state:', err);
        if (!(err instanceof SiteDataBlockedError)) {
          const errorName = err instanceof Error && err.name ? err.name : 'Error';
          Sentry.captureException(err, {
            tags: { surface: 'pro-marketing', action: 'load-clerk-for-nav' },
            fingerprint: ['pro-auth-failed', 'pro-marketing', 'load-clerk-for-nav', errorName],
          });
        }
        setState({ user: null, isLoaded: true, signedIn: false });
      },
    });
  }, []);

  return state;
}

/**
 * Entitlement state shared across /pro — `isPro: true` when the signed-in
 * visitor has an active Pro entitlement, either via Clerk pro role OR a
 * Convex Dodo subscription (tier >= 1). The provider below performs
 * exactly one /api/me/entitlement fetch per page load and makes the
 * result available via useProEntitlement(); Navbar and Hero (and any
 * future caller) share a single source of truth, so the nav and hero
 * can't disagree on transient failures.
 *
 * Defaults to `{ isPro: false, isChecked: false }` for consumers that
 * render without a provider (e.g. tests) — matches the closed-by-default
 * stance for unpaid visitors.
 */
type ProEntitlementState = { isPro: boolean; isChecked: boolean };
const ProEntitlementContext = createContext<ProEntitlementState>({ isPro: false, isChecked: false });

function ProEntitlementProvider({ children }: { children: ReactNode }): ReactElement {
  const { user, signedIn } = useClerkUser();
  const userId = user?.id ?? null;
  const [state, setState] = useState<ProEntitlementState>({ isPro: false, isChecked: false });

  useEffect(() => {
    // Mirror src/services/auth-state.ts: opaque Clerk user ID only (no PII) so
    // /pro Sentry issues report accurate impacted-user counts instead of 0.
    if (typeof Sentry.setUser === 'function') {
      Sentry.setUser(userId ? { id: userId } : null);
    }
  }, [userId]);

  useEffect(() => {
    if (!signedIn) {
      setState({ isPro: false, isChecked: true });
      return;
    }
    if (!userId) {
      setState({ isPro: false, isChecked: false });
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const clerk = await ensureClerk();
        // Best-effort sync of the canonical Convex `users` row for /pro-only
        // sign-ups (runs at most once per userId per page load, never blocks
        // entitlement resolution or checkout).
        void ensureProUserRecord({
          userId,
          getConvexToken: () => clerk.session?.getToken({ template: 'convex' }).catch(() => null) ?? Promise.resolve(null),
        });
        // Clerk can expose `user` before its session-token endpoint is
        // ready; a first null return is a known transient, not a final
        // "no token." Retry once after a 2s gap — same pattern as
        // services/checkout.ts:getAuthToken. Without the retry, a real
        // Pro user hitting /pro on a cold Clerk load gets a permanent
        // isPro=false for the whole session.
        let token = await clerk.session?.getToken().catch(() => null);
        if (!token) {
          await new Promise((r) => setTimeout(r, 2000));
          token = await clerk.session?.getToken().catch(() => null);
        }
        if (!token) {
          if (!cancelled) setState({ isPro: false, isChecked: true });
          return;
        }
        const apiBase = resolveProApiBase();
        const fallbackUrl = resolveProEndpointFallbackUrl(apiBase, '/me/entitlement');
        const fetchEntitlement = (url: string): Promise<Response> => fetch(url, {
          headers: { Authorization: `Bearer ${token}` },
          signal: createTimeoutSignal(8_000),
        });
        const resp = await fetchWithProFailover(
          `${apiBase}/me/entitlement`,
          fallbackUrl,
          fetchEntitlement,
        );
        if (!resp.ok) {
          if (!cancelled) setState({ isPro: false, isChecked: true });
          return;
        }
        const data = await resp.json() as { isPro?: boolean };
        if (!cancelled) setState({ isPro: data.isPro === true, isChecked: true });
      } catch (err) {
        console.error('[auth] Failed to check pro entitlement:', err);
        // WORLDMONITOR-10F: 8s createTimeoutSignal / page teardown aborts are
        // expected (Safari: AbortError "Fetch is aborted"). Do not page Sentry.
        // Deliberately omit `tags.kind` on this passive background pageview fetch
        // so `marketingBeforeSend` still drops ordinary offline/adblock network
        // TypeErrors while keeping genuine non-network failures isolated by fingerprint.
        if (!isTimeoutOrAbortError(err)) {
          Sentry.captureException(err, {
            tags: { surface: 'pro-marketing', action: 'check-entitlement' },
            fingerprint: ['pro-entitlement-failed', 'pro-marketing', err instanceof Error && err.name ? err.name : 'Error'],
          });
        }
        if (!cancelled) setState({ isPro: false, isChecked: true });
      }
    })();
    return () => { cancelled = true; };
  }, [signedIn, userId]);

  return <ProEntitlementContext.Provider value={state}>{children}</ProEntitlementContext.Provider>;
}

function useProEntitlement(): ProEntitlementState {
  return useContext(ProEntitlementContext);
}

/**
 * Mounts Clerk's native UserButton (avatar + dropdown with profile + sign
 * out) into a DOM node. Using Clerk's built-in widget avoids reimplementing
 * a signed-in UI from scratch and inherits theming from the existing
 * clerk.load() appearance options in services/checkout.ts.
 */
function ClerkUserButton({ user }: { user: UserResource | null }): ReactElement {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!user) return;
    if (!ref.current) return;
    const el = ref.current;
    let unmounted = false;

    ensureClerk()
      .then((clerk) => {
        if (unmounted || !el) return;
        clerk.mountUserButton(el);
      })
      .catch((err) => {
        console.error('[auth] Failed to mount user button:', err);
        Sentry.captureException(err, { tags: { surface: 'pro-marketing', action: 'mount-user-button' } });
      });

    return () => {
      unmounted = true;
      ensureClerk().then((clerk) => {
        if (el) clerk.unmountUserButton(el);
      }).catch(() => { /* mount path already failed */ });
    };
  }, [user]);

  return (
    <div ref={ref} translate="no" className="flex h-8 w-8 items-center justify-center">
      {!user && (
        <span
          className="block h-8 w-8 rounded-full border border-wm-border bg-wm-card shadow-[inset_0_0_0_1px_rgba(255,255,255,0.04)]"
          aria-hidden="true"
        />
      )}
    </div>
  );
}

const SlackIcon = () => (
  <svg viewBox="0 0 24 24" className="w-[18px] h-[18px]" fill="currentColor" aria-hidden="true">
    <path d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"/>
  </svg>
);

/* ─── 0. Navbar ─── */
const Navbar = () => {
  const { user, isLoaded, signedIn } = useClerkUser();
  const { isPro, isChecked } = useProEntitlement();
  // Show "Go to Dashboard" instead of "Upgrade to Pro" once we confirm
  // the visitor is already a paying customer. Until the entitlement
  // check completes we keep the upgrade CTA in place — a signed-in
  // free user would see a one-frame flash otherwise, which is less
  // annoying than showing "Go to Dashboard" for half a second to a
  // visitor who hasn't paid.
  const showGoToDashboard = isLoaded && signedIn && !!user && isChecked && isPro;
  return (
    <nav data-wm-nav="primary" className="fixed top-0 left-0 right-0 z-50 glass-panel border-b-0 border-x-0 rounded-none" aria-label="Main navigation">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
        <Logo compactOnNarrow />
        <div className="hidden md:flex items-center gap-6 text-sm text-wm-muted">
          <a href="#pricing" data-umami-event="pro-cta" data-umami-event-target="pro-nav-free" className="hover:text-wm-text transition-colors">{t('nav.free')}</a>
          <a href="#pro" data-umami-event="pro-cta" data-umami-event-target="pro-nav-pro" className="hover:text-wm-text transition-colors">{t('nav.pro')}</a>
          <a href="#api" data-umami-event="pro-cta" data-umami-event-target="pro-nav-api" className="hover:text-wm-text transition-colors">{t('nav.api')}</a>
          <a href="#enterprise" data-umami-event="pro-cta" data-umami-event-target="pro-nav-enterprise" className="hover:text-wm-text transition-colors">{t('nav.enterprise')}</a>
        </div>
        <div className="flex items-center gap-3 sm:gap-4 shrink-0">
          {isLoaded && (signedIn
            ? <ClerkUserButton user={user} />
            : (
              <button
                type="button"
                onClick={openSignIn}
                className="text-xs sm:text-sm font-medium text-wm-muted hover:text-wm-text transition-colors px-2 py-2 whitespace-nowrap cursor-pointer"
              >
                {t('nav.signIn')}
              </button>
            ))}
          {showGoToDashboard ? (
            <a
              href={appendRefToUrl(DASHBOARD_URL, getRefCode())}
              data-umami-event="pro-cta"
              data-umami-event-target="pro-nav-dashboard"
              className="bg-wm-green text-wm-bg px-3.5 sm:px-4 py-2 rounded-md text-xs sm:text-sm font-medium hover:bg-green-300 transition-colors whitespace-nowrap inline-flex items-center gap-1.5"
            >
              {t('nav.goToDashboard')} <ArrowRight className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden="true" />
            </a>
          ) : (
            <a href="#pricing" data-umami-event="pro-cta" data-umami-event-target="pro-nav-upgrade" className="bg-wm-green text-wm-bg px-3.5 sm:px-4 py-2 rounded-md text-xs sm:text-sm font-medium hover:bg-green-300 transition-colors whitespace-nowrap">
              {t('nav.upgradeToPro')}
            </a>
          )}
        </div>
      </div>
    </nav>
  );
};

/* ─── 1. Hero — Less noise, more signal ─── */
const ProHeroPreview = () => (
  <div className="mt-10 sm:mt-12 max-w-4xl mx-auto rounded-xl border border-wm-border bg-wm-card overflow-hidden text-left">
    <div className="h-10 px-4 border-b border-wm-border bg-wm-bg flex items-center justify-between gap-3 font-mono text-xs text-wm-muted">
      <span className="inline-flex items-center gap-2 min-w-0">
        <span className="w-2 h-2 rounded-full bg-wm-green shrink-0" aria-hidden="true" />
        <span className="truncate text-wm-text">World Monitor · {t('nav.pro')}</span>
      </span>
      <span className="hidden sm:block shrink-0 tabular-nums">
        {depthProofStats.providers.toLocaleString('en-US')} {t('welcome.depth.s3l')} · {depthProofStats.mcpTools} {t('welcome.depth.s12l')}
      </span>
    </div>
    <div className="grid md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-wm-border">
      <div className="p-5 sm:p-6 min-w-0">
        <div className="flex items-center justify-between gap-2 font-mono text-xs text-wm-muted mb-3">
          <span className="truncate">{t('pillars.askIt')}</span>
          <span className="shrink-0">{t('proShowcase.oneKey')}</span>
        </div>
        <div className="rounded-lg bg-wm-raised border border-wm-border px-3.5 py-2.5 text-sm text-wm-text leading-snug">
          {t('welcome.agents.termQuery')}
        </div>
        <div className="mt-4 space-y-2.5 text-xs font-mono">
          <div className="flex items-center justify-between gap-3">
            <span className="inline-flex items-center gap-2 text-wm-text min-w-0 truncate">
              <span className="w-1.5 h-1.5 rounded-full bg-[#febc2e] shrink-0" aria-hidden="true" />
              <span className="truncate tabular-nums">{depthProofStats.chokepoints} · {t('welcome.live.cardChokepoints')}</span>
            </span>
            <span className="text-wm-muted shrink-0">AISStream · UCDP</span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="inline-flex items-center gap-2 text-wm-text min-w-0 truncate">
              <span className="w-1.5 h-1.5 rounded-full bg-wm-green shrink-0" aria-hidden="true" />
              <span className="truncate">{t('welcome.live.cardMarkets')}</span>
            </span>
            <span className="text-wm-muted shrink-0">Finnhub · FRED</span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="inline-flex items-center gap-2 text-wm-text min-w-0 truncate">
              <span className="w-1.5 h-1.5 rounded-full bg-wm-muted shrink-0" aria-hidden="true" />
              <span className="truncate tabular-nums">{depthProofStats.hotspots} · {t('welcome.depth.s10l')}</span>
            </span>
            <span className="text-wm-muted shrink-0">GDELT · OpenSky</span>
          </div>
        </div>
      </div>
      <div className="divide-y divide-wm-border min-w-0">
        <div className="p-5 sm:p-6">
          <div className="flex items-center justify-between gap-2 font-mono text-xs text-wm-muted mb-2.5">
            <span className="truncate">{t('pillars.subscribeIt')}</span>
            <span className="shrink-0">AES-256</span>
          </div>
          <div className="text-sm text-wm-text leading-snug">
            {t('deliveryDesk.channels')}
          </div>
        </div>
        <div className="p-5 sm:p-6">
          <div className="flex items-center justify-between gap-2 font-mono text-xs text-wm-muted mb-2.5">
            <span className="truncate">{t('pillars.buildOnIt')}</span>
            <span className="shrink-0 tabular-nums">{depthProofStats.mcpTools} {t('welcome.depth.s12l')}</span>
          </div>
          <div className="font-mono text-xs space-y-1.5 text-wm-muted">
            <div className="truncate"><span className="text-wm-green" aria-hidden="true">●</span> get_chokepoint_status</div>
            <div className="truncate"><span className="text-wm-green" aria-hidden="true">●</span> get_country_risk</div>
          </div>
        </div>
      </div>
    </div>
  </div>
);

const Hero = ({ srLead }: { srLead?: string }) => {
  const { user, isLoaded, signedIn } = useClerkUser();
  const { isPro, isChecked } = useProEntitlement();
  // Sign-in lives in the nav. Repeating it here made two sign-in controls
  // on the first screen, beside the plan CTA it competed with.
  // Swap "Choose Plan" for "Go to Dashboard" once we confirm the visitor
  // is already Pro — same reasoning as the nav swap, and also removes
  // the #pricing anchor jump which is actively misleading for a paying
  // customer.
  const showGoToDashboard = isLoaded && signedIn && !!user && isChecked && isPro;
  return (
    <section data-wm-hero="pro" className="pt-28 sm:pt-32 pb-16 px-4 sm:px-6 relative">
      <div className="max-w-5xl mx-auto text-center">
        <div className="mb-4">
          <WiredBadge />
        </div>

        <h1 className="text-5xl sm:text-6xl md:text-7xl font-display font-medium tracking-tight leading-[1.04]">
          {srLead && <span className="sr-only">{srLead} </span>}
          <span className="text-wm-muted">{t('hero.noiseWord')}</span>{' '}
          <span className="mx-2 sm:mx-3 text-wm-muted/40" aria-hidden="true">→</span>{' '}
          <span className="text-wm-text">{t('hero.signalWord')}</span>
        </h1>

        <p data-wm-hero-sub="" className="mx-auto mt-5 max-w-xl text-base sm:text-lg text-wm-muted leading-relaxed">
          {t('hero.valueProps')}
        </p>

        <div className="mt-8 mx-auto flex max-w-[22rem] sm:max-w-none flex-col sm:flex-row items-stretch sm:items-center justify-center gap-3">
          {showGoToDashboard ? (
            <a href={appendRefToUrl(DASHBOARD_URL, getRefCode())} data-umami-event="pro-cta" data-umami-event-target="pro-hero-dashboard" className="inline-flex min-h-12 items-center justify-center gap-2 rounded-md bg-wm-green px-6 py-3 text-sm font-medium text-wm-bg hover:bg-green-300 transition-colors">
              {t('hero.goToDashboard')} <ArrowRight className="w-4 h-4" strokeWidth={1.5} aria-hidden="true" />
            </a>
          ) : (
            <a href="#pricing" data-umami-event="pro-cta" data-umami-event-target="pro-hero-choose-plan" className="inline-flex min-h-12 items-center justify-center gap-2 rounded-md bg-wm-green px-6 py-3 text-sm font-medium text-wm-bg hover:bg-green-300 transition-colors">
              {t('hero.choosePlan')} <ArrowRight className="w-4 h-4" strokeWidth={1.5} aria-hidden="true" />
            </a>
          )}
          <a href={appendRefToUrl(DASHBOARD_URL, getRefCode())} data-umami-event="pro-cta" data-umami-event-target="pro-hero-try-free" className="inline-flex min-h-12 items-center justify-center gap-2 rounded-md border border-wm-border bg-wm-raised px-5 py-3 text-sm font-medium text-wm-text hover:border-white/25 transition-colors">
            {t('hero.tryFreeDashboard')} <ArrowRight className="w-4 h-4" strokeWidth={1.5} aria-hidden="true" />
          </a>
        </div>

        <div className="mt-4 font-mono text-xs text-wm-muted tabular-nums">
          {t('welcome.hero.ctaPro', { price: `$${copyStats.proMonthlyPrice}` })} · {depthProofStats.providers.toLocaleString('en-US')} {t('welcome.depth.s3l')} · {depthProofStats.mcpTools} {t('welcome.depth.s12l')}
        </div>

        <ProHeroPreview />
      </div>
    </section>
  );
};

/* ─── 2. Social proof (current — WIRED badge already in hero) ─── */
const SocialProof = () => (
  <section className="border-y border-wm-border py-20 px-6">
    <div className="max-w-5xl mx-auto">
      <div className="grid grid-cols-2 md:grid-cols-4 overflow-hidden rounded-xl border border-wm-border bg-wm-card mb-16">
        {[
          { value: "2M+", label: t('socialProof.uniqueVisitors'), href: SILICON_CANALS_2M_URL, external: true },
          { value: "421K", label: t('socialProof.peakDailyUsers') },
          { value: "190+", label: t('socialProof.countriesReached') },
          { value: depthProofStats.providers.toLocaleString('en-US'), label: t('welcome.depth.s3l'), href: '/sources/' },
        ].map((stat, i) => {
          const cellClass = `px-6 py-5 text-center ${i % 2 === 1 ? 'border-l border-wm-border' : ''} ${i > 1 ? 'border-t border-wm-border md:border-t-0' : ''} ${i > 0 ? 'md:border-l md:border-wm-border' : ''}`;
          const inner = (
            <>
              <p className="text-3xl md:text-4xl font-display font-medium tabular-nums text-wm-text">{stat.value}</p>
              <p className="text-xs font-mono text-wm-muted mt-1.5">{stat.label}</p>
            </>
          );
          return stat.href ? (
            <a
              key={i}
              href={stat.href}
              target={stat.external ? '_blank' : undefined}
              rel={stat.external ? 'noopener noreferrer' : undefined}
              className={`${cellClass} block hover:bg-white/[0.03] transition-colors`}
            >
              {inner}
            </a>
          ) : (
            <div key={i} className={cellClass}>{inner}</div>
          );
        })}
      </div>
      <h2 className="text-2xl md:text-3xl font-display font-medium tracking-tight mb-8 text-center">{t('welcome.voices.title')}</h2>
      <VoiceCards />
      <PressNav className="mt-6" />
    </div>
  </section>
);

/* ─── 4. Why Upgrade (new — from draft) ─── */
const WhyUpgrade = () => {
  const items = [
    { icon: <Filter className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('whyUpgrade.noiseTitle'), desc: t('whyUpgrade.noiseDesc') },
    { icon: <TrendingUp className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('whyUpgrade.fasterTitle'), desc: t('whyUpgrade.fasterDesc') },
    { icon: <SlidersHorizontal className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('whyUpgrade.controlTitle'), desc: t('whyUpgrade.controlDesc') },
    { icon: <Telescope className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('whyUpgrade.deeperTitle'), desc: t('whyUpgrade.deeperDesc') },
  ];

  return (
    <section className="py-24 px-6 border-t border-wm-border">
      <div className="max-w-5xl mx-auto">
        <h2 className="text-3xl md:text-5xl font-display font-medium tracking-tight mb-14 text-center">{t('whyUpgrade.title')}</h2>
        <div className="grid md:grid-cols-2 gap-6">
          {items.map((item, i) => (
            <div key={i} className="flex gap-4 rounded-xl border border-wm-border bg-wm-card p-6">
              <div className="w-9 h-9 rounded-lg bg-wm-raised border border-wm-border text-wm-muted flex items-center justify-center shrink-0">
                {item.icon}
              </div>
              <div className="min-w-0">
                <h3 className="font-medium text-base text-wm-text mb-1.5">{item.title}</h3>
                <p className="text-sm text-wm-muted leading-relaxed">{item.desc}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
};

/* ─── Three Flagship Pillars (new) ─── */
const Pillars = () => {
  const items = [
    { num: '01', icon: <Brain className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('pillars.askIt'), desc: t('pillars.askItDesc') },
    { num: '02', icon: <Bell className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('pillars.subscribeIt'), desc: t('pillars.subscribeItDesc') },
    { num: '03', icon: <Plug className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('pillars.buildOnIt'), desc: t('pillars.buildOnItDesc') },
  ];

  return (
    <section className="py-20 px-6 border-t border-wm-border">
      <div className="max-w-5xl mx-auto">
        <div className="grid md:grid-cols-3 gap-6">
          {items.map((item, i) => (
            <div key={i} className="bg-wm-card border border-wm-border rounded-xl p-6 hover:border-white/20 transition-colors">
              <div className="flex items-center justify-between text-wm-muted mb-5">
                {item.icon}
                <span className="font-mono text-xs tabular-nums">{item.num}</span>
              </div>
              <h2 className="font-display text-xl font-medium text-wm-text mb-2">{item.title}</h2>
              <p className="text-sm text-wm-muted leading-relaxed">{item.desc}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
};

/* ─── Delivery Desk (new) ─── */
const DeliveryDesk = () => (
  <section className="py-24 px-6 border-t border-wm-border">
    <div className="max-w-3xl mx-auto text-center">
      <div className="font-mono text-xs text-wm-muted mb-3">
        {t('deliveryDesk.eyebrow')}
      </div>
      <h2 className="text-3xl md:text-5xl font-display font-medium tracking-tight mb-6">{t('deliveryDesk.title')}</h2>
      <p className="text-base sm:text-lg text-wm-muted leading-relaxed mb-6">
        {t('deliveryDesk.body')}
      </p>
      <p className="text-lg md:text-xl font-display font-medium text-wm-text mb-6">
        {t('deliveryDesk.closer')}
      </p>
      <p className="font-mono text-xs text-wm-muted">
        {t('deliveryDesk.channels')}
      </p>
    </div>
  </section>
);

/* ─── 5. Live Dashboard Embed (current) ─── */
// max-w-6xl (1152px) container inside px-6 section padding.
const LIVE_PREVIEW_IMAGE_SIZES = '(min-width: 1200px) 1152px, calc(100vw - 3rem)';

const LivePreview = () => (
  <section className="px-6 py-20 border-t border-wm-border">
    <div className="max-w-6xl mx-auto">
      <div className="relative rounded-xl overflow-hidden border border-wm-border bg-wm-card">
        <div className="bg-wm-bg px-4 h-10 border-b border-wm-border flex items-center justify-between gap-3">
          <span className="inline-flex items-center gap-2 min-w-0 font-mono text-xs text-wm-muted">
            <span className="w-2 h-2 rounded-full bg-wm-green shrink-0" aria-hidden="true" />
            <span className="truncate">{t('livePreview.windowTitle')}</span>
          </span>
          <a
            href={appendRefToUrl(DASHBOARD_URL, getRefCode())}
            target="_blank"
            rel="noreferrer"
            data-umami-event="pro-cta"
            data-umami-event-target="pro-preview-fullscreen"
            className="shrink-0 text-xs text-wm-green font-mono hover:text-green-300 transition-colors inline-flex items-center gap-1.5"
          >
            {t('livePreview.openFullScreen')} <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden="true" />
          </a>
        </div>
        <div className="relative aspect-[16/9] bg-wm-bg">
          <picture>
            <source type="image/avif" srcSet={DASHBOARD_SCREENSHOT_AVIF_SRCSET} sizes={LIVE_PREVIEW_IMAGE_SIZES} />
            <source type="image/webp" srcSet={DASHBOARD_SCREENSHOT_WEBP_SRCSET} sizes={LIVE_PREVIEW_IMAGE_SIZES} />
            <img
              src={DASHBOARD_SCREENSHOT_JPG}
              alt="World Monitor Dashboard"
              className="absolute inset-0 w-full h-full object-cover"
              loading="lazy"
              decoding="async"
            />
          </picture>
          <iframe
            // ?embed=pro-preview is the unique marker the main app's
            // IS_EMBEDDED_PREVIEW helper keys off to silence premium-RPC
            // 401s that otherwise surface in /pro's parent console. See
            // src/utils/embedded-preview.ts. Not a generic iframe gate —
            // enterprise white-label embeds without this marker keep
            // firing premium RPCs normally.
            src={DASHBOARD_EMBED_PREVIEW_URL}
            title={t('livePreview.iframeTitle')}
            className="relative w-full h-full border-0"
            loading="lazy"
            sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          />
          <div className="absolute inset-0 pointer-events-none bg-gradient-to-t from-wm-bg/80 via-transparent to-transparent" />
          <div className="absolute bottom-5 left-0 right-0 text-center pointer-events-auto">
            <a
              href={appendRefToUrl(DASHBOARD_URL, getRefCode())}
              target="_blank"
              rel="noreferrer"
              data-umami-event="pro-cta"
              data-umami-event-target="pro-preview-try-live"
              className="inline-flex items-center gap-2 bg-wm-green text-wm-bg px-6 py-3 rounded-md text-sm font-medium hover:bg-green-300 transition-colors"
            >
              {t('livePreview.tryLiveDashboard')} <ArrowRight className="w-4 h-4" strokeWidth={1.5} aria-hidden="true" />
            </a>
          </div>
        </div>
      </div>
      <p className="text-center text-xs text-wm-muted font-mono mt-4">
        {t('livePreview.description')}
      </p>
    </div>
  </section>
);

/* ─── 6. Source Directory Strip (replaces scrolling marquee) ─── */
const SourceMarquee = () => {
  const sources = [
    "Finnhub", "FRED", "Bloomberg", "CNBC", "Nikkei", "CoinGecko", "Polymarket",
    "Reuters", "UCDP", "GDELT", "NASA FIRMS", "USGS", "OpenSky", "AISStream",
    "Cloudflare Radar", "GPSJam", "NOAA", "Copernicus", "IAEA",
    "Al Jazeera", "Sky News", "Euronews", "DW News", "France 24",
    "OilPrice", "Rigzone",
    "Defense One", "Jane's", "The War Zone",
    "TechCrunch", "Ars Technica", "The Verge", "Wired",
    "Krebs on Security",
  ];
  return (
    <section className="border-y border-wm-border py-8 px-6" aria-label={t('sourceMarquee.label')}>
      <div className="max-w-5xl mx-auto">
        <div className="flex items-center justify-center mb-4">
          <a href="/sources/" className="font-mono text-xs text-wm-green hover:text-green-300 transition-colors">
            {t('sourceMarquee.label')} →
          </a>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 font-mono text-xs text-wm-muted">
          {sources.map((source) => (
            <span key={source}>{source}</span>
          ))}
        </div>
      </div>
    </section>
  );
};

/* ─── 7. Pro Showcase + Live Brief Card ─── */
const ProShowcase = () => (
  <section className="py-24 px-6 border-t border-wm-border" id="pro">
    <div className="max-w-7xl mx-auto grid lg:grid-cols-2 gap-12 lg:gap-16 items-start">
      <div>
        <div className="font-mono text-xs text-wm-muted mb-3">
          {t('proShowcase.proTier')}
        </div>
        <h2 className="text-3xl md:text-5xl font-display font-medium tracking-tight mb-6">{t('proShowcase.title')}</h2>
        <p className="text-wm-muted leading-relaxed mb-8">
          {t('proShowcase.subtitle')}
        </p>

        <div className="space-y-6">
          <div className="flex gap-4">
            <TrendingUp className="w-[18px] h-[18px] text-wm-muted shrink-0 mt-1" strokeWidth={1.5} aria-hidden="true" />
            <div>
              <h3 className="font-medium text-wm-text mb-1">{t('proShowcase.equityResearch')}</h3>
              <p className="text-sm text-wm-muted leading-relaxed">{t('proShowcase.equityResearchDesc')}</p>
            </div>
          </div>
          <div className="flex gap-4">
            <Globe className="w-[18px] h-[18px] text-wm-muted shrink-0 mt-1" strokeWidth={1.5} aria-hidden="true" />
            <div>
              <h3 className="font-medium text-wm-text mb-1">{t('proShowcase.geopoliticalAnalysis')}</h3>
              <p className="text-sm text-wm-muted leading-relaxed">{t('proShowcase.geopoliticalAnalysisDesc')}</p>
            </div>
          </div>
          <div className="flex gap-4">
            <BarChart3 className="w-[18px] h-[18px] text-wm-muted shrink-0 mt-1" strokeWidth={1.5} aria-hidden="true" />
            <div>
              <h3 className="font-medium text-wm-text mb-1">{t('proShowcase.economyAnalytics')}</h3>
              <p className="text-sm text-wm-muted leading-relaxed">{t('proShowcase.economyAnalyticsDesc')}</p>
            </div>
          </div>
          <div className="flex gap-4">
            <ShieldAlert className="w-[18px] h-[18px] text-wm-muted shrink-0 mt-1" strokeWidth={1.5} aria-hidden="true" />
            <div>
              <h3 className="font-medium text-wm-text mb-1">{t('proShowcase.riskMonitoring')}</h3>
              <p className="text-sm text-wm-muted leading-relaxed">{t('proShowcase.riskMonitoringDesc')}</p>
            </div>
          </div>
          <div className="flex gap-4">
            <Boxes className="w-[18px] h-[18px] text-wm-muted shrink-0 mt-1" strokeWidth={1.5} aria-hidden="true" />
            <div>
              <h3 className="font-medium text-wm-text mb-1">{t('proShowcase.supplyChainLab')}</h3>
              <p className="text-sm text-wm-muted leading-relaxed">{t('proShowcase.supplyChainLabDesc')}</p>
            </div>
          </div>
          <div className="flex gap-4">
            <Clock className="w-[18px] h-[18px] text-wm-muted shrink-0 mt-1" strokeWidth={1.5} aria-hidden="true" />
            <div>
              <h3 className="font-medium text-wm-text mb-1">{t('proShowcase.morningBriefs')}</h3>
              <p className="text-sm text-wm-muted leading-relaxed">{t('proShowcase.morningBriefsDesc')}</p>
            </div>
          </div>
          <div className="flex gap-4">
            <Key className="w-[18px] h-[18px] text-wm-muted shrink-0 mt-1" strokeWidth={1.5} aria-hidden="true" />
            <div>
              <h3 className="font-medium text-wm-text mb-1">{t('proShowcase.oneKey')}</h3>
              <p className="text-sm text-wm-muted leading-relaxed">{t('proShowcase.oneKeyDesc')}</p>
            </div>
          </div>
        </div>

        <div className="mt-10 pt-8 border-t border-wm-border">
          <p className="font-mono text-xs text-wm-muted mb-4">{t('proShowcase.deliveryLabel')}</p>
          <div className="flex flex-wrap gap-6">
            {[
              { icon: <SlackIcon />, label: "Slack" },
              { icon: <Users className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, label: "Teams" },
              { icon: <MessageSquare className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, label: "Discord" },
              { icon: <Send className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, label: "Telegram" },
              { icon: <Mail className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, label: "Email" },
              { icon: <Plug className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, label: "Webhook" },
            ].map((ch, i) => (
              <div key={i} className="inline-flex items-center gap-2 text-wm-muted">
                {ch.icon}
                <span className="text-xs font-mono">{ch.label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <LazySectionBoundary><Suspense fallback={<div className="min-h-[460px]" aria-hidden="true" />}><LiveBriefCard /></Suspense></LazySectionBoundary>
    </div>
  </section>
);

/* ─── 8. Audience Personas (new — from draft) ─── */
const AudiencePersonas = () => {
  const personas = [
    { icon: <LineChart className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('audience.investorsTitle'), desc: t('audience.investorsDesc') },
    { icon: <Fuel className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('audience.tradersTitle'), desc: t('audience.tradersDesc') },
    { icon: <Search className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('audience.researchersTitle'), desc: t('audience.researchersDesc') },
    { icon: <Globe className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('audience.journalistsTitle'), desc: t('audience.journalistsDesc') },
    { icon: <Landmark className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('audience.govTitle'), desc: t('audience.govDesc') },
    { icon: <Compass className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('audience.strategyTitle'), desc: t('audience.strategyDesc') },
    { icon: <Bot className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('audience.aiTeamsTitle'), desc: t('audience.aiTeamsDesc') },
    { icon: <Building2 className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('audience.teamsTitle'), desc: t('audience.teamsDesc') },
  ];

  return (
    <section className="py-24 px-6 border-t border-wm-border">
      <div className="max-w-6xl mx-auto">
        <h2 className="text-3xl md:text-5xl font-display font-medium tracking-tight mb-14 text-center">{t('audience.title')}</h2>
        <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {personas.map((p, i) => (
            <div key={i} className="bg-wm-card border border-wm-border rounded-xl p-6 hover:border-white/20 transition-colors">
              <div className="text-wm-muted mb-4">{p.icon}</div>
              <h3 className="font-medium text-base text-wm-text mb-2">{p.title}</h3>
              <p className="text-sm text-wm-muted leading-relaxed">{p.desc}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
};

/* ─── 9. API Section (current) ─── */
const ApiSection = () => (
  <section className="py-24 px-6 border-t border-wm-border bg-wm-bg" id="api">
    <div className="max-w-7xl mx-auto grid lg:grid-cols-2 gap-12 lg:gap-16 items-center">
      <div className="order-2 lg:order-1 min-w-0">
        <div className="bg-wm-card border border-wm-border rounded-xl overflow-hidden font-mono text-xs sm:text-sm">
          <div className="bg-wm-bg px-4 h-10 border-b border-wm-border flex items-center gap-2">
            <Terminal className="w-4 h-4 text-wm-muted" strokeWidth={1.5} aria-hidden="true" />
            <span id="api-example-title" className="text-wm-muted text-xs">api.worldmonitor.app</span>
          </div>
          {/* Focusable so keyboard users can scroll the wide example sideways. */}
          <div className="p-6 text-wm-text overflow-x-auto leading-relaxed" tabIndex={0} role="region" aria-labelledby="api-example-title">
            <pre><code>
<span className="text-wm-blue">curl</span> \<br/>
{'  '}<span className="text-wm-green">"https://api.worldmonitor.app/api/intelligence/v1/list-cross-source-signals"</span> \<br/>
{'  '}-H <span className="text-wm-green">"X-WorldMonitor-Key: wm_…"</span><br/><br/>
<span className="text-wm-muted">{"{"}</span><br/>
{'  '}<span className="text-wm-blue">"signals"</span>: <span className="text-wm-muted">{"["}</span><br/>
{'    '}<span className="text-wm-muted">{"{"}</span><br/>
{'      '}<span className="text-wm-blue">"type"</span>: <span className="text-wm-green">"CROSS_SOURCE_SIGNAL_TYPE_COMPOSITE_ESCALATION"</span>,<br/>
{'      '}<span className="text-wm-blue">"theater"</span>: <span className="text-wm-green">"Middle East"</span>,<br/>
{'      '}<span className="text-wm-blue">"severity"</span>: <span className="text-wm-green">"CROSS_SOURCE_SIGNAL_SEVERITY_CRITICAL"</span>,<br/>
{'      '}<span className="text-wm-blue">"severityScore"</span>: <span className="text-amber-300">9.6</span>,<br/>
{'      '}<span className="text-wm-blue">"contributingTypes"</span>: <span className="text-wm-muted">["military flight surge", "gps jamming", "oref alert cluster"]</span><br/>
{'    '}<span className="text-wm-muted">{"}"}</span><br/>
{'  '}<span className="text-wm-muted">{"]"}</span>,<br/>
{'  '}<span className="text-wm-blue">"evaluatedAt"</span>: <span className="text-amber-300">1795564800000</span><br/>
<span className="text-wm-muted">{"}"}</span>
            </code></pre>
          </div>
        </div>
      </div>

      <div className="order-1 lg:order-2 min-w-0">
        <div className="font-mono text-xs text-wm-muted mb-3">
          {t('apiSection.apiTier')}
        </div>
        <h2 className="text-3xl md:text-5xl font-display font-medium tracking-tight mb-6">{t('apiSection.title')}</h2>
        <p className="text-wm-muted leading-relaxed mb-8">
          {t('apiSection.subtitle')}
        </p>
        <ul className="space-y-4 mb-8">
          <li className="flex items-start gap-3">
            <Server className="w-[18px] h-[18px] text-wm-muted shrink-0 mt-0.5" strokeWidth={1.5} aria-hidden="true" />
            <span className="text-sm text-wm-text leading-relaxed">{t('apiSection.restApi')}</span>
          </li>
          <li className="flex items-start gap-3">
            <Lock className="w-[18px] h-[18px] text-wm-muted shrink-0 mt-0.5" strokeWidth={1.5} aria-hidden="true" />
            <span className="text-sm text-wm-text leading-relaxed">{t('apiSection.authenticated')}</span>
          </li>
          <li className="flex items-start gap-3">
            <Database className="w-[18px] h-[18px] text-wm-muted shrink-0 mt-0.5" strokeWidth={1.5} aria-hidden="true" />
            <span className="text-sm text-wm-text leading-relaxed">{t('apiSection.structured')}</span>
          </li>
          <li className="flex items-start gap-3">
            <Terminal className="w-[18px] h-[18px] text-wm-muted shrink-0 mt-0.5" strokeWidth={1.5} aria-hidden="true" />
            <span className="text-sm text-wm-text leading-relaxed">
              {t('apiSection.cli')}{' — '}
              <a
                href="https://www.npmjs.com/package/worldmonitor"
                target="_blank"
                rel="noopener noreferrer"
                className="font-mono text-wm-green hover:text-green-300 transition-colors"
              >
                npx worldmonitor
              </a>
            </span>
          </li>
        </ul>

        <div className="grid grid-cols-2 gap-4 mb-8 p-5 bg-wm-card border border-wm-border rounded-xl">
          <div>
            <p className="font-mono text-xs text-wm-muted mb-1.5">{t('apiSection.starter')}</p>
            <p className="text-base font-display font-medium text-wm-text tabular-nums">{t('apiSection.starterReqs')}</p>
            <p className="text-xs text-wm-muted mt-0.5">{t('apiSection.starterWebhooks')}</p>
          </div>
          <div className="border-l border-wm-border pl-4">
            <p className="font-mono text-xs text-wm-muted mb-1.5">{t('apiSection.business')}</p>
            <p className="text-base font-display font-medium text-wm-text tabular-nums">{t('apiSection.businessReqs')}</p>
            <p className="text-xs text-wm-muted mt-0.5">{t('apiSection.businessWebhooks')}</p>
          </div>
        </div>

        <p className="text-sm text-wm-muted border-l-2 border-wm-border pl-4 leading-relaxed">
          {t('apiSection.feedData')}
        </p>
      </div>
    </div>
  </section>
);

/* ─── 10. Enterprise Showcase (current + enriched CTA) ─── */
const EnterpriseShowcase = () => (
  <section className="py-24 px-6 border-t border-wm-border" id="enterprise">
    <div className="max-w-7xl mx-auto">
      <div className="text-center mb-14">
        <div className="font-mono text-xs text-wm-muted mb-3">
          {t('enterpriseShowcase.enterpriseTier')}
        </div>
        <h2 className="text-3xl md:text-5xl font-display font-medium tracking-tight mb-6">{t('enterpriseShowcase.title')}</h2>
        <p className="text-wm-muted max-w-2xl mx-auto leading-relaxed">
          {t('enterpriseShowcase.subtitle')}
        </p>
      </div>

      <div className="grid md:grid-cols-3 gap-4 mb-12">
        {[
          { icon: <ShieldAlert className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('enterpriseShowcase.security'), desc: t('enterpriseShowcase.securityDesc') },
          { icon: <Cpu className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('enterpriseShowcase.aiAgents'), desc: t('enterpriseShowcase.aiAgentsDesc') },
          { icon: <Layers className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('enterpriseShowcase.dataLayers'), desc: t('enterpriseShowcase.dataLayersDesc') },
          { icon: <Plug className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('enterpriseShowcase.connectors'), desc: t('enterpriseShowcase.connectorsDesc') },
          { icon: <PanelTop className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('enterpriseShowcase.whiteLabel'), desc: t('enterpriseShowcase.whiteLabelDesc') },
          { icon: <BarChart3 className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('enterpriseShowcase.financial'), desc: t('enterpriseShowcase.financialDesc') },
        ].map((item, i) => (
          <div key={i} className="bg-wm-card border border-wm-border rounded-xl p-6">
            <div className="text-wm-muted mb-4">{item.icon}</div>
            <h3 className="font-medium text-base text-wm-text mb-2">{item.title}</h3>
            <p className="text-sm text-wm-muted leading-relaxed">{item.desc}</p>
          </div>
        ))}
      </div>

      <div className="data-grid rounded-xl overflow-hidden mb-12">
        <div className="data-cell">
          <h4 className="font-mono text-xs text-wm-muted mb-2">{t('enterpriseShowcase.commodity')}</h4>
          <p className="text-sm text-wm-text leading-relaxed">{t('enterpriseShowcase.commodityDesc')}</p>
        </div>
        <div className="data-cell">
          <h4 className="font-mono text-xs text-wm-muted mb-2">{t('enterpriseShowcase.government')}</h4>
          <p className="text-sm text-wm-text leading-relaxed">{t('enterpriseShowcase.governmentDesc')}</p>
        </div>
        <div className="data-cell">
          <h4 className="font-mono text-xs text-wm-muted mb-2">{t('enterpriseShowcase.risk')}</h4>
          <p className="text-sm text-wm-text leading-relaxed">{t('enterpriseShowcase.riskDesc')}</p>
        </div>
        <div className="data-cell">
          <h4 className="font-mono text-xs text-wm-muted mb-2">{t('enterpriseShowcase.soc')}</h4>
          <p className="text-sm text-wm-text leading-relaxed">{t('enterpriseShowcase.socDesc')}</p>
        </div>
      </div>

      <div className="text-center mt-12">
        <a
          href="#enterprise-contact"
          data-umami-event="pro-cta"
          data-umami-event-target="pro-enterprise-talk-to-sales"
          aria-label="Talk to sales about Enterprise plans"
          className="inline-flex items-center gap-2 bg-wm-green text-wm-bg px-6 py-3 rounded-md text-sm font-medium hover:bg-green-300 transition-colors"
        >
          {t('enterpriseShowcase.talkToSales')} <ArrowRight className="w-4 h-4" strokeWidth={1.5} aria-hidden="true" />
        </a>
      </div>
    </div>
  </section>
);

/* ─── 12. FAQ (draft copy — warmer tone) ─── */
const FAQ = () => {
  const faqs = [
    { q: t('faq.q1'), a: t('faq.a1'), open: true },
    { q: t('faq.q2'), a: t('faq.a2') },
    { q: t('faq.q14'), a: t('faq.a14') },
    { q: t('faq.q3'), a: t('faq.a3') },
    { q: t('faq.q4'), a: t('faq.a4') },
    { q: t('faq.q5'), a: t('faq.a5') },
    { q: t('faq.q6'), a: t('faq.a6') },
    { q: t('faq.q7'), a: t('faq.a7') },
    { q: t('faq.q8'), a: t('faq.a8') },
    { q: t('faq.q9'), a: t('faq.a9') },
    { q: t('faq.q10'), a: t('faq.a10') },
    { q: t('faq.q11'), a: t('faq.a11') },
    { q: t('faq.q12'), a: t('faq.a12') },
    { q: t('faq.q13'), a: t('faq.a13') },
  ];

  return (
    <section className="py-24 px-6 max-w-3xl mx-auto border-t border-wm-border">
      <h2 className="text-3xl md:text-4xl font-display font-medium tracking-tight mb-12 text-center">{t('faq.title')}</h2>
      <div className="space-y-3">
        {faqs.map((faq, i) => (
          <details key={i} open={faq.open} className="group bg-wm-card border border-wm-border rounded-xl [&_summary::-webkit-details-marker]:hidden">
            <summary className="flex items-center justify-between gap-4 px-6 py-5 cursor-pointer font-medium text-wm-text">
              {faq.q}
              <ChevronDown className="w-4 h-4 text-wm-muted group-open:rotate-180 transition-transform shrink-0" strokeWidth={1.5} aria-hidden="true" />
            </summary>
            <div className="px-6 pb-5 text-wm-muted text-sm leading-relaxed border-t border-wm-border pt-4">
              {faq.a}
            </div>
          </details>
        ))}
      </div>
    </section>
  );
};

/* ─── Enterprise Page (dedicated /pro/#enterprise) ─── */
const EnterprisePage = () => (
  <div className="min-h-screen selection:bg-wm-green/30 selection:text-wm-green">
    <nav data-wm-nav="primary" className="fixed top-0 left-0 right-0 z-50 glass-panel border-b-0 border-x-0 rounded-none" aria-label="Main navigation">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
        <Logo href="#" onClick={(e) => { e.preventDefault(); window.location.hash = ''; }} />
        <div className="hidden md:flex items-center gap-6 text-sm text-wm-muted">
          <a href="#" onClick={(e) => { e.preventDefault(); window.location.hash = ''; }} className="hover:text-wm-text transition-colors">{t('nav.pro')}</a>
          <a href="#enterprise" onClick={(e) => { e.preventDefault(); document.getElementById('features')?.scrollIntoView({ behavior: 'smooth' }); }} className="hover:text-wm-text transition-colors">{t('nav.enterprise')}</a>
          <a href="#enterprise-contact" data-umami-event="pro-cta" data-umami-event-target="pro-enterprise-nav-talk" onClick={(e) => { e.preventDefault(); document.getElementById('contact')?.scrollIntoView({ behavior: 'smooth' }); }} className="hover:text-wm-text transition-colors">{t('enterpriseShowcase.talkToSales')}</a>
        </div>
        <a href="#enterprise-contact" data-umami-event="pro-cta" data-umami-event-target="pro-enterprise-nav-cta" onClick={(e) => { e.preventDefault(); document.getElementById('contact')?.scrollIntoView({ behavior: 'smooth' }); }} className="bg-wm-green text-wm-bg px-4 py-2 rounded-md text-xs sm:text-sm font-medium hover:bg-green-300 transition-colors whitespace-nowrap">
          {t('enterpriseShowcase.talkToSales')}
        </a>
      </div>
    </nav>

    <main className="pt-24">
      {/* Hero */}
      <section className="py-24 px-6 text-center">
        <div className="max-w-4xl mx-auto">
          <div className="font-mono text-xs text-wm-muted mb-3">
            {t('enterpriseShowcase.enterpriseTier')}
          </div>
          <h2 className="text-4xl md:text-6xl font-display font-medium tracking-tight mb-6">{t('enterpriseShowcase.title')}</h2>
          <p className="text-base sm:text-lg text-wm-muted max-w-2xl mx-auto mb-10 leading-relaxed">
            {t('enterpriseShowcase.subtitle')}
          </p>
          <a href="#enterprise-contact" data-umami-event="pro-cta" data-umami-event-target="pro-enterprise-hero-talk" onClick={(e) => { e.preventDefault(); document.getElementById('contact')?.scrollIntoView({ behavior: 'smooth' }); }} className="inline-flex items-center gap-2 bg-wm-green text-wm-bg px-6 py-3 rounded-md text-sm font-medium hover:bg-green-300 transition-colors">
            {t('enterpriseShowcase.talkToSales')} <ArrowRight className="w-4 h-4" strokeWidth={1.5} aria-hidden="true" />
          </a>
        </div>
      </section>

      {/* Features grid */}
      <section className="py-20 px-6 border-t border-wm-border" id="features">
        <div className="max-w-7xl mx-auto">
          <h2 className="sr-only">Enterprise Features</h2>
          <div className="grid md:grid-cols-3 gap-4">
            {[
              { icon: <ShieldAlert className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('enterpriseShowcase.security'), desc: t('enterpriseShowcase.securityDesc') },
              { icon: <Cpu className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('enterpriseShowcase.aiAgents'), desc: t('enterpriseShowcase.aiAgentsDesc') },
              { icon: <Layers className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('enterpriseShowcase.dataLayers'), desc: t('enterpriseShowcase.dataLayersDesc') },
              { icon: <Plug className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('enterpriseShowcase.connectors'), desc: t('enterpriseShowcase.connectorsDesc') },
              { icon: <PanelTop className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('enterpriseShowcase.whiteLabel'), desc: t('enterpriseShowcase.whiteLabelDesc') },
              { icon: <BarChart3 className="w-[18px] h-[18px]" strokeWidth={1.5} aria-hidden="true" />, title: t('enterpriseShowcase.financial'), desc: t('enterpriseShowcase.financialDesc') },
            ].map((item, i) => (
              <div key={i} className="bg-wm-card border border-wm-border rounded-xl p-6">
                <div className="text-wm-muted mb-4">{item.icon}</div>
                <h3 className="font-medium text-base text-wm-text mb-2">{item.title}</h3>
                <p className="text-sm text-wm-muted leading-relaxed">{item.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Use cases */}
      <section className="py-20 px-6 border-t border-wm-border">
        <div className="max-w-7xl mx-auto">
          <h2 className="text-3xl font-display font-medium tracking-tight mb-12 text-center">{t('enterpriseShowcase.title')}</h2>
          <div className="data-grid rounded-xl overflow-hidden">
            <div className="data-cell">
              <h3 className="font-mono text-xs text-wm-muted mb-2">{t('enterpriseShowcase.commodity')}</h3>
              <p className="text-sm text-wm-text leading-relaxed">{t('enterpriseShowcase.commodityDesc')}</p>
            </div>
            <div className="data-cell">
              <h3 className="font-mono text-xs text-wm-muted mb-2">{t('enterpriseShowcase.government')}</h3>
              <p className="text-sm text-wm-text leading-relaxed">{t('enterpriseShowcase.governmentDesc')}</p>
            </div>
            <div className="data-cell">
              <h3 className="font-mono text-xs text-wm-muted mb-2">{t('enterpriseShowcase.risk')}</h3>
              <p className="text-sm text-wm-text leading-relaxed">{t('enterpriseShowcase.riskDesc')}</p>
            </div>
            <div className="data-cell">
              <h3 className="font-mono text-xs text-wm-muted mb-2">{t('enterpriseShowcase.soc')}</h3>
              <p className="text-sm text-wm-text leading-relaxed">{t('enterpriseShowcase.socDesc')}</p>
            </div>
          </div>
        </div>
      </section>

      {/* Contact form */}
      <section className="py-24 px-6 border-t border-wm-border" id="contact">
        <div className="max-w-xl mx-auto">
          <h2 className="font-display text-3xl font-medium tracking-tight mb-2 text-center">{t('enterpriseShowcase.contactFormTitle')}</h2>
          <p className="text-sm text-wm-muted mb-10 text-center">{t('enterpriseShowcase.contactFormSubtitle')}</p>
          <form className="space-y-4" onSubmit={async (e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const btn = form.querySelector('button[type="submit"]') as HTMLButtonElement;
            const origText = btn.textContent;
            btn.disabled = true;
            btn.textContent = t('enterpriseShowcase.contactSending');
            const fd = new FormData(form);
            const honeypot = (form.querySelector('input[name="website"]') as HTMLInputElement)?.value || '';
            const turnstileWidget = form.querySelector('.cf-turnstile') as HTMLElement | null;
            let turnstileToken = turnstileWidget?.dataset.token || '';
            if (!turnstileToken && turnstileWidget) {
              // Turnstile loads lazily (viewport-triggered), so a fast or
              // autofilled submit can arrive before the widget produced a
              // token. Kick the loader and give the challenge a bounded
              // window; if it still hasn't resolved, POST anyway — the
              // server verdict (and the existing failure UX + widget
              // reset) stays the authority, same as an expired token.
              if (await ensureTurnstileScript()) renderTurnstileWidgets();
              for (let i = 0; i < 40 && !turnstileWidget.dataset.token; i++) {
                await new Promise((resolve) => setTimeout(resolve, 250));
              }
              turnstileToken = turnstileWidget.dataset.token || '';
            }
            try {
              const res = await fetch(`${resolveProApiBase()}/leads/v1/submit-contact`, {
                signal: createTimeoutSignal(60_000),
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  email: fd.get('email'),
                  name: fd.get('name'),
                  organization: fd.get('organization'),
                  phone: fd.get('phone'),
                  message: fd.get('message'),
                  source: 'enterprise-contact',
                  website: honeypot,
                  turnstileToken,
                }),
              });
              const errorEl = form.querySelector('[data-form-error]') as HTMLElement | null;
              if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                if (res.status === 422 && errorEl) {
                  errorEl.textContent = data.message || data.error || t('enterpriseShowcase.workEmailRequired');
                  errorEl.classList.remove('hidden');
                  btn.textContent = origText;
                  btn.disabled = false;
                  return;
                }
                throw new Error();
              }
              if (errorEl) errorEl.classList.add('hidden');
              btn.textContent = t('enterpriseShowcase.contactSent');
              btn.className = btn.className.replace('bg-wm-green', 'bg-wm-card border border-wm-green text-wm-green');
            } catch {
              btn.textContent = t('enterpriseShowcase.contactFailed');
              btn.disabled = false;
              if (turnstileWidget?.dataset.widgetId && window.turnstile) {
                window.turnstile.reset(turnstileWidget.dataset.widgetId);
                delete turnstileWidget.dataset.token;
              }
              setTimeout(() => { btn.textContent = origText; }, 4000);
            }
          }}>
            <input type="text" name="website" autoComplete="off" tabIndex={-1} aria-hidden="true" className="absolute opacity-0 h-0 w-0 pointer-events-none" />
            <div className="grid sm:grid-cols-2 gap-4">
              <input type="text" name="name" placeholder={t('enterpriseShowcase.namePlaceholder')} required className="bg-wm-card border border-wm-border rounded-lg px-4 py-3 text-sm text-wm-text placeholder:text-wm-muted focus:outline-none focus:ring-2 focus:ring-wm-green/40 focus:border-wm-green transition-colors" />
              <input type="email" name="email" placeholder={t('enterpriseShowcase.emailPlaceholder')} required className="bg-wm-card border border-wm-border rounded-lg px-4 py-3 text-sm text-wm-text placeholder:text-wm-muted focus:outline-none focus:ring-2 focus:ring-wm-green/40 focus:border-wm-green transition-colors" />
            </div>
            <span data-form-error className="hidden text-[#e5484d] text-xs font-mono block" />
            <div className="grid sm:grid-cols-2 gap-4">
              <input type="text" name="organization" placeholder={t('enterpriseShowcase.orgPlaceholder')} required className="bg-wm-card border border-wm-border rounded-lg px-4 py-3 text-sm text-wm-text placeholder:text-wm-muted focus:outline-none focus:ring-2 focus:ring-wm-green/40 focus:border-wm-green transition-colors" />
              <input type="tel" name="phone" autoComplete="tel" placeholder={t('enterpriseShowcase.phonePlaceholder')} className="bg-wm-card border border-wm-border rounded-lg px-4 py-3 text-sm text-wm-text placeholder:text-wm-muted focus:outline-none focus:ring-2 focus:ring-wm-green/40 focus:border-wm-green transition-colors" />
            </div>
            <textarea name="message" placeholder={t('enterpriseShowcase.messagePlaceholder')} rows={4} className="w-full bg-wm-card border border-wm-border rounded-lg px-4 py-3 text-sm text-wm-text placeholder:text-wm-muted focus:outline-none focus:ring-2 focus:ring-wm-green/40 focus:border-wm-green transition-colors resize-none" />
            <div className="cf-turnstile mx-auto" />
            <button type="submit" className="w-full bg-wm-green text-wm-bg py-3 rounded-md text-sm font-medium hover:bg-green-300 transition-colors cursor-pointer">
              {t('enterpriseShowcase.submitContact')}
            </button>
          </form>
        </div>
      </section>
    </main>

    {/* Footer */}
    <footer className="border-t border-wm-border bg-wm-bg py-8 px-6 text-center">
      <div className="flex flex-col md:flex-row items-center justify-between max-w-7xl mx-auto text-xs text-wm-muted font-mono">
        <div className="flex items-center gap-3 mb-4 md:mb-0">
          <img src="/favico/favicon-32x32.png" alt="" width="28" height="28" loading="lazy" className="rounded-full" />
          <span className="font-display font-medium text-sm leading-none tracking-tight text-wm-text">WORLD MONITOR</span>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-6">
          <a href={DASHBOARD_PATH} className="hover:text-wm-text transition-colors">Dashboard</a>
          <a href={ABOUT_DOCS_PATH} className="hover:text-wm-text transition-colors">About</a>
          <a href="https://www.worldmonitor.app/blog/" className="hover:text-wm-text transition-colors">Blog</a>
          <a href="https://www.worldmonitor.app/docs/documentation" className="hover:text-wm-text transition-colors">Docs</a>
          <a href="https://status.worldmonitor.app/" target="_blank" rel="noreferrer" className="hover:text-wm-text transition-colors">Status</a>
          <a href="https://github.com/koala73/worldmonitor" target="_blank" rel="noreferrer" className="hover:text-wm-text transition-colors">GitHub</a>
          <a href="https://x.com/worldmonitorai" target="_blank" rel="noreferrer" className="hover:text-wm-text transition-colors">X (Twitter)</a>
          <a href="https://www.youtube.com/@WorldMonitorai" target="_blank" rel="noreferrer" className="hover:text-wm-text transition-colors">YouTube</a>
        </div>
        <span className="text-xs text-wm-muted mt-4 md:mt-0">&copy; {new Date().getFullYear()} World Monitor</span>
      </div>
      <PressNav />
      {/* This is the pricing page — the footer a buyer sees on the way to
          checkout — so the documents they are agreeing to have to be one click
          from here, not one FAQ answer deep (#6976). */}
      <LegalFooterNav />
    </footer>
  </div>
);

/* ─── Page Layout ─── */
/**
 * The home page's first viewport and landmark structure. prerender.mjs renders
 * it to static HTML (pro-first-viewport-prerender.tsx) so the hero paints, at
 * its final size, before the bundle mounts and replaces #root.
 */
export const ProHomeShell = ({ heroSrLead, footer, children }: {
  heroSrLead?: string;
  footer?: ReactNode;
  children: ReactNode;
}) => (
  <div className="min-h-screen selection:bg-wm-green/30 selection:text-wm-green">
    <Navbar />
    <main>
      <Hero srLead={heroSrLead} />
      {children}
    </main>
    {footer}
  </div>
);

export default function App() {
  // The sign-in return consumes its URL before a buyer can retry checkout.
  const [checkoutAttribution] = useState(() =>
    parseMissionPreviewAttributionFromSearch(window.location.search) ?? undefined);
  function beginCheckout(productId: string, review?: string) {
    void startCheckout(productId, {
      review,
      referralCode: getRefCode(),
      attributionSource: getMcpAttributionSource(),
      checkoutAttribution,
      desktopHandoff: parseDesktopCheckoutHandoff(window.location.search) ?? undefined,
    });
  }

  // Shared reviews are display-only, even if a URL also contains a checkout intent.
  if (new URLSearchParams(window.location.search).has('review')) {
    return (
      <Suspense fallback={<main aria-busy="true" className="p-12 text-center">{t('pricing.opening')}</main>}>
        <CheckoutReview onCheckout={beginCheckout} />
      </Suspense>
    );
  }
  return <MarketingPage onCheckout={beginCheckout} />;
}

function MarketingPage({ onCheckout }: { onCheckout: (productId: string, review?: string) => void }) {
  const [page, setPage] = useState(() => window.location.hash.startsWith('#enterprise') ? 'enterprise' : 'home');
  // Section to scroll to once the home view has rendered after leaving the
  // Enterprise view; its sections do not exist until then.
  const pendingHomeTarget = useRef<string | null>(null);

  // Resume a checkout the buyer started before signing in.
  //
  // This mount hook used to also call `initOverlay()`, which dynamically
  // imported the heavy Dodo overlay SDK on every /pro mount and registered an
  // overlay-success handler that bridged the buyer to the dashboard. #4449
  // moved checkout to a top-level redirect to Dodo's hosted page (see
  // startCheckout), which made that handler unreachable — after payment the
  // buyer lands on the dashboard, not /pro, and handleCheckoutReturn owns that
  // UX via the guarded `?wm_checkout=return` contract. #7222 deleted the
  // function and dropped `dodopayments-checkout` from this bundle.
  useEffect(() => {
    // Consume checkout intent from URL (set by afterSignInUrl on the
    // checkout-initiated sign-in). No-op for any other /pro entry
    // point; strips params before any await so a reload can't re-fire.
    void tryResumeCheckoutFromUrl();
  }, []);

  useEffect(() => {
    const onHash = () => {
      const hash = window.location.hash;
      const next = hash.startsWith('#enterprise') ? 'enterprise' : 'home';
      const wasEnterprise = page === 'enterprise';
      setPage(next);
      if (next === 'enterprise' && !wasEnterprise) window.scrollTo(0, 0);
      // The removed #tiers section has no element for native fragment
      // navigation; send history or same-page jumps to the price cards.
      const homeTarget = hash === '#tiers' ? 'pricing' : hash.slice(1);
      if (next === 'home' && wasEnterprise && homeTarget) pendingHomeTarget.current = homeTarget;
      else if (hash === '#tiers') document.getElementById('pricing')?.scrollIntoView();
      if (hash === '#enterprise-contact') {
        setTimeout(() => {
          document.getElementById('contact')?.scrollIntoView({ behavior: 'smooth' });
        }, wasEnterprise ? 0 : 100);
      }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [page]);

  useEffect(() => {
    const target = pendingHomeTarget.current;
    if (page !== 'home' || !target) return;
    pendingHomeTarget.current = null;
    const frame = requestAnimationFrame(() => { document.getElementById(target)?.scrollIntoView(); });
    return () => cancelAnimationFrame(frame);
  }, [page]);

  // Deep links into the home page (/pro#pricing from every dashboard
  // "Upgrade to Pro" CTA) target React-only sections that are absent from the
  // prerendered HTML, so the browser's native fragment scroll runs before the
  // target exists and leaves the buyer at the top of the page. Scroll once
  // the section has mounted. The rAF lets layout settle first.
  useEffect(() => {
    const hash = window.location.hash;
    if (hash.length < 2 || hash.startsWith('#enterprise')) return;
    // #tiers was a Plans section without prices, removed in favour of the
    // price cards; saved links to it still land on the plans.
    const target = hash === '#tiers' ? 'pricing' : hash.slice(1);
    const frame = requestAnimationFrame(() => {
      document.getElementById(target)?.scrollIntoView();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    if (page === 'enterprise' && window.location.hash === '#enterprise-contact') {
      setTimeout(() => {
        document.getElementById('contact')?.scrollIntoView({ behavior: 'smooth' });
      }, 100);
    }
  }, []);

  if (page === 'enterprise') return <EnterprisePage />;

  return (
    <ProEntitlementProvider>
      <ProHomeShell footer={<Footer />}>
        <SourceMarquee />
        <Pillars />
        <WhyUpgrade />
        <SocialProof />
        <ProShowcase />
        <DeliveryDesk />
        <AudiencePersonas />
        <LivePreview />
        <WhatsNew />
        <PricingSection onCheckout={onCheckout} />
        <LazySectionBoundary><Suspense fallback={null}><PlanComparisonTable /></Suspense></LazySectionBoundary>
        <ApiSection />
        <EnterpriseShowcase />
        <FAQ />
      </ProHomeShell>
    </ProEntitlementProvider>
  );
}
