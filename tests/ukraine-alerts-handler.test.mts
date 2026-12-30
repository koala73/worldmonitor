import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCachedUkraineAlerts } from '../server/worldmonitor/intelligence/v1/list-ukraine-alerts';

describe('normalizeCachedUkraineAlerts', () => {
  const now = Date.UTC(2026, 11, 11, 18, 0, 0);

  it('returns unavailable when cache is empty (never all-clear)', () => {
    const res = normalizeCachedUkraineAlerts(null, now);
    assert.equal(res.available, false);
    assert.equal(res.unavailableReason, 'cache_empty');
    assert.deepEqual(res.alerts, []);
    assert.equal(res.totalMonitoredOblasts, 24);
  });

  it('returns unavailable when cached payload is marked unavailable', () => {
    const res = normalizeCachedUkraineAlerts({
      available: false,
      unavailableReason: 'upstream_frozen',
      alerts: [],
      source: 'Vadym Klymenko API',
      feedTimestampMs: now - 30_000,
      fetchedAtMs: now - 15_000,
    }, now);
    assert.equal(res.available, false);
    assert.equal(res.unavailableReason, 'upstream_frozen');
    assert.deepEqual(res.alerts, []);
  });

  it('marks cached payload unavailable if feedTimestampMs aged past 10 minutes', () => {
    const res = normalizeCachedUkraineAlerts({
      available: true,
      unavailableReason: '',
      alerts: [{ id: 'UA-32', name: 'Kyiv oblast', nameUk: 'Київська область', changedAtMs: now - 12 * 60_000, held: false }],
      source: 'Vadym Klymenko API',
      feedTimestampMs: now - 11 * 60_000,
      fetchedAtMs: now - 11 * 60_000,
    }, now);
    assert.equal(res.available, false);
    assert.equal(res.unavailableReason, 'feed_stale');
    assert.deepEqual(res.alerts, []);
  });

  it('returns active and held alerts when cached snapshot is healthy and fresh', () => {
    const res = normalizeCachedUkraineAlerts({
      available: true,
      unavailableReason: '',
      alerts: [
        { id: 'UA-12', name: 'Dnipropetrovsk oblast', nameUk: 'Дніпропетровська область', changedAtMs: now - 120_000, held: false },
        { id: 'UA-30', name: 'Kyiv', nameUk: 'м. Київ', changedAtMs: now - 300_000, held: true },
      ],
      source: 'Vadym Klymenko API',
      feedTimestampMs: now - 20_000,
      fetchedAtMs: now - 10_000,
      totalMonitoredOblasts: 24,
    }, now);
    assert.equal(res.available, true);
    assert.equal(res.unavailableReason, '');
    assert.equal(res.alerts.length, 2);
    assert.equal(res.alerts[0]?.name, 'Dnipropetrovsk oblast');
    assert.equal(res.alerts[0]?.held, false);
    assert.equal(res.alerts[1]?.name, 'Kyiv');
    assert.equal(res.alerts[1]?.held, true);
  });
});
