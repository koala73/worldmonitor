/**
 * One consent screen for MCP OAuth.
 *
 * GET /oauth/authorize on a worldmonitor.app host stores the nonce, sets the
 * browser binding and redirects straight to worldmonitor.app/mcp-grant, which
 * shows the client, the scopes and the Authorize button. The API-key path lives
 * at GET /oauth/authorize?nonce=<n>, reachable from the grant page. The grant
 * context endpoint answers a signed-out `preview=1` read with display fields
 * only, so the sign-in screen can name the client.
 */

import { strict as assert } from 'node:assert';
import { after, afterEach, before, describe, it } from 'node:test';

import { contextRateLimitOptions, grantContextHandler } from '../api/internal/mcp-grant-context.ts';

const REDIS_URL = 'https://redis.test';
const ENTERPRISE_KEY = 'enterprise-test-key';
const CLIENT_ID = 'client_claude';
const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
const CHATGPT_REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect';
const CODE_CHALLENGE = 'a'.repeat(43);

const originalFetch = globalThis.fetch;
const ENV_KEYS = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'WORLDMONITOR_VALID_KEYS'];
const originalEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let store;

function installRedisStub() {
  store = new Map();
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.origin !== REDIS_URL) throw new Error(`unexpected fetch ${url}`);
    const [, op, rawKey] = url.pathname.split('/');
    const reply = (result) => new Response(JSON.stringify({ result }), { status: 200 });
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
      store.set(key, value);
      return { result: 'OK' };
    });
    return Response.json(pipeline ? results : results[0]);
  };
}

before(() => {
  process.env.UPSTASH_REDIS_REST_URL = REDIS_URL;
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
  process.env.WORLDMONITOR_VALID_KEYS = ENTERPRISE_KEY;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

after(() => {
  for (const [k, v] of Object.entries(originalEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const { default: authorizeHandler } = await import('../api/oauth/authorize.js');

function authorizeUrl(host, { redirectUri = REDIRECT_URI, scope, prompt } = {}) {
  const url = new URL(`https://${host}/oauth/authorize`);
  url.search = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: CODE_CHALLENGE,
    code_challenge_method: 'S256',
    state: 'client_state',
    ...(scope ? { scope } : {}),
    ...(prompt ? { prompt } : {}),
  }).toString();
  return url;
}

async function startFlow({ host = 'api.worldmonitor.app', redirectUri = REDIRECT_URI, scope, prompt } = {}) {
  store.set(`oauth:client:${CLIENT_ID}`, JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT_URI, CHATGPT_REDIRECT_URI] }));
  const before = new Set(store.keys());
  const res = await authorizeHandler(new Request(authorizeUrl(host, { redirectUri, scope, prompt }), { headers: { host } }));
  const nonceKey = [...store.keys()].find((k) => k.startsWith('oauth:nonce:') && !before.has(k));
  const setCookie = res.headers.get('Set-Cookie') ?? '';
  return {
    res,
    nonce: nonceKey?.slice('oauth:nonce:'.length),
    setCookie,
    cookie: setCookie.split(';')[0],
  };
}

function keyView(nonce, cookie, host = 'api.worldmonitor.app') {
  return authorizeHandler(new Request(`https://${host}/oauth/authorize?nonce=${encodeURIComponent(nonce)}`, {
    headers: { host, ...(cookie ? { cookie } : {}) },
  }));
}

describe('GET /oauth/authorize goes straight to the grant page', () => {
  it('redirects to worldmonitor.app/mcp-grant with the nonce, binding cookie and no-store', async () => {
    installRedisStub();
    const { res, nonce, setCookie } = await startFlow();
    assert.equal(res.status, 302);
    assert.ok(nonce, 'nonce stored');
    assert.equal(res.headers.get('Location'), `https://worldmonitor.app/mcp-grant?nonce=${nonce}`);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.match(setCookie, /^__Secure-wm_oauth_bind_[a-f0-9-]{36}=[A-Za-z0-9_-]{43};/);
    assert.ok(setCookie.split('; ').includes('Domain=worldmonitor.app'));
  });

  it('keeps the ChatGPT surface flag', async () => {
    installRedisStub();
    const { res, nonce } = await startFlow({ redirectUri: CHATGPT_REDIRECT_URI });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('Location'), `https://worldmonitor.app/mcp-grant?nonce=${nonce}&surface=chatgpt`);
  });

  it('carries prompt=create to the grant page so a new user lands on sign-up', async () => {
    installRedisStub();
    const { res, nonce } = await startFlow({ prompt: 'create' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('Location'), `https://worldmonitor.app/mcp-grant?nonce=${nonce}&prompt=create`);
  });

  it('reads create from a space-delimited prompt list, next to the ChatGPT flag', async () => {
    installRedisStub();
    const { res, nonce } = await startFlow({ redirectUri: CHATGPT_REDIRECT_URI, prompt: 'consent create' });
    assert.equal(res.headers.get('Location'), `https://worldmonitor.app/mcp-grant?nonce=${nonce}&surface=chatgpt&prompt=create`);
  });

  it('keeps prompt=create on the API-key view and the preview consent page that link back to the grant page', async () => {
    installRedisStub();
    const { nonce, cookie } = await startFlow({ prompt: 'create' });
    assert.equal(JSON.parse(store.get(`oauth:nonce:${nonce}`)).prompt_create, true);
    const keyHtml = await (await keyView(nonce, cookie)).text();
    assert.ok(keyHtml.includes(`href="https://worldmonitor.app/mcp-grant?nonce=${nonce}&amp;prompt=create"`) || keyHtml.includes(`href="https://worldmonitor.app/mcp-grant?nonce=${nonce}&prompt=create"`), 'API-key view sign-in link keeps prompt=create');

    installRedisStub();
    const preview = await startFlow({ host: 'wm-preview.vercel.app', prompt: 'create' });
    const previewHtml = await preview.res.text();
    assert.match(previewHtml, new RegExp(`mcp-grant\\?nonce=${preview.nonce}(&amp;|&)prompt=create`), 'preview consent CTA keeps prompt=create');
  });

  it('stores no prompt_create when the client did not ask for it', async () => {
    installRedisStub();
    const { nonce } = await startFlow({ prompt: 'consent' });
    assert.equal('prompt_create' in JSON.parse(store.get(`oauth:nonce:${nonce}`)), false);
  });

  it('ignores other prompt values', async () => {
    for (const prompt of ['consent', 'login', 'none', 'created']) {
      installRedisStub();
      const { res, nonce } = await startFlow({ prompt });
      assert.equal(res.headers.get('Location'), `https://worldmonitor.app/mcp-grant?nonce=${nonce}`, prompt);
    }
  });

  it('redirects from the apex and www hosts too', async () => {
    for (const host of ['worldmonitor.app', 'www.worldmonitor.app']) {
      installRedisStub();
      const { res } = await startFlow({ host });
      assert.equal(res.status, 302, host);
    }
  });

  it('renders the consent page on a host where the grant page cannot read the binding cookie', async () => {
    installRedisStub();
    const { res, nonce } = await startFlow({ host: 'wm-preview.vercel.app' });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes(`id="nn" value="${nonce}"`));
  });
});

describe('GET /oauth/authorize?nonce=<n> is the API-key view', () => {
  it('renders the key form already open for the browser that started the flow, without spending the nonce', async () => {
    installRedisStub();
    const { nonce, cookie } = await startFlow({ scope: 'mcp mcp:write' });
    const res = await keyView(nonce, cookie);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Claude wants access'));
    assert.ok(html.includes(`id="nn" value="${nonce}"`));
    assert.match(html, /<form id="cf"[^>]*style=""/, 'form is visible');
    assert.ok(!html.includes('id="dt"'), 'no disclosure link in key mode');
    assert.ok(!html.includes('class="pro-cta"'), 'sign-in is a link, not the main button, in key mode');
    assert.match(html, /<a id="pc" href="https:\/\/worldmonitor\.app\/mcp-grant\?nonce=[^"]+">Sign in with your World Monitor account instead<\/a>/);
    assert.ok(html.includes('id="approve_write"'), 'write opt-in offered for a write request');
    assert.ok(html.includes('Also allow actions (optional).'));
    assert.ok(store.has(`oauth:nonce:${nonce}`), 'nonce not consumed');
  });

  it('then completes with an API key', async () => {
    installRedisStub();
    const { nonce, cookie } = await startFlow();
    await keyView(nonce, cookie);
    const res = await authorizeHandler(new Request('https://api.worldmonitor.app/oauth/authorize', {
      method: 'POST',
      headers: {
        host: 'api.worldmonitor.app',
        origin: 'https://api.worldmonitor.app',
        'Content-Type': 'application/x-www-form-urlencoded',
        cookie,
      },
      body: new URLSearchParams({ api_key: ENTERPRISE_KEY, _nonce: nonce }).toString(),
    }));
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get('Location'));
    assert.equal(location.origin + location.pathname, REDIRECT_URI);
    assert.ok(location.searchParams.get('code'));
  });

  it('refuses a forwarded link before reading the client, and leaves the nonce for its owner', async () => {
    // No cookie, and this flow's cookie name carrying another browser's value.
    for (const cookieFor of [() => '', (nonce) => `__Secure-wm_oauth_bind_${nonce}=${'B'.repeat(43)}`]) {
      installRedisStub();
      const { nonce } = await startFlow();
      const cookie = cookieFor(nonce);
      const res = await keyView(nonce, cookie);
      assert.equal(res.status, 400);
      const html = await res.text();
      assert.match(html, /different browser/);
      assert.ok(!html.includes('Claude'), 'client name not disclosed');
      assert.ok(store.has(`oauth:nonce:${nonce}`));
    }
  });

  it('reports an expired nonce', async () => {
    installRedisStub();
    const res = await keyView('00000000-0000-4000-8000-000000000000', '');
    assert.equal(res.status, 400);
    assert.match(await res.text(), /Session Expired/);
  });

  it('refuses an Enterprise Managed Auth setup nonce, which needs an admin sign-in', async () => {
    installRedisStub();
    const { nonce, cookie } = await startFlow();
    const stored = JSON.parse(store.get(`oauth:nonce:${nonce}`));
    store.set(`oauth:nonce:${nonce}`, JSON.stringify({ ...stored, requested_scope: 'ema_issuer:manage' }));
    const res = await keyView(nonce, cookie);
    assert.equal(res.status, 400);
    assert.match(await res.text(), /Sign-In Required/);
  });
});

describe('GET /api/internal/mcp-grant-context?preview=1 names the client before sign-in', () => {
  const limited = [];
  const deps = {
    resolveUserId: async () => { throw new Error('preview must not read the session'); },
    rateLimit: async (_req, userId) => { limited.push(userId); return null; },
    redisGet: async (key) => {
      const raw = store.get(key);
      return raw == null ? null : JSON.parse(raw);
    },
    getEntitlements: async () => { throw new Error('preview must not read entitlements'); },
    now: () => Date.now(),
  };

  function previewReq(nonce, cookie) {
    return new Request(`https://worldmonitor.app/api/internal/mcp-grant-context?nonce=${nonce}&preview=1`, {
      headers: cookie ? { cookie } : {},
    });
  }

  it('returns display fields only, rate limited by IP', async () => {
    installRedisStub();
    const { nonce, cookie } = await startFlow({ scope: 'mcp mcp:write' });
    globalThis.fetch = originalFetch;
    limited.length = 0;
    const res = await grantContextHandler(previewReq(nonce, cookie), deps);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await res.json(), { client_name: 'Claude', redirect_host: 'claude.ai' });
    assert.deepEqual(limited, [null]);
  });

  it('refuses a browser that did not start the flow', async () => {
    installRedisStub();
    const { nonce } = await startFlow();
    globalThis.fetch = originalFetch;
    for (const cookie of ['', `__Secure-wm_oauth_bind_${nonce}=${'B'.repeat(43)}`]) {
      const res = await grantContextHandler(previewReq(nonce, cookie), deps);
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error, 'BROWSER_MISMATCH');
    }
  });

  it('charges a signed-out preview to the caller IP and a signed-in read to the user, failing closed', () => {
    const preview = contextRateLimitOptions(null);
    assert.equal(preview.identifier, undefined, 'IP is checkRateLimit\'s default identifier');
    assert.equal(preview.scope, 'mcp-grant-context-preview');
    assert.equal(preview.failClosed, true);
    const signedIn = contextRateLimitOptions('user_1');
    assert.equal(signedIn.identifier, 'user:user_1');
    assert.equal(signedIn.scope, 'mcp-grant-context');
    assert.equal(signedIn.failClosed, true);
  });

  it('refuses an expired nonce', async () => {
    installRedisStub();
    globalThis.fetch = originalFetch;
    const res = await grantContextHandler(previewReq('missing', ''), deps);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'INVALID_NONCE');
  });

  it('stops at the rate limit', async () => {
    installRedisStub();
    const { nonce, cookie } = await startFlow();
    globalThis.fetch = originalFetch;
    const res = await grantContextHandler(previewReq(nonce, cookie), {
      ...deps,
      rateLimit: async () => new Response('{}', { status: 429 }),
    });
    assert.equal(res.status, 429);
  });
});
