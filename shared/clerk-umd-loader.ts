/**
 * Shared UMD script injection and timeout-budget helpers for loading Clerk's
 * browser bundles from the Frontend API across the dashboard and /pro apps.
 */

/** Bound Clerk UMD <script> injection so a blackholed CDN never spins forever. */
export const CLERK_SCRIPT_LOAD_TIMEOUT_MS = 15_000;

export const SITE_DATA_BLOCKED_MESSAGE = 'Your browser is blocking cookies and site data for worldmonitor.app. Allow them for this site, then try again.';

export class SiteDataBlockedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SiteDataBlockedError';
  }
}

export function requireClerkSiteData(): void {
  try {
    void window.localStorage;
  } catch (cause) {
    if (!(cause instanceof Error && cause.name === 'SecurityError')) throw cause;
    throw new SiteDataBlockedError('localStorage is not readable', { cause });
  }
}

interface InFlightScript {
  doc: Document;
  script: HTMLScriptElement;
  promise: Promise<void>;
}

const inFlightScripts = new Map<string, InFlightScript>();

/** Test-only reset for shared in-flight `<script>` tracking. */
export function resetInFlightClerkScriptsForTests(): void {
  inFlightScripts.clear();
}

/**
 * Inject a `<script>` from the Frontend API — or attach to an identical
 * still-downloading tag left in the document after an earlier timeout — and
 * reject with `TimeoutError` if it does not finish loading within `timeoutMs`.
 *
 * Leaving a timed-out `<script>` in `document.head` lets a slow download run
 * when it arrives and lets `clerk.browser.js` find its
 * `data-clerk-publishable-key` attribute (#11782). Reusing that in-flight tag
 * prevents retries from stacking duplicate downloads or double-executing the
 * UMD bundle while giving each caller its own timeout deadline.
 */
export function injectScript(
  src: string,
  attrs?: Record<string, string>,
  timeoutMs = CLERK_SCRIPT_LOAD_TIMEOUT_MS,
): Promise<void> {
  const currentDoc = document;
  let entry = inFlightScripts.get(src);
  if (!entry || entry.doc !== currentDoc || entry.script.isConnected === false) {
    const script = currentDoc.createElement('script');
    script.src = src;
    script.async = true;
    if (attrs) for (const [k, v] of Object.entries(attrs)) script.setAttribute(k, v);

    const promise = new Promise<void>((resolve, reject) => {
      script.addEventListener('load', () => {
        if (inFlightScripts.get(src)?.promise === promise) {
          inFlightScripts.delete(src);
        }
        resolve();
      }, { once: true });
      script.addEventListener('error', () => {
        if (inFlightScripts.get(src)?.promise === promise) {
          inFlightScripts.delete(src);
        }
        script.remove();
        reject(new Error(`[clerk] failed to load ${src}`));
      }, { once: true });
      currentDoc.head.appendChild(script);
    });
    // Prevent an unhandled rejection if a timed-out tag later fires `error`
    // while no caller is awaiting it.
    promise.catch(() => {});

    entry = { doc: currentDoc, script, promise };
    inFlightScripts.set(src, entry);
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new Error(`[clerk] timed out loading ${src}`);
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);

    entry.promise.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function awaitWithDeadline<T>(
  promise: Promise<T>,
  remainingMs: number,
  onLocalTimeout: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onLocalTimeout();
      const err = new Error('[clerk] timed out loading Clerk');
      err.name = 'TimeoutError';
      reject(err);
    }, Math.max(0, remainingMs));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Join an in-flight Clerk load or start a new one. When `freshTimeout` is true
 * (interactive/eager calls) and a pre-existing in-flight load fails with
 * `TimeoutError`, retry until this caller's `timeoutMs` budget expires so a
 * nearly-expired background preload or earlier retry does not cut short a
 * user's Sign In or Checkout click, while also bounding the wait to `timeoutMs`.
 */
export async function joinOrStartClerkLoad<T>(
  getInFlight: () => Promise<T> | null,
  start: (timeoutMs: number) => Promise<T>,
  freshTimeout = true,
  timeoutMs = CLERK_SCRIPT_LOAD_TIMEOUT_MS,
): Promise<T> {
  const existing = getInFlight();
  if (!freshTimeout) {
    return existing ?? start(timeoutMs);
  }
  const deadline = Date.now() + timeoutMs;
  let current = existing ?? start(timeoutMs);
  let canRetry = existing !== null;
  let boundToDeadline = existing !== null;
  while (true) {
    let localTimedOut = false;
    try {
      const remainingMs = deadline - Date.now();
      return await (boundToDeadline
        ? awaitWithDeadline(current, remainingMs, () => { localTimedOut = true; })
        : current);
    } catch (err) {
      const remainingMs = deadline - Date.now();
      if (
        localTimedOut
        || !canRetry
        || remainingMs <= 0
        || !(err instanceof Error)
        || err.name !== 'TimeoutError'
      ) {
        throw err;
      }
      const next = getInFlight();
      canRetry = next !== null;
      boundToDeadline = true;
      current = next ?? start(remainingMs);
    }
  }
}
