import { reportFirstDataRum } from './debugbear-rum';

/**
 * The dashboard's north-star timing: when the first real data a visitor can
 * see is painted. LCP is a poor proxy on /dashboard: its candidate is often
 * skeleton copy that paints before any data, and a late, larger panel can
 * replace an early real one. Real data here means the World Brief painted into
 * the boot skeleton, or a first-screen panel showing fetched content. Loading,
 * empty, error and locked states never stop the clock, and neither does a
 * panel outside the viewport.
 *
 * Recorded once per page as the `wm:first-data` mark, which DebugBear's lab
 * tests report as `mark.wm:first-data`, and as RUM `metric4` with the winning
 * source in `tag5`. Uphill reads both (docs/perf/uphill.md).
 */

export const FIRST_DATA_MARK = 'wm:first-data';

let reported = false;
// Like web-vitals: a page that started hidden, or went hidden before the data
// painted, measures the tab switch rather than the load.
let firstHiddenAt = typeof document !== 'undefined' && document.visibilityState === 'hidden' ? 0 : Infinity;
if (typeof document !== 'undefined' && firstHiddenAt === Infinity) {
  const onVisibilityChange = () => {
    if (document.visibilityState !== 'hidden') return;
    firstHiddenAt = performance.now();
    document.removeEventListener('visibilitychange', onVisibilityChange, true);
  };
  document.addEventListener('visibilitychange', onVisibilityChange, true);
}

function inViewport(element: Element): boolean {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const height = window.innerHeight || document.documentElement.clientHeight;
  const width = window.innerWidth || document.documentElement.clientWidth;
  return rect.top < height && rect.bottom > 0 && rect.left < width && rect.right > 0;
}

/**
 * Call right after `element` received real data. The time recorded is the
 * next frame after the write, so a debounced or batched write is measured
 * when it reaches the screen, not when it was queued.
 */
export function reportFirstData(source: string, element: Element | null | undefined): void {
  if (reported || !element || typeof window === 'undefined' || typeof performance === 'undefined') return;
  if (!element.isConnected || !inViewport(element)) return;
  reported = true;
  requestAnimationFrame(() => {
    setTimeout(() => {
      const at = performance.now();
      if (at >= firstHiddenAt) return;
      try {
        performance.mark(FIRST_DATA_MARK, { startTime: at, detail: { source } });
      } catch {
        // A browser without mark options still gets the RUM value below.
      }
      reportFirstDataRum(Math.round(at), source);
    }, 0);
  });
}

export function resetFirstDataForTesting(): void {
  reported = false;
  firstHiddenAt = Infinity;
}
