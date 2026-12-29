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

/** Returns the element showing the data, or null once it no longer does. */
export type FirstDataCandidate = () => Element | null | undefined;

let reported = false;
// Like web-vitals: a page that started hidden, or went hidden before the data
// painted, measures the tab switch rather than the load.
let firstHiddenAt = typeof document !== 'undefined' && document.visibilityState === 'hidden' ? 0 : Infinity;
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && firstHiddenAt === Infinity) firstHiddenAt = performance.now();
  }, true);
}

function inViewport(element: Element): boolean {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const height = window.innerHeight || document.documentElement.clientHeight;
  const width = window.innerWidth || document.documentElement.clientWidth;
  return rect.top < height && rect.bottom > 0 && rect.left < width && rect.right > 0;
}

function showsData(element: Element | null | undefined): element is Element {
  return !!element && element.isConnected && inViewport(element);
}

/** `shownAt` is when the data's frame began; hidden before it means the data never painted while visible. */
function record(source: string, shownAt: number, at: number): void {
  reported = true;
  if (shownAt >= firstHiddenAt) return;
  try {
    performance.mark(FIRST_DATA_MARK, { startTime: at, detail: { source } });
  } catch {
    // A browser without mark options still gets the RUM value below.
  }
  reportFirstDataRum(Math.round(at), source);
}

/**
 * Call right after real data was written. The candidate is checked again in
 * the next frame and once more after that frame paints: content that a later
 * write, a lock or the App's layout replaced in between never reached the
 * screen, so it does not count and leaves the measurement to the next
 * candidate. The time recorded is just after the paint, so a debounced or
 * batched write is measured when it reaches the screen, not when it was queued.
 * `paintedAt` is for content already painted before this call: it counts at
 * that time, even if it was replaced or scrolled away since.
 */
export function reportFirstData(source: string, candidate: Element | FirstDataCandidate | null | undefined, paintedAt?: number): void {
  if (reported || !candidate || typeof window === 'undefined' || typeof performance === 'undefined') return;
  const current: FirstDataCandidate = typeof candidate === 'function' ? candidate : () => candidate;
  if (paintedAt !== undefined) {
    record(source, paintedAt, paintedAt);
    return;
  }
  if (!showsData(current())) return;
  requestAnimationFrame(() => {
    if (reported || !showsData(current())) return;
    const frameAt = performance.now();
    // A timer queued from a frame callback runs after that frame paints.
    setTimeout(() => {
      if (reported || !showsData(current())) return;
      record(source, frameAt, performance.now());
    }, 0);
  });
}

/** Whether the page has already recorded its first data, so callers can skip picking a candidate. */
export function isFirstDataReported(): boolean {
  return reported;
}

export function resetFirstDataForTesting(): void {
  reported = false;
  firstHiddenAt = Infinity;
}
