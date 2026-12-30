// `ensureHydrated()` fetches a key through its own CDN-shielded public URL,
// `/api/bootstrap?keys=<name>&public=1`, sent with `credentials: 'omit'`.
//
// The server serves that URL publicly for ONE key drawn from the on-demand
// tier (isPublicOnDemandBootstrapRequest, api/bootstrap.js) — plus weatherAlerts,
// which has its own public URL (#5386) but is read by src/services/weather.ts
// rather than through ensureHydrated. For any other key it falls through to
// validateApiKey, sees no credential — the request omitted them — and answers
// 401 {"error":"API key required"}. Verified against production 2026-07-27:
//
//   ?keys=crossStraitActivity&public=1   no cookie -> 401
//   ?keys=crossStraitActivity&public=1   w/ cookie -> 200
//   ?keys=chinaDecisionSignals&public=1  no cookie -> 200   (on-demand)
//
// So a non-on-demand key can never be served by this URL, and the request is
// guaranteed-dead work. Worse, it is not inert: the wm-session interceptor only
// waves through credential-less bootstrap reads whose key IS on-demand
// (PUBLIC_SINGLE_KEY_BOOTSTRAP_KEYS, wm-session.ts), so this one enters session
// recovery — which mints a fresh cookie and replays a request that omits
// credentials, gets the same 401, and reports `wm_session_route_401`. (The
// interceptor set is PUBLIC_SINGLE_KEY_BOOTSTRAP_KEYS in wm-session.ts; it is
// the on-demand tier plus weatherAlerts, never an arbitrary key.) That is
// WORLDMONITOR-XP: 100% of its events were route `/api/bootstrap`, ~125/hr,
// each one blaming the anonymous session for a request that never presented it.
//
// `crossStraitActivity` is the live instance — a `slow`-tier key that
// MilitaryCorrelationPanel re-reads through ensureHydrated() after
// getHydratedData() has drained it.

import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';

import { ensureHydrated } from '../src/services/bootstrap.ts';
import { bootstrapTierKeyNames } from '../shared/bootstrap-tier-keys.js';
import { classifyPublicBootstrapUrl } from '../api/_bootstrap-public-tier.js';

const ON_DEMAND = new Set(bootstrapTierKeyNames('on-demand'));
const SLOW = new Set(bootstrapTierKeyNames('slow'));

const originalFetch = globalThis.fetch;
let requested: string[] = [];

beforeEach(() => {
  requested = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requested.push(url);
    // Mirror production: reuse the server's public single-key classifier.
    const parsed = new URL(url, 'https://api.worldmonitor.app');
    const key = parsed.searchParams.get('keys') ?? '';
    if (classifyPublicBootstrapUrl(parsed)?.authKind !== 'public-on-demand') {
      return new Response(JSON.stringify({ error: 'API key required' }), { status: 401 });
    }
    return new Response(JSON.stringify({ data: { [key]: { ok: true } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('ensureHydrated public on-demand key guard (WORLDMONITOR-XP)', () => {
  it('does not issue a guaranteed-401 public read for a key outside the on-demand tier', async () => {
    assert.equal(
      ON_DEMAND.has('crossStraitActivity'),
      false,
      'precondition: crossStraitActivity is a slow-tier key, so the public URL cannot serve it',
    );

    const value = await ensureHydrated('crossStraitActivity');

    assert.equal(value, undefined, 'callers already treat a miss as "fall back to your own path"');
    assert.deepEqual(
      requested,
      [],
      'no request may be issued: the public URL provably 401s for this key, and the '
      + 'wm-session interceptor turns that 401 into a mint + replay + wm_session_route_401 report',
    );
  });

  it('still fetches keys the public on-demand URL genuinely serves', async () => {
    // Guard rail: the fix keys off the registry, so every real on-demand key
    // must keep its CDN-cached path. A fix that simply stopped fetching would
    // pass the test above and silently disable #5300 hydration everywhere.
    const onDemandKey = 'chinaDecisionSignals';
    assert.equal(ON_DEMAND.has(onDemandKey), true, 'precondition: this key IS on-demand');

    const value = await ensureHydrated(onDemandKey);

    assert.deepEqual(value, { ok: true }, 'the on-demand payload still hydrates');
    assert.equal(requested.length, 1, 'exactly one CDN read');
    assert.match(requested[0] ?? '', /\/api\/bootstrap\?keys=chinaDecisionSignals&public=1$/);
  });

  it('fetches every FAST-demoted shared payload through one public key URL', async () => {
    const moved = ['forecasts', 'correlationCards'];
    for (const key of moved) {
      assert.equal(ON_DEMAND.has(key), true, `${key} must be on-demand`);
      assert.deepEqual(await ensureHydrated(key), { ok: true }, `${key} must hydrate`);
    }
    assert.deepEqual(
      requested.map((url) => new URL(url, 'https://api.worldmonitor.app').searchParams.get('keys')),
      moved,
      'each demanded dataset gets one independently cacheable request',
    );
  });

  it('serves the live video resolved map through its public key URL (#8545)', async () => {
    assert.equal(ON_DEMAND.has('liveVideoResolved'), true, 'liveVideoResolved must be on-demand, never tier freight');
    assert.deepEqual(await ensureHydrated('liveVideoResolved'), { ok: true });
    assert.equal(requested.length, 1);
    assert.match(requested[0] ?? '', /\/api\/bootstrap\?keys=liveVideoResolved&public=1$/);
  });

  it('serves UNHCR cross-border movements through its public key URL (#9023)', async () => {
    assert.equal(ON_DEMAND.has('crossBorderArrivals'), true, 'crossBorderArrivals must be on-demand, never tier freight');
    assert.deepEqual(await ensureHydrated('crossBorderArrivals'), { ok: true });
    assert.equal(requested.length, 1);
    assert.match(requested[0] ?? '', /\/api\/bootstrap\?keys=crossBorderArrivals&public=1$/);
  });

  it('serves IDMC displacement events through its public key URL (#9014)', async () => {
    assert.equal(ON_DEMAND.has('idmcIduDisplacement'), true, 'idmcIduDisplacement must be on-demand, never tier freight');
    assert.deepEqual(await ensureHydrated('idmcIduDisplacement'), { ok: true });
    assert.equal(requested.length, 1);
    assert.match(requested[0] ?? '', /\/api\/bootstrap\?keys=idmcIduDisplacement&public=1$/);
  });

  it('refreshes the slow-tier ucdpEvents projection through its public single-key URL (#12508)', async () => {
    assert.equal(SLOW.has('ucdpEvents'), true, 'ucdpEvents must stay in the slow tier for initial boot and the CLI');
    assert.deepEqual(await ensureHydrated('ucdpEvents'), { ok: true });
    assert.equal(requested.length, 1);
    assert.match(requested[0] ?? '', /\/api\/bootstrap\?keys=ucdpEvents&public=1$/);
  });

  it('aborts the in-flight on-demand fetch when its sole caller aborts, and keeps shared fetches alive for remaining waiters', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    assert.equal(await ensureHydrated('ukmtoIncidents', preAborted.signal), undefined);
    assert.equal(requested.length, 0, 'already-aborted caller must not issue a request');

    // Sole caller abort cancels the underlying fetch.
    let fetchSignal: AbortSignal | undefined;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        fetchSignal?.addEventListener('abort', () => reject(fetchSignal?.reason ?? new DOMException('Aborted', 'AbortError')), { once: true });
      });
    }) as typeof fetch;

    const sole = new AbortController();
    const solePromise = ensureHydrated('ukmtoIncidents', sole.signal);
    assert.ok(fetchSignal, 'fetch receives a composed AbortSignal');
    assert.equal(fetchSignal.aborted, false);
    sole.abort(new DOMException('Refresh lane lease expired', 'AbortError'));
    assert.equal(fetchSignal.aborted, true, 'aborting sole waiter cancels underlying fetch');
    assert.equal(await solePromise, undefined);

    // Coalesced waiters: aborting one caller leaves the shared fetch alive for the other.
    let sharedSignal: AbortSignal | undefined;
    let resolveShared!: (resp: Response) => void;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      sharedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => { resolveShared = resolve; });
    }) as typeof fetch;

    const first = new AbortController();
    const p1 = ensureHydrated('ukmtoIncidents', first.signal);
    const p2 = ensureHydrated('ukmtoIncidents');
    first.abort();
    assert.equal(await p1, undefined);
    assert.equal(sharedSignal?.aborted, false, 'shared fetch stays alive while another waiter remains');
    resolveShared(new Response(JSON.stringify({ data: { ukmtoIncidents: { incidents: [] } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    assert.deepEqual(await p2, { incidents: [] });
  });
});
