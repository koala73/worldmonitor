/**
 * Enterprise Managed Auth express admin setup: the `ema_setup` authorization
 * code becomes a single-use setup token (/oauth/token), which Claude spends
 * once on PUT /oauth/ema/trusted-issuer.
 */

import { strict as assert } from 'node:assert';
import { afterEach, beforeEach, describe, it } from 'node:test';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  tokenHandler,
  __resetOAuthTokenRateLimitForTest,
  __setOAuthTokenRatelimitForTest,
} from '../api/oauth/token.ts';
import { trustedIssuerHandler } from '../api/oauth/ema-trusted-issuer.ts';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/oauth-cimd/live-documents.json', import.meta.url), 'utf8'));
const CLAUDE_CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const CLAUDE_DOC = FIXTURE.documents[CLAUDE_CLIENT];
const ISSUER = 'https://identity.anthropic.com/issuers/test123';
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');

const NOW_MS = 1_800_000_000_000;
const NOW_SECONDS = Math.floor(NOW_MS / 1000);

function makeRedis() {
  const store = new Map();
  const ops = [];
  return {
    store,
    ops,
    redisGet: async (key) => (store.has(key) ? JSON.parse(store.get(key)) : null),
    redisGetDel: async (key) => {
      if (!store.has(key)) return null;
      const v = store.get(key);
      store.delete(key);
      return JSON.parse(v);
    },
    redisRestore: async (key, value, ttlSeconds) => {
      assert.ok(Number.isInteger(ttlSeconds) && ttlSeconds > 0, `expected positive integer TTL, got ${ttlSeconds}`);
      ops.push(['SET', key, JSON.stringify(value), 'NX', 'EX', ttlSeconds]);
      if (store.has(key)) return false;
      store.set(key, JSON.stringify(value));
      return true;
    },
    redisPipeline: async (commands) => commands.map((cmd) => {
      ops.push(cmd);
      if (String(cmd[0]).toUpperCase() === 'SET') store.set(cmd[1], cmd[2]);
      return { result: 'OK' };
    }),
  };
}

const claudeFetch = async (input) => {
  const url = typeof input === 'string' ? input : input.url;
  if (url !== CLAUDE_CLIENT) return new Response('not found', { status: 404 });
  return new Response(JSON.stringify(CLAUDE_DOC.body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

function tokenDeps(redis) {
  let n = 0;
  return {
    redisGet: redis.redisGet,
    redisGetDel: redis.redisGetDel,
    redisPipeline: redis.redisPipeline,
    validateProMcpToken: async () => ({ ok: 'valid', userId: 'u' }),
    randomUuid: () => `uuid-${++n}`,
    randomPointerId: () => 'ptr',
    fetchClientMetadata: claudeFetch,
    nowMs: () => NOW_MS,
  };
}

function setupCode(redis, code = 'code-1', overrides = {}) {
  redis.store.set(`oauth:code:${code}`, JSON.stringify({
    kind: 'ema_setup',
    userId: 'admin_1',
    accountId: 'acct_1',
    client_id: CLAUDE_CLIENT,
    redirect_uri: CLAUDE_REDIRECT,
    code_challenge: CHALLENGE,
    scope: 'ema_issuer:manage',
    iss: 'https://api.worldmonitor.app',
    ...overrides,
  }));
}

function exchangeCode(redis, code = 'code-1') {
  return tokenHandler(new Request('https://api.worldmonitor.app/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: CLAUDE_CLIENT,
      redirect_uri: CLAUDE_REDIRECT,
      code_verifier: VERIFIER,
    }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  }), tokenDeps(redis));
}

function putIssuer(token, body, method = 'PUT') {
  return new Request('https://api.worldmonitor.app/oauth/ema/trusted-issuer', {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    ...(method === 'PUT' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

function setupDeps(redis, applySetup, overrides = {}) {
  const calls = [];
  return {
    calls,
    deps: {
      rateLimit: async () => null,
      redisGetDel: redis.redisGetDel,
      redisRestore: redis.redisRestore,
      nowMs: () => NOW_MS + 10_000,
      applySetup: async (...args) => {
        calls.push(args);
        return applySetup ? applySetup(...args) : { kind: 'ok', audTenant: 'acct_1' };
      },
      ...overrides,
    },
  };
}

beforeEach(() => {
  __resetOAuthTokenRateLimitForTest();
  __setOAuthTokenRatelimitForTest({ limit: async () => ({ success: true }) });
});
afterEach(() => __resetOAuthTokenRateLimitForTest());

describe('ema_setup code exchange', () => {
  it('returns a five-minute setup token and the setup endpoint, with no refresh token', async () => {
    const redis = makeRedis();
    setupCode(redis);
    const res = await exchangeCode(redis);
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.token_type, 'Bearer');
    assert.equal(body.expires_in, 300);
    assert.equal(body.scope, 'ema_issuer:manage');
    assert.equal(body.ema_setup_endpoint, 'https://api.worldmonitor.app/oauth/ema/trusted-issuer');
    assert.equal(body.refresh_token, undefined);

    const keys = [...redis.store.keys()];
    assert.ok(keys.includes(`oauth:ema-setup:${body.access_token}`));
    assert.ok(!keys.some((k) => k.startsWith('oauth:token:') || k.startsWith('oauth:refresh:')),
      'a setup token is never an MCP access token');
    const record = JSON.parse(redis.store.get(`oauth:ema-setup:${body.access_token}`));
    assert.deepEqual(record, { userId: 'admin_1', accountId: 'acct_1', client_id: CLAUDE_CLIENT, expiresAt: NOW_SECONDS + 300 });
    const set = redis.ops.find((c) => c[1] === `oauth:ema-setup:${body.access_token}`);
    assert.deepEqual(set.slice(3), ['EX', 300]);
  });

  it('builds the setup endpoint from the issuer the code was minted under', async () => {
    const redis = makeRedis();
    setupCode(redis, 'code-apex', { iss: 'https://worldmonitor.app' });
    const body = await (await exchangeCode(redis, 'code-apex')).json();
    assert.equal(body.ema_setup_endpoint, 'https://worldmonitor.app/oauth/ema/trusted-issuer');
  });
});

describe('PUT /oauth/ema/trusted-issuer', () => {
  async function issueSetupToken(redis) {
    setupCode(redis);
    return (await (await exchangeCode(redis)).json()).access_token;
  }

  it('sets the issuer once and returns aud_tenant', async () => {
    const redis = makeRedis();
    const token = await issueSetupToken(redis);
    const { deps, calls } = setupDeps(redis);
    const res = await trustedIssuerHandler(putIssuer(token, { ema_issuer: ISSUER }), deps);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { aud_tenant: 'acct_1' });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(calls, [['admin_1', 'acct_1', ISSUER]]);

    const again = await trustedIssuerHandler(putIssuer(token, { ema_issuer: ISSUER }), deps);
    assert.equal(again.status, 401);
    assert.equal((await again.json()).error, 'invalid_token');
    assert.equal(calls.length, 1, 'the token is single-use');
  });

  it('refuses an ordinary MCP access token', async () => {
    const redis = makeRedis();
    redis.store.set('oauth:token:mcp-access', JSON.stringify({ kind: 'pro', userId: 'admin_1', mcpTokenId: 't', scope: 'mcp_pro' }));
    const { deps, calls } = setupDeps(redis);
    const res = await trustedIssuerHandler(putIssuer('mcp-access', { ema_issuer: ISSUER }), deps);
    assert.equal(res.status, 401);
    assert.equal(calls.length, 0);
    assert.ok(redis.store.has('oauth:token:mcp-access'), 'an MCP token is not consumed');
  });

  it('maps Convex refusals to the documented errors', async () => {
    const cases = [
      ['access_denied', 403, 'access_denied'],
      ['issuer_in_use', 409, 'issuer_in_use'],
      ['invalid_issuer', 400, 'invalid_request'],
    ];
    for (const [error, status, code] of cases) {
      const redis = makeRedis();
      const token = await issueSetupToken(redis);
      const { deps } = setupDeps(redis, () => ({ kind: 'refused', error }));
      const res = await trustedIssuerHandler(putIssuer(token, { ema_issuer: ISSUER }), deps);
      const body = await res.json();
      assert.equal(res.status, status, error);
      assert.equal(body.error, code, error);
      assert.ok(body.error_description.length > 0);
    }
  });

  it('answers 503 with Retry-After and lets the retry succeed when Convex fails transiently', async () => {
    const redis = makeRedis();
    const token = await issueSetupToken(redis);
    let attempts = 0;
    const { deps, calls } = setupDeps(redis, () => {
      attempts += 1;
      return attempts === 1 ? { kind: 'transient' } : { kind: 'ok', audTenant: 'acct_1' };
    });
    const first = await trustedIssuerHandler(putIssuer(token, { ema_issuer: ISSUER }), deps);
    assert.equal(first.status, 503);
    assert.equal(first.headers.get('retry-after'), '5');
    assert.ok(redis.store.has(`oauth:ema-setup:${token}`), 'transient Convex failure restores the setup token');

    const retry = await trustedIssuerHandler(putIssuer(token, { ema_issuer: ISSUER }), deps);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { aud_tenant: 'acct_1' });
    assert.equal(calls.length, 2);
    assert.equal(redis.store.has(`oauth:ema-setup:${token}`), false, 'successful retry spends the token');

    const replay = await trustedIssuerHandler(putIssuer(token, { ema_issuer: ISSUER }), deps);
    assert.equal(replay.status, 401);
  });

  it('omits Retry-After when the setup token cannot be restored after a transient failure', async () => {
    const redis = makeRedis();
    const token = await issueSetupToken(redis);
    const { deps } = setupDeps(redis, () => ({ kind: 'transient' }), {
      redisRestore: async () => false,
    });
    const res = await trustedIssuerHandler(putIssuer(token, { ema_issuer: ISSUER }), deps);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), null);
    assert.match((await res.json()).error_description, /Run setup again/);

    const down = await trustedIssuerHandler(putIssuer('t', { ema_issuer: ISSUER }), {
      rateLimit: async () => null,
      redisGetDel: async () => { throw new Error('down'); },
      applySetup: async () => assert.fail('not reached'),
    });
    assert.equal(down.status, 503);
    assert.equal(down.headers.get('retry-after'), '5');
  });

  it('rate-limits per IP before reading or spending the token', async () => {
    const redis = makeRedis();
    const token = await issueSetupToken(redis);
    const { deps, calls } = setupDeps(redis);
    deps.rateLimit = async () => new Response('{"error":"rate_limit_exceeded"}', { status: 429 });
    const res = await trustedIssuerHandler(putIssuer(token, { ema_issuer: ISSUER }), deps);
    assert.equal(res.status, 429);
    assert.ok(redis.store.has(`oauth:ema-setup:${token}`), 'a limited request leaves the token usable');
    assert.equal(calls.length, 0);
  });

  it('validates the request before spending the token', async () => {
    const redis = makeRedis();
    const token = await issueSetupToken(redis);
    const { deps, calls } = setupDeps(redis);
    for (const body of ['not json', '{}', JSON.stringify({ ema_issuer: 42 }), JSON.stringify({ ema_issuer: '' }), 'x'.repeat(5000)]) {
      const res = await trustedIssuerHandler(putIssuer(token, body), deps);
      assert.equal(res.status, 400, body.slice(0, 20));
      assert.equal((await res.json()).error, 'invalid_request');
    }
    assert.ok(redis.store.has(`oauth:ema-setup:${token}`), 'a malformed body leaves the token usable');
    assert.equal(calls.length, 0);

    const noAuth = await trustedIssuerHandler(putIssuer(null, { ema_issuer: ISSUER }), deps);
    assert.equal(noAuth.status, 401);
    assert.match(noAuth.headers.get('www-authenticate'), /invalid_token/);

    const get = await trustedIssuerHandler(putIssuer(token, null, 'GET'), deps);
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'PUT, OPTIONS');

    const preflight = await trustedIssuerHandler(putIssuer(null, null, 'OPTIONS'), deps);
    assert.equal(preflight.status, 204);
  });
});
