import { throwIfWebMcpAborted } from '@/services/webmcp';

// Tools are intentionally discoverable before Phase 4 finishes. Production
// cold boots have exceeded the former 10-second bound, so keep this separate
// from shorter renderer/action waits and large enough for the supported
// pre-ready invocation contract while still failing a genuinely stuck boot.
export const WEBMCP_UI_READY_TIMEOUT_MS = 30_000;

export async function waitForWebMcpUiReady(
  uiReady: Promise<void>,
  appDestroyed: Promise<void>,
  timeoutMs: number,
  target = 'UI',
  signal?: AbortSignal,
): Promise<void> {
  throwIfWebMcpAborted(signal);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let rejectAbort: ((error: unknown) => void) | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${target} did not initialise within ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const handleAbort = (): void => {
    try {
      throwIfWebMcpAborted(signal);
    } catch (error) {
      rejectAbort?.(error);
    }
  };
  signal?.addEventListener('abort', handleAbort, { once: true });
  try {
    const outcome = await Promise.race([
      uiReady.then(() => 'ready' as const),
      appDestroyed.then(() => 'destroyed' as const),
      timeout,
      aborted,
    ]);
    if (outcome === 'destroyed') {
      throw new Error('Dashboard is no longer available.');
    }
  } finally {
    if (timer !== null) clearTimeout(timer);
    signal?.removeEventListener('abort', handleAbort);
  }
}
