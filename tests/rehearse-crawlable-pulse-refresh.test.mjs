import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, matchesGlob, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

import { answerFact } from '../scripts/answer-facts.mjs';
import { MAX_REFERENCE_MONTH_AGE_DAYS } from '../scripts/active-wars.mjs';
import { accuracyStateAudit, classifyAccuracyState } from '../scripts/build-accuracy-page.mjs';
import {
  LIVE_MONITOR_CHOKEPOINT_IDS,
  OPTIONAL_PULSE_READINGS,
  REFRESH_WORKFLOW_PATH,
  REHEARSAL_TRIGGERS,
  driftLivePulseCapture,
  needsRehearsal,
  readCrisisMapViews,
  readRehearsedSteps,
  refreshScripts,
} from '../scripts/rehearse-crawlable-pulse-refresh.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REHEARSAL_WORKFLOW_PATH = '.github/workflows/crawlable-pulse-rehearsal.yml';

function capture() {
  return {
    capturedAt: '2026-10-19',
    capturedAtMs: Date.parse('2026-10-19T04:55:00Z'),
    countries: {
      AE: { partial: false, score: '50', band: 'Normal', trend: 'Unchanged', geoConvergence: 0, advisory: 'Reconsider Travel', methodologyVersion: 'v8', asOf: '2026-10-19T04:53:47.151Z' },
      IR: { partial: false, score: '80', band: 'High', trend: 'Rising', geoConvergence: 14, advisory: 'Do Not Travel', methodologyVersion: 'v8', asOf: '2026-10-19T04:53:47.151Z' },
      NR: { partial: true, score: null, band: null, trend: null, geoConvergence: null, advisory: 'Exercise Normal Precautions', methodologyVersion: '', asOf: null },
    },
    chokepoints: {
      hormuz_strait: { disruptionScore: '70', status: 'Red', officialLatestDate: null, officialLatestTotal: null, officialAvg7d: null, description: 'Hormuz', baselineFrom: '2024-10-19', asOf: '2026-10-19T04:53:51.886Z' },
      suez: { disruptionScore: '35', status: 'Yellow', officialLatestDate: '2026-10-11', officialLatestTotal: 43, officialAvg7d: 44.3, description: 'Suez', baselineFrom: '2024-10-19', asOf: '2026-10-19T04:53:51.886Z' },
    },
    forecastScorecard: { attemptedAt: '2026-10-19', attemptedAtMs: Date.parse('2026-10-19T04:55:00Z'), capturedAt: '2026-10-19' },
  };
}

describe('crawlable pulse refresh rehearsal', () => {
  it('moves every value a weekly refresh routinely moves', () => {
    const original = capture();
    const drifted = driftLivePulseCapture(original, { targetDate: '2026-10-26' });

    assert.equal(drifted.capturedAt, '2026-10-26');
    assert.equal(drifted.capturedAtMs - original.capturedAtMs, 7 * 86_400_000);
    assert.equal(drifted.forecastScorecard.attemptedAt, '2026-10-26');
    assert.equal(drifted.forecastScorecard.capturedAt, '2026-10-26');
    assert.equal(drifted.forecastScorecard.attemptedAtMs - original.forecastScorecard.attemptedAtMs, 7 * 86_400_000);
    assert.equal(drifted.countries.AE.asOf, '2026-10-26T04:53:47.151Z');
    assert.equal(drifted.chokepoints.suez.asOf, '2026-10-26T04:53:51.886Z');
    assert.equal(drifted.chokepoints.suez.baselineFrom, '2024-10-19', 'calendar facts other than the capture date stay put');

    assert.equal(drifted.countries.AE.methodologyVersion, 'v9');
    assert.equal(drifted.countries.NR.methodologyVersion, '', 'an unscored country carries no version to bump');

    assert.deepEqual(
      [drifted.countries.AE.score, drifted.countries.AE.band, drifted.countries.IR.score, drifted.countries.IR.band],
      ['80', 'High', '50', 'Normal'],
      'scored countries trade readings',
    );
    assert.equal(drifted.countries.AE.advisory, 'Reconsider Travel', 'country-specific text stays with its country');
    assert.equal(drifted.countries.NR.score, null, 'partial countries are not given a score');

    assert.equal(drifted.chokepoints.hormuz_strait.disruptionScore, '35');
    assert.equal(drifted.chokepoints.hormuz_strait.status, 'Yellow');
    assert.equal(drifted.chokepoints.hormuz_strait.description, 'Hormuz', 'a chokepoint keeps its identity');
    for (const id of ['hormuz_strait', 'suez']) {
      assert.deepEqual(
        [drifted.chokepoints[id].officialLatestDate, drifted.chokepoints[id].officialLatestTotal],
        ['2026-10-11', 43],
        `${id} publishes a PortWatch day, as a capture with none withheld does`,
      );
    }

    assert.deepEqual(original, capture(), 'the committed capture is not mutated');
  });

  it('empties whichever PortWatch side a capture holds, so neither can be assumed', () => {
    const allWithheld = capture();
    Object.assign(allWithheld.chokepoints.suez, { officialLatestDate: null, officialLatestTotal: null, officialAvg7d: null });
    const published = driftLivePulseCapture(allWithheld, { targetDate: '2026-10-26' });
    for (const reading of Object.values(published.chokepoints)) {
      assert.equal(reading.officialLatestDate, '2026-10-18');
      assert.ok(reading.officialLatestTotal > 0, 'a capture with no published day is rehearsed with every day published');
    }

    const allPublished = capture();
    Object.assign(allPublished.chokepoints.hormuz_strait, { officialLatestDate: '2026-10-11', officialLatestTotal: 4, officialAvg7d: 3.7 });
    const withheld = driftLivePulseCapture(allPublished, { targetDate: '2026-10-26' });
    for (const reading of Object.values(withheld.chokepoints)) {
      assert.equal(reading.officialLatestTotal, null, 'a capture with no withheld day is rehearsed with every day withheld');
      assert.equal(reading.officialLatestDate, null);
    }
  });

  it('empties the minority PortWatch side of a mixed capture, so a pin on it fails', () => {
    const mostlyWithheld = capture();
    mostlyWithheld.chokepoints.bab_el_mandeb = { ...mostlyWithheld.chokepoints.hormuz_strait, description: 'Bab el-Mandeb' };
    const drifted = driftLivePulseCapture(mostlyWithheld, { targetDate: '2026-10-26' });
    for (const reading of Object.values(drifted.chokepoints)) {
      assert.equal(reading.officialLatestTotal, null, 'two withheld days to one published rehearse with none published');
    }

    const mostlyPublished = capture();
    mostlyPublished.chokepoints.bab_el_mandeb = { ...mostlyPublished.chokepoints.suez, description: 'Bab el-Mandeb' };
    const published = driftLivePulseCapture(mostlyPublished, { targetDate: '2026-10-26' });
    for (const reading of Object.values(published.chokepoints)) {
      assert.ok(reading.officialLatestTotal > 0, 'two published days to one withheld rehearse with none withheld');
    }
  });

  it('flips the optional Pizza Index reading, so neither its presence nor its absence can be assumed (#11151)', () => {
    const added = driftLivePulseCapture(capture(), { targetDate: '2026-10-26' });
    assert.equal(added.pizzaIndex.updatedAt, '2026-10-26T00:00:00.000Z');
    assert.equal(added.pizzaIndex.label, 'Normal Activity', 'the label matches its level, as publishedPizzaIndex requires');
    assert.equal(added.pizzaIndex.retained, false);
    assert.ok(added.pizzaIndex.venues.every((venue) => venue.name && venue.status));

    const dropped = driftLivePulseCapture(added, { targetDate: '2026-10-26' });
    assert.equal(Object.hasOwn(dropped, 'pizzaIndex'), false, 'a capture with a reading is rehearsed without one');
  });

  it('flips the military air reading between a stated and a failed capture (#11509)', () => {
    const added = driftLivePulseCapture(capture(), { targetDate: '2026-10-26' });
    assert.equal(added.militaryAir.coverage, 'global');
    assert.ok(Number.isInteger(added.militaryAir.total) && added.militaryAir.total > 0);
    assert.ok(Date.parse(added.militaryAir.capturedAt) > added.capturedAtMs, 'read after the freeze started, as the freeze reads it');
    assert.equal(added.militaryAir.capturedAt.slice(0, 10), '2026-10-26');
    assert.equal(answerFact('military-air', { livePulse: added }).asOf, '2026-10-26', 'the rehearsed reading is one the page states');

    const failed = driftLivePulseCapture(added, { targetDate: '2026-10-26' });
    assert.equal(failed.militaryAir.total, null);
    assert.equal(failed.militaryAir.failureCode, 'not-global');
    assert.equal(answerFact('military-air', { livePulse: failed }), null, 'a capture with a reading is rehearsed without one');
    assert.equal(driftLivePulseCapture(failed, { targetDate: '2026-10-26' }).militaryAir.coverage, 'global');
  });

  it('flips the crisis war maps between drawn and dropped (#11513, #11545)', () => {
    const views = readCrisisMapViews(repoRoot);
    assert.ok(Object.keys(views).length > 0, 'the editorial declares pilot map views');
    const drawn = driftLivePulseCapture({ ...capture(), crisisMaps: {} }, { targetDate: '2026-10-26', crisisMapViews: views });
    assert.deepEqual(Object.keys(drawn.crisisMaps).sort(), Object.keys(views).sort(), 'every pilot gets a reading');
    for (const [slug, reading] of Object.entries(drawn.crisisMaps)) {
      const [west, south, east, north] = views[slug].bbox;
      assert.ok(reading.events.length > 0);
      assert.equal(reading.eventCount, reading.events.length);
      for (const [lat, lon] of reading.events) {
        assert.ok(lon >= west && lon <= east && lat >= south && lat <= north, `${slug} draws its events inside its map`);
      }
      const ageDays = (Date.parse('2026-10-26') - Date.parse(reading.windowEnd)) / 86_400_000;
      assert.ok(ageDays >= 0 && ageDays <= MAX_REFERENCE_MONTH_AGE_DAYS, `${slug} is current enough for the build to draw it`);
    }

    const dropped = driftLivePulseCapture(drawn, { targetDate: '2026-10-26', crisisMapViews: views });
    assert.deepEqual(dropped.crisisMaps, {}, 'a capture with maps is rehearsed with none, as the freeze writes it');
  });

  // A reading that only some weeks hold renders a page branch no PR runs while
  // the committed capture lacks it. The military air figure and the crisis war
  // maps each reached the unattended refresh that way (#11545).
  it('flips every optional reading in both directions, so a new one cannot skip the rehearsal', () => {
    const views = readCrisisMapViews(repoRoot);
    const once = driftLivePulseCapture({ ...capture(), crisisMaps: {} }, { targetDate: '2026-10-26', crisisMapViews: views });
    const twice = driftLivePulseCapture(once, { targetDate: '2026-10-26', crisisMapViews: views });
    for (const [key, states] of Object.entries(OPTIONAL_PULSE_READINGS)) {
      assert.equal(states(once), true, `${key}: a capture without a reading is rehearsed with one`);
      assert.equal(states(twice), false, `${key}: a capture with a reading is rehearsed without one`);
    }
  });

  it('flips chokepoint liveMonitor between present on Hormuz/Bab el-Mandeb and absent everywhere without leaking across straits (#12056)', () => {
    const base = capture();
    base.chokepoints.bab_el_mandeb = { ...base.chokepoints.suez, description: 'Bab el-Mandeb' };

    const added = driftLivePulseCapture(base, { targetDate: '2026-10-26' });
    for (const id of LIVE_MONITOR_CHOKEPOINT_IDS) {
      assert.ok(added.chokepoints[id].liveMonitor, `${id} gains liveMonitor when the capture has none`);
      assert.equal(Number.isInteger(added.chokepoints[id].liveMonitor.in24h), true);
    }
    assert.equal(Object.hasOwn(added.chokepoints.suez, 'liveMonitor'), false, 'unrelated chokepoints never receive liveMonitor');

    const dropped = driftLivePulseCapture(added, { targetDate: '2026-10-26' });
    for (const [id, reading] of Object.entries(dropped.chokepoints)) {
      assert.equal(Object.hasOwn(reading, 'liveMonitor'), false, `${id} drops liveMonitor when the capture carried it`);
    }
  });

  it('flips the forecast cohort between measurable and too small, which holds or lifts the accuracy audit', () => {
    const withForecast = (insufficientSample) => {
      const base = capture();
      base.forecastScorecard.generatedAt = base.forecastScorecard.attemptedAtMs - 3_600_000;
      base.forecastScorecard.scorecard = {
        generatedAt: base.forecastScorecard.generatedAt,
        skill: { count: 67, brier: 0.22 },
        ...(insufficientSample ? { underAudit: { since: '2026-10-07', issue: 8990, reason: 'Fixture notice.' } } : {}),
        uncertainty: {
          method: 'family-level bootstrap',
          skillBrier: { count: 67, mean: 0.22, ci95: [0.17, 0.27], insufficientSample },
        },
      };
      return base;
    };
    // Read as the page reads it: the underAudit notice and a stale scorecard
    // each hold the audit on their own.
    const audited = (pulse) => {
      const state = classifyAccuracyState(driftLivePulseCapture(pulse, { targetDate: '2026-10-26' }).forecastScorecard);
      assert.equal(state.freshness, 'current', 'the scorecard keeps its age when the capture is re-dated');
      return accuracyStateAudit(state) !== null;
    };
    assert.equal(audited(withForecast(false)), true, 'a measurable cohort is rehearsed under audit');
    assert.equal(audited(withForecast(true)), false, 'a short cohort is rehearsed with the audit lifted');
  });

  it('puts feed tracking parameters on publisher links, as some feeds do every week', () => {
    const base = { ...capture(), headlines: [{ title: 'Strip', url: 'https://publisher.example/strip' }] };
    base.countries.AE.developments = {
      headlines: [{ title: 'A', url: 'https://publisher.example/a' }],
      brief: { sources: [{ url: 'https://publisher.example/a?id=1' }] },
      timeline: [{ sourceUrl: 'https://publisher.example/b', domain: 'publisher.example' }],
    };
    const drifted = driftLivePulseCapture(base, { targetDate: '2026-10-26' });
    assert.equal(drifted.headlines[0].url, 'https://publisher.example/strip?utm_source=rss&ref=rss', 'the welcome strip links');
    const { headlines, brief, timeline } = drifted.countries.AE.developments;
    assert.equal(headlines[0].url, 'https://publisher.example/a?utm_source=rss&ref=rss');
    assert.equal(brief.sources[0].url, 'https://publisher.example/a?id=1&utm_source=rss&ref=rss');
    assert.equal(timeline[0].sourceUrl, 'https://publisher.example/b?utm_source=rss&ref=rss');
    assert.equal(timeline[0].domain, 'publisher.example');
  });

  it('moves every epoch clock with the capture, so no section reads as stale or from another run', () => {
    const base = capture();
    const at = base.capturedAtMs - 3_600_000;
    base.forecastScorecard.generatedAt = at;
    base.forecastScorecard.horizonGrades = { generatedAt: at, grades: [] };
    base.forecastScorecard.scorecard = { generatedAt: at, receipts: [{ forecastAt: at, resolvedAt: at }], skill: { count: 67 } };
    base.liveTopics = { quakes: [{ occurredAtMs: at, magnitude: 5.1 }] };
    const drifted = driftLivePulseCapture(base, { targetDate: '2026-10-26' });
    const moved = at + 7 * 86_400_000;
    assert.equal(drifted.forecastScorecard.generatedAt, moved);
    assert.equal(drifted.forecastScorecard.horizonGrades.generatedAt, moved, 'horizon grades stay from the scorecard run');
    assert.deepEqual(drifted.forecastScorecard.scorecard.receipts, [{ forecastAt: moved, resolvedAt: moved }]);
    assert.deepEqual(drifted.liveTopics.quakes, [{ occurredAtMs: moved, magnitude: 5.1 }]);
    assert.equal(drifted.forecastScorecard.scorecard.skill.count, 67);
  });

  it('drifts values but not dates when the capture is already today', () => {
    const drifted = driftLivePulseCapture(capture(), { targetDate: '2026-10-19' });
    assert.equal(drifted.capturedAt, '2026-10-19');
    assert.equal(drifted.countries.AE.methodologyVersion, 'v9');
  });

  it('replays the refresh workflow build and verify steps', () => {
    const steps = readRehearsedSteps(readFileSync(resolve(repoRoot, REFRESH_WORKFLOW_PATH), 'utf8'));
    assert.deepEqual(steps.map(({ name }) => name), ['Rebuild published artifacts', 'Verify published artifacts']);
    assert.match(steps[0].run, /npm run build:crawlable-corpus/);
    assert.match(steps[1].run, /npm run build:pro\n[\s\S]*node scripts\/run-data-tests\.mjs/, 'the /pro tests skip without a build');
    assert.ok(steps[1].env.PULSE_CONSUMERS, 'Verify published artifacts carries the pattern that selects its consumer suites');
    assert.equal(steps[0].env.CRAWLABLE_DEVELOPMENTS_COVERAGE_RATIO, '', 'a workflow expression resolves to empty, as on the schedule');
    // Dynamic consumer discovery must select suites that previously escaped the
    // hand-kept list (#11545, #12056).
    const consumers = new RegExp(steps[1].env.PULSE_CONSUMERS);
    for (const suite of [
      'tests/crawlable-corpus.test.mjs',
      'tests/deploy-config.test.mjs',
      'tests/pro-welcome-a11y-built.test.mjs',
      'tests/llms-txt-mcp-tools.test.mjs',
      'tests/middleware-live-chokepoint-hub.test.mts',
      'tests/seo-geo-residue.test.mjs',
      'tests/welcome-teasers.test.mjs',
    ]) {
      assert.match(readFileSync(resolve(repoRoot, suite), 'utf8'), consumers, `PULSE_CONSUMERS must select ${suite}`);
    }
  });

  it('regenerates what npm run test:data generates before running the data tests', () => {
    const [, verify] = readRehearsedSteps(readFileSync(resolve(repoRoot, REFRESH_WORKFLOW_PATH), 'utf8'));
    const packageScripts = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')).scripts;
    const testsAt = verify.run.indexOf('node scripts/run-data-tests.mjs');
    assert.notEqual(testsAt, -1, 'the verify step runs the data tests');
    const beforeTests = refreshScripts(verify.run.slice(0, testsAt), packageScripts);
    // The guard generates nothing, and a direct run-data-tests.mjs call does not need it.
    const pretest = refreshScripts(packageScripts['pretest:data'] ?? '', packageScripts)
      .filter((script) => script !== 'scripts/guard-full-data-tests.mjs');
    assert.ok(pretest.length > 0, 'pretest:data runs a generator');
    for (const script of pretest) {
      assert.ok(beforeTests.includes(script), `the verify step must run ${script} (pretest:data) before its data tests`);
    }
  });

  it('rehearses a change to a consumer suite, a refresh script, a corpus/chokepoint module or the snapshot, and nothing else', () => {
    const consumers = 'buildCorpus\\(|crawlable-live-pulse|llms\\.txt';
    const sources = {
      'tests/middleware-live-chokepoint-hub.test.mts': "await buildCorpus({ rootDir: repoRoot, outDir });",
      'tests/unrelated.test.mjs': "assert.equal(1, 1);",
    };
    const readSource = (path) => sources[path] ?? null;
    assert.equal(needsRehearsal(['tests/middleware-live-chokepoint-hub.test.mts'], { consumers, readSource }), true);
    assert.equal(needsRehearsal(['docs/snapshots/crawlable-live-pulse-2026-12-07.json'], { consumers, readSource }), true);
    assert.equal(needsRehearsal(['scripts/crawlable-chokepoint-live.mjs'], { consumers, readSource }), true);
    assert.equal(needsRehearsal(['tests/helpers/crawlable-live-pulse-shape.mjs'], { consumers, readSource }), true);
    assert.equal(needsRehearsal(['pro-test/prerender.mjs'], { consumers, readSource }), true, 'the verify step builds /pro');
    assert.equal(
      needsRehearsal(['scripts/generate-inventory-facts.mjs'], { consumers, readSource, entryScripts: ['scripts/generate-inventory-facts.mjs'] }),
      true,
      'a script the refresh steps run',
    );
    assert.equal(needsRehearsal(['tests/unrelated.test.mjs', 'src/app/App.ts'], { consumers, readSource }), false);
    assert.equal(needsRehearsal(['tests/deleted.test.mjs'], { consumers, readSource }), false, 'a deleted suite cannot pin anything');
  });

  it('runs on every PR that could reach the refresh', () => {
    const rehearsal = parseYaml(readFileSync(resolve(repoRoot, REHEARSAL_WORKFLOW_PATH), 'utf8'));
    const paths = rehearsal.on.pull_request.paths;
    for (const required of [
      'tests/*.test.mjs',
      'tests/*.test.mts',
      'tests/helpers/crawlable-live-pulse-shape.mjs',
      'docs/snapshots/crawlable-live-pulse-*.json',
      'pro-test/**',
      REFRESH_WORKFLOW_PATH,
      REHEARSAL_WORKFLOW_PATH,
    ]) {
      assert.ok(paths.includes(required), `${REHEARSAL_WORKFLOW_PATH} must run when ${required} changes`);
    }
    const steps = readRehearsedSteps(readFileSync(resolve(repoRoot, REFRESH_WORKFLOW_PATH), 'utf8'));
    const packageScripts = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')).scripts;
    const entryScripts = [...new Set(steps.flatMap((step) => refreshScripts(step.run, packageScripts)))];
    for (const script of [
      'scripts/build-crawlable-corpus.mjs',
      'scripts/generate-country-corpus-slugs.mjs',
      'scripts/generate-inventory-facts.mjs',
      'scripts/generate-docs-page-dates.mjs',
      'scripts/run-data-tests.mjs',
    ]) {
      assert.ok(entryScripts.includes(script), `refreshScripts must find ${script}`);
    }
    const triggerFiles = ['scripts', '.github/workflows', 'docs/snapshots', 'tests/helpers']
      .flatMap((dir) => readdirSync(resolve(repoRoot, dir)).map((name) => `${dir}/${name}`))
      .filter((file) => REHEARSAL_TRIGGERS.some((trigger) => trigger.test(file)));
    for (const file of [...entryScripts, ...triggerFiles]) {
      assert.ok(paths.some((glob) => matchesGlob(file, glob)), `${REHEARSAL_WORKFLOW_PATH} must run when ${file} changes`);
    }
    const jobScript = rehearsal.jobs.rehearse.steps.map((step) => step.run ?? '').join('\n');
    assert.match(jobScript, /node scripts\/rehearse-crawlable-pulse-refresh\.mjs --base /);
  });
});
