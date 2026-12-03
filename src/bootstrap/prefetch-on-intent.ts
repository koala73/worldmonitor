// Start a lazy chunk download when the user shows intent to use a control
// (pointer hover, keyboard focus or touch start), so the click that follows
// finds the module already loaded. The click path still owns loading and
// error reporting.
//
// A failed prefetch is ignored. Vite still dispatches `vite:preloadError` for
// it, with the error as the event's `payload`, and rejects the import with that
// same error. The prefetch records it so the chunk-reload guard skips that one
// failure: hovering must not reload the page. Every other failure, including
// the click's own retry, still reaches the guard.

import { claimPrefetchFailure } from '@/bootstrap/chunk-reload';

const INTENT_EVENTS = ['pointerenter', 'focusin', 'touchstart'] as const;

/**
 * Call `load` once, on the first sign of intent on `target`. The listeners go
 * with the element, so a re-rendered control needs its own call.
 */
export function prefetchOnIntent(
  target: EventTarget | null | undefined,
  load: () => Promise<unknown>,
): void {
  if (!target) return;
  const controller = new AbortController();
  const prefetch = (): void => {
    controller.abort();
    try {
      load().catch(claimPrefetchFailure);
    } catch {
      // A synchronous throw dispatches no preload event; nothing to claim.
    }
  };
  for (const type of INTENT_EVENTS) {
    target.addEventListener(type, prefetch, { once: true, passive: true, signal: controller.signal });
  }
}
