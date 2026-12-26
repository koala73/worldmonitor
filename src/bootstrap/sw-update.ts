import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { findReloadBlockingModal } from '@/utils/open-modal';
import { reloadBypassingEdgeCache } from '@/bootstrap/chunk-reload';
import { markPageUnloading } from '@/bootstrap/page-unload-signal';
import { SOFT_RELOAD_MIN_PAGE_AGE_MS, currentSoftReloadHold, type SoftReloadHold } from '@/bootstrap/soft-reload-policy';
import { closestEventTarget } from '@/utils/event-element';

/**
 * How long a dismissed "Update Available" toast stays away. Deploys land about
 * hourly on a working day and a visible tab is no longer reloaded for them, so
 * without this the toast would return after every one.
 */
export const TOAST_SNOOZE_MS = SOFT_RELOAD_MIN_PAGE_AGE_MS;
interface VisibleElementLike {
  checkVisibility?: () => boolean;
  getClientRects?: () => { length: number };
}

interface DocumentLike {
  readonly visibilityState: string;
  querySelector: (sel: string) => Element | null;
  querySelectorAll: (sel: string) => Iterable<Element & VisibleElementLike>;
  createElement: (tag: string) => HTMLElement;
  body: { appendChild: (el: Element) => void; contains: (el: Element | null) => boolean } | null;
  addEventListener: (type: string, cb: () => void) => void;
  removeEventListener: (type: string, cb: () => void) => void;
}

interface ServiceWorkerContainerLike {
  readonly controller: object | null;
  addEventListener: (type: string, cb: () => void) => void;
}

/**
 * Read `navigator.serviceWorker` without letting a hostile context abort boot.
 *
 * `'serviceWorker' in navigator` is TRUE inside an iframe sandboxed without
 * `allow-same-origin` — the property exists on `Navigator.prototype` — but the
 * getter itself throws `SecurityError: Failed to read the 'serviceWorker'
 * property from 'Navigator': Service worker is disabled because the context is
 * sandboxed and lacks the 'allow-same-origin' flag.` So an existence check
 * passes and the first real READ throws, which at module scope takes the rest
 * of the entry module's top-level statements down with it (WORLDMONITOR-Y5).
 *
 * An automation browser can also replace the container with a plain object that
 * has no `addEventListener`, which threw the same way (WORLDMONITOR-1FB).
 *
 * Returns null whenever the container is unreadable, absent or not a real
 * event target, so every caller can treat "no service worker here" as one
 * ordinary branch.
 */
export function readServiceWorkerContainer(
  nav: Navigator = navigator,
): ServiceWorkerContainerLike | null {
  try {
    const container = (nav as { serviceWorker?: ServiceWorkerContainerLike }).serviceWorker;
    return typeof container?.addEventListener === 'function' ? container : null;
  } catch {
    return null;
  }
}

export interface SwUpdateHandlerOptions {
  swContainer?: ServiceWorkerContainerLike;
  document?: DocumentLike;
  reload?: () => void;
  /** Override requestAnimationFrame for testing (defaults to global rAF). */
  raf?: (cb: () => void) => void;
  /** Override setTimeout for testing. */
  setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  /** Override clearTimeout for testing. */
  clearTimer?: (id: ReturnType<typeof setTimeout> | null) => void;
  /** Enable debug logging. Defaults to localStorage.getItem('wm-debug-sw') === '1'. */
  debug?: boolean;
  /** App version string included in debug log entries. */
  version?: string;
  /**
   * Why the tab-hide auto-reload must not fire right now, or null when it may.
   * Default: the live page's sound and age (src/bootstrap/soft-reload-policy.ts).
   */
  softReloadHold?: () => SoftReloadHold | null;
  /** Override the clock (for tests). Default: Date.now. */
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Debug logging (opt-in via localStorage.setItem('wm-debug-sw', '1'))
// Persists a rolling 30-entry log in sessionStorage so it survives page reloads.
// Copy with: JSON.parse(sessionStorage.getItem('wm-sw-debug-log'))
// ---------------------------------------------------------------------------

export const SW_DEBUG_LOG_KEY = 'wm-sw-debug-log';
const SW_DEBUG_LOG_MAX = 30;

// Modal detection moved to src/utils/open-modal.ts so the passkey offer
// controller shares one predicate with this updater. Re-exported because the
// selector is part of this module's existing public surface.
export { RELOAD_BLOCKING_MODAL_SELECTOR } from '@/utils/open-modal';

function appendDebugLog(entry: Record<string, unknown>): void {
  try {
    const raw = sessionStorage.getItem(SW_DEBUG_LOG_KEY);
    const log = (raw ? JSON.parse(raw) : []) as unknown[];
    log.push(entry);
    if (log.length > SW_DEBUG_LOG_MAX) log.splice(0, log.length - SW_DEBUG_LOG_MAX);
    sessionStorage.setItem(SW_DEBUG_LOG_KEY, JSON.stringify(log));
  } catch {}
}

/**
 * Wires up the SW update toast.
 *
 * On each controllerchange after the first (first = initial claim on a new session),
 * shows a dismissible "Update Available" toast.
 *
 * Auto-reload on tab-hide requires the tab to have been visible for at least
 * VISIBLE_DWELL_MS continuously since the toast appeared. This prevents two failure modes:
 *
 * 1. Background infinite loop: update detected in a hidden tab → onHidden fires
 *    immediately → reload → new page → same → loop forever.
 *
 * 2. Session-restore ghost reload: session-restore briefly marks tabs visible for
 *    one animation frame, which would allow a hidden-tab auto-reload prematurely.
 *
 * Dismissing the toast keeps it away for TOAST_SNOOZE_MS; a deploy after that
 * shows it again.
 *
 * The tab-hide auto-reload also waits for the shared quiet rules: nothing
 * playing with sound, and a page old enough that one deploy after another
 * cannot reload the tab each time the viewer looks away. The Reload button
 * ignores them.
 */
export function installSwUpdateHandler(options: SwUpdateHandlerOptions = {}): void {
  // No readable container (sandboxed iframe, or an engine without SW support)
  // means there is nothing to install — and reading it eagerly would throw.
  // Rebound as a non-nullable const so the hoisted helpers below (which TS
  // treats as callable before this guard) see the narrowed type.
  const container = options.swContainer ?? readServiceWorkerContainer();
  if (!container) return;
  const swContainer: ServiceWorkerContainerLike = container;
  const doc = options.document ?? (document as unknown as DocumentLike);
  const reload = options.reload ?? (() => reloadBypassingEdgeCache());
  const raf = options.raf ?? ((cb: () => void) => requestAnimationFrame(() => requestAnimationFrame(cb)));
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((id: ReturnType<typeof setTimeout> | null) => { if (id !== null) clearTimeout(id); });

  const debugEnabled = options.debug ?? (() => {
    try { return localStorage.getItem('wm-debug-sw') === '1'; } catch { return false; }
  })();
  const version = options.version;
  const softReloadHold = options.softReloadHold ?? (() => currentSoftReloadHold(doc));
  const now = options.now ?? Date.now;
  /** No toast before this time: the viewer dismissed one recently. */
  let snoozedUntil = 0;

  function logSw(event: string, extra: Record<string, unknown> = {}): void {
    if (!debugEnabled) return;
    const entry: Record<string, unknown> = {
      event,
      ts: new Date().toISOString(),
      visibility: doc.visibilityState,
      hasController: !!swContainer.controller,
      ...extra,
    };
    if (version !== undefined) entry.version = version;
    console.log('[SWDEBUG]', entry);
    appendDebugLog(entry);
  }

  // Minimum time the tab must remain visible after the toast appears before
  // auto-reload on tab-hide is enabled.
  const VISIBLE_DWELL_MS = 5_000;

  let currentOnHidden: (() => void) | null = null;
  let currentDwellCancel: (() => void) | null = null;

  const showToast = (): void => {
    if (currentOnHidden) {
      doc.removeEventListener('visibilitychange', currentOnHidden);
      currentOnHidden = null;
    }
    // P2: cancel stale dwell timer from the superseded toast so it cannot
    // fire after the toast is gone (prevents debug log pollution).
    if (currentDwellCancel) {
      currentDwellCancel();
      currentDwellCancel = null;
    }
    doc.querySelector('.update-toast')?.remove();

    const body = doc.body;
    if (!body) return;

    const toast = doc.createElement('div');
    toast.className = 'update-toast';
    setTrustedHtml(toast, trustedHtml(`
      <div class="update-toast-icon">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="23 4 23 10 17 10"/>
          <path d="M20.49 15a9 9 0 1 1-.49-4.9L23 10"/>
        </svg>
      </div>
      <div class="update-toast-body">
        <div class="update-toast-title">Update Available</div>
        <div class="update-toast-detail">A new version is ready.</div>
      </div>
      <button class="update-toast-action" data-action="reload">Reload</button>
      <button class="update-toast-dismiss" data-action="dismiss" aria-label="Dismiss">\u00d7</button>
    `, "legacy direct innerHTML migration"));

    let dismissed = false;
    let autoReloadAllowed = false;
    let dwellTimerId: ReturnType<typeof setTimer> | null = null;

    const startDwellTimer = (): void => {
      if (dwellTimerId !== null || dismissed || autoReloadAllowed) return;
      logSw('dwell-timer-started', { delayMs: VISIBLE_DWELL_MS });
      dwellTimerId = setTimer(() => {
        dwellTimerId = null;
        autoReloadAllowed = true;
        logSw('dwell-timer-expired', { autoReloadAllowed: true });
      }, VISIBLE_DWELL_MS);
    };

    // If already visible when the toast appears, start the dwell timer immediately.
    if (doc.visibilityState === 'visible') startDwellTimer();

    logSw('toast-shown', { wasVisible: doc.visibilityState === 'visible' });

    const onHidden = (): void => {
      if (doc.visibilityState === 'visible') {
        // Tab returned to foreground — start dwell timer if not already running.
        logSw('visibility-visible');
        startDwellTimer();
        return;
      }
      // P1: hidden time must not count toward the dwell window — cancel the
      // in-flight timer so the full VISIBLE_DWELL_MS restarts on next foreground.
      if (!autoReloadAllowed && dwellTimerId !== null) {
        clearTimer(dwellTimerId);
        dwellTimerId = null;
        logSw('dwell-timer-cancelled-on-hide');
      }
      logSw('visibility-hidden', { autoReloadAllowed, dismissed });
      if (!dismissed && autoReloadAllowed && doc.body?.contains(toast)) {
        // Don't interrupt an in-flight modal flow (Clerk email-code wait,
        // Settings, ⌘K search, etc.). The reload stays armed — next tab-hide
        // after the modal closes will fire it. User can also click Reload
        // in the toast manually at any time.
        // An overlay that declared itself reload-safe (the onboarding popover,
        // the SignalModal) does not count: it holds nothing a reload would
        // lose. See src/utils/open-modal.ts and WORLDMONITOR-15X.
        const blocker = findReloadBlockingModal(doc);
        if (blocker !== null) {
          logSw('auto-reload-suppressed-modal-open', { blockedBy: blocker.label, reloadPolicy: blocker.policy });
          return;
        }
        // Stays armed like the modal case: a later tab-hide retries.
        const hold = softReloadHold();
        if (hold !== null) {
          logSw('auto-reload-held', { hold });
          return;
        }
        logSw('auto-reload-triggered');
        markPageUnloading();
        reload();
      }
    };

    toast.addEventListener('click', (e) => {
      const action = closestEventTarget<HTMLElement>(e.target, '[data-action]')?.dataset.action;
      if (action === 'reload') {
        clearTimer(dwellTimerId);
        dwellTimerId = null;
        currentDwellCancel = null;
        logSw('reload-clicked');
        markPageUnloading();
        // reload:user-initiated — the user pressed Reload, so the modal guard
        // does not apply. Deferring a direct instruction would be a bug, not a
        // protection. The marker is what keeps this exception explicit rather
        // than implied by the shape of the enclosing installer.
        reload();
      } else if (action === 'dismiss') {
        clearTimer(dwellTimerId);
        dwellTimerId = null;
        currentDwellCancel = null;
        dismissed = true;
        snoozedUntil = now() + TOAST_SNOOZE_MS;
        logSw('dismiss-clicked');
        doc.removeEventListener('visibilitychange', onHidden);
        currentOnHidden = null;
        toast.classList.remove('visible');
        setTimeout(() => toast.remove(), 300);
      }
    });

    currentOnHidden = onHidden;
    currentDwellCancel = () => { clearTimer(dwellTimerId); dwellTimerId = null; };
    doc.addEventListener('visibilitychange', onHidden);
    body.appendChild(toast);
    raf(() => toast.classList.add('visible'));
  };

  let hadController = !!swContainer.controller;
  logSw('handler-installed', { hadController });
  swContainer.addEventListener('controllerchange', () => {
    logSw('controllerchange', { hadController });
    if (!hadController) {
      hadController = true;
      return;
    }
    if (now() < snoozedUntil) {
      logSw('toast-snoozed');
      return;
    }
    showToast();
  });
}
