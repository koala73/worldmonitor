// @ts-check
// Regional Intelligence state-change alert emitter.
//
// Phase 2 PR1 — reads the SnapshotDiff produced by diffRegionalSnapshot()
// and enqueues one notification event per meaningful state change onto the
// existing wm:events:queue Redis list consumed by notification-relay.cjs.
//
// @notification-source: domain (regional-snapshot)
//   publishNotificationEvent() calls in this file build payload.title from
//   structured regime/corridor/trigger/buffer fields. Events are NOT
//   RSS-origin and MUST NOT set payload.description. Enforced by
//   tests/notification-relay-payload-audit.test.mjs.
//
// Emits on 4 event types:
//   regional_regime_shift      — diff.regime_changed set
//   regional_trigger_activation — one per entry in diff.trigger_activations
//   regional_corridor_break    — one per entry in diff.corridor_breaks
//   regional_buffer_failure    — one per entry in diff.buffer_failures
//
// Scenario jumps and leverage shifts are intentionally NOT emitted —
// probability fluctuations are noisy and not actionable as alerts.
//
// Severity mapping:
//   - critical when regime shifts to escalation_ladder or fragmentation_risk
//   - critical for every corridor_break
//   - high for other regime shifts, trigger activations, buffer failures
//   - nothing below high is emitted
//
// Best-effort: `emitRegionalAlerts` never throws. Each event publisher
// call is guarded independently, so one failure cannot block other events
// or the snapshot persist that called it. The default publisher uses the
// same Upstash REST pattern as ais-relay.cjs:
//   1. SET NX on wm:notif:scan-dedup:{eventType}:{hash} (6h TTL)
//   2. LPUSH on wm:events:queue with JSON {eventType, payload, severity,
//      publishedAt}
//
// The `publishEvent` function is dependency-injectable via opts so unit
// tests can exercise the full event-building + dedup pipeline without
// touching the network.

import { getRedisCredentials } from '../_seed-utils.mjs';
import notificationDedup from '../shared/notification-dedup.cjs';

const {
  classifySetNxResult,
  recordDedupOutcome,
} = notificationDedup;

// ── Event type constants ─────────────────────────────────────────────────────

const EVENT_REGIME_SHIFT = 'regional_regime_shift';
const EVENT_TRIGGER_ACTIVATION = 'regional_trigger_activation';
const EVENT_CORRIDOR_BREAK = 'regional_corridor_break';
const EVENT_BUFFER_FAILURE = 'regional_buffer_failure';

/** Regime labels that upgrade a regime shift from high to critical severity. */
const CRITICAL_REGIME_LABELS = new Set(['escalation_ladder', 'fragmentation_risk']);

/** Default dedup TTL for the notification queue. Matches the 6h snapshot cadence. */
const DEFAULT_DEDUP_TTL_SECONDS = 6 * 60 * 60;
const MIN_DEDUP_TTL_SECONDS = 5 * 60;
const MAX_DEDUP_TTL_SECONDS = 7 * 24 * 60 * 60;

// ── Humanization helpers (pure) ──────────────────────────────────────────────

function humanRegime(label) {
  return String(label ?? '').replace(/_/g, ' ') || 'unknown';
}

function humanAxis(axis) {
  return String(axis ?? '').replace(/_/g, ' ');
}

// ── Pure event builders ──────────────────────────────────────────────────────

/**
 * @param {{id: string, label: string}} region
 * @param {import('../../shared/regions.types.js').RegionalSnapshot} snapshot
 * @param {{from: string, to: string}} regimeChange
 */
function buildRegimeShiftEvent(region, snapshot, regimeChange) {
  const severity = CRITICAL_REGIME_LABELS.has(regimeChange.to) ? 'critical' : 'high';
  const fromLabel = regimeChange.from || 'none';
  return {
    eventType: EVENT_REGIME_SHIFT,
    severity,
    payload: {
      title: `${region.label}: regime ${humanRegime(fromLabel)} → ${humanRegime(regimeChange.to)}`,
      region_id: region.id,
      snapshot_id: snapshot.meta?.snapshot_id ?? '',
      triggered_at: snapshot.generated_at,
      details: { from: fromLabel, to: regimeChange.to },
    },
  };
}

/**
 * @param {{id: string, label: string}} region
 * @param {import('../../shared/regions.types.js').RegionalSnapshot} snapshot
 * @param {{id: string, description: string}[]} activations
 */
function buildTriggerActivationEvents(region, snapshot, activations) {
  return (activations ?? []).map((t) => ({
    eventType: EVENT_TRIGGER_ACTIVATION,
    severity: 'high',
    payload: {
      title: `${region.label}: trigger ${t.id}${t.description ? ` — ${t.description}` : ''}`,
      region_id: region.id,
      snapshot_id: snapshot.meta?.snapshot_id ?? '',
      triggered_at: snapshot.generated_at,
      details: { trigger_id: t.id, description: t.description ?? '' },
    },
  }));
}

/**
 * @param {{id: string, label: string}} region
 * @param {import('../../shared/regions.types.js').RegionalSnapshot} snapshot
 * @param {{corridor_id: string, from: string, to: string}[]} breaks
 */
function buildCorridorBreakEvents(region, snapshot, breaks) {
  return (breaks ?? []).map((b) => ({
    eventType: EVENT_CORRIDOR_BREAK,
    severity: 'critical',
    payload: {
      title: `${region.label}: corridor degraded — ${b.corridor_id} (${b.from} → ${b.to})`,
      region_id: region.id,
      snapshot_id: snapshot.meta?.snapshot_id ?? '',
      triggered_at: snapshot.generated_at,
      details: { corridor_id: b.corridor_id, from: b.from, to: b.to },
    },
  }));
}

/**
 * @param {{id: string, label: string}} region
 * @param {import('../../shared/regions.types.js').RegionalSnapshot} snapshot
 * @param {{axis: string, from: number, to: number}[]} failures
 */
function buildBufferFailureEvents(region, snapshot, failures) {
  return (failures ?? []).map((f) => ({
    eventType: EVENT_BUFFER_FAILURE,
    severity: 'high',
    payload: {
      title: `${region.label}: buffer failure — ${humanAxis(f.axis)} ${f.from.toFixed(2)} → ${f.to.toFixed(2)}`,
      region_id: region.id,
      snapshot_id: snapshot.meta?.snapshot_id ?? '',
      triggered_at: snapshot.generated_at,
      details: { axis: f.axis, from: f.from, to: f.to },
    },
  }));
}

// ── Public: build all events from a diff (pure) ──────────────────────────────

/**
 * Pure event builder. Returns every alert event that should be emitted for
 * a (region, snapshot, diff) triple in stable order: regime shift first,
 * then trigger activations, then corridor breaks, then buffer failures.
 *
 * @param {{id: string, label: string}} region
 * @param {import('../../shared/regions.types.js').RegionalSnapshot} snapshot
 * @param {import('../../shared/regions.types.js').SnapshotDiff} diff
 * @returns {object[]}
 */
export function buildAlertEvents(region, snapshot, diff) {
  if (!region || !snapshot || !diff) return [];
  const events = [];
  if (diff.regime_changed) {
    events.push(buildRegimeShiftEvent(region, snapshot, diff.regime_changed));
  }
  events.push(...buildTriggerActivationEvents(region, snapshot, diff.trigger_activations));
  events.push(...buildCorridorBreakEvents(region, snapshot, diff.corridor_breaks));
  events.push(...buildBufferFailureEvents(region, snapshot, diff.buffer_failures));
  return events;
}

// ── Dedup key derivation (pure, exported for tests) ──────────────────────────

/**
 * FNV-1a-ish 32-bit hash. Matches the `notifySimpleHash` style used in
 * ais-relay.cjs so dedup keys don't collide across emitters.
 *
 * @param {string} str
 * @returns {string}
 */
export function simpleHash(str) {
  let h = 0;
  for (let i = 0; i < str.length; i += 1) {
    h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

/**
 * Build the Upstash dedup key for an event. Exposed so tests can assert the
 * exact key shape without reaching into the default publisher.
 *
 * A caller may provide a stable payload.dedupe_key when mutable display text
 * (for example a corrected title) must not create a second alert lineage.
 *
 * @param {{eventType: string, payload: {title?: string, dedupe_key?: string}}} event
 * @returns {string}
 */
export function buildDedupKey(event) {
  const identity = String(event.payload?.dedupe_key ?? event.payload?.title ?? '');
  return `wm:notif:scan-dedup:${event.eventType}:${simpleHash(`${event.eventType}:${identity}`)}`;
}

function eventDedupTtlSeconds(event) {
  const requested = event?.cooldownSeconds;
  if (!Number.isInteger(requested)) return DEFAULT_DEDUP_TTL_SECONDS;
  return Math.min(MAX_DEDUP_TTL_SECONDS, Math.max(MIN_DEDUP_TTL_SECONDS, requested));
}

// ── Default Upstash publisher ────────────────────────────────────────────────

async function upstashSetNx(url, token, key, ttlSeconds) {
  try {
    // Path-based REST call: /set/{key}/{value}?NX=true&EX={ttl}
    const resp = await fetch(
      `${url}/set/${encodeURIComponent(key)}/1?NX=true&EX=${ttlSeconds}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!resp.ok) return 'error';
    const json = await resp.json().catch(() => null);
    return classifySetNxResult(json?.result);
  } catch {
    return 'error';
  }
}

async function upstashLpush(url, token, key, value) {
  const resp = await fetch(
    `${url}/lpush/${encodeURIComponent(key)}/${encodeURIComponent(value)}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    },
  );
  if (!resp.ok) return false;
  const json = await resp.json().catch(() => null);
  return typeof json?.result === 'number';
}

async function upstashDel(url, token, key) {
  try {
    const resp = await fetch(
      `${url}/del/${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5_000),
      },
    );
    return resp.ok;
  } catch {
    return false;
  }
}

const ENQUEUE_ONCE_SCRIPT = [
  "if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end",
  "redis.call('LPUSH', KEYS[2], ARGV[2])",
  "redis.call('SET', KEYS[1], '1', 'EX', ARGV[1])",
  'return 1',
].join('\n');

async function upstashEnqueueOnce(url, token, dedupKey, ttlSeconds, queueKey, value) {
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        'EVAL',
        ENQUEUE_ONCE_SCRIPT,
        2,
        dedupKey,
        queueKey,
        String(ttlSeconds),
        value,
      ]),
      signal: AbortSignal.timeout(5_000),
    });
    if (!resp.ok) return 'error';
    const json = await resp.json().catch(() => null);
    if (json?.result === 1) return 'enqueued';
    if (json?.result === 0) return 'duplicate';
    return 'error';
  } catch {
    return 'error';
  }
}

/**
 * Redis operations needed by the publish-with-rollback path. Callers
 * (including tests) inject these so the orchestration logic is fully
 * testable without fetch stubs.
 *
 * @typedef {{
 *   setNx: (key: string, ttlSeconds: number) => Promise<boolean|'new'|'duplicate'|'error'|'disabled'>,
 *   lpush: (key: string, value: string) => Promise<boolean>,
 *   del: (key: string) => Promise<boolean>,
 *   enqueueOnce?: (dedupKey: string, ttlSeconds: number, queueKey: string, value: string) => Promise<'enqueued'|'duplicate'|'error'>,
 * }} RedisPublishOps
 */

/**
 * Publish one event through injected Redis operations with dedup-rollback
 * on LPUSH failure. Exported for unit tests — the default publisher below
 * is a thin wrapper that builds real Upstash REST calls and delegates here.
 *
 * Flow:
 *   1. If ops.enqueueOnce is available, dedup + LPUSH commit atomically in a
 *      single Redis script. A transport error from that path falls back to
 *      the legacy SET NX → LPUSH flow below so high/critical events still
 *      fail open through the shared notification-dedup policy instead of
 *      being silently dropped.
 *   2. SET NX dedup key with the caller-selected bounded TTL. If already set
 *      → dedup hit, return false.
 *      SET NX transport errors fail open for high/critical events through the
 *      shared notification-dedup policy, with in-process fallback suppression.
 *   3. LPUSH event onto wm:events:queue.
 *   4. If LPUSH fails → DEL the dedup key so the next cron cycle can retry.
 *      Otherwise the alert would be silently suppressed for the full dedup
 *      window even though nothing was enqueued. Matches the rollback path in
 *      ais-relay.cjs
 *      publishNotificationEvent().
 *
 * Never throws. Returns an outcome object so tests can assert exactly
 * which branch fired without relying on log scraping.
 *
 * @param {object} event
 * @param {RedisPublishOps} ops
 * @returns {Promise<{ enqueued: boolean, dedupHit: boolean, rolledBack: boolean }>}
 */
export async function publishEventWithOps(event, ops) {
  const outcome = { enqueued: false, dedupHit: false, rolledBack: false };
  try {
    const dedupKey = buildDedupKey(event);
    const dedupTtlSeconds = eventDedupTtlSeconds(event);
    const msg = JSON.stringify({ ...event, publishedAt: Date.now() });
    if (typeof ops.enqueueOnce === 'function') {
      const result = await ops.enqueueOnce(
        dedupKey,
        dedupTtlSeconds,
        'wm:events:queue',
        msg,
      );
      if (result === 'enqueued') {
        outcome.enqueued = true;
        const title = String(event.payload?.title ?? '');
        console.log(`[alerts] queued ${event.severity} ${event.eventType}: ${title.slice(0, 60)}`);
        return outcome;
      }
      if (result === 'duplicate') {
        outcome.dedupHit = true;
        const title = String(event.payload?.title ?? '');
        console.log(`[alerts] dedup skip: ${event.eventType} — ${title.slice(0, 60)}`);
        return outcome;
      }
      // result === 'error': the atomic script's transport failed and we
      // cannot tell whether the dedup+enqueue committed server-side. Fall
      // back to the legacy SET NX → LPUSH path below, which still applies
      // the shared fail-open policy for high/critical severity, rather than
      // dropping the event outright. If the legacy ops aren't available
      // there is nothing left to retry with.
      if (typeof ops.setNx !== 'function' || typeof ops.lpush !== 'function') {
        console.warn(`[alerts] enqueueOnce transport error for ${event.eventType} — no legacy fallback ops, dropping`);
        return outcome;
      }
      console.warn(`[alerts] enqueueOnce transport error for ${event.eventType} — falling back to legacy dedup path`);
    }
    const dedupResult = await ops.setNx(dedupKey, dedupTtlSeconds);
    const dedupDecision = recordDedupOutcome(dedupResult, {
      surface: String(event.payload?.surface ?? 'regional-snapshot'),
      eventType: event.eventType,
      severity: event.severity,
      fallbackKey: dedupKey,
      fallbackTtlSeconds: dedupTtlSeconds,
      emitTelemetry: ({ line }) => console.warn(line),
    });
    if (!dedupDecision.shouldPublish) {
      outcome.dedupHit = dedupDecision.isDuplicate;
      if (dedupDecision.isDuplicate) {
        const title = String(event.payload?.title ?? '');
        console.log(`[alerts] dedup skip: ${event.eventType} — ${title.slice(0, 60)}`);
      }
      return outcome;
    }
    const queueMessage = JSON.stringify({
      ...event,
      severity: dedupDecision.severity,
      publishedAt: Date.now(),
    });
    const ok = await ops.lpush('wm:events:queue', queueMessage);
    if (ok) {
      outcome.enqueued = true;
      const title = String(event.payload?.title ?? '');
      console.log(`[alerts] queued ${event.severity} ${event.eventType}: ${title.slice(0, 60)}`);
      return outcome;
    }
    // LPUSH failed — roll back the dedup key so the next cron cycle can
    // retry this alert instead of suppressing it for the full 6h window.
    console.warn(`[alerts] LPUSH failed for ${event.eventType} — rolling back dedup key`);
    try {
      outcome.rolledBack = await ops.del(dedupKey) === true;
    } catch {
      outcome.rolledBack = false;
    }
    return outcome;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[alerts] publish failed for ${event?.eventType}: ${msg}`);
    return outcome;
  }
}

/**
 * Default publisher. Walks the same SET-NX → LPUSH → DEL-on-failure path
 * as ais-relay.cjs publishNotificationEvent(). Thin wrapper over
 * publishEventWithOps that binds real Upstash REST calls.
 *
 * @param {object} event
 * @returns {Promise<boolean>} true when enqueued, false on dedup or failure
 */
export async function publishNotificationEventOutcome(event) {
  // No worker drains the queue on this install (#12779). Reported as a dedup
  // hit, which callers treat as settled: anything else makes the China decision
  // outbox and the orbital and reservoir alert state retry the event forever.
  if (!notificationDedup.notificationQueueingEnabled()) {
    return { enqueued: false, dedupHit: true, rolledBack: false };
  }
  let url;
  let token;
  try {
    const creds = getRedisCredentials();
    url = creds.url;
    token = creds.token;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[alerts] publish failed for ${event?.eventType}: ${msg}`);
    return { enqueued: false, dedupHit: false, rolledBack: false };
  }
  const ops = /** @type {RedisPublishOps} */ ({
    setNx: (key, ttl) => upstashSetNx(url, token, key, ttl),
    lpush: (key, value) => upstashLpush(url, token, key, value),
    del: (key) => upstashDel(url, token, key),
    // The default production path commits dedup + queue insertion in one Redis
    // script. This removes the orphan-dedup window that a failed LPUSH followed
    // by a failed DEL creates in the legacy dependency-injected path.
    enqueueOnce: (dedupKey, ttl, queueKey, value) =>
      upstashEnqueueOnce(url, token, dedupKey, ttl, queueKey, value),
  });
  return publishEventWithOps(event, ops);
}

export async function publishNotificationEvent(event) {
  return (await publishNotificationEventOutcome(event)).enqueued;
}

// ── Public: emit alerts for one region snapshot ──────────────────────────────

/**
 * Emit all state-change alerts for one region's newly-persisted snapshot.
 * Ship-on-every-diff, best-effort, never throws. Returns the count of
 * events successfully enqueued and the full list that was considered
 * (so callers can log / telemetry independently of the queue result).
 *
 * @param {{id: string, label: string}} region
 * @param {import('../../shared/regions.types.js').RegionalSnapshot} snapshot
 * @param {import('../../shared/regions.types.js').SnapshotDiff} diff
 * @param {{publishEvent?: (event: object) => Promise<boolean>}} [opts]
 * @returns {Promise<{enqueued: number, events: object[]}>}
 */
export async function emitRegionalAlerts(region, snapshot, diff, opts = {}) {
  if (!region || !snapshot || !diff) return { enqueued: 0, events: [] };
  const events = buildAlertEvents(region, snapshot, diff);
  if (events.length === 0) return { enqueued: 0, events };

  const publisher = opts.publishEvent ?? publishNotificationEvent;
  let enqueued = 0;
  for (const event of events) {
    try {
      const ok = await publisher(event);
      if (ok) enqueued += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[alerts] ${event.eventType} publish threw: ${msg}`);
    }
  }
  return { enqueued, events };
}
