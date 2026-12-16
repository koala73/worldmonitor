import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractConvexErrorKind, readConvexErrorNumber } from '../api/_convex-error.js';

describe('extractConvexErrorKind — Convex client error → kind', () => {
  describe('structured-data path (preferred — server throws ConvexError({ kind, ... }))', () => {
    it('reads CONFLICT from err.data.kind', () => {
      const err = Object.assign(new Error('[Request ID: abc] Server Error'), {
        data: { kind: 'CONFLICT', actualSyncVersion: 13 },
      });
      assert.equal(extractConvexErrorKind(err, err.message), 'CONFLICT');
    });

    it('reads BLOB_TOO_LARGE from err.data.kind even when message is generic', () => {
      const err = Object.assign(new Error('[Request ID: xyz] Server Error'), {
        data: { kind: 'BLOB_TOO_LARGE', size: 9999, max: 8192 },
      });
      assert.equal(extractConvexErrorKind(err, err.message), 'BLOB_TOO_LARGE');
    });

    it('reads UNAUTHENTICATED from err.data.kind', () => {
      const err = Object.assign(new Error('[Request ID: q] Server Error'), {
        data: { kind: 'UNAUTHENTICATED' },
      });
      assert.equal(extractConvexErrorKind(err, err.message), 'UNAUTHENTICATED');
    });

    it('returns the kind verbatim for forward-compat new kinds (BAD_REQUEST etc.)', () => {
      const err = Object.assign(new Error('Server Error'), {
        data: { kind: 'NEW_KIND_NOT_YET_HANDLED' },
      });
      assert.equal(extractConvexErrorKind(err, err.message), 'NEW_KIND_NOT_YET_HANDLED');
    });
  });

  describe('Convex platform 503 — ServiceUnavailable JSON body', () => {
    it('detects SERVICE_UNAVAILABLE from the {"code":"ServiceUnavailable"} JSON shape', () => {
      // Convex's HTTP runtime returns a JSON body when the deployment is briefly
      // unreachable; the SDK surfaces it as `Error('{"code":"ServiceUnavailable",...}')`
      // with `.data === undefined` (it's transport-layer, not a ConvexError).
      const err = new Error('{"code":"ServiceUnavailable","message":"Service temporarily unavailable"}');
      assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE');
    });

    it('detects SERVICE_UNAVAILABLE even when the JSON has additional fields', () => {
      const err = new Error('{"code":"ServiceUnavailable","message":"Try again later","retryAfterMs":5000}');
      assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE');
    });

    it('does NOT match the loose phrase "service unavailable" without the JSON code field', () => {
      // Defensive: the detector keys off the exact JSON-shape `"code":"ServiceUnavailable"`,
      // not the prose. Prevents matching some unrelated upstream that happens to
      // include the words "service unavailable" in a free-form error message.
      const err = new Error('Network error: service unavailable, try again');
      assert.equal(extractConvexErrorKind(err, err.message), null);
    });

    it('structured-data path still wins over SERVICE_UNAVAILABLE substring (forward-compat)', () => {
      // If a future ConvexError sets data.kind explicitly AND the message
      // happens to contain the JSON code (very unlikely but defensive),
      // the structured kind takes precedence.
      const err = Object.assign(new Error('{"code":"ServiceUnavailable","message":"x"}'), {
        data: { kind: 'CONFLICT' },
      });
      assert.equal(extractConvexErrorKind(err, err.message), 'CONFLICT');
    });
  });

  describe('Convex platform 401 — Unauthenticated JSON body (OIDC token verification failure)', () => {
    it('detects UNAUTHENTICATED from the {"code":"Unauthenticated"} JSON shape', () => {
      // WORLDMONITOR-PG: when Clerk's OIDC token fails Convex's own
      // verification (token expired between our edge's
      // `validateBearerToken` and Convex's check, or Clerk JWKS rotated),
      // the SDK surfaces a JSON body
      //   `{"code":"Unauthenticated","message":"Could not verify OIDC token claim..."}`
      // The mixed-case `"Unauthenticated"` doesn't match the uppercase
      // legacy substring check, so without the JSON-shape detector this
      // fell into the generic 500 bucket. Map to UNAUTHENTICATED so the
      // edge handler returns 401 and tags as `convex_auth_drift`.
      const err = new Error('{"code":"Unauthenticated","message":"Could not verify OIDC token claim. Check that the token signature is valid and the token hasn\'t expired."}');
      assert.equal(extractConvexErrorKind(err, err.message), 'UNAUTHENTICATED');
    });

    it('detects UNAUTHENTICATED even when the JSON has additional fields', () => {
      const err = new Error('{"code":"Unauthenticated","message":"Token expired","reason":"jwks_rotation"}');
      assert.equal(extractConvexErrorKind(err, err.message), 'UNAUTHENTICATED');
    });

    it('does NOT match the loose phrase "unauthenticated" without the JSON code field', () => {
      // Defensive: the detector keys off the exact JSON-shape `"code":"Unauthenticated"`,
      // not the prose. Prevents matching some unrelated upstream that happens to
      // include the lowercase word in a free-form error message.
      const err = new Error('Network error: user is unauthenticated, please retry');
      assert.equal(extractConvexErrorKind(err, err.message), null);
    });

    it('structured-data path still wins over JSON-shape Unauthenticated (forward-compat)', () => {
      const err = Object.assign(new Error('{"code":"Unauthenticated","message":"x"}'), {
        data: { kind: 'CONFLICT' },
      });
      assert.equal(extractConvexErrorKind(err, err.message), 'CONFLICT');
    });
  });

  describe('Convex auth provider discovery failure — AuthProviderDiscoveryFailed JSON body (WORLDMONITOR-1M7)', () => {
    it('detects SERVICE_UNAVAILABLE when Convex cannot reach the Clerk discovery document', () => {
      // Convex fetches Clerk's OIDC discovery document to verify the token. When
      // that fetch fails the token was never judged, so this is an outage to
      // retry, not a 401. The upstream body is embedded in the message: here its
      // "409 Conflict" must not read as a preferences CONFLICT.
      const err = new Error('{"code":"AuthProviderDiscoveryFailed","message":"Auth provider discovery of https://clerk.example.test failed: 409 Conflict {\\"title\\":\\"Error 1001: DNS resolution error\\"}"}');
      assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE');
    });

    it('wins over legacy kind words inside the embedded upstream body', () => {
      const err = new Error('{"code":"AuthProviderDiscoveryFailed","message":"failed: 409 CONFLICT UNAUTHENTICATED"}');
      assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE');
    });

    it('does NOT match the phrase without the JSON code field', () => {
      const err = new Error('auth provider discovery failed');
      assert.equal(extractConvexErrorKind(err, err.message), null);
    });
  });

  describe('Convex platform 500 — InternalServerError JSON body (transient runtime failure)', () => {
    it('detects SERVICE_UNAVAILABLE from the {"code":"InternalServerError"} JSON shape', () => {
      // WORLDMONITOR-PG/PH: Convex runtime occasionally surfaces
      //   `{"code":"InternalServerError","message":"Your request couldn't
      //     be completed. Try again later."}`
      // when an action / mutation fails internally. Same retry-with-backoff
      // remediation as ServiceUnavailable, so we map to SERVICE_UNAVAILABLE
      // → 503 + Retry-After. Sentry's `error_shape` classifier still
      // discriminates these two cases via its own msg pattern.
      const err = new Error('{"code":"InternalServerError","message":"Your request couldn\'t be completed. Try again later."}');
      assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE');
    });

    it('does NOT match the loose phrase "internal server error" without the JSON code field', () => {
      // Defensive: detector keys off the exact JSON shape, not free-form
      // prose, so unrelated upstreams that mention the words don't get
      // bucketed together.
      const err = new Error('upstream returned an internal server error, retrying');
      assert.equal(extractConvexErrorKind(err, err.message), null);
    });

    it('structured-data path still wins over JSON-shape InternalServerError (forward-compat)', () => {
      const err = Object.assign(new Error('{"code":"InternalServerError","message":"x"}'), {
        data: { kind: 'CONFLICT' },
      });
      assert.equal(extractConvexErrorKind(err, err.message), 'CONFLICT');
    });
  });

  describe('Convex platform worker saturation — WorkerOverloaded JSON body (WORLDMONITOR-PG)', () => {
    it('detects SERVICE_UNAVAILABLE from the {"code":"WorkerOverloaded"} JSON shape', () => {
      // Convex runtime surfaces
      //   `{"code":"WorkerOverloaded","message":"There are no available
      //     workers to process the request"}`
      // when the deployment briefly has no free function workers. Same
      // retry-with-backoff remediation as ServiceUnavailable/InternalServerError,
      // so we map to SERVICE_UNAVAILABLE → 503 + Retry-After instead of a 500.
      const err = new Error('{"code":"WorkerOverloaded","message":"There are no available workers to process the request"}');
      assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE');
    });

    it('does NOT match the loose phrase "no available workers" without the JSON code field', () => {
      // Defensive: detector keys off the exact JSON shape, not free-form prose.
      const err = new Error('the pool reported no available workers, backing off');
      assert.equal(extractConvexErrorKind(err, err.message), null);
    });

    it('tolerates optional whitespace after the colon ("code": "WorkerOverloaded")', () => {
      // The whole platform-code family is matched whitespace-tolerantly so a
      // body re-serialized by an intermediary (`"code": "X"`) still classifies.
      // Convex emits no-space today; this locks in the defensive behaviour.
      const err = new Error('{"code": "WorkerOverloaded", "message": "There are no available workers to process the request"}');
      assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE');
    });

    it('structured-data path still wins over JSON-shape WorkerOverloaded (forward-compat)', () => {
      const err = Object.assign(new Error('{"code":"WorkerOverloaded","message":"x"}'), {
        data: { kind: 'CONFLICT' },
      });
      assert.equal(extractConvexErrorKind(err, err.message), 'CONFLICT');
    });
  });

  describe('Vercel edge transient — "Network connection lost." (WORLDMONITOR-QE)', () => {
    it('detects SERVICE_UNAVAILABLE from the exact "Network connection lost." shape', () => {
      // Vercel/Cloudflare edge runtime surface this when the upstream socket
      // is reset mid-request from inside `ConvexHttpClient`'s inner fetch.
      // Same retry-with-backoff remediation as ServiceUnavailable — without
      // this match, the catch falls to the 'unknown' bucket at error level
      // instead of 503 + Retry-After (WORLDMONITOR-QE: 2 events / 2 users).
      const err = new Error('Network connection lost.');
      assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE');
    });

    it('is case-insensitive (matches mid-message variants)', () => {
      const err = new Error('TypeError: network connection LOST during fetch');
      assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE');
    });

    it('does NOT match unrelated "network" mentions', () => {
      // Defensive: detector keys off the exact phrase, not loose "network"
      // mentions, so generic transport prose isn't incorrectly bucketed.
      const err = new Error('Network error: connection refused');
      assert.equal(extractConvexErrorKind(err, err.message), null);
    });

    it('structured-data path still wins over "Network connection lost" substring (forward-compat)', () => {
      const err = Object.assign(new Error('Network connection lost.'), {
        data: { kind: 'CONFLICT', actualSyncVersion: 7 },
      });
      assert.equal(extractConvexErrorKind(err, err.message), 'CONFLICT');
    });
  });

  describe('Cloudflare edge error 520-527 fronting Convex (WORLDMONITOR-PG)', () => {
    it('detects SERVICE_UNAVAILABLE from the "error code: 520" Cloudflare body', () => {
      // Cloudflare returns a text/HTML body containing `error code: 52x` when
      // the origin misbehaves; the Convex HTTP client surfaces it as
      // `Error('error code: 520...')` with `.data === undefined`. Without this
      // match it fell to the 'unknown' bucket at error level instead of
      // 503 + Retry-After (WORLDMONITOR-PG: 10 events / 8 users).
      const err = new Error('error code: 520');
      assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE');
    });

    it('matches the whole 520-527 Cloudflare range', () => {
      for (const code of [520, 521, 522, 523, 524, 525, 526, 527]) {
        const err = new Error(`<html><body>error code: ${code}</body></html>`);
        assert.equal(
          extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE',
          `expected SERVICE_UNAVAILABLE for Cloudflare ${code}`,
        );
      }
    });

    it('detects the 502 and 1001 bodies Cloudflare returned for the Convex host (WORLDMONITOR-PG)', () => {
      for (const code of [502, 1001]) {
        const err = new Error(`error code: ${code}\n`);
        assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE', `code ${code}`);
      }
    });

    it('does NOT match outage text inside a field name that Convex rejected', () => {
      // convexToJson repeats the caller's field name in its error. That save is
      // invalid for good, so it must not be answered with a retryable 503.
      for (const name of ['error code: 502', 'error code: 1001', '"code":"AuthProviderDiscoveryFailed"']) {
        const err = new Error(`Field name $${name} starts with a '$', which is reserved.`);
        assert.equal(extractConvexErrorKind(err, err.message), null, name);
      }
    });

    it('does NOT match non-Cloudflare codes (519/528/error code: 500)', () => {
      // Defensive: only the real Cloudflare 520-527 range is transient-transport.
      for (const code of [500, 503, 519, 528, 530]) {
        const err = new Error(`error code: ${code}`);
        assert.equal(
          extractConvexErrorKind(err, err.message), null,
          `expected null (no Cloudflare match) for code ${code}`,
        );
      }
    });

    it('structured-data path still wins over "error code: 52x" substring (forward-compat)', () => {
      const err = Object.assign(new Error('error code: 522'), {
        data: { kind: 'CONFLICT', actualSyncVersion: 3 },
      });
      assert.equal(extractConvexErrorKind(err, err.message), 'CONFLICT');
    });
  });

  describe('Convex response-body JSON parse failure — truncated/corrupt body (WORLDMONITOR-YV)', () => {
    it('detects SERVICE_UNAVAILABLE from a JSON.parse SyntaxError (truncated body)', () => {
      // The Convex HTTP client's `response.json()` throws a raw SyntaxError
      // when the response body is truncated mid-transfer (connection dropped
      // after headers). `.data` is undefined — the request never yielded a
      // parseable Convex response. Same transient retry-with-back-off
      // remediation as the platform 503; without this match the catch fell
      // to the 'unknown' bucket at error level and returned a hard 500
      // (WORLDMONITOR-YV: `Unterminated string in JSON at position 12997`).
      const err = new SyntaxError('Unterminated string in JSON at position 12997 (line 1 column 12998)');
      assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE');
    });

    it('covers the other V8 JSON.parse shapes (end-of-input, invalid-JSON snippet)', () => {
      const shapes = [
        'Unexpected end of JSON input',
        `Unexpected token '<', "<html><bod"... is not valid JSON`,
        'Expected \',\' or \'}\' after property value in JSON at position 42',
      ];
      for (const msg of shapes) {
        const err = new SyntaxError(msg);
        assert.equal(
          extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE',
          `expected SERVICE_UNAVAILABLE for: ${msg}`,
        );
      }
    });

    it('does NOT match a plain Error whose message merely mentions JSON (name gate)', () => {
      // The detector keys on err.name === 'SyntaxError' so free-form server
      // prose about JSON is not mis-bucketed as a transport failure.
      const err = new Error('Unterminated string in JSON at position 5');
      assert.equal(extractConvexErrorKind(err, err.message), null);
    });

    it('does NOT match a SyntaxError without JSON in the message', () => {
      const err = new SyntaxError('Invalid regular expression: missing /');
      assert.equal(extractConvexErrorKind(err, err.message), null);
    });

    it('structured-data path still wins over a JSON-parse-shaped message (forward-compat)', () => {
      const err = Object.assign(new SyntaxError('Unexpected end of JSON input'), {
        data: { kind: 'CONFLICT' },
      });
      assert.equal(extractConvexErrorKind(err, err.message), 'CONFLICT');
    });
  });

  describe('legacy substring-match fallback (string-data ConvexError that arrived without errorData)', () => {
    it('matches CONFLICT in the message', () => {
      const err = new Error('CONFLICT');
      assert.equal(extractConvexErrorKind(err, err.message), 'CONFLICT');
    });

    it('matches BLOB_TOO_LARGE substring in the message', () => {
      const err = new Error('BLOB_TOO_LARGE: 9999 > 8192');
      assert.equal(extractConvexErrorKind(err, err.message), 'BLOB_TOO_LARGE');
    });

    it('matches UNAUTHENTICATED in the message', () => {
      const err = new Error('UNAUTHENTICATED');
      assert.equal(extractConvexErrorKind(err, err.message), 'UNAUTHENTICATED');
    });

    it('maps opaque Convex request-id server errors to SERVICE_UNAVAILABLE', () => {
      // Convex generic platform/internal 5xx wrapper carries no JSON `code`
      // field, but it has the same transient retry profile as the classified
      // platform 5xx shapes above. Map it to SERVICE_UNAVAILABLE so callers
      // return 503 + Retry-After instead of a hard 500.
      const hits = [
        '[Request ID: 9fee2a2bfa791253] Server Error',
        '[Request ID: ABCdef_123-456] Server Error',
      ];
      for (const msg of hits) {
        const err = new Error(msg);
        assert.equal(extractConvexErrorKind(err, err.message), 'SERVICE_UNAVAILABLE');
      }
    });

    it('does NOT match partial or decorated request-id server error variants', () => {
      const misses = [
        '[Request ID: 9fee2a2bfa791253] Server Error: extra details',
        'prefix [Request ID: 9fee2a2bfa791253] Server Error',
        '[Request ID: ] Server Error',
      ];
      for (const msg of misses) {
        const err = new Error(msg);
        assert.equal(
          extractConvexErrorKind(err, err.message), null,
          `expected null for: ${msg}`,
        );
      }
    });
  });

  describe('precedence — structured-data wins over message-substring', () => {
    it('reads .data.kind even if the message contains a different token', () => {
      // Defensive: if a future ConvexError both sets data.kind AND the
      // message string accidentally contains "CONFLICT", structured wins.
      const err = Object.assign(new Error('[Request ID: x] Server Error mentioning CONFLICT'), {
        data: { kind: 'BLOB_TOO_LARGE', size: 9999, max: 8192 },
      });
      assert.equal(extractConvexErrorKind(err, err.message), 'BLOB_TOO_LARGE');
    });
  });

  describe('null returns', () => {
    it('returns null for an unrelated error', () => {
      const err = new Error('TypeError: Failed to fetch');
      assert.equal(extractConvexErrorKind(err, err.message), null);
    });

    it('returns null for err.data without a kind field', () => {
      const err = Object.assign(new Error('msg'), { data: { other: 'x' } });
      assert.equal(extractConvexErrorKind(err, err.message), null);
    });

    it('returns null for non-string kind (e.g. number)', () => {
      const err = Object.assign(new Error('msg'), { data: { kind: 42 } });
      assert.equal(extractConvexErrorKind(err, err.message), null);
    });
  });
});

describe('readConvexErrorNumber — type-guarded numeric field reader', () => {
  it('reads a numeric actualSyncVersion', () => {
    const err = Object.assign(new Error(), { data: { kind: 'CONFLICT', actualSyncVersion: 13 } });
    assert.equal(readConvexErrorNumber(err, 'actualSyncVersion'), 13);
  });

  it('returns undefined for missing fields', () => {
    const err = Object.assign(new Error(), { data: { kind: 'CONFLICT' } });
    assert.equal(readConvexErrorNumber(err, 'actualSyncVersion'), undefined);
  });

  it('returns undefined for non-numeric values (string)', () => {
    // Defensive: prevents a malformed ConvexError(`{ actualSyncVersion: "13" }`)
    // from leaking a string into our 409 response body.
    const err = Object.assign(new Error(), { data: { actualSyncVersion: '13' } });
    assert.equal(readConvexErrorNumber(err, 'actualSyncVersion'), undefined);
  });

  it('returns undefined for null/undefined data', () => {
    assert.equal(readConvexErrorNumber(new Error('no data'), 'actualSyncVersion'), undefined);
    assert.equal(readConvexErrorNumber(undefined, 'actualSyncVersion'), undefined);
  });

  it('preserves zero (a valid number)', () => {
    const err = Object.assign(new Error(), { data: { actualSyncVersion: 0 } });
    assert.equal(readConvexErrorNumber(err, 'actualSyncVersion'), 0);
  });
});
