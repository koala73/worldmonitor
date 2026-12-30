// A summary that stopped at the 100-token limit reads like a finished one, so
// it must be refused rather than served and cached for 24 hours under a key
// every caller with the same headlines shares (#11589). Production llm_call
// telemetry, 2026-10-31 to 2026-11-30: 14 summarize-article answers that used
// exactly the 100-token budget were served as successes. The direct path did
// not log finish_reason, so these are likely, not confirmed, cut-offs.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { summarizeArticle } from '../server/worldmonitor/news/v1/summarize-article.ts';
import { __testing__ as llmHealth } from '../server/_shared/llm-health.ts';

const ENV_KEYS = [
  'OPENROUTER_API_KEY', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'OLLAMA_API_URL',
  'OLLAMA_MODEL', 'ANTHROPIC_API_KEY', 'LOCAL_API_MODE', 'WORLDMONITOR_VALID_KEYS',
  'LLM_API_URL', 'LLM_API_KEY', 'LLM_MODEL',
] as const;
const originalEnv = new Map<string, string | undefined>();
const originalFetch = globalThis.fetch;

const CUT_OFF = 'Iran and Israel exchanged strikes overnight as regional mediators pressed both sides to';
const WHOLE = 'Iran and Israel exchanged strikes overnight. Mediators are pressing both sides to stop.';

type Reply = { content: string; finishReason?: string; completionTokens: number };

/** Stubs the OpenRouter chat endpoint and Upstash; returns the summary-cache writes. */
function stub(replies: Reply[]) {
  const providerCalls: Array<{ max_tokens: number }> = [];
  const cacheWrites: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.host === 'redis.example.test') {
      if (init?.method === 'POST' && url.pathname === '/') {
        const command = JSON.parse(String(init.body)) as string[];
        if (String(command[0]).toUpperCase() === 'SET' && String(command[1]).includes('summary:')) {
          cacheWrites.push(String(command[1]));
        }
        return Response.json({ result: 'OK' });
      }
      if (url.pathname === '/pipeline') {
        const batch = JSON.parse(String(init?.body)) as unknown[][];
        return Response.json(batch.map(() => ({ result: null })));
      }
      return Response.json({ result: null });
    }
    if (url.host === 'openrouter.ai' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { max_tokens: number };
      providerCalls.push(body);
      const reply = replies[Math.min(providerCalls.length - 1, replies.length - 1)]!;
      return Response.json({
        choices: [{
          message: { content: reply.content },
          ...(reply.finishReason === undefined ? {} : { finish_reason: reply.finishReason }),
        }],
        usage: { total_tokens: 400 + reply.completionTokens, prompt_tokens: 400, completion_tokens: reply.completionTokens },
      });
    }
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  return { providerCalls, cacheWrites };
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    originalEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-redis-token';
  process.env.WORLDMONITOR_VALID_KEYS = 'test-operator-key';
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  llmHealth.reset();
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  originalEnv.clear();
});

let seq = 0;
function briefRequest() {
  seq += 1;
  return {
    provider: 'openrouter',
    headlines: [`Iran and Israel exchange strikes overnight ${seq}`, `Mediators press for a ceasefire ${seq}`],
    mode: 'brief',
    geoContext: '',
    variant: 'full',
    lang: 'en',
    systemAppend: '',
    bodies: [],
  };
}

function premiumContext() {
  const request = new Request('https://api.worldmonitor.app/api/news/v1/summarize-article', {
    method: 'POST',
    headers: { 'x-real-ip': '203.0.113.9', 'X-WorldMonitor-Key': 'test-operator-key' },
  });
  return { request, pathParams: {}, headers: {} } as never;
}

describe('summarize-article refuses an answer cut off at the token limit', () => {
  it('does not serve or cache a reply the provider stopped for length, and lets the client fall back', async () => {
    const { providerCalls, cacheWrites } = stub([{ content: CUT_OFF, finishReason: 'length', completionTokens: 100 }]);
    const response = await summarizeArticle(premiumContext(), briefRequest() as never);
    assert.equal(providerCalls.length, 1);
    assert.equal(response.summary, '');
    assert.equal(response.status, 'SUMMARIZE_STATUS_ERROR');
    assert.equal(response.fallback, true, 'the client tries its next provider');
    assert.deepEqual(cacheWrites, []);
  });

  it('treats a reply that used the whole budget with no finish_reason as cut off', async () => {
    const { cacheWrites } = stub([{ content: CUT_OFF, completionTokens: 100 }]);
    const response = await summarizeArticle(premiumContext(), briefRequest() as never);
    assert.equal(response.summary, '');
    assert.deepEqual(cacheWrites, []);
  });

  it('serves and caches a reply that finished normally', async () => {
    const { cacheWrites } = stub([{ content: WHOLE, finishReason: 'stop', completionTokens: 24 }]);
    const response = await summarizeArticle(premiumContext(), briefRequest() as never);
    assert.equal(response.summary, WHOLE);
    assert.equal(response.status, 'SUMMARIZE_STATUS_SUCCESS');
    assert.equal(cacheWrites.length, 1);
  });

  it('asks the provider again on the next request after a cut-off reply', async () => {
    const request = briefRequest();
    const { providerCalls } = stub([
      { content: CUT_OFF, finishReason: 'length', completionTokens: 100 },
      { content: WHOLE, finishReason: 'stop', completionTokens: 24 },
    ]);
    const first = await summarizeArticle(premiumContext(), request as never);
    const second = await summarizeArticle(premiumContext(), request as never);
    assert.equal(first.summary, '');
    assert.equal(second.summary, WHOLE);
    assert.equal(providerCalls.length, 2);
  });
});
