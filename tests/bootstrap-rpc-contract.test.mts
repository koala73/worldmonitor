import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { load as loadYaml } from 'js-yaml';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';
import rpc from '../api/infrastructure/v1/[rpc].ts';
import bootstrap from '../api/bootstrap.js';
import { issueSessionToken } from '../api/_session.js';
import { BOOTSTRAP_CACHE_KEYS } from '../shared/bootstrap-tier-keys.js';
import { __resetRevocationMemoForTest } from '../server/_shared/digest-revocations.ts';
import { assembleBootstrapTierPayload } from '../scripts/publish-bootstrap-tiers.mjs';
import { sanitizeBootstrapValue as edgeSanitize } from '../api/_bootstrap-public-payload.js';
import { sanitizeBootstrapValue as workerSanitize } from '../scripts/_bootstrap-public-payload.mjs';

const PATH = 'https://api.worldmonitor.app/api/infrastructure/v1/get-bootstrap-data';

async function setup(t: TestContext) {
  for (const [name, value] of Object.entries({
    WM_SESSION_SECRET: 'bootstrap-contract-synthetic-secret-32',
    UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'fixture',
    VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_SHA: 'abcdef123456',
  })) {
    const previous = process.env[name]; process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const rateRedis = createRedisFetch({});
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.map(String).join(' ')));
  t.after(() => assert.ok(warnings.every(line => !line.includes('[rate-limit]')), warnings.join('\n')));
  const values = new Map<string, unknown>();
  const revoked: { urls: string[] | null } = { urls: [] };
  const reads: string[] = [];
  const origins = new Set<string>();
  t.after(() => assert.ok([...origins].every(origin => origin === 'https://redis.test')));
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const origin = new URL(input instanceof Request ? input.url : String(input)).origin;
    origins.add(origin);
    assert.equal(origin, 'https://redis.test');
    const commands = JSON.parse(String(init?.body));
    if (Array.isArray(commands[0]) && commands.every(([op]: string[]) => op === 'SMEMBERS')) {
      // Answer by exact key: the set lives unprefixed, as the seeder that
      // writes the snapshot reads it, even on a preview deployment.
      return Response.json(commands.map(([, key]: string[]) => {
        if (revoked.urls === null) return { error: 'ERR unavailable' };
        return { result: key === 'news:digest:revoked-urls:v1' ? revoked.urls : [] };
      }));
    }
    if (!Array.isArray(commands[0]) || commands.some(([op]: string[]) => op !== 'GET' && op !== 'MGET')) {
      return rateRedis.fetchImpl(input, init);
    }
    return Response.json(commands.map(([op, ...keys]: string[]) => {
      if (op === 'MGET') {
        reads.push(...keys);
        return { result: keys.map((key) => (values.has(key) ? JSON.stringify(values.get(key)) : null)) };
      }
      if (op !== 'GET') return { result: 1 };
      reads.push(keys[0]!);
      return { result: values.has(keys[0]!) ? JSON.stringify(values.get(keys[0]!)) : null };
    }));
  });
  const token = (await issueSessionToken()).token;
  const request = (query: string) => rpc(new Request(PATH + query, { headers: { 'X-WorldMonitor-Key': token, Origin: 'https://worldmonitor.app' } }));
  return { values, reads, request, revoked };
}

test('session RPC rejects unbounded and ambiguous selectors before reading seeds', async t => {
  const { request, reads } = await setup(t);
  for (const query of ['', '?tier=unknown', '?keys=insights&keys=forecasts', '?tier=fast&keys=insights', '?keys=not-a-key', '?keys=insights&keys=not-a-key']) {
    const response = await request(query);
    assert.equal(response.status, 400, query || 'empty request');
  }
  assert.deepEqual(reads, []);
});

test('explicit MCP insights request preserves JSON-string response and raw seed reads', async t => {
  const { request, reads, values } = await setup(t);
  values.set(BOOTSTRAP_CACHE_KEYS.insights, { headlines: ['fixture'] });
  const response = await request('?keys=insights');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(JSON.parse(body.data.insights), { headlines: ['fixture'] });
  assert.deepEqual(reads, [BOOTSTRAP_CACHE_KEYS.insights]);
});

test('several fast/slow keys are served together; on-demand keys still go one at a time', async t => {
  const { request, reads, values } = await setup(t);
  values.set(BOOTSTRAP_CACHE_KEYS.insights, { headlines: ['fixture'] });
  const response = await request('?keys=insights&keys=wildfires&keys=insights');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(Object.keys(body.data), ['insights']);
  assert.deepEqual(body.missing, ['wildfires']);
  assert.deepEqual(reads.toSorted(), [BOOTSTRAP_CACHE_KEYS.insights, BOOTSTRAP_CACHE_KEYS.wildfires].toSorted());

  reads.length = 0;
  const onDemand = await request('?keys=insights&keys=torontoRoads');
  assert.equal(onDemand.status, 400);
  assert.deepEqual(reads, []);
  assert.equal((await request('?keys=torontoRoads')).status, 200);
});

test('keys that left the slow tier for on-demand still combine with tiered keys', async t => {
  // Twenty-five panel-only keys moved off the slow tier to keep them out of
  // every visitor download. A combined read costs no more than it did when they
  // rode that tier, so API callers keep their multi-key requests.
  const { request, reads, values } = await setup(t);
  values.set(BOOTSTRAP_CACHE_KEYS.bisPolicy, { rates: [{ countryCode: 'US' }] });
  const response = await request('?keys=bisPolicy&keys=bisExchange&keys=insights');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(Object.keys(body.data), ['bisPolicy']);
  assert.deepEqual(body.missing.toSorted(), ['bisExchange', 'insights']);
  assert.deepEqual(reads.toSorted(), [
    BOOTSTRAP_CACHE_KEYS.bisPolicy, BOOTSTRAP_CACHE_KEYS.bisExchange, BOOTSTRAP_CACHE_KEYS.insights,
  ].toSorted());
});

test('RPC, public bootstrap and publisher apply the same transforms and cutover fallback', async t => {
  const { request, values } = await setup(t);
  const fixtures = {
    forecasts: { forecasts: [], enrichmentMeta: { internal: 'fixture' } },
    wildfires: { fireDetections: Array.from({ length: 501 }, (_, i) => ({ id: String(i) })) },
    naturalEvents: { events: [{ id: 'storm', conePolygon: [{ points: Array.from({ length: 401 }, (_, i) => ({ lon: Math.cos(i * Math.PI / 200), lat: Math.sin(i * Math.PI / 200) })) }] }] },
    chokepoints: { chokepoints: [{ transitSummary: { riskSummary: 'internal', riskReportAction: 'internal', count: 2 } }] },
    canadaAlerts: { alerts: [{ id: 'fallback' }] },
  };
  for (const [name, value] of Object.entries(fixtures)) {
    values.set(name === 'canadaAlerts' ? 'alerts:canada:alberta-aea:v1' : BOOTSTRAP_CACHE_KEYS[name], value);
  }
  for (const name of Object.keys(fixtures)) {
    const response = await request('?keys=' + name);
    assert.equal(response.status, 200);
    const actual = JSON.parse((await response.json()).data[name]);
    const publicResponse = await bootstrap(new Request('https://api.worldmonitor.app/api/bootstrap?tier=slow&public=1'));
    const publicData = (await publicResponse.json()).data;
    const published = await assembleBootstrapTierPayload({ [name]: BOOTSTRAP_CACHE_KEYS[name] });
    assert.deepEqual(actual, JSON.parse(JSON.stringify(published.data[name])));
    if (name in publicData) assert.deepEqual(actual, publicData[name]);
    if (name === 'naturalEvents') assert.ok(actual.events[0].conePolygon[0].points.length <= 96);
    if (name === 'forecasts') assert.equal('enrichmentMeta' in actual, false);
    if (name === 'wildfires') assert.equal(actual.fireDetections.length, 500);
    if (name === 'chokepoints') assert.equal(actual.chokepoints[0].transitSummary.riskSummary, '');
    if (name === 'canadaAlerts') assert.deepEqual(actual, fixtures.canadaAlerts);
  }
});


// ── IMF WEO datasets: validated on the RPC path too (#8514 follow-up) ──────
// api/bootstrap.js validates imfMacro/imfGrowth/imfLabor/imfExternal before
// serving them; this RPC reads the same seeds and must not hand a malformed
// snapshot to MCP/session callers. The RPC is gateway no-store, so a
// malformed dataset is reported `missing`, exactly as bootstrap does.
const IMF_FIELDS = { imfMacro: 'inflationPct', imfGrowth: 'realGdpGrowthPct', imfLabor: 'unemploymentPct', imfExternal: 'exportsUsd' } as const;

test('public IMF transports retain explicit metric periods and strip the private envelope', async t => {
  const { request, values } = await setup(t);
  for (const [key, field] of Object.entries(IMF_FIELDS).filter(([key]) => key !== 'imfExternal')) {
    for (const dropInvalid of [false, true]) {
      const row = { [field]: 0, year: 2026, periods: { [field]: 2025 } };
      const payload = { countries: { UA: row, ...(dropInvalid ? { XX: { [field]: 'invalid' } } : {}) }, seededAt: '2026-10-16T00:00:00Z' };
      values.set(BOOTSTRAP_CACHE_KEYS[key], { _seed: { fetchedAt: 1792108800000, recordCount: 1, sourceVersion: 'not-a-release', schemaVersion: 1, state: 'OK' }, data: payload });
      const rpcBody = await (await request('?keys=' + key)).json();
      const publicBody = await (await bootstrap(new Request(`https://api.worldmonitor.app/api/bootstrap?keys=${key}&public=1`))).json();
      const expected = { ...payload, countries: { UA: row } };
      assert.deepEqual(JSON.parse(rpcBody.data[key]), expected);
      assert.deepEqual(publicBody.data[key], expected);
      assert.deepEqual(edgeSanitize(key, expected), expected);
      assert.deepEqual(workerSanitize(key, expected), expected);
      assert.ok(!JSON.stringify(publicBody).includes('_seed'));
    }
  }
});

test('RPC sends a structurally malformed IMF dataset to missing', async t => {
  const { request, values } = await setup(t);
  for (const [key, field] of Object.entries(IMF_FIELDS)) {
    for (const value of [
      {},
      [],
      { countries: {} },
      { countries: [] },
      { countries: { UA: { [field]: 1 } }, fallback: true },
      { countries: { UA: { [field]: 1 } }, error: 'offline' },
      { countries: { UA: { [field]: 1 } }, dataAvailable: false },
      { countries: { UA: { [field]: 'bad' } } },
    ]) {
      values.set(BOOTSTRAP_CACHE_KEYS[key], value);
      const response = await request('?keys=' + key);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { data: {}, missing: [key] }, `${key} ${JSON.stringify(value)}`);
    }
  }
});

test('RPC drops malformed IMF country rows individually and serves the rest unchanged', async t => {
  const { request, values } = await setup(t);
  for (const [key, field] of Object.entries(IMF_FIELDS)) {
    const good = { [field]: 1, year: 2026, extraField: 'kept' };
    values.set(BOOTSTRAP_CACHE_KEYS[key], {
      countries: {
        UA: good,
        AE: { [field]: 2 },
        XX: { [field]: 'bad' },
        YY: null,
        ZZ: { [field]: '1e999' },
        QQ: { [field]: 3, year: 1776.5 },
        WW: { year: 2026 },
        lower: { [field]: 4 },
      },
      seededAt: '2026-09-01T00:00:00Z',
    });
    const body = await (await request('?keys=' + key)).json();
    assert.deepEqual(body.missing, [], key);
    assert.deepEqual(JSON.parse(body.data[key]), {
      countries: { UA: good, AE: { [field]: 2 } },
      seededAt: '2026-09-01T00:00:00Z',
    }, key);
  }
});

test('RPC serves a well-formed IMF dataset exactly as seeded, matching public bootstrap', async t => {
  const { request, values } = await setup(t);
  for (const [key, field] of Object.entries(IMF_FIELDS)) {
    const repaired = { countries: { UA: { [field]: 1, year: 2026 } }, seededAt: '2026-09-01T00:00:00Z' };
    values.set(BOOTSTRAP_CACHE_KEYS[key], repaired);
    const body = await (await request('?keys=' + key)).json();
    assert.deepEqual(JSON.parse(body.data[key]), repaired, key);
    // IMF keys are on-demand, served per key: RPC and public bootstrap agree.
    const publicBody = await (await bootstrap(new Request(`https://api.worldmonitor.app/api/bootstrap?keys=${key}&public=1`))).json();
    assert.deepEqual(JSON.parse(body.data[key]), publicBody.data[key], key);
  }
});

test('public payload helpers stay equivalent across Edge and worker packaging', () => {
  const edge = readFileSync(new URL('../api/_bootstrap-public-payload.js', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../scripts/_bootstrap-public-payload.mjs', import.meta.url), 'utf8');
  assert.equal(worker.replaceAll('-dashboard.mjs', '-dashboard.js').replace('./_social-velocity.mjs', './_social-velocity.js'), edge);
});

test('fast and slow selectors stay within their tier; missing values retain their names', async t => {
  const { request, reads } = await setup(t);
  for (const tier of ['fast', 'slow']) {
    reads.length = 0;
    const response = await request('?tier=' + tier);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.data, {});
    assert.ok(body.missing.length > 0);
    assert.ok(!body.missing.includes('wsbTickers'));
    assert.ok(!body.missing.includes('pipelinesGas'));
    assert.ok(reads.every(key => !key.startsWith('preview:')));
  }
});


test('RPC still requires a session and does not expose arbitrary Redis keys', async t => {
  const { request, reads } = await setup(t);
  const anonymous = await rpc(new Request(PATH + '?keys=insights'));
  assert.equal(anonymous.status, 401);
  const unknown = await request('?keys=seed-meta%3Aprivate');
  assert.equal(unknown.status, 400);
  assert.deepEqual(reads, []);
});


test('published RPC query schema documents the multi-key selector', () => {
  const spec = JSON.parse(readFileSync(new URL('../docs/api/InfrastructureService.openapi.json', import.meta.url), 'utf8'));
  const parameters = spec.paths['/api/infrastructure/v1/get-bootstrap-data'].get.parameters;
  const yaml = loadYaml(readFileSync(new URL('../docs/api/InfrastructureService.openapi.yaml', import.meta.url), 'utf8')) as typeof spec;
  const yamlKeys = yaml.paths['/api/infrastructure/v1/get-bootstrap-data'].get.parameters.find((parameter: { name: string }) => parameter.name === 'keys');
  assert.deepEqual(yamlKeys.schema, { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1 } });
  const keys = parameters.find((parameter: { name: string }) => parameter.name === 'keys');
  assert.equal(keys.schema.maxItems, 100);
  assert.equal(keys.schema.items.minLength, 1);
  const tier = parameters.find((parameter: { name: string }) => parameter.name === 'tier');
  assert.equal(tier.schema.pattern, '^(fast|slow)$');
});

test('both bootstrap transports drop revoked Cyber Incidents sources, and fail closed when the set is unreadable', async t => {
  __resetRevocationMemoForTest();
  t.after(() => __resetRevocationMemoForTest());
  const { request, values, revoked } = await setup(t);
  const source = (link: string) => ({ title: `Report ${link}`, link, publisher: 'Example Wire', publishedAt: 2 });
  const incident = (id: string, links: string[]) => ({
    id, victim: id.split(':')[1], country: 'AU', kind: 'breach', lat: -33, lon: 151, firstReportedAt: 1, lastReportedAt: 2, sources: links.map(link => ({ ...source(link), victim: id.split(':')[1] })),
  });
  values.set(BOOTSTRAP_CACHE_KEYS.cyberIncidents, {
    generatedAt: 3, windowDays: 7,
    incidents: [incident('AU:woolworths', ['https://example.com/a', 'https://example.com/revoked']), incident('AU:other', ['https://example.com/revoked'])],
  });
  revoked.urls = ['https://example.com/revoked'];
  const expected = [['AU:woolworths', ['https://example.com/a']]];
  const shape = (snapshot: { incidents: { id: string; sources: { link: string }[] }[] }) =>
    snapshot.incidents.map(entry => [entry.id, entry.sources.map(item => item.link)]);

  const rpcBody = await (await request('?keys=cyberIncidents')).json();
  assert.deepEqual(shape(JSON.parse(rpcBody.data.cyberIncidents)), expected);
  const edgeBody = await (await bootstrap(new Request('https://api.worldmonitor.app/api/bootstrap?keys=cyberIncidents&public=1', { headers: { Origin: 'https://worldmonitor.app' } }))).json();
  assert.deepEqual(shape(edgeBody.data.cyberIncidents), expected);

  __resetRevocationMemoForTest();
  revoked.urls = null;
  const failed = await (await request('?keys=cyberIncidents')).json();
  assert.equal(failed.data.cyberIncidents, undefined);
  assert.deepEqual(failed.missing, ['cyberIncidents']);
});
