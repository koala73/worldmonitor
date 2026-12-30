import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GDELT_BULK_ARTICLES_KEY, GDELT_BULK_CONFLICT_KEY, GDELT_BULK_STATE_KEY, GDELT_BULK_UNREST_KEY,
} from '../scripts/_gdelt-bulk-contract.mjs';
import { afterPublish } from '../scripts/seed-gdelt-bulk-materializer.mjs';
import { readMaterializedGdeltConflictEvents } from '../scripts/seed-conflict-intel.mjs';
import { readMaterializedGdeltEvents } from '../scripts/seed-unrest-events.mjs';
import { parseStoredSeedJson } from '../scripts/_seed-payload-codec.mjs';

const now = () => Date.parse('2026-07-30T15:00:00Z');
const data = {
  _conflict: {
    source: 'gdelt-bulk',
    pagination: { exportTimestamp: '20260730120000', rollingWindowComplete: true },
    events: [{ id: 'gdelt-event-1', country: 'Sudan', occurredAt: Date.parse('2026-07-30T11:45:00Z') }],
  },
  _unrest: {
    fetchedAt: Date.parse('2026-07-30T12:15:00Z'),
    events: [{ id: 'gdelt-bulk-1', city: 'Bogotá', severity: 'SEVERITY_LEVEL_HIGH' }],
  },
  _reference: { articles: [{ title: 'Reference' }] },
  _dyads: { tensionPairs: [] },
  _positive: { events: [] },
  _state: { cursor: { export: '20260730120000', gkg: '20260730120000' } },
};

// Exercise the real extra-key SET and strict GET paths. Metadata and markers
// are independent of the handoff encoding.
function mockRedis(t) {
  t.mock.property(process, 'env', {
    ...process.env, UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'test',
  });
  const values = new Map();
  const ttls = new Map();
  const rejected = new Set();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init.method === 'POST') {
      const [command, key, value, expiry, ttl] = JSON.parse(init.body);
      assert.deepEqual([command, expiry], ['SET', 'EX']);
      if (rejected.has(key)) return new Response('rejected', { status: 400 });
      values.set(key, value);
      ttls.set(key, ttl);
      return Response.json({ result: 'OK' });
    }
    const key = decodeURIComponent(new URL(url).pathname.slice('/get/'.length));
    return Response.json({ result: values.get(key) ?? null });
  });
  return { values, ttls, rejected };
}

const publish = (snapshot) => afterPublish(snapshot, undefined, {
  _writeExtraKeyWithMeta: async () => true,
  _writeActivationMarker: async () => {},
  _writeDyadActivationMarker: async () => {},
  _writeCountryEventsActivationMarker: async () => {},
  _readExistingSeedMeta: async () => null,
});

test('compressed handoffs preserve source clocks, reader results and expiry', async (t) => {
  const { values, ttls } = mockRedis(t);
  values.set(GDELT_BULK_CONFLICT_KEY, JSON.stringify(data._conflict));
  values.set(GDELT_BULK_UNREST_KEY, JSON.stringify(data._unrest));
  const conflict = await readMaterializedGdeltConflictEvents({ now });
  const unrest = await readMaterializedGdeltEvents({ _now: now });

  assert.equal((await publish(data)).completionState, 'OK');
  assert.match(values.get(GDELT_BULK_CONFLICT_KEY), /^gz64:/);
  assert.match(values.get(GDELT_BULK_UNREST_KEY), /^gz64:/);
  assert.equal(ttls.get(GDELT_BULK_CONFLICT_KEY), 21600);
  assert.equal(ttls.get(GDELT_BULK_UNREST_KEY), 16200);
  assert.equal(values.get(GDELT_BULK_ARTICLES_KEY), JSON.stringify(data._reference));
  assert.deepEqual(await readMaterializedGdeltConflictEvents({ now }), conflict);
  assert.deepEqual(await readMaterializedGdeltEvents({ _now: now }), unrest);

  const empty = { ...data._unrest, events: [] };
  assert.equal((await publish({ ...data, _unrest: empty })).completionState, 'OK');
  assert.match(values.get(GDELT_BULK_UNREST_KEY), /^gz64:/);
  assert.deepEqual(await readMaterializedGdeltEvents({ _now: now }), empty);
});

test('both strict handoff readers reject corrupt gzip', async (t) => {
  const { values } = mockRedis(t);
  values.set(GDELT_BULK_CONFLICT_KEY, 'gz64:YnJva2Vu');
  values.set(GDELT_BULK_UNREST_KEY, 'gz64:YnJva2Vu');
  await assert.rejects(readMaterializedGdeltConflictEvents({ now }), /malformed stored JSON/);
  await assert.rejects(readMaterializedGdeltEvents({ _now: now }), /malformed stored JSON/);
});

for (const [key, sibling] of [
  [GDELT_BULK_CONFLICT_KEY, GDELT_BULK_UNREST_KEY],
  [GDELT_BULK_UNREST_KEY, GDELT_BULK_CONFLICT_KEY],
]) {
  test(`rejected ${key} holds the cursor while its sibling publishes, then replays`, async (t) => {
    const { values, rejected } = mockRedis(t);
    rejected.add(key);
    const result = await publish(data);
    assert.equal(result.completionState, 'DEGRADED');
    assert.equal(result.freshnessMetaPatch.errorCode, 'GDELT_BULK_OUTPUTS_INCOMPLETE');
    assert.equal(result.freshnessMetaPatch.failedOutputs, 1);
    assert.equal(values.has(GDELT_BULK_STATE_KEY), false);
    assert.equal(values.has(key), false);
    const first = values.get(sibling);
    assert.match(first, /^gz64:/);

    rejected.clear();
    assert.equal((await publish(data)).completionState, 'OK');
    assert.equal(values.get(sibling), first);
    assert.match(values.get(key), /^gz64:/);
    assert.deepEqual(parseStoredSeedJson(values.get(GDELT_BULK_STATE_KEY)), data._state);
  });
}
