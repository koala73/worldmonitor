import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ACTIVATION_KEY,
  EVENTS_QUEUE_KEY,
  findingIdFor,
  parseTopicHistory,
  publishNewFindings,
  runTick,
  serializeTopicHistory,
  severityForConfidence,
} from '../scripts/seed-intelligence-findings.mjs';

const NOW = Date.parse('2026-12-02T10:00:00.000Z');
const SOURCE_TYPES = JSON.parse(readFileSync(new URL('../scripts/shared/source-types.json', import.meta.url), 'utf8'));
const sourceOfType = (type) => Object.keys(SOURCE_TYPES).find((name) => SOURCE_TYPES[name] === type);

function digestWith(items, generatedAt = NOW) {
  return { generatedAt: new Date(generatedAt).toISOString(), categories: { world: { items } } };
}

const TITLE = 'Iran launches missile strike on Gulf shipping lanes';
const STORY = ['wire', 'gov', 'intel', 'mainstream'].map((type, i) => ({
  source: sourceOfType(type),
  title: TITLE,
  link: `https://example.com/story-${i}`,
  published_at: new Date(NOW - (10 + i) * 60_000).toISOString(),
}));

function fakeRedis(store = new Map()) {
  const queue = [];
  const redis = async ([cmd, key, ...rest]) => {
    if (cmd === 'GET') return store.get(key) ?? null;
    if (cmd === 'SET') {
      if (rest.includes('NX') && store.has(key)) return null;
      store.set(key, rest[0]);
      return 'OK';
    }
    if (cmd === 'DEL') { store.delete(key); return 1; }
    if (cmd === 'LPUSH') { queue.push(JSON.parse(rest[0])); return queue.length; }
    throw new Error(`unexpected ${cmd}`);
  };
  return { redis, queue, store };
}

describe('seed-intelligence-findings', () => {
  it('raises convergence and triangulation for one story, and a rerun publishes nothing', async () => {
    const { redis, queue, store } = fakeRedis(new Map([['news:digest:v1:full:en', JSON.stringify(digestWith(STORY))]]));
    const first = await runTick(redis, { nowMs: NOW, editions: ['full'] });
    const types = queue.map((e) => e.payload.findingType).sort();
    assert.deepEqual(types, ['convergence', 'triangulation']);
    for (const event of queue) {
      assert.equal(event.eventType, 'intelligence_finding');
      assert.equal(event.variant, 'full');
      assert.equal(event.userId, undefined);
      assert.equal(event.payload.coalesceKey, event.payload.findingId);
      assert.match(event.payload.title, /Iran launches missile strike/);
    }
    assert.equal(first.published, 2);

    const second = await runTick(redis, { nowMs: NOW + 5 * 60_000, editions: ['full'] });
    assert.equal(second.published, 0);
    assert.equal(queue.length, 2);
    assert.deepEqual(second.findings.map((f) => f.findingId).sort(), first.findings.map((f) => f.findingId).sort());
    assert.equal(store.has(ACTIVATION_KEY), false);
    assert.equal(EVENTS_QUEUE_KEY, 'wm:events:queue');
  });

  it('keeps the same finding when the digest drops the story\'s oldest article', async () => {
    const extra = { source: sourceOfType('wire'), title: TITLE, link: 'https://example.com/story-oldest', published_at: new Date(NOW - 40 * 60_000).toISOString() };
    const { redis, queue, store } = fakeRedis(new Map([['news:digest:v1:full:en', JSON.stringify(digestWith([...STORY, extra]))]]));
    const first = await runTick(redis, { nowMs: NOW, editions: ['full'] });
    store.set('news:digest:v1:full:en', JSON.stringify(digestWith(STORY)));
    const second = await runTick(redis, { nowMs: NOW + 5 * 60_000, editions: ['full'] });
    assert.equal(first.published, 2);
    assert.equal(second.published, 0);
    assert.equal(queue.length, 2);
    assert.deepEqual(second.findings.map((f) => f.findingId).sort(), first.findings.map((f) => f.findingId).sort());
    assert.equal('memberLinks' in second.findings[0], false);
  });

  it('a story that splits in two keeps one alert per half', async () => {
    const { redis, queue } = fakeRedis();
    const story = (id, links) => ({ findingId: id, findingType: 'convergence', edition: 'full', title: 'Source Convergence', description: id, confidence: 0.9, severity: 'critical', detectedAt: NOW, memberLinks: links });
    assert.equal(await publishNewFindings([story('merged', ['a', 'b', 'c', 'd'])], redis), 1);
    assert.equal(await publishNewFindings([story('half-1', ['a', 'b']), story('half-2', ['c', 'd'])], redis), 1);
    assert.deepEqual(queue.map((e) => e.payload.findingId), ['merged', 'half-2']);
  });

  it('a split story keeps one alert per half when the older half still carries the merged id', async () => {
    const { redis, queue } = fakeRedis();
    const story = (id, links) => ({ findingId: id, findingType: 'convergence', edition: 'full', title: 'Source Convergence', description: id, confidence: 0.9, severity: 'critical', detectedAt: NOW, memberLinks: links });
    assert.equal(await publishNewFindings([story('merged', ['a', 'b', 'c', 'd'])], redis), 1);
    assert.equal(await publishNewFindings([story('newer-half', ['c', 'd']), story('merged', ['a', 'b'])], redis), 1);
    assert.deepEqual(queue.map((e) => e.payload.findingId), ['merged', 'newer-half']);
  });

  it('regrouped stories each keep the id most of their articles had', async () => {
    const { redis, queue } = fakeRedis();
    const story = (id, links) => ({ findingId: id, findingType: 'convergence', edition: 'full', title: 'Source Convergence', description: id, confidence: 0.9, severity: 'critical', detectedAt: NOW, memberLinks: links });
    assert.equal(await publishNewFindings([story('A', ['a', 'b', 'c']), story('B', ['x', 'y', 'z'])], redis), 2);
    assert.equal(await publishNewFindings([story('A', ['a', 'x', 'y', 'z']), story('C', ['b', 'c'])], redis), 0);
    assert.deepEqual(queue.map((e) => e.payload.findingId), ['A', 'B']);
  });

  it('a finding that strengthens to critical in its bucket is queued again under the same id', async () => {
    const { redis, queue } = fakeRedis();
    const base = { findingId: 'f1', findingType: 'velocity_spike', edition: 'full', title: 'News Velocity Spike', description: 'x', confidence: 0.8, severity: 'high', detectedAt: NOW, memberLinks: [] };
    assert.equal(await publishNewFindings([{ ...base }], redis), 1);
    assert.equal(await publishNewFindings([{ ...base }], redis), 0);
    assert.equal(await publishNewFindings([{ ...base, confidence: 0.95, severity: 'critical' }], redis), 1);
    assert.deepEqual(queue.map((e) => [e.severity, e.payload.coalesceKey]), [['high', 'f1'], ['critical', 'f1']]);
  });

  it('a finding id is stable for its type, subject and 6-hour bucket', () => {
    assert.equal(findingIdFor('convergence', 'c1', NOW), findingIdFor('convergence', 'c1', NOW + 60_000));
    assert.notEqual(findingIdFor('convergence', 'c1', NOW), findingIdFor('triangulation', 'c1', NOW));
    assert.notEqual(findingIdFor('convergence', 'c1', NOW), findingIdFor('convergence', 'c2', NOW));
    assert.notEqual(findingIdFor('convergence', 'c1', NOW), findingIdFor('convergence', 'c1', NOW + 6 * 60 * 60_000));
  });

  it('skips a stale digest and an absent one', async () => {
    const { redis, queue } = fakeRedis(new Map([['news:digest:v1:full:en', JSON.stringify(digestWith(STORY, NOW - 2 * 60 * 60_000))]]));
    const tick = await runTick(redis, { nowMs: NOW, editions: ['full', 'tech'] });
    assert.equal(tick.findings.length, 0);
    assert.equal(tick.editionsEvaluated, 0);
    assert.equal(queue.length, 0);
  });

  it('a velocity spike that failed to queue is still a spike on the next tick', async () => {
    const surge = Object.keys(SOURCE_TYPES).slice(0, 8).map((source, i) => ({
      source, title: TITLE, link: `https://example.com/surge-${i}`, published_at: new Date(NOW - (5 + i) * 60_000).toISOString(),
    }));
    const { redis, queue, store } = fakeRedis(new Map([['news:digest:v1:full:en', JSON.stringify(digestWith(surge))]]));
    let pushDown = true;
    const flakyPush = async (cmd) => {
      if (cmd[0] === 'LPUSH' && pushDown) throw new Error('queue down');
      return redis(cmd);
    };
    const first = await runTick(flakyPush, { nowMs: NOW, editions: ['full'] });
    assert.ok(first.findings.some((f) => f.findingType === 'velocity_spike'));
    assert.equal(store.has('correlation:findings:topic-history:v1:full'), false);
    pushDown = false;
    await runTick(flakyPush, { nowMs: NOW + 5 * 60_000, editions: ['full'] });
    assert.ok(queue.some((e) => e.payload.findingType === 'velocity_spike'));
    assert.equal(store.has('correlation:findings:topic-history:v1:full'), true);
  });

  it('releases the seen claim when the queue push fails, so the next tick retries', async () => {
    const { redis, store } = fakeRedis(new Map([['news:digest:v1:full:en', JSON.stringify(digestWith(STORY))]]));
    const failingPush = async (cmd) => {
      if (cmd[0] === 'LPUSH') throw new Error('queue down');
      return redis(cmd);
    };
    const tick = await runTick(failingPush, { nowMs: NOW, editions: ['full'] });
    assert.equal(tick.published, 0);
    assert.equal([...store.keys()].filter((k) => k.startsWith('correlation:findings:seen:v1:') && !k.includes(':member:')).length, 0);
  });

  it('round-trips the topic history and drops topics with no coverage', () => {
    const history = new Map([
      ['iran', [{ timestamp: NOW, velocity: 4 }]],
      ['quiet', [{ timestamp: NOW, velocity: 0 }]],
    ]);
    const parsed = parseTopicHistory(JSON.stringify(serializeTopicHistory(history)));
    assert.deepEqual([...parsed.keys()], ['iran']);
    assert.deepEqual(parsed.get('iran'), [{ timestamp: NOW, velocity: 4 }]);
  });

  it('maps confidence to severity so realtime rules only get the strongest findings', () => {
    assert.equal(severityForConfidence(0.95), 'critical');
    assert.equal(severityForConfidence(0.8), 'high');
    assert.equal(severityForConfidence(0.6), 'medium');
  });
});
