/**
 * Tests for U4 — consent page Pro CTA + "Use API key instead" disclosure.
 *
 * Scope: only the `consentPage(...)` HTML render. The handler logic (POST
 * dispatch, nonce mint, redis ops, validateApiKey) is unchanged by U4 and
 * is exercised by the existing OAuth integration tests; here we only assert
 * the HTML invariants the apex bridge (U3) and the legacy form path (U6+)
 * both depend on.
 *
 * `consentPage` is exported from api/oauth/authorize.js solely for these
 * tests — handler logic uses it via the module-internal call sites at lines
 * 215 and 302.
 */

import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, afterEach, before, describe, it } from 'node:test';

import authorizeHandler, { consentPage } from '../api/oauth/authorize.js';
import { OAUTH_BIND_COOKIE, hashOAuthBindValue } from '../api/oauth/_browser-binding.js';

const BASE_PARAMS = {
  client_name: 'Claude Desktop',
  redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
  client_id: 'client_abc',
  response_type: 'code',
  code_challenge: 'a'.repeat(43),
  code_challenge_method: 'S256',
  state: '',
};

const NONCE = 'nonce_xyz_12345';

async function renderHtml(params, nonce, errorMsg) {
  const res = consentPage(params, nonce, errorMsg);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  return await res.text();
}

describe('consentPage — ChatGPT sign-in carries no plan offer', () => {
  // OpenAI rejected 2.10.1 for offering subscriptions inside ChatGPT. The
  // reviewer signs in through this page, so it must not mention Pro or link
  // to /pro when the client redirects to ChatGPT.
  const CHATGPT = { ...BASE_PARAMS, client_name: 'ChatGPT', redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };

  it('drops the Pro note and every /pro link for a ChatGPT redirect', async () => {
    const html = await renderHtml(CHATGPT, NONCE);
    assert.match(html, /<p class="cta-note">A free account works\.<\/p>/);
    assert.doesNotMatch(html, /\bPro\b/);
    assert.doesNotMatch(html, /worldmonitor\.app\/pro/);
    assert.match(html, /<a id="tk" role="button" tabindex="0">Use API key instead<\/a>/);
  });

  it('tells the grant page it is serving ChatGPT, and keeps the nonce first', async () => {
    const html = await renderHtml(CHATGPT, NONCE);
    const href = html.match(/<a id="pc"[^>]*href="([^"]+)"/)[1].replaceAll('&amp;', '&');
    const u = new URL(href);
    assert.equal(u.origin + u.pathname, 'https://worldmonitor.app/mcp-grant');
    assert.deepEqual([...u.searchParams.entries()], [['nonce', NONCE], ['surface', 'chatgpt']]);
  });

  it('keeps the Pro note and links for other clients', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE);
    assert.match(html, /Pro raises the daily allowance/);
    assert.match(html, /worldmonitor\.app\/pro/);
  });
});

describe('consentPage — Pro CTA structure (U4)', () => {
  it('renders the brand-green Pro CTA as a top-level <a> with the apex grant URL', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE);
    // CTA element exists with stable id and class for U3+settings UI to depend on.
    assert.match(html, /<a id="pc" class="pro-cta"[^>]*>Sign in to World Monitor<\/a>/);
    // The free-account note sits under the CTA in its own readable style
    // (#8a8a8a on the #111 card is about 5.5:1), not the dim .hint (#333).
    assert.match(html, /<\/a>\n<p class="cta-note">A free account works\. Pro raises the daily allowance\.<\/p>/);
    assert.match(html, /\.cta-note\{[^}]*color:#8a8a8a/);
    // Brand green at the CSS layer (matches existing #2d8a6e for the Authorize
    // button family — keeps visual identity consistent with htmlError + logo).
    assert.match(html, /\.pro-cta\{[^}]*background:#2d8a6e/);
  });

  it('Pro CTA href is exactly https://worldmonitor.app/mcp-grant?nonce=<n> — no www, no return_to, no extra params', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE);
    const m = html.match(/<a id="pc"[^>]*href="([^"]+)"/);
    assert.ok(m, 'pro-cta anchor with href must exist');
    const href = m[1];
    // Exact wire format (the apex page reads oauth:nonce:<nonce> itself; we
    // do NOT forward client_id / redirect_uri / state via URL — U3 contract).
    assert.equal(href, `https://worldmonitor.app/mcp-grant?nonce=${NONCE}`);
    // Defense-in-depth structural assertions in case the regex above ever
    // matches an unrelated <a id="pc">.
    const u = new URL(href);
    assert.equal(u.origin, 'https://worldmonitor.app');
    assert.equal(u.pathname, '/mcp-grant');
    assert.equal(u.searchParams.get('nonce'), NONCE);
    assert.equal([...u.searchParams.keys()].length, 1, 'no extra query params allowed');
  });

  it('Pro CTA nonce is URL-encoded (defends against malformed nonce shapes from upstream)', async () => {
    // Prod nonces are crypto.randomUUID() (all safe chars) but consentPage
    // must still encode defensively in case any future caller passes a
    // raw value with reserved characters.
    const weirdNonce = 'a b&c=d';
    const html = await renderHtml(BASE_PARAMS, weirdNonce);
    const m = html.match(/<a id="pc"[^>]*href="([^"]+)"/);
    assert.ok(m);
    assert.equal(m[1], 'https://worldmonitor.app/mcp-grant?nonce=a%20b%26c%3Dd');
  });

  it('renders the "Use API key instead" disclosure link below the Pro CTA', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE);
    assert.match(html, /<div class="disclosure" id="dt"><a id="tk" role="button" tabindex="0">Use API key instead<\/a><\/div>/);
  });

  it('API-key form is in the DOM but hidden by default (display:none)', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE);
    // Form still in DOM (so the toggle has something to reveal without a
    // re-render round-trip).
    assert.match(html, /<form id="cf"[^>]*style="display:none[^"]*"/);
    assert.match(html, /<input type="password" id="api_key"/);
    // Existing POST action target must be preserved (nothing about the
    // legacy submit path is changed by U4).
    assert.match(html, /method="POST" action="https:\/\/api\.worldmonitor\.app\/oauth\/authorize"/);
  });

  it('inline script wires the disclosure click handler + #api-key fragment + errorMsg auto-show', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE);
    // Single-IIFE inline script (no external assets — edge runtime constraint).
    assert.match(html, /<script>\(function\(\)\{/);
    // Reveal triggers — three of them, all going through the same showForm() helper.
    assert.match(html, /window\.location\.hash==='#api-key'/);
    assert.match(html, /tk\.addEventListener\('click'/);
    assert.match(html, /em\.textContent\.length>0/);
    // Existing form-submit XHR handler is preserved verbatim except now
    // wrapped in the IIFE — assert the load-bearing pieces are still there.
    assert.match(html, /'\/oauth\/authorize'/);
    assert.match(html, /'invalid_key'/);
  });
});

describe('consentPage — error-state form-visible behaviour (U4)', () => {
  it('errorMsg present: the <p class="error"> renders WITHOUT inline display:none — script then auto-reveals form', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE, 'Invalid API key. Please check and try again.');
    // Default state: error <p> is hidden via inline style. Error state: the
    // attribute is omitted. The inline script reads textContent to decide
    // whether to call showForm() — so the form pops open without a server
    // round-trip when the user retries.
    assert.match(html, /<p class="error" id="ke">Invalid API key/);
    assert.doesNotMatch(html, /<p class="error" id="ke" style="display:none">Invalid API key/);
  });

  it('errorMsg empty (default render): the <p class="error"> has inline display:none and is empty', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE);
    assert.match(html, /<p class="error" id="ke" style="display:none"><\/p>/);
  });

  it('errorMsg HTML-escapes — XSS defense (same escapeHtml as the rest of the page)', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE, '<script>alert(1)</script>');
    assert.doesNotMatch(html, /<p class="error" id="ke"><script>alert\(1\)<\/script>/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });
});

describe('consentPage — XSS defense for client metadata (U4)', () => {
  it('escapes client_name in the consent header (XSS defense)', async () => {
    // redirect_uri is allowlisted upstream (handler's `uris.includes(...)`
    // gate at lines 202+283), so a malformed-URI redirect_uri never reaches
    // consentPage in production. The realistic XSS vector is client_name —
    // anything in the registered client metadata flows into the page.
    const evilParams = {
      ...BASE_PARAMS,
      client_name: '"><script>alert(1)</script>',
    };
    const html = await renderHtml(evilParams, NONCE);
    // Raw injection must not appear anywhere.
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    // Escaped form must appear in the client-name area.
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    // The Pro CTA href is built from the nonce only (NOT from client_name
    // or redirect_uri) — so a malicious client_name CANNOT influence it.
    const m = html.match(/<a id="pc"[^>]*href="([^"]+)"/);
    assert.equal(m[1], `https://worldmonitor.app/mcp-grant?nonce=${NONCE}`);
  });

  it('rejects (via URL constructor) a redirect_uri that fails to parse — production handler allowlists URIs upstream, so consentPage assumes parseable input', async () => {
    // Codifying the contract: consentPage's `new URL(redirect_uri)` is the
    // last line of defense AFTER the handler's `uris.includes(...)` gate.
    // If a future refactor removes the upstream allowlist, this fail-fast
    // throw is the right behaviour (better than producing a malformed page).
    assert.throws(
      () => consentPage({ ...BASE_PARAMS, redirect_uri: 'not-a-url' }, NONCE),
      /Invalid URL/,
    );
  });

  it('"Unknown Client" fallback (handler line ~217) still renders the Pro CTA correctly', async () => {
    const html = await renderHtml({ ...BASE_PARAMS, client_name: 'Unknown Client' }, NONCE);
    assert.match(html, /<div class="client-name">Unknown Client wants access<\/div>/);
    assert.match(html, /<a id="pc" class="pro-cta"[^>]*>Sign in to World Monitor<\/a>/);
    const m = html.match(/<a id="pc"[^>]*href="([^"]+)"/);
    assert.equal(m[1], `https://worldmonitor.app/mcp-grant?nonce=${NONCE}`);
  });
});

describe('consentPage — preserved invariants (regression guard for U6+)', () => {
  it('CSRF nonce is escaped into the hidden _nonce input', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE);
    assert.match(html, new RegExp(`<input type="hidden" name="_nonce" id="nn" value="${NONCE}">`));
  });

  it('CSRF nonce is HTML-escaped (defense against any future non-UUID nonce mint)', async () => {
    const html = await renderHtml(BASE_PARAMS, '"><x>');
    // Hidden input value must be escaped; raw injection must not appear.
    assert.doesNotMatch(html, /value=""><x>"/);
    assert.match(html, /value="&quot;&gt;&lt;x&gt;"/);
  });

  it('client_name and redirect host appear in the client-hd block', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE);
    assert.match(html, /<div class="client-name">Claude Desktop wants access<\/div>/);
    assert.match(html, /<div class="client-host">via claude\.ai<\/div>/);
  });

  it('a custom-scheme redirect shows its scheme, not a bare pseudo-host (cursor:// deeplink)', async () => {
    const html = await renderHtml({ ...BASE_PARAMS, redirect_uri: 'cursor://anysphere.cursor-mcp/oauth/callback' }, NONCE);
    assert.match(html, /<div class="client-host">via cursor:\/\/anysphere\.cursor-mcp<\/div>/);
  });

  it('all five scope bullets are still listed (anti-phishing — user sees what they grant)', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE);
    assert.match(html, /Real-time news/);
    assert.match(html, /flight tracking/);
    assert.match(html, /Weather alerts/);
    assert.match(html, /Geopolitical risk/);
    assert.match(html, /stocks, commodities/);
  });

  it('legacy "Get an API key" footer link is preserved', async () => {
    const html = await renderHtml(BASE_PARAMS, NONCE);
    assert.match(html, /href="https:\/\/www\.worldmonitor\.app\/pro"/);
  });

  it('PAGE_HEADERS contract preserved: text/html + DENY + no-store + Pragma', async () => {
    const res = consentPage(BASE_PARAMS, NONCE);
    assert.equal(res.headers.get('Content-Type'), 'text/html; charset=utf-8');
    assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.equal(res.headers.get('Pragma'), 'no-cache');
  });
});

// /oauth/authorize has its own CSP rule in vercel.json, after the site-wide
// catch-all; the last matching rule sets the header. An inline script runs
// only when its SHA-256 hash is listed there. A blocked consent script leaves
// "Use API key instead" with no click handler, so the API-key path is
// unreachable.
describe('consentPage — scripts allowed by the deployed CSP', () => {
  it('every inline script is allowed by its hash, not the static nonce', async () => {
    const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
    const rule = vercel.headers.findLast((h) => new RegExp(`^${h.source}$`).test('/oauth/authorize')
      && h.headers.some((x) => x.key === 'Content-Security-Policy'));
    assert.ok(rule, 'a vercel.json CSP rule must cover /oauth/authorize');
    const csp = rule.headers.find((x) => x.key === 'Content-Security-Policy').value;
    const scriptSrc = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src ')).split(/\s+/);

    const html = await renderHtml(BASE_PARAMS, NONCE);
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script[^>]*>/gi)];
    assert.ok(scripts.length > 0, 'consent page must render its disclosure script');
    assert.ok(!scriptSrc.includes("'nonce-wm-static-bootstrap'"), 'the route CSP must not trust the static nonce');
    for (const [, attrs, body] of scripts) {
      assert.doesNotMatch(attrs, /\bnonce=/);
      const hash = `'sha256-${createHash('sha256').update(body).digest('base64')}'`;
      assert.ok(scriptSrc.includes(hash), `inline consent script is blocked by the CSP (hash=${hash})`);
    }
  });
});

// A DCR registration keeps the redirect URIs it was created with. Removing one
// from ALLOWED_REDIRECT_URIS must stop the API-key path from issuing codes to
// it, as the Pro path (mcp-grant-mint.ts) already does.
describe('handler — registered redirect_uri removed from the allowlist', () => {
  const REDIS_URL = 'https://redis.test';
  const ENTERPRISE_KEY = 'enterprise-test-key';
  const CLIENT_ID = 'client_stale';
  const REMOVED_URI = 'https://old-vendor.example/callback';
  const ENV_KEYS = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'WORLDMONITOR_VALID_KEYS'];
  const originalEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  let store;
  let writes;

  before(() => {
    process.env.UPSTASH_REDIS_REST_URL = REDIS_URL;
    process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
    process.env.WORLDMONITOR_VALID_KEYS = ENTERPRISE_KEY;
  });
  afterEach(() => { globalThis.fetch = originalFetch; });
  after(() => {
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function installRedis() {
    store = new Map();
    writes = [];
    store.set(`oauth:client:${CLIENT_ID}`, JSON.stringify({ client_name: 'Old Vendor', redirect_uris: [REMOVED_URI] }));
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      if (url.origin !== REDIS_URL) throw new Error(`unexpected fetch ${url}`);
      const [, op, rawKey] = url.pathname.split('/');
      const reply = (result) => Response.json({ result });
      if (op === 'get') return reply(store.get(decodeURIComponent(rawKey)) ?? null);
      if (op === 'getdel') {
        const key = decodeURIComponent(rawKey);
        const value = store.get(key) ?? null;
        store.delete(key);
        return reply(value);
      }
      const body = JSON.parse(init.body);
      const pipeline = Array.isArray(body[0]);
      const results = (pipeline ? body : [body]).map(([cmd, key, value]) => {
        if (['eval', 'evalsha'].includes(cmd.toLowerCase())) return { result: [9, 10] };
        writes.push(key);
        store.set(key, value);
        return { result: 'OK' };
      });
      return Response.json(pipeline ? results : results[0]);
    };
  }

  it('GET renders Redirect URI Mismatch and stores no nonce', async () => {
    installRedis();
    const url = new URL('https://api.worldmonitor.app/oauth/authorize');
    url.search = new URLSearchParams({
      client_id: CLIENT_ID, redirect_uri: REMOVED_URI, response_type: 'code',
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', state: 's',
    }).toString();
    const res = await authorizeHandler(new Request(url, { headers: { host: 'api.worldmonitor.app' } }));
    assert.match(await res.text(), /Redirect URI Mismatch/);
    assert.deepEqual(writes.filter((k) => k.startsWith('oauth:')), []);
  });

  it('POST with a valid key renders Redirect URI Mismatch, writes no oauth:code and does not refresh the client', async () => {
    installRedis();
    const bindValue = 'b'.repeat(43);
    store.set('oauth:nonce:stale', JSON.stringify({
      client_id: CLIENT_ID, redirect_uri: REMOVED_URI, code_challenge: 'a'.repeat(43), state: '',
      created_at: Date.now(), bind_hash: await hashOAuthBindValue(bindValue),
    }));
    const res = await authorizeHandler(new Request('https://api.worldmonitor.app/oauth/authorize', {
      method: 'POST',
      headers: {
        host: 'api.worldmonitor.app', origin: 'https://api.worldmonitor.app',
        'Content-Type': 'application/x-www-form-urlencoded', cookie: `${OAUTH_BIND_COOKIE}=${bindValue}`,
      },
      body: new URLSearchParams({ api_key: ENTERPRISE_KEY, _nonce: 'stale' }).toString(),
    }));
    assert.equal(res.headers.get('Location'), null);
    assert.match(await res.text(), /Redirect URI Mismatch/);
    assert.deepEqual(writes.filter((k) => k.startsWith('oauth:code:') || k.startsWith('oauth:client:')), []);
  });
});

// Enterprise Managed Auth express setup: `ema_issuer:manage` alone, from
// Claude's client and exact redirect, starts an admin setup; anything else
// is refused or falls back to an ordinary sign-in.
describe('handler — Enterprise Managed Auth setup scope', () => {
  const REDIS_URL = 'https://redis.test';
  const ENTERPRISE_KEY = 'enterprise-test-key';
  const CLAUDE_CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
  const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
  const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/oauth-cimd/live-documents.json', import.meta.url), 'utf8'));
  const ENV_KEYS = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'WORLDMONITOR_VALID_KEYS'];
  const originalEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  let store;
  let writes;

  before(() => {
    process.env.UPSTASH_REDIS_REST_URL = REDIS_URL;
    process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
    process.env.WORLDMONITOR_VALID_KEYS = ENTERPRISE_KEY;
  });
  afterEach(() => { globalThis.fetch = originalFetch; });
  after(() => {
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function installRedis() {
    store = new Map();
    writes = [];
    store.set('oauth:client:client_abc', JSON.stringify({ client_name: 'Other', redirect_uris: [CLAUDE_REDIRECT] }));
    globalThis.fetch = async (input, init = {}) => {
      const raw = typeof input === 'string' ? input : input.url;
      if (raw === CLAUDE_CLIENT) {
        return new Response(JSON.stringify(FIXTURE.documents[CLAUDE_CLIENT].body), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      const url = new URL(raw);
      if (url.origin !== REDIS_URL) throw new Error(`unexpected fetch ${url}`);
      const [, op, rawKey] = url.pathname.split('/');
      const reply = (result) => Response.json({ result });
      if (op === 'get') return reply(store.get(decodeURIComponent(rawKey)) ?? null);
      if (op === 'getdel') {
        const key = decodeURIComponent(rawKey);
        const value = store.get(key) ?? null;
        store.delete(key);
        return reply(value);
      }
      const body = JSON.parse(init.body);
      const pipeline = Array.isArray(body[0]);
      const results = (pipeline ? body : [body]).map(([cmd, key, value]) => {
        if (['eval', 'evalsha'].includes(cmd.toLowerCase())) return { result: [9, 10] };
        writes.push(key);
        store.set(key, value);
        return { result: 'OK' };
      });
      return Response.json(pipeline ? results : results[0]);
    };
  }

  // api.worldmonitor.app redirects to the grant page; a preview host, where the
  // grant page cannot read the binding cookie, still renders the consent page.
  function authorizeGet(params, host = 'api.worldmonitor.app') {
    const url = new URL(`https://${host}/oauth/authorize`);
    url.search = new URLSearchParams({
      client_id: CLAUDE_CLIENT, redirect_uri: CLAUDE_REDIRECT, response_type: 'code',
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', state: 's',
      ...params,
    }).toString();
    return authorizeHandler(new Request(url, { headers: { host } }));
  }

  function storedNonce() {
    const key = writes.find((k) => k.startsWith('oauth:nonce:'));
    return key ? { key, data: JSON.parse(store.get(key)) } : null;
  }

  it('sends the setup request to the grant page and stores the setup scope on the nonce', async () => {
    installRedis();
    const res = await authorizeGet({ scope: 'ema_issuer:manage' });
    assert.equal(res.status, 302);
    const nonce = storedNonce();
    assert.equal(res.headers.get('Location'), `https://worldmonitor.app/mcp-grant?nonce=${nonce.key.slice('oauth:nonce:'.length)}`);
    assert.equal(nonce.data.requested_scope, 'ema_issuer:manage');
  });

  it('renders the setup consent with no API-key form where it is the first screen', async () => {
    installRedis();
    const res = await authorizeGet({ scope: 'ema_issuer:manage' }, 'wm-preview.vercel.app');
    const html = await res.text();
    assert.equal(res.status, 200, html.slice(0, 200));
    assert.match(html, /wants to set up Enterprise Managed Auth/);
    assert.match(html, /Only an admin of your World Monitor Enterprise account can approve\./);
    assert.doesNotMatch(html, /Use API key instead/);
    assert.doesNotMatch(html, /<form id="cf"/);
    assert.equal(storedNonce().data.requested_scope, 'ema_issuer:manage');
  });

  it('refuses the setup scope for any other client or redirect, storing nothing', async () => {
    for (const params of [
      { scope: 'ema_issuer:manage', client_id: 'client_abc' },
      { scope: 'ema_issuer:manage', redirect_uri: 'https://claude.ai/api/mcp/auth_callback/' },
    ]) {
      installRedis();
      const res = await authorizeGet(params);
      assert.match(await res.text(), /Scope Not Allowed/);
      assert.deepEqual(writes.filter((k) => k.startsWith('oauth:nonce:')), []);
    }
  });

  it('drops the setup scope when mixed with others: an ordinary read sign-in', async () => {
    installRedis();
    const html = await (await authorizeGet({ scope: 'mcp ema_issuer:manage' }, 'wm-preview.vercel.app')).text();
    assert.match(html, /wants access/);
    assert.doesNotMatch(html, /Enterprise Managed Auth/);
    assert.equal(storedNonce().data.requested_scope, 'mcp');
  });

  it('refuses the API-key form for a setup nonce', async () => {
    installRedis();
    const bindValue = 'b'.repeat(43);
    store.set('oauth:nonce:ema', JSON.stringify({
      client_id: CLAUDE_CLIENT, redirect_uri: CLAUDE_REDIRECT, code_challenge: 'a'.repeat(43), state: '',
      requested_scope: 'ema_issuer:manage', created_at: Date.now(), bind_hash: await hashOAuthBindValue(bindValue),
    }));
    const res = await authorizeHandler(new Request('https://api.worldmonitor.app/oauth/authorize', {
      method: 'POST',
      headers: {
        host: 'api.worldmonitor.app', origin: 'https://api.worldmonitor.app',
        'Content-Type': 'application/x-www-form-urlencoded', cookie: `${OAUTH_BIND_COOKIE}=${bindValue}`,
      },
      body: new URLSearchParams({ api_key: ENTERPRISE_KEY, _nonce: 'ema' }).toString(),
    }));
    assert.equal(res.headers.get('Location'), null);
    assert.match(await res.text(), /Sign-In Required/);
    assert.deepEqual(writes.filter((k) => k.startsWith('oauth:code:')), []);
  });
});
