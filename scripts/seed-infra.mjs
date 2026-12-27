#!/usr/bin/env node

/**
 * Seed infrastructure data via warm-ping pattern.
 *
 * These handlers have complex logic (30 status page parsers, NGA text analysis)
 * that is impractical to replicate in a standalone script. Instead, we call the
 * Vercel RPC endpoints from Railway to warm-populate the Redis cache.
 *
 * Seeded via warm-ping:
 * - list-service-statuses: pings 30 status pages, caches result
 * - get-cable-health: NGA warning analysis, caches cable health map
 * - list-temporal-anomalies: computes temporal anomaly snapshot for forecasts
 *
 * NOT seeded (inherently on-demand):
 * - search-imagery: per-bbox/datetime STAC query (cache key is hash of params)
 * - get-giving-summary: uses hardcoded baselines, NO external fetches
 * - get-webcam-image: per-webcamId Windy API lookup
 */

import { loadEnvFile, CHROME_UA } from './_seed-utils.mjs';
import { resolveWarmPingApiBase, warmPingSkipReason } from './lib/warm-ping-api.mjs';

loadEnvFile(import.meta.url);

const API_BASE = resolveWarmPingApiBase();
const TIMEOUT = 30_000;

// Defense-in-depth auth — Origin-trust alone broke globally on 2026-05-02
// (CF/Vercel intermediaries can strip Origin and CF can cache the resulting
// 401 for s-maxage, poisoning a POP). Send X-WorldMonitor-Key when configured;
// fall through to Origin-only when unset to preserve local dev behaviour.
// Set WORLDMONITOR_RELAY_KEY on the Railway service to a value already
// present in Vercel's WORLDMONITOR_VALID_KEYS. Same pattern as ais-relay.cjs.
const RELAY_API_KEY = process.env.WORLDMONITOR_RELAY_KEY || '';

function warmPingHeaders() {
  const h = {
    'Content-Type': 'application/json',
    'User-Agent': CHROME_UA,
    Origin: 'https://worldmonitor.app',
  };
  if (RELAY_API_KEY) h['X-WorldMonitor-Key'] = RELAY_API_KEY;
  return h;
}

async function warmPing(name, path, headers = {}) {
  try {
    const resp = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      headers: { ...warmPingHeaders(), ...headers },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (!resp.ok) {
      const keyNote = RELAY_API_KEY ? '' : ' (WORLDMONITOR_RELAY_KEY not set — Origin-only auth)';
      console.warn(`  ${name}: HTTP ${resp.status}${keyNote}`);
      return false;
    }
    const data = await resp.json();
    const count = data.statuses?.length
      ?? data.anomalies?.length
      ?? (data.cables ? Object.keys(data.cables).length : 0);
    console.log(`  ${name}: OK (${count} items)`);
    return true;
  } catch (e) {
    console.warn(`  ${name}: ${e.message}`);
    return false;
  }
}

async function main() {
  const skipReason = warmPingSkipReason();
  if (skipReason) {
    console.log(`SKIP: ${skipReason}`);
    process.exit(0);
  }
  console.log('=== Infrastructure Warm-Ping Seed ===');
  const start = Date.now();

  const results = await Promise.allSettled([
    warmPing('Service Statuses', '/api/infrastructure/v1/list-service-statuses'),
    warmPing('Cable Health', '/api/infrastructure/v1/get-cable-health'),
    // Forecasts read Redis directly. A warm isolate must still check that shared key.
    warmPing('Temporal Anomalies', '/api/infrastructure/v1/list-temporal-anomalies', { 'Cache-Control': 'no-cache' }),
  ]);

  for (const r of results) { if (r.status === 'rejected') console.warn(`  Warm-ping failed: ${r.reason?.message || r.reason}`); }

  const ok = results.filter(r => r.status === 'fulfilled' && r.value).length;
  const total = results.length;
  const duration = Date.now() - start;

  console.log(`\n=== Done: ${ok}/${total} warm-pings OK (${duration}ms) ===`);
  if (ok === 0) {
    // Distinct, grep-able marker so persistent auth/gateway breakage stays
    // visible in Railway logs even though we exit 0. Set up a Railway log
    // alert on this string instead of relying on container exit codes.
    console.log('WARN: all warm-pings failed — cache is cold (check WORLDMONITOR_RELAY_KEY and gateway auth)');
  }
  // Best-effort cache warmer: a missed warm-ping is not a failure worth paging on.
  // Upstream timeouts and transient 5xx happen routinely; exiting non-zero turned
  // every blip into a Railway "Deploy crashed" email. Logs above still surface
  // partial failures for investigation.
  process.exit(0);
}

main();
