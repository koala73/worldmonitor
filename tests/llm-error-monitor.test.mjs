import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_LLM_ERROR_MONITOR_OPTIONS,
  buildLlmErrorApl,
  evaluateLlmErrors,
  parseMonitorOptionsFromEnv,
  runLlmErrorMonitor,
} from '../scripts/llm-error-monitor.mjs';

function makeRows(items) {
  return items.map(([provider, model, stage, total, errors, http404 = 0, http402 = 0, http429 = 0]) => ({
    provider,
    model,
    stage,
    total,
    errors,
    http404,
    http402,
    http429,
  }));
}

describe('evaluateLlmErrors', () => {
  it('alerts when a low-volume cron stage suffers 100% HTTP 404 (delisted OpenRouter model)', () => {
    const rows = makeRows([
      ['openrouter', 'google/gemini-3.5-flash-lite', 'brief-digest-cron', 340, 0],
      ['openrouter', 'deepseek/deepseek-v4-flash', 'summarize-article', 250, 4],
      ['openrouter', 'google/gemini-2.5-flash', 'critical_signals', 4, 4, 4],
    ]);

    const report = evaluateLlmErrors({ rows });
    assert.equal(report.noTelemetry, false);
    assert.equal(report.alerts.length, 1);
    assert.equal(report.alerts[0]?.scope, 'stage');
    assert.equal(report.alerts[0]?.stage, 'critical_signals');
    assert.match(report.alerts[0]?.summary ?? '', /4\/4 \(100\.0% >= 10\.0% threshold\) \[404:4\]/);
  });

  it('stays quiet on normal 1-3% transient noise and single-error blips', () => {
    const rows = makeRows([
      ['openrouter', 'google/gemini-3.5-flash-lite', 'brief-digest-cron', 340, 0],
      ['openrouter', 'deepseek/deepseek-v4-flash', 'summarize-article', 254, 4],
      ['openrouter', 'deepseek/deepseek-v4-flash', 'analyze-stock', 71, 2],
      ['openrouter', 'deepseek/deepseek-v4-flash', 'country-intel-brief', 5, 1],
    ]);

    const report = evaluateLlmErrors({ rows });
    assert.equal(report.alerts.length, 0);
  });

  it('alerts on provider-level aggregate errors spread across tiny stages', () => {
    const rows = makeRows([
      ['openrouter-free', 'google/gemma-4-26b-a4b-it:free', 'stage-a', 2, 1, 0, 0, 1],
      ['openrouter-free', 'google/gemma-4-26b-a4b-it:free', 'stage-b', 2, 1, 0, 0, 1],
      ['openrouter-free', 'google/gemma-4-26b-a4b-it:free', 'stage-c', 2, 1, 0, 0, 1],
      ['openrouter-free', 'google/gemma-4-26b-a4b-it:free', 'stage-d', 2, 1, 0, 0, 1],
      ['openrouter-free', 'google/gemma-4-26b-a4b-it:free', 'stage-e', 2, 1, 0, 0, 1],
    ]);

    const report = evaluateLlmErrors({ rows });
    assert.equal(report.alerts.length, 1);
    assert.equal(report.alerts[0]?.scope, 'provider');
    assert.equal(report.alerts[0]?.provider, 'openrouter-free');
    assert.match(report.alerts[0]?.summary ?? '', /5\/10 \(50\.0% >= 10\.0% threshold\)/);
  });

  it('marks empty windows as noTelemetry instead of vacuously passing', () => {
    const report = evaluateLlmErrors({ rows: [] });
    assert.equal(report.noTelemetry, true);
    assert.equal(report.totalCalls, 0);
  });
});

describe('parseMonitorOptionsFromEnv & buildLlmErrorApl', () => {
  it('parses percentage and fractional threshold overrides cleanly', () => {
    assert.deepEqual(parseMonitorOptionsFromEnv({}), DEFAULT_LLM_ERROR_MONITOR_OPTIONS);
    const custom = parseMonitorOptionsFromEnv({
      WINDOW_HOURS: '6',
      LLM_ERROR_RATE_THRESHOLD_PCT: '15',
      LLM_ERROR_MIN_CALLS: '10',
      LLM_ERROR_MIN_ERRORS: '3',
    });
    assert.equal(custom.windowHours, 6);
    assert.equal(custom.errorRateThreshold, 0.15);
    assert.equal(custom.minCalls, 10);
    assert.equal(custom.minErrors, 3);
    assert.throws(() => parseMonitorOptionsFromEnv({ LLM_ERROR_RATE_THRESHOLD_PCT: '0' }));
  });

  it('queries wm_api_usage for llm_call events inside window', () => {
    const apl = buildLlmErrorApl({ from: '2026-12-08T00:00:00Z', to: '2026-12-08T04:00:00Z' });
    assert.match(apl, /\['wm_api_usage'\]/);
    assert.match(apl, /event_type == 'llm_call'/);
    assert.match(apl, /by provider, model, stage/);
  });
});

describe('runLlmErrorMonitor', () => {
  it('fails loudly on missing token, zero telemetry, partial query results, and writes step summary on alert', async () => {
    const errors = [];
    const logs = [];
    const mockLog = { log: (m) => logs.push(m), error: (m) => errors.push(m), warn: () => {} };

    const missing = await runLlmErrorMonitor({ token: '', log: mockLog });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'not-configured');
    assert.match(errors[0] ?? '', /AXIOM_API_TOKEN is not set/);

    const dir = mkdtempSync(join(tmpdir(), 'llm-error-mon-'));
    try {
      const summaryPath = join(dir, 'summary.md');
      const alertResp = await runLlmErrorMonitor({
        token: 'axiom-test-token',
        now: Date.UTC(2026, 11, 8, 12, 0, 0),
        summaryPath,
        log: mockLog,
        fetchImpl: async () => new Response(JSON.stringify({
          buckets: {
            totals: [
              {
                group: { provider: 'openrouter', model: 'google/gemini-3.5-flash', stage: 'critical_signals' },
                aggregations: [
                  { op: 'total', value: 10 },
                  { op: 'errors', value: 4 },
                  { op: 'http404', value: 4 },
                  { op: 'http402', value: 0 },
                  { op: 'http429', value: 0 },
                ],
              },
            ],
          },
        }), { status: 200 }),
      });
      assert.equal(alertResp.ok, false);
      assert.equal(alertResp.reason, 'threshold-exceeded');
      const summaryMd = readFileSync(summaryPath, 'utf8');
      assert.match(summaryMd, /critical_signals/);
      assert.match(summaryMd, /4\/10/);

      const okResp = await runLlmErrorMonitor({
        token: 'axiom-test-token',
        now: Date.UTC(2026, 11, 8, 12, 0, 0),
        log: mockLog,
        fetchImpl: async () => new Response(JSON.stringify({
          buckets: {
            totals: [
              {
                group: { provider: 'openrouter', model: 'google/gemini-3.5-flash-lite', stage: 'brief-digest-cron' },
                aggregations: [
                  { op: 'total', value: 200 },
                  { op: 'errors', value: 2 },
                  { op: 'http404', value: 0 },
                  { op: 'http402', value: 0 },
                  { op: 'http429', value: 2 },
                ],
              },
            ],
          },
        }), { status: 200 }),
      });
      assert.equal(okResp.ok, true);
      assert.equal(okResp.reason, 'ok');

      await assert.rejects(
        () => runLlmErrorMonitor({
          token: 'axiom-test-token',
          log: mockLog,
          fetchImpl: async () => new Response(JSON.stringify({ status: { isPartial: true }, buckets: { totals: [] } }), { status: 200 }),
        }),
        /partial query result/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('executes main entrypoint when invoked directly via node CLI', () => {
    let exitStatus = 0;
    let stderrText = '';
    try {
      execFileSync(process.execPath, ['scripts/llm-error-monitor.mjs'], {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? '', AXIOM_API_TOKEN: '' },
        encoding: 'utf8',
      });
    } catch (err) {
      exitStatus = err.status ?? 0;
      stderrText = String(err.stderr ?? '');
    }
    assert.equal(exitStatus, 1);
    assert.match(stderrText, /::error::llm-error-monitor: AXIOM_API_TOKEN is not set/);
  });
});
