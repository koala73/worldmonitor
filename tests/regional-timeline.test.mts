// Regional scope for get-intel-timeline: region -> member countries, and the
// chronological merge of per-country pages. Pure logic, no network.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MAX_REGION_COUNTRIES,
  mergeRegionalTimeline,
  resolveRegionCountries,
} from '../server/_shared/regional-timeline';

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
