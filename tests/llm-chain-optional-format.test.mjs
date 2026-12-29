// The brief translator asks for a JSON-schema reply but can do without one.
// A route that rejects the request parameter must answer the way it did before
// the parameter existed, inside the same deadline. These tests drive the real
// chain with fetch stubbed.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { callLLM } = require('../scripts/lib/llm-chain.cjs');

const ENV = { OPENROUTER_API_KEY: 'or-test-key', ANTHROPIC_API_KEY: 'an-test-key', OLLAMA_API_URL: 'http://ollama.test' };
const ENV_KEYS = [...Object.keys(ENV), 'USAGE_TELEMETRY'];
const originalEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const originalFetch = globalThis.fetch;
const originalConsole = { log: console.log, warn: console.warn };

const schema = { type: 'array', items: { type: 'string' } };
const OPTS = {
  jsonSchema: schema,
  extraBody: { response_format: { type: 'json_schema', json_schema: { name: 'x', strict: true, schema } } },
  formatOptional: true,
};
const ROUTES = ['openrouter', 'openrouter-free-backup', 'ollama', 'anthropic'];

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const answer = (url, text) => (url.includes('anthropic')
  ? json(200, { id: 'm', type: 'message', role: 'assistant', model: 'claude', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } })
  : json(200, { choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: {} }));
const hasFormat = (body) => Boolean(body.response_format ?? body.output_config?.format);

/** `reply(url, body, n)` answers call n (from 1). */
function stubFetch(reply) {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    const body = JSON.parse(init?.body ?? '{}');
    calls.push({ url, body });
    return reply(url, body, calls.length, init?.signal);
  };
  return calls;
}

describe('llm-chain optional reply format', () => {
  beforeEach(() => {
    Object.assign(process.env, ENV);
    delete process.env.USAGE_TELEMETRY;
    console.log = () => {};
    console.warn = () => {};
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.assign(console, originalConsole);
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  for (const route of ROUTES) {
    for (const status of [400, 404, 422]) {
      it(`${route}: a ${status} for the format is asked again without it, on the same route`, async () => {
        const attempts = [];
        const calls = stubFetch((url, body) => (hasFormat(body) ? json(status, { error: { message: 'response_format is not supported' } }) : answer(url, 'plain')));
        assert.equal(await callLLM('s', 'u', { ...OPTS, allowedProviders: [route], onAttempt: (a) => attempts.push(a) }), 'plain');
        assert.deepEqual(calls.map((c) => hasFormat(c.body)), [true, false]);
        const strip = ({ response_format: _r, output_config: { format: _f, ...config } = {}, ...rest }) => ({ ...rest, config });
        assert.deepEqual(strip(calls[1].body), strip(calls[0].body), 'only the format may change');
        assert.deepEqual(attempts, [{ provider: route, ok: false, reason: `http_${status}` }, { provider: route, ok: true, reason: undefined }]);
      });
    }

    it(`${route}: an accepted format is one call`, async () => {
      const calls = stubFetch((url) => answer(url, 'formatted'));
      assert.equal(await callLLM('s', 'u', { ...OPTS, allowedProviders: [route] }), 'formatted');
      assert.deepEqual(calls.map((c) => hasFormat(c.body)), [true]);
    });

    it(`${route}: a credit, rate-limit or server error is not asked again`, async () => {
      for (const status of [402, 429, 500, 503]) {
        const calls = stubFetch(() => json(status, { error: { message: 'no' } }));
        assert.equal(await callLLM('s', 'u', { ...OPTS, allowedProviders: [route] }), null);
        assert.equal(calls.length, 1, `${status}`);
      }
    });

    it(`${route}: the second request ends at the same deadline`, async () => {
      const calls = stubFetch((_url, body, _n, signal) => {
        if (hasFormat(body)) return new Promise((resolve) => { setTimeout(() => resolve(json(400, {})), 60); });
        return new Promise((_, reject) => {
          const hold = setTimeout(() => {}, 5_000);
          signal.addEventListener('abort', () => { clearTimeout(hold); reject(signal.reason); });
        });
      });
      const started = Date.now();
      assert.equal(await callLLM('s', 'u', { ...OPTS, allowedProviders: [route], timeoutMs: 5_000, deadlineAt: started + 400 }), null);
      assert.ok(Date.now() - started < 1_500, `${Date.now() - started} ms`);
      assert.equal(calls.length, 2);
    });
  }

  it('time spent in the caller\'s hook does not move the deadline', async () => {
    stubFetch((_url, body, _n, signal) => (hasFormat(body)
      ? json(400, {})
      : new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); })));
    const started = Date.now();
    const onAttempt = () => { while (Date.now() - started < 300) { /* a slow hook */ } };
    await callLLM('s', 'u', { ...OPTS, allowedProviders: ['openrouter'], timeoutMs: 5000, deadlineAt: started + 400, onAttempt });
    assert.ok(Date.now() - started < 600, `took ${Date.now() - started} ms`);
  });

  it('a route that keeps refusing falls to the next one, which gets the format again', async () => {
    const calls = stubFetch((url) => (url.includes('anthropic') ? json(400, { error: { message: 'bad request' } }) : answer(url, 'next')));
    assert.equal(await callLLM('s', 'u', { ...OPTS, allowedProviders: ['anthropic', 'openrouter'] }), 'next');
    assert.deepEqual(calls.map((c) => [c.url.includes('anthropic'), hasFormat(c.body)]), [[true, true], [true, false], [false, true]]);
  });

  it('a caller that needs the format is not answered without it', async () => {
    const calls = stubFetch(() => json(400, {}));
    assert.equal(await callLLM('s', 'u', { ...OPTS, formatOptional: undefined, allowedProviders: ['openrouter'] }), null);
    assert.equal(calls.length, 1);
  });
});
