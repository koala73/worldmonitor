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

  it('does not let a weak flow drop take the slot of a stronger one', () => {
    const d = dedup();
    const events = [flowDropCluster('weak', 1), flowDropCluster('strong', 3)]; // 0.5, then 0.7
    let snapshot: StreamSnapshot | null = analyzeCorrelationsCore([], [], [], null, sourceType, d.isRecentDuplicate, d.markSignalSeen).snapshot;

    const flowDrops: string[] = [];
    for (let pass = 0; pass < 2; pass++) {
      const result = analyzeCorrelationsCore(events as never, [], [], snapshot, sourceType, d.isRecentDuplicate, d.markSignalSeen);
      snapshot = result.snapshot;
      flowDrops.push(...result.signals.filter(s => s.type === 'flow_drop').map(s => String(s.confidence)));
    }

    assert.deepEqual(flowDrops, ['0.7']);
    assert.deepEqual([...d.seen], ['flow_drop:strong:3']);
  });

  it('lets a later flow/price divergence through when the earlier candidate is too weak', () => {
    const d = dedup();
    // WTI +1.5% scores 0.5875 and is evaluated first; natural gas +1.8% scores 0.625.
    const markets = [market('CL=F', 'Crude Oil', 1.5), market('NG=F', 'Natural Gas', 1.8)];
    const first = analyzeCorrelationsCore([], [], markets, null, sourceType, d.isRecentDuplicate, d.markSignalSeen);
    const second = analyzeCorrelationsCore([], [], markets, first.snapshot, sourceType, d.isRecentDuplicate, d.markSignalSeen);

    const divergences = second.signals.filter(s => s.type === 'flow_price_divergence');
    assert.deepEqual(divergences.map(s => s.data.correlatedEntities?.[0]), ['NG=F']);
  });

  it('does not let an unreturned flow drop block flow/price divergence', () => {
    const markets = [market('NG=F', 'Natural Gas', 3)];
    const divergenceByPass = (events: unknown[]) => {
      const d = dedup();
      let snapshot: StreamSnapshot | null = analyzeCorrelationsCore([], [], markets, null, sourceType, d.isRecentDuplicate, d.markSignalSeen).snapshot;
      const seen: boolean[] = [];
      for (let pass = 0; pass < 3; pass++) {
        const result = analyzeCorrelationsCore(events as never, [], markets, snapshot, sourceType, d.isRecentDuplicate, d.markSignalSeen);
        snapshot = result.snapshot;
        seen.push(result.signals.some(s => s.type === 'flow_price_divergence'));
        d.seen.forEach(key => { if (key.startsWith('flow_price_divergence:')) d.seen.delete(key); }); // as if its cooldown expired
      }
      return seen;
    };

    // A single-source drop (0.5) is never returned, so it is not flow news.
    assert.deepEqual(divergenceByPass([flowDropCluster('weak', 1)]), [true, true, true]);
    // A returned drop holds divergence back on its pass only; the weak one stays unreturned.
    assert.deepEqual(divergenceByPass([flowDropCluster('weak', 1), flowDropCluster('strong', 3)]), [false, true, true]);
  });
});
