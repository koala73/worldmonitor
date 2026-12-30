import { sleepBeforeRetry } from './billing-retry';

export function isDegradedRateLimit(response: Response): boolean {
  return response.status === 503 && response.headers.get('X-RateLimit-Mode') === 'degraded';
}

// The gateway sends delta-seconds. Never shorten an unsupported hint.
export function digestRetryDelayMs(response: Response): number {
  const seconds = response.headers.get('Retry-After') ?? '5';
  return /^\d+$/.test(seconds) ? Number(seconds) * 1000 : Infinity;
}

/** Only the digest reader owns this retry. Keep the original request deadline. */
export async function retryDegradedDigest(
  response: Response,
  signal: AbortSignal,
  retry: () => Promise<Response>,
): Promise<Response> {
  if (!isDegradedRateLimit(response)) return response;
  const delay = digestRetryDelayMs(response);
  if (delay > 10_000) return response;
  await sleepBeforeRetry(delay, signal);
  if (signal.aborted) throw signal.reason;
  return retry();
}
