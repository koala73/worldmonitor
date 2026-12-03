import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { createDomainGateway } from '../server/gateway.ts';
import {
  GLOBAL_BLOCKED_MAX_ENTRIES,
  __globalBlockedMapForTest,
  __globalBlockedSizeForTest,
  __resetRateLimitForTest,
  checkRateLimit,
  isGlobalRateLimitDenialKnown,
} from '../server/_shared/rate-limit';
import { issueSessionToken } from '../api/_session.js';
import { isLimiterCommand } from './helpers/upstash-limiter-wire.mjs';

const SOURCE_PATH = '/api/news/v1/list-source-items';
const OTHER_PATH = '/api/test/v1/read';
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
let token: string;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(async () => {
  process.env.WM_SESSION_SECRET = 'gateway-overlap-test-secret-at-least-32-characters';
  process.env.UPSTASH_REDIS_REST_URL = 'https://overlap-redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture';
  delete process.env.USAGE_TELEMETRY;
  __resetRateLimitForTest();
  token = (await issueSessionToken()).token;
});

afterEach(() => {
  mock.timers.reset();
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  __resetRateLimitForTest();
});

function harness(path: string, handler: () => Promise<Response>) {
  __resetRateLimitForTest();
  const started = deferred<void>();
  const decision = deferred<boolean>();
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).hostname, 'overlap-redis.invalid');
    const commands = JSON.parse(String(init?.body)) as unknown[][];
    assert.ok(commands.every(command => isLimiterCommand(command)));
    started.resolve();
    const allowed = await decision.promise;
    return Response.json(commands.map(() => ({ result: [allowed ? 599 : -1, 600] })));
  };
  const gateway = createDomainGateway([{ method: 'GET', path, handler }]);
  const request = () => new Request(`https://www.worldmonitor.app${path}`, {
    headers: { Origin: 'https://www.worldmonitor.app', Cookie: `wm-session=${token}`, 'x-real-ip': '192.0.2.42' },
  });
  return { gateway, request, started, decision };
}

describe('gateway read-only cache handler / global limiter overlap', () => {
  it('starts an allowlisted handler before admission resolves and waits for both results', { timeout: 2_000 }, async () => {
    const handlerStarted = deferred<void>();
    const body = deferred<Response>();
    const h = harness(SOURCE_PATH, async () => {
      handlerStarted.resolve();
      return body.promise;
    });
    const pending = h.gateway(h.request());
    await h.started.promise;
    await handlerStarted.promise;
    let completed = false;
    void pending.then(() => { completed = true; });
    h.decision.resolve(true);
    await setImmediate();
    assert.equal(completed, false);
    body.resolve(Response.json({ items: [] }));
    const response = await pending;
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { items: [] });
    assert.equal(response.headers.get('Cache-Control'), 'private, max-age=300, stale-while-revalidate=60, stale-if-error=1800');
  });

  for (const rejects of [false, true]) {
    it(`preserves the limiter 429 and discards a ${rejects ? 'rejected' : 'successful'} handler`, async () => {
      let called = false;
      const h = harness(SOURCE_PATH, async () => {
        called = true;
        if (rejects) throw new Error('discard this rejection');
        return Response.json({ privateHandlerBody: true });
      });
      const pending = h.gateway(h.request());
      await h.started.promise;
      await setImmediate();
      assert.equal(called, true);
      h.decision.resolve(false);
      const response = await pending;
      assert.equal(response.status, 429);
      assert.ok(response.headers.has('Retry-After'));
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://www.worldmonitor.app');
      const limitedBody = await response.text();
      const control = harness(OTHER_PATH, async () => { throw new Error('limited control must not run'); });
      const baseline = control.gateway(control.request());
      await control.started.promise;
      control.decision.resolve(false);
      const baselineResponse = await baseline;
      assert.equal(limitedBody, await baselineResponse.text());
      for (const header of ['Cache-Control', 'Content-Type', 'Access-Control-Allow-Origin', 'RateLimit-Policy']) {
        assert.equal(response.headers.get(header), baselineResponse.headers.get(header));
      }
    });
  }

  it('retains the handler error boundary after admission succeeds', async () => {
    const h = harness(SOURCE_PATH, async () => { throw new Error('handler failed'); });
    const pending = h.gateway(h.request());
    await h.started.promise;
    h.decision.resolve(true);
    const response = await pending;
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { message: 'Internal server error' });
  });

  it('does not wait for discarded work or leak its late rejection', async () => {
    const finish = deferred<void>();
    const h = harness(SOURCE_PATH, async () => {
      await finish.promise;
      throw new Error('late discarded rejection');
    });
    const pending = h.gateway(h.request());
    await h.started.promise;
    h.decision.resolve(false);
    assert.equal((await pending).status, 429);
    finish.resolve();
    await setImmediate();
  });

  it('does not run the handler again for a caller this instance already denied', async () => {
    // Both requests in one 60 s limiter window: the denial is kept until it ends.
    mock.timers.enable({ apis: ['Date'], now: Math.floor(Date.now() / 60_000) * 60_000 + 30_000 });
    let calls = 0;
    const h = harness(SOURCE_PATH, async () => { calls += 1; return Response.json({}); });
    const limiterFetch = globalThis.fetch;
    let redisCalls = 0;
    globalThis.fetch = (async (input, init) => {
      redisCalls += 1;
      return limiterFetch(input, init);
    }) as typeof fetch;
    h.decision.resolve(false);
    assert.equal((await h.gateway(h.request())).status, 429);
    // The first denial is only learned from Redis, after the handler started.
    assert.equal(calls, 1);
    const repeat = await h.gateway(h.request());
    assert.equal(repeat.status, 429);
    assert.ok(repeat.headers.has('Retry-After'));
    assert.equal(calls, 1);
    assert.equal(redisCalls, 1);
  });

  it('does not run the handler for an unproven Cloudflare client IP', async () => {
    let called = false;
    process.env.CF_EDGE_PROOF_SECRET = 'overlap-edge-proof-secret';
    const h = harness(SOURCE_PATH, async () => { called = true; return Response.json({}); });
    const request = h.request();
    request.headers.set('cf-connecting-ip', '192.0.2.42');
    const response = await h.gateway(request);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('X-RateLimit-Mode'), 'edge-proof');
    assert.equal(called, false);
  });

  it('does not run the handler again for a caller denied by the fixed-window fallback', async () => {
    // A Redis that refuses Lua switches the limiter to INCR/EXPIRE/TTL, which
    // bypasses @upstash/ratelimit's denial cache.
    mock.timers.enable({ apis: ['Date'], now: Math.floor(Date.now() / 60_000) * 60_000 + 30_000 });
    __resetRateLimitForTest();
    let calls = 0;
    const commandsSeen: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const commands = JSON.parse(String(init?.body)) as unknown[][];
      commandsSeen.push(...commands.map(command => String(command[0]).toUpperCase()));
      if (commands.every(command => /^eval(sha)?$/i.test(String(command[0])))) {
        return Response.json(commands.map(() => ({ error: 'ERR Command not allowed: EVALSHA' })));
      }
      return Response.json([{ result: 601 }, { result: 0 }, { result: 30 }]);
    }) as typeof fetch;
    const gateway = createDomainGateway([{ method: 'GET', path: SOURCE_PATH, handler: async () => {
      calls += 1;
      return Response.json({});
    } }]);
    const request = () => new Request(`https://www.worldmonitor.app${SOURCE_PATH}`, {
      headers: { Origin: 'https://www.worldmonitor.app', Cookie: `wm-session=${token}`, 'x-real-ip': '192.0.2.42' },
    });
    assert.equal((await gateway(request())).status, 429);
    assert.ok(commandsSeen.includes('INCR'), 'fixture premise: the fixed-window fallback decided');
    assert.equal(calls, 1);
    const repeat = await gateway(request());
    assert.equal(repeat.status, 429);
    assert.equal(calls, 1);
  });

  it('bounds the memory when the SDK itself writes a denial', () => {
    __resetRateLimitForTest();
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    // Reach the Map the way @upstash/ratelimit does: through ephemeralCache.
    const sdkMap = __globalBlockedMapForTest();
    for (let n = 0; n < GLOBAL_BLOCKED_MAX_ENTRIES + 5; n += 1) sdkMap.set(`rl:sdk-${n}`, 2_000_000);
    assert.equal(__globalBlockedSizeForTest(), GLOBAL_BLOCKED_MAX_ENTRIES);
    assert.equal(sdkMap.has('rl:sdk-4'), false);
    assert.equal(sdkMap.has('rl:sdk-5'), true);
  });

  it('never lets a late denial shorten a live one, but lets a later one extend it', () => {
    __resetRateLimitForTest();
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const map = __globalBlockedMapForTest();
    map.set('rl:late', 1_060_000);
    map.set('rl:late', 1_000_001);
    assert.equal(map.get('rl:late'), 1_060_000, 'a stale reply cannot shorten the block');
    map.set('rl:late', 1_120_000);
    assert.equal(map.get('rl:late'), 1_120_000, 'a later reset extends it');
    mock.timers.tick(200_000);
    map.set('rl:late', 1_250_000);
    assert.equal(map.get('rl:late'), 1_250_000, 'an expired entry is replaced');
  });

  it('keeps the denied-caller memory bounded and drops expired entries', { timeout: 60_000 }, async () => {
    const start = Math.floor(Date.now() / 60_000) * 60_000 + 30_000;
    mock.timers.enable({ apis: ['Date'], now: start });
    __resetRateLimitForTest();
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const commands = JSON.parse(String(init?.body)) as unknown[][];
      if (commands.every(command => /^eval(sha)?$/i.test(String(command[0])))) {
        return Response.json(commands.map(() => ({ error: 'ERR Command not allowed: EVALSHA' })));
      }
      return Response.json([{ result: 601 }, { result: 0 }, { result: 30 }]);
    }) as typeof fetch;
    const caller = (n: number) => new Request('https://www.worldmonitor.app/x', {
      headers: { 'x-real-ip': `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}` },
    });
    const total = GLOBAL_BLOCKED_MAX_ENTRIES + 50;
    for (let n = 0; n < total; n += 1) {
      assert.equal((await checkRateLimit(caller(n), {}))?.status, 429);
    }
    // The clock is frozen, so nothing expired: exactly the oldest 50 were evicted.
    assert.equal(__globalBlockedSizeForTest(), GLOBAL_BLOCKED_MAX_ENTRIES);
    assert.equal(isGlobalRateLimitDenialKnown(caller(total - 1)), true, 'the newest denial is kept');
    assert.equal(isGlobalRateLimitDenialKnown(caller(49)), false, 'the 50 oldest denials are evicted');
    assert.equal(isGlobalRateLimitDenialKnown(caller(50)), true, 'the 51st oldest is kept');

    mock.timers.tick(30_000);
    assert.equal(isGlobalRateLimitDenialKnown(caller(total - 1)), true, 'still live at its reset, as the SDK treats it');
    mock.timers.tick(1);
    const before = __globalBlockedSizeForTest();
    assert.equal(isGlobalRateLimitDenialKnown(caller(total - 1)), false, 'expired once its window resets');
    assert.equal(__globalBlockedSizeForTest(), before - 1, 'an expired entry is removed when read');
  });

  for (const allowed of [false, true]) {
    it(`keeps non-allowlisted handlers behind the ${allowed ? 'allowing' : 'denying'} limiter`, async () => {
      let called = false;
      const h = harness(OTHER_PATH, async () => {
        called = true;
        return Response.json({ ok: true });
      });
      const pending = h.gateway(h.request());
      await h.started.promise;
      await setImmediate();
      assert.equal(called, false);
      h.decision.resolve(allowed);
      assert.equal((await pending).status, allowed ? 200 : 429);
      assert.equal(called, allowed);
    });
  }

  it('still gates an allowlisted handler on authentication', async () => {
    let called = false;
    const h = harness(SOURCE_PATH, async () => { called = true; return Response.json({}); });
    const response = await h.gateway(new Request(`https://www.worldmonitor.app${SOURCE_PATH}`));
    assert.equal(response.status, 401);
    assert.equal(called, false);
  });

  for (const allowed of [false, true]) {
    it(`waits for the global limiter before running an unauthenticated public=1 list-source-items request (${allowed ? 'allowed' : 'denied'})`, async () => {
      let called = false;
      const h = harness(SOURCE_PATH, async () => {
        called = true;
        return Response.json({ items: [] });
      });
      const publicUrl = `https://www.worldmonitor.app${SOURCE_PATH}?editions=full&category=europe&sources=Reuters&sources=zzz-unplaced&lang=en&public=1`;
      const pending = h.gateway(new Request(publicUrl, {
        headers: { Origin: 'https://www.worldmonitor.app', 'x-real-ip': '192.0.2.99' },
      }));
      await h.started.promise;
      await setImmediate();
      assert.equal(called, false, 'unauthenticated public=1 cache miss must not speculatively run handler before checkRateLimit');
      h.decision.resolve(allowed);
      const response = await pending;
      assert.equal(response.status, allowed ? 200 : 429);
      assert.equal(called, allowed);
    });
  }
});
