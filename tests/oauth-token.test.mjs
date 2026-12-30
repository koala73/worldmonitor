/**
 * Tests for U6 — OAuth `/oauth/token` endpoint + bearer resolver
 * discriminated union.
 *
 * Coverage focus:
 *   - `authorization_code` grant branches on `codeData.kind` and writes
 *     the correct Redis shape (Pro: object, legacy: bare string).
 *   - `refresh_token` grant branches on `refreshData.kind`, calls
 *     `validateProMcpToken` for Pro, preserves `family_id` + `mcpTokenId`
 *     across rotation, and rejects with `invalid_grant` on revoke.
 *   - `resolveBearerToContext` returns the correct discriminated union
 *     for legacy bare-string AND Pro object shapes; null on malformed /
 *     unknown / missing.
 *   - `resolveApiKeyFromBearer` (legacy wrapper) returns the env-key
 *     cleartext for env-key contexts and null for Pro contexts (so
 *     pre-U7 callers can't mis-handle a Pro bearer).
 *   - The legacy `client_credentials` grant remains a 16-char
 *     fingerprint write (regression guard).
 */

import { strict as assert } from 'node:assert';
import { afterEach, beforeEach, describe, it } from 'node:test';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  tokenHandler,
  __resetOAuthTokenRateLimitForTest,
  __setOAuthTokenRatelimitForTest,
} from '../api/oauth/token.ts';
import {
  REFRESH_ATTEMPT_MARKER_TTL_SECONDS,
  REFRESH_ATTEMPT_TTL_SECONDS,
  REFRESH_REPLAY_GRACE_SECONDS,
  rawRedisBeginRefreshAttempt,
  rawRedisFinalizeRefreshAttempt,
  rawRedisProtectFailedRefreshAttempt,
  rawRedisRestoreRefreshAttempt,
  persistRefreshFamilyPointer,
  restoreRefreshAttempt,
} from '../api/oauth/_refresh-recovery.ts';
import {
  resolveBearerToContext,
  resolveApiKeyFromBearer,
} from '../api/_oauth-token.js';
import { sha256Hex, keyFingerprint } from '../api/_crypto.js';

beforeEach(() => {
  // Existing tokenHandler cases inject Redis deps. They must not share a
  // process-level Upstash limiter: this file reuses `client_abc`, and a
  // credentialed agent/CI environment would 429 later cases after 10 POSTs.
  __setOAuthTokenRatelimitForTest({
    limit: async () => ({ success: true }),
  });
});

afterEach(() => {
  __resetOAuthTokenRateLimitForTest();
});

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const CLIENT_ID = 'client_abc';
const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
const USER_ID = 'user_pro_123';
const MCP_TOKEN_ID = 'k57_mcp_token_id';
const TOKEN_TTL_SECONDS = 3600;
// Idle window for a refresh token. Every rotation writes a fresh token with the
// full window, so a connector that refreshes at least once in 30 days never
// expires; one idle longer than that has to reconnect.
const REFRESH_TTL_SECONDS = 30 * 24 * 3600;

// PKCE: known verifier → known challenge (BASE64URL of SHA-256).
const CODE_VERIFIER = 'a'.repeat(64);
function makeChallenge(verifier) {
  const hash = crypto.createHash('sha256').update(verifier).digest();
  return hash
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
const CODE_CHALLENGE = makeChallenge(CODE_VERIFIER);

const CLIENT_RECORD = {
  client_name: 'Claude Desktop',
  redirect_uris: [REDIRECT_URI],
};

// Sample env-key + its hash (used for legacy code-record fixtures).
const ENV_KEY = 'wm_test_key_12345';
let ENV_KEY_HASH;
let ENV_KEY_FINGERPRINT;

// Async test setup — sha256 is async (uses WebCrypto via _crypto.js).
async function ensureFixtures() {
  if (!ENV_KEY_HASH) {
    ENV_KEY_HASH = await sha256Hex(ENV_KEY);
    ENV_KEY_FINGERPRINT = await keyFingerprint(ENV_KEY);
  }
}

// ---------------------------------------------------------------------------
// Deps factory — every test calls with overrides for the specific surface.
// ---------------------------------------------------------------------------

function makeRedis() {
  const store = new Map();
  const ops = [];
  // Remaining refresh-token lifetimes (ms) a test can seed; the claim reports them.
  const refreshTtlMs = new Map();
  const parseStored = (value) => {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return null; }
  };
  return {
    store,
    ops,
    refreshTtlMs,
    redisGetDel: async (key) => {
      ops.push({ kind: 'getdel', key });
      const v = store.get(key);
      store.delete(key);
      if (v === undefined) return null;
      // Mirror production rawRedisGetDel: pipeline writes JSON strings and
      // the handler receives their parsed value on the next redemption.
      if (typeof v === 'string') {
        try { return JSON.parse(v); } catch { return null; }
      }
      return v;
    },
    redisGet: async (key) => {
      ops.push({ kind: 'get', key });
      const v = store.get(key);
      if (v === undefined) return null;
      // Mirror production rawRedisGet: values are stored as JSON strings and
      // returned parsed. Pipeline-written values (e.g. the famptr) are JSON
      // strings; objects a test pre-seeds directly pass through unchanged.
      if (typeof v === 'string') {
        try { return JSON.parse(v); } catch { return null; }
      }
      return v;
    },
    redisBeginRefreshAttempt: async (refreshToken, attemptId) => {
      const refreshKey = `oauth:refresh:${refreshToken}`;
      const attemptKey = `oauth:famattempt:${refreshToken}`;
      const pointerKey = `oauth:famptr:${refreshToken}`;
      const attemptValue = JSON.stringify({ attempt_id: attemptId });
      const attemptMarker = JSON.stringify({ kind: 'refresh_attempt', attempt_id: attemptId });
      ops.push({ kind: 'begin-refresh-attempt', refreshToken, attemptValue });
      if (store.has(refreshKey)) {
        const refreshData = parseStored(store.get(refreshKey));
        if (refreshData?.kind === 'refresh_attempt') {
          return {
            kind: 'miss',
            recoveryPending: store.has(attemptKey),
            familyId: parseStored(store.get(pointerKey))?.family_id ?? parseStored(store.get(pointerKey)) ?? null,
            attemptMarkerPresent: true,
          };
        }
        store.set(attemptKey, attemptValue);
        store.set(refreshKey, attemptMarker);
        const ttlMs = refreshTtlMs.get(refreshToken);
        return {
          kind: 'consumed',
          refreshData,
          attemptValue,
          expiresAtMs: ttlMs === undefined ? null : Date.now() + ttlMs,
        };
      }
      return {
        kind: 'miss',
        recoveryPending: store.has(attemptKey),
        familyId: parseStored(store.get(pointerKey))?.family_id ?? parseStored(store.get(pointerKey)) ?? null,
        attemptMarkerPresent: false,
      };
    },
    redisRestoreRefreshAttempt: async (refreshToken, attemptValue, refreshData, familyId, expiresAtMs, orphanKeys = []) => {
      const attemptKey = `oauth:famattempt:${refreshToken}`;
      const refreshKey = `oauth:refresh:${refreshToken}`;
      ops.push({ kind: 'restore-refresh-attempt', refreshToken, attemptValue, expiresAtMs, orphanKeys });
      if (store.get(attemptKey) !== attemptValue) return false;
      const tokenHash = await sha256Hex(refreshToken);
      const succKey = `oauth:famsucc:${tokenHash}`;
      const committedKey = `oauth:famrot:${tokenHash}`;
      // Mirror production: if the storage pipeline already committed the
      // successor record or commit marker, finalize the attempt and leave the
      // committed successor intact so concurrent/subsequent retries converge on
      // one chain instead of forking. Otherwise clean up partial orphans and restore.
      if (store.has(succKey) || store.has(committedKey)) {
        const marker = parseStored(store.get(refreshKey));
        if (marker?.kind === 'refresh_attempt') store.delete(refreshKey);
        store.delete(attemptKey);
        return true;
      }
      for (const k of orphanKeys) store.delete(k);
      store.set(refreshKey, JSON.stringify(refreshData));
      if (familyId) store.set(`oauth:famptr:${refreshToken}`, JSON.stringify(familyId));
      store.delete(attemptKey);
      return true;
    },
    redisFinalizeRefreshAttempt: async (refreshToken, attemptValue) => {
      const attemptKey = `oauth:famattempt:${refreshToken}`;
      ops.push({ kind: 'finalize-refresh-attempt', refreshToken, attemptValue });
      if (store.get(attemptKey) !== attemptValue) return false;
      const marker = parseStored(store.get(`oauth:refresh:${refreshToken}`));
      if (marker?.kind === 'refresh_attempt') store.delete(`oauth:refresh:${refreshToken}`);
      store.delete(attemptKey);
      return true;
    },
    redisProtectFailedRefreshAttempt: async (refreshToken, attemptValue) => {
      const attemptKey = `oauth:famattempt:${refreshToken}`;
      ops.push({ kind: 'protect-failed-refresh-attempt', refreshToken, attemptValue });
      if (store.get(attemptKey) !== attemptValue) return false;
      const { attempt_id: attemptId } = JSON.parse(attemptValue);
      store.set(attemptKey, JSON.stringify({ attempt_id: attemptId, state: 'failed' }));
      store.set(
        `oauth:famptr:${refreshToken}`,
        JSON.stringify({ kind: 'refresh_recovery_failed', attempt_id: attemptId }),
      );
      const refreshKey = `oauth:refresh:${refreshToken}`;
      const currentRefresh = parseStored(store.get(refreshKey));
      if (!currentRefresh || currentRefresh.kind === 'refresh_attempt') {
        store.set(refreshKey, JSON.stringify({ kind: 'refresh_attempt', attempt_id: attemptId }));
      }
      return true;
    },
    redisPipeline: async (commands) => {
      const results = [];
      for (const cmd of commands) {
        ops.push({ kind: 'pipeline', cmd });
        const op = String(cmd[0]).toUpperCase();
        if (op === 'SET') {
          const [, key, value] = cmd;
          store.set(key, value); // raw JSON-string from the writer
          results.push({ result: 'OK' });
        } else if (op === 'EXPIRE') {
          results.push({ result: '1' });
        } else {
          results.push({ result: 'OK' });
        }
      }
      return results;
    },
  };
}

function findSetCommand(ops, key) {
  return ops
    .filter((op) => op.kind === 'pipeline')
    .map((op) => op.cmd)
    .find((cmd) => String(cmd[0]).toUpperCase() === 'SET' && cmd[1] === key);
}

function assertSetEx(ops, key, expectedValue, expectedTtl) {
  const cmd = findSetCommand(ops, key);
  assert.ok(cmd, `expected SET command for ${key}`);
  assert.deepEqual(cmd, ['SET', key, expectedValue, 'EX', expectedTtl]);
}

function assertFamilyPointerSetEx(ops, key, expectedFamilyId, expectedTtl) {
  const cmd = findSetCommand(ops, key);
  assert.ok(cmd, `expected SET command for ${key}`);
  assert.equal(cmd[0], 'SET');
  assert.equal(cmd[1], key);
  assert.equal(cmd[3], 'EX');
  assert.equal(cmd[4], expectedTtl);
  const pointer = JSON.parse(cmd[2]);
  assert.equal(pointer, expectedFamilyId, 'family pointers must remain legacy JSON strings');
}

let _uuidCounter = 0;
let _pointerCounter = 0;
function deterministicUuid() {
  _uuidCounter += 1;
  return `uuid_${String(_uuidCounter).padStart(4, '0')}`;
}

function deterministicPointerId() {
  _pointerCounter += 1;
  return `pointer_${String(_pointerCounter).padStart(4, '0')}`;
}

function makeDeps(overrides = {}) {
  const redis = overrides.redis ?? makeRedis();
  const restoreFailures = [];
  return {
    redis, // for assertions (not part of TokenHandlerDeps)
    restoreFailures,
    deps: {
      redisGetDel: redis.redisGetDel,
      redisGet: redis.redisGet,
      redisBeginRefreshAttempt: redis.redisBeginRefreshAttempt,
      redisRestoreRefreshAttempt: redis.redisRestoreRefreshAttempt,
      redisFinalizeRefreshAttempt: redis.redisFinalizeRefreshAttempt,
      redisProtectFailedRefreshAttempt: redis.redisProtectFailedRefreshAttempt,
      redisPipeline: redis.redisPipeline,
      // F3 (U7+U8 review pass): validateProMcpToken now returns the
      // ProMcpValidateUnion. Tests passing `null` are normalised here to
      // `{ok:'revoked'}` so the existing assertions remain meaningful;
      // tests passing the new shape pass through unchanged.
      validateProMcpToken: overrides.validateProMcpToken ?? (async () => ({ ok: 'valid', userId: USER_ID })),
      randomUuid: overrides.randomUuid ?? deterministicUuid,
      randomPointerId: overrides.randomPointerId ?? deterministicPointerId,
      captureRestoreFailure: overrides.captureRestoreFailure ?? ((context) => restoreFailures.push(context)),
    },
  };
}

function makeReq(grantType, params) {
  const body = new URLSearchParams({ grant_type: grantType, ...params }).toString();
  return new Request('https://example.com/oauth/token', {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
}

async function successorKeyFor(refreshToken) {
  return `oauth:famsucc:${await sha256Hex(refreshToken)}`;
}

async function committedKeyFor(refreshToken) {
  return `oauth:famrot:${await sha256Hex(refreshToken)}`;
}

/**
 * Simulate REFRESH_REPLAY_GRACE_SECONDS passing after a rotation (SM-092). A
 * rotated token presented again inside the window by the same client gets the
 * successor pair back; the reuse-detection cases below exercise the replay
 * that arrives after the window, which still revokes the family.
 */
async function closeReplayGrace(redis, refreshToken) {
  redis.store.delete(await successorKeyFor(refreshToken));
}

it('preserves dashboard key identity through code exchange and refresh', async () => {
  const { redis, deps } = makeDeps();
  const keyHash = await sha256Hex(`wm_${'a'.repeat(40)}`);
  redis.store.set('oauth:code:dashboard', {
    kind: 'user_key', api_key_hash: keyHash, client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI, code_challenge: CODE_CHALLENGE, scope: 'mcp',
  });
  redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);
  const response = await tokenHandler(makeReq('authorization_code', {
    code: 'dashboard', code_verifier: CODE_VERIFIER,
    client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
  }), deps);
  assert.equal(response.status, 200);
  const tokens = await response.json();
  assert.deepEqual(JSON.parse(redis.store.get(`oauth:token:${tokens.access_token}`)), {
    kind: 'user_key', api_key_hash: keyHash, scope: 'mcp',
  });
  const refresh = JSON.parse(redis.store.get(`oauth:refresh:${tokens.refresh_token}`));
  assert.equal(refresh.kind, 'user_key');
  const rotated = await tokenHandler(makeReq('refresh_token', {
    refresh_token: tokens.refresh_token, client_id: CLIENT_ID,
  }), deps);
  assert.equal(rotated.status, 200);
  const next = await rotated.json();
  assert.deepEqual(JSON.parse(redis.store.get(`oauth:token:${next.access_token}`)), {
    kind: 'user_key', api_key_hash: keyHash, scope: 'mcp',
  });
  assert.equal(JSON.parse(redis.store.get(`oauth:refresh:${next.refresh_token}`)).family_id, refresh.family_id);
});

describe('OAuth Redis refresh-attempt production contract', () => {
  it('preserves the Redis expiry of a subsecond token without adding response latency', async () => {
    const realFetch = globalThis.fetch;
    const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
    const savedToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = 'https://test.upstash.io';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    try {
      for (const expiry of [Date.now() + 400, 0, -1]) {
        globalThis.fetch = async () => new Response(JSON.stringify({
          result: [1, JSON.stringify({ family_id: 'fam-subsecond' }), expiry],
        }));
        const result = await rawRedisBeginRefreshAttempt('rt-subsecond', 'attempt-subsecond');
        assert.equal(result.expiresAtMs, expiry === -1 ? null : expiry);
      }
    } finally {
      globalThis.fetch = realFetch;
      if (savedUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = savedUrl;
      if (savedToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = savedToken;
    }
  });

  it('passes the original expiry to Redis even when recovery runs after it', async () => {
    for (const expiry of [Date.now() + 400, Date.now() - 1, 0]) {
      let receivedExpiry;
      const deps = {
        redisRestoreRefreshAttempt: async (_token, _attempt, _data, _family, deadline) => {
          receivedExpiry = deadline;
          return true;
        },
      };
      assert.equal(await restoreRefreshAttempt(
        deps, 'rt-expiry', '{}', {}, 'fam-expiry', 'client-validation', expiry,
      ), true);
      assert.equal(receivedExpiry, expiry);
    }
  });

  it('atomically consumes a refresh token and creates a short-lived attempt', async () => {
    const realFetch = globalThis.fetch;
    const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
    const savedToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = 'https://test.upstash.io';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ result: [1, JSON.stringify({ family_id: 'fam-contract' }), 1700000000400] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    try {
      const result = await rawRedisBeginRefreshAttempt('rt-contract', 'attempt-contract');
      const { expiresAtMs, ...rest } = result;
      assert.deepEqual(rest, {
        kind: 'consumed',
        refreshData: { family_id: 'fam-contract' },
        attemptValue: JSON.stringify({ attempt_id: 'attempt-contract' }),
      });
      assert.equal(expiresAtMs, 1700000000400);
      assert.equal(calls[0].url, 'https://test.upstash.io/');
      assert.equal(calls[0].init.method, 'POST');
      assert.equal(calls[0].init.headers.Authorization, 'Bearer test-token');
      assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
      assert.equal(calls[0].init.headers['User-Agent'], 'worldmonitor-edge/1.0');
      const command = JSON.parse(calls[0].init.body);
      assert.equal(command[0], 'EVAL');
      assert.equal(command[2], '3');
      assert.equal(command[3], 'oauth:refresh:rt-contract');
      assert.equal(command[4], 'oauth:famattempt:rt-contract');
      assert.equal(command[5], 'oauth:famptr:rt-contract');
      assert.equal(command[6], JSON.stringify({ attempt_id: 'attempt-contract' }));
      assert.deepEqual(JSON.parse(command[7]), { kind: 'refresh_attempt', attempt_id: 'attempt-contract' });
      assert.equal(command[8], REFRESH_ATTEMPT_TTL_SECONDS);
      assert.equal(command[9], REFRESH_ATTEMPT_MARKER_TTL_SECONDS, 'the marker outlives the claim by the grace window');
      assert.match(command[1], /local ttl = redis\.call\('PTTL', KEYS\[1\]\)/);
      assert.match(command[1], /'SET', KEYS\[2\], ARGV\[1\], 'EX', ARGV\[3\]/);
      assert.match(command[1], /'SET', KEYS\[1\], ARGV\[2\], 'EX', ARGV\[4\]/);
      assert.match(command[1], /return \{1, value, expiresAt\}/);
      // Both miss branches report whether the in-flight marker was present.
      assert.match(command[1], /return \{0, redis\.call\('EXISTS', KEYS\[2\]\), redis\.call\('GET', KEYS\[3\]\) or false, 1\}/);
      assert.match(command[1], /return \{0, redis\.call\('EXISTS', KEYS\[2\]\), redis\.call\('GET', KEYS\[3\]\) or false, 0\}/);

      for (const [reply, expected] of [
        [[0, 0, false, 1], { recoveryPending: false, familyId: null, attemptMarkerPresent: true }],
        [[0, 1, JSON.stringify('fam-miss'), 1], { recoveryPending: true, familyId: 'fam-miss', attemptMarkerPresent: true }],
        [[0, 0, JSON.stringify('fam-miss'), 0], { recoveryPending: false, familyId: 'fam-miss', attemptMarkerPresent: false }],
      ]) {
        globalThis.fetch = async () => new Response(JSON.stringify({ result: reply }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
        assert.deepEqual(await rawRedisBeginRefreshAttempt('rt-miss', 'attempt-miss'), { kind: 'miss', ...expected });
      }
    } finally {
      globalThis.fetch = realFetch;
      if (savedUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = savedUrl;
      if (savedToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = savedToken;
    }
  });

  it('uses fenced EVAL transitions for restore, finalize, and failed recovery protection', async () => {
    const realFetch = globalThis.fetch;
    const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
    const savedToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = 'https://test.upstash.io';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ result: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const attemptValue = JSON.stringify({ attempt_id: 'attempt-contract' });
    try {
      assert.equal(
        await rawRedisRestoreRefreshAttempt(
          'rt-contract',
          attemptValue,
          { family_id: 'fam-contract' },
          'fam-contract',
          1700000000400,
        ),
        true,
      );
      assert.equal(await rawRedisFinalizeRefreshAttempt('rt-contract', attemptValue), true);
      assert.equal(await rawRedisProtectFailedRefreshAttempt('rt-contract', attemptValue), true);

      const restore = JSON.parse(calls[0].init.body);
      assert.equal(restore[0], 'EVAL');
      assert.equal(restore[2], '5');
      assert.deepEqual(restore.slice(3, 8), [
        'oauth:refresh:rt-contract',
        'oauth:famptr:rt-contract',
        'oauth:famattempt:rt-contract',
        await successorKeyFor('rt-contract'),
        `oauth:famrot:${await sha256Hex('rt-contract')}`,
      ]);
      assert.equal(restore[10], JSON.stringify('fam-contract'));
      assert.equal(restore[12], 1700000000400);
      assert.equal(JSON.parse(restore[13]).kind, 'refresh_attempt');
      // After the fence, a committed rotation finalizes without restoring;
      // otherwise partial orphans are deleted before restoring the token.
      assert.match(
        restore[1],
        /^if redis\.call\('GET', KEYS\[3\]\) ~= ARGV\[1\] then return 0 end\nif redis\.call\('EXISTS', KEYS\[4\]\) == 1 or redis\.call\('EXISTS', KEYS\[5\]\) == 1 then/,
      );
      assert.match(restore[1], /for i = 6, #KEYS do redis\.call\('DEL', KEYS\[i\]\) end/);
      assert.match(restore[1], /local expiresAt = tonumber\(ARGV\[5\]\)/);
      assert.match(restore[1], /redis\.call\('PTTL', KEYS\[2\]\)/);
      assert.match(restore[1], /'PX', ttl\)/);
      assert.doesNotMatch(restore[1], /'EX', ARGV\[4\]\)/);

      const finalize = JSON.parse(calls[1].init.body);
      assert.deepEqual(finalize.slice(2, 5), [
        '2',
        'oauth:refresh:rt-contract',
        'oauth:famattempt:rt-contract',
      ]);
      assert.equal(finalize[5], attemptValue);
      assert.equal(JSON.parse(finalize[6]).kind, 'refresh_attempt');

      const protect = JSON.parse(calls[2].init.body);
      assert.equal(protect[2], '3');
      assert.equal(protect[3], 'oauth:refresh:rt-contract');
      assert.equal(protect[4], 'oauth:famattempt:rt-contract');
      assert.equal(protect[5], 'oauth:famptr:rt-contract');
      assert.equal(protect[6], attemptValue);
      assert.equal(JSON.parse(protect[7]).state, 'failed');
      assert.equal(JSON.parse(protect[8]).kind, 'refresh_attempt');
      assert.equal(JSON.parse(protect[9]).kind, 'refresh_recovery_failed');
      assert.equal(protect[10], REFRESH_TTL_SECONDS);
    } finally {
      globalThis.fetch = realFetch;
      if (savedUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = savedUrl;
      if (savedToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = savedToken;
    }
  });
});

describe('persistRefreshFamilyPointer keeps the presented token lifetime', () => {
  it('creates a missing pointer with the full TTL and never resets an existing TTL', async () => {
    const seen = [];
    const ok = await persistRefreshFamilyPointer({
      // Real Redis answers null to SET NX when the pointer already exists.
      redisPipeline: async (commands) => {
        seen.push(...commands);
        return [{ result: null }, { result: 'OK' }];
      },
    }, 'rt-aged', 'fam-aged');
    assert.equal(ok, true);
    assert.deepEqual(seen, [
      ['SET', 'oauth:famptr:rt-aged', JSON.stringify('fam-aged'), 'EX', REFRESH_TTL_SECONDS, 'NX'],
      ['SET', 'oauth:famptr:rt-aged', JSON.stringify('fam-aged'), 'XX', 'KEEPTTL'],
    ]);
  });

  it('fails closed when the overwrite does not land', async () => {
    assert.equal(await persistRefreshFamilyPointer({
      redisPipeline: async () => [{ result: 'OK' }, { result: null }],
    }, 'rt-x', 'fam-x'), false);
    assert.equal(await persistRefreshFamilyPointer({
      redisPipeline: async () => [{ result: null }, { error: 'ERR' }],
    }, 'rt-x', 'fam-x'), false);
    assert.equal(await persistRefreshFamilyPointer({ redisPipeline: async () => null }, 'rt-x', 'fam-x'), false);
  });
});

// ---------------------------------------------------------------------------
// authorization_code — Pro path
// ---------------------------------------------------------------------------

describe('U6 tokenHandler — authorization_code (Pro)', () => {
  it('exchanges Pro code → token; Redis records carry kind:"pro"; response scope is mcp_pro', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    redis.store.set(`oauth:code:abc`, {
      kind: 'pro',
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_challenge: CODE_CHALLENGE,
      scope: 'mcp_pro',
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    _uuidCounter = 0;
    const resp = await tokenHandler(
      makeReq('authorization_code', {
        code: 'abc',
        code_verifier: CODE_VERIFIER,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
      }),
      deps,
    );
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.access_token, 'uuid_0001');
    assert.equal(body.refresh_token, 'uuid_0002');
    assert.equal(body.scope, 'mcp_pro');
    assert.equal(body.token_type, 'Bearer');
    assert.equal(body.expires_in, 3600);

    // Access token record is the Pro object shape.
    const accessRaw = redis.store.get('oauth:token:uuid_0001');
    assert.deepEqual(JSON.parse(accessRaw), {
      kind: 'pro',
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
    });

    // Refresh record carries client_id, userId, mcpTokenId, scope, family_id.
    const refreshRaw = redis.store.get('oauth:refresh:uuid_0002');
    const refresh = JSON.parse(refreshRaw);
    assert.equal(refresh.kind, 'pro');
    assert.equal(refresh.client_id, CLIENT_ID);
    assert.equal(refresh.userId, USER_ID);
    assert.equal(refresh.mcpTokenId, MCP_TOKEN_ID);
    assert.equal(refresh.scope, 'mcp_pro');
    assert.equal(refresh.family_id, 'uuid_0003');
    assertSetEx(redis.ops, 'oauth:tokenfam:uuid_0001', JSON.stringify('uuid_0003'), TOKEN_TTL_SECONDS);
    assertFamilyPointerSetEx(redis.ops, 'oauth:famptr:uuid_0002', 'uuid_0003', REFRESH_TTL_SECONDS);

    // The auth code was consumed via GETDEL.
    assert.equal(redis.store.has('oauth:code:abc'), false);
  });

  it('rejects when code.client_id !== request client_id (binding violation)', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    redis.store.set('oauth:code:abc', {
      kind: 'pro',
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      client_id: 'someone_else',
      redirect_uri: REDIRECT_URI,
      code_challenge: CODE_CHALLENGE,
      scope: 'mcp_pro',
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const resp = await tokenHandler(
      makeReq('authorization_code', {
        code: 'abc',
        code_verifier: CODE_VERIFIER,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
      }),
      deps,
    );
    assert.equal(resp.status, 400);
    assert.equal((await resp.json()).error, 'invalid_grant');
  });

  it('rejects when code.redirect_uri !== request redirect_uri', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    redis.store.set('oauth:code:abc', {
      kind: 'pro',
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      client_id: CLIENT_ID,
      redirect_uri: 'https://attacker.example/callback',
      code_challenge: CODE_CHALLENGE,
      scope: 'mcp_pro',
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const resp = await tokenHandler(
      makeReq('authorization_code', {
        code: 'abc',
        code_verifier: CODE_VERIFIER,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
      }),
      deps,
    );
    assert.equal(resp.status, 400);
    assert.equal((await resp.json()).error, 'invalid_grant');
  });

  it('rejects when PKCE verifier does not match challenge', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    redis.store.set('oauth:code:abc', {
      kind: 'pro',
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_challenge: makeChallenge('different_verifier_'.padEnd(64, 'X')),
      scope: 'mcp_pro',
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const resp = await tokenHandler(
      makeReq('authorization_code', {
        code: 'abc',
        code_verifier: CODE_VERIFIER,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
      }),
      deps,
    );
    assert.equal(resp.status, 400);
    assert.equal((await resp.json()).error, 'invalid_grant');
  });
});

// ---------------------------------------------------------------------------
// authorization_code — legacy env-key path (regression guard)
// ---------------------------------------------------------------------------

describe('U6 tokenHandler — authorization_code (legacy)', () => {
  it('legacy code without `kind` writes bare-string hash; response scope defaults to mcp', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    redis.store.set('oauth:code:abc', {
      // NOTE: no `kind` field — this is the pre-U6 shape.
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_challenge: CODE_CHALLENGE,
      scope: 'mcp',
      api_key_hash: ENV_KEY_HASH,
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    _uuidCounter = 100;
    const resp = await tokenHandler(
      makeReq('authorization_code', {
        code: 'abc',
        code_verifier: CODE_VERIFIER,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
      }),
      deps,
    );
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.scope, 'mcp');

    // Access token record is a bare JSON-string of the SHA-256 hex.
    const accessRaw = redis.store.get('oauth:token:uuid_0101');
    const parsed = JSON.parse(accessRaw);
    assert.equal(typeof parsed, 'string');
    assert.equal(parsed.length, 64);
    assert.equal(parsed, ENV_KEY_HASH);

    // Refresh record carries the legacy {client_id, api_key_hash, scope, family_id} shape.
    const refresh = JSON.parse(redis.store.get('oauth:refresh:uuid_0102'));
    assert.equal(refresh.kind, undefined);
    assert.equal(refresh.client_id, CLIENT_ID);
    assert.equal(refresh.api_key_hash, ENV_KEY_HASH);
    assert.equal(refresh.scope, 'mcp');
    assert.equal(typeof refresh.family_id, 'string');
    assertSetEx(redis.ops, 'oauth:tokenfam:uuid_0101', JSON.stringify(refresh.family_id), TOKEN_TTL_SECONDS);
    assertFamilyPointerSetEx(redis.ops, 'oauth:famptr:uuid_0102', refresh.family_id, REFRESH_TTL_SECONDS);
  });
});

// ---------------------------------------------------------------------------
// refresh_token grant
// ---------------------------------------------------------------------------

describe('U6 tokenHandler — refresh_token (Pro)', () => {
  it('Pro refresh preserves kind, userId, mcpTokenId, scope, family_id', async () => {
    await ensureFixtures();
    let validationOptions;
    const { redis, deps } = makeDeps({
      validateProMcpToken: async (tokenId, options) => {
        assert.equal(tokenId, MCP_TOKEN_ID);
        validationOptions = options;
        return { ok: 'valid', userId: USER_ID };
      },
    });
    const FAMILY = 'family_original_xxx';
    redis.store.set('oauth:refresh:rt-1', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    _uuidCounter = 200;
    const resp = await tokenHandler(
      makeReq('refresh_token', {
        refresh_token: 'rt-1',
        client_id: CLIENT_ID,
      }),
      deps,
    );
    assert.equal(resp.status, 200);
    assert.deepEqual(validationOptions, { recordUsage: false });
    const body = await resp.json();
    assert.equal(body.scope, 'mcp_pro');
    assert.equal(body.refresh_token, 'uuid_0202');

    // New access record is Pro object-shape.
    const access = JSON.parse(redis.store.get('oauth:token:uuid_0201'));
    assert.deepEqual(access, { kind: 'pro', userId: USER_ID, mcpTokenId: MCP_TOKEN_ID, scope: 'mcp_pro' });

    // New refresh record preserves family_id (load-bearing for theft-revoke).
    const refresh = JSON.parse(redis.store.get('oauth:refresh:uuid_0202'));
    assert.equal(refresh.kind, 'pro');
    assert.equal(refresh.userId, USER_ID);
    assert.equal(refresh.mcpTokenId, MCP_TOKEN_ID);
    assert.equal(refresh.scope, 'mcp_pro');
    assert.equal(refresh.family_id, FAMILY); // PRESERVED across rotation
    assertFamilyPointerSetEx(redis.ops, 'oauth:famptr:rt-1', FAMILY, REFRESH_TTL_SECONDS);
    assertSetEx(redis.ops, 'oauth:tokenfam:uuid_0201', JSON.stringify(FAMILY), TOKEN_TTL_SECONDS);
    assertFamilyPointerSetEx(redis.ops, 'oauth:famptr:uuid_0202', FAMILY, REFRESH_TTL_SECONDS);

    // Old refresh token consumed.
    assert.equal(redis.store.has('oauth:refresh:rt-1'), false);
  });

  it('Pro refresh fails invalid_grant when validateProMcpToken returns revoked', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps({ validateProMcpToken: async () => ({ ok: 'revoked' }) });
    redis.store.set('oauth:refresh:rt-1', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: 'fam',
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const resp = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-1', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(resp.status, 400);
    const body = await resp.json();
    assert.equal(body.error, 'invalid_grant');
    // Error description does NOT leak revocation specifically (avoids
    // probing). Same copy as expired/used.
    assert.match(body.error_description, /invalid, expired, or already used/);
  });

  it('refresh client lookup failure returns Retry-After and preserves the refresh token', async () => {
    const { redis, deps } = makeDeps();
    const refresh = { kind: 'pro', client_id: CLIENT_ID, userId: USER_ID, mcpTokenId: MCP_TOKEN_ID, scope: 'mcp_pro', family_id: 'fam' };
    redis.store.set('oauth:refresh:rt-client-failure', refresh);
    const get = deps.redisGet;
    deps.redisGet = async key => {
      if (key === `oauth:client:${CLIENT_ID}`) throw new Error('Controlled client lookup failure');
      return get(key);
    };
    const response = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-client-failure', client_id: CLIENT_ID }), deps);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Retry-After'), '5');
    const restored = redis.store.get('oauth:refresh:rt-client-failure');
    assert.deepEqual(typeof restored === 'string' ? JSON.parse(restored) : restored, refresh);
  });

  it('F3: Pro refresh on Convex transient → 503 + Retry-After + refresh token preserved', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps({ validateProMcpToken: async () => ({ ok: 'transient' }) });
    redis.store.set('oauth:refresh:rt-1', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: 'fam',
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const resp = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-1', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(resp.status, 503, 'transient Convex failure → 503');
    assert.equal(resp.headers.get('Retry-After'), '5');
    const body = await resp.json();
    assert.equal(body.error, 'server_error');
    // F3: refresh token must be restored to Redis with the original payload.
    const restored = redis.store.get('oauth:refresh:rt-1');
    assert.ok(restored, 'refresh token MUST be restored on transient failure');
    // The restored value is a JSON string written via SET; parse before comparing.
    const restoredObj = typeof restored === 'string' ? JSON.parse(restored) : restored;
    assert.equal(restoredObj.kind, 'pro');
    assert.equal(restoredObj.userId, USER_ID);
    assert.equal(restoredObj.mcpTokenId, MCP_TOKEN_ID);
    assert.equal(restoredObj.family_id, 'fam');
    assertFamilyPointerSetEx(redis.ops, 'oauth:famptr:rt-1', 'fam', REFRESH_TTL_SECONDS);
  });

  it('Pro refresh rejects when client_id does not match', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    redis.store.set('oauth:refresh:rt-1', {
      kind: 'pro',
      client_id: 'other_client',
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: 'fam',
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const resp = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-1', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(resp.status, 400);
    assert.equal((await resp.json()).error, 'invalid_grant');
  });

  it('Pro refresh rejects when validate returns a different userId (defensive cross-user guard)', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps({
      validateProMcpToken: async () => ({ ok: 'valid', userId: 'somebody_else' }),
    });
    redis.store.set('oauth:refresh:rt-1', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: 'fam',
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const resp = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-1', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(resp.status, 400);
    assert.equal((await resp.json()).error, 'invalid_grant');
  });
});

describe('U6 tokenHandler — refresh_token (legacy)', () => {
  it('legacy refresh continues to work; access record is bare-string hash; family_id preserved', async () => {
    await ensureFixtures();
    let validateCalls = 0;
    const { redis, deps } = makeDeps({
      validateProMcpToken: async () => {
        validateCalls += 1;
        return { ok: 'revoked' };
      },
    });
    const FAMILY = 'fam_legacy_aaa';
    redis.store.set('oauth:refresh:rt-old', {
      // No `kind` — legacy shape.
      client_id: CLIENT_ID,
      api_key_hash: ENV_KEY_HASH,
      scope: 'mcp',
      family_id: FAMILY,
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    _uuidCounter = 300;
    const resp = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-old', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.scope, 'mcp');

    // Pro validator was NOT called for a legacy refresh.
    assert.equal(validateCalls, 0);

    // New access is bare-string hash.
    const access = JSON.parse(redis.store.get('oauth:token:uuid_0301'));
    assert.equal(typeof access, 'string');
    assert.equal(access, ENV_KEY_HASH);

    // family_id preserved.
    const refresh = JSON.parse(redis.store.get('oauth:refresh:uuid_0302'));
    assert.equal(refresh.kind, undefined);
    assert.equal(refresh.api_key_hash, ENV_KEY_HASH);
    assert.equal(refresh.family_id, FAMILY);
    assertFamilyPointerSetEx(redis.ops, 'oauth:famptr:rt-old', FAMILY, REFRESH_TTL_SECONDS);
    assertSetEx(redis.ops, 'oauth:tokenfam:uuid_0301', JSON.stringify(FAMILY), TOKEN_TTL_SECONDS);
    assertFamilyPointerSetEx(redis.ops, 'oauth:famptr:uuid_0302', FAMILY, REFRESH_TTL_SECONDS);
  });
});

// ---------------------------------------------------------------------------
// refresh_token grant — reuse detection / family revocation (GHSA-f6gj)
// ---------------------------------------------------------------------------

describe('U6 tokenHandler — refresh-token reuse revokes the family (GHSA-f6gj)', () => {
  it('reuse of a rotated refresh token revokes the family, killing the attacker\'s rotated token', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam_reuse_xyz';
    // A valid refresh token + its persistent family pointer (as the writers now emit).
    redis.store.set('oauth:refresh:rt-1', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set('oauth:famptr:rt-1', JSON.stringify(FAMILY));
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    _uuidCounter = 700;
    // (1) First redemption rotates rt-1 → a new token (attacker holds it).
    const r1 = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-1', client_id: CLIENT_ID }), deps);
    assert.equal(r1.status, 200);
    const rotated = (await r1.json()).refresh_token;
    assert.equal(redis.store.has('oauth:refresh:rt-1'), false, 'rt-1 consumed by GETDEL');
    assert.ok(redis.store.has('oauth:famptr:rt-1'), 'family pointer survives rotation (enables reuse detection)');
    assert.equal(
      JSON.parse(redis.store.get('oauth:famptr:rt-1')),
      FAMILY,
      'the merge-base handler must parse the pointer as a legacy family-id string after rollback',
    );
    assert.ok(redis.store.has(`oauth:famptr:${rotated}`), 'rotated token also gets a family pointer');
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false, 'family not revoked yet');

    // (2) Victim replays the now-stale rt-1 after the grace window → miss →
    // REUSE → revoke family. (Inside the window the same client would get the
    // successor pair back instead; see the SM-092 cases.)
    await closeReplayGrace(redis, 'rt-1');
    const r2 = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-1', client_id: CLIENT_ID }), deps);
    assert.equal(r2.status, 400);
    assert.equal((await r2.json()).error, 'invalid_grant');
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`), 'reuse of a rotated token must revoke the whole family');

    // (3) Attacker's rotated token is now rejected — family is revoked.
    const r3 = await tokenHandler(makeReq('refresh_token', { refresh_token: rotated, client_id: CLIENT_ID }), deps);
    assert.equal(r3.status, 400, 'a revoked family must not rotate — the attacker is contained');
    assert.equal((await r3.json()).error, 'invalid_grant');
  });

  it('pre-patch Pro refresh token with no pointer still backfills pointer and revokes on replay', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam_prepatch_pro';
    redis.store.set('oauth:refresh:rt-old', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    _uuidCounter = 800;
    const r1 = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-old', client_id: CLIENT_ID }), deps);
    assert.equal(r1.status, 200);
    const rotated = (await r1.json()).refresh_token;
    assertFamilyPointerSetEx(redis.ops, 'oauth:famptr:rt-old', FAMILY, REFRESH_TTL_SECONDS);

    await closeReplayGrace(redis, 'rt-old');
    const r2 = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-old', client_id: CLIENT_ID }), deps);
    assert.equal(r2.status, 400);
    assert.equal((await r2.json()).error, 'invalid_grant');
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`));

    const r3 = await tokenHandler(makeReq('refresh_token', { refresh_token: rotated, client_id: CLIENT_ID }), deps);
    assert.equal(r3.status, 400);
    assert.equal((await r3.json()).error, 'invalid_grant');
  });

  it('legacy refresh-token reuse revokes the family too', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam_legacy_reuse';
    redis.store.set('oauth:refresh:rt-legacy', {
      client_id: CLIENT_ID,
      api_key_hash: ENV_KEY_HASH,
      scope: 'mcp',
      family_id: FAMILY,
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    _uuidCounter = 900;
    const r1 = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-legacy', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(r1.status, 200);
    const rotated = (await r1.json()).refresh_token;
    assertFamilyPointerSetEx(redis.ops, 'oauth:famptr:rt-legacy', FAMILY, REFRESH_TTL_SECONDS);

    await closeReplayGrace(redis, 'rt-legacy');
    const r2 = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-legacy', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(r2.status, 400);
    assert.equal((await r2.json()).error, 'invalid_grant');
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`));

    const r3 = await tokenHandler(makeReq('refresh_token', { refresh_token: rotated, client_id: CLIENT_ID }), deps);
    assert.equal(r3.status, 400);
    assert.equal((await r3.json()).error, 'invalid_grant');
  });

  it('reuse detection returns retryable 503 when family revocation cannot be recorded', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    const originalPipeline = redis.redisPipeline;
    redis.redisPipeline = async (commands) => {
      if (commands.some((cmd) => String(cmd[1]).startsWith('oauth:famrev:'))) return null;
      return originalPipeline(commands);
    };
    const { deps } = makeDeps({ redis });
    redis.store.set('oauth:famptr:rt-used', JSON.stringify('fam_write_fail'));

    const resp = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-used', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('Retry-After'), '5');
    assert.equal((await resp.json()).error, 'server_error');
  });

  it('reads object pointers from the prior deployment but only writes rollback-safe strings', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam_prior_object_pointer';
    redis.store.set(
      'oauth:famptr:rt-prior-object',
      JSON.stringify({ family_id: FAMILY, pointer_id: 'prior-attempt' }),
    );

    const resp = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-prior-object', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(resp.status, 400);
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`));
  });

  it('client lookup failure returns retry guidance and restores the refresh token', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    redis.store.set('oauth:refresh:rt-client-read', {
      kind: 'pro', client_id: CLIENT_ID, userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID, scope: 'mcp_pro', family_id: 'fam_client_read',
    });
    const originalRedisGet = deps.redisGet;
    deps.redisGet = async (key) => {
      if (key === `oauth:client:${CLIENT_ID}`) throw new Error('redis unavailable');
      return originalRedisGet(key);
    };
    const resp = await tokenHandler(makeReq('refresh_token', {
      refresh_token: 'rt-client-read', client_id: CLIENT_ID,
    }), deps);
    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('Retry-After'), '5');
    assert.equal((await resp.json()).error, 'server_error');
    assert.equal((await originalRedisGet('oauth:refresh:rt-client-read')).kind, 'pro');
    assert.equal([...redis.store.keys()].some(key => key.startsWith('oauth:token:')), false);
  });

  it('revocation-state read failure restores the consumed token and does not rotate', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam_read_fail';
    redis.store.set('oauth:refresh:rt-live', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);
    const originalRedisGet = deps.redisGet;
    deps.redisGet = async (key) => {
      if (key === `oauth:famrev:${FAMILY}`) throw new Error('redis down');
      return originalRedisGet(key);
    };

    _uuidCounter = 950;
    const resp = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-live', client_id: CLIENT_ID }), deps);
    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('Retry-After'), '5');
    assert.equal((await resp.json()).error, 'server_error');
    const restored = redis.store.get('oauth:refresh:rt-live');
    assert.ok(restored, 'refresh token is restored when revocation state is unknown');
    assert.equal(redis.store.has('oauth:token:uuid_0951'), false, 'must not mint a new access token');
    assertFamilyPointerSetEx(redis.ops, 'oauth:famptr:rt-live', FAMILY, REFRESH_TTL_SECONDS);
  });

  it('revocation-state read failure protects the attempt when the consumed token cannot be restored', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    redis.redisRestoreRefreshAttempt = async () => false;
    const { deps, restoreFailures } = makeDeps({ redis });
    const FAMILY = 'fam_read_restore_fail';
    redis.store.set('oauth:refresh:rt-read-fail', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set('oauth:famptr:rt-read-fail', JSON.stringify(FAMILY));
    const originalRedisGet = deps.redisGet;
    deps.redisGet = async (key) => {
      if (key === `oauth:famrev:${FAMILY}`) throw new Error('redis down');
      return originalRedisGet(key);
    };

    const resp = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-read-fail', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('Retry-After'), '5');
    assert.equal(JSON.parse(redis.store.get('oauth:famptr:rt-read-fail')).kind, 'refresh_recovery_failed');
    assert.equal(JSON.parse(redis.store.get('oauth:famattempt:rt-read-fail')).state, 'failed');
    assert.deepEqual(restoreFailures, [
      { stage: 'read-family-revocation' },
    ]);
  });

  it('family-pointer preclaim failure leaves the token and pointer untouched', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    const { deps, restoreFailures } = makeDeps({ redis });
    const FAMILY = 'fam_backfill_restore_fail';
    redis.store.set('oauth:refresh:rt-backfill-fail', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set('oauth:famptr:rt-backfill-fail', JSON.stringify(FAMILY));
    deps.redisPipeline = async (commands) => {
      for (const cmd of commands) redis.ops.push({ kind: 'pipeline', cmd });
      return null;
    };

    const resp = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-backfill-fail', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('Retry-After'), '5');
    assert.equal(redis.store.has('oauth:refresh:rt-backfill-fail'), true);
    assert.equal(redis.store.has('oauth:famptr:rt-backfill-fail'), true);
    assert.deepEqual(restoreFailures, []);
  });

  it('transient Pro validation restores the refresh token and its family pointer together', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps({ validateProMcpToken: async () => ({ ok: 'transient' }) });
    const FAMILY = 'fam_transient_restore';
    redis.store.set('oauth:refresh:rt-transient', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const resp = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-transient', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('Retry-After'), '5');
    assert.ok(redis.store.has('oauth:refresh:rt-transient'));
    assertFamilyPointerSetEx(redis.ops, 'oauth:famptr:rt-transient', FAMILY, REFRESH_TTL_SECONDS);
  });

  it('a transient failure restores the token with its remaining lifetime, not a fresh one', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps({ validateProMcpToken: async () => ({ ok: 'transient' }) });
    redis.store.set('oauth:refresh:rt-aged', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: 'fam_aged',
    });
    redis.refreshTtlMs.set('rt-aged', 90_000);
    const before = Date.now();
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const resp = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-aged', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(resp.status, 503);
    const restore = redis.ops.find((op) => op.kind === 'restore-refresh-attempt');
    assert.ok(restore, 'the token must be restored');
    assert.ok(restore.expiresAtMs >= before + 90_000 && restore.expiresAtMs <= Date.now() + 90_000);
  });

  it('a failed transient restore protects the attempt so retry cannot revoke sibling sessions', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    redis.redisRestoreRefreshAttempt = async () => false;
    const { deps, restoreFailures } = makeDeps({
      redis,
      validateProMcpToken: async (mcpTokenId) => (
        mcpTokenId === 'mcp-blip'
          ? { ok: 'transient' }
          : { ok: 'valid', userId: USER_ID }
      ),
    });
    const FAMILY = 'fam_restore_blip';
    redis.store.set('oauth:refresh:rt-blip', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: 'mcp-blip',
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set('oauth:famptr:rt-blip', JSON.stringify(FAMILY));
    redis.store.set('oauth:refresh:rt-sibling', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: 'mcp-sibling',
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set('oauth:famptr:rt-sibling', JSON.stringify(FAMILY));
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const first = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-blip', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(first.status, 503);
    assert.deepEqual(JSON.parse(redis.store.get('oauth:refresh:rt-blip')), {
      kind: 'refresh_attempt',
      attempt_id: JSON.parse(redis.store.get('oauth:famattempt:rt-blip')).attempt_id,
    });
    assert.equal(JSON.parse(redis.store.get('oauth:famptr:rt-blip')).kind, 'refresh_recovery_failed');
    assert.equal(JSON.parse(redis.store.get('oauth:famattempt:rt-blip')).state, 'failed');
    assert.deepEqual(restoreFailures, [
      { stage: 'convex-transient' },
    ]);

    // A rollback handler consumes the marker on its first retry. The failed
    // recovery tombstone contains no family id, so later rollback retries also
    // cannot revoke sibling sessions.
    assert.equal((await redis.redisGetDel('oauth:refresh:rt-blip')).kind, 'refresh_attempt');
    assert.equal(JSON.parse(redis.store.get('oauth:famptr:rt-blip')).family_id, undefined);

    const retry = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-blip', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(retry.status, 503);
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false, 'retry must not revoke the family');

    const sibling = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-sibling', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(sibling.status, 200, 'a sibling session in the family must still validate');
  });

  it('a partial restore that writes the token keeps replay evidence and remains retryable', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    const originalRestore = redis.redisRestoreRefreshAttempt;
    redis.redisRestoreRefreshAttempt = async (refreshToken, _attemptValue, refreshData) => {
      redis.store.set(`oauth:refresh:${refreshToken}`, JSON.stringify(refreshData));
      return false;
    };
    let validationCalls = 0;
    const { deps, restoreFailures } = makeDeps({
      redis,
      validateProMcpToken: async () => {
        validationCalls += 1;
        return validationCalls === 1
          ? { ok: 'transient' }
          : { ok: 'valid', userId: USER_ID };
      },
    });
    const FAMILY = 'fam_partial_restore';
    redis.store.set('oauth:refresh:rt-partial', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set('oauth:famptr:rt-partial', JSON.stringify(FAMILY));
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const first = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-partial', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(first.status, 503);
    assert.ok(redis.store.has('oauth:refresh:rt-partial'), 'partial pipeline restored the token record');
    assert.equal(
      redis.store.has('oauth:famptr:rt-partial'),
      true,
      'cleanup preserves replay evidence while the restored token exists',
    );
    assert.deepEqual(restoreFailures, [
      { stage: 'convex-transient' },
    ]);

    const retry = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-partial', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(retry.status, 200, 'the restored token remains usable after cleanup');
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false);
    redis.redisRestoreRefreshAttempt = originalRestore;
  });

  it('a lost restore response preserves replay evidence when Redis committed both records', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    const originalRestore = redis.redisRestoreRefreshAttempt;
    redis.redisRestoreRefreshAttempt = async (...args) => {
      await originalRestore(...args);
      throw new Error('response lost after Redis committed the restore');
    };
    let validationCalls = 0;
    const { deps, restoreFailures } = makeDeps({
      redis,
      validateProMcpToken: async () => {
        validationCalls += 1;
        return validationCalls === 1
          ? { ok: 'transient' }
          : { ok: 'valid', userId: USER_ID };
      },
    });
    const FAMILY = 'fam_lost_restore_response';
    redis.store.set('oauth:refresh:rt-lost-response', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set('oauth:famptr:rt-lost-response', JSON.stringify(FAMILY));
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const first = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-lost-response', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(first.status, 503);
    assert.ok(redis.store.has('oauth:refresh:rt-lost-response'), 'Redis committed the restored token');
    assert.ok(
      redis.store.has('oauth:famptr:rt-lost-response'),
      'cleanup must preserve the pointer while the restored token exists',
    );
    assert.deepEqual(restoreFailures, [
      { stage: 'convex-transient' },
    ]);

    const retry = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-lost-response', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(retry.status, 200);
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false);
  });

  it('an in-flight concurrent retry does not revoke, but replay after the grace window still does', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    let signalValidationStarted;
    const validationStarted = new Promise((resolve) => { signalValidationStarted = resolve; });
    let releaseValidation;
    const validationReleased = new Promise((resolve) => { releaseValidation = resolve; });
    const { deps } = makeDeps({
      redis,
      validateProMcpToken: async () => {
        signalValidationStarted();
        await validationReleased;
        return { ok: 'valid', userId: USER_ID };
      },
    });
    const FAMILY = 'fam_concurrent_restore';
    redis.store.set('oauth:refresh:rt-concurrent', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set('oauth:famptr:rt-concurrent', JSON.stringify(FAMILY));
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const firstRedemption = tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-concurrent', client_id: CLIENT_ID }),
      deps,
    );
    await validationStarted;

    const concurrentRetry = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-concurrent', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(concurrentRetry.status, 503);
    assert.equal(
      redis.store.has(`oauth:famrev:${FAMILY}`),
      false,
      'an active recovery attempt must suppress family revocation',
    );

    // A merge-base handler ignores famattempt, but its GETDEL sees this marker
    // as a consumed record rather than a miss. It therefore returns an opaque
    // grant error instead of revoking the family during a mixed deployment.
    const rollbackRead = await redis.redisGetDel('oauth:refresh:rt-concurrent');
    assert.equal(rollbackRead.kind, 'refresh_attempt');
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false);

    releaseValidation();
    const first = await firstRedemption;
    assert.equal(first.status, 200);
    assert.equal(redis.store.has('oauth:famattempt:rt-concurrent'), false);

    // The concurrent loser obeying Retry-After inside the grace window is the
    // same client converging on the winner's pair, not reuse (SM-092).
    const graceRetry = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-concurrent', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(graceRetry.status, 200);
    assert.deepEqual(await graceRetry.json(), await first.json());
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false);

    await closeReplayGrace(redis, 'rt-concurrent');
    const replay = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-concurrent', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(replay.status, 400);
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`), 'replay must still revoke the token family');
  });

  it('a failed finalization cannot report success, and replay detection resumes once the grace window closes', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    redis.redisFinalizeRefreshAttempt = async () => false;
    const { deps } = makeDeps({ redis });
    const FAMILY = 'fam_finalize_failure';
    redis.store.set('oauth:refresh:rt-finalize-fail', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set('oauth:famptr:rt-finalize-fail', JSON.stringify(FAMILY));
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const rotation = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-finalize-fail', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(rotation.status, 503, 'the handler must not report a successful rotation without finalization');
    assert.ok(redis.store.has('oauth:famattempt:rt-finalize-fail'));
    assert.equal(redis.store.get('oauth:famptr:rt-finalize-fail'), JSON.stringify(FAMILY));

    // The rotated pair was stored before finalization failed, so the retry the
    // 503 invited receives it (SM-092) rather than another 503 or a revoke.
    const immediateRetry = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-finalize-fail', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(immediateRetry.status, 200);
    const pair = await immediateRetry.json();
    assert.ok(redis.store.has(`oauth:refresh:${pair.refresh_token}`));
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false);

    // Production gives ordinary in-flight attempts and the successor record a
    // 60-second TTL, while the token-free commit marker (`oauth:famrot:`)
    // outlives the attempt marker (120s). Once the 60s grace window closes,
    // replay is immediately detected and revokes the family — no 60s blind spot.
    redis.store.delete('oauth:famattempt:rt-finalize-fail');
    await closeReplayGrace(redis, 'rt-finalize-fail');
    const afterGraceExpiry = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-finalize-fail', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(afterGraceExpiry.status, 400);
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`), 'committed rotation past grace revokes family even if finalize failed');
  });

  it('a lost finalization response resumes replay detection once the grace window closes', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    const originalFinalize = redis.redisFinalizeRefreshAttempt;
    redis.redisFinalizeRefreshAttempt = async (...args) => {
      await originalFinalize(...args);
      throw new Error('response lost after Redis committed finalization');
    };
    const { deps } = makeDeps({ redis });
    const FAMILY = 'fam_finalize_response_lost';
    redis.store.set('oauth:refresh:rt-finalize-lost', {
      kind: 'pro',
      client_id: CLIENT_ID,
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro',
      family_id: FAMILY,
    });
    redis.store.set('oauth:famptr:rt-finalize-lost', JSON.stringify(FAMILY));
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const rotation = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-finalize-lost', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(rotation.status, 503);
    assert.equal(redis.store.has('oauth:famattempt:rt-finalize-lost'), false);
    assert.equal(redis.store.has('oauth:refresh:rt-finalize-lost'), false);
    assert.equal(redis.store.get('oauth:famptr:rt-finalize-lost'), JSON.stringify(FAMILY));

    // Redis finalized, the client only saw a 503: the retry it was told to make
    // is indistinguishable from a clean rotation's retry and gets the pair.
    const graceRetry = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-finalize-lost', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(graceRetry.status, 200);
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false);

    await closeReplayGrace(redis, 'rt-finalize-lost');
    const replay = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-finalize-lost', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(replay.status, 400);
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`));
  });

  it('a genuine expired/unknown refresh token (no family pointer) does NOT revoke anything', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    // No oauth:refresh:* and no oauth:famptr:* for this token → plain miss.
    const resp = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'never-issued', client_id: CLIENT_ID }),
      deps,
    );
    assert.equal(resp.status, 400);
    assert.equal((await resp.json()).error, 'invalid_grant');
    // No famrev marker created — a garbage token must not let an attacker
    // revoke an unrelated family by guessing token strings.
    const famrevKeys = [...redis.store.keys()].filter((k) => k.startsWith('oauth:famrev:'));
    assert.deepEqual(famrevKeys, [], 'a miss with no family pointer must not create a revocation marker');
  });
});

// ---------------------------------------------------------------------------
// refresh_token grant — same-client retry grace window (SM-092)
// ---------------------------------------------------------------------------

/**
 * Rotation answers ambiguous failures with 503 + Retry-After: 5, which invites
 * the client to present the same refresh token again. Before this window, any
 * miss on a token with live family evidence was proven replay, so a benign
 * retry of a rotation whose response was lost (or a duplicate concurrent
 * refresh, which MCP hosts issue) revoked the family and signed the connector
 * out. These cases pin the window: within it, the same client gets the
 * already-issued successor pair back; outside it, from another client, or once
 * the successor has itself been used, reuse still revokes the family.
 */
function seedProRefresh(redis, token, familyId) {
  redis.store.set(`oauth:refresh:${token}`, {
    kind: 'pro', client_id: CLIENT_ID, userId: USER_ID, mcpTokenId: MCP_TOKEN_ID,
    scope: 'mcp_pro', family_id: familyId,
  });
  redis.store.set(`oauth:famptr:${token}`, JSON.stringify(familyId));
  redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);
}

describe('SM-092 tokenHandler — same-client retries inside the replay grace window', () => {
  it('a lost consume response leaves an orphaned attempt that a later retry must not treat as replay', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    const originalBegin = redis.redisBeginRefreshAttempt;
    let lose = true;
    redis.redisBeginRefreshAttempt = async (...args) => {
      const result = await originalBegin(...args); // Redis committed the consume...
      if (lose) { lose = false; throw new Error('AbortSignal.timeout: response lost'); } // ...the edge never saw it
      return result;
    };
    const { deps } = makeDeps({ redis });
    const FAMILY = 'fam_begin_lost';
    seedProRefresh(redis, 'rt-begin-lost', FAMILY);

    const first = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-begin-lost', client_id: CLIENT_ID }), deps);
    assert.equal(first.status, 503);
    assert.equal(first.headers.get('Retry-After'), '5');

    // The in-flight claim expires after REFRESH_ATTEMPT_TTL_SECONDS without a
    // finalize or restore: nobody rotated this token, so nobody holds a
    // successor. The retry cannot recover the token, but it is not reuse.
    redis.store.delete('oauth:famattempt:rt-begin-lost');
    const retry = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-begin-lost', client_id: CLIENT_ID }), deps);
    assert.equal(retry.status, 400);
    assert.equal((await retry.json()).error, 'invalid_grant');
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false, 'an orphaned attempt must not revoke the family');
  });

  it('a lost finalize response returns the already-issued successor pair to an immediate retry', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    const originalFinalize = redis.redisFinalizeRefreshAttempt;
    redis.redisFinalizeRefreshAttempt = async (...args) => {
      await originalFinalize(...args);
      throw new Error('response lost after Redis committed finalization');
    };
    const { deps } = makeDeps({ redis });
    const FAMILY = 'fam_finalize_lost_grace';
    seedProRefresh(redis, 'rt-fin-lost', FAMILY);

    const first = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-fin-lost', client_id: CLIENT_ID }), deps);
    assert.equal(first.status, 503);
    assert.equal(first.headers.get('Retry-After'), '5');

    const retry = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-fin-lost', client_id: CLIENT_ID }), deps);
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false, 'a retry after a lost finalize must not revoke the family');
    assert.equal(retry.status, 200, 'the rotation committed, so the retry must receive its result');
    const pair = await retry.json();
    assert.ok(redis.store.has(`oauth:refresh:${pair.refresh_token}`), 'the returned refresh token is the live successor');
    assert.ok(redis.store.has(`oauth:token:${pair.access_token}`), 'the returned access token is the live successor');
  });

  it('the loser of a duplicate concurrent refresh gets the winner\'s pair when it obeys Retry-After', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    let signalStarted;
    const started = new Promise((resolve) => { signalStarted = resolve; });
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    const { deps } = makeDeps({
      redis,
      validateProMcpToken: async () => { signalStarted(); await released; return { ok: 'valid', userId: USER_ID }; },
    });
    const FAMILY = 'fam_dup';
    seedProRefresh(redis, 'rt-dup', FAMILY);

    const winnerPending = tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-dup', client_id: CLIENT_ID }), deps);
    await started;
    const loser = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-dup', client_id: CLIENT_ID }), deps);
    assert.equal(loser.status, 503);
    assert.equal(loser.headers.get('Retry-After'), '5');
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false, 'overlap alone does not revoke');
    release();
    const winner = await winnerPending;
    assert.equal(winner.status, 200);
    const winnerPair = await winner.json();

    // The loser obeys Retry-After with the token it still holds.
    const loserRetry = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-dup', client_id: CLIENT_ID }), deps);
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false, 'the loser\'s retry must not revoke the winner\'s tokens');
    assert.equal(loserRetry.status, 200);
    assert.deepEqual(await loserRetry.json(), winnerPair, 'both callers of one host end up holding the same live pair');
  });

  it('a rotation writes the successor record keyed by the old token hash, bound to the client, for the grace TTL only', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    seedProRefresh(redis, 'rt-succ-shape', 'fam_succ_shape');
    const before = Date.now();
    const rotated = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-succ-shape', client_id: CLIENT_ID }), deps);
    assert.equal(rotated.status, 200);
    const pair = await rotated.json();

    const key = await successorKeyFor('rt-succ-shape');
    const cmd = findSetCommand(redis.ops, key);
    assert.ok(cmd, 'the successor record is written in the rotation pipeline');
    assert.deepEqual(cmd.slice(3), ['EX', REFRESH_REPLAY_GRACE_SECONDS]);
    assert.ok(REFRESH_REPLAY_GRACE_SECONDS <= 60, 'the window is bounded');
    assert.equal(REFRESH_ATTEMPT_MARKER_TTL_SECONDS, REFRESH_ATTEMPT_TTL_SECONDS + REFRESH_REPLAY_GRACE_SECONDS);
    const record = JSON.parse(cmd[2]);
    assert.equal(record.kind, 'refresh_successor');
    assert.equal(record.client_id, CLIENT_ID);
    assert.equal(record.access_token, pair.access_token);
    assert.equal(record.refresh_token, pair.refresh_token);
    assert.equal(record.scope, 'mcp_pro');
    assert.ok(record.issued_at >= before && record.issued_at <= Date.now());
    assert.equal(
      [...redis.store.keys()].some((k) => k.includes('rt-succ-shape') && k.startsWith('oauth:famsucc:')),
      false,
      'the record key never carries the raw token',
    );
  });

  it('a legacy rotation writes the successor record too; a code exchange writes none', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    redis.store.set('oauth:refresh:rt-legacy-succ', {
      client_id: CLIENT_ID, api_key_hash: ENV_KEY_HASH, scope: 'mcp', family_id: 'fam_legacy_succ',
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);
    const rotated = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-legacy-succ', client_id: CLIENT_ID }), deps);
    assert.equal(rotated.status, 200);
    const pair = await rotated.json();
    const record = JSON.parse(redis.store.get(await successorKeyFor('rt-legacy-succ')));
    assert.equal(record.refresh_token, pair.refresh_token);
    assert.equal(record.scope, 'mcp');

    redis.ops.length = 0;
    redis.store.set('oauth:code:no-succ', {
      kind: 'pro', userId: USER_ID, mcpTokenId: MCP_TOKEN_ID, client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI, code_challenge: CODE_CHALLENGE, scope: 'mcp_pro',
    });
    const issued = await tokenHandler(makeReq('authorization_code', {
      code: 'no-succ', code_verifier: CODE_VERIFIER, client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
    }), deps);
    assert.equal(issued.status, 200);
    assert.equal(
      redis.ops.some((op) => op.kind === 'pipeline' && String(op.cmd[1]).startsWith('oauth:famsucc:')),
      false,
      'a code exchange replaces no token and leaves no grace record',
    );
  });

  it('the grace replay reports the remaining access-token lifetime, not a fresh one', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);
    redis.store.set('oauth:famptr:rt-aged-succ', JSON.stringify('fam_aged_succ'));
    redis.store.set('oauth:refresh:rt-aged-next', {
      kind: 'pro', client_id: CLIENT_ID, userId: USER_ID, mcpTokenId: MCP_TOKEN_ID, scope: 'mcp_pro', family_id: 'fam_aged_succ',
    });
    redis.store.set(await successorKeyFor('rt-aged-succ'), JSON.stringify({
      kind: 'refresh_successor', client_id: CLIENT_ID, access_token: 'at-aged-next',
      refresh_token: 'rt-aged-next', scope: 'mcp_pro', issued_at: Date.now() - 20_000,
    }));

    const replay = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-aged-succ', client_id: CLIENT_ID }), deps);
    assert.equal(replay.status, 200);
    const pair = await replay.json();
    assert.equal(pair.access_token, 'at-aged-next');
    assert.equal(pair.refresh_token, 'rt-aged-next');
    assert.equal(pair.token_type, 'Bearer');
    assert.equal(pair.scope, 'mcp_pro');
    assert.ok(pair.expires_in <= TOKEN_TTL_SECONDS - 20 && pair.expires_in >= TOKEN_TTL_SECONDS - 21, `expires_in=${pair.expires_in}`);
    assert.equal(redis.store.has('oauth:famrev:fam_aged_succ'), false);
  });

  it('reuse from a different client inside the window is replay and revokes the family', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam_other_client';
    seedProRefresh(redis, 'rt-other-client', FAMILY);
    redis.store.set('oauth:client:client_other', { client_name: 'Other', redirect_uris: [REDIRECT_URI] });

    const rotated = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-other-client', client_id: CLIENT_ID }), deps);
    assert.equal(rotated.status, 200);
    const pair = await rotated.json();

    const replay = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-other-client', client_id: 'client_other' }), deps);
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, 'invalid_grant');
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`), 'the window never hands tokens to another client');

    const victim = await tokenHandler(makeReq('refresh_token', { refresh_token: pair.refresh_token, client_id: CLIENT_ID }), deps);
    assert.equal(victim.status, 400, 'the rotated chain is contained like any revoked family');
  });

  it('reuse after the successor has itself rotated is replay and revokes the family, even inside the window', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam_successor_used';
    seedProRefresh(redis, 'rt-gen1', FAMILY);

    const gen2 = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-gen1', client_id: CLIENT_ID }), deps);
    assert.equal(gen2.status, 200);
    const gen2Pair = await gen2.json();
    const gen3 = await tokenHandler(makeReq('refresh_token', { refresh_token: gen2Pair.refresh_token, client_id: CLIENT_ID }), deps);
    assert.equal(gen3.status, 200);
    const gen3Pair = await gen3.json();
    assert.ok(redis.store.has(await successorKeyFor('rt-gen1')), 'the gen1 grace record is still inside its window');

    const replay = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-gen1', client_id: CLIENT_ID }), deps);
    assert.equal(replay.status, 400);
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`), 'two generations behind is reuse, not a retry');

    const contained = await tokenHandler(makeReq('refresh_token', { refresh_token: gen3Pair.refresh_token, client_id: CLIENT_ID }), deps);
    assert.equal(contained.status, 400, 'the live chain dies with the family');
  });

  it('a successor that is mid-rotation counts as used', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam_successor_inflight';
    seedProRefresh(redis, 'rt-inflight-old', FAMILY);
    const gen2 = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-inflight-old', client_id: CLIENT_ID }), deps);
    const gen2Pair = await gen2.json();
    // Claim gen2 the way the consume script does, and leave it in flight.
    await redis.redisBeginRefreshAttempt(gen2Pair.refresh_token, 'attempt-inflight');

    const replay = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-inflight-old', client_id: CLIENT_ID }), deps);
    assert.equal(replay.status, 400);
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`));
  });

  it('an unreadable grace record keeps the retryable answer and never revokes on a guess', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam_grace_read_fail';
    seedProRefresh(redis, 'rt-grace-read', FAMILY);
    const rotated = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-grace-read', client_id: CLIENT_ID }), deps);
    assert.equal(rotated.status, 200);
    const originalGet = deps.redisGet;
    deps.redisGet = async (key) => {
      if (key.startsWith('oauth:famsucc:')) throw new Error('redis down');
      return originalGet(key);
    };

    const retry = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-grace-read', client_id: CLIENT_ID }), deps);
    assert.equal(retry.status, 503);
    assert.equal(retry.headers.get('Retry-After'), '5');
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false, 'unknown grace state is not evidence of reuse');
  });

  it('a malformed grace record is ignored, so the miss is judged on the family pointer alone', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam_grace_malformed';
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);
    redis.store.set('oauth:famptr:rt-malformed', JSON.stringify(FAMILY));
    redis.store.set(await successorKeyFor('rt-malformed'), JSON.stringify({
      kind: 'refresh_successor', client_id: CLIENT_ID, access_token: 'at-x', scope: 'mcp_pro', issued_at: Date.now(),
    }));

    const replay = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-malformed', client_id: CLIENT_ID }), deps);
    assert.equal(replay.status, 400);
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`));
  });

  it('a lost store-pipeline response after commit never restores A or forks a second chain when a concurrent retry reads grace', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    const originalPipeline = redis.redisPipeline;
    const originalRestore = redis.redisRestoreRefreshAttempt;
    let signalCommitted;
    const committed = new Promise((resolve) => { signalCommitted = resolve; });
    let releaseRestore;
    const restoreAllowed = new Promise((resolve) => { releaseRestore = resolve; });
    let reportFailureOnce = true;

    redis.redisPipeline = async (commands) => {
      const results = await originalPipeline(commands); // Redis committed every SET...
      if (reportFailureOnce && commands.some((cmd) => String(cmd[1]).startsWith('oauth:famsucc:'))) {
        reportFailureOnce = false;
        signalCommitted();
        return null; // ...but the edge never saw the pipeline response.
      }
      return results;
    };
    redis.redisRestoreRefreshAttempt = async (...args) => {
      await restoreAllowed;
      return originalRestore(...args);
    };

    const { deps } = makeDeps({ redis });
    const FAMILY = 'fam_restore_fork';
    seedProRefresh(redis, 'rt-fork', FAMILY);

    // Caller 1 commits Pair B in Redis, loses the HTTP response, and pauses before restore runs.
    const firstPending = tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-fork', client_id: CLIENT_ID }), deps);
    await committed;

    // Caller 2 races in before restore runs and gets Pair B via replay grace.
    const second = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-fork', client_id: CLIENT_ID }), deps);
    assert.equal(second.status, 200);
    const pairB = await second.json();

    // Now Caller 1's restore runs: seeing famsucc/famrot already committed, it
    // finalizes the attempt without restoring A or deleting Pair B's grace record.
    releaseRestore();
    const first = await firstPending;
    assert.equal(first.status, 503);
    assert.equal(redis.store.has('oauth:refresh:rt-fork'), false, 'A is not restored after Pair B committed');
    assert.ok(redis.store.has(await successorKeyFor('rt-fork')), 'Pair B grace record stays for retries');

    // Caller 1 retries after the 503 and converges on the exact same Pair B (no fork).
    const thirdRetry = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-fork', client_id: CLIENT_ID }), deps);
    assert.equal(thirdRetry.status, 200);
    assert.deepEqual(await thirdRetry.json(), pairB, 'every retry converges on the one committed chain');
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false);
  });

  it('a partial store-pipeline failure before famsucc deletes orphan keys and restores A cleanly', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    const originalPipeline = redis.redisPipeline;
    let failMarkerPipeline = true;
    redis.redisPipeline = async (commands) => {
      if (failMarkerPipeline && commands.some((cmd) => String(cmd[1]).startsWith('oauth:famsucc:'))) {
        failMarkerPipeline = false;
        // Token records succeeded in the first pipeline, but publishing famsucc/famrot failed.
        return null;
      }
      return originalPipeline(commands);
    };
    const { deps } = makeDeps({ redis });
    const FAMILY = 'fam_partial_store';
    seedProRefresh(redis, 'rt-partial', FAMILY);

    const first = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-partial', client_id: CLIENT_ID }), deps);
    assert.equal(first.status, 503);
    assert.ok(redis.store.has('oauth:refresh:rt-partial'), 'A is restored when famsucc never committed');
    const liveRefreshKeys = [...redis.store.keys()].filter((k) => k.startsWith('oauth:refresh:'));
    assert.deepEqual(liveRefreshKeys, ['oauth:refresh:rt-partial'], 'partial orphan refresh token was deleted');
  });

  it('an entry-level oauth:refresh SET failure never publishes commit markers and lets a retry rotate cleanly', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    const originalPipeline = redis.redisPipeline;
    let failRefreshSetOnce = true;
    let sawMarkerAttempt = false;
    redis.redisPipeline = async (commands) => {
      if (failRefreshSetOnce && commands.some((cmd) => String(cmd[1]).startsWith('oauth:famsucc:'))) {
        sawMarkerAttempt = true;
      }
      if (failRefreshSetOnce && commands.some((cmd) => String(cmd[1]).startsWith('oauth:refresh:'))) {
        failRefreshSetOnce = false;
        const results = [];
        for (const cmd of commands) {
          if (String(cmd[1]).startsWith('oauth:refresh:')) {
            results.push({ error: 'ERR simulated refresh SET failure' });
          } else {
            const [res] = await originalPipeline([cmd]);
            results.push(res);
          }
        }
        return results;
      }
      return originalPipeline(commands);
    };
    const { deps } = makeDeps({ redis });
    const FAMILY = 'fam_refresh_set_entry_fail';
    seedProRefresh(redis, 'rt-entry-fail', FAMILY);

    const first = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-entry-fail', client_id: CLIENT_ID }), deps);
    assert.equal(first.status, 503);
    assert.equal(sawMarkerAttempt, false, 'commit markers must not be published after a token SET error');
    assert.equal(redis.store.has(await successorKeyFor('rt-entry-fail')), false);
    assert.equal(redis.store.has(await committedKeyFor('rt-entry-fail')), false);
    assert.ok(redis.store.has('oauth:refresh:rt-entry-fail'), 'original refresh token restored');

    const retry = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-entry-fail', client_id: CLIENT_ID }), deps);
    assert.equal(retry.status, 200, 'retry rotates normally without revoking family');
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false);
  });

  it('an entry-level oauth:famsucc SET failure never publishes famrot and lets a retry rotate cleanly', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    const originalPipeline = redis.redisPipeline;
    let failGraceOnce = true;
    let sawFamrotAttempt = false;
    redis.redisPipeline = async (commands) => {
      if (failGraceOnce && commands.some((cmd) => String(cmd[1]).startsWith('oauth:famrot:'))) {
        sawFamrotAttempt = true;
      }
      if (failGraceOnce && commands.some((cmd) => String(cmd[1]).startsWith('oauth:famsucc:'))) {
        failGraceOnce = false;
        return commands.map(() => ({ error: 'ERR simulated famsucc SET failure' }));
      }
      return originalPipeline(commands);
    };
    const { deps } = makeDeps({ redis });
    const FAMILY = 'fam_grace_set_entry_fail';
    seedProRefresh(redis, 'rt-grace-fail', FAMILY);

    const first = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-grace-fail', client_id: CLIENT_ID }), deps);
    assert.equal(first.status, 503);
    assert.equal(sawFamrotAttempt, false, 'famrot must not be published after famsucc SET error');
    assert.equal(redis.store.has(await successorKeyFor('rt-grace-fail')), false);
    assert.equal(redis.store.has(await committedKeyFor('rt-grace-fail')), false);
    assert.ok(redis.store.has('oauth:refresh:rt-grace-fail'), 'original refresh token restored');

    const retry = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-grace-fail', client_id: CLIENT_ID }), deps);
    assert.equal(retry.status, 200, 'retry rotates normally without revoking family');
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false);
  });

  it('cross-client replay after a failed finalize revokes the family both during and after the grace window', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    redis.redisFinalizeRefreshAttempt = async () => false;
    const { deps } = makeDeps({ redis });
    const FAMILY = 'fam_cross_client_unfinalized';
    seedProRefresh(redis, 'rt-cross-unfin', FAMILY);
    redis.store.set('oauth:client:client_other', { client_name: 'Other', redirect_uris: [REDIRECT_URI] });

    const first = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-cross-unfin', client_id: CLIENT_ID }), deps);
    assert.equal(first.status, 503);

    // Another client replaying while attempt + famsucc are still present revokes immediately.
    const replay = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-cross-unfin', client_id: 'client_other' }), deps);
    assert.equal(replay.status, 400);
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`), 'cross-client replay of committed rotation revokes family');
  });

  it('same-client concurrent refresh that reads famsucc before commit and famrot after commit converges without revoking family', async () => {
    await ensureFixtures();
    const redis = makeRedis();
    const FAMILY = 'fam_concurrent_commit_race';
    seedProRefresh(redis, 'rt-commit-race', FAMILY);

    // Pause the primary request right before writing the successor pipeline so a
    // concurrent retry can miss the initial oauth:famsucc: read, then let the
    // primary commit both oauth:famsucc: and oauth:famrot: before the retry reads
    // oauth:famrot:.
    let releasePrimaryStore;
    const primaryPaused = new Promise((resolve) => {
      const origPipeline = redis.redisPipeline;
      redis.redisPipeline = async (commands) => {
        if (commands.some((cmd) => cmd[0] === 'SET' && String(cmd[1]).startsWith('oauth:famsucc:'))) {
          resolve();
          await new Promise((r) => { releasePrimaryStore = r; });
        }
        return origPipeline(commands);
      };
    });

    const { deps } = makeDeps({ redis });
    const origGet = deps.redisGet;
    const succKey = await successorKeyFor('rt-commit-race');
    const committedKey = await committedKeyFor('rt-commit-race');
    let firstSuccReadMissed = false;
    deps.redisGet = async (key) => {
      if (key === succKey && !firstSuccReadMissed) {
        const res = await origGet(key);
        if (res === null) firstSuccReadMissed = true;
        return res;
      }
      if (key === committedKey && firstSuccReadMissed && releasePrimaryStore) {
        const release = releasePrimaryStore;
        releasePrimaryStore = null;
        release();
        await primaryDone;
      }
      return origGet(key);
    };

    const primaryDone = tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-commit-race', client_id: CLIENT_ID }),
      deps,
    );
    await primaryPaused;

    const retryRes = await tokenHandler(
      makeReq('refresh_token', { refresh_token: 'rt-commit-race', client_id: CLIENT_ID }),
      deps,
    );
    const primaryRes = await primaryDone;

    assert.equal(primaryRes.status, 200);
    assert.equal(retryRes.status, 200, 'concurrent retry must converge on committed successor instead of revoking family');
    const primaryBody = await primaryRes.json();
    const retryBody = await retryRes.json();
    assert.equal(retryBody.access_token, primaryBody.access_token);
    assert.equal(retryBody.refresh_token, primaryBody.refresh_token);
    assert.equal(redis.store.has(`oauth:famrev:${FAMILY}`), false, 'family must not be revoked on same-client race');
  });

  it('a successor in a family revoked meanwhile is not handed back', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam_revoked_meanwhile';
    seedProRefresh(redis, 'rt-revoked-meanwhile', FAMILY);
    const rotated = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-revoked-meanwhile', client_id: CLIENT_ID }), deps);
    assert.equal(rotated.status, 200);
    redis.store.set(`oauth:famrev:${FAMILY}`, '1');

    const retry = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-revoked-meanwhile', client_id: CLIENT_ID }), deps);
    assert.equal(retry.status, 400);
    assert.equal((await retry.json()).error, 'invalid_grant');
  });

  it('a successor whose refresh record is gone is not handed back', async () => {
    await ensureFixtures();
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam_successor_gone';
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);
    redis.store.set('oauth:famptr:rt-gone', JSON.stringify(FAMILY));
    redis.store.set(await successorKeyFor('rt-gone'), JSON.stringify({
      kind: 'refresh_successor', client_id: CLIENT_ID, access_token: 'at-gone', refresh_token: 'rt-gone-next',
      scope: 'mcp_pro', issued_at: Date.now(),
    }));

    const replay = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-gone', client_id: CLIENT_ID }), deps);
    assert.equal(replay.status, 400);
    assert.ok(redis.store.has(`oauth:famrev:${FAMILY}`));
    assert.equal(redis.store.has('oauth:token:at-gone'), false);
  });
});

// ---------------------------------------------------------------------------
// resolveBearerToContext — discriminated-union resolver
// ---------------------------------------------------------------------------

describe('resolveBearerToContext (U6 resolver)', () => {
  // Stub fetch() so tests don't hit Upstash. The resolver percent-encodes
  // `oauth:token:<uuid>` so the pathname is `/get/oauth%3Atoken%3A<uuid>`.
  // Restores fetch + env on cleanup (env restoration prevents the
  // module-cached Ratelimit in api/oauth/token.ts from initialising
  // against this test URL on subsequent describe blocks).
  function withRedisGet(value) {
    const realFetch = globalThis.fetch;
    const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
    const savedTok = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = 'https://test.upstash.io';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    globalThis.fetch = async (url) => {
      const u = new URL(String(url));
      const decoded = decodeURIComponent(u.pathname);
      const match = decoded.match(/^\/get\/(.+)$/);
      if (match) {
        const result = match[1].startsWith('oauth:token:') ? value : undefined;
        return new Response(JSON.stringify({ result: result === undefined ? null : result }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    return () => {
      globalThis.fetch = realFetch;
      if (savedUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = savedUrl;
      if (savedTok === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = savedTok;
    };
  }

  it('returns null for null/empty/non-string bearer', async () => {
    assert.equal(await resolveBearerToContext(null), null);
    assert.equal(await resolveBearerToContext(''), null);
    assert.equal(await resolveBearerToContext(undefined), null);
  });

  it('returns kind:"env_key" for legacy 64-char SHA-256 bare-string', async () => {
    await ensureFixtures();
    process.env.WORLDMONITOR_VALID_KEYS = `${ENV_KEY},another_key`;
    const restore = withRedisGet(JSON.stringify(ENV_KEY_HASH));
    try {
      const ctx = await resolveBearerToContext('uuid-x');
      assert.deepEqual(ctx, { kind: 'env_key', apiKey: ENV_KEY });
    } finally {
      restore();
    }
  });

  it('returns kind:"env_key" for legacy 16-char fingerprint bare-string (client_credentials)', async () => {
    await ensureFixtures();
    process.env.WORLDMONITOR_VALID_KEYS = ENV_KEY;
    const restore = withRedisGet(JSON.stringify(ENV_KEY_FINGERPRINT));
    try {
      const ctx = await resolveBearerToContext('uuid-x');
      assert.deepEqual(ctx, { kind: 'env_key', apiKey: ENV_KEY });
    } finally {
      restore();
    }
  });

  it('returns kind:"pro" with default mcp_pro scope for legacy object shape without scope', async () => {
    const restore = withRedisGet(
      JSON.stringify({ kind: 'pro', userId: USER_ID, mcpTokenId: MCP_TOKEN_ID }),
    );
    try {
      const ctx = await resolveBearerToContext('uuid-x');
      assert.deepEqual(ctx, {
        kind: 'pro',
        userId: USER_ID,
        mcpTokenId: MCP_TOKEN_ID,
        scope: 'mcp_pro',
      });
    } finally {
      restore();
    }
  });

  it('preserves explicit mcp:write scope for kind:"pro" token records', async () => {
    const restore = withRedisGet(
      JSON.stringify({ kind: 'pro', userId: USER_ID, mcpTokenId: MCP_TOKEN_ID, scope: 'mcp_pro mcp:write' }),
    );
    try {
      const ctx = await resolveBearerToContext('uuid-x');
      assert.deepEqual(ctx, {
        kind: 'pro',
        userId: USER_ID,
        mcpTokenId: MCP_TOKEN_ID,
        scope: 'mcp_pro mcp:write',
      });
    } finally {
      restore();
    }
  });

  it('returns null for kind:"pro" with missing/empty userId', async () => {
    const restore = withRedisGet(
      JSON.stringify({ kind: 'pro', userId: '', mcpTokenId: MCP_TOKEN_ID }),
    );
    try {
      assert.equal(await resolveBearerToContext('uuid-x'), null);
    } finally {
      restore();
    }
  });

  it('returns null for kind:"pro" with missing mcpTokenId', async () => {
    const restore = withRedisGet(JSON.stringify({ kind: 'pro', userId: USER_ID }));
    try {
      assert.equal(await resolveBearerToContext('uuid-x'), null);
    } finally {
      restore();
    }
  });

  it('returns null for unknown kind:"future" (defensive against new shapes)', async () => {
    const restore = withRedisGet(
      JSON.stringify({ kind: 'unknown', userId: USER_ID, mcpTokenId: MCP_TOKEN_ID }),
    );
    try {
      assert.equal(await resolveBearerToContext('uuid-x'), null);
    } finally {
      restore();
    }
  });

  it('returns null for malformed JSON in Redis', async () => {
    const restore = withRedisGet('not-valid-json{');
    try {
      assert.equal(await resolveBearerToContext('uuid-x'), null);
    } finally {
      restore();
    }
  });

  it('returns null for Redis miss', async () => {
    const restore = withRedisGet(undefined); // result: null
    try {
      assert.equal(await resolveBearerToContext('uuid-x'), null);
    } finally {
      restore();
    }
  });

  it('returns null for bare-string of unrecognized length (not 16 or 64)', async () => {
    const restore = withRedisGet(JSON.stringify('abc')); // 3 chars
    try {
      assert.equal(await resolveBearerToContext('uuid-x'), null);
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// resolveApiKeyFromBearer — backward-compat wrapper
// ---------------------------------------------------------------------------

describe('resolveApiKeyFromBearer (legacy wrapper)', () => {
  function withRedisGet(value) {
    const realFetch = globalThis.fetch;
    const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
    const savedTok = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = 'https://test.upstash.io';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    globalThis.fetch = async (url) => {
      const u = new URL(String(url));
      const decoded = decodeURIComponent(u.pathname);
      const match = decoded.match(/^\/get\/(.+)$/);
      if (match) {
        const result = match[1].startsWith('oauth:token:') ? value : undefined;
        return new Response(JSON.stringify({ result: result === undefined ? null : result }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    return () => {
      globalThis.fetch = realFetch;
      if (savedUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = savedUrl;
      if (savedTok === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = savedTok;
    };
  }

  it('returns the cleartext api key for a legacy env-key bearer (backward compat)', async () => {
    await ensureFixtures();
    process.env.WORLDMONITOR_VALID_KEYS = ENV_KEY;
    const restore = withRedisGet(JSON.stringify(ENV_KEY_HASH));
    try {
      assert.equal(await resolveApiKeyFromBearer('uuid-x'), ENV_KEY);
    } finally {
      restore();
    }
  });

  it('returns null for a Pro bearer (legacy callers must not see Pro identity)', async () => {
    const restore = withRedisGet(
      JSON.stringify({ kind: 'pro', userId: USER_ID, mcpTokenId: MCP_TOKEN_ID }),
    );
    try {
      // Crucially NOT returning the userId or mcpTokenId — preserves the
      // legacy contract that the wrapper either yields a `wm_*` key string
      // or null. U7's MCP edge will switch to resolveBearerToContext.
      assert.equal(await resolveApiKeyFromBearer('uuid-x'), null);
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// Round-trip: write Pro token via tokenHandler → read via resolveBearerToContext.
// ---------------------------------------------------------------------------

describe('U6 round-trip — tokenHandler → resolveBearerToContext', () => {
  it('a Pro authorization_code exchange yields a token resolvable to {kind:"pro"}', async () => {
    await ensureFixtures();
    // Unset Upstash env so the production Ratelimit init returns null
    // (it's module-cached so this only matters on the first call).
    const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
    const savedTok = process.env.UPSTASH_REDIS_REST_TOKEN;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    const { redis, deps } = makeDeps();
    redis.store.set('oauth:code:abc', {
      kind: 'pro',
      userId: USER_ID,
      mcpTokenId: MCP_TOKEN_ID,
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_challenge: CODE_CHALLENGE,
      scope: 'mcp_pro',
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    _uuidCounter = 400;
    const resp = await tokenHandler(
      makeReq('authorization_code', {
        code: 'abc',
        code_verifier: CODE_VERIFIER,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
      }),
      deps,
    );
    assert.equal(resp.status, 200);
    const body = await resp.json();
    const accessUuid = body.access_token;

    // Stub the resolver's fetch to read directly from our test Redis store.
    const realFetch = globalThis.fetch;
    process.env.UPSTASH_REDIS_REST_URL = 'https://test.upstash.io';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    globalThis.fetch = async (url) => {
      const u = new URL(String(url));
      const decoded = decodeURIComponent(u.pathname);
      const match = decoded.match(/^\/get\/(.+)$/);
      if (match) {
        const stored = redis.store.get(match[1]);
        return new Response(JSON.stringify({ result: stored === undefined ? null : stored }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    try {
      const ctx = await resolveBearerToContext(accessUuid);
      assert.deepEqual(ctx, {
        kind: 'pro',
        userId: USER_ID,
        mcpTokenId: MCP_TOKEN_ID,
        scope: 'mcp_pro',
      });
      const familyId = JSON.parse(redis.store.get(`oauth:tokenfam:${accessUuid}`));
      redis.store.set(`oauth:famrev:${familyId}`, '1');
      assert.equal(await resolveBearerToContext(accessUuid), null, 'famrev must invalidate issued Pro access token');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('a legacy authorization_code exchange yields a token resolvable to {kind:"env_key"}', async () => {
    await ensureFixtures();
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.WORLDMONITOR_VALID_KEYS = ENV_KEY;
    const { redis, deps } = makeDeps();
    redis.store.set('oauth:code:abc', {
      // Legacy shape — no kind.
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_challenge: CODE_CHALLENGE,
      scope: 'mcp',
      api_key_hash: ENV_KEY_HASH,
    });
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    _uuidCounter = 500;
    const resp = await tokenHandler(
      makeReq('authorization_code', {
        code: 'abc',
        code_verifier: CODE_VERIFIER,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
      }),
      deps,
    );
    assert.equal(resp.status, 200);
    const body = await resp.json();
    const accessUuid = body.access_token;

    const realFetch = globalThis.fetch;
    process.env.UPSTASH_REDIS_REST_URL = 'https://test.upstash.io';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    globalThis.fetch = async (url) => {
      const u = new URL(String(url));
      const decoded = decodeURIComponent(u.pathname);
      const match = decoded.match(/^\/get\/(.+)$/);
      if (match) {
        const stored = redis.store.get(match[1]);
        return new Response(JSON.stringify({ result: stored === undefined ? null : stored }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    try {
      const ctx = await resolveBearerToContext(accessUuid);
      assert.deepEqual(ctx, { kind: 'env_key', apiKey: ENV_KEY });
      const familyId = JSON.parse(redis.store.get(`oauth:tokenfam:${accessUuid}`));
      redis.store.set(`oauth:famrev:${familyId}`, '1');
      assert.equal(await resolveBearerToContext(accessUuid), null, 'famrev must invalidate issued legacy access token');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// ---------------------------------------------------------------------------
// client_credentials grant — regression guard (U6 must NOT touch this branch).
// ---------------------------------------------------------------------------

describe('U6 tokenHandler — client_credentials (regression guard)', () => {
  it('client_credentials writes 16-char fingerprint, scope:"mcp", no refresh_token', async () => {
    await ensureFixtures();
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.WORLDMONITOR_VALID_KEYS = ENV_KEY;
    const { redis, deps } = makeDeps();

    _uuidCounter = 600;
    const resp = await tokenHandler(
      makeReq('client_credentials', { client_secret: ENV_KEY }),
      deps,
    );
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.scope, 'mcp');
    assert.equal(body.token_type, 'Bearer');
    // No refresh_token is issued by the legacy client_credentials grant.
    assert.equal(body.refresh_token, undefined);

    // Bare-string fingerprint (16 hex chars).
    const access = JSON.parse(redis.store.get(`oauth:token:${body.access_token}`));
    assert.equal(typeof access, 'string');
    assert.equal(access.length, 16);
    assert.equal(access, ENV_KEY_FINGERPRINT);
  });
});

// ---------------------------------------------------------------------------
// Rate-limit degradation observability (#7270)
// ---------------------------------------------------------------------------

describe('oauth/token trusted-IP abuse budget', () => {
  for (const grantType of ['client_credentials', 'authorization_code', 'refresh_token']) {
    it(`${grantType}: rotating identifiers cannot bypass the IP limit`, async () => {
      const { Ratelimit } = await import('@upstash/ratelimit');
      const { Redis } = await import('@upstash/redis');
      const originalFetch = globalThis.fetch;
      const counts = new Map();
      globalThis.fetch = async (input, init) => {
        assert.ok(String(input).startsWith('https://redis.test/'));
        const body = JSON.parse(init.body);
        const pipeline = Array.isArray(body[0]);
        const results = (pipeline ? body : [body]).map((command) => {
          assert.ok(['eval', 'evalsha'].includes(command[0].toLowerCase()));
          // Ignore the sliding-window suffix so the fixture is stable across a minute boundary.
          const key = command[3].replace(/:[0-9]+$/, '');
          const count = (counts.get(key) ?? 0) + 1;
          counts.set(key, count);
          return { result: [10 - count, 10] };
        });
        return Response.json(pipeline ? results : results[0]);
      };
      try {
        __setOAuthTokenRatelimitForTest(new Ratelimit({
          redis: new Redis({ url: 'https://redis.test', token: 'test-token' }),
          limiter: Ratelimit.slidingWindow(10, '60 s'),
          prefix: 'rl:oauth-token', analytics: false,
        }));
        const { deps, redis } = makeDeps();
        const request = (i, ip = '192.0.2.1') => {
          const req = makeReq(grantType, {
            client_secret: `invalid-secret-${i}`, client_id: `client-${i}`,
            code: `missing-code-${i}`, code_verifier: CODE_VERIFIER,
            redirect_uri: REDIRECT_URI, refresh_token: `missing-refresh-${i}`,
          });
          req.headers.set('x-real-ip', ip);
          req.headers.set('x-forwarded-for', `198.51.100.${i}`);
          req.headers.set('cf-connecting-ip', `198.51.100.${i}`);
          return req;
        };
        const invalidStatus = grantType === 'client_credentials' ? 401 : 400;
        for (let i = 0; i < 10; i++) {
          assert.equal((await tokenHandler(request(i), deps)).status, invalidStatus);
        }
        const previousOps = redis.ops.length;
        const blocked = await tokenHandler(request(10), deps);
        assert.equal(blocked.status, 429);
        assert.equal((await blocked.json()).error, 'rate_limit_exceeded');
        assert.equal(redis.ops.length, previousOps, 'blocked request must not process the grant');
        assert.equal((await tokenHandler(request(10, '192.0.2.2'), deps)).status, invalidStatus);
        assert.deepEqual([...counts.keys()].sort(), [
          'rl:oauth-token:ip:192.0.2.1', 'rl:oauth-token:ip:192.0.2.2',
        ]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }

  it('grant switching and missing trusted IP use one stable fallback bucket', async () => {
    const keys = [];
    __setOAuthTokenRatelimitForTest({
      limit: async (key) => {
        keys.push(key);
        return { success: false };
      },
    });
    const { deps, redis } = makeDeps();
    for (const grantType of ['client_credentials', 'authorization_code', 'refresh_token', 'unsupported']) {
      const req = makeReq(grantType, { client_id: grantType, client_secret: grantType });
      req.headers.set('x-forwarded-for', '198.51.100.1');
      req.headers.set('cf-connecting-ip', '198.51.100.2');
      assert.equal((await tokenHandler(req, deps)).status, 429);
    }
    assert.deepEqual(keys, Array(4).fill('ip:unknown'));
    assert.deepEqual(redis.ops, []);
  });
});

describe('oauth/token rate-limit degradation (#7270)', () => {
  const originalEnv = { ...process.env };
  const originalConsoleError = console.error;
  const originalFetch = globalThis.fetch;
  let consoleErrors = [];

  function restoreEnv() {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
  }

  function makeWaitUntilCtx() {
    const pending = [];
    return {
      ctx: { waitUntil: (promise) => pending.push(promise) },
      settle: async () => Promise.allSettled(pending),
    };
  }

  beforeEach(() => {
    consoleErrors = [];
    console.error = (...args) => {
      consoleErrors.push(args.map((a) => String(a)).join(' '));
    };
    __resetOAuthTokenRateLimitForTest();
  });

  afterEach(() => {
    console.error = originalConsoleError;
    globalThis.fetch = originalFetch;
    __resetOAuthTokenRateLimitForTest();
    restoreEnv();
  });

  it('source contract: missing-config and throw paths capture with a stable fingerprint', () => {
    const src = readFileSync(fileURLToPath(new URL('../api/oauth/token.ts', import.meta.url)), 'utf8');
    assert.match(src, /oauthToken:missing-config/);
    assert.match(
      src,
      /fingerprint:\s*\['rate-limit',\s*'redis-error',\s*rateLimitFingerprintStage\(stage\)\]/,
    );
    assert.match(src, /X-RateLimit-Mode',\s*'degraded'/);
    assert.match(src, /emitOAuthTokenUsage/);
    assert.match(src, /captureSilentError\(sanitized,/);
  });

  it('missing Upstash config fail-opens every grant type with a degraded marker and one ops log', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    const cases = [
      { grant: 'authorization_code', params: {}, status: 400 },
      { grant: 'refresh_token', params: {}, status: 400 },
      { grant: 'client_credentials', params: {}, status: 401 },
    ];
    for (const { grant, params, status } of cases) {
      const { deps } = makeDeps();
      const resp = await tokenHandler(makeReq(grant, params), deps);
      assert.equal(resp.status, status, `${grant} must remain fail-open (not 503)`);
      assert.equal(resp.headers.get('X-RateLimit-Mode'), 'degraded', `${grant} must carry the degraded marker`);
      assert.match(
        resp.headers.get('Access-Control-Expose-Headers') ?? '',
        /\bX-RateLimit-Mode\b/,
        `${grant} must expose X-RateLimit-Mode so cross-origin JS can read the marker`,
      );
      assert.notEqual(resp.status, 429);
    }

    const degradedLogs = consoleErrors.filter((line) =>
      line.includes('[rate-limit] redis-error') && line.includes('stage=oauthToken:missing-config'),
    );
    assert.equal(degradedLogs.length, 1, 'missing-config ops signal must be deduplicated per isolate');
  });

  it('limiter throw fail-opens with a degraded marker and does not log secrets', async () => {
    const secret = 'wm_super_secret_value_xyz';
    const clientId = 'full-client-identifier-must-not-log';
    __setOAuthTokenRatelimitForTest({
      limit: async () => {
        throw new Error('upstash unreachable');
      },
    });
    const { deps } = makeDeps();
    const resp = await tokenHandler(
      makeReq('client_credentials', { client_secret: secret, client_id: clientId }),
      deps,
    );
    assert.equal(resp.status, 401, 'throw path must fail open into credential validation, not 503');
    assert.equal(resp.headers.get('X-RateLimit-Mode'), 'degraded');
    assert.ok(
      consoleErrors.some((line) => line.includes('[rate-limit] redis-error') && line.includes('stage=oauthToken')),
      `expected throw-path ops log, got: ${consoleErrors.join('\n')}`,
    );
    const joined = consoleErrors.join('\n');
    assert.equal(joined.includes(secret), false, 'client_secret must not appear in ops logs');
    assert.equal(joined.includes(clientId), false, 'full client_id must not appear in ops logs');
  });

  it('redacts full client_id from Upstash command-key errors before log and Sentry', async () => {
    const clientId = 'full-client-identifier-must-not-log';
    const upstashMsg = `ERR Error running script, command was: ${JSON.stringify([
      'evalsha',
      'deadbeef',
      '1',
      `rl:oauth-token:cid:${clientId}`,
      `rl:oauth-token:cid:${clientId}:1`,
    ])}`;
    __setOAuthTokenRatelimitForTest({
      limit: async () => {
        throw new Error(upstashMsg);
      },
    });
    const { deps } = makeDeps();
    const resp = await tokenHandler(
      makeReq('authorization_code', { client_id: clientId }),
      deps,
    );
    assert.equal(resp.status, 400, 'throw path must fail open, not 503');
    assert.equal(resp.headers.get('X-RateLimit-Mode'), 'degraded');
    const joined = consoleErrors.join('\n');
    assert.ok(
      consoleErrors.some((line) => line.includes('[rate-limit] redis-error') && line.includes('stage=oauthToken')),
      `expected throw-path ops log, got: ${joined}`,
    );
    assert.equal(joined.includes(clientId), false, 'full client_id must not appear in ops logs');
    assert.ok(
      joined.includes('rl:oauth-token:<redacted>'),
      `expected identifier-bearing keys to be redacted, got: ${joined}`,
    );
    const src = readFileSync(fileURLToPath(new URL('../api/oauth/token.ts', import.meta.url)), 'utf8');
    assert.match(
      src,
      /const sanitized = sanitizeTokenRateLimitError\(err\)/,
      'Sentry must receive the sanitized Error, not the original Upstash error',
    );
    assert.match(src, /captureSilentError\(sanitized,/);
  });

  it('limiter timeout reason fail-opens as degraded, not as a silent allow', async () => {
    __setOAuthTokenRatelimitForTest({
      limit: async () => ({ success: true, reason: 'timeout' }),
    });
    const { deps } = makeDeps();
    const resp = await tokenHandler(makeReq('unsupported', {}), deps);
    assert.equal(resp.status, 400);
    assert.equal(resp.headers.get('X-RateLimit-Mode'), 'degraded');
    assert.ok(
      consoleErrors.some((line) => line.includes('stage=oauthToken:timeout')),
      `expected timeout degraded log, got: ${consoleErrors.join('\n')}`,
    );
  });

  it('limiter rejection returns 429 without a degraded marker', async () => {
    __setOAuthTokenRatelimitForTest({
      limit: async () => ({ success: false }),
    });
    const { deps } = makeDeps();
    const resp = await tokenHandler(makeReq('client_credentials', { client_secret: 'x' }), deps);
    assert.equal(resp.status, 429);
    const body = await resp.json();
    assert.equal(body.error, 'rate_limit_exceeded');
    assert.equal(resp.headers.get('X-RateLimit-Mode'), null);
    assert.ok(
      !consoleErrors.some((line) => line.includes('[rate-limit] redis-error')),
      `healthy 429 must not look like limiter degradation: ${consoleErrors.join(' | ')}`,
    );
    // A limiter answer that carries no reset still has to pace the caller:
    // fall back to one whole window rather than omitting the header.
    assert.equal(resp.headers.get('retry-after'), '60');
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.equal(resp.headers.get('ratelimit-remaining'), '0');
  });

  it('derives Retry-After from the limiter reset when it carries one', async () => {
    __setOAuthTokenRatelimitForTest({
      limit: async () => ({ success: false, limit: 10, reset: Date.now() + 30_000 }),
    });
    const { deps } = makeDeps();
    const resp = await tokenHandler(makeReq('client_credentials', { client_secret: 'x' }), deps);
    assert.equal(resp.status, 429);
    const retryAfter = Number(resp.headers.get('retry-after'));
    assert.ok(
      retryAfter >= 29 && retryAfter <= 30,
      `Retry-After must track the limiter reset (~30 s), got ${resp.headers.get('retry-after')}`,
    );
    assert.equal(resp.headers.get('ratelimit-limit'), '10');
    assert.equal(resp.headers.get('ratelimit-reset'), String(retryAfter));
    assert.match(resp.headers.get('ratelimit-policy') ?? '', /"default";q=10;w=60/);
  });

  it('healthy limiter headroom does not mark the response degraded', async () => {
    __setOAuthTokenRatelimitForTest({
      limit: async () => ({ success: true }),
    });
    const { deps } = makeDeps();
    const resp = await tokenHandler(makeReq('unsupported', {}), deps);
    assert.equal(resp.status, 400);
    assert.equal(resp.headers.get('X-RateLimit-Mode'), null);
    assert.ok(
      !consoleErrors.some((line) => line.includes('[rate-limit] redis-error')),
      `granted headroom must not log redis-error: ${consoleErrors.join(' | ')}`,
    );
  });

  it('degraded fail-open emits a usage event without credentials', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'axiom-test-token';
    const events = [];
    const deliveryHeaders = [];
    globalThis.fetch = async (_input, init) => {
      deliveryHeaders.push(init.headers);
      events.push(...JSON.parse(init.body));
      return new Response('{}', { status: 200 });
    };
    const { ctx, settle } = makeWaitUntilCtx();
    const { deps } = makeDeps();
    const secret = 'wm_must_not_reach_axiom';
    const resp = await tokenHandler(
      makeReq('client_credentials', { client_secret: secret }),
      { ...deps, ctx },
    );
    assert.equal(resp.status, 401);
    assert.equal(resp.headers.get('X-RateLimit-Mode'), 'degraded');
    await settle();
    assert.equal(events.length, 1);
    assert.equal(events[0].route, '/api/oauth/token');
    assert.equal(events[0].reason, 'rate_limit_degraded');
    assert.equal(events[0].status, 401);
    assert.equal(JSON.stringify(events).includes(secret), false);
    assert.equal(Object.hasOwn(events[0], 'client_secret'), false);
    assert.equal(Object.hasOwn(events[0], 'client_id'), false);
    assert.equal(deliveryHeaders.length, 1);
    assert.equal(deliveryHeaders[0]['User-Agent'], 'worldmonitor-edge/1.0');
  });

  it('limiter 429 emits usage reason rate_limit_429', async () => {
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'axiom-test-token';
    __setOAuthTokenRatelimitForTest({
      limit: async () => ({ success: false }),
    });
    const events = [];
    const deliveryHeaders = [];
    globalThis.fetch = async (_input, init) => {
      deliveryHeaders.push(init.headers);
      events.push(...JSON.parse(init.body));
      return new Response('{}', { status: 200 });
    };
    const { ctx, settle } = makeWaitUntilCtx();
    const { deps } = makeDeps();
    const resp = await tokenHandler(makeReq('unsupported', {}), { ...deps, ctx });
    assert.equal(resp.status, 429);
    await settle();
    assert.equal(events.length, 1);
    assert.equal(events[0].reason, 'rate_limit_429');
    assert.equal(events[0].route, '/api/oauth/token');
    assert.equal(deliveryHeaders.length, 1);
    assert.equal(deliveryHeaders[0]['User-Agent'], 'worldmonitor-edge/1.0');
  });
});

describe('Vercel Connect public client, end to end', () => {
  // https://vercel.com/docs/connect/providers: DCR with the exact callback
  // below, token_endpoint_auth_method "none", PKCE S256, and the
  // authorization_code + refresh_token grants.
  const VERCEL_CONNECT = 'https://connect.vercel.com/callback';
  const ENTERPRISE_KEY = 'enterprise-vercel-connect-key';
  const ENV = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'WORLDMONITOR_VALID_KEYS'];

  it('registers, authorizes, exchanges the code with PKCE, and refreshes, with expires_in on both grants', async () => {
    const { redis, deps } = makeDeps();
    const savedEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    const savedFetch = globalThis.fetch;
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
    process.env.WORLDMONITOR_VALID_KEYS = ENTERPRISE_KEY;
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      assert.equal(url.origin, 'https://redis.test', `unexpected fetch ${url}`);
      const [, op, rawKey] = url.pathname.split('/');
      const reply = (result) => Response.json({ result });
      if (op === 'get') return reply(redis.store.get(decodeURIComponent(rawKey)) ?? null);
      if (op === 'getdel') {
        const key = decodeURIComponent(rawKey);
        const value = redis.store.get(key) ?? null;
        redis.store.delete(key);
        return reply(value);
      }
      const body = JSON.parse(init.body);
      const pipeline = Array.isArray(body[0]);
      const results = (pipeline ? body : [body]).map(([cmd, key, value]) => {
        if (['eval', 'evalsha'].includes(cmd.toLowerCase())) return { result: [9, 10] };
        assert.equal(cmd, 'SET');
        redis.store.set(key, value);
        return { result: 'OK' };
      });
      return Response.json(pipeline ? results : results[0]);
    };

    try {
      const { default: registerHandler } = await import('../api/oauth/register.js');
      const { default: authorizeHandler } = await import('../api/oauth/authorize.js');

      const registered = await registerHandler(new Request('https://worldmonitor.app/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Vercel Connect',
          redirect_uris: [VERCEL_CONNECT],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        }),
      }));
      assert.equal(registered.status, 201);
      const { client_id } = await registered.json();

      const host = 'worldmonitor.app';
      const authorizeUrl = new URL(`https://${host}/oauth/authorize`);
      authorizeUrl.search = new URLSearchParams({
        client_id,
        redirect_uri: VERCEL_CONNECT,
        response_type: 'code',
        code_challenge: CODE_CHALLENGE,
        code_challenge_method: 'S256',
        state: 'vercel_state',
      }).toString();
      const consentPage = await authorizeHandler(new Request(authorizeUrl, { headers: { host } }));
      assert.equal(consentPage.status, 302, 'authorize hands the Vercel Connect callback to the grant page');
      const cookie = (consentPage.headers.get('Set-Cookie') ?? '').split(';')[0];
      const nonceKey = [...redis.store.keys()].find((k) => k.startsWith('oauth:nonce:'));
      assert.ok(nonceKey, 'GET stores the nonce');

      const consent = await authorizeHandler(new Request(`https://${host}/oauth/authorize`, {
        method: 'POST',
        headers: { host, origin: `https://${host}`, cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ api_key: ENTERPRISE_KEY, _nonce: nonceKey.slice('oauth:nonce:'.length) }).toString(),
      }));
      assert.equal(consent.status, 302);
      const callback = new URL(consent.headers.get('Location'));
      assert.equal(callback.origin + callback.pathname, VERCEL_CONNECT);
      assert.equal(callback.searchParams.get('state'), 'vercel_state');
      assert.equal(callback.searchParams.get('iss'), `https://${host}`);
      const code = callback.searchParams.get('code');
      assert.ok(code);

      const exchanged = await tokenHandler(makeReq('authorization_code', {
        code, code_verifier: CODE_VERIFIER, client_id, redirect_uri: VERCEL_CONNECT,
      }), deps);
      assert.equal(exchanged.status, 200);
      const tokens = await exchanged.json();
      assert.equal(tokens.token_type, 'Bearer');
      assert.equal(tokens.expires_in, TOKEN_TTL_SECONDS);
      assert.ok(tokens.access_token);
      assert.ok(tokens.refresh_token);

      const refreshed = await tokenHandler(makeReq('refresh_token', {
        refresh_token: tokens.refresh_token, client_id,
      }), deps);
      assert.equal(refreshed.status, 200);
      const rotated = await refreshed.json();
      assert.equal(rotated.token_type, 'Bearer');
      assert.equal(rotated.expires_in, TOKEN_TTL_SECONDS);
      assert.notEqual(rotated.refresh_token, tokens.refresh_token);
    } finally {
      globalThis.fetch = savedFetch;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Refresh-token idle window
// ---------------------------------------------------------------------------

/**
 * Claude refreshes only when the connector is used. With a 7-day refresh TTL,
 * a connector left alone for a week came back as "Connection has expired" and
 * needed Reconnect. The window is now 30 days and slides: each rotation issues a
 * token with the whole window again. The replay evidence (family pointer) and
 * the family revocation marker must live exactly as long as a token can, or a
 * replay late in the window would no longer revoke the family (GHSA-f6gj).
 */
describe('refresh-token idle window', () => {
  function assertFullRefreshWindow(ops, refreshToken, familyId) {
    const cmd = findSetCommand(ops, `oauth:refresh:${refreshToken}`);
    assert.ok(cmd, `expected SET for oauth:refresh:${refreshToken}`);
    assert.deepEqual(cmd.slice(3), ['EX', 30 * 24 * 3600], 'refresh token gets the full 30-day window');
    assertFamilyPointerSetEx(ops, `oauth:famptr:${refreshToken}`, familyId, 30 * 24 * 3600);
  }

  const CODE_RECORDS = {
    pro: {
      kind: 'pro', userId: USER_ID, mcpTokenId: MCP_TOKEN_ID, scope: 'mcp_pro',
    },
    user_key: {
      kind: 'user_key', api_key_hash: 'a'.repeat(64), scope: 'mcp',
    },
  };

  for (const [label, codeRecord] of Object.entries(CODE_RECORDS)) {
    it(`${label}: the code exchange and every rotation write a full 30-day window`, async () => {
      const { redis, deps } = makeDeps();
      redis.store.set('oauth:code:idle', {
        ...codeRecord,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        code_challenge: CODE_CHALLENGE,
      });
      redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

      const issued = await tokenHandler(makeReq('authorization_code', {
        code: 'idle', code_verifier: CODE_VERIFIER, client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
      }), deps);
      assert.equal(issued.status, 200);
      let refreshToken = (await issued.json()).refresh_token;
      const familyId = JSON.parse(redis.store.get(`oauth:refresh:${refreshToken}`)).family_id;
      assertFullRefreshWindow(redis.ops, refreshToken, familyId);

      // Two rotations: each must restart the window, not inherit what is left.
      for (let i = 0; i < 2; i += 1) {
        redis.ops.length = 0;
        const rotated = await tokenHandler(makeReq('refresh_token', {
          refresh_token: refreshToken, client_id: CLIENT_ID,
        }), deps);
        assert.equal(rotated.status, 200);
        const next = (await rotated.json()).refresh_token;
        assert.notEqual(next, refreshToken, 'rotation still issues a new refresh token');
        assertFullRefreshWindow(redis.ops, next, familyId);
        refreshToken = next;
      }
    });
  }

  it('a family revoked on replay stays revoked for the whole window', async () => {
    const { redis, deps } = makeDeps();
    const FAMILY = 'fam-window';
    redis.store.set('oauth:refresh:rt-window', {
      kind: 'pro', client_id: CLIENT_ID, userId: USER_ID, mcpTokenId: MCP_TOKEN_ID,
      scope: 'mcp_pro', family_id: FAMILY,
    });
    redis.store.set('oauth:famptr:rt-window', JSON.stringify(FAMILY));
    redis.store.set(`oauth:client:${CLIENT_ID}`, CLIENT_RECORD);

    const first = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-window', client_id: CLIENT_ID }), deps);
    assert.equal(first.status, 200);
    redis.ops.length = 0;
    await closeReplayGrace(redis, 'rt-window');
    const replay = await tokenHandler(makeReq('refresh_token', { refresh_token: 'rt-window', client_id: CLIENT_ID }), deps);
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, 'invalid_grant');
    assertSetEx(redis.ops, `oauth:famrev:${FAMILY}`, '1', 30 * 24 * 3600);
  });
});
