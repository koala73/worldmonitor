/**
 * Live API cache/auth regression sweep for issue #4497.
 *
 * This intentionally probes production cache/auth behavior and is skipped unless
 * LIVE_API_CACHE_TESTS=1 is set. It validates the Cloudflare/Vercel rule
 * assumptions from the 2026-06-28 incident follow-up:
 *   - fake auth must never receive a cached 200
 *   - auth errors must be no-store and dynamic
 *   - anonymous public surfaces remain cacheable
 *   - MCP auth/protocol surfaces remain functional and no-store
 *
 * It also carries the corpus edge-cache probe from #7659: the same class of
 * failure (a Cloudflare cache rule silently overriding correct origin headers)
 * seen from the opposite direction — content that should be cached and is not.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import agentPolicy from '../shared/agent-request-policy.json' with { type: 'json' };
import { CORPUS_EDGE_CACHE_CONTROL, DASHBOARD_EDGE_CACHE_CONTROL } from './helpers/edge-cache-control.mjs';

const LIVE = process.env.LIVE_API_CACHE_TESTS === '1';
const API_BASE = stripTrailingSlash(process.env.WM_LIVE_API_BASE_URL || 'https://api.worldmonitor.app');
const WEB_BASE = stripTrailingSlash(process.env.WM_LIVE_WEB_BASE_URL || 'https://worldmonitor.app');
// The corpus cache rule is scoped to the www document host; apex only 301s here.
const WWW_BASE = stripTrailingSlash(process.env.WM_LIVE_WWW_BASE_URL || 'https://www.worldmonitor.app');
const FAKE_WM_KEY = 'wm_0000000000000000000000000000000000000000';
// One always-present corpus document. Any family member would do; a country page
// is the shape AI crawlers and Googlebot fetch most.
const CORPUS_DOCUMENT_URL = `${WWW_BASE}/countries/iran/`;
// The CDN-shielded weather read. `&public=1` marks a URL whose response is the
// shared seed payload for EVERY caller, so it can be cached without the cache
// key ever having to know about credentials (#5386).
const PUBLIC_WEATHER_URL = `${API_BASE}/api/bootstrap?keys=weatherAlerts&public=1`;

/**
 * Append a unique cache-buster to a fake-auth probe URL.
 *
 * The fake-auth assertions below are about ORIGIN auth logic ("an invalid key
 * must be rejected no-store"), but the cache key does NOT include
 * X-WorldMonitor-Key (`vary: Origin` only) on any layer — so on any URL that is
 * both publicly cacheable and credentialed, a request bearing an invalid key is
 * served whatever anonymous response is already cached — verified against
 * production before #5386 was fixed:
 *
 *   cache-busted URL + fake key -> x-vercel-cache: MISS -> 401, no-store   (correct)
 *   already-cached URL + fake key -> x-vercel-cache: HIT  -> 200, public    (cached anon)
 *
 * Without busting, these assertions are order-dependent on CDN state that
 * ordinary traffic controls — including this suite's OWN anonymous probe of the
 * same URL a few lines later. On a 6-hourly schedule that means intermittent
 * reds no PR can fix, which is how a guard earns its way into being ignored.
 *
 * Busting makes the auth assertion deterministic and keeps it testing the thing
 * it names. That a credentialed URL cannot be warmed into answering for the
 * origin at all is the separate, un-busted property the warm-cache test asserts.
 */
let _bust = 0;
function bust(url) {
  _bust += 1;
  return `${url}${url.includes('?') ? '&' : '?'}__cb=${Date.now()}-${_bust}`;
}
const USER_AGENT = 'WorldMonitor-Live-Cache-Auth-Sweep/1.0';
const LIVE_API_CACHE_TIMEOUT_MS = positiveIntegerFromEnv(process.env.LIVE_API_CACHE_TIMEOUT_MS, 15_000);
const LIVE_API_CACHE_TIMEOUT_RETRIES = 1;
const LIVE_API_CACHE_RETRY_DELAY_MS = 250;

function positiveIntegerFromEnv(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function stripTrailingSlash(value) {
  return value.replace(/\/+$/, '');
}

function cacheControl(resp) {
  return resp.headers.get('cache-control') || '';
}

function cfCacheStatus(resp) {
  return resp.headers.get('cf-cache-status') || '';
}

function vercelCacheStatus(resp) {
  return resp.headers.get('x-vercel-cache') || '';
}

function isSharedCacheHit(resp) {
  return cfCacheStatus(resp).toUpperCase() === 'HIT' || vercelCacheStatus(resp).toUpperCase() === 'HIT';
}

function markProbeCompleted(name) {
  console.info(`LIVE_SWEEP_PROBE_COMPLETED ${name}`);
}

function assertNoStore(resp, name) {
  assert.match(cacheControl(resp), /\bno-store\b/i, `${name}: Cache-Control must include no-store`);
  const cdnCacheControl = resp.headers.get('cdn-cache-control') || '';
  if (cdnCacheControl) {
    assert.match(cdnCacheControl, /\bno-store\b/i, `${name}: CDN-Cache-Control must be absent or no-store`);
    assert.doesNotMatch(cdnCacheControl, /\bpublic\b|\bs-maxage\b/i, `${name}: CDN-Cache-Control must not be shared-cacheable`);
  }
}

function assertNoSentinelLeak(bodyText, name) {
  assert.doesNotMatch(bodyText, /gateway validation|Convex|keyHash/i, `${name}: leaked internal auth sentinel/detail`);
}

function assertNotCached200(resp, name) {
  // The HTTP status is asserted explicitly at each call site (401); the only
  // meaningful guard here is that the rejection was not served from a shared
  // cache HIT (the #4497 failure mode).
  assert.equal(isSharedCacheHit(resp), false, `${name}: fake auth response must not be a shared-cache HIT`);
}

function assertPublicCacheable(resp, name) {
  assert.equal(resp.status, 200, `${name}: anonymous public request should succeed`);
  assert.match(cacheControl(resp), /\bpublic\b/i, `${name}: anonymous public request should remain public-cacheable`);
}

function fetchRequestDescription(pathOrUrl, method, headers) {
  const representation = [];
  if (headers.has('accept')) representation.push(`Accept: ${headers.get('accept')}`);
  if (headers.has('rsc')) representation.push(`RSC: ${headers.get('rsc')}`);
  return `${method} ${String(pathOrUrl)}${representation.length ? ` (${representation.join(', ')})` : ''}`;
}

async function fetchText(pathOrUrl, init = {}) {
  const headers = new Headers(init.headers || {});
  // A probe may impersonate a declared AI agent on purpose (#7804); everything
  // else identifies as the sweep.
  if (!headers.has('user-agent')) headers.set('User-Agent', USER_AGENT);
  const method = String(init.method || 'GET').toUpperCase();
  const maxAttempts = method === 'GET' ? LIVE_API_CACHE_TIMEOUT_RETRIES + 1 : 1;
  const description = fetchRequestDescription(pathOrUrl, method, headers);
  const startedAt = Date.now();

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const timeoutSignal = AbortSignal.timeout(LIVE_API_CACHE_TIMEOUT_MS);
    const signal = init.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([init.signal, timeoutSignal])
      : init.signal || timeoutSignal;
    try {
      const resp = await fetch(pathOrUrl, { ...init, headers, signal });
      const bodyText = await resp.text();
      return { resp, bodyText };
    } catch (error) {
      const timedOut = timeoutSignal.aborted
        || (!init.signal && error && typeof error === 'object' && error.name === 'TimeoutError');
      if (!timedOut) throw error;
      if (attempt === maxAttempts) {
        const attemptLabel = attempt === 1 ? 'attempt' : 'attempts';
        throw new Error(
          `${description} timed out after ${attempt} ${attemptLabel} `
            + `(${Date.now() - startedAt} ms elapsed; ${LIVE_API_CACHE_TIMEOUT_MS} ms limit per attempt)`,
          { cause: error },
        );
      }
      console.warn(`LIVE_SWEEP_FETCH_RETRY ${JSON.stringify({
        request: description,
        attempt,
        maxAttempts,
        timeoutMs: LIVE_API_CACHE_TIMEOUT_MS,
      })}`);
      await new Promise((resolve) => setTimeout(resolve, LIVE_API_CACHE_RETRY_DELAY_MS));
    }
  }

  throw new Error(`${description} exhausted its fetch attempts`);
}

async function assertRepeatedNeverCloudflareHit(url, { expectedStatus, label, init = {} }) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const { resp } = await fetchText(url, init);
    assert.equal(resp.status, expectedStatus, `${label} attempt ${attempt}: expected HTTP ${expectedStatus}`);
    assert.notEqual(
      cfCacheStatus(resp).toUpperCase(),
      'HIT',
      `${label} attempt ${attempt}: must never be a Cloudflare HIT`,
    );
  }
}

/**
 * Fetch a corpus document until Cloudflare reports a stored HIT.
 *
 * Asserting merely "not DYNAMIC" proves the cache rule made the document
 * ELIGIBLE — which a zone that never actually stores anything also satisfies. It
 * would answer MISS forever and this probe would stay green while the edge HITs
 * #7659 exists to deliver never happened. A cold edge server legitimately answers
 * MISS once, so retry rather than demanding a HIT on the first request: six fresh
 * country documents each reached HIT on their second attempt when measured.
 *
 * The retry budget is sized for the one condition observed to need more than two:
 * changing the zone ruleset purges the edge cache, so requests in the seconds
 * after `--apply` legitimately MISS repeatedly. The 6-hourly schedule never
 * coincides with an apply, but a manual re-run right after one would, and the
 * failure message says so.
 */
async function waitForCloudflareHit(url, name, init = {}) {
  const seen = [];
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const result = await fetchText(url, init);
    assert.equal(result.resp.status, 200, `${name}: corpus document must still be served`);
    const status = cfCacheStatus(result.resp).toUpperCase();
    seen.push(status || 'absent');
    if (status === 'HIT') return result;
    // DYNAMIC/BYPASS is the cache-rule fingerprint and is worth its own message;
    // any other status means eligible-but-not-yet-stored, so keep trying.
    assert.ok(
      !['DYNAMIC', 'BYPASS'].includes(status),
      `${name}: not edge-cacheable (cf-cache-status: ${status || 'absent'});`
        + ' the "WWW corpus HTML" cache rule is missing, disabled, or no longer sits after the'
        + ' "Bypass cache - WWW documents" rule — regenerate it with'
        + ' `node scripts/cloudflare-cache-rule.mjs --apply`',
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  assert.fail(
    `${name}: eligible for the Cloudflare cache but never returned a HIT (${seen.join(' -> ')}) —`
    + ' the rule is in force yet nothing is being stored, so the corpus still pays full origin TTFB.'
    + ' If a `cloudflare-cache-rule.mjs --apply` just ran, the ruleset change purged the edge cache'
    + ' and this clears on its own; otherwise the origin has stopped sending a cacheable response.',
  );
}

async function waitForSharedCacheHit(url, name) {
  const attempts = [];
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const result = await fetchText(url);
    assertPublicCacheable(result.resp, name);
    attempts.push(`cf=${cfCacheStatus(result.resp) || '-'},vercel=${vercelCacheStatus(result.resp) || '-'}`);
    if (isSharedCacheHit(result.resp)) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`${name}: URL never became a confirmed shared-cache HIT (${attempts.join('; ')})`);
}

describe(`live API cache/auth regression sweep (${LIVE ? 'ENABLED' : 'SKIPPED - set LIVE_API_CACHE_TESTS=1'})`, { skip: !LIVE }, () => {
  it('documents the Cloudflare rule assumptions and validates sweep guardrails', async () => {
    console.info([
      'Cloudflare/API cache assumptions under test:',
      'fake-auth responses are dynamic no-store and never cached 200s;',
      'anonymous public REST/RPC responses remain public-cacheable;',
      'MCP auth/protocol responses are no-store;',
      'OAuth metadata remains discoverable and cacheable;',
      'corpus, docs, blog, agent text files and the entry documents are Cloudflare-cached in their HTML representation only.',
    ].join(' '));
    assert.equal(LIVE, true);
    // Mutation guard: reverting assertNotCached200 to inspect only
    // CF-Cache-Status must make this fail. Production commonly exposes a
    // Vercel HIT without a Cloudflare HIT on this path.
    assert.throws(
      () => assertNotCached200(
        new Response(null, { headers: { 'x-vercel-cache': 'HIT' } }),
        'synthetic Vercel cache hit',
      ),
      /shared-cache HIT/,
    );

    const originalFetch = globalThis.fetch;
    const originalWarn = console.warn;
    const retryWarnings = [];
    let fetchCalls = 0;
    try {
      console.warn = (message) => retryWarnings.push(String(message));
      globalThis.fetch = async () => {
        fetchCalls += 1;
        if (fetchCalls === 1) throw new DOMException('', 'TimeoutError');
        return new Response('recovered');
      };
      const recovered = await fetchText('https://retry.invalid/document');
      assert.equal(recovered.bodyText, 'recovered');
      assert.equal(fetchCalls, 2, 'a GET should retry one transient timeout');
      assert.match(retryWarnings[0], /LIVE_SWEEP_FETCH_RETRY.*GET https:\/\/retry\.invalid\/document/);

      fetchCalls = 0;
      globalThis.fetch = async () => {
        fetchCalls += 1;
        throw new DOMException('', 'TimeoutError');
      };
      await assert.rejects(
        fetchText('https://retry.invalid/document', { headers: { Accept: 'text/markdown' } }),
        /GET https:\/\/retry\.invalid\/document \(Accept: text\/markdown\) timed out after 2 attempts/,
      );
      assert.equal(fetchCalls, 2, 'a persistent timeout should stop after one retry');

      fetchCalls = 0;
      await assert.rejects(
        fetchText('https://retry.invalid/mcp', { method: 'POST' }),
        /POST https:\/\/retry\.invalid\/mcp timed out after 1 attempt/,
      );
      assert.equal(fetchCalls, 1, 'a POST must not be retried');
    } finally {
      globalThis.fetch = originalFetch;
      console.warn = originalWarn;
    }
  });

  it('API User-Agent denials retain JSON 403s and nonblocked routes retain JSON 404s on both hosts', async () => {
    // Pin both production entry points: an override must not silently turn this
    // acceptance matrix into two reads of www or a preview deployment.
    for (const origin of ['https://worldmonitor.app', 'https://www.worldmonitor.app']) {
      for (const path of ['/api/agent-readiness-missing-endpoint', '/api/graphql']) {
        for (const ua of ['ora-agent', 'curl/8.7.1', 'WorldMonitor-ReadinessCheck/1.0']) {
          const url = `${origin}${path}`;
          const { resp, bodyText } = await fetchText(url, {
            redirect: 'follow', headers: { 'User-Agent': ua, Accept: 'application/json' },
          });
          const label = `${url} (${ua})`;
          console.info(`LIVE_AGENT_API_RESPONSE ${JSON.stringify({
            at: new Date().toISOString(), url, ua, finalUrl: resp.url,
            status: resp.status, contentType: resp.headers.get('content-type'),
            ray: resp.headers.get('cf-ray'), vercelId: resp.headers.get('x-vercel-id'),
            body: bodyText.slice(0, 600),
          })}`);
          const control = ua === 'WorldMonitor-ReadinessCheck/1.0';
          assert.equal(resp.status, control ? 404 : 403, `${label}: preserve access policy and missing-route status`);
          assert.match(resp.headers.get('content-type') || '', /application\/json/i, `${label}: error must be application/json`);
          const payload = JSON.parse(bodyText);
          if (control) {
            assert.equal(payload.error?.code, 'not_found', `${label}: origin must still report no endpoint`);
            assert.ok(payload.error.message?.includes(path), `${label}: missing endpoint must be identified`);
            assert.ok(typeof payload.error.hint === 'string' && payload.error.hint.trim(), `${label}: recovery hint required`);
          } else {
            for (const [field, value] of Object.entries(agentPolicy.blockedResponse)) {
              assert.equal(payload[field], value, `${label}: denial field ${field} must match the shared policy`);
            }
          }
        }
      }
    }
    markProbeCompleted('agent-api-errors');
  });

  it('bootstrap rejects fake auth as dynamic no-store while public weather stays cacheable', async () => {
    const fake = await fetchText(bust(`${API_BASE}/api/bootstrap?keys=weatherAlerts`), {
      headers: { 'X-WorldMonitor-Key': FAKE_WM_KEY },
    });
    assert.equal(fake.resp.status, 401);
    assertNoStore(fake.resp, 'bootstrap fake auth');
    assertNotCached200(fake.resp, 'bootstrap fake auth');
    assertNoSentinelLeak(fake.bodyText, 'bootstrap fake auth');

    // The CDN shield lives on the explicitly-marked URL (#5386). The bare URL is
    // still anonymous, but no-store — it shares a URL with credentialed callers,
    // so anything cacheable there could answer for the origin.
    const anon = await fetchText(`${PUBLIC_WEATHER_URL}`);
    assertPublicCacheable(anon.resp, 'bootstrap public weather');
    assert.match(anon.bodyText, /"data"\s*:/, 'bootstrap public weather: expected data envelope');

    const bareAnon = await fetchText(`${API_BASE}/api/bootstrap?keys=weatherAlerts`);
    assert.equal(bareAnon.resp.status, 200, 'bare weather URL must still answer anonymous callers');
    assertNoStore(bareAnon.resp, 'bootstrap bare anonymous weather');
    markProbeCompleted('bootstrap-auth');
  });

  it('an invalid key is never answered by a warm cache entry, on either weather URL', async () => {
    // #5386, fixed: the edge cache key does not include X-WorldMonitor-Key
    // (`vary: Origin` only), and neither Vercel nor Cloudflare would key on it —
    // so a URL that is BOTH publicly cacheable and credentialed will serve the
    // cached anonymous 200 to an invalid key once warm. Production did exactly
    // that on the bare `?keys=weatherAlerts` URL.
    //
    // The fix separates the two roles rather than trying to teach the CDN about
    // the header: `&public=1` is the cacheable URL (public by contract, for every
    // caller), and the bare URL is credentialed + no-store, so no edge node ever
    // holds an entry that can answer for the origin there.
    //
    // Both halves are asserted here because either one alone re-opens the hazard:
    // if the bare URL becomes cacheable again the 401 below turns back into a
    // cached 200, and if an entitled payload ever lands in the public entry the
    // structural assertions catch it. That second half is the #4497 shape this
    // whole suite exists to watch.
    const warm = await waitForSharedCacheHit(PUBLIC_WEATHER_URL, 'bootstrap public weather warm-up');

    // The public URL is public for every caller — a key attached here changes
    // nothing, by design (a CDN hit precedes handler auth).
    const publicWithBadKey = await fetchText(PUBLIC_WEATHER_URL, {
      headers: { 'X-WorldMonitor-Key': FAKE_WM_KEY },
    });
    assert.equal(publicWithBadKey.resp.status, 200, 'the marked public URL answers every caller identically');
    assert.match(
      cacheControl(publicWithBadKey.resp), /\bpublic\b/i,
      'the served response should be the public cached one, not a private authenticated payload',
    );
    assertNoSentinelLeak(publicWithBadKey.bodyText, 'invalid key on the public weather URL');

    // The load-bearing assertion: whatever the public entry holds must be the
    // ANONYMOUS payload shape. A divergence here would mean private data sitting
    // in a public cache entry — the actual #4497 incident.
    //
    // Asserted STRUCTURALLY, not by byte-length against a second fetch: this is
    // live weather data that changes between requests, and different edge nodes
    // hold differently-sized cache entries (observed 61512 vs 61287 for the same
    // logical response). A size comparison here fails for reasons that have
    // nothing to do with auth — the exact flakiness this test was added to remove.
    for (const [label, sample] of [['warm anonymous', warm], ['invalid key', publicWithBadKey]]) {
      const body = JSON.parse(sample.bodyText);
      assert.deepEqual(
        Object.keys(body).sort(), ['data', 'missing'],
        `${label}: public weather response must be the bootstrap envelope, nothing more`,
      );
      assert.deepEqual(
        Object.keys(body.data ?? {}), ['weatherAlerts'],
        `${label}: response must carry ONLY the public key that was requested — any additional ` +
          'key would mean an entitled payload is sitting in a public cache entry (#4497)',
      );
    }

    // The credentialed URL is the one that must fail closed. It is NOT
    // cache-busted on purpose: the whole point is that ordinary repeated traffic
    // cannot warm this URL into answering for the origin.
    //
    // First prove the EDGE never stores it. The origin emitting `no-store` is
    // only half the fix — a CDN rule that caches despite `no-store` would keep
    // the #5386 hazard alive while every origin-side unit test stayed green, and
    // this live sweep is the only place that difference is observable. Repeat
    // the anonymous read: if any node ever reports a shared-cache HIT, the URL
    // is warmable and an invalid key can be answered from it.
    const bareUrl = `${API_BASE}/api/bootstrap?keys=weatherAlerts`;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const anonRepeat = await fetchText(bareUrl);
      assert.equal(anonRepeat.resp.status, 200, `bare weather URL attempt ${attempt}`);
      assertNoStore(anonRepeat.resp, `bare weather URL attempt ${attempt}`);
      assert.equal(
        isSharedCacheHit(anonRepeat.resp), false,
        `bare weather URL attempt ${attempt}: the credentialed URL must never be served from a `
          + 'shared cache — a HIT here means the edge is storing it despite no-store (#5386)',
      );
    }

    const bareWithBadKey = await fetchText(bareUrl, {
      headers: { 'X-WorldMonitor-Key': FAKE_WM_KEY },
    });
    assert.equal(bareWithBadKey.resp.status, 401, 'an invalid key on the bare weather URL must reach the origin and 401');
    assertNoStore(bareWithBadKey.resp, 'invalid key on the bare weather URL');
    assertNotCached200(bareWithBadKey.resp, 'invalid key on the bare weather URL');
    assertNoSentinelLeak(bareWithBadKey.bodyText, 'invalid key on the bare weather URL');
    markProbeCompleted('warm-cache');
  });

  it('generated RPCs reject fake auth as dynamic no-store while public no-auth RPCs stay cacheable', async () => {
    const fake = await fetchText(bust(`${API_BASE}/api/market/v1/list-market-quotes?symbols=AAPL`), {
      headers: { 'X-WorldMonitor-Key': FAKE_WM_KEY },
    });
    assert.equal(fake.resp.status, 401);
    assertNoStore(fake.resp, 'generated RPC fake auth');
    assertNotCached200(fake.resp, 'generated RPC fake auth');
    assertNoSentinelLeak(fake.bodyText, 'generated RPC fake auth');

    const publicRpc = await fetchText(`${API_BASE}/api/intelligence/v1/get-china-decision-signals`);
    assertPublicCacheable(publicRpc.resp, 'public no-auth RPC');
    assert.match(publicRpc.bodyText, /"payloadJson"\s*:/, 'public no-auth RPC: expected signal payload');

    // The four map RPCs left the anonymous surface once the embed moved to
    // /api/embed/map-frame. Anonymous callers now get the ordinary 401, and it
    // must be no-store so no shared entry can answer one.
    const closedRpc = await fetchText(`${API_BASE}/api/conflict/v1/list-acled-events`);
    assert.equal(closedRpc.resp.status, 401, 'the former anonymous map RPC must require a credential');
    assertNoStore(closedRpc.resp, 'former anonymous map RPC');
    markProbeCompleted('generated-rpc');
  });

  it('premium RPC fake auth fails closed without shared cache headers', async () => {
    const fake = await fetchText(bust(`${API_BASE}/api/market/v1/analyze-stock?symbol=AAPL`), {
      headers: { 'X-WorldMonitor-Key': FAKE_WM_KEY },
    });
    assert.equal(fake.resp.status, 401);
    assertNoStore(fake.resp, 'premium RPC fake auth');
    assertNotCached200(fake.resp, 'premium RPC fake auth');
    assertNoSentinelLeak(fake.bodyText, 'premium RPC fake auth');
    markProbeCompleted('premium-rpc');
  });

  // Cloudflare's generic credential bypass keys on Authorization and the two key
  // headers, not Cookie (browsers send a session cookie on nearly every call, so
  // adding it would disable edge caching). The origin is therefore the only
  // thing keeping a cookie-credentialed response out of the shared cache.
  it('premium RPC cookie credential fails closed and is never a shared-cache entry', async () => {
    const url = `${API_BASE}/api/market/v1/analyze-stock?symbol=AAPL`;
    const init = { headers: { Cookie: `__Host-wm-pro-key=${FAKE_WM_KEY}` } };
    const fake = await fetchText(bust(url), init);
    assert.equal(fake.resp.status, 401);
    assertNoStore(fake.resp, 'premium RPC cookie credential');
    assertNotCached200(fake.resp, 'premium RPC cookie credential');
    assertNoSentinelLeak(fake.bodyText, 'premium RPC cookie credential');
    await assertRepeatedNeverCloudflareHit(url, { expectedStatus: 401, label: 'premium RPC cookie credential, warm URL', init });
    markProbeCompleted('premium-rpc-cookie');
  });

  it('MCP OPTIONS, public discovery, and gated data method are protocol-valid no-store responses', async () => {
    const options = await fetchText(`${WEB_BASE}/mcp`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://claude.ai',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(options.resp.status, 204);
    assert.match(options.resp.headers.get('access-control-allow-methods') || '', /\bPOST\b/);
    assertNoStore(options.resp, 'MCP OPTIONS');

    // A bare GET (no Last-Event-ID) is a client opening the OPTIONAL standalone
    // server->client SSE stream. This stateless route offers none, so the MCP
    // Streamable HTTP spec requires 405 (SDK clients treat it as the graceful
    // "no standalone stream" signal). Returning 401 here surfaces to a strict
    // client as `Failed to open SSE stream: Unauthorized` and is scored as a
    // failed protocol handshake by agent-readiness scanners.
    const bareGet = await fetchText(`${WEB_BASE}/mcp`, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
    });
    assert.equal(bareGet.resp.status, 405, 'unauthenticated standalone SSE-stream open must be 405, never 401');
    assert.match(bareGet.resp.headers.get('allow') || '', /\bPOST\b/, '405 must advertise Allow (RFC 9110 §15.5.6)');

    // The transport challenges the handshake so connectors offer sign-in.
    // Machine discovery remains anonymous on the well-known alias.
    const initializeRequest = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'worldmonitor-live-sweep', version: '1.0' },
        },
      }),
    };
    const challenge = await fetchText(`${WEB_BASE}/mcp`, initializeRequest);
    assert.equal(challenge.resp.status, 401, 'anonymous transport initialize must challenge for sign-in');
    assert.match(challenge.resp.headers.get('www-authenticate') || '', /^Bearer .*resource_metadata=/);
    assertNoStore(challenge.resp, 'MCP anonymous transport initialize');
    assert.equal(isSharedCacheHit(challenge.resp), false, 'the auth challenge must not be a shared-cache HIT');
    const challengeBody = JSON.parse(challenge.bodyText);
    assert.equal(challengeBody.id, 1);
    assert.equal(challengeBody.error?.code, -32001);

    const discover = await fetchText(`${WEB_BASE}/.well-known/mcp`, initializeRequest);
    assert.equal(discover.resp.status, 200, 'unauthenticated initialize is public discovery');
    assertNoStore(discover.resp, 'MCP anonymous initialize');
    assert.equal(isSharedCacheHit(discover.resp), false, 'anonymous discovery must not be a shared-cache HIT');
    const discoveryBody = JSON.parse(discover.bodyText);
    assert.equal(discoveryBody.id, 1);
    assert.equal(discoveryBody.result?.protocolVersion, '2025-03-26');
    assert.ok(discover.resp.headers.get('mcp-session-id'), 'discovery must issue an MCP session id');

    // resources/list is catalog-enumeration discovery (like tools/list): the
    // `initialize` handshake advertises the `resources` capability, so an
    // unauthenticated resources/list MUST return the catalog (orank's
    // mcp-resource-listing check), not a 401.
    const resourceList = await fetchText(`${WEB_BASE}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} }),
    });
    assert.equal(resourceList.resp.status, 200, 'unauthenticated resources/list is public discovery');
    assertNoStore(resourceList.resp, 'MCP anonymous resources/list');
    const resourceBody = JSON.parse(resourceList.bodyText);
    assert.ok(
      Array.isArray(resourceBody.result?.resources) && resourceBody.result.resources.length >= 1,
      'anonymous resources/list must enumerate a non-empty resource catalog',
    );

    // orank mcp-resource-quality: EVERY resources/list entry must resources/read
    // cleanly for an anonymous caller: a non-empty payload of its declared
    // type, not a 401.
    for (const resource of resourceBody.result.resources) {
      const read = await fetchText(`${WEB_BASE}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: resource.uri } }),
      });
      assert.equal(read.resp.status, 200,
        `anonymous resources/read ${resource.uri} must be public (orank mcp-resource-quality)`);
      assertNoStore(read.resp, `MCP anonymous resources/read ${resource.uri}`);
      const readBody = JSON.parse(read.bodyText);
      assert.equal(readBody.error, undefined,
        `anonymous resources/read ${resource.uri} must not error: ${JSON.stringify(readBody.error)}`);
      const content = readBody.result?.contents?.[0];
      // Same per-URI rule as the in-process sibling check in
      // tests/mcp-resources.test.mjs: `ui://` app shells are
      // `text/html;profile=mcp-app` (api/mcp/ui/shell.ts), the static agent
      // guide is `text/markdown` (api/mcp/resources/index.ts), and every
      // other resource is JSON data. Exact match, so a resource declaring
      // another resource's type still fails.
      const isUiShell = resource.uri.startsWith('ui://');
      const isAgentGuide = resource.uri === 'worldmonitor://guide/agents';
      const expectedMime = isUiShell
        ? 'text/html;profile=mcp-app'
        : isAgentGuide ? 'text/markdown' : 'application/json';
      assert.equal(content?.mimeType, expectedMime,
        `resources/read ${resource.uri} must declare a valid mimeType`);
      assert.ok(typeof content?.text === 'string' && content.text.length > 0,
        `resources/read ${resource.uri} must return non-empty content`);
      // Content must actually parse as what it declares.
      if (isUiShell) {
        assert.match(content.text, /^\s*<!doctype html/i,
          `resources/read ${resource.uri} declares HTML but did not return an HTML document`);
      } else if (isAgentGuide) {
        assert.doesNotMatch(content.text, /^\s*(<|\{)/,
          `resources/read ${resource.uri} declares Markdown but returned HTML or JSON`);
      } else {
        JSON.parse(content.text); // valid JSON for the declared mimeType
      }
    }

    // A DATA/quota method stays gated: unauthenticated `tools/call` must be a
    // no-store, dynamic 401 carrying the OAuth resource_metadata hint.
    const post = await fetchText(`${WEB_BASE}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_market_data', arguments: {} },
      }),
    });
    assert.equal(post.resp.status, 401);
    assert.match(post.resp.headers.get('www-authenticate') || '', /resource_metadata=/);
    assertNoStore(post.resp, 'MCP unauthenticated data method');

    const body = JSON.parse(post.bodyText);
    assert.equal(body.error?.code, -32001);
    markProbeCompleted('mcp-protocol');
  });

  it('OAuth metadata remains discoverable and cacheable', async () => {
    const protectedResource = await fetchText(`${WEB_BASE}/.well-known/oauth-protected-resource`);
    assertPublicCacheable(protectedResource.resp, 'OAuth protected-resource metadata');
    const resourceBody = JSON.parse(protectedResource.bodyText);
    assert.equal(resourceBody.resource, WEB_BASE);
    assert.ok(Array.isArray(resourceBody.authorization_servers));

    const authServer = await fetchText(`${API_BASE}/.well-known/oauth-authorization-server`);
    assertPublicCacheable(authServer.resp, 'OAuth authorization-server metadata');
    const authBody = JSON.parse(authServer.bodyText);
    assert.equal(authBody.issuer, API_BASE);
    assert.equal(authBody.token_endpoint, `${API_BASE}/oauth/token`);
    markProbeCompleted('oauth-metadata');
  });

  // The Cloudflare half of the corpus edge-cache pair (#7659). `isSharedCacheHit`
  // above accepts a Vercel HIT, and the corpus was ALWAYS a Vercel HIT — that is
  // precisely why this regression survived unseen for months while every offline
  // assertion stayed green. Only cf-cache-status can see it.
  //
  // `DYNAMIC` is the exact fingerprint: Cloudflare reports it when a cache rule
  // has declared the response ineligible, before origin cache headers get a vote.
  // An eligible document reports MISS / HIT / EXPIRED / REVALIDATED depending on
  // which edge server answered, so "not DYNAMIC" is the deterministic form of
  // "the rule is in force" — demanding a HIT would be a coin flip on a cold POP.
  it('serves the corpus from the Cloudflare edge, and only its query-free canonical', async () => {
    const canonical = await waitForCloudflareHit(CORPUS_DOCUMENT_URL, 'corpus document');
    assert.equal(
      canonical.resp.headers.get('cdn-cache-control'),
      CORPUS_EDGE_CACHE_CONTROL,
      'corpus document must still advertise the 600s shared TTL the cache rule honours',
    );

    // Negative control, and the safety boundary the rule was scoped around:
    // middleware.ts answers a bot-UA request carrying utm_*/ref with a 308 to the
    // clean URL under `Vary: User-Agent`, and Cloudflare honours Vary only for
    // Accept-Encoding. Query-bearing corpus URLs must therefore stay ineligible,
    // or a crawler's redirect could be replayed to a human and strip `ref`
    // before referral capture. This sweep's own UA is not bot-shaped, so the
    // tagged request gets the page rather than the redirect.
    // `redirect: 'manual'` so a 308 fails on the assertion that names it. Following
    // the redirect would land on the cached canonical and fail the DYNAMIC check
    // below instead — still red, but pointing at the wrong cause.
    const tagged = await fetchText(`${CORPUS_DOCUMENT_URL}?utm_source=live-cache-sweep`, { redirect: 'manual' });
    assert.equal(tagged.resp.status, 200, 'the tagged URL must reach the page, not the bot redirect —'
      + ' otherwise this control passes for the wrong reason');
    // Same two-value set the positive assertion treats as "not edge-cached".
    // Demanding exactly DYNAMIC would turn this 6-hourly gate red the day
    // Cloudflare answers BYPASS for an unrelated reason.
    assert.ok(
      ['DYNAMIC', 'BYPASS'].includes(cfCacheStatus(tagged.resp).toUpperCase()),
      'query-bearing corpus URLs must stay out of the Cloudflare cache — they reach a'
        + ` User-Agent-dependent redirect that Cloudflare cannot vary on (got ${cfCacheStatus(tagged.resp) || 'absent'})`,
    );

    await assertRepeatedNeverCloudflareHit(`${WWW_BASE}/countries`, {
      expectedStatus: 308,
      label: 'bare corpus family redirect',
      init: { redirect: 'manual' },
    });
    await assertRepeatedNeverCloudflareHit(`${WWW_BASE}/countries/live-cache-sweep-not-a-country/`, {
      expectedStatus: 404,
      label: 'missing corpus document',
    });
    markProbeCompleted('corpus-edge-cache');
  });

  // #7747: the same rule re-admits the rest of the sitemap-declared surface. One
  // document per origin type — the Mintlify proxy, Astro static output, a plain
  // public/ text file — because each reaches Cloudflare through a different path
  // and can regress alone (a vercel.json header rule, a rewrite reorder, a
  // Mintlify header change). The negative controls are the boundary the rule was
  // widened around: these URLs answer with markdown (and once an RSC flight) when asked,
  // Cloudflare keys only on the URL, so a negotiating request must stay
  // ineligible — never a HIT, and still the negotiated body — or a browser could
  // be handed a crawler's markdown for ten minutes.
  it('serves the docs, blog and agent text files from the Cloudflare edge, HTML representation only', async () => {
    for (const [url, name] of [
      [`${WWW_BASE}/docs/documentation`, 'docs document'],
      [`${WWW_BASE}/blog/`, 'blog index'],
      [`${WWW_BASE}/llms.txt`, 'llms.txt'],
      // #7869. The sitemaps are the one claimed family whose eligibility no
      // probe covered, and the half that grants it lives in the live Cloudflare
      // zone, not in the repo — so a merge that never runs
      // `scripts/cloudflare-cache-rule.mjs --apply` leaves them DYNAMIC with
      // every offline test still green. This is the probe that notices. Both
      // are listed: the index and the URL set reach Cloudflare as separate
      // objects and #7749 already shipped a half-pair for them once.
      [`${WWW_BASE}/sitemap.xml`, 'root sitemap index'],
      [`${WWW_BASE}/sitemap-main.xml`, 'root sitemap URL set'],
    ]) {
      const { resp } = await waitForCloudflareHit(url, name);
      assert.equal(
        resp.headers.get('cdn-cache-control'),
        CORPUS_EDGE_CACHE_CONTROL,
        `${name} must advertise the 600s shared TTL the cache rule honours`,
      );
    }

    // Single-representation files are exempt from the representation guard, so an
    // agent that advertises its media type still gets the edge cache. Positive
    // control for the exemption; the markdown checks below are its negative.
    const plainText = await waitForCloudflareHit(
      `${WWW_BASE}/llms.txt`,
      'llms.txt for an agent sending Accept: text/plain',
      { headers: { Accept: 'text/plain' } },
    );
    assert.match(plainText.resp.headers.get('content-type') || '', /text\/plain/);

    // The representation an RSC request receives is Mintlify's choice, not ours:
    // its Next.js renderer answered with a flight, and the renderer it moved to
    // in November 2026 answers with HTML. Either way the request must stay
    // ineligible, so the cache-rule guard is ready if a flight comes back. The
    // cache status is the assertion; a cached HTML document would read HIT.
    const flight = await fetchText(`${WWW_BASE}/docs/documentation`, { headers: { RSC: '1' } });
    assert.equal(flight.resp.status, 200, 'docs RSC request must still be served');
    assert.match(
      flight.resp.headers.get('content-type') || '',
      /text\/x-component|text\/html/,
      'an RSC request must receive the flight or the HTML document',
    );
    // "Not HIT" is the wrong assertion for a negative control: MISS means the
    // edge just stored the negotiated body under the HTML URL, which is the
    // poisoning itself. A declined request reads DYNAMIC (or BYPASS).
    assert.ok(
      ['DYNAMIC', 'BYPASS'].includes(cfCacheStatus(flight.resp).toUpperCase()),
      `RSC requests must stay out of the Cloudflare cache — MISS means a negotiated body was just stored under the HTML URL (got ${cfCacheStatus(flight.resp) || 'absent'})`,
    );

    for (const url of [`${WWW_BASE}/blog/`, `${WWW_BASE}/docs/documentation`]) {
      const markdown = await fetchText(url, { headers: { Accept: 'text/markdown' } });
      assert.equal(markdown.resp.status, 200, `${url}: markdown request must still be served`);
      assert.match(
        markdown.resp.headers.get('content-type') || '',
        /text\/markdown/,
        `${url}: Accept: text/markdown must still negotiate markdown, not a cached HTML document`,
      );
      assert.ok(
        ['DYNAMIC', 'BYPASS'].includes(cfCacheStatus(markdown.resp).toUpperCase()),
        `${url}: the markdown representation must stay out of the Cloudflare cache — MISS means it was just stored under the HTML URL (got ${cfCacheStatus(markdown.resp) || 'absent'})`,
      );
    }

    // The docs MCP server shares the /docs prefix and is carved out by exact path.
    // Its status for a bare GET is the handler's business; that it is no-store
    // and never a Cloudflare HIT is this rule's. `Accept: application/json` keeps
    // the handler on its JSON-RPC branch — a `text/event-stream` GET would open
    // a stream that fetchText() could only end by timing out.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const mcp = await fetchText(`${WWW_BASE}/docs/mcp`, { headers: { Accept: 'application/json' } });
      assertNoStore(mcp.resp, `docs MCP endpoint attempt ${attempt}`);
      assert.notEqual(cfCacheStatus(mcp.resp).toUpperCase(), 'HIT', `docs MCP endpoint attempt ${attempt}: must never be a Cloudflare HIT`);
    }
    markProbeCompleted('document-edge-cache');
  });

  // #7804: the two entry documents moved out of the dashboard-managed "WWW
  // entry HTML" rule, which had no representation guard, into the same rule as
  // the corpus. Three representations meet at `/`: the HTML shell, Vercel's
  // markdown rendering for `Accept: text/markdown` (under the same cacheable
  // header, so an admitted request would be STORED under / for every browser
  // on that edge server), and middleware.ts's /home.md rewrite for the declared
  // AI agents (no-store). Only the first may ever come from the Cloudflare cache.
  //
  // Order matters and each step protects the next. The canary asks for the
  // document with `RSC: 1`: the guarded rule declines it (DYNAMIC), while the
  // retired rule admitted it — and the shell answers HTML to that header, so an
  // admitted canary can only ever store the HTML the URL should hold, on a warm
  // or a cold edge server alike. Only a declined canary licenses the markdown
  // probe, the request that would poison an unguarded zone; MISS on that probe
  // is the store itself, so it is asserted as DYNAMIC/BYPASS, never merely
  // "not HIT". The final read with the sweep's own User-Agent is the
  // after-the-fact detector: if it ever answers markdown, the edge is handing a
  // crawler's body to browsers and needs a purge before anything else.
  it('serves the entry documents from the Cloudflare edge, HTML representation only (#7804)', async () => {
    const guardHint = 'the guarded "WWW corpus HTML" rule does not own this URL yet: run'
      + ' `node scripts/cloudflare-cache-rule.mjs --apply` (it retires the unguarded "WWW entry HTML" rule)'
      + ' before this probe may continue';
    for (const [url, name, edgeCacheControl] of [
      [`${WWW_BASE}/`, 'homepage', CORPUS_EDGE_CACHE_CONTROL],
      [`${WWW_BASE}/dashboard`, 'dashboard entry', DASHBOARD_EDGE_CACHE_CONTROL],
    ]) {
      const { resp } = await waitForCloudflareHit(url, name);
      assert.match(resp.headers.get('content-type') || '', /text\/html/, `${name}: the stored representation must be the HTML shell`);
      assert.equal(
        resp.headers.get('cdn-cache-control'),
        edgeCacheControl,
        `${name} must advertise the shared TTL the cache rule honours`,
      );

      const canary = await fetchText(url, { headers: { RSC: '1' } });
      assert.equal(canary.resp.status, 200, `${name}: the canary request must still be served`);
      assert.ok(
        ['DYNAMIC', 'BYPASS'].includes(cfCacheStatus(canary.resp).toUpperCase()),
        `${name}: a request the representation guard declines was admitted to the cache`
          + ` (cf-cache-status: ${cfCacheStatus(canary.resp) || 'absent'}); ${guardHint}`,
      );

      const markdown = await fetchText(url, { headers: { Accept: 'text/markdown' } });
      assert.equal(markdown.resp.status, 200, `${name}: markdown request must still be served`);
      assert.match(
        markdown.resp.headers.get('content-type') || '',
        /text\/markdown/,
        `${name}: Accept: text/markdown must still negotiate markdown, not a cached HTML document`,
      );
      assert.ok(
        ['DYNAMIC', 'BYPASS'].includes(cfCacheStatus(markdown.resp).toUpperCase()),
        `${name}: the markdown representation must stay out of the Cloudflare cache — MISS means it was just stored under the HTML URL (got ${cfCacheStatus(markdown.resp) || 'absent'})`,
      );

      const after = await fetchText(url);
      assert.match(
        after.resp.headers.get('content-type') || '',
        /text\/html/,
        `${name}: browsers are being handed a negotiated body from the edge — purge ${url} at Cloudflare now, then repair the rule`,
      );
    }

    // The homepage's third representation: middleware.ts rewrites GET / to
    // /home.md for the declared AI agents under `Vary: User-Agent`, which
    // Cloudflare ignores. The rule carves those agents out of the / claim, so a
    // crawler must get its markdown from the origin and never the stored
    // browser HTML. This probe cannot store anything (the origin answers
    // no-store); it is not the canary because on a cold edge server an unguarded
    // zone would also fetch the markdown from the origin and pass it.
    const crawler = await fetchText(`${WWW_BASE}/`, { headers: { 'User-Agent': 'GPTBot/1.0 (+live-cache-sweep)' } });
    assert.equal(crawler.resp.status, 200, 'homepage for a declared AI agent must still be served');
    assert.match(
      crawler.resp.headers.get('content-type') || '',
      /text\/markdown/,
      'a declared AI agent must receive the markdown homepage, not the cached HTML shell',
    );
    assert.ok(
      ['DYNAMIC', 'BYPASS'].includes(cfCacheStatus(crawler.resp).toUpperCase()),
      `the agent homepage must stay out of the Cloudflare cache (got ${cfCacheStatus(crawler.resp) || 'absent'})`,
    );
    markProbeCompleted('entry-document-edge-cache');
  });

  // The #4497 incident class is a CACHED 200 of private/authenticated data — the
  // negative (401) cases above cannot catch it. With a real MCP-authorized key
  // (WM_LIVE_TEST_KEY, never committed), execute a gated data tool and assert
  // the authenticated 200 is no-store and not served from a shared-cache HIT.
  // Public discovery cannot prove that the credential or entitlement works.
  // Skipped unless the key is set.
  it('authenticated MCP 200 is no-store and never a shared-cache HIT', { skip: !process.env.WM_LIVE_TEST_KEY }, async () => {
    const post = await fetchText(`${WEB_BASE}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-WorldMonitor-Key': process.env.WM_LIVE_TEST_KEY,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_market_data', arguments: { symbols: ['AAPL'] } },
      }),
    });
    assert.equal(post.resp.status, 200, 'authenticated MCP data call should succeed (WM_LIVE_TEST_KEY must be a valid MCP-authorized key)');
    assertNoStore(post.resp, 'authenticated MCP 200');
    assert.equal(isSharedCacheHit(post.resp), false, 'authenticated MCP 200 must not be a shared-cache HIT');

    const body = JSON.parse(post.bodyText);
    assert.equal(body.error, undefined, `authenticated MCP data call must not return a JSON-RPC error: ${JSON.stringify(body.error)}`);
    assert.ok(
      Array.isArray(body.result?.content) && typeof body.result.content[0]?.text === 'string',
      'authenticated MCP data call must return a tool content payload',
    );
    const payload = JSON.parse(body.result.content[0].text);
    assert.ok(payload && typeof payload === 'object' && 'data' in payload,
      'authenticated MCP data call must return the market-data cache envelope');
  });
});
