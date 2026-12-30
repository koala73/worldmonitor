import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  makePrediction,
  resolveScenarioLlmResult,
  enrichScenariosWithLLM,
  extractCriticalSignalBundle,
  __redisSetForTests,
  __setRedisStoreForTests,
  __callForecastLlmForTests,
  __setForecastLlmCallOverrideForTests,
  __setForecastLlmTransportForTests,
  __setForecastLlmRunDeadlineForTests,
} from '../scripts/seed-forecasts.mjs';
import { CHROME_UA } from '../scripts/_seed-utils.mjs';

const REAL_FETCH = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  __setRedisStoreForTests(null);
  __setForecastLlmCallOverrideForTests(null);
  __setForecastLlmTransportForTests(null);
  __setForecastLlmRunDeadlineForTests(null);
});

// ---- redisSet best-effort cache write now retries transient failures ----
describe('redisSet cache-write retry', () => {
  beforeEach(() => __setRedisStoreForTests(null)); // force the real fetch path

  it('retries a transient timeout and succeeds on the 2nd attempt', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      return { ok: true };
    };
    await __redisSetForTests('http://redis', 'tok', 'intelligence:market-implications:v1', { a: 1 }, 600);
    assert.equal(calls, 2, 'should retry once then succeed');
  });

  it('swallows the error after exhausting retries (best-effort) — 1 + 1 retry', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; throw new Error('ECONNRESET'); };
    await assert.doesNotReject(() => __redisSetForTests('http://redis', 'tok', 'k', { a: 1 }, 600));
    assert.equal(calls, 2, 'withRetry(1) => 2 total attempts');
  });

  it('does not retry a non-retryable 4xx', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return { ok: false, status: 400 }; };
    await __redisSetForTests('http://redis', 'tok', 'k', { a: 1 }, 600);
    assert.equal(calls, 1, '4xx is nonRetryable → bail immediately');
  });

  it('retries a 503 then succeeds', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return calls === 1 ? { ok: false, status: 503 } : { ok: true }; };
    await __redisSetForTests('http://redis', 'tok', 'k', { a: 1 }, 600);
    assert.equal(calls, 2, '5xx is retryable');
  });

  it('sends the standard User-Agent header on cache writes', async () => {
    let seenHeaders = null;
    globalThis.fetch = async (_url, init) => {
      seenHeaders = init.headers;
      return { ok: true };
    };
    await __redisSetForTests('http://redis', 'tok', 'k', { a: 1 }, 600);
    assert.equal(seenHeaders?.['User-Agent'], CHROME_UA);
  });
});

// ---- LLM provider retry budget bumped 2 -> 3 (=4 attempts) ----
describe('forecast LLM provider retries', () => {
  const OLD_KEY = process.env.OPENROUTER_API_KEY;
  beforeEach(() => { process.env.OPENROUTER_API_KEY = 'test-key'; });
  afterEach(() => { if (OLD_KEY === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = OLD_KEY; });

  it('survives 3 consecutive transport failures then succeeds (proves maxRetries>=3)', async () => {
    let calls = 0;
    __setForecastLlmTransportForTests({
      fetch: async () => {
        calls += 1;
        if (calls <= 3) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ETIMEDOUT' } });
        return { ok: true, json: async () => ({ choices: [{ message: { content: 'A valid forecast LLM response over twenty chars.' } }], model: 'test-model' }) };
      },
    });
    const res = await __callForecastLlmForTests('sys', 'user', { providerOrder: ['openrouter'], stage: 'default', retryDelayMs: 1 });
    assert.ok(res && res.text, 'should succeed on the 4th attempt');
    assert.equal(calls, 4, '1 initial + 3 retries');
  });

  it('gives up after 4 attempts when the provider never recovers', async () => {
    let calls = 0;
    __setForecastLlmTransportForTests({ fetch: async () => { calls += 1; throw new Error('fetch failed'); } });
    const res = await __callForecastLlmForTests('sys', 'user', { providerOrder: ['openrouter'], stage: 'default', retryDelayMs: 1 });
    assert.equal(res, null, 'exhausted provider returns null');
    assert.equal(calls, 4, '1 initial + 3 retries');
  });
});

// ---- scenario stage re-calls the LLM once on a validation_failed (0 scenarios) ----
describe('resolveScenarioLlmResult validation retry', () => {
  const predictions = [
    makePrediction('conflict', 'Middle East', 'Escalation risk: Iran', 0.7, 0.6, '7d', [{ type: 'cii', value: 'Iran CII 85', weight: 0.4 }]),
  ];
  const validCasePayload = JSON.stringify([{ index: 0, baseCase: 'This is a base case narrative well over twenty characters long.' }]);

  it('retries once when the first response validates to zero, then accepts the valid one (and logs the retry)', async () => {
    let calls = 0;
    const logs = [];
    const origLog = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    try {
      __setForecastLlmCallOverrideForTests(async () => {
        calls += 1;
        return { text: calls === 1 ? '[]' : validCasePayload, model: 'm', provider: 'p' };
      });
      const out = await resolveScenarioLlmResult(predictions, {});
      assert.equal(calls, 2, 'empty first response triggers exactly one retry');
      assert.ok(out.result, 'returns a usable result');
      assert.equal(out.validCases.length, 1, 'second response validated');
    } finally {
      console.log = origLog;
    }
    assert.ok(logs.some((l) => l.includes('validation retry')), 'emits a log line when the retry fires');
  });

  it('stops after the bounded retry when every response is empty (returns last)', async () => {
    let calls = 0;
    __setForecastLlmCallOverrideForTests(async () => { calls += 1; return { text: '[]', model: 'm', provider: 'p' }; });
    const out = await resolveScenarioLlmResult(predictions, {});
    assert.equal(calls, 2, 'default 1 retry => 2 total attempts, no infinite loop');
    assert.ok(out.result, 'still returns the last (empty) LLM result for downstream logging');
    assert.equal(out.valid.length + out.validCases.length, 0);
  });

  it('does not retry when the first response is already valid', async () => {
    let calls = 0;
    __setForecastLlmCallOverrideForTests(async () => { calls += 1; return { text: validCasePayload, model: 'm', provider: 'p' }; });
    const out = await resolveScenarioLlmResult(predictions, {});
    assert.equal(calls, 1, 'valid first response => no retry');
    assert.equal(out.validCases.length, 1);
  });

  it('tries a fallback provider after the primary validates to zero narratives', async () => {
    const oldOpenRouterKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = 'openrouter-key';
    const providers = [];
    try {
      __setForecastLlmTransportForTests({
        fetch: async (_url, init) => {
          const provider = JSON.parse(init.body).model.endsWith(':free') ? 'openrouter-free-backup' : 'openrouter';
          providers.push(provider);
          return {
            ok: true,
            json: async () => ({
              model: `${provider}-model`,
              choices: [{
                message: {
                  content: provider === 'openrouter-free-backup'
                    ? 'The provider returned a semantically empty JSON payload: []'
                    : validCasePayload,
                },
              }],
            }),
          };
        },
      });
      const out = await resolveScenarioLlmResult(predictions, { providerOrder: ['openrouter-free-backup', 'openrouter'], retryDelayMs: 1 });
      assert.deepEqual(providers, ['openrouter-free-backup', 'openrouter']);
      assert.equal(out.result.provider, 'openrouter');
      assert.equal(out.validCases.length, 1);
    } finally {
      if (oldOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = oldOpenRouterKey;
    }
  });
});

describe('forecast LLM length-limit handling and combined max_tokens', () => {
  const ENV_KEYS = ['OPENROUTER_API_KEY', 'USAGE_TELEMETRY', 'AXIOM_API_TOKEN', 'FORECAST_LLM_COMBINED_PROVIDER_ORDER', 'FORECAST_LLM_PROVIDER_ORDER'];
  const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = 'test-key';
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-axiom-token';
    delete process.env.FORECAST_LLM_COMBINED_PROVIDER_ORDER;
    delete process.env.FORECAST_LLM_PROVIDER_ORDER;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('rejects finish_reason=length, records reason=length telemetry, and falls back to the next provider', async () => {
    const telemetryEvents = [];
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('api.axiom.co')) {
        telemetryEvents.push(...JSON.parse(String(init.body || '[]')));
        return { ok: true, json: async () => ({}) };
      }
      throw new Error(`unexpected global fetch: ${url}`);
    };

    const modelsAttempted = [];
    __setForecastLlmTransportForTests({
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        modelsAttempted.push(body.model);
        const isBackup = body.model.endsWith(':free');
        return {
          ok: true,
          json: async () => ({
            model: body.model,
            choices: [{
              message: { content: isBackup ? 'Complete fallback response over twenty characters.' : '[{"index":0,"scenario":"Truncated mid-sentence because cap hit' },
              finish_reason: isBackup ? 'stop' : 'length',
            }],
            usage: { prompt_tokens: 500, completion_tokens: isBackup ? 120 : 1500, total_tokens: isBackup ? 620 : 2000 },
          }),
        };
      },
    });

    const res = await __callForecastLlmForTests('sys', 'user', {
      providerOrder: ['openrouter', 'openrouter-free-backup'],
      stage: 'combined',
      retryDelayMs: 1,
    });

    assert.equal(modelsAttempted.length, 2);
    assert.equal(res?.provider, 'openrouter-free-backup');
    assert.equal(telemetryEvents.length, 2);
    assert.equal(telemetryEvents[0].ok, false);
    assert.equal(telemetryEvents[0].reason, 'length');
    assert.equal(telemetryEvents[0].tokens_completion, 1500);
    assert.equal(telemetryEvents[1].ok, true);
    assert.equal(telemetryEvents[1].reason, '');
  });

  it('returns provider_failed when every provider is cut off by finish_reason=length', async () => {
    const telemetryEvents = [];
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('api.axiom.co')) {
        telemetryEvents.push(...JSON.parse(String(init.body || '[]')));
        return { ok: true, json: async () => ({}) };
      }
      throw new Error(`unexpected global fetch: ${url}`);
    };

    __setForecastLlmTransportForTests({
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        return {
          ok: true,
          json: async () => ({
            model: body.model,
            choices: [{
              message: { content: '[{"index":0,"scenario":"Cut off before closing the JSON array' },
              finish_reason: 'length',
            }],
            usage: { prompt_tokens: 500, completion_tokens: 1500, total_tokens: 2000 },
          }),
        };
      },
    });

    const res = await __callForecastLlmForTests('sys', 'user', {
      providerOrder: ['openrouter'],
      stage: 'combined',
      returnFailureReason: true,
      retryDelayMs: 1,
    });

    assert.equal(res?.text, '');
    assert.equal(res?.failureReason, 'provider_failed');
    assert.equal(telemetryEvents.length, 1);
    assert.equal(telemetryEvents[0].ok, false);
    assert.equal(telemetryEvents[0].reason, 'length');
  });

  it('passes an explicit max_tokens cap above 1500 for the combined stage and does not cache length-limited replies', async () => {
    const store = {};
    __setRedisStoreForTests(store);
    const telemetryEvents = [];
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('api.axiom.co')) {
        telemetryEvents.push(...JSON.parse(String(init.body || '[]')));
        return { ok: true, json: async () => ({}) };
      }
      throw new Error(`unexpected global fetch: ${url}`);
    };

    process.env.FORECAST_LLM_COMBINED_PROVIDER_ORDER = 'openrouter';
    const pred = makePrediction(
      'military',
      'Middle East',
      'Strait of Hormuz tanker disruption escalates',
      0.7,
      0.75,
      '7d',
      [
        { type: 'acled', value: 'ACLED kinetic incidents +34% vs 14d baseline', weight: 0.45 },
        { type: 'ais', value: 'AIS dark-vessel count rose to 19 in corridor', weight: 0.35 },
      ],
    );
    pred.newsContext = [
      'Maritime security bulletin flags unmanned vessel sightings near shipping lane',
      'Energy insurers revise war-risk surcharge schedule for transit corridors',
    ];
    pred.caseFile = {
      supportingEvidence: [
        { summary: 'ACLED kinetic incidents +34% vs 14d baseline', weight: 0.78 },
        { summary: 'AIS dark-vessel count rose to 19 in corridor', weight: 0.66 },
      ],
      counterEvidence: [{ summary: 'Diplomatic channel remains active in Muscat' }],
      triggers: ['Confirmed kinetic hit on commercial hull'],
      actorLenses: [{ actor: 'Littoral Naval Command' }],
    };

    const requests = [];
    __setForecastLlmTransportForTests({
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        requests.push(body);
        return {
          ok: true,
          json: async () => ({
            model: body.model,
            choices: [{
              message: {
                content: '[{"index":0,"scenario":"ACLED kinetic incidents rose 34% with AIS dark-vessel count at 19 in the Strait of Hormuz corridor, cut off mid-sentence',
              },
              finish_reason: 'length',
            }],
            usage: { prompt_tokens: 900, completion_tokens: body.max_tokens, total_tokens: 900 + body.max_tokens },
          }),
        };
      },
    });

    const meta = await enrichScenariosWithLLM([pred]);

    assert.equal(requests.length, 1);
    assert.ok(requests[0].max_tokens >= 3000, `expected combined max_tokens >= 3000, got ${requests[0].max_tokens}`);
    assert.equal(meta.combined.succeeded, false);
    assert.equal(meta.combined.failureReason, 'call_failed');
    assert.equal(Object.keys(store).length, 0, 'length-limited reply must not be cached');
    assert.equal(telemetryEvents.length, 1);
    assert.equal(telemetryEvents[0].stage, 'combined');
    assert.equal(telemetryEvents[0].ok, false);
    assert.equal(telemetryEvents[0].reason, 'length');
  });
});

describe('critical_signals output budget (#13111)', () => {
  const ENV = {
    OPENROUTER_API_KEY: 'test-key',
    UPSTASH_REDIS_REST_URL: 'http://redis',
    UPSTASH_REDIS_REST_TOKEN: 'tok',
    USAGE_TELEMETRY: undefined,
    FORECAST_LLM_CRITICAL_PROVIDER_ORDER: undefined,
    FORECAST_LLM_CRITICAL_MODEL_OPENROUTER: undefined,
  };
  const savedEnv = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
  const applyEnv = (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  beforeEach(() => {
    applyEnv(ENV);
    __setRedisStoreForTests({});
  });
  afterEach(() => applyEnv(savedEnv));

  it('leaves room for a frame on every candidate after the model has reasoned', async () => {
    // Token costs measured on google/gemini-3.5-flash with stored production
    // inputs: about 1,150 reasoning tokens at its default effort, none at
    // "minimal", and up to 200 output tokens per frame. It rejects a request
    // that turns reasoning off.
    const FRAME_TOKENS = 200;
    __setForecastLlmTransportForTests({
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        const indexes = [...body.messages[1].content.matchAll(/^\[(\d+)\] threat=/gm)].map((match) => Number(match[1]));
        const reasoningOff = body.reasoning?.enabled === false || body.reasoning?.effort === 'none';
        if (reasoningOff) return { ok: false, status: 400, headers: new Headers() };
        const reasoningTokens = body.reasoning?.effort === 'minimal' ? 0 : 1150;
        const wanted = reasoningTokens + indexes.length * FRAME_TOKENS;
        const truncated = wanted > body.max_tokens;
        const frames = indexes.map((index) => ({
          index, primaryKind: 'route_blockage', impactHints: ['shipping'], strength: 0.8, confidence: 0.8,
        }));
        return {
          ok: true,
          json: async () => ({
            model: body.model,
            choices: [{
              message: { content: truncated ? '[{"index": 0,' : JSON.stringify(frames) },
              finish_reason: truncated ? 'length' : 'stop',
            }],
            usage: { completion_tokens: Math.min(wanted, body.max_tokens) },
          }),
        };
      },
    });

    const bundle = await extractCriticalSignalBundle({
      newsInsights: {
        topStories: Array.from({ length: 10 }, (_, i) => ({
          primaryTitle: `Iran threatens closure of the Strait of Hormuz after tanker strike ${i}`,
          primaryLink: `https://example.com/hormuz-${i}`,
          threatLevel: 'critical',
          sourceCount: 5,
          isAlert: true,
        })),
      },
    });

    assert.equal(bundle.candidateCount, 8, 'the stage sends its maximum number of candidates');
    assert.equal(bundle.failureReason, '');
    assert.equal(bundle.source, 'live');
    assert.equal(bundle.extractedFrameCount, 8);
    assert.equal(bundle.fallbackNewsSignalCount, 0);
  });
});
