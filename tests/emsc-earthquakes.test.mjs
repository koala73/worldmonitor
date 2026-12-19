import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEmscGeojson } from '../scripts/seismology/emsc-geojson.mjs';
import {
  earthquakesAfterPublish, earthquakesContentMeta, earthquakesPublishTransform,
  fetchMergedEarthquakes, mergeEarthquakeFeeds,
} from '../scripts/seismology/nrcan-atom.mjs';

const MIN = 60_000;
const NOW = Date.parse('2026-12-11T09:00:00Z');
const origin = NOW - 6 * MIN;
const catalogUrl = 'https://www.seismicportal.eu/fdsnws/event/1/query';
const iso = ms => new Date(ms).toISOString();
// Synthetic locations and times in the EMSC-CSEM SeismicPortal FDSN JSON shape.
// Schema example: github.com/EMSC-CSEM/webservices101/blob/master/use_cases/usecase3.md
function feature(id = '20261211_0000020', props = {}, point = [28.53, 40.054, -7]) {
  return {
    type: 'Feature', id,
    geometry: { type: 'Point', coordinates: point },
    properties: {
      unid: id, source_catalog: 'EMSC-RTS', evtype: 'ke', source_id: '15000',
      time: iso(origin), lastupdate: iso(origin + MIN), flynn_region: 'WESTERN TURKEY',
      mag: 4.8, depth: 7, ...props,
    },
  };
}
const parse = (...features) => parseEmscGeojson({ type: 'FeatureCollection', features }, { catalogUrl, nowMs: NOW });
const usgs = {
  id: 'us-test', source: 'usgs', magnitude: 4.9, occurredAt: origin - MIN,
  location: { longitude: 28.53, latitude: 40 }, depthKm: 9, place: 'Turkey',
};
const nrcan = { ...usgs, id: 'nrcan:test', source: 'nrcan' };
const emsc = parse(feature());
const feed = (eq, now) => ({ earthquakes: [eq], newestAt: now, oldestAt: eq.occurredAt });
const run = (fetchEmsc, previousSources, nowMs = NOW) => fetchMergedEarthquakes({
  fetchUsgs: async () => feed(usgs, nowMs),
  fetchNrcan: async () => feed(nrcan, nowMs),
  fetchEmsc, previousSources, nowMs,
});

test('the published Puebla example retains EMSC identity, UTC time and positive depth', () => {
  // Adapted from EMSC-CSEM SeismicPortal, FDSN Earthquake Parameters, CC BY 4.0.
  // https://github.com/EMSC-CSEM/webservices101/blob/bd38bcd1ecf51160fa6c08d02df9909a2c3d5d3d/emsc_services/emsc_services.md
  const event = feature('20170919_0000091', {
    source_id: '619258', time: '2017-09-19T18:14:38.5Z', lastupdate: '2017-09-19T18:42:00.0Z',
    flynn_region: 'PUEBLA, MEXICO', mag: 7.1, depth: 50,
  }, [-98.47, 18.59, -50]);
  const { earthquakes } = parse(event);
  assert.equal(earthquakes[0].id, 'emsc:20170919_0000091');
  assert.equal(earthquakes[0].occurredAt, 1505844878500);
  assert.equal(earthquakes[0].depthKm, 50);
  assert.deepEqual(earthquakes[0].location, { latitude: 18.59, longitude: -98.47 });
  assert.deepEqual(mergeEarthquakeFeeds([], [], NOW, earthquakes), []);
});

test('EMSC keeps the newest revision by unid before applying the magnitude filter', () => {
  const latest = feature(undefined, { mag: 5.2, lastupdate: '2026-12-11T08:59:10.123456Z' });
  for (const records of [[feature(), latest], [latest, feature()]]) {
    const result = parse(...records);
    assert.equal(result.newestAt, NOW - 49_877);
    assert.equal(result.oldestAt, origin);
    assert.deepEqual(result.earthquakes, [{
      id: 'emsc:20261211_0000020', source: 'emsc', magnitude: 5.2, depthKm: 7,
      location: { longitude: 28.53, latitude: 40.054 }, occurredAt: origin,
      place: 'WESTERN TURKEY', sourceUrl: 'https://www.seismicportal.eu/eventdetails.html?unid=20261211_0000020',
    }]);
  }
  const downgrade = feature(undefined, { mag: 4.4, lastupdate: iso(NOW) });
  assert.deepEqual(mergeEarthquakeFeeds([], [], NOW, parse(feature(), downgrade).earthquakes), []);
});

test('a sub-millisecond downgrade wins in either order without changing clock units', () => {
  const older = feature(undefined, { lastupdate: '2026-12-11T08:59:10.123456Z' });
  const newer = feature(undefined, { lastupdate: '2026-12-11T08:59:10.123789Z', mag: 4.4 });
  for (const records of [[older, newer], [newer, older]]) {
    const result = parse(...records);
    assert.equal(result.newestAt, NOW - 49_877);
    assert.equal(result.earthquakes[0].magnitude, 4.4);
    assert.deepEqual(mergeEarthquakeFeeds([], [], NOW, result.earthquakes), []);
  }
});

test('invalid rows, wrong catalogs and future timestamps cannot set the provider clock', () => {
  const data = parse(
    feature('a', { source_catalog: 'OTHER' }), feature('b', { lastupdate: iso(NOW + MIN) }),
    feature('c', { time: 'bad' }), feature('d', {}, [0, 91]), feature('e', { evtype: 'qb' }),
    feature('f', { mag: null }), feature('g', { depth: undefined }),
    feature('h', { time: '2026-12-11T08:55:00' }), feature('i', { unid: 'wrong' }),
  );
  assert.deepEqual(data.earthquakes.map(eq => [eq.id, eq.depthKm]), [['emsc:g', 7]]);
  assert.throws(() => parse(), /No usable/);
  assert.throws(() => parseEmscGeojson({
    type: 'FeatureCollection', metadata: { totalCount: 2 }, features: [feature()],
  }, { catalogUrl, nowMs: NOW }), /Incomplete/);
});

test('a Turkey pair 60 s and 6 km apart collapses, an aftershock 20 km away survives', () => {
  const second = feature('aftershock', {}, [28.53, 40.234, -7]);
  const merged = mergeEarthquakeFeeds([usgs], [], NOW, parse(second, feature()).earthquakes);
  assert.deepEqual(merged.map(eq => eq.id), [usgs.id, 'emsc:aftershock']);
  assert.deepEqual(merged[0], { ...usgs, agencyIds: { usgs: usgs.id, emsc: emsc.earthquakes[0].id } });
});

test('three matching agencies keep all IDs on the preferred record and leave snapshots untouched', () => {
  const merged = mergeEarthquakeFeeds([usgs], [nrcan], NOW, emsc.earthquakes);
  const expected = { usgs: usgs.id, nrcan: nrcan.id, emsc: emsc.earthquakes[0].id };
  assert.deepEqual(merged, [{ ...usgs, agencyIds: expected }]);
  assert.deepEqual(earthquakesPublishTransform({ earthquakes: merged }).earthquakes[0].agencyIds, expected);
  assert.deepEqual(mergeEarthquakeFeeds([], [nrcan], NOW, emsc.earthquakes).map(eq => eq.id), [nrcan.id]);
  assert.equal(usgs.agencyIds, undefined);
  assert.deepEqual(mergeEarthquakeFeeds([usgs], [nrcan], NOW), [usgs]);
});

test('ambiguous pairs stay distinct, including two reports from one agency', () => {
  const nearby = parse(feature('a'), feature('b')).earthquakes;
  assert.equal(mergeEarthquakeFeeds([usgs], [], NOW, nearby).length, 3);
  const second = { ...usgs, id: 'another' };
  assert.equal(mergeEarthquakeFeeds([usgs, second], [], NOW, emsc.earthquakes).length, 3);
});

test('a reclassification clears the last EMSC event without reviving it on a later failure', async () => {
  const fresh = await run(async () => emsc);
  const blast = feature(undefined, { evtype: 'qb', lastupdate: iso(NOW) });
  for (const records of [[feature(), blast], [blast, feature()], [blast]]) {
    const corrected = await run(async () => parse(...records), fresh._providerSnapshots, NOW + MIN);
    assert.deepEqual(corrected._failedSources, []);
    assert.deepEqual(corrected._providerSnapshots.emsc.earthquakes, []);
    assert.equal(corrected._emscNewestAt, NOW);
    assert.equal(corrected.earthquakes[0].agencyIds.emsc, undefined);
    const retained = await run(async () => parse(), corrected._providerSnapshots, NOW + 2 * MIN);
    assert.deepEqual(retained._failedSources, ['emsc']);
    assert.deepEqual(retained._providerSnapshots.emsc.earthquakes, []);
    assert.equal(retained._providerSnapshots.emsc.fetchedAt, NOW + MIN);
  }
});

test('empty or malformed responses cannot withdraw the last EMSC event', async () => {
  const fresh = await run(async () => emsc);
  for (const records of [
    [], [feature(undefined, { evtype: null })], [feature(undefined, { evtype: 'zz' })],
    [feature(undefined, { evtype: 'qb', mag: null })],
  ]) {
    const retained = await run(async () => parse(...records), fresh._providerSnapshots, NOW + MIN);
    assert.deepEqual(retained._failedSources, ['emsc']);
    assert.equal(retained.earthquakes[0].agencyIds.emsc, emsc.earthquakes[0].id);
    assert.equal(retained._providerSnapshots.emsc.fetchedAt, NOW);
  }
});

test('a rejected EMSC response keeps the previous clock until expiry and recovery replaces it', async () => {
  const fresh = await run(async () => emsc);
  const malformed = async () => parse(feature('bad', { mag: 'invalid' }));
  const retained = await run(malformed, fresh._providerSnapshots, NOW + 5 * MIN);
  assert.deepEqual(retained._failedSources, ['emsc']);
  assert.equal(retained._providerSnapshots.emsc.fetchedAt, NOW);
  assert.equal(retained._lastSourceSuccessAt, NOW);
  assert.equal(earthquakesContentMeta(retained).newestItemAt, emsc.newestAt);
  assert.equal(earthquakesAfterPublish(retained).freshnessMetaPatch.skipReason, 'upstream-failed:emsc');
  assert.equal(retained.earthquakes[0].agencyIds.emsc, emsc.earthquakes[0].id);
  const expired = await run(malformed, retained._providerSnapshots, NOW + 30 * MIN);
  assert.equal(expired._providerSnapshots.emsc.earthquakes, undefined);
  assert.equal(expired._lastSourceSuccessAt, null);
  assert.deepEqual(expired.earthquakes.map(eq => eq.id), [usgs.id]);
  assert.equal(expired.earthquakes[0].agencyIds.emsc, undefined);
  const recovered = await run(async () => emsc, expired._providerSnapshots, NOW + 35 * MIN);
  assert.deepEqual(recovered._failedSources, []);
  assert.equal(recovered._providerSnapshots.emsc.consecutiveFailures, 0);
});

test('EMSC can serve alone and does not run when no provider is configured', async () => {
  const fail = async () => { throw new SyntaxError('invalid feed'); };
  const lone = await fetchMergedEarthquakes({ fetchUsgs: fail, fetchNrcan: fail, fetchEmsc: async () => emsc, nowMs: NOW });
  assert.deepEqual(lone.earthquakes, emsc.earthquakes);
  assert.deepEqual(lone._failedSources, ['usgs', 'nrcan']);
  const disabled = await run(undefined, lone._providerSnapshots);
  assert.deepEqual(Object.keys(disabled._providerSnapshots), ['usgs', 'nrcan']);
  assert.deepEqual(disabled.earthquakes, [usgs]);
  assert.equal('_emscNewestAt' in disabled, false);
});
