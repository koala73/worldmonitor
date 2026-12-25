import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { analyzeCorrelationsCore, type StreamSnapshot } from '../src/services/analysis-core.ts';

// A dedupe key must be marked seen only when its signal is actually returned.
// Candidates dropped by the one-per-type or confidence filters (or by the
// cold-start return) have to stay eligible for the next pass.

const sourceType = () => 'other' as const;

function dedup() {
  const seen = new Set<string>();
  return { seen, isRecentDuplicate: (key: string) => seen.has(key), markSignalSeen: (key: string) => { seen.add(key); } };
}

function market(symbol: string, name: string, change: number) {
  return { symbol, name, display: symbol, price: 100, change };
}

function flowDropCluster(id: string, sources: number) {
  const pubDate = new Date(Date.now() - 10 * 60_000);
  const title = 'Druzhba pipeline flow halted after leak';
  return {
    id,
    primaryTitle: title,
    primarySource: 'Reuters',
    primaryLink: `https://example.com/${id}`,
    sourceCount: sources,
    uniquePublisherCount: sources,
    topSources: [],
    allItems: Array.from({ length: sources }, (_, i) => ({ source: `S${i}`, title, link: `https://example.com/${id}/${i}`, pubDate, isAlert: false })),
    firstSeen: pubDate,
    lastUpdated: pubDate,
    isAlert: false,
    velocity: { sourcesPerHour: 0 },
  };
}

describe('correlation signal dedupe marks only returned signals', () => {
  it('surfaces the other diverging symbols on later passes instead of suppressing them', () => {
    const d = dedup();
    const markets = [
      market('GC=F', 'Gold', 3),
      market('SI=F', 'Silver', -3.5),
      market('HG=F', 'Copper', 4),
    ];
    let snapshot: StreamSnapshot | null = analyzeCorrelationsCore([], [], markets, null, sourceType, d.isRecentDuplicate, d.markSignalSeen).snapshot;

    const emitted: string[] = [];
    for (let pass = 0; pass < 3; pass++) {
      const result = analyzeCorrelationsCore([], [], markets, snapshot, sourceType, d.isRecentDuplicate, d.markSignalSeen);
      snapshot = result.snapshot;
      const divergences = result.signals.filter(s => s.type === 'silent_divergence');
      assert.ok(divergences.length <= 1, 'still one signal per type per pass');
      emitted.push(...divergences.map(s => s.data.correlatedEntities![0]!));
    }

    assert.deepEqual(emitted, ['GC=F', 'SI=F', 'HG=F']);
  });

  it('does not mark keys for signals it never returned', () => {
    const d = dedup();
    const markets = [market('GC=F', 'Gold', 3), market('SI=F', 'Silver', -3.5)];
    const first = analyzeCorrelationsCore([], [], markets, null, sourceType, d.isRecentDuplicate, d.markSignalSeen);
    const second = analyzeCorrelationsCore([], [], markets, first.snapshot, sourceType, d.isRecentDuplicate, d.markSignalSeen);

    assert.deepEqual(second.signals.map(s => s.data.correlatedEntities?.[0]), ['GC=F']);
    assert.deepEqual([...d.seen], ['silent_divergence:GC=F']);
  });

  it('keeps a pipeline flow drop seen during the cold-start pass eligible', () => {
    const d = dedup();
    const events = [flowDropCluster('c1', 3)];
    const first = analyzeCorrelationsCore(events as never, [], [], null, sourceType, d.isRecentDuplicate, d.markSignalSeen);
    assert.deepEqual(first.signals, []);
    assert.equal(d.seen.size, 0);

    const second = analyzeCorrelationsCore(events as never, [], [], first.snapshot, sourceType, d.isRecentDuplicate, d.markSignalSeen);
    assert.deepEqual(second.signals.filter(s => s.type === 'flow_drop').map(s => s.title), ['Pipeline Flow Drop']);
    assert.ok(d.seen.has('flow_drop:c1:3'));
  });

  it('does not mark a flow drop dropped by the confidence filter', () => {
    const d = dedup();
    const events = [flowDropCluster('c1', 1)]; // confidence 0.5 < 0.6
    const first = analyzeCorrelationsCore([], [], [], null, sourceType, d.isRecentDuplicate, d.markSignalSeen);
    const second = analyzeCorrelationsCore(events as never, [], [], first.snapshot, sourceType, d.isRecentDuplicate, d.markSignalSeen);
    assert.deepEqual(second.signals, []);
    assert.equal(d.seen.has('flow_drop:c1:1'), false);
  });
});
