import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { main, fetchWorldBank } from '../scripts/seed-global-tenders.mjs';
import { listGlobalTenders } from '../server/worldmonitor/economic/v1/list-global-tenders';
import type { ListGlobalTendersRequest, ServerContext } from '../src/generated/server/worldmonitor/economic/v1/service_server';
import { __testing__ as health } from '../api/health.js';
import { readSectionFreshness } from '../scripts/_bundle-runner.mjs';
import { createTenderReceipt, TENDER_RECEIPTS_KEY } from '../scripts/_global-tender-receipts.mjs';
import { withSeedLockFence } from './helpers/seed-lock-fence.mjs';

const NOW = Date.parse('2026-09-11T14:00:00Z');
const KEY = 'economic:global-tenders:v1';
const SOURCE_KEY = `${KEY}:source:world-bank`;
const SOURCE_META = 'seed-meta:economic:global-tenders:world-bank';
const COMPLETE = 'seed-completion:economic:global-tenders';
const PAYLOAD = { procnotices: [{ id: 'OP1', notice_type: 'Invitation for Bids', bid_description: 'Network services',
  project_ctry_code: 'IN', submission_deadline_date: '2026-10-01T00:00:00Z' }] };
const REQUEST: ListGlobalTendersRequest = {
  country: '', countries: [], region: '', source: 'world-bank', status: '', deadlineFrom: '', deadlineTo: '',
  minValue: 0, maxValue: 0, currency: '', category: '', query: '', pageSize: 100, cursor: '', sort: 'closing_soon',
  buyer: '', publishedFrom: '', publishedTo: '', minAutomationScore: 0,
};

function fixture(t: TestContext) {
  const values = new Map<string, string>();
  const expires = new Map<string, number>();
  const receipts: ReturnType<typeof createTenderReceipt>[] = [];
  const logs: string[] = [];
  const state = { now: NOW, payload: structuredClone(PAYLOAD) as unknown, mode: 'ok', attempts: 0,
    siblingCalls: 0, siblingFailed: false, rejectWrite: '', rejectRead: false };
  const priorEnv = { ...process.env };
  const listeners = new Set(process.rawListeners('SIGTERM'));
  Object.assign(process.env, { UPSTASH_REDIS_REST_URL: 'https://redis.fixture', UPSTASH_REDIS_REST_TOKEN: 'fixture',
    WM_BUNDLE_COMPLETION_META_KEY: COMPLETE, WM_SEED_RETRY_DELAY_MS: '0' });
  delete process.env.LOCAL_API_MODE;
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in priorEnv)) delete process.env[key];
    Object.assign(process.env, priorEnv);
    for (const listener of process.rawListeners('SIGTERM')) if (!listeners.has(listener)) process.removeListener('SIGTERM', listener);
  });
  t.mock.method(Date, 'now', () => state.now);
  for (const level of ['log', 'warn', 'error'] as const) t.mock.method(console, level, (...args) => logs.push(args.join(' ')));
  t.mock.method(process, 'exit', (code) => { throw new Error(`exit ${code}`); });
  const get = (key: string) => {
    if ((expires.get(key) ?? Infinity) <= state.now) { values.delete(key); expires.delete(key); }
    return values.get(key) ?? null;
  };
  const read = (key: string) => JSON.parse(get(key) ?? 'null');
  const command = (cmd: Array<string | number>) => {
    const [op, rawKey, value] = cmd;
    const key = String(rawKey);
    if (op === 'SET') {
      values.set(key, String(value));
      const ex = cmd.indexOf('EX');
      if (ex >= 0) expires.set(key, state.now + Number(cmd[ex + 1]) * 1000);
      else expires.delete(key);
      return 'OK';
    }
    if (op === 'GET') return get(key);
    if (op === 'STRLEN') return Buffer.byteLength(get(key) ?? '');
    if (op === 'EXISTS') return get(key) == null ? 0 : 1;
    if (op === 'EXPIRE') { if (get(key) == null) return 0; expires.set(key, state.now + Number(value) * 1000); return 1; }
    if (op === 'DEL') return Number(values.delete(key));
    if (op === 'EVAL') {
      if (cmd[3] === TENDER_RECEIPTS_KEY) {
        const receipt = JSON.parse(String(cmd[5]));
        const index = receipts.findIndex(entry => entry.runId === receipt.runId);
        if (index < 0) receipts.unshift(receipt);
        else receipts[index] = receipt;
        receipts.splice(Number(cmd[6]));
      }
      return 1;
    }
    throw new Error(`Unexpected Redis command ${op}`);
  };
  // runSeed's fenced canonical/seed-meta writes reach this double as SETs.
  t.mock.method(globalThis, 'fetch', withSeedLockFence(async (url, options = {}) => {
    const parsed = new URL(String(url));
    if (parsed.hostname === 'redis.fixture') {
      if (parsed.pathname.startsWith('/get/')) {
        const key = decodeURIComponent(parsed.pathname.slice(5));
        if (state.rejectRead && key === KEY) return new Response('{}', { status: 403 });
        return Response.json({ result: get(key) });
      }
      const body = JSON.parse(String(options.body));
      const cmds = Array.isArray(body[0]) ? body : [body];
      if (cmds.some((cmd: string[]) => (cmd[0] === 'SET' && cmd[1] === state.rejectWrite)
        || (cmd[0] === 'EVAL' && cmd[3] === state.rejectWrite))) return new Response('{}', { status: 403 });
      const results = cmds.map((cmd: Array<string | number>) => ({ result: command(cmd) }));
      return Response.json(Array.isArray(body[0]) ? results : results[0]);
    }
    assert.equal(parsed.hostname, 'search.worldbank.org', 'no unmocked provider requests');
    state.attempts++;
    if (state.mode === '500') return new Response('private upstream body', { status: 500 });
    if (state.mode === 'body-timeout-once' && state.attempts === 1) {
      return new Response(new ReadableStream({ start(controller) {
        controller.error(new DOMException('body timeout', 'TimeoutError'));
      } }));
    }
    return Response.json(state.payload);
  }));
  const adapters = [['world-bank', fetchWorldBank], ['ted', async ({ now }: { now: number }) => {
    state.siblingCalls++;
    if (state.siblingFailed) throw new Error('sibling failed');
    return { records: [], status: { source: 'ted', state: 'ok', recordCount: 0,
      fetchedAt: new Date(now).toISOString(), lastSuccessfulAt: new Date(now).toISOString() } };
  }]];
  const run = async () => {
    try { await main({ adapters, now: state.now }); }
    catch (error) { if (!(error instanceof Error) || error.message !== 'exit 0') throw error; }
  };
  const rpc = () => listGlobalTenders({ request: new Request('https://fixture/rpc') } as ServerContext, REQUEST);
  const sourceHealth = () => health.classifyKey('globalTendersWorldBank', SOURCE_KEY, { allowOnDemand: true }, {
    keyStrens: new Map([[SOURCE_KEY, get(SOURCE_KEY)?.length ?? 0]]), keyErrors: new Map(),
    keyMetaValues: new Map([[SOURCE_META, get(SOURCE_META)]]), keyMetaErrors: new Map(), now: state.now,
  });
  return { state, values, read, run, rpc, sourceHealth, logs, receipts };
}

test('actual producer/cache/RPC chain retries a failed body before publication', async t => {
  const f = fixture(t);
  f.state.mode = 'body-timeout-once';
  await f.run();
  assert.equal(f.state.attempts, 2);
  const response = await f.rpc();
  assert.equal(response.total, 1);
  assert.equal(response.sourceStatuses[0].state, 'ok');
  assert.equal(f.sourceHealth().status, 'OK');
  assert.equal(f.read(COMPLETE).fetchedAt, f.read(KEY)._seed.fetchedAt);
  assert.equal(f.receipts.length, 1, 'confirmation updates the same natural run');
  assert.equal(f.receipts[0].publication.state, 'published');
  assert.equal(f.receipts[0].publication.seedRunId, f.read(COMPLETE).runId);
  assert.ok(Date.parse(f.receipts[0].publication.publishedAt) >= f.read(KEY)._seed.fetchedAt);
  assert.equal(f.receipts[0].sources[0].requests[0].failure, 'TimeoutError');
});

test('repeated HTTP 500 retains usable records and source clocks independently of the aggregate, then recovers', async t => {
  const f = fixture(t);
  await f.run();
  f.state.mode = '500';
  for (const minutes of [60, 120]) {
    f.state.now = NOW + minutes * 60_000;
    await f.run();
    const response = await f.rpc();
    assert.equal(response.total, 1);
    assert.equal(response.availability, 'partial');
    assert.equal(response.sourceStatuses[0].state, 'stale');
    assert.equal(Date.parse(response.sourceStatuses[0].lastSuccessfulAt), NOW);
    assert.equal(f.read(SOURCE_META).fetchedAt, NOW);
    assert.equal(f.read(SOURCE_META).lastAttemptAt, new Date(f.state.now).toISOString());
    assert.equal(f.sourceHealth().status, 'OK', 'retained rows inside the 3-day source budget are not an alarm');
    assert.equal(f.read(KEY)._seed.fetchedAt, f.state.now);
    assert.equal(f.receipts[0].sources[0].outcome, 'error');
    assert.equal(f.receipts[0].sources[0].effectiveState, 'stale');
    assert.equal(f.receipts[0].sources[0].retainedCount, 1);
    assert.equal(f.receipts[0].sources[0].fetchedCount, 0);
    assert.equal(Date.parse(f.receipts[0].sources[0].lastSuccessfulAt), NOW);
    const freshness = await readSectionFreshness({ canonicalKey: KEY, completionMetaKey: COMPLETE }, async key => f.read(key));
    assert.equal(freshness.fetchedAt, f.state.now);
    assert.ok(f.state.now + 24 * 60 * 60_000 - freshness.fetchedAt >= 0.8 * 24 * 60 * 60_000, 'next daily run remains due');
  }
  assert.equal(f.state.attempts, 7, 'one initial success and three attempts per failed run');
  assert.equal(f.read(SOURCE_META).consecutiveFailures, 2);
  assert.equal(f.logs.some(line => line.includes('private upstream body')), false);
  f.state.now += 30 * 60_000;
  f.state.mode = 'ok';
  await f.run();
  assert.equal((await f.rpc()).sourceStatuses[0].state, 'ok');
  assert.equal(f.read(SOURCE_META).fetchedAt, f.state.now);
  assert.equal(f.read(SOURCE_META).consecutiveFailures, 0);
  assert.equal(f.read(SOURCE_META).error, undefined);
  assert.equal(f.receipts.length, 4, 'recovery preserves earlier failure receipts');
  assert.equal(f.receipts[1].sources[0].failure, 'HTTP_500');
});

for (const payload of [null, { procnotices: [{}] }, { total: 2, procnotices: PAYLOAD.procnotices }]) {
  test(`missing/malformed/partial provider data cannot clear a usable source: ${JSON.stringify(payload)}`, async t => {
    const f = fixture(t);
    await f.run();
    f.state.now += 60 * 60_000;
    f.state.payload = payload;
    await f.run();
    assert.equal((await f.rpc()).total, 1);
    assert.equal(f.read(SOURCE_META).sourceState, 'stale');
    assert.equal(f.sourceHealth().status, 'OK');
    assert.equal(f.read(SOURCE_META).fetchedAt, NOW);
  });
}

test('confirmed empty clears old data, and a subsequent failure stays distinct from empty success', async t => {
  const f = fixture(t);
  await f.run();
  f.state.now += 30 * 60_000;
  f.state.payload = { total: '0', procnotices: {} };
  await f.run();
  assert.equal((await f.rpc()).total, 0);
  assert.equal(f.read(SOURCE_META).sourceState, 'ok');
  const emptyAt = f.state.now;
  f.state.now += 30 * 60_000;
  f.state.mode = '500';
  await f.run();
  assert.equal(f.read(SOURCE_META).confirmedEmpty, true);
  assert.equal(f.read(SOURCE_META).sourceState, 'error');
  assert.equal(f.read(SOURCE_META).fetchedAt, emptyAt);
  assert.equal(f.sourceHealth().status, 'OK', 'a verified empty result is still true inside the 3-day budget');
  f.state.now = emptyAt + 3 * 24 * 60 * 60_000 + 60_000;
  assert.notEqual(f.sourceHealth().status, 'OK', 'past the budget the failure warns again');
});

for (const scenario of ['expired-deadline', 'expired-source', 'missing', 'unusable', 'unknown-clock']) {
  test(`failed source does not retain ${scenario} data or borrow the aggregate success clock`, async t => {
    const f = fixture(t);
    await f.run();
    const snapshot = f.read(KEY);
    if (scenario === 'expired-deadline') snapshot.data.tenders[0].deadline = new Date(NOW + 1).toISOString();
    if (scenario === 'unusable') snapshot.data.tenders[0].officialUrl = 'https://untrusted.test/';
    if (scenario === 'unknown-clock') snapshot.data.sourceStatuses[0] = { source: 'world-bank', state: 'error', fetchedAt: new Date(NOW).toISOString() };
    f.values.set(KEY, JSON.stringify(snapshot));
    if (scenario === 'missing') f.values.delete(KEY);
    f.state.mode = '500';
    // Keep refreshing the aggregate through healthy siblings, while World Bank ages out.
    const daily = Array.from({ length: 3 }, (_, day) => (day + 1) * 24 * 60);
    for (const minutes of scenario === 'expired-source' ? daily : [60]) {
      f.state.now = NOW + minutes * 60_000;
      await f.run();
    }
    assert.equal((await f.rpc()).total, 0);
    assert.equal(f.read(SOURCE_META).sourceState, 'error');
    assert.equal(f.read(SOURCE_META).fetchedAt, ['missing', 'unknown-clock'].includes(scenario) ? 0 : NOW);
    assert.notEqual(f.sourceHealth().status, 'OK');
  });
}

test('expired Redis canonical is unavailable at the actual reader', async t => {
  const f = fixture(t);
  await f.run();
  // The canonical snapshot's TTL is four days (CACHE_TTL_SECONDS).
  f.state.now += (4 * 24 * 60 + 1) * 60_000;
  assert.equal((await f.rpc()).availability, 'unavailable');
});

test('an initial all-source failure writes actionable source health without canonical or completion success', async t => {
  const f = fixture(t);
  f.state.mode = '500';
  f.state.siblingFailed = true;
  await f.run();
  assert.equal(f.read(KEY), null);
  assert.equal(f.read(COMPLETE), null);
  assert.equal(f.read(SOURCE_META).fetchedAt, 0);
  assert.equal(f.read(SOURCE_META).sourceState, 'error');
  assert.equal((await f.rpc()).availability, 'unavailable');
  assert.notEqual(f.sourceHealth().status, 'OK');
  assert.equal(f.logs.some(line => line.includes('seed_complete')), false);
  assert.equal(f.receipts.length, 1);
  assert.equal(f.receipts[0].publication.state, 'unconfirmed');
  assert.equal(f.receipts[0].publication.publishedAt, null);
});

test('failed source-status write prevents a new aggregate completion attestation', async t => {
  const f = fixture(t);
  await f.run();
  const completed = f.read(COMPLETE);
  f.state.now += 60 * 60_000;
  f.state.rejectWrite = SOURCE_META;
  await assert.rejects(f.run(), /403|exit 1/);
  assert.deepEqual(f.read(COMPLETE), completed);
  assert.equal(f.receipts[0].publication.state, 'unconfirmed');
  assert.equal(f.receipts[1].publication.state, 'published');
  assert.equal(await readSectionFreshness({ canonicalKey: KEY, completionMetaKey: COMPLETE }, async key => f.read(key)), null);
});

test('a failed history write does not repeat provider calls or publish a new canonical value', async t => {
  const f = fixture(t);
  await f.run();
  const prior = f.read(KEY);
  f.state.now += 60 * 60_000;
  f.state.rejectWrite = TENDER_RECEIPTS_KEY;
  await assert.rejects(f.run(), /403/);
  assert.equal(f.state.attempts, 2);
  assert.deepEqual(f.read(KEY), prior);
  assert.equal(f.receipts.length, 1);
});

test('a failed history write cannot hide all-source failure from source health', async t => {
  const f = fixture(t);
  f.state.mode = '500';
  f.state.siblingFailed = true;
  f.state.rejectWrite = TENDER_RECEIPTS_KEY;
  await assert.rejects(f.run(), /exit 75/);
  assert.equal(f.read(SOURCE_META)?.sourceState, 'error');
  assert.equal(f.state.attempts, 3, 'only the existing World Bank request retry budget is used');
  assert.equal(f.read(KEY), null);
});

test('a failed canonical read cannot publish an aggregate that silently drops retained World Bank data', async t => {
  const f = fixture(t);
  await f.run();
  const prior = f.read(KEY);
  const completed = f.read(COMPLETE);
  f.state.now += 60 * 60_000;
  f.state.mode = '500';
  f.state.rejectRead = true;
  await assert.rejects(f.run(), /exit 75/);
  assert.deepEqual(f.read(KEY), prior);
  assert.deepEqual(f.read(COMPLETE), completed);
  assert.equal(f.state.attempts, 1, 'failed cache dependency must stop before provider requests');
  assert.equal(f.state.siblingCalls, 1);
});
