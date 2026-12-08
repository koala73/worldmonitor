import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import sharp from 'sharp';

import { buildCorpus } from '../scripts/build-crawlable-corpus.mjs';
import {
  CRISIS_MAP_MAX_EVENTS,
  crisisMapDashboardPath,
  crisisMapReading,
  crisisMapSvg,
} from '../scripts/crisis-map.mjs';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DAY_MS = 24 * 60 * 60 * 1000;
const CAPTURED_MS = Date.UTC(2026, 10, 24);
const STATE = 'UCDP_VIOLENCE_TYPE_STATE_BASED';

function event(country, day, { lat = 48.5, lon = 37.5, deaths = 1, violenceType = STATE } = {}) {
  return { country, dateStart: Date.UTC(2026, 9, day), location: { latitude: lat, longitude: lon }, deathsBest: deaths, violenceType };
}

describe('crisis map reading (#11513)', () => {
  it('keeps the newest 30 days of located events in the crisis countries, deadliest first', () => {
    const reading = crisisMapReading([
      event('Ukraine', 31, { deaths: 2 }),
      event('Russia (Soviet Union)', 20, { deaths: 9 }),
      event('Ukraine', 1, { deaths: 50 }),
      event('Syria', 30, { deaths: 40 }),
      event('Ukraine', 25, { lat: Number.NaN }),
      event('Ukraine', 26, { violenceType: 'UNKNOWN' }),
    ], ['UA', 'RU'], CAPTURED_MS, { candidateVersion: '26.0.10' });
    assert.equal(reading.windowStart, '2026-10-02');
    assert.equal(reading.windowEnd, '2026-10-31');
    assert.equal(reading.candidateVersion, '26.0.10');
    assert.equal(reading.eventCount, 2);
    assert.equal(reading.deaths, 11);
    assert.deepEqual(reading.events.map(([, , deaths]) => deaths), [9, 2]);
  });

  it('counts only events inside the map area, so every counted event is drawn', () => {
    const reading = crisisMapReading([
      event('Russia (Soviet Union)', 31, { lat: 43.3, lon: 45.7, deaths: 99 }),
      event('Ukraine', 30, { deaths: 1 }),
    ], ['UA', 'RU'], CAPTURED_MS, { bbox: [22, 44, 41, 53] });
    assert.equal(reading.eventCount, 1);
    assert.equal(reading.windowEnd, '2026-10-30');
  });

  it('places Gaza fighting UCDP files under Israel in Palestine, off the Israel map', () => {
    const inGaza = (lat) => lat < 31.6;
    const reading = crisisMapReading([
      event('Israel', 30, { lat: 31.5, lon: 34.45, deaths: 30 }),
      event('Israel', 29, { lat: 32.8, lon: 35.5 }),
    ], ['IR', 'IL'], CAPTURED_MS, { inPalestine: inGaza });
    assert.equal(reading.eventCount, 1);
    assert.equal(reading.events[0][0], 32.8);
  });

  it('draws at most the deadliest events and counts the rest', () => {
    const events = Array.from({ length: CRISIS_MAP_MAX_EVENTS + 5 }, (_, index) => event('Syria', 31, { deaths: index }));
    const reading = crisisMapReading(events, ['SY'], CAPTURED_MS);
    assert.equal(reading.eventCount, CRISIS_MAP_MAX_EVENTS + 5);
    assert.equal(reading.events.length, CRISIS_MAP_MAX_EVENTS);
    assert.equal(reading.events.at(-1)[2], 5);
  });

  it('refuses a crisis with no events or only stale ones, so the freeze carries last week\'s map', () => {
    assert.throws(() => crisisMapReading([event('Syria', 31)], ['UA'], CAPTURED_MS), /no located events/);
    assert.throws(() => crisisMapReading([event('Ukraine', 31)], ['UA'], CAPTURED_MS + 90 * DAY_MS), /days old/);
  });

  it('draws one dot per event over the crisis borders', () => {
    const topology = JSON.parse(readFileSync(join(repoRoot, 'public', 'data', 'countries-50m.json'), 'utf8'));
    const reading = crisisMapReading([event('Ukraine', 31), event('Ukraine', 30, { lat: 50.4, lon: 30.5 })], ['UA'], CAPTURED_MS);
    const svg = crisisMapSvg({ bbox: [22, 44, 41, 53], coverageCodes: ['UA'], reading, topology });
    assert.equal(svg.match(/<circle /g).length, 2);
    assert.match(svg, /fill="#26384a"/, 'the crisis country is lifted');
  });

  it('opens the dashboard on the same area with the conflict layers', () => {
    const params = new URL(crisisMapDashboardPath({ bbox: [22, 44, 41, 53], zoom: 5 }), 'https://www.worldmonitor.app').searchParams;
    assert.equal(params.get('lat'), '48.5000');
    assert.equal(params.get('lon'), '31.5000');
    assert.equal(params.get('zoom'), '5.00');
    assert.equal(params.get('layers'), 'conflicts,ucdpEvents');
    assert.equal(params.get('timeRange'), 'all');
  });
});

describe('crisis map pages (#11513)', () => {
  const fixture = JSON.parse(readFileSync(join(repoRoot, 'tests', 'fixtures', 'crawlable-live-pulse-fixture.json'), 'utf8'));
  // The fixture carries this reading, so every corpus build from it draws one map.
  const ukraineMap = {
    source: 'UCDP Georeferenced Event Dataset (candidate release)',
    candidateVersion: '25.0.12',
    windowStart: '2025-12-02',
    windowEnd: '2025-12-31',
    eventCount: 2,
    deaths: 7,
    events: [[48.5, 37.5, 5, 'state'], [50.4, 30.5, 2, 'one-sided']],
  };

  async function build(snapshot) {
    const outDir = mkdtempSync(join(tmpdir(), 'wm-crisis-map-corpus-'));
    const pulsePath = join(outDir, 'pulse.json');
    writeFileSync(pulsePath, JSON.stringify(snapshot));
    try {
      await buildCorpus({ rootDir: repoRoot, outDir, baseUrl: 'https://www.worldmonitor.app', livePulseSnapshotPath: pulsePath });
      const read = (path) => readFileSync(join(outDir, path));
      return {
        ukraine: read('crises/ukraine-war/index.html').toString(),
        syria: read('crises/syria-conflict/index.html').toString(),
        image: (() => { try { return read('crises/ukraine-war/map-2025-12-31.webp'); } catch { return null; } })(),
      };
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }

  it('puts a dated map above the tracker and says "map" in the title and heading', async () => {
    assert.deepEqual(fixture.crisisMaps, { 'ukraine-war': ukraineMap }, 'the fixture carries the Ukraine reading');
    const { ukraine, syria, image } = await build(fixture);
    assert.match(ukraine, /<title>Ukraine war map and tracker \d{4} \| World Monitor<\/title>/);
    assert.match(ukraine, /<h1>Ukraine war map: what is happening in Ukraine\?<\/h1>/);
    const figure = ukraine.indexOf('data-crisis-map');
    assert.ok(figure > ukraine.indexOf('<h1>') && figure < ukraine.indexOf('class="lede"'), 'the map sits right under the heading');
    assert.match(ukraine, /<img src="\/crises\/ukraine-war\/map-2025-12-31\.webp" width="1200" height="750" alt="Ukraine war map: 2 violent events recorded by UCDP[^"]*" fetchpriority="high"/);
    assert.match(ukraine, /<time datetime="2025-12-02">[^<]+<\/time> to <time datetime="2025-12-31">/);
    assert.match(ukraine, /<time datetime="2026-01-15">/, 'dated by the snapshot capture');
    assert.match(ukraine, /href="https:\/\/www\.worldmonitor\.app\/dashboard\?lat=48\.5000&amp;lon=31\.5000&amp;zoom=5\.00&amp;timeRange=all&amp;layers=conflicts%2CucdpEvents"/);
    assert.doesNotMatch(syria, /data-crisis-map/, 'a pilot without a reading keeps its tracker page');
    const { format, width, height } = await sharp(image).metadata();
    assert.deepEqual({ format, width, height }, { format: 'webp', width: 1200, height: 750 });
    assert.ok(image.length < 100_000, `map image is ${image.length} bytes`);
  });

  it('keeps the question title when the snapshot has no map or only a stale one', async () => {
    for (const snapshot of [{ ...fixture, crisisMaps: {} }, { ...fixture, crisisMaps: { 'ukraine-war': { ...ukraineMap, windowEnd: '2025-09-30' } } }]) {
      const { ukraine, image } = await build(snapshot);
      assert.match(ukraine, /<h1>What is happening in Ukraine\?<\/h1>/);
      assert.doesNotMatch(ukraine, /war map/);
      assert.equal(image, null);
    }
  });
});
