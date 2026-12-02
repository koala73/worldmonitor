import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CLIENT_TOPIC_HISTORY_MAX_POINTS,
  analyzeCorrelationsCore,
  detectConvergence as clientConvergence,
  detectTriangulation as clientTriangulation,
  type StreamSnapshot,
} from '../src/services/analysis-core.ts';
import {
  TOPIC_HISTORY_MAX_POINTS,
  detectConvergence,
  detectTriangulation,
  detectVelocitySpikes,
  updateTopicVelocityHistory,
} from '../shared/correlation-findings-core.js';
import { extractTopics } from '../shared/market-alert-core.js';

const SOURCE_TYPES: Record<string, 'wire' | 'gov' | 'intel' | 'mainstream'> = {
  Reuters: 'wire',
  'State Dept': 'gov',
  Bellingcat: 'intel',
  BBC: 'mainstream',
};
const sourceType = (source: string) => SOURCE_TYPES[source] ?? 'unknown';

function cluster(id: string, title: string, sources: string[], ageMinutes: number, sourcesPerHour = 0) {
  const pubDate = new Date(Date.now() - ageMinutes * 60_000);
  return {
    id,
    primaryTitle: title,
    primarySource: sources[0]!,
    primaryLink: `https://example.com/${id}`,
    sourceCount: sources.length,
    uniquePublisherCount: sources.length,
    topSources: [],
    allItems: sources.map((source, i) => ({ source, title, link: `https://example.com/${id}/${i}`, pubDate, isAlert: false })),
    firstSeen: pubDate,
    lastUpdated: pubDate,
    isAlert: false,
    velocity: { sourcesPerHour },
  };
}

const EVENTS = [
  cluster('c1', 'Iran missile strike reported near the Gulf', ['Reuters', 'State Dept', 'Bellingcat', 'BBC'], 10, 12),
  cluster('c2', 'Ukraine talks stall in Geneva', ['Reuters', 'BBC', 'BBC'], 20, 2),
  cluster('c3', 'Old story about China and Taiwan', ['Reuters', 'State Dept', 'Bellingcat'], 180, 1),
];

const stripIds = (signals: Array<{ id: string; timestamp: Date }>) => signals.map(({ id: _id, timestamp: _ts, ...rest }) => rest);

function freshDedup() {
  const seen = new Set<string>();
  return { isRecentDuplicate: (key: string) => seen.has(key), markSignalSeen: (key: string) => { seen.add(key); } };
}

describe('correlation findings: dashboard and shared core raise the same findings', () => {
  it('convergence matches', () => {
    const a = freshDedup();
    const b = freshDedup();
    const client = clientConvergence(EVENTS as never, sourceType, a.isRecentDuplicate, a.markSignalSeen);
    const shared = detectConvergence(EVENTS as never, sourceType, b.isRecentDuplicate, b.markSignalSeen);
    assert.equal(client.length, 1);
    assert.equal(client[0]!.title, 'Source Convergence');
    assert.equal(client[0]!.confidence, 0.95);
    assert.deepEqual(client[0]!.data.relatedTopics, ['wire', 'gov', 'intel', 'mainstream']);
    assert.deepEqual(stripIds(client), stripIds(shared));
  });

  it('triangulation matches, including clusters outside the 60-minute window', () => {
    const a = freshDedup();
    const b = freshDedup();
    const client = clientTriangulation(EVENTS as never, sourceType, a.isRecentDuplicate, a.markSignalSeen);
    const shared = detectTriangulation(EVENTS as never, sourceType, b.isRecentDuplicate, b.markSignalSeen);
    assert.equal(client.length, 2);
    assert.deepEqual(client.map((s) => [s.title, s.confidence]), [['Intel Triangulation', 0.9], ['Intel Triangulation', 0.9]]);
    assert.deepEqual(stripIds(client), stripIds(shared));
  });

  it('velocity spikes from the dashboard pipeline match the shared detector over the same history', () => {
    // A quiet tick sets a low baseline, then the same story surges.
    const QUIET = [cluster('c1', 'Iran missile strike reported near the Gulf', ['Reuters', 'BBC'], 10, 1)];
    const a = freshDedup();
    const first = analyzeCorrelationsCore(QUIET as never, [], [], null, sourceType, a.isRecentDuplicate, a.markSignalSeen);
    const second = analyzeCorrelationsCore(EVENTS as never, [], [], first.snapshot as StreamSnapshot, sourceType, a.isRecentDuplicate, a.markSignalSeen);
    const clientSpikes = second.signals.filter((s) => s.type === 'velocity_spike');

    const b = freshDedup();
    const history = updateTopicVelocityHistory(new Map(), extractTopics(QUIET as never), Date.now());
    const sharedSpikes = detectVelocitySpikes(extractTopics(EVENTS as never), history, b.isRecentDuplicate, b.markSignalSeen)
      .filter((s) => s.confidence >= 0.6)
      .slice(0, 1);
    assert.equal(clientSpikes.length, 1);
    assert.equal(clientSpikes[0]!.title, 'News Velocity Spike');
    assert.ok((clientSpikes[0]!.data.multiplier ?? 0) > 3);
    assert.deepEqual(stripIds(clientSpikes), stripIds(sharedSpikes));
  });

  it('the dashboard keeps its 1000-point history cap while the producer keeps 7 days of 5-minute samples', () => {
    assert.equal(CLIENT_TOPIC_HISTORY_MAX_POINTS, 1000);
    assert.equal(TOPIC_HISTORY_MAX_POINTS, 7 * 24 * 12);
    const now = Date.now();
    const long = new Map([['iran', Array.from({ length: 1500 }, (_, i) => ({ timestamp: now - (1500 - i) * 60_000, velocity: 1 }))]]);
    assert.equal(updateTopicVelocityHistory(long, new Map([['iran', 2]]), now, CLIENT_TOPIC_HISTORY_MAX_POINTS).get('iran')!.length, 1000);
    assert.equal(updateTopicVelocityHistory(long, new Map([['iran', 2]]), now).get('iran')!.length, 1501);
  });
});
