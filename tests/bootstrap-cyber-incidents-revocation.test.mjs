import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import handler from '../api/bootstrap.js';
import { CYBER_KIND_PRECEDENCE, withoutRevokedCyberSources } from '../api/_bootstrap-public-payload.js';
import { KIND_PRECEDENCE } from '../scripts/seed-cyber-incidents.mjs';

const CYBER_INCIDENTS_KEY = 'cyber:incidents:v1';
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

const source = (link, publishedAt) => ({ title: `Report ${link}`, link, publisher: 'Example Wire', publishedAt });
const incident = (id, sources, victim = id.split(':')[1]) => ({
  id, victim, country: id.split(':')[0], kind: 'breach', lat: -33, lon: 151,
  firstReportedAt: 1, lastReportedAt: 2, sources: sources.map(entry => ({ victim, ...entry })),
});
const snapshot = {
  generatedAt: 3,
  windowDays: 7,
  incidents: [
    incident('AU:woolworths', [source('https://example.com/a', 2), source('https://example.com/revoked', 1)]),
    incident('AU:other', [source('https://example.com/revoked', 1)]),
  ],
};

/** `revoked` is the SMEMBERS reply; `null` makes that command fail. */
function installRedis(revoked) {
  globalThis.fetch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes('fake.upstash.io')) throw new Error(`unexpected fetch ${url}`);
    const commands = JSON.parse(init.body);
    return new Response(JSON.stringify(commands.map(([cmd, key]) => {
      if (cmd === 'SMEMBERS') return revoked === null ? { error: 'ERR unavailable' } : { result: revoked };
      return { result: key === CYBER_INCIDENTS_KEY ? JSON.stringify(snapshot) : null };
    })));
  };
}

const request = () => new Request('https://worldmonitor.app/api/bootstrap?keys=cyberIncidents&public=1', {
  headers: { origin: 'https://worldmonitor.app' },
});

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://fake.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
});

test('bootstrap drops revoked sources and the incidents they leave without one', async () => {
  installRedis(['https://example.com/revoked']);
  const body = await (await handler(request())).json();
  assert.deepEqual(body.data.cyberIncidents.incidents.map(entry => entry.id), ['AU:woolworths']);
  assert.deepEqual(body.data.cyberIncidents.incidents[0].sources.map(entry => entry.link), ['https://example.com/a']);
});

test('bootstrap serves incidents unchanged when nothing is revoked', async () => {
  installRedis([]);
  const body = await (await handler(request())).json();
  assert.deepEqual(body.data.cyberIncidents, snapshot);
});

test('bootstrap withholds incidents, uncached, when the revocation set cannot be read', async () => {
  installRedis(null);
  const response = await handler(request());
  const body = await response.json();
  assert.equal(body.data.cyberIncidents, undefined);
  assert.deepEqual(body.missing, ['cyberIncidents']);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('bootstrap rebuilds the attack type and report times from the sources left', async () => {
  const kinded = {
    generatedAt: 3, windowDays: 7,
    incidents: [{
      ...incident('AU:acme', [{ ...source('https://example.com/revoked', 20), kind: 'ransomware' }, { ...source('https://example.com/old', 10), kind: 'intrusion' }]),
      kind: 'ransomware', firstReportedAt: 10, lastReportedAt: 20,
    }],
  };
  globalThis.fetch = async (input, init = {}) => {
    const commands = JSON.parse(init.body);
    return new Response(JSON.stringify(commands.map(([cmd, key]) => (cmd === 'SMEMBERS'
      ? { result: ['https://example.com/revoked'] }
      : { result: key === CYBER_INCIDENTS_KEY ? JSON.stringify(kinded) : null }))));
  };
  const body = await (await handler(request())).json();
  const [only] = body.data.cyberIncidents.incidents;
  assert.deepEqual([only.kind, only.firstReportedAt, only.lastReportedAt], ['intrusion', 10, 10]);
});

test('bootstrap withholds a named marker that no report left names', () => {
  const value = {
    generatedAt: 3, windowDays: 7,
    incidents: [incident('US:federal-bureau-investigation', [
      { ...source('https://example.com/revoked', 20), victim: 'Federal Bureau of Investigation' },
      { ...source('https://example.com/kept', 10), victim: 'Foo Bar Institute' },
    ], 'Federal Bureau of Investigation')],
  };
  assert.deepEqual(withoutRevokedCyberSources(value, new Set(['https://example.com/revoked'])).incidents, []);
  const kept = withoutRevokedCyberSources(value, new Set(['https://example.com/kept'])).incidents;
  assert.deepEqual(kept.map(entry => entry.victim), ['Federal Bureau of Investigation']);
});

test('bootstrap ranks attack types exactly as the seeder does', () => {
  assert.deepEqual(CYBER_KIND_PRECEDENCE, KIND_PRECEDENCE);
});
