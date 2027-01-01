import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { callLlm, callLlmReasoning, callLlmReasoningStream, callLlmTool, getLlmAttemptTimeoutMs } from '../server/_shared/llm.ts';
import { __testing__ as llmHealth, isModelUsable } from '../server/_shared/llm-health.ts';

const originalFetch = globalThis.fetch;
const originalAbortSignalTimeout = AbortSignal.timeout;
const originalDateNow = Date.now;
const originalOpenRouterApiKey = process.env.OPENROUTER_API_KEY;
const originalOllamaApiUrl = process.env.OLLAMA_API_URL;
const originalMiniMaxApiKey = process.env.MINIMAX_API_KEY;
const originalMiniMaxModel = process.env.MINIMAX_MODEL;
const originalLlmApiUrl = process.env.LLM_API_URL;
const originalLlmApiKey = process.env.LLM_API_KEY;
const originalLlmModel = process.env.LLM_MODEL;
const originalLlmToolProvider = process.env.LLM_TOOL_PROVIDER;
const originalAnthropicApiKey = process.env.ANTHROPIC_API_KEY;

const GENERIC_URL = 'https://llm.example.test/v1/chat/completions';
const GENERIC_MODEL = 'generic-test-model';
const originalLlmReasoningProvider = process.env.LLM_REASONING_PROVIDER;
const originalLlmReasoningModel = process.env.LLM_REASONING_MODEL;

afterEach(() => {
  globalThis.fetch = originalFetch;
  AbortSignal.timeout = originalAbortSignalTimeout;
  Date.now = originalDateNow;
  // The health gate's caches are module-level and outlive a single test.
  llmHealth.reset();

  if (originalLlmReasoningProvider === undefined) delete process.env.LLM_REASONING_PROVIDER;
  else process.env.LLM_REASONING_PROVIDER = originalLlmReasoningProvider;

  if (originalLlmReasoningModel === undefined) delete process.env.LLM_REASONING_MODEL;
  else process.env.LLM_REASONING_MODEL = originalLlmReasoningModel;

  if (originalLlmModel === undefined) delete process.env.LLM_MODEL;
  else process.env.LLM_MODEL = originalLlmModel;

  if (originalLlmToolProvider === undefined) delete process.env.LLM_TOOL_PROVIDER;
  else process.env.LLM_TOOL_PROVIDER = originalLlmToolProvider;

  if (originalOpenRouterApiKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = originalOpenRouterApiKey;

  if (originalOllamaApiUrl === undefined) delete process.env.OLLAMA_API_URL;
  else process.env.OLLAMA_API_URL = originalOllamaApiUrl;

  if (originalMiniMaxApiKey === undefined) delete process.env.MINIMAX_API_KEY;
  else process.env.MINIMAX_API_KEY = originalMiniMaxApiKey;

  if (originalMiniMaxModel === undefined) delete process.env.MINIMAX_MODEL;
  else process.env.MINIMAX_MODEL = originalMiniMaxModel;

  if (originalLlmApiUrl === undefined) delete process.env.LLM_API_URL;
  else process.env.LLM_API_URL = originalLlmApiUrl;

  if (originalLlmApiKey === undefined) delete process.env.LLM_API_KEY;
  else process.env.LLM_API_KEY = originalLlmApiKey;

  if (originalAnthropicApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = originalAnthropicApiKey;
});

describe('MiniMax requests', () => {
  beforeEach(() => {
    process.env.MINIMAX_API_KEY = 'mm-test-key';
    delete process.env.MINIMAX_MODEL;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;
    delete process.env.LLM_REASONING_MODEL;
  });

  for (const model of [undefined, 'MiniMax-M3', 'MiniMax-M2.7-highspeed', 'custom-model']) {
    for (const stream of [false, true]) {
      it(`sends ${model ?? 'default Flash'} through the ${stream ? 'streaming' : 'ordinary'} request path`, async () => {
        if (model) process.env.MINIMAX_MODEL = model;
        process.env.LLM_REASONING_PROVIDER = 'minimax';
        const messages = [{ role: 'user', content: 'Test MiniMax.' }];
        const posts: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
        globalThis.fetch = async (input, init) => {
          if ((init?.method || 'GET') === 'GET') return new Response('');
          posts.push({
            url: String(input),
            body: JSON.parse(String(init?.body)),
            headers: new Headers(init?.headers),
          });
          return stream
            ? new Response('data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n')
            : new Response(JSON.stringify({ choices: [{ message: { content: 'answer' } }] }));
        };
        if (stream) {
          const output = await new Response(callLlmReasoningStream({ messages })).text();
          assert.match(output, /"delta":"answer"/);
          assert.match(output, /"done":true/);
        } else {
          // No forced provider: exercise selection from the ordinary chain.
          const result = await callLlm({ messages });
          assert.equal(result?.provider, 'minimax');
          assert.equal(result?.model, model ?? 'MiniMax-M3.1-Flash');
        }
        assert.equal(posts.length, 1);
        assert.equal(posts[0].url, 'https://api.minimax.io/v1/chat/completions');
        assert.equal(posts[0].headers.get('Authorization'), 'Bearer mm-test-key');
        assert.deepEqual(posts[0].body, {
          model: model ?? 'MiniMax-M3.1-Flash',
          messages,
          temperature: 0.3,
          max_tokens: stream ? 600 : 1500,
          ...(stream ? { stream: true } : {}),
        });
        // In particular, do not inherit reasoning-off or gateway routing fields.
        // Omitting thinking/effort keeps the direct API's adaptive defaults.
      });
    }
  }

  it('honors per-call and profile overrides ahead of the environment model', async () => {
    process.env.MINIMAX_MODEL = 'MiniMax-M3';
    process.env.LLM_REASONING_PROVIDER = 'minimax';
    process.env.LLM_REASONING_MODEL = 'saved-custom-model';
    const models: string[] = [];
    globalThis.fetch = async (_input, init) => {
      if ((init?.method || 'GET') === 'GET') return new Response('');
      models.push(JSON.parse(String(init?.body)).model);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'answer' } }] }));
    };
    const messages = [{ role: 'user', content: 'Test override.' }];
    await callLlm({ messages, provider: 'minimax', modelOverrides: { minimax: 'MiniMax-M3.1-Flash' } });
    await callLlmReasoning({ messages });
    assert.deepEqual(models, ['MiniMax-M3.1-Flash', 'saved-custom-model']);
  });

  it('does not send a request without a MiniMax API key', async () => {
    delete process.env.MINIMAX_API_KEY;
    let requests = 0;
    globalThis.fetch = async () => { requests += 1; return new Response(''); };
    assert.equal(await callLlm({ messages: [], provider: 'minimax' }), null);
    assert.equal(requests, 0);
  });
});

describe('callLlmReasoningStream error bodies', () => {
  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_REASONING_PROVIDER = 'openrouter';
    delete process.env.LLM_REASONING_MODEL;
    delete process.env.OLLAMA_API_URL;
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
  });

  for (const mode of ['oversized', 'stalled', 'cancelled'] as const) {
    it(`bounds ${mode} provider error reads without losing fallback diagnostics`, async (t) => {
      const originalWarn = console.warn;
      const warnings: string[] = [];
      console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
      t.after(() => { console.warn = originalWarn; });
      let attempts = 0;
      let cancelled = false;
      let aborted = false;
      let rescued = false;
      let ready!: () => void;
      const bodyStarted = new Promise<void>((resolve) => { ready = resolve; });
      let rescueTimer: ReturnType<typeof setTimeout>;
      t.after(() => { clearTimeout(rescueTimer); });
      const diagnostic = `REGION_BLOCK ${'x'.repeat(4000)}`;

      globalThis.fetch = async (_input, init) => {
        if ((init?.method || 'GET') === 'GET') return new Response('');
        attempts += 1;
        if (attempts > 1) {
          return new Response('data: {"choices":[{"delta":{"content":"fallback"}}]}\n\ndata: [DONE]\n\n');
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            if (mode === 'oversized') controller.enqueue(new TextEncoder().encode(diagnostic));
            // Release a broken implementation so the regression fails instead of hanging.
            rescueTimer = setTimeout(() => { rescued = true; controller.close(); }, 500);
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
              clearTimeout(rescueTimer);
              controller.error(new DOMException('Aborted', 'AbortError'));
            }, { once: true });
            ready();
          },
          cancel() { cancelled = true; clearTimeout(rescueTimer); },
        });
        return new Response(body, { status: 503 });
      };

      const stream = callLlmReasoningStream({
        messages: [{ role: 'user', content: 'synthetic prompt' }],
        timeoutMs: mode === 'stalled' ? 20 : 2000,
      });
      if (mode === 'cancelled') {
        await bodyStarted;
        await stream.cancel();
        await new Promise<void>((resolve) => { setImmediate(resolve); });
        assert.equal(aborted, true, 'client cancellation must abort the provider body');
        assert.equal(attempts, 1, 'client cancellation must not start a fallback');
        return;
      }
      const output = await new Response(stream).text();
      assert.equal(rescued, false, 'fallback must not wait for the safety release');
      assert.equal(attempts, 2);
      assert.match(output, /"delta":"fallback"/);
      assert.match(output, /"done":true/);
      if (mode === 'stalled') assert.equal(aborted, true, 'request timeout must cover the error body');
      else {
        assert.equal(cancelled, true, 'oversized body must be cancelled after the prefix');
        assert.ok(warnings.some((line) => line.endsWith(`body=${diagnostic.slice(0, 300)}`)));
      }
    });
  }

  // GHSA-cgm2-fpj5-427h: callers commit spend once a provider takes the request,
  // even if it never yields answer content.
  it('reports provider acceptance on an HTTP success, not on a rejection', async () => {
    const statuses = [503, 200];
    let accepted = 0;
    const acceptedAtStatus: number[] = [];
    globalThis.fetch = async (_input, init) => {
      if ((init?.method || 'GET') === 'GET') return new Response('');
      const status = statuses.shift() ?? 503;
      if (status !== 200) return new Response('unavailable', { status });
      acceptedAtStatus.push(accepted);
      return new Response('data: {"choices":[{"delta":{"reasoning":"thinking"}}]}\n\ndata: [DONE]\n\n');
    };

    const output = await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'synthetic prompt' }],
      onProviderAccepted: () => { accepted += 1; },
    })).text();

    assert.deepEqual(acceptedAtStatus, [0], 'the 503 attempt must not report acceptance');
    assert.equal(accepted, 1);
    assert.doesNotMatch(output, /"delta"/);
  });
});

describe('callLlm', () => {
  it('fails stalled DeepSeek V4 Flash calls over to the next provider after 15s', () => {
    assert.equal(getLlmAttemptTimeoutMs('deepseek/deepseek-v4-flash', 25_000), 15_000);
    assert.equal(getLlmAttemptTimeoutMs('deepseek/deepseek-v4-flash', 8_000), 8_000);
    assert.equal(getLlmAttemptTimeoutMs('deepseek/deepseek-v4-pro', 25_000), 25_000);
    assert.equal(getLlmAttemptTimeoutMs('google/gemini-2.5-flash', 25_000), 25_000);
  });

  it('wires the DeepSeek Flash deadline into the shared chat-completion request', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;

    const timeoutBySignal = new Map<AbortSignal, number>();
    const postTimeouts: number[] = [];
    AbortSignal.timeout = ((delay: number) => {
      const signal = new AbortController().signal;
      timeoutBySignal.set(signal, delay);
      return signal;
    }) as typeof AbortSignal.timeout;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      postTimeouts.push(timeoutBySignal.get(init?.signal as AbortSignal) ?? -1);
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'bounded response' } }],
        usage: { total_tokens: 5 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await callLlm({ messages: [{ role: 'user', content: 'x' }] });

    assert.equal(result?.provider, 'openrouter');
    assert.deepEqual(postTimeouts, [15_000]);
  });

  it('excludes China-hosted providers and sorts by throughput on every OpenRouter call', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;

    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      bodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 5 } }), { status: 200 });
    }) as typeof fetch;

    // Utility (reasoning off) AND reasoning-on must both carry the exclusion.
    await callLlm({ messages: [{ role: 'user', content: 'x' }] });
    await callLlm({ messages: [{ role: 'user', content: 'y' }], enableReasoning: true });

    for (const b of bodies) {
      const prov = b.provider as { ignore?: string[]; sort?: string } | undefined;
      assert.ok(prov, 'every OpenRouter body must carry provider routing');
      assert.equal(prov.sort, 'throughput');
      // Lowercase OpenRouter provider SLUGS (verified via GET /providers) —
      // display-name casing is silently ignored by OpenRouter (#4993 review).
      for (const cn of ['baidu', 'alibaba', 'deepseek', 'siliconflow', 'streamlake', 'novita']) {
        assert.ok(prov.ignore?.includes(cn), `China provider slug ${cn} must be excluded`);
        assert.equal(cn, cn.toLowerCase(), 'slug must be lowercase to match OpenRouter');
      }
    }
    // reasoning-off body still disables reasoning; reasoning-on omits it.
    assert.deepEqual(bodies[0]?.reasoning, { enabled: false });
    assert.equal('reasoning' in (bodies[1] ?? {}), false);
  });

  it('preserves the default provider order (openrouter-first since #4944)', async () => {
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.OLLAMA_API_URL;

    const postUrls: string[] = [];
    const postBodies: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if ((init?.method || 'GET') === 'GET') {
        return new Response('', { status: 200 });
      }

      postUrls.push(url);
      postBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      if (url.includes('llm.example.test')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'generic response' } }],
          usage: { total_tokens: 42 },
        }), { status: 200 });
      }

      return new Response(JSON.stringify({
        choices: [{ message: { content: 'openrouter response' } }],
        usage: { total_tokens: 99 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await callLlm({
      messages: [{ role: 'user', content: 'Summarize the setup.' }],
    });

    assert.ok(result);
    assert.equal(result.provider, 'openrouter');
    assert.equal(result.model, 'deepseek/deepseek-v4-flash');
    assert.equal(result.finishReason, null, 'providers that omit finish_reason normalize to null');
    assert.deepEqual(postUrls.filter(url => url.includes('/chat/completions')), [
      'https://openrouter.ai/api/v1/chat/completions',
    ]);
    // Utility calls must not pay reasoning tokens on hybrid-reasoning models.
    assert.deepEqual(postBodies[0]?.reasoning, { enabled: false });
  });

  it('preserves the provider finish reason on non-streaming completions', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      return new Response(JSON.stringify({
        choices: [{
          message: { content: 'The response reached its configured token limit.' },
          finish_reason: 'length',
        }],
        usage: { total_tokens: 12 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await callLlm({
      messages: [{ role: 'user', content: 'Return a bounded response.' }],
    });

    assert.ok(result);
    assert.equal(result.finishReason, 'length');
  });

  it('skips the generic endpoint, naming LLM_MODEL once, when no model is configured', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    delete process.env.LLM_MODEL;
    delete process.env.OLLAMA_API_URL;

    const posts: Array<{ url: string; model: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      posts.push({ url, model: JSON.parse(String(init?.body || '{}')).model });
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'OpenRouter answer.' }, finish_reason: 'stop' }],
        usage: { total_tokens: 20, completion_tokens: 4 },
      }), { status: 200 });
    }) as typeof fetch;

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    try {
      for (let i = 0; i < 2; i++) {
        const result = await callLlm({
          messages: [{ role: 'user', content: 'Summarize.' }],
          providerOrder: ['generic', 'openrouter'],
        });
        assert.equal(result?.provider, 'openrouter');
      }
    } finally {
      console.warn = originalWarn;
    }

    assert.deepEqual(posts.map((p) => p.url), [
      'https://openrouter.ai/api/v1/chat/completions',
      'https://openrouter.ai/api/v1/chat/completions',
    ], 'no request is sent to the generic endpoint without a model');
    assert.equal(warnings.filter((w) => w.includes('LLM_MODEL')).length, 1, 'the cause is logged once, not per request');
  });

  it('retries the provider chain on token-limited completions only when opted in', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    delete process.env.OLLAMA_API_URL;

    const postUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      postUrls.push(url);
      if (url.includes('openrouter.ai')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'Clipped before completing the thought' }, finish_reason: 'length' }],
          usage: { total_tokens: 80, completion_tokens: 40 },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'Complete fallback response.' }, finish_reason: 'stop' }],
        usage: { total_tokens: 35, completion_tokens: 12 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await callLlm({
      messages: [{ role: 'user', content: 'Return a bounded response.' }],
      maxTokens: 40,
      providerOrder: ['openrouter', 'generic'],
      retryOnLengthLimit: true,
    });

    assert.ok(result);
    assert.equal(result.provider, 'generic');
    assert.equal(result.content, 'Complete fallback response.');
    assert.deepEqual(postUrls, [
      'https://openrouter.ai/api/v1/chat/completions',
      GENERIC_URL,
    ]);
  });

  it('rejects token-limit aliases and missing or unknown reasons at the requested ceiling', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;

    const cases: Array<{ finishReason?: string | null; completionTokens: number }> = [
      { finishReason: 'max_tokens', completionTokens: 10 },
      { finishReason: 'MAX_TOKENS', completionTokens: 10 },
      { finishReason: 'max_output_tokens', completionTokens: 10 },
      { finishReason: null, completionTokens: 20 },
      { finishReason: 'provider_specific_limit', completionTokens: 20 },
    ];

    for (const { finishReason, completionTokens } of cases) {
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
        return new Response(JSON.stringify({
          choices: [{
            message: { content: 'Potentially clipped response.' },
            ...(finishReason === undefined ? {} : { finish_reason: finishReason }),
          }],
          usage: { total_tokens: 30, completion_tokens: completionTokens },
        }), { status: 200 });
      }) as typeof fetch;

      const result = await callLlm({
        messages: [{ role: 'user', content: 'Return a bounded response.' }],
        provider: 'openrouter',
        maxTokens: 20,
        retryOnLengthLimit: true,
      });
      assert.equal(result, null, `must reject finish_reason=${String(finishReason)} at ${completionTokens} tokens`);
    }
  });

  it('omits the reasoning-off body when the reasoning profile opts in', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;

    const postBodies: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') {
        return new Response('', { status: 200 });
      }
      postBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'reasoning-tier response' } }],
        usage: { total_tokens: 7 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await callLlm({
      messages: [{ role: 'user', content: 'Reason about the setup.' }],
      enableReasoning: true,
    });

    assert.ok(result);
    assert.equal(result.provider, 'openrouter');
    assert.equal(postBodies.length, 1);
    // Opt-in leaves the model's own reasoning default in effect.
    assert.equal('reasoning' in (postBodies[0] ?? {}), false);
  });

  it('the reasoning stream sends reasoning off when the caller opts out (chat-analyst budget, #9195 follow-up)', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.LLM_REASONING_PROVIDER;
    delete process.env.LLM_REASONING_MODEL;
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;

    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      bodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { status: 200 });
    }) as typeof fetch;

    await new Response(callLlmReasoningStream({ messages: [{ role: 'user', content: 'x' }], enableReasoning: false })).text();
    assert.deepEqual(bodies[0]?.reasoning, { enabled: false }, 'opt-out must disable hidden reasoning on the wire');

    bodies.length = 0;
    await new Response(callLlmReasoningStream({ messages: [{ role: 'user', content: 'y' }] })).text();
    assert.equal('reasoning' in (bodies[0] ?? {}), false, 'the default still lets the model reason');
  });

  // The gateway keeps a direct-LLM quota slot charged once a provider accepts
  // the prompt, so the reasoning profile (deduct-situation) must forward the
  // hook to the attempt loop, including for a reply the caller then rejects.
  for (const [label, status, billed] of [
    ['reports acceptance for a billed reply that fails validation', 200, true],
    ['does not report acceptance when the provider refuses the prompt', 503, false],
  ] as const) {
    it(`callLlmReasoning ${label}`, async () => {
      process.env.OPENROUTER_API_KEY = 'or-test-key';
      process.env.LLM_REASONING_PROVIDER = 'openrouter';
      delete process.env.LLM_REASONING_MODEL;
      delete process.env.OLLAMA_API_URL;
      delete process.env.LLM_API_URL;
      delete process.env.LLM_API_KEY;

      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
        if (status !== 200) return new Response('overloaded', { status });
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'not the shape the caller wants' }, finish_reason: 'stop' }],
          usage: { total_tokens: 30 },
        }), { status: 200 });
      }) as typeof fetch;

      let accepted = 0;
      const result = await callLlmReasoning({
        messages: [{ role: 'user', content: 'Deduce the situation.' }],
        validate: () => false,
        onProviderAccepted: () => { accepted += 1; },
      });

      assert.equal(result, null);
      // Every provider in the chain that answered 2xx billed its attempt.
      assert.equal(accepted > 0, billed);
    });
  }

  it('callLlmReasoning honors enableReasoning:false to disable reasoning on the reasoning-tier model (#4983)', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_REASONING_PROVIDER = 'openrouter';
    process.env.LLM_REASONING_MODEL = 'deepseek/deepseek-v4-pro';
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;

    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      bodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'Closure would choke a fifth of seaborne crude.' } }],
        usage: { total_tokens: 30 },
      }), { status: 200 });
    }) as typeof fetch;

    // Short-stage caller opts OUT of reasoning: the tiny max_tokens budget
    // must go to the answer, not hidden reasoning tokens (the #4983 bug).
    const off = await callLlmReasoning({
      messages: [{ role: 'user', content: 'Why does this matter?' }],
      maxTokens: 260,
      enableReasoning: false,
    });
    assert.ok(off);
    assert.equal(off.model, 'deepseek/deepseek-v4-pro', 'still uses the reasoning-tier model');
    assert.deepEqual(bodies[0]?.reasoning, { enabled: false }, 'reasoning must be disabled on the wire');

    // Default (no override) keeps reasoning on for genuinely analytical stages.
    bodies.length = 0;
    const on = await callLlmReasoning({
      messages: [{ role: 'user', content: 'Deduce the situation.' }],
      maxTokens: 1500,
    });
    assert.ok(on);
    assert.equal('reasoning' in (bodies[0] ?? {}), false, 'default leaves reasoning on (no disable body)');
    // LLM_REASONING_* are restored by the shared afterEach (snapshot-based),
    // which runs even if an assertion above throws — no manual cleanup here.
  });

  it('keeps user-typed reasoning prompts off the NVIDIA free model (#8570)', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.LLM_REASONING_PROVIDER;
    delete process.env.LLM_REASONING_MODEL;
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;

    const attemptedModels: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      attemptedModels.push(String((JSON.parse(String(init?.body || '{}')) as Record<string, unknown>).model || ''));
      return new Response(JSON.stringify({ error: { message: 'upstream down' } }), { status: 503 });
    }) as typeof fetch;

    await callLlmReasoning({ messages: [{ role: 'user', content: 'What happens to my portfolio?' }] });
    await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'What happens to my portfolio?' }],
    })).text();

    assert.deepEqual(
      attemptedModels,
      ['deepseek/deepseek-v4-flash', 'deepseek/deepseek-v4-flash'],
      'NVIDIA logs free-endpoint prompts, so chat and deduction text must never reach it',
    );

    attemptedModels.length = 0;
    await callLlm({ messages: [{ role: 'user', content: 'Summarize these headlines.' }] });
    assert.ok(
      attemptedModels.includes('nvidia/nemotron-3.5-super-vl:free'),
      'the default chain keeps the free model for public-data prompts',
    );
  });

  it('ignores DeepSeek reasoning message fields and serves content untouched', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') {
        return new Response('', { status: 200 });
      }
      // Live-captured DeepSeek V4 shape (2026-07-06): reasoning arrives as
      // separate message fields, never inline tags; content stays clean.
      return new Response(JSON.stringify({
        choices: [{ message: {
          role: 'assistant',
          content: 'Paris',
          reasoning: 'We need to reply with exactly one word.',
          reasoning_details: [{ type: 'reasoning.text', text: 'We need to reply.' }],
        } }],
        usage: { total_tokens: 30, prompt_tokens: 14, completion_tokens: 16 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await callLlm({
      messages: [{ role: 'user', content: 'Capital of France, one word.' }],
      enableReasoning: true,
    });

    assert.ok(result);
    assert.equal(result.content, 'Paris');
  });

  it('falls through to the fixed OpenRouter free model when the paid model returns only reasoning', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    delete process.env.OLLAMA_API_URL;

    const attemptedModels: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method || 'GET') === 'GET') {
        return new Response('', { status: 200 });
      }
      if (url.includes('openrouter.ai')) {
        const body = JSON.parse(String(init?.body || '{}')) as { model?: string; reasoning?: unknown; provider?: unknown };
        attemptedModels.push(body.model || '');
        assert.deepEqual(body.reasoning, { enabled: false });
        assert.ok(body.provider, 'every OpenRouter attempt must carry provider routing');
        if (body.model === 'nvidia/nemotron-3.5-super-vl:free') {
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'OpenRouter free fallback answer' } }],
            usage: { total_tokens: 20 },
          }), { status: 200 });
        }
        // Degenerate case: paid model burned its budget on reasoning, empty content.
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '', reasoning: 'endless deliberation…' } }],
          usage: { total_tokens: 60, prompt_tokens: 14, completion_tokens: 46 },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'generic fallback answer' } }],
        usage: { total_tokens: 20 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await callLlm({
      messages: [{ role: 'user', content: 'Answer briefly.' }],
    });

    assert.ok(result);
    assert.equal(result.provider, 'openrouter-free-backup');
    assert.equal(result.model, 'nvidia/nemotron-3.5-super-vl:free');
    assert.equal(result.content, 'OpenRouter free fallback answer');
    assert.deepEqual(attemptedModels, [
      'deepseek/deepseek-v4-flash',
      'nvidia/nemotron-3.5-super-vl:free',
    ]);
  });

  it('tries the free model after a paid timeout when the independent fallback probed offline during the attempt', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    delete process.env.OLLAMA_API_URL;

    const attemptedModels: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method || 'GET') === 'GET') {
        if (url.includes('llm.example.test')) throw new TypeError('fetch failed');
        return new Response('', { status: 200 });
      }
      const { model } = JSON.parse(String(init?.body || '{}')) as { model: string };
      attemptedModels.push(model);
      if (model === 'deepseek/deepseek-v4-flash') {
        // Let the fallback's early probe settle before the stall ends.
        await new Promise((resolve) => setImmediate(resolve));
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'free answer' } }],
        usage: { total_tokens: 5 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await callLlm({ messages: [{ role: 'user', content: 'Answer briefly.' }] });

    assert.equal(result?.provider, 'openrouter-free-backup');
    assert.deepEqual(attemptedModels, ['deepseek/deepseek-v4-flash', 'nvidia/nemotron-3.5-super-vl:free']);
  });

  it('bounds a stalled free model and preserves the independent fallback budget', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    delete process.env.OLLAMA_API_URL;

    let now = 1_000;
    Date.now = () => now;
    const timeoutBySignal = new Map<AbortSignal, number>();
    AbortSignal.timeout = ((delay: number) => {
      const signal = new AbortController().signal;
      timeoutBySignal.set(signal, delay);
      return signal;
    }) as typeof AbortSignal.timeout;

    const attempted: Array<{ model: string; timeout: number }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
      const timeout = timeoutBySignal.get(init?.signal as AbortSignal) ?? -1;
      attempted.push({ model: body.model || '', timeout });

      if (body.model === 'deepseek/deepseek-v4-flash') {
        return new Response('paid unavailable', { status: 503 });
      }
      if (body.model === 'nvidia/nemotron-3.5-super-vl:free') {
        now += timeout;
        throw Object.assign(new Error('free model timed out'), { name: 'TimeoutError' });
      }
      if (url.includes('llm.example.test')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'generic answer' } }],
          usage: { total_tokens: 5 },
        }), { status: 200 });
      }
      throw new Error(`unexpected attempt: ${body.model}`);
    }) as typeof fetch;

    const result = await callLlm({
      messages: [{ role: 'user', content: 'Answer briefly.' }],
      timeoutMs: 22_000,
    });

    assert.equal(result?.provider, 'generic');
    assert.deepEqual(attempted, [
      { model: 'deepseek/deepseek-v4-flash', timeout: 15_000 },
      { model: 'nvidia/nemotron-3.5-super-vl:free', timeout: 8_000 },
      { model: GENERIC_MODEL, timeout: 14_000 },
    ]);
  });

  it('keeps the default reserve for a self-hosted fallback when no Anthropic key is set', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.LLM_REASONING_PROVIDER;
    delete process.env.LLM_REASONING_MODEL;
    delete process.env.OLLAMA_API_URL;

    let now = 1_000;
    Date.now = () => now;
    const timeoutBySignal = new Map<AbortSignal, number>();
    AbortSignal.timeout = ((delay: number) => {
      const signal = new AbortController().signal;
      timeoutBySignal.set(signal, delay);
      return signal;
    }) as typeof AbortSignal.timeout;

    const attempted: Array<{ model: string; timeout: number }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
      const timeout = timeoutBySignal.get(init?.signal as AbortSignal) ?? -1;
      attempted.push({ model: body.model || '', timeout });
      if (url.includes('llm.example.test')) {
        return new Response(JSON.stringify({ choices: [{ message: { content: 'generic answer' } }], usage: { total_tokens: 5 } }), { status: 200 });
      }
      now += timeout;
      throw Object.assign(new Error('paid model stalled'), { name: 'TimeoutError' });
    }) as typeof fetch;

    const result = await callLlmReasoning({
      messages: [{ role: 'user', content: 'What happens next?' }],
      enableReasoning: false,
      timeoutMs: 22_000,
    });

    assert.equal(result?.provider, 'generic');
    assert.deepEqual(attempted, [
      { model: 'deepseek/deepseek-v4-flash', timeout: 15_000 },
      { model: GENERIC_MODEL, timeout: 7_000 },
    ]);
  });

  it('leaves the first provider half of a budget shorter than twice the fallback reserve', async () => {
    // The analyst's translation and data-routing calls run on 2.5 s. A fixed five-second reserve left OpenRouter 1 ms.
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    delete process.env.OLLAMA_API_URL;

    let now = 1_000;
    Date.now = () => now;
    const timeoutBySignal = new Map<AbortSignal, number>();
    AbortSignal.timeout = ((delay: number) => {
      const signal = new AbortController().signal;
      timeoutBySignal.set(signal, delay);
      return signal;
    }) as typeof AbortSignal.timeout;

    const attempted: Array<{ model: string; timeout: number }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
      const timeout = timeoutBySignal.get(init?.signal as AbortSignal) ?? -1;
      attempted.push({ model: body.model || '', timeout });
      if (url.includes('llm.example.test')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'generic answer' } }],
          usage: { total_tokens: 5 },
        }), { status: 200 });
      }
      now += timeout;
      throw Object.assign(new Error('paid model timed out'), { name: 'TimeoutError' });
    }) as typeof fetch;

    const result = await callLlm({
      messages: [{ role: 'user', content: 'Answer briefly.' }],
      timeoutMs: 2_500,
    });

    assert.equal(result?.provider, 'generic');
    assert.deepEqual(attempted, [
      { model: 'deepseek/deepseek-v4-flash', timeout: 1_250 },
      { model: GENERIC_MODEL, timeout: 1_250 },
    ]);
  });

  it('skips remaining OpenRouter entries instead of firing a 1 ms fetch once the fallback reserve is reached', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    delete process.env.OLLAMA_API_URL;

    let now = 1_000;
    Date.now = () => now;
    const timeoutBySignal = new Map<AbortSignal, number>();
    AbortSignal.timeout = ((delay: number) => {
      const signal = new AbortController().signal;
      timeoutBySignal.set(signal, delay);
      return signal;
    }) as typeof AbortSignal.timeout;

    const attempted: Array<{ model: string; timeout: number }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
      const timeout = timeoutBySignal.get(init?.signal as AbortSignal) ?? -1;
      attempted.push({ model: body.model || '', timeout });
      if (url.includes('llm.example.test')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'generic answer' } }],
          usage: { total_tokens: 5 },
        }), { status: 200 });
      }
      // Non-timeout 503 after spending half the 2.5 s budget: openrouter-free-backup must be skipped
      // so the independent generic fallback keeps its full 1,250 ms reserve.
      now += 1_250;
      return new Response('upstream overloaded', { status: 503 });
    }) as typeof fetch;

    const result = await callLlm({
      messages: [{ role: 'user', content: 'Answer briefly.' }],
      timeoutMs: 2_500,
    });

    assert.equal(result?.provider, 'generic');
    assert.deepEqual(attempted, [
      { model: 'deepseek/deepseek-v4-flash', timeout: 1_250 },
      { model: GENERIC_MODEL, timeout: 1_250 },
    ]);
  });

  it('supports explicitly bypassing the generic fallback with a stronger model override', async () => {
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.OLLAMA_API_URL;

    const postBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if ((init?.method || 'GET') === 'GET') {
        return new Response('', { status: 200 });
      }

      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      postBodies.push({ url, body });

      if (url.includes('llm.example.test')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'generic response' } }],
          usage: { total_tokens: 12 },
        }), { status: 200 });
      }

      return new Response(JSON.stringify({
        choices: [{ message: { content: 'openrouter response' } }],
        usage: { total_tokens: 64 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await callLlm({
      messages: [{ role: 'user', content: 'Use the better model.' }],
      providerOrder: ['openrouter'],
      modelOverrides: {
        openrouter: 'google/gemini-2.5-pro',
      },
    });

    assert.ok(result);
    assert.equal(result.provider, 'openrouter');
    assert.equal(result.model, 'google/gemini-2.5-pro');
    assert.equal(postBodies.length, 1);
    assert.equal(postBodies[0]?.url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(postBodies[0]?.body.model, 'google/gemini-2.5-pro');
    assert.deepEqual(postBodies[0]?.body.reasoning, { enabled: false });
  });

  it('logs a bounded error-body slice on non-stream provider failure', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    delete process.env.OLLAMA_API_URL;

    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(' ')); };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method || 'GET') === 'GET') {
        return new Response('', { status: 200 });
      }
      if (url.includes('openrouter.ai')) {
        return new Response(JSON.stringify({ error: { message: 'This model is not available in your region' } }), { status: 403 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'generic fallback' } }],
        usage: { total_tokens: 5 },
      }), { status: 200 });
    }) as typeof fetch;

    try {
      const result = await callLlm({ messages: [{ role: 'user', content: 'hi' }] });
      assert.ok(result);
      assert.equal(result.provider, 'generic');
      const errLine = warns.find((w) => w.includes('HTTP 403'));
      assert.ok(errLine, 'a 403 warn line must be emitted');
      assert.ok(errLine.includes('not available in your region'), 'the error body must be visible in the log');
    } finally {
      console.warn = originalWarn;
    }
  });

  it('reads at most the cap from an oversized/never-ending error body before falling back', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    delete process.env.OLLAMA_API_URL;

    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(' ')); };

    let cancelledCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method || 'GET') === 'GET') {
        return new Response('', { status: 200 });
      }
      if (url.includes('openrouter.ai')) {
        // First chunk exceeds the cap; a second read would hang forever.
        // The bounded reader must stop after chunk one and cancel — if it
        // tried to consume the full body (resp.text()), this test hangs.
        const enc = new TextEncoder();
        let emitted = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!emitted) {
              emitted = true;
              controller.enqueue(enc.encode(`REGION_BLOCK ${'x'.repeat(4000)}`));
            }
            // Never close: subsequent pulls stall until cancel.
            return new Promise(() => { /* hang */ });
          },
          cancel() { cancelledCount += 1; },
        });
        return new Response(body, { status: 403 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'generic fallback' } }],
        usage: { total_tokens: 5 },
      }), { status: 200 });
    }) as typeof fetch;

    try {
      const result = await callLlm({ messages: [{ role: 'user', content: 'hi' }] });
      assert.ok(result, 'fallback must complete despite the never-ending error body');
      assert.equal(result.provider, 'generic');
      const errLine = warns.find((w) => w.includes('HTTP 403'));
      assert.ok(errLine, 'a 403 warn line must be emitted');
      assert.ok(errLine.includes('REGION_BLOCK'), 'the leading body slice must be visible');
      const bodyPart = errLine.slice(errLine.indexOf('body=') + 5);
      assert.ok(bodyPart.length <= 300, `logged body must be capped at 300 chars, got ${bodyPart.length}`);
      assert.equal(cancelledCount, 2, 'each OpenRouter error-body stream must be cancelled after the bounded read');
    } finally {
      console.warn = originalWarn;
    }
  });

  it('falls back within an explicit provider order when the upper model fails', async () => {
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.OLLAMA_API_URL;

    const postUrls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if ((init?.method || 'GET') === 'GET') {
        return new Response('', { status: 200 });
      }

      postUrls.push(url);
      if (url.includes('openrouter.ai')) {
        return new Response('upstream error', { status: 503 });
      }

      return new Response(JSON.stringify({
        choices: [{ message: { content: 'generic fallback response' } }],
        usage: { total_tokens: 21 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await callLlm({
      messages: [{ role: 'user', content: 'Try the stronger model first.' }],
      providerOrder: ['openrouter', 'generic'],
      modelOverrides: {
        openrouter: 'google/gemini-2.5-pro',
      },
    });

    assert.ok(result);
    assert.equal(result.provider, 'generic');
    assert.equal(result.model, GENERIC_MODEL);
    assert.deepEqual(postUrls.filter(url => url.includes('/chat/completions')), [
      'https://openrouter.ai/api/v1/chat/completions',
      GENERIC_URL,
    ]);
  });

  it('stops re-sending the prompt to a model the provider rejects as unknown', async () => {
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.OLLAMA_API_URL;

    const attemptedModels: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      // The origin probe answers 200 — reachability was never the problem.
      if ((init?.method || 'GET') === 'GET') {
        return new Response('', { status: 200 });
      }

      if (url.includes('openrouter.ai')) {
        const model = String((JSON.parse(String(init?.body || '{}')) as Record<string, unknown>).model || '');
        attemptedModels.push(model);
        if (model !== 'ghost/ghost-model-v9') {
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'free fallback response' } }],
            usage: { total_tokens: 7 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          error: { message: 'ghost/ghost-model-v9 is not a valid model ID', code: 400 },
        }), { status: 400 });
      }

      return new Response(JSON.stringify({
        choices: [{ message: { content: 'generic fallback response' } }],
        usage: { total_tokens: 7 },
      }), { status: 200 });
    }) as typeof fetch;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await callLlm({
        messages: [{ role: 'user', content: `attempt ${attempt}` }],
        modelOverrides: { openrouter: 'ghost/ghost-model-v9' },
      });
      assert.equal(result?.provider, 'openrouter-free-backup', 'the fixed free fallback must keep serving every call');
    }

    const rejectedModelPosts = attemptedModels.filter(model => model === 'ghost/ghost-model-v9');
    assert.equal(
      rejectedModelPosts.length,
      2,
      `a model the provider rejects must stop being re-sent once quarantined, got ${rejectedModelPosts.length} attempts across 4 calls`,
    );
  });

  it('clears a prior model rejection as soon as the provider accepts the model', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;

    const model = 'ghost/ghost-model-v9';
    let postCount = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      postCount += 1;
      if (postCount === 2) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'provider accepted this model' } }],
          usage: { total_tokens: 5 },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        error: { message: `${model} is not a valid model ID` },
      }), { status: 400 });
    }) as typeof fetch;

    const common = {
      messages: [{ role: 'user', content: 'test' }],
      provider: 'openrouter',
      modelOverrides: { openrouter: model },
    } as const;

    assert.equal(await callLlm(common), null);
    assert.equal(
      await callLlm({ ...common, validate: () => false }),
      null,
      'application validation still rejects the payload',
    );
    assert.equal(await callLlm(common), null);

    assert.equal(
      isModelUsable('https://openrouter.ai/api/v1/chat/completions', model),
      true,
      'HTTP 200 proves the provider accepts the model and must reset the rejection streak',
    );
  });

  it('quarantines a rejected reasoning-stream model while its fallback keeps streaming', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    process.env.LLM_REASONING_PROVIDER = 'openrouter';
    process.env.LLM_REASONING_MODEL = 'ghost/ghost-model-v9';
    delete process.env.OLLAMA_API_URL;

    const attemptedModels: string[] = [];
    let fallbackPosts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });

      if (url.includes('openrouter.ai')) {
        const model = String((JSON.parse(String(init?.body || '{}')) as Record<string, unknown>).model || '');
        attemptedModels.push(model);
        return new Response(JSON.stringify({
          error: { message: 'ghost/ghost-model-v9 is not a valid model ID' },
        }), { status: 400 });
      }

      fallbackPosts += 1;
      const body = [
        'data: {"choices":[{"delta":{"content":"generic fallback"}}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n');
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as typeof fetch;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const output = await new Response(callLlmReasoningStream({
        messages: [{ role: 'user', content: `attempt ${attempt}` }],
      })).text();
      assert.match(output, /generic fallback/);
      assert.match(output, /"done":true/);
    }

    assert.equal(
      attemptedModels.filter(model => model === 'ghost/ghost-model-v9').length,
      2,
      'the quarantined stream model must be skipped before another completion request',
    );
    assert.equal(fallbackPosts, 4, 'the fallback must continue serving every stream');
  });

  it('clears a stream model rejection on HTTP success even when the stream is empty', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_REASONING_PROVIDER = 'openrouter';
    process.env.LLM_REASONING_MODEL = 'ghost/ghost-model-v9';
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;

    let postCount = 0;
    let ghostAttempts = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      postCount += 1;
      const model = String((JSON.parse(String(init?.body || '{}')) as Record<string, unknown>).model || '');
      if (model === 'ghost/ghost-model-v9') ghostAttempts += 1;
      if (model === 'ghost/ghost-model-v9' && ghostAttempts === 2) {
        return new Response('data: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(JSON.stringify({
        error: { message: 'ghost/ghost-model-v9 is not a valid model ID' },
      }), { status: 400 });
    }) as typeof fetch;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await new Response(callLlmReasoningStream({
        messages: [{ role: 'user', content: `attempt ${attempt}` }],
      })).text();
    }

    // One post per stream: user-typed text skips the NVIDIA free model (#8570).
    assert.equal(postCount, 3);
    assert.equal(ghostAttempts, 3);
    assert.equal(
      isModelUsable('https://openrouter.ai/api/v1/chat/completions', 'ghost/ghost-model-v9'),
      true,
      'the accepted empty stream resets the streak before the next rejection',
    );
  });
});

describe('a stale groq provider setting (#8885)', () => {
  const posts: string[] = [];
  let warns: string[] = [];
  let originalWarn: typeof console.warn;

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.GROQ_API_KEY = 'groq-test-key';
    delete process.env.OLLAMA_API_URL;
    delete process.env.LLM_API_URL;
    delete process.env.LLM_API_KEY;
    delete process.env.LLM_REASONING_MODEL;
    posts.length = 0;
    warns = [];
    originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(' ')); };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      posts.push(url);
      if ((JSON.parse(String(init?.body || '{}')) as { stream?: boolean }).stream) {
        return new Response('data: {"choices":[{"delta":{"content":"streamed"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'openrouter answer' } }],
        usage: { total_tokens: 5 },
      }), { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    console.warn = originalWarn;
  });

  it('LLM_TOOL_PROVIDER=groq degrades to the normal chain instead of throwing', async () => {
    process.env.LLM_TOOL_PROVIDER = 'groq';
    const result = await callLlmTool({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(result?.provider, 'openrouter');
    assert.deepEqual(posts, ['https://openrouter.ai/api/v1/chat/completions']);
    assert.ok(warns.some((w) => w.includes('LLM_TOOL_PROVIDER="groq" is not a known provider')));
  });

  it('LLM_TOOL_PROVIDER unset defaults to openrouter ahead of every other configured provider', async () => {
    delete process.env.LLM_TOOL_PROVIDER;
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    const result = await callLlmTool({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(result?.provider, 'openrouter');
    assert.deepEqual(posts, ['https://openrouter.ai/api/v1/chat/completions']);
  });

  it('LLM_REASONING_PROVIDER=groq degrades to the normal chain', async () => {
    process.env.LLM_REASONING_PROVIDER = 'groq';
    const result = await callLlmReasoning({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(result?.provider, 'openrouter');
    const output = await new Response(callLlmReasoningStream({ messages: [{ role: 'user', content: 'y' }] })).text();
    assert.match(output, /"done":true/);
    assert.ok(posts.every((url) => url === 'https://openrouter.ai/api/v1/chat/completions'), posts.join(', '));
  });

  it('drops groq from an explicit provider order and never contacts it', async () => {
    const result = await callLlm({ messages: [{ role: 'user', content: 'x' }], providerOrder: ['groq', 'openrouter'] });
    assert.equal(result?.provider, 'openrouter');
    assert.deepEqual(posts, ['https://openrouter.ai/api/v1/chat/completions']);
  });

  it('a forced groq provider returns null without sending the prompt', async () => {
    assert.equal(await callLlm({ messages: [{ role: 'user', content: 'x' }], provider: 'groq' }), null);
    assert.deepEqual(posts, []);
  });
});

describe('callLlmReasoningStream termination (#12121)', () => {
  const originalUsageTelemetry = process.env.USAGE_TELEMETRY;
  const originalAxiomToken = process.env.AXIOM_API_TOKEN;
  let capturedEvents: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = 'or-test-key';
    process.env.LLM_REASONING_PROVIDER = 'openrouter';
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-axiom-token';
    delete process.env.LLM_REASONING_MODEL;
    delete process.env.OLLAMA_API_URL;
    process.env.LLM_API_URL = GENERIC_URL;
    process.env.LLM_API_KEY = 'generic-test-key';
    process.env.LLM_MODEL = GENERIC_MODEL;
    capturedEvents = [];
  });

  afterEach(() => {
    if (originalUsageTelemetry === undefined) delete process.env.USAGE_TELEMETRY;
    else process.env.USAGE_TELEMETRY = originalUsageTelemetry;
    if (originalAxiomToken === undefined) delete process.env.AXIOM_API_TOKEN;
    else process.env.AXIOM_API_TOKEN = originalAxiomToken;
  });

  function stubStreamResponse(sseBody: string | ReadableStream<Uint8Array>): void {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.axiom.co')) {
        const parsed = JSON.parse(String(init?.body || '[]')) as Array<Record<string, unknown>>;
        capturedEvents.push(...parsed);
        return new Response('', { status: 200 });
      }
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      return new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as typeof fetch;
  }

  it('ignores empty provider keepalives between content and completion', async () => {
    stubStreamResponse('data:{"choices":[{"delta":{"content":"Ready"}}]}\n\ndata:   \n\ndata: [DONE]\n\n');
    const output = await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }], stage: 'chat-analyst',
    })).text();
    assert.match(output, /"deltaCount":1/);
    assert.match(output, /"done":true/);
  });

  it('does not mark an answer complete across a malformed provider frame', async () => {
    stubStreamResponse('data:{"choices":[{"delta":{"content":"is "}}]}\n\ndata: {bad\n\ndata: [DONE]\n\n');
    const output = await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }], stage: 'chat-analyst',
    })).text();
    assert.match(output, /"delta":"is "/);
    assert.doesNotMatch(output, /"done":true/);
    assert.equal(capturedEvents[0]?.ok, false);
  });

  it('closes without done and records truncated when the provider ends early without [DONE] or finish_reason', async () => {
    stubStreamResponse('data: {"choices":[{"delta":{"content":"Half an answer"}}]}\n\n');

    const output = await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }],
      stage: 'chat-analyst',
    })).text();

    assert.match(output, /"delta":"Half an answer"/);
    assert.doesNotMatch(output, /"done":true/);
    assert.equal(capturedEvents.length, 1);
    assert.equal(capturedEvents[0]?.ok, false);
    assert.equal(capturedEvents[0]?.reason, 'truncated');
  });

  for (const finishReason of ['length', 'max_tokens', 'max_output_tokens'] as const) {
    it(`closes without done and records length when finish_reason is "${finishReason}" even if [DONE] follows`, async () => {
      stubStreamResponse([
        `data: {"choices":[{"delta":{"content":"Cut off"},"finish_reason":"${finishReason}"}]}`,
        '',
        'data: {"choices":[]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n'));

      const output = await new Response(callLlmReasoningStream({
        messages: [{ role: 'user', content: 'status' }],
        stage: 'chat-analyst',
      })).text();

      assert.match(output, /"delta":"Cut off"/);
      assert.doesNotMatch(output, /"done":true/);
      assert.equal(capturedEvents.length, 1);
      assert.equal(capturedEvents[0]?.ok, false);
      assert.equal(capturedEvents[0]?.reason, 'length');
    });
  }

  it('closes without done and records truncated when finish_reason is "error" even if [DONE] follows', async () => {
    stubStreamResponse([
      'data: {"choices":[{"delta":{"content":"Partial"},"finish_reason":"error"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n'));

    const output = await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }],
      stage: 'chat-analyst',
    })).text();

    assert.match(output, /"delta":"Partial"/);
    assert.doesNotMatch(output, /"done":true/);
    assert.equal(capturedEvents.length, 1);
    assert.equal(capturedEvents[0]?.ok, false);
    assert.equal(capturedEvents[0]?.reason, 'truncated');
  });

  for (const finishReason of ['content_filter', 'safety', 'refusal'] as const) {
    it(`closes without done and records refusal when finish_reason is "${finishReason}" after partial content`, async () => {
      stubStreamResponse([
        `data: {"choices":[{"delta":{"content":"Partial"},"finish_reason":"${finishReason}"}]}`,
        '',
        'data: [DONE]',
        '',
      ].join('\n'));

      const output = await new Response(callLlmReasoningStream({
        messages: [{ role: 'user', content: 'status' }],
        stage: 'chat-analyst',
      })).text();

      assert.match(output, /"delta":"Partial"/);
      assert.doesNotMatch(output, /"done":true/);
      assert.deepEqual(capturedEvents.map(event => [event.ok, event.reason]), [[false, 'refusal']]);
    });
  }

  it('falls back to the next provider when a content-free stream ends with finish_reason "content_filter"', async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.axiom.co')) {
        capturedEvents.push(...(JSON.parse(String(init?.body || '[]')) as Array<Record<string, unknown>>));
        return new Response('', { status: 200 });
      }
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      attempts += 1;
      const body = attempts === 1
        ? 'data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\ndata: [DONE]\n\n'
        : 'data: {"choices":[{"delta":{"content":"Fallback complete"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;

    const output = await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }],
      stage: 'chat-analyst',
    })).text();

    assert.equal(attempts, 2);
    assert.match(output, /"delta":"Fallback complete"/);
    assert.match(output, /"deltaCount":1/);
    assert.match(output, /"done":true/);
    assert.deepEqual(capturedEvents.map(event => [event.ok, event.reason]), [[false, 'refusal'], [true, '']]);
  });

  it('preserves partial text and records truncation after a top-level provider error', async () => {
    let cancelled = false;
    const frames = [
      'data: {"choices":[{"delta":{"content":"Partial"}}]}',
      'data: {"error":{"message":"Provider disconnected"}}',
      'data: [DONE]',
      '',
    ].join('\n\n');
    stubStreamResponse(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(frames)); },
      cancel() { cancelled = true; },
    }));

    const output = await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }],
      stage: 'chat-analyst',
    })).text();

    assert.match(output, /"delta":"Partial"/);
    assert.doesNotMatch(output, /"done":true/);
    assert.deepEqual(capturedEvents.map(event => [event.ok, event.reason]), [[false, 'truncated']]);
    assert.equal(cancelled, true, 'release the upstream body even when the provider keeps it open');
  });

  it('emits done when finish_reason is "stop" without [DONE] or trailing newline', async () => {
    stubStreamResponse('data: {"choices":[{"delta":{"content":"Complete"},"finish_reason":"stop"}]}');

    const output = await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }],
      stage: 'chat-analyst',
    })).text();

    assert.match(output, /"delta":"Complete"/);
    assert.match(output, /"done":true/);
    assert.equal(capturedEvents.length, 1);
    assert.equal(capturedEvents[0]?.ok, true);
  });

  it('emits done when [DONE] arrives on the final line without a trailing newline', async () => {
    stubStreamResponse('data: {"choices":[{"delta":{"content":"Complete"}}]}\n\ndata: [DONE]');

    const output = await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }],
      stage: 'chat-analyst',
    })).text();

    assert.match(output, /"delta":"Complete"/);
    assert.match(output, /"done":true/);
    assert.equal(capturedEvents.length, 1);
    assert.equal(capturedEvents[0]?.ok, true);
  });

  it('falls back to the next provider when the first chunk ends at EOF without newline or finish marker', async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.axiom.co')) {
        capturedEvents.push(...(JSON.parse(String(init?.body || '[]')) as Array<Record<string, unknown>>));
        return new Response('', { status: 200 });
      }
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      attempts += 1;
      const body = attempts === 1
        ? 'data: {"choices":[{"delta":{"content":"Half"}}]}'
        : 'data: {"choices":[{"delta":{"content":"Fallback complete"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;

    const output = await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }],
      stage: 'chat-analyst',
    })).text();

    assert.equal(attempts, 2);
    assert.doesNotMatch(output, /"delta":"Half"/);
    assert.match(output, /"delta":"Fallback complete"/);
    assert.match(output, /"done":true/);
    assert.equal(capturedEvents.length, 2);
    assert.equal(capturedEvents[0]?.ok, false);
    assert.equal(capturedEvents[0]?.reason, 'truncated');
    assert.equal(capturedEvents[1]?.ok, true);
  });

  it('records truncated instead of empty when a content-free stream closes early before any finish marker', async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.axiom.co')) {
        capturedEvents.push(...(JSON.parse(String(init?.body || '[]')) as Array<Record<string, unknown>>));
        return new Response('', { status: 200 });
      }
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      attempts += 1;
      const body = attempts === 1
        ? 'data: {"choices":[{"delta":{"reasoning":"thinking"}}]}\n\n'
        : 'data: {"choices":[{"delta":{"content":"Recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;

    const output = await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }],
      stage: 'chat-analyst',
    })).text();

    assert.equal(attempts, 2);
    assert.match(output, /"delta":"Recovered"/);
    assert.match(output, /"done":true/);
    assert.equal(capturedEvents.length, 2);
    assert.equal(capturedEvents[0]?.ok, false);
    assert.equal(capturedEvents[0]?.reason, 'truncated');
    assert.equal(capturedEvents[1]?.ok, true);
  });

  it('retains length when a later stream read rejects after finish_reason: "length"', async () => {
    const encoder = new TextEncoder();
    let reads = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.axiom.co')) {
        capturedEvents.push(...(JSON.parse(String(init?.body || '[]')) as Array<Record<string, unknown>>));
        return new Response('', { status: 200 });
      }
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          reads += 1;
          if (reads === 1) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Cut off"},"finish_reason":"length"}]}\n\n'));
            return;
          }
          controller.error(new Error('socket reset'));
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;

    const output = await new Response(callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }],
      stage: 'chat-analyst',
    })).text();

    assert.match(output, /"delta":"Cut off"/);
    assert.doesNotMatch(output, /"done":true/);
    assert.equal(capturedEvents.length, 1);
    assert.equal(capturedEvents[0]?.ok, false);
    assert.equal(capturedEvents[0]?.reason, 'length');
  });

  it('does not record a truncated LLM error when the client cancels mid-stream after content', async () => {
    const encoder = new TextEncoder();
    let upstreamAborted = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.axiom.co')) {
        capturedEvents.push(...(JSON.parse(String(init?.body || '[]')) as Array<Record<string, unknown>>));
        return new Response('', { status: 200 });
      }
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n'));
          init?.signal?.addEventListener('abort', () => {
            upstreamAborted = true;
            controller.error(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;

    const stream = callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }],
      stage: 'chat-analyst',
    });
    const reader = stream.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.match(new TextDecoder().decode(first.value), /"delta":"Partial"/);
    await reader.cancel();
    await new Promise<void>((resolve) => { setImmediate(resolve); });

    assert.equal(upstreamAborted, true, 'client cancel must abort the upstream fetch');
    assert.equal(capturedEvents.length, 0, 'client cancel must not emit a provider error event');
  });

  it('does not record a truncated LLM error when clientSignal aborts mid-stream after content', async () => {
    const encoder = new TextEncoder();
    const clientAbort = new AbortController();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.axiom.co')) {
        capturedEvents.push(...(JSON.parse(String(init?.body || '[]')) as Array<Record<string, unknown>>));
        return new Response('', { status: 200 });
      }
      if ((init?.method || 'GET') === 'GET') return new Response('', { status: 200 });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n'));
          init?.signal?.addEventListener('abort', () => {
            controller.error(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;

    const stream = callLlmReasoningStream({
      messages: [{ role: 'user', content: 'status' }],
      stage: 'chat-analyst',
      signal: clientAbort.signal,
    });
    const reader = stream.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.match(new TextDecoder().decode(first.value), /"delta":"Partial"/);
    clientAbort.abort();
    const next = await reader.read();
    assert.equal(next.done, true);

    assert.equal(capturedEvents.length, 0, 'clientSignal abort must not emit a provider error event');
  });
});
