import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { nextChinaDecisionCoverageFailure } from '../scripts/seed-china-decision-signals.mjs';
import { getCachedJsonBatch } from '../server/_shared/redis';
import { getChinaActivityNowcast } from '../server/worldmonitor/economic/v1/get-china-activity-nowcast';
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
const HISTORY_KEY = 'economic:china:corridor-directional-history:v1';
const NO2_KEY = 'economic:no2-activity:v1';

const provenance = (
  JSON.parse(readFileSync(
    new URL('./fixtures/decision-signal-provenance/positive.json', import.meta.url),
    'utf8',
  )) as Array<{ id: string; provenance: Record<string, unknown> }>
).find((fixture) => fixture.id === 'corridor-stale-content')!.provenance;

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
    const ageMs = (cdnSeconds + CHINA_DECISION_SIGNALS_RPC_TTL_SECONDS) * 1_000;
    assert.ok(ageMs < 15 * 60_000);

    // A partial answer older than the previous seed write loses the seeder's
    // last-success clock, and with it the health grace period.
    const now = Date.now();
    const previousRun = now - 15 * 60_000;
    const partial = { generatedAt: new Date(now - ageMs).toISOString(), groups: [{ state: 'stale' }] };
    assert.deepEqual(
      nextChinaDecisionCoverageFailure(
        partial,
        { fetchedAt: previousRun, lastDecisionCoverageSuccessAt: previousRun },
        now,
      ),
      { lastDecisionCoverageSuccessAt: previousRun },
    );
  });

  it('shares one compose between concurrent callers', async () => {
    onRequest = () => new Promise((resolve) => setTimeout(resolve, 5));
    const answers = await Promise.all(Array.from({ length: 20 }, call));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(policyReads(), 1);
    assert.equal(new Set(answers.map((answer) => answer.payloadJson)).size, 1);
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

  for (const [name, key] of [
    ['macro', 'economic:china:macro:v2'],
    ['corridor', 'aviation:delays-bootstrap:v2'],
    ['market', NO2_KEY],
    ['corridor history', HISTORY_KEY],
  ] as const) {
    it(`the nowcast reports a failed ${name} read to its caller`, async () => {
      store.delete(CORRIDOR_KEY);
      store.delete(NOWCAST_KEY);
      const failures = async () => {
        let count = 0;
        const onReadError = () => { count += 1; };
        await getChinaActivityNowcast(
          ctx,
          {},
          (keys, raw) => getCachedJsonBatch(keys, raw, onReadError),
          onReadError,
        );
        store.delete(CORRIDOR_KEY);
        store.delete(NOWCAST_KEY);
        return count;
      };
      assert.equal(await failures(), 0);
      failKeys = new Set([key]);
      assert.ok(await failures() > 0);
    });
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
