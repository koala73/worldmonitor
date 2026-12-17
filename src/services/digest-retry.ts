import { sleepBeforeRetry } from './billing-retry';

export function isDegradedRateLimit(response: Response): boolean {
  return response.status === 503 && response.headers.get('X-RateLimit-Mode') === 'degraded';
}

/** Only the digest reader owns this retry. Keep the original request deadline. */
export async function retryDegradedDigest(
  response: Response,
  signal: AbortSignal,
  retry: () => Promise<Response>,
): Promise<Response> {
  if (!isDegradedRateLimit(response)) return response;
  // The gateway sends delta-seconds. Never shorten a longer or unsupported hint.
  const seconds = response.headers.get('Retry-After') ?? '5';
  if (!/^\d+$/.test(seconds) || Number(seconds) > 10) return response;
  await sleepBeforeRetry(Number(seconds) * 1000, signal);
  if (signal.aborted) throw signal.reason;
  return retry();
}
