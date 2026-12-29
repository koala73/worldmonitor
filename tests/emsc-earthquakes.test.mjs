import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EMSC_PAGE_LIMIT, fetchEmscCatalog, parseEmscGeojson } from '../scripts/seismology/emsc-geojson.mjs';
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
      place: 'Western Turkey', sourceUrl: 'https://www.seismicportal.eu/eventdetails.html?unid=20261211_0000020',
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
    feature('c', { time: 'bad' }), feature('d', {}, [0, 91]), feature('e', { evtype: 'km' }),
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

test('a match that only meets the 60 s rule must be unambiguous in both directions', () => {
  const nearby = parse(feature('a'), feature('b')).earthquakes;
  assert.equal(mergeEarthquakeFeeds([usgs], [], NOW, nearby).length, 3);
  const second = { ...usgs, id: 'another' };
  assert.equal(mergeEarthquakeFeeds([usgs, second], [], NOW, emsc.earthquakes).length, 3);
});

test('within 10 s, pairing is one-to-one, so a second report from either agency survives', () => {
  const close = { ...usgs, occurredAt: origin - 1000 };
  const nearby = parse(feature('a'), feature('b')).earthquakes;
  assert.equal(mergeEarthquakeFeeds([close], [], NOW, nearby).length, 2);
  assert.equal(mergeEarthquakeFeeds([close, { ...close, id: 'another' }], [], NOW, emsc.earthquakes).length, 2);
});

// Origin, magnitude and epicentre as published by USGS and EMSC.
const quake = (id, source, time, magnitude, longitude, latitude) => ({
  id, source, magnitude, occurredAt: Date.parse(time), depthKm: 10, place: id, location: { longitude, latitude },
});

test('the M7.4 Rat Islands quake, located 19.5 km apart by the two agencies, is one event', () => {
  const us = quake('us6000uee5', 'usgs', '2026-11-30T03:07:41.480Z', 7.4, 177.1494, 51.7693);
  const em = quake('emsc:20261130_0000031', 'emsc', '2026-11-30T03:07:41.91Z', 7.4, 176.9084, 51.8615);
  const merged = mergeEarthquakeFeeds([us], [], us.occurredAt + MIN, [em]);
  assert.deepEqual(merged, [{ ...us, agencyIds: { usgs: us.id, emsc: em.id } }]);
});

test('closest pairing keeps two nearby aftershocks apart when both agencies report both', () => {
  const at = (id, source, seconds, latitude) => quake(id, source, iso(origin + seconds * 1000), 4.8, 28.53, latitude);
  const merged = mergeEarthquakeFeeds(
    [at('us-1', 'usgs', 0, 40), at('us-2', 'usgs', 6, 40.2)], [], NOW,
    [at('emsc:2', 'emsc', 7, 40.3), at('emsc:1', 'emsc', 1, 40.1)],
  );
  assert.deepEqual(Object.fromEntries(merged.map(eq => [eq.id, eq.agencyIds?.emsc])), { 'us-1': 'emsc:1', 'us-2': 'emsc:2' });
});

test('the wider EMSC limits stop at 10 s, 100 km and 0.5 magnitude and never apply to NRCan', () => {
  const base = quake('us-1', 'usgs', iso(origin), 5, 0, 0);
  const other = (source, ms, magnitude, latitude) => quake(`${source}:1`, source, iso(origin + ms), magnitude, 0, latitude);
  const count = (...args) => mergeEarthquakeFeeds([base], [], NOW, [other('emsc', ...args)]).length;
  assert.equal(count(10_000, 5.5, 0.89), 1);
  assert.equal(count(10_001, 5.5, 0.89), 2);
  assert.equal(count(10_000, 5.6, 0.89), 2);
  assert.equal(count(10_000, 5.5, 0.91), 2);
  assert.equal(mergeEarthquakeFeeds([base], [other('nrcan', 0, 5, 0.15)], NOW, []).length, 2);
  const nrcanOnly = other('nrcan', 0, 5, 0);
  assert.equal(mergeEarthquakeFeeds([], [nrcanOnly], NOW, [other('emsc', 1000, 5.4, 0.45)]).length, 2);
  assert.equal(mergeEarthquakeFeeds([], [nrcanOnly], NOW, [other('emsc', 1000, 5, 0.05)]).length, 1);
});

test('suspected, felt and induced quakes and nuclear explosions are kept', () => {
  for (const evtype of ['se', 'fe', 'de', 'ki', 'si', 'kn', 'sn']) {
    assert.equal(parse(feature(undefined, { evtype })).earthquakes.length, 1, evtype);
  }
  assert.deepEqual(parse(feature('a'), feature('b', { evtype: 'kl' })).earthquakes.map(eq => eq.id), ['emsc:a']);
});

test('a page that fills the requested limit is rejected as partial', () => {
  const page = limit => parseEmscGeojson(
    { type: 'FeatureCollection', metadata: { count: 2 }, features: [feature('a'), feature('b')] },
    { catalogUrl: `${catalogUrl}?format=json&limit=${limit}`, nowMs: NOW },
  );
  assert.throws(() => page(2), /Incomplete/);
  assert.throws(() => page('none'), /Incomplete/);
  assert.equal(page(3).earthquakes.length, 2);
});

test('an impossible calendar date is skipped instead of rolling into the next month', () => {
  const now = Date.parse('2026-03-05T00:00:00Z');
  const at = (id, time, lastupdate) => feature(id, { time, lastupdate });
  const { earthquakes } = parseEmscGeojson({ type: 'FeatureCollection', features: [
    at('bad-origin', '2026-02-30T00:00:00Z', '2026-03-03T00:00:00Z'),
    at('bad-update', '2026-02-27T00:00:00Z', '2026-02-30T00:00:00Z'),
    at('good', '2026-02-28T00:00:00Z', '2026-02-28T00:10:00Z'),
  ] }, { catalogUrl, nowMs: now });
  assert.deepEqual(earthquakes.map(eq => eq.id), ['emsc:good']);
});

test('a reclassification clears the last EMSC event without reviving it on a later failure', async () => {
  const fresh = await run(async () => emsc);
  const blast = feature(undefined, { evtype: 'km', lastupdate: iso(NOW) });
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
    [], [feature(undefined, { evtype: null })], [feature(undefined, { evtype: 'ue' })],
    [feature(undefined, { evtype: 'km', mag: null })],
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

test('EMSC region names are spelled out, so a reader and the country lookup see the same place', () => {
  const place = flynn_region => parse(feature(undefined, { flynn_region })).earthquakes[0].place;
  for (const [raw, expected] of [
    ['WESTERN TURKEY', 'Western Turkey'],
    ['NEW IRELAND REGION, P.N.G.', 'New Ireland Region, Papua New Guinea'],
    ['NEAR N COAST OF NEW GUINEA, PNG.', 'Near North Coast of New Guinea, Papua New Guinea'],
    ['OFF E. COAST OF N. ISLAND, N.Z.', 'Off East Coast of North Island, New Zealand'],
    ['ANDREANOF ISLANDS, ALEUTIAN IS.', 'Andreanof Islands, Aleutian Islands'],
    ['SICHUAN-GUIZHOU BORDER RG, CHINA', 'Sichuan-Guizhou Border Region, China'],
    ['PAGAN REG., N. MARIANA ISLANDS', 'Pagan Region, Northern Mariana Islands'],
    ["OFFSHORE O'HIGGINS, CHILE", "Offshore O'Higgins, Chile"],
    ["PRIMOR'YE, RUSSIA", "Primor'ye, Russia"],
    ['NEAR S.E. COAST OF AUSTRALIA', 'Near Southeast Coast of Australia'],
    ['KOSOVO-SERBIA-N MAC. BORDER REG.', 'Kosovo-Serbia-North Macedonia Border Region'],
    ['GEORGIA, USA', 'Georgia, USA'],
    ["ST. GEORGE'S CHANNEL", "St. George's Channel"],
    [undefined, ''],
  ]) assert.equal(place(raw), expected);
});

test('the live request asks for seven days of M4.5+ with a limit the parser can check', async () => {
  let requested;
  const result = await fetchEmscCatalog({
    nowMs: NOW,
    fetchFn: async (url, init) => {
      requested = new URL(url);
      assert.ok(init.signal instanceof AbortSignal);
      assert.ok(init.headers['User-Agent']);
      assert.equal(init.redirect, 'error');
      return Response.json({ type: 'FeatureCollection', metadata: { count: 1 }, features: [feature()] });
    },
  });
  assert.equal(requested.origin + requested.pathname, catalogUrl);
  assert.deepEqual(Object.fromEntries(requested.searchParams), {
    format: 'json', limit: String(EMSC_PAGE_LIMIT), minmag: '4.5', starttime: '2026-12-04T09:00:00',
  });
  assert.equal(result.earthquakes.length, 1);
});

test('an empty, full or failed EMSC response keeps the last good events', async () => {
  const good = await run(async () => emsc, undefined);
  for (const [name, response] of [
    // The service answers 204 with no body when nothing matches. A week without one M4.5 is an outage.
    ['204', () => new Response(null, { status: 204 })],
    ['503', () => new Response('', { status: 503 })],
    ['zero features', () => Response.json({ type: 'FeatureCollection', features: [] })],
    ['full page', () => Response.json({
      type: 'FeatureCollection', features: Array.from({ length: EMSC_PAGE_LIMIT }, (_, i) => feature(`20261211_${i}`)),
    })],
  ]) {
    const now = NOW + 5 * MIN;
    const data = await run(() => fetchEmscCatalog({ nowMs: now, fetchFn: async () => response() }), good._providerSnapshots, now);
    assert.deepEqual(data._failedSources, ['emsc'], name);
    assert.equal(data._providerSnapshots.emsc.fetchedAt, NOW, name);
    assert.deepEqual(data._providerSnapshots.emsc.earthquakes, emsc.earthquakes, name);
  }
});

test('an unreadable revision keeps the last good event for 30 minutes, then lets it go', async () => {
  const other = feature('20261211_0000099', {}, [60, 30, -7]);
  const broken = [
    feature(undefined, { mag: null, lastupdate: iso(NOW) }),
    feature(undefined, { lastupdate: 'soon' }),
    feature(undefined, { lastupdate: iso(NOW) }, [999, 40, -7]),
  ];
  const ids = data => data._providerSnapshots.emsc.earthquakes.map(eq => eq.id).sort();
  for (const bad of broken) {
    let previous = (await run(async () => parse(feature(), other)))._providerSnapshots;
    for (const minutes of [5, 10, 20, 34]) {
      const data = await run(async () => parse(bad, other), previous, NOW + minutes * MIN);
      assert.deepEqual(data._failedSources, []);
      assert.deepEqual(ids(data), ['emsc:20261211_0000020', 'emsc:20261211_0000099'], `${minutes} minutes`);
      previous = data._providerSnapshots;
    }
    const expired = await run(async () => parse(bad, other), previous, NOW + 35 * MIN);
    assert.deepEqual(ids(expired), ['emsc:20261211_0000099']);
    const outage = await run(async () => { throw new Error('down'); }, previous, NOW + 35 * MIN);
    assert.deepEqual(outage._failedSources, ['emsc']);
    assert.deepEqual(ids(outage), ['emsc:20261211_0000099'], 'an outage does not extend the hold');
  }
});

test('withdrawn, downgraded and missing events are never held back', async () => {
  const other = feature('20261211_0000099', {}, [60, 30, -7]);
  const good = await run(async () => parse(feature(), other));
  for (const rows of [
    [feature(undefined, { evtype: 'km', lastupdate: iso(NOW) }), other],
    [feature(undefined, { evtype: 'ue', lastupdate: iso(NOW) }), other],
    [other],
  ]) {
    const data = await run(async () => parse(...rows), good._providerSnapshots, NOW + 5 * MIN);
    assert.deepEqual(data._providerSnapshots.emsc.earthquakes.map(eq => eq.id), ['emsc:20261211_0000099']);
  }
  // A readable revision in the same response settles the event.
  assert.deepEqual(parse(feature(), feature(undefined, { lastupdate: 'soon' })).unreadableIds, []);
});
