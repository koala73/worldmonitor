// Fetch the digest rules from the Convex relay, retrying transient failures.
//
// isDue() only matches the rule's exact local hour and never catches up, so a
// run that fails to load its rules costs every user due in that hour their
// digest for the day. On 2026-12-08 the 13:32 UTC run overran past 14:00, the
// 14:33 run was the only one in hour 14, and a single `fetch failed` dropped
// that whole cohort. Network errors and 5xx/429 retry; any other non-ok
// response (401 relay auth, #8215) returns at once so the caller fails loudly.

const RETRY_DELAYS_MS = [2_000, 5_000];

function isRetryableStatus(status) {
  return status >= 500 || status === 429;
}

export async function fetchDigestRules({
  url,
  secret,
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = 10_000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = () => {},
}) {
  const attempts = RETRY_DELAYS_MS.length + 1;
  for (let attempt = 1; ; attempt++) {
    const last = attempt === attempts;
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${secret}`,
          'User-Agent': 'worldmonitor-digest/1.0',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (last) throw err;
      log(`[digest] Fetch rules attempt ${attempt}/${attempts} failed: ${err?.message ?? err}; retrying`);
      await sleep(RETRY_DELAYS_MS[attempt - 1]);
      continue;
    }
    if (res.ok || last || !isRetryableStatus(res.status)) return res;
    log(`[digest] Fetch rules attempt ${attempt}/${attempts} returned HTTP ${res.status}; retrying`);
    await res.body?.cancel().catch(() => {});
    await sleep(RETRY_DELAYS_MS[attempt - 1]);
  }
}
