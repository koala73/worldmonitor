// Shared target selection for the Railway warm-ping seeders. API_BASE_URL
// points self-hosted installs at their own gateway; unset means production.
export const DEFAULT_WARM_PING_API_BASE = 'https://api.worldmonitor.app';

export function resolveWarmPingApiBase(env = process.env) {
  const raw = typeof env.API_BASE_URL === 'string' ? env.API_BASE_URL.trim() : '';
  return (raw || DEFAULT_WARM_PING_API_BASE).replace(/\/+$/, '');
}

// Compare parsed origins, not raw strings: `https://API.worldmonitor.app:443`
// and `https://api.worldmonitor.app` are the same production target.
const DEFAULT_WARM_PING_ORIGIN = new URL(DEFAULT_WARM_PING_API_BASE).origin;

function parseTarget(base) {
  try {
    return new URL(base);
  } catch {
    return null;
  }
}

// Loopback and single-label Compose service names (for example
// `http://worldmonitor:8080`) never leave the host or the Compose network, so
// a credential sent over them is not exposed on the wire.
function isTrustedLocalHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  if (/^127\./.test(host)) return true;
  return !host.includes('.') && !host.includes(':');
}

// A warm-ping without WORLDMONITOR_RELAY_KEY that targets production receives
// 401 from the gateway, so self-hosted cron jobs would only add load and log
// noise. A relay key sent to a remote plain-HTTP target would travel in
// cleartext. Returns null when the pings can proceed.
export function warmPingSkipReason(env = process.env) {
  const base = resolveWarmPingApiBase(env);
  const target = parseTarget(base);
  if (!target) {
    return `API_BASE_URL "${base}" is not a valid absolute URL; warm-pings need one`;
  }
  const relayKey = typeof env.WORLDMONITOR_RELAY_KEY === 'string' ? env.WORLDMONITOR_RELAY_KEY.trim() : '';
  if (!relayKey && target.origin === DEFAULT_WARM_PING_ORIGIN) {
    return 'WORLDMONITOR_RELAY_KEY is not set and API_BASE_URL is unset, so api.worldmonitor.app would answer 401; set API_BASE_URL to this install\'s API';
  }
  if (relayKey && target.protocol === 'http:' && !isTrustedLocalHost(target.hostname)) {
    return `refusing to send WORLDMONITOR_RELAY_KEY to ${target.origin} over cleartext HTTP; use https:// or a local host`;
  }
  return null;
}
