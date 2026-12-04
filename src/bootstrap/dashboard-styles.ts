/**
 * The deferred dashboard stylesheet.
 *
 * The build (deferDashboardStylesheetLinks in vite.config.ts) emits the large
 * dashboard CSS as <link media="print" data-wm-deferred-style="dashboard"> plus
 * a <noscript> blocking copy, so it does not block the boot skeleton's first
 * paint. The selector below MUST stay in lockstep with the attribute the build
 * writes.
 */
const DEFERRED_DASHBOARD_STYLE_SELECTOR = 'link[data-wm-deferred-style="dashboard"]';

/** Longest the skeleton waits for a stylesheet that fires neither load nor error. */
const DASHBOARD_STYLES_WAIT_CAP_MS = 10_000;

/** Apply the deferred stylesheet by flipping its media from "print" to "all". */
export function activateDeferredDashboardStyles(doc: Document = document): void {
  doc.querySelectorAll<HTMLLinkElement>(DEFERRED_DASHBOARD_STYLE_SELECTOR).forEach((link) => {
    link.media = 'all';
  });
}

/**
 * Resolves once the deferred stylesheet has loaded. The skeleton->app swap
 * waits on this: the skeleton is styled by inline critical CSS, the real
 * dashboard is not, so swapping before the sheet lands paints the dashboard
 * unstyled and moves all of it when the sheet applies. That happens whenever
 * the JavaScript is cached and the stylesheet is not, as after a deploy that
 * changed CSS.
 *
 * A failed or stalled stylesheet resolves too (error event, then the cap), so
 * the boot is never stranded on the skeleton. Resolves at once when the page
 * has no deferred link (dev server, desktop, tests).
 */
export function whenDashboardStylesReady(
  doc: Document = document,
  capMs: number = DASHBOARD_STYLES_WAIT_CAP_MS,
): Promise<void> {
  const pending = Array.from(
    doc.querySelectorAll<HTMLLinkElement>(DEFERRED_DASHBOARD_STYLE_SELECTOR),
  ).filter((link) => !link.sheet);
  if (pending.length === 0) return Promise.resolve();

  return new Promise<void>((resolve) => {
    let remaining = pending.length;
    const cap = setTimeout(resolve, capMs);
    const settle = (): void => {
      remaining -= 1;
      if (remaining > 0) return;
      clearTimeout(cap);
      resolve();
    };
    for (const link of pending) {
      link.addEventListener('load', settle, { once: true });
      link.addEventListener('error', settle, { once: true });
    }
  });
}
