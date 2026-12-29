import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  buildEnsureProUserPayload,
  ensureProUserRecord,
  __resetEnsureProUserForTests,
} from '../pro-test/src/services/ensure-user.ts';
import { captureAgentRefFromSearch, loadAgentRef } from '../shared/agent-client-source.js';
import {
  extractClerkBackfillRecord,
  parseArgs,
} from '../scripts/backfill-clerk-users.mjs';

const ISSUER = 'https://clerk.ensure-test';
const REDIS = 'https://redis.ensure-test';
const CONVEX_SITE = 'https://convex.ensure-test';
const ORIGIN = 'https://www.worldmonitor.app';

const ENV = {
  CLERK_JWT_ISSUER_DOMAIN: ISSUER,
  UPSTASH_REDIS_REST_URL: REDIS,
  UPSTASH_REDIS_REST_TOKEN: 'tok',
  CONVEX_SITE_URL: CONVEX_SITE,
};
const savedEnv = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
Object.assign(process.env, ENV);

const { __resetJwksForTests } = await import('../server/auth-session.ts');
// @ts-expect-error — JS module, no declaration file
const { __resetRateLimitForTest } = await import('../api/_rate-limit.js');
const { default: ensureUserHandler } = await import('../api/me/ensure-user.ts');

const originalFetch = globalThis.fetch;
let signingKey: CryptoKey;
let jwk: Record<string, unknown> = {};
let forwardedRequests: Array<{ url: string; auth: string | null; body: string }> = [];

before(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  signingKey = privateKey;
  jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'k1', use: 'sig' };
});

beforeEach(() => {
  __resetJwksForTests();
  __resetRateLimitForTest();
  __resetEnsureProUserForTests();
  forwardedRequests = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ISSUER}/.well-known/jwks.json`) {
      return Response.json({ keys: [jwk] });
    }
    const body = typeof init?.body === 'string' ? init.body : '';
    if (url.startsWith(REDIS)) {
      const parsed = JSON.parse(body);
      const res = [19, 20];
      return Array.isArray(parsed[0])
        ? Response.json(parsed.map(() => ({ result: res })))
        : Response.json({ result: res });
    }
    if (url === `${CONVEX_SITE}/api/users/ensure-record`) {
      const headers = new Headers(init?.headers);
      forwardedRequests.push({ url, auth: headers.get('Authorization'), body });
      return Response.json({ ok: true, action: 'inserted' });
    }
    return new Response('unexpected url', { status: 500 });
  };
});

after(() => {
  globalThis.fetch = originalFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function mintJwt(sub: string): Promise<string> {
  return new SignJWT({ sub })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setAudience('convex')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signingKey);
}

describe('POST /api/me/ensure-user', () => {
  it('rejects unauthenticated requests with 401', async () => {
    const req = new Request(`${ORIGIN}/api/me/ensure-user`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ localeTag: 'en-US', localePrimary: 'en' }),
    });
    const res = await ensureUserHandler(req);
    assert.equal(res.status, 401);
    assert.equal(forwardedRequests.length, 0);
  });

  it('validates fields and forwards verified Clerk bearer to Convex /api/users/ensure-record', async () => {
    const token = await mintJwt('user_pro_edge_1');
    const badReq = new Request(`${ORIGIN}/api/me/ensure-user`, {
      method: 'POST',
      headers: { Origin: ORIGIN, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ localeTag: 'en-US' }),
    });
    assert.equal((await ensureUserHandler(badReq)).status, 400);

    const okReq = new Request(`${ORIGIN}/api/me/ensure-user`, {
      method: 'POST',
      headers: { Origin: ORIGIN, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        localeTag: 'zh-CN',
        localePrimary: 'zh',
        timezone: 'Asia/Shanghai',
        signupRef: 'agent-claude',
        ignoredField: 'nope',
      }),
    });
    const res = await ensureUserHandler(okReq);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, action: 'inserted' });
    assert.equal(forwardedRequests.length, 1);
    assert.equal(forwardedRequests[0]!.auth, `Bearer ${token}`);
    assert.deepEqual(JSON.parse(forwardedRequests[0]!.body), {
      localeTag: 'zh-CN',
      localePrimary: 'zh',
      timezone: 'Asia/Shanghai',
      signupRef: 'agent-claude',
    });
  });
});

describe('pro-test ensure-user client helper', () => {
  it('normalizes locale, timezone, and ?ref= safely', () => {
    assert.deepEqual(
      buildEnsureProUserPayload({
        language: 'zh-CN',
        timeZone: 'Asia/Shanghai',
        search: '?ref=agent-claude&utm_source=x',
      }),
      {
        localeTag: 'zh-CN',
        localePrimary: 'zh',
        timezone: 'Asia/Shanghai',
        signupRef: 'agent-claude',
      },
    );

    assert.deepEqual(
      buildEnsureProUserPayload({ language: 'C', timeZone: '', search: '' }),
      { localeTag: 'en', localePrimary: 'en' },
    );
  });

  it('deduplicates per userId after a successful sync', async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return Response.json({ ok: true, action: 'inserted' });
    }) as unknown as typeof fetch;

    const first = await ensureProUserRecord({
      userId: 'user_dedup_1',
      getConvexToken: async () => 'jwt_1',
      fetchFn,
      apiBase: 'https://www.worldmonitor.app/api',
      payload: { localeTag: 'en-US', localePrimary: 'en' },
    });
    const second = await ensureProUserRecord({
      userId: 'user_dedup_1',
      getConvexToken: async () => 'jwt_1',
      fetchFn,
      apiBase: 'https://www.worldmonitor.app/api',
      payload: { localeTag: 'en-US', localePrimary: 'en' },
    });

    assert.equal(first, true);
    assert.equal(second, false);
    assert.equal(calls, 1);
  });

  it('reads saved first-touch agent ref from cookie storage and clears it after sync', async () => {
    const store = new Map<string, string>();
    const refStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    captureAgentRefFromSearch('?ref=agent-claude', refStorage);
    assert.equal(loadAgentRef(refStorage), 'agent-claude');

    let sentBody = '';
    const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentBody = String(init?.body ?? '');
      return Response.json({ ok: true, action: 'inserted' });
    }) as unknown as typeof fetch;

    const ok = await ensureProUserRecord({
      userId: 'user_cookie_ref_1',
      getConvexToken: async () => 'jwt_cookie',
      fetchFn,
      apiBase: 'https://www.worldmonitor.app/api',
      refStorage,
    });

    assert.equal(ok, true);
    assert.equal(JSON.parse(sentBody).signupRef, 'agent-claude');
    assert.equal(loadAgentRef(refStorage), null);
  });
});

describe('scripts/backfill-clerk-users.mjs helpers', () => {
  it('defaults to dry-run and parses slice flags', () => {
    assert.equal(parseArgs([]).apply, false);
    assert.deepEqual(parseArgs(['--apply', '--offset', '500', '--limit', '1000', '--batch-size', '100']), {
      apply: true,
      offset: 500,
      limit: 1000,
      batchSize: 100,
    });
  });

  it('extracts primary email and Clerk timestamps', () => {
    const rec = extractClerkBackfillRecord({
      id: 'user_123',
      created_at: 1775800000000,
      updated_at: 1775900000000,
      last_sign_in_at: 1776000000000,
      primary_email_address_id: 'em_b',
      email_addresses: [
        { id: 'em_a', email_address: 'a@example.com', verification: { status: 'verified' } },
        { id: 'em_b', email_address: 'b@example.com', verification: { status: 'verified' } },
      ],
    });
    assert.deepEqual(rec, {
      userId: 'user_123',
      email: 'b@example.com',
      createdAt: 1775800000000,
      updatedAt: 1775900000000,
      lastSignInAt: 1776000000000,
    });
  });
});
