// Issue #11274 finding 286: the panel read "GPS jamming detected: 341
// high-interference hexagons in Other" and "Risk score spike: SA CII score 64".
// classifyRegion() files every hex outside its boxes under 'other', and CII
// scores carry an ISO2 code, so both reached the headline unresolved.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectCompositeEscalation,
  extractDisplacementSurge,
  extractGpsJamming,
  extractInternalDisplacementSurge,
  extractRiskScoreSpike,
  extractThermalSpike,
  extractWeatherExtreme,
  normalizeTheater,
} from '../scripts/seed-cross-source-signals.mjs';
import { classifyRegion } from '../scripts/_gpsjam-parse.mjs';
import { CII_RISK_SCORE_CACHE_KEYS } from '../scripts/_cii-risk-cache-keys.mjs';
import { REGIONS, isSignalInRegion } from '../scripts/shared/geography.js';

const hex = (lat, lon) => ({ lat, lon, level: 'high', region: classifyRegion(lat, lon), pct: 30, npAvg: 0.3 });
const gpsSignals = (hexes) => extractGpsJamming({
  'intelligence:gpsjam:v2': { hexes, fetchedAt: new Date().toISOString() },
});

describe('GPS jamming signal locations', () => {
  it('places catch-all hexes by the country under them', () => {
    const riyadh = Array.from({ length: 3 }, () => hex(24.7, 46.7));
    const yangon = Array.from({ length: 2 }, () => hex(16.8, 96.2));
    assert.equal(riyadh[0].region, 'other');
    assert.equal(yangon[0].region, 'other');

    const signals = gpsSignals([...yangon, ...riyadh]);

    assert.deepEqual(signals.map((s) => s.summary), [
      'GPS jamming detected: 3 high-interference hexagons in Middle East',
      'GPS jamming detected: 2 high-interference hexagons in East Asia',
    ]);
  });

  it('drops catch-all hexes that lie in no resolvable country', () => {
    const midAtlantic = hex(30, -40);
    assert.equal(midAtlantic.region, 'other');
    assert.deepEqual(gpsSignals([midAtlantic]), []);
  });

  it('names a theater for every classifyRegion box', () => {
    const boxes = [
      [35, 50], [33, 36], [30, 32], [48, 30], [60, 40], [39, 35], [34, 70], [15, 48],
      [5, 40], [18, 30], [30, 5], [60, 10], [45, 5], [4, 100], [35, 120], [40, -100],
    ];
    const theaters = boxes.map(([lat, lon]) => {
      const h = hex(lat, lon);
      assert.notEqual(h.region, 'other', `${lat},${lon} sits inside a classifyRegion box`);
      return gpsSignals([h])[0]?.theater;
    });
    assert.equal(new Set(boxes.map(([lat, lon]) => classifyRegion(lat, lon))).size, boxes.length);
    for (const theater of theaters) {
      assert.ok(REGIONS.some((r) => isSignalInRegion(theater, r)), `${theater} belongs to a dashboard region`);
    }
  });
});

describe('risk score spike locations', () => {
  it('names the country and its theater instead of the ISO2 code', () => {
    const signals = extractRiskScoreSpike({
      [CII_RISK_SCORE_CACHE_KEYS.stale]: {
        ciiScores: [
          { region: 'SA', combinedScore: 64, trend: 'TREND_DIRECTION_RISING' },
          { region: 'CN', combinedScore: 82, trend: 'TREND_DIRECTION_STABLE' },
          { region: 'US', combinedScore: 85, trend: 'TREND_DIRECTION_STABLE' },
        ],
      },
    });

    assert.deepEqual(signals.map((s) => [s.theater, s.summary]), [
      ['Middle East', 'Risk score spike: Saudi Arabia CII score 64 — trend rising'],
      ['East Asia', 'Risk score spike: China CII score 82 — trend elevated'],
      ['North America', 'Risk score spike: United States CII score 85 — trend elevated'],
    ]);
  });
});

describe('weather and displacement country theaters', () => {
  const recentIso = () => new Date(Date.now() - 3600 * 1000).toISOString();
  const recentDate = () => new Date(Date.now() - 2 * 86400 * 1000).toISOString().slice(0, 10);

  it('files Ukraine, Russia and Belarus weather and displacement under Eastern Europe', () => {
    for (const [iso2, iso3, countryName] of [
      ['UA', 'UKR', 'Ukraine'],
      ['RU', 'RUS', 'Russia'],
      ['BY', 'BLR', 'Belarus'],
    ]) {
      const weather = extractWeatherExtreme({
        'weather:alerts:v1': { alerts: [{ id: `w-${iso2}`, severity: 'Extreme', countryCode: iso2 }] },
      });
      assert.equal(weather[0]?.theater, 'Eastern Europe', `weather ${iso2}`);

      const border = extractDisplacementSurge({
        'displacement:border-uk:v1': {
          routes: [{
            id: `r-${iso2}`, name: countryName, kind: 'arrival', surge: true,
            asOf: recentIso(), last7Days: 1500, countryCode: iso2,
          }],
        },
      });
      assert.equal(border[0]?.theater, 'Eastern Europe', `border displacement ${iso2}`);

      const idu = extractInternalDisplacementSurge({
        'displacement:idmc-idu:v1': {
          countries: [{
            countryCode: iso3, countryName, displaced30d: 12000, baselineMonthly: 2000,
            latestDisplacementDate: recentDate(), surge: true,
          }],
        },
      });
      assert.equal(idu[0]?.theater, 'Eastern Europe', `internal displacement ${iso2}`);
    }
  });

  it('counts a Ukraine displacement surge in the same Eastern Europe composite as thermal and GPS jamming', () => {
    const nowIso = recentIso();
    const thermal = extractThermalSpike({
      'thermal:escalation:v1': {
        clusters: [{
          id: 'ua-1', countryCode: 'UA', countryName: 'Ukraine', regionLabel: 'Ukraine',
          status: 'THERMAL_STATUS_SPIKE', zScore: 3.1, totalFrp: 200,
          firstDetectedAt: nowIso, lastDetectedAt: nowIso,
        }],
      },
    });
    const gps = gpsSignals([hex(48.5, 35.1)]);
    const idu = extractInternalDisplacementSurge({
      'displacement:idmc-idu:v1': {
        countries: [{
          countryCode: 'UKR', countryName: 'Ukraine', displaced30d: 15000, baselineMonthly: 3000,
          latestDisplacementDate: recentDate(), surge: true,
        }],
      },
    });

    const composites = detectCompositeEscalation([...thermal, ...gps, ...idu]);
    assert.equal(composites.length, 1);
    assert.equal(composites[0].theater, 'Eastern Europe');
    assert.equal(composites[0].signalCount, 3);
  });

  it('files Central Asia countries under Central Asia and keeps them in the Europe & Central Asia region', () => {
    for (const [iso2, iso3, countryName] of [
      ['KZ', 'KAZ', 'Kazakhstan'],
      ['KG', 'KGZ', 'Kyrgyzstan'],
      ['TJ', 'TJK', 'Tajikistan'],
      ['TM', 'TKM', 'Turkmenistan'],
      ['UZ', 'UZB', 'Uzbekistan'],
    ]) {
      const weather = extractWeatherExtreme({
        'weather:alerts:v1': { alerts: [{ id: `w-${iso2}`, severity: 'Extreme', countryCode: iso2 }] },
      });
      const idu = extractInternalDisplacementSurge({
        'displacement:idmc-idu:v1': {
          countries: [{
            countryCode: iso3, countryName, displaced30d: 8000, baselineMonthly: 1500,
            latestDisplacementDate: recentDate(), surge: true,
          }],
        },
      });
      const risk = extractRiskScoreSpike({
        [CII_RISK_SCORE_CACHE_KEYS.stale]: {
          ciiScores: [{ region: iso2, combinedScore: 85, trend: 'TREND_DIRECTION_RISING' }],
        },
      });
      assert.equal(weather[0]?.theater, 'Central Asia', `weather ${iso2}`);
      assert.equal(idu[0]?.theater, 'Central Asia', `internal displacement ${iso2}`);
      assert.equal(risk[0]?.theater, 'Central Asia', `risk ${iso2}`);
      assert.equal(normalizeTheater(countryName), 'Central Asia', `normalizeTheater ${countryName}`);
    }
    assert.equal(normalizeTheater('Central Asia'), 'Central Asia');
    assert.equal(isSignalInRegion('Central Asia', 'europe'), true);
    assert.ok(REGIONS.some((r) => isSignalInRegion('Central Asia', r)));
  });

  it('files Malta under Western Europe instead of Middle East', () => {
    const weather = extractWeatherExtreme({
      'weather:alerts:v1': { alerts: [{ id: 'w-MT', severity: 'Extreme', countryCode: 'MT' }] },
    });
    const risk = extractRiskScoreSpike({
      [CII_RISK_SCORE_CACHE_KEYS.stale]: {
        ciiScores: [{ region: 'MT', combinedScore: 85, trend: 'TREND_DIRECTION_RISING' }],
      },
    });
    assert.equal(weather[0]?.theater, 'Western Europe');
    assert.equal(risk[0]?.theater, 'Western Europe');
    assert.equal(normalizeTheater('Malta'), 'Western Europe');
  });
});
