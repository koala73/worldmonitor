import { vi } from 'vitest';
import { bilateralHs4Timing } from '../../../server/worldmonitor/supply-chain/v1/_bilateral-hs4-lazy';

interface PendingSleep {
  ms: number;
  target: number;
  resolve: () => void;
}

interface ActiveSignal {
  deadline: number;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
}

export interface VirtualBilateralClock {
  waitsMs: number[];
  setSkew(ms: number): void;
  dispose(): void;
}

const timeoutError = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');

/**
 * Virtualizes only `_bilateral-hs4-lazy`'s pacing sleeps and request timeout
 * signals while keeping monotonic (`performance.now`, `AbortSignal`) and wall
 * (`Date.now`) clocks coherent. Global `setTimeout`/`clearTimeout` stay untouched.
 */
export function installVirtualBilateralClock(): VirtualBilateralClock {
  const realDateNow = Date.now.bind(Date);
  const realPerfNow = performance.now.bind(performance);
  let virtualOffsetMs = 0;
  let skewMs = 0;
  let disposed = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const waitsMs: number[] = [];
  const activeSignals: ActiveSignal[] = [];
  const pendingSleeps: PendingSleep[] = [];

  const monotonicNow = () => realPerfNow() + virtualOffsetMs;
  const wallNow = () => realDateNow() + virtualOffsetMs + skewMs;

  const abortEntry = (entry: ActiveSignal) => {
    const idx = activeSignals.indexOf(entry);
    if (idx >= 0) activeSignals.splice(idx, 1);
    clearTimeout(entry.timer);
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(timeoutError());
    }
  };

  const syncActiveSignals = () => {
    const current = monotonicNow();
    for (let i = activeSignals.length - 1; i >= 0; i--) {
      const entry = activeSignals[i]!;
      const remaining = entry.deadline - current;
      if (remaining <= 0) {
        abortEntry(entry);
      } else {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => abortEntry(entry), remaining);
        (entry.timer as { unref?: () => void }).unref?.();
      }
    }
  };

  const flushNext = () => {
    flushTimer = null;
    if (disposed || pendingSleeps.length === 0) return;
    pendingSleeps.sort((a, b) => a.target - b.target);
    const next = pendingSleeps.shift()!;
    waitsMs.push(next.ms);
    const advance = Math.max(0, next.target - monotonicNow());
    virtualOffsetMs += advance;
    syncActiveSignals();
    next.resolve();
    if (pendingSleeps.length > 0 && !disposed) {
      flushTimer = setTimeout(flushNext, 0);
    }
  };

  const spies = [
    vi.spyOn(Date, 'now').mockImplementation(wallNow),
    vi.spyOn(performance, 'now').mockImplementation(monotonicNow),
    vi.spyOn(bilateralHs4Timing, 'timeoutSignal').mockImplementation((ms: number) => {
      const controller = new AbortController();
      if (ms <= 0) {
        controller.abort(timeoutError());
        return controller.signal;
      }
      const entry: ActiveSignal = {
        deadline: monotonicNow() + ms,
        controller,
        timer: setTimeout(() => abortEntry(entry), ms),
      };
      (entry.timer as { unref?: () => void }).unref?.();
      activeSignals.push(entry);
      return controller.signal;
    }),
    vi.spyOn(bilateralHs4Timing, 'sleep').mockImplementation((ms: number) => {
      const target = monotonicNow() + ms;
      return new Promise<void>(resolve => {
        if (disposed) return;
        pendingSleeps.push({ ms, target, resolve });
        if (flushTimer === null) {
          flushTimer = setTimeout(flushNext, 0);
        }
      });
    }),
  ];

  return {
    waitsMs,
    setSkew(ms: number) {
      skewMs = ms;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      for (const entry of activeSignals) clearTimeout(entry.timer);
      activeSignals.length = 0;
      pendingSleeps.length = 0;
      for (const spy of spies) spy.mockRestore();
    },
  };
}
