// Fetch every user's digest rules from the Convex relay, with a bounded
// retry for transient failures.
//
// The cron used to make one attempt. On 2026-12-08 at 14:33Z, Convex was
// unreachable from Railway for a few seconds (`fetch failed`). The
// notification relay hit the same blip and retried, but the digest tick
// exited 1 and sent nothing for 30 minutes. Network errors, timeouts, 5xx and
// 429 are retried. Any other 4xx (a bad RELAY_SHARED_SECRET, a removed route)
// fails at once, so the caller's exit-1 contract (#8215) still turns a real
// outage red.

const DEFAULT_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 2_000;
const DEFAULT_TIMEOUT_MS = 10_000;

function describeError(err) {
  const message = err?.message ?? String(err);
  const code = err?.cause?.code;
  return code ? `${message} (${code})` : message;
}

function isRetryableStatus(status) {
  return status >= 500 || status === 429;
}

/**
 * @returns {Promise<{ ok: true, rules: unknown } | { ok: false, errorReason: string }>}
 *   `rules` is the parsed JSON body; the caller validates its shape.
 */
export async function fetchDigestRules({
  url,
  secret,
  fetchImpl = (...args) => globalThis.fetch(...args),
  attempts = DEFAULT_ATTEMPTS,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (msg) => console.warn(msg),
}) {
  let errorReason = 'fetch_rules_failed:no attempts';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let detail;
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${secret}`,
          'User-Agent': 'worldmonitor-digest/1.0',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return { ok: true, rules: await res.json() };
      errorReason = `fetch_rules_http_${res.status}`;
      if (!isRetryableStatus(res.status)) return { ok: false, errorReason };
      detail = `HTTP ${res.status}`;
    } catch (err) {
      detail = describeError(err);
      errorReason = `fetch_rules_failed:${detail}`;
    }
    if (attempt < attempts) {
      log(`[digest] Fetch rules attempt ${attempt}/${attempts} failed: ${detail}; retrying`);
      await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }
  return { ok: false, errorReason };
}
