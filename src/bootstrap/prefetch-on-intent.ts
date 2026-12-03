// Start a lazy chunk download when the user shows intent to use a control
// (pointer hover, keyboard focus or touch start), so the click that follows
// finds the module already loaded. The click path still owns loading and
// error reporting.
//
// A failed prefetch is ignored. Vite still dispatches `vite:preloadError` for
// it, so the prefetch marks those events and the chunk-reload guard skips
// them: hovering must not reload the page. The claim ends when the prefetch
// settles or the user clicks the control, so a failed click import still
// reaches the guard as before.

import { markPrefetchChunkClaim } from '@/bootstrap/chunk-reload';

const INTENT_EVENTS = ['pointerenter', 'focusin', 'touchstart'] as const;

interface PrefetchRuntime {
  /** Where Vite dispatches `vite:preloadError`. Defaults to `window`. */
  preloadErrorTarget?: EventTarget;
}

/**
 * Call `load` once, on the first sign of intent on `target`. The listeners go
 * with the element, so a re-rendered control needs its own call.
 */
export function prefetchOnIntent(
  target: EventTarget | null | undefined,
  load: () => Promise<unknown>,
  runtime: PrefetchRuntime = {},
): void {
  if (!target) return;
  const controller = new AbortController();
  const prefetch = (): void => {
    controller.abort();
    const errorTarget = runtime.preloadErrorTarget
      ?? (typeof window === 'undefined' ? undefined : window);
    errorTarget?.addEventListener('vite:preloadError', markPrefetchChunkClaim);
    const release = (): void => errorTarget?.removeEventListener('vite:preloadError', markPrefetchChunkClaim);
    // A click commits the user: from then on a failure belongs to the click's
    // own import. Capture runs before the control's click handler starts it.
    target.addEventListener('click', release, { once: true, capture: true });
    let pending: Promise<unknown>;
    try {
      pending = load();
    } catch {
      release();
      return;
    }
    // Vite dispatches the event before the import rejects, so the claim is
    // still attached when it fires.
    pending.then(release, release);
  };
  for (const type of INTENT_EVENTS) {
    target.addEventListener(type, prefetch, { once: true, passive: true, signal: controller.signal });
  }
}
