import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_LLM_ERROR_MONITOR_OPTIONS,
  buildGitHubRunUrl,
  buildLlmErrorApl,
  evaluateLlmErrors,
  formatTelegramAlertText,
  parseMonitorOptionsFromEnv,
  runLlmErrorMonitor,
  sendTelegramAlert,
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

  it('includes length, truncated, timeout, and 5xx breakdown counts in summaries and Telegram alerts', () => {
    const report = evaluateLlmErrors({
      rows: [{
        provider: 'openrouter',
        model: 'deepseek/deepseek-v4-flash',
        stage: 'chat-analyst',
        total: 10,
        errors: 8,
        http404: 0,
        http402: 0,
        http429: 0,
        http5xx: 1,
        timeout: 1,
        length: 5,
        truncated: 1,
      }],
    });
    assert.equal(report.alerts.length, 2);
    assert.match(
      report.alerts[0]?.summary ?? '',
      /\[5xx:1, timeout:1, length:5, truncated:1\]/,
    );
    const tg = formatTelegramAlertText({ kind: 'threshold-exceeded', report });
    assert.match(tg, /\[5xx:1, timeout:1, length:5, truncated:1\]/);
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

  it('alerts on a low-volume leg with zero successes over the dead-leg window', async () => {
    // 2026-12-19: google/gemma-4-26b-a4b-it:free answered 0 of 21 calls in 7
    // days (every one HTTP 429) — about 5 a day across stages, so no 4 h
    // (provider, model, stage) bucket ever reached the rate rule's floors.
    const now = Date.UTC(2026, 11, 19, 8, 0, 0);
    const queries = [];
    const sent = [];
    const shortWindow = {
      group: { provider: 'openrouter', model: 'deepseek/deepseek-v4-flash', stage: 'summarize-article' },
      aggregations: [{ op: 'total', value: 300 }, { op: 'errors', value: 2 }],
    };
    const deadLegRows = (gemmaOk) => [
      {
        group: { provider: 'openrouter-free', model: 'google/gemma-4-26b-a4b-it:free' },
        aggregations: [{ op: 'total', value: 21 }, { op: 'errors', value: 21 - gemmaOk }, { op: 'http429', value: 21 - gemmaOk }],
      },
      {
        // Half-working backup: the rate rule's job, not a dead leg.
        group: { provider: 'openrouter-free-backup', model: 'nvidia/nemotron-3.5-super-vl:free' },
        aggregations: [{ op: 'total', value: 21 }, { op: 'errors', value: 9 }],
      },
      {
        // Too few calls to call it dead.
        group: { provider: 'openrouter', model: 'rare/model' },
        aggregations: [{ op: 'total', value: 4 }, { op: 'errors', value: 4 }],
      },
    ];
    const fetchFor = (gemmaOk) => async (url, init) => {
      if (String(url).includes('api.telegram.org')) {
        sent.push(JSON.parse(init.body).text);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      queries.push(body);
      const isStageQuery = /by provider, model, stage/.test(body.apl);
      return new Response(JSON.stringify({
        buckets: { totals: isStageQuery ? [shortWindow] : deadLegRows(gemmaOk) },
      }), { status: 200 });
    };
    const quietLog = { log: () => {}, error: () => {}, warn: () => {} };

    const summaryDir = mkdtempSync(join(tmpdir(), 'llm-dead-leg-'));
    const summaryPath = join(summaryDir, 'summary.md');
    let dead;
    let summaryMd;
    try {
      dead = await runLlmErrorMonitor({
        token: 'axiom-test-token', now, log: quietLog, summaryPath,
        botToken: '123:abc', chatId: '42', fetchImpl: fetchFor(0),
      });
      summaryMd = readFileSync(summaryPath, 'utf8');
    } finally {
      rmSync(summaryDir, { recursive: true, force: true });
    }
    // The step summary's heading names the 4h window; dead-leg rows need their own.
    assert.match(summaryMd, /\| dead-leg \| `openrouter-free` \| `google\/gemma-4-26b-a4b-it:free` \|/);
    assert.match(summaryMd, new RegExp(`Dead-leg window \\(168h\\): \`${new Date(now - 168 * 3_600_000).toISOString()}\``));
    assert.equal(dead.ok, false);
    assert.equal(dead.reason, 'threshold-exceeded');
    const deadAlerts = dead.report.alerts.filter((a) => a.scope === 'dead-leg');
    assert.deepEqual(deadAlerts.map((a) => a.model), ['google/gemma-4-26b-a4b-it:free']);
    assert.match(deadAlerts[0].summary, /0 of 21 calls succeeded/);
    assert.match(deadAlerts[0].summary, /\[429:21\]/);
    assert.match(sent.at(-1), /gemma-4-26b-a4b-it:free/);
    assert.match(sent.at(-1), /0 of 21 calls succeeded in 168h/);

    // The dead-leg query covers the default 7-day window.
    const deadQuery = queries.find((q) => !/by provider, model, stage/.test(q.apl));
    assert.ok(deadQuery, 'monitor ran a dead-leg query');
    assert.equal(deadQuery.startTime, new Date(now - 168 * 3_600_000).toISOString());

    // One success in the window clears it.
    const alive = await runLlmErrorMonitor({
      token: 'axiom-test-token', now, log: quietLog, summaryPath: '', fetchImpl: fetchFor(1),
    });
    assert.equal(alive.ok, true);
    assert.equal(alive.reason, 'ok');
  });

  it('leaves calls a leg made before its removal out of the dead-leg query, and only those', async () => {
    // 2026-12-20: gemma was removed at 05:28Z (#12729), but its 23 failures from
    // the days before stayed in the 168h window and kept every run red.
    const queries = [];
    await runLlmErrorMonitor({
      token: 'axiom-test-token', now: Date.UTC(2026, 11, 20, 12, 31, 0), summaryPath: '',
      log: { log: () => {}, error: () => {}, warn: () => {} },
      fetchImpl: async (_url, init) => {
        queries.push(JSON.parse(init.body).apl);
        return new Response(JSON.stringify({ buckets: { totals: healthyStage } }), { status: 200 });
      },
    });
    const deadLegApl = queries.find((apl) => !/by provider, model, stage/.test(apl));
    const stageApl = queries.find((apl) => /by provider, model, stage/.test(apl));
    // Axiom rejects _time inside not(), so the comparison has its own step.
    assert.ok(deadLegApl.includes([
      "| extend before_removal = _time < datetime('2026-12-20T05:28:17Z')",
      "| where not(provider == 'openrouter-free' and model == 'google/gemma-4-26b-a4b-it:free' and before_removal)",
      '| summarize ',
    ].join('\n')), deadLegApl);
    // The 4h rate rule still counts every call.
    assert.doesNotMatch(stageApl, /gemma/);
  });

  it('does not repeat a dead-leg alert for a model the rate rule already flagged', async () => {
    const report = await runLlmErrorMonitor({
      token: 'axiom-test-token',
      now: Date.UTC(2026, 11, 19, 8, 0, 0),
      log: { log: () => {}, error: () => {}, warn: () => {} },
      summaryPath: '',
      fetchImpl: async (_url, init) => {
        const { apl } = JSON.parse(init.body);
        const group = /by provider, model, stage/.test(apl)
          ? { provider: 'openrouter', model: 'gone/model', stage: 'critical_signals' }
          : { provider: 'openrouter', model: 'gone/model' };
        return new Response(JSON.stringify({
          buckets: { totals: [{ group, aggregations: [{ op: 'total', value: 10 }, { op: 'errors', value: 10 }, { op: 'http404', value: 10 }] }] },
        }), { status: 200 });
      },
    });
    assert.deepEqual(report.report.alerts.map((a) => a.scope), ['stage', 'provider']);
  });

  const deadLegFixture = ({ stageTotals, deadLeg }) => {
    const sent = [];
    const errors = [];
    const fetchImpl = async (url, init) => {
      if (String(url).includes('api.telegram.org')) {
        sent.push(JSON.parse(init.body).text);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      const { apl } = JSON.parse(init.body);
      if (/by provider, model, stage/.test(apl)) {
        return new Response(JSON.stringify({ buckets: { totals: stageTotals } }), { status: 200 });
      }
      if (deadLeg === 'fail') return new Response('upstream timeout', { status: 504 });
      return new Response(JSON.stringify({ buckets: { totals: deadLeg } }), { status: 200 });
    };
    const log = { log: () => {}, error: (m) => errors.push(m), warn: () => {} };
    return { sent, errors, fetchImpl, log };
  };
  const gemmaDead = [{
    group: { provider: 'openrouter-free', model: 'google/gemma-4-26b-a4b-it:free' },
    aggregations: [{ op: 'total', value: 6 }, { op: 'errors', value: 6 }, { op: 'http429', value: 6 }],
  }];
  const failingStage = [{
    group: { provider: 'openrouter', model: 'gone/model', stage: 'critical_signals' },
    aggregations: [{ op: 'total', value: 10 }, { op: 'errors', value: 10 }, { op: 'http404', value: 10 }],
  }];
  const healthyStage = [{
    group: { provider: 'openrouter', model: 'ok/model', stage: 'critical_signals' },
    aggregations: [{ op: 'total', value: 10 }, { op: 'errors', value: 0 }],
  }];
  const runWith = (fx) => runLlmErrorMonitor({
    token: 'axiom-test-token', now: Date.UTC(2026, 11, 19, 8, 0, 0), summaryPath: '',
    botToken: '123:abc', chatId: '42', log: fx.log, fetchImpl: fx.fetchImpl,
  });

  it('still names a dead leg when the short window has no telemetry', async () => {
    const fx = deadLegFixture({ stageTotals: [], deadLeg: gemmaDead });
    const result = await runWith(fx);
    assert.equal(result.reason, 'no-telemetry');
    assert.match(fx.sent.at(-1), /zero llm_call telemetry/);
    assert.match(fx.sent.at(-1), /gemma-4-26b-a4b-it:free: 0 of 6 calls succeeded in 168h/);
    assert.ok(fx.errors.some((m) => /0 of 6 calls succeeded/.test(m)), 'dead leg logged as a workflow error');
  });

  it('keeps short-window rate alerts when the dead-leg query fails', async () => {
    const fx = deadLegFixture({ stageTotals: failingStage, deadLeg: 'fail' });
    const result = await runWith(fx);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'threshold-exceeded');
    assert.match(fx.sent.at(-1), /gone\/model \| critical_signals: 10\/10/);
    assert.match(fx.sent.at(-1), /Dead-leg check failed: Axiom APL query failed: HTTP 504/);
  });

  it('still names dead legs when the short-window query fails', async () => {
    const fx = deadLegFixture({ stageTotals: [], deadLeg: gemmaDead });
    const failPrimary = async (url, init) => {
      if (!String(url).includes('api.telegram.org') && /by provider, model, stage/.test(JSON.parse(init.body).apl)) {
        return new Response('upstream timeout', { status: 504 });
      }
      return fx.fetchImpl(url, init);
    };
    await assert.rejects(runWith({ ...fx, fetchImpl: failPrimary }), /HTTP 504/);
    assert.match(fx.sent.at(-1), /LLM Monitor Failed: Axiom APL query failed: HTTP 504/);
    assert.match(fx.sent.at(-1), /gemma-4-26b-a4b-it:free: 0 of 6 calls succeeded in 168h/);
    assert.ok(fx.errors.some((m) => /0 of 6 calls succeeded/.test(m)), 'dead leg logged as a workflow error');
  });

  it('keeps dead legs in Telegram when many rate alerts fill the list', async () => {
    const manyStages = Array.from({ length: 9 }, (_, i) => ({
      group: { provider: `p${i}`, model: `m${i}`, stage: 'critical_signals' },
      aggregations: [{ op: 'total', value: 10 }, { op: 'errors', value: 10 }],
    }));
    const fx = deadLegFixture({ stageTotals: manyStages, deadLeg: gemmaDead });
    const result = await runWith(fx);
    assert.equal(result.reason, 'threshold-exceeded');
    assert.match(fx.sent.at(-1), /gemma-4-26b-a4b-it:free: 0 of 6 calls succeeded in 168h/);
  });

  it('keeps a rate-flagged dead leg in Telegram when many rate alerts fill the list', async () => {
    const manyStages = Array.from({ length: 8 }, (_, i) => ({
      group: { provider: `p${i}`, model: `m${i}`, stage: 'critical_signals' },
      aggregations: [{ op: 'total', value: 10 }, { op: 'errors', value: 10 }],
    }));
    manyStages.push({
      group: { provider: 'openrouter-free', model: 'google/gemma-4-26b-a4b-it:free', stage: 'brief' },
      aggregations: [{ op: 'total', value: 5 }, { op: 'errors', value: 5 }, { op: 'http429', value: 5 }],
    });
    const fx = deadLegFixture({ stageTotals: manyStages, deadLeg: gemmaDead });
    const result = await runWith(fx);
    assert.equal(result.report.alerts.filter((a) => a.scope === 'dead-leg').length, 0, 'rate alert stands in for the dead leg');
    assert.match(fx.sent.at(-1), /gemma-4-26b-a4b-it:free \| brief: 5\/5/);
  });

  it('marks a rate alert that stands in for a dead leg in the step summary', async () => {
    const fx = deadLegFixture({
      stageTotals: [{
        group: { provider: 'openrouter-free', model: 'google/gemma-4-26b-a4b-it:free', stage: 'brief' },
        aggregations: [{ op: 'total', value: 5 }, { op: 'errors', value: 5 }, { op: 'http429', value: 5 }],
      }],
      deadLeg: gemmaDead,
    });
    const dir = mkdtempSync(join(tmpdir(), 'llm-dead-leg-'));
    let summaryMd;
    try {
      const summaryPath = join(dir, 'summary.md');
      await runLlmErrorMonitor({
        token: 'axiom-test-token', now: Date.UTC(2026, 11, 19, 8, 0, 0), summaryPath,
        log: fx.log, fetchImpl: fx.fetchImpl,
      });
      summaryMd = readFileSync(summaryPath, 'utf8');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    assert.match(summaryMd, /\| stage \(0 ok in 168h\) \| `openrouter-free` \| `google\/gemma-4-26b-a4b-it:free` \| `brief` \|/);
    assert.match(summaryMd, /Dead-leg window \(168h\): `2026-12-12T08:00:00\.000Z`/);
  });

  it('fails the run when only the dead-leg query fails', async () => {
    const fx = deadLegFixture({ stageTotals: healthyStage, deadLeg: 'fail' });
    const result = await runWith(fx);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'dead-leg-query-error');
    assert.match(fx.sent.at(-1), /Dead-leg check failed: Axiom APL query failed: HTTP 504/);
    assert.ok(fx.errors.some((m) => /dead-leg query failed/.test(m)));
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

describe('Telegram notifications', () => {
  it('keeps the dead-leg section and run link when long rate alerts fill the message', () => {
    const big = { http404: 100000, http402: 100000, http429: 100000, http5xx: 100000, timeout: 100000, length: 100000, truncated: 100000 };
    const rate = Array.from({ length: 8 }, (_, i) => ({
      scope: 'stage', provider: `${'p'.repeat(38)}${i}`, model: `${'m'.repeat(58)}${i}`, stage: `${'s'.repeat(58)}${i}`,
      total: 100000, errors: 100000, errorRate: 1, ...big,
    }));
    const dead = Array.from({ length: 8 }, (_, i) => ({
      scope: 'dead-leg', provider: `${'d'.repeat(38)}${i}`, model: `${'x'.repeat(57)}${i}z`, total: 100000, errors: 100000, errorRate: 1, ...big,
    }));
    const report = {
      options: { ...DEFAULT_LLM_ERROR_MONITOR_OPTIONS, deadLegWindowHours: 720 },
      overallErrorRate: 1, totalErrors: 1, totalCalls: 1, rows: [],
      window: { from: '2026-12-19T04:00:00.000Z', to: '2026-12-19T08:00:00.000Z' },
      alerts: [...rate, ...dead],
    };
    const runUrl = 'https://github.com/koala73/worldmonitor/actions/runs/123456789';
    const text = formatTelegramAlertText({ kind: 'threshold-exceeded', report, runUrl });
    assert.ok(text.length <= 3800, `length ${text.length}`);
    assert.match(text, /x{57}7z: 0 of 100000 calls succeeded/);
    assert.match(text, /Run: https:\/\/github\.com\/koala73\/worldmonitor\/actions\/runs\/123456789$/);
    assert.match(text, /more failing scope\(s\)/);
  });

  it('formats sanitized, length-bounded alerts with optional GitHub Actions run links', () => {
    const runUrl = buildGitHubRunUrl({
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'koala73/worldmonitor',
      GITHUB_RUN_ID: '123456789',
    });
    assert.equal(runUrl, 'https://github.com/koala73/worldmonitor/actions/runs/123456789');
    assert.equal(buildGitHubRunUrl({ GITHUB_SERVER_URL: 'not-a-url', GITHUB_REPOSITORY: 'a/b', GITHUB_RUN_ID: '1' }), null);

    const report = evaluateLlmErrors({
      rows: makeRows([['openrouter', 'google/gemini-2.5-flash\n\rinjected', 'critical_signals\tbad', 10, 10, 10]]),
      window: { from: '2026-12-08T08:00:00.000Z', to: '2026-12-08T12:00:00.000Z' },
    });
    const text = formatTelegramAlertText({ kind: 'threshold-exceeded', report, runUrl });
    assert.match(text, /WorldMonitor LLM Error Alert \(4h, >=10\.0%\)/);
    assert.match(text, /google\/gemini-2\.5-flash injected/);
    assert.match(text, /critical_signals bad: 10\/10 \(100\.0%\) \[404:10\]/);
    assert.match(text, /Run: https:\/\/github\.com\/koala73\/worldmonitor\/actions\/runs\/123456789/);
    assert.ok(text.length <= 3800);
  });

  it('sends Telegram alerts on failure, retries 429 once, redacts bot tokens, and supports manual test runs', async () => {
    const requests = [];
    const warns = [];
    const mockLog = { log: () => {}, error: () => {}, warn: (m) => warns.push(m) };

    let tgCalls = 0;
    const result = await runLlmErrorMonitor({
      token: 'axiom-test-token',
      botToken: '123456:TEST_BOT_TOKEN',
      chatId: '-100999888',
      now: Date.UTC(2026, 11, 8, 12, 0, 0),
      env: {
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'koala73/worldmonitor',
        GITHUB_RUN_ID: '98765',
      },
      log: mockLog,
      sleep: async () => {},
      fetchImpl: async (url, init) => {
        requests.push({ url, body: JSON.parse(init.body) });
        if (url === 'https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=legacy') {
          return new Response(JSON.stringify({
            buckets: {
              totals: [
                {
                  group: { provider: 'openrouter', model: 'google/gemini-2.5-flash', stage: 'critical_signals' },
                  aggregations: [
                    { op: 'total', value: 5 },
                    { op: 'errors', value: 5 },
                    { op: 'http404', value: 5 },
                    { op: 'http402', value: 0 },
                    { op: 'http429', value: 0 },
                  ],
                },
              ],
            },
          }), { status: 200 });
        }
        tgCalls += 1;
        if (tgCalls === 1) {
          return new Response(JSON.stringify({ parameters: { retry_after: 1 } }), { status: 429 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'threshold-exceeded');
    assert.equal(result.telegram.sent, true);
    assert.equal(tgCalls, 2);
    const firstTelegram = requests.find((r) => r.url.startsWith('https://api.telegram.org/'));
    assert.equal(firstTelegram.url, 'https://api.telegram.org/bot123456:TEST_BOT_TOKEN/sendMessage');
    assert.equal(firstTelegram.body.chat_id, '-100999888');
    assert.match(firstTelegram.body.text, /critical_signals: 5\/5 \(100\.0%\)/);

    const healthyQuiet = await runLlmErrorMonitor({
      token: 'axiom-test-token',
      botToken: '123456:TEST_BOT_TOKEN',
      chatId: '-100999888',
      log: mockLog,
      fetchImpl: async (url) => {
        assert.equal(
          url,
          'https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=legacy',
          'healthy non-test runs must query Axiom edge endpoint and not call Telegram',
        );
        return new Response(JSON.stringify({
          buckets: {
            totals: [
              {
                group: { provider: 'openrouter', model: 'google/gemini-3.5-flash-lite', stage: 'brief-digest-cron' },
                aggregations: [
                  { op: 'total', value: 100 },
                  { op: 'errors', value: 0 },
                  { op: 'http404', value: 0 },
                  { op: 'http402', value: 0 },
                  { op: 'http429', value: 0 },
                ],
              },
            ],
          },
        }), { status: 200 });
      },
    });
    assert.equal(healthyQuiet.ok, true);
    assert.equal(healthyQuiet.telegram.reason, 'healthy-quiet');

    const testModeMissing = await runLlmErrorMonitor({
      token: 'axiom-test-token',
      sendTestTelegram: true,
      log: mockLog,
      fetchImpl: async () => new Response(JSON.stringify({
        buckets: {
          totals: [
            {
              group: { provider: 'openrouter', model: 'google/gemini-3.5-flash-lite', stage: 'brief-digest-cron' },
              aggregations: [
                { op: 'total', value: 50 },
                { op: 'errors', value: 0 },
                { op: 'http404', value: 0 },
                { op: 'http402', value: 0 },
                { op: 'http429', value: 0 },
              ],
            },
          ],
        },
      }), { status: 200 }),
    });
    assert.equal(testModeMissing.ok, false);
    assert.equal(testModeMissing.reason, 'telegram-test-not-configured');

    const redactedFail = await sendTelegramAlert({
      botToken: '999:SECRET_TOKEN',
      chatId: '12345',
      text: 'alert',
      log: mockLog,
      fetchImpl: async (url) => {
        throw new Error(`request to ${url} failed`);
      },
    });
    assert.equal(redactedFail.sent, false);
    assert.equal(redactedFail.reason, 'network-error');
    assert.ok(!warns.some((w) => w.includes('999:SECRET_TOKEN')), 'bot token must never appear in logs');
  });
});
