import assert from 'node:assert/strict';
import test, { describe, it } from 'node:test';
import {
  API_KEY_CREATE_ATTEMPT_TIMEOUT_MS,
  API_KEY_CREATE_MAX_RETRY_DELAY_MS,
  API_KEY_CREATE_RETRY_DELAY_MS,
  generateKey,
  postCreateApiKey,
  type ApiKeyCreateTransportDeps,
} from '../src/services/api-keys.ts';

test('generateKey produces distinct, high-entropy keys', () => {
  const keys = new Set<string>();
  for (let i = 0; i < 100; i++) {
    const key = generateKey();
    assert.match(key, /^wm_[0-9a-f]{40}$/);
    keys.add(key);
  }
  // If getRandomValues is replaced with fill(0), every key becomes identical.
  assert.equal(keys.size, 100, 'expected 100 unique keys');
});

describe('postCreateApiKey failover and retry transport', () => {
  const payload = { name: 'prod-bot', keyPrefix: 'wm_12345', keyHash: 'a'.repeat(64) };
  const primary = '/api/user-api-keys';
  const fallback = 'https://www.worldmonitor.app/api/user-api-keys';

  function makeDeps(
    handler: (url: string, init: RequestInit, callIndex: number) => Promise<Response>,
    beforeRetry?: () => void,
  ) {
    const calls: Array<{ url: string; body: string; signal: AbortSignal | null | undefined }> = [];
    const delays: number[] = [];
    const timeouts: number[] = [];
    const deps: ApiKeyCreateTransportDeps = {
      fetch: async (url, init) => {
        const idx = calls.length;
        calls.push({ url, body: String(init.body ?? ''), signal: init.signal });
        return handler(url, init, idx);
      },
      delay: async (ms) => { delays.push(ms); },
      createTimeoutSignal: (ms) => {
        timeouts.push(ms);
        return new AbortController().signal;
      },
      beforeRetry,
    };
    return { deps, calls, delays, timeouts };
  }

  for (const [label, firstResponse] of [
    ['HTML 403 challenge', () => new Response('<html>Blocked</html>', { status: 403, headers: { 'Content-Type': 'text/html' } })],
    ['Cloudflare agent_request_blocked 403', () => Response.json({ error: 'Forbidden', code: 'agent_request_blocked' }, { status: 403 })],
    ['HTML 502 gateway page', () => new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } })],
    ['HTML 520 Cloudflare error', () => new Response('<html>Origin Error</html>', { status: 520, headers: { 'Content-Type': 'text/html' } })],
  ] as const) {
    it(`fails over immediately to same-origin fallback on ${label}`, async () => {
      const { deps, calls, delays, timeouts } = makeDeps(async (_url, _init, idx) => (
        idx === 0
          ? firstResponse()
          : Response.json({ id: 'key_1', name: 'prod-bot', keyPrefix: 'wm_12345' }, { status: 200 })
      ));

      const { response, result } = await postCreateApiKey(deps, {
        url: primary,
        fallbackUrl: fallback,
        token: 'tok',
        payload,
      });

      assert.equal(response.status, 200);
      assert.deepEqual(result, { id: 'key_1', name: 'prod-bot', keyPrefix: 'wm_12345' });
      assert.deepEqual(calls.map((c) => c.url), [primary, fallback]);
      assert.equal(calls[0]!.body, calls[1]!.body, 'retry must send the exact same keyHash payload');
      assert.notEqual(calls[0]!.signal, calls[1]!.signal, 'each attempt needs a fresh timeout signal');
      assert.deepEqual(timeouts, [API_KEY_CREATE_ATTEMPT_TIMEOUT_MS, API_KEY_CREATE_ATTEMPT_TIMEOUT_MS]);
      assert.deepEqual(delays, []);
    });
  }

  it('fails over immediately on a fast network error when fallbackUrl is set', async () => {
    const { deps, calls, delays } = makeDeps(async (_url, _init, idx) => {
      if (idx === 0) throw new TypeError('Failed to fetch');
      return Response.json({ id: 'key_2', name: 'prod-bot', keyPrefix: 'wm_12345' }, { status: 200 });
    });

    const { response } = await postCreateApiKey(deps, {
      url: primary,
      fallbackUrl: fallback,
      token: 'tok',
      payload,
    });

    assert.equal(response.status, 200);
    assert.deepEqual(calls.map((c) => c.url), [primary, fallback]);
    assert.deepEqual(delays, []);
  });

  it('retries once with clamped Retry-After delay on structured 503 service_unavailable', async () => {
    const { deps, calls, delays } = makeDeps(async (_url, _init, idx) => (
      idx === 0
        ? Response.json({ error: 'service_unavailable' }, { status: 503, headers: { 'Retry-After': '30' } })
        : Response.json({ id: 'key_3', name: 'prod-bot', keyPrefix: 'wm_12345' }, { status: 200 })
    ));

    const { response } = await postCreateApiKey(deps, {
      url: primary,
      fallbackUrl: fallback,
      token: 'tok',
      payload,
    });

    assert.equal(response.status, 200);
    assert.deepEqual(calls.map((c) => c.url), [primary, fallback]);
    assert.deepEqual(delays, [API_KEY_CREATE_MAX_RETRY_DELAY_MS]);
  });

  it('uses default retry delay when Retry-After is absent on structured 503', async () => {
    const { deps, calls, delays } = makeDeps(async (_url, _init, idx) => (
      idx === 0
        ? Response.json({ error: 'service_unavailable' }, { status: 503 })
        : Response.json({ id: 'key_4', name: 'prod-bot', keyPrefix: 'wm_12345' }, { status: 200 })
    ));

    const { response } = await postCreateApiKey(deps, {
      url: primary,
      token: 'tok',
      payload,
    });

    assert.equal(response.status, 200);
    assert.deepEqual(calls.map((c) => c.url), [primary, primary]);
    assert.deepEqual(delays, [API_KEY_CREATE_RETRY_DELAY_MS]);
  });

  for (const [label, status, body, headers] of [
    ['application 403 API_ACCESS_REQUIRED', 403, { error: 'API_ACCESS_REQUIRED' }, undefined],
    ['application 403 ACCOUNT_DELETION_IN_PROGRESS', 403, { error: 'ACCOUNT_DELETION_IN_PROGRESS' }, undefined],
    ['401 unauthenticated', 401, { error: 'unauthenticated' }, undefined],
    ['409 KEY_LIMIT_REACHED', 409, { error: 'KEY_LIMIT_REACHED' }, undefined],
    ['429 Too many requests', 429, { error: 'Too many requests' }, undefined],
    ['503 with X-Billing-Verification (already retried by fetch wrapper)', 503, { error: 'Verification unavailable' }, { 'X-Billing-Verification': 'entitlement_verification_unavailable' }],
  ] as const) {
    it(`does not retry or fail over on ${label}`, async () => {
      const { deps, calls, delays } = makeDeps(async () => Response.json(body, { status, headers }));

      const { response, result } = await postCreateApiKey(deps, {
        url: primary,
        fallbackUrl: fallback,
        token: 'tok',
        payload,
      });

      assert.equal(response.status, status);
      assert.deepEqual(result, body);
      assert.equal(calls.length, 1);
      assert.deepEqual(delays, []);
    });
  }

  for (const name of ['TimeoutError', 'AbortError'] as const) {
    it(`does not retry when the first attempt rejects with ${name}`, async () => {
      const { deps, calls, delays } = makeDeps(async () => {
        const err = new Error('timed out');
        err.name = name;
        throw err;
      });

      await assert.rejects(
        postCreateApiKey(deps, { url: primary, fallbackUrl: fallback, token: 'tok', payload }),
        (err: unknown) => (err as Error)?.name === name,
      );
      assert.equal(calls.length, 1);
      assert.deepEqual(delays, []);
    });

    it(`does not retry when reading a 502 response body rejects with ${name}`, async () => {
      const { deps, calls, delays } = makeDeps(async () => ({
        ok: false,
        status: 502,
        headers: new Headers(),
        json: async () => {
          const err = new Error('body read aborted');
          err.name = name;
          throw err;
        },
      } as unknown as Response));

      await assert.rejects(
        postCreateApiKey(deps, { url: primary, fallbackUrl: fallback, token: 'tok', payload }),
        (err: unknown) => (err as Error)?.name === name,
      );
      assert.equal(calls.length, 1);
      assert.deepEqual(delays, []);
    });
  }

  it('aborts retry when beforeRetry rejects (account switched mid-operation)', async () => {
    let checks = 0;
    const { deps, calls } = makeDeps(
      async () => new Response('<html>502</html>', { status: 502 }),
      () => {
        checks += 1;
        throw new Error('Account changed while creating the API key. Try again.');
      },
    );

    await assert.rejects(
      postCreateApiKey(deps, { url: primary, fallbackUrl: fallback, token: 'tok', payload }),
      /Account changed/,
    );
    assert.equal(checks, 1);
    assert.equal(calls.length, 1, 'must not issue fallback request after account switch');
  });
});
