import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { formatObservedHormuzBypassNote } from '../server/worldmonitor/intelligence/v1/compute-energy-shock';
import { CACHE_TOOLS } from '../api/mcp/registry/cache-tools';

const FRESH_NOW_MS = Date.parse('2026-12-03T04:00:00Z');

describe('Phase 4 Hormuz monitor integration (Energy Shock + MCP)', () => {
  it('formats live Fujairah + Gulf of Oman STS bypass context note for energy shock scenarios', () => {
    const note = formatObservedHormuzBypassNote({
      _seed: { schemaVersion: 1, fetchedAt: 1_796_268_000_000 },
      data: {
        lastPoll: '2026-12-03T03:01:20+00:00',
        hormuz: {
          flows: {
            strait7dAvgMbd: 0.76,
            fujairah7dAvgMbd: 3.09,
            stsExports7dAvgMbd: 1.73,
            totalMeasured7dAvgMbd: 5.58,
          },
        },
      },
    }, FRESH_NOW_MS);
    assert.ok(note);
    assert.match(note, /^Hormuz bypass live AIS observation/);
    assert.match(note, /as of 2026-12-03/);
    assert.match(note, /0\.76 mb\/d strait \+ 3\.09 mb\/d Fujairah \+ 1\.73 mb\/d Gulf of Oman STS = 5\.58 mb\/d/);
    assert.match(note, /does not alter the modeled bypass shares/);
  });

  it('returns null when monitor payload is missing, stale (>6h), future-dated, incomplete, or has null/blank flow values', () => {
    assert.equal(formatObservedHormuzBypassNote(null, FRESH_NOW_MS), null);
    assert.equal(formatObservedHormuzBypassNote({ hormuz: {} }, FRESH_NOW_MS), null);
    assert.equal(formatObservedHormuzBypassNote({
      lastPoll: '2026-12-03T03:01:20+00:00',
      hormuz: {
        flows: { strait7dAvgMbd: 0.76, fujairah7dAvgMbd: 3.09, stsExports7dAvgMbd: 1.73, totalMeasured7dAvgMbd: 5.58 },
      },
    }, Date.parse('2026-12-03T12:00:00Z')), null);
    assert.equal(formatObservedHormuzBypassNote({
      lastPoll: '2026-12-04T04:00:00+00:00',
      hormuz: {
        flows: { strait7dAvgMbd: 0.76, fujairah7dAvgMbd: 3.09, stsExports7dAvgMbd: 1.73, totalMeasured7dAvgMbd: 5.58 },
      },
    }, FRESH_NOW_MS), null);
    assert.equal(formatObservedHormuzBypassNote({
      lastPoll: '2026-12-03T03:01:20+00:00',
      hormuz: {
        flows: {
          strait7dAvgMbd: null,
          fujairah7dAvgMbd: 3.09,
          stsExports7dAvgMbd: 1.73,
          totalMeasured7dAvgMbd: 4.82,
        },
      },
    }, FRESH_NOW_MS), null);
    assert.equal(formatObservedHormuzBypassNote({
      lastPoll: '2026-12-03T03:01:20+00:00',
      hormuz: {
        flows: {
          strait7dAvgMbd: '',
          fujairah7dAvgMbd: 3.09,
          stsExports7dAvgMbd: 1.73,
          totalMeasured7dAvgMbd: 4.82,
        },
      },
    }, FRESH_NOW_MS), null);
  });

  it('exposes supply_chain:hormuz_monitor:v1 via get_supply_chain_data with _datasetKeys scoping and limit capping', () => {
    const tool = CACHE_TOOLS.find((t) => t.name === 'get_supply_chain_data');
    assert.ok(tool);
    assert.ok(tool._cacheKeys.includes('supply_chain:hormuz_monitor:v1'));
    assert.deepEqual(tool._datasetKeys?.hormuz_monitor, [
      'supply_chain:hormuz_monitor:v1',
      'seed-meta:supply_chain:hormuz_monitor',
    ]);
    assert.ok(tool._freshnessChecks?.some((c) => c.key === 'seed-meta:supply_chain:hormuz_monitor' && c.maxStaleMin === 120));
    const datasetEnum = (tool.inputSchema.properties?.dataset as { items?: { enum?: string[] } } | undefined)?.items?.enum;
    assert.ok(Array.isArray(datasetEnum) && datasetEnum.includes('hormuz_monitor'));

    const filtered = tool._postFilter?.({
      hormuz_monitor: {
        hormuz: {
          recentCrossings: [1, 2, 3, 4],
          bypass: { activeCalls: [1, 2, 3], stsTransfers: [1, 2, 3] },
        },
        bab: { recentCrossings: [1, 2, 3] },
      },
    }, { dataset: ['hormuz_monitor'], limit: 2 }) as {
      hormuz_monitor: {
        hormuz: { recentCrossings: number[]; bypass: { activeCalls: number[]; stsTransfers: number[] } };
        bab: { recentCrossings: number[] };
      };
    };
    assert.equal(filtered.hormuz_monitor.hormuz.recentCrossings.length, 2);
    assert.equal(filtered.hormuz_monitor.hormuz.bypass.activeCalls.length, 2);
    assert.equal(filtered.hormuz_monitor.hormuz.bypass.stsTransfers.length, 2);
    assert.equal(filtered.hormuz_monitor.bab.recentCrossings.length, 2);
  });
});
