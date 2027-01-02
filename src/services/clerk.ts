/**
 * Clerk JS initialization and thin wrapper.
 *
 * The SDK + UI controller are loaded as UMD bundles from the Clerk Frontend API
 * via <script> tags (see `loadClerkUmd`) rather than bundled. The v6 default
 * `import('@clerk/clerk-js')` resolves to the headless RHC build, whose runtime
 * UI-chunk loader breaks once Vite bundles it ("Clerk was not loaded with Ui
 * components"). Loading clerk.browser.js + @clerk/ui's ui.browser.js standalone
 * lets each resolve its own chunk host, and keeps ~1.5 MB off the bundle and off
 * the critical path. Three triggers can start the load:
 *   1. `scheduleClerkLoad()` — requestIdleCallback after first paint (the
 *      default for the main-app boot path; called from auth-state.ts).
 *   2. User interaction — `openSignIn`/`openSignUp`/`mountUserButton` force
 *      an immediate load on first call.
 *   3. Anything that needs a JWT — `getClerkToken()` forces an immediate
 *      load via `initClerk()` (the mcp-grant page also uses this directly).
 *
 * `subscribeClerk()` queues callbacks issued before the SDK is loaded so
 * `subscribeAuthState()` keeps working across the deferred-load window —
 * once Clerk hydrates, queued callbacks are attached and fired once so any
 * cookie-backed signed-in session lights up the UI without a refresh.
 */

import type { Clerk } from '@clerk/clerk-js';
import { serverAnswers } from '@/bootstrap/chunk-reload';
import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import type { SignupIntent } from '../../shared/signup-intent';
import { signupIntentProps } from '../../shared/clerk-signup-intent';
import { EULA_PATH, PRIVACY_PATH, absoluteLegalUrl } from '../../shared/legal';
import {
  SIGN_IN_CODE_SUBTITLE,
  SIGN_IN_REOPEN_MAX_WAIT_MS,
  SIGN_UP_CODE_SUBTITLE,
  installSignInSignUpEscape,
  installSignUpSignInEscape,
  createSignInToSignUpSwitch,
  createSignUpToSignInSwitch,
  type SignUpToSignInSwitch,
} from '../../shared/clerk-sign-up-escape';
import type { SignUpEscapeFunnel } from '../../shared/sign-up-escape-funnel';
import {
  AUTH_BLOCKED_HINT,
  AUTH_FORM_STATUS_DOM_EVENT,
  type AuthFormStatusDomDetail,
  AUTH_UNAVAILABLE_DOM_EVENT,
  classifyAuthUnavailableThrown,
  isAuthUnavailableAction,
  isChineseInAppBrowserUserAgent,
  type AuthUnavailableDomDetail,
  type AuthUnavailableReason,
} from '../../shared/checkout-unavailable-telemetry';
import {
  CLERK_SCRIPT_LOAD_TIMEOUT_MS,
  injectScript,
  joinOrStartClerkLoad,
  requireClerkSiteData,
  SITE_DATA_BLOCKED_MESSAGE,
  SiteDataBlockedError,
} from '../../shared/clerk-umd-loader';
import {
  installDetachedNodeGuards,
  protectClerkDomFromTranslators,
} from '../../shared/clerk-dom-safety';
import { WEB_APP_ORIGIN } from '@/config/web-origin';
import { isDesktopRuntime } from '@/config/desktop-runtime';
import { canResumeBusinessInviteAfterReload } from './business-invite-storage';
import { showToast, type ToastAction } from '@/utils/toast';

type ClerkInstance = Clerk;
type ClerkSession = NonNullable<ClerkInstance['session']>;

function readPublishableKey(): string | undefined {
  try {
    return import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;
  } catch {
    return undefined;
  }
}

const PUBLISHABLE_KEY = readPublishableKey();

/**
 * True when a Clerk publishable key is configured. Used by surfaces that must
 * distinguish "auth still hydrating" from "Clerk will never load" (e.g. the
 * Pro banner deferral in #5728 — without this, `isPending` stays sticky when
 * the key is absent and free users would never see the upsell).
 */
export function isClerkAuthEnabled(): boolean {
  return Boolean(PUBLISHABLE_KEY);
}

let clerkInstance: ClerkInstance | null = null;
/** Last non-PII error summary from a failed initClerk() attempt, cleared on success. */
let lastHydrationError: { name: string; message: string } | null = null;
/** True once Frontend API calls go through the desktop Rust relay (#9396). */
let desktopRelayActive = false;
const PRODUCTION_CLERK_FAPI_HOST = 'clerk.worldmonitor.app';

/**
 * Only production desktop builds sign in through the browser: the page and
 * the sign-in ticket belong to the production Clerk instance. A development
 * build (pk_test key) keeps the in-app card. Exported for testing.
 */
export function usesDesktopBrowserSignIn(desktopRelay: boolean, fapiHost: string): boolean {
  return desktopRelay && fapiHost === PRODUCTION_CLERK_FAPI_HOST;
}
let loadPromise: Promise<void> | null = null;
let loadScheduled = false;
const pendingSubscribers: Array<() => void> = [];
const pendingSubscriberDetachers = new WeakMap<() => void, { detached: boolean }>();

/**
 * Clerk's modal backdrop defaults to z-index 10000, under dashboard layers
 * that reach 10050 (the full-screen Country Brief at 10004, the mobile tab bar
 * at 10003, the sign-up lifecycle overlay at 10050). A sign-up opened from one
 * of them rendered behind it. 10500 clears every app layer and stays below
 * Clerk's own dropdowns (11000) and tooltips (12000), which it portals out of
 * the modal. Payment dialogs (>= 99990) still sit above auth on purpose.
 * tests/clerk-modal-stacking.test.mts holds both bounds.
 */
export const CLERK_MODAL_Z_INDEX = 10500;

const MONO_FONT = "'SF Mono', Monaco, 'Cascadia Code', 'Fira Code', 'DejaVu Sans Mono', monospace";

export function getAppearance() {
  const isDark = typeof document !== 'undefined'
    ? document.documentElement.dataset.theme !== 'light'
    : true;

  // Both naming generations are listed for every color. The @clerk/ui v1
  // bundle (loaded at runtime via __internal_ClerkUICtor) parses ONLY the
  // new names -- colorForeground / colorInput / colorInputForeground /
  // colorMutedForeground -- and silently ignores the legacy v5 names, so
  // without the new names text falls back to light-dark() defaults that
  // resolve near-black (e.g. invisible OTP digits on the dark card). The
  // legacy names stay for clerk-js's own legacy components. Unknown keys
  // are ignored by either parser, so the union is safe.

  // Sign-up carries the same assent as checkout (#6976): with these set, Clerk
  // renders Terms/Privacy links in the auth card footer, so a user creating an
  // account is shown the documents rather than only bound by a browsewrap.
  // Absolute because the desktop WebView origin has no /docs (#5911).
  const layout = {
    // The EULA, not the Terms: sign-up should show the document that states
    // what the account is licensed to do (#6983). Clerk exposes one "terms"
    // slot; the EULA links the Terms from its section 2.
    termsPageUrl: absoluteLegalUrl(EULA_PATH, WEB_APP_ORIGIN),
    privacyPageUrl: absoluteLegalUrl(PRIVACY_PATH, WEB_APP_ORIGIN),
  };

  return isDark
    ? {
        layout,
        variables: {
          colorBackground: '#0f0f0f',
          colorInputBackground: '#141414',
          colorInput: '#141414',
          colorInputText: '#e8e8e8',
          colorInputForeground: '#e8e8e8',
          colorText: '#e8e8e8',
          colorForeground: '#e8e8e8',
          colorTextSecondary: '#aaaaaa',
          colorMutedForeground: '#aaaaaa',
          colorPrimary: '#44ff88',
          colorPrimaryForeground: '#000000',
          colorNeutral: '#e8e8e8',
          colorDanger: '#ff4444',
          borderRadius: '4px',
          fontFamily: MONO_FONT,
          fontFamilyButtons: MONO_FONT,
        },
        elements: {
          card: { backgroundColor: '#111111', border: '1px solid #2a2a2a', boxShadow: '0 8px 32px rgba(0,0,0,0.6)' },
          headerTitle: { color: '#e8e8e8' },
          headerSubtitle: { color: '#aaaaaa' },
          dividerLine: { backgroundColor: '#2a2a2a' },
          dividerText: { color: '#666666' },
          formButtonPrimary: { color: '#000000', fontWeight: '600' },
          footerActionLink: { color: '#44ff88' },
          identityPreviewEditButton: { color: '#44ff88' },
          formFieldLabel: { color: '#cccccc' },
          formFieldInput: { borderColor: '#2a2a2a' },
          socialButtonsBlockButton: { borderColor: '#2a2a2a', color: '#e8e8e8', backgroundColor: '#141414' },
          socialButtonsBlockButtonText: { color: '#e8e8e8' },
          modalCloseButton: { color: '#888888' },
          modalBackdrop: { zIndex: CLERK_MODAL_Z_INDEX },
        },
      }
    : {
        layout,
        variables: {
          colorBackground: '#ffffff',
          colorInputBackground: '#f8f9fa',
          colorInput: '#f8f9fa',
          colorInputText: '#1a1a1a',
          colorInputForeground: '#1a1a1a',
          colorText: '#1a1a1a',
          colorForeground: '#1a1a1a',
          colorTextSecondary: '#555555',
          colorMutedForeground: '#555555',
          colorPrimary: '#16a34a',
          colorPrimaryForeground: '#ffffff',
          colorNeutral: '#1a1a1a',
          colorDanger: '#dc2626',
          borderRadius: '4px',
          fontFamily: MONO_FONT,
          fontFamilyButtons: MONO_FONT,
        },
        elements: {
          card: { backgroundColor: '#ffffff', border: '1px solid #d4d4d4', boxShadow: '0 4px 24px rgba(0,0,0,0.12)' },
          headerTitle: { color: '#1a1a1a' },
          headerSubtitle: { color: '#555555' },
          dividerLine: { backgroundColor: '#d4d4d4' },
          dividerText: { color: '#666666' },
          formButtonPrimary: { color: '#ffffff', fontWeight: '600' },
          footerActionLink: { color: '#16a34a' },
          identityPreviewEditButton: { color: '#16a34a' },
          formFieldLabel: { color: '#1a1a1a' },
          formFieldInput: { borderColor: '#d4d4d4', backgroundColor: '#f8f9fa', color: '#1a1a1a' },
          socialButtonsBlockButton: { borderColor: '#d4d4d4', color: '#1a1a1a', backgroundColor: '#ffffff' },
          socialButtonsBlockButtonText: { color: '#1a1a1a' },
          modalCloseButton: { color: '#555555' },
          modalBackdrop: { zIndex: CLERK_MODAL_Z_INDEX },
        },
      };
}

function getAfterSignOutUrl(): string {
  // Pin the after-sign-out destination to the origin root rather than
  // `window.location.href`. The current page URL may carry stale checkout
  // params or transient session fragments that should not persist into a
  // signed-out state. Origin-root is also unambiguous in Tauri WKWebView.
  return new URL('/', window.location.origin).toString();
}

// Version of @clerk/clerk-js to load from the Frontend API, injected at build
// time from package.json so the runtime SDK always matches the @clerk/clerk-js
// types we compile against. See vite.config.ts `define`. The `typeof` guard
// keeps this module importable under Node test runners where the Vite define
// is absent (mirrors stale-bundle-check.ts's __BUILD_HASH__ handling).
const CLERK_JS_VERSION = typeof __CLERK_JS_VERSION__ !== 'undefined' ? __CLERK_JS_VERSION__ : '';

// @clerk/ui version paired with @clerk/clerk-js v6. The UI controller ships in
// a SEPARATE package from the (headless) SDK and is loaded from the same
// Frontend API; its UMD bundle exposes `window.__internal_ClerkUICtor`, which
// we pass to `clerk.load()`.
//
// Pinned EXACTLY (#7352): a bare major resolved at request time, so Clerk
// could change or remove parts of the prebuilt SignIn/UserProfile surfaces —
// including passkey management — with no repo change, no PR, and no CI
// signal. Upgrades are now deliberate: bump this constant (and the
// @clerk/clerk-js pin in package.json) together, then re-verify the auth
// smoke against the SERVED bundles, not node_modules.
//
// The initial pins (clerk-js 6.13.0 + ui 1.42.4) are the pair production was
// already serving when the bare range and bare major were removed, so pinning
// changed no behavior. The two version lines do not move in lockstep here
// (clerk-js 6.13.x, ui 1.42.x), and that pair is the one that has run in
// production; do not assume matching minors are required or safe.
const CLERK_UI_VERSION = '1.42.4';

// The SDK UMD bundle, loaded with a `data-clerk-publishable-key` attribute,
// auto-creates a (not-yet-loaded) Clerk instance on `window.Clerk` — it exposes
// the instance, NOT a constructor. We then drive `.load()` ourselves so the
// clerkUICtor / appearance / afterSignOutUrl options apply.
function getClerkInstance(): ClerkInstance | undefined {
  return (window as unknown as { Clerk?: ClerkInstance }).Clerk;
}

// UI controller constructor published by @clerk/ui's UMD bundle (ui.browser.js).
function getClerkUICtor(): unknown {
  return (window as unknown as { __internal_ClerkUICtor?: unknown }).__internal_ClerkUICtor;
}

/**
 * Derive the Clerk Frontend API host from the publishable key. Clerk keys are
 * `pk_(live|test)_<base64("<frontend-api>$")>` and carry no secret, so the host
 * is recoverable client-side — this mirrors Clerk's own parsePublishableKey.
 * Returns '' when the key is malformed.
 */
function clerkFapiHost(publishableKey: string): string {
  const encoded = publishableKey.replace(/^pk_(live|test)_/, '');
  try {
    return atob(encoded).replace(/\$+$/, '');
  } catch {
    return '';
  }
}

/**
 * Load options that differ on desktop. Clerk's production Frontend API rejects
 * the desktop WebView origins (`400 origin_invalid`, #9396), so desktop runs
 * clerk-js in native mode: no cookies, Frontend API calls through the Rust
 * relay (see clerk-desktop-relay.ts). Exported for testing.
 */
export function clerkRuntimeLoadOptions(desktop: boolean): { standardBrowser?: false } {
  return desktop ? { standardBrowser: false } : {};
}

let umdLoadPromise: Promise<void> | null = null;

export { CLERK_SCRIPT_LOAD_TIMEOUT_MS, injectScript };

/**
 * Load the Clerk SDK + UI controller from the Frontend API via <script> tags.
 *
 * The @clerk/clerk-js v6 default export (`import`) is the RHC build: it resolves
 * its UI-component chunk host from `document.currentScript`, which Vite bundling
 * breaks — so the UI controller never attaches and `openSignIn()` throws "Clerk
 * was not loaded with Ui components". The fix loads, from the Frontend API:
 *   1. `clerk.browser.js` (headless SDK) with `data-clerk-publishable-key`, which
 *      bootstraps a not-yet-loaded instance on `window.Clerk`; and
 *   2. `ui.browser.js` (@clerk/ui), which publishes `window.__internal_ClerkUICtor`.
 * `initClerk()` then calls `clerk.load({ clerkUICtor })` to attach the UI. Both
 * scripts resolve their own chunk hosts (loaded standalone, not bundled). See the
 * clerk-auth-gotchas skill. Clears the cached promise on failure so a transient
 * network error doesn't permanently poison auth.
 */
async function loadClerkUmd(
  publishableKey: string,
  timeoutMs = CLERK_SCRIPT_LOAD_TIMEOUT_MS,
): Promise<void> {
  requireClerkSiteData();
  if (getClerkInstance() && getClerkUICtor()) return;
  if (umdLoadPromise) return umdLoadPromise;
  umdLoadPromise = (async () => {
    const host = clerkFapiHost(publishableKey);
    if (!host) throw new Error('[clerk] cannot derive Frontend API host from publishable key');
    const base = `https://${host}/npm`;
    await Promise.all([
      getClerkUICtor()
        ? Promise.resolve()
        : injectScript(`${base}/@clerk/ui@${CLERK_UI_VERSION}/dist/ui.browser.js`, undefined, timeoutMs),
      getClerkInstance()
        ? Promise.resolve()
        : injectScript(
            `${base}/@clerk/clerk-js@${CLERK_JS_VERSION}/dist/clerk.browser.js`,
            { 'data-clerk-publishable-key': publishableKey },
            timeoutMs,
          ),
    ]);
    if (!getClerkInstance()) throw new Error('[clerk] clerk.browser.js loaded but window.Clerk instance missing');
    if (!getClerkUICtor()) throw new Error('[clerk] ui.browser.js loaded but window.__internal_ClerkUICtor missing');
  })().catch((e) => {
    umdLoadPromise = null; // allow retry on next call
    throw e;
  });
  return umdLoadPromise;
}

/**
 * Force Clerk to load now. Call when the SDK is required synchronously
 * (mcp-grant page bootstrap, getClerkToken on first authenticated request).
 * Idempotent — repeated calls return the same in-flight promise.
 */
/**
 * Clerk's modal renders internal steps ("Use another method") as anchors whose
 * href is a virtual-router path such as `/CLERK-ROUTER/VIRTUAL/sign-in/factor-one`.
 * Clerk's React handler cancels the click and routes inside the modal, but a
 * click stopped before it reaches React (1Password's passkey prompt does this)
 * lets the browser follow the href to a 404. Cancel only the default action on
 * the window capture phase; propagation is untouched, so Clerk still routes.
 */
export function installClerkVirtualLinkGuard(target: Window): () => void {
  const guard = (event: MouseEvent) => {
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (anchor instanceof HTMLAnchorElement && anchor.pathname.startsWith('/CLERK-ROUTER/')) {
      event.preventDefault();
    }
  };
  target.addEventListener('click', guard, true);
  return () => target.removeEventListener('click', guard, true);
}

export interface ClerkLoadOptions {
  /** Give interactive callers a full timeout window if joining a nearly-expired preload. */
  freshTimeout?: boolean;
  /** Override script timeout in tests; defaults to `CLERK_SCRIPT_LOAD_TIMEOUT_MS`. */
  timeoutMs?: number;
}

export async function initClerk(options?: ClerkLoadOptions): Promise<void> {
  if (clerkInstance) return;
  if (!PUBLISHABLE_KEY) {
    console.warn('[clerk] VITE_CLERK_PUBLISHABLE_KEY not set, auth disabled');
    return;
  }
  const start = (timeoutMs: number): Promise<void> => {
    loadPromise = (async () => {
      try {
        let desktopRelay = false;
        if (isDesktopRuntime()) {
          const { installClerkDesktopRelay } = await import('@/services/clerk-desktop-relay');
          desktopRelay = installClerkDesktopRelay(clerkFapiHost(PUBLISHABLE_KEY));
        }
        desktopRelayActive = desktopRelay;
        await loadClerkUmd(PUBLISHABLE_KEY, timeoutMs);
        const clerk = getClerkInstance();
        if (!clerk) throw new Error('[clerk] window.Clerk unavailable after load');
        let uninstallDetachedNodeGuards: (() => void) | undefined;
        let stopTranslatorProtection: (() => void) | undefined;
        // `clerkUICtor` is the UI controller from @clerk/ui — a runtime load()
        // option the public types don't surface, so cast the options object.
        try {
          if (typeof Node !== 'undefined') uninstallDetachedNodeGuards = installDetachedNodeGuards();
          if (typeof document !== 'undefined') stopTranslatorProtection = protectClerkDomFromTranslators(document);
          await clerk.load({
            clerkUICtor: getClerkUICtor(),
            appearance: getAppearance(),
            localization: {
              userButton: {
                action__manageAccount: 'Profile & security',
              },
              signUp: {
                emailCode: { subtitle: SIGN_UP_CODE_SUBTITLE },
              },
              signIn: {
                emailCode: { subtitle: SIGN_IN_CODE_SUBTITLE },
              },
            },
            afterSignOutUrl: getAfterSignOutUrl(),
            ...clerkRuntimeLoadOptions(desktopRelay),
          } as Parameters<typeof clerk.load>[0]);
        } catch (loadErr) {
          stopTranslatorProtection?.();
          uninstallDetachedNodeGuards?.();
          throw loadErr;
        }
        clerkInstance = clerk;
        lastHydrationError = null;
        installClerkVirtualLinkGuard(window);
        installSignUpEscapeToSignIn(clerk);
        installSignInEscapeToSignUp(clerk);
        attachPendingSubscribers();
      } catch (e) {
        loadPromise = null; // allow retry on next call
        lastHydrationError = summarizeClerkHydrationError(e);
        // Flip auth isPending → false for queued subscribers even though
        // clerkInstance stays null. Without this, surfaces that defer while
        // auth is pending (Pro banner #5728, AuthHeaderWidget skeletons)
        // hang forever on permanent load failures (blocked CDN, CN in-app
        // browsers). Leave the queue intact so a later successful retry can
        // still attachListener + re-fire with a real session.
        notifyPendingSubscribersOfHydrationFailure();
        throw e;
      }
    })();
    return loadPromise;
  };
  return joinOrStartClerkLoad(
    () => loadPromise,
    start,
    options?.freshTimeout ?? true,
    options?.timeoutMs ?? CLERK_SCRIPT_LOAD_TIMEOUT_MS,
  );
}

/**
 * Schedule Clerk to load off the critical path. Returns synchronously after
 * scheduling; the actual `await import('@clerk/clerk-js')` happens on
 * `requestIdleCallback` (or `load`+microtask as fallback). Callers that
 * later need the SDK synchronously can still `await initClerk()` — it will
 * either return the in-flight promise or kick off the load early.
 */
export function scheduleClerkLoad(): void {
  if (clerkInstance || loadPromise || loadScheduled) return;
  if (!PUBLISHABLE_KEY) return;
  if (typeof window === 'undefined') return;
  loadScheduled = true;

  const startLoad = (): void => {
    // initClerk's idempotency guard handles re-entry from a concurrent
    // force-load (e.g. the user clicked Sign In before the idle callback
    // fired). Swallow rejection here — initClerk's own callers see the
    // throw via the promise it returns. Reset `loadScheduled` on failure
    // so a future `scheduleClerkLoad()` (e.g. retry after recovery from
    // a transient network blip) is not silently blocked by the guard —
    // initClerk's catch clears `loadPromise` for the same reason.
    void initClerk({ freshTimeout: false }).catch(() => {
      loadScheduled = false;
    });
  };

  const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof ric === 'function') {
    ric(startLoad, { timeout: 4000 });
    return;
  }
  // Safari / older browsers: defer past `load`, then a microtask so we
  // don't piggyback the load handler itself.
  if (document.readyState === 'complete') {
    setTimeout(startLoad, 0);
  } else {
    window.addEventListener('load', () => setTimeout(startLoad, 0), { once: true });
  }
}

/** Drain the subscriber queue once the SDK is live. */
function attachPendingSubscribers(): void {
  if (!clerkInstance) return;
  const queued = pendingSubscribers.splice(0, pendingSubscribers.length);
  for (const cb of queued) {
    if (pendingSubscriberDetachers.get(cb)?.detached) continue;
    const off = clerkInstance.addListener(cb);
    activeListenerDetachers.set(cb, off);
    // Fire once so subscribers learn about a cookie-backed signed-in
    // session that was already present before Clerk finished loading.
    cb();
  }
}

/**
 * Fire queued pre-load subscribers without consuming the queue.
 * Used when initClerk fails so `subscribeAuthState` can snapshot
 * `{ user: null, isPending: false }` instead of leaving the whole app
 * stuck on the boot-default pending session.
 */
function notifyPendingSubscribersOfHydrationFailure(): void {
  for (const cb of pendingSubscribers) {
    if (pendingSubscriberDetachers.get(cb)?.detached) continue;
    try {
      cb();
    } catch {
      // One subscriber must not block the rest of the settle fan-out.
    }
  }
}

const activeListenerDetachers = new WeakMap<() => void, () => void>();

/** Get the initialized Clerk instance. Returns null if not loaded. */
export function getClerk(): ClerkInstance | null {
  return clerkInstance;
}

/**
 * Map a dashboard Clerk surface failure reason + thrown error to the closed
 * `auth-unavailable` telemetry vocabulary shared with `/pro` and the daily
 * readout evaluator. Exported for testing.
 */
export function toDashboardAuthUnavailableReason(
  reason: string,
  err: unknown,
): AuthUnavailableReason {
  if (reason === 'desktop-browser-sign-in') return 'desktop_sign_in_failed';
  if (
    reason === 'ui-components-not-ready'
    || reason === 'auth-form-not-visible'
    || reason === 'sign-up-escape'
    || reason === 'sign-in-escape'
  ) {
    return 'auth_open_failed';
  }
  return classifyAuthUnavailableThrown(err);
}

// Report a Clerk UI-open failure as a single handled Sentry event. The deferred
// Sentry queue keeps @sentry/browser behind the shared scheduler, and telemetry
// stays strictly best-effort — it must never throw into a click handler.
function captureClerkSurfaceFailure(action: string, err: unknown, reason: string, serverReached?: boolean): void {
  const failure = toDashboardAuthUnavailableReason(reason, err);
  // These WebViews often cannot reach Clerk's CDN (WORLDMONITOR-T7).
  if ((failure === 'clerk_load_failed' || failure === 'clerk_load_timeout') && isChineseInAppBrowserUserAgent()) return;
  if (
    isAuthUnavailableAction(action)
    && typeof window !== 'undefined'
    && typeof window.dispatchEvent === 'function'
    && typeof CustomEvent === 'function'
  ) {
    try {
      const detail: AuthUnavailableDomDetail = {
        reason: failure,
        action,
      };
      window.dispatchEvent(new CustomEvent<AuthUnavailableDomDetail>(AUTH_UNAVAILABLE_DOM_EVENT, { detail }));
    } catch {
      /* best-effort telemetry */
    }
  }
  const normalized = err instanceof Error ? err : new Error(String(err));
  const errorName = normalized.name || 'Error';
  const form = authFormDiagnostics.get(normalized);
  enqueueSentryCall((Sentry) => {
    Sentry.captureException(normalized, {
      tags: {
        surface: 'clerk', action, reason, kind: 'auth_surface_failed',
        ...(form && { form_state: form.formState, page_translated: form.translated ? 'yes' : 'no' }),
        ...(serverReached !== undefined && { server_reached: serverReached ? 'yes' : 'no' }),
      },
      ...(form && { contexts: { clerk_form: { ...form } } }),
      fingerprint: ['dashboard-clerk', action, reason, errorName],
    });
  });
}

function captureLateAuthForm(action: string, waitedMs: number, form: AuthFormDiagnostics): void {
  enqueueSentryCall((Sentry) => {
    Sentry.captureMessage('Clerk form recheck after the sign-in timeout', {
      level: 'info',
      tags: {
        surface: 'clerk', action, kind: 'auth_form_recheck',
        form_late: form.formState === 'usable' ? 'arrived' : 'never',
        form_state: form.formState, page_translated: form.translated ? 'yes' : 'no',
      },
      contexts: { clerk_form: { ...form, waitedMs } },
      fingerprint: ['dashboard-clerk', 'auth-form-recheck'],
    });
  });
}

export interface ClerkSurfaceFailureEffects {
  notify: (message: string) => void;
  capture: (action: string, err: unknown, reason: string, serverReached?: boolean) => void;
  log: (message: string, err: unknown) => void;
}

const defaultSurfaceFailureEffects: ClerkSurfaceFailureEffects = {
  notify: (message) => {
    if (typeof document !== 'undefined') showToast(message, 10_000, undefined, /* preserveAction */ true);
  },
  capture: captureClerkSurfaceFailure,
  log: (message, err) => console.error(message, err),
};

const SERVER_UNREACHABLE_HINT = 'World Monitor is not responding either. Check your connection, then try again.';

/**
 * A Sign in / Create account click that cannot open Clerk must say so. Before
 * #9396 the failure only reached the console and Sentry, so the button looked
 * dead. `serverReached` is set when our own server was asked too: if it does
 * not answer, the connection failed, not a blocker. Exported for testing.
 */
export function reportClerkSurfaceFailure(
  action: 'open-sign-in' | 'open-sign-up',
  reason: string,
  err: unknown,
  effects: ClerkSurfaceFailureEffects = defaultSurfaceFailureEffects,
  serverReached?: boolean,
): void {
  effects.log(`[clerk] ${action} failed (${reason}):`, err);
  effects.capture(action, err, reason, serverReached);
  const what = action === 'open-sign-in' ? 'Sign in' : 'Create account';
  const hint = err instanceof SiteDataBlockedError ? SITE_DATA_BLOCKED_MESSAGE
    : serverReached === false ? SERVER_UNREACHABLE_HINT
      : AUTH_BLOCKED_HINT;
  effects.notify(`${what} could not open. ${hint}`);
}

function scheduleNextFrame(cb: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => cb());
  else setTimeout(cb, 50);
}

/**
 * Open a Clerk UI surface (sign-in / sign-up modal) with one retry.
 *
 * Clerk's `openSignIn` / `openSignUp` call an internal
 * `assertComponentsReady` that throws SYNCHRONOUSLY ("Clerk was not loaded
 * with Ui components") when the session layer loaded but the UI component
 * controller never attached — a `load()`-resolved-before-components-mounted
 * race, or the component bundle being blocked by an ad-blocker / CSP. Left
 * unguarded that throw escaped as an uncaught error on every Sign In /
 * Create Account click (WORLDMONITOR-SC / -SD: ~2.3k events / ~1k users).
 *
 * Retry once on the next frame to absorb the mount race; if it still fails,
 * report a single handled event so a genuine regression still alarms without
 * flooding Sentry. Deliberately does NOT reset `clerkInstance` — that would
 * orphan the active auth-state listeners (`attachPendingSubscribers` drains
 * its queue, so a fresh load can't re-attach them).
 *
 * Exported for testing — the retry/capture state machine, decoupled from
 * Clerk and the frame scheduler.
 */
export function runClerkSurfaceOpen(
  open: () => void,
  onPersistentFailure: (err: unknown) => void,
  scheduleRetry: (cb: () => void) => void = scheduleNextFrame,
): void {
  try {
    open();
  } catch {
    scheduleRetry(() => {
      try {
        open();
      } catch (err) {
        onPersistentFailure(err);
      }
    });
  }
}

// The two code-card escape actions reopen the opposite form. Each new
// launcher resets the context, including an ordinary header sign-in.
let modalIntent: SignupIntent = 'other';

function closeClerkModal(which: 'sign-in' | 'sign-up'): void {
  try {
    if (which === 'sign-in') clerkInstance?.closeSignIn?.();
    else clerkInstance?.closeSignUp?.();
  } catch {
    /* The opposite modal may never have mounted or UI components may not be attached yet. */
  }
}

function waitForClerkModalUnmount(signal?: AbortSignal): Promise<void> {
  const deadline = performance.now() + SIGN_IN_REOPEN_MAX_WAIT_MS;
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const poll = (): void => {
      if (done || signal?.aborted || !document.querySelector(CLERK_AUTH_SURFACE_SELECTOR) || performance.now() >= deadline) {
        finish();
        return;
      }
      scheduleClerkSurfaceRetry(poll);
    };
    if (signal?.aborted) return finish();
    signal?.addEventListener('abort', finish, { once: true });
    scheduleClerkSurfaceRetry(poll);
  });
}

function openLoadedClerkSignIn(source: SignupIntent = 'other'): void {
  modalIntent = source;
  // Never pass withSignUp here. Under strict enumeration protection the served
  // Clerk UI turns an unknown email into a "no account found" notice instead of a
  // sign-up, and hides the footer Sign up link that new visitors need.
  clerkInstance?.openSignIn({ appearance: getAppearance(), ...signupIntentProps(source) });
}

function openLoadedClerkSignUp(source: SignupIntent = 'other'): void {
  modalIntent = source;
  clerkInstance?.openSignUp({ appearance: getAppearance(), ...signupIntentProps(source) });
}

const CLERK_MODAL_SELECTOR = '.cl-modalBackdrop, .cl-modal, [data-clerk-component="SignIn"]';

const CLERK_SIGN_UP_SELECTOR = '[data-clerk-component="SignUp"]';
const CLERK_AUTH_SURFACE_SELECTOR = `${CLERK_MODAL_SELECTOR}, ${CLERK_SIGN_UP_SELECTOR}`;
const CLERK_AUTH_CONTROL_SELECTOR = `:is(${CLERK_AUTH_SURFACE_SELECTOR}) :is(input:not([type="hidden"]), button:not(.cl-modalCloseButton, .toast-notification-action))`;

type AuthControlRejection = 'disabled' | 'hiddenAncestor' | 'noBox' | 'cssHidden' | 'noPointer';

function authControlRejection(control: HTMLElement): AuthControlRejection | null {
  if (control.matches(':disabled')) return 'disabled';
  if (control.closest('[hidden], [inert], [aria-hidden="true"]')) return 'hiddenAncestor';
  if (!control.getClientRects().length) return 'noBox';
  if (control.checkVisibility && !control.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return 'cssHidden';
  if (getComputedStyle(control).pointerEvents === 'none') return 'noPointer';
  return null;
}

function hasUsableAuthForm(): boolean {
  if (clerkInstance?.user) return true;
  for (const control of document.querySelectorAll<HTMLElement>(CLERK_AUTH_CONTROL_SELECTOR)) {
    if (!authControlRejection(control)) return true;
  }
  return false;
}

/**
 * What the page held when the sign-in readiness check gave up (#13048). Counts
 * and flags only: no text, values or attributes leave the browser.
 */
export interface AuthFormDiagnostics {
  formState: 'no-modal' | 'empty-modal' | 'controls-rejected' | 'usable';
  modalCount: number;
  controlCount: number;
  rejected: Record<AuthControlRejection, number>;
  translated: boolean;
  uiScriptError?: boolean;
}

/** Exported for testing. */
export function describeAuthFormState(doc: Document = document): AuthFormDiagnostics {
  const rejected: Record<AuthControlRejection, number> = { disabled: 0, hiddenAncestor: 0, noBox: 0, cssHidden: 0, noPointer: 0 };
  const modalCount = doc.querySelectorAll(CLERK_AUTH_SURFACE_SELECTOR).length;
  const controls = doc.querySelectorAll<HTMLElement>(CLERK_AUTH_CONTROL_SELECTOR);
  let usable = 0;
  for (const control of controls) {
    const why = authControlRejection(control);
    if (why) rejected[why] += 1;
    else usable += 1;
  }
  // Chrome's page translator marks <html> with translated-ltr/rtl and wraps
  // translated text in <font>, which can break Clerk's React tree.
  const translated = Array.from(doc.documentElement.classList).some(name => name.startsWith('translated-'))
    || doc.querySelector('[class*="cl-"] font') !== null;
  const formState = usable > 0 ? 'usable'
    : modalCount === 0 ? 'no-modal'
      : controls.length === 0 ? 'empty-modal'
        : 'controls-rejected';
  return { formState, modalCount, controlCount: controls.length, rejected, translated };
}

const authFormDiagnostics = new WeakMap<object, AuthFormDiagnostics>();

const INITIAL_AUTH_FORM_WAIT_MS = 10_000;
const LATE_AUTH_FORM_WAIT_MS = 30_000;

let dashboardCanReload: (() => boolean) | undefined;

export function registerDashboardReloadGuard(guard: () => boolean): () => void {
  dashboardCanReload = guard;
  return () => {
    if (dashboardCanReload !== guard) return;
    dashboardCanReload = undefined;
    currentSurfaceAttempt?.abort();
  };
}

let currentSurfaceAttempt: AbortController | undefined;
let pendingRetry: AbortSignal | undefined;
let pendingSwitch: AbortSignal | undefined;

function openClerkSurface(
  action: 'open-sign-in' | 'open-sign-up',
  source: SignupIntent,
  route: 'auto' | 'in-app-retry' = 'auto',
): Promise<void> {
  const attempt = new AbortController();
  const { signal } = attempt;
  const activateAttempt = (): void => {
    if (currentSurfaceAttempt === attempt) return;
    currentSurfaceAttempt?.abort();
    currentSurfaceAttempt = attempt;
    pendingRetry = route === 'in-app-retry' ? signal : undefined;
  };
  const endRetry = () => {
    if (pendingRetry === signal) pendingRetry = undefined;
    if (pendingSwitch === signal) pendingSwitch = undefined;
  };
  // With no key and nothing loaded, Clerk will never load.
  if (!clerkInstance && !PUBLISHABLE_KEY) {
    if (typeof document !== 'undefined') showToast('Sign-in is not available in this build.', 6000);
    return Promise.resolve();
  }
  const signingIn = action === 'open-sign-in';
  const open = signingIn
    ? () => openLoadedClerkSignIn(source)
    : () => openLoadedClerkSignUp(source);
  // Distinct reasons so Sentry can tell the "components not attached" race
  // (the surface open threw) apart from a "Clerk bundle never loaded" failure
  // (initClerk rejected: dynamic-import 4xx/5xx, transient network) — querying
  // by `reason` must not mix the two or it dilutes the race alert signal.
  const onFail = (reason: string) => (err: unknown): void => {
    endRetry();
    if (signal.aborted) return;
    reportClerkSurfaceFailure(action, reason, err);
  };
  // Clerk never loaded, so its hosted page cannot be offered. Say whether the
  // connection or a blocker is the likely cause, and let the visitor retry.
  const onLoadFail = async (err: unknown): Promise<void> => {
    endRetry();
    if (signal.aborted) return;
    // The probe is same-origin, and the desktop app answers it from its own bundle.
    const serverReached = err instanceof SiteDataBlockedError || isDesktopRuntime()
      ? undefined
      : await serverAnswers();
    reportClerkSurfaceFailure(action, 'clerk-load-failed', err, {
      ...defaultSurfaceFailureEffects,
      notify: (message) => {
        // While the probe ran, the visitor may have started again or a slow
        // preload may have signed them in. The failure is still captured.
        if (typeof document === 'undefined' || signal.aborted || clerkInstance?.user) return;
        const notice = showToast(message, LATE_AUTH_FORM_WAIT_MS, {
          label: 'Try again',
          onClick: () => { if (!clerkInstance?.user) void openClerkSurface(action, source); },
        }, /* preserveAction */ true);
        signal.addEventListener('abort', () => notice.remove(), { once: true });
      },
    }, serverReached);
  };
  const openAndCheckForm = async (): Promise<void> => {
    if (signal.aborted) return;
    const startedAt = performance.now();
    let wasHidden = document.hidden;
    // Clerk loads its renderer after the SDK is ready. Observe resource errors
    // during this attempt only, without recording URLs or browser error text.
    let uiScriptError = false;
    const uiBase = `https://${clerkFapiHost(PUBLISHABLE_KEY ?? '')}/npm/@clerk/ui@`;
    const onScriptError = (event: Event) => {
      if (uiScriptError || !(event.target instanceof HTMLScriptElement) || !event.target.src.startsWith(uiBase)) return;
      uiScriptError = true;
      if (hostedAvailable && canLeave()) whenVisible(showLoading);
    };
    const stopObserving = () => window.removeEventListener('error', onScriptError, true);
    document.addEventListener('visibilitychange', () => { wasHidden = true; }, { signal, once: true });
    let failure: { error: unknown } | undefined;
    // Absence is a failure only if the modal never appeared. Clerk's
    // sign-in/sign-up switches count as open during the transition.
    let mounted = false;
    const dismissed = (): boolean => {
      if (isClerkModalOpen() || document.querySelector(CLERK_SIGN_UP_SELECTOR)) {
        mounted = true;
        endRetry();
      } else if (mounted) attempt.abort();
      return signal.aborted;
    };
    const readyOrDismissed = () => {
      // Translators can replace React-owned text nodes before Clerk removes them.
      const surface = document.querySelector<HTMLElement>(CLERK_AUTH_SURFACE_SELECTOR);
      if (surface && surface.getAttribute('translate') !== 'no') surface.setAttribute('translate', 'no');
      if (!hasUsableAuthForm()) return dismissed();
      endRetry();
      return true;
    };
    const stale = () => signal.aborted || !!clerkInstance?.user;
    const whenVisible = (run: () => void): void => {
      const check = () => {
        if (document.hidden) return;
        document.removeEventListener('visibilitychange', check);
        if (stale()) endRetry();
        else run();
      };
      if (document.hidden) document.addEventListener('visibilitychange', check, { signal });
      else check();
    };
    const emitStatus = (status: AuthFormStatusDomDetail['status']): void => {
      try {
        window.dispatchEvent(new CustomEvent<AuthFormStatusDomDetail>(AUTH_FORM_STATUS_DOM_EVENT, {
          detail: { action, status },
        }));
      } catch { /* best-effort telemetry */ }
    };
    let retrying = false;
    const retry = (): void => {
      if (stale() || document.hidden || readyOrDismissed()) return;
      retrying = true;
      pendingRetry = signal;
      // Clerk may still own the modal even if no controls mounted. Wait for
      // its exit animation before reopening, as for the code-card switches.
      closeClerkModal(signingIn ? 'sign-in' : 'sign-up');
      const deadline = performance.now() + SIGN_IN_REOPEN_MAX_WAIT_MS;
      const reopen = () => {
        if (stale()) return endRetry();
        if (document.hidden) return whenVisible(reopen);
        // A control that appears during the exit animation may disappear
        // with the closing modal. Check readiness after that wait.
        if (isClerkModalOpen() && performance.now() < deadline) return scheduleNextFrame(reopen);
        if (hasUsableAuthForm()) return endRetry();
        void openClerkSurface(action, source, 'in-app-retry');
      };
      scheduleNextFrame(reopen);
    };
    const finish = (): void => {
      endRetry();
      if (dismissed()) return;
      const form = { ...describeAuthFormState(), uiScriptError };
      if (!wasHidden) captureLateAuthForm(action, Math.round(performance.now() - startedAt), form);
      if (form.formState === 'usable') {
        emitStatus('recovered');
        return;
      }
      emitStatus('persistent');
      const error = new Error('Clerk did not display an interactive sign-in form');
      authFormDiagnostics.set(error, form);
      reportClerkSurfaceFailure(action, 'auth-form-not-visible', error, {
        ...defaultSurfaceFailureEffects,
        notify: showRecovery,
      });
    };
    // The account portal renders outside the stalled modal. Never forward
    // dashboard query parameters or fragments, or interrupt native/MCP flows.
    const hostedAvailable = !isDesktopRuntime() && location.pathname === '/dashboard';
    const canLeave = () => dashboardCanReload?.() && canResumeBusinessInviteAfterReload();
    let loading: HTMLElement | undefined;
    const showRecovery = (message: string, early = false): void => {
      const buttons: ToastAction[] = early ? [] : [{ label: 'Try again', onClick: retry }];
      if (hostedAvailable && canLeave()) {
        buttons.push({
          label: signingIn ? 'Open sign-in page' : 'Open signup page',
          onClick: async () => {
            if (stale() || document.hidden || readyOrDismissed() || !clerkInstance) return;
            const restore = () => {
              // A visibility change may already have replaced the clicked notice.
              if (early && loading !== notice) return;
              if (!readyOrDismissed()) showRecovery(message, early);
            };
            if (!canLeave()) return restore();
            const options = { redirectUrl: new URL('/dashboard', location.origin).href };
            emitStatus('hosted-click');
            try {
              if (signingIn) await clerkInstance.redirectToSignIn(options);
              else await clerkInstance.redirectToSignUp(options);
              attempt.abort();
            } catch {
              emitStatus('hosted-rejected');
              whenVisible(restore);
            }
          },
        });
      }
      const duration = LATE_AUTH_FORM_WAIT_MS + (early ? INITIAL_AUTH_FORM_WAIT_MS : 0);
      const notice = showNotice(message, duration, buttons.length ? buttons : undefined);
      if (early) loading = notice;
    };
    const showNotice = (message: string, duration: number, buttons?: ToastAction[]) => {
      const notice = showToast(message, duration, buttons, /* preserveAction */ true);
      // Clerk makes controls outside its dialog inert. Keep our notice in
      // its focus scope without taking focus from the user's current action.
      notice.style.zIndex = String(CLERK_MODAL_Z_INDEX + 1);
      signal.addEventListener('abort', () => notice.remove(), { once: true });
      const placeNotice = () => {
        if (retrying || !notice.parentElement) return;
        if (buttons && readyOrDismissed()) return notice.remove();
        const dialog = document.querySelector<HTMLElement>('.cl-modalBackdrop [aria-modal="true"]');
        const host = dialog && !authControlRejection(dialog) ? dialog : document.body;
        if (notice.parentElement !== host) {
          const focused = notice.querySelector<HTMLElement>(':focus');
          host.append(notice);
          focused?.focus({ preventScroll: true });
        }
        if (buttons) setTimeout(placeNotice, 500);
      };
      placeNotice();
      return notice;
    };
    const showLoading = () => {
      if (failure || readyOrDismissed()) return;
      // A reload guard can expire between the loading notice and a script error.
      if (loading?.isConnected && (loading.querySelector('button') || !hostedAvailable || !canLeave())) return;
      loading?.remove();
      showRecovery(`${signingIn ? 'Sign in' : 'Create account'} is still loading…`, true);
    };
    window.addEventListener('error', onScriptError, { capture: true, signal });
    // Close any open or in-flight opposite Clerk modal before opening. Mounting
    // both Clerk v6 portals concurrently lets each focus trap mark the other
    // `inert`, and waiting for an already-mounted modal to finish its async
    // exit animation keeps readiness/dismissal checks from reading the closing
    // surface as the new target.
    closeClerkModal(signingIn ? 'sign-up' : 'sign-in');
    if (route !== 'in-app-retry' && typeof document !== 'undefined' && document.querySelector(CLERK_AUTH_SURFACE_SELECTOR)) {
      if (signingIn) pendingSwitch = signal;
      await waitForClerkModalUnmount(signal);
      if (signal.aborted) {
        endRetry();
        stopObserving();
        return;
      }
    }
    const visible = await waitForClerkSurfaceOpen(open, INITIAL_AUTH_FORM_WAIT_MS, scheduleClerkSurfaceRetry, {
      signal,
      isOpen: readyOrDismissed,
      onOpenError: error => { failure = { error }; },
    }).catch(() => false);
    if (signal.aborted || visible || failure) stopObserving();
    // The late wait pauses until visible, but the early toast's timer does not.
    if (signal.aborted || visible || failure || document.hidden) {
      loading?.remove();
      loading = undefined;
    }
    if (signal.aborted || visible) return;
    whenVisible(() => {
      if (readyOrDismissed()) return stopObserving();
      if (failure) {
        if (!hostedAvailable) return onFail('ui-components-not-ready')(failure.error);
        endRetry();
        return reportClerkSurfaceFailure(action, 'ui-components-not-ready', failure.error, {
          ...defaultSurfaceFailureEffects, notify: showRecovery,
        });
      }
      emitStatus('delayed');
      showLoading();
      void waitForClerkSurfaceOpen(() => {}, LATE_AUTH_FORM_WAIT_MS, scheduleClerkSurfaceRetry, {
        signal,
        isOpen: readyOrDismissed,
      }).catch(() => false).then(() => {
        stopObserving();
        loading?.remove();
        loading = undefined;
        if (!signal.aborted) whenVisible(finish);
      });
    });
  };
  const openClerk = () => { void openAndCheckForm().catch(onFail('auth-form-not-visible')); };
  // The resume hook needs the loaded client, so it runs after the force-load too.
  const openSurface = (): void => {
    // Header Sign In is the only account action (#10464), so a mid-signup
    // click on it still resumes. The hook treats Sign In conservatively
    // (live, undismissed code only, never a resend) so it cannot trap a
    // returning user away from Clerk's sign-in form.
    const intent = signingIn ? 'sign-in' : 'sign-up';
    if (signUpResumeHook?.(openClerk, intent)) return;
    openClerk();
  };
  // Desktop: passkeys and Google cannot run in the WebView, so sign-in and
  // sign-up happen on www.worldmonitor.app in the default browser, with the
  // in-app card as the fallback.
  const openForRuntime = async (): Promise<void> => {
    if (signal.aborted) return;
    // A retry continues the chosen form. Only a new launch chooses between
    // the browser, the pending verification code and the Clerk modal.
    if (route === 'in-app-retry') {
      activateAttempt();
      return openClerk();
    }
    if (PUBLISHABLE_KEY && usesDesktopBrowserSignIn(desktopRelayActive, clerkFapiHost(PUBLISHABLE_KEY))) {
      // A duplicate click rejected by the desktop guard must leave the
      // admitted run's in-app fallback and error reporting intact.
      void startDesktopBrowserSignIn(openSurface, activateAttempt).catch(onFail('desktop-browser-sign-in'));
      return;
    }
    activateAttempt();
    return openSurface();
  };
  if (clerkInstance) {
    return openForRuntime();
  }
  // Deferred-load fast path: user clicked before the idle callback fired.
  // Force the load, then open once the SDK is live so the click never
  // silently no-ops. The header offers Sign In before Clerk loads when no
  // session cookie is visible (#12481); if the load reveals a session anyway,
  // there is nothing to sign in to, and on desktop opening would start a
  // browser sign-in for an account that is already signed in.
  activateAttempt();
  return initClerk()
    .then(() => {
      if (clerkInstance?.user) return;
      return openForRuntime();
    })
    .catch(onLoadFail);
}

let desktopBrowserSignIn: ((deps: import('@/services/desktop-browser-sign-in').BrowserSignInDeps) => Promise<unknown>) | null = null;

async function startDesktopBrowserSignIn(openInApp: () => void, onAdmitted: () => void): Promise<void> {
  const clerk = clerkInstance;
  if (!clerk || !PUBLISHABLE_KEY) return;
  const [{ createSingleFlightSignIn }, { invokeTauri }, { showDesktopSignInWaiting }] = await Promise.all([
    import('@/services/desktop-browser-sign-in'),
    import('@/services/tauri-bridge'),
    import('@/utils/desktop-sign-in-waiting'),
  ]);
  desktopBrowserSignIn ??= createSingleFlightSignIn(() => showToast('Finish signing in in your browser.', 6000));
  await desktopBrowserSignIn({
    fapiHost: clerkFapiHost(PUBLISHABLE_KEY),
    start: (fapiHost) => {
      onAdmitted();
      return invokeTauri('start_desktop_browser_sign_in', { fapiHost });
    },
    finish: () => invokeTauri('finish_desktop_browser_sign_in'),
    cancel: () => invokeTauri('cancel_desktop_browser_sign_in'),
    reloadClient: async () => {
      // Rust swapped in a new client; drop tokens minted for the old one.
      clearClerkTokenCache();
      await clerk.client?.reload();
    },
    setActive: async (sessionId) => {
      await clerk.setActive({ session: sessionId });
    },
    notify: (message) => {
      if (typeof document !== 'undefined') showToast(message, 6000);
    },
    openInApp,
    showWaiting: showDesktopSignInWaiting,
  });
}

/** Resolves after SDK loading and dispatch. Form readiness is checked in the background. */
export function openSignIn(source: SignupIntent = 'other'): Promise<void> {
  return openClerkSurface('open-sign-in', source);
}

function summarizeClerkHydrationError(err: unknown): { name: string; message: string } {
  const sanitize = (raw: string): string => raw.replace(/\?[^\s'"`)]+/g, '').slice(0, 160);
  if (err instanceof Error) {
    return {
      name: (err.name || 'Error').slice(0, 64),
      message: sanitize(err.message || ''),
    };
  }
  return {
    name: 'ThrownValue',
    message: sanitize(String(err)),
  };
}

/** Last non-PII Clerk initialization failure, or null if not failed / since recovered. */
export function getClerkHydrationError(): { name: string; message: string } | null {
  return lastHydrationError ? { ...lastHydrationError } : null;
}

export function isClerkReady(): boolean {
  return clerkInstance !== null;
}

/** Dismissal watchers must ignore the gap between closing and retrying. */
export function isClerkSignInOpen(): boolean {
  return (!!pendingRetry && !pendingRetry.aborted)
    || (!!pendingSwitch && !pendingSwitch.aborted)
    || isClerkModalOpen();
}

function isClerkModalOpen(): boolean {
  if (!clerkInstance || typeof document === 'undefined') return false;
  // Between closing sign-up and opening sign-in no Clerk form is on screen,
  // but sign-in is on its way: dismissal watchers (MCP grant) must not read
  // that gap as a cancel.
  if (signUpEscapeSwitch?.inFlight() || signInEscapeSwitch?.inFlight()) return true;
  try {
    return Boolean(document.querySelector(CLERK_MODAL_SELECTOR));
  } catch {
    return false;
  }
}

const CLERK_SIGN_IN_OPEN_WAIT_MS = 2000;
const CLERK_SURFACE_RETRY_TIMEOUT_MS = 50;

/**
 * Schedule a one-shot retry on the next animation frame when available, and
 * always on a timeout so a background tab that never paints still retries.
 */
function scheduleClerkSurfaceRetry(cb: () => void): void {
  let ran = false;
  const run = (): void => {
    if (ran) return;
    ran = true;
    cb();
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  setTimeout(run, CLERK_SURFACE_RETRY_TIMEOUT_MS);
}

export interface WaitForClerkSurfaceOpenOptions {
  onOpenError?: (err: unknown) => void;
  /** When set, success means this predicate is true, not merely that open() did not throw. */
  isOpen?: () => boolean;
  signal?: AbortSignal;
}

/**
 * Wait until a Clerk surface open succeeds, persistently fails, or the wait
 * cap elapses. Settlement must not depend on rAF-only scheduling. Exported
 * so tests can drive the dual scheduler and wait cap without a Clerk instance.
 *
 * When `isOpen` is provided, a non-throwing `open()` is not enough: the
 * waiter keeps polling until the surface is actually present or the cap
 * elapses. An abort signal rejects without treating the surface as opened.
 */
export function waitForClerkSurfaceOpen(
  open: () => void,
  waitCapMs = CLERK_SIGN_IN_OPEN_WAIT_MS,
  scheduleRetry: (cb: () => void) => void = scheduleClerkSurfaceRetry,
  options?: WaitForClerkSurfaceOpenOptions,
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const { signal, isOpen, onOpenError } = options ?? {};
    let settled = false;
    let presencePoll: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(waitCap);
      clearTimeout(presencePoll);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(signal.reason);
      else resolve(ok);
    };
    const onAbort = () => finish(false);
    const waitCap = setTimeout(() => finish(false), waitCapMs);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });

    const checkPresence = (): void => {
      if (settled) return;
      try {
        if (!isOpen || isOpen()) finish(true);
        else presencePoll = setTimeout(checkPresence, CLERK_SURFACE_RETRY_TIMEOUT_MS);
      } catch {
        // A failed readiness check must never repeat the SDK open.
        finish(false);
      }
    };
    runClerkSurfaceOpen(
      () => {
        if (settled) return;
        open();
        checkPresence();
      },
      err => { finish(false); onOpenError?.(err); },
      scheduleRetry,
    );
  });
}

/**
 * Returns false when Clerk is disabled, failed to load, or the UI surface
 * could not attach.
 */
export async function openSignInAndWait(signal?: AbortSignal): Promise<boolean> {
  if (!isClerkAuthEnabled()) return false;
  try {
    await initClerk();
  } catch {
    return false;
  }
  signal?.throwIfAborted();
  if (!clerkInstance || typeof clerkInstance.openSignIn !== 'function') return false;
  // WebMCP takes over the surface, including any pending dashboard notices.
  currentSurfaceAttempt?.abort();
  closeClerkModal('sign-up');
  const needsUnmountWait = typeof document !== 'undefined' && Boolean(document.querySelector(CLERK_AUTH_SURFACE_SELECTOR));
  const switchSignal = needsUnmountWait ? (signal ?? new AbortController().signal) : undefined;
  if (switchSignal) pendingSwitch = switchSignal;
  try {
    if (needsUnmountWait) {
      await waitForClerkModalUnmount(signal);
      signal?.throwIfAborted();
    }
    return await waitForClerkSurfaceOpen(
      openLoadedClerkSignIn,
      CLERK_SIGN_IN_OPEN_WAIT_MS,
      scheduleClerkSurfaceRetry,
      { isOpen: isClerkModalOpen, signal },
    );
  } finally {
    if (switchSignal && pendingSwitch === switchSignal) pendingSwitch = undefined;
  }
}

/**
 * Open the Clerk sign-up modal.
 *
 * No-op if Clerk is not loaded OR if sign-up is disabled in the Clerk
 * dashboard. Symmetric with openSignIn — used by the "Create account"
 * CTA in AuthHeaderWidget to make the register funnel an explicit
 * first-class action rather than hiding it behind Clerk's sign-in
 * footer link.
 */
export function openSignUp(source: SignupIntent = 'other'): Promise<void> {
  return openClerkSurface('open-sign-up', source);
}

/**
 * Runs when the customer leaves sign-up for sign-in from the sign-up code card,
 * before sign-in opens. The resume controller releases its attempt here, or the
 * next Sign In click would resume the sign-up code card again.
 */
let signUpEscapeHook: (() => void) | null = null;
let signUpEscapeSwitch: SignUpToSignInSwitch | null = null;

export function registerSignUpEscapeHook(hook: (() => void) | null): void {
  signUpEscapeHook = hook;
}

/**
 * Add "Already have an account? Sign in" to Clerk's sign-up code card on every
 * page that loads Clerk. Under strict enumeration protection an existing
 * account typed into sign-up reaches that card and never gets a code.
 */
function installSignUpEscapeToSignIn(clerk: ClerkInstance): void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
  const escapeSwitch = createSignUpToSignInSwitch(clerk);
  signUpEscapeSwitch = escapeSwitch;
  installSignUpSignInEscape(document, () => {
    if (escapeSwitch.inFlight()) return;
    const emailAddress = clerk.client?.signUp?.emailAddress ?? null;
    currentSurfaceAttempt?.abort();
    signUpEscapeHook?.();
    escapeSwitch.run(() => {
      runClerkSurfaceOpen(
        () => clerk.openSignIn({
          appearance: getAppearance(),
          ...signupIntentProps(modalIntent),
          ...(emailAddress ? { initialValues: { emailAddress } } : {}),
        }),
        (err) => reportClerkSurfaceFailure('open-sign-in', 'sign-up-escape', err),
      );
    });
  });
}

let signInEscapeSwitch: SignUpToSignInSwitch | null = null;

export type SignInEscapeFunnel = Pick<SignUpEscapeFunnel, 'shown' | 'clicked'>;

let signInEscapeFunnel: SignInEscapeFunnel | null = null;

export function registerSignInEscapeFunnel(funnel: SignInEscapeFunnel | null): void {
  signInEscapeFunnel = funnel;
}

/**
 * Add "New here? Create an account" to Clerk's sign-in code card. Under strict
 * enumeration protection a new email typed into sign-in reaches that card and
 * never gets a code.
 */
function installSignInEscapeToSignUp(clerk: ClerkInstance): void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
  const escapeSwitch = createSignInToSignUpSwitch(clerk);
  signInEscapeSwitch = escapeSwitch;
  installSignInSignUpEscape(document, () => {
    if (escapeSwitch.inFlight()) return;
    signInEscapeFunnel?.clicked();
    const emailAddress = clerk.client?.signIn?.identifier ?? null;
    currentSurfaceAttempt?.abort();
    escapeSwitch.run(() => {
      runClerkSurfaceOpen(
        () => clerk.openSignUp({
          appearance: getAppearance(),
          ...signupIntentProps(modalIntent),
          ...(emailAddress ? { initialValues: { emailAddress } } : {}),
        }),
        (err) => reportClerkSurfaceFailure('open-sign-up', 'sign-in-escape', err),
      );
    });
  }, () => signInEscapeFunnel?.shown(clerk.client?.signIn?.id ?? null));
}

/**
 * Consulted by `openSignIn()` / `openSignUp()` once Clerk is loaded. Returning
 * true means the resume surface took the click; the open callback is the
 * fallback it may call later if resuming fails.
 */
export type SignUpResumeHook = (openClerkSignUp: () => void, intent: 'sign-in' | 'sign-up') => boolean;

let signUpResumeHook: SignUpResumeHook | null = null;

export function registerSignUpResumeHook(hook: SignUpResumeHook | null): void {
  signUpResumeHook = hook;
}

/** Mount Clerk's SignUp into a host element with the same retry as the modal surfaces. */
export function mountSignUpInto(
  host: HTMLDivElement,
  props: { routing: 'hash'; fallbackRedirectUrl: string },
): void {
  runClerkSurfaceOpen(
    () => clerkInstance?.mountSignUp(host, { ...props, appearance: getAppearance() }),
    (err) => {
      console.error('[clerk] mount-sign-up failed (ui-components-not-ready):', err);
      captureClerkSurfaceFailure('mount-sign-up', err, 'ui-components-not-ready');
    },
  );
}

export function unmountSignUpFrom(host: HTMLDivElement): void {
  clerkInstance?.unmountSignUp(host);
}

/**
 * Epoch ms of the current Clerk user's account creation, or null when
 * signed out. Read at the source rather than projected through
 * getCurrentClerkUser() so analytics can gate fresh-signup detection on
 * a timestamp without widening the UI projection.
 */
export function getClerkUserCreatedAt(): number | null {
  const user = clerkInstance?.user;
  const createdAt = user?.createdAt;
  if (!createdAt) return null;
  return createdAt instanceof Date ? createdAt.getTime() : Number(createdAt);
}

/** Sign out the current user. Pass `{ stayOnPage: true }` to suppress Clerk's afterSignOutUrl navigation. */
export async function signOut(options?: { stayOnPage?: boolean; redirectUrl?: string }): Promise<void> {
  clearClerkTokenCache();
  try { window.dispatchEvent(new Event('wm:explicit-sign-out')); } catch { /* best-effort */ }
  if (options?.stayOnPage) {
    await clerkInstance?.signOut(() => {});
    return;
  }
  if (options?.redirectUrl) {
    await clerkInstance?.signOut({ redirectUrl: options.redirectUrl });
    return;
  }
  await clerkInstance?.signOut();
}

/**
 * Clear the cached Clerk token. Call when:
 *   - Convex signals a 401 via forceRefreshToken
 *   - The observed Clerk user changes (account switch / sign-out)
 *
 * Bumping _tokenGen invalidates any promise that was already awaiting
 * session.getToken() before the clear. When that promise resolves, its
 * closure compares its captured generation to the current one and
 * refuses to write the stale token into the cache or return it to its
 * (now detached) callers. Without the generation check, an A→B switch
 * mid-fetch would let the old promise land A's JWT as B's cache entry
 * and poison the next 50 seconds of requests.
 */
export function clearClerkTokenCache(): void {
  _cachedToken = null;
  _cachedTokenAt = 0;
  _cachedSession = null;
  _tokenInflight = null;
  _tokenGen++;
  _lastRejectedToken = null;
  _clerkClockState = { kind: 'uncalibrated' };
}

/**
 * Get a bearer token for premium API requests.
 * Uses the 'convex' JWT template which includes the `plan` claim.
 * Returns null if no active session.
 *
 * Tokens are cached with in-flight deduplication to prevent concurrent panels
 * from racing against Clerk, bounded by BOTH the flat TTL below and the token's
 * own `exp` (see shouldReuseCachedClerkToken — the TTL alone is not enough).
 * A monotonic _tokenGen counter lets clearClerkTokenCache() invalidate
 * any mid-flight fetch whose result would otherwise paint the previous
 * user's JWT into the new session.
 */
let _cachedToken: string | null = null;
let _cachedTokenAt = 0;
let _cachedSession: ClerkSession | null = null;
let _tokenInflight: Promise<string | null> | null = null;
let _tokenGen = 0;
// Bumped by each new edge rejection. A fetch that started under an older epoch
// still returns to its own callers but may no longer write the cache or the
// clock state, so it cannot restore what the rejection invalidated.
let _tokenEpoch = 0;
let _lastRejectedToken: string | null = null;
// Positive means the client clock is behind the issuer clock. This is measured
// from a token fetched with skipCache so a stale Clerk token cannot masquerade
// as a clock offset. Keep the modes explicit: a trusted zero skew is different
// from an opaque token that can only use the legacy flat TTL.
type ClerkClockState =
  | { kind: 'uncalibrated' }
  | { kind: 'trusted'; skewMs: number }
  | { kind: 'opaque-ttl' }
  | { kind: 'retry-after'; atMs: number };

let _clerkClockState: ClerkClockState = { kind: 'uncalibrated' };
const TOKEN_CACHE_TTL_MS = 50_000;
const CLOCK_CALIBRATION_RETRY_BACKOFF_MS = 5_000;

/**
 * How long before a token's own `exp` we stop reusing it.
 *
 * `server/auth-session.ts` applies only a small, bounded `clockTolerance`.
 * This larger client-side margin keeps cache reuse and request flight time from
 * consuming that entire server-side allowance.
 */
const TOKEN_EXPIRY_SAFETY_MARGIN_MS = 10_000;

function clockSkewMsForReuse(state: ClerkClockState): number | null {
  if (state.kind === 'trusted') return state.skewMs;
  if (state.kind === 'opaque-ttl') return 0;
  return null;
}

function effectiveClerkNowMs(now: number, state: ClerkClockState): number {
  return now + (state.kind === 'trusted' ? state.skewMs : 0);
}

function canCacheClerkToken(state: ClerkClockState): boolean {
  return state.kind === 'trusted' || state.kind === 'opaque-ttl';
}

type ClerkTokenClaimsMs = { exp: number | null; iat: number | null };

function clerkTokenClaims(token: string | null): Record<string, unknown> | null {
  const payload = token?.split('.')[1];
  if (!payload) return null;
  try {
    const b64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const claims: unknown = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
    return claims && typeof claims === 'object' ? claims as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function clerkTokenClaimsMs(token: string | null): ClerkTokenClaimsMs {
  const claims = clerkTokenClaims(token);
  const toEpochMs = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value * 1_000 : null;
  return { exp: toEpochMs(claims?.exp), iat: toEpochMs(claims?.iat) };
}

function clerkTokenSubject(token: string | null): string | null {
  const sub = clerkTokenClaims(token)?.sub;
  return typeof sub === 'string' && sub !== '' ? sub : null;
}

/**
 * The `exp` claim of a Clerk JWT as epoch ms, or null when it cannot be read.
 *
 * Null (rather than throwing, or assuming expiry) keeps an unreadable token on
 * the flat-TTL path — the behaviour that predates this function — so a Clerk
 * token-format change degrades to the old caching instead of signing everyone
 * out. Reading `exp` needs no signature check: the server is the authority, and
 * a forged `exp` can only make this client refresh sooner.
 */
export function clerkTokenExpiresAtMs(token: string | null): number | null {
  return clerkTokenClaimsMs(token).exp;
}

type ClerkTokenReuseInput = {
  token: string | null;
  cachedAt: number;
  now: number;
  /** Issuer time minus client time, measured from a fresh Clerk token. */
  clockSkewMs?: number | null;
};

function shouldReuseCachedClerkTokenWithExpiry(
  input: ClerkTokenReuseInput,
  expiresAt: number | null,
): boolean {
  const { token, cachedAt, now, clockSkewMs } = input;
  if (!token) return false;
  if (now - cachedAt >= TOKEN_CACHE_TTL_MS) return false;
  if (expiresAt === null) return true;
  const effectiveNow = now + (
    typeof clockSkewMs === 'number' && Number.isFinite(clockSkewMs) ? clockSkewMs : 0
  );
  return effectiveNow < expiresAt - TOKEN_EXPIRY_SAFETY_MARGIN_MS;
}

/**
 * Whether the cached token can still sign a request. Both bounds must hold.
 *
 * The TTL alone was the bug (Sentry WORLDMONITOR-XR/XQ, and the May–July 2026
 * WORLDMONITOR-QK ramp): Clerk's `getToken()` is stale-while-revalidate —
 * within 15s of expiry it returns the CACHED token immediately and refreshes
 * in the background — so the premise this cache was built on ("Clerk tokens
 * expire at 60s", i.e. every token arrives fresh) does not hold. Stamping a
 * token that had 12s left with a flat 50s TTL left ~38s in which every request
 * it signed came back 401, healing only when the TTL lapsed. Which Sentry
 * bucket a leftover lands in depends on how dead it is by the time the edge
 * sees it — three outcomes, not two; see Two-Verifier Seam in CONCEPTS.md.
 * Still inside `exp` and rejected by Convex is QK; past `exp` but inside the
 * edge's `clockTolerance` also reaches Convex, and is kept out of QK by the
 * capture skip rather than by any edge 401; only past `exp` AND past that
 * tolerance is refused at the edge (XR/XQ).
 *
 * The TTL is still enforced on top: it is what bounds how long a session that
 * was revoked but not yet expired keeps working.
 */
export function shouldReuseCachedClerkToken(input: ClerkTokenReuseInput): boolean {
  return shouldReuseCachedClerkTokenWithExpiry(input, clerkTokenExpiresAtMs(input.token));
}

type ClerkTokenFetchResult = {
  token: string | null;
  unavailable: boolean;
};

async function fetchClerkToken(session: ClerkSession, skipCache = false): Promise<ClerkTokenFetchResult> {
  const cacheOptions = skipCache ? { skipCache: true } : {};
  let firstRequestSucceeded = false;
  try {
    const token = await session.getToken({ template: 'convex', ...cacheOptions });
    firstRequestSucceeded = true;
    if (token) return { token, unavailable: false };
  } catch { /* Try the standard session token below. */ }
  try {
    return { token: await session.getToken(cacheOptions), unavailable: false };
  } catch {
    return { token: null, unavailable: !firstRequestSucceeded };
  }
}

/**
 * Clerk's standard session token, uncached and with no JWT template.
 *
 * Only the session token carries `sid`; a JWT-template token (the `convex`
 * one `getClerkToken()` prefers) gets just `azp, exp, iat, iss, jti, nbf,
 * sub`. The routes that trade a bearer for a credential outliving it (desktop
 * sign-in, the Pro MCP grant) confirm that `sid` is still live at Clerk, so
 * they must be sent this token. Null when nobody is signed in.
 */
export async function getClerkSessionToken(): Promise<string | null> {
  const session = clerkInstance?.session;
  if (!session) return null;
  const myGen = _tokenGen;
  try {
    // A fresh token: Clerk's cache may hand back one with seconds left, and the
    // route this feeds still has Clerk calls of its own to make before it
    // reads the claims. These are one-shot user clicks, not a hot path.
    const token = await session.getToken({ skipCache: true });
    if (myGen !== _tokenGen || clerkInstance?.session !== session) return null;
    return token;
  } catch {
    return null;
  }
}

export async function getClerkToken(): Promise<string | null> {
  const now = Date.now();
  const clockState = _clerkClockState;
  const calibrationBackoffActive = clockState.kind !== 'retry-after'
    || now < clockState.atMs;
  const clockSkewMs = clockSkewMsForReuse(clockState);
  if (clerkInstance?.session === _cachedSession
    && clockSkewMs !== null
    && calibrationBackoffActive
    && shouldReuseCachedClerkToken({
      token: _cachedToken,
      cachedAt: _cachedTokenAt,
      now,
      clockSkewMs,
    })) {
    return _cachedToken;
  }
  if (_tokenInflight) return _tokenInflight;

  const myGen = _tokenGen;
  const myEpoch = _tokenEpoch;
  const promise: Promise<string | null> = (async () => {
    if (!clerkInstance && PUBLISHABLE_KEY) {
      try { await initClerk(); } catch { /* Clerk load failed, proceed with null */ }
    }
    // If a session invalidation fired during initClerk(), abandon.
    if (myGen !== _tokenGen) return null;
    const session = clerkInstance?.session;
    if (!session) {
      // A signed-out visitor has no session by design. Only a user without one is unexpected.
      if (clerkInstance?.user) {
        console.warn('[clerk] getClerkToken: no session (clerkInstance=true, user=true)');
      }
      return null;
    }
    try {
      // Try the 'convex' template first (includes plan claim for faster server-side checks).
      // Fall back to the standard session token if the template isn't configured in Clerk.
      const initial = await fetchClerkToken(session);
      let token = initial.token;
      const firstFetchedAt = Date.now();
      let refreshUnavailable = false;
      let nextClockState = _clerkClockState;
      let tokenClaims = clerkTokenClaimsMs(token);
      const tokenNeedsRefresh = token && !shouldReuseCachedClerkTokenWithExpiry({
        token,
        cachedAt: firstFetchedAt,
        now: firstFetchedAt,
        clockSkewMs: clockSkewMsForReuse(nextClockState),
      }, tokenClaims.exp);
      const shouldRetryCalibration = nextClockState.kind === 'retry-after'
        && firstFetchedAt >= nextClockState.atMs;
      const calibrationBackoffActive = nextClockState.kind === 'retry-after'
        && !shouldRetryCalibration;
      const shouldCalibrateClock = token !== null && tokenClaims.iat !== null
        && (nextClockState.kind === 'uncalibrated'
          || nextClockState.kind === 'opaque-ttl'
          || shouldRetryCalibration);
      if (shouldRetryCalibration && tokenClaims.iat === null) {
        // Opaque/legacy tokens cannot provide a better clock sample.
        nextClockState = { kind: 'uncalibrated' };
      }
      // A first token cannot establish clock offset safely: it may be an older
      // stale-while-revalidate value whose age is indistinguishable from a fast
      // client clock. Force one fresh token so its iat is an issuer-time sample.
      if (token && ((tokenNeedsRefresh === true && !calibrationBackoffActive) || shouldCalibrateClock)) {
        // Clerk may return a near-expiry cached token while refreshing it in the
        // background. The initiating caller must not receive that stale token:
        // force one server refresh, then accept only a token outside the margin.
        const refreshed = await fetchClerkToken(session, true);
        if (refreshed.token) {
          // A successful fresh response is authoritative for both the token
          // and the issuer/client clock relationship.
          token = refreshed.token;
          tokenClaims = clerkTokenClaimsMs(refreshed.token);
          nextClockState = tokenClaims.iat === null
            ? { kind: 'opaque-ttl' }
            : { kind: 'trusted', skewMs: tokenClaims.iat - Date.now() };
        } else {
          // A failed forced refresh is distinct from a successful refresh that
          // still returns a near-expiry token. Preserve #5933's bounded fallback
          // when a trusted clock sample already exists; without one, returning
          // the original JWT could admit a near-expiry token on a slow client.
          refreshUnavailable = refreshed.unavailable;
          if (shouldCalibrateClock) {
            // Without a trusted sample, the local clock cannot safely decide
            // whether a JWT is still inside the server-side expiry margin.
            // Fail closed until a later bounded retry can calibrate it.
            nextClockState = {
              kind: 'retry-after',
              atMs: Date.now() + CLOCK_CALIBRATION_RETRY_BACKOFF_MS,
            };
          }
        }
      }
      if (nextClockState.kind === 'retry-after' && !shouldRetryCalibration
        && tokenClaims.iat !== null) {
        // A JWT remains unsafe to return while calibration is backed off.
        token = null;
      }
      // Opaque/legacy tokens have no issuer clock to sample. Preserve the
      // pre-existing flat-TTL behavior rather than adding an extra fetch that
      // cannot improve the expiry decision.
      if (token && nextClockState.kind === 'uncalibrated' && !shouldCalibrateClock
        && tokenNeedsRefresh !== true) {
        nextClockState = { kind: 'opaque-ttl' };
      }
      // If the session generation advanced while getToken() was in
      // flight, this JWT belongs to the previous user. Drop it on the
      // floor — do not cache, do not return.
      if (myGen !== _tokenGen || clerkInstance?.session !== session) return null;
      // An edge rejection since this fetch began owns the cache and clock now.
      const mayCommit = myEpoch === _tokenEpoch;
      if (mayCommit && token === null && nextClockState.kind === 'retry-after') {
        _cachedToken = null;
        _cachedTokenAt = 0;
        _cachedSession = null;
      }
      if (mayCommit) _clerkClockState = nextClockState;
      const fetchedAt = Date.now();
      if (shouldReuseCachedClerkTokenWithExpiry({
        token,
        cachedAt: fetchedAt,
        now: fetchedAt,
        clockSkewMs: clockSkewMsForReuse(nextClockState),
      }, tokenClaims.exp)) {
        // Cache only after a trusted clock sample exists, or after the opaque
        // token path has explicitly opted back into the legacy flat TTL.
        if (mayCommit && canCacheClerkToken(nextClockState)) {
          _cachedToken = token;
          _cachedTokenAt = fetchedAt;
          _cachedSession = session;
        }
        return token;
      }
      // Deliberately uncached: serving a near-expiry token for the full TTL is
      // the stacked-cache defect this function was rewritten to fix, so the next
      // caller must go back to Clerk once it is reachable again.
      if (refreshUnavailable) {
        const expiresAt = clerkTokenExpiresAtMs(token);
        if (expiresAt === null || effectiveClerkNowMs(fetchedAt, nextClockState) < expiresAt) return token;
      }
      return null;
    } catch {
      return null;
    } finally {
      // Only clear _tokenInflight if we are still the current generation.
      // If clearClerkTokenCache() fired during our await it has already
      // nulled _tokenInflight AND bumped _tokenGen; a newer caller may
      // have assigned a fresh promise that we must not clobber.
      // A rejection detaches the in-flight fetch the same way, by epoch.
      if (myGen === _tokenGen && myEpoch === _tokenEpoch) _tokenInflight = null;
    }
  })();
  _tokenInflight = promise;
  return promise;
}

/**
 * A replacement for a token the edge just refused with 401, or null when Clerk
 * has nothing different to offer.
 *
 * The client judged `rejected` unexpired, so either its clock sample is off or
 * the request sat between signing and the wire (a frozen tab resumed). The
 * first rejection of a token drops it from the cache, resets the clock state so
 * `getClerkToken()` forces a fresh, uncached token and re-samples the skew, and
 * bumps the epoch so a fetch already in flight (which may hold the same token
 * or a stale clock sample) is neither joined nor allowed to write back.
 *
 * No generation bump: a burst of sibling requests all 401 on the same token,
 * and the generation is the sign-out signal that makes in-flight callers get
 * null. Later rejections of the same token join the first one's refresh.
 *
 * The replacement must belong to the same Clerk user as `rejected`. A 401 that
 * lands after an account switch must not replay the first user's request with
 * the second user's token; an unreadable subject fails closed.
 */
export async function refreshClerkTokenAfterRejection(rejected: string): Promise<string | null> {
  if (rejected !== _lastRejectedToken) {
    _lastRejectedToken = rejected;
    _tokenEpoch++;
    _tokenInflight = null;
    if (_cachedToken === rejected) {
      _cachedToken = null;
      _cachedTokenAt = 0;
      _cachedSession = null;
    }
    _clerkClockState = { kind: 'uncalibrated' };
  }
  const next = await getClerkToken();
  if (!next || next === rejected) return null;
  const subject = clerkTokenSubject(rejected);
  return subject !== null && clerkTokenSubject(next) === subject ? next : null;
}

export function __setClerkInstanceForTests(instance: ClerkInstance | null): void {
  clerkInstance = instance;
  clearClerkTokenCache();
}


/** Get current Clerk user metadata. Returns null if signed out. */
export function getCurrentClerkUser(): {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  plan: 'free' | 'pro';
} | null {
  const user = clerkInstance?.user;
  if (!user) return null;
  const plan = (user.publicMetadata as Record<string, unknown>)?.plan;
  return {
    id: user.id,
    name: user.fullName ?? user.firstName ?? 'User',
    email: user.primaryEmailAddress?.emailAddress ?? '',
    emailVerified: user.primaryEmailAddress?.verification?.status === 'verified',
    image: user.imageUrl ?? null,
    plan: plan === 'pro' ? 'pro' : 'free',
  };
}

/**
 * Subscribe to Clerk auth state changes.
 * Returns unsubscribe function.
 *
 * Callbacks issued before the SDK has finished its deferred load are
 * queued and attached once it does (and fired once at attach time so
 * a cookie-backed session becomes visible without a refresh). The
 * returned detacher works whether the SDK ever loads or not.
 */
export function subscribeClerk(callback: () => void): () => void {
  if (clerkInstance) return clerkInstance.addListener(callback);
  const handle = { detached: false };
  pendingSubscriberDetachers.set(callback, handle);
  pendingSubscribers.push(callback);
  return () => {
    handle.detached = true;
    const i = pendingSubscribers.indexOf(callback);
    if (i >= 0) pendingSubscribers.splice(i, 1);
    const realDetach = activeListenerDetachers.get(callback);
    if (realDetach) {
      realDetach();
      activeListenerDetachers.delete(callback);
    }
  };
}

/**
 * Mount Clerk's UserButton component into a DOM element.
 * Returns an unmount function.
 */
/** A custom avatar-menu entry. The caller translates the label, so this module stays i18n-free. */
export interface AccountMenuEntry {
  readonly label: string;
  readonly onClick: () => void;
}

export interface UserButtonMenuActions {
  readonly billing?: AccountMenuEntry;
  readonly settings?: AccountMenuEntry;
}

type UserButtonProps = NonNullable<Parameters<ClerkInstance['mountUserButton']>[1]>;
type CustomMenuItem = NonNullable<UserButtonProps['customMenuItems']>[number];
type MenuIconKind = 'billing' | 'settings';

function mountMenuIcon(el: HTMLDivElement, kind: MenuIconKind): void {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const paths = kind === 'billing'
    ? [
        'M3 6h18v12H3z',
        'M3 10h18',
        'M7 15h3',
      ]
    : [
        'M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z',
        'M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3A1.7 1.7 0 0 0 10 3V2.8h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1z',
      ];
  for (const d of paths) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  el.replaceChildren(svg);
}

export function createAccountMenuItems(actions: UserButtonMenuActions): CustomMenuItem[] {
  const items: CustomMenuItem[] = [];
  if (actions.billing) {
    items.push({
      label: actions.billing.label,
      onClick: actions.billing.onClick,
      mountIcon: (el) => mountMenuIcon(el, 'billing'),
      unmountIcon: (el) => el?.replaceChildren(),
    });
  }
  if (actions.settings) {
    items.push({
      label: actions.settings.label,
      onClick: actions.settings.onClick,
      mountIcon: (el) => mountMenuIcon(el, 'settings'),
      unmountIcon: (el) => el?.replaceChildren(),
    });
  }
  return items;
}

function getUserButtonProps(actions: UserButtonMenuActions): UserButtonProps {
  return {
    appearance: getAppearance(),
    customMenuItems: createAccountMenuItems(actions),
  };
}

export function mountUserButton(
  el: HTMLDivElement,
  actions: UserButtonMenuActions = {},
): () => void {
  if (!clerkInstance) {
    // Deferred-load path: the avatar widget asked to mount before Clerk
    // finished its idle-callback load. Trigger an immediate load and
    // mount once ready. Track unmount in a sentinel so an early
    // teardown still cancels.
    let cancelled = false;
    let realUnmount: (() => void) | null = null;
    void initClerk().then(() => {
      if (cancelled || !clerkInstance) return;
      clerkInstance.mountUserButton(el, getUserButtonProps(actions));
      realUnmount = () => clerkInstance?.unmountUserButton(el);
    });
    return () => {
      cancelled = true;
      realUnmount?.();
    };
  }
  clerkInstance.mountUserButton(el, getUserButtonProps(actions));
  return () => clerkInstance?.unmountUserButton(el);
}
