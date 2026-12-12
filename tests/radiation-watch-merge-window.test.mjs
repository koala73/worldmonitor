import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  finalizeObservationGroup,
  toEpaObservation,
  toSafecastObservation,
} from '../scripts/seed-radiation-watch.mjs';

const BOSTON_EPA = { anchorId: 'us-boston', state: 'MA', slug: 'BOSTON', name: 'Boston', country: 'United States', lat: 42.3601, lon: -71.0589 };
const BOSTON_SAFECAST = { anchorId: 'us-boston', name: 'Boston', country: 'United States', lat: 42.3601, lon: -71.0589 };
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const EPA = 'RADIATION_SOURCE_EPA_RADNET';
const SAFECAST = 'RADIATION_SOURCE_SAFECAST';

function epa({ endsAgo = 0, latest = 68 } = {}) {
  const end = Date.now() - endsAgo;
  const readings = Array.from({ length: 60 }, (_, i) => ({
    observedAt: end - (60 - i) * HOUR,
    value: i % 2 === 0 ? 67 : 69,
  }));
  readings.push({ observedAt: end, value: latest });
  return toEpaObservation(BOSTON_EPA, readings);
}

function safecast({ endsAgo, latest = 70, convertedFromCpm = false }) {
  const end = Date.now() - endsAgo;
  const measurements = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1,
    locationName: 'Boston',
    observedAt: end - (30 - i) * HOUR,
    lat: BOSTON_SAFECAST.lat,
    lon: BOSTON_SAFECAST.lon,
    value: i % 2 === 0 ? 69 : 71,
    unit: 'nSv/h',
    convertedFromCpm,
    directUnit: !convertedFromCpm,
  }));
  measurements.push({ ...measurements[29], id: 31, observedAt: end, value: latest });
  return toSafecastObservation(BOSTON_SAFECAST, measurements);
}

function merged(...group) {
  return finalizeObservationGroup(group);
}

describe('radiation watch merges only readings taken at about the same time (#12402)', () => {
  it('does not let a 300-day-old Safecast reading confirm a live EPA reading', () => {
    const row = merged(epa(), safecast({ endsAgo: 300 * DAY, convertedFromCpm: true }));
    assert.equal(row.source, EPA);
    assert.deepEqual(row.contributingSources, [EPA]);
    assert.equal(row.sourceCount, 1);
    assert.equal(row.corroborated, false);
    assert.equal(row.confidence, 'RADIATION_CONFIDENCE_MEDIUM');
    assert.equal(row.convertedFromCpm, false);
  });

  it('still lets a Safecast reading from the same hour confirm a live EPA reading', () => {
    const row = merged(epa(), safecast({ endsAgo: 1 * HOUR }));
    assert.deepEqual(row.contributingSources, [EPA, SAFECAST]);
    assert.equal(row.sourceCount, 2);
    assert.equal(row.corroborated, true);
    assert.equal(row.confidence, 'RADIATION_CONFIDENCE_HIGH');
  });

  it('does not let a 300-day-old Safecast reading contradict a live EPA spike', () => {
    const row = merged(epa({ latest: 90 }), safecast({ endsAgo: 300 * DAY }));
    assert.equal(row.severity, 'RADIATION_SEVERITY_SPIKE');
    assert.equal(row.conflictingSources, false);
    assert.equal(row.confidence, 'RADIATION_CONFIDENCE_MEDIUM');
  });

  it('still flags a normal Safecast reading from the same hour as contradicting a live EPA spike', () => {
    const row = merged(epa({ latest: 90 }), safecast({ endsAgo: 1 * HOUR }));
    assert.equal(row.conflictingSources, true);
    assert.equal(row.confidence, 'RADIATION_CONFIDENCE_LOW');
  });

  it('counts a reading 5h59m older than the newest one and drops one 6h01m older', () => {
    const inside = merged(epa(), safecast({ endsAgo: 6 * HOUR - MINUTE }));
    const outside = merged(epa(), safecast({ endsAgo: 6 * HOUR + MINUTE }));
    assert.equal(inside.sourceCount, 2, 'inside the window');
    assert.equal(outside.sourceCount, 1, 'outside the window');
  });

  it('shows the live EPA reading, not a 10-day-old Safecast spike, as the site reading', () => {
    const row = merged(epa(), safecast({ endsAgo: 10 * DAY, latest: 95 }));
    assert.equal(row.source, EPA);
    assert.equal(row.severity, 'RADIATION_SEVERITY_NORMAL');
    assert.equal(row.conflictingSources, false);
    assert.deepEqual(row.contributingSources, [EPA]);
  });

  it('does not let a 20-day-old Safecast reading contradict a 10-day-old EPA spike', () => {
    const row = merged(epa({ endsAgo: 10 * DAY, latest: 90 }), safecast({ endsAgo: 20 * DAY }));
    assert.equal(row.severity, 'RADIATION_SEVERITY_SPIKE');
    assert.equal(row.conflictingSources, false);
    assert.equal(row.sourceCount, 1);
  });

  it('keeps a 300-day-old reading pair at low confidence even when the two agree', () => {
    const row = merged(epa({ endsAgo: 300 * DAY }), safecast({ endsAgo: 300 * DAY + HOUR }));
    assert.equal(row.freshness, 'RADIATION_FRESHNESS_HISTORICAL');
    assert.equal(row.corroborated, true);
    assert.equal(row.confidence, 'RADIATION_CONFIDENCE_LOW');
  });

  it('ignores a Safecast measurement dated in the future instead of letting it push out the live EPA reading', () => {
    const fresh = safecast({ endsAgo: 1 * HOUR });
    const measurements = Array.from({ length: 31 }, (_, i) => ({
      id: i + 1,
      locationName: 'Boston',
      observedAt: Date.now() - 1 * HOUR - (30 - i) * HOUR,
      lat: BOSTON_SAFECAST.lat,
      lon: BOSTON_SAFECAST.lon,
      value: i % 2 === 0 ? 69 : 71,
      unit: 'nSv/h',
      convertedFromCpm: false,
      directUnit: true,
    }));
    measurements.push({ ...measurements[30], id: 32, observedAt: Date.now() + 2 * DAY, value: 95 });
    const withFuture = toSafecastObservation(BOSTON_SAFECAST, measurements);
    assert.equal(withFuture.observedAt, fresh.observedAt);
    const row = merged(epa(), withFuture);
    assert.equal(row.source, EPA);
    assert.deepEqual(row.contributingSources, [EPA, SAFECAST]);
    assert.equal(row.corroborated, true);
  });

  it('keeps a Safecast-only site with an old reading', () => {
    const row = merged(safecast({ endsAgo: 319 * DAY }));
    assert.equal(row.source, SAFECAST);
    assert.equal(row.freshness, 'RADIATION_FRESHNESS_HISTORICAL');
  });
});
