import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AI_DATA_CENTERS } from '../src/config/ai-datacenters.ts';

const indexOnly = AI_DATA_CENTERS.filter((dc) => dc.id.startsWith('sai-'));

describe('AI datacenter dataset', () => {
  it('keeps ids unique and every point on the globe', () => {
    assert.ok(AI_DATA_CENTERS.length > 0, 'dataset must be non-empty');
    const ids = new Set();
    for (const dc of AI_DATA_CENTERS) {
      assert.ok(!ids.has(dc.id), `duplicate id ${dc.id}`);
      ids.add(dc.id);
      assert.ok(Number.isFinite(dc.lat) && Math.abs(dc.lat) <= 90, `${dc.id} lat`);
      assert.ok(Number.isFinite(dc.lon) && Math.abs(dc.lon) <= 180, `${dc.id} lon`);
    }
  });

  it('only qualifies a chip count that exists, and never stores an unknown count as zero', () => {
    for (const dc of AI_DATA_CENTERS) {
      if (dc.chipCount !== undefined) assert.ok(Number.isInteger(dc.chipCount) && dc.chipCount > 0, `${dc.id} chipCount`);
      if (dc.chipCountBasis) assert.ok(dc.chipCount !== undefined, `${dc.id} has a basis but no count`);
      if (dc.powerMW !== undefined) assert.ok(dc.powerMW >= 0, `${dc.id} powerMW`);
      if (dc.budgetUsd !== undefined) assert.ok(dc.budgetUsd > 0, `${dc.id} budgetUsd`);
    }
  });
});

describe('Sovereign AI Index rows', () => {
  it('marks every index-only row as an index row with a sponsor, a primary source and a stated location precision', () => {
    assert.ok(indexOnly.length > 0, 'expected at least one Sovereign AI Index row');
    for (const dc of indexOnly) {
      assert.equal(dc.sovereignAiIndex, true, dc.id);
      assert.ok(dc.leadSponsor, `${dc.id} leadSponsor`);
      assert.match(dc.sourceUrl ?? '', /^https:\/\//, `${dc.id} sourceUrl`);
      assert.ok(['site', 'city', 'region'].includes(dc.locationPrecision), `${dc.id} locationPrecision`);
      assert.ok(['existing', 'planned'].includes(dc.status), `${dc.id} status`);
      assert.doesNotMatch(dc.sourceUrl, /interactives\.cnas\.org/, `${dc.id} should cite the primary source, not the index`);
    }
  });
});
