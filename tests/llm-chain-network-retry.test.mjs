// callLLM's networkRetryDelaysMs retries an attempt that got no HTTP response
// at all (DNS, refused, reset). On 2026-12-11 the digest-notifications
// container lost egress in three 30-70 s bursts and every brief LLM call in
// them failed with a bare "fetch failed". These tests drive the real chain
// with fetch stubbed.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { callLLM } = require('../scripts/lib/llm-chain.cjs');

const ENV_KEYS = ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OLLAMA_API_URL', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'];
const originalEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const originalFetch = globalThis.fetch;
const originalConsole = { log: console.log, warn: console.warn };

function networkError(code) {
  const cause = Object.assign(new Error(`connect ${code} 1.2.3.4:443`), { code });
  return new TypeError('fetch failed', { cause });
}

function okResponse(text = 'answer') {
  return new Response(JSON.stringify({
    choices: [{ message: { content: text }, finish_reason: 'stop' }],
    usage: { total_tokens: 5, prompt_tokens: 3, completion_tokens: 2 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function anthropicResponse(text = 'answer') {
  return new Response(JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude',
    content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 2 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** Each fetch call takes the next outcome: an Error is thrown, a Response returned. */
function stubFetch(outcomes) {
  const calls = [];
  globalThis.fetch = async (input) => {
    calls.push(String(input));
    const next = outcomes[Math.min(calls.length - 1, outcomes.length - 1)];
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next() : next;
  };
  return calls;
}

const OPTS = { allowedProviders: ['openrouter'], networkRetryDelaysMs: [1, 1, 1] };

describe('llm-chain network retry', () => {
  let warnings;
  beforeEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    warnings = [];
    console.log = () => {};
    console.warn = (...args) => warnings.push(args.join(' '));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.assign(console, originalConsole);
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('retries a connection failure and returns the answer once the network is back', async () => {
    const calls = stubFetch([networkError('ECONNRESET'), networkError('EAI_AGAIN'), () => okResponse('recovered')]);
    const attempts = [];
    const out = await callLLM('sys', 'user', { ...OPTS, onAttempt: (a) => attempts.push(a) });
    assert.equal(out, 'recovered');
    assert.equal(calls.length, 3);
    // One provider attempt, recorded once, as a success.
    assert.deepEqual(attempts, [{ provider: 'openrouter', ok: true, reason: undefined }]);
  });

  it('logs the underlying error code, not only "fetch failed"', async () => {
    stubFetch([networkError('ECONNRESET'), () => okResponse()]);
    await callLLM('sys', 'user', OPTS);
    assert.ok(warnings.some((w) => w.includes('ECONNRESET')), warnings.join('\n'));
  });

  it('logs the error code on the final failure too', async () => {
    stubFetch([networkError('ENOTFOUND')]);
    const out = await callLLM('sys', 'user', { allowedProviders: ['openrouter'] });
    assert.equal(out, null);
    assert.ok(warnings.some((w) => w.includes('fetch failed') && w.includes('ENOTFOUND')), warnings.join('\n'));
  });

  it('gives up after the last delay and records fetch_error', async () => {
    const calls = stubFetch([networkError('ECONNREFUSED')]);
    const attempts = [];
    const out = await callLLM('sys', 'user', { ...OPTS, onAttempt: (a) => attempts.push(a) });
    assert.equal(out, null);
    assert.equal(calls.length, 4);
    assert.deepEqual(attempts, [{ provider: 'openrouter', ok: false, reason: 'fetch_error' }]);
  });

  it('does not retry without networkRetryDelaysMs', async () => {
    const calls = stubFetch([networkError('ECONNRESET'), () => okResponse()]);
    const out = await callLLM('sys', 'user', { allowedProviders: ['openrouter'] });
    assert.equal(out, null);
    assert.equal(calls.length, 1);
  });

  it('does not retry an HTTP error response', async () => {
    const calls = stubFetch([() => new Response('upstream', { status: 502 }), () => okResponse()]);
    const out = await callLLM('sys', 'user', OPTS);
    assert.equal(out, null);
    assert.equal(calls.length, 1);
  });

  it('does not retry an unparseable 200 response', async () => {
    const calls = stubFetch([() => new Response('not json', { status: 200 }), () => okResponse()]);
    const out = await callLLM('sys', 'user', OPTS);
    assert.equal(out, null);
    assert.equal(calls.length, 1);
  });

  it('does not retry a connection timeout', async () => {
    // Undici wraps a connect timeout in the same TypeError('fetch failed').
    const calls = stubFetch([networkError('UND_ERR_CONNECT_TIMEOUT'), () => okResponse()]);
    const out = await callLLM('sys', 'user', OPTS);
    assert.equal(out, null);
    assert.equal(calls.length, 1);
  });

  it('retries an Anthropic SDK connection error', async () => {
    // The SDK wraps the fetch failure in APIConnectionError, whose `name` is
    // plain 'Error', so only class identity recognises it.
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    const calls = stubFetch([networkError('ECONNRESET'), () => anthropicResponse('anthropic recovered')]);
    const out = await callLLM('sys', 'user', { allowedProviders: ['anthropic'], networkRetryDelaysMs: [1] });
    assert.equal(out, 'anthropic recovered');
    assert.equal(calls.length, 2);
  });

  it('does not retry an Anthropic SDK connection timeout', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    const calls = stubFetch([networkError('UND_ERR_CONNECT_TIMEOUT'), () => anthropicResponse()]);
    const out = await callLLM('sys', 'user', { allowedProviders: ['anthropic'], networkRetryDelaysMs: [1] });
    assert.equal(out, null);
    assert.equal(calls.length, 1);
  });

  it('records the deadline when a retry wait ends after it', async () => {
    // A busy event loop can wake the retry timer after deadlineAt.
    const deadlineAt = Date.now() + 200;
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 50 ? 260 : ms, ...rest);
    const calls = stubFetch([networkError('ECONNRESET'), () => okResponse()]);
    const attempts = [];
    let out;
    try {
      out = await callLLM('sys', 'user', {
        allowedProviders: ['openrouter', 'openrouter-free-backup'], networkRetryDelaysMs: [50], deadlineAt,
        onAttempt: (a) => attempts.push(a),
      });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    assert.equal(out, null);
    assert.equal(calls.length, 1);
    assert.deepEqual(attempts, [{ provider: 'openrouter', ok: false, reason: 'deadline' }]);
  });

  it('does not wait past deadlineAt', async () => {
    const calls = stubFetch([networkError('ECONNRESET'), () => okResponse()]);
    const started = Date.now();
    const out = await callLLM('sys', 'user', {
      allowedProviders: ['openrouter'], networkRetryDelaysMs: [5_000], deadlineAt: Date.now() + 200,
    });
    assert.equal(out, null);
    assert.equal(calls.length, 1);
    assert.ok(Date.now() - started < 1_000);
  });
});
