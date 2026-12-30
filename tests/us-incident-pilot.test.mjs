import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CBS, USGS, usIncidentSources } from '../scripts/shared/us-public-safety-sources.js';
import { usLocality, usQuakes } from '../scripts/shared/us-incident-evidence.mjs';
import { produceIncidents } from '../scripts/seed-public-safety-incidents.mjs';
import { seedEuPublicSafetyReports } from '../scripts/seed-eu-public-safety-reports.mjs';

test('US evidence rejects ambiguous sites and malformed upstream data', () => {
  for (const title of ['Chicago resident killed in Rome', 'Flooding in Miami, Oklahoma', 'Fire in Chicago and Miami', 'Crash near Los Angeles', 'Storm in New York']) {
    assert.equal(usLocality(title), undefined);
  }
  assert.equal(usLocality('Storm in NYC').label, 'New York City');
  const county = usLocality('Evacuation orders in Los Angeles County');
  assert.equal(county.precision, 'region');
  assert.equal(county.coordinates, undefined);
  assert.throws(() => usQuakes('{}'), /Invalid USGS/);
  assert.deepEqual(usQuakes('{"type":"FeatureCollection","features":[]}'), []);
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
    properties: { type: 'earthquake', time, updated: time, mag: 3.4, place: '3 km NE of San Ramon, CA' },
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
      quake('nc123', [-121.97, 37.77]), quake('nc456', [-121.98, 37.78]), quake('foreign', [2.35, 48.85]),
    ] });
    if (hostname === 'www.cbsnews.com') return new Response(`<rss><channel><item>
      <title>Several hurt in Chicago</title><link>https://www.cbsnews.com/chicago/news/story/</link>
      <description>Excluded text</description><pubDate>${new Date(time).toUTCString()}</pubDate>
      </item></channel></rss>`);
    return new Response('<rss><channel></channel></rss>');
  });
  const summary = await seedEuPublicSafetyReports();
  assert.equal(rows.length, 3, JSON.stringify(summary.sources.slice(-2)));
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
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.state === 'Several hurt in Chicago' && c.questions.incident.instructions.includes('US news item')));
  assert.equal(store.incidents.length, 3);
  assert.ok(store.incidents.every(i => i.location.countryCode === 'US'));
  assert.equal(store.incidents.filter(i => i.location.precision === 'point').length, 2);
  const { executeListIncidents } = await import('../server/worldmonitor/incidents/v1/list-incidents.ts');
  const { executeListIncidentChanges } = await import('../server/worldmonitor/incidents/v1/list-incident-changes.ts');
  const { executeGetIncidentCoverage } = await import('../server/worldmonitor/incidents/v1/get-incident-coverage.ts');
  published = store;
  const { RedisIncidentDataSource } = await import('../server/worldmonitor/incidents/v1/store.ts');
  const options = { nowMs: at, accessScope: { tier: 2, principalScope: 'fixture', commercialRedistributionAllowed: true },
    dataSource: new RedisIncidentDataSource() };
  const query = { countries: ['US'] };
  const coverage = await executeGetIncidentCoverage(query, options);
  assert.equal(coverage.summary.state, 'partial');
  assert.equal(coverage.countries[0].healthySources, 2);
  assert.deepEqual(coverage.countries[0].sources.map(s => s.sourceId).sort(), [CBS, USGS]);
  assert.equal(coverage.countries[0].state, 'partial');
  assert.equal((await executeListIncidents({ euOnly: true }, options)).incidents.length, 0);
  const list = await executeListIncidents(query, options);
  assert.equal(list.incidents.length, 3);
  const changes = await executeListIncidentChanges({ ...query, checkpoint: list.syncCheckpoint }, options);
  assert.deepEqual(changes.changes, []);
  process.env.US_INCIDENT_CBS_RIGHTS = '0';
  assert.deepEqual(usIncidentSources().map(s => s.sourceId), [USGS]);
  assert.equal((await produceIncidents(read, at, undefined, live)).store.incidents.length, 2);
  assert.equal(calls.length, 2);
  process.env.US_INCIDENT_PILOT = '0';
  assert.equal((await produceIncidents(read, at)).store.incidents.length, 0);
});
