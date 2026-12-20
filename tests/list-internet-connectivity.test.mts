import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { listInternetConnectivity } from '../server/worldmonitor/infrastructure/v1/list-internet-connectivity';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const ctx = {} as never;

const signal = (band: string, ratio: number) => ({ band, ratio, latestAt: 1_800_000_000_000, points: 1300, reason: '' });
const payload = {
  countries: [
    { countryCode: 'IR', countryName: 'Iran', band: 'blackout', activeProbing: signal('blackout', 0.04), bgp: signal('outage', 0.7) },
    { countryCode: 'SY', countryName: 'Syria', band: 'normal', activeProbing: signal('normal', 1), bgp: signal('normal', 0.99) },
    { countryCode: 'YE', countryName: 'Yemen', band: 'unknown', activeProbing: { band: 'unknown', ratio: 0, reason: 'stale' }, bgp: { band: 'bogus' } },
    { countryCode: 'not-a-code', band: 'normal' },
  ],
  measuredCount: 2,
  watchlistSize: 3,
};

function useRedis(fixtures: Record<string, unknown>, fail: boolean | ((url: string) => boolean) = false) {
  const fake = createRedisFetch(fixtures);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof fail === 'function' ? fail(String(input)) : fail) throw new Error('redis down');
    return fake.fetchImpl(input, init);
  }) as typeof fetch;
}

describe('ListInternetConnectivity', () => {
  beforeEach(() => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.fixture';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture';
    delete process.env.LOCAL_API_MODE;
  });
  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
  });

  it('serves every watchlist country with its publish time, dropping malformed rows', async () => {
    useRedis({
      'infra:ioda-connectivity:v1': { _seed: { fetchedAt: 1_800_000_100_000, recordCount: 2, sourceVersion: 'ioda-raw-signals-28d-v1', schemaVersion: 1, state: 'OK' }, data: payload },
      'seed-meta:infra:ioda-connectivity': { fetchedAt: 1_800_000_100_000, recordCount: 2 },
    });
    const resp = await listInternetConnectivity(ctx, { country: '' });
    assert.equal(resp.fetchedAt, 1_800_000_100_000);
    assert.deepEqual(resp.countries.map((c) => [c.countryCode, c.band]), [['IR', 'blackout'], ['SY', 'normal'], ['YE', 'unknown']]);
    const ir = resp.countries[0]!;
    assert.deepEqual(ir.bgp, { band: 'outage', ratio: 0.7, latestAt: 1_800_000_000_000, reason: '' });
    const ye = resp.countries[2]!;
    assert.equal(ye.activeProbing?.reason, 'stale');
    assert.equal(ye.bgp?.band, 'unknown', 'an unrecognised band reads as unknown');
  });

  it('filters by country code, case-insensitively', async () => {
    useRedis({ 'infra:ioda-connectivity:v1': payload });
    const resp = await listInternetConnectivity(ctx, { country: 'ir' });
    assert.deepEqual(resp.countries.map((c) => c.countryCode), ['IR']);
  });

  it('answers no countries and fetchedAt 0 before the seeder has ever published', async () => {
    useRedis({});
    assert.deepEqual(await listInternetConnectivity(ctx, { country: '' }), { countries: [], fetchedAt: 0 });
  });

  it('fails with 503 on a Redis read error so clients keep their last good copy', async (t) => {
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'error', () => {});
    useRedis({}, true);
    await assert.rejects(listInternetConnectivity(ctx, { country: '' }), (err: { statusCode?: number }) => err.statusCode === 503);
  });

  it('fails with 503 when only the publish-time read errors, rather than serving fetchedAt 0', async (t) => {
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'error', () => {});
    useRedis({ 'infra:ioda-connectivity:v1': payload }, (url) => url.includes('seed-meta'));
    await assert.rejects(listInternetConnectivity(ctx, { country: '' }), (err: { statusCode?: number }) => err.statusCode === 503);
  });
});
