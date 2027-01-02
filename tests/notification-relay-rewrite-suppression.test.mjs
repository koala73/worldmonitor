/**
 * #10916: a deliverable news alert that rewords one a user already received is
 * skipped for that user. Drives the real processEvent from
 * scripts/notification-relay.cjs with an in-memory Upstash, stubbed OpenRouter
 * embeddings and a stubbed same-development judge.
 *
 * Run: node --test tests/notification-relay-rewrite-suppression.test.mjs
 */

import { describe, it, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { evalCommand } from './helpers/redis-lua.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

process.env.UPSTASH_REDIS_REST_URL ??= 'https://stub.upstash.io';
process.env.UPSTASH_REDIS_REST_TOKEN ??= 'stub-token';
process.env.CONVEX_URL ??= 'https://stub.convex.cloud';
process.env.CONVEX_NOTIFICATION_RELAY_SECRET ??= 'stub-secret';
process.env.TELEGRAM_BOT_TOKEN ??= 'stub-bot-token';

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, ...rest) {
  if (request === 'resend') return { Resend: class {} };
  if (request === 'convex/browser') return { ConvexHttpClient: class { async query() {} } };
  return originalLoad.call(this, request, parent, ...rest);
};

const { newsPublisherCoverageKey } = require('../scripts/shared/story-identity.js');

const CNN = 'Exclusive: US intel indicates Iran developing plans to potentially detonate a dirty bomb in Washington, sources say - CNN';
const SUN = 'Iran plots dirty bomb or chemical attack on US capital —report - SunOnline International';
const NDTV = "Iran Plans To Detonate 'Dirty Bomb' In Washington, Warns US Intel: Report";
const KYIV = 'Russian missiles hit two major Kyiv bridges, mayor says';

// One topic per vector; a headline about the dirty bomb lands on axis 0.
function vectorFor(text) {
  const v = new Array(512).fill(0);
  v[/dirty bomb/i.test(text) ? 0 : 1] = 1;
  return v;
}

let relay;
let originalFetch;
let originalKey;
let originalAnthropicKey;
let seq = 0;

before(() => {
  relay = require(resolve(__dirname, '..', 'scripts', 'notification-relay.cjs'));
});

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalKey = process.env.OPENROUTER_API_KEY;
  originalAnthropicKey = process.env.ANTHROPIC_API_KEY;
  process.env.OPENROUTER_API_KEY = 'stub-openrouter';
  // Each test that wants the direct route sets it; a developer's own key must
  // not reach a stubbed fetch.
  delete process.env.ANTHROPIC_API_KEY;
  relay.__resetBlockedLinkCacheForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = originalKey;
  if (originalAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = originalAnthropicKey;
});

function alert(title, variant = 'full') {
  return {
    eventType: 'rss_alert',
    severity: 'critical',
    variant,
    publishedAt: Date.now(),
    // A per-run suffix keeps the relay's per-user title dedup from matching
    // across tests, which all share one stub Upstash.
    payload: { title, source: 'Test Wire', importanceScore: 85, corroborationCount: 1, link: `https://example.com/${++seq}` },
  };
}

function installHarness({ users = ['user-1'], rules = null, dedup = false, verdict = '{"same": 1}', judgeStatus = 200, anthropicVerdict = null, anthropicStatus = 200, embedStatus = 200, coverage = {}, vector = vectorFor } = {}) {
  const zsets = new Map();
  const dedupKeys = new Map();
  // Publisher history per exact headline, as the digest writes it.
  for (const [title, families] of Object.entries(coverage)) {
    zsets.set(newsPublisherCoverageKey(title), new Map(families.map(f => [f, Date.now() - 60_000])));
  }
  const sets = new Map();
  const calls = { sends: [], judge: [], judgeBodies: [], anthropicBodies: [], embed: 0, anchorWrites: [] };
  const state = { users, rules, dedup, verdict, judgeStatus, anthropicVerdict, anthropicStatus, embedStatus };
  const logs = [];
  const orig = { log: console.log, warn: console.warn, info: console.info, error: console.error };
  console.log = (...a) => logs.push(a.join(' '));
  console.warn = (...a) => logs.push(a.join(' '));
  console.info = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));

  const run = ([cmd, key, ...args]) => {
    switch (cmd) {
      case 'EVAL': return evalCommand([cmd, key, ...args], (verb, callArgs) => run([verb, ...callArgs]));
      case 'ZSCORE': {
        const z = zsets.get(key);
        return z?.has(args[0]) ? String(z.get(args[0])) : null;
      }
      case 'ZREVRANGEBYSCORE': {
        const max = Number(args[0]);
        const min = Number(String(args[1]).replace('(', ''));
        const z = zsets.get(key) ?? new Map();
        const hits = [...z].filter(([, s]) => s <= max && s > min).sort((a, b) => b[1] - a[1]);
        return args.includes('WITHSCORES') ? hits.flatMap(([m, s]) => [m, String(s)]) : hits.map(([m]) => m);
      }
      case 'ZUNIONSTORE': {
        const [, a, b] = args;
        const merged = new Map(zsets.get(a) ?? []);
        for (const [m, sc] of zsets.get(b) ?? []) merged.set(m, Math.max(sc, merged.get(m) ?? -Infinity));
        zsets.set(key, merged);
        return merged.size;
      }
      case 'ZADD': {
        const z = zsets.get(key) ?? new Map();
        zsets.set(key, z);
        let idx = 0;
        let nx = false;
        let xx = false;
        let gt = false;
        while (idx < args.length && (args[idx] === 'NX' || args[idx] === 'XX' || args[idx] === 'GT')) {
          if (args[idx] === 'NX') nx = true;
          else if (args[idx] === 'XX') xx = true;
          else if (args[idx] === 'GT') gt = true;
          idx++;
        }
        const pairs = args.slice(idx);
        let added = 0;
        for (let i = 0; i + 1 < pairs.length; i += 2) {
          const [score, member] = [Number(pairs[i]), pairs[i + 1]];
          if (key.startsWith('news:alert-anchors:') && !xx && !z.has(member)) calls.anchorWrites.push(JSON.parse(member).title);
          if (!z.has(member)) {
            if (!xx) {
              z.set(member, score);
              added += 1;
            }
          } else if (!nx && (!gt || score > z.get(member))) {
            z.set(member, score);
          }
        }
        return added;
      }
      case 'ZREM': {
        const z = zsets.get(key) ?? new Map();
        return args.filter(m => z.delete(m)).length;
      }
      case 'ZMSCORE': {
        const z = zsets.get(key) ?? new Map();
        return args.map(m => (z.has(m) ? String(z.get(m)) : null));
      }
      case 'SADD': {
        const s = sets.get(key) ?? new Set();
        sets.set(key, s);
        args.forEach(a => s.add(a));
        return args.length;
      }
      case 'SMISMEMBER': {
        const s = sets.get(key) ?? new Set();
        return args.map(a => (s.has(a) ? 1 : 0));
      }
      case 'ZRANGEBYSCORE': {
        const bound = raw => (raw === '-inf' ? -Infinity : raw === '+inf' ? Infinity : Number(String(raw).replace('(', '')));
        const [min, max] = [bound(args[0]), bound(args[1])];
        const hits = [...(zsets.get(key) ?? [])].filter(([, sc]) => (min === -Infinity ? sc >= min : sc > min) && sc <= max);
        return args.includes('WITHSCORES') ? hits.flatMap(([m, s]) => [m, String(s)]) : hits.map(([m]) => m);
      }
      case 'GET': return null;
      default: return 1;
    }
  };

  globalThis.fetch = async (url, opts = {}) => {
    const parsed = new URL(String(url));
    const host = parsed.hostname;
    const path = parsed.pathname;
    if (path.includes('/relay/enabled-rules')) {
      const enabled = state.rules ?? state.users.map(userId => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant: 'full' }));
      return { ok: true, json: async () => enabled };
    }
    if (path.includes('/relay/entitlement')) return { ok: true, json: async () => ({ tier: 1 }) };
    if (path.includes('/relay/channels')) {
      const { userId } = JSON.parse(opts.body);
      return { ok: true, json: async () => [{ channelType: 'telegram', verified: true, telegramOwnership: 'verified_callback', chatId: `chat-${userId}` }] };
    }
    if (host === 'api.telegram.org') {
      calls.sends.push(JSON.parse(opts.body));
      const status = state.telegramStatus ?? 200;
      return { status, ok: status >= 200 && status < 300, json: async () => ({ ok: status >= 200 && status < 300, result: { message_id: 1 } }) };
    }
    if (host === 'openrouter.ai' && path.endsWith('/embeddings')) {
      calls.embed++;
      if (state.embedStatus !== 200) return { ok: false, status: state.embedStatus, json: async () => ({}) };
      const { input } = JSON.parse(opts.body);
      return { ok: true, status: 200, json: async () => ({ data: input.map((t, index) => ({ index, embedding: vector(t) })) }) };
    }
    if (host === 'openrouter.ai' && path.endsWith('/chat/completions')) {
      const body = JSON.parse(opts.body);
      calls.judge.push(body.messages[1].content);
      calls.judgeBodies.push(body);
      if (state.judgeStatus !== 200) return { ok: false, status: state.judgeStatus, json: async () => ({}) };
      // An array gives each judge call its own reply, in order; a function
      // computes it from the request (to name anchors by title, not slot).
      const content = typeof state.verdict === 'function' ? state.verdict(body)
        : Array.isArray(state.verdict) ? state.verdict.shift() : state.verdict;
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content }, finish_reason: 'stop' }] }) };
    }
    if (host === 'api.anthropic.com') {
      const body = JSON.parse(String(opts.body));
      calls.anthropicBodies.push(body);
      if (state.anthropicStatus !== 200) {
        return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'down' } }), { status: state.anthropicStatus, headers: { 'content-type': 'application/json' } });
      }
      const text = Array.isArray(state.anthropicVerdict) ? state.anthropicVerdict.shift() : state.anthropicVerdict;
      return new Response(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 40, output_tokens: 6 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (path === '/pipeline' || path === '/multi-exec') {
      const body = JSON.parse(opts.body);
      if (state.refusePipeline?.(body)) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => body.map(c => ({ result: run(c) })) };
    }
    if (path.includes('/SET/')) {
      if (state.dedup) {
        const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
        const key = parts[1];
        const value = parts[2] ?? '1';
        if (parts.includes('NX')) {
          if (dedupKeys.has(key)) return { ok: true, json: async () => ({ result: null }) };
          dedupKeys.set(key, value);
        } else if (parts.includes('XX')) {
          if (!dedupKeys.has(key)) return { ok: true, json: async () => ({ result: null }) };
          dedupKeys.set(key, value);
        } else {
          dedupKeys.set(key, value);
        }
      }
      return { ok: true, json: async () => ({ result: 'OK' }) };
    }
    if (path.includes('/GET/')) {
      const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
      const key = parts[1];
      return { ok: true, json: async () => ({ result: dedupKeys.has(key) ? dedupKeys.get(key) : null }) };
    }
    if (path.includes('/RPUSH/') || path.includes('/LTRIM/') || path.includes('/EXPIRE/')) {
      return { ok: true, json: async () => ({ result: 1 }) };
    }
    return { ok: true, json: async () => ({ result: null }) };
  };

  return {
    calls, logs, state, zsets, dedupKeys,
    sentTo: () => calls.sends.map(s => s.chat_id),
    record: () => {
      const line = logs.filter(l => l.startsWith('[news-alert-rewrite] {')).at(-1);
      return line ? JSON.parse(line.slice('[news-alert-rewrite] '.length)) : null;
    },
    restore() { Object.assign(console, orig); },
  };
}

// A judge that names earlier headlines by title, so a test does not depend on
// shortlist order. Each vote is one title, or an array of titles for a compound
// headline ([] is an explicit "new"); the last vote repeats.
function namingVotes(...votes) {
  let call = 0;
  return body => {
    const slots = [...body.messages[1].content.matchAll(/^(\d+)\. (?:\([^)]*\) )?(.*)$/gm)].map(m => ({ n: Number(m[1]), title: m[2] }));
    const numberOf = title => slots.find(s => s.title === title).n;
    const vote = votes[Math.min(call++, votes.length - 1)];
    return JSON.stringify({ same: Array.isArray(vote) ? vote.map(numberOf) : numberOf(vote) });
  };
}

// One axis per topic: a headline points at every topic it matches, and one that
// matches none points at an axis of its own.
const topicVector = (...topics) => (text) => {
  const v = new Array(512).fill(0);
  const hits = topics.flatMap((re, i) => (re.test(text) ? [i] : []));
  for (const i of hits) v[i] = 1 / Math.sqrt(hits.length);
  if (!hits.length) v[topics.length] = 1;
  return v;
};

const anchorId = (title, variant = 'full') => `${variant}:${newsPublisherCoverageKey(title).split(':').pop()}`;
const recipientsOf = (h, title) => h.zsets.get(`news:alert-anchor-recipients:v1:${anchorId(title)}`) ?? new Map();
const deliveriesOf = (h, title) => h.zsets.get(`news:alert-anchor-deliveries:v1:${anchorId(title)}`) ?? new Map();
const anchorTitles = h => [...(h.zsets.get('news:alert-anchors:v1:full') ?? new Map()).keys()].map(m => JSON.parse(m).title).sort();

describe('reworded news alerts (#10916)', () => {
  it('skips a reworded alert for a user who already had the story', async () => {
    const h = installHarness();
    try {
      await relay.processEvent(alert(CNN));
      assert.deepEqual(h.sentTo(), ['chat-user-1']);
      await relay.processEvent(alert(SUN));
      assert.deepEqual(h.sentTo(), ['chat-user-1'], 'the rewrite must not alert again');
      assert.equal(h.calls.judge.length, 2, 'one check asks the judge twice');
      assert.equal(h.calls.judge[0], h.calls.judge[1]);
      assert.match(h.calls.judge[0], /EARLIER:\n1\. \(under an hour earlier\) Exclusive: US intel/);
      assert.match(h.calls.judge[0], /NEW:\nIran plots dirty bomb/);
      const record = h.record();
      assert.equal(record.skippedUsers, 1);
      assert.equal(record.reachedUsers, 0);
      assert.ok(record.anchor && record.anchor.score > 0.99);
    } finally { h.restore(); }
  });

  // #10976: the miss audit read a skipped rewrite as a story nobody received,
  // because it matched receipts to headlines by shared words.
  it('records the skipped rewrite and the alert it repeats on the score-log row', async () => {
    const h = installHarness();
    try {
      await relay.processEvent(alert(CNN));
      await relay.processEvent(alert(SUN));
      assert.equal(await relay.drainShadowLog(1_000), true);
      const rows = [...(h.zsets.get('shadow:score-log:v5') ?? new Map()).keys()].map(m => JSON.parse(m));
      const outcomeOf = title => rows.find(r => r.title === title.slice(0, 160))?.outcome;
      assert.deepEqual(outcomeOf(CNN), { matched: 1, sent: 1 });
      assert.deepEqual(outcomeOf(SUN), {
        matched: 1, repeat: 1, repeatOf: { id: `full:${newsPublisherCoverageKey(CNN).split(':').pop()}`, title: CNN.slice(0, 160) },
      });
    } finally { h.restore(); }
  });

  // Gemini 2.5 Flash on a one-token answer called 10 of 21 rewrites of the
  // 2026-11-20 Russia-Poland strike new developments (10 emails for one
  // incident). The judge reasons now, so it needs a reasoning model, room to
  // reason and a schema that keeps the reply a bare {"same": N}: a reply cut at
  // the token limit is dropped by the chain, which keeps every alert.
  it('asks a reasoning model for a schema-bound verdict with room to reason', async () => {
    const { REWRITE_JUDGE_MODEL } = await import('../scripts/lib/news-alert-coverage.mjs');
    const h = installHarness();
    try {
      await relay.processEvent(alert(CNN));
      await relay.processEvent(alert(SUN));
      assert.equal(h.calls.judgeBodies.length, 2);
      const body = h.calls.judgeBodies[0];
      assert.equal(body.model, REWRITE_JUDGE_MODEL);
      assert.equal(body.model, 'anthropic/claude-sonnet-5.5');
      assert.deepEqual(body.reasoning, { effort: 'low' });
      assert.equal(body.response_format?.type, 'json_schema');
      assert.deepEqual(body.response_format.json_schema.schema, {
        type: 'object', properties: { same: { type: 'integer' } }, required: ['same'], additionalProperties: false,
      });
      assert.ok(body.max_tokens >= 1000, `max_tokens ${body.max_tokens} leaves no room to reason`);
      assert.equal(h.record().judgeModel, REWRITE_JUDGE_MODEL);
    } finally { h.restore(); }
  });

  it('still sends the rewrite to users the first alert never reached', async () => {
    const h = installHarness({ users: ['user-1'] });
    try {
      await relay.processEvent(alert(CNN));
      h.state.users = ['user-1', 'user-2'];
      await relay.processEvent(alert(SUN));
      assert.deepEqual(h.sentTo(), ['chat-user-1', 'chat-user-2']);
      assert.equal(h.record().skippedUsers, 1);
    } finally { h.restore(); }
  });

  it('folds a matched rewrite into its canonical anchor and alias so a third wording skips everyone', async () => {
    const h = installHarness({ users: ['user-1'] });
    try {
      await relay.processEvent(alert(CNN));
      h.state.users = ['user-1', 'user-2'];
      await relay.processEvent(alert(SUN));
      assert.deepEqual(h.sentTo(), ['chat-user-1', 'chat-user-2']);
      assert.deepEqual(h.calls.anchorWrites, [CNN], 'a single-anchor matched rewrite must not spawn a duplicate anchor');
      assert.equal(h.record().anchored, false);
      assert.equal(h.record().aliasRecorded, true);
      // Only CNN is an anchor (with SUN as its alias), carrying both user-1 and user-2.
      await relay.processEvent(alert(NDTV));
      assert.deepEqual(h.sentTo(), ['chat-user-1', 'chat-user-2']);
      assert.equal(h.record().skippedUsers, 2);
    } finally { h.restore(); }
  });

  for (const verdict of [['{"same": 1}', '{"same": 2}'], ['{"same": 2}', '{"same": 1}']]) {
    it(`single-event replies naming two separate earlier alerts skip users who had either without merging coverage (${verdict.join(' / ')})`, async () => {
      const h = installHarness({ users: ['user-1'] });
      try {
        await relay.processEvent(alert(CNN));
        // Judged a separate development, so SUN is its own anchor and reached
        // only user-2: the two anchors keep separate recipients.
        h.state.users = ['user-2'];
        h.state.verdict = '{"same": 0}';
        await relay.processEvent(alert(SUN));
        assert.deepEqual(h.sentTo(), ['chat-user-1', 'chat-user-2']);
        h.state.users = ['user-1', 'user-2', 'user-3'];
        h.state.verdict = [...verdict];
        await relay.processEvent(alert(NDTV));
        // Both votes called this single-event headline a repeat (of CNN or SUN),
        // so anyone who already had either earlier alert is skipped; user-3 still gets it.
        assert.deepEqual(h.sentTo(), ['chat-user-1', 'chat-user-2', 'chat-user-3']);
        assert.equal(h.record().skippedUsers, 2);
        // Neither earlier alert is treated as the canonical single match, so
        // no receipt crosses from one to the other and no publisher history is merged.
        const recipients = title => [...(h.zsets.get(`news:alert-anchor-recipients:v1:full:${newsPublisherCoverageKey(title).split(':').pop()}`) ?? new Map()).keys()].sort();
        assert.deepEqual(recipients(CNN), ['user-1']);
        assert.deepEqual(recipients(SUN), ['user-2']);
        assert.equal(h.record().coverageMerged, false);
      } finally { h.restore(); }
    });
  }

  it('sends the rewrite to a user whose copy of the story is over 48 hours old', async () => {
    const h = installHarness();
    try {
      await relay.processEvent(alert(CNN));
      // user-1's receipt ages past the window while the anchor itself is kept
      // alive (here: re-sent to someone else, which refreshes the key's TTL).
      const anchorId = `full:${newsPublisherCoverageKey(CNN).split(':').pop()}`;
      const receipts = h.zsets.get(`news:alert-anchor-recipients:v1:${anchorId}`);
      assert.ok(receipts, 'receipts are kept per user with a time');
      receipts.set('user-1', Date.now() - 49 * 3_600_000);
      await relay.processEvent(alert(SUN));
      assert.deepEqual(h.sentTo(), ['chat-user-1', 'chat-user-1']);
      assert.equal(h.record().skippedUsers, 0);
    } finally { h.restore(); }
  });

  it('does not judge a headline the prompt would cut', async () => {
    const h = installHarness();
    try {
      await relay.processEvent(alert(CNN));
      await relay.processEvent(alert(`${SUN} ${'and more detail '.repeat(20)}then Iran fires missiles at the carrier`));
      assert.equal(h.calls.sends.length, 2);
      assert.equal(h.calls.judge.length, 0);
    } finally { h.restore(); }
  });

  it('counts the publishers of both wordings on the rewrite a new user receives', async () => {
    const h = installHarness({ coverage: { [CNN]: ['cnn', 'egypt-independent'], [SUN]: ['sun'] } });
    try {
      await relay.processEvent(alert(CNN));
      h.state.users = ['user-1', 'user-2'];
      await relay.processEvent(alert(SUN));
      assert.deepEqual(h.sentTo(), ['chat-user-1', 'chat-user-2']);
      assert.match(h.calls.sends[0].text, /Coverage: 2 independent publishers/);
      assert.match(h.calls.sends[1].text, /Coverage: 3 independent publishers/);
      const record = h.record();
      assert.equal(record.coverageMerged, true);
      assert.equal(record.judged, true);
      assert.equal(record.verdict, '{"same": 1} | {"same": 1}');
      assert.match(record.title, /^Iran plots dirty bomb/);
      assert.match(record.anchor.title, /^Exclusive: US intel/);
    } finally { h.restore(); }
  });

  it('a suppressed rewrite never becomes an anchor', async () => {
    const h = installHarness();
    try {
      await relay.processEvent(alert(CNN));
      await relay.processEvent(alert(SUN));
      await relay.processEvent(alert(NDTV));
      assert.deepEqual(h.calls.anchorWrites, [CNN]);
      assert.match(h.calls.judge[2], /EARLIER:\n1\. \(under an hour earlier\) Exclusive: US intel[^\n]*\n\nNEW:\nIran Plans To Detonate/);
      assert.deepEqual(h.sentTo(), ['chat-user-1']);
    } finally { h.restore(); }
  });

  // Clean 1-to-1 splits ask a 3rd tie-breaker vote: 2-of-3 repeat suppresses,
  // 2-of-3 new keeps, and an unreadable reply fails open in 2 calls.
  for (const verdicts of [['{"same": 1}', '{"same": 0}', '{"same": 1}'], ['{"same": 0}', '{"same": 1}', '{"same": 1}']]) {
    it(`suppresses when a 3rd tie-breaker breaks a clean split toward repeat (${verdicts.join(' / ')})`, async () => {
      const h = installHarness();
      try {
        await relay.processEvent(alert(CNN));
        h.state.verdict = [...verdicts];
        await relay.processEvent(alert(SUN));
        assert.equal(h.calls.judge.length, 3);
        assert.equal(h.calls.sends.length, 1, '2-of-3 repeat verdict skips the alert');
        const record = h.record();
        assert.ok(record.anchor);
        assert.equal(record.skippedUsers, 1);
        assert.equal(record.tieBroken, true);
        assert.equal(record.aliasRecorded, true);
      } finally { h.restore(); }
    });
  }

  for (const [verdicts, expectedCalls, expectedTieBroken] of [
    [['{"same": 1}', '{"same": 0}', '{"same": 0}'], 3, true],
    [['{"same": 0}', '{"same": 1}', '{"same": 0}'], 3, true],
    [['{"same": 1}', 'They look similar.'], 2, false],
  ]) {
    it(`keeps the alert when split resolves to new or reply is unreadable (${verdicts.join(' / ')})`, async () => {
      const h = installHarness();
      try {
        await relay.processEvent(alert(CNN));
        h.state.verdict = [...verdicts];
        await relay.processEvent(alert(SUN));
        assert.equal(h.calls.judge.length, expectedCalls);
        assert.equal(h.calls.sends.length, 2, '2-of-3 new or unreadable keeps the alert');
        const record = h.record();
        assert.equal(record.anchor, null);
        assert.equal(record.skippedUsers, 0);
        assert.equal(record.tieBroken, expectedTieBroken);
        assert.match(record.verdict, /\|/);
      } finally { h.restore(); }
    });
  }

  it('sends when the judge calls it a different development', async () => {
    const h = installHarness({ verdict: '{"same": 0}' });
    try {
      await relay.processEvent(alert(CNN));
      await relay.processEvent(alert(SUN));
      assert.equal(h.calls.sends.length, 2);
      assert.equal(h.record().anchor, null);
    } finally { h.restore(); }
  });

  it('does not ask the judge about an unrelated story', async () => {
    const h = installHarness();
    try {
      await relay.processEvent(alert(CNN));
      await relay.processEvent(alert(KYIV));
      assert.equal(h.calls.sends.length, 2);
      assert.equal(h.calls.judge.length, 0);
      assert.equal(h.record().candidates, 1);
    } finally { h.restore(); }
  });

  for (const [name, options] of [
    ['the judge fails', { judgeStatus: 500 }],
    ['the judge replies with something unreadable', { verdict: 'They look similar.' }],
    ['the judge names a headline it was not shown', { verdict: '{"same": 4}' }],
    ['the judge adds text around its answer', { verdict: '{"same": 1} because both cover the plot' }],
    ['the judge gives a fraction', { verdict: '{"same": 1.5}' }],
  ]) {
    it(`sends when ${name}`, async () => {
      const h = installHarness(options);
      try {
        await relay.processEvent(alert(CNN));
        await relay.processEvent(alert(SUN));
        assert.equal(h.calls.sends.length, 2);
      } finally { h.restore(); }
    });
  }

  // 2026-11-23 05:46Z: the OpenRouter account ran out of credit, every judge
  // call returned 402, and every rewrite went out again for the rest of the
  // morning (a 0.99 match on the Sudan drone strikes among them).
  it('asks Claude directly when OpenRouter refuses the judge', async () => {
    const h = installHarness({ judgeStatus: 402, anthropicVerdict: '{"same": 1}' });
    process.env.ANTHROPIC_API_KEY = 'stub-anthropic';
    try {
      await relay.processEvent(alert(CNN));
      await relay.processEvent(alert(SUN));
      assert.deepEqual(h.sentTo(), ['chat-user-1'], 'the rewrite must not alert again');
      assert.equal(h.calls.judgeBodies.length, 2, 'OpenRouter is still tried first');
      assert.equal(h.calls.anthropicBodies.length, 2, 'both replies come from the direct route');
      const body = h.calls.anthropicBodies[0];
      assert.equal(body.model, 'claude-sonnet-5-5');
      assert.deepEqual(body.output_config, {
        effort: 'low',
        format: { type: 'json_schema', schema: { type: 'object', properties: { same: { type: 'integer' } }, required: ['same'], additionalProperties: false } },
      });
      assert.equal(h.record().skippedUsers, 1);
      assert.equal(h.record().error, null);
    } finally { h.restore(); }
  });

  it('sends when OpenRouter and the direct route both fail', async () => {
    const h = installHarness({ judgeStatus: 402, anthropicStatus: 500 });
    process.env.ANTHROPIC_API_KEY = 'stub-anthropic';
    try {
      await relay.processEvent(alert(CNN));
      await relay.processEvent(alert(SUN));
      assert.equal(h.calls.sends.length, 2);
      assert.equal(h.record().error, 'judge returned nothing');
    } finally { h.restore(); }
  });

  // 2026-11-24: embeddings failed for two checks 50 minutes apart, so neither
  // wording of the Gaza security chief's killing was compared with anything
  // and both reached every subscriber. On 2026-11-23 the same failure sent 42.
  // Headlines that share words still go to the judge, which has its own
  // fallback to the Anthropic API.
  const GAZA = 'Israel kills Hamas internal security chief in Gaza';
  const BERNAMA = 'Gaza Internal Security Chief Killed In Israeli Air Strike – Interior Ministry - bernama';
  it('still judges a rewrite when embeddings fail, using shared words', async () => {
    const h = installHarness({ embedStatus: 502 });
    try {
      await relay.processEvent(alert(KYIV));
      await relay.processEvent(alert(GAZA));
      await relay.processEvent(alert(BERNAMA));
      assert.equal(h.calls.sends.length, 2, 'the second Gaza wording must not alert again');
      assert.match(h.calls.judge.at(-1), /EARLIER:\n1\. \(under an hour earlier\) Israel kills Hamas internal security chief in Gaza/);
      assert.doesNotMatch(h.calls.judge.at(-1), /Kyiv/, 'a headline that shares no words is not shown');
      const record = h.record();
      assert.equal(record.retrieval, 'words');
      assert.equal(record.embedError, 'EmbeddingProviderError: embedBatch: OpenRouter returned HTTP 502');
      assert.equal(record.error, null);
      assert.equal(record.skippedUsers, 1);
    } finally { h.restore(); }
  });

  it('reaches the direct judge when OpenRouter refuses both embeddings and the judge', async () => {
    process.env.ANTHROPIC_API_KEY = 'stub-anthropic';
    const h = installHarness({ embedStatus: 402, judgeStatus: 402, anthropicVerdict: '{"same": 1}' });
    try {
      await relay.processEvent(alert(GAZA));
      await relay.processEvent(alert(BERNAMA));
      assert.equal(h.calls.sends.length, 1);
      assert.equal(h.calls.anthropicBodies.length, 2);
      assert.equal(h.record().retrieval, 'words');
    } finally { h.restore(); }
  });

  it('does not ask the judge when embeddings fail and no earlier headline shares a word', async () => {
    const h = installHarness({ embedStatus: 502 });
    try {
      await relay.processEvent(alert(KYIV));
      await relay.processEvent(alert(GAZA));
      assert.equal(h.calls.sends.length, 2);
      assert.equal(h.calls.judge.length, 0);
      assert.equal(h.record().judged, false);
    } finally { h.restore(); }
  });

  it('sends every alert, and asks nothing, without the OpenRouter key', async () => {
    const h = installHarness();
    delete process.env.OPENROUTER_API_KEY;
    try {
      await relay.processEvent(alert(CNN));
      await relay.processEvent(alert(SUN));
      assert.equal(h.calls.sends.length, 2);
      assert.equal(h.calls.embed, 0);
      assert.equal(h.calls.judge.length, 0);
    } finally { h.restore(); }
  });

  it('leaves alerts below the realtime bar out of the check', async () => {
    const h = installHarness();
    try {
      await relay.processEvent(alert(CNN));
      const high = alert(SUN);
      high.severity = 'high';
      await relay.processEvent(high);
      assert.equal(h.calls.judge.length, 0);
      assert.equal(h.calls.embed, 0, 'an anchored story must not be embedded for a sighting nobody realtime gets');
    } finally { h.restore(); }
  });
});

// #11156: the Dymer strike near Kyiv on 2026-11-22 reached every subscriber
// six times. Each later wording's nearest earlier alert scored 0.53 to 0.58,
// under the 0.60 floor, so the judge never saw them.
describe('retrieval floor (#11156)', () => {
  const RESCUERS = 'Rescuers Race To Find Survivors Of Russian Attack On Apartment Near Kyiv; At Least 2 Killed';
  const DYMER = 'Death toll from Russian attack in Dymer rises to four – Zelensky';
  // Unit vectors whose cosine with the new headline's is the given score.
  const at = score => { const v = new Array(512).fill(0); v[0] = score; v[1] = Math.sqrt(1 - score * score); return v; };

  async function check(title, earlier, judge = async () => '{"same": 1}') {
    const lib = await import('../scripts/lib/news-alert-coverage.mjs');
    const now = Date.now();
    const raw = Object.keys(earlier).flatMap((t, i) => [JSON.stringify({ id: `full:earlier-${i}`, title: t }), String(now - (i + 1) * 3_600_000)]);
    const pipeline = async () => [{ result: raw }];
    const scores = [1, ...Object.values(earlier)];
    const embed = async titles => titles.map((_, i) => at(scores[i]));
    const prompts = [];
    const decision = await lib.findRewriteAnchor(alert(title), {
      now, pipeline, embed, judge: async (system, user, opts) => { prompts.push(user); return judge(system, user, opts); },
    });
    return { decision, prompts };
  }

  it('judges a rewording whose nearest earlier alert scores under 0.60', async () => {
    const { decision, prompts } = await check(DYMER, { [RESCUERS]: 0.53, 'Gaza death toll rises to 74,736': 0.3 });
    assert.equal(decision.judged, true);
    assert.equal(prompts.length, 2);
    assert.match(prompts[0], /EARLIER:\n1\. \(1 hour earlier\) Rescuers Race/);
    assert.doesNotMatch(prompts[0], /Gaza/, 'a headline under 0.45 is not shown');
    assert.equal(decision.anchor?.title, RESCUERS);
  });

  it('does not show lower-scoring headlines when one clears 0.60', async () => {
    // A longer list of weaker wordings makes the judge readier to merge: at a
    // flat 0.45 floor it hid Putin's "painful response" threat (0.67).
    const { decision, prompts } = await check(DYMER, { 'Two killed as Russian attack destroys apartment building near Kyiv': 0.65, [RESCUERS]: 0.53 });
    assert.equal(decision.judged, true);
    assert.doesNotMatch(prompts[0], /Rescuers Race/);
    assert.match(prompts[0], /EARLIER:\n1\. .*Two killed/);
  });

  it('includes both floors themselves', async () => {
    const low = await check(DYMER, { [RESCUERS]: 0.45 });
    assert.equal(low.decision.judged, true, 'a score of exactly 0.45 is judged');
    const high = await check(DYMER, { 'Two killed as Russian attack destroys apartment building near Kyiv': 0.6, [RESCUERS]: 0.55 });
    assert.match(high.prompts[0], /Two killed/, 'a score of exactly 0.60 is shown');
    assert.doesNotMatch(high.prompts[0], /Rescuers Race/, 'a 0.60 candidate keeps the fallback off');
  });

  it('does not ask the judge when the nearest earlier alert scores under 0.45', async () => {
    const { decision, prompts } = await check(DYMER, { 'Israel steps up strikes across Middle East': 0.44 });
    assert.equal(decision.judged, false);
    assert.equal(prompts.length, 0);
    assert.equal(decision.best.score.toFixed(2), '0.44');
    assert.equal(decision.anchor, null);
  });

  // With the lower floor the judge saw "Russia fires about 100 missiles at
  // Ukraine, with one likely crossing into Poland" next to the mass attack it
  // belongs to, and called it a repeat in 13 of 16 runs.
  it('tells the judge that an attack reaching another country is a development', async () => {
    const { REWRITE_JUDGE_SYSTEM_PROMPT } = await import('../scripts/lib/news-alert-coverage.mjs');
    const newList = REWRITE_JUDGE_SYSTEM_PROMPT.split('It is a new development when')[1];
    assert.match(newList, /reaching another country/);
  });

});

// On 2026-11-29 a repeat of one day's death toll alerted again because it added
// Moscow's claim to a village: 19 of 20 judge replies called that new.
describe('village claim on a repeated toll', () => {
  const judged = async (title) => {
    const { rewriteJudgePrompt } = await import('../scripts/lib/news-alert-coverage.mjs');
    return rewriteJudgePrompt(title, [{ title: 'Earlier headline' }]).split('\n\nNEW:\n')[1];
  };

  for (const [title, shown] of [
    ['Russian strikes on Ukraine kill three as Moscow claims to capture village', 'Russian strikes on Ukraine kill three'],
    ['Three dead in Russian attacks on Ukraine as Russia says it captured another village', 'Three dead in Russian attacks on Ukraine'],
    ['Strike on Kharkiv kills 4 as Russia claims capture of village - Al Jazeera', 'Strike on Kharkiv kills 4 - Al Jazeera'],
  ]) {
    it(`keeps the claim from the judge: ${title}`, async () => {
      assert.equal(await judged(title), shown);
    });
  }

  for (const title of [
    'Russian strikes on Ukraine kill three as Moscow claims to capture Kramatorsk',
    'Russian strikes on Ukraine kill three as Moscow claims to capture village of Robotyne',
    'Russian strikes on Ukraine kill three as Moscow claims to capture village near Kupiansk',
    'Russian strikes on Ukraine kill three as Moscow claims to capture village and offers ceasefire',
    'Russian strikes on Ukraine kill three as Moscow claims to capture village, Putin offers talks',
    'Russian strikes hit Ukraine power grid as Moscow claims to capture village',
    'Moscow claims to capture village after strikes kill three',
    'Russian strikes on Ukraine kill three as drone hits Russian village',
    'No one killed in Russian strikes on Ukraine as Moscow claims to capture village',
    'Not one dead after Russian strikes on Ukraine as Moscow claims to capture village',
    'Russian strikes on Ukraine kill no one as Moscow claims to capture village',
    'Nobody killed in Russian strikes on Ukraine as Moscow claims to capture village',
    'Russian strikes on Ukraine: 0 killed as Moscow claims to capture village',
    'Russia denies its strikes killed civilians as Moscow claims to capture village',
    'No-one killed in Russian strikes on Ukraine as Moscow claims to capture village',
    'Not a single one killed in Russian strikes on Ukraine as Moscow claims to capture village',
    'Russian strikes on Ukraine kill three as Moscow claims to capture village - and the eastern city of Pokrovsk',
    'Russian strikes on Ukraine kill three as Moscow claims to capture village - Putin offers ceasefire talks',
  ]) {
    it(`shows the judge the whole headline: ${title}`, async () => {
      assert.equal(await judged(title), title);
    });
  }
});

// On 2026-12-12 Gulf News joined a new Houthi threat to a Gaza toll that had
// alerted five hours earlier. A threat is labelled high and never pages alone,
// but it made both judge votes call the roundup new, so the repeated toll paged
// all 37 subscribers again (#12376).
describe('threat clause in a roundup', () => {
  const THREAT_ROUNDUP = 'Middle East War: Houthis threaten Jeddah port and Riyadh towers; Gaza strikes kill 10';
  const GAZA = 'Palestinian basketball player among 10 killed in Israeli strikes in Gaza - Reuters';
  const judged = async (title) => {
    const { rewriteJudgePrompt } = await import('../scripts/lib/news-alert-coverage.mjs');
    return rewriteJudgePrompt(title, [{ title: 'Earlier headline' }]).split('\n\nNEW:\n')[1];
  };

  for (const [title, shown] of [
    [THREAT_ROUNDUP, 'Gaza strikes kill 10'],
    ['Iran war live: missile downed over Riyadh; Tehran vows revenge on US bases', 'Iran war live: missile downed over Riyadh'],
    ['Riyadh targeted for third straight night; Coalition warns of strikes on Hodeidah port; US fighter jet crashes near Iran', 'Riyadh targeted for third straight night; US fighter jet crashes near Iran'],
    ['Middle East War: IRGC commander threatened to close Hormuz again; Gaza strikes kill 10 - Gulf News', 'Gaza strikes kill 10 - Gulf News'],
    ['Houthis threaten US and Israeli ships in Red Sea; Gaza strikes kill 10', 'Gaza strikes kill 10'],
    ['Iran vows to retaliate; Gaza strikes kill 10 in overnight raids', 'Gaza strikes kill 10 in overnight raids'],
    ['Evening recap: Houthis threaten strikes on Riyadh; Gaza strikes kill 10', 'Gaza strikes kill 10'],
    ['Iran threatens to close Strait of Hormuz; Gaza strikes kill 10', 'Gaza strikes kill 10'],
    ['Iran War Live: Tehran vows revenge on US bases; Gaza strikes kill 10', 'Gaza strikes kill 10'],
    ['Israel-Hamas war latest: Hezbollah vows revenge on US bases; Gaza strikes kill 10', 'Gaza strikes kill 10'],
  ]) {
    it(`keeps the threat from the judge: ${title}`, async () => {
      assert.equal(await judged(title), shown);
    });
  }

  for (const title of [
    // Two events.
    'Middle East War: Riyadh targeted for third straight night; US fighter jet crashes near Iran',
    // A sanctions step is an event the classifier can page.
    'Iran war live: US tightens sanctions; Houthi missile hits tower in Riyadh',
    // The threat clause also reports an event.
    'Middle East War: Houthis threaten Jeddah port as tanker burns; Gaza strikes kill 10',
    'Strike kills five, Iran vows more attacks; Gaza strikes kill 10 overnight',
    'Houthis strike Jeddah port and threaten Riyadh towers; Gaza strikes kill 10',
    // "and" joins a second statement, not a second target.
    'Iran warns of retaliation and closes Strait of Hormuz; Gaza strikes kill 10',
    'Iran Warns Of Retaliation And Closes Strait Of Hormuz; Gaza Strikes Kill 10',
    'Iran threatens Israel and Russia withdraws ambassador; Gaza strikes kill 10',
    'Iran threatens Israel and Hezbollah retaliates; Gaza strikes kill 10',
    'Iran threatens Israel and expels UN inspectors; Gaza strikes kill 10',
    'Iran threatens Israel then fires missiles at Haifa; Gaza strikes kill 10',
    // The event sits before the colon, or is named by a noun.
    'Riyadh hit by drone attack: Houthis warn of more strikes; Gaza strikes kill 10',
    'Explosion at Jeddah port threatens oil exports; Gaza strikes kill 10',
    'Rocket barrage on Haifa: Hezbollah vows more to come; Gaza strikes kill 10',
    // "and" adds a statement whose verb no list names.
    'Iran warns Israel and NATO invokes Article 5; Gaza strikes kill 10',
    // The subject is a development, not an actor.
    'New US sanctions threaten Iran oil exports; Gaza strikes kill 10',
    'Ceasefire collapse threatens Gaza aid convoys; Gaza strikes kill 10',
    'Blockade threatens Jeddah port; Gaza strikes kill 10',
    // The warning reports something that has happened.
    'Kremlin warns NATO troops entered Ukraine; Gaza strikes kill 10',
    'UN warns of famine that has killed thousands; Gaza strikes kill 10',
    'Iran vows revenge for commander killed in Damascus strike; Gaza strikes kill 10',
    'Iran threatens to avenge general who was shot in Baghdad; Gaza strikes kill 10',
    // The rubric makes a claim of its own.
    'Assad flees Damascus: Iran warns Israel and Lebanon; Gaza strikes kill 10',
    'Maduro Captured: Venezuela vows retaliation on US; Gaza strikes kill 10',
    'Kabul Falls: Taliban warns US and British troops; Gaza strikes kill 10',
    'Iran Declares War: Tehran vows revenge on US bases; Gaza strikes kill 10',
    'Putin Dead Today: Kremlin vows revenge on US bases; Gaza strikes kill 10',
    'Israel Won War: Hamas vows revenge on US bases; Gaza strikes kill 10',
    // The words after the infinitive report something done.
    'Taliban vows to hold captured Kabul; Gaza strikes kill 10 in Rafah',
    'Iran threatens to execute detained British sailors; Gaza strikes kill 10',
    // The object names an event, not a target.
    'Iran warns 12 Killed in Jeddah Port Attack; Gaza strikes kill 10',
    'Houthis threaten Riyadh and Jeddah Port Bombed; Gaza strikes kill 10',
    'Iran vows revenge for Commander Killed in Damascus Strike; Gaza strikes kill 10',
    'Iran warns of retaliation for Jeddah Port Attack; Gaza strikes kill 10',
    'Iran vows revenge on Tanker Seized off Hormuz; Gaza strikes kill 10',
    'Iran vows revenge for Assad Ouster; Gaza strikes kill 10 overnight',
    // A hazard is a development, not an actor.
    'Wildfire threatens Athens port; Gaza strikes kill 10 overnight',
    'Standoff threatens Jeddah port; Gaza strikes kill 10 overnight',
    // Nothing but threats: the judge still reads the whole headline.
    'Houthis threaten Jeddah port and Riyadh towers; Iran vows revenge on US bases',
    // Not a roundup.
    'Houthis threaten Jeddah port and Riyadh towers',
  ]) {
    it(`shows the judge the whole headline: ${title}`, async () => {
      assert.equal(await judged(title), title);
    });
  }

  it('lists only the clauses the judge reads', async () => {
    const { judgedClauses, compoundClauses } = await import('../scripts/lib/news-alert-coverage.mjs');
    assert.deepEqual(judgedClauses(THREAT_ROUNDUP), ['Gaza strikes kill 10']);
    assert.equal(compoundClauses(THREAT_ROUNDUP).length, 2);
    const two = 'Middle East War: Riyadh targeted for third straight night; US fighter jet crashes near Iran';
    assert.deepEqual(judgedClauses(two), compoundClauses(two));
    assert.deepEqual(judgedClauses('Houthis threaten Jeddah port and Riyadh towers'), []);
  });

  const gazaVector = (text) => {
    const v = new Array(512).fill(0);
    v[/gaza/i.test(text) ? 0 : 1] = 1;
    return v;
  };

  it('skips a subscriber who already had the event the roundup repeats', async () => {
    const h = installHarness({ users: ['user-had', 'user-early'], verdict: '{"same": 0}', vector: gazaVector });
    try {
      await relay.processEvent(alert(GAZA));
      h.calls.sends.length = 0;
      h.calls.judgeBodies.length = 0;
      h.state.users = ['user-had', 'user-new'];
      h.state.verdict = '{"same": 1}';
      await relay.processEvent(alert(THREAT_ROUNDUP));

      assert.deepEqual(h.sentTo(), ['chat-user-new'], 'only the subscriber who never had the Gaza alert is paged');
      assert.equal(h.calls.judgeBodies.length, 2);
      const body = h.calls.judgeBodies[0];
      assert.equal(body.response_format.json_schema.name, 'rewrite_verdict', 'one event left, so the single-anchor judge');
      assert.match(body.messages[1].content, /\n\nNEW:\nGaza strikes kill 10$/);
      assert.doesNotMatch(body.messages[1].content, /threaten/);
      const record = h.record();
      assert.equal(record.anchor.title, GAZA);
      assert.equal(record.threatClauses, 1);
      assert.equal(record.clauses, 1);
    } finally { h.restore(); }
  });

  it('still pages everyone when the remaining event is new', async () => {
    const h = installHarness({ users: ['user-had'], verdict: '{"same": 0}', vector: gazaVector });
    try {
      await relay.processEvent(alert(GAZA));
      h.calls.sends.length = 0;
      await relay.processEvent(alert(THREAT_ROUNDUP));
      assert.deepEqual(h.sentTo(), ['chat-user-had']);
      assert.equal(h.record().anchor, null);
    } finally { h.restore(); }
  });
});

describe('rewrite judge deadline', () => {
  // A reply after the check's deadline cannot change delivery, so the direct
  // route must not start once the check has given up.
  it('does not ask Claude directly after the check has expired', async () => {
    const lib = await import('../scripts/lib/news-alert-coverage.mjs');
    process.env.ANTHROPIC_API_KEY = 'stub-anthropic';
    const hosts = [];
    const aborted = [];
    globalThis.fetch = async (url, opts = {}) => {
      const host = new URL(String(url)).hostname;
      hosts.push(host);
      if (host === 'openrouter.ai') {
        opts.signal?.addEventListener('abort', () => aborted.push(host));
        // Hangs until the per-provider timeout aborts it.
        return new Promise((_, reject) => opts.signal?.addEventListener('abort', () => reject(opts.signal.reason)));
      }
      return new Response('{}', { status: 500 });
    };
    const now = Date.now();
    const anchor = JSON.stringify({ id: 'full:earlier', title: SUN });
    const pipeline = async () => [{ result: [anchor, String(now - 60_000)] }];
    const embed = async titles => titles.map(() => vectorFor('dirty bomb'));
    const orig = { log: console.log, warn: console.warn };
    console.log = () => {}; console.warn = () => {};
    try {
      const decision = await lib.findRewriteAnchor(alert(CNN), { now, pipeline, embed, deadlineMs: 300 });
      assert.equal(decision.error, 'deadline');
      // The OpenRouter attempts are cut at the check's deadline, not at their
      // own 8 s timeout, and the chain then starts nothing more.
      await new Promise(done => setTimeout(done, 1_000));
      assert.equal(aborted.length, 2, 'both OpenRouter attempts end at the deadline');
      assert.equal(hosts.includes('api.anthropic.com'), false, `hosts: ${hosts.join(',')}`);
    } finally { Object.assign(console, orig); }
  });

  // The judge's calls abort at deadlineAt, the instant the check's own timer
  // fires, so either can finish first. Empty replies that come back at or past
  // the deadline are the deadline's doing; earlier ones are the judge's. The
  // timer here is far off and the judge moves the clock, so neither case
  // depends on timer order.
  it('labels empty replies by the clock: deadline once it has passed, the judge before it', async () => {
    const lib = await import('../scripts/lib/news-alert-coverage.mjs');
    const realNow = Date.now;
    const now = realNow();
    const anchor = JSON.stringify({ id: 'full:earlier', title: SUN });
    const pipeline = async () => [{ result: [anchor, String(now - 60_000)] }];
    const embed = async titles => titles.map(() => vectorFor('dirty bomb'));
    const orig = { log: console.log, warn: console.warn };
    console.log = () => {}; console.warn = () => {};
    try {
      const deadlineMs = 60_000;
      const late = await lib.findRewriteAnchor(alert(CNN), {
        now, pipeline, embed, deadlineMs,
        judge: async (_system, _user, { deadlineAt }) => { Date.now = () => deadlineAt; return null; },
      });
      Date.now = realNow;
      assert.equal(late.error, 'deadline');
      assert.equal(late.judged, true);

      const early = await lib.findRewriteAnchor(alert(CNN), { now, pipeline, embed, deadlineMs, judge: async () => null });
      assert.equal(early.error, 'judge returned nothing');
    } finally {
      Date.now = realNow;
      Object.assign(console, orig);
    }
  });
});

// On 2026-12-05 Gulf News joined two already-alerted stories with a semicolon
// ("Middle East War: Riyadh targeted for third straight night; US fighter jet
// crashes near Iran"). The single-anchor prompt split 1 and 0 and alerted all
// 28 subscribers again.
describe('semicolon-joined compound headlines', () => {
  const RIYADH = 'Iran war live: Yemen\u2019s Houthis target Riyadh for third consecutive night';
  const JET = 'US fighter jet believed shot down by Iran near the Strait of Hormuz';
  const ROUNDUP = 'Middle East War: Riyadh targeted for third straight night; US fighter jet crashes near Iran';

  // "downed" stands for the real model relating a clause that adds detail to the
  // jet story: "Pentagon said to suspect Iran downed it with missile" scored
  // 0.59 against JET with text-embedding-3-small (2026-12-05).
  const roundupVector = topicVector(/riyadh/i, /fighter jet|f-16|downed/i);

  it('skips only users who already received every matched anchor, without merging cross-story coverage', async () => {
    const h = installHarness({
      users: ['user-both', 'user-riyadh'],
      verdict: '{"same": 0}',
      vector: roundupVector,
      coverage: { [RIYADH]: ['al-jazeera'], [JET]: ['reuters'], [ROUNDUP]: ['gulf-news'] },
    });
    try {
      await relay.processEvent(alert(RIYADH));
      h.state.users = ['user-both', 'user-jet'];
      await relay.processEvent(alert(JET));
      assert.deepEqual(h.sentTo(), ['chat-user-both', 'chat-user-riyadh', 'chat-user-both', 'chat-user-jet']);

      h.calls.sends.length = 0;
      h.calls.judgeBodies.length = 0;
      h.state.users = ['user-both', 'user-riyadh', 'user-jet', 'user-none'];
      h.state.verdict = ['{"same": [1, 2]}', '{"same": [1, 2]}'];
      await relay.processEvent(alert(ROUNDUP));

      assert.deepEqual(h.sentTo(), ['chat-user-riyadh', 'chat-user-jet', 'chat-user-none'], 'only users with both anchors are skipped');
      assert.equal(h.calls.judgeBodies.length, 2);
      const body = h.calls.judgeBodies[0];
      assert.equal(body.response_format.json_schema.name, 'compound_rewrite_verdict');
      assert.equal(body.response_format.json_schema.schema.properties.same.type, 'array');
      assert.match(body.messages[0].content, /multiple clauses with semicolons/);
      assert.match(body.messages[1].content, /Yemen.*Riyadh/);
      assert.match(body.messages[1].content, /US fighter jet believed shot down/);
      const record = h.record();
      assert.equal(record.skippedUsers, 1);
      assert.equal(record.reachedUsers, 3);
      assert.equal(record.anchorIds.length, 2);
      assert.equal(record.coverageMerged, false, 'two distinct stories must not cross-merge publisher history');
    } finally { h.restore(); }
  });

  it('merges coverage when a compound headline matches a single earlier anchor', async () => {
    const SINGLE_SEMI = 'US F-16 crashes near Strait of Hormuz; Pentagon said to suspect Iran downed it with missile - The Times of Israel';
    const h = installHarness({
      users: ['user-1'],
      verdict: ['{"same": [1]}', '{"same": [1]}'],
      vector: roundupVector,
      coverage: { [JET]: ['reuters'], [SINGLE_SEMI]: ['times-of-israel'] },
    });
    try {
      await relay.processEvent(alert(JET));
      h.calls.sends.length = 0;
      await relay.processEvent(alert(SINGLE_SEMI));
      assert.deepEqual(h.sentTo(), []);
      const record = h.record();
      assert.equal(record.anchorIds.length, 1);
      assert.equal(record.coverageMerged, true);
    } finally { h.restore(); }
  });

  it('keeps the alert when compound votes return [] or tie-break to []', async () => {
    for (const verdict of [['{"same": []}', '{"same": []}'], ['{"same": [1, 2]}', '{"same": []}', '{"same": []}'], ['{"same": 1}', '{"same": 1}']]) {
      const h = installHarness({ users: ['user-1'], verdict: '{"same": 0}', vector: roundupVector });
      try {
        await relay.processEvent(alert(RIYADH));
        await relay.processEvent(alert(JET));
        h.calls.sends.length = 0;
        h.state.verdict = [...verdict];
        await relay.processEvent(alert(ROUNDUP));
        assert.deepEqual(h.sentTo(), ['chat-user-1'], `verdict ${verdict.join(' / ')} must keep the alert`);
      } finally { h.restore(); }
    }
  });

  it('sends the array JSON schema to Anthropic when OpenRouter refuses a compound check', async () => {
    process.env.ANTHROPIC_API_KEY = 'stub-anthropic';
    const h = installHarness({
      users: ['user-1'],
      verdict: '{"same": 0}',
      vector: roundupVector,
    });
    try {
      await relay.processEvent(alert(RIYADH));
      await relay.processEvent(alert(JET));
      h.calls.sends.length = 0;
      h.state.judgeStatus = 402;
      h.state.anthropicVerdict = ['{"same": [1, 2]}', '{"same": [1, 2]}'];
      await relay.processEvent(alert(ROUNDUP));
      assert.deepEqual(h.sentTo(), [], 'Anthropic fallback must skip the compound repeat');
      assert.equal(h.calls.anthropicBodies.length, 2);
      assert.equal(h.calls.anthropicBodies[0].output_config.format.schema.properties.same.type, 'array');
    } finally { h.restore(); }
  });

  it('interleaves per-clause candidates so many anchors on one story cannot crowd out the other clause', async () => {
    const lib = await import('../scripts/lib/news-alert-coverage.mjs');
    const now = Date.now();
    const riyadhAnchors = Array.from({ length: 8 }, (_, i) => [
      JSON.stringify({ id: `full:r${i}`, title: `Riyadh targeted by Houthi missiles update ${i + 1}` }),
      String(now - (i + 1) * 60_000),
    ]).flat();
    const jetAnchor = [JSON.stringify({ id: 'full:jet', title: JET }), String(now - 9 * 60_000)];
    const pipeline = async () => [{ result: [...riyadhAnchors, ...jetAnchor] }];
    const embed = async titles => titles.map(t => {
      if (/riyadh/i.test(t) && /fighter jet/i.test(t)) return [0.9, 0.43589];
      if (/riyadh/i.test(t)) return [1, 0];
      return [0, 1];
    });
    let prompt = '';
    const judge = async (_system, user) => { prompt = user; return '{"same": [1, 2]}'; };
    const decision = await lib.findRewriteAnchor(alert(ROUNDUP), { now, pipeline, embed, judge });
    assert.match(prompt, /1\. .*Riyadh targeted/, 'clause 1 top anchor takes slot 1');
    assert.match(prompt, /2\. .*US fighter jet believed shot down/, 'clause 2 top anchor takes slot 2 despite 8 Riyadh anchors');
    assert.deepEqual(decision.anchorIds, ['full:r0', 'full:jet']);
  });

  it('interleaves word-overlap candidates across clauses when embeddings fail', async () => {
    const lib = await import('../scripts/lib/news-alert-coverage.mjs');
    const now = Date.now();
    const riyadhAnchors = Array.from({ length: 8 }, (_, i) => [
      JSON.stringify({ id: `full:r${i}`, title: `Middle East War Riyadh targeted third straight night report ${i + 1}` }),
      String(now - (i + 1) * 60_000),
    ]).flat();
    const jetAnchor = [JSON.stringify({ id: 'full:jet', title: JET }), String(now - 9 * 60_000)];
    const pipeline = async () => [{ result: [...riyadhAnchors, ...jetAnchor] }];
    const embed = async () => { throw new Error('provider 503'); };
    let prompt = '';
    const judge = async (_system, user) => { prompt = user; return '{"same": [1, 2]}'; };
    const decision = await lib.findRewriteAnchor(alert(ROUNDUP), { now, pipeline, embed, judge });
    assert.equal(decision.retrieval, 'words');
    assert.match(prompt, /2\. .*US fighter jet believed shot down/);
    assert.deepEqual(decision.anchorIds, ['full:r0', 'full:jet']);
  });

  it('skips only users who received the union of anchors when the two votes name different sets', async () => {
    const RIYADH2 = 'Houthi missiles strike Riyadh overnight, Saudi officials say';
    const h = installHarness({ users: ['user-all', 'user-a'], verdict: '{"same": 0}', vector: roundupVector });
    try {
      await relay.processEvent(alert(RIYADH));
      h.state.users = ['user-all', 'user-b'];
      h.state.verdict = '{"same": []}';
      await relay.processEvent(alert(RIYADH2));
      h.state.users = ['user-all', 'user-a', 'user-b'];
      h.state.verdict = '{"same": 0}';
      await relay.processEvent(alert(JET));
      h.calls.sends.length = 0;

      h.state.users = ['user-all', 'user-a', 'user-b', 'user-none'];
      h.state.verdict = namingVotes([RIYADH, JET], [RIYADH2, JET]);
      await relay.processEvent(alert(ROUNDUP));
      // user-a had RIYADH and JET (the first vote's set) but not RIYADH2.
      assert.deepEqual(h.sentTo(), ['chat-user-a', 'chat-user-b', 'chat-user-none']);
      const record = h.record();
      assert.equal(record.anchorIds.length, 3);
      assert.deepEqual(record.anchors.map(a => a.title).sort(), [JET, RIYADH, RIYADH2].sort());
      assert.equal(record.coverageMerged, false);
    } finally { h.restore(); }
  });

  it('skips only users who had both when the votes name different single anchors that each cover every clause', async () => {
    const SINGLE_SEMI = 'US F-16 crashes near Strait of Hormuz; Pentagon said to suspect Iran downed it with missile - The Times of Israel';
    const JET2 = 'Pentagon says US F-16 downed near Hormuz';
    const h = installHarness({ users: ['user-both', 'user-jet'], verdict: '{"same": 0}', vector: roundupVector });
    try {
      await relay.processEvent(alert(JET));
      h.state.users = ['user-both', 'user-jet2'];
      h.state.verdict = '{"same": 0}';
      await relay.processEvent(alert(JET2));
      h.calls.sends.length = 0;
      h.state.users = ['user-both', 'user-jet', 'user-jet2'];
      h.state.verdict = namingVotes([JET], [JET2]);
      await relay.processEvent(alert(SINGLE_SEMI));
      assert.deepEqual(h.sentTo(), ['chat-user-jet', 'chat-user-jet2']);
      const record = h.record();
      assert.equal(record.anchorIds.length, 2);
      assert.equal(record.coverageMerged, false, 'two named anchors never merge coverage');
    } finally { h.restore(); }
  });

  it('keeps the alert when a vote names no anchor related to one of the clauses', async () => {
    const THREE = 'Middle East War: Riyadh targeted for third straight night; US fighter jet crashes near Iran; Pentagon says downed jet pilot is safe';
    for (const [title, votes, clause] of [
      [ROUNDUP, [[RIYADH], [RIYADH, JET]], 2],
      [THREE, [[JET], [JET]], 1],
    ]) {
      const h = installHarness({ users: ['user-1'], verdict: '{"same": 0}', vector: roundupVector });
      try {
        await relay.processEvent(alert(RIYADH));
        await relay.processEvent(alert(JET));
        h.calls.sends.length = 0;
        h.state.verdict = namingVotes(...votes);
        await relay.processEvent(alert(title));
        assert.deepEqual(h.sentTo(), ['chat-user-1'], title);
        const record = h.record();
        assert.equal(record.anchor, null);
        assert.equal(record.uncoveredClause, clause, title);
        assert.equal(record.unrelatedClause, null);
      } finally { h.restore(); }
    }
  });

  it('judges with the single-anchor prompt when a clause relates to no earlier alert', async () => {
    const QUAKE = 'Riyadh targeted for third straight night; Earthquake of magnitude 7.1 strikes off Japan coast';
    const h = installHarness({ users: ['user-1'], verdict: '{"same": 0}', vector: roundupVector });
    try {
      await relay.processEvent(alert(RIYADH));
      h.calls.sends.length = 0;
      h.calls.judgeBodies.length = 0;
      await relay.processEvent(alert(QUAKE));
      assert.deepEqual(h.sentTo(), ['chat-user-1']);
      assert.equal(h.calls.judgeBodies.length, 2);
      assert.equal(h.calls.judgeBodies[0].response_format.json_schema.name, 'rewrite_verdict');
      const { REWRITE_JUDGE_SYSTEM_PROMPT } = await import('../scripts/lib/news-alert-coverage.mjs');
      assert.equal(h.calls.judgeBodies[0].messages[0].content, REWRITE_JUDGE_SYSTEM_PROMPT);
      const record = h.record();
      assert.equal(record.clauses, 2);
      assert.equal(record.unrelatedClause, 2);
    } finally { h.restore(); }
  });

  it('derives the compound prompt by replacing both single-anchor sentences', async () => {
    const { REWRITE_COMPOUND_JUDGE_SYSTEM_PROMPT: compound, REWRITE_JUDGE_SYSTEM_PROMPT: single } = await import('../scripts/lib/news-alert-coverage.mjs');
    assert.match(compound, /Decide whether every clause is about an incident subscribers were already alerted to/);
    assert.match(compound, /Reply with JSON only: \{"same": \[N1, \.\.\.\]\}/);
    assert.doesNotMatch(compound, /about the same incident as one of them/);
    assert.doesNotMatch(compound, /\{"same": N\}/);
    // Everything else, the incident rules included, is shared.
    assert.equal(compound.length - single.length > 0, true);
    for (const line of single.split('\n').slice(1, -1)) assert.ok(compound.includes(line), line);
  });

  it('splits only full semicolon-separated clauses and leaves ordinary or short-addendum headlines untouched', async () => {
    const { compoundClauses } = await import('../scripts/lib/news-alert-coverage.mjs');
    assert.deepEqual(compoundClauses(ROUNDUP), [
      'Middle East War: Riyadh targeted for third straight night',
      'US fighter jet crashes near Iran',
    ]);
    assert.deepEqual(compoundClauses('Iran war live: Tehran says no progress in US talks; Yemen\u2019s Ras Isa hit'), [
      'Iran war live: Tehran says no progress in US talks',
      'Yemen\u2019s Ras Isa hit',
    ]);
    assert.deepEqual(compoundClauses('Riyadh targeted for third straight night; US fighter jet crashes near Iran; Pentagon says pilot is safe; Oil jumps five percent on supply fears'), [
      'Riyadh targeted for third straight night',
      'US fighter jet crashes near Iran',
      'Pentagon says pilot is safe',
      'Oil jumps five percent on supply fears',
    ]);
    for (const single of [
      RIYADH,
      'Riyadh targeted for third straight night; US fighter jet crashes near Iran; Pentagon says pilot is safe; Oil jumps five percent on supply fears; Gold hits a record high',
      'Sudan&apos;s capital bombed by RSF drones',
      // A character reference's semicolon is not a clause separator, even
      // when a space follows it.
      'Iran targets Israeli cities &amp; US forces prepare new strikes',
      'Israel strikes Gaza &#38; Lebanon border towns overnight again',
      'Houthis claim attack on tanker &#x26; US destroyer in Red Sea',
      'Missile attack targets LPG tanker with 24 Indians in Strait of Hormuz; all crew safe',
      'Two Italians killed in alleged Iranian drone attack on Kuwait; Tehran denies involvement',
      'Ukraine hits Russia with hundreds of drones; \u2018We intercepted 918\u2019 \u2013 Moscow',
      'Tanker hit in Strait of Hormuz; crew safe - Reuters',
      'Middle East War: Riyadh targeted; US fighter jet crashes near Iran',
    ]) {
      assert.deepEqual(compoundClauses(single), [], single);
    }
  });

  it('parses only valid non-empty integer arrays for compound verdicts', async () => {
    const { parseCompoundRewriteVerdict } = await import('../scripts/lib/news-alert-coverage.mjs');
    assert.deepEqual(parseCompoundRewriteVerdict('{"same": [1, 2]}', 3), [0, 1]);
    assert.deepEqual(parseCompoundRewriteVerdict('{"same": [2, 2, 1]}', 3), [1, 0]);
    assert.deepEqual(parseCompoundRewriteVerdict('```json\n{"same":[1]}\n```', 2), [0]);
    for (const bad of [
      '{"same": []}', '{"same": 1}', '{"same": [0]}', '{"same": [1, 0]}', '{"same": [1, 4]}',
      '{"same": [1.5]}', '{"same": ["1"]}', '{"same": [1], "extra": true}', 'noise {"same": [1]}', null,
    ]) {
      assert.equal(parseCompoundRewriteVerdict(bad, 3), null, String(bad));
    }
  });
});

describe('suppressed rewrite aliases, conjunction roundups, and cluster pacing', () => {
  it('remembers a suppressed rewrite as an alias of its anchor so a later near-identical wording surfaces it', async () => {
    const ANCHOR = "Railway section of Kerch Bridge unusable after overnight strike – Ukraine's General Staff";
    const SUPPRESSED = 'New Ukrainian Strikes Halt Transport Across Crimean Bridge, Kyiv Says';
    const LATER = 'New Ukrainian strikes fully halt transport across Crimean Bridge, Kyiv says';
    const vec512 = (a, b, c = 0) => {
      const v = new Array(512).fill(0);
      v[0] = a; v[1] = b; v[2] = c;
      return v;
    };
    // Canonical anchor sits at cosine 0.55 to LATER, while SUPPRESSED sits at 0.99 to LATER.
    const bridgeVec = text => {
      if (/railway section/i.test(text)) return vec512(0.7, Math.sqrt(1 - 0.49));
      if (/fully halt/i.test(text)) return vec512(0.99, 0.05, Math.sqrt(1 - 0.99 * 0.99 - 0.0025));
      if (/halt transport/i.test(text)) return vec512(0.98, 0.19, Math.sqrt(1 - 0.98 * 0.98 - 0.0361));
      return vec512(0, 0, 1);
    };
    const h = installHarness({ users: ['user-1'], verdict: '{"same": 1}', vector: bridgeVec });
    try {
      await relay.processEvent(alert(ANCHOR));
      await relay.processEvent(alert(SUPPRESSED));
      assert.equal(h.record().aliasRecorded, true);
      assert.deepEqual(h.calls.anchorWrites, [ANCHOR], 'suppressed rewrite must not write to delivered anchors');
      h.calls.judge.length = 0;
      await relay.processEvent(alert(LATER));
      assert.deepEqual(h.sentTo(), ['chat-user-1'], 'LATER must be suppressed via anchor+alias');
      assert.match(h.calls.judge[0], /Railway section of Kerch Bridge unusable.*\[also reported as: New Ukrainian Strikes Halt Transport Across Crimean Bridge, Kyiv Says\]/);
      assert.equal(h.record().skippedUsers, 1);
      assert.ok(h.record().anchor.score > 0.95);
    } finally { h.restore(); }
  });

  it('splits two-event as/while conjunction roundups into compound clauses while leaving attribution/reaction as-clauses alone', async () => {
    const { compoundClauses } = await import('../scripts/lib/news-alert-coverage.mjs');
    assert.deepEqual(
      compoundClauses('Crimea Bridge Hit Again As Russia Strikes Ukrainian Regions - Radio Free Europe/Radio Liberty'),
      ['Crimea Bridge Hit Again', 'Russia Strikes Ukrainian Regions'],
    );
    assert.deepEqual(
      compoundClauses('Houthi drone hits Jeddah gas firm while tanker blasts rock Hormuz'),
      ['Houthi drone hits Jeddah gas firm', 'tanker blasts rock Hormuz'],
    );
    for (const single of [
      "Putin's Crimean Bridge partly collapses as Zelensky hails 'unprecedented' attack by Ukraine",
      'Russian attacks kill at least 3 in Ukraine as Moscow says it downed over 1,000 drones again - AP News',
      'Ukraine launches fresh attack on Kerch bridge as Russia-Europe tensions rise',
      'Deadly drone attacks hit Pasto and El Tarra as Colombian president says he was targeted',
    ]) {
      assert.deepEqual(compoundClauses(single), [], single);
    }
  });

  it('routes a two-event as-conjunction roundup through the compound judge', async () => {
    const BRIDGE = 'Explosions rock occupied Crimea as drone attack targets Kerch Bridge';
    const REGIONS = 'Russia attacks Ukraine with over 300 drones across regions';
    const AS_ROUNDUP = 'Crimea Bridge Hit Again As Russia Strikes Ukrainian Regions - Radio Free Europe/Radio Liberty';
    const vec = text => {
      const v = new Array(512).fill(0);
      const b = /bridge|crimea/i.test(text);
      const r = /russia|regions|ukraine|300 drones/i.test(text);
      if (b && r) { v[0] = Math.SQRT1_2; v[1] = Math.SQRT1_2; }
      else if (b) v[0] = 1;
      else if (r) v[1] = 1;
      else v[2] = 1;
      return v;
    };
    const h = installHarness({ users: ['user-1'], verdict: '{"same": 0}', vector: vec });
    try {
      await relay.processEvent(alert(BRIDGE));
      await relay.processEvent(alert(REGIONS));
      h.calls.sends.length = 0;
      h.calls.judgeBodies.length = 0;
      h.state.verdict = ['{"same": [1, 2]}', '{"same": [1, 2]}'];
      await relay.processEvent(alert(AS_ROUNDUP));
      assert.deepEqual(h.sentTo(), [], 'user who received both stories must be skipped');
      assert.equal(h.calls.judgeBodies[0].response_format.json_schema.name, 'compound_rewrite_verdict');
      assert.equal(h.record().clauses, 2);
      assert.equal(h.record().skippedUsers, 1);
    } finally { h.restore(); }
  });

  it('paces a 3rd weakly corroborated alert in the same 4h cluster while allowing >= 3 publishers through', async () => {
    const A1 = 'Explosions rock occupied Crimea as drone attack targets Kerch Bridge';
    const A2 = 'Over 200 drones and missiles attack Crimean Bridge – occupation authorities';
    const A3 = 'Ukraine launches fresh attack on Crimea bridge: Russia';
    const A4 = 'Crimean Bridge collapses after third wave of strikes, officials confirm';
    const sameClusterVec = () => {
      const v = new Array(512).fill(0);
      v[0] = 1;
      return v;
    };
    const h = installHarness({ users: ['user-both', 'user-only-a1'], verdict: '{"same": 0}', vector: sameClusterVec });
    try {
      await relay.processEvent(alert(A1));
      h.state.users = ['user-both'];
      await relay.processEvent(alert(A2));
      h.calls.sends.length = 0;
      h.state.users = ['user-both', 'user-only-a1'];
      // Weakly corroborated (2 publishers < 3): user-both already got 2 cluster alerts -> cooled down; user-only-a1 still gets it.
      const third = alert(A3);
      third.payload.corroborationCount = 2;
      await relay.processEvent(third);
      assert.deepEqual(h.sentTo(), ['chat-user-only-a1']);
      const rec3 = h.record();
      assert.equal(rec3.cooldown, true);
      assert.equal(rec3.skippedUsers, 1);
      assert.equal(rec3.coverageMerged, false);

      // Strongly corroborated (>= 3 independent publishers) breaks through cooldown for everyone.
      h.calls.sends.length = 0;
      const fourth = alert(A4);
      fourth.payload.corroborationCount = 3;
      await relay.processEvent(fourth);
      assert.deepEqual(h.sentTo(), ['chat-user-both', 'chat-user-only-a1']);
      assert.equal(h.record().cooldown, false);
    } finally { h.restore(); }
  });

  it('does not count one alert twice when a matched rewrite shares receipts with a second user', async () => {
    const A1 = 'Explosions rock occupied Crimea as drone attack targets Kerch Bridge';
    const A2 = 'Over 200 drones and missiles attack Crimean Bridge – occupation authorities';
    const A3 = 'Railway section of Kerch Bridge unusable after overnight strike – Ukraine General Staff';
    const sameClusterVec = () => { const v = new Array(512).fill(0); v[0] = 1; return v; };
    const h = installHarness({ users: ['user-1'], verdict: '{"same": 1}', vector: sameClusterVec });
    try {
      // user-1 receives A1.
      await relay.processEvent(alert(A1));
      // A2 matches A1 as a rewrite, skips user-1, and delivers only to user-2.
      // recordAlertAnchor unions rewrite receipts across A1 and A2, but direct
      // delivery receipts stay separate so user-1 still has only 1 delivery.
      h.state.users = ['user-1', 'user-2'];
      await relay.processEvent(alert(A2));
      h.calls.sends.length = 0;
      h.state.users = ['user-1'];
      h.state.verdict = '{"same": 0}';
      await relay.processEvent(alert(A3));
      assert.deepEqual(h.sentTo(), ['chat-user-1'], 'user-1 only received one alert and must not be paced');
      assert.equal(h.record().skippedUsers, 0);
    } finally { h.restore(); }
  });

  it('paces per subscriber across all matching cluster anchors even when a third anchor ranks higher', async () => {
    const A = 'Explosions rock occupied Crimea as drone attack targets Kerch Bridge';
    const B = 'Over 200 drones and missiles attack Crimean Bridge – occupation authorities';
    const C = 'Ukraine launches fresh attack on Crimea bridge: Russia';
    const D = 'New Ukrainian strikes halt transport across Crimean Bridge, Kyiv says';
    // C sits closest to D (0.98), A at 0.90, B at 0.80 — all >= 0.72.
    const vec512 = (x, y) => { const v = new Array(512).fill(0); v[0] = x; v[1] = y; return v; };
    const rankedVec = text => {
      if (/halt transport/i.test(text)) return vec512(1, 0);
      if (/fresh attack/i.test(text)) return vec512(0.98, Math.sqrt(1 - 0.98 * 0.98));
      if (/explosions rock/i.test(text)) return vec512(0.9, Math.sqrt(1 - 0.81));
      if (/200 drones/i.test(text)) return vec512(0.8, 0.6);
      return vec512(0, 1);
    };
    const h = installHarness({ users: ['user-ab'], verdict: '{"same": 0}', vector: rankedVec });
    try {
      await relay.processEvent(alert(A));
      await relay.processEvent(alert(B));
      h.state.users = ['user-c'];
      await relay.processEvent(alert(C));
      h.calls.sends.length = 0;
      h.state.users = ['user-ab', 'user-c'];
      await relay.processEvent(alert(D));
      // user-ab received A and B (2 cluster alerts) even though C ranked #1; user-c only received C (1 alert).
      assert.deepEqual(h.sentTo(), ['chat-user-c']);
      assert.equal(h.record().cooldown, true);
      assert.equal(h.record().skippedUsers, 1);
    } finally { h.restore(); }
  });

  it('uses observed Redis publisher coverage to bypass cluster pacing when build count is 1', async () => {
    const A1 = 'Explosions rock occupied Crimea as drone attack targets Kerch Bridge';
    const A2 = 'Over 200 drones and missiles attack Crimean Bridge – occupation authorities';
    const A3 = 'Crimean Bridge collapses after third wave of strikes, officials confirm';
    const sameClusterVec = () => { const v = new Array(512).fill(0); v[0] = 1; return v; };
    const h = installHarness({
      users: ['user-1'],
      verdict: '{"same": 0}',
      vector: sameClusterVec,
      coverage: { [A3]: ['reuters', 'ap', 'bbc'] },
    });
    try {
      await relay.processEvent(alert(A1));
      await relay.processEvent(alert(A2));
      h.calls.sends.length = 0;
      // Payload corroborationCount is 1, but Redis coverage history holds 3 families.
      await relay.processEvent(alert(A3));
      assert.deepEqual(h.sentTo(), ['chat-user-1']);
      assert.equal(h.record().cooldown, false);
    } finally { h.restore(); }
  });

  for (const [label, verdicts] of [
    ['out-of-range initial reply', ['{"same": 99}', '{"same": 0}']],
    ['unreadable initial reply', ['They look similar.', '{"same": 0}']],
    ['unreadable 3rd tie-breaker reply', ['{"same": 1}', '{"same": 0}', 'Maybe?']],
  ]) {
    it(`does not fall through to cluster pacing on ${label}`, async () => {
      const A1 = 'Explosions rock occupied Crimea as drone attack targets Kerch Bridge';
      const A2 = 'Over 200 drones and missiles attack Crimean Bridge – occupation authorities';
      const A3 = 'Ukraine launches fresh attack on Crimea bridge: Russia';
      const sameClusterVec = () => { const v = new Array(512).fill(0); v[0] = 1; return v; };
      const h = installHarness({ users: ['user-1'], verdict: '{"same": 0}', vector: sameClusterVec });
      try {
        await relay.processEvent(alert(A1));
        await relay.processEvent(alert(A2));
        h.calls.sends.length = 0;
        h.state.verdict = [...verdicts];
        await relay.processEvent(alert(A3));
        assert.deepEqual(h.sentTo(), ['chat-user-1'], `${label} must fail open instead of pacing`);
        assert.equal(h.record().cooldown, false);
      } finally { h.restore(); }
    });
  }

  it('never applies cluster pacing to a compound roundup carrying an unrelated or separate new clause', async () => {
    const A1 = 'Explosions rock occupied Crimea as drone attack targets Kerch Bridge';
    const A2 = 'Over 200 drones and missiles attack Crimean Bridge – occupation authorities';
    const ROUNDUP_WITH_NEW = 'Kerch Bridge railway traffic halted after strike; Magnitude 7.4 earthquake hits off Japan coast';
    const vec512 = (x, y) => { const v = new Array(512).fill(0); v[0] = x; v[1] = y; return v; };
    const roundupVec = text => {
      if (/kerch bridge/i.test(text) && /earthquake/i.test(text)) return vec512(0.85, Math.sqrt(1 - 0.85 * 0.85));
      if (/earthquake/i.test(text)) return vec512(0, 1);
      return vec512(1, 0);
    };
    const h = installHarness({ users: ['user-1'], verdict: '{"same": 0}', vector: roundupVec });
    try {
      await relay.processEvent(alert(A1));
      await relay.processEvent(alert(A2));
      h.calls.sends.length = 0;
      await relay.processEvent(alert(ROUNDUP_WITH_NEW));
      assert.deepEqual(h.sentTo(), ['chat-user-1'], 'unrelated earthquake clause must not be vetoed by Kerch cluster pacing');
      assert.equal(h.record().cooldown, false);
      assert.equal(h.record().unrelatedClause, 2);
    } finally { h.restore(); }
  });

  it('records cluster-paced skips under outcome.paced (not outcome.repeat) in shadow:score-log:v5', async () => {
    const A1 = 'Explosions rock occupied Crimea as drone attack targets Kerch Bridge';
    const A2 = 'Over 200 drones and missiles attack Crimean Bridge – occupation authorities';
    const A3 = 'Ukraine launches fresh attack on Crimea bridge: Russia';
    const sameClusterVec = () => { const v = new Array(512).fill(0); v[0] = 1; return v; };
    const h = installHarness({ users: ['user-1'], verdict: '{"same": 0}', vector: sameClusterVec });
    try {
      await relay.processEvent(alert(A1));
      await relay.processEvent(alert(A2));
      await relay.processEvent(alert(A3));
      assert.equal(await relay.drainShadowLog(1_000), true);
      const rows = [...(h.zsets.get('shadow:score-log:v5') ?? new Map()).keys()].map(m => JSON.parse(m));
      const outcome = rows.find(r => r.title === A3.slice(0, 160))?.outcome;
      assert.equal(outcome.paced, 1);
      assert.equal(outcome.repeat, undefined);
      assert.ok(outcome.pacedOf?.title);
      assert.equal(outcome.repeatOf, undefined);
    } finally { h.restore(); }
  });

  it('records dedup-skipped users in anchor recipients so a subsequent rewrite skips them without inflating cluster pacing', async () => {
    const REUTERS = 'Bulk carrier struck by projectile in Strait of Hormuz, UKMTO says - Reuters';
    const GULF_NEWS = 'UKMTO reports projectile strike on bulk carrier in Strait of Hormuz, fire breaks out';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    const h = installHarness({
      dedup: true,
      rules: [rule('user-multi', 'commodity'), rule('user-multi', 'full'), rule('user-full', 'full')],
      verdict: '{"same": 1}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      // 1. commodity sends Reuters to user-multi.
      await relay.processEvent(alert(REUTERS, 'commodity'));
      assert.deepEqual(h.sentTo(), ['chat-user-multi']);

      // 2. full sees the exact same Reuters headline: dedup skips user-multi, sends to user-full.
      //    user-multi MUST be recorded in full's recipientsKey (not deliveryRecipientsKey).
      h.calls.sends.length = 0;
      await relay.processEvent(alert(REUTERS, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-full']);
      const fullAnchorId = `full:${newsPublisherCoverageKey(REUTERS).split(':').pop()}`;
      assert.ok(h.zsets.get(`news:alert-anchor-recipients:v1:${fullAnchorId}`)?.has('user-multi'), 'dedup-skipped user must be recorded in recipientsKey');
      assert.equal(h.zsets.get(`news:alert-anchor-deliveries:v1:${fullAnchorId}`)?.has('user-multi') ?? false, false, 'dedup-skipped user must not increment deliveryRecipientsKey');

      // 3. Gulf News rewrite arrives on full: MUST skip BOTH user-full AND user-multi.
      h.calls.sends.length = 0;
      await relay.processEvent(alert(GULF_NEWS, 'full'));
      assert.deepEqual(h.sentTo(), [], 'user-multi must not receive the full rewrite after getting Reuters on commodity');
      assert.equal(h.record().skippedUsers, 2);
    } finally { h.restore(); }
  });

  it('records single-edition dedup-skipped users in recipientsKey (without deliveryRecipientsKey) even with no cross-edition anchor', async () => {
    const REUTERS = 'Bulk carrier struck by projectile in Strait of Hormuz, UKMTO says - Reuters';
    const GULF_NEWS = 'UKMTO reports projectile strike on bulk carrier in Strait of Hormuz, fire breaks out';
    const h = installHarness({
      dedup: true,
      users: ['user-deduped', 'user-fresh'],
      verdict: '{"same": 1}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      // Simulate user-deduped already holding a live 30-min dedup claim (e.g.
      // from an earlier send before an anchor existed or a retry pass).
      const { createHash } = await import('node:crypto');
      const { buildDedupMaterial } = require('../scripts/shared/notification-dedup.cjs');
      const hash = createHash('sha256').update(buildDedupMaterial('rss_alert', REUTERS, undefined)).digest('hex');
      h.dedupKeys.set(`wm:notif:dedup:user-deduped:${hash}`, `delivered:${Date.now() - 60_000}`);

      await relay.processEvent(alert(REUTERS, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-fresh']);
      const fullAnchorId = `full:${newsPublisherCoverageKey(REUTERS).split(':').pop()}`;
      assert.ok(h.zsets.get(`news:alert-anchor-recipients:v1:${fullAnchorId}`)?.has('user-deduped'), 'dedup-skipped user recorded in recipientsKey');
      assert.equal(h.zsets.get(`news:alert-anchor-deliveries:v1:${fullAnchorId}`)?.has('user-deduped') ?? false, false, 'dedup-skipped user omitted from deliveryRecipientsKey');

      h.calls.sends.length = 0;
      await relay.processEvent(alert(GULF_NEWS, 'full'));
      assert.deepEqual(h.sentTo(), [], 'rewrite must skip both user-fresh and user-deduped');
      assert.equal(h.record().skippedUsers, 2);
    } finally { h.restore(); }
  });

  it('never lets another edition anchor steal or crowd out the primary edition shortlist', async () => {
    const WANA = 'Two Tankers Explode in Western Strait of Hormuz and North of Ghannam Island - WANA News Agency';
    const MEHR = 'Two more tankers explode in Strait of Hormuz';
    const REWRITE = 'IRGC reports two oil tankers hit explosions in Strait of Hormuz';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    const h = installHarness({
      rules: [rule('user-multi', 'commodity'), rule('user-multi', 'full'), rule('user-full-1', 'full'), rule('user-full-2', 'full')],
      verdict: '{"same": 0}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      // commodity delivers WANA to user-multi; full delivers MEHR to user-full-1 & user-full-2 (and user-multi).
      await relay.processEvent(alert(WANA, 'commodity'));
      await relay.processEvent(alert(MEHR, 'full'));
      h.calls.sends.length = 0;
      h.calls.judge.length = 0;
      // Now full sees REWRITE: Stage 1 must judge ONLY against full's anchor (MEHR),
      // never showing commodity's WANA in Stage 1, and skip all 3 full users in one pass.
      h.state.verdict = '{"same": 1}';
      await relay.processEvent(alert(REWRITE, 'full'));
      assert.deepEqual(h.sentTo(), []);
      assert.equal(h.calls.judge.length, 2, 'Stage 2 must not run when Stage 1 skipped everyone');
      assert.doesNotMatch(h.calls.judge[0], /WANA/, 'commodity anchor must not appear in full Stage 1 shortlist');
      assert.match(h.calls.judge[0], /Two more tankers explode/);
      assert.equal(h.record().skippedUsers, 3);
    } finally { h.restore(); }
  });

  it('records dedup-skipped users even when every matched user on an edition was skipped by dedup', async () => {
    const REUTERS = 'Two vessels struck by projectiles in Strait of Hormuz, UKMTO says - Reuters';
    const JPOST = 'Two vessels hit by unknown projectiles in Strait of Hormuz, causing fires - The Jerusalem Post';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    // Single-edition subscriber with no other-edition rule so Stage 2 cannot mask
    // whether finishAlertRewrite / recordAlertAnchor recorded dedupedUsers when
    // reachedUsers is empty.
    const h = installHarness({
      dedup: true,
      rules: [rule('user-solo', 'commodity')],
      verdict: '{"same": 1}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      const { createHash } = await import('node:crypto');
      const { buildDedupMaterial } = require('../scripts/shared/notification-dedup.cjs');
      const dedupHash = createHash('sha256').update(buildDedupMaterial('rss_alert', REUTERS, undefined)).digest('hex');
      h.dedupKeys.set(`wm:notif:dedup:user-solo:${dedupHash}`, `delivered:${Date.now() - 60_000}`);

      await relay.processEvent(alert(REUTERS, 'commodity'));
      await relay.drainShadowLog(1_000);
      assert.deepEqual(h.sentTo(), []);
      const commodityReutersId = `commodity:${newsPublisherCoverageKey(REUTERS).split(':').pop()}`;
      assert.equal(h.record().anchored, true, 'all-deduped edition must still seed its anchor');
      assert.ok(h.zsets.get(`news:alert-anchor-recipients:v1:${commodityReutersId}`)?.has('user-solo'), 'dedup-skipped user recorded in recipientsKey');
      assert.equal(h.zsets.get(`news:alert-anchor-deliveries:v1:${commodityReutersId}`)?.has('user-solo') ?? false, false, 'dedup-skipped user omitted from deliveryRecipientsKey');
      const step1Rows = [...(h.zsets.get('shadow:score-log:v5') ?? new Map()).keys()].map(m => JSON.parse(m));
      assert.equal(step1Rows.at(-1)?.outcome?.dedup, 1);
      assert.equal(step1Rows.at(-1)?.outcome?.repeat, undefined);

      // JPost rewrite arrives on commodity: Stage 1 alone must skip user-solo (2 judge votes, no Stage 2).
      h.calls.judge.length = 0;
      await relay.processEvent(alert(JPOST, 'commodity'));
      assert.deepEqual(h.sentTo(), []);
      assert.equal(h.calls.judge.length, 2, 'Stage 1 on commodity must match without Stage 2 fallback');
      assert.equal(h.record().skippedUsers, 1);
    } finally { h.restore(); }
  });

  it('suppresses a cross-edition reworded repeat for multi-edition subscribers without merging cross-edition coverage', async () => {
    const WANA = 'Two Tankers Explode in Western Strait of Hormuz and North of Ghannam Island - WANA News Agency';
    const MEHR = 'Two more tankers explode in Strait of Hormuz';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    const h = installHarness({
      rules: [rule('user-multi', 'commodity'), rule('user-multi', 'full'), rule('user-full', 'full')],
      verdict: '{"same": 1}',
      coverage: { [WANA]: ['wana'], [MEHR]: ['mehr'] },
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      await relay.processEvent(alert(WANA, 'commodity'));
      assert.deepEqual(h.sentTo(), ['chat-user-multi']);

      h.calls.sends.length = 0;
      await relay.processEvent(alert(MEHR, 'full'));
      await relay.drainShadowLog(1_000);
      assert.deepEqual(h.sentTo(), ['chat-user-full'], 'user-multi already got WANA on commodity; user-full still gets MEHR on full');
      assert.equal(h.record().skippedUsers, 1);
      assert.equal(h.record().coverageMerged, false, 'cross-edition match must not merge publisher coverage across editions');
      const fullMehrId = `full:${newsPublisherCoverageKey(MEHR).split(':').pop()}`;
      assert.ok(h.zsets.get(`news:alert-anchor-recipients:v1:${fullMehrId}`)?.has('user-multi'), 'cross-edition skipped user recorded in full anchor recipients');
      assert.equal(h.zsets.get(`news:alert-anchor-deliveries:v1:${fullMehrId}`)?.has('user-multi') ?? false, false, 'cross-edition skipped user not counted as a direct full delivery');
      const rows = [...(h.zsets.get('shadow:score-log:v5') ?? new Map()).keys()].map(m => JSON.parse(m));
      const outcome = rows.at(-1)?.outcome;
      assert.equal(outcome?.repeat, 1);
      assert.equal(outcome?.repeatOf?.id, `commodity:${newsPublisherCoverageKey(WANA).split(':').pop()}`);
    } finally { h.restore(); }
  });

  it('suppresses an exact cross-edition repeat even after the 30-minute dedup TTL has expired', async () => {
    const REUTERS = 'Bulk carrier struck by projectile in Strait of Hormuz, UKMTO says - Reuters';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    const h = installHarness({
      dedup: true,
      rules: [rule('user-multi', 'full'), rule('user-multi', 'finance'), rule('user-fin', 'finance')],
      verdict: '{"same": 0}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      await relay.processEvent(alert(REUTERS, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-multi']);
      // Simulate 30-minute per-user dedup TTL expiring before finance publishes the same Reuters story 69 min later.
      h.dedupKeys.clear();
      h.calls.sends.length = 0;
      h.calls.judge.length = 0;
      await relay.processEvent(alert(REUTERS, 'finance'));
      assert.deepEqual(h.sentTo(), ['chat-user-fin'], 'user-multi must be skipped by cross-edition exact anchor match');
      assert.equal(h.calls.judge.length, 0, 'exact cross-edition match needs no LLM judge call');
      assert.equal(h.record().skippedUsers, 1);
    } finally { h.restore(); }
  });

  it('paces a 3rd weakly corroborated alert in the same 8-hour theater cluster (beyond the old 4h window)', async () => {
    const { STORY_COOLDOWN_WINDOW_MS, findRewriteAnchor, usersOverClusterCooldown } = await import('../scripts/lib/news-alert-coverage.mjs');
    assert.equal(STORY_COOLDOWN_WINDOW_MS, 8 * 3_600_000);
    const now = Date.now();
    const sixHoursAgo = now - 6 * 3_600_000;
    const twoHoursAgo = now - 2 * 3_600_000;
    const A1 = 'Two more tankers explode in Strait of Hormuz';
    const A2 = 'Bulk carrier struck by projectile in Strait of Hormuz, UKMTO says - Reuters';
    const A3 = 'Two vessels struck by projectiles in Strait of Hormuz, UKMTO says - Reuters';
    const rawAnchors = [
      JSON.stringify({ id: 'full:a2', title: A2 }), String(twoHoursAgo),
      JSON.stringify({ id: 'full:a1', title: A1 }), String(sixHoursAgo),
    ];
    const decision = await findRewriteAnchor(alert(A3, 'full'), {
      now,
      pipeline: async () => [{ result: rawAnchors }, { result: [] }],
      embed: async titles => titles.map(() => { const v = new Array(512).fill(0); v[0] = 1; return v; }),
      judge: async () => '{"same": 0}',
    });
    assert.equal(decision.cooldown, true);
    assert.deepEqual(decision.anchorIds, ['full:a2', 'full:a1']);
    const over = await usersOverClusterCooldown(decision.anchorIds, ['user-1', 'user-2'], {
      now,
      pipeline: async () => [
        { result: [String(twoHoursAgo), String(twoHoursAgo)] },
        { result: [String(sixHoursAgo), null] },
      ],
    });
    assert.deepEqual([...over], ['user-1']);
  });

  it('does not spawn a duplicate anchor on a 100%-suppressed same-edition split vote', async () => {
    const A1 = 'Two more tankers explode in Strait of Hormuz';
    const A2 = 'Iran strikes two tankers in Strait of Hormuz';
    const A3 = 'Explosions reported on two oil tankers in Strait of Hormuz';
    const h = installHarness({
      users: ['user-1'],
      verdict: '{"same": 0}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      await relay.processEvent(alert(A1, 'full'));
      await relay.processEvent(alert(A2, 'full'));
      assert.deepEqual(h.calls.anchorWrites, [A1, A2]);

      h.calls.sends.length = 0;
      let n = 0;
      h.state.verdict = () => (++n === 1 ? '{"same": 1}' : '{"same": 2}');
      await relay.processEvent(alert(A3, 'full'));
      assert.deepEqual(h.sentTo(), []);
      assert.equal(h.record().skippedUsers, 1);
      assert.equal(h.record().anchored, false, 'fully suppressed split vote must not spawn an anchor');
      assert.deepEqual(h.calls.anchorWrites, [A1, A2]);
    } finally { h.restore(); }
  });

  it('folds cross-edition repeat skips into a matched primary anchor without adding delivery receipts', async () => {
    const WANA = 'Two Tankers Explode in Western Strait of Hormuz and North of Ghannam Island - WANA News Agency';
    const MEHR = 'Two more tankers explode in Strait of Hormuz';
    const REWRITE = 'IRGC reports two oil tankers hit explosions in Strait of Hormuz';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    const h = installHarness({
      rules: [rule('user-multi', 'commodity'), rule('user-full', 'full')],
      verdict: '{"same": 0}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      await relay.processEvent(alert(WANA, 'commodity'));
      await relay.processEvent(alert(MEHR, 'full'));
      // Now user-multi also subscribes to full; REWRITE arrives on full and matches
      // full:MEHR for user-full (Stage 1) and commodity:WANA for user-multi (Stage 2).
      h.state.rules = [rule('user-multi', 'commodity'), rule('user-multi', 'full'), rule('user-full', 'full')];
      h.state.verdict = '{"same": 1}';
      h.calls.sends.length = 0;
      await relay.processEvent(alert(REWRITE, 'full'));
      assert.deepEqual(h.sentTo(), []);
      const fullMehrId = `full:${newsPublisherCoverageKey(MEHR).split(':').pop()}`;
      assert.ok(h.zsets.get(`news:alert-anchor-recipients:v1:${fullMehrId}`)?.has('user-multi'), 'cross-edition skip must fold into matched primary anchor recipientsKey');
      assert.equal(h.zsets.get(`news:alert-anchor-deliveries:v1:${fullMehrId}`)?.has('user-multi') ?? false, false, 'cross-edition skip must not increment matched anchor deliveryRecipientsKey');
    } finally { h.restore(); }
  });

  it('refreshes canonical anchor retrieval window on folded direct delivery and tracks latestAt for pacing', async () => {
    const { REWRITE_WINDOW_MS, findRewriteAnchor, recordAlertAnchor } = await import('../scripts/lib/news-alert-coverage.mjs');
    const A1 = 'Two more tankers explode in Strait of Hormuz';
    const A2 = 'Two vessels struck by projectiles in Strait of Hormuz, UKMTO says - Reuters';
    const A3 = 'Iranian strikes hit commercial ships in Strait of Hormuz';
    const t0 = 1_700_000_000_000;
    const t46h = t0 + 46 * 3_600_000;
    const t49h = t0 + 49 * 3_600_000;
    const zsets = new Map();
    const pipeline = async (cmds) => cmds.map(([verb, key, ...args]) => {
      if (verb === 'ZREMRANGEBYSCORE') {
        const max = Number(args[1]);
        const z = zsets.get(key);
        if (z) for (const [m, sc] of z) if (sc <= max) z.delete(m);
        return { result: 0 };
      }
      if (verb === 'ZADD') {
        const z = zsets.get(key) ?? new Map();
        zsets.set(key, z);
        let idx = 0;
        let nx = false; let xx = false; let gt = false;
        while (idx < args.length && (args[idx] === 'NX' || args[idx] === 'XX' || args[idx] === 'GT')) {
          if (args[idx] === 'NX') nx = true;
          else if (args[idx] === 'XX') xx = true;
          else if (args[idx] === 'GT') gt = true;
          idx++;
        }
        const pairs = args.slice(idx);
        for (let i = 0; i + 1 < pairs.length; i += 2) {
          const [sc, m] = [Number(pairs[i]), pairs[i + 1]];
          if (!z.has(m)) { if (!xx) z.set(m, sc); }
          else if (!nx && (!gt || sc > z.get(m))) z.set(m, sc);
        }
        return { result: 1 };
      }
      if (verb === 'ZREVRANGEBYSCORE') {
        const max = Number(args[0]);
        const min = Number(String(args[1]).replace('(', ''));
        const hits = [...(zsets.get(key) ?? [])].filter(([, s]) => s <= max && s > min).sort((a, b) => b[1] - a[1]);
        return { result: hits.flatMap(([m, s]) => [m, String(s)]) };
      }
      return { result: 1 };
    });

    await recordAlertAnchor(alert(A1, 'full'), ['user-1'], { now: t0, pipeline });
    const canonicalId = `full:${newsPublisherCoverageKey(A1).split(':').pop()}`;
    await recordAlertAnchor(alert(A2, 'full'), ['user-2'], {
      now: t46h, pipeline, foldPlan: { targets: [{ id: canonicalId, title: A1 }], ownAnchor: false },
    });
    // At t49h (> 48h after t0, 3h after t46h), canonical anchor is still retrievable
    // for user-2 while user-1's t0 receipt has expired past REWRITE_WINDOW_MS.
    const dec = await findRewriteAnchor(alert(A3, 'full'), {
      now: t49h,
      pipeline,
      embed: async titles => titles.map(() => { const v = new Array(512).fill(0); v[0] = 1; return v; }),
      judge: async () => '{"same": 1}',
    });
    assert.equal(dec.anchor?.id, canonicalId, 'refreshed canonical anchor stays retrievable past original 48h window');
    const recipients = zsets.get(`news:alert-anchor-recipients:v1:${canonicalId}`);
    assert.equal(recipients.get('user-1'), t0);
    assert.equal(recipients.get('user-2'), t46h);
    assert.ok(t49h - recipients.get('user-1') > REWRITE_WINDOW_MS, 'original recipient expires on time');
    assert.ok(t49h - recipients.get('user-2') < REWRITE_WINDOW_MS, 'late folded recipient keeps full 48h suppression');

    // Also verify alias latestAt keeps an older canonical anchor eligible for cluster cooldown.
    const t12h = t0 + 12 * 3_600_000;
    const t10h = t0 + 10 * 3_600_000;
    const t11h = t0 + 11 * 3_600_000;
    const coolDec = await findRewriteAnchor(alert(A3, 'full'), {
      now: t12h,
      pipeline: async () => [
        { result: [JSON.stringify({ id: 'full:a1', title: A1 }), String(t0), JSON.stringify({ id: 'full:a2', title: A2 }), String(t11h)] },
        { result: [JSON.stringify({ id: 'full:alias1', targetId: 'full:a1', title: 'Folded wording' }), String(t10h)] },
      ],
      embed: async titles => titles.map(() => { const v = new Array(512).fill(0); v[0] = 1; return v; }),
      judge: async () => '{"same": 0}',
    });
    assert.equal(coolDec.cooldown, true, 'alias latestAt keeps folded canonical anchor inside 8h cluster cooldown');
    assert.deepEqual(coolDec.anchorIds, ['full:a2', 'full:a1']);
  });

  it('checks wildcard-variant subscribers across supported editions without explicit rules and ignores daily digest rules', async () => {
    const WANA = 'Two Tankers Explode in Western Strait of Hormuz and North of Ghannam Island - WANA News Agency';
    const MEHR = 'Two more tankers explode in Strait of Hormuz';
    const rule = (userId, variant, digestMode = 'realtime') => ({
      userId, digestMode, eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant,
    });
    // Only wildcard realtime rule + a daily digest rule exist — no explicit commodity realtime rule.
    const h = installHarness({
      rules: [rule('user-wild', null, 'realtime'), rule('user-digest', 'commodity', 'daily')],
      verdict: '{"same": 1}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      await relay.processEvent(alert(WANA, 'commodity'));
      assert.deepEqual(h.sentTo(), ['chat-user-wild']);

      h.calls.sends.length = 0;
      await relay.processEvent(alert(MEHR, 'full'));
      assert.deepEqual(h.sentTo(), [], 'wildcard subscriber must be cross-edition checked even when no explicit commodity rule exists');
      assert.equal(h.record().skippedUsers, 1);
    } finally { h.restore(); }
  });

  it('skips Stage 2b semantic calls when Stage 1 judge fails while keeping Stage 2a exact checks', async () => {
    const WANA = 'Two Tankers Explode in Western Strait of Hormuz and North of Ghannam Island - WANA News Agency';
    const MEHR = 'Two more tankers explode in Strait of Hormuz';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    const h = installHarness({
      rules: [rule('user-multi', 'commodity'), rule('user-multi', 'full'), rule('user-full', 'full')],
      verdict: '{"same": 0}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      await relay.processEvent(alert(WANA, 'commodity'));
      await relay.processEvent(alert('Earlier full story about oil prices', 'full'));

      // Break the judge upstream: Stage 1 fails with judgeStatus=500 -> Stage 2b must NOT fan out.
      h.state.judgeStatus = 500;
      h.state.anthropicStatus = 500;
      h.calls.judge.length = 0;
      h.calls.sends.length = 0;
      await relay.processEvent(alert(MEHR, 'full'));
      assert.equal(h.calls.judge.length, 2, 'Stage 2b must not launch extra LLM calls after Stage 1 errors');
      assert.deepEqual(h.sentTo(), ['chat-user-multi', 'chat-user-full']);

      // Exact cross-edition title (Stage 2a) still suppresses user-multi even while judge is down.
      h.calls.judge.length = 0;
      h.calls.sends.length = 0;
      await relay.processEvent(alert(WANA, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-full'], 'Stage 2a exact anchor lookup still suppresses user-multi when judge is down');
    } finally { h.restore(); }
  });

  it('paces cross-edition cluster repeats, records outcome.pacedOf, and omits paced users from current edition recipientsKey', async () => {
    const A1 = 'Two more tankers explode in Strait of Hormuz';
    const A2 = 'Bulk carrier struck by projectile in Strait of Hormuz, UKMTO says - Reuters';
    const A3 = 'Two vessels struck by projectiles in Strait of Hormuz, UKMTO says - Reuters';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    const h = installHarness({
      rules: [rule('user-multi', 'full'), rule('user-multi', 'commodity'), rule('user-comm', 'commodity')],
      verdict: '{"same": 0}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      await relay.processEvent(alert(A1, 'full'));
      await relay.processEvent(alert(A2, 'full'));
      h.calls.sends.length = 0;
      await relay.processEvent(alert(A3, 'commodity'));
      await relay.drainShadowLog(1_000);
      assert.deepEqual(h.sentTo(), ['chat-user-comm'], 'user-multi paced via full cluster while user-comm receives on commodity');
      const commA3Id = `commodity:${newsPublisherCoverageKey(A3).split(':').pop()}`;
      assert.equal(h.zsets.get(`news:alert-anchor-recipients:v1:${commA3Id}`)?.has('user-multi') ?? false, false, 'cross-edition paced user must not enter commodity recipientsKey');
      const rows = [...(h.zsets.get('shadow:score-log:v5') ?? new Map()).keys()].map(m => JSON.parse(m));
      const outcome = rows.at(-1)?.outcome;
      assert.equal(outcome?.paced, 1);
      assert.ok(outcome?.pacedOf?.id?.startsWith('full:'), 'outcome.pacedOf must point to the full cluster anchor');
      assert.equal(outcome?.repeatOf, undefined);
    } finally { h.restore(); }
  });

  it('stamps delivered:<ts> proof on real sends so a subsequent dedup hit recovers the anchor receipt even without Stage 2', async () => {
    const REUTERS = 'Bulk carrier struck by projectile in Strait of Hormuz, UKMTO says - Reuters';
    const GULF_NEWS = 'UKMTO reports projectile strike on bulk carrier in Strait of Hormuz, fire breaks out';
    const rule = (userId, variant) => ({
      userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant,
    });
    const h = installHarness({
      dedup: true,
      rules: [rule('user-rt', 'commodity')],
      verdict: '{"same": 1}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      const { createHash } = await import('node:crypto');
      const { buildDedupMaterial } = require('../scripts/shared/notification-dedup.cjs');
      const dedupHash = createHash('sha256').update(buildDedupMaterial('rss_alert', REUTERS, undefined)).digest('hex');
      const dedupKey = `wm:notif:dedup:user-rt:${dedupHash}`;

      // Step 1: real send on commodity must stamp delivered:<ts> onto the newly claimed dedup key.
      await relay.processEvent(alert(REUTERS, 'commodity'));
      assert.deepEqual(h.sentTo(), ['chat-user-rt']);
      assert.match(String(h.dedupKeys.get(dedupKey) ?? ''), /^delivered:\d+$/, 'successful send must stamp delivered:<ts> proof on dedup key');

      // Step 2: switch subscriber to full only (so Stage 2 cannot mask the dedup-proof path);
      // exact title arrives on full -> hits dedup, verifies delivered:<ts> proof, writes recipientsKey only.
      h.state.rules = [rule('user-rt', 'full')];
      h.calls.sends.length = 0;
      await relay.processEvent(alert(REUTERS, 'full'));
      await relay.drainShadowLog(1_000);
      assert.deepEqual(h.sentTo(), []);
      const rows = [...(h.zsets.get('shadow:score-log:v5') ?? new Map()).keys()].map(m => JSON.parse(m));
      assert.equal(rows.at(-1)?.outcome?.dedup, 1);
      const fullAnchorId = `full:${newsPublisherCoverageKey(REUTERS).split(':').pop()}`;
      assert.ok(h.zsets.get(`news:alert-anchor-recipients:v1:${fullAnchorId}`)?.has('user-rt'), 'confirmed dedup hit must record user in recipientsKey');
      assert.equal(h.zsets.get(`news:alert-anchor-deliveries:v1:${fullAnchorId}`)?.has('user-rt') ?? false, false, 'confirmed dedup hit must not increment deliveryRecipientsKey');

      // Step 3: Gulf News rewrite on full skips user-rt via Stage 1.
      await relay.processEvent(alert(GULF_NEWS, 'full'));
      assert.deepEqual(h.sentTo(), []);
      assert.equal(h.record().skippedUsers, 1);
    } finally { h.restore(); }
  });

  it('checks primary-paced users for cross-edition repeats so repeat takes precedence over pacing', async () => {
    const F1 = 'Two more tankers explode in Strait of Hormuz';
    const F2 = 'Tanker hit by drone in Strait of Hormuz';
    const C1 = 'Bulk carrier struck by projectile in Strait of Hormuz, UKMTO says - Reuters';
    const REWRITE = 'UKMTO reports projectile strike on bulk carrier in Strait of Hormuz';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    const h = installHarness({
      rules: [rule('user-multi', 'commodity'), rule('user-multi', 'full')],
      verdict: '{"same": 0}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      // Seed 1 commodity anchor first, then 2 full cluster anchors for user-multi.
      await relay.processEvent(alert(C1, 'commodity'));
      await relay.processEvent(alert(F1, 'full'));
      await relay.processEvent(alert(F2, 'full'));

      // Now REWRITE arrives on full: Stage 1 returns cooldown (2 recent full anchors),
      // while Stage 2 finds a true repeat on commodity:C1. user-multi must be logged
      // as repeat (not paced) and recorded in full's recipientsKey.
      h.state.verdict = (body) => {
        const prompt = body.messages[1].content;
        return prompt.includes(C1) ? '{"same": 1}' : '{"same": 0}';
      };
      h.calls.sends.length = 0;
      await relay.processEvent(alert(REWRITE, 'full'));
      await relay.drainShadowLog(1_000);
      assert.deepEqual(h.sentTo(), []);
      const rows = [...(h.zsets.get('shadow:score-log:v5') ?? new Map()).keys()].map(m => JSON.parse(m));
      const outcome = rows.at(-1)?.outcome;
      assert.equal(outcome?.repeat, 1, 'cross-edition repeat must take precedence over primary cluster pacing');
      assert.equal(outcome?.paced, undefined);
      const fullRewriteId = `full:${newsPublisherCoverageKey(REWRITE).split(':').pop()}`;
      assert.ok(h.zsets.get(`news:alert-anchor-recipients:v1:${fullRewriteId}`)?.has('user-multi'), 'cross-edition repeat must record user in full recipientsKey');
    } finally { h.restore(); }
  });

  it('attributes outcome.repeatOf to cross-edition anchor when primary anchor had zero hits, and prefers cross-edition repeat over earlier edition cooldown', async () => {
    const P_OTHER = 'Two more tankers explode in Strait of Hormuz';
    const C1 = 'Tanker hit by drone in Strait of Hormuz';
    const C2 = 'Second tanker hit by drone in Strait of Hormuz';
    const F1 = 'Bulk carrier struck by projectile in Strait of Hormuz, UKMTO says - Reuters';
    const NEW_REWRITE = 'UKMTO reports projectile strike on bulk carrier in Strait of Hormuz';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    const h = installHarness({
      rules: [rule('user-other', 'full'), rule('user-multi', 'commodity'), rule('user-multi', 'finance')],
      verdict: '{"same": 0}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      // Seed full anchor for user-other only, 1 finance anchor for user-multi
      // (delivered first so commodity's 2-anchor cluster does not pace it during
      // setup), and 2 commodity cluster anchors for user-multi.
      await relay.processEvent(alert(P_OTHER, 'full'));
      await relay.processEvent(alert(F1, 'finance'));
      await relay.processEvent(alert(C1, 'commodity'));
      await relay.processEvent(alert(C2, 'commodity'));

      // Now only user-multi matches full. Stage 1 matches full:P_OTHER (0 hits for user-multi),
      // commodity (alphabetically earlier) returns cooldown=true, finance returns repeat=true.
      h.state.rules = [rule('user-multi', 'full'), rule('user-multi', 'commodity'), rule('user-multi', 'finance')];
      h.state.verdict = (body) => {
        const prompt = body.messages[1].content;
        return prompt.includes(C1) || prompt.includes(C2) ? '{"same": 0}' : '{"same": 1}';
      };
      h.calls.sends.length = 0;
      await relay.processEvent(alert(NEW_REWRITE, 'full'));
      await relay.drainShadowLog(1_000);
      assert.deepEqual(h.sentTo(), []);
      const rows = [...(h.zsets.get('shadow:score-log:v5') ?? new Map()).keys()].map(m => JSON.parse(m));
      const outcome = rows.at(-1)?.outcome;
      assert.equal(outcome?.repeat, 1, 'finance repeat must win over alphabetically earlier commodity cooldown');
      assert.equal(outcome?.paced, undefined);
      assert.equal(outcome?.repeatOf?.id, `finance:${newsPublisherCoverageKey(F1).split(':').pop()}`, 'outcome.repeatOf must attribute to finance anchor, not zero-hit primary full anchor');
    } finally { h.restore(); }
  });

  it('does not turn an unconfirmed dedup claim from a failed send into a 48-hour anchor receipt', async () => {
    const REUTERS = 'Bulk carrier struck by projectile in Strait of Hormuz, UKMTO says - Reuters';
    const GULF_NEWS = 'UKMTO reports projectile strike on bulk carrier in Strait of Hormuz, fire breaks out';
    const h = installHarness({
      dedup: true,
      users: ['user-fail', 'user-ok'],
      verdict: '{"same": 1}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      // Attempt 1: Telegram returns 500 -> send fails for user-fail (claim stays
      // unstamped without delivered:<ts>); simulate user-ok absent on attempt 1.
      h.state.users = ['user-fail'];
      h.state.telegramStatus = 500;
      await relay.processEvent(alert(REUTERS, 'full'));
      const fullAnchorId = `full:${newsPublisherCoverageKey(REUTERS).split(':').pop()}`;
      assert.equal(h.zsets.get(`news:alert-anchor-recipients:v1:${fullAnchorId}`)?.has('user-fail') ?? false, false);

      // Attempt 2 within 30m: Telegram recovers; REUTERS arrives again with user-fail + user-ok.
      // user-fail hits the unconfirmed dedup claim -> MUST NOT be written to recipientsKey!
      h.state.users = ['user-fail', 'user-ok'];
      h.state.telegramStatus = 200;
      h.calls.sends.length = 0;
      await relay.processEvent(alert(REUTERS, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-ok']);
      assert.equal(h.zsets.get(`news:alert-anchor-recipients:v1:${fullAnchorId}`)?.has('user-fail') ?? false, false, 'failed send dedup hit must not write a 48h receipt');

      // Attempt 3: Gulf News rewrite arrives -> user-fail STILL receives it (only user-ok is skipped).
      h.calls.sends.length = 0;
      await relay.processEvent(alert(GULF_NEWS, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-fail'], 'user whose initial send failed must not be blocked from later rewrites');
    } finally { h.restore(); }
  });

  it('preserves original receipt timestamp across cross-edition skips instead of extending suppression past 48 hours', async () => {
    const WANA = 'Two Tankers Explode in Western Strait of Hormuz and North of Ghannam Island - WANA News Agency';
    const MEHR = 'Two more tankers explode in Strait of Hormuz';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    const h = installHarness({
      rules: [rule('user-multi', 'full'), rule('user-multi', 'finance'), rule('user-fin', 'finance')],
      verdict: '{"same": 1}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      await relay.processEvent(alert(WANA, 'full'));
      const fullId = `full:${newsPublisherCoverageKey(WANA).split(':').pop()}`;
      const originalTs = Date.now() - 47 * 3_600_000;
      // Age user-multi's full receipt back to hour -47 (1 hour left in 48h window).
      h.zsets.get(`news:alert-anchor-recipients:v1:${fullId}`).set('user-multi', originalTs);

      h.calls.sends.length = 0;
      await relay.processEvent(alert(MEHR, 'finance'));
      assert.deepEqual(h.sentTo(), ['chat-user-fin'], 'user-multi skipped via full receipt at hour 47');
      const financeId = `finance:${newsPublisherCoverageKey(MEHR).split(':').pop()}`;
      const carriedTs = h.zsets.get(`news:alert-anchor-recipients:v1:${financeId}`)?.get('user-multi');
      assert.equal(carriedTs, originalTs, 'cross-edition skip must carry original receipt timestamp instead of resetting to now');
    } finally { h.restore(); }
  });

  it('keeps exact-title Stage 2a lookup working for folded headlines (both newly reached and primary-skipped users) after 30m dedup expires even when judge fails', async () => {
    const A = 'Two more tankers explode in Strait of Hormuz';
    const B = 'Two vessels struck by projectiles in Strait of Hormuz, UKMTO says - Reuters';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    const h = installHarness({
      dedup: true,
      rules: [rule('user-1', 'full'), rule('user-1', 'finance')],
      verdict: '{"same": 1}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      await relay.processEvent(alert(A, 'full'));
      // Headline B arrives on full: skips primary user-1 (via A) and delivers to new user-multi, folding into canonical A.
      h.state.rules = [rule('user-1', 'full'), rule('user-1', 'finance'), rule('user-multi', 'full'), rule('user-multi', 'finance'), rule('user-fin', 'finance')];
      h.calls.sends.length = 0;
      await relay.processEvent(alert(B, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-multi']);

      // 30m dedup expires and judge goes down -> exact title B arrives on finance.
      // Stage 2a must skip BOTH user-multi (newly reached by B) AND user-1 (primary-skipped on B via A) with zero LLM calls!
      h.dedupKeys.clear();
      h.state.judgeStatus = 500;
      h.state.anthropicStatus = 500;
      h.calls.sends.length = 0;
      h.calls.judge.length = 0;
      await relay.processEvent(alert(B, 'finance'));
      assert.deepEqual(h.sentTo(), ['chat-user-fin'], 'folded headline B must skip both newly reached and primary-skipped users via Stage 2a on finance');
      assert.equal(h.calls.judge.length, 0, 'Stage 2a exact match needs no LLM judge call');
    } finally { h.restore(); }
  });

  // 2027-01-02 live MOAB + Jalili regressions: a compound headline matching two
  // canonical anchors unanimously skipped ~86 subscribers and delivered to 1-65
  // others, then spawned a new partial-recipient anchor in news:alert-anchors
  // without recording primary-skipped users OR folding newly reached users back
  // into the constituent anchors. Later single-story rewrites matched the
  // poisoned compound anchor (re-paging 87 MOAB subscribers) or the stale
  // constituent anchor (re-paging 65 Jalili subscribers 17 minutes later).
  it('folds unanimous compound repeats into constituent anchors without spawning a partial-recipient compound anchor', async () => {
    const STRIKES = 'U.S. and Israel launch major strikes against Iran';
    const MOAB = 'U.S. drops "Mother of All Bombs" on Iran, official says';
    const COMPOUND = 'Trump warns strikes on Iran not finished as US confirms ‘mother of all bombs’ dropped on island in Strait of Hormuz';
    const LATER_MOAB = 'US confirms dropped giant ‘MOAB’ bomb on Iran’s Farsi island';
    const h = installHarness({
      users: ['user-both', 'user-strikes-only'],
      verdict: '{"same": 0}',
      vector: topicVector(/strikes against iran|strikes on iran/i, /mother of all bombs|moab/i),
      coverage: { [STRIKES]: ['reuters'], [MOAB]: ['axios'], [COMPOUND]: ['irish-independent'] },
    });
    try {
      await relay.processEvent(alert(STRIKES, 'full'));
      h.state.users = ['user-both'];
      await relay.processEvent(alert(MOAB, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-both', 'chat-user-strikes-only', 'chat-user-both']);

      // Compound headline arrives: user-both already has both anchors; user-strikes-only
      // and user-fresh do not. Unanimous compound verdict names [STRIKES, MOAB].
      h.calls.sends.length = 0;
      h.state.users = ['user-both', 'user-strikes-only', 'user-fresh'];
      h.state.verdict = namingVotes([STRIKES, MOAB]);
      await relay.processEvent(alert(COMPOUND, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-strikes-only', 'chat-user-fresh']);
      assert.equal(h.record().anchored, false, 'unanimous compound repeat must not spawn a new anchor');
      assert.equal(h.record().coverageMerged, false, 'compound repeat must not cross-merge story coverage');

      // Anchors sorted set must contain ONLY STRIKES and MOAB (never COMPOUND).
      const anchorTitles = [...(h.zsets.get('news:alert-anchors:v1:full') ?? new Map()).keys()].map(m => JSON.parse(m).title).sort();
      assert.deepEqual(anchorTitles, [MOAB, STRIKES].sort());

      const strikesId = `full:${newsPublisherCoverageKey(STRIKES).split(':').pop()}`;
      const moabId = `full:${newsPublisherCoverageKey(MOAB).split(':').pop()}`;
      const compoundId = `full:${newsPublisherCoverageKey(COMPOUND).split(':').pop()}`;
      assert.deepEqual([...h.zsets.get(`news:alert-anchor-recipients:v1:${moabId}`).keys()].sort(), ['user-both', 'user-fresh', 'user-strikes-only']);
      assert.deepEqual([...h.zsets.get(`news:alert-anchor-recipients:v1:${strikesId}`).keys()].sort(), ['user-both', 'user-fresh', 'user-strikes-only']);
      assert.deepEqual([...h.zsets.get(`news:alert-anchor-recipients:v1:${compoundId}`).keys()].sort(), ['user-both', 'user-fresh', 'user-strikes-only']);
      // One delivery receipt per user, on the first constituent anchor where they hold none, never on both.
      const freshDeliveries = [strikesId, moabId].filter(id => h.zsets.get(`news:alert-anchor-deliveries:v1:${id}`)?.has('user-fresh')).length;
      assert.equal(freshDeliveries, 1, 'one delivered compound alert must increment deliveryRecipientsKey once');

      // Later single-event MOAB rewrite arrives: judge sees only MOAB (not COMPOUND) and skips everyone.
      h.calls.sends.length = 0;
      h.calls.judge.length = 0;
      h.state.verdict = '{"same": 1}';
      await relay.processEvent(alert(LATER_MOAB, 'full'));
      assert.deepEqual(h.sentTo(), [], 'later MOAB rewrite must skip both original MOAB recipients and users alerted via compound');
      assert.doesNotMatch(h.calls.judge[0], /Trump warns strikes on Iran not finished/, 'compound headline must not appear in anchor shortlist');
      assert.equal(h.record().skippedUsers, 3);
    } finally { h.restore(); }
  });

  it('carries primary-skipped users into a spawned anchor on a non-unanimous compound split vote', async () => {
    const RIYADH = 'Iran war live: Yemen\u2019s Houthis target Riyadh for third consecutive night';
    const RIYADH2 = 'Houthi missiles strike Riyadh overnight, Saudi officials say';
    const JET = 'US fighter jet believed shot down by Iran near the Strait of Hormuz';
    const ROUNDUP = 'Middle East War: Riyadh targeted for third straight night; US fighter jet crashes near Iran';
    const LATER_JET = 'US fighter jet downed near Strait of Hormuz after Iranian strike';
    const h = installHarness({ users: ['user-all', 'user-a'], verdict: '{"same": 0}', vector: topicVector(/riyadh/i, /fighter jet/i) });
    try {
      await relay.processEvent(alert(RIYADH, 'full'));
      h.state.users = ['user-all', 'user-b'];
      await relay.processEvent(alert(RIYADH2, 'full'));
      h.state.users = ['user-all', 'user-a', 'user-b'];
      await relay.processEvent(alert(JET, 'full'));

      // Non-unanimous compound split: vote 1 names [RIYADH, JET], vote 2 names [RIYADH2, JET].
      // user-all has all 3 and is skipped; user-a receives ROUNDUP and spawns an anchor for ROUNDUP.
      h.calls.sends.length = 0;
      h.state.users = ['user-all', 'user-a'];
      h.state.verdict = namingVotes([RIYADH, JET], [RIYADH2, JET]);
      await relay.processEvent(alert(ROUNDUP, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-a']);
      assert.equal(h.record().anchored, true);
      const roundupId = `full:${newsPublisherCoverageKey(ROUNDUP).split(':').pop()}`;
      assert.deepEqual([...h.zsets.get(`news:alert-anchor-recipients:v1:${roundupId}`).keys()].sort(), ['user-a', 'user-all'], 'spawned split-compound anchor must include primary-skipped user-all');

      // Even if a later single-event rewrite matches the spawned ROUNDUP anchor directly,
      // user-all is STILL skipped (not re-paged).
      h.calls.sends.length = 0;
      h.state.verdict = namingVotes(ROUNDUP);
      await relay.processEvent(alert(LATER_JET, 'full'));
      assert.deepEqual(h.sentTo(), [], 'user-all must stay skipped when a later rewrite matches the spawned split-compound anchor');
      assert.equal(h.record().skippedUsers, 2);
    } finally { h.restore(); }
  });

  it('records exact-title Stage 2a receipts for a 100%-suppressed unanimous compound repeat without spawning an anchor', async () => {
    const STRIKES = 'U.S. and Israel launch major strikes against Iran';
    const MOAB = 'U.S. drops "Mother of All Bombs" on Iran, official says';
    const COMPOUND = 'Trump warns strikes on Iran not finished as US confirms ‘mother of all bombs’ dropped on island in Strait of Hormuz';
    const rule = (userId, variant) => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });
    const h = installHarness({
      dedup: true,
      rules: [rule('user-multi', 'full'), rule('user-multi', 'finance'), rule('user-fin', 'finance')],
      verdict: '{"same": 0}',
      vector: topicVector(/strikes against iran|strikes on iran/i, /mother of all bombs|moab/i),
    });
    try {
      await relay.processEvent(alert(STRIKES, 'full'));
      await relay.processEvent(alert(MOAB, 'full'));
      // Age MOAB receipt back 10h to verify original timestamp is preserved (not reset to now).
      const moabId = `full:${newsPublisherCoverageKey(MOAB).split(':').pop()}`;
      const origTs = Date.now() - 10 * 3_600_000;
      h.zsets.get(`news:alert-anchor-recipients:v1:${moabId}`).set('user-multi', origTs);

      // 100%-suppressed compound repeat on full.
      h.calls.sends.length = 0;
      h.state.verdict = namingVotes([STRIKES, MOAB]);
      await relay.processEvent(alert(COMPOUND, 'full'));
      assert.deepEqual(h.sentTo(), []);
      assert.equal(h.record().anchored, false);
      const compoundFullId = `full:${newsPublisherCoverageKey(COMPOUND).split(':').pop()}`;
      assert.equal(h.zsets.get(`news:alert-anchor-recipients:v1:${compoundFullId}`)?.get('user-multi'), origTs, 'exact-title receipt preserves earliest constituent timestamp');

      // 30m dedup expires and judge goes down -> exact COMPOUND arrives on finance.
      // Stage 2a exact-title check skips user-multi with zero LLM calls.
      h.dedupKeys.clear();
      h.state.judgeStatus = 500;
      h.state.anthropicStatus = 500;
      h.calls.sends.length = 0;
      h.calls.judge.length = 0;
      await relay.processEvent(alert(COMPOUND, 'finance'));
      assert.deepEqual(h.sentTo(), ['chat-user-fin']);
      assert.equal(h.calls.judge.length, 0);
    } finally { h.restore(); }
  });

  it('does not fold compound recipients into an earlier multi-event roundup anchor so unseen clauses still alert', async () => {
    const AB_ROUNDUP = 'Middle East War: Riyadh targeted for third straight night; US fighter jet crashes near Iran';
    const C_MOAB = 'U.S. drops "Mother of All Bombs" on Iran, official says';
    const AC_ROUNDUP = 'Middle East War: Riyadh targeted for third straight night; US drops "Mother of All Bombs" on Iran';
    const B_JET = 'US fighter jet believed shot down by Iran near the Strait of Hormuz';
    const h = installHarness({ users: ['user-ab-c'], verdict: '{"same": 0}', vector: topicVector(/riyadh/i, /fighter jet/i, /mother of all bombs/i) });
    try {
      await relay.processEvent(alert(AB_ROUNDUP, 'full'));
      await relay.processEvent(alert(C_MOAB, 'full'));

      // AC_ROUNDUP matches [AB_ROUNDUP, C_MOAB] unanimously: user-ab-c is skipped,
      // user-new receives AC_ROUNDUP (learns A and C, NEVER B!).
      h.calls.sends.length = 0;
      h.state.users = ['user-ab-c', 'user-new'];
      h.state.verdict = namingVotes([AB_ROUNDUP, C_MOAB]);
      await relay.processEvent(alert(AC_ROUNDUP, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-new']);
      assert.equal(h.record().anchored, true, 'must not fold into a multi-event roundup anchor');
      const abId = `full:${newsPublisherCoverageKey(AB_ROUNDUP).split(':').pop()}`;
      const acId = `full:${newsPublisherCoverageKey(AC_ROUNDUP).split(':').pop()}`;
      assert.equal(h.zsets.get(`news:alert-anchor-recipients:v1:${abId}`)?.has('user-new') ?? false, false, 'user-new must NOT receive an AB_ROUNDUP receipt for unseen story B');
      assert.ok(h.zsets.get(`news:alert-anchor-recipients:v1:${acId}`)?.has('user-ab-c'), 'spawned AC_ROUNDUP anchor still carries primary-skipped user-ab-c');

      // Later B-only headline matches AB_ROUNDUP: user-ab-c is skipped, user-new MUST receive B!
      h.calls.sends.length = 0;
      h.state.verdict = namingVotes(AB_ROUNDUP);
      await relay.processEvent(alert(B_JET, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-new'], 'user-new never saw B and must still be alerted');
    } finally { h.restore(); }
  });

  it('rejects short as/while and and-joined multi-event roundup anchors as compound fold targets', async () => {
    const C_QUAKE = 'Earthquake of magnitude 7.1 strikes central Turkey';
    const AC_ROUNDUP = 'Missiles strike Riyadh overnight; Earthquake strikes central Turkey overnight';
    const B_JET = 'US fighter jet believed shot down by Iran near the Strait of Hormuz';
    for (const MULTI_AB of [
      'Riyadh hit as US jet down',
      'Houthi drone strikes Riyadh airport and US fighter jet crashes near Iran',
      'Houthis strike Riyadh, US jet down',
      'Riyadh struck | US jet crashes',
      'Riyadh hit; US confirms losses as officials report jet down',
      'Riyadh hit, US confirms losses as officials report jet down',
    ]) {
      const h = installHarness({ users: ['user-ab-c'], verdict: '{"same": 0}', vector: topicVector(/riyadh/i, /jet/i, /turkey|earthquake/i) });
      try {
        await relay.processEvent(alert(MULTI_AB, 'full'));
        await relay.processEvent(alert(C_QUAKE, 'full'));

        h.calls.sends.length = 0;
        h.state.users = ['user-ab-c', 'user-new'];
        h.state.verdict = namingVotes([MULTI_AB, C_QUAKE]);
        await relay.processEvent(alert(AC_ROUNDUP, 'full'));
        assert.deepEqual(h.sentTo(), ['chat-user-new'], MULTI_AB);
        assert.equal(h.record().anchored, true, `multi-event anchor must not be folded into: ${MULTI_AB}`);
        const multiAbId = `full:${newsPublisherCoverageKey(MULTI_AB).split(':').pop()}`;
        assert.equal(h.zsets.get(`news:alert-anchor-recipients:v1:${multiAbId}`)?.has('user-new') ?? false, false, MULTI_AB);

        h.calls.sends.length = 0;
        h.state.verdict = namingVotes(MULTI_AB);
        await relay.processEvent(alert(B_JET, 'full'));
        assert.deepEqual(h.sentTo(), ['chat-user-new'], `user-new never saw the jet story and must still receive B_JET (${MULTI_AB})`);
      } finally { h.restore(); }
    }
  });

  it('preserves distinct cluster-pacing delivery count when a user with A receives an A+B compound roundup', async () => {
    const A = 'Two oil tankers hit by explosions in Strait of Hormuz';
    const B = 'Bulk carrier struck by projectile in Strait of Hormuz';
    const AB = 'Two oil tankers hit by explosions in Strait of Hormuz as bulk carrier struck by projectile';
    const C = 'Third vessel reports blast in Strait of Hormuz';
    const h = installHarness({
      users: ['user-a'],
      verdict: '{"same": 0}',
      vector: () => { const v = new Array(512).fill(0); v[0] = 1; return v; },
    });
    try {
      // user-a receives A (delivery #1); user-b receives B (delivery #1).
      await relay.processEvent(alert(A, 'full'));
      h.state.users = ['user-b'];
      await relay.processEvent(alert(B, 'full'));

      // AB matches [A, B] unanimously: user-a receives AB (delivery #2), user-fresh receives AB (delivery #1).
      h.calls.sends.length = 0;
      h.state.users = ['user-a', 'user-fresh'];
      h.state.verdict = namingVotes([A, B]);
      await relay.processEvent(alert(AB, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-a', 'chat-user-fresh']);

      const aId = `full:${newsPublisherCoverageKey(A).split(':').pop()}`;
      const bId = `full:${newsPublisherCoverageKey(B).split(':').pop()}`;
      // user-a must have fresh delivery receipts on BOTH A and B (2 distinct deliveries);
      // user-fresh must have a delivery receipt on only ONE of them (1 delivery).
      assert.equal(h.zsets.get(`news:alert-anchor-deliveries:v1:${aId}`)?.has('user-a'), true);
      assert.equal(h.zsets.get(`news:alert-anchor-deliveries:v1:${bId}`)?.has('user-a'), true);
      const freshSlots = [aId, bId].filter(id => h.zsets.get(`news:alert-anchor-deliveries:v1:${id}`)?.has('user-fresh')).length;
      assert.equal(freshSlots, 1);

      // Weakly corroborated 3rd alert C in the same cluster: user-a (2 deliveries) is paced,
      // while user-fresh (1 delivery) still receives it.
      h.calls.sends.length = 0;
      h.state.verdict = '{"same": 0}';
      await relay.processEvent(alert(C, 'full'));
      assert.deepEqual(h.sentTo(), ['chat-user-fresh'], 'user-a must be paced after 2 deliveries (A + AB) while user-fresh (1 delivery) still receives C');
    } finally { h.restore(); }
  });
});

// A compound headline both votes match to two earlier alerts is folded into
// them: whoever it reached counts as having had each of those stories.
describe('folding a repeat into the earlier alerts it matched', () => {
  const HOUR = 3_600_000;
  const STRIKES = 'U.S. and Israel launch major strikes against Iran';
  const MOAB = 'U.S. drops "Mother of All Bombs" on Iran, official says';
  const COMPOUND = 'Trump warns strikes on Iran not finished as US confirms \u2018mother of all bombs\u2019 dropped on island in Strait of Hormuz';
  const LATER_MOAB = 'US confirms dropped giant \u2018MOAB\u2019 bomb on Iran\u2019s Farsi island';
  const moabVector = topicVector(/strikes against iran|strikes on iran/i, /mother of all bombs|moab/i);
  const rule = (userId, variant = 'full') => ({ userId, digestMode: 'realtime', eventTypes: [], sensitivity: 'all', countries: [], tickers: [], channels: ['telegram'], variant });

  // user-old has STRIKES and MOAB on full.
  async function withBothStories(h) {
    h.state.verdict = '{"same": 0}';
    await relay.processEvent(alert(STRIKES));
    await relay.processEvent(alert(MOAB));
    h.calls.sends.length = 0;
  }

  for (const [who, others] of [['alongside others', ['user-old', 'user-fresh']], ['when they are its only subscriber', []]]) {
    it(`counts a subscriber who had the headline on another edition as having both stories, ${who}`, async () => {
      const h = installHarness({ rules: [rule('user-x', 'finance')], verdict: '{"same": 0}', vector: moabVector });
      try {
        await relay.processEvent(alert(COMPOUND, 'finance'));
        h.state.rules = [rule('user-old')];
        await withBothStories(h);

        h.state.rules = [rule('user-x'), rule('user-x', 'finance'), ...others.map(u => rule(u))];
        h.state.verdict = namingVotes([STRIKES, MOAB]);
        await relay.processEvent(alert(COMPOUND));
        assert.deepEqual(h.sentTo(), others.length ? ['chat-user-fresh'] : []);
        for (const story of [STRIKES, MOAB]) {
          assert.ok(recipientsOf(h, story).has('user-x'), story);
          assert.equal(deliveriesOf(h, story).has('user-x'), false, 'a skipped alert is not a delivery');
        }
        assert.deepEqual(anchorTitles(h), [MOAB, STRIKES].sort());

        h.calls.sends.length = 0;
        h.state.verdict = namingVotes(MOAB);
        await relay.processEvent(alert(LATER_MOAB));
        assert.deepEqual(h.sentTo(), []);
      } finally { h.restore(); }
    });
  }

  it('still records who a compound alert reached when their earlier deliveries cannot be read', async () => {
    const h = installHarness({ users: ['user-old'], vector: moabVector });
    try {
      await withBothStories(h);
      h.state.users = ['user-old', 'user-fresh'];
      h.state.verdict = namingVotes([STRIKES, MOAB]);
      h.state.refusePipeline = cmds => cmds.some(([verb, key]) => verb === 'ZMSCORE' && key.startsWith('news:alert-anchor-deliveries:'));
      await relay.processEvent(alert(COMPOUND));
      assert.deepEqual(h.sentTo(), ['chat-user-fresh']);
      for (const story of [STRIKES, MOAB]) assert.ok(recipientsOf(h, story).has('user-fresh'), story);
      assert.equal([STRIKES, MOAB].filter(story => deliveriesOf(h, story).has('user-fresh')).length, 1, 'one alert is one delivery');
    } finally { h.restore(); }
  });

  it('keeps both stories matchable for 48 hours after the compound alert, not after the first reports', async () => {
    const h = installHarness({ users: ['user-old'], vector: moabVector });
    // Moves every stored alert record back, as if that much time had passed.
    const age = (hours) => {
      for (const [key, z] of h.zsets) if (key.startsWith('news:alert-anchor')) for (const [m, at] of z) z.set(m, at - hours * HOUR);
    };
    try {
      await withBothStories(h);
      age(47);
      h.state.users = ['user-late'];
      h.state.verdict = namingVotes([STRIKES, MOAB]);
      await relay.processEvent(alert(COMPOUND));
      assert.deepEqual(h.sentTo(), ['chat-user-late']);
      for (const [member, at] of h.zsets.get('news:alert-anchors:v1:full')) {
        assert.ok(Date.now() - at < HOUR, `refreshed: ${JSON.parse(member).title}`);
      }

      age(2);
      h.calls.sends.length = 0;
      h.state.verdict = namingVotes(MOAB);
      await relay.processEvent(alert(LATER_MOAB));
      assert.deepEqual(h.sentTo(), [], 'user-late had this story two hours ago');
    } finally { h.restore(); }
  });

  // 2027-01-02: 65 subscribers got the Jalili killing twice in 17 minutes.
  it('does not alert the Jalili killing again to those who first had it in a compound headline', async () => {
    const JALILI = 'Top hardliner Jalili killed with family in strike on Tehran, Iranian media says - The Times of Israel';
    const JALILI_AND_STRIKES = 'U.S. and Israel keep up strikes on Iran; top negotiator Saeed Jalili killed in Tehran';
    const LATER_JALILI = 'Saeed Jalili, former Iranian nuclear negotiator, killed in strike - Reuters';
    const h = installHarness({ users: ['user-old'], verdict: '{"same": 0}', vector: topicVector(/strikes against iran|strikes on iran/i, /jalili/i) });
    try {
      await relay.processEvent(alert(STRIKES));
      await relay.processEvent(alert(JALILI));
      h.calls.sends.length = 0;
      h.state.users = ['user-old', 'user-new'];
      h.state.verdict = namingVotes([STRIKES, JALILI]);
      await relay.processEvent(alert(JALILI_AND_STRIKES));
      assert.deepEqual(h.sentTo(), ['chat-user-new']);

      h.calls.sends.length = 0;
      h.state.verdict = namingVotes(JALILI);
      await relay.processEvent(alert(LATER_JALILI));
      assert.deepEqual(h.sentTo(), []);
    } finally { h.restore(); }
  });

  // 2027-01-02 02:14Z: 75 subscribers first had the strikes in "UAE issues
  // missile alert as US, Israel launch fresh strikes on Iran".
  it('folds into the one-story alert and becomes an anchor itself when the other alert may tell two', async () => {
    const TWO = 'Riyadh hit, Assad flees';
    const BOTH = 'US, Israel keep up strikes on Iran as Houthi missiles hit Riyadh again';
    const LATER_STRIKES = 'American and Israeli jets in new wave of strikes on Iran';
    const ASSAD = 'Assad has left Damascus, officials say';
    const h = installHarness({ users: ['user-old'], verdict: '{"same": 0}', vector: topicVector(/strikes against iran|strikes on iran/i, /riyadh|assad/i) });
    try {
      await relay.processEvent(alert(STRIKES));
      await relay.processEvent(alert(TWO));
      h.calls.sends.length = 0;
      h.state.users = ['user-old', 'user-new'];
      h.state.verdict = namingVotes([STRIKES, TWO]);
      await relay.processEvent(alert(BOTH));
      assert.deepEqual(h.sentTo(), ['chat-user-new']);
      assert.equal(h.record().anchored, true);
      assert.deepEqual([...recipientsOf(h, BOTH).keys()].sort(), ['user-new', 'user-old'], 'the new anchor knows everyone who had the headline');
      assert.equal([STRIKES, TWO, BOTH].filter(t => deliveriesOf(h, t).has('user-new')).length, 1, 'one alert is one delivery');

      h.calls.sends.length = 0;
      h.state.verdict = namingVotes(STRIKES);
      await relay.processEvent(alert(LATER_STRIKES));
      assert.deepEqual(h.sentTo(), [], 'user-new has had the strikes');

      h.state.verdict = namingVotes(TWO);
      await relay.processEvent(alert(ASSAD));
      assert.deepEqual(h.sentTo(), ['chat-user-new'], 'user-new never saw that Assad fled');
    } finally { h.restore(); }
  });

  it('becomes an anchor instead of folding when one of the two votes called it new', async () => {
    const h = installHarness({ users: ['user-old'], vector: moabVector });
    try {
      await withBothStories(h);
      h.state.users = ['user-old', 'user-fresh'];
      h.state.verdict = namingVotes([STRIKES, MOAB], [], [STRIKES, MOAB]);
      await relay.processEvent(alert(COMPOUND));
      assert.deepEqual(h.sentTo(), ['chat-user-fresh']);
      assert.equal(h.record().tieBroken, true);
      assert.equal(h.record().anchored, true);
      assert.deepEqual(h.record().foldedAnchors, []);
      for (const story of [STRIKES, MOAB]) assert.equal(recipientsOf(h, story).has('user-fresh'), false, story);
    } finally { h.restore(); }
  });

  it('logs the alerts a repeat was folded into and whether its recipients were saved', async () => {
    const h = installHarness({ users: ['user-old'], vector: moabVector });
    try {
      await withBothStories(h);
      h.state.users = ['user-old', 'user-fresh'];
      h.state.verdict = namingVotes([STRIKES, MOAB]);
      await relay.processEvent(alert(COMPOUND));
      assert.deepEqual(h.record().foldedAnchors.sort(), [anchorId(STRIKES), anchorId(MOAB)].sort());
      assert.equal(h.record().receiptsRecorded, true);

      await relay.processEvent(alert(COMPOUND));
      assert.equal(h.record().reachedUsers, 0);
      assert.deepEqual(h.record().foldedAnchors, [], 'nobody new was added to them');

      h.state.users = ['user-late'];
      h.state.verdict = namingVotes(MOAB);
      h.state.refusePipeline = cmds => cmds.some(([verb, key]) => verb === 'ZADD' && key.startsWith('news:alert-anchor-recipients:'));
      await relay.processEvent(alert(LATER_MOAB));
      assert.deepEqual(h.record().foldedAnchors, [anchorId(MOAB)]);
      assert.equal(h.record().reachedUsers, 1);
      assert.equal(h.record().receiptsRecorded, false);
    } finally { h.restore(); }
  });

  // Counting someone as having had an alert hides every later wording of it
  // from them. When the alert told two stories and they saw only one, that
  // hides news, so a headline is folded only into alerts that plainly tell one.
  describe('which earlier alerts a compound repeat is folded into', () => {
    const QUAKE = { id: 'full:quake', title: 'Earthquake of magnitude 7.1 strikes central Turkey' };
    let foldPlanFor;
    before(async () => { ({ foldPlanFor } = await import('../scripts/lib/news-alert-coverage.mjs')); });
    const planFor = (title, id = 'full:a') => {
      const anchors = [{ id, title }, QUAKE];
      return foldPlanFor({ anchor: anchors[0], anchorIds: anchors.map(a => a.id), anchors, unanimousCompound: true }, 'full');
    };
    const WITHOUT = { targets: [QUAKE], ownAnchor: true };
    const foldsInto = title => planFor(title).targets.some(t => t.title === title);

    const TWO_STORIES = [
      // Alerts sent in late December 2026 and early January 2027.
      'US, Israel launch new airstrikes against Iran; Tehran retaliates',
      'Debris, projectiles hit Oman sites as IRGC claims radar facilities destroyed - Middle East Eye',
      'Tanker hit in Gulf of Oman after renewed U.S.-Israeli strikes on Iran - Xinhua',
      'US and Israel Strike Iran, Syria Issues Warnings in South',
      'US/Israel Strikes in Iran Continue, Iran Threatens Gulf Oil Terminals, More - Bloomberg',
      // Each way a headline joins a second story.
      'Riyadh hit as officials report US jet down',
      'Houthis strike Riyadh as Pentagon says US fighter jet shot down near Iran',
      'Houthis strike Riyadh while Iran claims US fighter jet shot down',
      'Houthis strike Riyadh after US jet downed',
      'Riyadh struck amid US jet crash',
      'Riyadh Hit And US Jet Down',
      'Riyadh hit & US jet down',
      'Riyadh hit &amp; US jet down',
      'Riyadh hit - US jet down',
      'Riyadh hit. US jet down',
      'Riyadh hit: US jet down',
      'Riyadh Struck, US Jet Crashes',
      'Riyadh struck \u2014 US Jet Crashes',
      'Riyadh struck\u2014US jet crashes',
      'Israel Strikes Tehran \u2013 US Jet Downed',
      'Houthi Missiles Strike Riyadh | US Fighter Jet Crashes Near Iran',
      // A second story in words no list of event words would hold.
      'Houthis strike Riyadh, US jet lost over Gulf',
      'Riyadh Struck \u2014 Assad Resigns',
      'Riyadh Struck - Assad Resigns',
      'Khamenei assassinated, Israel strikes Tehran',
      'Houthis strike Riyadh; Assad flees Damascus',
      'Riyadh hit; Iran arrests UK ambassador',
      'Hamas leader assassinated as Israel invades Rafah',
      'Maduro captured, US strikes hit Caracas',
      'Putin resigns as Ukrainian drones hit Moscow',
      'Israel strikes Tehran; Supreme Leader assassinated',
      'Missile strike hits Riyadh, Assad resigns',
      'Riyadh hit, Assad resignation reported',
      // A count, a weapon, a country or a source that belongs to another story.
      'Israel strikes Beirut, 12 killed in Gaza',
      'Khamenei killed, 12 wounded in Gaza',
      'Child killed in Gaza, 5 injured in Kharkiv',
      'Child killed, 2 injured in Kharkiv, Tehran struck',
      'Israeli strike kills 3, 2 injured in Gaza, 5 injured in Kabul',
      'Child killed, 2 injured near Kharkiv; 3 injured in Kabul',
      'Israeli strike kills 3, 5 injured in Gaza, 2 injured in Kharkiv',
      'Israeli strike kills 3, 2 injured in Kabul shooting',
      '3 killed and 12 injured in separate incidents',
      '3 killed and 12 injured in Kabul and Kharkiv shootings',
      // A second story after the dash is not an outlet name.
      'Riyadh Struck - Assad Resigns Today',
      'Riyadh Struck - Washington Post Reporter Detained',
      'Riyadh Struck - Minister Resigns Post',
      'Riyadh Struck - Ceasefire',
      'Child killed, 2 injured in Kharkiv; 3 injured in Kabul',
      'Child killed, 12 killed in US strike on Tehran',
      'Child killed, 12 killed in Tehran strike',
      'Israeli strike kills 3, 2 injured in blast at Kabul airport',
      'Child killed; 2 injured in blast at Kabul airport',
      'Child killed, 5 injured in Kharkiv; 2 injured in blast at Kabul airport',
      'Ukraine fires missiles, drones hit Moscow',
      'Riyadh hit by missiles and drones strike Jeddah',
      'Israel strikes Iran and Syria',
      'Riyadh hit, sparking US strikes on Iran',
      'Riyadh hit, Assad flees, officials say',
      'Riyadh hit, officials say US jet down',
      'Riyadh hit as drone strikes Jeddah, officials say',
      'Riyadh hit as drone strikes Jeddah officials say',
      'Riyadh hit as Assad flees Damascus officials say',
      'Riyadh hit; Putin resigns Kremlin says',
      'Riyadh hit, says Assad fled',
    ];
    for (const title of TWO_STORIES) {
      it(`not into: ${title}`, () => assert.deepEqual(planFor(title), WITHOUT));
    }

    const ONE_STORY = [
      'U.S. and Israel launch major strikes against Iran',
      'U.S. drops "Mother of All Bombs" on Iran, official says',
      'Top hardliner Jalili killed with family in strike on Tehran, Iranian media says - The Times of Israel',
      'Iran war live: Yemen\u2019s Houthis target Riyadh for third consecutive night',
      'Iran reportedly launches missiles toward Cyprus, triggering alerts at British airbase - The Times of Israel',
      'Two vessels struck by projectiles in Strait of Hormuz, UKMTO says - Reuters',
      'UAE intercepts missiles, issues emergency alerts',
      'Iran state-run broadcaster: Missiles have been fired at \'enemy targets\'',
      'US-Israeli strikes hit major oil refinery in Iran\u2019s southwest, Iranian media reports',
      'Israel tried to assassinate Iran supreme leader Mojtaba Khamenei, Axios reports - Reuters',
      'US strikes Iran nuclear site, 12 dead',
      'Earthquake kills 200, dozens injured',
      'Missile attack on Kyiv kills 10, injures 40',
      'Israeli strike kills 3, wounds 5 in Gaza',
      'Palestinian killed, several others injured in Israeli strike on Gaza - Middle East Eye',
      'At least 42 killed and 165 injured in wave of attacks across Iraq',
      'Missile attack hits tanker, sparking fire',
      'Russian drones and missiles strike Kyiv',
      'Ukrainian Drones, Missiles Strike Kerch Bridge That Links Russia With Crimea',
      'UAE engages 27 missiles and 75 drones launched by Iran',
      'Saeed Jalili killed in US, Israeli strikes',
    ];
    for (const title of ONE_STORY) {
      it(`into: ${title}`, () => assert.equal(foldsInto(title), true));
    }

    // Measured on production alerts: an anchor of its own would have alerted
    // 269 people again in 70 sampled later headlines (#13352).
    it('still folds a repeat of a single alert, even one that tells two stories', () => {
      const anchor = { id: 'full:a', title: 'Riyadh hit, Assad flees' };
      assert.deepEqual(foldPlanFor({ anchor, anchorIds: [anchor.id] }, 'full'), { targets: [anchor], ownAnchor: false });
    });

    it('not into an alert on another edition', () => {
      assert.deepEqual(planFor('Houthis strike Riyadh', 'finance:a'), WITHOUT);
    });
  });
});
