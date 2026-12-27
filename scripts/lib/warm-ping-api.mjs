// Shared target selection for the Railway warm-ping seeders. API_BASE_URL
// points self-hosted installs at their own gateway; unset means production.
export const DEFAULT_WARM_PING_API_BASE = 'https://api.worldmonitor.app';

export function resolveWarmPingApiBase(env = process.env) {
  const raw = typeof env.API_BASE_URL === 'string' ? env.API_BASE_URL.trim() : '';
  return (raw || DEFAULT_WARM_PING_API_BASE).replace(/\/+$/, '');
}

// A warm-ping without WORLDMONITOR_RELAY_KEY that targets production receives
// 401 from the gateway, so self-hosted cron jobs would only add load and log
// noise. Returns null when the pings can proceed.
export function warmPingSkipReason(env = process.env) {
  const relayKey = typeof env.WORLDMONITOR_RELAY_KEY === 'string' ? env.WORLDMONITOR_RELAY_KEY.trim() : '';
  if (relayKey || resolveWarmPingApiBase(env) !== DEFAULT_WARM_PING_API_BASE) return null;
  return 'WORLDMONITOR_RELAY_KEY is not set and API_BASE_URL is unset, so api.worldmonitor.app would answer 401; set API_BASE_URL to this install\'s API';
}