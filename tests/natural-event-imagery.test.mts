/**
 * #12257: natural-event popups match the satellite sensor to the hazard
 * (radar-first for floods, geostationary frames for severe storms, optical
 * with radar fallback for volcanoes and landslides) and exclude hazards that
 * do not resolve at 10 m.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { findEventPair } from '../src/services/orbital/event-imagery.ts';
import type { ImagingProfileId } from '../src/services/orbital/archive-stac.ts';
import type { MatchedAcquisition } from '../src/services/orbital/match.ts';
import {
  NATURAL_EVENT_IMAGERY_POLICY,
  STORM_CROP_HALF_SIZE_KM,
  naturalEventImageryPolicy,
} from '../src/services/orbital/natural-event-imagery.ts';
import { visibleGeostationaryNoradIds } from '../src/services/orbital/geostationary-view.ts';
import { GIBS_GEOSTATIONARY } from '../src/services/orbital/archive-gibs.ts';
import { EUMETSAT_GEOSTATIONARY } from '../src/services/orbital/archive-eumetsat.ts';
import type { SceneHistory } from '../src/services/orbital/scene-history.ts';

const NOW = Date.UTC(2026, 10, 15, 12);
const DAY = 86_400_000;
const POINT = { lat: 23.81, lon: 90.41 };

function clearScene(profileId: ImagingProfileId, daysAgo: number): MatchedAcquisition {
  const startMs = NOW - daysAgo * DAY;
  const collection = profileId === 'sentinel-1'
    ? 'sentinel-1-grd'
    : profileId === 'landsat'
      ? 'landsat-c2-l2'
      : 'sentinel-2-l2a';
  return {
    key: `${profileId}:${daysAgo}`,
    profileId,
    platform: profileId,
    orbit: 1,
    startMs,
    endMs: startMs + 5_000,
    items: [],
    pass: null,
    condition: profileId === 'sentinel-1' ? 'not-applicable' : 'clear',
    cloudCoverPct: profileId === 'sentinel-1' ? null : 2,
    sunElevationDeg: 40,
    resolutionM: profileId === 'landsat' ? 30 : 10,
    imageUrl: `https://planetarycomputer.microsoft.com/api/data/v1/item/bbox/90.38,23.78,90.44,23.84/512x512.png?collection=${collection}&item=${profileId}_${daysAgo}`,
  };
}

describe('naturalEventImageryPolicy', () => {
  it('assigns hazard-appropriate sensors for floods, storms, volcanoes, landslides, and wildfires', () => {
    assert.deepEqual(naturalEventImageryPolicy('floods'), {
      mode: 'stac',
      hazard: 'floods',
      latestProfiles: ['sentinel-1', 'sentinel-2', 'landsat'],
      compareProfiles: ['sentinel-1', 'sentinel-2'],
      evidenceKey: 'evidenceFloods',
      fallbackEvidenceKey: 'evidenceFloodsOptical',
    });
    assert.deepEqual(naturalEventImageryPolicy('severeStorms'), {
      mode: 'geostationary',
      hazard: 'severeStorms',
      cropHalfSizeKm: STORM_CROP_HALF_SIZE_KM,
      evidenceKey: 'evidenceStorms',
    });
    assert.deepEqual(naturalEventImageryPolicy('volcanoes'), {
      mode: 'stac',
      hazard: 'volcanoes',
      latestProfiles: ['sentinel-2', 'landsat', 'sentinel-1'],
      compareProfiles: ['sentinel-2', 'landsat', 'sentinel-1'],
      evidenceKey: 'evidenceVolcanoes',
      fallbackEvidenceKey: 'evidenceVolcanoesRadar',
    });
    assert.deepEqual(naturalEventImageryPolicy('landslides'), {
      mode: 'stac',
      hazard: 'landslides',
      latestProfiles: ['sentinel-2', 'sentinel-1'],
      compareProfiles: ['sentinel-2', 'sentinel-1'],
      evidenceKey: 'evidenceLandslides',
      fallbackEvidenceKey: 'evidenceLandslidesRadar',
    });
    assert.deepEqual(naturalEventImageryPolicy('wildfires'), {
      mode: 'stac',
      hazard: 'wildfires',
      latestProfiles: ['sentinel-2', 'landsat', 'sentinel-1'],
      compareProfiles: ['sentinel-2', 'sentinel-1'],
      evidenceKey: 'evidenceWildfires',
    });
  });

  it('returns null for out-of-scope natural event categories', () => {
    for (const category of ['earthquakes', 'drought', 'dustHaze', 'snow', 'tempExtremes', 'seaLakeIce', 'waterColor', 'manmade'] as const) {
      assert.equal(naturalEventImageryPolicy(category), null, `${category} should be out of scope`);
    }
    assert.equal(naturalEventImageryPolicy(undefined), null);
  });
});

describe('visibleGeostationaryNoradIds', () => {
  it('picks the closest-to-nadir geostationary imager for each storm basin', () => {
    assert.equal(visibleGeostationaryNoradIds({ lat: 25, lon: -70 })[0], 60133, 'Atlantic -> GOES-East');
    assert.equal(visibleGeostationaryNoradIds({ lat: 18, lon: -130 })[0], 51850, 'East Pacific -> GOES-West');
    assert.equal(visibleGeostationaryNoradIds({ lat: 22, lon: 132 })[0], 41836, 'West Pacific -> Himawari-9');
    assert.equal(visibleGeostationaryNoradIds({ lat: 35, lon: 15 })[0], 54743, 'Europe/Med -> Meteosat-12');
    assert.ok(visibleGeostationaryNoradIds({ lat: 15, lon: 70 }).length > 0, 'Indian Ocean is covered');
  });

  it('covers every satellite in the GIBS and EUMETSAT catalogs, nadir first under each one', () => {
    const catalog = [...GIBS_GEOSTATIONARY, ...EUMETSAT_GEOSTATIONARY];
    assert.ok(catalog.length >= 4);
    for (const layer of catalog) {
      assert.equal(visibleGeostationaryNoradIds({ lat: 0, lon: layer.subLonDeg })[0], layer.noradId, layer.source);
    }
  });

  it('returns empty for polar latitudes outside geostationary view and invalid points', () => {
    assert.deepEqual(visibleGeostationaryNoradIds({ lat: 85, lon: 0 }), []);
    assert.deepEqual(visibleGeostationaryNoradIds({ lat: Number.NaN, lon: 0 }), []);
  });
});

describe('findEventPair hazard sensor order', () => {
  const eventMs = NOW - 5 * DAY;

  it('tries Sentinel-1 radar first for floods and stops when radar has a pair', async () => {
    const tried: ImagingProfileId[] = [];
    const floodPolicy = NATURAL_EVENT_IMAGERY_POLICY.floods!;
    assert.equal(floodPolicy.mode, 'stac');
    const pair = await findEventPair(POINT, eventMs, NOW, { profiles: floodPolicy.compareProfiles }, {
      searchHistory: async (_point, profileId): Promise<SceneHistory> => {
        tried.push(profileId);
        return { status: 'ok', scenes: [clearScene(profileId, 8), clearScene(profileId, 2)] };
      },
    });
    assert.equal(pair.status, 'ok');
    assert.equal(pair.profileId, 'sentinel-1');
    assert.deepEqual(tried, ['sentinel-1']);
  });

  it('falls back to optical for floods when radar lacks a complete pair', async () => {
    const tried: ImagingProfileId[] = [];
    const floodPolicy = NATURAL_EVENT_IMAGERY_POLICY.floods!;
    assert.equal(floodPolicy.mode, 'stac');
    const pair = await findEventPair(POINT, eventMs, NOW, { profiles: floodPolicy.compareProfiles }, {
      searchHistory: async (_point, profileId): Promise<SceneHistory> => {
        tried.push(profileId);
        if (profileId === 'sentinel-1') return { status: 'ok', scenes: [clearScene('sentinel-1', 8)] };
        return { status: 'ok', scenes: [clearScene(profileId, 7), clearScene(profileId, 2)] };
      },
    });
    assert.equal(pair.status, 'ok');
    assert.equal(pair.profileId, 'sentinel-2');
    assert.deepEqual(tried, ['sentinel-1', 'sentinel-2']);
  });

  it('tries Sentinel-2, then Landsat, then Sentinel-1 radar fallback for volcanoes', async () => {
    const tried: ImagingProfileId[] = [];
    const volcanoPolicy = NATURAL_EVENT_IMAGERY_POLICY.volcanoes!;
    assert.equal(volcanoPolicy.mode, 'stac');
    const pair = await findEventPair(POINT, eventMs, NOW, { profiles: volcanoPolicy.compareProfiles }, {
      searchHistory: async (_point, profileId): Promise<SceneHistory> => {
        tried.push(profileId);
        if (profileId !== 'sentinel-1') return { status: 'ok', scenes: [] };
        return { status: 'ok', scenes: [clearScene('sentinel-1', 9), clearScene('sentinel-1', 1)] };
      },
    });
    assert.equal(pair.status, 'ok');
    assert.equal(pair.profileId, 'sentinel-1');
    assert.deepEqual(tried, ['sentinel-2', 'landsat', 'sentinel-1']);
  });

  it('tries Sentinel-2 then Sentinel-1 radar fallback for landslides', async () => {
    const tried: ImagingProfileId[] = [];
    const landslidePolicy = NATURAL_EVENT_IMAGERY_POLICY.landslides!;
    assert.equal(landslidePolicy.mode, 'stac');
    const pair = await findEventPair(POINT, eventMs, NOW, { profiles: landslidePolicy.compareProfiles }, {
      searchHistory: async (_point, profileId): Promise<SceneHistory> => {
        tried.push(profileId);
        if (profileId === 'sentinel-2') return { status: 'ok', scenes: [clearScene('sentinel-2', 9)] };
        return { status: 'ok', scenes: [clearScene('sentinel-1', 8), clearScene('sentinel-1', 2)] };
      },
    });
    assert.equal(pair.status, 'ok');
    assert.equal(pair.profileId, 'sentinel-1');
    assert.deepEqual(tried, ['sentinel-2', 'sentinel-1']);
  });
});
