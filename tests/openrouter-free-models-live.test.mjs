/**
 * Live checks that both OpenRouter free-chain models are still usable for free.
 *
 * Run with LIVE_OPENROUTER_FREE_MODELS_TESTS=1. The default test suite runs only
 * the fixture cases, so OpenRouter availability does not affect deterministic
 * CI. Set OPENROUTER_API_KEY as well to add a real-completion check.
 *
 * A model OpenRouter stops serving for free drops out of the public /models
 * listing while its `:free` slug starts answering HTTP 404 "This model is
 * unavailable for free". That happened to `openai/gpt-oss-20b:free` (found
 * 2026-08-28) and `minimax/minimax-m3:free` (found 2026-09-24, #8570), and each
 * time the backup leg was dead for an unknown span because nothing looked.
 *
 * The keyless checks read the listing and each model's /endpoints: the model
 * must be listed at zero price, not expire within EXPIRY_WARNING_DAYS, and keep
 * a zero-price endpoint whose provider OPENROUTER_PROVIDER_ROUTING does not
 * ignore. When every such endpoint reports a degraded (negative) status, the
 * endpoint check passes only if a real completion returns content, which needs
 * the key (see endpointProblem). A listed model can still refuse calls (inkling:free answered 403
 * while listed) or accept a request and return empty assistant content, which
 * only the keyed completion check can see.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  OPENROUTER_FREE_BACKUP_MODEL,
  OPENROUTER_FREE_PRIMARY_MODEL,
  OPENROUTER_PROVIDER_ROUTING,
} = require('../scripts/lib/llm-model-policy.cjs');

const LIVE = process.env.LIVE_OPENROUTER_FREE_MODELS_TESTS === '1';
const API_KEY = process.env.OPENROUTER_API_KEY || '';
const FREE_CHAIN = [OPENROUTER_FREE_PRIMARY_MODEL, OPENROUTER_FREE_BACKUP_MODEL];
const EXPIRY_WARNING_DAYS = 14;
const DAY_MS = 86_400_000;
const OPENROUTER_API = 'https://openrouter.ai/api/v1';
const HEADERS = { Accept: 'application/json', 'User-Agent': 'worldmonitor-free-model-probe' };

/** Problems with one /models listing entry, or [] when it is usable. */
function listingProblems(model, entry, now) {
  if (!entry) {
    return [`${model} is delisted from OpenRouter, so every call returns HTTP 404`];
  }
  const problems = [];
  const { pricing, expiration_date: expiration } = entry;
  if (Number(pricing?.prompt) !== 0 || Number(pricing?.completion) !== 0) {
    problems.push(`${model} is no longer free (prompt ${pricing?.prompt}, completion ${pricing?.completion})`);
  }
  if (expiration) {
    const expiresAt = Date.parse(expiration);
    if (!Number.isFinite(expiresAt) || expiresAt - now < EXPIRY_WARNING_DAYS * DAY_MS) {
      problems.push(`${model} expires on ${expiration}, within ${EXPIRY_WARNING_DAYS} days`);
    }
  }
  return problems;
}

/** Endpoints production can be routed to: zero price, provider not ignored. */
function freeEndpoints(endpoints, ignoredProviders) {
  return (endpoints || []).filter((endpoint) => {
    const providerSlug = String(endpoint.tag || '').split('/')[0];
    return Number(endpoint.pricing?.prompt) === 0
      && Number(endpoint.pricing?.completion) === 0
      && !ignoredProviders.includes(providerSlug);
  });
}

/**
 * Why a model has no free endpoint production can rely on, or null when it has one.
 *
 * OpenRouter does not document the endpoint `status` field. Values below 0 track
 * low recent uptime: on 2026-12-19 three free endpoints reported -5 at 0-52%
 * 30-minute uptime, and nemotron-3.5-super-vl:free answered 14 of 14
 * production-shape calls while its only endpoint reported -5. A negative status
 * is therefore a degradation signal, not proof the endpoint is down.
 *
 * A model whose free endpoints are all degraded passes only when a real
 * completion returned content (`answered === true`). Without a key
 * (`answered === undefined`) it still fails: nothing else can tell a degraded
 * endpoint from a dead one.
 */
function endpointProblem(model, endpoints, ignoredProviders, answered) {
  const free = freeEndpoints(endpoints, ignoredProviders);
  if (free.length === 0) {
    return `${model} has no zero-price endpoint outside OPENROUTER_PROVIDER_ROUTING.ignore`;
  }
  if (free.some((endpoint) => Number(endpoint.status ?? 0) >= 0) || answered === true) return null;
  const statuses = free.map((endpoint) => endpoint.status).join(', ');
  const unconfirmed = answered === false
    ? 'no real completion returned content'
    : 'no OPENROUTER_API_KEY was set to confirm it with a real completion';
  return `${model}'s only zero-price endpoints report a degraded status (${statuses}) and ${unconfirmed}`;
}

/**
 * A completion status that says the model is gone or refused for this account
 * fails. 429 and 5xx are transient upstream load, which the chain already
 * walks past, so they pass.
 */
function completionRefused(status) {
  return !(status >= 200 && status < 300) && status !== 429 && status < 500;
}

/**
 * Production `callLlm` treats empty `choices` / blank message content as a
 * failed attempt (`reason: 'empty'`). A 200 with no usable assistant text must
 * fail the probe the same way — listing checks alone cannot see that shape.
 */
function completionContentUsable(body) {
  const content = body?.choices?.[0]?.message?.content;
  return typeof content === 'string' && content.trim().length > 0;
}

/**
 * One production-shape completion. Returns the HTTP status and parsed body.
 * Production's request shape, so a routing or data-policy refusal shows up here
 * the way it would in the seeders.
 */
async function requestCompletion(model) {
  const response = await fetch(`${OPENROUTER_API}/chat/completions`, {
    method: 'POST',
    headers: {
      ...HEADERS,
      Authorization: `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://worldmonitor.app',
      'X-Title': 'World Monitor',
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'Reply with the word ok.' }],
      max_tokens: 1,
      reasoning: { enabled: false },
      provider: OPENROUTER_PROVIDER_ROUTING,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Whether any of a few completions returned content, to confirm a degraded
 * endpoint still serves. A throw, a non-2xx status, or empty content counts as
 * a failed attempt. `request` and `wait` are injectable for the fixture cases.
 */
async function answersCompletion(model, { attempts = 3, request = requestCompletion, wait = delay } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await wait(2_000);
    const { status, body } = await request(model).catch(() => ({ status: 0, body: {} }));
    if (status >= 200 && status < 300 && completionContentUsable(body)) return true;
  }
  return false;
}

async function fetchJson(url, init = {}) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  assert.equal(response.ok, true, `${url} returned HTTP ${response.status}`);
  return response.json();
}

const REPLACE_HINT = 'Pick a live replacement in scripts/lib/llm-model-policy.cjs and verify it with a real completion.';

describe('OpenRouter free chain policy', () => {
  it('keeps the primary and backup in different model families', () => {
    const vendor = (model) => model.split('/')[0];
    assert.notEqual(
      vendor(OPENROUTER_FREE_PRIMARY_MODEL),
      vendor(OPENROUTER_FREE_BACKUP_MODEL),
      'one vendor quota exhaustion must not take out both free legs',
    );
    for (const model of FREE_CHAIN) assert.match(model, /:free$/);
  });

  it('flags a delisted, priced, or soon-expiring listing entry', () => {
    const now = Date.parse('2026-09-24T00:00:00Z');
    const free = { pricing: { prompt: '0', completion: '0' }, expiration_date: null };
    assert.deepEqual(listingProblems('a/b:free', free, now), []);
    assert.match(listingProblems('a/b:free', undefined, now)[0], /delisted/);
    assert.match(listingProblems('a/b:free', { ...free, pricing: { prompt: '0.1', completion: '0' } }, now)[0], /no longer free/);
    assert.match(listingProblems('a/b:free', { ...free, pricing: undefined }, now)[0], /no longer free/);
    assert.match(listingProblems('a/b:free', { ...free, expiration_date: '2026-09-25' }, now)[0], /expires on 2026-09-25/);
    assert.match(listingProblems('a/b:free', { ...free, expiration_date: 'soon' }, now)[0], /expires on soon/);
    assert.deepEqual(listingProblems('a/b:free', { ...free, expiration_date: '2026-12-31' }, now), []);
  });

  it('counts only zero-price endpoints from providers production does not ignore', () => {
    const endpoint = { tag: 'nvidia', status: 0, pricing: { prompt: '0', completion: '0' } };
    const ignored = ['novita', 'deepseek'];
    assert.equal(endpointProblem('a/b:free', [endpoint], ignored), null);
    assert.match(endpointProblem('a/b:free', [{ ...endpoint, tag: 'novita/fp8' }], ignored), /no zero-price endpoint/);
    assert.match(endpointProblem('a/b:free', [{ ...endpoint, pricing: { prompt: '0.2', completion: '0' } }], ignored), /no zero-price endpoint/);
    assert.match(endpointProblem('a/b:free', undefined, ignored), /no zero-price endpoint/);
    // A degraded endpoint from an ignored provider is still no endpoint at all,
    // even when a completion answered (it was served by someone else).
    assert.match(endpointProblem('a/b:free', [{ ...endpoint, tag: 'novita', status: -5 }], ignored, true), /no zero-price endpoint/);
  });

  it('accepts a degraded-only endpoint only when a real completion returned content', () => {
    // 2026-12-19: nvidia/nemotron-3.5-super-vl:free reported status -5 with 0%
    // 30-minute uptime while it answered 14 of 14 production-shape calls.
    const degraded = { tag: 'nvidia', status: -5, pricing: { prompt: '0', completion: '0' } };
    assert.equal(endpointProblem('a/b:free', [degraded], [], true), null);
    assert.match(endpointProblem('a/b:free', [degraded], [], false), /degraded status \(-5\).*no real completion returned content/);
    assert.match(endpointProblem('a/b:free', [degraded], [], undefined), /degraded status \(-5\).*OPENROUTER_API_KEY/);
    // One healthy endpoint is enough without a completion.
    assert.equal(endpointProblem('a/b:free', [degraded, { ...degraded, tag: 'other', status: 0 }], []), null);
    // A missing status counts as healthy, as before.
    assert.equal(endpointProblem('a/b:free', [{ ...degraded, status: undefined }], []), null);
  });

  it('retries a degraded-endpoint confirmation until a completion returns content', async () => {
    const run = async (replies) => {
      const calls = [];
      const waits = [];
      const answered = await answersCompletion('a/b:free', {
        request: async (model) => {
          calls.push(model);
          const reply = replies[calls.length - 1];
          if (reply instanceof Error) throw reply;
          return reply;
        },
        wait: async (ms) => { waits.push(ms); },
      });
      return { answered, calls: calls.length, waits };
    };
    const ok = { status: 200, body: { choices: [{ message: { content: 'ok' } }] } };
    const empty = { status: 200, body: { choices: [{ message: { content: ' ' } }] } };
    const limited = { status: 429, body: {} };

    assert.deepEqual(await run([ok]), { answered: true, calls: 1, waits: [] });
    assert.deepEqual(await run([limited, ok]), { answered: true, calls: 2, waits: [2_000] });
    assert.deepEqual(await run([new Error('timeout'), empty, ok]), { answered: true, calls: 3, waits: [2_000, 2_000] });
    assert.deepEqual(await run([limited, empty, new Error('timeout'), ok]), { answered: false, calls: 3, waits: [2_000, 2_000] });
  });

  it('fails a completion only when the model is gone or refused', () => {
    for (const status of [200, 429, 500, 503]) assert.equal(completionRefused(status), false, `HTTP ${status}`);
    for (const status of [400, 401, 402, 403, 404]) assert.equal(completionRefused(status), true, `HTTP ${status}`);
  });

  it('requires non-empty assistant content from a successful completion', () => {
    assert.equal(completionContentUsable({ choices: [{ message: { content: 'ok' } }] }), true);
    assert.equal(completionContentUsable({ choices: [{ message: { content: '  ok  ' } }] }), true);
    assert.equal(completionContentUsable({ choices: [{ message: { content: '   ' } }] }), false);
    assert.equal(completionContentUsable({ choices: [{ message: { content: '' } }] }), false);
    assert.equal(completionContentUsable({ choices: [{ message: {} }] }), false);
    assert.equal(completionContentUsable({ choices: [] }), false);
    assert.equal(completionContentUsable({}), false);
    assert.equal(completionContentUsable(null), false);
  });
});

describe(`OpenRouter free models live listing (${LIVE ? 'ENABLED' : 'SKIPPED - set LIVE_OPENROUTER_FREE_MODELS_TESTS=1'})`, { skip: !LIVE }, () => {
  it('lists every free-chain model at zero price with no expiry inside 14 days', { timeout: 60_000 }, async () => {
    const { data } = await fetchJson(`${OPENROUTER_API}/models`, { headers: HEADERS });
    assert.ok(Array.isArray(data) && data.length > 0, 'OpenRouter /models returned no models');
    const byId = new Map(data.map((entry) => [entry.id, entry]));
    const problems = FREE_CHAIN.flatMap((model) => listingProblems(model, byId.get(model), Date.now()));
    assert.deepEqual(problems, [], `${problems.join('; ')}. ${REPLACE_HINT}`);
  });

  it('keeps a usable free endpoint for every free-chain model', { timeout: 200_000 }, async () => {
    const ignored = OPENROUTER_PROVIDER_ROUTING.ignore;
    // Models run in parallel so the worst case (a 30 s listing fetch plus three
    // 30 s completions and two 2 s waits, about 124 s) fits the timeout once,
    // not once per model.
    const results = await Promise.all(FREE_CHAIN.map(async (model) => {
      const { data } = await fetchJson(`${OPENROUTER_API}/models/${model}/endpoints`, { headers: HEADERS });
      const problem = endpointProblem(model, data?.endpoints, ignored);
      // Every free endpoint is degraded: only a real completion can tell
      // degraded from dead, and only when the key is set.
      if (problem && API_KEY && freeEndpoints(data?.endpoints, ignored).length > 0) {
        return endpointProblem(model, data?.endpoints, ignored, await answersCompletion(model));
      }
      return problem;
    }));
    const problems = results.filter(Boolean);
    assert.deepEqual(problems, [], `${problems.join('; ')}. ${REPLACE_HINT}`);
  });
});

describe(`OpenRouter free models live completion (${LIVE && API_KEY ? 'ENABLED' : 'SKIPPED - needs OPENROUTER_API_KEY'})`, { skip: !(LIVE && API_KEY) }, () => {
  it('answers a real completion from every free-chain model', { timeout: 90_000 }, async () => {
    const problems = [];
    for (const model of FREE_CHAIN) {
      const { status, body } = await requestCompletion(model);
      if (completionRefused(status)) {
        // Only the message: the error body also carries the account's user_id,
        // which must not land in public Actions logs.
        problems.push(`${model} refused a completion with HTTP ${status}: ${String(body?.error?.message || '').slice(0, 200)}`);
        continue;
      }
      if (status >= 200 && status < 300 && !completionContentUsable(body)) {
        problems.push(`${model} returned HTTP ${status} with empty assistant content`);
      }
    }
    assert.deepEqual(problems, [], `${problems.join('; ')}. ${REPLACE_HINT}`);
  });
});
