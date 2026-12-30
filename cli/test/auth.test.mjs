import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  AuthError,
  bearerFor,
  credentialsPath,
  loadCredentials,
  login,
  pkcePair,
  saveCredentials,
} from '../src/auth.mjs';
import { DEFAULT_MCP_URL, LOGIN_EXPIRED_MESSAGE } from '../src/core.mjs';
import { run } from '../src/run.mjs';

const ISSUER = 'https://worldmonitor.app';
const META = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/oauth/authorize`,
  token_endpoint: `${ISSUER}/oauth/token`,
  registration_endpoint: `${ISSUER}/oauth/register`,
  revocation_endpoint: `${ISSUER}/oauth/revoke`,
};

// Every test home lives under one directory, removed when the file finishes.
const HOMES = mkdtempSync(join(tmpdir(), 'wm-auth-'));
after(() => rmSync(HOMES, { recursive: true, force: true }));
const tempHome = () => mkdtempSync(join(HOMES, 'h-'));
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function response(status, body, contentType = 'application/json') {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? contentType : null) },
    text: async () => text,
    body: { cancel: async () => {} },
  };
}

// A fake authorization server plus MCP endpoint. Each handler returns a
// response; every request is recorded with its parsed form or JSON body.
function fakeServer(handlers) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const ct = (init.headers && init.headers['content-type']) || '';
    let body;
    if (typeof init.body === 'string') body = ct.includes('form') ? Object.fromEntries(new URLSearchParams(init.body)) : JSON.parse(init.body);
    const call = { url: u.toString(), path: u.pathname, headers: init.headers || {}, body };
    calls.push(call);
    const handler = handlers[u.pathname];
    if (!handler) return response(404, { error: 'not_found' });
    return handler(call, calls);
  };
  return { fetchImpl, calls };
}

function creds(overrides = {}) {
  return {
    version: 1,
    issuer: ISSUER,
    mcp_url: DEFAULT_MCP_URL,
    client_id: 'client-1',
    token_endpoint: META.token_endpoint,
    revocation_endpoint: META.revocation_endpoint,
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    scope: 'mcp',
    expires_at: Date.now() + 3600_000,
    ...overrides,
  };
}

function collect(home) {
  let out = '';
  let err = '';
  return {
    home,
    env: {},
    stdout: (s) => (out += s),
    stderr: (s) => (err += s),
    get out() { return out; },
    get err() { return err; },
  };
}

const rpcResult = (result) => response(200, { jsonrpc: '2.0', id: 1, result });
const rpcAuthError = (message = 'Invalid or expired OAuth token.') =>
  response(401, { jsonrpc: '2.0', id: 1, error: { code: -32001, message, data: { reason: 'no-account', nextStep: 'Connect via OAuth (see the WWW-Authenticate header).' } } });

describe('pkcePair', () => {
  it('makes a 43-character S256 challenge of the verifier', () => {
    const { verifier, challenge } = pkcePair();
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(challenge, b64url(createHash('sha256').update(verifier).digest()));
  });
});

describe('credentials file', () => {
  it('round-trips with owner-only permissions in its own file', () => {
    const home = tempHome();
    saveCredentials(creds(), {}, home);
    const file = credentialsPath({}, home);
    assert.equal(file, join(home, '.config', 'worldmonitor', 'credentials.json'));
    assert.deepEqual(loadCredentials({}, home), JSON.parse(readFileSync(file, 'utf8')));
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(file)).mode & 0o077, 0);
    }
  });

  it('honours XDG_CONFIG_HOME and treats a corrupt file as signed out', () => {
    const home = tempHome();
    const env = { XDG_CONFIG_HOME: join(home, 'xdg') };
    const file = credentialsPath(env, home);
    assert.equal(file, join(home, 'xdg', 'worldmonitor', 'credentials.json'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'not json');
    assert.equal(loadCredentials(env, home), null);
  });

  it('never sends a token over plain HTTP to a non-loopback host', () => {
    const remote = 'http://mcp.example/mcp';
    assert.equal(bearerFor(creds({ mcp_url: remote }), remote), undefined);
    const local = 'http://127.0.0.1:8787/mcp';
    assert.equal(bearerFor(creds({ mcp_url: local }), local), 'access-1');
  });

  it('sends the token only to the MCP endpoint it was issued for', () => {
    assert.equal(bearerFor(creds(), DEFAULT_MCP_URL), 'access-1');
    assert.equal(bearerFor(creds(), 'https://evil.example/mcp'), undefined);
    assert.equal(bearerFor(null, DEFAULT_MCP_URL), undefined);
  });
});

// Drives login() with a fake authorization server and a fake browser that
// follows the authorize URL to the loopback redirect, like the real consent page.
async function driveLogin({ approve = (q) => ({ code: 'code-1', state: q.get('state'), iss: ISSUER }), meta = META, beforeApprove } = {}) {
  const { fetchImpl, calls } = fakeServer({
    '/.well-known/oauth-authorization-server': () => response(200, meta),
    '/oauth/register': () => response(201, { client_id: 'client-1' }),
    '/oauth/token': () => response(200, { access_token: 'access-1', refresh_token: 'refresh-1', token_type: 'Bearer', expires_in: 3600, scope: 'mcp' }),
  });
  let authorizeUrl;
  let browser;
  const browserResults = [];
  const open = (href) => {
    authorizeUrl = new URL(href);
    const q = authorizeUrl.searchParams;
    browser = new Promise((r) => setImmediate(r)).then(async () => {
      if (beforeApprove) browserResults.push(await beforeApprove(q));
      const redirect = new URL(q.get('redirect_uri'));
      for (const [k, v] of Object.entries(approve(q))) if (v !== undefined) redirect.searchParams.set(k, v);
      const res = await fetch(redirect);
      browserResults.push({ status: res.status, text: await res.text() });
    });
    return { ok: true };
  };
  let err = '';
  const result = await login({ fetchImpl, mcpUrl: DEFAULT_MCP_URL, open, stderr: (s) => (err += s), timeoutMs: 5000 }).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await browser;
  return { ...result, calls, authorizeUrl, browserResults, err };
}

describe('login', () => {
  it('registers the bound loopback URI and redeems the code with the PKCE verifier', async () => {
    const { value, error, calls, authorizeUrl, browserResults, err } = await driveLogin();
    assert.equal(error, undefined);
    const reg = calls.find((c) => c.path === '/oauth/register');
    const tok = calls.find((c) => c.path === '/oauth/token');
    const q = authorizeUrl.searchParams;
    const redirectUri = q.get('redirect_uri');
    assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    assert.deepEqual(reg.body.redirect_uris, [redirectUri]);
    assert.equal(q.get('client_id'), 'client-1');
    assert.equal(q.get('response_type'), 'code');
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.equal(q.get('scope'), 'mcp');
    assert.equal(tok.body.grant_type, 'authorization_code');
    assert.equal(tok.body.redirect_uri, redirectUri);
    assert.equal(tok.body.client_id, 'client-1');
    assert.equal(q.get('code_challenge'), b64url(createHash('sha256').update(tok.body.code_verifier).digest()));
    assert.equal(value.access_token, 'access-1');
    assert.equal(value.refresh_token, 'refresh-1');
    assert.equal(value.mcp_url, DEFAULT_MCP_URL);
    assert.ok(value.expires_at > Date.now());
    assert.equal(browserResults.at(-1).status, 200);
    assert.ok(err.includes(authorizeUrl.toString()), 'the authorize URL is always printed');
  });

  it('ignores a callback that carries the wrong state', async () => {
    const { value, browserResults } = await driveLogin({
      beforeApprove: async (q) => {
        const stray = new URL(q.get('redirect_uri'));
        stray.searchParams.set('code', 'attacker-code');
        stray.searchParams.set('state', 'wrong');
        const res = await fetch(stray);
        return { status: res.status };
      },
    });
    assert.equal(browserResults[0].status, 400);
    assert.equal(value.access_token, 'access-1');
  });

  it('survives a request whose target is not a valid URL', async () => {
    const { value, error, browserResults } = await driveLogin({
      beforeApprove: async (q) => {
        // `GET //` makes new URL() throw; a local process can send it.
        const { port } = new URL(q.get('redirect_uri'));
        return new Promise((resolve) => {
          const sock = connect(Number(port), '127.0.0.1', () => sock.end('GET // HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'));
          let data = '';
          sock.on('data', (d) => (data += d));
          sock.on('close', () => resolve({ status: Number(data.split(' ')[1]) }));
          sock.on('error', () => resolve({ status: 0 }));
        });
      },
    });
    assert.equal(error, undefined);
    assert.equal(browserResults[0].status, 400);
    assert.equal(value.access_token, 'access-1');
  });

  it('reports a denied consent', async () => {
    const { error } = await driveLogin({ approve: (q) => ({ error: 'access_denied', error_description: 'User declined', state: q.get('state') }) });
    assert.ok(error instanceof AuthError);
    assert.match(error.message, /not approved \(access_denied: User declined\)/);
  });

  it('rejects a response from another issuer', async () => {
    const { error } = await driveLogin({ approve: (q) => ({ code: 'c', state: q.get('state'), iss: 'https://evil.example' }) });
    assert.match(error.message, /unexpected issuer/);
  });

  it('refuses to sign in over plain HTTP to a non-loopback host', async () => {
    const calls = [];
    const fetchImpl = async (url) => { calls.push(url); return response(404, {}); };
    const err = await login({ fetchImpl, mcpUrl: 'http://mcp.example/mcp', open: () => ({ ok: true }), stderr: () => {}, timeoutMs: 1000 }).catch((e) => e);
    assert.ok(err instanceof AuthError);
    assert.match(err.message, /needs HTTPS/);
    assert.deepEqual(calls, []);
  });

  it('refuses metadata that sends tokens to another host', async () => {
    const { error, calls } = await driveLogin({ meta: { ...META, token_endpoint: 'https://evil.example/token' } });
    assert.match(error.message, /token_endpoint at another host/);
    assert.equal(calls.some((c) => c.path === '/oauth/register'), false);
  });
});

describe('run with a stored sign-in', () => {
  it('sends the stored token to the default MCP endpoint', async () => {
    const home = tempHome();
    saveCredentials(creds(), {}, home);
    const { fetchImpl, calls } = fakeServer({ '/mcp': () => rpcResult({ ok: true }) });
    const io = collect(home);
    assert.equal(await run(['markets'], { ...io, fetch: fetchImpl }), 0);
    assert.equal(calls[0].headers.authorization, 'Bearer access-1');
  });

  it('never sends it to another MCP endpoint, and an API key wins', async () => {
    const home = tempHome();
    saveCredentials(creds(), {}, home);
    const { fetchImpl, calls } = fakeServer({ '/mcp': () => rpcResult({}) });
    await run(['markets', '--mcp-url', 'https://self-hosted.example/mcp'], { ...collect(home), fetch: fetchImpl });
    await run(['markets', '--api-key', 'wm_k'], { ...collect(home), fetch: fetchImpl });
    assert.equal(calls[0].headers.authorization, undefined);
    assert.equal(calls[1].headers.authorization, undefined);
    assert.equal(calls[1].headers['X-WorldMonitor-Key'], 'wm_k');
  });

  it('renews an expiring token, saves the new pair, then uses it', async () => {
    const home = tempHome();
    saveCredentials(creds({ expires_at: Date.now() - 1000 }), {}, home);
    const { fetchImpl, calls } = fakeServer({
      '/oauth/token': () => response(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
      '/mcp': () => rpcResult({}),
    });
    assert.equal(await run(['markets'], { ...collect(home), fetch: fetchImpl }), 0);
    assert.deepEqual(calls.map((c) => c.path), ['/oauth/token', '/mcp']);
    assert.deepEqual(calls[0].body, { grant_type: 'refresh_token', refresh_token: 'refresh-1', client_id: 'client-1' });
    assert.equal(calls[1].headers.authorization, 'Bearer access-2');
    assert.equal(loadCredentials({}, home).refresh_token, 'refresh-2');
  });

  it('renews once and retries when the server refuses a token it has not expired', async () => {
    const home = tempHome();
    saveCredentials(creds(), {}, home);
    const { fetchImpl, calls } = fakeServer({
      '/oauth/token': () => response(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
      '/mcp': (call) => (call.headers.authorization === 'Bearer access-2' ? rpcResult({ ok: 1 }) : rpcAuthError()),
    });
    const io = collect(home);
    assert.equal(await run(['markets'], { ...io, fetch: fetchImpl }), 0);
    assert.deepEqual(calls.map((c) => c.path), ['/mcp', '/oauth/token', '/mcp']);
    assert.deepEqual(JSON.parse(io.out), { ok: 1 });
  });

  it('tells the user to sign in again when renewal is refused', async () => {
    const home = tempHome();
    saveCredentials(creds({ expires_at: 0 }), {}, home);
    const { fetchImpl } = fakeServer({
      '/oauth/token': () => response(400, { error: 'invalid_grant' }),
      '/mcp': () => rpcAuthError('Sign-in required.'),
    });
    const io = collect(home);
    assert.equal(await run(['markets'], { ...io, fetch: fetchImpl }), 1);
    assert.equal(io.err, `${LOGIN_EXPIRED_MESSAGE}\n`);
  });

  it('keeps public calls working when the sign-in is dead', async () => {
    const home = tempHome();
    saveCredentials(creds(), {}, home);
    const { fetchImpl, calls } = fakeServer({
      '/oauth/token': () => response(400, { error: 'invalid_grant' }),
      '/mcp': (call) => (call.headers.authorization ? rpcAuthError() : rpcResult({ tools: [] })),
    });
    const io = collect(home);
    assert.equal(await run(['tools'], { ...io, fetch: fetchImpl }), 0);
    assert.deepEqual(JSON.parse(io.out), { tools: [] });
    assert.equal(calls.at(-1).headers.authorization, undefined);
    assert.match(io.err, /^Note: your World Monitor sign-in has expired/);
  });

  // A free account calling a Pro tool, or past its daily allowance, is refused
  // for the plan, not the token: no renewal, no retry, and the server's
  // reason reaches the user.
  for (const [label, status, error] of [
    ['a tool the plan does not include', 403, { code: -31002, message: 'get_world_brief needs a Pro plan.', data: { reason: 'upgrade-required', upgradeUrl: 'https://www.worldmonitor.app/pro' } }],
    ['an exhausted daily allowance', 429, { code: -31029, message: 'Daily allowance used.', data: { reason: 'allowance-exhausted' } }],
  ]) {
    it(`prints the server's refusal for ${label} and keeps the sign-in`, async () => {
      const home = tempHome();
      saveCredentials(creds(), {}, home);
      const before = readFileSync(credentialsPath({}, home), 'utf8');
      const { fetchImpl, calls } = fakeServer({ '/mcp': () => response(status, { jsonrpc: '2.0', id: 1, error }) });
      const io = collect(home);
      assert.equal(await run(['world'], { ...io, fetch: fetchImpl }), 1);
      assert.deepEqual(calls.map((c) => c.path), ['/mcp']);
      assert.ok(io.err.includes(error.message));
      assert.equal(io.err.includes('sign-in has expired'), false);
      assert.equal(readFileSync(credentialsPath({}, home), 'utf8'), before);
    });
  }

  it('does not overwrite a sign-in another process saved while this one renewed', async () => {
    const home = tempHome();
    saveCredentials(creds({ expires_at: 0 }), {}, home);
    const { fetchImpl } = fakeServer({
      '/oauth/token': () => {
        // `worldmonitor login` as another account finishes mid-renewal.
        saveCredentials(creds({ client_id: 'client-new', access_token: 'access-new', refresh_token: 'refresh-new' }), {}, home);
        return response(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 });
      },
      '/mcp': () => rpcResult({ ok: 1 }),
    });
    assert.equal(await run(['markets'], { ...collect(home), fetch: fetchImpl }), 0);
    assert.equal(loadCredentials({}, home).refresh_token, 'refresh-new');
  });

  it('keeps public calls working when renewal fails for a transient reason', async () => {
    const home = tempHome();
    saveCredentials(creds({ expires_at: 0 }), {}, home);
    const before = readFileSync(credentialsPath({}, home), 'utf8');
    const { fetchImpl, calls } = fakeServer({
      '/oauth/token': () => response(503, { error: 'temporarily_unavailable' }),
      '/mcp': () => rpcResult({ tools: [] }),
    });
    const io = collect(home);
    assert.equal(await run(['tools'], { ...io, fetch: fetchImpl }), 0);
    assert.deepEqual(JSON.parse(io.out), { tools: [] });
    assert.equal(calls.at(-1).headers.authorization, undefined);
    assert.equal(readFileSync(credentialsPath({}, home), 'utf8'), before);
    assert.match(io.err, /^Note: could not renew your World Monitor sign-in \(Renewing your sign-in failed \(temporarily_unavailable\)\); sent this request without it\.\n$/);
  });

  it('never switches to a different sign-in another process saved mid-command', async () => {
    const home = tempHome();
    saveCredentials(creds(), {}, home);
    const { fetchImpl, calls } = fakeServer({
      '/oauth/token': () => response(400, { error: 'invalid_grant' }),
      '/mcp': () => {
        // `worldmonitor login` as another account finishes while this runs.
        saveCredentials(creds({ client_id: 'client-b', access_token: 'access-b', refresh_token: 'refresh-b' }), {}, home);
        return rpcAuthError();
      },
    });
    const io = collect(home);
    assert.equal(await run(['markets'], { ...io, fetch: fetchImpl }), 1);
    assert.equal(calls.some((c) => c.headers.authorization === 'Bearer access-b'), false);
    assert.equal(calls.find((c) => c.path === '/oauth/token').body.client_id, 'client-1');
    assert.equal(io.err, `${LOGIN_EXPIRED_MESSAGE}\n`);
    assert.equal(loadCredentials({}, home).refresh_token, 'refresh-b');
  });

  it('uses a pair another process saved instead of replaying the rotated refresh token', async () => {
    const home = tempHome();
    saveCredentials(creds(), {}, home);
    const { fetchImpl, calls } = fakeServer({
      '/oauth/token': () => response(400, { error: 'invalid_grant' }),
      '/mcp': (call) => {
        if (call.headers.authorization === 'Bearer access-9') return rpcResult({ ok: 9 });
        // A sibling CLI process rotated the pair while this request was in
        // flight, so the server no longer accepts access-1.
        saveCredentials(creds({ access_token: 'access-9', refresh_token: 'refresh-9' }), {}, home);
        return rpcAuthError();
      },
    });
    const io = collect(home);
    assert.equal(await run(['markets'], { ...io, fetch: fetchImpl }), 0);
    assert.deepEqual(calls.map((c) => c.path), ['/mcp', '/mcp']);
    assert.equal(calls[1].headers.authorization, 'Bearer access-9');
    assert.deepEqual(JSON.parse(io.out), { ok: 9 });
  });
});

describe('login and logout commands', () => {
  it('login saves the sign-in and revokes the one it replaces', async () => {
    const home = tempHome();
    saveCredentials(creds({ access_token: 'old-a', refresh_token: 'old-r', client_id: 'old-client' }), {}, home);
    const { fetchImpl, calls } = fakeServer({
      '/.well-known/oauth-authorization-server': () => response(200, META),
      '/oauth/register': () => response(201, { client_id: 'client-2' }),
      '/oauth/token': () => response(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
      '/oauth/revoke': () => response(200, {}),
    });
    const openUrl = (href) => {
      const q = new URL(href).searchParams;
      const redirect = new URL(q.get('redirect_uri'));
      redirect.searchParams.set('code', 'c');
      redirect.searchParams.set('state', q.get('state'));
      setImmediate(() => fetch(redirect).then((r) => r.text()));
      return { ok: true };
    };
    const io = collect(home);
    assert.equal(await run(['login'], { ...io, fetch: fetchImpl, openUrl }), 0);
    assert.match(io.out, /^Signed in to World Monitor\./);
    assert.equal(loadCredentials({}, home).access_token, 'access-2');
    const revoked = calls.filter((c) => c.path === '/oauth/revoke').map((c) => [c.body.token, c.body.client_id]);
    assert.deepEqual(revoked, [['old-r', 'old-client'], ['old-a', 'old-client']]);
  });

  it('login does not wait on a stalled revocation of the sign-in it replaces', async () => {
    const home = tempHome();
    saveCredentials(creds({ access_token: 'old-a', refresh_token: 'old-r' }), {}, home);
    const { fetchImpl: base } = fakeServer({
      '/.well-known/oauth-authorization-server': () => response(200, META),
      '/oauth/register': () => response(201, { client_id: 'client-2' }),
      '/oauth/token': () => response(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
    });
    const fetchImpl = (url, init = {}) => (new URL(url).pathname === '/oauth/revoke'
      ? new Promise((_, reject) => {
        // Like fetch: an aborted signal rejects at once, and an abort later
        // rejects the pending request.
        if (init.signal?.aborted) reject(init.signal.reason);
        init.signal?.addEventListener('abort', () => reject(init.signal.reason));
      })
      : base(url, init));
    const openUrl = (href) => {
      const q = new URL(href).searchParams;
      const redirect = new URL(q.get('redirect_uri'));
      redirect.searchParams.set('code', 'c');
      redirect.searchParams.set('state', q.get('state'));
      setImmediate(() => fetch(redirect).then((r) => r.text()));
      return { ok: true };
    };
    const io = collect(home);
    const started = Date.now();
    assert.equal(await run(['login', '--timeout', '200'], { ...io, fetch: fetchImpl, openUrl }), 0);
    assert.ok(Date.now() - started < 3000);
    assert.equal(loadCredentials({}, home).access_token, 'access-2');
  });

  it('login revokes the sign-in its save displaced, not the one it started from', async () => {
    const home = tempHome();
    saveCredentials(creds({ access_token: 'old-a', refresh_token: 'old-r', client_id: 'old-client' }), {}, home);
    const { fetchImpl, calls } = fakeServer({
      '/.well-known/oauth-authorization-server': () => response(200, META),
      '/oauth/register': () => response(201, { client_id: 'client-2' }),
      '/oauth/token': () => {
        // Another `worldmonitor login` finished while this one waited for consent.
        saveCredentials(creds({ access_token: 'mid-a', refresh_token: 'mid-r', client_id: 'mid-client' }), {}, home);
        return response(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 });
      },
      '/oauth/revoke': () => response(200, {}),
    });
    const openUrl = (href) => {
      const q = new URL(href).searchParams;
      const redirect = new URL(q.get('redirect_uri'));
      redirect.searchParams.set('code', 'c');
      redirect.searchParams.set('state', q.get('state'));
      setImmediate(() => fetch(redirect).then((r) => r.text()));
      return { ok: true };
    };
    assert.equal(await run(['login'], { ...collect(home), fetch: fetchImpl, openUrl }), 0);
    assert.equal(loadCredentials({}, home).access_token, 'access-2');
    const revoked = calls.filter((c) => c.path === '/oauth/revoke').map((c) => [c.body.token, c.body.client_id]);
    assert.deepEqual(revoked, [['mid-r', 'mid-client'], ['mid-a', 'mid-client']]);
  });

  it('logout keeps a newer sign-in another process saved while it revoked', async () => {
    const home = tempHome();
    saveCredentials(creds(), {}, home);
    const { fetchImpl } = fakeServer({
      '/oauth/revoke': (call) => {
        if (call.body.token === 'refresh-1') saveCredentials(creds({ client_id: 'client-b', access_token: 'access-b', refresh_token: 'refresh-b' }), {}, home);
        return response(200, {});
      },
    });
    const io = collect(home);
    assert.equal(await run(['logout'], { ...io, fetch: fetchImpl }), 0);
    assert.equal(loadCredentials({}, home).refresh_token, 'refresh-b');
    assert.match(io.out, /newer sign-in/);
  });

  it('logout revokes both tokens and removes the file', async () => {
    const home = tempHome();
    saveCredentials(creds(), {}, home);
    const { fetchImpl, calls } = fakeServer({ '/oauth/revoke': () => response(200, {}) });
    const io = collect(home);
    assert.equal(await run(['logout'], { ...io, fetch: fetchImpl }), 0);
    assert.deepEqual(calls.map((c) => [c.body.token, c.body.token_type_hint, c.body.client_id]), [
      ['refresh-1', 'refresh_token', 'client-1'],
      ['access-1', 'access_token', 'client-1'],
    ]);
    assert.equal(existsSync(credentialsPath({}, home)), false);
    assert.match(io.out, /^Signed out\. The sign-in was revoked/);
  });

  it('logout still removes the file when the server is unreachable', async () => {
    const home = tempHome();
    saveCredentials(creds(), {}, home);
    const io = collect(home);
    const offline = async () => { throw new TypeError('fetch failed'); };
    assert.equal(await run(['logout'], { ...io, fetch: offline }), 0);
    assert.equal(existsSync(credentialsPath({}, home)), false);
    assert.match(io.out, /could not confirm the revocation/);
  });

  it('logout with no sign-in says so', async () => {
    const io = collect(tempHome());
    assert.equal(await run(['logout'], { ...io, fetch: async () => { throw new Error('no network expected'); } }), 0);
    assert.equal(io.out, 'Not signed in.\n');
  });
});
