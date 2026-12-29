import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { encodeGzipPayload } from '../scripts/_seed-payload-codec.mjs';
import {
  ACTIVATION_KEY,
  encodeTopicHistory,
  EVENTS_QUEUE_KEY,
  findingIdFor,
  MILITARY_FLIGHTS_KEY,
  MILITARY_HISTORY_KEY,
  parseTopicHistory,
  publishNewFindings,
  runTick,
  serializeTopicHistory,
  severityForConfidence,
} from '../scripts/seed-intelligence-findings.mjs';
import { THEATERS } from '../scripts/shared/military-surge-core.js';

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

// `clock.nowMs` drives EX expiry, so a test can let a claim lapse between ticks.
function fakeRedis(store = new Map(), clock = { nowMs: NOW }) {
  const queue = [];
  const expiresAt = new Map();
  const commands = [];
  const live = (key) => {
    if (expiresAt.has(key) && expiresAt.get(key) <= clock.nowMs) { store.delete(key); expiresAt.delete(key); }
    return store.has(key);
  };
  const redis = async ([cmd, key, ...rest]) => {
    commands.push(cmd);
    if (cmd === 'GET') return live(key) ? store.get(key) : null;
    if (cmd === 'TTL') return !live(key) ? -2 : expiresAt.has(key) ? Math.round((expiresAt.get(key) - clock.nowMs) / 1000) : -1;
    if (cmd === 'MGET') return [key, ...rest].map((k) => (live(k) ? store.get(k) : null));
    if (cmd === 'SET') {
      if (rest.includes('NX') && live(key)) return null;
      store.set(key, rest[0]);
      const ex = rest.indexOf('EX');
      if (ex >= 0) expiresAt.set(key, clock.nowMs + Number(rest[ex + 1]) * 1000);
      else expiresAt.delete(key);
      return 'OK';
    }
    if (cmd === 'DEL') { store.delete(key); expiresAt.delete(key); return 1; }
    if (cmd === 'LPUSH') { queue.push(JSON.parse(rest[0])); return queue.length; }
    throw new Error(`unexpected ${cmd}`);
  };
  return { redis, queue, store, commands, clock, expiresAt };
}

const HOUR = 60 * 60_000;
const storyAt = (nowMs, prefix = 'story') => STORY.map((item, i) => ({
  ...item,
  link: `https://example.com/${prefix}-${i}`,
  published_at: new Date(nowMs - (10 + i) * 60_000).toISOString(),
}));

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

  it('queues and claims nothing when the install has no notification worker (#12779)', async (t) => {
    const before = process.env.RELAY_NOTIFICATIONS_ENABLED;
    t.after(() => {
      if (before === undefined) delete process.env.RELAY_NOTIFICATIONS_ENABLED;
      else process.env.RELAY_NOTIFICATIONS_ENABLED = before;
    });
    const { redis, queue, store } = fakeRedis();
    const finding = { findingId: 'f1', findingType: 'convergence', edition: 'full', title: 'Source Convergence', description: 'x', confidence: 0.9, severity: 'critical', detectedAt: NOW, memberLinks: ['a', 'b'] };
    const failed = [];
    process.env.RELAY_NOTIFICATIONS_ENABLED = 'false';
    assert.equal(await publishNewFindings([{ ...finding }], redis, failed), 0);
    assert.deepEqual([queue, failed], [[], []]);
    assert.ok(![...store.values()].includes('pending'));
    process.env.RELAY_NOTIFICATIONS_ENABLED = 'true';
    assert.equal(await publishNewFindings([{ ...finding }], redis, failed), 1);
  });

  it('a finding that strengthens to critical in its bucket is queued again under the same id', async () => {
    const { redis, queue } = fakeRedis();
    const base = { findingId: 'f1', findingType: 'velocity_spike', edition: 'full', title: 'News Velocity Spike', description: 'x', confidence: 0.8, severity: 'high', detectedAt: NOW, memberLinks: [] };
    assert.equal(await publishNewFindings([{ ...base }], redis), 1);
    assert.equal(await publishNewFindings([{ ...base }], redis), 0);
    assert.equal(await publishNewFindings([{ ...base, confidence: 0.95, severity: 'critical' }], redis), 1);
    assert.deepEqual(queue.map((e) => [e.severity, e.payload.coalesceKey]), [['high', 'f1'], ['critical', 'f1']]);
  });

  it('a finding that weakens, or flips back to a severity it already passed, is not queued again', async () => {
    const { redis, queue, clock } = fakeRedis();
    const base = { findingId: 'f1', findingType: 'military_surge', edition: 'full', title: 'Military Airlift Surge', description: 'x', confidence: 0.9, detectedAt: NOW, memberLinks: [] };
    // Each step is an hour apart, past the relay's 30-minute dedup.
    const at = (n, severity) => { clock.nowMs = NOW + n * HOUR; return { ...base, severity, detectedAt: clock.nowMs }; };
    assert.equal(await publishNewFindings([at(0, 'critical')], redis), 1);
    assert.equal(await publishNewFindings([at(1, 'high')], redis), 0);
    assert.equal(await publishNewFindings([at(2, 'medium')], redis), 0);

    assert.equal(await publishNewFindings([{ ...at(3, 'medium'), findingId: 'f2' }], redis), 1);
    assert.equal(await publishNewFindings([{ ...at(4, 'high'), findingId: 'f2' }], redis), 1);
    assert.equal(await publishNewFindings([{ ...at(5, 'medium'), findingId: 'f2' }], redis), 0);
    assert.equal(await publishNewFindings([{ ...at(6, 'high'), findingId: 'f2' }], redis), 0);
    assert.deepEqual(queue.map((e) => `${e.payload.findingId}:${e.severity}`), ['f1:critical', 'f2:medium', 'f2:high']);
  });

  it('a pending claim at a higher severity holds back a lower one, and is left pending', async () => {
    const { redis, queue, store } = fakeRedis();
    const pendingKey = 'correlation:findings:seen:v1:full:f1:critical';
    store.set(pendingKey, 'pending');
    const finding = { findingId: 'f1', findingType: 'military_surge', edition: 'full', title: 'Military Airlift Surge', description: 'x', confidence: 0.9, severity: 'medium', detectedAt: NOW + 2 * 24 * HOUR, memberLinks: [] };
    assert.equal(await publishNewFindings([finding], redis), 0);
    assert.equal(queue.length, 0);
    assert.equal(store.get(pendingKey), 'pending');
  });

  it('a lower severity keeps the higher claim alive, so it does not lapse and re-send', async () => {
    const { redis, queue, clock } = fakeRedis();
    const base = { findingId: 'f1', findingType: 'foreign_presence', edition: 'full', title: 'Foreign Military Presence', description: 'x', confidence: 0.9, memberLinks: [] };
    const at = (days, severity) => { clock.nowMs = NOW + days * 24 * HOUR; return { ...base, severity, detectedAt: clock.nowMs }; };
    assert.equal(await publishNewFindings([at(0, 'critical')], redis), 1);
    assert.equal(await publishNewFindings([at(2, 'medium')], redis), 0);
    // Past the 5-day seen TTL of the first claim.
    assert.equal(await publishNewFindings([at(6, 'medium')], redis), 0);
    assert.equal(queue.length, 1);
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

  it('a story still in the digest after its 6-hour bucket ends is not announced again', async () => {
    const start = NOW + 5 * HOUR + 55 * 60_000; // 15:55 UTC, five minutes before a bucket boundary
    const { redis, queue, store, clock } = fakeRedis(new Map(), { nowMs: start });
    for (let t = start; t <= start + 13 * HOUR; t += HOUR) {
      clock.nowMs = t;
      store.set('news:digest:v1:full:en', JSON.stringify(digestWith(storyAt(t), t)));
      await runTick(redis, { nowMs: t, editions: ['full'] });
    }
    assert.deepEqual(queue.map((e) => e.payload.findingType).sort(), ['convergence', 'triangulation']);
  });

  it('a story that keeps qualifying past the seen TTL is not announced again', async () => {
    const { redis, queue, store, clock } = fakeRedis(new Map(), { nowMs: NOW });
    for (let n = 0; n <= 6 * 24; n += 1) {
      const t = NOW + n * HOUR;
      clock.nowMs = t;
      const rolling = STORY.map((item, i) => ({ ...item, link: `https://example.com/rolling-${n + i}`, published_at: new Date(t - (10 + i) * 60_000).toISOString() }));
      store.set('news:digest:v1:full:en', JSON.stringify(digestWith(rolling, t)));
      await runTick(redis, { nowMs: t, editions: ['full'] });
    }
    assert.deepEqual(queue.map((e) => e.payload.findingType).sort(), ['convergence', 'triangulation']);
  });

  it('a velocity spike that stays high across bucket boundaries alerts once', async () => {
    const start = NOW + 5 * HOUR + 55 * 60_000;
    const { redis, queue, store, clock } = fakeRedis(new Map(), { nowMs: start });
    const surge = (t) => Object.keys(SOURCE_TYPES).slice(0, 8).map((source, i) => ({
      source, title: TITLE, link: `https://example.com/surge-${t}-${i}`, published_at: new Date(t - (5 + i) * 60_000).toISOString(),
    }));
    for (let t = start; t <= start + 7 * HOUR; t += HOUR) {
      clock.nowMs = t;
      store.set('news:digest:v1:full:en', JSON.stringify(digestWith(surge(t), t)));
      // keep it a spike every tick
      store.delete('correlation:findings:topic-history:v1:full');
      store.delete('correlation:findings:topic-history:v2:full');
      await runTick(redis, { nowMs: t, editions: ['full'] });
    }
    assert.equal(queue.filter((e) => e.payload.findingType === 'velocity_spike').length, 1);
  });

  it('a wire, gov and intel story with no recent article raises no triangulation', async () => {
    const old = STORY.map((item) => ({ ...item, published_at: new Date(NOW - 3 * 24 * HOUR).toISOString() }));
    const { redis, queue } = fakeRedis(new Map([['news:digest:v1:full:en', JSON.stringify(digestWith(old))]]));
    const tick = await runTick(redis, { nowMs: NOW, editions: ['full'] });
    assert.equal(tick.findings.filter((f) => f.findingType === 'triangulation').length, 0);
    assert.equal(queue.length, 0);
  });

  it('a finding claimed by a run that died before queueing it is published by a later tick', async () => {
    const { redis, queue, store, clock } = fakeRedis(new Map([['news:digest:v1:full:en', JSON.stringify(digestWith(STORY))]]));
    let claims = 0;
    const dyingAfterClaim = async (cmd) => {
      if (claims > 0) throw new Error('process killed');
      const reply = await redis(cmd);
      if (cmd[0] === 'SET' && cmd.includes('NX') && reply === 'OK') claims += 1;
      return reply;
    };
    await assert.rejects(runTick(dyingAfterClaim, { nowMs: NOW, editions: ['full'] }));
    assert.equal(queue.length, 0);
    clock.nowMs = NOW + 5 * 60_000;
    store.set('news:digest:v1:full:en', JSON.stringify(digestWith(storyAt(clock.nowMs, 'story'), clock.nowMs)));
    await runTick(redis, { nowMs: clock.nowMs, editions: ['full'] });
    assert.deepEqual(queue.map((e) => e.payload.findingType).sort(), ['convergence', 'triangulation']);
  });

  it('a rerun costs a few Redis round trips per edition, however many articles a story has', async () => {
    const big = Array.from({ length: 40 }, (_, i) => ({
      ...STORY[i % STORY.length], link: `https://example.com/big-${i}`, published_at: new Date(NOW - (5 + (i % 30)) * 60_000).toISOString(),
    }));
    const { redis, commands, clock } = fakeRedis(new Map([['news:digest:v1:full:en', JSON.stringify(digestWith(big))]]));
    await runTick(redis, { nowMs: NOW, editions: ['full'] });
    commands.length = 0;
    clock.nowMs = NOW + 5 * 60_000;
    await runTick(redis, { nowMs: clock.nowMs, editions: ['full'] });
    assert.ok(commands.length <= 9, `rerun used ${commands.length} commands: ${commands.join(',')}`);
  });

  it('starts no edition once the fetch deadline is too close to finish one', async () => {
    const { redis, commands } = fakeRedis(new Map([['news:digest:v1:full:en', JSON.stringify(digestWith(STORY))]]));
    const tick = await runTick(redis, { nowMs: NOW, editions: ['full', 'tech'], deadlineAtMs: Date.now() + 1_000 });
    assert.equal(tick.editionsEvaluated, 0);
    assert.equal(commands.length, 0);
  });

  it('does not count a digest with no articles as evaluated or write it into the baseline', async () => {
    const { redis, store } = fakeRedis(new Map([['news:digest:v1:full:en', JSON.stringify({ generatedAt: new Date(NOW).toISOString(), categories: {} })]]));
    const tick = await runTick(redis, { nowMs: NOW, editions: ['full'] });
    assert.equal(tick.editionsEvaluated, 0);
    assert.equal(store.has('correlation:findings:topic-history:v1:full'), false);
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

describe('topic history storage', () => {
  const PLAIN = 'correlation:findings:topic-history:v1:full';
  const COMPACT = 'correlation:findings:topic-history:v2:full';
  const DIGEST = 'news:digest:v1:full:en';
  const TICK = 5 * 60_000;
  const surge = Object.keys(SOURCE_TYPES).slice(0, 8).map((source, i) => ({
    source, title: TITLE, link: `https://example.com/surge-${i}`, published_at: new Date(NOW - (5 + i) * 60_000).toISOString(),
  }));
  // Ticks land a few hundred ms apart from the five-minute mark, as the cron's do.
  const series = (count, velocityAt, endMs = NOW - TICK) => Array.from({ length: count }, (_, i) => {
    const back = count - 1 - i;
    return { timestamp: endMs - back * TICK + (back === 0 ? 0 : (back * 7919) % 900), velocity: velocityAt(i) };
  });
  const plainJson = (history) => JSON.stringify(serializeTopicHistory(history));
  // Topics the surge raises, at a level that makes it no spike.
  const busy = (endMs) => new Map(['iran', 'missile', 'strike', 'gulf', 'shipping'].map((t) => [t, series(300, () => 50, endMs)]));
  const spikes = (tick) => tick.findings.filter((f) => f.findingType === 'velocity_spike');
  const TTL_MS = 8 * 24 * HOUR;
  // `plainWrittenAt` sets the plain copy's remaining life, as its last SET would have.
  const withSurge = (entries, plainWrittenAt = NOW - TICK) => {
    const writes = [];
    const fake = fakeRedis(new Map([[DIGEST, JSON.stringify(digestWith([...STORY, ...surge]))], ...entries]));
    fake.expiresAt.set(PLAIN, plainWrittenAt + TTL_MS);
    const redis = async (command) => {
      if (command[0] === 'SET' && command[1].includes('topic-history')) writes.push(command[1]);
      return fake.redis(command);
    };
    return { ...fake, redis, writes };
  };

  it('round-trips full, late, irregular and gapped topics exactly', () => {
    const full = series(300, (i) => (i % 7) * 1.25);
    const history = new Map([
      ['full', full],
      ['late', full.slice(120)],
      ['gapped', full.filter((_, i) => i % 5 !== 2)],
      ['one point', [full[40]]],
      ['off the shared ticks', [{ timestamp: full[3].timestamp + 17, velocity: 2 }]],
      ['times', full.slice(10, 20)],
      ['quiet', full.map((p) => ({ ...p, velocity: 0 }))],
      ['empty', []],
    ]);
    assert.deepEqual(parseTopicHistory(encodeTopicHistory(history)), parseTopicHistory(plainJson(history)));
    assert.deepEqual([...parseTopicHistory(encodeTopicHistory(history)).keys()], ['full', 'late', 'gapped', 'one point', 'off the shared ticks', 'times']);
    assert.equal(parseTopicHistory(encodeTopicHistory(new Map())).size, 0);
  });

  it('a normal tick moves at least 20x fewer history bytes than the plain format', async () => {
    const history = new Map(Array.from({ length: 20 }, (_, t) => [`topic ${t}`, series(2016, (i) => ((i >> 5) * (t + 3)) % 11)]));
    const plainBytes = plainJson(history).length;
    const { redis } = withSurge([[PLAIN, plainJson(history)], [COMPACT, encodeTopicHistory(history)]]);
    const moved = { GET: 0, SET: 0 };
    const metered = async (command) => {
      const reply = await redis(command);
      if (command[0] in moved && command[1].includes('topic-history')) moved[command[0]] += command[0] === 'GET' ? (reply?.length ?? 0) : command[2].length;
      return reply;
    };
    await runTick(metered, { nowMs: NOW, editions: ['full'] });
    assert.ok(moved.GET > 0 && moved.GET * 20 < plainBytes, `read ${moved.GET} of ${plainBytes}`);
    assert.ok(moved.SET > 0 && moved.SET * 20 < plainBytes, `wrote ${moved.SET} of ${plainBytes}`);
  });

  it('raises the same findings and stores the same history from either format', async () => {
    // A quarter of the surge's score, so it spikes against a real baseline.
    const history = new Map([['iran', series(2016, (i) => i % 2)], ['tariff', series(90, () => 3)]]);
    const results = [];
    for (const entries of [[[PLAIN, plainJson(history)]], [[COMPACT, encodeTopicHistory(history)]]]) {
      const { redis, store } = withSurge(entries);
      const tick = await runTick(redis, { nowMs: NOW, editions: ['full'] });
      results.push({ findings: tick.findings, published: tick.published, history: parseTopicHistory(store.get(COMPACT)) });
    }
    assert.ok(spikes({ findings: results[0].findings }).some((f) => /baseline \(/.test(f.description)));
    assert.deepEqual(results[1], results[0]);
    assert.equal(results[0].history.get('tariff').length, 91);
  });

  it('refreshes the plain copy an older build reads once per UTC day', async () => {
    const { redis, store, writes, clock } = withSurge([[PLAIN, plainJson(busy())]]);
    const midnight = Date.parse('2026-12-03T00:00:00.000Z');
    const at = async (nowMs) => {
      writes.length = 0;
      clock.nowMs = nowMs;
      store.set(DIGEST, JSON.stringify(digestWith([...STORY, ...surge], nowMs)));
      await runTick(redis, { nowMs, editions: ['full'] });
      return [...writes];
    };
    assert.deepEqual(await at(NOW), [COMPACT]);
    assert.deepEqual(await at(NOW + TICK), [COMPACT]);
    assert.deepEqual(await at(midnight + TICK), [PLAIN, COMPACT]);
    assert.equal(JSON.parse(store.get(PLAIN)).iran.length, 303);
    assert.deepEqual(parseTopicHistory(store.get(PLAIN)), parseTopicHistory(store.get(COMPACT)));
    assert.deepEqual(await at(midnight + 2 * TICK), [COMPACT]);
  });

  it('retries the daily copy when writing it failed', async () => {
    const yesterday = NOW - 24 * HOUR;
    const { redis, writes } = withSurge([[COMPACT, encodeTopicHistory(busy(yesterday + HOUR))]]);
    await assert.rejects(runTick(async (command) => {
      if (command[0] === 'SET' && command[1] === PLAIN) throw new Error('timeout');
      return redis(command);
    }, { nowMs: NOW, editions: ['full'] }), /timeout/);
    assert.deepEqual(writes, []);
    await runTick(redis, { nowMs: NOW + TICK, editions: ['full'] });
    assert.deepEqual(writes, [PLAIN, COMPACT]);
  });

  const good = encodeTopicHistory(busy());
  const damaged = {
    truncated: good.slice(0, good.length / 2),
    'last bytes lost': good.slice(0, -8),
    'one byte changed': `${good.slice(0, 200)}${good[200] === 'A' ? 'B' : 'A'}${good.slice(201)}`,
    'empty string': '',
    'prefix only': 'gz64:',
    'wrong shape': encodeGzipPayload('{"a":1}'),
    'points past the timestamps': encodeGzipPayload(JSON.stringify({ gaps: [NOW], topics: [['iran', 0, [1, 2]]] })),
  };
  for (const [name, value] of Object.entries(damaged)) {
    it(`a damaged compact value (${name}) is replaced from the plain copy`, async () => {
      const copy = busy(NOW - 20 * HOUR);
      const { redis, store } = withSurge([[COMPACT, value], [PLAIN, plainJson(copy)]]);
      const tick = await runTick(redis, { nowMs: NOW, editions: ['full'] });
      assert.equal(spikes(tick).length, 0);
      assert.equal(parseTopicHistory(store.get(COMPACT)).get('iran').length, 301);
    });

    it(`a damaged compact value (${name}) with no copy raises no false spike and is left alone`, async () => {
      const { redis, writes } = withSurge([[COMPACT, value]]);
      const tick = await runTick(redis, { nowMs: NOW, editions: ['full'] });
      assert.deepEqual(writes, []);
      assert.equal(spikes(tick).length, 0);
      assert.ok(tick.findings.some((f) => f.findingType === 'convergence'), 'the other detectors still run');
    });
  }

  it('a damaged plain value with no compact one is left alone', async () => {
    const plain = plainJson(busy());
    for (const value of [plain.slice(0, plain.length / 2), '[]', 'null']) {
      const { redis, writes } = withSurge([[PLAIN, value]]);
      const tick = await runTick(redis, { nowMs: NOW, editions: ['full'] });
      assert.deepEqual(writes, []);
      assert.equal(spikes(tick).length, 0);
    }
  });

  it('starts a history when neither key exists, in the shape the live client reports a missing key', async () => {
    const { redis, writes } = withSurge([]);
    await runTick(async (command) => (await redis(command)) ?? { result: null }, { nowMs: NOW, editions: ['full'] });
    assert.deepEqual(writes, [PLAIN, COMPACT]);
  });

  it('a history read that fails writes nothing, whichever key it was', async () => {
    for (const [down, entries] of [[COMPACT, [[COMPACT, good], [PLAIN, plainJson(busy())]]], [PLAIN, [[COMPACT, damaged.truncated], [PLAIN, plainJson(busy())]]]]) {
      const { redis, writes, queue } = withSurge(entries);
      await assert.rejects(runTick(async (command) => {
        if (command[0] === 'GET' && command[1] === down) throw new Error('timed out');
        return redis(command);
      }, { nowMs: NOW, editions: ['full'] }), /timed out/);
      assert.deepEqual(writes, []);
      assert.equal(queue.length, 0);
    }
  });

  it('keeps every sample from both keys after a short rollback across midnight', async () => {
    const now = Date.parse('2026-12-03T00:05:00.000Z');
    const every = (stepMs, fromMs, toMs, velocity) => {
      const points = [];
      for (let t = fromMs; t <= toMs; t += stepMs) points.push({ timestamp: t, velocity });
      return points;
    };
    const at = (time) => Date.parse(`2026-12-02T${time}:00.000Z`);
    // The daily copy ends at 00:00, v2 ran on to 23:00 (quiet), and the older
    // build then added busy samples to the plain copy until 23:55.
    const quiet = every(HOUR, at('00:00') - 2 * HOUR, at('23:00'), 0.05);
    const rolledBack = every(TICK, at('23:05'), at('23:55'), 50);
    const topics = ['iran', 'missile', 'strike', 'gulf', 'shipping'];
    const both = (points) => new Map(topics.map((t) => [t, points]));
    const plain = plainJson(both([...quiet.filter((p) => p.timestamp <= at('00:00')), ...rolledBack]));
    const { redis, store, clock } = withSurge([[COMPACT, encodeTopicHistory(both(quiet))], [PLAIN, plain]], at('23:55') + 8_000);
    clock.nowMs = now;
    store.set(DIGEST, JSON.stringify(digestWith([...STORY, ...surge], now)));
    const tick = await runTick(redis, { nowMs: now, editions: ['full'] });
    assert.deepEqual(spikes(tick).map((f) => f.description), []);
    for (const key of [PLAIN, COMPACT]) {
      assert.deepEqual(parseTopicHistory(store.get(key)).get('iran').slice(0, -1), [...quiet, ...rolledBack], key);
    }
  });

  it('does not fetch the plain copy when this build wrote it last, however slow that run was', async () => {
    const gets = [];
    const { redis, store, writes, clock } = withSurge([[COMPACT, encodeTopicHistory(busy())], [PLAIN, plainJson(busy())]], NOW - TICK + 90_000);
    const watched = async (command) => {
      if (command[0] === 'GET' && command[1] === PLAIN) gets.push(new Date(clock.nowMs).toISOString());
      if (command[0] === 'SET' && command[1] === PLAIN) clock.nowMs += 90_000; // the copy lands late in its run
      return redis(command);
    };
    for (const nowMs of [NOW, NOW + TICK, NOW + 14 * HOUR, NOW + 14 * HOUR + TICK]) {
      clock.nowMs = nowMs;
      store.set(DIGEST, JSON.stringify(digestWith([...STORY, ...surge], nowMs)));
      const tick = await runTick(watched, { nowMs, editions: ['full'] });
      assert.equal(tick.editionsEvaluated, 1);
    }
    assert.deepEqual(writes, [COMPACT, COMPACT, PLAIN, COMPACT, COMPACT], 'the third tick writes the daily copy');
    assert.deepEqual(gets, []);
  });

  it('rejects a plain value with any invalid point rather than keeping part of it', () => {
    for (const value of ['{"iran":[[null,3]]}', `{"iran":[[${NOW},3],[${NOW}]]}`, `{"iran":[[${NOW},3]],"gulf":7}`, `{"iran":[[${NOW},"3"]]}`]) {
      assert.equal(parseTopicHistory(value), null, value);
    }
    assert.equal(parseTopicHistory('{}').size, 0);
  });

  it('starts again from a readable empty history when the other key is damaged', async () => {
    const empty = new Map();
    for (const entries of [[[COMPACT, damaged.truncated], [PLAIN, '{}']], [[COMPACT, encodeTopicHistory(empty)], [PLAIN, '{"iran":[[']]]) {
      const { redis, store } = withSurge(entries);
      await runTick(redis, { nowMs: NOW, editions: ['full'] });
      assert.equal(parseTopicHistory(store.get(COMPACT)).get('iran').length, 1);
      assert.equal(parseTopicHistory(store.get(PLAIN)).get('iran').length, 1);
    }
  });

  it('after a rollback longer than a day, takes the plain history the older build kept', async () => {
    const { redis, store } = withSurge([
      [COMPACT, encodeTopicHistory(busy(NOW - 7.5 * 24 * HOUR))],
      [PLAIN, plainJson(busy())],
    ]);
    const tick = await runTick(redis, { nowMs: NOW, editions: ['full'] });
    assert.equal(spikes(tick).length, 0);
    assert.equal(parseTopicHistory(store.get(COMPACT)).get('iran').length, 301);
  });
});

// Al Udeid (Qatar): a middle-east theater base inside the Persian Gulf region,
// where US aircraft are away from home.
const AL_UDEID = { lat: 25.2793, lon: 51.5224 };
const RAMSTEIN = { lat: 49.4369, lon: 7.6003 };

// Shaped like the seeded snapshot: the provider is on `sourceMeta.source` and
// the snapshot names its coverage.
function flightsAt(fetchedAt, { count = 6, at = AL_UDEID, aircraftType = 'transport', operator = 'usaf', source = 'adsb.lol', coverage = 'global', idPrefix = 'ae' } = {}) {
  return {
    fetchedAt,
    coverage,
    flights: Array.from({ length: count }, (_, i) => ({
      id: `${idPrefix}${i}`,
      callsign: `RCH${100 + i}`,
      aircraftType,
      aircraftModel: 'C-17',
      operator,
      lat: at.lat + i * 0.01,
      lon: at.lon,
      sourceMeta: { source },
    })),
  };
}

// Snapshots the producer already counted, in a theater other than the one a
// test surges in, spread over more than a day so the system is past its
// warm-up.
const WARM_SPACING = 5 * HOUR;
const warmTimes = (nowMs, snapshots = 6) => Array.from({ length: snapshots }, (_, i) => nowMs - (i + 1) * WARM_SPACING);
function warmHistory(nowMs, snapshots = 6, theaterId = 'europe-west') {
  const rows = warmTimes(nowMs, snapshots).map((t) => [t, 1, 0, 0, 1]);
  return JSON.stringify({ fetchedAt: nowMs - HOUR, recordedAt: nowMs - HOUR, theaters: { [theaterId]: rows } });
}

describe('seed-intelligence-findings military', () => {
  it('raises a surge and a foreign presence for the full edition, once per snapshot', async () => {
    const { redis, queue, store, clock } = fakeRedis(new Map([
      [MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 60_000))],
      [MILITARY_HISTORY_KEY, warmHistory(NOW)],
    ]), { nowMs: NOW });
    const first = await runTick(redis, { nowMs: NOW, editions: [] });
    assert.equal(first.militaryEvaluated, true);
    assert.deepEqual(queue.map((e) => e.payload.findingType).sort(), ['foreign_presence', 'military_surge']);
    const surge = queue.find((e) => e.payload.findingType === 'military_surge');
    const presence = queue.find((e) => e.payload.findingType === 'foreign_presence');
    for (const event of queue) {
      assert.equal(event.eventType, 'intelligence_finding');
      assert.equal(event.variant, 'full');
      assert.equal(event.userId, undefined);
    }
    assert.match(surge.payload.title, /Military Airlift Surge - Middle East/);
    // Middle East had no flights in the six counted snapshots, so its baseline
    // is the engine's floor of 2 transports: 6 is 3x.
    assert.equal(surge.severity, 'high');
    assert.equal(surge.payload.countryCode, undefined);
    assert.match(presence.payload.title, /USA Military in Persian Gulf/);
    assert.equal(presence.severity, 'high');
    assert.equal(presence.payload.countryCode, 'US');

    const stored = JSON.parse(store.get(MILITARY_HISTORY_KEY));
    assert.equal(stored.fetchedAt, NOW - 60_000);
    const middleEast = stored.theaters['middle-east'];
    assert.equal(middleEast.length, 7);
    assert.deepEqual(middleEast.at(-1), [NOW, 6, 0, 0, 6]);
    assert.ok(middleEast.slice(0, -1).every(([, ...counts]) => counts.every((c) => c === 0)), 'snapshots it had no flights in count as zero');

    clock.nowMs = NOW + 5 * 60_000;
    const rerun = await runTick(redis, { nowMs: clock.nowMs, editions: [] });
    assert.equal(rerun.published, 0);
    assert.equal(rerun.findings.length, 2);
    assert.equal(queue.length, 2);
    assert.equal(JSON.parse(store.get(MILITARY_HISTORY_KEY)).theaters['middle-east'].length, 7, 'the same snapshot is counted once');
  });

  it('a snapshot that outlives a tick keeps the severity it was first raised with', async () => {
    // The oldest sample leaves the 48 h window before the rerun; the rerun must
    // not fall back to the default baseline because of it.
    // Six counted snapshots is exactly the warm-up, so dropping the oldest
    // would also mute the surge on the rerun.
    const sampleTimes = [NOW - HOUR, NOW - 2 * HOUR, NOW - 3 * HOUR, NOW - 4 * HOUR, NOW - 5 * HOUR, NOW - 48 * HOUR + 60_000];
    const theaters = { 'middle-east': sampleTimes.map((t) => [t, 1, 0, 0, 1]) };
    const { redis, queue, clock } = fakeRedis(new Map([
      [MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 60_000, { count: 8 }))],
      [MILITARY_HISTORY_KEY, JSON.stringify({ fetchedAt: NOW - HOUR, recordedAt: NOW - HOUR, theaters })],
    ]), { nowMs: NOW });
    const severities = (tick) => tick.findings.map((f) => `${f.findingType}:${f.severity}`).sort();
    const first = await runTick(redis, { nowMs: NOW, editions: [] });
    assert.ok(severities(first).includes('military_surge:critical'), severities(first).join());
    clock.nowMs = NOW + 5 * 60_000;
    const rerun = await runTick(redis, { nowMs: clock.nowMs, editions: [] });
    assert.deepEqual(severities(rerun), severities(first));
    assert.equal(rerun.published, 0);
    assert.equal(queue.length, first.published);
  });

  it('a regional snapshot raises no surge and stays out of the baseline, but still raises foreign presence', async () => {
    const sampleTimes = warmTimes(NOW);
    const history = JSON.stringify({ fetchedAt: NOW - HOUR, recordedAt: NOW - HOUR, theaters: { 'middle-east': sampleTimes.map((t) => [t, 1, 0, 0, 1]) } });
    const { redis, store } = fakeRedis(new Map([
      [MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 60_000, { count: 8, coverage: 'regional' }))],
      [MILITARY_HISTORY_KEY, history],
    ]), { nowMs: NOW });
    const tick = await runTick(redis, { nowMs: NOW, editions: [] });
    assert.deepEqual(tick.findings.map((f) => f.findingType), ['foreign_presence']);
    assert.equal(store.get(MILITARY_HISTORY_KEY), history, 'a regional snapshot is not counted');
  });

  it('raises no surge until the producer has counted enough snapshots, then takes a busy theater as its own baseline', async () => {
    const { redis, queue, store, clock } = fakeRedis(new Map(), { nowMs: NOW });
    let last;
    // Every 3 hours: the sixth snapshot is counted at 15 h, and the counted
    // snapshots first span a day at 24 h, by which point the busy theater is
    // its own baseline.
    for (let n = 0; n < 10; n += 1) {
      const t = NOW + n * 3 * HOUR;
      clock.nowMs = t;
      store.set(MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(t - 60_000)));
      last = await runTick(redis, { nowMs: t, editions: [] });
    }
    assert.deepEqual(queue.map((e) => e.payload.findingType), ['foreign_presence']);
    assert.deepEqual(last.findings.map((f) => f.findingType), ['foreign_presence']);
  });

  it('a lost history raises no surge, even for a theater far above the default baseline', async () => {
    const { redis, queue, store } = fakeRedis(new Map([[MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 60_000, { count: 12 }))]]), { nowMs: NOW });
    const tick = await runTick(redis, { nowMs: NOW, editions: [] });
    assert.equal(tick.militaryEvaluated, true);
    assert.deepEqual(queue.map((e) => e.payload.findingType), ['foreign_presence']);
    assert.deepEqual(JSON.parse(store.get(MILITARY_HISTORY_KEY)).theaters['middle-east'], [[NOW, 12, 0, 0, 12]], 'the snapshot still counts toward the warm-up');
  });

  it('once warmed up, a theater with no flights on record surges when aircraft arrive', async () => {
    const { redis, queue } = fakeRedis(new Map([
      [MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 60_000, { count: 8 }))],
      [MILITARY_HISTORY_KEY, warmHistory(NOW)],
    ]), { nowMs: NOW });
    await runTick(redis, { nowMs: NOW, editions: [] });
    assert.deepEqual(queue.map((e) => e.payload.findingType).sort(), ['foreign_presence', 'military_surge']);
  });

  it('snapshots older than the 48 h window do not count toward the warm-up', async () => {
    // The flights seeder was down for two days; the history key outlives that.
    const { redis, queue } = fakeRedis(new Map([
      [MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 60_000, { count: 12 }))],
      [MILITARY_HISTORY_KEY, warmHistory(NOW - 49 * HOUR)],
    ]), { nowMs: NOW });
    await runTick(redis, { nowMs: NOW, editions: [] });
    assert.deepEqual(queue.map((e) => e.payload.findingType), ['foreign_presence']);
  });

  it('counts snapshots, not samples: three busy theaters over two snapshots are not a baseline', async () => {
    const rows = [[NOW - 2 * HOUR, 9, 0, 0, 9], [NOW - HOUR, 9, 0, 0, 9]];
    const { redis, queue } = fakeRedis(new Map([
      [MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 60_000, { count: 12 }))],
      [MILITARY_HISTORY_KEY, JSON.stringify({ fetchedAt: NOW - HOUR, recordedAt: NOW - HOUR, theaters: { 'europe-west': rows, 'europe-east': rows, 'pacific-west': rows } })],
    ]), { nowMs: NOW });
    await runTick(redis, { nowMs: NOW, editions: [] });
    assert.deepEqual(queue.map((e) => e.payload.findingType), ['foreign_presence']);
  });

  it('a theater with flights in only some counted snapshots is judged on all of them, not the default baseline', async () => {
    const times = warmTimes(NOW);
    const { redis, queue } = fakeRedis(new Map([
      [MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 60_000, { count: 10 }))],
      [MILITARY_HISTORY_KEY, JSON.stringify({ fetchedAt: NOW - HOUR, recordedAt: NOW - HOUR, theaters: {
        'europe-west': times.map((t) => [t, 1, 0, 0, 1]),
        // 10 transports in three of the six snapshots, none in the others.
        'middle-east': times.slice(0, 3).map((t) => [t, 10, 0, 0, 10]),
      } })],
    ]), { nowMs: NOW });
    await runTick(redis, { nowMs: NOW, editions: [] });
    assert.deepEqual(queue.map((e) => e.payload.findingType), ['foreign_presence']);
  });

  it('a snapshot with flights in no theater still counts toward the warm-up, as zero activity', async () => {
    const { redis, queue, store, clock } = fakeRedis(new Map([
      // Brasilia, outside every surge theater.
      [MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 60_000, { count: 2, at: { lat: -15.8, lon: -47.9 } }))],
      [MILITARY_HISTORY_KEY, warmHistory(NOW, 5)],
    ]), { nowMs: NOW });
    await runTick(redis, { nowMs: NOW, editions: [] });
    const stored = JSON.parse(store.get(MILITARY_HISTORY_KEY));
    assert.deepEqual(stored.theaters['middle-east'].at(-1), [NOW, 0, 0, 0, 0]);

    clock.nowMs = NOW + 10 * 60_000;
    store.set(MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(clock.nowMs - 60_000, { count: 8 })));
    await runTick(redis, { nowMs: clock.nowMs, editions: [] });
    assert.ok(queue.some((e) => e.payload.findingType === 'military_surge'), 'the sixth counted snapshot opens the warm-up');
  });

  it('five counted snapshots are one short of the warm-up, on the first check and on the rerun', async () => {
    const { redis, queue, clock } = fakeRedis(new Map([
      [MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 60_000, { count: 8 }))],
      [MILITARY_HISTORY_KEY, warmHistory(NOW, 5)],
    ]), { nowMs: NOW });
    await runTick(redis, { nowMs: NOW, editions: [] });
    clock.nowMs = NOW + 5 * 60_000;
    const rerun = await runTick(redis, { nowMs: clock.nowMs, editions: [] });
    assert.deepEqual(rerun.findings.map((f) => f.findingType), ['foreign_presence']);
    assert.deepEqual(queue.map((e) => e.payload.findingType), ['foreign_presence']);
  });

  it('a concentration that was seen gone for over 2 h and came back is announced again, even inside the same 6-hour bucket', async () => {
    const { redis, queue, store, clock } = fakeRedis(new Map(), { nowMs: NOW });
    const tick = async (t, flights) => {
      clock.nowMs = t;
      store.set(MILITARY_FLIGHTS_KEY, JSON.stringify(flights));
      await runTick(redis, { nowMs: t, editions: [] });
    };
    // 06:10 and 09:00 UTC fall in the same 06:00-12:00 bucket.
    const start = NOW - 3 * HOUR - 50 * 60_000;
    assert.equal(findingIdFor('x', 'y', start), findingIdFor('x', 'y', NOW - HOUR));
    await tick(start, flightsAt(start, { count: 3, aircraftType: 'fighter' }));
    // Fresh snapshots every 10 minutes show it gone for 2 h 40 min.
    for (let t = start + 10 * 60_000; t < NOW - HOUR; t += 10 * 60_000) {
      await tick(t, flightsAt(t, { count: 1, aircraftType: 'other', at: RAMSTEIN }));
    }
    await tick(NOW - HOUR, flightsAt(NOW - HOUR, { count: 3, aircraftType: 'fighter' }));
    const presences = queue.filter((e) => e.payload.findingType === 'foreign_presence');
    assert.equal(presences.length, 2);
    assert.notEqual(presences[0].payload.findingId, presences[1].payload.findingId);
  });

  it('keeps a broadcast callsign to ADS-B characters before it reaches an alert', async () => {
    const snapshot = flightsAt(NOW - 60_000, { count: 8 });
    snapshot.flights[0].callsign = 'goo.gl/x <b>';
    const { redis } = fakeRedis(new Map([[MILITARY_FLIGHTS_KEY, JSON.stringify(snapshot)]]), { nowMs: NOW });
    const tick = await runTick(redis, { nowMs: NOW, editions: [] });
    const text = JSON.stringify(tick.findings);
    assert.ok(tick.findings.length > 0);
    assert.ok(text.includes('GOOGLXB'), 'the callsign keeps its letters and digits');
    assert.ok(!/goo\.gl|<b>/i.test(text), 'no link or markup survives');
  });

  it('a concentration out of sight for over 2 h behind stale snapshots is not announced again', async () => {
    const { redis, queue, store, clock } = fakeRedis(new Map(), { nowMs: NOW });
    const tick = async (t, flights) => {
      clock.nowMs = t;
      if (flights) store.set(MILITARY_FLIGHTS_KEY, JSON.stringify(flights));
      return runTick(redis, { nowMs: t, editions: [] });
    };
    for (let t = NOW; t <= NOW + 30 * 60_000; t += 5 * 60_000) await tick(t, flightsAt(t - 60_000));
    // The flights seeder stalls: its last snapshot goes stale and stays there.
    const stallEnd = NOW + 30 * 60_000 + 2 * HOUR + 30 * 60_000;
    let skipped = 0;
    for (let t = NOW + 35 * 60_000; t < stallEnd; t += 5 * 60_000) {
      if (!(await tick(t)).militaryEvaluated) skipped += 1;
    }
    assert.ok(skipped * 5 * 60_000 > 2 * HOUR, 'the snapshot was stale for over 2 h of ticks');
    await tick(stallEnd, flightsAt(stallEnd - 60_000));
    assert.equal(queue.filter((e) => e.payload.findingType === 'foreign_presence').length, 1);
  });

  it('a surge out of sight for over 2 h behind regional snapshots is not announced again', async () => {
    const { redis, queue, store, clock } = fakeRedis(new Map([[MILITARY_HISTORY_KEY, warmHistory(NOW)]]), { nowMs: NOW });
    const tick = async (t, coverage) => {
      clock.nowMs = t;
      store.set(MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(t - 60_000, { count: 8, coverage })));
      await runTick(redis, { nowMs: t, editions: [] });
    };
    await tick(NOW, 'global');
    for (let t = NOW + 5 * 60_000; t < NOW + 2 * HOUR + 15 * 60_000; t += 5 * 60_000) await tick(t, 'regional');
    await tick(NOW + 2 * HOUR + 15 * 60_000, 'global');
    assert.equal(queue.filter((e) => e.payload.findingType === 'military_surge').length, 1);
  });

  it('a failure in the military check leaves the news findings of the tick intact', async () => {
    const { redis: base, queue } = fakeRedis(new Map([['news:digest:v1:full:en', JSON.stringify(digestWith(STORY))]]), { nowMs: NOW });
    const redis = async (command) => {
      if (command[0] === 'GET' && command[1] === MILITARY_FLIGHTS_KEY) throw new Error('redis timeout');
      return base(command);
    };
    const tick = await runTick(redis, { nowMs: NOW, editions: ['full'] });
    assert.equal(tick.editionsEvaluated, 1);
    assert.equal(tick.militaryEvaluated, false);
    assert.ok(tick.published > 0);
    assert.ok(queue.length > 0);
  });

  it('a military finding that failed to queue keeps its snapshot out of the baseline, and the next tick queues it', async () => {
    const { redis: base, queue, store, clock } = fakeRedis(new Map([
      [MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 60_000))],
      [MILITARY_HISTORY_KEY, warmHistory(NOW)],
    ]), { nowMs: NOW });
    let failPush = true;
    const redis = async (command) => {
      if (command[0] === 'LPUSH' && failPush) throw new Error('queue down');
      return base(command);
    };
    const history = store.get(MILITARY_HISTORY_KEY);
    await runTick(redis, { nowMs: NOW, editions: [] });
    assert.equal(queue.length, 0);
    assert.equal(store.get(MILITARY_HISTORY_KEY), history);
    failPush = false;
    clock.nowMs = NOW + 5 * 60_000;
    await runTick(redis, { nowMs: clock.nowMs, editions: [] });
    assert.deepEqual(queue.map((e) => e.payload.findingType).sort(), ['foreign_presence', 'military_surge']);
  });

  it('half an hour of quiet snapshots is not yet a baseline: a normal ramp after it raises no surge', async () => {
    const { redis, queue, store, clock } = fakeRedis(new Map(), { nowMs: NOW });
    for (let n = 0; n < 7; n += 1) {
      const t = NOW + n * 5 * 60_000;
      clock.nowMs = t;
      store.set(MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(t - 60_000, { count: n < 6 ? 1 : 5, at: RAMSTEIN, operator: 'luftwaffe' })));
      await runTick(redis, { nowMs: t, editions: [] });
    }
    assert.equal(queue.filter((e) => e.payload.findingType === 'military_surge').length, 0);
  });

  it('keeps every counted snapshot of the 48 h window, past the engine\'s 200-sample cap, while every theater is busy', async () => {
    const { redis, store, clock } = fakeRedis(new Map(), { nowMs: NOW });
    const centers = THEATERS.map((t) => ({ lat: t.centerLat, lon: t.centerLon }));
    const ticks = 260;
    for (let n = 0; n < ticks; n += 1) {
      const t = NOW + n * 5 * 60_000;
      clock.nowMs = t;
      const flights = centers.flatMap((at, i) => flightsAt(t - 60_000, { count: 1, at, operator: 'other', idPrefix: `t${i}-` }).flights);
      store.set(MILITARY_FLIGHTS_KEY, JSON.stringify({ fetchedAt: t - 60_000, coverage: 'global', flights }));
      await runTick(redis, { nowMs: t, editions: [] });
    }
    const stored = JSON.parse(store.get(MILITARY_HISTORY_KEY));
    for (const { id } of THEATERS) {
      assert.equal(stored.theaters[id].length, ticks, id);
      assert.ok(stored.theaters[id].every(([, , , , total]) => total === 1), `${id} counts its own flight in every snapshot`);
    }
  });

  it('a concentration a regional feed cannot see is not counted as gone, and is not announced again', async () => {
    const { redis, queue, store, clock } = fakeRedis(new Map(), { nowMs: NOW });
    const tick = async (t, flights) => {
      clock.nowMs = t;
      store.set(MILITARY_FLIGHTS_KEY, JSON.stringify(flights));
      await runTick(redis, { nowMs: t, editions: [] });
    };
    await tick(NOW, flightsAt(NOW - 60_000));
    // Regional-only snapshots for 2 h 15 min, with aircraft elsewhere only.
    const end = NOW + 2 * HOUR + 15 * 60_000;
    for (let t = NOW + 5 * 60_000; t < end; t += 5 * 60_000) {
      await tick(t, flightsAt(t - 60_000, { count: 1, aircraftType: 'other', at: RAMSTEIN, coverage: 'regional' }));
    }
    await tick(end, flightsAt(end - 60_000));
    assert.equal(queue.filter((e) => e.payload.findingType === 'foreign_presence' && /Persian Gulf/.test(e.payload.title)).length, 1);
  });

  it('a day-old cluster of quiet snapshots is not a day of baseline after a coverage gap', async () => {
    // Six counted snapshots over 25 minutes, a day before global coverage returns.
    const rows = Array.from({ length: 6 }, (_, i) => [NOW - 24 * HOUR - 25 * 60_000 + i * 5 * 60_000, 1, 0, 0, 1]);
    const { redis, queue } = fakeRedis(new Map([
      [MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 60_000, { count: 6, at: RAMSTEIN, operator: 'luftwaffe' }))],
      [MILITARY_HISTORY_KEY, JSON.stringify({ fetchedAt: NOW - 24 * HOUR, recordedAt: NOW - 24 * HOUR, theaters: { 'europe-west': rows } })],
    ]), { nowMs: NOW });
    await runTick(redis, { nowMs: NOW, editions: [] });
    assert.equal(queue.filter((e) => e.payload.findingType === 'military_surge').length, 0);
  });

  it('checks nothing on a stale snapshot or on flights only OpenSky reported', async () => {
    const stale = fakeRedis(new Map([[MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW - 20 * 60_000))]]), { nowMs: NOW });
    assert.equal((await runTick(stale.redis, { nowMs: NOW, editions: [] })).militaryEvaluated, false);
    assert.equal(stale.queue.length, 0);

    const opensky = fakeRedis(new Map([[MILITARY_FLIGHTS_KEY, JSON.stringify(flightsAt(NOW, { source: 'opensky' }))]]), { nowMs: NOW });
    assert.equal((await runTick(opensky.redis, { nowMs: NOW, editions: [] })).militaryEvaluated, false);
    assert.equal(opensky.queue.length, 0);
    assert.equal(opensky.store.has(MILITARY_HISTORY_KEY), false);
  });
});
