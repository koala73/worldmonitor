export function linkAbortSignals(
  signals: ReadonlyArray<AbortSignal | null | undefined>,
): { signal: AbortSignal; release: () => void };

export function anyAbortSignal(signals: ReadonlyArray<AbortSignal | null | undefined>): AbortSignal;
