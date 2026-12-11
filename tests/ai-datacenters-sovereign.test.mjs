// CNAS Sovereign AI Index rows in the AI datacenter layer: every row must be a mappable,
// sourced site, and Epoch rows the index also lists keep Epoch's own figures.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AI_DATA_CENTERS } from '../src/config/ai-datacenters.ts';

const sovereign = AI_DATA_CENTERS.filter((dc) => dc.sovereignAiIndex);
const indexOnly = AI_DATA_CENTERS.filter((dc) => dc.id.startsWith('sai-'));

describe('AI datacenter dataset', () => {
  it('keeps ids unique and every point on the globe', () => {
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
    assert.ok(indexOnly.length >= 70, `expected the curated index rows, got ${indexOnly.length}`);
    for (const dc of indexOnly) {
      assert.equal(dc.sovereignAiIndex, true, dc.id);
      assert.ok(dc.leadSponsor, `${dc.id} leadSponsor`);
      assert.match(dc.sourceUrl ?? '', /^https:\/\//, `${dc.id} sourceUrl`);
      assert.ok(['site', 'city', 'region'].includes(dc.locationPrecision), `${dc.id} locationPrecision`);
      assert.ok(['existing', 'planned'].includes(dc.status), `${dc.id} status`);
      assert.doesNotMatch(dc.sourceUrl, /interactives\.cnas\.org/, `${dc.id} should cite the primary source, not the index`);
    }
  });

  it('does not overwrite Epoch figures on rows the index also lists', () => {
    const epochListed = sovereign.filter((dc) => dc.id.startsWith('dc-'));
    assert.ok(epochListed.length >= 15);
    const byId = Object.fromEntries(epochListed.map((dc) => [dc.id, dc]));
    // Epoch counts stay even where CNAS reports a different figure for the same system.
    assert.equal(byId['dc-167'].chipCount, 3704); // Jean Zay phase 4; CNAS lists 1,456 H100
    assert.equal(byId['dc-77'].chipCount, 8800); // KISTI-6; CNAS lists 8,496
    assert.equal(byId['dc-47'].powerMW, 18); // JUPITER keeps Epoch's power figure
  });

  it('places merged Epoch rows at the site the index names instead of a country centroid', () => {
    const near = (dc, lat, lon) => Math.hypot(dc.lat - lat, dc.lon - lon) < 0.2;
    const byId = Object.fromEntries(AI_DATA_CENTERS.map((dc) => [dc.id, dc]));
    assert.ok(near(byId['dc-47'], 50.905, 6.412), 'JUPITER at Forschungszentrum Jülich');
    assert.ok(near(byId['dc-92'], 51.498, -2.476), 'Isambard-AI in Bristol');
    assert.ok(near(byId['dc-146'], 64.225, 27.734), 'LUMI in Kajaani');
  });
});
