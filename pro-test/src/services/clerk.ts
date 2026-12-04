import type { Clerk } from '@clerk/clerk-js';
import { protectClerkDomFromTranslators } from './clerk-dom-safety';
import { EULA_PATH, PRIVACY_PATH } from '../../../shared/legal';
import {
  SIGN_IN_CODE_SUBTITLE,
  SIGN_UP_CODE_SUBTITLE,
  installSignInSignUpEscape,
  installSignUpSignInEscape,
  createSignInToSignUpSwitch,
  createSignUpToSignInSwitch,
  type SignInSwitchDeps,
  type SignUpSwitchDeps,
} from '../../../shared/clerk-sign-up-escape';
import type { SignUpEscapeFunnel } from '../../../shared/sign-up-escape-funnel';

export type LoadedClerk = InstanceType<typeof Clerk>;
export type ClerkUserResource = NonNullable<LoadedClerk['user']>;

export const SITE_DATA_BLOCKED_MESSAGE = 'Your browser is blocking cookies and site data for worldmonitor.app. Allow them for this site, then try again.';

export class SiteDataBlockedError extends Error {
  override name = 'SiteDataBlockedError';
}

const MONO_FONT = "'SF Mono', Monaco, 'Cascadia Code', 'Fira Code', monospace";

// Exact runtime versions loaded from the Clerk Frontend API, matching
// src/services/clerk.ts (#7352). Kept in lockstep by clerk-runtime-version-pin.
const CLERK_JS_VERSION = typeof __CLERK_JS_VERSION__ !== 'undefined' ? __CLERK_JS_VERSION__ : '';
const CLERK_UI_VERSION = '1.42.4';

let clerk: LoadedClerk | null = null;
let clerkLoadPromise: Promise<LoadedClerk> | null = null;
let scheduledClerkLoadPromise: Promise<LoadedClerk> | null = null;
let umdLoadPromise: Promise<void> | null = null;
const clerkLoadSubscribers = new Set<(clerk: LoadedClerk) => void>();

function getClerkInstance(): LoadedClerk | undefined {
  return (window as unknown as { Clerk?: LoadedClerk }).Clerk;
}

function getClerkUICtor(): unknown {
  return (window as unknown as { __internal_ClerkUICtor?: unknown }).__internal_ClerkUICtor;
}

function clerkFapiHost(publishableKey: string): string {
  const encoded = publishableKey.replace(/^pk_(live|test)_/, '');
  try {
    return atob(encoded).replace(/\$+$/, '');
  } catch {
    return '';
  }
}

/** Bound Clerk UMD <script> injection so a blackholed CDN never spins forever. */
export const CLERK_SCRIPT_LOAD_TIMEOUT_MS = 15_000;

export function injectScript(
  src: string,
  attrs?: Record<string, string>,
  timeoutMs = CLERK_SCRIPT_LOAD_TIMEOUT_MS,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    if (attrs) for (const [k, v] of Object.entries(attrs)) script.setAttribute(k, v);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // Leave the tag in the document. The download keeps going and the
      // browser still runs the script when it arrives; clerk.browser.js then
      // looks up its key with document.querySelector, so a removed tag makes
      // it throw "Missing publishableKey". A late run that succeeds sets
      // window.Clerk, which the next loadClerkUmd() call picks up.
      const err = new Error(`[clerk] timed out loading ${src}`);
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);
    script.addEventListener('load', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    }, { once: true });
    script.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      script.remove();
      reject(new Error(`[clerk] failed to load ${src}`));
    }, { once: true });
    document.head.appendChild(script);
  });
}

function loadClerkUmd(publishableKey: string): Promise<void> {
  if (getClerkInstance() && getClerkUICtor()) return Promise.resolve();
  if (umdLoadPromise) return umdLoadPromise;
  umdLoadPromise = (async () => {
    const host = clerkFapiHost(publishableKey);
    if (!host) throw new Error('[clerk] cannot derive Frontend API host from publishable key');
    const base = `https://${host}/npm`;
    await Promise.all([
      getClerkUICtor()
        ? Promise.resolve()
        : injectScript(`${base}/@clerk/ui@${CLERK_UI_VERSION}/dist/ui.browser.js`),
      getClerkInstance()
        ? Promise.resolve()
        : injectScript(`${base}/@clerk/clerk-js@${CLERK_JS_VERSION}/dist/clerk.browser.js`, {
            'data-clerk-publishable-key': publishableKey,
          }),
    ]);
    if (!getClerkInstance()) throw new Error('[clerk] clerk.browser.js loaded but window.Clerk instance missing');
    if (!getClerkUICtor()) throw new Error('[clerk] ui.browser.js loaded but window.__internal_ClerkUICtor missing');
  })().catch((e) => {
    umdLoadPromise = null;
    throw e;
  });
  return umdLoadPromise;
}

function installClerkVirtualLinkGuard(target: Window): () => void {
  const guard = (event: MouseEvent) => {
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (anchor instanceof HTMLAnchorElement && anchor.pathname.startsWith('/CLERK-ROUTER/')) {
      event.preventDefault();
    }
  };
  target.addEventListener('click', guard, true);
  return () => target.removeEventListener('click', guard, true);
}

/** Where a sign-in or sign-up opened for checkout returns to, so the checkout resumes. */
export interface AuthReturnUrls {
  afterSignInUrl: string;
  afterSignUpUrl: string;
}

let authReturnUrls: AuthReturnUrls | null = null;

/**
 * Record the return URLs the open auth form was given (null for the nav Sign
 * in). The sign-up code card's Sign in escape reopens sign-in with them, so a
 * buyer who already has an account still lands back in checkout.
 */
export function setAuthReturnUrls(urls: AuthReturnUrls | null): void {
  authReturnUrls = urls;
}

/**
 * The Sign in action for the sign-up code card: an existing account typed into
 * sign-up. A second click while the switch runs is ignored.
 */
export function createSignInEscape(instance: LoadedClerk, switchDeps?: SignInSwitchDeps): () => void {
  const escapeSwitch = createSignUpToSignInSwitch(instance, switchDeps);
  return () => {
    const emailAddress = instance.client?.signUp?.emailAddress ?? null;
    const returnUrls = authReturnUrls;
    escapeSwitch.run(() => instance.openSignIn({
      ...(returnUrls ? {
        forceRedirectUrl: returnUrls.afterSignInUrl,
        signUpForceRedirectUrl: returnUrls.afterSignUpUrl,
      } : {}),
      ...(emailAddress ? { initialValues: { emailAddress } } : {}),
    }));
  };
}

/**
 * Analytics for the sign-in code card's Create an account action. checkout.ts
 * registers it with its queued Umami tracker; this module cannot import that
 * one, which imports this.
 */
let signUpEscapeFunnel: SignUpEscapeFunnel | null = null;

export function registerSignUpEscapeFunnel(funnel: SignUpEscapeFunnel | null): void {
  signUpEscapeFunnel = funnel;
  // The funnel loads apart from Clerk; a sign-in Clerk already reported
  // would otherwise wait for an auth change this page may never see.
  if (clerk) reportSignedIn(clerk);
}

function reportSignedIn(instance: LoadedClerk): void {
  try {
    const createdAt = instance.user?.createdAt;
    signUpEscapeFunnel?.signedIn(createdAt ? new Date(createdAt).getTime() : null);
  } catch {
    /* analytics can never break sign-in */
  }
}

/**
 * The Create an account action for the sign-in code card: a new email typed
 * into sign-in. A second click while the switch runs is ignored.
 */
export function createSignUpEscape(instance: LoadedClerk, switchDeps?: SignUpSwitchDeps): () => void {
  const escapeSwitch = createSignInToSignUpSwitch(instance, switchDeps);
  return () => {
    if (escapeSwitch.inFlight()) return;
    signUpEscapeFunnel?.clicked();
    const emailAddress = instance.client?.signIn?.identifier ?? null;
    const returnUrls = authReturnUrls;
    escapeSwitch.run(() => instance.openSignUp({
      ...(returnUrls ? {
        forceRedirectUrl: returnUrls.afterSignUpUrl,
        signInForceRedirectUrl: returnUrls.afterSignInUrl,
      } : {}),
      ...(emailAddress ? { initialValues: { emailAddress } } : {}),
    }));
  };
}

export async function ensureClerk(): Promise<LoadedClerk> {
  if (clerk) return clerk;
  if (clerkLoadPromise) return clerkLoadPromise;
  clerkLoadPromise = loadClerk().catch((err) => {
    clerkLoadPromise = null;
    throw err;
  });
  return clerkLoadPromise;
}

export function scheduleClerkLoad(): Promise<LoadedClerk> | null {
  if (clerk) return Promise.resolve(clerk);
  if (clerkLoadPromise) return clerkLoadPromise;
  if (scheduledClerkLoadPromise) return scheduledClerkLoadPromise;
  if (typeof window === 'undefined') return null;
  if (!import.meta.env.VITE_CLERK_PUBLISHABLE_KEY) return null;

  scheduledClerkLoadPromise = new Promise((resolve, reject) => {
    const startLoad = (): void => {
      ensureClerk().then((loadedClerk) => {
        scheduledClerkLoadPromise = null;
        resolve(loadedClerk);
      }, (err) => {
        scheduledClerkLoadPromise = null;
        reject(err);
      });
    };

    const ric = (window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }).requestIdleCallback;
    if (typeof ric === 'function') {
      ric(startLoad, { timeout: 4000 });
      return;
    }

    if (document.readyState === 'complete') {
      setTimeout(startLoad, 0);
    } else {
      window.addEventListener('load', () => setTimeout(startLoad, 0), { once: true });
    }
  });

  return scheduledClerkLoadPromise;
}

export function subscribeClerkLoaded(cb: (clerk: LoadedClerk) => void): () => void {
  clerkLoadSubscribers.add(cb);
  if (clerk) cb(clerk);
  return () => {
    clerkLoadSubscribers.delete(cb);
  };
}

function publishClerkLoaded(instance: LoadedClerk): void {
  for (const cb of clerkLoadSubscribers) {
    try {
      cb(instance);
    } catch (err) {
      console.error('[auth] Clerk load subscriber threw:', err);
    }
  }
}

async function loadClerk(): Promise<LoadedClerk> {
  try {
    // Throws SecurityError when the browser blocks site data; Clerk cannot hold a session then.
    void window.localStorage;
  } catch (cause) {
    throw new SiteDataBlockedError('localStorage is not readable', { cause });
  }
  const key = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;
  if (!key) throw new Error('VITE_CLERK_PUBLISHABLE_KEY not set');
  await loadClerkUmd(key);
  const instance = getClerkInstance();
  if (!instance) throw new Error('[clerk] window.Clerk unavailable after load');
  const stopTranslatorProtection = protectClerkDomFromTranslators();
  try {
    await instance.load({
      clerkUICtor: getClerkUICtor(),
      afterSignOutUrl: 'https://www.worldmonitor.app/pro',
      // Signed-out checkout opens sign-up (#10842). English only, like the rest
      // of the modal; sign-in keeps Clerk's defaults apart from its code card.
      localization: {
        signUp: {
          start: {
            title: 'Create your account',
            subtitle: 'If you picked a plan, secure checkout opens next.',
          },
          emailCode: { subtitle: SIGN_UP_CODE_SUBTITLE },
        },
        signIn: {
          emailCode: { subtitle: SIGN_IN_CODE_SUBTITLE },
        },
      },
      appearance: {
        // Sign-up carries the same assent line as checkout (#6976): Clerk renders
        // Terms/Privacy links in the auth card footer when these are set, so the
        // documents are presented at account creation, not only at purchase.
        layout: {
          // The EULA, not the Terms: sign-up should show the document that
          // states what the account is licensed to do (#6983). Clerk exposes one
          // "terms" slot; the EULA links the Terms from its section 2.
          termsPageUrl: EULA_PATH,
          privacyPageUrl: PRIVACY_PATH,
        },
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
        },
      },
    } as Parameters<LoadedClerk['load']>[0]);
  } catch (error) {
    stopTranslatorProtection();
    throw error;
  }

  // Only publish the instance after load() succeeds, so a failed load does not
  // wedge ensureClerk()'s retry path.
  clerk = instance;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    installClerkVirtualLinkGuard(window);
  }
  if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
    installSignUpSignInEscape(document, createSignInEscape(instance));
    installSignInSignUpEscape(
      document,
      createSignUpEscape(instance),
      () => signUpEscapeFunnel?.shown(instance.client?.signIn?.id ?? null),
    );
  }
  try {
    instance.addListener(() => reportSignedIn(instance));
  } catch {
    /* analytics can never break sign-in */
  }
  reportSignedIn(instance);
  publishClerkLoaded(clerk);
  return clerk;
}
