/**
 * Regression tests for the create-checkout transport (WORLDMONITOR-Q4).
 *
 * 8 of 9 "Checkout error: service_unavailable" events were Cloudflare-
 * emitted 502s (origin transient) on POST /api/create-checkout. The edge
 * handler has full Idempotency-Key support (api/_idempotency.ts), but the
 * client sent no key and never retried — every transient 502 was a lost
 * checkout attempt unless the user manually re-clicked.
 *
 * Contract under test (pure module, no Clerk/Dodo imports so it runs
 * under the tsx --test harness):
 *   1. Every attempt carries the SAME Idempotency-Key (server dedupe).
 *   2. Retryable statuses (the gateway trio plus the Cloudflare 520-525
 *      origin-reachability family) get exactly ONE retry after a delay; the
 *      second response is returned as-is. The Cloudflare statuses that no
 *      retry can clear (526/530) are excluded.
 *   3. Non-retryable statuses (including application/provider 500s) return immediately.
 *   4. Fast network failures (fetch rejects with TypeError) retry once.
 *   5. Timeout/abort failures do NOT retry — the user already waited a
 *      full attempt budget; rethrow so the caller classifies it.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import {
  postCreateCheckout,
  createDefaultCheckoutTransportDeps,
  RETRYABLE_CHECKOUT_STATUSES,
  CHECKOUT_RETRY_DELAY_MS,
  type CreateCheckoutTransportDeps,
} from '../src/services/checkout-transport';
import {
  createDefaultCheckoutTransportDeps as createProCheckoutTransportDeps,
} from '../pro-test/src/services/checkout-transport.ts';
import { fetchWithProFailover } from '../shared/checkout-api-origin.ts';

type FetchOutcome = { response: Response } | { throws: Error };

function makeDeps(outcomes: FetchOutcome[]): {
  deps: CreateCheckoutTransportDeps;
  calls: { url: string; init: RequestInit }[];
  delays: number[];
  keyCalls: { count: number };
} {
  const calls: { url: string; init: RequestInit }[] = [];
  const delays: number[] = [];
  const keyCalls = { count: 0 };
  let i = 0;
  const deps: CreateCheckoutTransportDeps = {
    fetch: async (url, init) => {
      calls.push({ url, init });
      const outcome = outcomes[Math.min(i, outcomes.length - 1)];
      i += 1;
      if ('throws' in outcome) throw outcome.throws;
      return outcome.response;
    },
    delay: async (ms) => {
      delays.push(ms);
    },
    // DISTINCT key per invocation (#5380): the old constant fixture made the
    // "same key on retry" assertions tautological — a mutant that regenerated
    // the key per attempt still returned the same literal and stayed green.
    generateIdempotencyKey: () => {
      keyCalls.count += 1;
      return `test-key-${keyCalls.count}`;
    },
    createTimeoutSignal: () => new AbortController().signal,
  };
  return { deps, calls, delays, keyCalls };
}

const ARGS = {
  url: '/api/create-checkout',
  token: 'tok_abc',
  payload: { productId: 'pdt_x' },
};

function headerOf(init: RequestInit, name: string): string | undefined {
  return (init.headers as Record<string, string>)[name];
}

describe('postCreateCheckout transport', () => {
  it('recovers from a real HTTP 502 with the same authenticated JSON request', async (t) => {
    const requests: Array<{ method: string | undefined; body: string; headers: IncomingHttpHeaders }> = [];
    const body = JSON.stringify({ checkout_url: 'https://checkout.example/recovered' });
    const server = createServer(async (req, res) => {
      let data = '';
      for await (const chunk of req) data += chunk;
      requests.push({ method: req.method, body: data, headers: req.headers });
      if (requests.length === 1) {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        res.end('<html>Bad gateway</html>');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Checkout-Session': 'recovered' });
        res.end(body);
      }
    });
    t.after(() => { server.closeAllConnections(); server.close(); });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const delays: number[] = [];
    const response = await postCreateCheckout({
      ...createDefaultCheckoutTransportDeps(),
      delay: async (ms) => { delays.push(ms); },
    }, { ...ARGS, url: `http://127.0.0.1:${address.port}/api/create-checkout` });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Checkout-Session'), 'recovered');
    assert.equal(await response.text(), body);
    assert.deepEqual(delays, [1_500]);
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(request.method, 'POST');
      assert.equal(request.body, JSON.stringify(ARGS.payload));
      assert.equal(request.headers.authorization, `Bearer ${ARGS.token}`);
      assert.equal(request.headers['content-type'], 'application/json');
      assert.ok(request.headers['idempotency-key']);
    }
    assert.deepEqual(requests[1], requests[0]);
  });

  it('sends Idempotency-Key, bearer token, and JSON body on a plain success', async () => {
    const ok = new Response('{"checkout_url":"https://x"}', { status: 200 });
    const { deps, calls, delays } = makeDeps([{ response: ok }]);

    const resp = await postCreateCheckout(deps, ARGS);

    assert.equal(resp.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(delays.length, 0);
    assert.equal(calls[0].url, '/api/create-checkout');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(headerOf(calls[0].init, 'Idempotency-Key'), 'test-key-1');
    assert.equal(headerOf(calls[0].init, 'Authorization'), 'Bearer tok_abc');
    assert.equal(headerOf(calls[0].init, 'Content-Type'), 'application/json');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { productId: 'pdt_x' });
  });

  it('retries once on 502 with the SAME idempotency key, after a delay', async () => {
    const bad = new Response('<html>cloudflare 502</html>', { status: 502 });
    const good = new Response('{"checkout_url":"https://x"}', {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'X-Checkout-Session': 'recovered' },
    });
    const { deps, calls, delays, keyCalls } = makeDeps([{ response: bad }, { response: good }]);

    const resp = await postCreateCheckout(deps, ARGS);

    assert.equal(resp.status, 200);
    assert.equal(calls.length, 2);
    assert.deepEqual(delays, [CHECKOUT_RETRY_DELAY_MS]);
    // One generator invocation, reused verbatim on the retry — with the
    // distinct-per-invocation fixture, a per-attempt regeneration would show
    // up as 'test-key-2' on the second call (#5380 false-pass fix).
    assert.equal(keyCalls.count, 1, 'idempotency key must be generated exactly once per checkout');
    assert.equal(headerOf(calls[0].init, 'Idempotency-Key'), 'test-key-1');
    assert.equal(headerOf(calls[1].init, 'Idempotency-Key'), 'test-key-1');
    // The retry must be byte-identical to the original request — same URL,
    // method, headers, and body — or Dodo-side dedup cannot key on it.
    assert.equal(calls[1].url, calls[0].url);
    assert.equal(calls[1].init.method, calls[0].init.method);
    assert.deepEqual(calls[1].init.headers, calls[0].init.headers);
    assert.equal(String(calls[1].init.body), String(calls[0].init.body));
    // And the caller must receive the FINAL attempt's Response object.
    assert.equal(resp, good, 'must resolve with the retry attempt\'s Response identity');
    assert.equal(resp.headers.get('Content-Type'), 'application/json');
    assert.equal(resp.headers.get('X-Checkout-Session'), 'recovered');
    assert.equal(resp.bodyUsed, false, 'transport must leave the final body for its caller');
    assert.equal(await resp.text(), '{"checkout_url":"https://x"}');
  });

  it('returns the second failure as-is when the retry also fails', async () => {
    const bad = new Response('bad gateway', { status: 502 });
    const final = new Response('still unavailable', { status: 503, headers: { 'Retry-After': '7' } });
    const { deps, calls } = makeDeps([{ response: bad }, { response: final }]);

    const resp = await postCreateCheckout(deps, ARGS);

    assert.equal(resp, final);
    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('Retry-After'), '7');
    assert.equal(await resp.text(), 'still unavailable');
    assert.equal(calls.length, 2);
  });

  it('does NOT browser-retry an application/provider timeout surfaced as HTTP 500', async () => {
    const providerTimeout = new Response(
      JSON.stringify({ error: 'Checkout failed: Request timed out.' }),
      { status: 500 },
    );
    const { deps, calls, delays } = makeDeps([{ response: providerTimeout }]);

    const resp = await postCreateCheckout(deps, ARGS);

    assert.equal(resp.status, 500);
    assert.equal(calls.length, 1, 'one logical create call must reach the edge');
    assert.deepEqual(delays, []);
  });

  it('retryable set is exactly the gateway trio + Cloudflare 520-525 — pinned, not read back from the code', () => {
    // #5380: iterating RETRYABLE_CHECKOUT_STATUSES in the test below is
    // tautological on its own — shrinking or widening the set would silently
    // reshape the loop. Pin the literal contents here.
    assert.deepEqual(
      [...RETRYABLE_CHECKOUT_STATUSES].sort((a, b) => a - b),
      [502, 503, 504, 520, 521, 522, 523, 525],
    );
  });

  it('does NOT retry the Cloudflare statuses a retry cannot help (524/526/530)', async () => {
    // 526 is an invalid origin certificate and 530 wraps an origin DNS/Worker
    // error: both are standing misconfigurations, so a retry only adds
    // CHECKOUT_RETRY_DELAY_MS of dead wait before the same failure copy. 524
    // is excluded for the opposite reason — Cloudflare emits it at its 100s
    // origin deadline, so CHECKOUT_ATTEMPT_TIMEOUT_MS has aborted this client
    // ~85s before it could arrive. Pinned so nobody "completes the family".
    for (const status of [524, 526, 530]) {
      const cfConfig = new Response('<!DOCTYPE html>', { status });
      const { deps, calls, delays } = makeDeps([{ response: cfConfig }]);
      const resp = await postCreateCheckout(deps, ARGS);
      assert.equal(resp.status, status);
      assert.equal(calls.length, 1, `status ${status} must not retry`);
      assert.deepEqual(delays, [], `status ${status} must not pay the retry delay`);
    }
  });

  it('retries every contracted transient status', async () => {
    for (const status of [502, 503, 504, 520, 521, 522, 523, 525]) {
      const bad = new Response('transient', { status });
      const good = new Response('{}', { status: 200 });
      const { deps, calls } = makeDeps([{ response: bad }, { response: good }]);
      const resp = await postCreateCheckout(deps, ARGS);
      assert.equal(resp.status, 200, `status ${status} should retry`);
      assert.equal(calls.length, 2, `status ${status} should make 2 calls`);
    }
  });

  it('does NOT retry non-retryable statuses (400/401/403/409)', async () => {
    for (const status of [400, 401, 403, 409]) {
      const resp4xx = new Response('{}', { status });
      const { deps, calls, delays } = makeDeps([{ response: resp4xx }]);
      const resp = await postCreateCheckout(deps, ARGS);
      assert.equal(resp.status, status);
      assert.equal(calls.length, 1, `status ${status} must not retry`);
      assert.equal(delays.length, 0);
    }
  });

  it('retries once on a fast network failure (TypeError)', async () => {
    const good = new Response('{}', { status: 200 });
    const { deps, calls } = makeDeps([
      { throws: new TypeError('Failed to fetch') },
      { response: good },
    ]);

    const resp = await postCreateCheckout(deps, ARGS);

    assert.equal(resp.status, 200);
    assert.equal(calls.length, 2);
  });

  it('rethrows when the retry after a network failure also fails', async () => {
    const err = new TypeError('Failed to fetch');
    const { deps, calls } = makeDeps([{ throws: err }, { throws: err }]);

    await assert.rejects(() => postCreateCheckout(deps, ARGS), err);
    assert.equal(calls.length, 2);
  });

  it('does NOT retry timeout/abort failures — rethrows immediately', async () => {
    for (const name of ['TimeoutError', 'AbortError']) {
      const err = new DOMException('timed out', name);
      const { deps, calls, delays } = makeDeps([{ throws: err }]);

      await assert.rejects(() => postCreateCheckout(deps, ARGS), (caught: unknown) => {
        assert.equal((caught as DOMException).name, name);
        return true;
      });
      assert.equal(calls.length, 1, `${name} must not retry`);
      assert.equal(delays.length, 0);
    }
  });

  it('requests a fresh timeout signal per attempt', async () => {
    let signalsIssued = 0;
    const bad = new Response('x', { status: 503 });
    const good = new Response('{}', { status: 200 });
    const { deps, calls } = makeDeps([{ response: bad }, { response: good }]);
    deps.createTimeoutSignal = () => {
      signalsIssued += 1;
      return new AbortController().signal;
    };

    await postCreateCheckout(deps, ARGS);

    assert.equal(calls.length, 2);
    assert.equal(signalsIssued, 2, 'each attempt needs its own timeout budget');
  });
});

describe('postCreateCheckout cross-host fallbackUrl', () => {
  const FALLBACK_ARGS = {
    url: 'https://www.worldmonitor.app/api/create-checkout',
    fallbackUrl: 'https://api.worldmonitor.app/api/create-checkout',
    token: 'tok_abc',
    payload: { productId: 'pdt_api_starter' },
  };

  it('fails over immediately on HTTP 403 to fallbackUrl with the same Idempotency-Key', async () => {
    const blocked = new Response('<html>403 Forbidden</html>', { status: 403 });
    const good = new Response('{"checkout_url":"https://checkout.dodopayments.com/ok"}', { status: 200 });
    const { deps, calls, delays, keyCalls } = makeDeps([{ response: blocked }, { response: good }]);

    const resp = await postCreateCheckout(deps, FALLBACK_ARGS);

    assert.equal(resp, good);
    assert.equal(calls.length, 2);
    assert.deepEqual(delays, [], 'host-specific 403 failover must not pay the 1.5s retry delay');
    assert.equal(keyCalls.count, 1);
    assert.equal(calls[0]!.url, FALLBACK_ARGS.url);
    assert.equal(calls[1]!.url, FALLBACK_ARGS.fallbackUrl);
    assert.equal(headerOf(calls[0]!.init, 'Idempotency-Key'), 'test-key-1');
    assert.equal(headerOf(calls[1]!.init, 'Idempotency-Key'), 'test-key-1');
    assert.equal(String(calls[1]!.init.body), String(calls[0]!.init.body));
  });

  it('fails over immediately on a fast network failure to fallbackUrl with the same Idempotency-Key', async () => {
    const good = new Response('{"checkout_url":"https://checkout.dodopayments.com/ok"}', { status: 200 });
    const { deps, calls, delays, keyCalls } = makeDeps([
      { throws: new TypeError('Failed to fetch') },
      { response: good },
    ]);

    const resp = await postCreateCheckout(deps, FALLBACK_ARGS);

    assert.equal(resp, good);
    assert.equal(calls.length, 2);
    assert.deepEqual(delays, [], 'fast network block failover must switch hosts immediately');
    assert.equal(keyCalls.count, 1);
    assert.equal(calls[0]!.url, FALLBACK_ARGS.url);
    assert.equal(calls[1]!.url, FALLBACK_ARGS.fallbackUrl);
    assert.equal(headerOf(calls[1]!.init, 'Idempotency-Key'), headerOf(calls[0]!.init, 'Idempotency-Key'));
  });

  it('fails over after the standard delay on transient 502 with the same Idempotency-Key', async () => {
    const bad = new Response('<html>502</html>', { status: 502 });
    const good = new Response('{"checkout_url":"https://checkout.dodopayments.com/ok"}', { status: 200 });
    const { deps, calls, delays, keyCalls } = makeDeps([{ response: bad }, { response: good }]);

    const resp = await postCreateCheckout(deps, FALLBACK_ARGS);

    assert.equal(resp, good);
    assert.equal(calls.length, 2);
    assert.deepEqual(delays, [CHECKOUT_RETRY_DELAY_MS]);
    assert.equal(keyCalls.count, 1);
    assert.equal(calls[0]!.url, FALLBACK_ARGS.url);
    assert.equal(calls[1]!.url, FALLBACK_ARGS.fallbackUrl);
  });

  it('does NOT fail over on non-retryable application statuses (400/401/409/500)', async () => {
    for (const status of [400, 401, 409, 500]) {
      const reply = new Response('{}', { status });
      const { deps, calls, delays } = makeDeps([{ response: reply }]);
      const resp = await postCreateCheckout(deps, FALLBACK_ARGS);
      assert.equal(resp.status, status);
      assert.equal(calls.length, 1, `status ${status} must not fail over`);
      assert.deepEqual(delays, []);
    }
  });

  it('does NOT fail over on TimeoutError or AbortError', async () => {
    for (const name of ['TimeoutError', 'AbortError']) {
      const err = new DOMException('timed out', name);
      const { deps, calls, delays } = makeDeps([{ throws: err }]);
      await assert.rejects(() => postCreateCheckout(deps, FALLBACK_ARGS), (caught: unknown) => {
        assert.equal((caught as DOMException).name, name);
        return true;
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(delays, []);
    }
  });

  it('ignores fallbackUrl when it matches the primary url', async () => {
    const blocked = new Response('forbidden', { status: 403 });
    const { deps, calls, delays } = makeDeps([{ response: blocked }]);
    const resp = await postCreateCheckout(deps, {
      ...FALLBACK_ARGS,
      fallbackUrl: FALLBACK_ARGS.url,
    });
    assert.equal(resp.status, 403);
    assert.equal(calls.length, 1);
    assert.deepEqual(delays, []);
  });
});

describe('shared /pro endpoint failover & auth-unavailable telemetry helpers', () => {
  it('resolves production fallback URLs for portal, plan switches, entitlement, and catalog, never crossing previews', async () => {
    const {
      isRetryableProFailoverStatus,
      resolveProEndpointFallbackUrl,
    } = await import('../shared/checkout-api-origin.ts');
    assert.equal(
      resolveProEndpointFallbackUrl('https://www.worldmonitor.app/api', '/customer-portal'),
      'https://api.worldmonitor.app/api/customer-portal',
    );
    assert.equal(
      resolveProEndpointFallbackUrl('https://www.worldmonitor.app/api', 'pro-business-upgrade'),
      'https://api.worldmonitor.app/api/pro-business-upgrade',
    );
    assert.equal(
      resolveProEndpointFallbackUrl('https://www.worldmonitor.app/api', '/me/entitlement'),
      'https://api.worldmonitor.app/api/me/entitlement',
    );
    assert.equal(
      resolveProEndpointFallbackUrl('https://preview-123.vercel.app/api', '/customer-portal'),
      undefined,
    );
    assert.equal(
      resolveProEndpointFallbackUrl('https://api.worldmonitor.app/api', '/customer-portal'),
      undefined,
    );
    for (const s of [403, 502, 503, 504, 520, 522, 525]) {
      assert.equal(isRetryableProFailoverStatus(s), true, `status ${s} should fail over`);
    }
    for (const s of [200, 400, 401, 404, 409, 429, 500, 524]) {
      assert.equal(isRetryableProFailoverStatus(s), false, `status ${s} must not fail over`);
    }
  });

  it('classifies auth-unavailable errors into a closed vocabulary', async () => {
    const {
      classifyAuthUnavailableThrown,
      isAuthUnavailableReason,
      isCheckoutUnavailableReason,
    } = await import('../shared/checkout-unavailable-telemetry.ts');
    const timeoutErr = new Error('timed out');
    timeoutErr.name = 'TimeoutError';
    const siteDataErr = new Error('blocked');
    siteDataErr.name = 'SiteDataBlockedError';
    assert.equal(classifyAuthUnavailableThrown(timeoutErr), 'clerk_load_timeout');
    assert.equal(classifyAuthUnavailableThrown(siteDataErr), 'site_data_blocked');
    assert.equal(classifyAuthUnavailableThrown(new TypeError('Failed to fetch')), 'clerk_load_failed');
    assert.equal(isAuthUnavailableReason('clerk_load_timeout'), true);
    assert.equal(isAuthUnavailableReason('arbitrary-string'), false);
    assert.equal(isCheckoutUnavailableReason('no_token'), true);
  });
});

describe('pro-business-upgrade request-level cross-host failover', () => {
  async function loadCallUpgrade() {
    const { build } = await import('esbuild');
    const built = await build({
      entryPoints: ['pro-test/src/services/pro-business-upgrade.ts'],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      plugins: [{
        name: 'stub-sentry',
        setup(b) {
          b.onResolve({ filter: /^@sentry\/react$/ }, (args) => ({ path: args.path, namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: 'export const captureMessage = () => {}; export const captureException = () => {};',
          }));
        },
      }],
    });
    const url = `data:text/javascript;base64,${Buffer.from(built.outputFiles[0]!.text).toString('base64')}`;
    const mod = await import(`${url}#${Math.random()}`);
    return mod.callUpgrade as (
      apiBase: string,
      token: string,
      confirm: boolean,
      extra?: Record<string, unknown>,
      route?: 'pro-business-upgrade' | 'pro-annual-switch' | 'api-starter-switch',
    ) => Promise<{ ok: boolean; data: Record<string, unknown>; error: string }>;
  }

  it('fails over a confirmed plan change once with the exact same Idempotency-Key and body', async () => {
    const callUpgrade = await loadCallUpgrade();
    const seen: Array<{ url: string; key: string | undefined; body: string }> = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({
        url: String(input),
        key: headers['Idempotency-Key'],
        body: String(init?.body ?? ''),
      });
      if (seen.length === 1) throw new TypeError('Failed to fetch');
      return new Response(JSON.stringify({ kind: 'upgraded', toPlanKey: 'pro_annual' }), { status: 200 });
    }) as typeof fetch;
    try {
      const result = await callUpgrade(
        'https://www.worldmonitor.app/api',
        'tok-123',
        true,
        { discounted: true, acceptedChargeAmount: 14400, acceptedChargeCurrency: 'USD' },
        'pro-annual-switch',
      );
      assert.equal(result.ok, true);
      assert.equal(seen.length, 2);
      assert.equal(seen[0]!.url, 'https://www.worldmonitor.app/api/pro-annual-switch');
      assert.equal(seen[1]!.url, 'https://api.worldmonitor.app/api/pro-annual-switch');
      assert.ok(seen[0]!.key && seen[0]!.key.length > 0);
      assert.equal(seen[1]!.key, seen[0]!.key);
      assert.equal(seen[1]!.body, seen[0]!.body);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('attempts fallback at most once when primary returns 502 and fallback throws', async () => {
    const callUpgrade = await loadCallUpgrade();
    const urls: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (urls.length === 1) return new Response('{}', { status: 502 });
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    try {
      const result = await callUpgrade('https://www.worldmonitor.app/api', 'tok-123', true, {}, 'pro-business-upgrade');
      assert.equal(result.ok, false);
      assert.deepEqual(urls, [
        'https://www.worldmonitor.app/api/pro-business-upgrade',
        'https://api.worldmonitor.app/api/pro-business-upgrade',
      ]);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('keeps TimeoutError and speculative api-starter-switch previews single-shot', async () => {
    const callUpgrade = await loadCallUpgrade();
    const prevFetch = globalThis.fetch;
    try {
      const timeoutUrls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        timeoutUrls.push(String(input));
        throw new DOMException('timed out', 'TimeoutError');
      }) as typeof fetch;
      const timeoutRes = await callUpgrade('https://www.worldmonitor.app/api', 'tok-123', true, {}, 'pro-business-upgrade');
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutUrls.length, 1);

      const previewUrls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        previewUrls.push(String(input));
        return new Response('{}', { status: 502 });
      }) as typeof fetch;
      const previewRes = await callUpgrade('https://www.worldmonitor.app/api', 'tok-123', false, {}, 'api-starter-switch');
      assert.equal(previewRes.ok, false);
      assert.equal(previewUrls.length, 1);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe('fetchWithProFailover shared single-hop helper', () => {
  const PRIMARY = 'https://www.worldmonitor.app/api/customer-portal';
  const FALLBACK = 'https://api.worldmonitor.app/api/customer-portal';

  it('returns the primary 200 response without touching fallback', async () => {
    const urls: string[] = [];
    const res = await fetchWithProFailover(PRIMARY, FALLBACK, async (url) => {
      urls.push(url);
      return new Response('{"ok":true}', { status: 200 });
    });
    assert.equal(res.status, 200);
    assert.deepEqual(urls, [PRIMARY]);
  });

  it('fails over once on retryable statuses (403, 502, 522) and non-abort network errors', async () => {
    for (const trigger of ['status:403', 'status:502', 'status:522', 'throw:TypeError'] as const) {
      const urls: string[] = [];
      const res = await fetchWithProFailover(PRIMARY, FALLBACK, async (url) => {
        urls.push(url);
        if (urls.length === 1) {
          if (trigger === 'throw:TypeError') throw new TypeError('Failed to fetch');
          return new Response('{}', { status: Number(trigger.split(':')[1]) });
        }
        return new Response('{"ok":true}', { status: 200 });
      });
      assert.equal(res.status, 200, trigger);
      assert.deepEqual(urls, [PRIMARY, FALLBACK], trigger);
    }
  });

  it('attempts fallback at most once when primary returns 502 and fallback throws', async () => {
    const urls: string[] = [];
    await assert.rejects(
      () => fetchWithProFailover(PRIMARY, FALLBACK, async (url) => {
        urls.push(url);
        if (urls.length === 1) return new Response('{}', { status: 502 });
        throw new TypeError('Failed to fetch');
      }),
      /Failed to fetch/,
    );
    assert.deepEqual(urls, [PRIMARY, FALLBACK]);
  });

  it('stays single-shot on TimeoutError, AbortError, non-retryable 4xx, and undefined fallbackUrl', async () => {
    for (const errName of ['TimeoutError', 'AbortError'] as const) {
      const urls: string[] = [];
      await assert.rejects(
        () => fetchWithProFailover(PRIMARY, FALLBACK, async (url) => {
          urls.push(url);
          throw new DOMException('aborted', errName);
        }),
        (err: unknown) => err instanceof Error && err.name === errName,
      );
      assert.deepEqual(urls, [PRIMARY], errName);
    }

    const urls404: string[] = [];
    const res404 = await fetchWithProFailover(PRIMARY, FALLBACK, async (url) => {
      urls404.push(url);
      return new Response('{}', { status: 404 });
    });
    assert.equal(res404.status, 404);
    assert.deepEqual(urls404, [PRIMARY]);

    const urlsNoFallback: string[] = [];
    const resNoFallback = await fetchWithProFailover(PRIMARY, undefined, async (url) => {
      urlsNoFallback.push(url);
      return new Response('{}', { status: 502 });
    });
    assert.equal(resNoFallback.status, 502);
    assert.deepEqual(urlsNoFallback, [PRIMARY]);
  });
});

/**
 * WORLDMONITOR-109: Chrome Mobile 101 (and the other Baseline-2024 gaps) has
 * AbortSignal but not AbortSignal.timeout, and calling timeout() throws
 * TypeError before fetch runs. `tests/pro-timeout-signal.test.mts` covers the
 * helper directly; this covers the WIRING — that each root's real
 * `createDefaultCheckoutTransportDeps()` actually reaches the fallback, rather
 * than the helper being correct while a deps factory still closes over a bare
 * `AbortSignal.timeout`.
 */
async function withMissingAbortSignalTimeout<T>(fn: () => T | Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');
  Object.defineProperty(AbortSignal, 'timeout', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: undefined,
  });
  try {
    return await fn();
  } finally {
    if (original) Object.defineProperty(AbortSignal, 'timeout', original);
    else delete (AbortSignal as { timeout?: unknown }).timeout;
  }
}

const TIMEOUT_HELPERS = [
  { label: 'src checkout-transport', create: createDefaultCheckoutTransportDeps },
  { label: '/pro checkout-transport', create: createProCheckoutTransportDeps },
] as const;

describe('createTimeoutSignal wiring without AbortSignal.timeout (WORLDMONITOR-109)', () => {
  for (const { label, create } of TIMEOUT_HELPERS) {
    it(`${label} does not throw when AbortSignal.timeout is missing`, async () => {
      await withMissingAbortSignalTimeout(() => {
        const signal = create().createTimeoutSignal(5_000);
        assert.equal(signal.aborted, false);
        assert.equal(typeof signal.addEventListener, 'function');
      });
    });

    it(`${label} still aborts after the timeout budget without AbortSignal.timeout`, async () => {
      await withMissingAbortSignalTimeout(async () => {
        const signal = create().createTimeoutSignal(25);
        assert.equal(signal.aborted, false);
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(signal.aborted, true);
      });
    });

    it(`${label} uses native AbortSignal.timeout when it is a function`, () => {
      const original = AbortSignal.timeout;
      const seen: number[] = [];
      AbortSignal.timeout = (ms) => {
        seen.push(ms);
        return original.call(AbortSignal, ms);
      };
      try {
        const signal = create().createTimeoutSignal(1_234);
        assert.deepEqual(seen, [1_234]);
        assert.equal(signal.aborted, false);
      } finally {
        AbortSignal.timeout = original;
      }
    });
  }
});
