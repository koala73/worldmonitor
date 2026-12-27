import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { cachedFetchJson } from '../server/_shared/redis';
import {
  CHINA_DECISION_SIGNALS_RPC_TTL_SECONDS,
  getChinaDecisionSignals,
} from '../server/worldmonitor/intelligence/v1/get-china-decision-signals';
import { buildOfficialChinaMacroFixture } from './helpers/china-macro-fixture.mjs';

const ANSWER_KEY = 'intelligence:china-decision-signals:rpc:v1';
const POLICY_KEY = 'china:policy-events:v1';
const CROSS_STRAIT_KEY = 'military:cross-strait-activity:v1';
const CORRIDOR_KEY = 'supply_chain:china-corridor-control-towers:v1';
const NOWCAST_KEY = 'economic:china:activity-nowcast:v2';

const staleProvenance = (
  JSON.parse(readFileSync(
    new URL('./fixtures/decision-signal-provenance/positive.json', import.meta.url),
    'utf8',
  )) as Array<{ id: string; provenance: { claims: Record<string, unknown> } }>
).find((fixture) => fixture.id === 'corridor-stale-content')!.provenance;
const provenance = structuredClone(staleProvenance);
(provenance.claims.content_freshness as { value: { state: string } }).value.state = 'current';

function sourceStore(macro: unknown): Map<string, string> {
  return new Map(Object.entries({
    'economic:china:macro:v2': macro,
    [POLICY_KEY]: {
      agencies: { mofcom: { status: 'ok' } },
      events: [{ title: 'Notice', supersession: { state: 'current' }, provenance }],
      padding: 'p'.repeat(200_000),
    },
    [CROSS_STRAIT_KEY]: {
      status: 'healthy',
      observations: [{ summary: 'Aircraft reported', provenance }],
      padding: 'c'.repeat(200_000),
    },
    'market:china:corporate-disclosures:v1': { status: 'healthy', events: [] },
    [CORRIDOR_KEY]: {
      generatedAt: new Date().toISOString(),
      corridors: [{
        id: 'shanghai-export',
        name: 'Shanghai export corridor',
        availability: 'available',
        conditions: [{ family: 'port', availability: 'stale', summary: 'Port calls low', provenance }],
      }],
    },
    [NOWCAST_KEY]: {
      methodVersion: 'china-activity-nowcast/v1',
      evaluatedAt: '2026-07-26T11:00:00Z',
      comparisonWindow: { endsAt: '2026-07-26T11:00:00Z' },
      state: 'agreement',
      official: { provenance },
      contributions: [{ included: true, observationId: 'corridor:port' }],
      confidence: { level: 'high' },
    },
  }).map(([key, value]) => [key, JSON.stringify(value)]));
}

const savedEnv = { ...process.env };
const savedFetch = globalThis.fetch;
const ctx = {
  request: new Request('https://api.worldmonitor.app/api/intelligence/v1/get-china-decision-signals'),
  pathParams: {},
  headers: {},
} as never;

let macro: unknown;
let store: Map<string, string>;
let readBytes: number;
let failKeys: Set<string>;
let onRequest: (keys: string[], write: boolean) => Promise<void> | void;
let ttls: Map<string, number>;
let reads: string[];

beforeEach(async () => {
  macro ??= await buildOfficialChinaMacroFixture(Date.now());
  store = sourceStore(macro);
  readBytes = 0;
  failKeys = new Set();
  onRequest = () => {};
  ttls = new Map();
  reads = [];
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
  delete process.env.LOCAL_API_MODE;
  delete process.env.VERCEL_ENV;
  const run = (command: string[]) => {
    const [op, key = ''] = command;
    if (failKeys.has(key)) return { error: 'ERR injected' };
    if (op === 'GET') {
      reads.push(key);
      return { result: store.get(key) ?? null };
    }
    if (op === 'SET') {
      store.set(key, command[2]!);
      ttls.set(key, Number(command[4]));
      return { result: 'OK' };
    }
    return { result: op === 'LRANGE' ? [] : 1 };
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    let commands: string[][];
    let single = true;
    if (pathname.startsWith('/get/')) {
      commands = [['GET', decodeURIComponent(pathname.slice(5))]];
    } else {
      const body = JSON.parse(String(init?.body));
      single = !Array.isArray(body[0]);
      commands = single ? [body] : body;
    }
    await onRequest(commands.map((command) => command[1]!), commands[0]![0] === 'SET');
    const results = commands.map(run);
    const text = JSON.stringify(single ? results[0] : results);
    if (commands[0]![0] === 'GET') readBytes += text.length;
    return new Response(text);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  process.env = { ...savedEnv };
});

const call = () => getChinaDecisionSignals(ctx, {});
// Corporate is unavailable only because the market is quiet, which may be stored.
const healthyStates = ['partial', 'available', 'available', 'unavailable', 'available', 'available'];
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const policyReads = () => reads.filter((key) => key === POLICY_KEY).length;

describe('China decision-signal answer cache', () => {
  it('serves a repeat request from one small read with an identical body', async () => {
    const first = await call();
    await settle();
    const composedBytes = readBytes;
    readBytes = 0;
    reads = [];

    const second = await call();
    assert.deepEqual(second, first, 'body and compose time are unchanged');
    assert.deepEqual(reads, [ANSWER_KEY]);
    assert.ok(readBytes * 10 < composedBytes, `${readBytes} vs ${composedBytes} bytes`);
  });

  it('expires early enough that the CDN copy stays inside the 15-minute seeder cadence', async () => {
    await call();
    await settle();
    assert.equal(ttls.get(ANSWER_KEY), CHINA_DECISION_SIGNALS_RPC_TTL_SECONDS);

    const gateway = readFileSync(new URL('../server/gateway.ts', import.meta.url), 'utf8');
    assert.match(gateway, /'\/api\/intelligence\/v1\/get-china-decision-signals': 'fast'/);
    const cdnSeconds = Number(/TIER_CDN_CACHE[\s\S]*?fast: 'public, s-maxage=(\d+)/.exec(gateway)?.[1]);
    assert.ok(cdnSeconds + CHINA_DECISION_SIGNALS_RPC_TTL_SECONDS < 15 * 60);
  });

  it('adds one Redis request, the answer lookup, to a compose', async () => {
    let requests = 0;
    onRequest = (keys) => { if (keys[0] !== ANSWER_KEY) requests += 1; };
    await call();
    await settle();
    assert.equal(requests, 4, 'sources, macro, corridor and nowcast, one request each');
  });

  it('stores nothing after a partly failed read that leaves every group populated', async () => {
    // The release calendar feeds no decision group, so only the read signal
    // can keep this answer out of the cache.
    failKeys = new Set(['economic:china:release-calendar:v1']);
    const answer = JSON.parse((await call()).payloadJson);
    await settle();
    assert.equal(answer.groups[0].state, 'partial');
    assert.equal(store.has(ANSWER_KEY), false);

    failKeys = new Set();
    await call();
    await settle();
    assert.equal(store.has(ANSWER_KEY), true, 'the next clean answer is stored');
  });

  it('does not store an answer with a stale group', async () => {
    const policy = JSON.parse(store.get(POLICY_KEY)!);
    policy.events[0].provenance = staleProvenance;
    store.set(POLICY_KEY, JSON.stringify(policy));
    const answer = JSON.parse((await call()).payloadJson);
    await settle();
    assert.equal(answer.groups[1].state, 'stale');
    assert.equal(store.has(ANSWER_KEY), false);
  });

  for (const [name, key] of [['corridor', CORRIDOR_KEY], ['nowcast', NOWCAST_KEY]] as const) {
    for (const lookup of ['missing', 'unreadable'] as const) {
      it(`does not store an answer built on another caller's ${name} when the cached one is ${lookup}`, async () => {
        // The other caller may have hit failed reads this request cannot see.
        const value = store.get(key)!;
        store.delete(key);
        if (lookup === 'unreadable') failKeys = new Set([key]);
        let finish = (_: unknown) => {};
        const shared = cachedFetchJson(key, 300, () => new Promise<object>((resolve) => {
          finish = resolve as typeof finish;
        }));
        const pending = call();
        await new Promise((resolve) => setTimeout(resolve, 20));
        finish(JSON.parse(value));
        const answer = JSON.parse((await pending).payloadJson);
        await shared;
        await settle();
        assert.deepEqual(answer.groups.map((group: { state: string }) => group.state), healthyStates);
        assert.equal(store.has(ANSWER_KEY), false);

        failKeys = new Set();
        if (lookup === 'unreadable') {
          // The process still holds the other caller's result for 30 seconds.
          store.delete(key);
          await call();
          await settle();
          assert.equal(store.has(ANSWER_KEY), false, 'a local copy is not a proven read');
        }
        store.set(key, value);
        await call();
        await settle();
        assert.equal(store.has(ANSWER_KEY), true, 'stored once the nested cache is readable');
      });
    }
  }

  it('does not store an answer whose source snapshot is missing, then recovers at once', async () => {
    const policy = store.get(POLICY_KEY)!;
    store.delete(POLICY_KEY);
    const degraded = JSON.parse((await call()).payloadJson);
    await settle();
    assert.equal(degraded.groups[1].state, 'unavailable');
    assert.equal(store.has(ANSWER_KEY), false);

    store.set(POLICY_KEY, policy);
    const recovered = JSON.parse((await call()).payloadJson);
    assert.notEqual(recovered.groups[1].state, 'unavailable');
  });

  it('ignores a malformed stored answer', async () => {
    store.set(ANSWER_KEY, JSON.stringify({ groups: [] }));
    const answer = JSON.parse((await call()).payloadJson);
    assert.equal(answer.groups.length, 6);
  });

  it('answers normally when the answer key cannot be read or written', async () => {
    failKeys = new Set([ANSWER_KEY]);
    for (let round = 1; round <= 2; round += 1) {
      const answer = JSON.parse((await call()).payloadJson);
      await settle();
      assert.notEqual(answer.groups[1].state, 'unavailable');
      assert.equal(policyReads(), round, 'an outage recomposes, as before');
    }
  });

  it('composes soon after the answer lookup stalls', async () => {
    let releaseLookups = () => {};
    const stalled = new Promise<void>((resolve) => { releaseLookups = resolve; });
    onRequest = (keys, write) => (!write && keys[0] === ANSWER_KEY
      ? stalled
      : new Promise((resolve) => setTimeout(resolve, 5)));
    const answer = await Promise.race([
      call(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('source reads waited for the stalled lookup')), 900).unref();
      }),
    ]).finally(releaseLookups);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(policyReads(), 1);
    assert.deepEqual(JSON.parse(answer.payloadJson).groups.map((group: { state: string }) => group.state), healthyStates);
    assert.equal(store.has(ANSWER_KEY), false, 'an untracked compose is not stored');
  });

  it('answers later callers while an earlier compose never settles', async () => {
    let release = () => {};
    let hung = false;
    onRequest = (keys) => {
      if (hung || !keys.includes(POLICY_KEY)) return;
      hung = true;
      return new Promise((resolve) => { release = resolve; });
    };
    const stuck = call();
    await settle();
    assert.equal(hung, true);
    const later = await Promise.race([
      call(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('a later caller waited for the stuck compose')), 900).unref();
      }),
    ]).finally(() => release());
    assert.deepEqual(JSON.parse(later.payloadJson).groups.map((group: { state: string }) => group.state), healthyStates);
    await stuck;
    await settle();
  });

  it('merges the corridor work as before once the answer lookup stalls', async () => {
    // Unmerged, a full Redis stall takes 5 s longer and nears the 25 s Edge limit.
    store.delete(CORRIDOR_KEY);
    store.delete(NOWCAST_KEY);
    let releaseLookup = () => {};
    const stalled = new Promise<void>((resolve) => { releaseLookup = resolve; });
    onRequest = (keys, write) => {
      if (!write && keys[0] === ANSWER_KEY) return stalled;
    };
    // The merge needs both callers to start in the same millisecond. Ten minutes
    // on, the copies earlier tests left in this process have expired.
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 600_000 });
    try {
      await call();
    } finally {
      mock.timers.reset();
      releaseLookup();
    }
    await settle();
    assert.equal(reads.filter((key) => key === CORRIDOR_KEY).length, 1);
  });

  it('does not hold the response for a stalled write', async () => {
    let release = () => {};
    onRequest = (keys, write) => {
      if (write && keys[0] === ANSWER_KEY) return new Promise((resolve) => { release = resolve; });
    };
    const answer = await Promise.race([
      call(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('response waited for the cache write')), 1_000).unref();
      }),
    ]);
    release();
    assert.equal(JSON.parse(answer.payloadJson).groups.length, 6);
  });
});
