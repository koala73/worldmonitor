// The decision audit records which decider set a headline's level in the full
// English digest (server/worldmonitor/news/v1/_decision-audit.ts). These tests
// cover what enrichWithAiCache records for each rule, what a build writes, and
// the rank check for a headline a rule moved.

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evalCommand } from './helpers/redis-lua.mjs';
import { __testing__ as digest } from '../server/worldmonitor/news/v1/list-feed-digest';
import {
  DECISION_AUDIT_FIELDS_PER_BUILD,
  DECISION_AUDIT_MAX_FIELDS,
  __testing__ as audit,
  buildDecisionAudit,
  decisionAuditCommands,
  decisionFieldsWritten,
  markDecisionFieldsSent,
  needsStoredDecisionFields,
  rememberStoredDecisionFields,
  unsentDecisionFields,
  type AuditObservation,
  type DecisionAuditRow,
} from '../server/worldmonitor/news/v1/_decision-audit';

const { enrichWithAiCache, observeDecisions } = digest;
type DigestItem = Parameters<typeof enrichWithAiCache>[0][number];

const NOW = Date.parse('2027-01-02T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

function item(over: Partial<DigestItem> = {}): DigestItem {
  return {
    source: 'Reuters World',
    originPublisher: '',
    originPublisherTrusted: false,
    title: 'Tanker comes under attack in Strait of Hormuz',
    link: 'https://www.reuters.com/world/example',
    publishedAt: NOW - 10 * MIN,
    isAlert: false,
    level: 'info',
    category: 'general',
    confidence: 0.3,
    classSource: 'keyword',
    importanceScore: 0,
    credibilityScore: 0,
    corroborationCount: 0,
    entityCorroborationCount: 0,
    titleHash: 'hash-a',
    lang: 'en',
    description: '',
    ...over,
  } as DigestItem;
}

const ENV_KEYS = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'LOCAL_API_MODE'] as const;

/** Runs enrichWithAiCache with every label lookup answering `label`. */
async function enrich(target: DigestItem, label: unknown): Promise<DigestItem> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  delete process.env.LOCAL_API_MODE;
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
  console.warn = () => {};
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const commands = JSON.parse(String(init?.body)) as string[][];
    return new Response(JSON.stringify(commands.map(([, ...keys]) => ({
      result: keys.map(() => JSON.stringify(label)),
    }))), { status: 200 });
  }) as typeof fetch;
  try {
    await enrichWithAiCache([target]);
    return target;
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const rowsOf = (observations: AuditObservation[]) =>
  new Map(buildDecisionAudit(observations, NOW).fields.map(([field, value]) =>
    [field, field.startsWith('served:') ? value : JSON.parse(value) as DecisionAuditRow]));

describe('enrichWithAiCache records what it did with the label', () => {
  const labelAt = NOW - 5 * MIN;

  it('keeps an LLM critical on an info keyword level, with no override', async () => {
    const got = await enrich(item(), { level: 'critical', category: 'conflict', timestamp: labelAt });
    assert.equal(got.level, 'critical');
    assert.equal(got.isAlert, true);
    assert.deepEqual(got.decision, {
      keywordLevel: 'info', keywordConfidence: 0.3, llmLevel: 'critical', labelAt, override: null,
    });
  });

  it('cap: an info keyword level still holds an LLM high at medium', async () => {
    const got = await enrich(item(), { level: 'high', category: 'conflict', timestamp: labelAt });
    assert.equal(got.level, 'medium');
    assert.deepEqual(got.decision, {
      keywordLevel: 'info', keywordConfidence: 0.3, llmLevel: 'high', labelAt, override: 'cap',
    });
  });

  it('keeps an LLM critical on a low keyword level too, so the cap stays monotonic', async () => {
    const got = await enrich(item({ level: 'low', confidence: 0.5 }), { level: 'critical', category: 'conflict', timestamp: labelAt });
    assert.equal(got.level, 'critical');
    assert.equal(got.isAlert, true);
    assert.deepEqual(got.decision, {
      keywordLevel: 'low', keywordConfidence: 0.5, llmLevel: 'critical', labelAt, override: null,
    });
  });

  it('no override when the cap leaves the LLM level alone', async () => {
    const got = await enrich(item({ level: 'medium', confidence: 0.7 }), { level: 'critical', category: 'conflict', timestamp: labelAt });
    assert.equal(got.level, 'critical');
    assert.equal(got.decision?.override, null);
    assert.equal(got.decision?.llmLevel, 'critical');
  });

  it('lock: a 0.9 keyword match keeps its level and the LLM level is still recorded', async () => {
    const got = await enrich(item({ level: 'critical', confidence: 0.9 }), { level: 'info', category: 'general', timestamp: labelAt });
    assert.equal(got.level, 'critical');
    assert.equal(got.classSource, 'keyword');
    assert.deepEqual(got.decision, {
      keywordLevel: 'critical', keywordConfidence: 0.9, llmLevel: 'info', labelAt, override: 'lock',
    });
  });

  it('lock is not an override when the LLM agrees', async () => {
    const got = await enrich(item({ level: 'critical', confidence: 0.9 }), { level: 'critical', category: 'conflict', timestamp: labelAt });
    assert.equal(got.decision?.override, null);
  });

  it('hist: a retrospective marker forces info', async () => {
    const got = await enrich(
      item({ title: 'On this day in 1986: the Chernobyl reactor melts down' }),
      { level: 'high', category: 'disaster', timestamp: labelAt },
    );
    assert.equal(got.level, 'info');
    assert.equal(got.decision?.override, 'hist');
    assert.equal(got.decision?.llmLevel, 'high');
  });

  it('a label without a time records a null labelAt', async () => {
    const got = await enrich(item(), { level: 'high', category: 'conflict' });
    assert.equal(got.decision?.labelAt, null);
  });

  it('no label leaves the headline without a decision', async () => {
    const got = await enrich(item(), null);
    assert.equal(got.decision, undefined);
  });
});

describe('buildDecisionAudit', () => {
  const decided = (llmLevel: string, override: 'cap' | 'lock' | 'hist' | null, keywordLevel = 'info') =>
    ({ keywordLevel, keywordConfidence: 0.3, llmLevel, labelAt: NOW - MIN, override }) as DigestItem['decision'];

  it('writes one row per headline a rule changed, and marks the build that served it', () => {
    const capped = item({ level: 'medium', classSource: 'llm', decision: decided('high', 'cap') });
    const rows = rowsOf([{ item: capped, served: true, servedAtLlmLevel: true }]);
    assert.deepEqual(rows.get('cap:hash-a'), {
      k: 'cap', t: capped.title, s: 'Reuters World', p: capped.publishedAt, at: NOW,
      kw: 'info', kc: 0.3, l: 'high', lt: NOW - MIN, a: 'medium', sv: 1, cf: 1,
    });
    assert.equal(rows.get('served:cap:hash-a'), 'medium');
  });

  it('does not mark a changed headline as served while it is outside the cap', () => {
    const capped = item({ level: 'medium', classSource: 'llm', decision: decided('high', 'cap') });
    const rows = rowsOf([{ item: capped, served: false, servedAtLlmLevel: true }]);
    assert.equal((rows.get('cap:hash-a') as DecisionAuditRow).sv, 0);
    assert.equal(rows.has('served:cap:hash-a'), false);
  });

  it('records every LLM critical or high, so overrides have a denominator', () => {
    const rows = rowsOf([
      { item: item({ titleHash: 'h1', level: 'critical', classSource: 'llm', decision: decided('critical', null, 'medium') }), served: true, servedAtLlmLevel: null },
      { item: item({ titleHash: 'h2', level: 'medium', classSource: 'llm', decision: decided('medium', null) }), served: true, servedAtLlmLevel: null },
    ]);
    assert.deepEqual([...rows.keys()], ['llm:h1']);
    assert.equal('cf' in (rows.get('llm:h1') as DecisionAuditRow), false);
  });

  it('records a keyword critical or high badge only when served, unlabelled and older than 6 hours', () => {
    const badge = (over: Partial<DigestItem>) => item({ level: 'critical', confidence: 0.85, publishedAt: NOW - 7 * HOUR, ...over });
    const rows = rowsOf([
      { item: badge({ titleHash: 'old' }), served: true, servedAtLlmLevel: null },
      { item: badge({ titleHash: 'fresh', publishedAt: NOW - 5 * HOUR }), served: true, servedAtLlmLevel: null },
      { item: badge({ titleHash: 'unserved' }), served: false, servedAtLlmLevel: null },
      { item: badge({ titleHash: 'medium', level: 'medium' }), served: true, servedAtLlmLevel: null },
      { item: badge({ titleHash: 'undated', publishedAt: 0 }), served: true, servedAtLlmLevel: null },
    ]);
    assert.deepEqual([...rows.keys()], ['kw:old']);
    assert.deepEqual(
      { l: (rows.get('kw:old') as DecisionAuditRow).l, kw: (rows.get('kw:old') as DecisionAuditRow).kw },
      { l: null, kw: 'critical' },
    );
  });

  it('records a diplomacy promotion with the level it came from', () => {
    const rows = rowsOf([{ item: item({ level: 'high', promotedFrom: 'low' }), served: true, servedAtLlmLevel: null }]);
    assert.deepEqual(
      { k: (rows.get('promo:hash-a') as DecisionAuditRow).k, kw: (rows.get('promo:hash-a') as DecisionAuditRow).kw, a: (rows.get('promo:hash-a') as DecisionAuditRow).a },
      { k: 'promo', kw: 'low', a: 'high' },
    );
  });

  it('skips a headline with no title hash and cuts long titles at 160 characters', () => {
    const long = item({ title: 'x'.repeat(300), level: 'medium', classSource: 'llm', decision: decided('high', 'cap') });
    const rows = rowsOf([
      { item: long, served: false, servedAtLlmLevel: false },
      { item: item({ titleHash: undefined, decision: decided('high', 'cap') }), served: false, servedAtLlmLevel: false },
    ]);
    assert.equal(rows.size, 1);
    assert.equal((rows.get('cap:hash-a') as DecisionAuditRow).t.length, 160);
  });

  it('counts served headlines under an hour old by age and by label', () => {
    const fresh = (ageMin: number, labelled: boolean, served = true): AuditObservation => ({
      item: item({ publishedAt: NOW - ageMin * MIN, classSource: labelled ? 'llm' : 'keyword' }),
      served,
      servedAtLlmLevel: null,
    });
    const { counts } = buildDecisionAudit([
      fresh(2, false), fresh(4, true), fresh(10, false), fresh(10, false), fresh(29, true),
      fresh(59, false), fresh(60, false), fresh(3, false, false), fresh(-5, false),
    ], NOW);
    assert.deepEqual(counts, {
      builds: 1,
      'fresh:5:unlabelled': 1,
      'fresh:5:labelled': 1,
      'fresh:15:unlabelled': 2,
      'fresh:30:labelled': 1,
      'fresh:60:unlabelled': 1,
    });
  });

  it('counts a locked headline as labelled', () => {
    const locked = item({ publishedAt: NOW - 2 * MIN, level: 'critical', decision: decided('info', 'lock', 'critical') });
    const { counts } = buildDecisionAudit([{ item: locked, served: true, servedAtLlmLevel: false }], NOW);
    assert.equal(counts['fresh:5:labelled'], 1);
  });
});

describe('what a build sends', () => {
  beforeEach(() => audit.resetSent());
  afterEach(() => audit.resetSent());

  const auditOf = (n: number, at = NOW) => ({
    at,
    fields: Array.from({ length: n }, (_, i) => [`llm:h${i}`, `{"i":${i}}`] as [string, string]),
    counts: { builds: 1, 'fresh:5:unlabelled': 3 },
  });

  it('writes counters and rows under the UTC day, each row once, with a limit and an expiry', () => {
    const a = auditOf(2);
    const commands = decisionAuditCommands(a, unsentDecisionFields(a));
    assert.deepEqual(commands.slice(0, 3), [
      ['HINCRBY', 'news:decision-audit:v1:full:2027-01-02:counts', 'builds', 1],
      ['HINCRBY', 'news:decision-audit:v1:full:2027-01-02:counts', 'fresh:5:unlabelled', 3],
      ['EXPIRE', 'news:decision-audit:v1:full:2027-01-02:counts', 21 * 86_400],
    ]);
    const [verb, script, keyCount, key, limit, ttl, ...pairs] = commands[3]!;
    assert.equal(verb, 'EVAL');
    assert.match(String(script), /HSETNX/);
    assert.match(String(script), /HLEN/);
    assert.deepEqual([keyCount, key, limit, ttl], [1, 'news:decision-audit:v1:full:2027-01-02', 8_000, 21 * 86_400]);
    assert.deepEqual(pairs, ['llm:h0', '{"i":0}', 'llm:h1', '{"i":1}']);
  });

  it('sends no row command when there is nothing new, and still counts the build', () => {
    const a = auditOf(0);
    assert.deepEqual(decisionAuditCommands(a, []).map(([verb]) => verb), ['HINCRBY', 'HINCRBY', 'EXPIRE']);
  });

  it('sends a field again until its write is confirmed, then never again that day', () => {
    const a = auditOf(3);
    const first = unsentDecisionFields(a);
    assert.equal(first.length, 3);
    assert.equal(unsentDecisionFields(a).length, 3);
    markDecisionFieldsSent(a, first);
    assert.equal(unsentDecisionFields(a).length, 0);
    assert.equal(unsentDecisionFields(auditOf(3, NOW + 24 * HOUR)).length, 3);
  });

  it('a cold instance skips what Redis already holds, so later fields are not starved', () => {
    const a = auditOf(DECISION_AUDIT_FIELDS_PER_BUILD + 50);
    const stored = new Set<string>();
    const build = () => {
      // What publishAcceptedDecisionAudit does on an instance that has not read the day yet.
      if (needsStoredDecisionFields(a)) rememberStoredDecisionFields(a, [...stored]);
      const fields = unsentDecisionFields(a);
      for (const [field] of fields) stored.add(field);
      markDecisionFieldsSent(a, fields);
      return fields.length;
    };
    assert.equal(build(), DECISION_AUDIT_FIELDS_PER_BUILD);
    audit.resetSent(); // the next build lands on a fresh instance
    assert.equal(build(), 50, 'the second instance sends the fields the first could not');
    assert.equal(stored.size, DECISION_AUDIT_FIELDS_PER_BUILD + 50);
    assert.equal(needsStoredDecisionFields(a), false, 'the day is read once per instance');
    assert.equal(needsStoredDecisionFields(auditOf(1, NOW + 24 * HOUR)), true, 'and again on the next UTC day');
  });

  it('treats the rows as written only when Redis confirms the script ran', () => {
    const fields = unsentDecisionFields(auditOf(2));
    const counters = [{ result: 1 }, { result: 3 }, { result: 1 }];
    assert.equal(decisionFieldsWritten([...counters, { result: 2 }], fields), true);
    assert.equal(decisionFieldsWritten([...counters, { result: 0 }], fields), true, 'every row already stored is a confirmed write');
    // The counters land and the script fails: the rows must be sent again.
    assert.equal(decisionFieldsWritten([...counters, { error: 'ERR Error running script' }], fields), false);
    assert.equal(decisionFieldsWritten([...counters, { result: null }], fields), false);
    assert.equal(decisionFieldsWritten([], fields), false, 'the pipeline itself failed');
    assert.equal(decisionFieldsWritten(counters, []), false, 'no row command was sent');
  });

  // Runs the script's own text in a Lua VM against a hash, as Redis would.
  function redisHash() {
    const hash = new Map<string, string>();
    let expiry = 0;
    const run = (a: ReturnType<typeof auditOf>) => {
      const command = decisionAuditCommands(a, a.fields).find(([verb]) => verb === 'EVAL')!;
      return evalCommand(command, (verb: string, args: string[]) => {
        if (verb === 'HLEN') return hash.size;
        if (verb === 'HSETNX') {
          if (hash.has(args[1]!)) return 0;
          hash.set(args[1]!, args[2]!);
          return 1;
        }
        if (verb === 'EXPIRE') { expiry = Number(args[1]); return 1; }
        throw new Error(`unexpected ${verb}`);
      });
    };
    return { hash, run, expiry: () => expiry };
  }

  it('the script stores each row once, keeps the first value, and sets the expiry', () => {
    const redis = redisHash();
    assert.equal(redis.run(auditOf(3)), 3);
    assert.equal(redis.expiry(), 21 * 86_400);
    const later = auditOf(4);
    later.fields[0] = ['llm:h0', '{"changed":true}'];
    assert.equal(redis.run(later), 1, 'only the new row is added');
    assert.equal(redis.hash.get('llm:h0'), '{"i":0}');
    assert.deepEqual([...redis.hash.keys()], ['llm:h0', 'llm:h1', 'llm:h2', 'llm:h3']);
  });

  it('the script stops at the day limit', () => {
    const redis = redisHash();
    for (let i = 0; i < DECISION_AUDIT_MAX_FIELDS - 1; i++) redis.hash.set(`llm:x${i}`, '{}');
    assert.equal(redis.run(auditOf(3)), 1);
    assert.equal(redis.hash.size, DECISION_AUDIT_MAX_FIELDS);
    assert.equal(redis.run(auditOf(3)), 0);
  });

  it('catches up over several builds instead of sending everything at once', () => {
    const a = auditOf(DECISION_AUDIT_FIELDS_PER_BUILD + 50);
    const first = unsentDecisionFields(a);
    assert.equal(first.length, DECISION_AUDIT_FIELDS_PER_BUILD);
    markDecisionFieldsSent(a, first);
    assert.equal(unsentDecisionFields(a).length, 50);
  });
});

// No test runs a whole digest build, so these pin where the build calls the
// recorder. What each call does is covered above.
describe('where the digest build records decisions', () => {
  const source = readFileSync(new URL('../server/worldmonitor/news/v1/list-feed-digest.ts', import.meta.url), 'utf8');
  const build = source.slice(source.indexOf('async function buildDigest('), source.indexOf('async function writeCoverageLedger('));

  it('observes every ranked category of the full English digest, after the labels are applied', () => {
    const labelled = build.indexOf('await enrichWithAiCache(allItems, lang');
    const hashed = build.indexOf('item.titleHash = ');
    const observed = build.indexOf('if (inputOrder) observeDecisions(servable, auditObservations, inputOrder);');
    const ordered = build.indexOf('const inputOrder = audited ? new Map(items.map((item, index) => [item, index])) : undefined;');
    assert.ok(hashed > 0 && labelled > hashed, 'every item has its title hash before it is labelled');
    assert.match(build, /const audited = variant === 'full' && lang === 'en';/, 'only the full English digest is observed');
    assert.ok(ordered > labelled && ordered < build.indexOf('items.sort((a, b) =>', ordered), 'the order the headlines came in is taken before the sort');
    assert.ok(observed > labelled, 'the observation runs on labelled, ranked items');
    assert.ok(build.indexOf('slicedByCategory.set(category, capCategory(servable));') < observed, 'and in the same loop that applies the category limit');
  });

  it('attaches the audit to the response the gate will accept or reject', () => {
    assert.match(build, /pendingDecisionAudits\.set\(response, buildDecisionAudit\(auditObservations, Date\.now\(\)\)\);\s+return response;/);
  });
});

describe('observeDecisions', () => {
  // Scores fall with rank; the 21st headline is the first one outside the cap.
  const ranked = (count: number) => Array.from({ length: count }, (_, i) =>
    item({ titleHash: `r${i}`, importanceScore: 90 - i, publishedAt: Date.now() - 10 * MIN, classSource: 'llm', level: 'high' }));
  const capDecision = { keywordLevel: 'info', keywordConfidence: 0.3, llmLevel: 'high', labelAt: null, override: 'cap' } as DigestItem['decision'];

  it('marks the first 20 of a category as served', () => {
    const out: AuditObservation[] = [];
    observeDecisions(ranked(25), out);
    assert.deepEqual(out.map((o) => o.served), [...Array(20).fill(true), ...Array(5).fill(false)]);
    assert.ok(out.every((o) => o.servedAtLlmLevel === null));
  });

  it('a capped headline outside the cap would be served at the LLM level when it outscores the 20th', () => {
    const items = ranked(25);
    // Reuters World at high and 10 minutes old scores above the 20th headline here.
    items[22] = item({ titleHash: 'capped', importanceScore: 10, publishedAt: Date.now() - 10 * MIN, corroborationCount: 1, classSource: 'llm', level: 'medium', decision: capDecision });
    const out: AuditObservation[] = [];
    observeDecisions(items, out);
    assert.deepEqual({ served: out[22]!.served, at: out[22]!.servedAtLlmLevel }, { served: false, at: true });
  });

  it('a capped headline that would still lose at the LLM level is marked so', () => {
    const items = ranked(25).map((it) => ({ ...it, importanceScore: 1_000 }));
    items[22] = item({ titleHash: 'capped', importanceScore: 10, publishedAt: Date.now() - 10 * MIN, classSource: 'llm', level: 'medium', decision: capDecision });
    const out: AuditObservation[] = [];
    observeDecisions(items, out);
    assert.equal(out[22]!.servedAtLlmLevel, false);
  });

  it('a locked headline that is served only because of the keyword level is marked so', () => {
    const items = ranked(25).map((it) => ({ ...it, importanceScore: 1_000 }));
    items[3] = item({
      titleHash: 'locked', importanceScore: 1_000, publishedAt: Date.now() - 10 * MIN, level: 'critical', confidence: 0.9,
      decision: { keywordLevel: 'critical', keywordConfidence: 0.9, llmLevel: 'info', labelAt: null, override: 'lock' },
    });
    const out: AuditObservation[] = [];
    observeDecisions(items, out);
    assert.deepEqual({ served: out[3]!.served, at: out[3]!.servedAtLlmLevel }, { served: true, at: false });
  });

  it('applies the diplomacy promotion to the LLM level, as the build would without the rule', () => {
    const at = Date.now() - 10 * MIN;
    const title = 'US and Iran close deal to ease Hormuz tensions';
    const score = (level: 'info' | 'high') =>
      digest.computeImportanceScore(level, 'Reuters World', 0, at, { title, classSource: 'llm', entityCorroborationCount: 0 });
    // Every other headline scores between what this one scores at info and at high.
    const between = Math.floor((score('info') + score('high')) / 2);
    assert.ok(score('info') < between && between < score('high'));
    const atLlmLevel = (tier12SourceCount: number) => {
      const items = ranked(25).map((it) => ({ ...it, importanceScore: between }));
      items[3] = item({
        titleHash: 'locked', title, importanceScore: 1_000, publishedAt: at, level: 'critical', confidence: 0.9, tier12SourceCount,
        decision: { keywordLevel: 'critical', keywordConfidence: 0.9, llmLevel: 'info', labelAt: null, override: 'lock' },
      });
      const out: AuditObservation[] = [];
      observeDecisions(items, out);
      return out[3]!.servedAtLlmLevel;
    };
    assert.equal(atLlmLevel(3), true, 'three tier 1-2 sources: without the lock the promotion raises it to high');
    assert.equal(atLlmLevel(2), false, 'two sources: it stays at info and drops out');
  });

  // computeImportanceScore rounds, so ties at the category limit are common. The
  // category sort breaks them by publication time, newest first.
  it('breaks a tied score by publication time, as the category sort does', () => {
    const at = Date.now() - 10 * MIN;
    const capped = item({ titleHash: 'capped', importanceScore: 10, publishedAt: at, corroborationCount: 1, classSource: 'llm', level: 'medium', decision: capDecision });
    // What the capped headline scores at the LLM's level, so every other headline ties with it.
    const score = digest.computeImportanceScore('high', capped.source, 1, at, { title: capped.title, classSource: 'llm', entityCorroborationCount: 0 });
    const tied = (publishedAt: number) => {
      const items = ranked(25).map((it) => ({ ...it, importanceScore: score, publishedAt }));
      items[22] = capped;
      const out: AuditObservation[] = [];
      observeDecisions(items, out);
      return out[22]!.servedAtLlmLevel;
    };
    assert.equal(tied(at - MIN), true, 'newer than the 20th headline at the same score: it would be served');
    assert.equal(tied(at + MIN), false, 'older than the 20th headline at the same score: it would not');
  });

  it('breaks the tie the same way for a headline that is being served', () => {
    const at = Date.now() - 10 * MIN;
    const capped = item({ titleHash: 'capped', importanceScore: 10_000, publishedAt: at, corroborationCount: 1, classSource: 'llm', level: 'medium', decision: capDecision });
    const score = digest.computeImportanceScore('high', capped.source, 1, at, { title: capped.title, classSource: 'llm', entityCorroborationCount: 0 });
    const tied = (publishedAt: number) => {
      const items = ranked(25).map((it) => ({ ...it, importanceScore: score, publishedAt }));
      items[5] = capped;
      const out: AuditObservation[] = [];
      observeDecisions(items, out);
      return { served: out[5]!.served, at: out[5]!.servedAtLlmLevel };
    };
    assert.deepEqual(tied(at - MIN), { served: true, at: true }, 'the 21st headline is older at the same score: it keeps its place');
    assert.deepEqual(tied(at + MIN), { served: true, at: false }, 'the 21st headline is newer at the same score: it takes the place');
  });

  it('falls back to the order the headlines came in when score and time both tie, as the stable sort does', () => {
    const at = Date.now() - 10 * MIN;
    const capped = item({ titleHash: 'capped', importanceScore: 10, publishedAt: at, corroborationCount: 1, classSource: 'llm', level: 'medium', decision: capDecision });
    const score = digest.computeImportanceScore('high', capped.source, 1, at, { title: capped.title, classSource: 'llm', entityCorroborationCount: 0 });
    const tied = (cameIn: 'first' | 'last') => {
      const items = ranked(25).map((it) => ({ ...it, importanceScore: score, publishedAt: at }));
      items[22] = capped;
      const others = items.filter((it) => it !== capped);
      const inputOrder = new Map((cameIn === 'first' ? [capped, ...others] : [...others, capped]).map((it, i) => [it, i]));
      const out: AuditObservation[] = [];
      observeDecisions(items, out, inputOrder);
      return out[22]!.servedAtLlmLevel;
    };
    assert.equal(tied('first'), true, 'it came in before the 20th headline: the sort keeps it ahead');
    assert.equal(tied('last'), false, 'it came in after: the sort keeps it behind');
  });

  it('a category under the cap serves a changed headline at either level', () => {
    const items = ranked(5);
    items[4] = item({ titleHash: 'capped', importanceScore: 10, publishedAt: Date.now() - 10 * MIN, classSource: 'llm', level: 'medium', decision: capDecision });
    const out: AuditObservation[] = [];
    observeDecisions(items, out);
    assert.deepEqual({ served: out[4]!.served, at: out[4]!.servedAtLlmLevel }, { served: true, at: true });
  });
});
