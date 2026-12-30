/**
 * Enterprise Managed Auth: the RFC 7523 jwt-bearer grant on /oauth/token
 * (https://claude.com/docs/connectors/building/enterprise-managed-auth).
 *
 * Assertions are real ES256/RS256 JWTs signed here; the issuer's
 * openid-configuration and JWKS are served by a stub fetch, and the Convex
 * lookups are injected. Each refusal case changes one thing from a valid
 * assertion, so a passing refusal proves that one rule.
 */

import { strict as assert } from 'node:assert';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import {
  tokenHandler,
  JWT_BEARER_GRANT,
  __resetOAuthTokenRateLimitForTest,
  __setOAuthTokenRatelimitForTest,
  __setOAuthTokenEmaSubjectRatelimitForTest,
} from '../api/oauth/token.ts';
import { __resetEmaKeySetsForTest } from '../api/oauth/_ema-assertion.ts';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/oauth-cimd/live-documents.json', import.meta.url), 'utf8'));
const CLAUDE_CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CLAUDE_DOC = FIXTURE.documents[CLAUDE_CLIENT];
const ISSUER = 'https://identity.anthropic.com/issuers/test123';
const JWKS_URI = `${ISSUER}/.well-known/jwks.json`;
const AS = 'https://api.worldmonitor.app';
const NOW_MS = Date.UTC(2026, 11, 1, 12, 0, 0);
const NOW = Math.floor(NOW_MS / 1000);
const ACCOUNT_ID = 'acct_ema_1';

let signingKey;
let publicJwk;
let otherKey;

async function ensureKeys() {
  if (signingKey) return;
  const pair = await generateKeyPair('ES256', { extractable: true });
  signingKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
  otherKey = (await generateKeyPair('ES256', { extractable: true })).privateKey;
}

function baseClaims(overrides = {}) {
  return {
    iss: ISSUER,
    sub: 'claude-user-1',
    aud: AS,
    client_id: CLAUDE_CLIENT,
    email: 'Member@Example.com',
    aud_tenant: ACCOUNT_ID,
    jti: `jti-${Math.random().toString(36).slice(2)}`,
    iat: NOW - 5,
    exp: NOW + 300,
    ...overrides,
  };
}

async function sign(claims = baseClaims(), header = {}, key = signingKey) {
  const payload = { ...claims };
  for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'ES256', typ: 'oauth-id-jag+jwt', kid: 'k1', ...header })
    .sign(key);
}

function unsignedJwt(header, payload) {
  const enc = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${enc(header)}.${enc(payload)}.`;
}

function makeFetch(overrides = {}) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    calls.push({ url, init });
    // The Vercel edge runtime throws on `redirect: 'error'` before sending.
    if (init.redirect === 'error') throw new TypeError("Invalid redirect value, must be one of \"follow\" or \"manual\"");
    if (overrides[url]) return overrides[url](init);
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({ issuer: ISSUER, jwks_uri: JWKS_URI });
    }
    if (url === JWKS_URI) return Response.json({ keys: [publicJwk] });
    if (url === CLAUDE_CLIENT) {
      return new Response(JSON.stringify(CLAUDE_DOC.body), {
        status: 200,
        headers: { 'Content-Type': CLAUDE_DOC.content_type ?? 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, calls };
}

function makeRedis() {
  const store = new Map();
  const ops = [];
  return {
    store,
    ops,
    redisGet: async (key) => {
      const v = store.get(key);
      return v === undefined ? null : JSON.parse(v);
    },
    redisGetDel: async (key) => {
      const v = store.get(key);
      store.delete(key);
      return v === undefined ? null : JSON.parse(v);
    },
    redisPipeline: async (commands) => commands.map((cmd) => {
      ops.push(cmd);
      const [op, key, value, ...rest] = cmd;
      if (String(op).toUpperCase() === 'DEL') return { result: store.delete(key) ? 1 : 0 };
      if (String(op).toUpperCase() !== 'SET') return { result: 'OK' };
      const exIdx = rest.indexOf('EX');
      if (exIdx !== -1) {
        const ttl = rest[exIdx + 1];
        if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl <= 0) {
          return { error: 'ERR value is not an integer or out of range' };
        }
      }
      if (rest.includes('NX') && store.has(key)) return { result: null };
      store.set(key, value);
      return { result: 'OK' };
    }),
  };
}

function makeDeps(overrides = {}) {
  const redis = overrides.redis ?? makeRedis();
  const fetch = overrides.fetch ?? makeFetch();
  const convex = { resolve: [], exchange: [] };
  const deps = {
    redisGet: redis.redisGet,
    redisGetDel: redis.redisGetDel,
    redisPipeline: overrides.redisPipeline ?? redis.redisPipeline,
    validateProMcpToken: async () => ({ ok: 'valid', userId: 'u' }),
    randomUuid: () => 'access-uuid-1',
    randomPointerId: () => 'ptr',
    fetchClientMetadata: fetch.fetchImpl,
    fetchIssuerKeys: fetch.fetchImpl,
    emaResolveWorkspace: async (issuer, audTenant) => {
      convex.resolve.push({ issuer, audTenant });
      return overrides.resolve ? overrides.resolve(issuer, audTenant) : { kind: 'found', accountId: ACCOUNT_ID };
    },
    emaExchange: async (args) => {
      convex.exchange.push(args);
      return overrides.exchange ? overrides.exchange(args) : { kind: 'ok', userId: 'user_1', tokenId: 'mcp_tok_1' };
    },
    nowMs: () => NOW_MS,
  };
  return { deps, redis, fetch, convex };
}

function makeReq(params, { host = 'api.worldmonitor.app' } = {}) {
  return new Request(`https://${host}/oauth/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT, client_id: CLAUDE_CLIENT, ...params }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
}

async function call(params, ctx = makeDeps(), reqOpts) {
  const res = await tokenHandler(makeReq(params, reqOpts), ctx.deps);
  return { res, body: await res.json(), ctx };
}

beforeEach(async () => {
  await ensureKeys();
  __resetOAuthTokenRateLimitForTest();
  __setOAuthTokenRatelimitForTest({ limit: async () => ({ success: true }) });
  __setOAuthTokenEmaSubjectRatelimitForTest(null);
  __resetEmaKeySetsForTest();
});

afterEach(() => {
  __resetOAuthTokenRateLimitForTest();
  __resetEmaKeySetsForTest();
});

describe('jwt-bearer grant: success', () => {
  it('exchanges a valid Claude assertion for a one-hour token without a refresh token', async () => {
    const { res, body, ctx } = await call({ assertion: await sign() });
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.access_token, 'access-uuid-1');
    assert.equal(body.token_type, 'Bearer');
    assert.equal(body.expires_in, 3600);
    assert.equal(body.scope, 'mcp_pro');
    assert.equal(body.refresh_token, undefined);
    assert.equal(res.headers.get('cache-control'), 'no-store');

    const stored = JSON.parse(ctx.redis.store.get('oauth:token:access-uuid-1'));
    assert.deepEqual(stored, { kind: 'pro', userId: 'user_1', mcpTokenId: 'mcp_tok_1', scope: 'mcp_pro', claude: true });
    const tokenSet = ctx.redis.ops.find((c) => c[1] === 'oauth:token:access-uuid-1');
    assert.deepEqual(tokenSet.slice(3), ['EX', 3600]);
    assert.ok(![...ctx.redis.store.keys()].some((k) => k.startsWith('oauth:refresh:')), 'no refresh token stored');

    assert.deepEqual(ctx.convex.resolve, [{ issuer: ISSUER, audTenant: ACCOUNT_ID }]);
    assert.equal(ctx.convex.exchange.length, 1);
    assert.equal(ctx.convex.exchange[0].email, 'Member@Example.com');
    assert.equal(ctx.convex.exchange[0].audTenant, ACCOUNT_ID);
    assert.equal(ctx.convex.exchange[0].clientId, CLAUDE_CLIENT);
  });

  it('accepts a published resource and a single-element aud array', async () => {
    for (const resource of ['https://api.worldmonitor.app/mcp', 'https://worldmonitor.app/mcp/', 'https://worldmonitor.app/mcp/claude', 'https://api.worldmonitor.app']) {
      const { res, body } = await call({ assertion: await sign(baseClaims({ aud: [AS] })), resource });
      assert.equal(res.status, 200, `${resource}: ${JSON.stringify(body)}`);
    }
  });

  it('resolves the workspace by issuer alone when aud_tenant is absent', async () => {
    const { res, ctx } = await call({ assertion: await sign(baseClaims({ aud_tenant: undefined })) });
    assert.equal(res.status, 200);
    assert.deepEqual(ctx.convex.resolve, [{ issuer: ISSUER, audTenant: undefined }]);
    assert.equal('audTenant' in ctx.convex.exchange[0], false);
  });

  it('accepts an assertion within the 60-second clock skew and rounds fractional exp for Redis EX', async () => {
    const { res } = await call({ assertion: await sign(baseClaims({ exp: NOW - 30, iat: NOW + 30 })) });
    assert.equal(res.status, 200);

    const ctx = makeDeps();
    const fractional = await call({ assertion: await sign(baseClaims({ exp: NOW + 120.4 })) }, ctx);
    assert.equal(fractional.res.status, 200, JSON.stringify(fractional.body));
    const jtiSet = ctx.redis.ops.find((c) => String(c[1]).startsWith('oauth:ema-jti:'));
    assert.deepEqual(jtiSet.slice(3), ['NX', 'EX', 121 + 60]);
  });

  it('fetches issuer keys only from the issuer document, never following redirects', async () => {
    const ctx = makeDeps();
    await call({ assertion: await sign() }, ctx);
    const keyCalls = ctx.fetch.calls.filter((c) => c.url.startsWith(ISSUER));
    assert.deepEqual(keyCalls.map((c) => c.url), [`${ISSUER}/.well-known/openid-configuration`, JWKS_URI]);
    for (const c of keyCalls) assert.equal(c.init.redirect, 'manual');
  });

  it('refuses an issuer document or key set that redirects, without following it', async () => {
    const elsewhere = 'https://attacker.example/keys';
    const redirect = () => new Response(null, { status: 302, headers: { Location: elsewhere } });
    for (const url of [`${ISSUER}/.well-known/openid-configuration`, JWKS_URI]) {
      __resetEmaKeySetsForTest();
      const ctx = makeDeps({ fetch: makeFetch({ [url]: redirect }) });
      const { res, body } = await call({ assertion: await sign() }, ctx);
      assert.equal(res.status, 400, `${url}: ${JSON.stringify(body)}`);
      assert.equal(body.error, 'invalid_grant');
      assert.ok(!ctx.fetch.calls.some((c) => c.url === elsewhere), 'the redirect target is never fetched');
    }
  });
});

describe('jwt-bearer grant: refusals', () => {
  async function expectGrantError(params, ctx, expected = 'invalid_grant', status = 400) {
    const { res, body } = await call(params, ctx);
    assert.equal(res.status, status, JSON.stringify(body));
    assert.equal(body.error, expected, JSON.stringify(body));
    assert.equal(body.access_token, undefined);
    return body;
  }

  it('requires assertion and client_id', async () => {
    await expectGrantError({ assertion: '' }, makeDeps(), 'invalid_request');
    const res = await tokenHandler(new Request(`${AS}/oauth/token`, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion: await sign() }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }), makeDeps().deps);
    assert.equal((await res.json()).error, 'invalid_request');
  });

  it('refuses a client other than Claude', async () => {
    await expectGrantError(
      { assertion: await sign(baseClaims({ client_id: 'https://evil.example/cimd' })), client_id: 'https://evil.example/cimd' },
      makeDeps(),
      'unauthorized_client',
    );
  });

  it('refuses a non-Claude issuer before any lookup or fetch', async () => {
    for (const iss of [
      'https://identity.anthropic.com/issuers/test123/',
      'https://identity.anthropic.com.evil.example/issuers/test123',
      'https://identity.anthropic.com/other/test123',
      'http://identity.anthropic.com/issuers/test123',
      'https://okta.example.com/oauth2/default',
    ]) {
      const ctx = makeDeps();
      await expectGrantError({ assertion: await sign(baseClaims({ iss })) }, ctx);
      assert.equal(ctx.convex.resolve.length, 0, iss);
      assert.equal(ctx.fetch.calls.length, 0, iss);
    }
  });

  it('refuses when no workspace trusts the issuer, without fetching keys', async () => {
    const ctx = makeDeps({ resolve: () => ({ kind: 'not_found' }) });
    await expectGrantError({ assertion: await sign() }, ctx);
    assert.equal(ctx.fetch.calls.length, 0);
  });

  it('refuses the wrong audience', async () => {
    for (const aud of ['https://worldmonitor.app', `${AS}/`, [AS, 'https://other.example'], 'https://evil.example']) {
      await expectGrantError({ assertion: await sign(baseClaims({ aud })) }, makeDeps());
    }
  });

  it('checks aud against the host the request reached', async () => {
    const { res } = await call({ assertion: await sign() }, makeDeps(), { host: 'worldmonitor.app' });
    assert.equal(res.status, 400);
  });

  it('refuses a client_id claim that differs from the request', async () => {
    await expectGrantError({ assertion: await sign(baseClaims({ client_id: 'https://chatgpt.com/cimd' })) }, makeDeps());
  });

  it('refuses missing sub, jti, email or iat', async () => {
    for (const missing of ['sub', 'jti', 'email', 'iat']) {
      await expectGrantError({ assertion: await sign(baseClaims({ [missing]: undefined })) }, makeDeps());
    }
  });

  it('refuses an expired assertion and one issued in the future', async () => {
    await expectGrantError({ assertion: await sign(baseClaims({ exp: NOW - 61 })) }, makeDeps());
    await expectGrantError({ assertion: await sign(baseClaims({ iat: NOW + 120 })) }, makeDeps());

    // Assertion still within skew at verification time, but past exp+skew by the time JTI is claimed.
    let tick = 0;
    const ctx = makeDeps();
    ctx.deps.nowMs = () => (tick++ === 0 ? NOW_MS : NOW_MS + 10_000);
    await expectGrantError({ assertion: await sign(baseClaims({ exp: NOW - 55 })) }, ctx);
    assert.equal(ctx.convex.exchange.length, 0);
  });

  it('refuses the wrong typ', async () => {
    await expectGrantError({ assertion: await sign(baseClaims(), { typ: 'JWT' }) }, makeDeps());
    await expectGrantError({ assertion: await sign(baseClaims(), { typ: undefined }) }, makeDeps());
  });

  it('refuses alg none and HS256', async () => {
    const claims = baseClaims();
    await expectGrantError({ assertion: unsignedJwt({ alg: 'none', typ: 'oauth-id-jag+jwt' }, claims) }, makeDeps());
    const hs = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', typ: 'oauth-id-jag+jwt' })
      .sign(new TextEncoder().encode('x'.repeat(32)));
    await expectGrantError({ assertion: hs }, makeDeps());
  });

  it('refuses a signature from a key the issuer did not publish', async () => {
    const ctx = makeDeps();
    await expectGrantError({ assertion: await sign(baseClaims(), {}, otherKey) }, ctx);
    assert.equal(ctx.convex.exchange.length, 0);
  });

  it('refuses a tampered payload', async () => {
    const good = await sign();
    const [h, , s] = good.split('.');
    const forged = Buffer.from(JSON.stringify(baseClaims({ email: 'admin@example.com' }))).toString('base64url');
    await expectGrantError({ assertion: `${h}.${forged}.${s}` }, makeDeps());
  });

  it('refuses an issuer document that names another issuer', async () => {
    const fetch = makeFetch({
      [`${ISSUER}/.well-known/openid-configuration`]: () => Response.json({ issuer: 'https://identity.anthropic.com/issuers/other', jwks_uri: JWKS_URI }),
    });
    await expectGrantError({ assertion: await sign() }, makeDeps({ fetch }));
  });

  it('refuses a replayed assertion', async () => {
    const ctx = makeDeps();
    const assertion = await sign();
    const first = await call({ assertion }, ctx);
    assert.equal(first.res.status, 200);
    const second = await call({ assertion }, ctx);
    assert.equal(second.res.status, 400);
    assert.equal(second.body.error, 'invalid_grant');
    assert.equal(ctx.convex.exchange.length, 1);
    const jtiSet = ctx.redis.ops.find((c) => String(c[1]).startsWith('oauth:ema-jti:'));
    assert.deepEqual(jtiSet.slice(3), ['NX', 'EX', 300 + 60]);
  });

  it('refuses an unpublished resource with invalid_target after the assertion checks', async () => {
    for (const resource of ['https://evil.example/mcp', 'https://api.worldmonitor.app/other', 'http://api.worldmonitor.app/mcp', 'https://api.worldmonitor.app/mcp?x=1']) {
      const ctx = makeDeps();
      await expectGrantError({ assertion: await sign(), resource }, ctx, 'invalid_target');
      assert.equal(ctx.convex.exchange.length, 0, resource);
    }
    // A bad assertion with a bad resource is invalid_grant: resource is checked last.
    await expectGrantError({ assertion: await sign(baseClaims({ exp: NOW - 120 })), resource: 'https://evil.example' }, makeDeps());
  });

  it('maps member refusals to invalid_grant', async () => {
    for (const reason of ['no_member', 'unverified_email', 'not_entitled']) {
      const ctx = makeDeps({ exchange: () => ({ kind: 'refused', reason }) });
      await expectGrantError({ assertion: await sign() }, ctx);
      assert.equal(ctx.redis.store.has('oauth:token:access-uuid-1'), false);
    }
  });

  it('answers 503 with Retry-After for transient failures', async () => {
    const truncatedDiscovery = () => new Response('{"issuer":', { status: 200, headers: { 'Content-Type': 'application/json' } });
    const timedOutDiscoveryBody = () => ({
      ok: true,
      status: 200,
      type: 'basic',
      json: async () => { throw new DOMException('The operation timed out', 'TimeoutError'); },
    });
    const cases = [
      makeDeps({ resolve: () => ({ kind: 'transient' }) }),
      makeDeps({ exchange: () => ({ kind: 'transient' }) }),
      makeDeps({ fetch: makeFetch({ [`${ISSUER}/.well-known/openid-configuration`]: () => new Response('', { status: 502 }) }) }),
      makeDeps({ fetch: makeFetch({ [`${ISSUER}/.well-known/openid-configuration`]: truncatedDiscovery }) }),
      makeDeps({ fetch: makeFetch({ [`${ISSUER}/.well-known/openid-configuration`]: timedOutDiscoveryBody }) }),
      makeDeps({ fetch: makeFetch({ [JWKS_URI]: () => new Response('', { status: 500 }) }) }),
      makeDeps({ redisPipeline: async () => null }),
      makeDeps({ redisPipeline: async () => [{ error: 'READONLY You can not write against a read only replica.' }] }),
    ];
    for (const ctx of cases) {
      __resetEmaKeySetsForTest();
      const { res, body } = await call({ assertion: await sign() }, ctx);
      assert.equal(res.status, 503, JSON.stringify(body));
      assert.equal(res.headers.get('retry-after'), '5');
    }
  });

  it('lets the caller retry the same assertion after a transient failure', async () => {
    const failTokenStore = (redis) => async (commands) => (
      commands.some((cmd) => String(cmd[1]).startsWith('oauth:token:')) ? null : redis.redisPipeline(commands));
    const failures = [
      [503, () => ({ exchange: () => ({ kind: 'transient' }) })],
      [500, (redis) => ({ redisPipeline: failTokenStore(redis) })],
    ];
    for (const [status, failure] of failures) {
      __resetEmaKeySetsForTest();
      const redis = makeRedis();
      const assertion = await sign();
      const first = await call({ assertion }, makeDeps({ redis, ...failure(redis) }));
      assert.equal(first.res.status, status, JSON.stringify(first.body));
      const retry = await call({ assertion }, makeDeps({ redis }));
      assert.equal(retry.res.status, 200, JSON.stringify(retry.body));
      const replay = await call({ assertion }, makeDeps({ redis }));
      assert.equal(replay.res.status, 400, 'a successful exchange still spends the jti');
    }
  });

  it('does not reveal whether an issuer is registered before the signature is checked', async () => {
    const unregistered = await call({ assertion: await sign() }, makeDeps({ resolve: () => ({ kind: 'not_found' }) }));
    const badSignature = await call({ assertion: await sign(baseClaims(), {}, otherKey) });
    assert.equal(unregistered.res.status, 400);
    assert.equal(badSignature.res.status, 400);
    assert.equal(unregistered.body.error_description, badSignature.body.error_description);
  });

  it('rate-limits one member after signature verification', async () => {
    const keys = [];
    __setOAuthTokenEmaSubjectRatelimitForTest({ limit: async (key) => { keys.push(key); return { success: false }; } });
    const { res, body } = await call({ assertion: await sign() });
    assert.equal(res.status, 429, JSON.stringify(body));
    assert.equal(keys.length, 1);
    assert.match(keys[0], /^sub:[0-9a-f]{32}$/);

    keys.length = 0;
    await call({ assertion: await sign(baseClaims({ exp: NOW - 300 })) });
    assert.equal(keys.length, 0, 'a refused assertion never spends the member budget');
  });
});
