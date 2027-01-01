import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MAX_CAPTURE_GAP_MS,
  MAX_GOOGLE_GAP_MS,
  SUMMARY_TTL_SECONDS,
  auditSummary,
  failureStatusKey,
  summaryKey,
  validateSummaryForDay,
} from '../scripts/lib/alert-preclassifier-summary.mts';
import { parseArgs, persistPreclassifierSummary } from '../scripts/store-alert-preclassifier-summary.mjs';

const sampleAudit = {
  referenceStories: { alertable: 362, all: 674 },
  counts: {
    alertable: { lost: 186, lostCritical: 1, lostHigh: 2 },
    notAlertable: { lost: 306 },
  },
  gates: { feed_cap: 163, category_cap_no_pool: 17, parse_gate: 6 },
  notAlertGates: { not_alert_language: 306 },
  lostCritical: [
    {
      title: 'Critical story title',
      gate: 'feed_cap',
      feeds: ['Reuters World'],
      rank: 7,
      firstSeenAt: Date.parse('2026-11-30T10:00:00Z'),
    },
  ],
  fuzzyCritical: [{ title: 'Fuzzy match' }],
  retrospectives: ['Flashback: example'],
  pendingRetrospectives: 1,
  coverage: {
    runs: 72,
    largestGapMs: 25 * 60_000,
    partial: false,
    googleRuns: 24,
    googleLargestGapMs: 65 * 60_000,
    feedFailures: [],
  },
  capNeed: [{ feed: 'Reuters World', cap: 7, stories: 1, unranked: 0 }],
};

test('auditSummary builds v1 ReadoutSummary and exports pinned gap thresholds', () => {
  assert.equal(MAX_CAPTURE_GAP_MS, 60 * 60_000);
  assert.equal(MAX_GOOGLE_GAP_MS, 90 * 60_000);
  const summary = auditSummary(
    '2026-11-30',
    sampleAudit,
    { llm: true, ready: true, verdicts: 100, wanted: 100, fallbacks: 0 },
    true,
    1_796_120_000_000,
  );
  assert.equal(summary.v, 1);
  assert.equal(summary.day, '2026-11-30');
  assert.equal(summary.settled, false);
  assert.deepEqual(summary.capNeed, []);
  assert.equal(summary.lost.critical, 1);
  assert.equal(summary.fuzzyCritical, 1);
  assert.equal(summary.excludedRetrospectives, 1);
  assert.equal(summary.pendingRetrospectives, 1);
  assert.equal(validateSummaryForDay({ ...summary, galleryChecksV1: { bad: true } }, summary.day), null);
  assert.equal(validateSummaryForDay({ ...summary, pendingRetrospectives: -1 }, summary.day), null);
  assert.equal(validateSummaryForDay({ ...summary, excludedRetrospectives: -1 }, summary.day), null);
  assert.deepEqual(validateSummaryForDay(summary, '2026-11-30'), summary);
  assert.equal(validateSummaryForDay(summary, '2026-12-01'), null);
});

test('parseArgs rejects missing or flag-shaped values and bad dates', () => {
  assert.deepEqual(parseArgs(['--date', '2026-11-30', '--summary', 'summary.json']), {
    day: '2026-11-30',
    summaryPath: 'summary.json',
    runUrl: null,
  });
  assert.throws(() => parseArgs(['--date', '--summary']), /--date needs a value/);
  assert.throws(() => parseArgs(['--date', '2026-11-30', '--summary']), /--summary needs a value/);
  assert.throws(() => parseArgs(['--date', '2026-02-30']), /real YYYY-MM-DD/);
});

test('persistPreclassifierSummary writes summary key and clears failure sentinel on valid file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-preclassifier-summary-'));
  try {
    const file = join(dir, 'summary.json');
    const summary = auditSummary(
      '2026-11-30',
      { ...sampleAudit, pendingRetrospectives: 0 },
      { llm: true, ready: true, verdicts: 10, wanted: 10, fallbacks: 0 },
      true,
      1_796_120_000_000,
    );
    writeFileSync(file, JSON.stringify(summary));

    let sentCommands = null;
    const result = await persistPreclassifierSummary({
      day: '2026-11-30',
      summaryPath: file,
      runUrl: 'https://github.com/koala73/worldmonitor/actions/runs/123',
      redisUrl: 'https://redis.example.test',
      redisToken: 'tok',
      fetchImpl: async (_url, init) => {
        sentCommands = JSON.parse(String(init.body));
        return new Response(JSON.stringify([{ result: 'OK' }, { result: 'OK' }, { result: 1 }]), { status: 200 });
      },
    });

    assert.equal(result.stored, 'summary');
    assert.equal(result.key, summaryKey('2026-11-30'));
    assert.equal(sentCommands.length, 3);
    assert.deepEqual(sentCommands[0].slice(0, 2), ['SET', summaryKey('2026-11-30')]);
    assert.deepEqual(sentCommands[0].slice(3), ['EX', String(SUMMARY_TTL_SECONDS)]);
    assert.deepEqual(sentCommands[1].slice(0, 2), ['SET', 'shadow:alert-preclassifier-audit:v1:2026-11-30']);
    assert.deepEqual(sentCommands[2], ['DEL', failureStatusKey('2026-11-30')]);
    const legacy = { ...summary };
    delete legacy.pendingRetrospectives;
    delete legacy.excludedRetrospectives;
    delete legacy.galleryChecksV1;
    writeFileSync(file, JSON.stringify(legacy));
    const invalid = await persistPreclassifierSummary({
      day: summary.day, summaryPath: file, redisUrl: 'https://redis.example.test', redisToken: 'tok',
      fetchImpl: async (_url, init) => {
        const commands = JSON.parse(String(init.body));
        assert.deepEqual(commands.map((cmd) => cmd[1]), [failureStatusKey(summary.day)]);
        return new Response(JSON.stringify([{ result: 'OK' }]));
      },
    });
    assert.equal(invalid.stored, 'failure_sentinel');
    writeFileSync(file, JSON.stringify({ ...summary, pendingRetrospectives: 1, settled: false }));
    await persistPreclassifierSummary({
      day: summary.day, summaryPath: file, redisUrl: 'https://redis.example.test', redisToken: 'tok',
      fetchImpl: async (_url, init) => {
        const commands = JSON.parse(String(init.body));
        assert.deepEqual(commands[0].slice(0, 2), ['SET', 'shadow:alert-preclassifier-audit:v2:2026-11-30']);
        assert.deepEqual(commands[1], ['DEL', 'shadow:alert-preclassifier-audit:v1:2026-11-30']);
        return new Response(JSON.stringify(commands.map(() => ({ result: 1 }))));
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('persistPreclassifierSummary writes failure sentinel without overwriting summary key when missing or mismatched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-preclassifier-missing-'));
  try {
    const sent = [];
    const fetchStub = async (_url, init) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify([{ result: 'OK' }]), { status: 200 });
    };

    const resMissing = await persistPreclassifierSummary({
      day: '2026-11-30',
      summaryPath: join(dir, 'does-not-exist.json'),
      runUrl: 'https://github.com/koala73/worldmonitor/actions/runs/999',
      redisUrl: 'https://redis.example.test',
      redisToken: 'tok',
      fetchImpl: fetchStub,
      now: 1_796_120_111_000,
    });
    assert.equal(resMissing.stored, 'failure_sentinel');
    assert.equal(sent[0].length, 1);
    assert.equal(sent[0][0][0], 'SET');
    assert.equal(sent[0][0][1], failureStatusKey('2026-11-30'));
    const sentinel = JSON.parse(sent[0][0][2]);
    assert.equal(sentinel.status, 'failed');
    assert.equal(sentinel.day, '2026-11-30');
    assert.equal(sentinel.runUrl, 'https://github.com/koala73/worldmonitor/actions/runs/999');

    // Day mismatch must also write failure sentinel and never touch summaryKey
    const badFile = join(dir, 'wrong-day.json');
    const wrongSummary = auditSummary(
      '2026-11-29',
      sampleAudit,
      { llm: true, ready: true, verdicts: 10, wanted: 10, fallbacks: 0 },
      true,
    );
    writeFileSync(badFile, JSON.stringify(wrongSummary));
    const resMismatch = await persistPreclassifierSummary({
      day: '2026-11-30',
      summaryPath: badFile,
      redisUrl: 'https://redis.example.test',
      redisToken: 'tok',
      fetchImpl: fetchStub,
    });
    assert.equal(resMismatch.stored, 'failure_sentinel');
    assert.equal(sent[1][0][1], failureStatusKey('2026-11-30'));

    // Malformed same-day summary (empty nested objects, omitted settled/counters) must write ONLY the failure sentinel
    const malformedFile = join(dir, 'malformed.json');
    writeFileSync(
      malformedFile,
      JSON.stringify({
        v: 1,
        day: '2026-11-30',
        generatedAt: 1_796_120_000_000,
        referenceStories: {},
        lost: {},
        coverage: {},
        classifier: {},
        lostCritical: [],
        capNeed: [],
      }),
    );
    const resMalformed = await persistPreclassifierSummary({
      day: '2026-11-30',
      summaryPath: malformedFile,
      redisUrl: 'https://redis.example.test',
      redisToken: 'tok',
      fetchImpl: fetchStub,
    });
    assert.equal(resMalformed.stored, 'failure_sentinel');
    assert.equal(sent[2].length, 1);
    assert.equal(sent[2][0][0], 'SET');
    assert.equal(sent[2][0][1], failureStatusKey('2026-11-30'));

    // Valid summary with rank: null and cap: null is still accepted
    const nullableSummary = auditSummary(
      '2026-11-30',
      {
        ...sampleAudit,
        lostCritical: [{ ...sampleAudit.lostCritical[0], rank: null }],
        capNeed: [{ feed: 'Reuters World', cap: null, stories: 1, unranked: 1 }],
      },
      { llm: true, ready: true, verdicts: 10, wanted: 10, fallbacks: 0 },
      true,
      1_796_120_000_000,
    );
    assert.deepEqual(validateSummaryForDay(nullableSummary, '2026-11-30'), nullableSummary);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('persistPreclassifierSummary throws when Redis pipeline returns non-2xx', async () => {
  await assert.rejects(
    () =>
      persistPreclassifierSummary({
        day: '2026-11-30',
        summaryPath: null,
        redisUrl: 'https://redis.example.test',
        redisToken: 'tok',
        fetchImpl: async () => new Response('down', { status: 503 }),
      }),
    /HTTP 503/,
  );
});
