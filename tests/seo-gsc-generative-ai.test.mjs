import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';

import {
  GENERATIVE_AI_START_DATE,
  clampToGenerativeAi,
  collectGscHistory,
  collectGscSnapshot,
  completeMonths,
  createFixtureTransport,
  createLiveTransport,
  mergeGscHistory,
  renderGscHistoryMarkdown,
  parseArgs,
  retentionStartDate,
  runCli,
  shouldUpdateHistory,
} from '../scripts/seo-gsc-collect.mjs';

const FIXTURES = 'tests/fixtures/gsc/';
const QUERY_SET = 'docs/research/seo-ai-visibility/query-sets/seo-ai-visibility-v1.json';
const silent = () => {};
const repoPath = (relativePath) => new URL(`../${relativePath}`, import.meta.url).pathname;

const fixtureSnapshot = async () => {
  const { snapshot, markdown } = await runCli(
    ['--fixtures', FIXTURES, '--stdout', '--query-set', QUERY_SET],
    { log: silent },
  );
  return { snapshot, markdown };
};

const jsonResponse = (body) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

describe('generative AI requests', () => {
  it('adds type and scope to the new views and leaves every existing request unchanged', async () => {
    const bodies = [];
    const transport = createLiveTransport({
      accessToken: 'token',
      property: 'property',
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return jsonResponse({ rows: [] });
      },
    });
    const window = { startDate: '2026-11-01', endDate: '2026-11-28' };
    await transport.searchAnalytics({ ...window, dimension: 'site', page: 0 });
    await transport.searchAnalytics({ ...window, dimension: 'aiWebSite', page: 0 });
    await transport.searchAnalytics({ ...window, dimension: 'aiDiscoverDaily', page: 0 });
    // Key order and content are exactly what the collector sent before the
    // generative AI scope existed.
    assert.deepEqual(Object.keys(bodies[0]), ['startDate', 'endDate', 'dimensions', 'rowLimit', 'startRow', 'dataState']);
    assert.equal(bodies[1].type, 'web');
    assert.equal(bodies[1].scope, 'generativeAi');
    assert.deepEqual(bodies[1].dimensions, []);
    assert.equal(bodies[2].type, 'discover');
    assert.deepEqual(bodies[2].dimensions, ['date']);
    assert.equal(bodies[2].dataState, 'final');
  });
});

describe('generative AI in the weekly snapshot', () => {
  it('reports the by-property AI total, its share of web, and the pages AI features showed', async () => {
    const { snapshot } = await fixtureSnapshot();
    const section = snapshot.performance.generativeAi;
    const window28 = section.windows.find((entry) => entry.label === '28d');
    assert.equal(window28.status, 'available');
    assert.equal(window28.web.impressions, 300);
    assert.equal(window28.web.clicks, 12);
    assert.equal(window28.web.basis, 'by-property');
    assert.equal(window28.web.shareOfWebImpressions.value, 0.2);
    assert.equal(window28.web.shareOfWebImpressions.denominator, 1500);
    assert.deepEqual(window28.webPages.topPages.map((page) => page.family), ['homepage', 'crises']);
    assert.equal(window28.webPages.byFamily.crises.impressions, 70);
  });

  it('records an AI view Google answered with no rows as a measured zero', async () => {
    const { snapshot } = await fixtureSnapshot();
    const window28 = snapshot.performance.generativeAi.windows.find((entry) => entry.label === '28d');
    assert.equal(window28.discover.status, 'available');
    assert.equal(window28.discover.impressions, 0);
    assert.equal(window28.discover.basis, 'sum-of-page-rows');
  });

  it('keeps a rejected AI request to its own view', async () => {
    const { snapshot, markdown } = await fixtureSnapshot();
    const window90 = snapshot.performance.generativeAi.windows.find((entry) => entry.label === '90d');
    assert.equal(window90.status, 'partial');
    assert.equal(window90.web.impressions, 900);
    assert.equal(window90.webPages.status, 'unavailable');
    assert.match(window90.webPages.reason, /HTTP 400/);
    // The rest of the snapshot is untouched.
    assert.ok(snapshot.performance.windows.every((entry) => entry.siteTotals.all !== null));
    assert.match(markdown, /## Google AI features \(AI Overviews and AI Mode\)/);
  });

  it('ships the snapshot when every AI request throws', async () => {
    const fixtures = createFixtureTransport(FIXTURES);
    const transport = {
      ...fixtures,
      async searchAnalytics(request) {
        if (request.dimension.startsWith('ai')) throw new Error('[seo-gsc] Search Console request failed with HTTP 400');
        return fixtures.searchAnalytics(request);
      },
    };
    const snapshot = await collectGscSnapshot({
      transport,
      documents: fixtures.sitemaps(),
      observedAt: '2026-09-24T00:00:00Z',
      windows: [{ label: '28d', startDate: '2026-08-27', endDate: '2026-09-23' }],
      revision: 'test',
    });
    const [window] = snapshot.performance.generativeAi.windows;
    assert.equal(window.status, 'unavailable');
    assert.equal(window.web.impressions, null);
    assert.equal(window.web.shareOfWebImpressions.value, null);
    assert.equal(window.web.shareOfWebImpressions.reason, 'the generative AI total was not measured');
    assert.equal(snapshot.performance.windows[0].siteTotals.all.impressions, 1500);
  });

  it('sorts the AI daily series by date', async () => {
    const { snapshot } = await fixtureSnapshot();
    const { daily } = snapshot.performance.generativeAi;
    assert.deepEqual(daily.rows.map((row) => row.date), ['2026-09-10', '2026-09-17', '2026-09-23']);
    assert.equal('position' in daily.rows[0], false);
  });
});

describe('generative AI start date', () => {
  it('clamps a window that starts before the data does and withholds its share of web', () => {
    const clamped = clampToGenerativeAi({ label: '90d', startDate: '2026-04-01', endDate: '2026-06-28' });
    assert.equal(clamped.startDate, GENERATIVE_AI_START_DATE);
    assert.equal(clamped.requestedStartDate, '2026-04-01');
    assert.equal(clamped.clamped, true);
    assert.equal(clampToGenerativeAi({ label: '28d', startDate: '2026-04-01', endDate: '2026-04-28' }).measurable, false);
  });
});

describe('Search Console history', () => {
  const series = (rows, startDate = '2025-08-10', endDate = '2026-12-09') => ({ status: 'available', reason: null, startDate, endDate, rows });
  const collected = (overrides = {}) => ({
    endDate: '2026-12-09',
    series: {
      web: series([{ date: '2026-12-01', clicks: 5, impressions: 100, position: 8 }]),
      webNonBrand: series([]),
      webGenerativeAi: series([{ date: '2026-12-01', clicks: 1, impressions: 20 }], '2026-05-18'),
      discoverGenerativeAi: series([], '2026-05-18'),
      ...overrides,
    },
    months: [],
  });

  it('asks for the retained 16 months, and for AI only from its start date', () => {
    assert.equal(retentionStartDate('2026-12-09'), '2025-08-10');
    const months = completeMonths('2026-12-09');
    assert.equal(months[0].month, '2026-05');
    assert.equal(months[0].startDate, GENERATIVE_AI_START_DATE);
    assert.equal(months.at(-1).month, '2026-11');
    // November is not complete-and-settled until five days into December.
    assert.equal(completeMonths('2026-12-03').at(-1).month, '2026-10');
  });

  it('keeps stored days older than the refreshed range and replaces the ones inside it', () => {
    const existing = mergeGscHistory(null, collected({
      web: series([
        { date: '2025-01-05', clicks: 1, impressions: 9, position: 30 },
        { date: '2026-12-01', clicks: 4, impressions: 90, position: 9 },
      ], '2024-08-10'),
    }), { updatedAt: '2026-12-01T00:00:00Z' });
    const merged = mergeGscHistory(existing, collected(), { updatedAt: '2026-12-10T00:00:00Z' });
    assert.deepEqual(merged.series.web.rows.map((row) => [row.date, row.impressions]), [
      ['2025-01-05', 9],
      ['2026-12-01', 100],
    ]);
    assert.equal(merged.series.web.firstDate, '2025-01-05');
  });

  it('never deletes a stored day, even inside the refreshed range or on an empty answer', () => {
    const existing = mergeGscHistory(null, collected({
      web: series([
        { date: '2025-08-10', clicks: 1, impressions: 9, position: 30 },
        { date: '2026-12-01', clicks: 4, impressions: 90, position: 9 },
      ]),
    }), { updatedAt: '2026-12-01T00:00:00Z' });
    // Google stopped returning 2025-08-10 (its retention edge moved) and the
    // AI series came back empty.
    const merged = mergeGscHistory(existing, collected({
      webGenerativeAi: series([], '2026-05-18'),
    }), { updatedAt: '2026-12-10T00:00:00Z' });
    assert.deepEqual(merged.series.web.rows.map((row) => row.date), ['2025-08-10', '2026-12-01']);
    assert.deepEqual(merged.series.webGenerativeAi.rows, existing.series.webGenerativeAi.rows);
  });

  it('updates the committed history only from a live run or a directory it was given', () => {
    assert.equal(shouldUpdateHistory(parseArgs(['--fixtures', 'tests/fixtures/gsc/'])), false);
    assert.equal(shouldUpdateHistory(parseArgs(['--fixtures', 'tests/fixtures/gsc/', '--out-dir', '/tmp/x'])), true);
    assert.equal(shouldUpdateHistory(parseArgs(['--live'])), true);
  });

  it('collects a registered experiment window with --window-end, to stdout only (#12400)', async () => {
    // An experiment readout names exact dates. The weekly run derives its
    // window from the run time, so a missed or early run cannot supply them.
    const { snapshot } = await runCli(
      ['--fixtures', FIXTURES, '--stdout', '--window-end', '2026-09-20', '--query-set', QUERY_SET],
      { log: silent },
    );
    const byLabel = Object.fromEntries(snapshot.performance.windows.map((w) => [w.label, w]));
    assert.deepEqual([byLabel['28d'].startDate, byLabel['28d'].endDate], ['2026-08-24', '2026-09-20']);
    assert.deepEqual([byLabel['90d'].startDate, byLabel['90d'].endDate], ['2026-06-23', '2026-09-20']);

    // Without --window-end the window still follows the run time.
    const { snapshot: weekly } = await fixtureSnapshot();
    assert.equal(weekly.performance.windows.find((w) => w.label === '28d').endDate, '2026-09-23');

    // A backdated window must not overwrite a weekly snapshot file or the
    // stored history, so it only prints.
    assert.throws(() => parseArgs(['--fixtures', FIXTURES, '--window-end', '2026-09-20']), /--window-end requires --stdout/);
    assert.throws(() => parseArgs(['--live', '--stdout', '--window-end', '2026-02-30']), /--window-end must be a calendar date/);
    await assert.rejects(
      runCli(['--fixtures', FIXTURES, '--stdout', '--window-end', '2026-09-24', '--query-set', QUERY_SET], { log: silent }),
      /--window-end must be before the run date/,
    );
  });

  it('keeps stored rows when a series fails and says why it was not refreshed', () => {
    const existing = mergeGscHistory(null, collected(), { updatedAt: '2026-12-01T00:00:00Z' });
    const failed = { status: 'unavailable', reason: 'the aiWebDaily request failed: HTTP 400', startDate: '2026-05-18', endDate: '2026-12-09', rows: [] };
    const merged = mergeGscHistory(existing, collected({ webGenerativeAi: failed }), { updatedAt: '2026-12-10T00:00:00Z' });
    assert.equal(merged.series.webGenerativeAi.rows.length, 1);
    assert.equal(merged.series.webGenerativeAi.lastRefresh.status, 'unavailable');
    assert.match(renderGscHistoryMarkdown(merged), /failed: the aiWebDaily request failed/);
  });

  it('computes the monthly AI share only over days both series cover', () => {
    const existing = mergeGscHistory(null, collected({
      web: series([{ date: '2026-11-10', clicks: 5, impressions: 100, position: 8 }]),
      webGenerativeAi: series([{ date: '2026-11-10', clicks: 1, impressions: 20 }], '2026-05-18', '2026-11-10'),
    }), { updatedAt: '2026-11-11T00:00:00Z' });
    // A week later web refreshes with new November days and the AI request fails.
    const failed = { status: 'unavailable', reason: 'the aiWebDaily request failed: HTTP 500', startDate: '2026-05-18', endDate: '2026-11-17', rows: [] };
    const merged = mergeGscHistory(existing, collected({
      web: series([
        { date: '2026-11-10', clicks: 5, impressions: 100, position: 8 },
        { date: '2026-11-17', clicks: 5, impressions: 300, position: 8 },
      ], '2025-07-18', '2026-11-17'),
      webGenerativeAi: failed,
    }), { updatedAt: '2026-11-18T00:00:00Z' });
    // 20 AI impressions over 100 web impressions on 2026-11-10, not over 400.
    assert.match(renderGscHistoryMarkdown(merged), /\| 2026-11 \| 2 \| 400 \| 10 \| [^|]+\| [^|]+\| 20 \| 1 \| 20\.0% \|/);
  });

  it('fetches a stored month only once', async () => {
    const requested = [];
    const transport = {
      kind: 'test',
      rowLimit: 1000,
      async searchAnalytics({ windowLabel, dimension }) {
        requested.push(`${windowLabel}/${dimension}`);
        return { rows: [] };
      },
    };
    const existing = { generativeAiPagesByMonth: completeMonths('2026-12-09').slice(0, -1).map(({ month }) => ({ month })) };
    await collectGscHistory(transport, { endDate: '2026-12-09', existing });
    assert.deepEqual(requested.filter((entry) => entry.startsWith('history:')), ['history:2026-11/aiWebPage']);
  });

  it('builds the history from fixtures and merges a second run into it', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'wm-gsc-history-'));
    try {
      await runCli(['--fixtures', FIXTURES, '--out-dir', outDir, '--query-set', QUERY_SET], { log: silent });
      const first = JSON.parse(readFileSync(join(outDir, 'history', 'search.json'), 'utf8'));
      assert.deepEqual(first.series.web.rows.map((row) => row.date), ['2025-06-01', '2026-05-20', '2026-09-23']);
      assert.equal(first.series.discoverGenerativeAi.lastRefresh.status, 'available');
      assert.deepEqual(first.generativeAiPagesByMonth.map((entry) => entry.month), ['2026-08']);
      assert.deepEqual(first.pendingMonths.map((entry) => entry.month), ['2026-05', '2026-06', '2026-07']);
      const markdown = readFileSync(join(outDir, 'history', 'search.md'), 'utf8');
      assert.match(markdown, /\| 2026-05 \| 1 \| 40 \| 2 \| 15 \| 1 \| 8 \| 1 \| 20\.0% \| 0 \|/);
      assert.match(markdown, /\| 2025-06 \| 1 \| 10 \| 1 \| 0 \| 0 \| n\/a \| n\/a \| n\/a \| n\/a \|/);

      await runCli(['--fixtures', FIXTURES, '--out-dir', outDir, '--query-set', QUERY_SET], { log: silent });
      const second = JSON.parse(readFileSync(join(outDir, 'history', 'search.json'), 'utf8'));
      assert.deepEqual(second, first);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  const fixturesWith = (edit) => {
    const fixtures = mkdtempSync(join(tmpdir(), 'wm-gsc-fixtures-'));
    cpSync(repoPath(FIXTURES), fixtures, { recursive: true });
    const manifestPath = join(fixtures, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    edit(manifest);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    return fixtures;
  };

  it('writes history on a first run when only a monthly page collection answers', async () => {
    const fixtures = fixturesWith((manifest) => { delete manifest.searchAnalytics.history; });
    const outDir = mkdtempSync(join(tmpdir(), 'wm-gsc-out-'));
    try {
      await runCli(['--fixtures', fixtures, '--out-dir', outDir, '--query-set', QUERY_SET], { log: silent });
      const history = JSON.parse(readFileSync(join(outDir, 'history', 'search.json'), 'utf8'));
      assert.deepEqual(history.generativeAiPagesByMonth.map((entry) => entry.month), ['2026-08']);
      assert.equal(history.series.web.rows.length, 0);
      assert.match(readFileSync(join(outDir, 'history', 'search.md'), 'utf8'), /\| web \| n\/a \| n\/a \| 0 \| failed:/);
    } finally {
      rmSync(fixtures, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('leaves the stored history intact when a write fails', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'wm-gsc-out-'));
    try {
      const directory = join(outDir, 'history');
      mkdirSync(directory, { recursive: true });
      const stored = `${JSON.stringify({ schemaVersion: 1, series: {}, generativeAiPagesByMonth: [] })}\n`;
      writeFileSync(join(directory, 'search.json'), stored);
      // A directory where the new contents would be written makes the write fail.
      mkdirSync(join(directory, 'search.json.tmp'));
      const logs = [];
      await runCli(['--fixtures', FIXTURES, '--out-dir', outDir, '--query-set', QUERY_SET], { log: (line) => logs.push(line) });
      assert.equal(readFileSync(join(directory, 'search.json'), 'utf8'), stored);
      assert.ok(logs.some((line) => /history not updated/.test(line)));
      assert.deepEqual(readdirSync(directory), ['search.json'], 'no temporary file is left to be committed');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('computes the monthly AI share only from the first day both series cover', () => {
    // AI answered first from 2026-09-03 while web failed; web later answered only from 2026-09-11.
    const first = mergeGscHistory(null, collected({
      web: { status: 'unavailable', reason: 'HTTP 500', startDate: '2026-09-03', endDate: '2026-12-09', rows: [] },
      webGenerativeAi: series([{ date: '2026-09-05', clicks: 1, impressions: 10 }], '2026-09-03', '2026-12-09'),
    }), { updatedAt: '2026-12-10T00:00:00Z' });
    const merged = mergeGscHistory(first, collected({
      web: series([{ date: '2026-09-20', clicks: 5, impressions: 100, position: 8 }], '2026-09-11', '2026-12-17'),
      webGenerativeAi: series([{ date: '2026-09-20', clicks: 2, impressions: 20 }], '2026-09-11', '2026-12-17'),
    }), { updatedAt: '2026-12-18T00:00:00Z' });
    assert.equal(merged.series.webGenerativeAi.rows.length, 2, 'the older AI row stays in history');
    assert.match(renderGscHistoryMarkdown(merged), /\| 2026-09 \| 1 \| 100 \| 5 \| [^|]+\| [^|]+\| 30 \| 3 \| 20\.0% \|/);
  });

  it('ends the AI share at the last final day each series returned, not the day it asked for', () => {
    // Both asked through 2026-12-09 but final rows reached only 2026-12-07.
    const first = mergeGscHistory(null, collected({
      web: series([{ date: '2026-12-07', clicks: 1, impressions: 100, position: 8 }], '2026-05-18', '2026-12-09'),
      webGenerativeAi: series([{ date: '2026-12-07', clicks: 1, impressions: 20 }], '2026-05-18', '2026-12-09'),
    }), { updatedAt: '2026-12-10T00:00:00Z' });
    const failed = { status: 'unavailable', reason: 'HTTP 500', startDate: '2026-05-18', endDate: '2026-12-11', rows: [] };
    const merged = mergeGscHistory(first, collected({
      web: series([
        { date: '2026-12-07', clicks: 1, impressions: 100, position: 8 },
        { date: '2026-12-08', clicks: 1, impressions: 100, position: 8 },
        { date: '2026-12-09', clicks: 1, impressions: 100, position: 8 },
      ], '2026-05-18', '2026-12-11'),
      webGenerativeAi: failed,
    }), { updatedAt: '2026-12-12T00:00:00Z' });
    assert.equal(merged.series.webGenerativeAi.coverage.endDate, '2026-12-07');
    assert.match(renderGscHistoryMarkdown(merged), /\| 2026-12 \| 3 \| 300 \| 3 \| [^|]+\| [^|]+\| 20 \| 1 \| 20\.0% \|/);
  });

  it('writes no history when nothing answers and none is stored', async () => {
    const fixtures = mkdtempSync(join(tmpdir(), 'wm-gsc-fixtures-'));
    const outDir = mkdtempSync(join(tmpdir(), 'wm-gsc-out-'));
    try {
      cpSync(repoPath(FIXTURES), fixtures, { recursive: true });
      const manifestPath = join(fixtures, 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      for (const label of Object.keys(manifest.searchAnalytics)) {
        if (label.startsWith('history')) delete manifest.searchAnalytics[label];
      }
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const logs = [];
      const { written } = await runCli(['--fixtures', fixtures, '--out-dir', outDir, '--query-set', QUERY_SET], { log: (line) => logs.push(line) });
      assert.equal(written.some((path) => path.includes('history')), false);
      assert.ok(logs.some((line) => /history not written/.test(line)));
    } finally {
      rmSync(fixtures, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('writes history/search.md with a single trailing newline and no consecutive blank lines', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'wm-gsc-history-eof-'));
    try {
      const { written } = await runCli(
        ['--fixtures', FIXTURES, '--out-dir', outDir, '--query-set', QUERY_SET],
        { log: () => {} },
      );
      const historyMdPath = written.find((path) => path.endsWith('history/search.md'));
      assert.ok(historyMdPath, 'expected history/search.md to be written');
      const content = readFileSync(historyMdPath, 'utf8');
      assert.ok(content.endsWith('\n'), 'history/search.md must end with a newline');
      assert.ok(!content.endsWith('\n\n'), 'history/search.md must not have a trailing blank line');
      assert.equal(content.includes('\n\n\n'), false, 'history/search.md must not have consecutive blank lines');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
