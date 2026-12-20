import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseKyivTimestampMs,
  isStandingAlertRegion,
  translateUkraineRegionName,
  evaluateUkraineAlertsPayload,
  reconcileUkraineAlertsState,
  FEED_MAX_AGE_MS,
  UPSTREAM_FROZEN_AGE_MS,
  CLEAR_HOLD_MS,
  MONITORED_OBLAST_COUNT,
  UKRAINE_OBLAST_DIRECTORY,
} from '../scripts/lib/ukraine-alerts.cjs';

function makeAllClearStates(cachedat = '2026-12-11 19:59:00', overrides = {}) {
  const states = {
    'Севастополь': { alertnow: true, changed: '2022-12-11 00:22:00' },
    'Луганська область': { alertnow: true, changed: '2022-04-04 19:45:39' },
    'Автономна Республіка Крим': { alertnow: true, changed: '2022-12-11 00:22:00' },
  };
  for (const nameUk of Object.keys(UKRAINE_OBLAST_DIRECTORY)) {
    if (nameUk === 'Київ' || nameUk === 'Луганська область') continue;
    states[nameUk] = { alertnow: false, changed: cachedat };
  }
  return { ...states, ...overrides };
}

describe('parseKyivTimestampMs', () => {
  it('converts winter EET (UTC+2) timestamps accurately', () => {
    const ms = parseKyivTimestampMs('2026-12-11 19:59:55');
    assert.equal(ms, Date.UTC(2026, 11, 11, 17, 59, 55));
  });

  it('converts summer EEST (UTC+3) timestamps accurately', () => {
    const ms = parseKyivTimestampMs('2026-07-15 14:30:00');
    assert.equal(ms, Date.UTC(2026, 6, 15, 11, 30, 0));
  });

  it('handles spring-forward DST transition in Europe/Kyiv (last Sunday of March)', () => {
    // 2026-03-29: clocks jump from 03:00 EET (UTC+2) to 04:00 EEST (UTC+3)
    const beforeDst = parseKyivTimestampMs('2026-03-29 02:30:00');
    const afterDst = parseKyivTimestampMs('2026-03-29 04:30:00');
    assert.equal(beforeDst, Date.UTC(2026, 2, 29, 0, 30, 0));
    assert.equal(afterDst, Date.UTC(2026, 2, 29, 1, 30, 0));
    // 2 wall-clock hours across spring-forward is only 1 real hour
    assert.equal(afterDst - beforeDst, 60 * 60 * 1000);
  });

  it('handles fall-back DST transition in Europe/Kyiv (last Sunday of October)', () => {
    // 2026-10-25: clocks fall back from 04:00 EEST (UTC+3) to 03:00 EET (UTC+2)
    const beforeFallback = parseKyivTimestampMs('2026-10-25 02:30:00');
    const afterFallback = parseKyivTimestampMs('2026-10-25 04:30:00');
    assert.equal(beforeFallback, Date.UTC(2026, 9, 24, 23, 30, 0));
    assert.equal(afterFallback, Date.UTC(2026, 9, 25, 2, 30, 0));
    // 2 wall-clock hours across fall-back is 3 real hours
    assert.equal(afterFallback - beforeFallback, 3 * 60 * 60 * 1000);
    // Repeated hour 03:30 Kyiv: first occurs at 00:30Z (EEST), second at 01:30Z (EET)
    assert.equal(
      parseKyivTimestampMs('2026-10-25 03:30:00', Date.UTC(2026, 9, 25, 0, 45, 0)),
      Date.UTC(2026, 9, 25, 0, 30, 0),
    );
    assert.equal(
      parseKyivTimestampMs('2026-10-25 03:30:00', Date.UTC(2026, 9, 25, 1, 35, 0)),
      Date.UTC(2026, 9, 25, 1, 30, 0),
    );
  });

  it('returns null for invalid or empty timestamps', () => {
    assert.equal(parseKyivTimestampMs(''), null);
    assert.equal(parseKyivTimestampMs(null), null);
    assert.equal(parseKyivTimestampMs('not-a-date'), null);
    assert.equal(parseKyivTimestampMs('2026-13-45 99:99:99'), null);
  });
});

describe('standing alert exclusion and English name mapping', () => {
  it('excludes Luhansk oblast, Sevastopol, and Crimea by name', () => {
    assert.equal(isStandingAlertRegion('Луганська область'), true);
    assert.equal(isStandingAlertRegion('Севастополь'), true);
    assert.equal(isStandingAlertRegion('м. Севастополь'), true);
    assert.equal(isStandingAlertRegion('Автономна Республіка Крим'), true);
    assert.equal(isStandingAlertRegion('АР Крим'), true);
    assert.equal(isStandingAlertRegion('Крим'), true);
    assert.equal(isStandingAlertRegion('Luhansk oblast'), true);
    assert.equal(isStandingAlertRegion('Sevastopol'), true);
    assert.equal(isStandingAlertRegion('Crimea'), true);

    assert.equal(isStandingAlertRegion('Київська область'), false);
    assert.equal(isStandingAlertRegion('м. Київ'), false);
    assert.equal(isStandingAlertRegion('Донецька область'), false);
  });

  it('maps all 24 oblasts and Kyiv city to English names', () => {
    assert.equal(translateUkraineRegionName('Київська область'), 'Kyiv oblast');
    assert.equal(translateUkraineRegionName('м. Київ'), 'Kyiv');
    assert.equal(translateUkraineRegionName('Дніпропетровська область'), 'Dnipropetrovsk oblast');
    assert.equal(translateUkraineRegionName('Запорізька область'), 'Zaporizhzhia oblast');
    assert.equal(translateUkraineRegionName('Одеська область'), 'Odesa oblast');
    assert.equal(translateUkraineRegionName('Івано-Франківська область'), 'Ivano-Frankivsk oblast');
    assert.equal(translateUkraineRegionName('constructor'), 'constructor');
    assert.equal(translateUkraineRegionName('toString'), 'toString');
    assert.equal(MONITORED_OBLAST_COUNT, 24);
  });
});

describe('evaluateUkraineAlertsPayload — stale & frozen checks', () => {
  const baseNow = Date.UTC(2026, 11, 11, 18, 0, 0); // 20:00:00 Kyiv (EET)

  function makePayload(overrides = {}) {
    const cachedat = overrides.cachedat || '2026-12-11 19:59:00';
    return {
      source: 'Vadym Klymenko API (default)',
      cachedat,
      states: makeAllClearStates(cachedat, {
        'Дніпропетровська область': { alertnow: true, changed: '2026-12-11 19:15:00' },
      }),
      ...overrides,
    };
  }

  it('returns active non-standing alerts and excludes standing alerts', () => {
    const res = evaluateUkraineAlertsPayload(makePayload(), baseNow);
    assert.equal(res.available, true);
    assert.equal(res.unavailableReason, '');
    assert.equal(res.alerts.length, 1);
    assert.equal(res.alerts[0].name, 'Dnipropetrovsk oblast');
    assert.equal(res.alerts[0].nameUk, 'Дніпропетровська область');
    assert.equal(res.alerts[0].changedAtMs, Date.UTC(2026, 11, 11, 17, 15, 0));
  });

  it('marks feed unavailable when cachedat is older than 10 minutes', () => {
    const staleNow = Date.UTC(2026, 11, 11, 17, 59, 0) + FEED_MAX_AGE_MS + 1000;
    const res = evaluateUkraineAlertsPayload(makePayload(), staleNow);
    assert.equal(res.available, false);
    assert.equal(res.unavailableReason, 'feed_stale');
    assert.deepEqual(res.alerts, []);
  });

  it('marks feed unavailable when upstream is frozen (newest active alert > 24h old despite fresh cachedat)', () => {
    const payload = makePayload({
      cachedat: '2026-12-11 19:59:30',
      states: makeAllClearStates('2026-12-11 19:59:30', {
        'Дніпропетровська область': { alertnow: true, changed: '2026-12-10 19:00:00' }, // >24h before 20:00
      }),
    });
    const res = evaluateUkraineAlertsPayload(payload, baseNow);
    assert.equal(res.available, false);
    assert.equal(res.unavailableReason, 'upstream_frozen');
    assert.deepEqual(res.alerts, []);
  });

  it('does not treat standing alerts (2022) as frozen when no non-standing alerts are active', () => {
    const payload = makePayload({
      states: makeAllClearStates('2026-12-11 19:59:00'),
    });
    const res = evaluateUkraineAlertsPayload(payload, baseNow);
    assert.equal(res.available, true);
    assert.deepEqual(res.alerts, []);
  });

  it('marks feed unavailable when 0 active alerts persist for over 24h', () => {
    const payload = makePayload({
      states: makeAllClearStates('2026-12-11 19:59:00'),
    });
    const res = evaluateUkraineAlertsPayload(payload, baseNow, {
      lastActiveAlertMs: baseNow - UPSTREAM_FROZEN_AGE_MS - 60_000,
    });
    assert.equal(res.available, false);
    assert.equal(res.unavailableReason, 'upstream_frozen');
    assert.deepEqual(res.alerts, []);
  });

  it('marks empty or incomplete states payloads unavailable (never all-clear)', () => {
    const emptyRes = evaluateUkraineAlertsPayload({
      source: 'Vadym Klymenko API',
      cachedat: '2026-12-11 19:59:00',
      states: {},
    }, baseNow);
    assert.equal(emptyRes.available, false);
    assert.equal(emptyRes.unavailableReason, 'incomplete_payload');

    const partialRes = evaluateUkraineAlertsPayload({
      source: 'Vadym Klymenko API',
      cachedat: '2026-12-11 19:59:00',
      states: { 'Київська область': { alertnow: false, changed: '2026-12-11 19:59:00' } },
    }, baseNow);
    assert.equal(partialRes.available, false);
    assert.equal(partialRes.unavailableReason, 'incomplete_payload');

    const badBoolRes = evaluateUkraineAlertsPayload(makePayload({
      states: makeAllClearStates('2026-12-11 19:59:00', {
        'Київська область': { alertnow: 'false', changed: '2026-12-11 19:59:00' },
      }),
    }), baseNow);
    assert.equal(badBoolRes.available, false);
    assert.equal(badBoolRes.unavailableReason, 'incomplete_payload');
  });
});

describe('reconcileUkraineAlertsState — 90s hold on cleared alerts', () => {
  const t0 = Date.UTC(2026, 11, 11, 18, 0, 0); // 20:00:00 Kyiv

  const activePayload = {
    source: 'Vadym Klymenko API',
    cachedat: '2026-12-11 20:00:00',
    states: makeAllClearStates('2026-12-11 20:00:00', {
      'Київська область': { alertnow: true, changed: '2026-12-11 19:50:00' },
    }),
  };

  const clearedPayloadAt = (kyivTime) => ({
    source: 'Vadym Klymenko API',
    cachedat: kyivTime,
    states: makeAllClearStates(kyivTime),
  });

  it('holds a cleared alert for 90s, drops it after 90s, and cancels hold if it re-triggers', () => {
    // Poll 1: active at t0
    const s1 = reconcileUkraineAlertsState(null, activePayload, t0);
    assert.equal(s1.available, true);
    assert.equal(s1.alerts.length, 1);
    assert.equal(s1.alerts[0].held, false);

    // Poll 2: cleared at t0 + 15s -> held!
    const t1 = t0 + 15_000;
    const s2 = reconcileUkraineAlertsState(s1, clearedPayloadAt('2026-12-11 20:00:15'), t1);
    assert.equal(s2.available, true);
    assert.equal(s2.alerts.length, 1);
    assert.equal(s2.alerts[0].name, 'Kyiv oblast');
    assert.equal(s2.alerts[0].held, true);

    // Poll 3: still cleared at t1 + 89s -> still held!
    const t2 = t1 + CLEAR_HOLD_MS - 1_000;
    const s3 = reconcileUkraineAlertsState(s2, clearedPayloadAt('2026-12-11 20:01:44'), t2);
    assert.equal(s3.alerts.length, 1);
    assert.equal(s3.alerts[0].held, true);

    // Poll 4: cleared past 90s at t1 + 91s -> dropped!
    const t3 = t1 + CLEAR_HOLD_MS + 1_000;
    const s4 = reconcileUkraineAlertsState(s3, clearedPayloadAt('2026-12-11 20:01:46'), t3);
    assert.equal(s4.available, true);
    assert.equal(s4.alerts.length, 0);

    // Re-trigger during hold clears the held flag seamlessly
    const sRe = reconcileUkraineAlertsState(s2, {
      source: 'Vadym Klymenko API',
      cachedat: '2026-12-11 20:00:30',
      states: makeAllClearStates('2026-12-11 20:00:30', {
        'Київська область': { alertnow: true, changed: '2026-12-11 20:00:30' },
      }),
    }, t0 + 30_000);
    assert.equal(sRe.alerts.length, 1);
    assert.equal(sRe.alerts[0].held, false);
  });

  it('preserves the latest historical lastActiveAlertMs when a newer alert clears while an older alert stays active', () => {
    const oldStart = '2026-12-10 21:00:00'; // 23h before t0
    const newStart = '2026-12-11 19:00:00'; // 1h before t0
    const s1 = evaluateUkraineAlertsPayload({
      source: 'Vadym Klymenko API',
      cachedat: '2026-12-11 20:00:00',
      states: makeAllClearStates('2026-12-11 20:00:00', {
        'Харківська область': { alertnow: true, changed: oldStart },
        'Київська область': { alertnow: true, changed: newStart },
      }),
    }, t0);
    assert.equal(s1.available, true);
    const newerMs = s1.lastActiveAlertMs;

    // Newer alert (Kyiv) clears while older alert (Kharkiv, 23h old) stays active.
    const t1 = t0 + 15_000;
    const s2 = evaluateUkraineAlertsPayload({
      source: 'Vadym Klymenko API',
      cachedat: '2026-12-11 20:00:15',
      states: makeAllClearStates('2026-12-11 20:00:15', {
        'Харківська область': { alertnow: true, changed: oldStart },
      }),
    }, t1, s1);
    assert.equal(s2.available, true);
    assert.equal(s2.lastActiveAlertMs, newerMs, 'historical clock must keep the newer alert start');

    // Two hours later, Kharkiv also clears — feed must NOT be flagged frozen because Kyiv started 3h ago.
    const t2 = t0 + 2 * 3_600_000;
    const s3 = evaluateUkraineAlertsPayload({
      source: 'Vadym Klymenko API',
      cachedat: '2026-12-11 22:00:00',
      states: makeAllClearStates('2026-12-11 22:00:00'),
    }, t2, s2);
    assert.equal(s3.available, true);
    assert.equal(s3.lastActiveAlertMs, newerMs);
  });

  it('preserves activeMap hold history across a brief unavailable poll', () => {
    const s1 = reconcileUkraineAlertsState(null, activePayload, t0);
    const s2 = reconcileUkraineAlertsState(s1, clearedPayloadAt('2026-12-11 20:00:15'), t0 + 15_000);
    assert.equal(s2.alerts.length, 1);
    assert.equal(s2.alerts[0].held, true);

    // Transient stale poll -> unavailable, but activeMap preserved
    const sUnavailable = reconcileUkraineAlertsState(s2, {
      source: 'Vadym Klymenko API',
      cachedat: '2026-12-11 19:00:00',
      states: makeAllClearStates('2026-12-11 19:00:00'),
    }, t0 + 30_000);
    assert.equal(sUnavailable.available, false);
    assert.equal(sUnavailable.alerts.length, 0);
    assert.ok(sUnavailable.activeMap[s1.alerts[0].id]);

    // Next healthy clear poll within 90s still honors the preserved hold
    const sRecovered = reconcileUkraineAlertsState(sUnavailable, clearedPayloadAt('2026-12-11 20:00:45'), t0 + 45_000);
    assert.equal(sRecovered.available, true);
    assert.equal(sRecovered.alerts.length, 1);
    assert.equal(sRecovered.alerts[0].held, true);
  });
});
