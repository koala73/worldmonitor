// Shared target and credential for the warm-ping seeders and the seed-insights
// digest read. API_BASE_URL points
// self-hosted installs at their own API; unset means production.
export const DEFAULT_WARM_PING_API_BASE = 'https://api.worldmonitor.app';

export function resolveWarmPingApiBase(env = process.env) {
  const raw = typeof env.API_BASE_URL === 'string' ? env.API_BASE_URL.trim() : '';
  return (raw || DEFAULT_WARM_PING_API_BASE).replace(/\/+$/, '');
}

// Compare parsed origins, not raw strings: `https://API.worldmonitor.app:443`
// and `https://api.worldmonitor.app` are the same production target, while
// plain HTTP or a look-alike host is not.
function isProduction(base) {
  return new URL(base).origin === DEFAULT_WARM_PING_API_BASE;
}

// Production answers a warm-ping without WORLDMONITOR_RELAY_KEY with 401, so
// self-hosted cron jobs would only add load and log noise. Returns null when
// the pings can proceed.
export function warmPingSkipReason(env = process.env) {
  const base = resolveWarmPingApiBase(env);
  if (!/^https?:$/.test(URL.parse(base)?.protocol ?? '')) {
    return `API_BASE_URL "${base}" is not a valid http(s) URL; warm-pings need one`;
  }
  if (isProduction(base) && !env.WORLDMONITOR_RELAY_KEY?.trim()) {
    return 'WORLDMONITOR_RELAY_KEY is not set, so api.worldmonitor.app would answer 401; set API_BASE_URL to this install\'s API';
  }
  return null;
}

// Any other API gets the anonymous session its own dashboard uses. The relay
// key would not do: the gateway accepts it on a fixed path list without
// list-navigational-warnings (RELAY_WARM_PING_PATHS), and a custom target may
// be plain HTTP or another host.
async function mintSession(base, fetchImpl) {
  const resp = await fetchImpl(`${base}/api/wm-session`, {
    method: 'POST',
    headers: { 'User-Agent': 'WorldMonitor-WarmPing/1.0' },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  const token = resp.ok ? (await resp.json())?.token : null;
  if (typeof token !== 'string' || !token.startsWith('wms_')) {
    throw new Error(`session mint failed: HTTP ${resp.status}`);
  }
  return token;
}

// Returns `(path, init) => Promise<Response>` that adds X-WorldMonitor-Key.
// Redirects are not followed: fetch resends custom headers across origins, so a
// redirect could hand the credential to another host.
export function createWarmPingFetch(env = process.env, fetchImpl = fetch) {
  const base = resolveWarmPingApiBase(env);
  let credential;
  return async (path, init) => {
    credential ??= isProduction(base)
      ? Promise.resolve(env.WORLDMONITOR_RELAY_KEY)
      : mintSession(base, fetchImpl).catch((err) => {
        credential = undefined; // let the next ping mint again
        throw err;
      });
    const key = await credential;
    return fetchImpl(`${base}${path}`, {
      ...init,
      headers: { ...init.headers, ...(key && { 'X-WorldMonitor-Key': key }) },
      redirect: 'manual',
    });
  };
}
