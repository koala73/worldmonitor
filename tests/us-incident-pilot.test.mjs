import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CBS, USGS, usIncidentSources } from '../scripts/shared/us-public-safety-sources.js';
import { usLocality, usQuakes } from '../scripts/shared/us-incident-evidence.mjs';
import { produceIncidents } from '../scripts/seed-public-safety-incidents.mjs';
import { seedEuPublicSafetyReports } from '../scripts/seed-eu-public-safety-reports.mjs';

test('CBS requires one explicit site even when the other place is outside the pilot', () => {
  for (const title of [
    'Flooding hits Pennsylvania and spreads across New Jersey',
    'New Jersey State Police say flooding hits Pennsylvania and spreads across New Jersey',
    'Flooding in New Jersey and Pennsylvania', 'Flooding across New Jersey, Pennsylvania and Delaware',
    'Flooding in Pennsylvania and across New Jersey', 'Storms across South Florida into Georgia',
    'Flooding in New Jersey. Delaware also affected', 'Flooding in Boston and in Chicago',
    'Flooding in Chicago, officials in Indiana say', 'Fire in Los Angeles County and Ventura County',
  ]) assert.equal(usLocality(title), undefined, title);
  assert.equal(usLocality('Illinois State Police investigate shooting in Chicago.')?.label, 'Chicago');
  assert.equal(usLocality('New Jersey State Police report flooding across New Jersey')?.label, 'New Jersey');
  assert.equal(usLocality('Flooding across New Jersey.').label, 'New Jersey');
  assert.equal(usLocality('Fire in Chicago, officials say').label, 'Chicago');
});

test('US evidence rejects ambiguous sites and malformed upstream data', () => {
  for (const title of ['Chicago resident killed in Rome', 'Flooding in Miami, Oklahoma', 'Fire in Chicago and Miami', 'Crash near Los Angeles', 'Storm in New York', 'Shooting in Evanston, not in Chicago', 'Flooding not in New Jersey']) {
    assert.equal(usLocality(title), undefined);
  }
  assert.equal(usLocality('Storm in NYC').label, 'New York City');
  const county = usLocality('Evacuation orders in Los Angeles County');
  assert.equal(county.precision, 'region');
  assert.equal(county.coordinates, undefined);
  assert.throws(() => usQuakes('{}'), /Invalid USGS/);
  assert.deepEqual(usQuakes('{"type":"FeatureCollection","features":[]}').blocks, []);
});

test('US pilot from scheduled feeds through incident classification, list, sync and coverage', async t => {
  const env = process.env;
  process.env = { ...env, US_INCIDENT_PILOT: '1', US_INCIDENT_CBS_RIGHTS: '1',
    UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture', LOCAL_API_MODE: '' };
  t.after(() => { process.env = env; });
  const now = Date.now();
  const time = now - 60000;
  const quake = (id, coordinates) => ({
    id, geometry: { type: 'Point', coordinates },
    properties: { type: 'earthquake', time, updated: time, mag: 3.4, place: id === 'nc123' ? '5 km N of Nice, CA' : '3 km NE of San Ramon, CA' },
  });
  const rows = [];
  let published;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { hostname } = new URL(url);
    if (hostname === 'redis.invalid') return Response.json(JSON.parse(init.body).map(cmd => {
      if (cmd[0] === 'MGET') return { result: cmd.slice(1).map(() => JSON.stringify({ lastSuccessAt: now, lastRunAt: now })) };
      if (cmd[0] === 'GET' && published) return { result: JSON.stringify(published) };
      if (cmd[0] === 'EVAL' && cmd.length >= 7) {
        assert.match(cmd[3], /:day:us:/);
        for (let i = 5; i < cmd.length; i += 3) rows.push(JSON.parse(cmd[i]));
        return { result: 1 };
      }
      return { result: cmd[0] === 'GET' ? null : [] };
    }));
    if (hostname === 'earthquake.usgs.gov') return Response.json({ type: 'FeatureCollection', features: [
      quake('nc123', [-122.85, 39.17]), quake('nc456', [-121.98, 37.78]), quake('foreign', [2.35, 48.85]),
    ] });
    if (hostname === 'www.cbsnews.com') return new Response(`<rss><channel><item>
      <title>Several hurt in Chicago</title><link>https://www.cbsnews.com/chicago/news/story/</link>
      <description>Excluded text</description><pubDate>${new Date(time).toUTCString()}</pubDate>
      </item><item>
      <title>Robbery at a pharmacy in Chicago</title><link>https://www.cbsnews.com/chicago/news/pharmacy/</link>
      <pubDate>${new Date(time).toUTCString()}</pubDate>
      </item></channel></rss>`);
    return new Response('<rss><channel></channel></rss>');
  });
  const summary = await seedEuPublicSafetyReports();
  assert.equal(rows.length, 4, JSON.stringify(summary.sources.slice(-2)));
  assert.ok(rows.every(r => !r.permittedSnippet));
  const read = async (cmd, key) => {
    if (key.endsWith(':last-run')) return JSON.stringify(summary);
    if (cmd === 'SMEMBERS') return [];
    if (cmd === 'HSCAN') return ['0', key.endsWith(':day:us:' + new Date(time).toISOString().slice(0, 10))
      ? rows.flatMap(r => [r.reportId, JSON.stringify(r)]) : []];
    return null;
  };
  const calls = [];
  const live = { us: true, france: false, apiKey: 'fixture', now: () => now + 10000,
    fetchFn: async (_, init) => {
      calls.push(JSON.parse(init.body));
      return Response.json({ answers: { incident: { choice: 'security_threat' } } });
    } };
  const at = now + 10000;
  const { store } = await produceIncidents(read, at, undefined, live);
  assert.equal(calls.length, 4);
  assert.deepEqual(new Set(calls.map(c => c.state)), new Set(['Several hurt in Chicago', 'Robbery at a pharmacy in Chicago']));
  assert.ok(calls.every(c => c.questions.incident.instructions.includes('US news item')));
  assert.equal(store.incidents.length, 4);
  assert.ok(store.incidents.every(i => i.location.countryCode === 'US'));
  assert.equal(store.incidents.filter(i => i.location.precision === 'point').length, 2);
  const { executeListIncidents } = await import('../server/worldmonitor/incidents/v1/list-incidents.ts');
  const { executeListIncidentChanges } = await import('../server/worldmonitor/incidents/v1/list-incident-changes.ts');
  const { executeGetIncidentCoverage } = await import('../server/worldmonitor/incidents/v1/get-incident-coverage.ts');
  published = store;
  const { RedisIncidentDataSource, resetIncidentSnapshotMemoForTests } = await import('../server/worldmonitor/incidents/v1/store.ts');
  resetIncidentSnapshotMemoForTests();
  t.after(resetIncidentSnapshotMemoForTests);
  const options = { nowMs: at, accessScope: { tier: 2, principalScope: 'fixture', commercialRedistributionAllowed: true },
    dataSource: new RedisIncidentDataSource() };
  const defaultCoverage = await executeGetIncidentCoverage({}, options);
  assert.ok(!defaultCoverage.countries.some(c => c.countryCode === 'US'));
  assert.ok(!defaultCoverage.summary.detail.includes('limited US pilot'));
  const defaultList = await executeListIncidents({}, options);
  assert.equal(defaultList.incidents.length, 4);
  const query = { countries: ['US'] };
  const coverage = await executeGetIncidentCoverage(query, options);
  const advisory = await executeGetIncidentCoverage({ ...query, categories: ['official_advisory'] }, options);
  assert.deepEqual(advisory.countries[0].sources.map(s => s.sourceId), [CBS]);
  assert.equal(coverage.summary.state, 'partial');
  assert.equal(coverage.countries[0].healthySources, 2);
  assert.deepEqual(coverage.countries[0].sources.map(s => s.sourceId).sort(), [CBS, USGS]);
  assert.equal(coverage.countries[0].state, 'partial');
  assert.equal((await executeListIncidents({ euOnly: true }, options)).incidents.length, 0);
  const list = await executeListIncidents(query, options);
  const chicago = list.incidents.filter(i => i.location.label === 'Chicago');
  assert.equal(new Set(chicago.map(i => i.id)).size, 2);
  assert.equal(list.incidents.length, 4);
  const atOrigin = await executeListIncidents({ ...query, timeField: 'occurred_at', from: time - 1, to: time + 1 }, options);
  assert.equal(atOrigin.incidents.length, 2);
  assert.ok(atOrigin.incidents.every(i => i.timestamps.occurredAt === time));
  const changes = await executeListIncidentChanges({ ...query, checkpoint: list.syncCheckpoint }, options);
  assert.deepEqual(changes.changes, []);
  process.env.US_INCIDENT_CBS_RIGHTS = '0';
  assert.deepEqual(usIncidentSources().map(s => s.sourceId), [USGS]);
  assert.equal((await produceIncidents(read, at, undefined, live)).store.incidents.length, 2);
  assert.equal(calls.length, 4);
  process.env.US_INCIDENT_PILOT = '0';
  assert.equal((await produceIncidents(read, at)).store.incidents.length, 0);
});

test('scripts-only ingestion ships the current US land polygons', () => {
  const json = file => JSON.parse(readFileSync(new URL('../' + file, import.meta.url), 'utf8'));
  const us = json('public/data/countries.geojson').features.find(f => f.properties['ISO3166-1-Alpha-2'] === 'US');
  assert.deepEqual(json('scripts/data/us-land-boundary.json'), us.geometry.coordinates);
});

function retainedPilot(t, source, feed) {
  const env = process.env;
  process.env = { ...env, US_INCIDENT_PILOT: '1', US_INCIDENT_LOCAL_RIGHTS: source === 'kgw.com' ? 'www.kgw.com' : '',
    US_INCIDENT_CBS_RIGHTS: source === CBS ? '1' : '0',
    UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture' };
  t.after(() => { process.env = env; });
  const buckets = new Map();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { hostname } = new URL(url);
    if (hostname === 'earthquake.usgs.gov') return Response.json(source === USGS ? feed() : { type: 'FeatureCollection', features: [] });
    if (hostname === 'www.kgw.com' || hostname === 'www.cbsnews.com') return new Response(feed(new URL(url).pathname));
    if (hostname !== 'redis.invalid') return new Response('<rss><channel></channel></rss>');
    return Response.json(JSON.parse(init.body).map(cmd => {
      if (cmd[0] === 'HDEL') for (const id of cmd.slice(2)) buckets.get(cmd[1]).delete(id);
      if (cmd[0] !== 'EVAL') return { result: cmd[0] === 'GET' ? null : [] };
      const key = cmd[3];
      if (cmd.length === 5) return { result: [...(buckets.get(key) ?? [])].flat() };
      if (!buckets.has(key)) buckets.set(key, new Map());
      for (let i = 4; i < cmd.length; i += 3) buckets.get(key).set(cmd[i], cmd[i + 1]);
      return { result: 1 };
    }));
  });
  const rows = () => [...buckets.values()].flatMap(bucket => [...bucket.values()].map(value => JSON.parse(value)));
  const publish = async (expected = 'ok') => {
    const summary = await seedEuPublicSafetyReports();
    assert.equal(summary.sources.find(s => s.sourceId === source).status, expected);
    return (await produceIncidents(async (op, key) => {
      if (key.endsWith(':last-run')) return JSON.stringify(summary);
      if (op === 'SMEMBERS') return [];
      if (op === 'HSCAN') return ['0', [...(buckets.get(key) ?? [])].flat()];
      return null;
    }, Date.now())).store.incidents;
  };
  return { publish, rows };
}

for (const [correction, expected, exhaustReserve = false] of [
  ['Shooting near Portland', 'Location withdrawn'],
  ['Shooting in Eugene', 'Shooting in Eugene'],
  ['Shooting in Eugene', 'Location withdrawn', true],
]) test(`full local quota across midnight: ${correction} becomes ${expected}`, async t => {
  const now = Date.UTC(2026, 11, 30, 1);
  t.mock.timers.enable({ apis: ['Date'], now });
  const item = (slug, title, time) => `<item><title>${title}</title><link>https://www.kgw.com/${slug}</link>
    <pubDate>${new Date(time).toUTCString()}</pubDate></item>`;
  const day = 86400000;
  const originalTime = now - 7 * day + 4 * 3600000;
  const original = item('original-story', 'Shooting in Portland', originalTime);
  const additional = time => exhaustReserve ? Array.from({ length: 5 }, (_, i) =>
    item('other-' + i, 'Fire in Salem', time)).join('') : '';
  let items = original + additional(originalTime);
  const { publish, rows } = retainedPilot(t, 'kgw.com', () => `<rss><channel>${items}</channel></rss>`);
  assert.ok((await publish()).some(i => i.location.label === 'Portland'));
  items = Array.from({ length: 80 }, (_, i) => item(i, 'Fire in Salem', now - 1000)).join('')
    + additional(now - 2000) + item('original-story', correction, now - 3000);
  const corrected = await publish();
  assert.ok(!corrected.some(i => i.location.label === 'Portland'));
  assert.equal(corrected.some(i => i.location.label === 'Eugene'), expected === 'Shooting in Eugene');
  assert.equal(rows().find(row => row.canonicalUrl?.endsWith('/original-story'))?.title, expected);
  assert.ok(rows().some(row => !row.title && row.sourceId === 'kgw.com'));
  items = original;
  assert.ok(!(await publish()).some(i => i.location.label === 'Portland'));
  // The original date leaves the eight-day scan. The feed no longer carries the correction.
  t.mock.timers.tick(day);
  items = item('other-story', 'Fire in Salem', now);
  assert.equal((await publish()).some(i => i.location.label === 'Eugene'), expected === 'Shooting in Eugene');
});

test('CBS rules exclude court follow-ups while retaining current incidents', async t => {
  const titles = ['Man convicted of shooting in Chicago', 'Man sentenced to prison for shooting in Chicago',
    'Man pleads guilty to shooting in Chicago', 'Man previously convicted of robbery sentenced for shooting in Chicago',
    'Man convicted of robbery that left two killed during shooting in Chicago',
    'Man on trial for shooting in Chicago', 'Man convicted of shooting injured officer in Chicago',
    'Bomb threat evacuates courthouse as murder trial begins in Chicago',
    'Courthouse shooting reported as murder trial begins in Chicago',
    'Man previously convicted of robbery flees after shooting in Chicago',
    'Man convicted of robbery killed during shooting in Chicago',
    'Man convicted of robbery injured during shooting in Chicago',
    'Police investigate shooting in Chicago', 'Man previously convicted of robbery arrested after shooting in Chicago'];
  const { publish, rows } = retainedPilot(t, CBS, path => path.startsWith('/chicago/')
    ? `<rss><channel>${titles.map((title, i) => `<item><title>${title}</title>
      <link>https://www.cbsnews.com/chicago/news/story-${i}/</link>
      <pubDate>${new Date(Date.now() - 60000).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`
    : '<rss><channel/></rss>');
  const incidents = await publish();
  assert.equal(rows().length, titles.length);
  assert.equal(incidents.length, 7);
  assert.deepEqual(incidents.flatMap(i => i.sources.map(s => s.originalTitle)).sort(), titles.slice(-7).sort());
});

test('CBS corrections remove obsolete locations without retaining new out-of-scope stories', async t => {
  const time = Date.now() - 60000;
  const item = (title, offset, slug = 'story') => `<item><title>${title}</title>
    <link>https://www.cbsnews.com/chicago/news/${slug}/</link>
    <pubDate>${new Date(time + offset).toUTCString()}</pubDate></item>`;
  const original = item('Shooting in Chicago', 0);
  let items = original + item('Shooting near Chicago', 0, 'other') + item('Shooting in Chicago', -1000, 'other');
  let miami = '';
  const { publish, rows } = retainedPilot(t, CBS, path => {
    const edition = path.startsWith('/chicago/') ? items : path.startsWith('/miami/') ? miami : '';
    return `<rss><channel>${edition}</channel></rss>`;
  });
  assert.equal((await publish()).length, 1);
  assert.equal(rows().length, 1);
  items = original + item('Shooting near Chicago', 0);
  assert.equal((await publish()).length, 0);
  items = original;
  assert.equal((await publish()).length, 0);
  items = item('Shooting in Chicago', 1000);
  assert.equal((await publish()).length, 1);
  items = item('Shooting near Chicago', 2000);
  assert.equal((await publish()).length, 0);
  items = original;
  assert.equal((await publish()).length, 0);
  items = '';
  miami = item('Shooting in Miami', 3000);
  assert.equal((await publish())[0].location.label, 'Miami');
  miami = '';
  items = item('Shooting in Chicago', 3000);
  assert.equal((await publish()).length, 0);
  items = item('Shooting in Chicago', 4000) + item('Police investigate shooting in Chicago', 4000);
  assert.equal((await publish())[0].location.label, 'Chicago');
  items = item('Shooting in Chicago', 5000);
  miami = item('Shooting in Miami', 5000);
  assert.equal((await publish()).length, 0);
  items = item('Shooting in Miami', 6000);
  miami = item('Shooting in Chicago', 6000);
  assert.equal((await publish()).length, 0);
  miami = '';
  assert.equal((await publish()).length, 0);
  items = item('Shooting in Miami', 7000);
  assert.equal((await publish())[0].location.label, 'Miami');
});

test('USGS orders corrections by revision, moves day buckets and withdraws obsolete locations', async t => {
  const now = Date.now();
  const time = now - 60000;
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  let features, metadata;
  const { publish, rows } = retainedPilot(t, USGS, () => ({ type: 'FeatureCollection', features, metadata }));
  const quake = (id, updated, longitude, latitude, origin = time) => ({
    id, geometry: { type: 'Point', coordinates: [longitude, latitude] },
    properties: { updated, time: origin, type: 'earthquake', mag: 3.1, place: 'San Ramon, CA' },
  });
  const run = async (items, expected = 'ok') => {
    features = items;
    return publish(expected);
  };
  const original = [quake('nc123', time, -121.97, 37.77), quake('nc456', time, -121.98, 37.78)];
  const deleted = { id: 'nc789', properties: { updated: time + 2, status: 'deleted' } };
  assert.equal((await run([...original, deleted, quake('nc789', time, -122.1, 37.8)])).length, 2);
  const earlier = time - 86400000;
  const revision = quake('nc123', time + 1, -122.1, 37.8, earlier);
  const correctedTime = time - 2 * 3600000;
  const corrected = await run([revision, quake('nc456', time + 1, -121.98, 37.78, correctedTime), ...original]);
  assert.equal(corrected.find(i => i.location.coordinates.longitude === -121.98).timestamps.occurredAt, correctedTime);
  assert.equal(rows().length, 2);
  const moved = rows().find(r => r.canonicalUrl.endsWith('nc123'));
  assert.equal(moved.sourcePublishedAt, earlier);
  assert.equal(moved.eventLocation.longitude, -122.1);
  assert.equal(moved.revision, 2);
  assert.equal((await run([quake('nc123', time + 2, 2.35, 48.85),
    { id: 'nc456', properties: { updated: time + 2, status: 'deleted' } }])).length, 0);
  assert.ok(rows().every(r => r.eventLocation === null));
  assert.equal((await run(original)).length, 0);
  assert.equal((await run([quake('nc123', time + 3, -121.97, 37.77)])).length, 1);
  metadata = { status: 200, generated: time, count: 0 };
  assert.equal((await run([])).length, 1);
  metadata.generated = ++clock;
  metadata.count = 1;
  assert.equal((await run([])).length, 1);
  assert.equal((await run([{}], 'malformed-feed')).length, 1);
  metadata.count = 0;
  assert.equal((await run([])).length, 0);
  assert.equal((await run(original)).length, 0);
});

test('USGS swarm >100 events and >1.5 MiB GeoJSON payloads are not starved or truncated', async t => {
  const now = Date.now();
  const time = now - 60000;
  let features = Array.from({ length: 105 }, (_, i) => ({
    id: `us2026sw${String(i).padStart(3, '0')}`,
    geometry: { type: 'Point', coordinates: [-121.97, 37.77] },
    properties: { updated: time + i + 10, time, type: 'earthquake', mag: 3.0, place: 'San Ramon, CA' },
  }));
  // Add >1.6 MiB of non-US GeoJSON features to exceed the 1.5 MiB RSS_MAX_BYTES cap.
  const paddingFeatures = Array.from({ length: 6500 }, (_, i) => ({
    id: `fr2026pad${String(i).padStart(4, '0')}`,
    geometry: { type: 'Point', coordinates: [140.0, 35.0] },
    properties: { updated: time + 1, time, type: 'earthquake', mag: 2.6, place: 'Off the east coast of Honshu, Japan ' + 'x'.repeat(80) },
  }));
  const payloadBytes = Buffer.byteLength(JSON.stringify({ type: 'FeatureCollection', features: [...features, ...paddingFeatures] }), 'utf8');
  assert.ok(payloadBytes > 1_500_000, `expected >1.5 MiB GeoJSON payload, got ${payloadBytes}`);
  const { publish, rows } = retainedPilot(t, USGS, () => ({
    type: 'FeatureCollection',
    features: [...features, ...paddingFeatures],
  }));

  // Run 1 ingests the first 100 new US quakes (MAX_BACKFILL_ITEMS per run) without GeoJSON truncation.
  await publish();
  assert.equal(rows().length, 100);

  // Run 2 keeps the 100 unchanged existing quakes at the top of the sort order; the remaining 5 must not be starved.
  await publish();
  assert.equal(rows().length, 105);
});
