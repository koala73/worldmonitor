/** Seconds to wait before the next automatic retry, after `failures` earlier ones. */
export function retryBackoffSeconds(failures: number): number {
  return Math.min(15 * 2 ** failures, 180);
}
