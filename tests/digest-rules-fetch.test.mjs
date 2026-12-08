import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { fetchDigestRules } from '../scripts/lib/digest-rules-fetch.mjs';

const URL_ = 'https://relay.example/relay/digest-rules';

function scripted(steps) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step instanceof Error) throw step;
    if (step.bodyError) {
      // Headers arrive, then the connection drops mid-body.
      const body = new ReadableStream({ start(controller) { controller.error(step.bodyError); } });
      return new Response(body, { status: step.status });
    }
    return new Response(JSON.stringify(step.body ?? []), { status: step.status });
  };
  return { calls, fetchImpl };
}

const noSleep = async () => {};

describe('fetchDigestRules', () => {
  it('retries a transient network failure instead of failing the run (2026-12-08 14:33 UTC)', async () => {
    const { calls, fetchImpl } = scripted([new TypeError('fetch failed'), { status: 200, body: [{ id: 'r1' }] }]);
    const res = await fetchDigestRules({ url: URL_, secret: 's', fetchImpl, sleep: noSleep });
    assert.equal(res.ok, true);
    assert.deepEqual(res.rules, [{ id: 'r1' }]);
    assert.equal(calls.length, 2);
  });

  it('retries when the body read fails after the headers arrived', async () => {
    const { calls, fetchImpl } = scripted([
      { status: 200, bodyError: new TypeError('terminated') },
      { status: 200, body: [{ id: 'r2' }] },
    ]);
    const res = await fetchDigestRules({ url: URL_, secret: 's', fetchImpl, sleep: noSleep });
    assert.deepEqual(res.rules, [{ id: 'r2' }]);
    assert.equal(calls.length, 2);
  });

  it('throws the body error after the final attempt', async () => {
    const { calls, fetchImpl } = scripted([{ status: 200, bodyError: new TypeError('terminated') }]);
    await assert.rejects(fetchDigestRules({ url: URL_, secret: 's', fetchImpl, sleep: noSleep }), /terminated/);
    assert.equal(calls.length, 3);
  });

  it('retries a 5xx and returns the later success', async () => {
    const { calls, fetchImpl } = scripted([{ status: 503 }, { status: 502 }, { status: 200 }]);
    const res = await fetchDigestRules({ url: URL_, secret: 's', fetchImpl, sleep: noSleep });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 3);
  });

  it('does not retry a 4xx: auth failures stay loud (#8215)', async () => {
    const { calls, fetchImpl } = scripted([{ status: 401 }, { status: 200 }]);
    const res = await fetchDigestRules({ url: URL_, secret: 's', fetchImpl, sleep: noSleep });
    assert.equal(res.status, 401);
    assert.equal(calls.length, 1);
  });

  it('throws the last network error after the final attempt', async () => {
    const { calls, fetchImpl } = scripted([new TypeError('fetch failed')]);
    await assert.rejects(
      fetchDigestRules({ url: URL_, secret: 's', fetchImpl, sleep: noSleep }),
      /fetch failed/,
    );
    assert.equal(calls.length, 3);
  });

  it('returns the last 5xx response after the final attempt', async () => {
    const { calls, fetchImpl } = scripted([{ status: 500 }]);
    const res = await fetchDigestRules({ url: URL_, secret: 's', fetchImpl, sleep: noSleep });
    assert.equal(res.status, 500);
    assert.equal(calls.length, 3);
  });

  it('sends the relay bearer token and a User-Agent on every attempt', async () => {
    const { calls, fetchImpl } = scripted([new TypeError('fetch failed'), { status: 200 }]);
    await fetchDigestRules({ url: URL_, secret: 'sekret', fetchImpl, sleep: noSleep });
    for (const { url, init } of calls) {
      assert.equal(url, URL_);
      assert.equal(init.headers.Authorization, 'Bearer sekret');
      assert.match(init.headers['User-Agent'], /worldmonitor-digest/);
      assert.ok(init.signal instanceof AbortSignal);
    }
  });
});
