// Jev runs in SHADOW beside the relay's LLM classifier: it is asked about the
// same headlines, its answer is recorded next to the LLM's, and it decides
// nothing. These tests pin "decides nothing" as much as the recording.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const {
  createShadowObserver,
  fetchJevLabel,
  jevRoute,
  SHADOW_LOG_KEY,
  SHADOW_LOG_MAX,
} = require('../scripts/lib/jev-classify-relay.cjs');

const KEYED = { TYPESAFE_API_KEY: 'k' };
const answer = (l, pAlert = l === 'high' || l === 'critical' ? 0.9 : 0.05) => ({ l, levelConf: 0.8, pAlert });

function harness({ env = KEYED, labels = {}, failures = {}, now = () => 1_000 } = {}) {
  const asked = [];
  const recorded = [];
  const warnings = [];
  const observe = createShadowObserver({
    env,
    now,
    warn: (m) => warnings.push(m),
    fetchJevLabel: async (title, _maxTextChars, opts) => {
      asked.push(title);
      const v = labels[title];
      if (v == null) opts?.onFailure?.(failures[title] ?? failures['*'] ?? 'network');
      if (v instanceof Error) throw v;
      return v ?? null;
    },
    record: async (row) => { recorded.push(row); return true; },
  });
  return { observe, asked, recorded, warnings };
}

describe('Jev shadow observer', () => {
  it('does nothing at all without TYPESAFE_API_KEY', async () => {
    for (const env of [{}, { TYPESAFE_API_KEY: '' }, { TYPESAFE_API_KEY: '   ' }]) {
      const h = harness({ env, labels: { 'A strike': answer('high') } });
      assert.equal(await h.observe('full', [{ title: 'A strike', level: 'low' }]), null);
      assert.deepEqual(h.asked, []);
      assert.deepEqual(h.recorded, []);
    }
  });

  it('records only disagreements, and marks the ones that flip the alert decision', async () => {
    const h = harness({
      labels: { 'Same': answer('medium'), 'Flip': answer('high', 0.93), 'Drift': answer('low') },
    });
    const tally = await h.observe('full', [
      { title: 'Same', level: 'medium' },
      { title: 'Flip', level: 'medium' },
      { title: 'Drift', level: 'info' },
    ]);
    assert.deepEqual(tally, { asked: 3, answered: 3, agreed: 1, alertFlips: 1 });
    assert.deepEqual(h.recorded, [
      { at: 1_000, variant: 'full', title: 'Flip', llm: 'medium', jev: 'high', pAlert: 0.93, alertFlip: true, model: 'jev-1.13.0' },
      { at: 1_000, variant: 'full', title: 'Drift', llm: 'info', jev: 'low', pAlert: 0.05, alertFlip: false, model: 'jev-1.13.0' },
    ]);
  });

  it('never asks Jev about non-Latin-script headlines', async () => {
    const h = harness({ labels: { 'Flood in Nepal': answer('high') } });
    const tally = await h.observe('full', [
      { title: 'غارة جوية على الميناء', level: 'high' },
      { title: 'Flood in Nepal', level: 'high' },
    ]);
    assert.deepEqual(h.asked, ['Flood in Nepal']);
    assert.equal(tally.asked, 1);
  });

  it('cannot throw into the classify loop: a rejecting Jev call or record is swallowed', async () => {
    const h = harness({ labels: { Boom: new Error('network'), Fine: answer('high') } });
    const observe = createShadowObserver({
      env: KEYED,
      fetchJevLabel: async (t) => { if (t === 'Boom') throw new Error('network'); return answer('high'); },
      record: async () => { throw new Error('redis down'); },
      warn: () => {},
    });
    const tally = await observe('full', [{ title: 'Boom', level: 'low' }, { title: 'Fine', level: 'low' }]);
    assert.deepEqual(tally, { asked: 2, answered: 1, agreed: 0, alertFlips: 1 });
    assert.equal(h.recorded.length, 0);
  });

  it('pauses after Jev answers nothing, so an outage costs one slow chunk, not every chunk', async () => {
    let clock = 0;
    const h = harness({ now: () => clock });
    const chunk = Array.from({ length: 5 }, (_, i) => ({ title: `T${i}`, level: 'low' }));
    await h.observe('full', chunk);
    assert.equal(h.asked.length, 5);
    assert.match(h.warnings[0], /Jev shadow answered none/);
    await h.observe('full', chunk);
    assert.equal(h.asked.length, 5, 'paused: no further requests');
    clock = 10 * 60 * 1000 + 1;
    await h.observe('full', chunk);
    assert.equal(h.asked.length, 10, 'resumes after the cooldown');
  });

  // #12625: the TypeSafe account ran out of credit and every call returned 402.
  // The relay retried every 10 minutes for at least 11 days and never said why.
  it('names the failure when it pauses, and pauses for hours when the key or billing is refused', async () => {
    let clock = 0;
    const h = harness({ now: () => clock, failures: { '*': 'http_402' } });
    const chunk = Array.from({ length: 5 }, (_, i) => ({ title: `T${i}`, level: 'low' }));
    await h.observe('full', chunk);
    assert.match(h.warnings[0], /http_402/);
    assert.match(h.warnings[0], /key or billing/);
    clock = 10 * 60 * 1000 + 1;
    await h.observe('full', chunk);
    assert.equal(h.asked.length, 5, 'a refused key is not retried after 10 minutes');
    clock = 6 * 60 * 60 * 1000 + 1;
    await h.observe('full', chunk);
    assert.equal(h.asked.length, 10, 'and is tried again after 6 hours');
  });

  it('takes the long pause when any call in the streak was refused, even if most timed out', async () => {
    let clock = 0;
    const failures = { T0: 'network', T1: 'network', T2: 'network', T3: 'http_402', T4: 'http_402' };
    const h = harness({ now: () => clock, failures });
    await h.observe('full', Array.from({ length: 5 }, (_, i) => ({ title: `T${i}`, level: 'low' })));
    assert.match(h.warnings[0], /key or billing/);
    assert.match(h.warnings[0], /360min/);
  });

  it('remembers a refusal across chunks of the same unanswered streak', async () => {
    const h = harness({ failures: { A0: 'http_402', A1: 'http_402', A2: 'http_402', A3: 'http_402', B0: 'network' } });
    await h.observe('full', ['A0', 'A1', 'A2', 'A3'].map((title) => ({ title, level: 'low' })));
    assert.deepEqual(h.warnings, [], 'four unanswered titles do not open the breaker yet');
    await h.observe('full', [{ title: 'B0', level: 'low' }]);
    assert.match(h.warnings[0], /http_402 x4, network x1/);
    assert.match(h.warnings[0], /360min/);
  });

  it('forgets earlier failures once Jev answers again', async () => {
    const h = harness({ labels: { OK: answer('low') }, failures: { A0: 'http_402', '*': 'network' } });
    await h.observe('full', [{ title: 'A0', level: 'low' }, { title: 'OK', level: 'low' }]);
    await h.observe('full', Array.from({ length: 5 }, (_, i) => ({ title: `N${i}`, level: 'low' })));
    assert.match(h.warnings[0], /network x5/);
    assert.match(h.warnings[0], /10min/);
  });

  it('names a timeout or network failure too, and keeps the 10 minute pause for it', async () => {
    let clock = 0;
    const h = harness({ now: () => clock, failures: { '*': 'network' } });
    const chunk = Array.from({ length: 5 }, (_, i) => ({ title: `T${i}`, level: 'low' }));
    await h.observe('full', chunk);
    assert.match(h.warnings[0], /network x5/);
    assert.match(h.warnings[0], /10min/);
  });

  it('runs through OpenRouter when JEV_SHADOW_ROUTE=openrouter, with no TypeSafe key', async () => {
    const env = { JEV_SHADOW_ROUTE: 'openrouter', OPENROUTER_API_KEY: 'or' };
    const h = harness({ env, labels: { Flip: answer('high', 0.93) } });
    const tally = await h.observe('full', [{ title: 'Flip', level: 'medium' }]);
    assert.equal(tally.answered, 1);
    assert.equal(h.recorded[0].model, 'typesafe/jev-1.14', 'rows say which Jev answered: the two routes serve different versions');
  });

  it('pauses during a brownout too: one answer in a chunk must not reset the count', async () => {
    // Counted per chunk, a single answer among 49 timeouts kept Jev "healthy"
    // forever, and every chunk paid the timeout waves.
    const h = harness({ labels: { T0: answer('low') } });
    const chunk = Array.from({ length: 12 }, (_, i) => ({ title: `T${i}`, level: 'low' }));
    const tally = await h.observe('full', chunk);
    assert.equal(tally.answered, 1);
    assert.match(h.warnings[0] ?? '', /answered none of the last 5 titles in a row/);
    await h.observe('full', chunk);
    assert.equal(h.asked.length, 12, 'paused after the first chunk');
  });

  it('keeps at most 6 Jev requests in flight (TypeSafe allows 1,200/min)', async () => {
    let inFlight = 0;
    let peak = 0;
    const observe = createShadowObserver({
      env: KEYED,
      record: async () => true,
      fetchJevLabel: async () => {
        inFlight += 1; peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return answer('low');
      },
    });
    await observe('full', Array.from({ length: 40 }, (_, i) => ({ title: `T${i}`, level: 'low' })));
    assert.ok(peak <= 6, `peak ${peak}`);
  });
});

describe('fetchJevLabel', () => {
  const okBody = { answers: { l0: { type: 'choice', choice: 'high', confidence: 0.7, probabilities: { high: 0.6, critical: 0.2, medium: 0.2 } } } };
  const respond = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300, status,
    json: async () => body, headers: { get: (k) => headers[k] ?? null }, body: { cancel: async () => {} },
  });

  it('asks the level question only, authenticated, with a User-Agent', async () => {
    let seen;
    const label = await fetchJevLabel('Strike on port', 200, {
      apiKey: 'k', fetchFn: async (url, init) => { seen = { url, init }; return respond(200, okBody); },
    });
    assert.equal(label.l, 'high');
    assert.ok(Math.abs(label.pAlert - 0.8) < 1e-9);
    assert.equal(seen.init.headers.Authorization, 'Bearer k');
    assert.ok(seen.init.headers['User-Agent']);
    assert.deepEqual(Object.keys(JSON.parse(seen.init.body).questions), ['l0'], 'one question: 618 tokens, not 1,030');
  });

  it('posts to the endpoint it is given', async () => {
    let seen;
    await fetchJevLabel('Strike on port', 200, {
      apiKey: 'k', endpoint: 'http://127.0.0.1:8766/v1/systemone',
      fetchFn: async (url) => { seen = url; return respond(200, okBody); },
    });
    assert.equal(seen, 'http://127.0.0.1:8766/v1/systemone');
  });

  it('reads TYPESAFE_BASE_URL when no endpoint is given', async () => {
    const before = process.env.TYPESAFE_BASE_URL;
    process.env.TYPESAFE_BASE_URL = 'http://localhost:8766';
    try {
      let seen;
      await fetchJevLabel('Strike on port', 200, {
        apiKey: 'k', fetchFn: async (url) => { seen = url; return respond(200, okBody); },
      });
      assert.equal(seen, 'http://localhost:8766/v1/systemone');
    } finally {
      if (before === undefined) delete process.env.TYPESAFE_BASE_URL;
      else process.env.TYPESAFE_BASE_URL = before;
    }
  });

  it('never sends the key to a remote plain-http endpoint', async () => {
    let calls = 0;
    const fetchFn = async () => { calls += 1; return respond(200, okBody); };
    assert.equal(await fetchJevLabel('t', 200, { apiKey: 'k', endpoint: 'http://jev.example.com/v1/systemone', fetchFn }), null);
    const before = process.env.TYPESAFE_BASE_URL;
    process.env.TYPESAFE_BASE_URL = 'http://jev.example.com';
    try {
      assert.equal(await fetchJevLabel('t', 200, { apiKey: 'k', fetchFn }), null);
    } finally {
      if (before === undefined) delete process.env.TYPESAFE_BASE_URL;
      else process.env.TYPESAFE_BASE_URL = before;
    }
    assert.equal(calls, 0);
  });

  it('returns null on a network error, a non-retryable status, and an unparseable body', async () => {
    assert.equal(await fetchJevLabel('t', 200, { apiKey: 'k', fetchFn: async () => { throw new Error('x'); } }), null);
    assert.equal(await fetchJevLabel('t', 200, { apiKey: 'k', fetchFn: async () => respond(401, {}) }), null);
    assert.equal(await fetchJevLabel('t', 200, { apiKey: 'k', fetchFn: async () => respond(200, { answers: {} }) }), null);
  });

  it('retries a 429 once, and not when Retry-After is longer than it will wait', async () => {
    let calls = 0;
    const label = await fetchJevLabel('t', 200, {
      apiKey: 'k', retryDelayMs: 1,
      fetchFn: async () => (++calls === 1 ? respond(429, {}) : respond(200, okBody)),
    });
    assert.equal(label.l, 'high');
    assert.equal(calls, 2);
    calls = 0;
    assert.equal(await fetchJevLabel('t', 200, {
      apiKey: 'k', retryDelayMs: 1, fetchFn: async () => { calls += 1; return respond(429, {}, { 'retry-after': '60' }); },
    }), null);
    assert.equal(calls, 1);
  });
});

describe('jevRoute', () => {
  it('is off without a key for the chosen route', () => {
    assert.equal(jevRoute({}), null);
    assert.equal(jevRoute({ OPENROUTER_API_KEY: 'or' }), null, 'an OpenRouter key alone must not turn the shadow on');
    assert.equal(jevRoute({ JEV_SHADOW_ROUTE: 'openrouter' }), null);
    assert.equal(jevRoute({ JEV_SHADOW_ROUTE: 'openrouter', TYPESAFE_API_KEY: 'k' }), null, 'no silent fall back to the other account');
  });

  it('defaults to TypeSafe direct, as before', () => {
    assert.deepEqual(jevRoute({ TYPESAFE_API_KEY: ' k ' }), { name: 'typesafe', apiKey: 'k', model: 'jev-1.13.0' });
  });

  it('prefers a key of its own, so the shadow need not share the labeller\'s balance and limits', () => {
    const route = jevRoute({ JEV_SHADOW_ROUTE: 'openrouter', JEV_SHADOW_OPENROUTER_API_KEY: 'own', OPENROUTER_API_KEY: 'shared' });
    assert.equal(route.apiKey, 'own');
    assert.equal(jevRoute({ JEV_SHADOW_ROUTE: 'openrouter', JEV_SHADOW_OPENROUTER_API_KEY: 'own' }).apiKey, 'own');
  });

  it('docker compose hands the relay the shadow key, and not the general OpenRouter key', () => {
    const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
    const relay = compose.slice(compose.indexOf('\n  ais-relay:'), compose.indexOf('\n  seeders:'));
    assert.match(relay, /JEV_SHADOW_ROUTE:/);
    assert.match(relay, /JEV_SHADOW_OPENROUTER_API_KEY: "\$\{JEV_SHADOW_OPENROUTER_API_KEY:-\}"/);
    assert.doesNotMatch(relay, /\$\{OPENROUTER_API_KEY/);
  });

  it('uses OpenRouter Decisions when asked', () => {
    assert.deepEqual(jevRoute({ JEV_SHADOW_ROUTE: 'openrouter', OPENROUTER_API_KEY: 'or', TYPESAFE_API_KEY: 'k' }), {
      name: 'openrouter', apiKey: 'or', model: 'typesafe/jev-1.14', endpoint: 'https://openrouter.ai/api/v1/decisions',
    });
  });
});

describe('fetchJevLabel failure reasons and OpenRouter', () => {
  const respond = (status, body) => ({
    ok: status >= 200 && status < 300, status,
    json: async () => body, headers: { get: () => null }, body: { cancel: async () => {} },
  });
  const reasonOf = async (fetchFn) => {
    const reasons = [];
    assert.equal(await fetchJevLabel('t', 200, { apiKey: 'k', fetchFn, retryDelayMs: 1, onFailure: (r) => reasons.push(r) }), null);
    return reasons;
  };

  it('reports why a call gave no label', async () => {
    assert.deepEqual(await reasonOf(async () => respond(402, {})), ['http_402']);
    assert.deepEqual(await reasonOf(async () => { throw new Error('x'); }), ['network']);
    assert.deepEqual(await reasonOf(async () => respond(200, { answers: {} })), ['invalid']);
    assert.deepEqual(await reasonOf(async () => respond(429, {})), ['http_429'], 'once, after the retry is spent');
  });

  it('sends the route model to the route endpoint, and reads the same answer shape', async () => {
    // Captured from OpenRouter on 2026-12-17 (typesafe/jev-1.14, level question).
    const body = { model: 'typesafe/jev-1.14-20261014', answers: { l0: { type: 'choice', choice: 'critical', probabilities: { critical: 1, high: 0, medium: 0, low: 0, info: 0 }, confidence: 1 } }, usage: { input_tokens: 613, output_tokens: 53, cost: 0.000025746 }, provider: 'TypeSafe' };
    let seen;
    const label = await fetchJevLabel('Iran closes Strait of Hormuz', 200, {
      ...jevRoute({ JEV_SHADOW_ROUTE: 'openrouter', OPENROUTER_API_KEY: 'or' }),
      fetchFn: async (url, init) => { seen = { url, init }; return respond(200, body); },
    });
    assert.equal(seen.url, 'https://openrouter.ai/api/v1/decisions');
    assert.equal(seen.init.headers.Authorization, 'Bearer or');
    assert.equal(JSON.parse(seen.init.body).model, 'typesafe/jev-1.14');
    assert.equal(label.l, 'critical');
    assert.equal(label.pAlert, 1);
  });
});

describe('relay wiring: shadow mode decides nothing', () => {
  const relay = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');
  const main = (name) => relay.slice(relay.indexOf(`async function ${name}(`));

  it('observes AFTER the label is cached and the alert is published, and never feeds back', () => {
    const body = main('seedClassifyForVariant');
    const write = body.indexOf('await upstashSet(classifyKeyFor(asked)');
    const publish = body.indexOf('publishAlert(title', write);
    const observe = body.indexOf('observeJevShadow(');
    assert.ok(write > 0 && publish > write && observe > publish, 'order: cache write, alert publish, shadow observe');
    assert.doesNotMatch(body.slice(observe, body.indexOf('async function writeCrossWordingHealth')), /labelWrites|upstashPipeline|upstashSet/, 'the tally must not reach a label write');
  });

  it('the cached row and the alert rule carry no Jev field and no gate', () => {
    assert.match(relay, /const value = \{ level, category, timestamp: Date\.now\(\), \.\.\.\(corroboratedBy \? \{ corroboratedBy \} : \{\}\) \};/);
    assert.match(relay, /upstashSet\(classifyKeyFor\(asked\), value, CLASSIFY_CACHE_TTL, \{ deadlineMs: 5000 \}\)/);
    assert.doesNotMatch(relay, /pAlert|jevGateAllowsAlert|shouldPublishClassifiedAlert/);
  });

  it('asks through the configured route and passes the failure reason back', () => {
    assert.match(relay, /fetchJevLabel: \(title, maxTextChars, opts\) => jevShadow\.fetchJevLabel\(title, maxTextChars, \{ \.\.\.opts, \.\.\.jevShadow\.jevRoute\(\) \}\)/);
  });

  it('caps the shadow log so it cannot grow without bound', () => {
    assert.equal(SHADOW_LOG_KEY, 'classify:jev-shadow:v1');
    assert.ok(SHADOW_LOG_MAX > 0 && SHADOW_LOG_MAX <= 5000);
    assert.match(relay, /LTRIM/);
  });
});
