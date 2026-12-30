import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { buildEnvelope } from '../scripts/_seed-envelope-source.mjs';
import { serializeExtraKeyValue } from '../scripts/_seed-utils.mjs';
import { SANCTIONS_SOURCE_VERSION } from '../scripts/_sema-sanctions.mjs';
import {
  buildSanctionsLookup, isVesselSanctioned, loadSanctionsLookup, normalizeMonitorPayload,
} from '../scripts/seed-hormuz-monitor.mjs';

const index = 'sanctions:entities:v1';
const cache = 'cache:hormuz:sanctions:v1';
const rows = [
  { et: 'entity', name: 'Ignore me', ids: [' iMo:01234567 ', 'imo:123'], al: ['Also ignored'] },
  { et: 'vessel', name: 'M/V Étoile', ids: ['imo:1234567'], al: ['SEA—LION', 'abc'] },
  { et: 'ship', name: '船舶一二' }, { et: 'unknown', name: 'Other' }, { et: '', name: 'Unnamed' },
];

function publication(data = rows, overrides = {}) {
  return buildEnvelope({
    fetchedAt: 1_798_000_000_000, recordCount: data.length, sourceVersion: SANCTIONS_SOURCE_VERSION,
    schemaVersion: 1, state: data.length ? 'OK' : 'OK_ZERO', groupId: randomUUID(), data, ...overrides,
  });
}

function redis(value = publication()) {
  const store = new Map([[index, serializeExtraKeyValue(index, value)]]);
  const commands = [];
  async function command(_, args, options) {
    const [op, key, start, end] = args;
    commands.push({ args, options });
    if (op === 'SET') store.set(key, start);
    const raw = store.get(key);
    if (op === 'GETRANGE') return { result: Buffer.from(raw ?? '').subarray(start, end + 1).toString() };
    return { result: op === 'SET' ? 'OK' : raw ?? null };
  }
  return { store, commands, command, read: () => loadSanctionsLookup(command, {}) };
}

it('reuses exact vessel sets across reads only after bounded canonical proof', async () => {
  const { commands, read } = redis();
  const expected = buildSanctionsLookup(rows);
  assert.deepEqual(await read(), expected);
  assert.deepEqual(commands.map(c => c.args.slice(0, 2)), [['GETRANGE', cache], ['GET', index], ['SET', cache]]);
  assert.deepEqual(commands[2].args.slice(3), ['EX', 28800]);
  commands.length = 0;
  for (let i = 0; i < 2; i++) {
    const hit = await read();
    assert.deepEqual(hit, expected);
    assert.ok(isVesselSanctioned(hit, { imo: 'IMO 01234567' }));
    assert.ok(isVesselSanctioned(hit, { name: ' SÉA  LION ' }));
    assert.ok(!isVesselSanctioned(hit, { name: 'Ignore me' }));
    const sources = { summary: { last_poll: '2026-12-03T03:00:00Z' }, crossings: [{ ship_name: 'Sea Lion' }] };
    assert.deepEqual(normalizeMonitorPayload(sources, hit, 123), normalizeMonitorPayload(sources, rows, 123));
    assert.equal(commands.length, 2);
    const [projection, proof] = commands.splice(0);
    assert.deepEqual(projection.args, ['GETRANGE', cache, 0, 512 * 1024]);
    assert.deepEqual(proof.args.slice(0, 3), ['GETRANGE', index, 0]);
    assert.ok(proof.args[3] < 512);
    assert.equal(proof.options.timeoutMs, 1000);
  }
});

it('replaces same-time, same-count publications and clears matches on OK_ZERO or missing data', async () => {
  const { store, read, commands } = redis();
  await read();
  const changed = rows.map(row => ({ ...row, name: 'New ship', ids: [], al: [] }));
  for (const data of [changed, [], rows]) {
    store.set(index, JSON.stringify(publication(data)));
    commands.length = 0;
    assert.deepEqual(await read(), buildSanctionsLookup(data));
    assert.deepEqual(commands.map(c => c.args[0]), ['GETRANGE', 'GETRANGE', 'GET', 'SET']);
    assert.deepEqual(await read(), buildSanctionsLookup(data));
    assert.equal(commands.length, 6);
  }
  store.delete(index);
  assert.equal(await read(), null);
  store.set(index, '{');
  assert.equal(await read(), null);
});

it('rejects partial proof and error replies even if they contain the expected UUID', async () => {
  const { read, command, store } = redis();
  await read();
  const canonical = store.get(index);
  const header = canonical.slice(0, canonical.indexOf('"data":[') + '"data":[{'.length);
  for (const proof of [{ result: header.slice(0, -1) }, { result: header, error: 'failed' }]) {
    const result = await loadSanctionsLookup((creds, args) => {
      if (args[1] === cache) return command(creds, args);
      return args[0] === 'GETRANGE' ? proof : { result: null };
    }, {});
    assert.equal(result, null);
  }
});

it('screens legacy and unsupported full reads as before without caching them', async () => {
  for (const value of [rows, { data: rows }, ...[
    { groupId: undefined }, { groupId: 'invalid' }, { sourceVersion: 'other' }, { schemaVersion: 2 },
    { recordCount: 4 }, { state: 'ERROR' }, { state: 'OK_ZERO' }, { fetchedAt: 0 },
  ].map(fields => publication(rows, fields)), publication([...rows, null])]) {
    const { commands, read } = redis(value);
    assert.deepEqual(await read(), buildSanctionsLookup(rows));
    assert.deepEqual(commands.map(c => c.args[0]), ['GETRANGE', 'GET']);
  }
});

it('rejects corrupted or oversized projections and skips oversized fills', async () => {
  const { read, store, commands } = redis();
  await read();
  const valid = store.get(cache);
  for (const bad of ['{', '{}', valid.replace('sea lion', 'sea wolf'), valid.replace('1234567', 'abcdefg'),
    valid + ' '.repeat(512 * 1024)]) {
    store.set(cache, bad);
    commands.length = 0;
    assert.deepEqual(await read(), buildSanctionsLookup(rows));
    assert.deepEqual(commands.map(c => c.args[0]), ['GETRANGE', 'GET', 'SET']);
  }
  const large = redis(publication([{ et: 'ship', name: 'a'.repeat(512 * 1024) }]));
  assert.equal((await large.read()).loaded, true);
  assert.equal(large.store.has(cache), false);
});

it('falls back on cache or proof errors, tolerates failed fills and never screens from cache alone', async () => {
  const { read, command } = redis();
  await read();
  for (const failure of [() => { throw new Error('timeout'); }, () => ({ error: 'failed' })]) {
    for (const key of [index, cache]) {
      const run = full => loadSanctionsLookup((creds, args) => {
        if (args[0] === 'GET') return full ? command(creds, args) : failure();
        if (args[1] === key || args[0] === 'SET') return failure();
        return command(creds, args);
      }, {});
      assert.deepEqual(await run(true), buildSanctionsLookup(rows));
      assert.equal(await run(false), null);
    }
  }
  assert.equal(await loadSanctionsLookup(command, null), null);
});
