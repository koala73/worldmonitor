import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import asMetadataHandler from '../api/oauth-authorization-server.ts';
import { revokeHandler } from '../api/oauth/revoke.ts';
import {
  REFRESH_TTL_SECONDS,
  refreshFamilyPointerKey,
  refreshFamilyRevocationKey,
  refreshSuccessorKey,
  serializeRefreshSuccessor,
} from '../api/oauth/_refresh-recovery.ts';
import { sha256Hex } from '../api/_crypto.js';

function makePost(params, extraHeaders = {}) {
  const body = typeof params === 'string' ? params : new URLSearchParams(params).toString();
  return new Request('https://worldmonitor.app/oauth/revoke', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...extraHeaders,
    },
    body,
  });
}

function makeDeps(store, overrides = {}) {
  const pipelineCalls = [];
  const convexCalls = [];
  const cacheCalls = [];

  const deps = {
    rateLimit: async () => null,
    redisPipeline: async (commands) => {
      pipelineCalls.push(commands);
      return commands.map((cmd) => {
        const [op, key, val] = cmd;
        if (op === 'GET') {
          return { result: store.has(key) ? store.get(key) : null };
        }
        if (op === 'SET') {
          store.set(key, val);
          return { result: 'OK' };
        }
        if (op === 'DEL') {
          const existed = store.delete(key) ? 1 : 0;
          return { result: existed };
        }
        return { error: `unsupported op ${op}` };
      });
    },
    convexRevoke: async (userId, tokenId) => {
      convexCalls.push({ userId, tokenId });
      return true;
    },
    invalidateProCache: async (tokenId) => {
      cacheCalls.push(tokenId);
    },
    ...overrides,
  };

  return { deps, pipelineCalls, convexCalls, cacheCalls };
}

describe('POST /oauth/revoke (RFC 7009)', () => {
  it('answers OPTIONS preflight with 204 and CORS headers', async () => {
    const { deps } = makeDeps(new Map());
    const res = await revokeHandler(
      new Request('https://worldmonitor.app/oauth/revoke', { method: 'OPTIONS' }),
      deps,
    );
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
  });

  it('refuses non-POST methods with 405 and Allow: POST, OPTIONS', async () => {
    const { deps } = makeDeps(new Map());
    const res = await revokeHandler(
      new Request('https://worldmonitor.app/oauth/revoke', { method: 'GET' }),
      deps,
    );
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST, OPTIONS');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  it('returns 400 invalid_request when token parameter is missing or blank', async () => {
    const { deps, pipelineCalls } = makeDeps(new Map());
    const res = await revokeHandler(makePost({ token_type_hint: 'refresh_token' }), deps);
    assert.equal(res.status, 400);
    const json = await res.json();
    assert.equal(json.error, 'invalid_request');
    assert.equal(pipelineCalls.length, 0);
  });

  it('returns 400 invalid_request on oversized request body', async () => {
    const { deps, pipelineCalls } = makeDeps(new Map());
    const res = await revokeHandler(makePost(`token=${'a'.repeat(9000)}`), deps);
    assert.equal(res.status, 400);
    const json = await res.json();
    assert.equal(json.error, 'invalid_request');
    assert.equal(pipelineCalls.length, 0);
  });

  it('returns 200 without touching Redis for oversized unknown token values', async () => {
    const { deps, pipelineCalls } = makeDeps(new Map());
    const res = await revokeHandler(makePost({ token: 'x'.repeat(600) }), deps);
    assert.equal(res.status, 200);
    assert.equal(pipelineCalls.length, 0);
  });

  it('returns 200 empty body with no-store for unknown or already-revoked tokens (RFC 7009 §2.2)', async () => {
    const { deps } = makeDeps(new Map());
    const res = await revokeHandler(makePost({ token: '00000000-0000-4000-8000-000000000000' }), deps);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('pragma'), 'no-cache');
  });

  it('revokes an active legacy refresh token and marks its family revoked', async () => {
    const refreshToken = '11111111-1111-4111-8111-111111111111';
    const familyId = 'fam-legacy-1';
    const tokenHash = await sha256Hex(refreshToken);
    const store = new Map([
      [
        `oauth:refresh:${refreshToken}`,
        JSON.stringify({
          client_id: 'client-1',
          api_key_hash: 'a'.repeat(64),
          scope: 'mcp',
          family_id: familyId,
        }),
      ],
      [refreshSuccessorKey(tokenHash), JSON.stringify({ kind: 'refresh_successor' })],
    ]);
    const { deps, pipelineCalls, convexCalls } = makeDeps(store);

    const res = await revokeHandler(
      makePost({ token: refreshToken, token_type_hint: 'refresh_token', client_id: 'client-1' }),
      deps,
    );
    assert.equal(res.status, 200);
    assert.equal(store.has(`oauth:refresh:${refreshToken}`), false);
    assert.equal(store.has(refreshSuccessorKey(tokenHash)), false);
    assert.equal(store.get(refreshFamilyRevocationKey(familyId)), '1');
    const setRevCmd = pipelineCalls[1].find((c) => c[0] === 'SET' && c[1] === refreshFamilyRevocationKey(familyId));
    assert.deepEqual(setRevCmd, ['SET', refreshFamilyRevocationKey(familyId), '1', 'EX', REFRESH_TTL_SECONDS]);
    assert.equal(convexCalls.length, 0);
  });

  it('revokes an active Pro refresh token in Redis and best-effort in Convex + neg cache', async () => {
    const refreshToken = '22222222-2222-4222-8222-222222222222';
    const familyId = 'fam-pro-1';
    const store = new Map([
      [
        `oauth:refresh:${refreshToken}`,
        JSON.stringify({
          kind: 'pro',
          client_id: 'client-pro',
          userId: 'user_123',
          mcpTokenId: 'k57_tok_1',
          scope: 'mcp_pro',
          family_id: familyId,
        }),
      ],
    ]);
    const { deps, convexCalls, cacheCalls } = makeDeps(store);

    const res = await revokeHandler(makePost({ token: refreshToken }), deps);
    assert.equal(res.status, 200);
    assert.equal(store.has(`oauth:refresh:${refreshToken}`), false);
    assert.equal(store.get(refreshFamilyRevocationKey(familyId)), '1');
    assert.deepEqual(convexCalls, [{ userId: 'user_123', tokenId: 'k57_tok_1' }]);
    assert.deepEqual(cacheCalls, ['k57_tok_1']);
  });

  it('still returns 200 when Pro Convex cleanup throws after Redis revocation succeeds', async () => {
    const refreshToken = '33333333-3333-4333-8333-333333333333';
    const familyId = 'fam-pro-2';
    const store = new Map([
      [
        `oauth:refresh:${refreshToken}`,
        JSON.stringify({
          kind: 'pro',
          client_id: 'client-pro',
          userId: 'user_123',
          mcpTokenId: 'k57_tok_2',
          scope: 'mcp_pro',
          family_id: familyId,
        }),
      ],
    ]);
    const { deps } = makeDeps(store, {
      convexRevoke: async () => {
        throw new Error('convex timeout');
      },
    });

    const res = await revokeHandler(makePost({ token: refreshToken }), deps);
    assert.equal(res.status, 200);
    assert.equal(store.get(refreshFamilyRevocationKey(familyId)), '1');
  });

  it('does not revoke a refresh token when supplied client_id does not match', async () => {
    const refreshToken = '44444444-4444-4444-8444-444444444444';
    const familyId = 'fam-mismatch';
    const store = new Map([
      [
        `oauth:refresh:${refreshToken}`,
        JSON.stringify({
          client_id: 'owner-client',
          api_key_hash: 'b'.repeat(64),
          scope: 'mcp',
          family_id: familyId,
        }),
      ],
    ]);
    const { deps } = makeDeps(store);

    const res = await revokeHandler(
      makePost({ token: refreshToken, client_id: 'other-client' }),
      deps,
    );
    assert.equal(res.status, 200);
    assert.equal(store.has(`oauth:refresh:${refreshToken}`), true);
    assert.equal(store.has(refreshFamilyRevocationKey(familyId)), false);
  });

  it('revokes a recently rotated refresh token family and its grace successor', async () => {
    const oldRefresh = '55555555-5555-4555-8555-555555555555';
    const newRefresh = '66666666-6666-4666-8666-666666666666';
    const newAccess = '77777777-7777-4777-8777-777777777777';
    const familyId = 'fam-rotated';
    const oldHash = await sha256Hex(oldRefresh);
    const store = new Map([
      [refreshFamilyPointerKey(oldRefresh), JSON.stringify(familyId)],
      [
        refreshSuccessorKey(oldHash),
        serializeRefreshSuccessor({
          client_id: 'client-1',
          access_token: newAccess,
          refresh_token: newRefresh,
          scope: 'mcp',
          issued_at: Date.now(),
        }),
      ],
      [`oauth:refresh:${newRefresh}`, JSON.stringify({ client_id: 'client-1', family_id: familyId })],
      [`oauth:token:${newAccess}`, JSON.stringify('c'.repeat(64))],
    ]);
    const { deps } = makeDeps(store);

    const res = await revokeHandler(makePost({ token: oldRefresh, client_id: 'client-1' }), deps);
    assert.equal(res.status, 200);
    assert.equal(store.has(refreshSuccessorKey(oldHash)), false);
    assert.equal(store.has(`oauth:refresh:${newRefresh}`), false);
    assert.equal(store.has(`oauth:token:${newAccess}`), false);
    assert.equal(store.get(refreshFamilyRevocationKey(familyId)), '1');
  });

  it('revokes the family when a refresh token is mid-rotation (refresh_attempt marker)', async () => {
    const refreshToken = '56565656-5656-4565-8565-565656565656';
    const familyId = 'fam-mid-rotation';
    const store = new Map([
      [
        `oauth:refresh:${refreshToken}`,
        JSON.stringify({ kind: 'refresh_attempt', attempt_id: 'attempt-1' }),
      ],
      [refreshFamilyPointerKey(refreshToken), JSON.stringify(familyId)],
    ]);
    const { deps } = makeDeps(store);

    const res = await revokeHandler(makePost({ token: refreshToken }), deps);
    assert.equal(res.status, 200);
    assert.equal(store.has(`oauth:refresh:${refreshToken}`), false);
    assert.equal(store.get(refreshFamilyRevocationKey(familyId)), '1');
  });

  it('revokes the family when oauth:famptr uses the legacy object form', async () => {
    const refreshToken = '57575757-5757-4575-8575-575757575757';
    const familyId = 'fam-legacy-object-ptr';
    const store = new Map([
      [refreshFamilyPointerKey(refreshToken), JSON.stringify({ family_id: familyId })],
    ]);
    const { deps } = makeDeps(store);

    const res = await revokeHandler(makePost({ token: refreshToken }), deps);
    assert.equal(res.status, 200);
    assert.equal(store.get(refreshFamilyRevocationKey(familyId)), '1');
  });

  it('revokes an access token without revoking its refresh family', async () => {
    const accessToken = '88888888-8888-4888-8888-888888888888';
    const familyId = 'fam-access-only';
    const store = new Map([
      [`oauth:token:${accessToken}`, JSON.stringify('d'.repeat(64))],
      [`oauth:tokenfam:${accessToken}`, JSON.stringify(familyId)],
    ]);
    const { deps } = makeDeps(store);

    const res = await revokeHandler(
      makePost({ token: accessToken, token_type_hint: 'access_token' }),
      deps,
    );
    assert.equal(res.status, 200);
    assert.equal(store.has(`oauth:token:${accessToken}`), false);
    assert.equal(store.has(`oauth:tokenfam:${accessToken}`), false);
    assert.equal(store.has(refreshFamilyRevocationKey(familyId)), false);
  });

  it('falls back across token types when token_type_hint is wrong or unknown (RFC 7009 §2.1)', async () => {
    const refreshToken = '99999999-9999-4999-8999-999999999999';
    const familyId = 'fam-wrong-hint';
    const store = new Map([
      [
        `oauth:refresh:${refreshToken}`,
        JSON.stringify({ client_id: 'client-1', api_key_hash: 'e'.repeat(64), scope: 'mcp', family_id: familyId }),
      ],
    ]);
    const { deps } = makeDeps(store);

    const res = await revokeHandler(
      makePost({ token: refreshToken, token_type_hint: 'access_token' }),
      deps,
    );
    assert.equal(res.status, 200);
    assert.equal(store.has(`oauth:refresh:${refreshToken}`), false);
    assert.equal(store.get(refreshFamilyRevocationKey(familyId)), '1');

    const accessToken = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    store.set(`oauth:token:${accessToken}`, JSON.stringify('f'.repeat(64)));
    const resUnknownHint = await revokeHandler(
      makePost({ token: accessToken, token_type_hint: 'custom_unsupported_hint' }),
      deps,
    );
    assert.equal(resUnknownHint.status, 200);
    assert.equal(store.has(`oauth:token:${accessToken}`), false);
  });

  it('returns 503 with Retry-After when Redis is unavailable', async () => {
    const { deps } = makeDeps(new Map(), {
      redisPipeline: async () => null,
    });
    const res = await revokeHandler(makePost({ token: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }), deps);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '5');
    const json = await res.json();
    assert.equal(json.error, 'server_error');
  });

  it('passes through rate-limit 429 responses before touching Redis', async () => {
    const { deps, pipelineCalls } = makeDeps(new Map(), {
      rateLimit: async (_req, headers) => new Response(JSON.stringify({ error: 'rate_limit_exceeded' }), {
        status: 429,
        headers,
      }),
    });
    const res = await revokeHandler(makePost({ token: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }), deps);
    assert.equal(res.status, 429);
    assert.equal(pipelineCalls.length, 0);
  });

  it('advertises revocation_endpoint in /.well-known/oauth-authorization-server', async () => {
    const res = asMetadataHandler(
      new Request('https://worldmonitor.app/.well-known/oauth-authorization-server', {
        headers: { host: 'worldmonitor.app' },
      }),
    );
    assert.equal(res.status, 200);
    const meta = await res.json();
    assert.equal(meta.revocation_endpoint, 'https://worldmonitor.app/oauth/revoke');
    assert.deepEqual(meta.revocation_endpoint_auth_methods_supported, ['none']);
  });
});
