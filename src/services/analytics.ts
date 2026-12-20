import { bucketPanelKeyForAnalytics } from '@/utils/analytics-panel-key';
import { ANALYTICS_OPT_OUT_KEY, isAnalyticsOptedOut } from '@/utils/analytics-opt-out';
import { CLOUD_PREFS_APPLIED_EVENT, CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT } from '@/utils/cloud-prefs-events';
import { isViewportBand, viewportAnalyticsFields, type ViewportBand } from '../../shared/analytics-viewport';
import {
  AUTH_UNAVAILABLE_DOM_EVENT,
  AUTH_UNAVAILABLE_EVENT,
  CHECKOUT_ENTITLEMENT_TIMEOUT_EVENT,
  CHECKOUT_UNAVAILABLE_EVENT,
  isAuthUnavailableAction,
  isAuthUnavailableReason,
  isCheckoutUnavailableReason,
  type AuthUnavailableAction,
  type AuthUnavailableDomDetail,
  type AuthUnavailableReason,
  type CheckoutUnavailableReason,
} from '../../shared/checkout-unavailable-telemetry';
export { bucketPanelKeyForAnalytics } from '@/utils/analytics-panel-key';
/**
 * Analytics facade — wired to Umami.
 *
 * Dashboard analytics load after first paint; calls made before the script
 * arrives are kept in a small bounded queue and replayed on script load.
 */

import { scheduleAfterFirstPaint } from '@/utils/after-paint';
import {
  safeStorageGet,
  safeStorageHandle,
  safeStorageRemove,
  safeStorageSet,
  safeStorageSetChecked,
} from '@/utils/safe-storage';
import { subscribeAuthState, type AuthSession } from './auth-state';
import { onSubscriptionChange, type SubscriptionInfo } from './billing';
import { getClerkUserCreatedAt, registerSignInEscapeFunnel } from './clerk';
import { createSignUpEscapeFunnel } from '../../shared/sign-up-escape-funnel';
import { DODO_PRODUCT_IDS } from '@/config/product-ids.generated';
import type { McpAgentClientId } from '@/config/mcp-agent-clients';
import { SITE_VARIANT, isSiteVariant } from '@/config/variant';
import { isAgentPanelViewSuppressed } from './agent-analytics-privacy';
import type { ActivationEventName, ActivationStepId } from './pro-activation-state';
import {
  collectorFailureFromError,
  configureCollectorTransport,
  installCollectorFetchGate,
  isRetryableCollectorFailure,
  isRetryableIdentityFailure,
  observeCollectorDelivery,
  resetCollectorTransportForTesting,
  type CollectorOutcome,
} from './analytics-collector-transport';
import {
  getContentAttributionAnalyticsFields,
  getContentAttributionForAnalytics,
} from '../../shared/content-attribution';
import {
  canonicalizeLandingPageFamily,
  withFunnelLandingPageFamily,
} from '../../shared/conversion-attribution';
import { MISSION_PRESET_IDS, MISSION_PRESET_STORAGE_KEY } from '../../shared/mission-domain';
import { MOBILE_BREAKPOINT_PX } from '../utils/breakpoints';
import { redactSensitiveUrl } from '../../shared/sensitive-url-params';
import {
  isCheckoutSurface,
  parseCheckoutContext,
  resolveCheckoutContext,
  type CheckoutAttribution,
  type CheckoutContext,
  type CheckoutSurface,
} from '../../shared/checkout-attribution';
import {
  loadCheckoutReturnState,
  settleMissionReturnDelivery,
} from './checkout-return-state';

export type {
  CheckoutAttribution,
  CheckoutContext,
  CheckoutSurface,
} from '../../shared/checkout-attribution';

const UMAMI_SCRIPT_SRC = 'https://abacus.worldmonitor.app/script.js';
const UMAMI_COLLECTOR_ENDPOINT = new URL('/api/send', UMAMI_SCRIPT_SRC).href;
const UMAMI_WEBSITE_ID = 'e8800335-c853-46a8-8497-c993ed2f58bc';
// data-domains allowlist for the self-hosted Umami tracker.
//
// www.worldmonitor.app MUST be listed alongside the apex (#4931): the apex 301s
// to www in production, and the tracker's data-domains check is an EXACT
// hostname match (`!domains.includes(hostname)` → disabled) — with only the
// apex listed, every event from the canonical host was silently dropped.
//
// tech, finance, and commodity were temporarily removed in #3841 while upstream
// Umami issue #4183 (https://github.com/umami-software/umami/issues/4183) was
// open. Upstream closed #4183 (7c030e4c5d) and WorldMonitor's managed Umami
// image (Dockerfile.umami, #6034/#6051/#6057) ships the fix with the scheduled
// write canary green, so all six hosted dashboard variants are enabled. Preview
// and self-hosted origins stay excluded because the tracker self-disables when
// location.hostname isn't listed.
const UMAMI_DOMAINS = 'worldmonitor.app,www.worldmonitor.app,tech.worldmonitor.app,finance.worldmonitor.app,commodity.worldmonitor.app,happy.worldmonitor.app,energy.worldmonitor.app';
const UMAMI_QUEUE_LIMIT = 50;

/**
 * Whether the tracker is enabled on this host. It disables itself on any host
 * outside UMAMI_DOMAINS, so an event sent from a preview or self-hosted origin
 * is dropped. Callers that move a signal from Sentry to analytics use this to
 * keep Sentry on the hosts analytics cannot see.
 */
export function isAnalyticsHost(hostname: string = typeof location === 'undefined' ? '' : location.hostname): boolean {
  return UMAMI_DOMAINS.split(',').includes(hostname);
}
const UMAMI_BEFORE_SEND_HOOK = '__wmUmamiBeforeSend';

import {
  consumeLandingUtmPageview,
  getLandingUtm,
  rememberLandingUtm,
  resetLandingUtm,
} from './landing-utm';

export { rememberLandingUtm };

// ---------------------------------------------------------------------------
// Opt-out. One localStorage flag (src/utils/analytics-opt-out.ts), cloud-synced
// for signed-in accounts (see CLOUD_SYNC_KEYS), checked at every send. `umami.disabled` is the tracker's
// own per-send kill switch; the before-send hook covers the window where the
// synced flag arrived but `umami.disabled` was not written yet.
// ---------------------------------------------------------------------------

export { ANALYTICS_OPT_OUT_KEY, isAnalyticsOptedOut };
export const ANALYTICS_OPT_IN_EVENT = 'wm:analytics-opt-in';
const UMAMI_DISABLED_KEY = 'umami.disabled';

/**
 * Returns false when the browser refused the write, so the settings switch can
 * snap back and say so. ANALYTICS_OPT_OUT_KEY is the record; `umami.disabled`
 * is re-armed from it on every load, so its own write is best-effort.
 */
export function setAnalyticsOptOut(optOut: boolean): boolean {
  // '0' rather than a removal: cloud sync keeps this key when an older client
  // omits it, so only an explicit value carries an opt-in to other devices.
  // No storage at all (Android WebView with DOM storage off) means no durable
  // record, and the default is to track: report it rather than claim success.
  if (safeStorageHandle() === null) return false;
  const saved = safeStorageSetChecked(ANALYTICS_OPT_OUT_KEY, optOut ? '1' : '0');
  if (!saved) return false;
  // A choice made here is this account's choice: nothing left to wait for.
  settleAccountRestore();
  applyStoredAnalyticsChoice();
  return true;
}

/**
 * Bring the tracker in line with the stored choice, whether the user just set
 * it here or a cloud restore brought it from another device: an opt-out turns
 * Umami off and drops queued calls; an explicit opt-in turns it back on.
 */
function applyStoredAnalyticsChoice(): void {
  if (isAnalyticsOptedOut()) {
    safeStorageSet(UMAMI_DISABLED_KEY, '1');
    pendingUmamiCalls.length = 0;
    return;
  }
  initAnalytics();
  _syncIdentity();
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(ANALYTICS_OPT_IN_EVENT));
}

function onCloudPrefsApplied(event: Event): void {
  const keys = (event as CustomEvent<{ keys?: unknown }>).detail?.keys;
  if (Array.isArray(keys) && keys.includes(ANALYTICS_OPT_OUT_KEY)) applyStoredAnalyticsChoice();
}

/** Append the remembered utm_* params to `raw`, keeping an absolute or
 * relative URL in its original form. Returns `raw` when it cannot be parsed. */
function withLandingUtm(raw: string): string {
  const base = window.location?.origin;
  const wasAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//');
  let parsed: URL;
  try {
    parsed = base ? new URL(raw, base) : new URL(raw);
  } catch {
    return raw;
  }
  for (const [key, value] of getLandingUtm()) parsed.searchParams.set(key, value);
  const out = parsed.toString();
  if (wasAbsolute || !base) return out;
  return out.startsWith(parsed.origin) ? out.slice(parsed.origin.length) || '/' : out;
}

function urlHasUtmSource(raw: string): boolean {
  const query = raw.split('#')[0]!.split('?')[1] ?? '';
  return new URLSearchParams(query).has('utm_source');
}

/** Umami `data-before-send` hook: on the first pageview, re-attach the
 * landing utm_* values when the payload url lost them, then strip the shared
 * sensitive-param list from the payload's url and referrer. Pageviews arrive
 * as `type === 'event'` with no `name`; custom events carry a name. The first
 * pageview consumes the re-attach whether or not it needed it, so later
 * in-app navigations do not keep claiming the campaign. Returns the payload
 * itself when clean. */
function redactUmamiPayload(type: string, payload: unknown): unknown {
  // Returning nothing makes the tracker drop the send (pageviews included).
  if (isAnalyticsOptedOut() || accountRestoreHold) return null;
  if (!payload || typeof payload !== 'object') return payload;
  const record = payload as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  if (type === 'event' && !record.name && consumeLandingUtmPageview()) {
    const url = record.url;
    if (getLandingUtm().length > 0 && typeof url === 'string' && !urlHasUtmSource(url)) {
      const attached = withLandingUtm(url);
      if (attached !== url) {
        next = { ...record, url: attached };
      }
    }
  }
  for (const field of ['url', 'referrer'] as const) {
    const raw = (next ?? record)[field];
    if (typeof raw !== 'string') continue;
    const redacted = redactSensitiveUrl(raw, window.location?.origin);
    if (redacted !== raw) {
      next ??= { ...record };
      next[field] = redacted;
    }
  }
  return next ?? payload;
}
const UMAMI_LOAD_ATTEMPT_LIMIT = 2;
const UMAMI_LOAD_RETRY_DELAY_MS = 5_000;
const UMAMI_IDENTIFY_RETRY_LIMIT = 2;
const UMAMI_IDENTIFY_RETRY_BASE_DELAY_MS = 1_000;
const UMAMI_TRACK_RETRY_LIMIT = 2;
const CRITICAL_TRACK_EVENTS = new Set<UmamiEvent>([
  'dashboard-first-interaction',
  'checkout-start',
  'checkout-handoff',
  'checkout-hosted-return',
  'checkout-success',
  'checkout-failed',
  'mission-returned-after-purchase',
]);

type QueuedUmamiCall =
  | { kind: 'track'; event: UmamiEvent; data?: Record<string, unknown>; retryAttempt?: number }
  | {
      kind: 'identify';
      data: Record<string, unknown>;
      revision: number;
      retryAttempt: number;
    };
type IdentifyCall = Extract<QueuedUmamiCall, { kind: 'identify' }>;

const pendingUmamiCalls: QueuedUmamiCall[] = [];
const sentAnalystDiscoveryKeys = new Set<string>();
let umamiLoadScheduled = false;
let umamiLoadStarted = false;
let umamiLoadAttempts = 0;
let latestIdentityRevision = 0;
let identifyRetryTimer: ReturnType<typeof setTimeout> | null = null;
let identifyInFlight = false;
let pendingIdentityCall: IdentifyCall | null = null;
let identifyDeliveryGeneration = 0;
let trackRetryGeneration = 0;

// ---------------------------------------------------------------------------
// Type-safe event catalog — every event name lives here.
// Typo in an event string = compile error.
// ---------------------------------------------------------------------------

const EVENTS = {
  // Search
  'search-open': true,
  'search-used': true,
  'search-result-selected': true,
  // Country / map
  'country-selected': true,
  'country-brief-opened': true,
  'map-layer-toggle': true,
  // Panels
  'panel-toggle': true,
  'layout-customize': true,
  // Settings
  'settings-open': true,
  'variant-switch': true,
  'dashboard-first-interaction': true,
  'theme-changed': true,
  'language-change': true,
  'feature-toggle': true,
  // News
  'news-sort-toggle': true,
  'news-summarize': true,
  'live-news-fullscreen': true,
  'live-media-idle-stopped': true,
  'live-media-idle-notice-action': true,
  'live-video-attempt-failed': true,
  'live-video-tap-to-play': true,
  'live-video-signal-missing': true,
  'live-video-resolved-applied': true,
  // Webcams
  'webcam-selected': true,
  'webcam-region-filter': true,
  'webcam-fullscreen': true,
  // Downloads / banners
  'download-clicked': true,
  'pwa-install-entry-shown': true,
  'pwa-install-clicked': true,
  'pwa-install-outcome': true,
  'pwa-installed': true,
  'pwa-ios-sheet-opened': true,
  'critical-banner': true,
  // AI widget
  'widget-ai-open': true,
  'widget-ai-generate': true,
  'widget-ai-success': true,
  // WM Analyst dashboard control & usage (#11508)
  'analyst-control-action': true,
  'analyst-question-sent': true,
  'analyst-question-result': true,
  'analyst-entry-click': true,
  'analyst-discovery-available': true,
  'analyst-entry-result': true,
  // MCP
  'mcp-connect-attempt': true,
  'mcp-connect-success': true,
  'mcp-panel-add': true,
  // WebMCP (in-page agent tool surface)
  'webmcp-registered': true,
  'webmcp-registration-failed': true,
  'webmcp-tool-invoked': true,
  // Route Explorer
  'route-explorer:opened': true,
  'route-explorer:query': true,
  'route-explorer:tab-switch': true,
  'route-explorer:alternative-selected': true,
  'route-explorer:impact-viewed': true,
  'route-explorer:share-copied': true,
  'route-explorer:free-cta-click': true,
  'route-explorer:closed': true,
  // Auth (wired in PR #1812 — do not remove)
  'sign-in': true,
  'sign-up': true,
  // Sign-up resume funnel (#8577): started once per attempt, resumed after a
  // reload, dismissed by the user; `sign-up` carries `resumed`.
  'sign-up-started': true,
  'sign-up-resumed': true,
  'sign-up-resume-dismissed': true,
  // "New here? Create an account" on Clerk's sign-in code card (#11510):
  // shown once per sign-in attempt, clicked, and completed when the account
  // that signs in next was created after the click. `surface` is dashboard |
  // pro-page: where the card was shown or clicked, and for completed, where
  // the click happened. /pro sends the same names via its tracker.
  'sign-up-escape-shown': true,
  'sign-up-escape-clicked': true,
  'sign-up-escape-completed': true,
  'gate-hit': true,
  'panel-gate-click': true,
  // Free-user Pro strip call to action. Views are gate-hit feature=pro-banner;
  // clicks / views is the strip's click-through. `state` is upgrade | lapsed.
  'pro-banner-click': true,
  // Conversion funnel (#4931, #11507) — pageview → gate-hit → checkout-start →
  // checkout-chooser-shown → checkout-auth-choice → checkout-auth-shown →
  // checkout-success is the end-to-end funnel; the /pro page fires its own
  // events via the raw tracker (separate build, same event names).
  'checkout-handoff': true,
  'checkout-hosted-return': true,
  'checkout-start': true,
  'checkout-chooser-shown': true,
  'checkout-auth-choice': true,
  'checkout-auth-shown': true,
  'checkout-auth-dismissed': true,
  'checkout-auth-open-failed': true,
  'checkout-success': true,
  'checkout-failed': true,
  'checkout-unavailable': true,
  'checkout-entitlement-timeout': true,
  'auth-unavailable': true,
  'content-handoff': true,
  // API outcome telemetry — closed-vocabulary key lifecycle actions only;
  // never include key names, ids, prompts, or request/user data.
  'api-action': true,
  // Settings → AI Agents connect clicks. `client` is the closed catalog id in
  // src/config/mcp-agent-clients.ts, `method` is link | copy.
  'agent-connect': true,
  // Premium entitlement health — a client that believes it is Pro received a
  // server-side denial. This is trend telemetry, never an authorization signal.
  'entitlement-desync': true,
  // Brief — open-rate lift measurement for U10's followed-country bias
  // (followed-countries plan U11). Fired from the dashboard cover card
  // and from the hosted magazine source-link clicks. `followed` flags
  // whether the click target maps to a country the user follows;
  // correlate with non-followed threads to size the bias's effect.
  'brief-thread-open': true,
  // Pro Activation Onboarding funnel (#4771) — day-0 activation interstitial:
  // entered → per-step confirmed/skipped/blocked/failed → exit (with completion
  // state). Names mirror ACTIVATION_EVENTS in @/services/pro-activation-state
  // (the single naming source); this catalog matches those literals.
  // `blocked` is a platform refusal, not a user choice (#5609); `failed`
  // (#5600) is our own write erroring. Both used to land as `skipped`, which is
  // how a day of broken day-0 activations read as user disinterest.
  'pro-activation-entered': true,
  'pro-activation-step-confirmed': true,
  'pro-activation-step-skipped': true,
  'pro-activation-step-blocked': true,
  'pro-activation-step-failed': true,
  'pro-activation-exit': true,
  // Passkey offer funnel. Five events, and the boundaries are load-bearing:
  // `accepted` fires once per MOUNTED offer (not per tap), so a cancel-then-
  // retry does not read as two accepts against one creation and fabricate an
  // abandonment rate. `failed` is terminal-only — retryable outcomes
  // (cancellation, transient/config errors) emit nothing, because they are not
  // outcomes, they are the user still deciding. `dismissed` means a voluntary
  // rejection ONLY; letting a technical failure also emit it would inflate the
  // dismissal guardrail with our own bugs.
  'passkey-offer-shown': true,
  'passkey-offer-accepted': true,
  'passkey-offer-created': true,
  'passkey-offer-failed': true,
  'passkey-offer-dismissed': true,
  // Ask-once GitHub star toast. `starred` means the Star button was clicked and
  // GitHub opened; we cannot see whether the user then starred.
  'github-star-prompt-shown': true,
  'github-star-prompt-starred': true,
  'github-star-prompt-dismissed': true,
  // Mission conversion funnel (ONBOARDING_STRATEGY.md, plan 2026-08-30-001).
  // Picker -> selection -> panel views -> preview -> attributed checkout.
  // `panel-viewed` is global (the funnel needs a denominator) but deduped per
  // panel per tab session inside trackPanelView, so volume stays bounded.
  // The pro-preview-* and mission-returned-after-purchase names are pinned
  // here from Release 0 so dashboards can be built before Release 1 emits
  // them; their emission sites land with the preview component.
  'mission-picker-shown': true,
  'mission-picker-dismissed': true,
  'mission-selected': true,
  'panel-viewed': true,
  'pro-preview-invitation': true,
  'pro-preview-signin': true,
  'pro-preview-viewed': true,
  'pro-preview-cta': true,
  'pro-preview-dismissed': true,
  'mission-returned-after-purchase': true,
  // About-you questionnaire (plan 2026-11-02-001). Carries the surface, the
  // card mode, and the question id, never the answer or the free text.
  'about-you-shown': true,
  'about-you-answered': true,
  'about-you-skipped': true,
  // A digest request failed but news was still on screen (retained or saved
  // copy, or a retry that recovered). Carries outcome, failure kind and
  // variant only. A failure that left empty panels goes to Sentry instead.
  'news-digest-degraded': true,
  // Demand readout for server-side playback (#11410). Once per page load per
  // action: the metric is the share of sessions that ever take it. Playback
  // `action` is open | step | live (open carries a banded local snapshot
  // count); country history `action` is window-change (days) | date-select.
  // The history upsell click is its own event carrying `allowedDays`, so it
  // can ride the durable pending-conversion replay across the /pro
  // navigation. Never a country code or a date.
  'playback-action': true,
  'country-history-action': true,
  'country-history-upsell-click': true,
  // Earned anonymous soft-wall funnel (#12148). Carries only the closed
  // trigger enum, never a country code, user id, or email.
  'soft-wall-shown': true,
  'soft-wall-cta': true,
  'soft-wall-dismissed': true,
  'soft-wall-signup': true,
} as const;

export type UmamiEvent = keyof typeof EVENTS;

/**
 * Durable-delivery contract for the terminal funnel events.
 *
 * #4934 round-2 F2: the marker written by trackCheckoutSuccess clears only once
 * the event actually reached the collector, so a page reload that races the
 * deferred queue replays instead of dropping it.
 * #4934 round-6: the /pro handoff marker clears only for a REPLAYED
 * checkout-start — a live dashboard checkout-start proves nothing about queued
 * replays.
 *
 * Both invariants now key off a confirmed collector receipt rather than "track()
 * returned without throwing".
 */
/**
 * Whether a completed write settles a durable checkout marker.
 *
 * The question is only ever "could this have committed a row?", because that is
 * what makes a boot replay a DUPLICATE rather than a recovery:
 *
 * - delivered (no failure)        -> settled.
 * - an HTTP failure we will not retry (500/502/504, and #4183's P2002) -> the
 *   origin engaged the request and may have written the event row before
 *   failing. The in-page retry already refuses to re-send it for exactly that
 *   reason; leaving the marker armed would let the next boot re-send it anyway.
 * - a RACED failure -> the transport ignored our abort, so the collector
 *   transport released its serialized slot while the request was still on the
 *   wire (#6288). It may commit at any moment. `isRetryableCollectorFailure`
 *   already refuses to re-send it in-page for that reason, and the boot replay
 *   is the second door onto the same duplicate — so it settles too.
 * - queue-overflow / missing-receipt / network / timeout -> no row can exist
 *   (never dispatched, or accepted-and-discarded, or answered by nothing after
 *   a cancellation the transport honored), so the marker must survive and
 *   replay. These are recoveries, not duplicates.
 */
function isDurableMarkerResolved(failure: CollectorOutcome['failure']): boolean {
  if (failure === null) return true;
  // Checked BEFORE the `kind` gate: a raced failure is a `timeout`, which the
  // rule below would otherwise treat as "never answered, safe to replay".
  if (failure.raced) return true;
  if (failure.kind !== 'http') return false;
  return !isRetryableCollectorFailure(failure);
}

function handleCollectorOutcome(outcome: CollectorOutcome): void {
  if (outcome.requestType !== 'event') return;

  // A session_data uniqueness conflict is NOT a lost event. Umami writes the
  // event row in saveEvent() and only then upserts session_data, so #4183's
  // P2002 means the event committed and the follow-up metadata write lost a
  // race. Treating it as undelivered would replay the conversion on every boot
  // for the life of the tab — the duplicate the no-retry policy exists to stop.
  //
  // The same reasoning generalises to the rest of the HTTP failures the retry
  // policy refuses to re-send in-page: a 502/504 (or a 500 whose body carried no
  // Prisma metadata to recognise) reached the origin and may have committed the
  // row, so leaving the marker armed would let the boot replay smuggle the event
  // back in and duplicate the conversion isRetryableCollectorFailure declined to
  // risk.
  //
  // It does NOT generalise past that, which is why isDurableMarkerResolved keys
  // off `kind === 'http'` and not off retryability. A queue-overflow, a network
  // error, a timeout, and a receiptless 200 (including a bot-filtered one) all
  // leave no row behind — never dispatched, never answered, or accepted and
  // discarded — so for those the marker must SURVIVE and replay. That replay is
  // a recovery, not a duplicate.
  if (!isDurableMarkerResolved(outcome.failure)) return;

  if (outcome.eventName === 'checkout-success') clearPendingCheckoutSuccessMarker();
  if (outcome.eventName === 'dashboard-first-interaction') settleDashboardFirstInteraction();
  if (outcome.eventName === 'mission-returned-after-purchase') settleMissionReturnDelivery();
  if ((outcome.eventName === 'checkout-start' || outcome.eventName === 'checkout-handoff') && isReplayedProEvent(outcome.requestBody)) {
    noteProFunnelReplayDelivered();
    return;
  }
  if (
    outcome.eventName === 'checkout-handoff'
    || outcome.eventName === 'checkout-hosted-return'
    || outcome.eventName === 'checkout-start'
    || outcome.eventName === 'checkout-failed'
    || outcome.eventName === 'pro-banner-click'
    || outcome.eventName === 'country-history-upsell-click'
  ) {
    forgetPendingConversion(outcome.eventName);
  }
}

configureCollectorTransport({
  endpoint: UMAMI_COLLECTOR_ENDPOINT,
  healthEndpoint: '/api/analytics-health',
  isCriticalEvent: (name) => CRITICAL_TRACK_EVENTS.has(name as UmamiEvent),
  onOutcome: handleCollectorOutcome,
});

function isReplayedProEvent(requestBody: string | undefined): boolean {
  if (typeof requestBody !== 'string') return false;
  try {
    const body = JSON.parse(requestBody) as { payload?: { data?: { replayed?: unknown; surface?: unknown } } };
    const data = body?.payload?.data;
    return data?.replayed === true && (data.surface === 'pro-page' || data.surface === 'pro-resume');
  } catch {
    // A malformed tracker body cannot be a confirmed replay.
    return false;
  }
}

function queueUmamiCall(call: QueuedUmamiCall): void {
  if (isAnalyticsOptedOut()) return;
  // Identity is a latest-snapshot write, not an append-only event. Auth and
  // billing can both publish before the deferred tracker loads; replaying every
  // intermediate snapshot concurrently is both wasteful and the trigger for
  // Umami #4183's sessionData race. Keep only the newest queued identity.
  if (call.kind === 'identify') {
    for (let index = pendingUmamiCalls.length - 1; index >= 0; index -= 1) {
      if (pendingUmamiCalls[index]?.kind === 'identify') {
        pendingUmamiCalls.splice(index, 1);
      }
    }
  }
  if (pendingUmamiCalls.length >= UMAMI_QUEUE_LIMIT) {
    pendingUmamiCalls.shift();
  }
  pendingUmamiCalls.push(call);
}

function analystDiscoveryKey(call: QueuedUmamiCall): string | undefined {
  if (call.kind === 'track' && call.event === 'analyst-discovery-available') {
    return `${call.data?.tier}:${call.data?.surface}`;
  }
}

function clearScheduledIdentityRetry(): void {
  if (identifyRetryTimer !== null) {
    clearTimeout(identifyRetryTimer);
    identifyRetryTimer = null;
  }
}

function createIdentifyCall(data: Record<string, unknown>): QueuedUmamiCall {
  latestIdentityRevision += 1;
  clearScheduledIdentityRetry();
  return {
    kind: 'identify',
    data,
    revision: latestIdentityRevision,
    retryAttempt: 0,
  };
}

function scheduleIdentityRetry(call: IdentifyCall): void {
  if (call.revision !== latestIdentityRevision) return;
  if (call.retryAttempt >= UMAMI_IDENTIFY_RETRY_LIMIT) return;

  clearScheduledIdentityRetry();
  const generation = identifyDeliveryGeneration;
  const retryCall = {
    ...call,
    retryAttempt: call.retryAttempt + 1,
  };
  const delay = UMAMI_IDENTIFY_RETRY_BASE_DELAY_MS * (2 ** call.retryAttempt);
  identifyRetryTimer = setTimeout(() => {
    identifyRetryTimer = null;
    if (generation !== identifyDeliveryGeneration) return;
    if (retryCall.revision !== latestIdentityRevision) return;
    if (!sendUmamiCall(retryCall)) {
      queueUmamiCall(retryCall);
    }
  }, delay);
}

/**
 * Umami v3.1.0 swallows its own fetch and JSON failures, including HTTP 500s,
 * so its public tracker promises do not tell us whether the collector accepted
 * a write. The installed transport gate reports the real outcome of the beacon
 * the tracker issues; `observeCollectorDelivery` attributes that outcome to
 * this call WITHOUT wrapping `window.fetch` a second time.
 *
 * `observed: false` means no collector write was attributed — the gate is not
 * installed, or the tracker deferred its beacon past the synchronous window.
 * That is an ABSENCE of signal, never a success.
 */
function invokeWithDelivery(
  invoke: () => unknown,
  requestType: 'event' | 'identify',
): { observed: boolean; result: unknown } {
  return observeCollectorDelivery(invoke, requestType);
}

function finishIdentityDelivery(call: IdentifyCall, generation: number, error?: unknown): void {
  if (generation !== identifyDeliveryGeneration) return;

  identifyInFlight = false;
  const nextCall = pendingIdentityCall;
  pendingIdentityCall = null;
  if (nextCall) {
    if (!sendUmamiCall(nextCall)) {
      queueUmamiCall(nextCall);
    }
    return;
  }
  // Identity is an idempotent latest-snapshot write, so it uses the broader
  // retry policy that still covers HTTP 500 — the failure #5715 was opened for.
  // The narrow conversion policy (which excludes 500) exists to avoid
  // double-counting an append-only event and does not apply here.
  if (error && isRetryableIdentityFailure(collectorFailureFromError(error))) {
    scheduleIdentityRetry(call);
  }
}

function sendIdentityCall(
  call: IdentifyCall,
  umami: NonNullable<Window['umami']>,
): boolean {
  // Umami stores each identity field independently with an update-then-create
  // sequence. Keep a single collector write active and retain only the latest
  // snapshot received during that write so auth and billing cannot race the
  // same sessionData key.
  if (identifyInFlight) {
    pendingIdentityCall = call;
    return true;
  }

  identifyInFlight = true;
  const generation = identifyDeliveryGeneration;
  try {
    const { result } = invokeWithDelivery(() => umami.identify(call.data), 'identify');
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      void Promise.resolve(result).then(
        () => finishIdentityDelivery(call, generation),
        (error) => finishIdentityDelivery(call, generation, error),
      );
    } else {
      finishIdentityDelivery(call, generation);
    }
  } catch (error) {
    finishIdentityDelivery(call, generation, error);
  }
  return true;
}

function scheduleTrackRetry(call: Extract<QueuedUmamiCall, { kind: 'track' }>, error: unknown): void {
  const failure = collectorFailureFromError(error);
  if (!isRetryableCollectorFailure(failure)) return;
  const retryAttempt = call.retryAttempt ?? 0;
  if (retryAttempt >= UMAMI_TRACK_RETRY_LIMIT) return;

  const generation = trackRetryGeneration;
  const retryCall = { ...call, retryAttempt: retryAttempt + 1 };
  const delay = UMAMI_IDENTIFY_RETRY_BASE_DELAY_MS * (2 ** retryAttempt);
  setTimeout(() => {
    if (generation !== trackRetryGeneration) return;
    if (!sendUmamiCall(retryCall)) queueUmamiCall(retryCall);
  }, delay);
}

/**
 * Fallback for when no delivery signal exists for a critical event — the gate
 * could not be installed (non-writable `window.fetch`), or a test double /
 * alternate tracker issued no observable beacon. Without this the durable
 * marker would never clear and the conversion would replay on every reload for
 * the life of the tab.
 *
 * This deliberately preserves the pre-gate contract rather than claiming a
 * richer one: #4934 round-6's rule that only a REPLAYED checkout-start clears
 * the /pro handoff still holds here.
 */
function clearUnobservableCriticalMarker(call: Extract<QueuedUmamiCall, { kind: 'track' }>): void {
  if (call.event === 'dashboard-first-interaction') settleDashboardFirstInteraction();
  if (call.event === 'checkout-success') clearPendingCheckoutSuccessMarker();
  if (call.event === 'mission-returned-after-purchase') settleMissionReturnDelivery();
  if ((call.event === 'checkout-start' || call.event === 'checkout-handoff') && call.data?.replayed === true
      && (call.data.surface === 'pro-page' || call.data.surface === 'pro-resume')) {
    noteProFunnelReplayDelivered();
  } else if (call.event === 'checkout-handoff' || call.event === 'checkout-hosted-return') {
    forgetPendingConversion(call.event);
  }
}

function sendUmamiCall(call: QueuedUmamiCall): boolean {
  // Report it handled so callers do not queue it for later.
  if (isAnalyticsOptedOut()) return true;
  // A newly signed-in account's opt-out may still be on its way: queue.
  if (accountRestoreHold) return false;
  if (typeof window === 'undefined') return false;
  const umami = window.umami;
  if (!umami) return false;
  installCollectorFetchGate();
  if (call.kind === 'identify') {
    return sendIdentityCall(call, umami);
  }
  try {
    const critical = CRITICAL_TRACK_EVENTS.has(call.event);
    if (!critical) {
      const result: unknown = umami.track(call.event, call.data);
      if (result && typeof (result as { catch?: unknown }).catch === 'function') {
        void (result as Promise<unknown>).catch(() => {});
      }
      const discoveryKey = analystDiscoveryKey(call);
      if (discoveryKey !== undefined) sentAnalystDiscoveryKeys.add(discoveryKey);
      return true;
    }

    const { observed, result } = invokeWithDelivery(
      () => umami.track(call.event, call.data),
      'event',
    );
    if (observed) {
      // The gate owns marker clearing for observed writes (handleCollectorOutcome).
      void Promise.resolve(result).then(
        () => {},
        (error) => scheduleTrackRetry(call, error),
      );
      return true;
    }

    // No delivery signal for a critical event. Drain any tracker promise so it
    // cannot surface as an unhandled rejection, then fall back.
    if (result && typeof (result as { catch?: unknown }).catch === 'function') {
      void (result as Promise<unknown>).catch(() => {});
    }
    clearUnobservableCriticalMarker(call);
    return true;
  } catch {
    return false;
  }
}

function flushPendingUmamiCalls(): void {
  if (pendingUmamiCalls.length === 0 || accountRestoreHold) return;
  if (typeof window === 'undefined' || !window.umami) return;
  installCollectorFetchGate();
  const calls = pendingUmamiCalls.splice(0, pendingUmamiCalls.length);
  for (const call of calls) sendUmamiCall(call);
}

function loadUmamiScript(): void {
  if (umamiLoadStarted || typeof document === 'undefined') return;
  if (accountRestoreGateEnabled && !accountRestoreGateOpen) {
    umamiLoadDeferred = true;
    startAccountRestoreCap();
    return;
  }
  if (isAnalyticsOptedOut()) {
    // The choice arrived while the load was waiting: keep the tracker off, and
    // let a later opt-in schedule the load again.
    safeStorageSet(UMAMI_DISABLED_KEY, '1');
    umamiLoadScheduled = false;
    return;
  }
  installCollectorFetchGate();
  const existing = document.querySelector<HTMLScriptElement>(`script[src="${UMAMI_SCRIPT_SRC}"]`);
  if (existing) {
    // A script tag already exists (e.g. re-entry after a soft navigation).
    // Mark load as started so the guard above short-circuits future calls.
    // If Umami already initialised, flush now; otherwise wait for its load
    // event. Flushing unconditionally before window.umami is set is a no-op
    // and a dead {once:true} listener if load already fired.
    umamiLoadStarted = true;
    if (typeof window !== 'undefined' && window.umami) {
      flushPendingUmamiCalls();
    } else {
      existing.addEventListener('load', flushPendingUmamiCalls, { once: true });
    }
    return;
  }

  umamiLoadStarted = true;
  umamiLoadAttempts += 1;
  const script = document.createElement('script');
  script.async = true;
  script.src = UMAMI_SCRIPT_SRC;
  script.dataset.websiteId = UMAMI_WEBSITE_ID;
  script.dataset.domains = UMAMI_DOMAINS;
  // Deferred consumers keep invite, checkout, referral, and Clerk params in
  // the live URL until they read them; Umami payloads must not copy those.
  // Redact per payload rather than data-exclude-search, which would also
  // drop the utm_* params campaign attribution reads.
  (window as unknown as Record<string, unknown>)[UMAMI_BEFORE_SEND_HOOK] = redactUmamiPayload;
  script.dataset.beforeSend = UMAMI_BEFORE_SEND_HOOK;
  script.addEventListener('load', flushPendingUmamiCalls, { once: true });
  script.addEventListener('error', () => {
    umamiLoadStarted = false;
    script.remove();
    if (umamiLoadAttempts < UMAMI_LOAD_ATTEMPT_LIMIT) {
      setTimeout(loadUmamiScript, UMAMI_LOAD_RETRY_DELAY_MS);
    }
  }, { once: true });
  document.head.appendChild(script);
}

/** Type-safe Umami wrapper. Safe to call even if the script hasn't loaded. */
export function track(event: UmamiEvent, data?: Record<string, unknown>): void {
  if (event === 'checkout-start' || event === 'checkout-success' || event === 'variant-switch') {
    const viewport = data?.replayed === true && isViewportBand(data.vw)
      ? { vw: data.vw }
      : viewportAnalyticsFields();
    data = { ...data, ...viewport };
  }
  const enrichedData = withFunnelLandingPageFamily(event, data);
  if (!sendUmamiCall({ kind: 'track', event, data: enrichedData })) {
    queueUmamiCall({ kind: 'track', event, data: enrichedData });
  }
}

/**
 * Sends a deliberately closed telemetry payload without automatic content
 * attribution. Agent search uses this path because #6212 permits only its
 * explicit tool/outcome and aggregate search fields.
 */
export function trackPrivacyRestricted(
  event: UmamiEvent,
  data?: Record<string, unknown>,
): void {
  if (!sendUmamiCall({ kind: 'track', event, data })) {
    queueUmamiCall({ kind: 'track', event, data });
  }
}

/** Fire once for a freshly captured content landing, not on every reload. */
export function trackContentHandoff(): void {
  const attribution = getContentAttributionForAnalytics();
  if (!attribution) return;
  track('content-handoff', getContentAttributionAnalyticsFields(attribution));
}

/**
 * Self-hosted builds set VITE_ANALYTICS_ENABLED=false to keep the Umami
 * script off the page (#11477). Read per call so tests can stub the env.
 */
function isAnalyticsBuildEnabled(): boolean {
  return typeof import.meta.env === 'undefined' || import.meta.env.VITE_ANALYTICS_ENABLED !== 'false';
}

// ---------------------------------------------------------------------------
// Account restore gate. On a device that has never stored the opt-out, a
// signed-in account's choice arrives with its cloud preferences, after the
// page has started. The dashboard asks initAnalytics to hold the tracker until
// the visitor is known to be signed out, or the signed-in account's restore
// has succeeded, so a restored opt-out applies before anything is sent. A
// restore that fails or never reports back keeps a signed-in account's
// tracking off (its choice is unknown) and drops queued events; sign-out, a
// later successful restore or a choice made on this device releases it. The
// cap only opens the gate when auth itself never resolves.
// ---------------------------------------------------------------------------

const ACCOUNT_RESTORE_MAX_WAIT_MS = 20_000;
let accountRestoreGateEnabled = false;
let accountRestoreGateOpen = false;
let accountRestoreUserId: string | null = null;
let umamiLoadDeferred = false;
let accountRestoreTimer: ReturnType<typeof setTimeout> | null = null;
const accountRestoreWaiters: Array<() => void> = [];
// After the gate opens, an account that signs in on the same page holds sends
// until its own restore settles. `accountRestoreSettledUserId` is the account
// (null: signed out) whose choice is already in local storage.
let accountRestoreHold = false;
let accountRestoreSettledUserId: string | null = null;

/** True while a newly signed-in account's opt-out may still be arriving. */
export function isAnalyticsHeldForAccountRestore(): boolean {
  return accountRestoreHold;
}

function onAccountRestoreCap(): void {
  accountRestoreTimer = null;
  if (!accountRestoreGateOpen && accountRestoreUserId === null) {
    // Auth never reported a signed-in account: no account choice to wait for.
    openAccountRestoreGate();
    return;
  }
  // A signed-in account whose choice has not arrived: keep tracking off.
  dropQueuedEvents();
}

/**
 * Drop events queued while an account's choice is unknown. The latest identity
 * snapshot stays queued: it leaves only once a release allows sending, and a
 * release into an opt-out drops it too.
 */
function dropQueuedEvents(): void {
  for (let index = pendingUmamiCalls.length - 1; index >= 0; index -= 1) {
    if (pendingUmamiCalls[index]?.kind !== 'identify') pendingUmamiCalls.splice(index, 1);
  }
}

function startAccountRestoreCap(): void {
  if (accountRestoreTimer === null) {
    accountRestoreTimer = setTimeout(onAccountRestoreCap, ACCOUNT_RESTORE_MAX_WAIT_MS);
  }
}

function releaseAccountRestoreHold(): void {
  if (accountRestoreTimer !== null) clearTimeout(accountRestoreTimer);
  accountRestoreTimer = null;
  accountRestoreSettledUserId = accountRestoreUserId;
  if (!accountRestoreHold) return;
  accountRestoreHold = false;
  if (isAnalyticsOptedOut()) pendingUmamiCalls.length = 0;
  else flushPendingUmamiCalls();
}

/**
 * Resolves once the account-restore gate opens (at once when no gate is set),
 * so other analytics vendors start no earlier than Umami does.
 */
export function whenAccountRestoreSettled(): Promise<void> {
  if (!accountRestoreGateEnabled || accountRestoreGateOpen) return Promise.resolve();
  startAccountRestoreCap();
  return new Promise((resolve) => { accountRestoreWaiters.push(resolve); });
}

function openAccountRestoreGate(): void {
  if (accountRestoreGateOpen) return;
  accountRestoreGateOpen = true;
  if (accountRestoreTimer !== null) clearTimeout(accountRestoreTimer);
  accountRestoreTimer = null;
  accountRestoreSettledUserId = accountRestoreUserId;
  for (const resolve of accountRestoreWaiters.splice(0)) resolve();
  if (umamiLoadDeferred) {
    umamiLoadDeferred = false;
    // Same path as initAnalytics: never reach the collector fetch gate inline.
    scheduleAfterFirstPaint(loadUmamiScript, 0);
  }
}

function onAccountRestoreAuth(state: AuthSession): void {
  if (!accountRestoreGateEnabled || state.isPending) return;
  const userId = state.user?.id ?? null;
  if (accountRestoreGateOpen && userId === accountRestoreUserId) return;
  // Leaving an account whose choice never reached this device: what it queued
  // (its identity included) must not go out under the next state.
  if (
    userId !== accountRestoreUserId
    && accountRestoreUserId !== null
    && accountRestoreUserId !== accountRestoreSettledUserId
  ) {
    pendingUmamiCalls.length = 0;
  }
  accountRestoreUserId = userId;
  if (!accountRestoreGateOpen) {
    if (userId === null) openAccountRestoreGate();
    return;
  }
  if (userId === null || userId === accountRestoreSettledUserId) {
    // Signed out, or back to an account whose choice is already here.
    releaseAccountRestoreHold();
    return;
  }
  accountRestoreHold = true;
  startAccountRestoreCap();
}

function onAccountRestoreFinished(event: Event): void {
  const detail = (event as CustomEvent<{ accountId?: string; outcome?: string }>).detail;
  const accountId = detail?.accountId;
  if (!accountId || accountId !== accountRestoreUserId) return;
  if (detail?.outcome === 'error') {
    // The account's choice may not have reached this device. Stay held.
    dropQueuedEvents();
    return;
  }
  settleAccountRestore();
}

/** The current account's choice is on this device: open the gate or end the hold. */
function settleAccountRestore(): void {
  if (accountRestoreGateEnabled && !accountRestoreGateOpen) openAccountRestoreGate();
  else releaseAccountRestoreHold();
}

export function initAnalytics(options: { waitForAccountRestore?: boolean } = {}): void {
  if (!isAnalyticsBuildEnabled()) return;
  if (options.waitForAccountRestore && !accountRestoreGateEnabled && !accountRestoreGateOpen) {
    accountRestoreGateEnabled = true;
  }
  if (isAnalyticsOptedOut()) {
    // Keep a flag synced from another device effective for Umami's own check.
    safeStorageSet(UMAMI_DISABLED_KEY, '1');
    return;
  }
  // An explicit opt-in (from another device too) lifts our earlier Umami flag.
  if (safeStorageGet(ANALYTICS_OPT_OUT_KEY) === '0') safeStorageRemove(UMAMI_DISABLED_KEY);
  if (umamiLoadScheduled || typeof window === 'undefined' || typeof document === 'undefined') return;
  umamiLoadScheduled = true;
  scheduleAfterFirstPaint(loadUmamiScript, 3000);
}

// ---------------------------------------------------------------------------
// User identity — call after auth state resolves so Umami can segment events
// by user/plan. Safe to call before Umami script loads.
// ---------------------------------------------------------------------------

export function identifyUser(
  userId: string,
  plan: string,
  subStatus?: SubscriptionInfo['status'] | null,
  planKey?: string | null,
): void {
  const data = {
    userId,
    plan,
    ...(subStatus != null && { subStatus }),
    ...(planKey != null && { planKey }),
  };
  const call = createIdentifyCall(data);
  if (!sendUmamiCall(call)) {
    queueUmamiCall(call);
  }
}

export function clearIdentity(): void {
  const call = createIdentifyCall({});
  if (!sendUmamiCall(call)) {
    queueUmamiCall(call);
  }
}

let _unsubAuth: (() => void) | null = null;
let _unsubBilling: (() => void) | null = null;

// Cached latest values so either subscription firing can re-identify with full data
let _lastAuth: AuthSession | null = null;
let _lastSub: SubscriptionInfo | null = null;

function _syncIdentity(): void {
  const user = _lastAuth?.user;
  if (user) {
    identifyUser(user.id, user.role, _lastSub?.status ?? null, _lastSub?.planKey ?? null);
  } else {
    _lastSub = null;
    clearIdentity();
  }
}

/**
 * Call once after initAuthState() to keep Umami identity in sync with
 * the authenticated user and their subscription status.
 * Re-entrant safe: subsequent calls are no-ops.
 */
export function initAuthAnalytics(): void {
  if (_unsubAuth) return;
  registerSignInEscapeFunnel({ shown: trackSignUpEscapeShown, clicked: trackSignUpEscapeClicked });

  if (typeof window !== 'undefined') {
    window.addEventListener(CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT, onAccountRestoreFinished);
    window.addEventListener(CLOUD_PREFS_APPLIED_EVENT, onCloudPrefsApplied);
  }
  _unsubAuth = subscribeAuthState((state) => {
    onAccountRestoreAuth(state);
    const prevUserId = _lastAuth?.user?.id ?? null;
    const nextUserId = state.user?.id ?? null;
    if (prevUserId !== nextUserId) {
      _lastSub = null;
      if (nextUserId !== null) trackSignUpEscapeSignedIn(getClerkUserCreatedAt());
      // Detect a genuine sign-UP (not a sign-in). Null→non-null id transition
      // plus a createdAt within FRESH_SIGNUP_WINDOW_MS of now means Clerk
      // just created this account. Firing trackSignUp on the button click
      // would conflate "opened the sign-up modal" with "completed the flow";
      // gating on createdAt freshness captures the successful-completion
      // signal we actually want to measure.
      //
      // Durable fire-once guard: `_lastAuth` resets to null on every page
      // load, so without a persisted marker the null→user transition looks
      // identical on the completion reload and on any reload within the
      // 60s freshness window. We'd re-fire trackSignUp on every tab
      // refresh until createdAt ages out, inflating the signup count.
      // sessionStorage scopes the marker to the browser tab — tight enough
      // that re-install / new session reliably re-counts, wide enough that
      // a reload mid-signup doesn't double-count.
      if (
        nextUserId !== null &&
        !hasTrackedSignupInSession(nextUserId) &&
        isLikelyFreshSignup(prevUserId, nextUserId, getClerkUserCreatedAt(), Date.now())
      ) {
        trackSignUp('clerk', { resumed: consumeSignUpResumed() });
        markSignupTrackedInSession(nextUserId);
      }
    }
    _lastAuth = state;
    _syncIdentity();
  });

  _unsubBilling = onSubscriptionChange((sub) => {
    _lastSub = sub;
    _syncIdentity();
  });
}

/** Tear down auth + billing listeners. Symmetric with initAuthAnalytics(). */
export function destroyAuthAnalytics(): void {
  if (typeof window !== 'undefined') {
    window.removeEventListener(CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT, onAccountRestoreFinished);
    window.removeEventListener(CLOUD_PREFS_APPLIED_EVENT, onCloudPrefsApplied);
  }
  _unsubAuth?.();
  _unsubBilling?.();
  _unsubAuth = null;
  _unsubBilling = null;
  _lastAuth = null;
  _lastSub = null;
  clearIdentity();
}

// ---------------------------------------------------------------------------
// Auth events
// ---------------------------------------------------------------------------

export function trackSignIn(method: string): void {
  track('sign-in', { method });
}

export function trackSignUp(method: string, opts?: { resumed?: boolean }): void {
  track('sign-up', { method, resumed: opts?.resumed === true });
}

/**
 * Sign-up funnel: started -> (resumed) -> sign-up. Abandonment is
 * started minus sign-up; resume effectiveness is sign-up{resumed} over resumed.
 * `started` fires once per attempt id (the resume service keeps the marker),
 * so a reload mid-attempt does not count a second start.
 */
export function trackSignUpStarted(): void {
  track('sign-up-started');
}

export function trackSignUpResumed(props: { trigger: 'hydration' | 'user'; code: 'live' | 'expired'; sinceBootMs: number }): void {
  track('sign-up-resumed', { trigger: props.trigger, code: props.code, since_boot_ms: props.sinceBootMs });
}

export function trackSignUpResumeDismissed(): void {
  track('sign-up-resume-dismissed');
}

/**
 * Set when the resumed verify card mounts; read and cleared by the completion
 * `sign-up` event on the next page load. localStorage rather than session
 * scope for the same cross-tab reason as `wm-signup-tracked:`.
 */
const SIGNUP_RESUMED_KEY = 'wm-signup-resumed';

export function markSignUpResumed(): void {
  safeStorageSet(SIGNUP_RESUMED_KEY, '1');
}

export function consumeSignUpResumed(): boolean {
  const resumed = safeStorageGet(SIGNUP_RESUMED_KEY) === '1';
  if (resumed) safeStorageRemove(SIGNUP_RESUMED_KEY);
  return resumed;
}

const signUpEscapeFunnel = createSignUpEscapeFunnel({
  surface: 'dashboard',
  track: (event, data) => track(event, data),
  // track() only queues in memory until the Umami script loads; keep the
  // marker until then so an unload cannot drop the completion.
  canDeliver: () => typeof window !== 'undefined' && Boolean(window.umami),
});

export function trackSignUpEscapeShown(signInAttemptId: string | null): void {
  signUpEscapeFunnel.shown(signInAttemptId);
}

export function trackSignUpEscapeClicked(): void {
  signUpEscapeFunnel.clicked();
}

export function trackSignUpEscapeSignedIn(createdAtMs: number | null): void {
  signUpEscapeFunnel.signedIn(createdAtMs);
}

export const ANALYST_TIER_BUCKETS = [
  'pro',
  'business',
  'enterprise',
  'api_key',
  'self_host',
  'free',
  'anonymous',
  'unknown',
] as const;

export type AnalystTierBucket = (typeof ANALYST_TIER_BUCKETS)[number];

const ANALYST_TIER_SET: ReadonlySet<string> = new Set(ANALYST_TIER_BUCKETS);

export const ANALYST_ENTRY_SURFACES = [
  'floating-hud',
  'mobile-strip',
  'command-palette',
  'activation',
] as const;

export type AnalystEntrySurface = (typeof ANALYST_ENTRY_SURFACES)[number];

const ANALYST_ENTRY_SURFACE_SET: ReadonlySet<string> = new Set(ANALYST_ENTRY_SURFACES);

export const ANALYST_ENTRY_ANGLES = [
  'open',
  'situation',
  'risks',
  'markets',
  'conflicts',
  'energy',
  'tech',
  'macro',
  'positive',
] as const;

export type AnalystEntryAngle = (typeof ANALYST_ENTRY_ANGLES)[number];

const ANALYST_ENTRY_ANGLE_SET: ReadonlySet<string> = new Set(ANALYST_ENTRY_ANGLES);

/**
 * Map the current account's plan/grant into a closed-vocabulary tier bucket
 * for WM Analyst telemetry (#11508). Never accepts or derives from prompt text
 * (#5741).
 */
export function bucketAnalystTier(input: {
  planKey?: string | null;
  accessGrant?: string | null;
  hasUser?: boolean;
}): AnalystTierBucket {
  if (input.accessGrant !== 'none') {
    const normalizedPlan = typeof input.planKey === 'string' ? input.planKey.trim().toLowerCase() : '';
    if (normalizedPlan) {
      if (normalizedPlan.includes('enterprise')) return 'enterprise';
      if (normalizedPlan.includes('business')) return 'business';
      if (normalizedPlan.includes('pro') || normalizedPlan.includes('starter') || normalizedPlan.includes('plus')) {
        return 'pro';
      }
    }
  }
  switch (input.accessGrant) {
    case 'api_key':
      return 'api_key';
    case 'self_host_key':
      return 'self_host';
    case 'pro_user':
    case 'auth_role':
      return 'pro';
    default:
      break;
  }
  if (typeof input.hasUser === 'boolean') {
    return input.hasUser ? 'free' : 'anonymous';
  }
  return 'unknown';
}

export function trackAnalystDiscoveryAvailable(
  tier: 'anonymous' | 'free',
  surface: 'mobile-strip' | 'floating-hud',
): void {
  if (isAnalyticsOptedOut()) return;
  if (tier !== 'anonymous' && tier !== 'free') return;
  if (surface !== 'mobile-strip' && surface !== 'floating-hud') return;
  const deviceClass = surface === 'mobile-strip' ? 'mobile' : 'desktop';
  const key = `${tier}:${surface}`;
  // A queued event only suppresses duplicates while it is still in the queue.
  if (sentAnalystDiscoveryKeys.has(key) || pendingUmamiCalls.some((call) => analystDiscoveryKey(call) === key)) return;
  trackPrivacyRestricted('analyst-discovery-available', { tier, deviceClass, surface });
}

export type AnalystAttemptOutcome = 'succeeded' | 'failed' | 'cancelled';

function trackAnalystAttempt(
  startEvent: 'analyst-question-sent' | 'analyst-entry-click',
  resultEvent: 'analyst-question-result' | 'analyst-entry-result',
  dimensions: { tier: string; surface: string; angle?: string },
): (outcome: AnalystAttemptOutcome) => void {
  const crypto = globalThis.crypto;
  const attemptId = crypto?.randomUUID?.()
    ?? (crypto && Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0')).join(''));
  const fields = { ...dimensions, deviceClass: analyticsDeviceClass() };
  if (!attemptId) {
    trackPrivacyRestricted(startEvent, fields);
    return () => {};
  }
  const attempt = { ...fields, attemptId };
  const start = performance.now();
  trackPrivacyRestricted(startEvent, attempt);
  let completed = false;
  return (outcome) => {
    if (completed) return;
    completed = true;
    trackPrivacyRestricted(resultEvent, {
      ...attempt,
      outcome: outcome === 'succeeded' || outcome === 'cancelled' ? outcome : 'failed',
      durationMs: Math.max(0, Math.round(performance.now() - start)),
    });
  };
}

export function trackAnalystQuestionSent(
  tier: AnalystTierBucket | string,
  surface: string = 'grid',
): (outcome: AnalystAttemptOutcome) => void {
  return trackAnalystAttempt('analyst-question-sent', 'analyst-question-result', {
    tier: ANALYST_TIER_SET.has(tier) ? tier : 'unknown',
    surface: ANALYST_ENTRY_SURFACE_SET.has(surface) ? surface : 'grid',
  });
}

export function trackAnalystEntryClick(props: {
  surface: AnalystEntrySurface | string;
  angle: AnalystEntryAngle | string;
  tier: AnalystTierBucket | string;
}): (outcome: AnalystAttemptOutcome) => void {
  const surface: AnalystEntrySurface = ANALYST_ENTRY_SURFACE_SET.has(props.surface)
    ? (props.surface as AnalystEntrySurface)
    : 'floating-hud';
  const angle: AnalystEntryAngle = ANALYST_ENTRY_ANGLE_SET.has(props.angle)
    ? (props.angle as AnalystEntryAngle)
    : 'open';
  const tier: AnalystTierBucket = ANALYST_TIER_SET.has(props.tier)
    ? (props.tier as AnalystTierBucket)
    : 'unknown';
  return trackAnalystAttempt('analyst-entry-click', 'analyst-entry-result', { surface, angle, tier });
}

/**
 * Record WM Analyst dashboard-control lifecycle outcomes.
 * Closed-vocabulary status values support post-release quality metrics:
 *   - Undo rate: `undone` / (`applied` where tier === 'auto_undo')
 *   - Confirm/handoff CTR: (`confirmed` + `applied` where tier !== 'auto_undo') / `proposed`
 */
export function trackAnalystControlAction(
  actionType: string,
  status: string,
  reason?: string,
  tier?: string,
): void {
  track('analyst-control-action', {
    actionType,
    status,
    ...(reason ? { reason } : {}),
    ...(tier ? { tier } : {}),
  });
}

/**
 * Window during which a freshly-observed Clerk `createdAt` is treated
 * as "this user just signed up." 60s is conservative enough to survive
 * network jitter between Clerk's user.created and the client seeing
 * the auth-state transition, while staying tight enough to reject
 * returning-user sign-ins on accounts created weeks ago.
 */
export const FRESH_SIGNUP_WINDOW_MS = 60_000;

/**
 * Pure predicate: was the just-observed auth transition a fresh sign-up?
 *
 * Exported for testability. Do not read Date.now() or Clerk state from
 * inside this function — callers pass both, so tests can pin time and
 * user state.
 */
/**
 * Lower bound for clock skew. A createdAt earlier-than-now by up to
 * this amount is treated as "now" for freshness purposes — tolerates
 * client clocks that lag the server. Bigger negatives (createdAt
 * unrealistically far in the future) are rejected as malformed.
 */
const FRESH_SIGNUP_CLOCK_SKEW_MS = 5_000;

/**
 * localStorage-backed fire-once guard, keyed by user id. Originally used
 * sessionStorage but sessionStorage is per-TAB — a user who signs up and
 * then opens a second tab on the app within the 60s createdAt freshness
 * window would fire a second trackSignUp from that fresh tab's
 * `_lastAuth=null → user` transition. localStorage is shared across
 * tabs in the same browser profile, so once any tab marks the user as
 * tracked, no other tab for the same user will re-fire.
 *
 * Keyed per user id so account switches within the same browser still
 * correctly track each user's first signup (rare but valid). The key
 * never needs to be cleaned up because Clerk user ids are effectively
 * unique forever — a deleted user's key is harmless and the storage
 * footprint is trivial (one byte per user who ever signed up here).
 *
 * Read/write are try/catched because storage throws in private-mode /
 * quota-exceeded / disabled scenarios; we fail open (track, don't
 * persist) rather than swallow signups.
 */
const SIGNUP_TRACKED_KEY_PREFIX = 'wm-signup-tracked:';

export function hasTrackedSignupInSession(userId: string): boolean {
  try {
    return window.localStorage.getItem(SIGNUP_TRACKED_KEY_PREFIX + userId) === '1';
  } catch {
    return false;
  }
}

export function markSignupTrackedInSession(userId: string): void {
  try {
    window.localStorage.setItem(SIGNUP_TRACKED_KEY_PREFIX + userId, '1');
  } catch {
    // Storage unavailable — we'll just risk a single double-count on
    // reload instead of crashing analytics init.
  }
}

export function isLikelyFreshSignup(
  prevUserId: string | null,
  nextUserId: string | null,
  createdAtMs: number | null,
  nowMs: number,
): boolean {
  if (prevUserId !== null) return false;
  if (nextUserId === null) return false;
  if (createdAtMs === null) return false;
  const age = nowMs - createdAtMs;
  // Accept:   -5s  ≤ age ≤ 60s  (brief clock skew tolerance + fresh window)
  // Reject: < -5s (createdAt unrealistically far in the future — malformed)
  //         > 60s (returning user, not a fresh signup)
  return age >= -FRESH_SIGNUP_CLOCK_SKEW_MS && age <= FRESH_SIGNUP_WINDOW_MS;
}

/**
 * Passkey offer funnel.
 *
 * Plain `track()`, deliberately — the same path `trackSignIn`/`trackSignUp`
 * use. These are steps in the same auth lifecycle, so splitting them onto a
 * different tracker would make passkey telemetry inconsistent with the sign-in
 * telemetry beside it for no privacy gain.
 *
 * No user id, email, credential material, or passkey identifier in any payload.
 * That is not a claim of anonymity: `identifyUser()` already attributes every
 * Umami event to the Clerk id, so these are per-user records of a
 * security-posture change and should be treated as such.
 */
export function trackGithubStarPrompt(outcome: 'shown' | 'starred' | 'dismissed'): void {
  track(`github-star-prompt-${outcome}`);
}

export function trackPasskeyOfferShown(): void {
  track('passkey-offer-shown');
}

export function trackPasskeyOfferAccepted(): void {
  track('passkey-offer-accepted');
}

export function trackPasskeyOfferCreated(): void {
  track('passkey-offer-created');
}

/** `reason` is a coarse closed vocabulary — never a raw Clerk error string. */
export function trackPasskeyOfferFailed(reason: string): void {
  track('passkey-offer-failed', { reason });
}

export function trackPasskeyOfferDismissed(): void {
  track('passkey-offer-dismissed');
}

/**
 * Test-only: reset module-level deferred-load state so each test starts from
 * a clean slate. The queue and load guards are module singletons that persist
 * across the shared module import in tests/secondary-startup.test.mts.
 */
export function resetAnalyticsForTesting(): void {
  dashboardInteractionTracked = false;
  resetCollectorTransportForTesting();
  clearScheduledIdentityRetry();
  identifyDeliveryGeneration += 1;
  trackRetryGeneration += 1;
  identifyInFlight = false;
  pendingIdentityCall = null;
  pendingUmamiCalls.length = 0;
  umamiLoadScheduled = false;
  umamiLoadStarted = false;
  umamiLoadAttempts = 0;
  accountRestoreGateEnabled = false;
  accountRestoreGateOpen = false;
  accountRestoreUserId = null;
  umamiLoadDeferred = false;
  if (accountRestoreTimer !== null) clearTimeout(accountRestoreTimer);
  accountRestoreTimer = null;
  accountRestoreWaiters.length = 0;
  accountRestoreHold = false;
  accountRestoreSettledUserId = null;
  latestIdentityRevision = 0;
  proFunnelReplaysAwaitingDelivery = 0;
  sentAnalystDiscoveryKeys.clear();
  layoutCustomizationsSent.clear();
  historyDemandSent.clear();
  resetLandingUtm();
}

export function trackGateHit(feature: string): void {
  track('gate-hit', { feature });
}

export function trackPanelGateClick(panel: string, reason: 'anonymous' | 'free_tier'): void {
  track('panel-gate-click', { panel, reason });
}

// ---------------------------------------------------------------------------
// Conversion funnel (#4931)
// ---------------------------------------------------------------------------

/**
 * Closed product-id vocabulary for analytics (#4934 round-4 F2): the
 * dashboard resume path replays a productId that originally travelled
 * through URL/sessionStorage, so a crafted value must not inject unbounded
 * cardinality into Umami. Unknown ids collapse to 'unknown'; the checkout
 * flow itself still passes the raw id through (backend validates).
 * Auto-fresh: DODO_PRODUCT_IDS is generated from the catalog. Keeping this
 * small allowlist separate means analytics does not pull the checkout config
 * into the post-hydration module graph. (#5165)
 */
const KNOWN_PRODUCT_IDS = DODO_PRODUCT_IDS;

export function bucketProductIdForAnalytics(productId: string): string {
  return KNOWN_PRODUCT_IDS.has(productId) ? productId : 'unknown';
}

/**
 * Fired when a checkout is initiated from the dashboard (any locked-panel
 * CTA, settings upgrade card, banner, etc. — all route through
 * `startCheckout`). `authed: false` marks intent clicks from signed-out
 * users that detour through sign-in before a Dodo session exists;
 * `surface: 'dashboard-resume'` marks the post-sign-in auto-resume
 * re-entry so a signed-out conversion (two events: dashboard/authed:false,
 * then dashboard-resume/authed:true) isn't double-counted as two attempts.
 * The /pro page mirrors this with 'pro-page' / 'pro-resume'.
 */
/**
 * Durable marker for the dashboard conversion events that are NOT covered by
 * the /pro handoff marker.
 *
 * `startCheckout` calls trackCheckoutStart and then immediately
 * `window.location.assign(hostedCheckoutUrl)`, so a bounded in-page retry is
 * destroyed by the very redirect it needs to survive. checkout-failed has the
 * same exposure on a navigation. Entries are dropped once the collector
 * confirms the write, and replayed on the next boot otherwise.
 */
const CONVERSION_PENDING_KEY = 'wm-conversion-pending';
const CONVERSION_PENDING_LIMIT = 5;

type PendingConversion = {
  event: 'checkout-start' | 'checkout-handoff' | 'checkout-hosted-return' | 'checkout-failed' | 'pro-banner-click' | 'country-history-upsell-click';
  data: Record<string, unknown>;
};

function readPendingConversions(): PendingConversion[] {
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(CONVERSION_PENDING_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    const items: unknown = JSON.parse(raw);
    if (!Array.isArray(items)) return [];
    return items.filter((item): item is PendingConversion => {
      if (!item || typeof item !== 'object') return false;
      const { event, data } = item as { event?: unknown; data?: unknown };
      return (event === 'checkout-start' || event === 'checkout-handoff' || event === 'checkout-hosted-return'
        || event === 'checkout-failed' || event === 'pro-banner-click'
        || event === 'country-history-upsell-click')
        && Boolean(data) && typeof data === 'object';
    }).slice(0, CONVERSION_PENDING_LIMIT);
  } catch {
    return [];
  }
}

function writePendingConversions(items: PendingConversion[]): void {
  try {
    if (items.length === 0) window.sessionStorage.removeItem(CONVERSION_PENDING_KEY);
    else window.sessionStorage.setItem(CONVERSION_PENDING_KEY, JSON.stringify(items));
  } catch {
    // Storage denied — fall back to fire-and-hope, matching every other event.
  }
}

function rememberPendingConversion(event: PendingConversion['event'], data: Record<string, unknown>): void {
  const landingPageFamily = withFunnelLandingPageFamily(event, data)?.landingPageFamily;
  const stored = landingPageFamily ? { ...data, landingPageFamily } : data;
  const items = readPendingConversions();
  items.push({ event, data: stored });
  writePendingConversions(items.slice(-CONVERSION_PENDING_LIMIT));
}

/** Drop one stored entry for this event once the collector confirms it. */
function forgetPendingConversion(event: PendingConversion['event']): void {
  const items = readPendingConversions();
  const index = items.findIndex((item) => item.event === event);
  if (index < 0) return;
  items.splice(index, 1);
  writePendingConversions(items);
}

/**
 * Re-queue dashboard conversion events whose delivery was cut off by the Dodo
 * redirect. Entries stay durable until the collector confirms them, so this is
 * a no-op on ordinary boots.
 */
/**
 * Rebuild a stored pending-conversion payload from an allowlist before
 * replaying it. Write-time bucketing does not protect this path — the entry
 * sat in sessionStorage, which a crafted value can reach directly — so the
 * replay re-derives every field: ids through their bucketers, surface
 * restricted to the known union, authed coerced, unknown keys dropped.
 * Mirrors the sanitize-on-read rule the /pro funnel replay already follows.
 */
function sanitizePendingConversionData(
  event: PendingConversion['event'],
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (event === 'checkout-handoff') {
    return {
      surface: 'dashboard', productId: bucketProductIdForAnalytics(String(data.productId ?? '')),
      ...(isViewportBand(data.vw) ? { vw: data.vw } : {}),
    };
  }
  if (event === 'checkout-hosted-return') {
    const outcome = data.outcome;
    return {
      outcome: outcome === 'success' || outcome === 'pending' || outcome === 'failed' ? outcome : 'none',
      providerReferrer: data.providerReferrer === true,
    };
  }
  if (event === 'pro-banner-click') {
    return { state: data.state === 'lapsed' || data.state === 'promo' ? data.state : 'upgrade' };
  }
  if (event === 'country-history-upsell-click') {
    return { allowedDays: data.allowedDays === 90 ? 90 : 7 };
  }
  const landingFamily = canonicalizeLandingPageFamily(data.landingPageFamily);
  if (event === 'checkout-failed') {
    const status = data.status;
    return {
      status: typeof status === 'string' && CHECKOUT_FAILED_STATUSES.has(status) ? status : 'other',
      ...(landingFamily !== 'unknown' ? { landingPageFamily: landingFamily } : {}),
    };
  }
  const out: Record<string, unknown> = {
    productId: bucketProductIdForAnalytics(typeof data.productId === 'string' ? data.productId : ''),
    surface: isCheckoutSurface(data.surface)
      ? data.surface
      : 'dashboard',
    authed: data.authed === true,
  };
  if (typeof data.missionId === 'string') out.missionId = bucketMissionIdForAnalytics(data.missionId);
  if (typeof data.panelKey === 'string') out.panelKey = bucketPanelKeyForAnalytics(data.panelKey);
  if (typeof data.variant === 'string' && isSiteVariant(data.variant)) out.variant = data.variant;
  if (data.deviceClass === 'mobile' || data.deviceClass === 'desktop') out.deviceClass = data.deviceClass;
  if (isViewportBand(data.vw)) out.vw = data.vw;
  if (landingFamily !== 'unknown') out.landingPageFamily = landingFamily;
  return out;
}

/**
 * Return-leg reader (plan U4): the originating mission/panel of the checkout
 * that just completed, straight from the durable pending-conversion entry —
 * read BEFORE the boot replay's collector confirmation can clear it. Values
 * were bucketed at write time and are re-validated by the caller's tracker.
 */
export function peekPendingMissionAttribution(): {
  missionId: string;
  panelKey?: string;
  surface?: string;
} | null {
  // Positional: only the NEWEST checkout-start counts — falling through to
  // older entries would attribute this purchase to an earlier abandoned
  // attempt. Values are re-bucketed on read: this store is attacker-writable
  // (same sanitize-on-read rule as sanitizePendingConversionData).
  const newest = readPendingConversions().reverse().find((item) => item.event === 'checkout-start');
  if (!newest) return null;
  const rawMission = newest.data.missionId;
  if (typeof rawMission !== 'string') return null;
  const missionId = bucketMissionIdForAnalytics(rawMission);
  if (missionId === 'unknown') return null;
  const rawPanel = newest.data.panelKey;
  const panelKey = typeof rawPanel === 'string' ? bucketPanelKeyForAnalytics(rawPanel) : 'unknown';
  const rawSurface = newest.data.surface;
  return {
    missionId,
    ...(panelKey !== 'unknown' ? { panelKey } : {}),
    ...(isCheckoutSurface(rawSurface) ? { surface: rawSurface } : {}),
  };
}

export function replayPendingConversionEvents(): void {
  for (const item of readPendingConversions()) {
    track(item.event, { ...sanitizePendingConversionData(item.event, item.data), replayed: true });
  }
}

export function trackCheckoutStart(
  productId: string,
  authed: boolean,
  surface: CheckoutSurface = 'dashboard',
  attribution?: CheckoutAttribution,
  existingContext?: CheckoutContext,
): CheckoutContext {
  // Seeded with the shared funnel context (variant, deviceClass, ambient
  // missionId) so the baseline read can segment checkout-starts. Semantics of
  // missionId on this event: ambient mission context when the surface is a
  // generic one ('dashboard'), preview-attributed when explicit attribution
  // overrides it below (surface 'mission-preview').
  const funnelFields = missionFunnelFields();
  const parsedContext = parseCheckoutContext(existingContext);
  const context = parsedContext
    ? { ...parsedContext, eventSurface: surface }
    : resolveCheckoutContext({
      surface,
      attribution,
      ambientMissionId: funnelFields.missionId,
    });
  const data: Record<string, unknown> = {
    ...funnelFields,
    ...viewportAnalyticsFields(),
    productId: bucketProductIdForAnalytics(productId),
    surface: context.eventSurface,
    authed,
  };
  if (context.origin.missionId) {
    data.missionId = context.origin.missionId;
  }
  if (context.origin.kind === 'mission-preview') {
    data.panelKey = context.origin.panelKey;
  }
  rememberPendingConversion('checkout-start', data);
  track('checkout-start', data);
  return context;
}

/**
 * The one funnel event that races a reload: checkout-success is tracked on
 * the post-checkout dashboard load, but the entitlement watcher reloads the
 * page the moment Pro lands — often before the deferred Umami queue flushes
 * (#4934 round-2 F2). A sessionStorage marker written at track time and
 * cleared only on actual delivery (see sendUmamiCall) lets the next boot
 * replay the event instead of dropping it. sessionStorage is per-tab, so
 * the replay can't leak across tabs or users.
 */
const CHECKOUT_SUCCESS_PENDING_KEY = 'wm-checkout-success-pending';

function clearPendingCheckoutSuccessMarker(): void {
  try {
    window.sessionStorage.removeItem(CHECKOUT_SUCCESS_PENDING_KEY);
  } catch {
    // Storage unavailable — replay just won't be possible, same as before.
  }
}

/**
 * Fired on the dashboard when a checkout return reconciles as success.
 * `source` distinguishes the full-page return-URL path from the legacy
 * overlay session-flag path (see panel-layout.ts checkout-return wiring).
 */
export function trackCheckoutSuccess(source: 'url-return' | 'overlay-flag'): void {
  const viewport = viewportAnalyticsFields();
  try {
    window.sessionStorage.setItem(CHECKOUT_SUCCESS_PENDING_KEY,
      viewport.vw ? JSON.stringify({ source, ...viewport }) : source);
  } catch {
    // Storage denied — fall back to fire-and-hope, matching every other event.
  }
  track('checkout-success', { source, ...viewport });
}

/**
 * Re-queue a checkout-success whose delivery was cut off by the entitlement
 * reload. Called on every non-checkout-return boot (panel-layout); a no-op
 * unless the durable marker survived. Deliberately does NOT rewrite the
 * marker: it stays until sendUmamiCall confirms delivery, so repeated
 * reloads keep replaying rather than dropping.
 */
export function replayPendingCheckoutSuccess(): void {
  let source: string | null = null;
  try {
    source = window.sessionStorage.getItem(CHECKOUT_SUCCESS_PENDING_KEY);
  } catch {
    return;
  }
  if (!source) return;
  let vw: ViewportBand | undefined;
  if (source !== 'url-return' && source !== 'overlay-flag') {
    try {
      const stored = JSON.parse(source);
      source = stored?.source;
      if (isViewportBand(stored?.vw)) vw = stored.vw;
    } catch {
      return;
    }
  }
  if (source !== 'url-return' && source !== 'overlay-flag') return;
  track('checkout-success', { source, ...(vw ? { vw } : {}), replayed: true });
}

/**
 * Replay /pro starts and handoffs that died with the redirect (#4934
 * round-5): the /pro page mirrors undelivered events into
 * sessionStorage (see pro-test/src/services/checkout.ts) because the fast
 * signed-in/resume path top-level-redirects to Dodo before its flush poll
 * runs. The buyer returns to the dashboard in the same tab, so this boot
 * hook replays them here. Every field is re-validated against closed
 * vocabularies — sessionStorage is tab-local but still client-writable,
 * and replayed junk must not become analytics cardinality.
 *
 * Delivery contract (round-6): the marker is NOT cleared here. Replays
 * enter the deferred queue, and the entitlement watcher can reload the
 * page before it flushes — clearing at read time would drop the event
 * permanently in exactly the race round-2 fixed for checkout-success.
 * Instead the key is REWRITTEN with only the sanitized survivors (so
 * junk can't loop forever) and removed in sendUmamiCall once a replayed
 * event actually reaches the tracker.
 */
const PRO_FUNNEL_PENDING_KEY = 'wm-pro-funnel-pending';

function clearPendingProFunnelMarker(): void {
  proFunnelReplaysAwaitingDelivery = 0;
  try {
    window.sessionStorage.removeItem(PRO_FUNNEL_PENDING_KEY);
  } catch {
    // Storage unavailable — worst case is a duplicate replayed:true event
    // on the next boot, the side we deliberately err on.
  }
}

/**
 * How many replayed checkout events from the current batch have not yet
 * been confirmed by the collector.
 *
 * Before the write gate existed, all replays flushed in one synchronous loop,
 * so clearing the marker on the first delivery was safe. Writes are now
 * serialized: only replay #1 is in flight when it lands, and #2..n are still
 * queued. Clearing on the first receipt would drop the remainder on a reload,
 * so the marker shrinks to the undelivered tail instead and clears only when
 * the batch is fully acknowledged.
 */
let proFunnelReplaysAwaitingDelivery = 0;

function noteProFunnelReplayDelivered(): void {
  if (proFunnelReplaysAwaitingDelivery <= 0) {
    clearPendingProFunnelMarker();
    return;
  }
  proFunnelReplaysAwaitingDelivery -= 1;
  if (proFunnelReplaysAwaitingDelivery === 0) {
    clearPendingProFunnelMarker();
    return;
  }
  try {
    const raw = window.sessionStorage.getItem(PRO_FUNNEL_PENDING_KEY);
    if (!raw) return;
    const items: unknown = JSON.parse(raw);
    if (!Array.isArray(items)) return;
    window.sessionStorage.setItem(
      PRO_FUNNEL_PENDING_KEY,
      JSON.stringify(items.slice(items.length - proFunnelReplaysAwaitingDelivery)),
    );
  } catch {
    // Rewrite failed — the full batch stays durable, so the worst case is a
    // duplicate replay next boot rather than a dropped one.
  }
}

export function replayPendingProFunnelEvents(): void {
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(PRO_FUNNEL_PENDING_KEY);
  } catch {
    return;
  }
  if (!raw) return;

  const sanitized: Array<{
    event: 'checkout-start' | 'checkout-handoff';
    data: Record<string, unknown>;
  }> = [];
  try {
    const items: unknown = JSON.parse(raw);
    if (Array.isArray(items)) {
      for (const item of items.slice(0, 10)) {
        if (!item || typeof item !== 'object') continue;
        const { event, data } = item as { event?: unknown; data?: unknown };
        if ((event !== 'checkout-start' && event !== 'checkout-handoff') || !data || typeof data !== 'object') continue;
        const d = data as Record<string, unknown>;
        const fields = {
          productId: bucketProductIdForAnalytics(String(d.productId ?? '')),
          surface: d.surface === 'pro-resume' ? 'pro-resume' : 'pro-page',
          ...(isViewportBand(d.vw) ? { vw: d.vw } : {}),
        };
        const landingFamily = canonicalizeLandingPageFamily(d.landingPageFamily);
        sanitized.push({ event, data: event === 'checkout-handoff' ? fields : {
          ...fields,
          authed: Boolean(d.authed),
          ...(typeof d.newAccount === 'boolean' ? { newAccount: d.newAccount } : {}),
          ...(landingFamily !== 'unknown' ? { landingPageFamily: landingFamily } : {}),
        } });
      }
    }
  } catch {
    // Malformed JSON — nothing replayable.
  }

  if (sanitized.length === 0) {
    clearPendingProFunnelMarker();
    return;
  }

  // Persist the sanitized survivors so a pre-delivery reload retries
  // exactly these (bounded, closed-vocabulary), then queue the replays.
  try {
    window.sessionStorage.setItem(
      PRO_FUNNEL_PENDING_KEY,
      JSON.stringify(sanitized),
    );
  } catch {
    // Rewrite failed — the original payload stays; sanitization re-runs
    // on the next boot. Still safe to queue this boot's replays.
  }
  proFunnelReplaysAwaitingDelivery = sanitized.length;
  for (const { event, data } of sanitized) {
    track(event, { ...data, replayed: true });
  }
}

/**
 * Closed status vocabulary for checkout-failed (#4934 round-2 F3). The raw
 * value is URL-derived (Dodo return params — and checkout-return.ts:117
 * forwards ANY unknown status when Dodo ID params are present), so a
 * crafted or novel URL must not inject unbounded cardinality into
 * analytics. Unknowns collapse to 'other'.
 */
const CHECKOUT_FAILED_STATUSES = new Set(['failed', 'declined', 'cancelled', 'canceled']);

/** Fired when a checkout return reconciles as failed/declined/cancelled. */
/**
 * A click on the free-user Pro strip. It navigates straight to /pro, often
 * before the deferred tracker loads, so a durable copy replays on the next
 * dashboard boot until the collector confirms the write.
 */
export function trackProBannerClick(state: 'upgrade' | 'lapsed' | 'promo'): void {
  const data = { state };
  rememberPendingConversion('pro-banner-click', data);
  track('pro-banner-click', data);
}

export function trackCheckoutHandoff(productId: string): void {
  const data = { surface: 'dashboard', productId: bucketProductIdForAnalytics(productId), ...viewportAnalyticsFields() };
  rememberPendingConversion('checkout-handoff', data);
  track('checkout-handoff', data);
}

export function trackHostedCheckoutReturn(outcome: 'success' | 'failed' | 'pending' | 'none', providerReferrer: boolean): void {
  const data = { outcome, providerReferrer };
  rememberPendingConversion('checkout-hosted-return', data);
  track('checkout-hosted-return', data);
}

export function trackCheckoutFailed(rawStatus: string): void {
  const status = CHECKOUT_FAILED_STATUSES.has(rawStatus) ? rawStatus : 'other';
  rememberPendingConversion('checkout-failed', { status });
  track('checkout-failed', { status });
}

/**
 * Fired when POST /api/create-checkout cannot hand the buyer a hosted checkout
 * URL and shows the checkout-unavailable error surface. Closed vocabulary only
 * so the daily checkout-availability readout sees client-side network/edge
 * blocks even when zero requests reach Vercel or Convex.
 */
export function trackCheckoutUnavailable(
  reason: CheckoutUnavailableReason,
  productId?: string,
): void {
  if (!isCheckoutUnavailableReason(reason)) return;
  track(CHECKOUT_UNAVAILABLE_EVENT, {
    surface: 'dashboard',
    reason,
    ...(productId ? { productId: bucketProductIdForAnalytics(productId) } : {}),
  });
}

const emittedDashboardAuthUnavailableReasons = new Set<AuthUnavailableReason>();

/** Test-only reset for per-session auth-unavailable deduplication. */
export function resetAuthUnavailableDedupeForTesting(): void {
  emittedDashboardAuthUnavailableReasons.clear();
}

/**
 * Fired when an interactive Sign in / Create account click fails on the
 * dashboard (Clerk UMD load timeout/failure, UI components not ready, or
 * desktop sign-in failure). Closed vocabulary only so daily readouts catch
 * auth bottlenecks even when client Sentry ingest is blocked. Deduplicated
 * per page session by reason so repeated clicks by one user do not inflate
 * the daily readout threshold.
 */
export function trackAuthUnavailable(
  reason: AuthUnavailableReason,
  action: AuthUnavailableAction,
): void {
  if (!isAuthUnavailableReason(reason)) return;
  if (emittedDashboardAuthUnavailableReasons.has(reason)) return;
  emittedDashboardAuthUnavailableReasons.add(reason);
  track(AUTH_UNAVAILABLE_EVENT, {
    surface: 'dashboard',
    reason,
    action,
  });
}

/** Handle a typed `wm:auth-unavailable` DOM event dispatched by `clerk.ts`. */
export function handleAuthUnavailableDomEvent(event: Event): void {
  const detail = (event as CustomEvent<Partial<AuthUnavailableDomDetail> | undefined>).detail;
  if (
    detail
    && isAuthUnavailableReason(detail.reason)
    && isAuthUnavailableAction(detail.action)
  ) {
    trackAuthUnavailable(detail.reason, detail.action);
  }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(AUTH_UNAVAILABLE_DOM_EVENT, handleAuthUnavailableDomEvent);
}

/**
 * Fired when a paid buyer returns from Dodo and Pro entitlement does not
 * unlock within the 30s post-checkout wait window.
 */
export function trackCheckoutEntitlementTimeout(): void {
  track(CHECKOUT_ENTITLEMENT_TIMEOUT_EVENT, { surface: 'dashboard' });
}

const API_ACTIONS = ['key-created', 'key-revoked'] as const;
export type ApiActionName = (typeof API_ACTIONS)[number];

/** Track a successful, bounded API product action without leaking key data. */
export function trackApiAction(action: ApiActionName): void {
  if (!API_ACTIONS.includes(action)) return;
  track('api-action', { action });
}

/**
 * Settings → AI Agents: a user started connecting an agent. `client` is a
 * closed catalog id; the caller resolves it against the catalog so this chunk
 * never carries the catalog itself (analytics bundle budget).
 */
export function trackAgentConnect(client: McpAgentClientId, method: 'link' | 'copy'): void {
  track('agent-connect', { client, method });
}

// ---------------------------------------------------------------------------
// Pro Activation Onboarding funnel (#4771)
// ---------------------------------------------------------------------------

/** The activation funnel events — the leaf's ACTIVATION_EVENTS is the naming source. */
export type ProActivationEvent = ActivationEventName;

/**
 * The ONLY fields allowed on an activation event payload. Deliberately narrow:
 * the plan tier, the step id (step events), and the aggregate exit counts
 * (exit event). NEVER the subscription id or any billing identifier — cohort
 * joins key on the userId Umami already receives via identifyUser(). Mirrors
 * the closed-vocabulary minimization of bucketProductIdForAnalytics above.
 */
export interface ProActivationEventFields {
  planKey?: string | null;
  step?: ActivationStepId;
  completion?: 'complete' | 'partial' | 'none';
  verified?: number;
  pending?: number;
  failed?: number;
  total?: number;
}

/**
 * Track a Pro-activation funnel event with a minimized payload. Every field is
 * whitelisted here, so a caller cannot widen the payload into billing identity:
 * only planKey / step / the aggregate exit counts ever reach Umami.
 */
export function trackProActivation(
  event: ProActivationEvent,
  fields: ProActivationEventFields = {},
): void {
  const data: Record<string, unknown> = {};
  if (fields.planKey != null) data.planKey = fields.planKey;
  if (fields.step != null) data.step = fields.step;
  if (fields.completion != null) data.completion = fields.completion;
  if (fields.verified != null) data.verified = fields.verified;
  if (fields.pending != null) data.pending = fields.pending;
  if (fields.failed != null) data.failed = fields.failed;
  if (fields.total != null) data.total = fields.total;
  track(event, data);
}

// ---------------------------------------------------------------------------
// Generic (kept as no-ops — too noisy / not useful in Umami)
// ---------------------------------------------------------------------------

export function trackEvent(_name: string, _props?: Record<string, unknown>): void {}

// ---------------------------------------------------------------------------
// Mission conversion funnel (ONBOARDING_STRATEGY.md, plan 2026-08-30-001)
// ---------------------------------------------------------------------------

function analyticsDeviceClass(): 'mobile' | 'desktop' {
  if (typeof window === 'undefined') return 'desktop';
  return window.innerWidth <= MOBILE_BREAKPOINT_PX ? 'mobile' : 'desktop';
}

const KNOWN_MISSION_IDS = new Set<string>(MISSION_PRESET_IDS);

/** Unknown mission ids collapse to 'unknown' — closed vocabulary, like productId. */
export function bucketMissionIdForAnalytics(missionId: string): string {
  return KNOWN_MISSION_IDS.has(missionId) ? missionId : 'unknown';
}


/**
 * Shared context fields for every mission-funnel event: the active mission (if
 * any), the site variant, and the device class. The stored mission id is
 * validated against the closed vocabulary, so a corrupted localStorage value
 * reads as absent rather than flowing to Umami.
 */
function missionFunnelFields(): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    variant: SITE_VARIANT,
    deviceClass: analyticsDeviceClass(),
  };
  try {
    const stored = window.localStorage.getItem(MISSION_PRESET_STORAGE_KEY);
    if (stored && KNOWN_MISSION_IDS.has(stored)) fields.missionId = stored;
  } catch {
    // Storage denied — the event still carries variant + device class.
  }
  return fields;
}

/**
 * Session-scoped dedupe for panel-viewed (KTD5): a panel fires once per tab
 * session, not once per page load, so reload-heavy dashboard sessions do not
 * multiply the funnel denominator. sessionStorage is per-tab; when it is
 * unavailable the in-memory set still bounds a single page's emissions.
 */
const PANEL_VIEWED_SESSION_KEY = 'wm-panel-viewed-v1';
const PANEL_VIEWED_SESSION_LIMIT = 400;
let viewedPanelsMemory = new Set<string>();

function readViewedPanelsFromSession(): string[] {
  try {
    const raw = window.sessionStorage.getItem(PANEL_VIEWED_SESSION_KEY);
    if (!raw) return [];
    const items: unknown = JSON.parse(raw);
    return Array.isArray(items) ? items.filter((i): i is string => typeof i === 'string') : [];
  } catch {
    return [];
  }
}

function rememberViewedPanel(panelId: string): void {
  viewedPanelsMemory.add(panelId);
  try {
    const items = readViewedPanelsFromSession();
    items.push(panelId);
    window.sessionStorage.setItem(
      PANEL_VIEWED_SESSION_KEY,
      JSON.stringify(items.slice(-PANEL_VIEWED_SESSION_LIMIT)),
    );
  } catch {
    // Storage denied — the in-memory set still dedupes this page.
  }
}

function hasViewedPanel(panelId: string): boolean {
  if (viewedPanelsMemory.has(panelId)) return true;
  return readViewedPanelsFromSession().includes(panelId);
}

/** `keepSession: true` clears only the in-memory set — simulates a page reload. */
export function resetMissionFunnelAnalyticsForTesting(opts?: { keepSession?: boolean }): void {
  viewedPanelsMemory = new Set();
  if (opts?.keepSession) return;
  try {
    window.sessionStorage.removeItem(PANEL_VIEWED_SESSION_KEY);
  } catch {
    // ignore
  }
}

/**
 * Real emitter for the former no-op: one event per panel per tab session,
 * carrying the funnel context. Callers (the IntersectionObserver in
 * event-handlers) may keep their own cheap in-memory dedupe; the authoritative
 * session dedupe lives here so every caller gets it.
 */
export function trackPanelView(panelId: string): void {
  if (hasViewedPanel(panelId)) return;
  rememberViewedPanel(panelId);
  track('panel-viewed', { panelKey: bucketPanelKeyForAnalytics(panelId), ...missionFunnelFields() });
}

export type MissionPickerTrigger = 'auto' | 'manual' | 'agent';
export type MissionPickerDismissReason = 'close' | 'escape' | 'outside' | 'keep-default';

export function trackMissionPickerShown(
  trigger: MissionPickerTrigger,
  surface: 'desktop' | 'mobile',
): void {
  track('mission-picker-shown', { trigger, surface, ...missionFunnelFields() });
}

export function trackMissionPickerDismissed(
  trigger: MissionPickerTrigger,
  surface: 'desktop' | 'mobile',
  reason: MissionPickerDismissReason,
): void {
  track('mission-picker-dismissed', { trigger, surface, reason, ...missionFunnelFields() });
}

/** `source: 'agent'` marks WebMCP-applied presets so the human funnel can be read clean. */
export function trackMissionSelected(missionId: string, source: 'user' | 'agent' = 'user'): void {
  track('mission-selected', {
    ...missionFunnelFields(),
    missionId: bucketMissionIdForAnalytics(missionId),
    source,
  });
}

export type PreviewArm = 'historical' | 'illustrative';

function trackProPreviewEvent(
  event: 'pro-preview-invitation' | 'pro-preview-signin' | 'pro-preview-viewed' | 'pro-preview-cta' | 'pro-preview-dismissed' | 'mission-returned-after-purchase',
  missionId: string,
  panelKey: string,
  arm?: PreviewArm,
): void {
  track(event, {
    ...missionFunnelFields(),
    ...(arm && { previewArm: arm }),
    ...((event === 'pro-preview-invitation' || event === 'pro-preview-dismissed') && { previewLayout: 'collapsible' }),
    missionId: bucketMissionIdForAnalytics(missionId),
    panelKey: bucketPanelKeyForAnalytics(panelKey),
  });
}

/**
 * Guardrail-denominator integrity (review findings on the pre-registered
 * dismissal-rate rollback): viewed is once per preview per tab session — a
 * render is not a view, and mission flapping or per-country widget re-creates
 * must not multiply the denominator — and agent-driven mounts (WebMCP mission
 * applies / set_panel_enabled) are suppressed via the same per-panel window
 * panel-viewed uses, so the human funnel reads clean. Centralized here so the
 * component, ResilienceWidget's crisis-desk surface, and any future caller
 * share one contract.
 */
const PRO_PREVIEW_VIEWED_SESSION_KEY = 'wm-pro-preview-viewed-v1';
const PRO_PREVIEW_DISMISSED_SESSION_KEY = 'wm-pro-preview-dismissed-v2';
let proPreviewViewedMemory = new Set<string>();
let proPreviewDismissedMemory = new Set<string>();

export function resetProPreviewViewedForTesting(): void {
  proPreviewViewedMemory = new Set();
  proPreviewDismissedMemory = new Set();
  try {
    window.sessionStorage.removeItem(PRO_PREVIEW_VIEWED_SESSION_KEY);
    window.sessionStorage.removeItem(PRO_PREVIEW_DISMISSED_SESSION_KEY);
  } catch {
    // ignore
  }
}

function hasTrackedProPreviewDismissed(id: string): boolean {
  if (proPreviewDismissedMemory.has(id)) return true;
  try {
    const raw = window.sessionStorage.getItem(PRO_PREVIEW_DISMISSED_SESSION_KEY);
    const items: unknown = raw ? JSON.parse(raw) : null;
    return Array.isArray(items) && items.includes(id);
  } catch {
    return false;
  }
}

function rememberProPreviewDismissed(id: string): void {
  proPreviewDismissedMemory.add(id);
  try {
    const raw = window.sessionStorage.getItem(PRO_PREVIEW_DISMISSED_SESSION_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    const items = Array.isArray(parsed) ? parsed.filter((i): i is string => typeof i === 'string') : [];
    items.push(id);
    window.sessionStorage.setItem(PRO_PREVIEW_DISMISSED_SESSION_KEY, JSON.stringify(items.slice(-100)));
  } catch {}
}

function hasTrackedProPreviewViewed(id: string): boolean {
  if (proPreviewViewedMemory.has(id)) return true;
  try {
    const raw = window.sessionStorage.getItem(PRO_PREVIEW_VIEWED_SESSION_KEY);
    const items: unknown = raw ? JSON.parse(raw) : null;
    return Array.isArray(items) && items.includes(id);
  } catch {
    return false;
  }
}

function rememberProPreviewViewed(id: string): void {
  proPreviewViewedMemory.add(id);
  try {
    const raw = window.sessionStorage.getItem(PRO_PREVIEW_VIEWED_SESSION_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    const items = Array.isArray(parsed) ? parsed.filter((i): i is string => typeof i === 'string') : [];
    items.push(id);
    window.sessionStorage.setItem(PRO_PREVIEW_VIEWED_SESSION_KEY, JSON.stringify(items.slice(-100)));
  } catch {
    // Storage denied — the in-memory set still dedupes this page.
  }
}

export function trackProPreviewInvitation(missionId: string, panelKey: string, arm?: PreviewArm): void {
  trackPreviewExposure('pro-preview-invitation', missionId, panelKey, arm);
}

export function trackProPreviewSignIn(missionId: string, panelKey: string): void {
  trackProPreviewEvent('pro-preview-signin', missionId, panelKey);
}

export function trackProPreviewViewed(missionId: string, panelKey: string, arm?: PreviewArm): void {
  trackPreviewExposure('pro-preview-viewed', missionId, panelKey, arm);
}

function trackPreviewExposure(event: 'pro-preview-viewed' | 'pro-preview-invitation', missionId: string, panelKey: string, arm?: PreviewArm): void {
  if (isAgentPanelViewSuppressed(panelKey)) return;
  const preview = `${bucketMissionIdForAnalytics(missionId)}:${bucketPanelKeyForAnalytics(panelKey)}`;
  const id = `${event === 'pro-preview-invitation' ? 'invite:' : ''}${preview}${arm ? ':' + arm : ''}`;
  if (hasTrackedProPreviewViewed(id)) return;
  rememberProPreviewViewed(id);
  trackProPreviewEvent(event, missionId, panelKey, arm);
}

export function trackProPreviewCta(missionId: string, panelKey: string, arm?: PreviewArm): void {
  trackProPreviewEvent('pro-preview-cta', missionId, panelKey, arm);
}

export function trackProPreviewDismissed(missionId: string, panelKey: string): void {
  const id = `${bucketMissionIdForAnalytics(missionId)}:${bucketPanelKeyForAnalytics(panelKey)}`;
  if (hasTrackedProPreviewDismissed(id)) return;
  rememberProPreviewDismissed(id);
  trackProPreviewEvent('pro-preview-dismissed', missionId, panelKey);
}

export function trackMissionReturnedAfterPurchase(
  missionId: string,
  panelKey: string,
  surface?: string,
): void {
  track('mission-returned-after-purchase', {
    ...missionFunnelFields(),
    missionId: bucketMissionIdForAnalytics(missionId),
    panelKey: bucketPanelKeyForAnalytics(panelKey),
    // Distinguishes a preview-originated purchase from an ambient-context
    // one — day-30 completion reads split on this.
    ...(surface ? { surface } : {}),
  });
}

export function replayPendingMissionReturn(): void {
  const state = loadCheckoutReturnState();
  if (!state || state.delivery.missionReturn !== 'pending') return;
  const { origin } = state.context;
  if (!origin.missionId) return;
  trackMissionReturnedAfterPurchase(
    origin.missionId,
    origin.kind === 'mission-preview' ? origin.panelKey : 'unknown',
    state.context.eventSurface,
  );
}
export function trackUpdateShown(_current: string, _remote: string): void {}
export function trackUpdateClicked(_version: string): void {}
export function trackUpdateDismissed(_version: string): void {}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export function trackSearchUsed(queryLength: number, resultCount: number): void {
  track('search-used', { queryLength, resultCount });
}

export function trackSearchResultSelected(
  resultType: string,
  options?: { includeAttribution?: boolean },
): void {
  const tracker = options?.includeAttribution === false ? trackPrivacyRestricted : track;
  tracker('search-result-selected', { type: resultType });
}

// ---------------------------------------------------------------------------
// Country / map
// ---------------------------------------------------------------------------

export function trackCountrySelected(code: string, name: string, source: string): void {
  track('country-selected', { code, name, source });
}

export function trackCountryBriefOpened(countryCode: string): void {
  track('country-brief-opened', { code: countryCode });
}

// ---------------------------------------------------------------------------
// Brief thread-open (followed-countries plan, U11)
// ---------------------------------------------------------------------------

export type BriefThreadOpenSeverity =
  | 'critical'
  | 'high'
  | 'medium'
  | 'low'
  | 'info'
  | null;

export interface BriefThreadOpenProps {
  /** ISO-2 country code, or null when no primary country attaches. */
  country: string | null;
  /** True iff the user follows `country` at click time. */
  followed: boolean;
  severity: BriefThreadOpenSeverity;
  /** Where the click originated. */
  source: 'dashboard' | 'magazine';
}

/**
 * Fire-and-forget: `track` short-circuits when Umami hasn't loaded.
 * Wrap call sites in try/catch anyway so a future regression in
 * `track` (e.g. throwing identify) cannot break navigation UX.
 */
export function trackBriefThreadOpen(props: BriefThreadOpenProps): void {
  track('brief-thread-open', {
    country: props.country,
    followed: props.followed,
    severity: props.severity,
    source: props.source,
  });
}

export function trackMapLayerToggle(layerId: string, enabled: boolean, source: 'user' | 'programmatic'): void {
  if (source !== 'user') return;
  track('map-layer-toggle', { layerId, enabled });
}

export function trackMapViewChange(_view: string): void {
  // No-op: low analytical value.
}

// ---------------------------------------------------------------------------
// Panels
// ---------------------------------------------------------------------------

export function trackPanelToggled(panelId: string, enabled: boolean): void {
  track('panel-toggle', { panelId, enabled });
}

export type LayoutCustomizationKind = 'panel-resize' | 'panel-reorder' | 'map-divider';

// Once per page load per kind: the metric is the share of sessions that ever
// customize, and it keeps held arrow keys on a resize handle from spamming.
const layoutCustomizationsSent = new Set<LayoutCustomizationKind>();

export function trackLayoutCustomized(kind: LayoutCustomizationKind): void {
  if (layoutCustomizationsSent.has(kind)) return;
  layoutCustomizationsSent.add(kind);
  track('layout-customize', { kind });
}

export type PlaybackAction = 'open' | 'step' | 'live';
export type CountryHistoryAction = 'window-change' | 'date-select';

// Once per page load per action (#11410). A slider drag fires `input` per
// pixel; only the first one says anything about demand.
const historyDemandSent = new Set<string>();

function playbackSnapshotBand(count: number | null): string {
  // null: the browser blocked site storage, so the count is unknown.
  if (count === null) return 'blocked';
  // The dashboard saves one snapshot per 15 minutes it is open: 96 is a day of
  // open time, 672 the full 7-day retention.
  if (count <= 0) return '0';
  if (count < 96) return '1-95';
  if (count < 672) return '96-671';
  return '672+';
}

/** `snapshots` is the local snapshot count on open, or null when storage is blocked. */
export function trackPlaybackAction(action: PlaybackAction, snapshots: number | null = 0): void {
  // A blocked open is kept apart so a later open with storage allowed (the
  // control rechecks on every open) still reports its real count.
  const key = action === 'open' && snapshots === null ? 'playback:open:blocked' : `playback:${action}`;
  if (historyDemandSent.has(key)) return;
  historyDemandSent.add(key);
  track('playback-action', action === 'open'
    ? { action, snapshots: playbackSnapshotBand(snapshots) }
    : { action });
}

export function trackCountryHistoryAction(
  action: CountryHistoryAction,
  data?: { days?: number },
): void {
  const key = `country-history:${action}`;
  if (historyDemandSent.has(key)) return;
  historyDemandSent.add(key);
  track('country-history-action', { action, ...data });
}

/**
 * The upsell link navigates to /pro in the same tab, often before the deferred
 * tracker loads, so the click is kept durable and replayed on the next
 * dashboard boot, like pro-banner-click.
 */
export function trackCountryHistoryUpsellClick(allowedDays: number): void {
  if (historyDemandSent.has('country-history:upsell-click')) return;
  historyDemandSent.add('country-history:upsell-click');
  const data = { allowedDays };
  rememberPendingConversion('country-history-upsell-click', data);
  track('country-history-upsell-click', data);
}

// ---------------------------------------------------------------------------
// App-wide settings
// ---------------------------------------------------------------------------

export function trackVariantSwitch(from: string, to: string): void {
  track('variant-switch', { from, to });
}

export type DashboardInteractionTarget = 'map' | 'panel' | 'live-news' | 'switcher' | 'search' | 'signin' | 'upgrade';
const DASHBOARD_INTERACTION_KEY = 'wm-dashboard-first-interaction';
let dashboardInteractionTracked = false;

/** Tab-session scope, matching the dashboard's other session analytics guards. */
export function trackDashboardFirstInteraction(target: DashboardInteractionTarget): void {
  if (dashboardInteractionTracked) return;
  const data = { ...viewportAnalyticsFields(), target };
  try {
    if (window.sessionStorage.getItem(DASHBOARD_INTERACTION_KEY)) return;
    window.sessionStorage.setItem(DASHBOARD_INTERACTION_KEY, JSON.stringify(data));
  } catch {
    // Denied storage still permits at most one event in this document.
  }
  dashboardInteractionTracked = true;
  track('dashboard-first-interaction', data);
}

function settleDashboardFirstInteraction(): void {
  try { window.sessionStorage.setItem(DASHBOARD_INTERACTION_KEY, '1'); } catch { /* document guard remains */ }
}

/** Replay only an actual prior touch, never create an event for an idle visit. */
export function replayPendingDashboardFirstInteraction(): void {
  if (dashboardInteractionTracked) return;
  try {
    const raw = window.sessionStorage.getItem(DASHBOARD_INTERACTION_KEY);
    if (!raw || raw === '1') return;
    const data = JSON.parse(raw);
    if (!['map', 'panel', 'live-news', 'switcher', 'search', 'signin', 'upgrade'].includes(data?.target)) return;
    dashboardInteractionTracked = true;
    track('dashboard-first-interaction', {
      ...(isViewportBand(data.vw) ? { vw: data.vw } : viewportAnalyticsFields()),
      target: data.target,
    });
  } catch { /* unavailable or malformed storage cannot replay */ }
}

export function trackThemeChanged(theme: string): void {
  track('theme-changed', { theme });
}

export function trackLanguageChange(language: string): void {
  track('language-change', { language });
}

export function trackFeatureToggle(featureId: string, enabled: boolean): void {
  track('feature-toggle', { featureId, enabled });
}

// ---------------------------------------------------------------------------
// AI / LLM
// ---------------------------------------------------------------------------

export function trackLLMUsage(_provider: string, _model: string, _cached: boolean): void {
  // No-op: per-request noise, not a meaningful user action for analytics.
}

export function trackLLMFailure(_lastProvider: string): void {
  // No-op: per-request noise, not a meaningful user action for analytics.
}

// ---------------------------------------------------------------------------
// Webcams
// ---------------------------------------------------------------------------

export function trackWebcamSelected(webcamId: string, city: string, viewMode: string): void {
  track('webcam-selected', { webcamId, city, viewMode });
}

export function trackWebcamRegionFiltered(region: string): void {
  track('webcam-region-filter', { region });
}

// ---------------------------------------------------------------------------
// Downloads / banners / findings
// ---------------------------------------------------------------------------

export function trackDownloadClicked(platform: string): void {
  track('download-clicked', { platform });
}

export function trackCriticalBannerAction(action: string, theaterId: string): void {
  track('critical-banner', { action, theaterId });
}

export function trackFindingClicked(_id: string, _source: string, _type: string, _priority: string): void {
  // No-op: niche feature, low analytical value.
}

export function trackDeeplinkOpened(_type: string, _target: string): void {
  // No-op: not useful for analytics.
}

export type SoftWallTrigger =
  | 'country-brief-follow'
  | 'country-brief-3rd'
  | 'workspace-save'
  | 'beat-panel-follow';

const SOFT_WALL_TRIGGERS: ReadonlySet<SoftWallTrigger> = new Set([
  'country-brief-follow',
  'country-brief-3rd',
  'workspace-save',
  'beat-panel-follow',
]);

export function normalizeSoftWallTrigger(trigger: string): SoftWallTrigger | null {
  return SOFT_WALL_TRIGGERS.has(trigger as SoftWallTrigger)
    ? (trigger as SoftWallTrigger)
    : null;
}

export function trackSoftWallShown(trigger: SoftWallTrigger): void {
  const normalized = normalizeSoftWallTrigger(trigger);
  if (!normalized) return;
  track('soft-wall-shown', { trigger: normalized });
}

export function trackSoftWallCta(trigger: SoftWallTrigger): void {
  const normalized = normalizeSoftWallTrigger(trigger);
  if (!normalized) return;
  track('soft-wall-cta', { trigger: normalized });
}

export function trackSoftWallDismissed(trigger: SoftWallTrigger): void {
  const normalized = normalizeSoftWallTrigger(trigger);
  if (!normalized) return;
  track('soft-wall-dismissed', { trigger: normalized });
}

export function trackSoftWallSignup(trigger: SoftWallTrigger): void {
  const normalized = normalizeSoftWallTrigger(trigger);
  if (!normalized) return;
  track('soft-wall-signup', { trigger: normalized });
}
