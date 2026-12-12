/**
 * Links abort signals by hand instead of with AbortSignal.any.
 *
 * A fetch whose signal came from AbortSignal.any kills Vercel's edge worker
 * process after enough calls, and Vercel keeps routing requests to the dead
 * worker (`connect ECONNREFUSED 127.0.0.1:<port>`, 2026-12-12 outage, #12270).
 * tests/no-abortsignal-any.test.mjs keeps AbortSignal.any out of every module
 * that server/ and api/ import, including the ones under src/ and shared/.
 *
 * The returned signal aborts with the reason of whichever source aborts first.
 * Call release() once the fetch AND its body read have settled; it removes the
 * listeners from the sources. Releasing earlier would let a body read outlive
 * its deadline.
 *
 * @param {ReadonlyArray<AbortSignal | null | undefined>} signals
 * @returns {{ signal: AbortSignal, release: () => void }}
 */
export function linkAbortSignals(signals) {
  const sources = signals.filter((signal) => signal != null);
  const aborted = sources.find((signal) => signal.aborted);
  if (aborted) return { signal: aborted, release: noop };
  if (sources.length === 1) return { signal: sources[0], release: noop };

  const controller = new AbortController();
  /** @type {Array<[AbortSignal, () => void]>} */
  let listeners = [];
  const release = () => {
    for (const [source, onAbort] of listeners) source.removeEventListener('abort', onAbort);
    listeners = [];
  };
  for (const source of sources) {
    const onAbort = () => {
      release();
      controller.abort(source.reason);
    };
    source.addEventListener('abort', onAbort, { once: true });
    listeners.push([source, onAbort]);
  }
  return { signal: controller.signal, release };
}

/**
 * linkAbortSignals for a call site with no point at which to release. The
 * listeners stay on the sources until one of them aborts or they are collected,
 * so pass only signals that live no longer than the request.
 *
 * @param {ReadonlyArray<AbortSignal | null | undefined>} signals
 * @returns {AbortSignal}
 */
export function anyAbortSignal(signals) {
  return linkAbortSignals(signals).signal;
}

function noop() {}
