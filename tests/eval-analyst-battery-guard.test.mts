import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_ROUTER_PROMPT_MARK,
  createEvalFetchGuard,
  fieldHit,
} from '../scripts/lib/eval-analyst-redis-guard.mts';

describe('eval-analyst-battery read-only Redis guard (#12102)', () => {
  const REDIS_URL = 'https://prod-redis.upstash.io/';

  function makeStubbedGuard(opts: {
    dropKeys?: RegExp | null;
    isBaseline?: () => boolean;
    onRealFetch?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  } = {}) {
    const forwarded: Array<{ url: string; method: string; body: string }> = [];
    const realFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const body = init?.body !== undefined ? String(init.body) : '';
      forwarded.push({ url, method, body });
      if (opts.onRealFetch) return opts.onRealFetch(url, init);
      return new Response(JSON.stringify({ result: 'LIVE' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const guard = createEvalFetchGuard({
      redisUrl: REDIS_URL,
      realFetch,
      dropKeys: opts.dropKeys ?? null,
      isBaseline: opts.isBaseline,
    });
    return { guard, forwarded };
  }

  it('matches Redis origin across trailing slash, uppercase host, explicit :443, and dot segments', async () => {
    const { guard, forwarded } = makeStubbedGuard();

    // All of these must be intercepted and blocked — never forwarded to prod Redis.
    await guard.fetch('https://PROD-REDIS.UPSTASH.IO/set/foo/bar', { method: 'POST' });
    await guard.fetch('https://prod-redis.upstash.io:443/del/foo', { method: 'POST' });
    await guard.fetch('https://prod-redis.upstash.io/get/../set/foo/bar', { method: 'GET' });
    await guard.fetch('https://prod-redis.upstash.io/get/foo', { method: 'POST' });
    await guard.fetch('https://prod-redis.upstash.io/pipeline', {
      method: 'POST',
      body: JSON.stringify([['GET', 'a'], ['SET', 'b', '1']]),
    });
    await guard.fetch('https://prod-redis.upstash.io/', {
      method: 'POST',
      body: JSON.stringify(['INCR', 'quota:user']),
    });

    assert.equal(forwarded.length, 0, 'no write or malformed Redis request may reach production');
    assert.equal(guard.getStats().blockedWrites, 6);

    // Valid read with explicit :443 and uppercase host IS forwarded.
    const res = await guard.fetch('https://PROD-REDIS.UPSTASH.IO:443/get/weather%3Aalerts%3Av1');
    assert.equal(((await res.json()) as { result: string }).result, 'LIVE');
    assert.equal(forwarded.length, 1);
  });

  it('fails closed on invalid JSON, empty command arrays, or unparseable URLs', async () => {
    const { guard, forwarded } = makeStubbedGuard();

    await guard.fetch('https://prod-redis.upstash.io/', { method: 'POST', body: '{bad json' });
    await guard.fetch('https://prod-redis.upstash.io/pipeline', { method: 'POST', body: '[]' });
    await guard.fetch('not-a-valid-url');

    assert.equal(forwarded.length, 0);
    assert.equal(guard.getStats().blockedWrites, 3);
  });

  it('synthesizes 1 for blocked INCR/EXPIRE/DECR and null for SET', async () => {
    const { guard } = makeStubbedGuard();

    const single = await guard.fetch('https://prod-redis.upstash.io/', {
      method: 'POST',
      body: JSON.stringify(['INCR', 'quota:daily']),
    });
    assert.deepEqual(await single.json(), { result: 1 });

    const batch = await guard.fetch('https://prod-redis.upstash.io/pipeline', {
      method: 'POST',
      body: JSON.stringify([['INCR', 'k'], ['EXPIRE', 'k', '60'], ['SET', 'x', 'y']]),
    });
    assert.deepEqual(await batch.json(), [{ result: 1 }, { result: 1 }, { result: null }]);
  });

  it('applies --drop-keys and route-cache misses across /get/, POST /, POST /pipeline, and MGET', async () => {
    const { guard, forwarded } = makeStubbedGuard({
      dropKeys: /shipping:v2/,
      onRealFetch: (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '[]')) as unknown[];
        if (Array.isArray(body[0])) {
          // Pipeline with only the kept GET and kept MGET key.
          return new Response(
            JSON.stringify([{ result: '"stress-payload"' }, { result: ['"kept-mget"'] }]),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ result: '"ok"' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    // 1. Single-key REST GET drop
    const r1 = await guard.fetch('https://prod-redis.upstash.io/get/supply_chain%3Ashipping%3Av2');
    assert.deepEqual(await r1.json(), { result: null });

    // 2. Single-command POST / drop
    const r2 = await guard.fetch('https://prod-redis.upstash.io/', {
      method: 'POST',
      body: JSON.stringify(['GET', 'supply_chain:shipping:v2']),
    });
    assert.deepEqual(await r2.json(), { result: null });

    // 3. Mixed POST /pipeline: dropped GET + kept GET + route-cache GET + partial MGET
    const r3 = await guard.fetch('https://prod-redis.upstash.io/pipeline', {
      method: 'POST',
      body: JSON.stringify([
        ['GET', 'supply_chain:shipping:v2'],
        ['GET', 'supply_chain:shipping_stress:v1'],
        ['GET', 'chat-analyst:data-route:v1:abc:def'],
        ['MGET', 'supply_chain:shipping:v2', 'other:key:v1'],
      ]),
    });
    assert.deepEqual(await r3.json(), [
      { result: null },
      { result: '"stress-payload"' },
      { result: null },
      { result: [null, '"kept-mget"'] },
    ]);

    assert.equal(forwarded.length, 1);
    assert.deepEqual(JSON.parse(forwarded[0]!.body), [
      ['GET', 'supply_chain:shipping_stress:v1'],
      ['MGET', 'other:key:v1'],
    ]);
    assert.equal(guard.getStats().droppedReads, 4);
    assert.equal(guard.getStats().blockedWrites, 0);
  });

  it('holds a read of a --stall-keys key, alone or in a pipeline, and still forwards it', async () => {
    const forwarded: string[] = [];
    const realFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      forwarded.push(String(init?.body ?? (input instanceof Request ? input.url : String(input))));
      return new Response(JSON.stringify(init?.body ? [{ result: '"live"' }] : { result: '"live"' }), { status: 200 });
    }) as typeof fetch;
    const guard = createEvalFetchGuard({ redisUrl: REDIS_URL, realFetch, stallKeys: /energy:shock:/, stallMs: 40 });
    const timed = async (run: () => Promise<Response>) => {
      const started = performance.now();
      const res = await run();
      return { ms: performance.now() - started, body: await res.json() };
    };

    const single = await timed(() => guard.fetch('https://prod-redis.upstash.io/get/energy%3Ashock%3Av2%3AJP'));
    assert.ok(single.ms >= 35, `single read held ${single.ms} ms`);
    assert.deepEqual(single.body, { result: '"live"' });
    const pipeline = await timed(() => guard.fetch('https://prod-redis.upstash.io/pipeline', { method: 'POST', body: JSON.stringify([['GET', 'energy:shock:v2:JP']]) }));
    assert.ok(pipeline.ms >= 35, `pipeline read held ${pipeline.ms} ms`);
    const other = await timed(() => guard.fetch('https://prod-redis.upstash.io/get/market%3Acot%3Av1'));
    assert.ok(other.ms < 35, `an unmatched read was held ${other.ms} ms`);
    assert.equal(forwarded.length, 3);
    assert.equal(guard.getStats().stalledReads, 2);
  });

  it('tracks ok router call latencies separately from failed/aborted calls and ignores baseline calls', async () => {
    let baseline = false;
    let call = 0;
    const { guard } = makeStubbedGuard({
      isBaseline: () => baseline,
      onRealFetch: async () => {
        call += 1;
        if (call === 1) return new Response('{"ok":true}', { status: 200 });
        if (call === 2) return new Response('unavailable', { status: 503 });
        if (call === 3) throw new Error('aborted');
        return new Response('{"ok":true}', { status: 200 });
      },
    });

    const body = JSON.stringify({ messages: [{ role: 'system', content: DEFAULT_ROUTER_PROMPT_MARK }] });
    await guard.fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body });
    await guard.fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body });
    await assert.rejects(() =>
      guard.fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body }),
    );
    baseline = true;
    await guard.fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body });

    const stats = guard.getStats();
    assert.equal(stats.routerCallMs.length, 1, 'only the single non-baseline 200 call records latency');
    assert.equal(stats.routerCallErrors, 2, '503 and thrown fetch count as router errors');
  });

  it('matches battery fixed-field specs including pipe alternatives and (?i) case-insensitivity', () => {
    assert.equal(fieldHit({ markets: 'Brent Crude: $82.40' }, { markets: '(?i)brent' }), true);
    assert.equal(fieldHit({ crypto: 'Bitcoin $95,000' }, { markets: '(?i)bitcoin' }), false);
    assert.equal(fieldHit({ crypto: 'Bitcoin $95,000' }, { 'markets|crypto': '(?i)bitcoin' }), true);
  });
});
