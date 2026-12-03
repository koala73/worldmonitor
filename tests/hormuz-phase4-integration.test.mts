import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { formatObservedHormuzBypassNote } from '../server/worldmonitor/intelligence/v1/compute-energy-shock';
import { CACHE_TOOLS } from '../api/mcp/registry/cache-tools';

describe('Phase 4 Hormuz monitor integration (Energy Shock + MCP)', () => {
  it('formats live Fujairah + Gulf of Oman STS bypass context note for energy shock scenarios', () => {
    const note = formatObservedHormuzBypassNote({
      schemaVersion: 1,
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
    });
    assert.ok(note);
    assert.match(note, /^Hormuz bypass live AIS observation/);
    assert.match(note, /as of 2026-12-03/);
    assert.match(note, /0\.76 mb\/d strait \+ 3\.09 mb\/d Fujairah \+ 1\.73 mb\/d Gulf of Oman STS = 5\.58 mb\/d/);
    assert.match(note, /does not alter the modeled bypass shares/);
  });

  it('returns null when monitor payload is missing, incomplete, or has null/blank flow values', () => {
    assert.equal(formatObservedHormuzBypassNote(null), null);
    assert.equal(formatObservedHormuzBypassNote({ hormuz: {} }), null);
    assert.equal(formatObservedHormuzBypassNote({
      hormuz: {
        flows: {
          strait7dAvgMbd: null,
          fujairah7dAvgMbd: 3.09,
          stsExports7dAvgMbd: 1.73,
          totalMeasured7dAvgMbd: 4.82,
        },
      },
    }), null);
    assert.equal(formatObservedHormuzBypassNote({
      hormuz: {
        flows: {
          strait7dAvgMbd: '',
          fujairah7dAvgMbd: 3.09,
          stsExports7dAvgMbd: 1.73,
          totalMeasured7dAvgMbd: 4.82,
        },
      },
    }), null);
  });

  it('exposes supply_chain:hormuz_monitor:v1 via get_supply_chain_data MCP tool with freshness check', () => {
    const tool = CACHE_TOOLS.find((t) => t.name === 'get_supply_chain_data');
    assert.ok(tool);
    assert.ok(tool._cacheKeys.includes('supply_chain:hormuz_monitor:v1'));
    assert.ok(tool._freshnessChecks?.some((c) => c.key === 'seed-meta:supply_chain:hormuz_monitor' && c.maxStaleMin === 120));
    const datasetEnum = (tool.inputSchema.properties?.dataset as { items?: { enum?: string[] } } | undefined)?.items?.enum;
    assert.ok(Array.isArray(datasetEnum) && datasetEnum.includes('hormuz_monitor'));
  });
});
