#!/usr/bin/env node
// Rehearse the weekly crawlable-pulse refresh against a drifted capture.
//
// The refresh replaces docs/snapshots/crawlable-live-pulse-<date>.json with a
// new live capture, rebuilds the corpus, and runs every consumer test suite.
// Earlier refreshes failed in verify or unit-shards on tests pinned to values
// the old capture happened to hold: a dated filename, Hormuz's score and
// transit count, a CII methodology version (#7533, #7884, #8345, #8417, #9115,
// #9693, #11545, #12056). Each pin passed on its own PR because the capture it
// pinned was still committed, and failed later on a bot PR nobody was watching.
//
// This script moves those values on purpose, before the live data does. It
// derives a capture from the committed one: re-dated to today, every
// methodology version bumped, CII scores rotated across the scored countries,
// chokepoint readings rotated across chokepoints, PortWatch days all published
// or all withheld, chokepoint liveMonitor flipped on Hormuz and Bab el-Mandeb,
// the forecast cohort flipped between measurable and too small to measure,
// feed tracking parameters on every publisher link, and every optional top-level reading in OPTIONAL_PULSE_READINGS flipped:
// stated when the capture states none, absent when it states one.
// Every record keeps its shape, so the build accepts it the way it accepts a
// real capture. It then runs the refresh workflow's own "Rebuild published
// artifacts" and "Verify published artifacts" steps, read from the workflow
// file so the two cannot drift apart. Unit tests read the frozen fixture, not
// the capture (resolveLatestLivePulseSnapshotPath), so what this exercises is
// the build and the tests that read committed derived files. One that pinned
// last week's values fails here, on the PR that added the pin.
//
// Usage: node scripts/rehearse-crawlable-pulse-refresh.mjs [--keep] [--base <ref>]
// It needs a clean tree and runs in a temporary checkout of HEAD; --keep runs
// in place and leaves the drifted capture and rebuilt artifacts for debugging,
// public/pro included: after restoring the tree, run npm run build:pro.
// --base exits early when no file changed since <ref> can affect the refresh.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

import { CRISIS_MAP_SOURCE, CRISIS_MAP_WINDOW_DAYS, VIOLENCE_KINDS } from './crisis-map.mjs';
import { PIZZINT_LEVEL_LABELS } from './crawlable-live-tools.mjs';
import { STANDING_ACCURACY_AUDIT } from '../shared/forecast-accuracy-audit.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT_DIR = 'docs/snapshots';
const LIVE_PULSE_SNAPSHOT_RE = /^crawlable-live-pulse-(\d{4}-\d{2}-\d{2})\.json$/;
export const REFRESH_WORKFLOW_PATH = '.github/workflows/crawlable-pulse-refresh.yml';
export const REHEARSED_STEPS = ['Rebuild published artifacts', 'Verify published artifacts'];
const CRISIS_EDITORIAL_PATH = 'scripts/data/crisis-editorial.json';

// The capture keys whose reading comes and goes between weeks, each with the
// test for "this capture states a reading". A page branch that only renders
// when one is stated never runs on a PR while the committed capture states
// none, so the first capture that does fails the unattended refresh: Pizza
// Index (#11151), the military air count and the crisis war maps (#11545).
// driftLivePulseCapture flips every key listed here, and the corpus shape test
// reads this list as its optional keys, so a new optional key cannot reach the
// shape test without being rehearsed in both states.
export const OPTIONAL_PULSE_READINGS = Object.freeze({
  pizzaIndex: (capture) => Boolean(capture.pizzaIndex),
  militaryAir: (capture) => capture.militaryAir?.coverage === 'global',
  crisisMaps: (capture) => Object.keys(capture.crisisMaps ?? {}).length > 0,
});

// Chokepoints whose live 30-minute AIS monitor (hormuz.data-tracking.net) can
// populate `liveMonitor` in a weekly capture (#11799, #12056). Kept out of
// chokepoint rotation so Hormuz-specific bypass fields never leak onto other
// waterways, and flipped between present and absent so both states are tested.
export const LIVE_MONITOR_CHOKEPOINT_IDS = Object.freeze(['hormuz_strait', 'bab_el_mandeb']);

// Files whose change can break the refresh besides the scripts its steps run
// (refreshScripts derives those) and the tests it selects (matched by the
// workflow's PULSE_CONSUMERS pattern): the snapshot, the corpus/chokepoint
// helper modules, the snapshot shape contract, and this machinery.
export const REHEARSAL_TRIGGERS = [
  /^docs\/snapshots\/crawlable-live-pulse-[^/]+\.json$/,
  /^scripts\/(crawlable-[\w-]+|chokepoint-[\w-]+|answer-facts|crisis-map|freeze-crawlable-live-pulse|rehearse-crawlable-pulse-refresh)\.mjs$/,
  /^tests\/helpers\/crawlable-live-pulse-shape\.mjs$/,
  // The verify step builds /pro, whose welcome page prerenders the teaser strip.
  /^pro-test\//,
  /^\.github\/workflows\/(crawlable-pulse-refresh|crawlable-pulse-rehearsal)\.yml$/,
];

const DAY_MS = 86_400_000;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const EPOCH_MS_KEY_RE = /At(?:Ms)?$/;
const MIN_EPOCH_MS = Date.UTC(2020, 0, 1);
const METHODOLOGY_VERSION_RE = /^v(\d+)$/;
// The reading half of a CII record. Advisory, sanctions and developments name
// the country itself, so moving them would publish one country's text under
// another's heading rather than a different week's numbers.
const CII_READING_FIELDS = ['score', 'band', 'trend', 'geoConvergence'];
// A chokepoint's description is its identity, and liveMonitor is flipped
// explicitly on Hormuz and Bab el-Mandeb rather than rotated onto other straits.
const CHOKEPOINT_IDENTITY_FIELDS = new Set(['description']);
const CHOKEPOINT_ROTATION_EXCLUDED_FIELDS = new Set(['description', 'liveMonitor']);
// The IMF PortWatch day a chokepoint page publishes or, when absent, withholds.
const PORTWATCH_DAY_FIELDS = ['officialLatestDate', 'officialLatestTotal', 'officialAvg7d'];

// The link fields of a headline, a brief source and a timeline event.
const PUBLISHER_URL_FIELDS = new Set(['url', 'sourceUrl']);

const REHEARSAL_LIVE_MONITORS = Object.freeze({
  hormuz_strait: Object.freeze({ in24h: 13, out24h: 11, oil7d: 0.5, bypass7d: 4.66, darkOut: 10 }),
  bab_el_mandeb: Object.freeze({ in24h: 30, out24h: 36, oil7d: 9.59, bypass7d: 0, darkOut: 0 }),
});

function rotate(values) {
  return values.length < 2 ? values : [...values.slice(1), values[0]];
}

// Dates come as ISO strings and as epoch milliseconds under *At and *AtMs keys.
// Every one moves together: a clock left behind reads as stale, or as another
// run's, and hides the branch a current capture renders.
function shiftTimestamps(value, deltaMs, capturedAt, targetDate, key = '') {
  if (typeof value === 'number') {
    return EPOCH_MS_KEY_RE.test(key) && value > MIN_EPOCH_MS ? value + deltaMs : value;
  }
  if (typeof value === 'string') {
    if (value === capturedAt) return targetDate;
    if (ISO_TIMESTAMP_RE.test(value)) return new Date(Date.parse(value) + deltaMs).toISOString();
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => shiftTimestamps(item, deltaMs, capturedAt, targetDate, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, shiftTimestamps(item, deltaMs, capturedAt, targetDate, name)]),
    );
  }
  return value;
}

function bumpMethodologyVersions(value) {
  if (Array.isArray(value)) return value.map(bumpMethodologyVersions);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const match = key === 'methodologyVersion' && typeof item === 'string' ? item.match(METHODOLOGY_VERSION_RE) : null;
    return [key, match ? `v${Number(match[1]) + 1}` : bumpMethodologyVersions(item)];
  }));
}

// A war-map reading for each pilot view, its newest event ten days before the
// drifted capture, as the freeze writes one from a current UCDP release.
function rehearsalCrisisMaps(crisisMapViews, targetDate, candidateVersion) {
  const endMs = Date.parse(`${targetDate}T00:00:00Z`) - 10 * DAY_MS;
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const kinds = Object.values(VIOLENCE_KINDS).map((kind) => kind.key);
  return Object.fromEntries(Object.entries(crisisMapViews).map(([slug, { bbox }]) => {
    const [west, south, east, north] = bbox;
    const events = [[0.5, 0.5, 12], [0.3, 0.6, 5], [0.7, 0.4, 2]].map(([x, y, deaths], index) => [
      Math.round((south + (north - south) * y) * 1000) / 1000,
      Math.round((west + (east - west) * x) * 1000) / 1000,
      deaths,
      kinds[index % kinds.length],
    ]);
    return [slug, {
      source: CRISIS_MAP_SOURCE,
      candidateVersion,
      windowStart: day(endMs - (CRISIS_MAP_WINDOW_DAYS - 1) * DAY_MS),
      windowEnd: day(endMs),
      eventCount: events.length,
      deaths: events.reduce((sum, event) => sum + event[2], 0),
      events,
    }];
  }));
}

// Feeds hand over links carrying utm_* and ref, and which ones do changes every
// week. The pages publish them as given, so a test that bans those parameters
// on our own links must not match a publisher's.
function addFeedTrackingParams(value, key) {
  if (Array.isArray(value)) return value.map((item) => addFeedTrackingParams(item, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, addFeedTrackingParams(item, name)]));
  }
  if (!PUBLISHER_URL_FIELDS.has(key) || typeof value !== 'string' || !/^https?:\/\/[^\s#]+$/.test(value)) return value;
  return `${value}${value.includes('?') ? '&' : '?'}utm_source=rss&ref=rss`;
}

/** The pilot crisis map views ({ slug: { bbox } }) the editorial declares. */
export function readCrisisMapViews(root = REPO_ROOT) {
  const editorial = JSON.parse(readFileSync(join(root, CRISIS_EDITORIAL_PATH), 'utf8'));
  return Object.fromEntries(editorial.filter((entry) => entry.map).map((entry) => [entry.slug, { bbox: entry.map.bbox }]));
}

/**
 * Returns a copy of a committed live-pulse capture with every value a weekly
 * refresh routinely moves moved, so tests pinned to the committed values fail.
 * Pure; `targetDate` is the YYYY-MM-DD the drifted capture claims, and
 * `crisisMapViews` the pilot map views a capture without maps is given.
 */
export function driftLivePulseCapture(capture, { targetDate, crisisMapViews = {} }) {
  const deltaMs = Date.parse(`${targetDate}T00:00:00Z`) - Date.parse(`${capture.capturedAt}T00:00:00Z`);
  const drifted = bumpMethodologyVersions(shiftTimestamps(capture, deltaMs, capture.capturedAt, targetDate));

  // The top-level headlines feed the welcome strip, the rest the country pages.
  if (drifted.headlines) drifted.headlines = addFeedTrackingParams(drifted.headlines);
  for (const country of Object.values(drifted.countries)) {
    if (country.developments) country.developments = addFeedTrackingParams(country.developments);
  }

  const scored = Object.keys(drifted.countries).sort().filter((code) => drifted.countries[code].partial === false);
  const ciiReadings = rotate(scored.map((code) => CII_READING_FIELDS.map((field) => drifted.countries[code][field])));
  scored.forEach((code, index) => {
    CII_READING_FIELDS.forEach((field, fieldIndex) => { drifted.countries[code][field] = ciiReadings[index][fieldIndex]; });
  });

  const chokepointIds = Object.keys(drifted.chokepoints).sort();
  const hadLiveMonitor = chokepointIds.some((id) => Boolean(drifted.chokepoints[id]?.liveMonitor));
  const chokepointReadings = rotate(chokepointIds.map((id) => Object.fromEntries(
    Object.entries(drifted.chokepoints[id]).filter(([field]) => !CHOKEPOINT_ROTATION_EXCLUDED_FIELDS.has(field)),
  )));
  chokepointIds.forEach((id, index) => {
    const identity = Object.fromEntries(
      Object.entries(drifted.chokepoints[id]).filter(([field]) => CHOKEPOINT_IDENTITY_FIELDS.has(field)),
    );
    drifted.chokepoints[id] = { ...chokepointReadings[index], ...identity };
  });
  // Flip liveMonitor between present (on Hormuz and Bab el-Mandeb) and absent
  // everywhere so neither state can be assumed and waterway-specific bypass
  // figures never land on unrelated chokepoints (#12056).
  if (!hadLiveMonitor) {
    for (const id of LIVE_MONITOR_CHOKEPOINT_IDS) {
      if (drifted.chokepoints[id]) {
        drifted.chokepoints[id].liveMonitor = { ...REHEARSAL_LIVE_MONITORS[id] };
      }
    }
  }
  // Rotation keeps the mix of published and withheld PortWatch days, so a
  // test that needs one of each still passes until a week has none of one:
  // 2026-10-19 withheld every day, 2026-10-26 published every day (#9693).
  // Empty the side the capture holds fewer of, so such a test fails here.
  const readings = chokepointIds.map((id) => drifted.chokepoints[id]);
  const published = readings.filter((reading) => reading.officialLatestTotal != null);
  const withheldCount = readings.length - published.length;
  if (withheldCount > 0 && (published.length === 0 || withheldCount <= published.length)) {
    // With no published day to copy, a plausible one: PortWatch lags about a week.
    const day = published[0] ?? {
      officialLatestDate: new Date(Date.parse(`${targetDate}T00:00:00Z`) - 8 * DAY_MS).toISOString().slice(0, 10),
      officialLatestTotal: 40,
      officialAvg7d: 41.3,
    };
    for (const reading of readings) {
      if (reading.officialLatestTotal != null) continue;
      for (const field of PORTWATCH_DAY_FIELDS) reading[field] = day[field];
    }
  } else {
    for (const reading of published) {
      for (const field of PORTWATCH_DAY_FIELDS) reading[field] = null;
    }
  }
  // The accuracy audit lifts and returns with this flag (headlineFamilyGate)
  // and the underAudit notice the API serves beside it, which alone holds the
  // audit, so both move together. With them moves the wording of the llms-full accuracy section. The first
  // capture with a measurable cohort failed a test of the other wording.
  const scorecard = drifted.forecastScorecard?.scorecard;
  const skillBrier = scorecard?.uncertainty?.skillBrier;
  if (typeof skillBrier?.insufficientSample === 'boolean') {
    skillBrier.insufficientSample = !skillBrier.insufficientSample;
    if (skillBrier.insufficientSample) {
      const { since, issue, reason } = STANDING_ACCURACY_AUDIT;
      scorecard.underAudit = { since, reason, issue };
    } else {
      delete scorecard.underAudit;
    }
  }
  // The freeze writes pizzaIndex only when it has a current or carried
  // reading, so the key comes and goes between weeks. The first capture to
  // carry one failed a test written while the committed capture had none
  // (#11151). Flip it, so a test that assumes either state fails here.
  if (drifted.pizzaIndex) {
    delete drifted.pizzaIndex;
  } else {
    drifted.pizzaIndex = {
      updatedAt: `${targetDate}T00:00:00.000Z`,
      level: '5',
      label: PIZZINT_LEVEL_LABELS[5],
      venues: [{ name: 'Rehearsal Pizza', status: 'No data' }],
      retained: false,
    };
  }
  // The freeze writes militaryAir every week, but only some weeks hold a
  // worldwide reading the answer page states. Flip between the two, read two
  // minutes after the freeze started, as the freeze reads it.
  if (drifted.militaryAir?.coverage === 'global') {
    drifted.militaryAir = {
      attemptedAt: drifted.militaryAir.attemptedAt, capturedAt: null, coverage: null, total: null,
      byType: null, theaters: null, failureCode: 'not-global', retained: false,
    };
  } else {
    const capturedAt = new Date(drifted.capturedAtMs + 120_000).toISOString();
    drifted.militaryAir = {
      attemptedAt: capturedAt,
      capturedAt,
      coverage: 'global',
      total: 57,
      byType: { transport: 25, unknown: 18, tanker: 9, reconnaissance: 5 },
      theaters: [{ id: 'baltic-theater', name: 'Baltic Theater', total: 11 }],
      failureCode: '',
      retained: false,
    };
  }
  // The freeze always writes crisisMaps, empty when no pilot has a current
  // UCDP reading. The first capture with readings retitled the pilot pages
  // under a test written while the committed capture had none (#11545).
  drifted.crisisMaps = OPTIONAL_PULSE_READINGS.crisisMaps(drifted)
    ? {}
    : rehearsalCrisisMaps(crisisMapViews, targetDate, String(drifted.activeWars?.candidateVersion ?? ''));
  return drifted;
}

/**
 * The run scripts of the refresh workflow steps this rehearsal replays, in
 * workflow order, with each step's env (expressions resolve to empty, as an
 * unset workflow_dispatch input does on the schedule).
 */
export function readRehearsedSteps(workflowText) {
  const workflow = parseYaml(workflowText);
  const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
  return REHEARSED_STEPS.map((name) => {
    const step = steps.find((candidate) => candidate.name === name);
    if (!step?.run) throw new Error(`${REFRESH_WORKFLOW_PATH} has no "${name}" step with a run script`);
    const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([key, value]) => (
      [key, /^\$\{\{.*\}\}$/s.test(String(value).trim()) ? '' : String(value)]
    )));
    return { name, run: step.run, env };
  });
}

/**
 * The repository scripts a step's run script executes, directly or through
 * `npm run`, following package.json scripts recursively.
 */
export function refreshScripts(run, packageScripts) {
  const found = new Set();
  const visited = new Set();
  const walk = (text) => {
    for (const [, file] of text.matchAll(/\b(scripts\/[\w./-]+\.m[jt]s)\b/g)) found.add(file);
    for (const [, name] of text.matchAll(/\bnpm run (?:--silent )?([\w:-]+)/g)) {
      if (visited.has(name)) continue;
      visited.add(name);
      walk(packageScripts[name] ?? '');
    }
  };
  walk(run);
  return [...found].sort();
}

/**
 * Whether a change can break the refresh: a script its steps run, a trigger
 * file, or a test whose source the refresh would select for verification.
 */
export function needsRehearsal(changedFiles, { consumers, readSource, entryScripts = [] }) {
  const pattern = new RegExp(consumers);
  return changedFiles.some((file) => {
    if (entryScripts.includes(file)) return true;
    if (REHEARSAL_TRIGGERS.some((trigger) => trigger.test(file))) return true;
    if (!/^tests\/[^/]+\.test\.m[jt]s$/.test(file)) return false;
    const source = readSource(file);
    return source != null && pattern.test(source);
  });
}

function git(args) {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
}

function readOrNull(path) {
  try {
    return readFileSync(join(REPO_ROOT, path), 'utf8');
  } catch {
    return null;
  }
}

function main() {
  const args = process.argv.slice(2);
  const keep = args.includes('--keep');
  const baseIndex = args.indexOf('--base');
  const steps = readRehearsedSteps(readFileSync(join(REPO_ROOT, REFRESH_WORKFLOW_PATH), 'utf8'));

  if (baseIndex !== -1) {
    const base = args[baseIndex + 1];
    const changed = git(['diff', '--name-only', `${base}...HEAD`]).split('\n').filter(Boolean);
    const packageScripts = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).scripts;
    const entryScripts = [...new Set(steps.flatMap((step) => refreshScripts(step.run, packageScripts)))];
    const verifyStep = steps.find((step) => step.name === 'Verify published artifacts');
    const consumers = verifyStep?.env?.PULSE_CONSUMERS;
    if (!consumers) throw new Error(`${REFRESH_WORKFLOW_PATH} Verify published artifacts step has no PULSE_CONSUMERS env`);
    if (!needsRehearsal(changed, { consumers, readSource: readOrNull, entryScripts })) {
      console.log(`[rehearse-pulse] no change since ${base} reaches the weekly pulse refresh; skipping`);
      return;
    }
  }
  if (!keep && git(['status', '--porcelain']).trim()) {
    throw new Error('rehearsal runs on a temporary checkout of HEAD; commit local changes first (or pass --keep to run in place)');
  }

  // The rebuild and verify steps also write ignored outputs (inventory facts,
  // generated pages) that git restore cannot reset, so a normal run happens in
  // a throwaway checkout of HEAD and leaves no invented figures behind.
  const workDir = keep ? REPO_ROOT : mkdtempSync(join(tmpdir(), 'wm-pulse-rehearsal-'));
  if (!keep) {
    git(['worktree', 'add', '--detach', '--quiet', workDir, 'HEAD']);
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(workDir, 'node_modules'), 'dir');
  }

  let failed = null;
  try {
    const snapshots = readdirSync(join(workDir, SNAPSHOT_DIR))
      .filter((filename) => LIVE_PULSE_SNAPSHOT_RE.test(filename))
      .sort();
    const committed = snapshots.at(-1);
    if (!committed) throw new Error(`no crawlable live-pulse capture in ${SNAPSHOT_DIR}`);
    const capture = JSON.parse(readFileSync(join(workDir, SNAPSHOT_DIR, committed), 'utf8'));
    // Today, as the refresh dates its capture. On the day the refresh itself
    // merged the date cannot move without claiming a capture from the future,
    // so only the values drift.
    const targetDate = new Date().toISOString().slice(0, 10);
    const drifted = driftLivePulseCapture(capture, { targetDate, crisisMapViews: readCrisisMapViews(workDir) });
    const driftedName = `crawlable-live-pulse-${targetDate}.json`;

    for (const filename of snapshots) rmSync(join(workDir, SNAPSHOT_DIR, filename));
    writeFileSync(join(workDir, SNAPSHOT_DIR, driftedName), `${JSON.stringify(drifted, null, 2)}\n`);
    const hasLiveMonitor = Object.values(drifted.chokepoints).some((record) => Boolean(record?.liveMonitor));
    console.log(`[rehearse-pulse] ${committed} -> ${driftedName} (methodology bumped, CII and chokepoint readings rotated, PortWatch days moved to one side, forecast cohort ${drifted.forecastScorecard?.scorecard?.uncertainty?.skillBrier?.insufficientSample ? 'too small' : 'measurable'}, tracking parameters on publisher links, liveMonitor ${hasLiveMonitor ? 'added' : 'dropped'}, Pizza Index ${drifted.pizzaIndex ? 'added' : 'dropped'}, military air ${drifted.militaryAir.total ? 'stated' : 'failed'}, crisis maps ${OPTIONAL_PULSE_READINGS.crisisMaps(drifted) ? 'drawn' : 'dropped'})`);
    for (const step of steps) {
      console.log(`[rehearse-pulse] ${step.name}`);
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
        cwd: workDir,
        stdio: 'inherit',
        env: { ...process.env, ...step.env },
      });
      if (result.status !== 0) {
        failed = step.name;
        break;
      }
    }
  } finally {
    if (!keep) git(['worktree', 'remove', '--force', workDir]);
  }

  if (failed) {
    console.error(
      `[rehearse-pulse] "${failed}" failed against a drifted capture. A test or generator is pinned to a value `
      + 'the committed capture happens to hold, and the next weekly refresh will fail the same way. Assert content '
      + 'on output built from the test fixture (resolveLatestLivePulseSnapshotPath returns it inside node:test), '
      + 'and read the committed files only to check they are in sync. See '
      + 'docs/solutions/test-failures/tests-pinned-to-the-rolling-pulse-capture-fail-the-weekly-refresh.md.',
    );
    process.exit(1);
  }
  console.log('[rehearse-pulse] refresh build and verify pass against a drifted capture');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
