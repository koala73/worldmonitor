// callLLM's deadlineAt promises that no provider starts once the caller's
// deadline has passed (#11480). These tests drive the real chain with fetch
// stubbed and read which hosts it reached.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { callLLM } = require('../scripts/lib/llm-chain.cjs');

const ENV_KEYS = ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OLLAMA_API_URL', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'];
const originalEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
const originalConsole = { log: console.log, warn: console.warn };

/**
 * The `hang` hosts wait until their attempt's timeout aborts them; Anthropic
 * otherwise answers.
 * `wallClockLagMs` sets how far Date.now still trails the deadline when that
 * abort fires, which libuv's cached loop time allows on a busy event loop.
 */
function stubProviders({ deadlineAt, wallClockLagMs = null, hang = ['openrouter.ai'] }) {
  const hosts = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    hosts.push(url.host);
    if (hang.includes(url.host)) {
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => {
        if (wallClockLagMs !== null) Date.now = () => deadlineAt - wallClockLagMs;
        reject(init.signal.reason);
      }));
    }
    return new Response(JSON.stringify({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude',
      content: [{ type: 'text', text: 'direct answer' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 2 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return hosts;
}

describe('llm-chain deadlineAt', () => {
  beforeEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    console.log = () => {}; console.warn = () => {};
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    Object.assign(console, originalConsole);
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('starts no provider after an attempt is cut off at the deadline, even when the wall clock lags', async () => {
    const deadlineAt = Date.now() + 40;
    const hosts = stubProviders({ deadlineAt, wallClockLagMs: 1 });
    const reasons = [];
    const onAttempt = ({ reason }) => reasons.push(reason);
    const out = await callLLM('sys', 'user', { deadlineAt, allowedProviders: ['openrouter', 'anthropic'], onAttempt });
    assert.equal(out, null);
    assert.deepEqual(hosts, ['openrouter.ai']);
    assert.deepEqual(reasons, ['deadline']);
  });

  it('stops the chain when the deadline cap applied inside the Anthropic call cuts it off', async () => {
    // The chain's first clock read leaves 100 ms; the SDK import then uses
    // 30 ms, so only callAnthropic's own cap holds the request to the deadline.
    const base = originalNow();
    let reads = 0;
    Date.now = () => (reads++ === 0 ? base : base + 30);
    const hosts = stubProviders({ deadlineAt: base + 100, hang: ['api.anthropic.com', 'openrouter.ai'] });
    const reasons = [];
    const onAttempt = ({ reason }) => reasons.push(reason);
    const out = await callLLM('sys', 'user', { deadlineAt: base + 100, timeoutMs: 90, allowedProviders: ['anthropic', 'openrouter'], onAttempt });
    assert.equal(out, null);
    assert.deepEqual(hosts, ['api.anthropic.com']);
    assert.deepEqual(reasons, ['deadline']);
  });

  it('still falls back when an attempt times out on its own timeout before the deadline', async () => {
    const deadlineAt = Date.now() + 5_000;
    const hosts = stubProviders({ deadlineAt });
    const reasons = [];
    const onAttempt = ({ reason }) => reasons.push(reason);
    const out = await callLLM('sys', 'user', { deadlineAt, timeoutMs: 40, allowedProviders: ['openrouter', 'anthropic'], onAttempt });
    assert.equal(out, 'direct answer');
    assert.deepEqual(hosts, ['openrouter.ai', 'api.anthropic.com']);
    assert.deepEqual(reasons, ['timeout', undefined]);
  });
});
