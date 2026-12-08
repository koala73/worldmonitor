#!/usr/bin/env node

/**
 * 4-hourly LLM & OpenRouter error-rate monitor against Axiom `wm_api_usage`.
 *
 * Inspects `event_type == 'llm_call'` telemetry emitted by Vercel routes
 * (server/_shared/usage.ts) and Railway workers (scripts/lib/llm-telemetry.cjs).
 * Alerts via `::error::` annotations + non-zero exit status when any
 * (provider, model, stage) tuple or provider rollup exceeds the configured
 * error-rate threshold (default: >= 10% over 4h). Refuses vacuous passes when
 * zero `llm_call` events exist in the window or Axiom returns partial/invalid data.
 */

import { appendFileSync } from 'node:fs';
import { isMainModule } from './lib/main-module.mjs';

const AXIOM_APL_URL = 'https://api.axiom.co/v1/datasets/_apl?format=legacy';

export const DEFAULT_LLM_ERROR_MONITOR_OPTIONS = Object.freeze({
  windowHours: 4,
  errorRateThreshold: 0.1,
  minCalls: 3,
  minErrors: 2,
  aggregateMinCalls: 10,
});

function parseBoundedNumber(raw, { min, max, integer = false, fallback }) {
  if (raw == null || String(raw).trim() === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new Error(`Invalid numeric monitor config value: ${raw}`);
  }
  return integer ? Math.floor(num) : num;
}

/** Parse optional env / workflow_dispatch overrides into bounded monitor options. */
export function parseMonitorOptionsFromEnv(env = process.env) {
  const thresholdPctRaw = env.LLM_ERROR_RATE_THRESHOLD_PCT;
  const thresholdFracRaw = env.LLM_ERROR_RATE_THRESHOLD;
  let errorRateThreshold = DEFAULT_LLM_ERROR_MONITOR_OPTIONS.errorRateThreshold;
  if (thresholdPctRaw != null && String(thresholdPctRaw).trim() !== '') {
    errorRateThreshold = parseBoundedNumber(thresholdPctRaw, { min: 0.1, max: 100 }) / 100;
  } else if (thresholdFracRaw != null && String(thresholdFracRaw).trim() !== '') {
    errorRateThreshold = parseBoundedNumber(thresholdFracRaw, { min: 0.001, max: 1 });
  }
  return {
    windowHours: parseBoundedNumber(env.WINDOW_HOURS, {
      min: 0.25,
      max: 168,
      fallback: DEFAULT_LLM_ERROR_MONITOR_OPTIONS.windowHours,
    }),
    errorRateThreshold,
    minCalls: parseBoundedNumber(env.LLM_ERROR_MIN_CALLS, {
      min: 1,
      max: 100_000,
      integer: true,
      fallback: DEFAULT_LLM_ERROR_MONITOR_OPTIONS.minCalls,
    }),
    minErrors: parseBoundedNumber(env.LLM_ERROR_MIN_ERRORS, {
      min: 1,
      max: 100_000,
      integer: true,
      fallback: DEFAULT_LLM_ERROR_MONITOR_OPTIONS.minErrors,
    }),
    aggregateMinCalls: parseBoundedNumber(env.LLM_ERROR_AGGREGATE_MIN_CALLS, {
      min: 1,
      max: 100_000,
      integer: true,
      fallback: DEFAULT_LLM_ERROR_MONITOR_OPTIONS.aggregateMinCalls,
    }),
  };
}

/** Build Axiom APL query aggregating llm_call outcomes by provider, model, stage. */
export function buildLlmErrorApl(window) {
  return [
    "['wm_api_usage']",
    `| where _time >= datetime('${window.from}') and _time < datetime('${window.to}')`,
    "| where event_type == 'llm_call'",
    '| summarize total = count(), errors = countif(ok == false), http404 = countif(reason == \'http_404\'), http402 = countif(reason == \'http_402\'), http429 = countif(reason == \'http_429\') by provider, model, stage',
  ].join('\n');
}

function formatBreakdownNote(row) {
  const parts = [];
  if (row.http404 > 0) parts.push(`404:${row.http404}`);
  if (row.http402 > 0) parts.push(`402:${row.http402}`);
  if (row.http429 > 0) parts.push(`429:${row.http429}`);
  return parts.length > 0 ? ` [${parts.join(', ')}]` : '';
}

/**
 * Pure detection core evaluating per-(provider, model, stage) tuples and
 * provider-level aggregate rollups against threshold + floor constraints.
 */
export function evaluateLlmErrors({ rows, window, options } = {}) {
  const opts = { ...DEFAULT_LLM_ERROR_MONITOR_OPTIONS, ...(options ?? {}) };
  const safeRows = Array.isArray(rows) ? rows : [];
  const totalCalls = safeRows.reduce((sum, r) => sum + (r.total ?? 0), 0);
  const totalErrors = safeRows.reduce((sum, r) => sum + (r.errors ?? 0), 0);

  const stageAlerts = [];
  const byProvider = new Map();

  for (const row of safeRows) {
    if (!row || row.total <= 0) continue;
    const prov = row.provider || 'unknown';
    const existing = byProvider.get(prov) ?? {
      provider: prov,
      total: 0,
      errors: 0,
      http404: 0,
      http402: 0,
      http429: 0,
    };
    existing.total += row.total;
    existing.errors += row.errors;
    existing.http404 += row.http404 ?? 0;
    existing.http402 += row.http402 ?? 0;
    existing.http429 += row.http429 ?? 0;
    byProvider.set(prov, existing);

    const errorRate = row.errors / row.total;
    if (row.total < opts.minCalls || row.errors < opts.minErrors || errorRate < opts.errorRateThreshold) {
      continue;
    }
    const windowNote = window ? ` (${window.from}..${window.to})` : '';
    const pct = (errorRate * 100).toFixed(1);
    const threshPct = (opts.errorRateThreshold * 100).toFixed(1);
    stageAlerts.push({
      scope: 'stage',
      provider: prov,
      model: row.model,
      stage: row.stage,
      total: row.total,
      errors: row.errors,
      errorRate,
      http404: row.http404 ?? 0,
      http402: row.http402 ?? 0,
      http429: row.http429 ?? 0,
      summary:
        `${prov} | ${row.model} | stage=${row.stage}: ${row.errors}/${row.total} (${pct}% >= ${threshPct}% threshold)` +
        `${formatBreakdownNote(row)}${windowNote}`,
    });
  }

  const providerAlerts = [];
  for (const agg of byProvider.values()) {
    if (agg.total < opts.aggregateMinCalls || agg.errors < opts.minErrors) continue;
    const errorRate = agg.errors / agg.total;
    if (errorRate < opts.errorRateThreshold) continue;
    const pct = (errorRate * 100).toFixed(1);
    const threshPct = (opts.errorRateThreshold * 100).toFixed(1);
    const windowNote = window ? ` (${window.from}..${window.to})` : '';
    providerAlerts.push({
      scope: 'provider',
      provider: agg.provider,
      total: agg.total,
      errors: agg.errors,
      errorRate,
      http404: agg.http404,
      http402: agg.http402,
      http429: agg.http429,
      summary:
        `provider=${agg.provider} aggregate: ${agg.errors}/${agg.total} (${pct}% >= ${threshPct}% threshold)` +
        `${formatBreakdownNote(agg)}${windowNote}`,
    });
  }

  stageAlerts.sort((a, b) => b.errorRate - a.errorRate || b.errors - a.errors);
  providerAlerts.sort((a, b) => b.errorRate - a.errorRate || b.errors - a.errors);

  return {
    totalCalls,
    totalErrors,
    overallErrorRate: totalCalls > 0 ? totalErrors / totalCalls : 0,
    noTelemetry: totalCalls === 0,
    alerts: [...stageAlerts, ...providerAlerts],
    rows: safeRows,
    byProvider: [...byProvider.values()],
    window: window ?? null,
    options: opts,
  };
}

async function queryLlmErrors(window, { token, fetchImpl = (...args) => globalThis.fetch(...args) }) {
  const resp = await fetchImpl(AXIOM_APL_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'WorldMonitor llm-error-monitor (+https://www.worldmonitor.app)',
    },
    body: JSON.stringify({
      apl: buildLlmErrorApl(window),
      startTime: window.from,
      endTime: window.to,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!resp.ok) {
    throw new Error(`Axiom APL query failed: HTTP ${resp.status} ${await resp.text().catch(() => '')}`);
  }
  const payload = await resp.json();
  if (payload?.status?.isPartial === true) {
    throw new Error('Axiom APL returned a partial query result');
  }
  const totals = payload?.buckets?.totals;
  if (!Array.isArray(totals)) {
    throw new Error('Axiom APL answer carried no buckets.totals');
  }

  return totals.map((row) => {
    const aggs = Array.isArray(row?.aggregations) ? row.aggregations : [];
    const byOp = new Map(aggs.map((a) => [a?.op, a?.value]));
    const provider = row?.group?.provider;
    const model = row?.group?.model;
    const stage = row?.group?.stage;
    const total = byOp.get('total');
    const errors = byOp.get('errors');
    const http404 = byOp.get('http404') ?? 0;
    const http402 = byOp.get('http402') ?? 0;
    const http429 = byOp.get('http429') ?? 0;
    if (
      typeof provider !== 'string' || !provider.trim()
      || typeof model !== 'string' || !model.trim()
      || typeof stage !== 'string' || !stage.trim()
      || !Number.isSafeInteger(total) || total < 0
      || !Number.isSafeInteger(errors) || errors < 0 || errors > total
      || !Number.isSafeInteger(http404) || http404 < 0
      || !Number.isSafeInteger(http402) || http402 < 0
      || !Number.isSafeInteger(http429) || http429 < 0
    ) {
      throw new Error('Axiom APL answer carried an invalid llm_call aggregate');
    }
    return { provider, model, stage, total, errors, http404, http402, http429 };
  });
}

function writeStepSummary(summaryPath, report) {
  if (!summaryPath) return;
  const threshPct = (report.options.errorRateThreshold * 100).toFixed(1);
  const overallPct = (report.overallErrorRate * 100).toFixed(2);
  const lines = [
    `## LLM & OpenRouter Error Monitor (${report.options.windowHours}h window, threshold ${threshPct}%)`,
    '',
    `- Window: \`${report.window?.from}\` .. \`${report.window?.to}\``,
    `- Overall: **${report.totalErrors}/${report.totalCalls}** errors (**${overallPct}%**)`,
    `- Qualifying alerts: **${report.alerts.length}**`,
    '',
  ];
  if (report.alerts.length > 0) {
    lines.push('### Failing Scopes', '', '| Scope | Provider | Model | Stage | Errors / Total | Rate | HTTP 404/402/429 |', '|---|---|---|---|---|---|---|');
    for (const a of report.alerts) {
      lines.push(
        `| ${a.scope} | \`${a.provider}\` | \`${a.model ?? '*'}\` | \`${a.stage ?? '*'}\` | ${a.errors}/${a.total} | ${(a.errorRate * 100).toFixed(1)}% | ${a.http404}/${a.http402}/${a.http429} |`,
      );
    }
    lines.push('');
  }
  const topRows = [...report.rows].sort((a, b) => b.errors - a.errors || b.total - a.total).slice(0, 20);
  if (topRows.length > 0) {
    lines.push('### Top Observed `(provider, model, stage)` Buckets', '', '| Provider | Model | Stage | Errors / Total | Rate |', '|---|---|---|---|---|');
    for (const r of topRows) {
      const rate = r.total > 0 ? ((r.errors / r.total) * 100).toFixed(2) : '0.00';
      lines.push(`| \`${r.provider}\` | \`${r.model}\` | \`${r.stage}\` | ${r.errors}/${r.total} | ${rate}% |`);
    }
    lines.push('');
  }
  appendFileSync(summaryPath, `${lines.join('\n')}\n`);
}

/** Run one scheduled/manual LLM error-rate check and return { ok, reason, report }. */
export async function runLlmErrorMonitor({
  token = process.env.AXIOM_API_TOKEN,
  env = process.env,
  now = Date.now(),
  fetchImpl = (...args) => globalThis.fetch(...args),
  log = console,
  summaryPath = env.GITHUB_STEP_SUMMARY,
} = {}) {
  if (!token) {
    log.error('::error::llm-error-monitor: AXIOM_API_TOKEN is not set');
    return { ok: false, reason: 'not-configured' };
  }

  const options = parseMonitorOptionsFromEnv(env);
  const window = {
    from: new Date(now - options.windowHours * 3_600_000).toISOString(),
    to: new Date(now).toISOString(),
  };

  const rows = await queryLlmErrors(window, { token, fetchImpl });
  const report = evaluateLlmErrors({ rows, window, options });
  try {
    writeStepSummary(summaryPath, report);
  } catch (err) {
    log.warn(`llm-error-monitor: failed to write GITHUB_STEP_SUMMARY: ${err?.message ?? err}`);
  }

  if (report.noTelemetry) {
    log.error(`::error::llm-error-monitor: zero llm_call telemetry rows observed in ${window.from}..${window.to}`);
    return { ok: false, reason: 'no-telemetry', report };
  }

  log.log(
    `llm-error-monitor: ${report.totalErrors}/${report.totalCalls} ` +
    `(${(report.overallErrorRate * 100).toFixed(2)}%) errors across ${report.rows.length} buckets ` +
    `in ${window.from}..${window.to} (threshold ${(options.errorRateThreshold * 100).toFixed(1)}%)`,
  );

  for (const alert of report.alerts) {
    log.error(`::error::llm-error-monitor: ${alert.summary}`);
  }
  if (report.alerts.length === 0) {
    log.log('llm-error-monitor: all LLM providers and stages below threshold');
  }
  return { ok: report.alerts.length === 0, reason: report.alerts.length > 0 ? 'threshold-exceeded' : 'ok', report };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runLlmErrorMonitor()
    .then((result) => {
      if (!result.ok) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(`::error::llm-error-monitor: ${err?.message ?? err}`);
      process.exitCode = 1;
    });
}
