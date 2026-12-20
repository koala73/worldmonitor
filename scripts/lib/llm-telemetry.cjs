'use strict';

const { buildRedisByteEvents, installRedisByteMeter } = require('./redis-byte-meter.cjs');

// Seeder-side llm_call telemetry shared helper (#4944 U5, refs #4948).
//
// Mirrors server/_shared/usage.ts LlmCallEvent field-for-field (and
// seed-forecasts.mjs's local emitter, #4895/post-#4901) so seeder events
// unify with the Vercel-side stream in one wm_api_usage APL query. Gated on
// USAGE_TELEMETRY=1 + AXIOM_API_TOKEN. Best-effort: one bounded POST per
// logical call, never throws, never fails a seed.
//
// CommonJS on purpose: consumed by both CJS (scripts/lib/llm-chain.cjs) and
// ESM (seed-insights, regional-snapshot/*) — Node ESM imports CJS natively;
// the reverse needs dynamic import.

const AXIOM_WM_API_USAGE_INGEST_URL = 'https://api.axiom.co/v1/datasets/wm_api_usage/ingest';

/**
 * Build one llm_call event for a single provider attempt.
 * @param {{ provider: string, model: string, stage: string, ok: boolean,
 *   durationMs: number, tokensTotal?: number, tokensPrompt?: number,
 *   tokensCompletion?: number, promptChars?: number, maxTokens?: number,
 *   fallbackIndex?: number, reason?: string }} p
 */
function buildLlmCallEvent(p) {
  return {
    _time: new Date().toISOString(),
    event_type: 'llm_call',
    provider: p.provider,
    model: p.model,
    stage: p.stage,
    ok: p.ok,
    duration_ms: Math.round(p.durationMs || 0),
    tokens_total: p.tokensTotal ?? 0,
    tokens_prompt: p.tokensPrompt ?? 0,
    tokens_completion: p.tokensCompletion ?? 0,
    prompt_chars: p.promptChars ?? 0,
    max_tokens: p.maxTokens ?? 0,
    fallback_index: p.fallbackIndex ?? 0,
    reason: p.reason || '',
  };
}

// In-flight deliveries. Fire-and-forget callers race explicit
// process.exit() paths (which do NOT drain pending promises) —
// flushPendingLlmEvents() lets exit sites drain within the fetch timeout.
const pendingDeliveries = new Set();

/**
 * Deliver events to the wm_api_usage dataset. No-op unless USAGE_TELEMETRY=1
 * and AXIOM_API_TOKEN are set. Never throws.
 *
 * Callers fire-and-forget (`void emitLlmEvents(events)`) so telemetry never
 * adds latency to the LLM return path. Seeders that exit explicitly must
 * `await flushPendingLlmEvents()` before process.exit() or in-flight POSTs
 * are dropped.
 * @param {Array<Record<string, unknown>>} events
 */
function emitLlmEvents(events) {
  if (process.env.USAGE_TELEMETRY !== '1' || !Array.isArray(events) || events.length === 0) return Promise.resolve();
  const token = process.env.AXIOM_API_TOKEN;
  if (!token) return Promise.resolve();
  const delivery = (async () => {
    try {
      await fetch(AXIOM_WM_API_USAGE_INGEST_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'worldmonitor-seeder-telemetry/1.0',
        },
        body: JSON.stringify(events),
        signal: AbortSignal.timeout(1_500),
      });
    } catch { /* telemetry must never affect the seed */ }
  })();
  pendingDeliveries.add(delivery);
  delivery.finally(() => pendingDeliveries.delete(delivery));
  return delivery;
}

/**
 * Bounded drain of in-flight telemetry POSTs — call before explicit
 * process.exit(). Each delivery is capped by its own 1.5s fetch timeout and
 * swallows errors, so this resolves quickly and never throws.
 */
async function flushPendingLlmEvents() {
  if (pendingDeliveries.size === 0) return;
  await Promise.allSettled([...pendingDeliveries]);
}

const REDIS_BYTES_REPORT_INTERVAL_MS = 5 * 60_000;
const REDIS_BYTES_LOG_TOP = 6;
let redisByteReporter = null;

/**
 * Meters this process's Upstash traffic and reports it every five minutes and
 * when the process runs out of work: one log line, plus redis_bytes events to
 * wm_api_usage under the same gate as emitLlmEvents. Call `flush()` before an
 * explicit process.exit(), then `await flushPendingLlmEvents()`; an exit that
 * does neither still writes the log line, without the events.
 * @param {string} service Name the rows carry, e.g. the entry script.
 * A second call returns the first reporter.
 * @returns {{ flush: () => void, wrapNodeHttp: <M>(httpModule: M) => M }}
 *   `wrapNodeHttp` meters a node:http(s) module the caller uses for Redis.
 */
function startRedisByteReporting(service) {
  if (redisByteReporter) return redisByteReporter;
  const meter = installRedisByteMeter();
  if (!meter) return { flush() {}, wrapNodeHttp: (httpModule) => httpModule };
  const report = (deliver) => {
    const rows = meter.drain();
    if (rows.length === 0) return;
    const bytes = (row) => row.redis_req_bytes + row.redis_res_bytes;
    const deploymentEnv = process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_ENVIRONMENT || 'unknown';
    const top = [...rows].sort((a, b) => bytes(b) - bytes(a)).slice(0, REDIS_BYTES_LOG_TOP)
      .map((row) => `${row.redis_command} ${row.key_family}=${bytes(row)}`).join(', ');
    console.log(`[redis-bytes] service=${service} sent=${rows.reduce((n, r) => n + r.redis_req_bytes, 0)} received=${rows.reduce((n, r) => n + r.redis_res_bytes, 0)} top: ${top} deployment_env=${deploymentEnv}`);
    if (deliver) void emitLlmEvents(buildRedisByteEvents(rows, { execution_plane: 'railway', service, deployment_env: deploymentEnv }));
  };
  const flush = () => report(true);
  setInterval(flush, REDIS_BYTES_REPORT_INTERVAL_MS).unref();
  // A seeder that returns from main() without process.exit() ends here. The
  // delivery flush() starts keeps the loop alive until it settles.
  process.on('beforeExit', flush);
  // An explicit process.exit() skips beforeExit and cannot wait for a
  // delivery. Whatever no flush() reported still reaches the service log.
  process.on('exit', () => report(false));
  redisByteReporter = { flush, wrapNodeHttp: meter.wrapNodeHttp };
  return redisByteReporter;
}

module.exports = { buildLlmCallEvent, emitLlmEvents, flushPendingLlmEvents, startRedisByteReporting, AXIOM_WM_API_USAGE_INGEST_URL };
