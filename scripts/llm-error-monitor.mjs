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

const AXIOM_APL_URL = 'https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=legacy';
const TELEGRAM_API_BASE = 'https://api.telegram.org';
const TELEGRAM_MAX_TEXT_LENGTH = 3800;

export const DEFAULT_LLM_ERROR_MONITOR_OPTIONS = Object.freeze({
  windowHours: 4,
  errorRateThreshold: 0.1,
  minCalls: 3,
  minErrors: 2,
  aggregateMinCalls: 10,
  deadLegWindowHours: 168,
  deadLegMinCalls: 5,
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
    deadLegWindowHours: parseBoundedNumber(env.LLM_DEAD_LEG_WINDOW_HOURS, {
      min: 1,
      max: 720,
      fallback: DEFAULT_LLM_ERROR_MONITOR_OPTIONS.deadLegWindowHours,
    }),
    deadLegMinCalls: parseBoundedNumber(env.LLM_DEAD_LEG_MIN_CALLS, {
      min: 1,
      max: 100_000,
      integer: true,
      fallback: DEFAULT_LLM_ERROR_MONITOR_OPTIONS.deadLegMinCalls,
    }),
  };
}

/**
 * Legs removed from the provider chains. The dead-leg window looks back 7 days,
 * so without an entry a removed leg keeps alerting on calls it made before its
 * removal. Calls at or after `removedAt` still count: they mean something still
 * uses the leg. Delete an entry once it is older than the dead-leg window.
 */
const REMOVED_LEGS = Object.freeze([
  { provider: 'openrouter-free', model: 'google/gemma-4-26b-a4b-it:free', removedAt: '2026-12-20T05:28:17Z' }, // #12729
]);

/** Build Axiom APL query aggregating llm_call outcomes by provider, model, stage. */
export function buildLlmErrorApl(window, { byStage = true } = {}) {
  return [
    "['wm_api_usage']",
    `| where _time >= datetime('${window.from}') and _time < datetime('${window.to}')`,
    "| where event_type == 'llm_call'",
    // Axiom answers HTTP 400 when not() or `or` mixes _time with other filters, so compare _time in its own step.
    ...(byStage ? [] : REMOVED_LEGS.flatMap(({ provider, model, removedAt }) => [
      `| extend before_removal = _time < datetime('${removedAt}')`,
      `| where not(provider == '${provider}' and model == '${model}' and before_removal)`,
    ])),
    `| summarize total = count(), errors = countif(ok == false), http404 = countif(reason == 'http_404'), http402 = countif(reason == 'http_402'), http429 = countif(reason == 'http_429'), http5xx = countif(reason startswith 'http_5'), timeout = countif(reason == 'timeout'), length = countif(reason == 'length'), truncated = countif(reason == 'truncated') by ${byStage ? 'provider, model, stage' : 'provider, model'}`,
  ].join('\n');
}

function formatBreakdownNote(row) {
  const parts = [];
  if (row.http404 > 0) parts.push(`404:${row.http404}`);
  if (row.http402 > 0) parts.push(`402:${row.http402}`);
  if (row.http429 > 0) parts.push(`429:${row.http429}`);
  if (row.http5xx > 0) parts.push(`5xx:${row.http5xx}`);
  if (row.timeout > 0) parts.push(`timeout:${row.timeout}`);
  if (row.length > 0) parts.push(`length:${row.length}`);
  if (row.truncated > 0) parts.push(`truncated:${row.truncated}`);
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
      http5xx: 0,
      timeout: 0,
      length: 0,
      truncated: 0,
    };
    existing.total += row.total;
    existing.errors += row.errors;
    existing.http404 += row.http404 ?? 0;
    existing.http402 += row.http402 ?? 0;
    existing.http429 += row.http429 ?? 0;
    existing.http5xx += row.http5xx ?? 0;
    existing.timeout += row.timeout ?? 0;
    existing.length += row.length ?? 0;
    existing.truncated += row.truncated ?? 0;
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
      http5xx: row.http5xx ?? 0,
      timeout: row.timeout ?? 0,
      length: row.length ?? 0,
      truncated: row.truncated ?? 0,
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
      http5xx: agg.http5xx,
      timeout: agg.timeout,
      length: agg.length,
      truncated: agg.truncated,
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

function evaluateDeadLegs({ rows, window, options, priorAlerts }) {
  const legKey = (provider, model) => `${provider}\u0000${model}`;
  const stageAlerts = priorAlerts.filter((a) => a.scope === 'stage');
  const alreadyAlerted = new Set(stageAlerts.map((a) => legKey(a.provider, a.model)));
  const alerts = [];
  for (const row of rows) {
    if (row.total < options.deadLegMinCalls || row.errors < row.total) continue;
    if (alreadyAlerted.has(legKey(row.provider, row.model))) {
      for (const a of stageAlerts) {
        if (legKey(a.provider, a.model) === legKey(row.provider, row.model)) a.deadLeg = true;
      }
      continue;
    }
    alerts.push({
      scope: 'dead-leg',
      provider: row.provider,
      model: row.model,
      total: row.total,
      errors: row.errors,
      errorRate: 1,
      http404: row.http404,
      http402: row.http402,
      http429: row.http429,
      http5xx: row.http5xx,
      timeout: row.timeout,
      length: row.length,
      truncated: row.truncated,
      summary:
        `${row.provider} | ${row.model}: 0 of ${row.total} calls succeeded in ${options.deadLegWindowHours}h` +
        `${formatBreakdownNote(row)} (${window.from}..${window.to})`,
    });
  }
  return alerts.sort((a, b) => b.total - a.total);
}

async function queryLlmErrors(window, { token, fetchImpl = (...args) => globalThis.fetch(...args), byStage = true } = {}) {
  const resp = await fetchImpl(AXIOM_APL_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'WorldMonitor llm-error-monitor (+https://www.worldmonitor.app)',
    },
    body: JSON.stringify({
      apl: buildLlmErrorApl(window, { byStage }),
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
    const http5xx = byOp.get('http5xx') ?? 0;
    const timeout = byOp.get('timeout') ?? 0;
    const length = byOp.get('length') ?? 0;
    const truncated = byOp.get('truncated') ?? 0;
    if (
      typeof provider !== 'string' || !provider.trim()
      || typeof model !== 'string' || !model.trim()
      || (byStage && (typeof stage !== 'string' || !stage.trim()))
      || !Number.isSafeInteger(total) || total < 0
      || !Number.isSafeInteger(errors) || errors < 0 || errors > total
      || !Number.isSafeInteger(http404) || http404 < 0
      || !Number.isSafeInteger(http402) || http402 < 0
      || !Number.isSafeInteger(http429) || http429 < 0
      || !Number.isSafeInteger(http5xx) || http5xx < 0
      || !Number.isSafeInteger(timeout) || timeout < 0
      || !Number.isSafeInteger(length) || length < 0
      || !Number.isSafeInteger(truncated) || truncated < 0
    ) {
      throw new Error('Axiom APL answer carried an invalid llm_call aggregate');
    }
    return { provider, model, stage, total, errors, http404, http402, http429, http5xx, timeout, length, truncated };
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
  ];
  if (report.deadLegWindow && report.alerts.some((a) => a.scope === 'dead-leg' || a.deadLeg)) {
    lines.push(`- Dead-leg window (${report.options.deadLegWindowHours}h): \`${report.deadLegWindow.from}\` .. \`${report.deadLegWindow.to}\``);
  }
  if (report.deadLegError) {
    lines.push(`- Dead-leg check failed: ${report.deadLegError}`);
  }
  lines.push('');
  if (report.alerts.length > 0) {
    lines.push('### Failing Scopes', '', '| Scope | Provider | Model | Stage | Errors / Total | Rate | Breakdown |', '|---|---|---|---|---|---|---|');
    for (const a of report.alerts) {
      const breakdown = formatBreakdownNote(a).trim() || '—';
      const scope = a.deadLeg ? `${a.scope} (0 ok in ${report.options.deadLegWindowHours}h)` : a.scope;
      lines.push(
        `| ${scope} | \`${a.provider}\` | \`${a.model ?? '*'}\` | \`${a.stage ?? '*'}\` | ${a.errors}/${a.total} | ${(a.errorRate * 100).toFixed(1)}% | ${breakdown} |`,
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

function sanitizeTelegramText(value, maxLen = 120) {
  let stripped = '';
  for (const ch of String(value ?? '')) {
    const code = ch.charCodeAt(0);
    stripped += code < 32 || code === 127 ? ' ' : ch;
  }
  const cleaned = stripped.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 3))}...`;
}

function redactSecret(value, secret) {
  const text = String(value ?? '');
  return secret ? text.replaceAll(secret, '[redacted]') : text;
}

/** Build a GitHub Actions workflow run link when running inside GitHub Actions. */
export function buildGitHubRunUrl(env = process.env) {
  const server = String(env.GITHUB_SERVER_URL ?? '').trim().replace(/\/+$/, '');
  const repo = String(env.GITHUB_REPOSITORY ?? '').trim();
  const runId = String(env.GITHUB_RUN_ID ?? '').trim();
  if (!/^https?:\/\/\S+$/.test(server) || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo) || !/^\d+$/.test(runId)) {
    return null;
  }
  return `${server}/${repo}/actions/runs/${runId}`;
}

function formatDeadLegTelegramLine(a, windowHours) {
  return `- ${sanitizeTelegramText(a.provider, 40)} | ${sanitizeTelegramText(a.model, 60)}: ` +
    `0 of ${a.total} calls succeeded in ${windowHours}h${formatBreakdownNote(a)}`;
}

function pushDeadLegStatus(lines, report) {
  const deadLegs = (report?.alerts ?? []).filter((a) => a.scope === 'dead-leg');
  if (deadLegs.length > 0) {
    lines.push('', `Dead legs (${report.options.deadLegWindowHours}h):`);
    for (const a of deadLegs.slice(0, 8)) lines.push(formatDeadLegTelegramLine(a, report.options.deadLegWindowHours));
  }
  if (report?.deadLegError) {
    lines.push('', `Dead-leg check failed: ${sanitizeTelegramText(report.deadLegError, 300)}`);
  }
}

/** Format a plain-text Telegram notification bounded below Telegram's 4096-char limit. */
export function formatTelegramAlertText({ kind, report, err, runUrl } = {}) {
  const lines = [];
  const runLines = runUrl ? ['', `Run: ${runUrl}`] : [];
  let runLinesPlaced = false;
  if (kind === 'threshold-exceeded' && report) {
    const threshPct = (report.options.errorRateThreshold * 100).toFixed(1);
    const overallPct = (report.overallErrorRate * 100).toFixed(2);
    lines.push(`WorldMonitor LLM Error Alert (${report.options.windowHours}h, >=${threshPct}%)`);
    lines.push(`Overall: ${report.totalErrors}/${report.totalCalls} (${overallPct}%) across ${report.rows.length} buckets`);
    if (report.window?.from && report.window?.to) {
      lines.push(`Window: ${report.window.from} .. ${report.window.to}`);
    }
    lines.push('');
    const maxAlerts = 8;
    const rateAlerts = report.alerts
      .filter((a) => a.scope !== 'dead-leg')
      .sort((a, b) => Number(Boolean(b.deadLeg)) - Number(Boolean(a.deadLeg)));
    // Dead legs and the run link are built first so long rate lines cannot push them past the length cap.
    const tail = [];
    pushDeadLegStatus(tail, report);
    tail.push(...runLines);
    const moreLineReserve = 50;
    let used = [...lines, ...tail].join('\n').length + moreLineReserve;
    let shown = 0;
    for (const a of rateAlerts.slice(0, maxAlerts)) {
      const pct = (a.errorRate * 100).toFixed(1);
      const label = a.scope === 'stage'
        ? `${sanitizeTelegramText(a.provider, 40)} | ${sanitizeTelegramText(a.model, 60)} | ${sanitizeTelegramText(a.stage, 60)}`
        : `${sanitizeTelegramText(a.provider, 40)} (provider aggregate)`;
      const line = `- ${label}: ${a.errors}/${a.total} (${pct}%)${formatBreakdownNote(a)}`;
      if (used + line.length + 1 > TELEGRAM_MAX_TEXT_LENGTH) break;
      lines.push(line);
      used += line.length + 1;
      shown += 1;
    }
    if (rateAlerts.length > shown) {
      lines.push(`...and ${rateAlerts.length - shown} more failing scope(s)`);
    }
    lines.push(...tail);
    runLinesPlaced = true;
  } else if (kind === 'no-telemetry') {
    lines.push('WorldMonitor LLM Monitor Alert: zero llm_call telemetry rows observed');
    if (report?.window?.from && report?.window?.to) {
      lines.push(`Window: ${report.window.from} .. ${report.window.to}`);
    }
    pushDeadLegStatus(lines, report);
  } else if (kind === 'dead-leg-query-error') {
    lines.push('WorldMonitor LLM Monitor Failed: the dead-leg check could not run');
    if (report?.deadLegWindow?.from && report?.deadLegWindow?.to) {
      lines.push(`Window: ${report.deadLegWindow.from} .. ${report.deadLegWindow.to}`);
    }
    pushDeadLegStatus(lines, report);
  } else if (kind === 'not-configured') {
    lines.push('WorldMonitor LLM Monitor Error: AXIOM_API_TOKEN is not set');
  } else if (kind === 'query-error') {
    lines.push(`WorldMonitor LLM Monitor Failed: ${sanitizeTelegramText(err?.message ?? err, 300)}`);
    if (report?.window?.from && report?.window?.to) {
      lines.push(`Window: ${report.window.from} .. ${report.window.to}`);
    }
    pushDeadLegStatus(lines, report);
  } else if (kind === 'test-ok' && report) {
    const threshPct = (report.options.errorRateThreshold * 100).toFixed(1);
    const overallPct = (report.overallErrorRate * 100).toFixed(2);
    lines.push(`WorldMonitor LLM Monitor Test OK (${report.options.windowHours}h, threshold ${threshPct}%)`);
    lines.push(`Overall: ${report.totalErrors}/${report.totalCalls} (${overallPct}%) across ${report.rows.length} buckets`);
  } else {
    lines.push('WorldMonitor LLM Error Monitor notification');
  }

  if (!runLinesPlaced) lines.push(...runLines);

  const text = lines.join('\n');
  if (text.length <= TELEGRAM_MAX_TEXT_LENGTH) return text;
  return `${text.slice(0, TELEGRAM_MAX_TEXT_LENGTH - 3)}...`;
}

/** Send one plain-text Telegram message when both token and chat id are configured. */
export async function sendTelegramAlert({
  botToken,
  chatId,
  text,
  fetchImpl = (...args) => globalThis.fetch(...args),
  log = console,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  attempt = 0,
} = {}) {
  const token = String(botToken ?? '').trim();
  const chat = String(chatId ?? '').trim();
  if (!token && !chat) {
    log.log('llm-error-monitor: TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID not set — skipping Telegram notification');
    return { sent: false, reason: 'not-configured' };
  }
  if (!token || !chat) {
    log.warn('llm-error-monitor: both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required for Telegram notifications');
    return { sent: false, reason: 'partial-config' };
  }
  if (/[\s/?#\\]/.test(token) || /\s/.test(chat)) {
    log.warn('llm-error-monitor: invalid TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID format — skipping Telegram notification');
    return { sent: false, reason: 'invalid-config' };
  }

  let res;
  try {
    res = await fetchImpl(`${TELEGRAM_API_BASE}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'WorldMonitor llm-error-monitor (+https://www.worldmonitor.app)',
      },
      body: JSON.stringify({
        chat_id: chat,
        text: String(text ?? '').slice(0, TELEGRAM_MAX_TEXT_LENGTH),
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    log.warn(`llm-error-monitor: Telegram send error: ${redactSecret(err?.message ?? err, token)}`);
    return { sent: false, reason: 'network-error' };
  }

  if (res.status === 429 && attempt < 1) {
    const body = await res.json().catch(() => ({}));
    const retrySec = Number(body?.parameters?.retry_after);
    const delayMs = Number.isFinite(retrySec) && retrySec > 0 ? Math.min(retrySec * 1000, 10_000) : 2000;
    await sleep(delayMs);
    return sendTelegramAlert({ botToken: token, chatId: chat, text, fetchImpl, log, sleep, attempt: attempt + 1 });
  }

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const desc = sanitizeTelegramText(redactSecret(errBody?.description ?? '', token), 160);
    log.warn(`llm-error-monitor: Telegram sendMessage failed: HTTP ${res.status}${desc ? ` (${desc})` : ''}`);
    return { sent: false, reason: `http_${res.status}` };
  }

  await res.body?.cancel?.().catch(() => {});
  log.log('llm-error-monitor: sent Telegram notification');
  return { sent: true, reason: 'sent' };
}

/** Run one scheduled/manual LLM error-rate check and return { ok, reason, report, telegram }. */
export async function runLlmErrorMonitor({
  token = process.env.AXIOM_API_TOKEN,
  env = process.env,
  now = Date.now(),
  fetchImpl = (...args) => globalThis.fetch(...args),
  log = console,
  summaryPath = env.GITHUB_STEP_SUMMARY,
  botToken = env.TELEGRAM_BOT_TOKEN,
  chatId = env.TELEGRAM_CHAT_ID,
  sendTestTelegram = String(env.SEND_TEST_TELEGRAM ?? '').trim().toLowerCase() === 'true',
  sleep,
} = {}) {
  const runUrl = buildGitHubRunUrl(env);

  if (!token) {
    log.error('::error::llm-error-monitor: AXIOM_API_TOKEN is not set');
    const telegram = await sendTelegramAlert({
      botToken,
      chatId,
      text: formatTelegramAlertText({ kind: 'not-configured', runUrl }),
      fetchImpl,
      log,
      sleep,
    });
    return { ok: false, reason: 'not-configured', telegram };
  }

  const options = parseMonitorOptionsFromEnv(env);
  const window = {
    from: new Date(now - options.windowHours * 3_600_000).toISOString(),
    to: new Date(now).toISOString(),
  };

  const deadLegWindow = {
    from: new Date(now - options.deadLegWindowHours * 3_600_000).toISOString(),
    to: window.to,
  };

  const [primary, deadLeg] = await Promise.allSettled([
    queryLlmErrors(window, { token, fetchImpl }),
    queryLlmErrors(deadLegWindow, { token, fetchImpl, byStage: false }),
  ]);
  if (primary.status === 'rejected') {
    const err = primary.reason;
    const alerts = deadLeg.status === 'fulfilled'
      ? evaluateDeadLegs({ rows: deadLeg.value, window: deadLegWindow, options, priorAlerts: [] })
      : [];
    for (const alert of alerts) {
      log.error(`::error::llm-error-monitor: ${alert.summary}`);
    }
    await sendTelegramAlert({
      botToken,
      chatId,
      text: formatTelegramAlertText({ kind: 'query-error', err, report: { window, alerts, options }, runUrl }),
      fetchImpl,
      log,
      sleep,
    });
    throw err;
  }

  const report = evaluateLlmErrors({ rows: primary.value, window, options });
  report.deadLegWindow = deadLegWindow;
  if (deadLeg.status === 'fulfilled') {
    report.alerts.push(...evaluateDeadLegs({ rows: deadLeg.value, window: deadLegWindow, options, priorAlerts: report.alerts }));
  } else {
    report.deadLegError = redactSecret(deadLeg.reason?.message ?? deadLeg.reason, token);
    log.error(`::error::llm-error-monitor: dead-leg query failed: ${report.deadLegError}`);
  }
  try {
    writeStepSummary(summaryPath, report);
  } catch (err) {
    log.warn(`llm-error-monitor: failed to write GITHUB_STEP_SUMMARY: ${err?.message ?? err}`);
  }

  if (report.noTelemetry) {
    log.error(`::error::llm-error-monitor: zero llm_call telemetry rows observed in ${window.from}..${window.to}`);
    for (const alert of report.alerts) {
      log.error(`::error::llm-error-monitor: ${alert.summary}`);
    }
    const telegram = await sendTelegramAlert({
      botToken,
      chatId,
      text: formatTelegramAlertText({ kind: 'no-telemetry', report, runUrl }),
      fetchImpl,
      log,
      sleep,
    });
    return { ok: false, reason: 'no-telemetry', report, telegram };
  }

  log.log(
    `llm-error-monitor: ${report.totalErrors}/${report.totalCalls} ` +
    `(${(report.overallErrorRate * 100).toFixed(2)}%) errors across ${report.rows.length} buckets ` +
    `in ${window.from}..${window.to} (threshold ${(options.errorRateThreshold * 100).toFixed(1)}%)`,
  );

  for (const alert of report.alerts) {
    log.error(`::error::llm-error-monitor: ${alert.summary}`);
  }
  if (report.alerts.length === 0 && report.deadLegError) {
    const telegram = await sendTelegramAlert({
      botToken,
      chatId,
      text: formatTelegramAlertText({ kind: 'dead-leg-query-error', report, runUrl }),
      fetchImpl,
      log,
      sleep,
    });
    return { ok: false, reason: 'dead-leg-query-error', report, telegram };
  }
  if (report.alerts.length === 0) {
    log.log('llm-error-monitor: all LLM providers and stages below threshold');
    if (sendTestTelegram) {
      const telegram = await sendTelegramAlert({
        botToken,
        chatId,
        text: formatTelegramAlertText({ kind: 'test-ok', report, runUrl }),
        fetchImpl,
        log,
        sleep,
      });
      if (!telegram.sent) {
        log.error(`::error::llm-error-monitor: test Telegram notification failed (${telegram.reason})`);
        return { ok: false, reason: `telegram-test-${telegram.reason}`, report, telegram };
      }
      return { ok: true, reason: 'ok', report, telegram };
    }
    return { ok: true, reason: 'ok', report, telegram: { sent: false, reason: 'healthy-quiet' } };
  }

  const telegram = await sendTelegramAlert({
    botToken,
    chatId,
    text: formatTelegramAlertText({ kind: 'threshold-exceeded', report, runUrl }),
    fetchImpl,
    log,
    sleep,
  });
  return { ok: false, reason: 'threshold-exceeded', report, telegram };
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
