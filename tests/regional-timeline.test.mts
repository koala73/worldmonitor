// Regional scope for get-intel-timeline: region -> member countries, and the
// chronological merge of per-country pages. Pure logic, no network.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MACRO_REGION_IDS,
  MAX_REGION_COUNTRIES,
  REGION_ALIASES,
  mergeRegionalTimeline,
  resolveRegion,
  resolveRegionCountries,
  suggestSubRegions,
} from '../server/_shared/regional-timeline';
import { UN_M49_REGION_IDS } from '../server/_shared/un-m49-regions';
import { validateGeneratedRequest } from '../server/request-validator';

function rec(id: string, country: string, occurredAt: number) {
  return {
    id, domain: 'conflict', resource: '', country, category: '', title: id,
    summary: '', sourceUrl: '', occurredAt, ingestedAt: occurredAt, score: 0,
  };
}

describe('resolveRegionCountries', () => {
  it('resolves every African sub-region', () => {
    const southern = resolveRegionCountries('southern-africa')!;
    assert.deepEqual(southern, ['BW', 'LS', 'NA', 'SZ', 'ZA']);
    for (const id of ['eastern-africa', 'western-africa', 'middle-africa', 'northern-africa']) {
      const members = resolveRegionCountries(id);
      assert.ok(members && members.length > 0, id);
      assert.ok(members.length <= MAX_REGION_COUNTRIES, `${id} fits the fan-out cap`);
    }
    assert.ok(resolveRegionCountries('western-africa')!.includes('NG'));
    assert.ok(resolveRegionCountries('eastern-africa')!.includes('KE'));
    assert.ok(resolveRegionCountries('northern-africa')!.includes('EG'));
  });

  it('accepts central-africa as an alias of middle-africa', () => {
    assert.deepEqual(resolveRegionCountries('central-africa'), resolveRegionCountries('middle-africa'));
    assert.ok(resolveRegionCountries('central-africa')!.includes('CD'));
  });

  it('accepts macro region ids and is case/whitespace tolerant', () => {
    assert.ok(resolveRegionCountries('mena')!.includes('EG'));
    assert.deepEqual(resolveRegionCountries(' Southern-Africa '), resolveRegionCountries('southern-africa'));
  });

  it('returns null for unknown regions', () => {
    assert.equal(resolveRegionCountries('atlantis'), null);
  });

  it('flags continent-sized regions as over the cap', () => {
    assert.ok(resolveRegionCountries('africa')!.length > MAX_REGION_COUNTRIES);
  });
});

describe('mergeRegionalTimeline', () => {
  const members = new Set(['ZA', 'NA', 'BW']);

  it('interleaves neighbouring countries newest-first', () => {
    const merged = mergeRegionalTimeline([
      { country: 'ZA', records: [rec('a', 'ZA', 300), rec('b', 'ZA', 100)] },
      { country: 'NA', records: [rec('c', 'NA', 200)] },
    ], members, 10);
    assert.deepEqual(merged.map((r) => r.id), ['a', 'c', 'b']);
  });

  it('drops records outside the region and duplicate ids', () => {
    const merged = mergeRegionalTimeline([
      { country: 'ZA', records: [rec('a', 'ZA', 300), rec('x', 'KE', 999)] },
      { country: 'BW', records: [rec('a', 'ZA', 300)] },
    ], members, 10);
    assert.deepEqual(merged.map((r) => r.id), ['a']);
  });

  it('caps to the limit, keeping the newest', () => {
    const merged = mergeRegionalTimeline([
      { country: 'ZA', records: [rec('a', 'ZA', 3), rec('b', 'ZA', 1)] },
      { country: 'NA', records: [rec('c', 'NA', 2)] },
    ], members, 2);
    assert.deepEqual(merged.map((r) => r.id), ['a', 'c']);
  });
});

describe('oversized regions', () => {
  it('only the macro ids within the cap are readable; the rest get sub-region suggestions', () => {
    const readable = [...MACRO_REGION_IDS].filter((id) => resolveRegionCountries(id)!.length <= MAX_REGION_COUNTRIES).sort();
    assert.deepEqual(readable, ['mena', 'north-america', 'south-asia']);
    for (const id of MACRO_REGION_IDS) {
      const members = resolveRegionCountries(id)!;
      if (members.length <= MAX_REGION_COUNTRIES) continue;
      const hints = suggestSubRegions(members);
      assert.ok(hints.length > 0, `${id} suggests at least one readable sub-region`);
      for (const hint of hints) assert.ok(resolveRegionCountries(hint)!.length <= MAX_REGION_COUNTRIES, `${id} -> ${hint} is readable`);
    }
  });

  it('suggests sub-regions from the same part of the world', () => {
    assert.ok(suggestSubRegions(resolveRegionCountries('latam')!).includes('south-america'));
    assert.ok(suggestSubRegions(resolveRegionCountries('africa')!).includes('western-africa'));
    assert.ok(!suggestSubRegions(resolveRegionCountries('europe')!).some((id) => id.includes('africa')));
  });

  it('resolves aliases to one canonical id for the cache key', () => {
    assert.equal(resolveRegion('central-africa')!.id, 'middle-africa');
    assert.equal(resolveRegion('middle-africa')!.id, 'middle-africa');
  });
});

describe('region slugs vs the gateway request contract', () => {
  const accepts = (region: string) => validateGeneratedRequest('getIntelTimeline', { region }) === undefined;

  it('every accepted slug passes the proto pattern and length cap', () => {
    for (const id of [...UN_M49_REGION_IDS, ...MACRO_REGION_IDS, ...Object.keys(REGION_ALIASES)]) {
      assert.ok(accepts(id), `${id} must reach the handler`);
    }
  });

  it('rejects uppercase, padded, and over-long slugs before the handler runs', () => {
    assert.ok(!accepts('Southern-Africa'));
    assert.ok(!accepts(' southern-africa '));
    assert.ok(!accepts(`${'a'.repeat(41)}`));
    assert.ok(accepts(''));
  });
});
