'use strict';

const KYIV_TIMEZONE = 'Europe/Kyiv';
const FEED_MAX_AGE_MS = 10 * 60 * 1000;
const UPSTREAM_FROZEN_AGE_MS = 24 * 60 * 60 * 1000;
const CLEAR_HOLD_MS = 90 * 1000;

const KYIV_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/;

const kyivFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: KYIV_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/**
 * Regions under continuous standing alert since 2022.
 * Excluded by name so they do not permanently show as active or poison the
 * frozen-upstream check with 2022 timestamps.
 */
const STANDING_ALERT_REGIONS = new Set([
  'луганська область',
  'luhansk oblast',
  'севастополь',
  'м. севастополь',
  'sevastopol',
  'автономна республіка крим',
  'ар крим',
  'крим',
  'autonomous republic of crimea',
  'crimea',
]);

/**
 * Canonical mapping of all 24 Ukrainian oblasts + Kyiv city to English names
 * and ISO 3166-2:UA codes.
 */
const UKRAINE_OBLAST_DIRECTORY = Object.freeze({
  'Вінницька область': { id: 'UA-05', name: 'Vinnytsia oblast' },
  'Волинська область': { id: 'UA-07', name: 'Volyn oblast' },
  'Луганська область': { id: 'UA-09', name: 'Luhansk oblast' },
  'Дніпропетровська область': { id: 'UA-12', name: 'Dnipropetrovsk oblast' },
  'Донецька область': { id: 'UA-14', name: 'Donetsk oblast' },
  'Житомирська область': { id: 'UA-18', name: 'Zhytomyr oblast' },
  'Закарпатська область': { id: 'UA-21', name: 'Zakarpattia oblast' },
  'Запорізька область': { id: 'UA-23', name: 'Zaporizhzhia oblast' },
  'Івано-Франківська область': { id: 'UA-26', name: 'Ivano-Frankivsk oblast' },
  'м. Київ': { id: 'UA-30', name: 'Kyiv' },
  'Київ': { id: 'UA-30', name: 'Kyiv' },
  'Київська область': { id: 'UA-32', name: 'Kyiv oblast' },
  'Кіровоградська область': { id: 'UA-35', name: 'Kirovohrad oblast' },
  'Львівська область': { id: 'UA-46', name: 'Lviv oblast' },
  'Миколаївська область': { id: 'UA-48', name: 'Mykolaiv oblast' },
  'Одеська область': { id: 'UA-51', name: 'Odesa oblast' },
  'Полтавська область': { id: 'UA-53', name: 'Poltava oblast' },
  'Рівненська область': { id: 'UA-56', name: 'Rivne oblast' },
  'Сумська область': { id: 'UA-59', name: 'Sumy oblast' },
  'Тернопільська область': { id: 'UA-61', name: 'Ternopil oblast' },
  'Харківська область': { id: 'UA-63', name: 'Kharkiv oblast' },
  'Херсонська область': { id: 'UA-65', name: 'Kherson oblast' },
  'Хмельницька область': { id: 'UA-68', name: 'Khmelnytskyi oblast' },
  'Черкаська область': { id: 'UA-71', name: 'Cherkasy oblast' },
  'Чернігівська область': { id: 'UA-74', name: 'Chernihiv oblast' },
  'Чернівецька область': { id: 'UA-77', name: 'Chernivtsi oblast' },
});

// 23 non-standing oblasts + Kyiv city = 24 monitored regions.
const MONITORED_OBLAST_COUNT = 24;

function kyivWallClockAsUtcMs(epochMs) {
  const parts = kyivFormatter.formatToParts(new Date(epochMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value);
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

/**
 * Parses a Kyiv local timestamp ("YYYY-MM-DD HH:MM:SS") into UTC epoch ms
 * using the Europe/Kyiv IANA timezone (DST-aware).
 */
function parseKyivTimestampMs(value, refNowMs) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = KYIV_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  // Validate calendar date (rejects e.g. Feb 30).
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(targetAsUtc);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    return null;
  }

  // Two-step fixed-point refinement handles DST transitions in Europe/Kyiv.
  const offset1 = kyivWallClockAsUtcMs(targetAsUtc) - targetAsUtc;
  const candidate1 = targetAsUtc - offset1;
  const offset2 = kyivWallClockAsUtcMs(candidate1) - candidate1;
  const candidate2 = targetAsUtc - offset2;

  // Disambiguate the repeated DST fall-back hour (e.g. 03:30 Kyiv occurs at
  // both 00:30Z in EEST and 01:30Z in EET): if candidate2 is still in the
  // future relative to refNowMs and 1 hour earlier maps to the same Kyiv wall
  // clock, select the first (EEST) occurrence.
  if (typeof refNowMs === 'number' && candidate2 > refNowMs) {
    const earlierCandidate = candidate2 - 3_600_000;
    if (kyivWallClockAsUtcMs(earlierCandidate) === targetAsUtc) {
      return earlierCandidate;
    }
  }
  return candidate2;
}

function isStandingAlertRegion(name) {
  if (typeof name !== 'string') return false;
  return STANDING_ALERT_REGIONS.has(name.trim().toLowerCase());
}

function resolveUkraineRegion(nameUk) {
  const trimmed = typeof nameUk === 'string' ? nameUk.trim() : '';
  const entry = Object.hasOwn(UKRAINE_OBLAST_DIRECTORY, trimmed) ? UKRAINE_OBLAST_DIRECTORY[trimmed] : null;
  if (entry) return entry;
  const fallbackId = `UA-${trimmed.toLowerCase().replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'unknown'}`;
  return { id: fallbackId, name: trimmed };
}

function translateUkraineRegionName(nameUk) {
  return resolveUkraineRegion(nameUk).name;
}

function unavailableSnapshot(reason, { source = '', feedTimestampMs = 0, fetchedAtMs = Date.now(), lastActiveAlertMs = 0, quietSinceMs = 0 } = {}) {
  return {
    available: false,
    unavailableReason: reason,
    alerts: [],
    source,
    feedTimestampMs,
    fetchedAtMs,
    totalMonitoredOblasts: MONITORED_OBLAST_COUNT,
    lastActiveAlertMs,
    quietSinceMs,
    activeMap: {},
  };
}

/**
 * Evaluates a single raw Ubilling payload for freshness, standing-alert
 * exclusion, and frozen-upstream detection.
 */
function evaluateUkraineAlertsPayload(raw, nowMs = Date.now(), prevMeta = {}) {
  if (!raw || typeof raw !== 'object' || !raw.states || typeof raw.states !== 'object' || Array.isArray(raw.states)) {
    return unavailableSnapshot('invalid_payload', {
      fetchedAtMs: nowMs,
      lastActiveAlertMs: prevMeta.lastActiveAlertMs || 0,
      quietSinceMs: prevMeta.quietSinceMs || 0,
    });
  }

  const source = typeof raw.source === 'string' ? raw.source.trim() : '';
  const feedTimestampMs = parseKyivTimestampMs(raw.cachedat, nowMs);
  if (feedTimestampMs === null || (nowMs - feedTimestampMs) > FEED_MAX_AGE_MS) {
    return unavailableSnapshot('feed_stale', {
      source,
      feedTimestampMs: feedTimestampMs || 0,
      fetchedAtMs: nowMs,
      lastActiveAlertMs: prevMeta.lastActiveAlertMs || 0,
      quietSinceMs: prevMeta.quietSinceMs || 0,
    });
  }

  const activeAlerts = [];
  const seenMonitoredIds = new Set();
  let newestActiveChangedMs = null;

  for (const [regionKey, state] of Object.entries(raw.states)) {
    if (isStandingAlertRegion(regionKey)) continue;
    if (!state || typeof state !== 'object' || typeof state.alertnow !== 'boolean') {
      return unavailableSnapshot('incomplete_payload', {
        source,
        feedTimestampMs,
        fetchedAtMs: nowMs,
        lastActiveAlertMs: prevMeta.lastActiveAlertMs || 0,
        quietSinceMs: prevMeta.quietSinceMs || 0,
      });
    }

    const { id, name } = resolveUkraineRegion(regionKey);
    if (Object.hasOwn(UKRAINE_OBLAST_DIRECTORY, regionKey.trim())) {
      seenMonitoredIds.add(id);
    }

    if (state.alertnow !== true) continue;

    const changedAtMs = parseKyivTimestampMs(state.changed, nowMs) || 0;
    if (changedAtMs > 0 && (newestActiveChangedMs === null || changedAtMs > newestActiveChangedMs)) {
      newestActiveChangedMs = changedAtMs;
    }
    activeAlerts.push({
      id,
      name,
      nameUk: regionKey.trim(),
      changedAtMs,
      held: false,
    });
  }

  if (seenMonitoredIds.size < MONITORED_OBLAST_COUNT) {
    return unavailableSnapshot('incomplete_payload', {
      source,
      feedTimestampMs,
      fetchedAtMs: nowMs,
      lastActiveAlertMs: prevMeta.lastActiveAlertMs || 0,
      quietSinceMs: prevMeta.quietSinceMs || 0,
    });
  }

  const prevActiveMs = Number(prevMeta.lastActiveAlertMs) || 0;
  if (activeAlerts.length > 0) {
    const nextLastActiveAlertMs = Math.max(newestActiveChangedMs || 0, prevActiveMs);
    if (newestActiveChangedMs === null || (nowMs - newestActiveChangedMs) > UPSTREAM_FROZEN_AGE_MS) {
      return unavailableSnapshot('upstream_frozen', {
        source,
        feedTimestampMs,
        fetchedAtMs: nowMs,
        lastActiveAlertMs: nextLastActiveAlertMs,
        quietSinceMs: 0,
      });
    }
    activeAlerts.sort((a, b) => b.changedAtMs - a.changedAtMs || a.name.localeCompare(b.name));
    return {
      available: true,
      unavailableReason: '',
      alerts: activeAlerts,
      source,
      feedTimestampMs,
      fetchedAtMs: nowMs,
      totalMonitoredOblasts: MONITORED_OBLAST_COUNT,
      lastActiveAlertMs: nextLastActiveAlertMs,
      quietSinceMs: 0,
    };
  }

  // Zero active non-standing alerts: check if the upstream has been silent for >24h.
  const prevQuietSinceMs = Number(prevMeta.quietSinceMs) || 0;
  if (prevActiveMs > 0 && (nowMs - prevActiveMs) > UPSTREAM_FROZEN_AGE_MS) {
    return unavailableSnapshot('upstream_frozen', {
      source,
      feedTimestampMs,
      fetchedAtMs: nowMs,
      lastActiveAlertMs: prevActiveMs,
      quietSinceMs: prevQuietSinceMs || nowMs,
    });
  }
  const quietSinceMs = prevQuietSinceMs > 0 ? prevQuietSinceMs : nowMs;
  if ((nowMs - quietSinceMs) > UPSTREAM_FROZEN_AGE_MS) {
    return unavailableSnapshot('upstream_frozen', {
      source,
      feedTimestampMs,
      fetchedAtMs: nowMs,
      lastActiveAlertMs: prevActiveMs,
      quietSinceMs,
    });
  }

  return {
    available: true,
    unavailableReason: '',
    alerts: [],
    source,
    feedTimestampMs,
    fetchedAtMs: nowMs,
    totalMonitoredOblasts: MONITORED_OBLAST_COUNT,
    lastActiveAlertMs: prevActiveMs,
    quietSinceMs,
  };
}

/**
 * Reconciles a new Ubilling poll against the previous relay state, holding
 * cleared alerts for CLEAR_HOLD_MS (90s) so flapping alerts do not flicker.
 */
function reconcileUkraineAlertsState(prevState, rawPayload, nowMs = Date.now()) {
  const evaluated = evaluateUkraineAlertsPayload(rawPayload, nowMs, {
    lastActiveAlertMs: prevState?.lastActiveAlertMs || 0,
    quietSinceMs: prevState?.quietSinceMs || 0,
  });

  if (!evaluated.available) {
    return {
      ...evaluated,
      activeMap: (prevState && prevState.activeMap && typeof prevState.activeMap === 'object')
        ? prevState.activeMap
        : {},
    };
  }

  const prevMap = (prevState && prevState.activeMap && typeof prevState.activeMap === 'object')
    ? prevState.activeMap
    : {};
  const nextMap = {};

  // Record all currently active oblasts (clearing any pending hold).
  for (const alert of evaluated.alerts) {
    nextMap[alert.id] = {
      id: alert.id,
      name: alert.name,
      nameUk: alert.nameUk,
      changedAtMs: alert.changedAtMs,
      clearedAtMs: 0,
      held: false,
    };
  }

  // Retain recently cleared oblasts for CLEAR_HOLD_MS.
  for (const [id, prevEntry] of Object.entries(prevMap)) {
    if (nextMap[id]) continue;
    const clearedAtMs = prevEntry.clearedAtMs > 0 ? prevEntry.clearedAtMs : nowMs;
    if ((nowMs - clearedAtMs) < CLEAR_HOLD_MS) {
      nextMap[id] = {
        id: prevEntry.id,
        name: prevEntry.name,
        nameUk: prevEntry.nameUk,
        changedAtMs: prevEntry.changedAtMs,
        clearedAtMs,
        held: true,
      };
    }
  }

  const alerts = Object.values(nextMap)
    .map(({ id, name, nameUk, changedAtMs, held }) => ({
      id,
      name,
      nameUk,
      changedAtMs,
      held,
    }))
    .sort((a, b) => Number(a.held) - Number(b.held) || b.changedAtMs - a.changedAtMs || a.name.localeCompare(b.name));

  return {
    available: true,
    unavailableReason: '',
    alerts,
    source: evaluated.source,
    feedTimestampMs: evaluated.feedTimestampMs,
    fetchedAtMs: nowMs,
    totalMonitoredOblasts: MONITORED_OBLAST_COUNT,
    lastActiveAlertMs: evaluated.lastActiveAlertMs,
    quietSinceMs: evaluated.quietSinceMs,
    activeMap: nextMap,
  };
}

module.exports = {
  KYIV_TIMEZONE,
  FEED_MAX_AGE_MS,
  UPSTREAM_FROZEN_AGE_MS,
  CLEAR_HOLD_MS,
  MONITORED_OBLAST_COUNT,
  UKRAINE_OBLAST_DIRECTORY,
  parseKyivTimestampMs,
  isStandingAlertRegion,
  resolveUkraineRegion,
  translateUkraineRegionName,
  evaluateUkraineAlertsPayload,
  reconcileUkraineAlertsState,
};
