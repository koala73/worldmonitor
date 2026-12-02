import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ACTIVATION_KEY,
  EVENTS_QUEUE_KEY,
  findingIdFor,
  parseTopicHistory,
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
    assert.equal(queue.length, 0);
  });

  it('releases the seen claim when the queue push fails, so the next tick retries', async () => {
    const { redis, store } = fakeRedis(new Map([['news:digest:v1:full:en', JSON.stringify(digestWith(STORY))]]));
    const failingPush = async (cmd) => {
      if (cmd[0] === 'LPUSH') throw new Error('queue down');
      return redis(cmd);
    };
    const tick = await runTick(failingPush, { nowMs: NOW, editions: ['full'] });
    assert.equal(tick.published, 0);
    assert.equal([...store.keys()].filter((k) => k.startsWith('correlation:findings:seen:v1:')).length, 0);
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
