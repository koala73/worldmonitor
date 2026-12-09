// analyze_situation returned `provider: 'error'` on every call (2026-10-16).
// Production llm_call telemetry: deepseek-v4-flash answered HTTP 200 with
// finish_reason "length", completion_tokens == max_tokens (1500) and empty
// content — the reasoning trace consumed the whole budget — and the free
// fallback was rate-limited. This stub replays that provider behaviour: a
// reasoning-enabled request burns the budget, a reasoning-disabled one answers.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { deductSituation } from '../server/worldmonitor/intelligence/v1/deduct-situation.ts';
import { __testing__ as llmHealth, recordModelFailure } from '../server/_shared/llm-health.ts';

const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;
const originalAbortSignalTimeout = AbortSignal.timeout;
const ENV_KEYS = [
  'OPENROUTER_API_KEY', 'LLM_REASONING_PROVIDER', 'LLM_REASONING_MODEL', 'OLLAMA_API_URL',
  'LLM_API_URL', 'LLM_API_KEY', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'ANTHROPIC_REASONING_MODEL',
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

const ANSWER = '**Bottom line**\n- Tanker traffic cuts tighten Asian crude supply.';

type ChatBody = { model: string; reasoning?: { enabled?: boolean }; max_tokens: number };

function chatResponse(content: string, finishReason: string, completionTokens: number): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { content }, finish_reason: finishReason }],
    usage: { total_tokens: completionTokens + 640, prompt_tokens: 640, completion_tokens: completionTokens },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

describe('deduct-situation LLM call', () => {
  const requests: ChatBody[] = [];

  beforeEach(() => {
    requests.length = 0;
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_REASONING_PROVIDER = 'openrouter';
    process.env.LLM_REASONING_MODEL = 'deepseek/deepseek-v4-flash';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (new URL(url).origin !== 'https://openrouter.ai') {
        throw new Error(`unexpected fetch ${url}`);
      }
      if (init?.method !== 'POST') return new Response('ok', { status: 200 });
      const body = JSON.parse(String(init.body)) as ChatBody;
      requests.push(body);
      if (body.model.endsWith(':free')) {
        return new Response('{"error":{"code":429,"message":"rate-limited upstream"}}', { status: 429 });
      }
      if (body.reasoning?.enabled === false) return chatResponse(ANSWER, 'stop', 420);
      return chatResponse('', 'length', body.max_tokens);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Date.now = originalDateNow;
    AbortSignal.timeout = originalAbortSignalTimeout;
    llmHealth.reset();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('returns an analysis when the reasoning model would spend the whole budget on hidden reasoning', async () => {
    const res = await deductSituation(
      { request: new Request('https://api.worldmonitor.app/api/intelligence/v1/deduct-situation', { method: 'POST' }) } as never,
      { query: `Implications of reduced tanker traffic through Hormuz ${Date.now()}`, geoContext: '', framework: '' },
    );

    assert.equal(res.provider, 'openrouter', `expected the paid provider to answer, got ${JSON.stringify(res)}`);
    assert.match(res.analysis, /Bottom line/);
    assert.equal(requests[0]?.reasoning?.enabled, false, 'the first attempt must disable hidden reasoning');
  });

  it('does not accept an analysis the provider cut off at the token limit; the fallback answers', async () => {
    const models: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      if (init?.method !== 'POST') return new Response('ok');
      const body = JSON.parse(String(init.body)) as ChatBody;
      models.push(body.model);
      if (body.model.endsWith(':free')) return chatResponse(ANSWER, 'stop', 420);
      return chatResponse('**Bottom line**\n- Tanker traffic cuts tighten Asian crude supply, and the', 'length', body.max_tokens);
    }) as typeof fetch;

    const res = await deductSituation(
      { request: new Request('https://api.worldmonitor.app/api/intelligence/v1/deduct-situation', { method: 'POST' }) } as never,
      { query: `Hormuz truncated analysis ${Date.now()}`, geoContext: '', framework: '' },
    );

    assert.deepEqual(models, ['deepseek/deepseek-v4-flash', 'google/gemma-4-26b-a4b-it:free']);
    assert.equal(res.provider, 'openrouter-free');
    assert.equal(res.analysis, ANSWER);
  });

  for (const fallbackSucceeds of [true, false]) {
    it(`uses the remaining deadline after a primary timeout when the fallback ${fallbackSucceeds ? 'answers' : 'also times out'}`, async () => {
      let now = 1_000;
      Date.now = () => now;
      const timeouts = new Map<AbortSignal, number>();
      AbortSignal.timeout = ((delay: number) => {
        const signal = new AbortController().signal;
        timeouts.set(signal, delay);
        return signal;
      }) as typeof AbortSignal.timeout;
      const attempts: Array<{ model: string; timeout: number }> = [];
      globalThis.fetch = (async (_input, init) => {
        if (init?.method !== 'POST') return new Response('ok');
        const body = JSON.parse(String(init.body)) as ChatBody;
        const timeout = timeouts.get(init.signal as AbortSignal)!;
        attempts.push({ model: body.model, timeout });
        if (body.model.endsWith(':free') && fallbackSucceeds) {
          return chatResponse(ANSWER, 'stop', 420);
        }
        now += timeout;
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }) as typeof fetch;

      const result = await deductSituation(
        { request: new Request('https://api.worldmonitor.app/api/intelligence/v1/deduct-situation', { method: 'POST' }) } as never,
        { query: `Hormuz timeout recovery ${fallbackSucceeds}`, geoContext: '', framework: '' },
      );

      assert.deepEqual(attempts, [
        { model: 'deepseek/deepseek-v4-flash', timeout: 15_000 },
        { model: 'google/gemma-4-26b-a4b-it:free', timeout: 7_000 },
      ]);
      assert.equal(result.provider, fallbackSucceeds ? 'openrouter-free' : 'error');
      assert.equal(result.analysis, fallbackSucceeds ? ANSWER : '');
      assert.ok(now - 1_000 <= 22_000, 'fallback must fit inside the original deadline');
    });
  }

  describe('with the Anthropic fallback configured', () => {
    const DEDUCT_URL = 'https://api.worldmonitor.app/api/intelligence/v1/deduct-situation';
    const deduct = (query: string) => deductSituation(
      { request: new Request(DEDUCT_URL, { method: 'POST' }) } as never,
      { query, geoContext: '', framework: '' },
    );

    function anthropicMessage(model: string): Response {
      return new Response(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model,
        content: [{ type: 'text', text: ANSWER }],
        stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 640, output_tokens: 1_480 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    beforeEach(() => {
      process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    });

    // The paid leg stalls to its timeout, the free leg answers 429, and the
    // Anthropic leg answers after 8.5s. A probe of an origin in `offline`
    // fails, as a dead origin's would.
    function stubStall(offline: string[] = [], freeAnswers = false) {
      let now = 1_000;
      Date.now = () => now;
      const delays: number[] = [];
      const delayBySignal = new Map<AbortSignal, number>();
      AbortSignal.timeout = ((delay: number) => {
        const signal = new AbortController().signal;
        delays.push(delay);
        delayBySignal.set(signal, delay);
        return signal;
      }) as typeof AbortSignal.timeout;
      const calls: string[] = [];
      const attempts: string[] = [];
      const paidAttemptMs: number[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if ((init?.method || 'GET') === 'GET') {
          calls.push(`probe ${url.host}`);
          if (offline.includes(url.host)) throw new TypeError('fetch failed');
          return new Response('ok');
        }
        const body = JSON.parse(String(init?.body)) as ChatBody;
        calls.push(`post ${url.host}:${body.model}`);
        attempts.push(`${url.host}:${body.model}`);
        if (url.host === 'api.anthropic.com') {
          now += 8_500;
          return anthropicMessage(body.model);
        }
        if (body.model.endsWith(':free')) {
          if (freeAnswers) return chatResponse(ANSWER, 'stop', 420);
          return new Response('{"error":{"code":429,"message":"rate-limited upstream"}}', { status: 429 });
        }
        const delay = delayBySignal.get(init?.signal as AbortSignal)!;
        paidAttemptMs.push(delay);
        // The stall spans real time, so in-flight probes settle before it ends.
        await new Promise((resolve) => setImmediate(resolve));
        now += delay;
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }) as typeof fetch;
      return { elapsedMs: () => now - 1_000, delays, calls, attempts, paidAttemptMs };
    }

    // Production 2026-12-04/07: the paid leg hit its cap, the free leg
    // answered 429, and the caller got provider:'error' (#12181).
    it('answers from Anthropic inside the deadline when the paid model stalls and the free model is rate-limited', async () => {
      const stub = stubStall();

      const result = await deduct(`Hormuz stall with Anthropic ${Date.now()}`);

      assert.equal(result.provider, 'anthropic', JSON.stringify(result));
      assert.equal(result.analysis, ANSWER);
      assert.equal(result.model, 'claude-haiku-5-5');
      assert.deepEqual(stub.attempts, ['openrouter.ai:deepseek/deepseek-v4-flash', 'api.anthropic.com:claude-haiku-5-5']);
      assert.deepEqual(stub.paidAttemptMs, [12_000]);
      assert.ok(stub.delays.includes(10_000), `Anthropic attempt budget: ${stub.delays.join(',')}`);
      assert.ok(stub.elapsedMs() <= 22_000, 'the fallback must fit inside the original deadline');
    });

    // A cold reachability probe takes up to 2s. Run after the paid leg fails,
    // it would spend that much of the fallback's 10s.
    it('probes the Anthropic origin while the paid attempt runs, not after it fails', async () => {
      const stub = stubStall();

      await deduct(`Hormuz probe order ${Date.now()}`);

      const probe = stub.calls.indexOf('probe api.anthropic.com');
      const paid = stub.calls.indexOf('post openrouter.ai:deepseek/deepseek-v4-flash');
      assert.ok(probe !== -1 && probe < paid, `call order: ${stub.calls.join(' > ')}`);
    });

    it('does not cut the paid attempt short for a quarantined fallback model', async () => {
      const notFound = '{"type":"error","error":{"type":"not_found_error","message":"model: claude-haiku-5-5 not found"}}';
      for (let i = 0; i < llmHealth.MODEL_FAILURE_THRESHOLD; i += 1) {
        recordModelFailure('https://api.anthropic.com/v1/messages', 'claude-haiku-5-5', 404, notFound);
      }
      const stub = stubStall();

      await deduct(`Hormuz quarantined fallback ${Date.now()}`);

      assert.deepEqual(stub.paidAttemptMs, [15_000]);
      assert.ok(!stub.attempts.some((a) => a.startsWith('api.anthropic.com')), stub.attempts.join(','));
    });

    // The early probe can learn the fallback is offline while the paid attempt
    // runs; the free OpenRouter model must still get its turn.
    it('tries the free model after a paid timeout when the fallback probed offline during the attempt', async () => {
      const stub = stubStall(['api.anthropic.com'], true);

      const result = await deduct(`Hormuz fallback went offline ${Date.now()}`);

      assert.equal(result.provider, 'openrouter-free', JSON.stringify(result));
      assert.deepEqual(stub.attempts, ['openrouter.ai:deepseek/deepseek-v4-flash', 'openrouter.ai:google/gemma-4-26b-a4b-it:free']);
    });

    it('does not cut the paid attempt short when the fallback origin last probed offline', async () => {
      const stub = stubStall(['api.anthropic.com']);
      await deduct(`Hormuz offline fallback first ${Date.now()}`);
      stub.paidAttemptMs.length = 0;

      await deduct(`Hormuz offline fallback second ${Date.now()}`);

      assert.deepEqual(stub.paidAttemptMs, [15_000]);
    });

    it('answers from Anthropic when OpenRouter is out of credit', async () => {
      const attempts: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if ((init?.method || 'GET') === 'GET') return new Response('ok');
        const body = JSON.parse(String(init?.body)) as ChatBody;
        attempts.push(`${url.host}:${body.model}`);
        if (url.host === 'api.anthropic.com') return anthropicMessage(body.model);
        return new Response('{"error":{"code":402,"message":"Insufficient credits"}}', { status: 402 });
      }) as typeof fetch;

      const result = await deduct(`Hormuz out of credit ${Date.now()}`);

      assert.equal(result.provider, 'anthropic', JSON.stringify(result));
      assert.equal(result.model, 'claude-haiku-5-5');
      assert.deepEqual(attempts, ['openrouter.ai:deepseek/deepseek-v4-flash', 'api.anthropic.com:claude-haiku-5-5']);
    });
  });
});
