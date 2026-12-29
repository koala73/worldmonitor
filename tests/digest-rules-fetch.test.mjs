// The digest cron fetches every user's rules from the Convex relay once per
// tick. A single attempt meant a few seconds of Convex unreachability
// (2026-12-08 14:33Z, `fetch failed`) cost the whole 30-minute tick and
// painted Railway red. These tests pin the bounded retry and the cases that
// must still fail fast.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fetchDigestRules } from '../scripts/lib/digest-rules-fetch.mjs';

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function networkError(code) {
  const err = new TypeError('fetch failed');
  err.cause = Object.assign(new Error(code), { code });
  return err;
}

function harness(steps) {
  const calls = [];
  const sleeps = [];
  const logs = [];
  return {
    calls,
    sleeps,
    logs,
    deps: {
      url: 'https://relay.example/relay/digest-rules',
      secret: 's3cret',
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        const step = steps[calls.length - 1];
        if (step instanceof Error) throw step;
        return step;
      },
      sleep: async (ms) => { sleeps.push(ms); },
      log: (msg) => { logs.push(msg); },
    },
  };
}

describe('fetchDigestRules', () => {
  it('returns rules on the first successful attempt with auth and UA headers', async () => {
    const h = harness([jsonResponse(200, [{ userId: 'u1' }])]);
    const out = await fetchDigestRules(h.deps);
    assert.deepEqual(out, { ok: true, rules: [{ userId: 'u1' }] });
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].init.headers.Authorization, 'Bearer s3cret');
    assert.match(h.calls[0].init.headers['User-Agent'], /worldmonitor-digest/);
    assert.ok(h.calls[0].init.signal, 'each attempt carries a timeout signal');
    assert.deepEqual(h.sleeps, []);
  });

  it('retries a transient network failure and succeeds (the 2026-12-08 crash)', async () => {
    const h = harness([networkError('ECONNRESET'), jsonResponse(200, [])]);
    const out = await fetchDigestRules(h.deps);
    assert.deepEqual(out, { ok: true, rules: [] });
    assert.equal(h.calls.length, 2);
    assert.equal(h.sleeps.length, 1);
    assert.match(h.logs[0], /attempt 1\/\d+.*fetch failed.*ECONNRESET/);
  });

  it('retries 5xx and 429 responses', async () => {
    const h = harness([jsonResponse(502, {}), jsonResponse(429, {}), jsonResponse(200, [{ userId: 'u2' }])]);
    const out = await fetchDigestRules(h.deps);
    assert.deepEqual(out, { ok: true, rules: [{ userId: 'u2' }] });
    assert.equal(h.calls.length, 3);
    assert.ok(h.sleeps[1] > h.sleeps[0], 'backoff grows between attempts');
  });

  it('does not retry a 401 and reports the http status', async () => {
    const h = harness([jsonResponse(401, {}), jsonResponse(200, [])]);
    const out = await fetchDigestRules(h.deps);
    assert.deepEqual(out, { ok: false, errorReason: 'fetch_rules_http_401' });
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.sleeps, []);
  });

  it('gives up after the attempt budget with the last network error and its cause code', async () => {
    const h = harness([networkError('ETIMEDOUT'), networkError('ETIMEDOUT'), networkError('ECONNREFUSED'), jsonResponse(200, [])]);
    const out = await fetchDigestRules({ ...h.deps, attempts: 3 });
    assert.deepEqual(out, { ok: false, errorReason: 'fetch_rules_failed:fetch failed (ECONNREFUSED)' });
    assert.equal(h.calls.length, 3);
    assert.equal(h.sleeps.length, 2, 'no sleep after the final attempt');
  });

  it('gives up after the attempt budget on persistent 5xx with the http status', async () => {
    const h = harness([jsonResponse(503, {}), jsonResponse(503, {})]);
    const out = await fetchDigestRules({ ...h.deps, attempts: 2 });
    assert.deepEqual(out, { ok: false, errorReason: 'fetch_rules_http_503' });
  });
});
