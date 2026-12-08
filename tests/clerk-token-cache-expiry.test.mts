/**
 * The Clerk token cache must respect the token's OWN expiry, not just a flat TTL.
 *
 * Why this exists (Sentry WORLDMONITOR-XR / XQ, 2026-07-27): a Pro user's
 * session lost its identity on two unrelated endpoints inside the same second —
 * `/api/notification-channels` answered 401 and the gateway logged
 * `/api/intelligence/v1/classify-event` 401 with `customer_id` NULL — bracketed
 * by authenticated 429s for the same `customer_id` a minute either side. So the
 * session was alive; one short window of requests carried a token the server
 * rejected, and it healed on its own.
 *
 * The mechanism is a stacked pair of caches. Clerk's `session.getToken()` is
 * stale-while-revalidate (documented: "when a token is within 15 seconds of
 * expiration, getToken() returns the valid cached token immediately" and
 * refreshes in the background). `getClerkToken()` then stamped whatever it got
 * with a flat 50s TTL, on the premise recorded in its own comment — "Tokens are
 * cached for 50s (Clerk tokens expire at 60s)" — which assumes every token
 * arrives freshly minted. A token handed over with 12s of life left was
 * therefore served for 50s, and the ~38s remainder is dead: the small, bounded
 * `clockTolerance` in `server/auth-session.ts` is not a substitute for refreshing
 * an expired token.
 *
 * The truth table below is the bound; `honours a near-expiry token from Clerk's
 * stale-while-revalidate path` is the case that was live in production.
 *
 * The same leftover also fed WORLDMONITOR-QK: a token still inside `exp` at
 * the edge and dead by the time Convex verified it. That set the per-write
 * failure rate behind the May–July 2026 13.6x `convex_auth_drift` ramp on
 * POST /api/user-prefs — but not the ramp itself, which was that constant
 * rate times a cloud-prefs write path that kept growing. See
 * docs/solutions/integration-issues/convex-auth-drift-ramp-was-stacked-clerk-token-cache.md.
 * `stops reusing a token before it expires` is the QK-prevention case.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  __setClerkInstanceForTests,
  clerkTokenExpiresAtMs,
  clearClerkTokenCache,
  getClerkSessionToken,
  getClerkToken,
  refreshClerkTokenAfterRejection,
  shouldReuseCachedClerkToken,
} from '../src/services/clerk.ts';

const NOW = 1_760_000_000_000;

afterEach(() => {
  __setClerkInstanceForTests(null);
});

/** A JWT whose payload carries an `exp` claim. */
function tokenExpiringAt(expMs: number): string {
  return tokenWithClaims({ exp: expMs });
}

function tokenWithClaims(claims: { exp: number; iat?: number; sub?: string }): string {
  const payload = Buffer.from(JSON.stringify({
    sub: claims.sub ?? 'user_1',
    exp: Math.floor(claims.exp / 1_000),
    ...(claims.iat === undefined ? {} : { iat: Math.floor(claims.iat / 1_000) }),
  }))
    .toString('base64url');
  return `header.${payload}.signature`;
}

describe('clerkTokenExpiresAtMs', () => {
  it('reads the exp claim as epoch milliseconds', () => {
    assert.equal(clerkTokenExpiresAtMs(tokenExpiringAt(NOW + 60_000)), NOW + 60_000);
  });

  it('returns null for a token with no exp claim', () => {
    const payload = Buffer.from(JSON.stringify({ sub: 'user_1' })).toString('base64url');
    assert.equal(clerkTokenExpiresAtMs(`header.${payload}.signature`), null);
  });

  it('returns null rather than throwing on a malformed token', () => {
    for (const bad of [null, '', 'not-a-jwt', 'header..signature', 'a.!!!not-base64!!!.c']) {
      assert.equal(clerkTokenExpiresAtMs(bad as string | null), null);
    }
  });
});

describe('shouldReuseCachedClerkToken', () => {
  it('reuses a freshly minted token well inside both bounds', () => {
    assert.equal(
      shouldReuseCachedClerkToken({
        token: tokenExpiringAt(NOW + 50_000),
        cachedAt: NOW - 10_000,
        now: NOW,
      }),
      true,
    );
  });

  // The production bug. Clerk's stale-while-revalidate hands back a token with
  // 12s left; the flat 50s TTL alone would still call this cache entry fresh
  // 20s later, and every request it signs would 401.
  it('honours a near-expiry token from Clerk\'s stale-while-revalidate path', () => {
    assert.equal(
      shouldReuseCachedClerkToken({
        token: tokenExpiringAt(NOW - 8_000), // expired 8s ago
        cachedAt: NOW - 20_000, // ...but only 20s into the 50s TTL
        now: NOW,
      }),
      false,
    );
  });

  it('stops reusing a token before it expires, to absorb clock skew and flight time', () => {
    // 8s of life left is inside the safety margin: the server's bounded clock
    // tolerance is not a substitute for refreshing a near-expiry cached token.
    // This is also the WORLDMONITOR-QK feeder — the token would still pass
    // the edge and lose the Convex round trip.
    assert.equal(
      shouldReuseCachedClerkToken({
        token: tokenExpiringAt(NOW + 8_000),
        cachedAt: NOW - 1_000,
        now: NOW,
      }),
      false,
    );
    // 20s of life left is comfortably outside it.
    assert.equal(
      shouldReuseCachedClerkToken({
        token: tokenExpiringAt(NOW + 20_000),
        cachedAt: NOW - 1_000,
        now: NOW,
      }),
      true,
    );
  });

  it('still enforces the flat TTL for a long-lived token', () => {
    // An hour of validity must not defeat the TTL — it is what bounds how long
    // a revoked-but-unexpired session keeps working.
    assert.equal(
      shouldReuseCachedClerkToken({
        token: tokenExpiringAt(NOW + 3_600_000),
        cachedAt: NOW - 60_000,
        now: NOW,
      }),
      false,
    );
  });

  it('falls back to the flat TTL when exp cannot be read', () => {
    // A Clerk token-format change must degrade to the previous behaviour, not
    // sign every user out.
    assert.equal(
      shouldReuseCachedClerkToken({ token: 'opaque-token', cachedAt: NOW - 10_000, now: NOW }),
      true,
    );
    assert.equal(
      shouldReuseCachedClerkToken({ token: 'opaque-token', cachedAt: NOW - 60_000, now: NOW }),
      false,
    );
  });

  it('never reuses a missing token', () => {
    assert.equal(shouldReuseCachedClerkToken({ token: null, cachedAt: NOW, now: NOW }), false);
  });

  it('uses the server-time correction for a fast client clock', () => {
    const serverNow = NOW;
    const clientNow = serverNow + 50_000;
    const token = tokenWithClaims({ iat: serverNow, exp: serverNow + 20_000 });

    assert.equal(
      shouldReuseCachedClerkToken({
        token,
        cachedAt: clientNow - 1_000,
        now: clientNow,
        clockSkewMs: serverNow - clientNow,
      }),
      true,
    );
  });

  it('keeps the near-expiry safety margin for a slow client clock', () => {
    const serverNow = NOW;
    const clientNow = serverNow - 50_000;
    const token = tokenWithClaims({ iat: serverNow, exp: serverNow + 8_000 });

    assert.equal(
      shouldReuseCachedClerkToken({
        token,
        cachedAt: clientNow - 1_000,
        now: clientNow,
        clockSkewMs: serverNow - clientNow,
      }),
      false,
    );
  });
});

// The desktop sign-in and MCP grant pages must send the STANDARD session token:
// only it carries `sid`, which those routes check for liveness at Clerk. A
// JWT-template token (`convex`) omits it (Clerk docs, "JWT templates").
describe('getClerkSessionToken', () => {
  it('asks Clerk for the standard session token with no template, bypassing its cache', async () => {
    const calls: unknown[] = [];
    const session = {
      async getToken(...args: unknown[]) {
        calls.push(args);
        return 'session-token';
      },
    };
    __setClerkInstanceForTests({ session } as never);

    assert.equal(await getClerkSessionToken(), 'session-token');
    assert.deepEqual(calls, [[{ skipCache: true }]]);
  });

  it('discards a pending token when the selected session changes', async () => {
    let resolveToken!: (token: string) => void;
    const pendingToken = new Promise<string>((resolve) => { resolveToken = resolve; });
    const clerk = { session: { getToken: () => pendingToken } };
    __setClerkInstanceForTests(clerk as never);

    const result = getClerkSessionToken();
    clerk.session = { getToken: async () => 'session-b-token' };
    resolveToken('session-a-token');

    assert.equal(await result, null);
    assert.equal(await getClerkSessionToken(), 'session-b-token');
  });

  it('discards a pending token when the token generation is invalidated', async () => {
    let resolveToken!: (token: string) => void;
    const pendingToken = new Promise<string>((resolve) => { resolveToken = resolve; });
    const tokens = [pendingToken, Promise.resolve('fresh-session-token')];
    const session = { getToken: () => tokens.shift()! };
    __setClerkInstanceForTests({ session } as never);

    const result = getClerkSessionToken();
    clearClerkTokenCache();
    resolveToken('superseded-session-token');

    assert.equal(await result, null);
    assert.equal(await getClerkSessionToken(), 'fresh-session-token');
  });

  it('returns null when nobody is signed in or Clerk refuses', async () => {
    __setClerkInstanceForTests(null);
    assert.equal(await getClerkSessionToken(), null);

    __setClerkInstanceForTests({ session: { async getToken() { throw new Error('offline'); } } } as never);
    assert.equal(await getClerkSessionToken(), null);
  });
});

describe('getClerkToken', () => {
  it('forces a refresh instead of returning Clerk\'s near-expiry cached token', async () => {
    const nearExpiry = tokenExpiringAt(Date.now() + 5_000);
    const refreshed = tokenExpiringAt(Date.now() + 60_000);
    const calls: Array<{ template?: string; skipCache?: boolean }> = [];
    const tokens = [nearExpiry, refreshed];
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        calls.push(options);
        return tokens.shift() ?? null;
      },
    };
    __setClerkInstanceForTests({ session } as never);

    assert.equal(await getClerkToken(), refreshed);
    assert.deepEqual(calls, [
      { template: 'convex' },
      { template: 'convex', skipCache: true },
    ]);
  });

  it('returns null when a forced refresh still yields a near-expiry token', async () => {
    const session = {
      async getToken() {
        return tokenExpiringAt(Date.now() + 5_000);
      },
    };
    __setClerkInstanceForTests({ session } as never);

    assert.equal(await getClerkToken(), null);
  });

  /**
   * Sentry WORLDMONITOR-Q9. A forced refresh that fails outright is not the same
   * event as one that succeeds and still hands back a near-expiry token (the case
   * above, which must stay null). When Clerk is unreachable the near-expiry token
   * already in hand is the only credential that exists, and seconds of remaining
   * life are enough to sign the request being made right now — whereas null is a
   * guaranteed failure that `startCheckout` surfaces to a live session as
   * `session_expired`, dead-ending a user who was trying to pay.
   */
  it('falls back to the near-expiry token when the forced refresh fails outright', async () => {
    const nearExpiry = tokenExpiringAt(Date.now() + 5_000);
    let call = 0;
    const session = {
      async getToken() {
        call += 1;
        // First pair: Clerk's stale-while-revalidate near-expiry token.
        // Second pair (skipCache): Clerk is unreachable, both templates reject.
        if (call <= 1) return nearExpiry;
        throw new Error('network');
      },
    };
    __setClerkInstanceForTests({ session } as never);

    assert.equal(await getClerkToken(), nearExpiry);
  });

  it('does not fall back when the forced refresh resolves without a token', async () => {
    const nearExpiry = tokenExpiringAt(Date.now() + 5_000);
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        return options.skipCache ? null : nearExpiry;
      },
    };
    __setClerkInstanceForTests({ session } as never);

    assert.equal(await getClerkToken(), null);
  });

  it('does not return a token that expires during a failed refresh', async () => {
    const originalDateNow = Date.now;
    const now = 1_760_000_000_000;
    let dateNowReads = 0;
    Date.now = () => (dateNowReads++ < 2 ? now : now + 6_000);
    const nearExpiry = tokenExpiringAt(now + 5_000);
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        if (options.skipCache) throw new Error('network');
        return nearExpiry;
      },
    };

    try {
      __setClerkInstanceForTests({ session } as never);
      assert.equal(await getClerkToken(), null);
    } finally {
      Date.now = originalDateNow;
    }
  });

  /**
   * The fallback must not strand the session on the degraded token: once Clerk
   * is reachable again the very next caller gets a healthy one.
   */
  it('recovers to a healthy token as soon as the forced refresh works again', async () => {
    const nearExpiry = tokenExpiringAt(Date.now() + 5_000);
    const healthy = tokenExpiringAt(Date.now() + 60_000);
    let refreshBroken = true;
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        if (options.skipCache) {
          if (refreshBroken) throw new Error('network');
          return healthy;
        }
        return nearExpiry;
      },
    };
    __setClerkInstanceForTests({ session } as never);

    assert.equal(await getClerkToken(), nearExpiry);
    refreshBroken = false;
    assert.equal(await getClerkToken(), healthy);
  });

  it('calibrates from a fresh token when the client clock is fast', async () => {
    const serverNow = Date.now();
    let clientNow = serverNow + 50_000;
    const initialToken = tokenWithClaims({ iat: serverNow - 30_000, exp: serverNow + 60_000 });
    const calibratedToken = tokenWithClaims({ iat: serverNow, exp: serverNow + 60_000 });
    const calls: Array<{ template?: string; skipCache?: boolean }> = [];
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        calls.push(options);
        return options.skipCache ? calibratedToken : initialToken;
      },
    };
    const realDateNow = Date.now;
    Date.now = () => clientNow;
    try {
      __setClerkInstanceForTests({ session } as never);

      assert.equal(await getClerkToken(), calibratedToken);
      assert.deepEqual(calls, [
        { template: 'convex' },
        { template: 'convex', skipCache: true },
      ]);

      clientNow += 20_000;
      assert.equal(await getClerkToken(), calibratedToken);
      assert.equal(calls.length, 2, 'the corrected cache should serve the second request');
    } finally {
      Date.now = realDateNow;
    }
  });

  it('keeps a truly near-expiry token rejected when the client clock is slow', async () => {
    const serverNow = Date.now();
    const clientNow = serverNow - 50_000;
    const token = tokenWithClaims({ iat: serverNow, exp: serverNow + 8_000 });
    const calls: Array<{ template?: string; skipCache?: boolean }> = [];
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        calls.push(options);
        return token;
      },
    };
    const realDateNow = Date.now;
    Date.now = () => clientNow;
    try {
      __setClerkInstanceForTests({ session } as never);

      assert.equal(await getClerkToken(), null);
      assert.deepEqual(calls, [
        { template: 'convex' },
        { template: 'convex', skipCache: true },
      ]);
    } finally {
      Date.now = realDateNow;
    }
  });

  it('preserves the opaque-token flat-TTL cache path', async () => {
    const calls: Array<{ template?: string; skipCache?: boolean }> = [];
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        calls.push(options);
        return 'opaque-token';
      },
    };
    __setClerkInstanceForTests({ session } as never);

    assert.equal(await getClerkToken(), 'opaque-token');
    assert.equal(await getClerkToken(), 'opaque-token');
    assert.deepEqual(calls, [{ template: 'convex' }]);
  });

  it('recalibrates after the token cache is cleared', async () => {
    const serverNow = Date.now();
    let clientNow = serverNow + 50_000;
    const token = tokenWithClaims({ iat: serverNow, exp: serverNow + 60_000 });
    const calls: Array<{ template?: string; skipCache?: boolean }> = [];
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        calls.push(options);
        return token;
      },
    };
    const realDateNow = Date.now;
    Date.now = () => clientNow;
    try {
      __setClerkInstanceForTests({ session } as never);

      assert.equal(await getClerkToken(), token);
      assert.deepEqual(calls, [
        { template: 'convex' },
        { template: 'convex', skipCache: true },
      ]);

      clearClerkTokenCache();
      clientNow += 1_000;
      assert.equal(await getClerkToken(), token);
      assert.deepEqual(calls, [
        { template: 'convex' },
        { template: 'convex', skipCache: true },
        { template: 'convex' },
        { template: 'convex', skipCache: true },
      ]);
    } finally {
      Date.now = realDateNow;
    }
  });

  it('bounds retries when the initial clock calibration refresh fails', async () => {
    const serverNow = Date.now();
    let clientNow = serverNow + 50_000;
    const token = tokenWithClaims({ iat: serverNow, exp: serverNow + 60_000 });
    const calls: Array<{ template?: string; skipCache?: boolean }> = [];
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        calls.push(options);
        return options.skipCache ? null : token;
      },
    };
    const realDateNow = Date.now;
    Date.now = () => clientNow;
    try {
      __setClerkInstanceForTests({ session } as never);

      assert.equal(await getClerkToken(), null);
      const callsAfterFailedCalibration = calls.length;
      assert.ok(callsAfterFailedCalibration > 1);

      assert.equal(await getClerkToken(), null);
      assert.equal(calls.length, callsAfterFailedCalibration + 1, 'backoff should avoid a forced refresh');

      const callsBeforeRetry = calls.length;
      clientNow += 10_000;
      assert.equal(await getClerkToken(), null);
      assert.deepEqual(calls.slice(callsBeforeRetry), [
        { template: 'convex' },
        { template: 'convex', skipCache: true },
        { skipCache: true },
      ], 'calibration should retry with a forced refresh after backoff');
    } finally {
      Date.now = realDateNow;
    }
  });

  it('rejects an issuer-expired token during an unavailable refresh on a slow client', async () => {
    const serverNow = Date.now();
    let clientNow = serverNow - 50_000;
    const calibrated = tokenWithClaims({ iat: serverNow, exp: serverNow + 60_000 });
    const issuerExpired = tokenWithClaims({ iat: serverNow, exp: serverNow + 10_000 });
    const calls: Array<{ template?: string; skipCache?: boolean }> = [];
    let refreshUnavailable = false;
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        calls.push(options);
        if (refreshUnavailable && options.skipCache) throw new Error('network');
        return refreshUnavailable ? issuerExpired : calibrated;
      },
    };
    const realDateNow = Date.now;
    Date.now = () => clientNow;
    try {
      __setClerkInstanceForTests({ session } as never);
      assert.equal(await getClerkToken(), calibrated);

      refreshUnavailable = true;
      clientNow = serverNow + 1_000;
      assert.equal(await getClerkToken(), null);
    } finally {
      Date.now = realDateNow;
    }
  });

  it('keeps an issuer-valid token during an unavailable refresh on a fast client', async () => {
    const serverNow = Date.now();
    let clientNow = serverNow + 50_000;
    const calibrated = tokenWithClaims({ iat: serverNow, exp: serverNow + 60_000 });
    const issuerValid = tokenWithClaims({ iat: serverNow, exp: serverNow + 60_000 });
    const calls: Array<{ template?: string; skipCache?: boolean }> = [];
    let refreshUnavailable = false;
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        calls.push(options);
        if (refreshUnavailable && options.skipCache) throw new Error('network');
        return refreshUnavailable ? issuerValid : calibrated;
      },
    };
    const realDateNow = Date.now;
    Date.now = () => clientNow;
    try {
      __setClerkInstanceForTests({ session } as never);
      assert.equal(await getClerkToken(), calibrated);

      refreshUnavailable = true;
      clientNow = serverNow + 100_000;
      assert.equal(await getClerkToken(), issuerValid);
    } finally {
      Date.now = realDateNow;
    }
  });

  it('recovers from failed JWT calibration when Clerk returns an opaque token', async () => {
    const serverNow = Date.now();
    let clientNow = serverNow + 50_000;
    const jwt = tokenWithClaims({ iat: serverNow, exp: serverNow + 60_000 });
    const calls: Array<{ template?: string; skipCache?: boolean }> = [];
    let returnOpaqueToken = false;
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        calls.push(options);
        if (returnOpaqueToken) return 'opaque-token';
        return options.skipCache ? null : jwt;
      },
    };
    const realDateNow = Date.now;
    Date.now = () => clientNow;
    try {
      __setClerkInstanceForTests({ session } as never);
      assert.equal(await getClerkToken(), null);

      returnOpaqueToken = true;
      clientNow += 10_000;
      assert.equal(await getClerkToken(), 'opaque-token');
      assert.deepEqual(calls, [
        { template: 'convex' },
        { template: 'convex', skipCache: true },
        { skipCache: true },
        { template: 'convex' },
      ]);

      assert.equal(await getClerkToken(), 'opaque-token');
      assert.equal(calls.length, 4, 'opaque token should use the flat-TTL cache after recovery');
    } finally {
      Date.now = realDateNow;
    }
  });

  it('fails closed for a slow client when calibration refresh fails', async () => {
    const serverNow = Date.now();
    const clientNow = serverNow - 50_000;
    const token = tokenWithClaims({ iat: serverNow, exp: serverNow + 8_000 });
    const session = {
      async getToken(options: { skipCache?: boolean } = {}) {
        return options.skipCache ? null : token;
      },
    };
    const realDateNow = Date.now;
    Date.now = () => clientNow;
    try {
      __setClerkInstanceForTests({ session } as never);
      assert.equal(await getClerkToken(), null);
    } finally {
      Date.now = realDateNow;
    }
  });

  it('rejects a fallback when Clerk switches sessions before refresh failure returns', async () => {
    const nearExpiry = tokenExpiringAt(Date.now() + 5_000);
    const replacementSession = {
      async getToken() {
        return null;
      },
    };
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        if (options.skipCache) {
          clerk.session = replacementSession;
          throw new Error('network');
        }
        return nearExpiry;
      },
    };
    const clerk: { session: typeof session | typeof replacementSession | null } = { session };
    __setClerkInstanceForTests(clerk as never);

    assert.equal(await getClerkToken(), null);
  });

  it('does not reuse a cached token after Clerk switches to another session', async () => {
    const tokenA = tokenExpiringAt(Date.now() + 60_000);
    const tokenB = tokenExpiringAt(Date.now() + 60_000);
    let sessionBCalls = 0;
    const sessionA = {
      async getToken() {
        return tokenA;
      },
    };
    const sessionB = {
      async getToken() {
        sessionBCalls += 1;
        return tokenB;
      },
    };
    const clerk: { session: typeof sessionA | typeof sessionB | null } = { session: sessionA };
    __setClerkInstanceForTests(clerk as never);

    assert.equal(await getClerkToken(), tokenA);
    clerk.session = sessionB;

    assert.equal(await getClerkToken(), tokenB);
    assert.equal(sessionBCalls, 1);
  });

  it('does not cache a fallback token', async () => {
    const originalNow = Date.now;
    let now = 10_000;
    Date.now = () => now;
    try {
      const nearExpiry = tokenExpiringAt(20_000);
      const healthy = tokenExpiringAt(100_000);
      let normalCalls = 0;
      const session = {
        async getToken(options: { skipCache?: boolean } = {}) {
          if (options.skipCache) throw new Error('network');
          normalCalls += 1;
          return normalCalls === 1 ? nearExpiry : healthy;
        },
      };
      __setClerkInstanceForTests({ session } as never);

      assert.equal(await getClerkToken(), nearExpiry);
      // Move back one millisecond so a mutant that caches the fallback would
      // pass the freshness gate; the real implementation must call Clerk.
      now -= 1;
      assert.equal(await getClerkToken(), healthy);
      assert.equal(normalCalls, 2);
    } finally {
      Date.now = originalNow;
    }
  });
});

// Sentry WORLDMONITOR-1CM (2026-11-06): the edge 401'd a burst of country-brief
// calls carrying a cached token the client still judged unexpired. premiumFetch
// replays a bearer 401 once on the token this returns.
describe('refreshClerkTokenAfterRejection', () => {
  function clerkWith(tokens: { cached: string; fresh: string }) {
    const calls: Array<{ template?: string; skipCache?: boolean }> = [];
    const session = {
      async getToken(options: { template?: string; skipCache?: boolean } = {}) {
        calls.push(options);
        return options.skipCache ? tokens.fresh : tokens.cached;
      },
    };
    __setClerkInstanceForTests({ session } as never);
    return calls;
  }

  it('returns null when Clerk hands back the refused token', async () => {
    const now = Date.now();
    const cached = tokenWithClaims({ iat: now, exp: now + 60_000 });
    const fresh = tokenWithClaims({ iat: now + 1_000, exp: now + 61_000 });
    const calls = clerkWith({ cached, fresh });
    // Calibration on the first call already forces skipCache, so serve the
    // cached token from then on to model the cache the edge refused.
    assert.equal(await getClerkToken(), fresh);
    calls.length = 0;
    assert.equal(await getClerkToken(), fresh, 'served from cache');
    assert.equal(calls.length, 0);

    assert.equal(await refreshClerkTokenAfterRejection(fresh), null,
      'Clerk handing back the same token is not a replacement');
  });

  it('forces an uncached fetch and shares it across a burst of rejections', async () => {
    const now = Date.now();
    const stale = tokenWithClaims({ iat: now - 30_000, exp: now + 30_000 });
    const fresh = tokenWithClaims({ iat: now, exp: now + 60_000 });
    let skipCacheCalls = 0;
    let first = true;
    const session = {
      async getToken(options: { skipCache?: boolean } = {}) {
        if (options.skipCache) { skipCacheCalls++; return first ? stale : fresh; }
        return stale;
      },
    };
    __setClerkInstanceForTests({ session } as never);
    // Seed the cache with `stale` (the calibration fetch returns it).
    assert.equal(await getClerkToken(), stale);
    first = false;
    skipCacheCalls = 0;

    const burst = await Promise.all(Array.from({ length: 8 }, () => refreshClerkTokenAfterRejection(stale)));

    assert.deepEqual(burst, Array(8).fill(fresh), 'every sibling gets the replacement');
    assert.equal(skipCacheCalls, 1, 'one uncached Clerk fetch for the whole burst');
    assert.equal(await getClerkToken(), fresh, 'the replacement is what the cache now serves');

    // A straggler 401 on the same refused token after the refresh settled
    // gets the cached replacement, not another Clerk round trip.
    assert.equal(await refreshClerkTokenAfterRejection(stale), fresh);
    assert.equal(skipCacheCalls, 1, 'still one uncached Clerk fetch');
  });

  it('returns null when nobody is signed in', async () => {
    __setClerkInstanceForTests(null);
    assert.equal(await refreshClerkTokenAfterRejection('anything'), null);
  });

  it('never hands back another account\'s token for a request the first account sent', async () => {
    // A signs out and B signs in while A's request is on the wire; its 401
    // arrives afterwards. Replaying A's request as B would act for B.
    const now = Date.now();
    const tokenA = tokenWithClaims({ iat: now - 30_000, exp: now + 30_000, sub: 'user_a' });
    const tokenB = tokenWithClaims({ iat: now, exp: now + 60_000, sub: 'user_b' });
    __setClerkInstanceForTests({ session: { getToken: async () => tokenB } } as never);

    assert.equal(await refreshClerkTokenAfterRejection(tokenA), null);
  });

  it('does not join a fetch that started before the rejection, nor let it re-cache the refused token', async () => {
    const now = Date.now();
    const refused = tokenWithClaims({ iat: now - 30_000, exp: now + 30_000 });
    const fresh = tokenWithClaims({ iat: now, exp: now + 60_000 });
    let releaseOld!: (token: string) => void;
    let skipCacheCalls = 0;
    const session = {
      getToken(options: { skipCache?: boolean } = {}): Promise<string> {
        if (!options.skipCache) return Promise.resolve(refused);
        skipCacheCalls++;
        // The first forced fetch belongs to the call already in flight and is
        // held open; every later one is the post-rejection refresh.
        if (skipCacheCalls === 1) return new Promise((resolve) => { releaseOld = resolve; });
        return Promise.resolve(fresh);
      },
    };
    __setClerkInstanceForTests({ session } as never);

    const older = getClerkToken();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(skipCacheCalls, 1, 'the older call is parked on its forced fetch');

    const replacement = refreshClerkTokenAfterRejection(refused);
    assert.equal(await replacement, fresh, 'the refresh fetched on its own');

    releaseOld(refused);
    await older;
    assert.equal(await getClerkToken(), fresh, 'the older call did not overwrite the cache or clock');
  });

  it('does not let an older failed calibration clear the replacement', async () => {
    const now = Date.now();
    const refused = tokenWithClaims({ iat: now - 30_000, exp: now + 30_000 });
    const fresh = tokenWithClaims({ iat: now, exp: now + 60_000 });
    let releaseOld!: (token: string | null) => void;
    let skipCacheCalls = 0;
    const session = {
      getToken(options: { skipCache?: boolean } = {}): Promise<string | null> {
        if (!options.skipCache) return Promise.resolve(refused);
        skipCacheCalls++;
        // 1: the older call's forced fetch, held open. 2: the post-rejection
        // refresh. Later: Clerk unavailable, so the older call's template
        // fallback fails too and its calibration genuinely fails.
        if (skipCacheCalls === 1) return new Promise((resolve) => { releaseOld = resolve; });
        return Promise.resolve(skipCacheCalls === 2 ? fresh : null);
      },
    };
    __setClerkInstanceForTests({ session } as never);

    const older = getClerkToken();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await refreshClerkTokenAfterRejection(refused), fresh);

    // The older call's forced fetch fails: on its own epoch that would set the
    // retry-after backoff and clear the cache.
    releaseOld(null);
    await older;
    const callsBefore = skipCacheCalls;
    assert.equal(await getClerkToken(), fresh, 'the replacement stays cached');
    assert.equal(skipCacheCalls, callsBefore, 'served from cache, no new Clerk fetch');
  });
});

describe('getClerkToken without a session', () => {
  function captureWarnings(): { messages: string[]; restore: () => void } {
    const original = console.warn;
    const messages: string[] = [];
    console.warn = (...args: unknown[]) => { messages.push(args.map(String).join(' ')); };
    return { messages, restore: () => { console.warn = original; } };
  }

  it('returns null quietly for a signed-out visitor', async () => {
    clearClerkTokenCache();
    __setClerkInstanceForTests({ session: null, user: null } as never);
    const warnings = captureWarnings();
    try {
      assert.equal(await getClerkToken(), null);
    } finally {
      warnings.restore();
    }
    assert.deepEqual(warnings.messages.filter((m) => m.includes('getClerkToken: no session')), []);
  });

  it('warns when Clerk has a user but no active session', async () => {
    clearClerkTokenCache();
    __setClerkInstanceForTests({ session: null, user: { id: 'user_1' } } as never);
    const warnings = captureWarnings();
    try {
      assert.equal(await getClerkToken(), null);
    } finally {
      warnings.restore();
    }
    assert.deepEqual(
      warnings.messages.filter((m) => m.includes('getClerkToken: no session')),
      ['[clerk] getClerkToken: no session (clerkInstance=true, user=true)'],
    );
  });
});
