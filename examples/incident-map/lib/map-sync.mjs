import { createHmac, timingSafeEqual } from 'node:crypto';
import { haversineKm } from '../../../shared/geo-distance.js';

export const DEFAULT_TIMESTAMP_TOLERANCE_SECONDS = 300;

function readHeader(headers, name) {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(value)) return value[0] ?? '';
      return typeof value === 'string' ? value : '';
    }
  }
  return '';
}

export function verifyWebhookSignature(
  rawBody,
  headers,
  signingSecret,
  nowMs = Date.now(),
  toleranceSeconds = DEFAULT_TIMESTAMP_TOLERANCE_SECONDS,
) {
  if (!signingSecret || typeof signingSecret !== 'string') {
    return { ok: false, reason: 'missing_secret' };
  }
  const ts = readHeader(headers, 'x-wm-timestamp').trim();
  const deliveryId = readHeader(headers, 'x-wm-delivery-id').trim();
  const sig = readHeader(headers, 'x-wm-signature').trim();
  if (!ts || !deliveryId) {
    return { ok: false, reason: 'missing_headers' };
  }
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(nowMs / 1000 - tsNum) > toleranceSeconds) {
    return { ok: false, reason: 'timestamp_out_of_window' };
  }
  const match = /^sha256=([0-9a-f]{64})$/.exec(sig);
  if (!match) {
    return { ok: false, reason: 'malformed_signature' };
  }
  const expected = createHmac('sha256', signingSecret)
    .update(`${ts}.${deliveryId}.${rawBody}`)
    .digest();
  const actual = Buffer.from(match[1], 'hex');
  if (!timingSafeEqual(actual, expected)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true, deliveryId, timestampSeconds: tsNum };
}

export function describeCoverageBanner(coverage, upstreamUnavailable, totalIncidents) {
  if (upstreamUnavailable || coverage?.state === 'outage') {
    return {
      kind: 'unavailable',
      label: 'Data unavailable',
      detail: coverage?.detail || 'Incident store or expected upstream sources are unavailable. Do not treat an empty map as a quiet area.',
    };
  }
  if (coverage?.state === 'stale') {
    return {
      kind: 'stale',
      label: 'Stale coverage',
      detail: coverage?.detail || 'One or more sources exceeded their freshness budget.',
    };
  }
  if (coverage?.state === 'partial') {
    return {
      kind: 'degraded',
      label: 'Degraded coverage',
      detail: coverage?.detail || `Partial source degradation in ${(coverage?.degradedCountries ?? []).join(', ') || 'requested scope'}.`,
    };
  }
  if (coverage?.state === 'unsupported') {
    return {
      kind: 'unsupported',
      label: 'Unsupported area',
      detail: coverage?.detail || 'Requested countries are outside active public safety incident coverage.',
    };
  }
  if (totalIncidents === 0) {
    return {
      kind: 'quiet',
      label: 'Quiet (verified healthy)',
      detail: 'Expected sources are healthy and no incidents match the active filters.',
    };
  }
  return {
    kind: 'healthy',
    label: 'Healthy coverage',
    detail: `${coverage?.healthySourceCount ?? 0}/${coverage?.expectedSourceCount ?? 0} expected sources healthy.`,
  };
}

export function safeHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
}

function buildAttribution(incident) {
  return (incident.sources ?? []).map((src) => ({
    source: src.source,
    publisherFamily: src.publisherFamily,
    authority: src.authority,
    url: safeHttpUrl(src.originalUrl),
    publishedAt: src.publishedAt,
  }));
}

function formatUncertaintyLabel(precision, uncertaintyRadiusKm, areaName = '') {
  const radius = Number.isFinite(uncertaintyRadiusKm) && uncertaintyRadiusKm > 0
    ? ` (+/- ${uncertaintyRadiusKm} km)`
    : '';
  if (precision === 'point') return `exact pin${radius}`;
  if (precision === 'locality') return `locality pin${radius}`;
  if (precision === 'region') return `approximate region${radius}`;
  if (precision === 'multi_area') return areaName ? `multi-area (${areaName})${radius}` : `multi-area${radius}`;
  return 'unlocated';
}

export function toGeoJsonAndUnlocated(incidents) {
  const features = [];
  const unlocated = [];

  for (const incident of incidents) {
    const loc = incident.location;
    const baseProps = {
      id: incident.id,
      revision: incident.revision,
      title: incident.title,
      summary: incident.summary,
      incidentClass: incident.incidentClass,
      severity: incident.severity,
      confidence: incident.confidence,
      lifecycle: incident.lifecycle,
      occurredAt: incident.timestamps?.occurredAt ?? 0,
      updatedAt: incident.timestamps?.updatedAt ?? 0,
      attribution: buildAttribution(incident),
    };

    if (!loc || loc.precision === 'unknown' || loc.renderMode === 'suppress_pin') {
      unlocated.push({
        ...baseProps,
        countryCode: loc?.countryCode || '',
        locationLabel: loc?.label || 'Unknown location',
        precision: loc?.precision || 'unknown',
        renderMode: loc?.renderMode || 'suppress_pin',
        reason: loc?.precision === 'unknown' ? 'unknown_location' : 'suppress_pin',
      });
      continue;
    }

    if (loc.precision === 'multi_area') {
      const areasWithCoords = (loc.areas ?? []).filter((area) => area.hasCoordinates);
      if (areasWithCoords.length === 0) {
        unlocated.push({
          ...baseProps,
          countryCode: loc.countryCode || '',
          locationLabel: loc.label || 'Multi-area without coordinates',
          precision: 'multi_area',
          renderMode: loc.renderMode,
          reason: 'no_coordinates',
        });
        continue;
      }
      areasWithCoords.forEach((area, index) => {
        features.push({
          type: 'Feature',
          id: `${incident.id}#area-${index}`,
          geometry: {
            type: 'Point',
            coordinates: [area.longitude, area.latitude],
          },
          properties: {
            ...baseProps,
            countryCode: area.countryCode || loc.countryCode,
            locationLabel: area.name || loc.label,
            precision: 'multi_area',
            renderMode: loc.renderMode,
            approximate: true,
            uncertaintyRadiusKm: area.uncertaintyRadiusKm ?? 0,
            uncertaintyLabel: formatUncertaintyLabel('multi_area', area.uncertaintyRadiusKm, area.name),
          },
        });
      });
      continue;
    }

    if (!loc.hasCoordinates) {
      unlocated.push({
        ...baseProps,
        countryCode: loc.countryCode || '',
        locationLabel: loc.label || 'Unlocated',
        precision: loc.precision,
        renderMode: loc.renderMode,
        reason: 'no_coordinates',
      });
      continue;
    }

    features.push({
      type: 'Feature',
      id: incident.id,
      geometry: {
        type: 'Point',
        coordinates: [loc.longitude, loc.latitude],
      },
      properties: {
        ...baseProps,
        countryCode: loc.countryCode,
        locationLabel: loc.label,
        precision: loc.precision,
        renderMode: loc.renderMode,
        approximate: Boolean(loc.approximate),
        uncertaintyRadiusKm: loc.uncertaintyRadiusKm ?? 0,
        uncertaintyLabel: formatUncertaintyLabel(loc.precision, loc.uncertaintyRadiusKm),
      },
    });
  }

  return {
    geojson: {
      type: 'FeatureCollection',
      features,
    },
    unlocated,
  };
}

function isCursorOrCheckpointError(err) {
  const violations = Array.isArray(err?.violations)
    ? err.violations.map((v) => v?.description ?? '').join(' ')
    : '';
  const msg = `${err?.code ?? ''} ${err?.message ?? err ?? ''} ${violations}`;
  return /CURSOR_EXPIRED|CURSOR_MALFORMED|CURSOR_FILTER_MISMATCH|CURSOR_ACCESS_MISMATCH|HTTP 400/i.test(msg);
}

const DEFAULT_BACKFILL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SEEN_IDS = 5_000;
export const MAX_SYNC_PAGES = 100;
const EU_COUNTRIES = new Set('AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE'.split(' '));
const CONFIDENCE_RANK = { low_unverified: 1, single_source: 2, corroborated: 3, confirmed: 4 };
const SEVERITY_RANK = Object.freeze({
  unknown: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
});

function normalizeBbox(bbox) {
  if (!bbox) return null;
  if (typeof bbox === 'string') {
    const parts = bbox.split(',').map((p) => Number(p.trim()));
    if (parts.length === 4 && parts.every(Number.isFinite)) {
      return { minLon: parts[0], minLat: parts[1], maxLon: parts[2], maxLat: parts[3] };
    }
    return null;
  }
  if (typeof bbox === 'object' && [bbox.minLon, bbox.minLat, bbox.maxLon, bbox.maxLat].every(Number.isFinite)) {
    return { minLon: bbox.minLon, minLat: bbox.minLat, maxLon: bbox.maxLon, maxLat: bbox.maxLat };
  }
  return null;
}

function normalizeRadius(query) {
  if (query?.radius && typeof query.radius === 'object') {
    const { lat, lon, radiusKm } = query.radius;
    if ([lat, lon, radiusKm].every(Number.isFinite) && radiusKm > 0) {
      return { lat, lon, radiusKm };
    }
    return null;
  }
  if (query?.lat !== undefined && query?.lon !== undefined && query?.radiusKm !== undefined) {
    const lat = Number(query.lat);
    const lon = Number(query.lon);
    const radiusKm = Number(query.radiusKm);
    if ([lat, lon, radiusKm].every(Number.isFinite) && radiusKm > 0) {
      return { lat, lon, radiusKm };
    }
  }
  return null;
}

export function toRestQuery(query = {}) {
  const { radius, ...wire } = query;
  if (radius) {
    const point = normalizeRadius(query);
    if (!point) throw new TypeError('Invalid radius');
    Object.assign(wire, point);
  }
  if (query.bbox && typeof query.bbox === 'object') {
    const box = normalizeBbox(query.bbox);
    if (!box) throw new TypeError('Invalid bbox');
    wire.bbox = [box.minLon, box.minLat, box.maxLon, box.maxLat].join(',');
  }
  return wire;
}

function normalizeFilterList(values, transform = (v) => v) {
  if (!Array.isArray(values) || values.length === 0) return [];
  return [...new Set(values.flatMap(v => String(v).split(',')).map(v => transform(v.trim())).filter(Boolean))].sort();
}

function normalizeQuery(raw = {}) {
  const statuses = normalizeFilterList(raw.statuses, (s) => s.toLowerCase());
  return {
    from: raw.from || 0,
    to: raw.to || 0,
    timeField: raw.timeField?.trim().toLowerCase() === 'updated_at' ? 'updated_at' : 'occurred_at',
    euOnly: Boolean(raw.euOnly),
    countries: normalizeFilterList(raw.countries, (c) => c.toUpperCase()),
    categories: normalizeFilterList(raw.categories, (c) => c.toLowerCase()),
    minSeverity: raw.minSeverity ? String(raw.minSeverity).trim().toLowerCase() : null,
    statuses: statuses.length > 0 ? statuses : ['developing', 'new'],
    minConfidence: raw.minConfidence ? String(raw.minConfidence).trim().toLowerCase() : null,
    includeApproximate: Boolean(raw.includeApproximate),
    includeUnknownLocation: Boolean(raw.includeUnknownLocation),
    bbox: normalizeBbox(raw.bbox),
    radius: normalizeRadius(raw),
  };
}

// Mirror matchIncident on the wire format. Approximation only restricts spatial queries.
function matchesLocation(location, filter) {
  if (filter.euOnly || filter.countries.length) {
    const codes = [location?.countryCode, ...(location?.countryCodes ?? [])];
    if (!codes.some(code => code && (!filter.euOnly || EU_COUNTRIES.has(code.toUpperCase()))
      && (!filter.countries.length || filter.countries.includes(code.toUpperCase())))) return false;
  }
  const { bbox, radius } = filter;
  if (!location || location.precision === 'unknown') return !bbox && !radius && filter.includeUnknownLocation;
  if (!bbox && !radius) return true;
  if (!location.eligibleForPreciseMapQuery && !filter.includeApproximate) return false;
  const points = (location.precision === 'multi_area' ? location.areas ?? [] : [location])
    .filter(point => point.hasCoordinates);
  if (bbox && !points.some(({ longitude, latitude }) => longitude >= bbox.minLon && longitude <= bbox.maxLon
    && latitude >= bbox.minLat && latitude <= bbox.maxLat)) return false;
  return !radius || points.some(({ latitude, longitude }) =>
    haversineKm(radius.lat, radius.lon, latitude, longitude) <= radius.radiusKm);
}

function windowStart(filter, nowMs) {
  return filter.from || Math.max(0, (filter.to || nowMs) - DEFAULT_BACKFILL_WINDOW_MS);
}

function recordBoundedId(set, id) {
  if (set.size >= MAX_SEEN_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(id);
}

export class IncidentMapStore {
  constructor(opts = {}) {
    this.incidents = new Map();
    this.highestRevisionById = new Map();
    this.checkpoint = '';
    this.lastWebhookRecoveryCheckpoint = '';
    this.lastWebhookRecoveryFilter = null;
    this.queryFilter = normalizeQuery(opts.query);
    this.windowFromMs = windowStart(this.queryFilter, 0);
    this.needsBackfill = true;
    this.backfillQueue = null;
    this.coverage = null;
    this.upstreamUnavailable = false;
    this.seenDeliveryIds = new Set();
    this.seenEventIds = new Set();
    this.syncMode = 'idle';
    this.stats = {
      backfills: 0,
      pagesFetched: 0,
      webhooksAccepted: 0,
      webhooksDuplicate: 0,
      webhooksRejected: 0,
      reconciliations: 0,
      expiredCheckpointRecoveries: 0,
    };
  }

  isWithinWindow(incident, from = this.windowFromMs) {
    const ts = this.queryFilter.timeField === 'updated_at'
      ? incident.timestamps?.updatedAt
      : incident.timestamps?.occurredAt || incident.timestamps?.firstSeenAt;
    return ts >= from && (!this.queryFilter.to || ts <= this.queryFilter.to);
  }

  matchesActiveQuery(incident) {
    const filter = this.queryFilter;
    return this.isWithinWindow(incident)
      && filter.statuses.includes(incident.lifecycle)
      && (!filter.categories.length || filter.categories.includes(incident.incidentClass))
      && (!filter.minSeverity || SEVERITY_RANK[incident.severity] >= SEVERITY_RANK[filter.minSeverity])
      && (!filter.minConfidence || CONFIDENCE_RANK[incident.confidence] >= CONFIDENCE_RANK[filter.minConfidence])
      && matchesLocation(incident.location, filter);
  }

  upsertIncident(incident, authoritative = false) {
    const highest = this.highestRevisionById.get(incident.id) ?? 0;
    if (incident.revision < highest || (!authoritative && incident.revision === highest && !this.incidents.has(incident.id))) {
      return false;
    }
    this.highestRevisionById.set(incident.id, incident.revision);
    if (!this.matchesActiveQuery(incident)) {
      this.incidents.delete(incident.id);
      return false;
    }
    this.incidents.set(incident.id, incident);
    return true;
  }

  removeIncident(incidentId, revision = 0) {
    const highest = this.highestRevisionById.get(incidentId) ?? 0;
    if (revision > 0 && revision < highest) {
      return false;
    }
    if (revision > highest || !this.highestRevisionById.has(incidentId)) {
      this.highestRevisionById.set(incidentId, revision);
    }
    this.#pendingRemovals?.add(incidentId);
    return this.incidents.delete(incidentId);
  }

  #syncTail;
  #snapshotSource;
  #pendingRemovals;

  async #serialize(operation) {
    const previous = this.#syncTail;
    const { promise, resolve } = Promise.withResolvers();
    this.#syncTail = promise;
    if (previous) await previous;
    try {
      return await operation();
    } finally {
      if (this.#syncTail === promise) this.#syncTail = undefined;
      resolve();
    }
  }

  backfill(fetchListIncidents, query, nowMs = Date.now(), maxPages = MAX_SYNC_PAGES) {
    return this.#serialize(() => this.#backfill(fetchListIncidents, query, nowMs, maxPages));
  }

  async #backfill(fetchListIncidents, query, nowMs, maxPages) {
    this.needsBackfill = true;
    this.#snapshotSource = null;
    this.backfillQueue = [];
    try {
      const wire = toRestQuery(query);
      await this.#loadSnapshot(fetchListIncidents, wire, nowMs, maxPages);
      if (!this.needsBackfill) this.#snapshotSource = { fetchListIncidents, query: wire, maxPages };
    } finally {
      // Replay acknowledged events on the new snapshot or the retained map on failure.
      const queue = this.backfillQueue;
      this.backfillQueue = null;
      for (const { payload, receivedAt } of queue) this.#applyChange(payload, receivedAt);
    }
    return this.getPublicState(nowMs);
  }

  async #loadSnapshot(fetchListIncidents, query, nowMs, maxPages) {
    const nextMap = new Map();
    const nextRevisions = new Map();
    let cursor = '';
    let latestCheckpoint = '';
    let latestCoverage = null;
    let upstreamUnavailable = false;
    let attempts = 0;
    const filter = normalizeQuery(query);
    if (this.syncMode === 'idle') {
      this.queryFilter = filter;
      this.windowFromMs = windowStart(filter, nowMs);
    }

    try {
      while (attempts < 2) {
        attempts += 1;
        nextMap.clear();
        nextRevisions.clear();
        latestCheckpoint = '';
        cursor = '';
        let pages = 0;
        try {
          while (true) {
            pages += 1;
            const page = await fetchListIncidents({ ...query, ...(cursor ? { cursor } : {}) });
            this.stats.pagesFetched += 1;
            latestCoverage = page.coverage ?? null;
            upstreamUnavailable = Boolean(page.upstreamUnavailable);
            const nonAdvancingCursor = Boolean(page.hasMore) && (!page.nextCursor || page.nextCursor === cursor);
            if (upstreamUnavailable || nonAdvancingCursor) {
              this.coverage = latestCoverage;
              this.upstreamUnavailable = true;
              this.syncMode = 'backfill_unavailable';
              return;
            }
            if (page.syncCheckpoint) {
              latestCheckpoint = page.syncCheckpoint;
            }
            for (const inc of page.incidents ?? []) {
              const existing = nextMap.get(inc.id);
              if (!existing || inc.revision >= existing.revision) {
                nextMap.set(inc.id, inc);
                nextRevisions.set(inc.id, inc.revision);
              }
            }
            if (!page.hasMore || !page.nextCursor) {
              break;
            }
            if (pages >= maxPages) {
              throw new Error(`Backfill pagination exceeded maxPages (${maxPages})`);
            }
            cursor = page.nextCursor;
          }
          break;
        } catch (err) {
          if (cursor && isCursorOrCheckpointError(err) && attempts < 2) {
            this.stats.expiredCheckpointRecoveries += 1;
            continue;
          }
          throw err;
        }
      }

      // Preserve prior removal revisions across a full refresh so delayed
      // deliveries cannot restore pins absent from the authoritative result.
      for (const [id, revision] of this.highestRevisionById) {
        if (!nextMap.has(id)) nextRevisions.set(id, revision);
      }
      this.needsBackfill = false;
      this.incidents = nextMap;
      this.highestRevisionById = nextRevisions;
      this.checkpoint = latestCheckpoint;
      this.queryFilter = filter;
      this.windowFromMs = windowStart(filter, nowMs);
      this.coverage = latestCoverage;
      this.upstreamUnavailable = upstreamUnavailable;
      this.syncMode = 'backfilled';
      this.stats.backfills += 1;
    } catch (err) {
      this.syncMode = 'backfill_unavailable';
      this.upstreamUnavailable = true;
      throw err;
    }
  }

  #applyChange(payload, receivedAt) {
    this.windowFromMs = Math.max(this.windowFromMs, windowStart(this.queryFilter, receivedAt));
    if (payload.changeKind === 'upsert' && payload.incident) {
      const { incident } = payload;
      // A checkpoint may still include the removed member, so changes alone
      // cannot confirm re-entry. Only a fresh snapshot can break this tie.
      if (!this.incidents.has(incident.id) && this.highestRevisionById.get(incident.id) === incident.revision
        && this.matchesActiveQuery(incident) && !this.needsBackfill && this.#snapshotSource) {
        this.needsBackfill = true;
        const source = this.#snapshotSource;
        void this.#serialize(() => {
          // A queued snapshot may already have replaced the active query.
          if (source !== this.#snapshotSource) return;
          return this.#backfill(source.fetchListIncidents, source.query, receivedAt, source.maxPages);
        }).catch(() => {
          // #loadSnapshot exposes the failure and leaves the next reconcile in snapshot mode.
        });
      } else {
        this.upsertIncident(incident);
      }
    } else {
      this.removeIncident(payload.incidentId, payload.revision ?? 0);
    }
  }

  applyWebhook(rawBody, headers, signingSecret, nowMs = Date.now()) {
    const verified = verifyWebhookSignature(rawBody, headers, signingSecret, nowMs);
    if (!verified.ok) {
      this.stats.webhooksRejected += 1;
      return { ok: false, status: 401, reason: verified.reason };
    }

    let envelope;
    try {
      envelope = JSON.parse(rawBody);
    } catch {
      this.stats.webhooksRejected += 1;
      return { ok: false, status: 400, reason: 'invalid_json' };
    }

    const payload = envelope?.payload;
    if (!payload || typeof payload.incidentId !== 'string' || typeof payload.eventId !== 'string') {
      this.stats.webhooksRejected += 1;
      return { ok: false, status: 400, reason: 'invalid_payload' };
    }

    if (this.seenDeliveryIds.has(verified.deliveryId) || this.seenEventIds.has(payload.eventId)) {
      this.stats.webhooksDuplicate += 1;
      return { ok: true, status: 200, duplicate: true };
    }

    recordBoundedId(this.seenDeliveryIds, verified.deliveryId);
    recordBoundedId(this.seenEventIds, payload.eventId);
    this.stats.webhooksAccepted += 1;

    // A webhook checkpoint may already include unchanged incidents missing from this map.
    if (payload.recovery?.checkpoint) {
      this.lastWebhookRecoveryCheckpoint = payload.recovery.checkpoint;
      this.lastWebhookRecoveryFilter = payload.recovery.filter ?? null;
    }

    if (this.backfillQueue) {
      this.backfillQueue.push({ payload, receivedAt: nowMs });
      return { ok: true, status: 200, duplicate: false };
    }

    this.#applyChange(payload, nowMs);
    if (!this.needsBackfill && !this.syncMode.startsWith('reconcile_')) this.syncMode = 'webhook_live';
    return { ok: true, status: 200, duplicate: false };
  }

  reconcile(fetchListIncidentChanges, fetchListIncidents, query, nowMs = Date.now(), maxPages = MAX_SYNC_PAGES) {
    return this.#serialize(() => this.#reconcile(fetchListIncidentChanges, fetchListIncidents, query, nowMs, maxPages));
  }

  async #reconcile(fetchListIncidentChanges, fetchListIncidents, query, nowMs, maxPages) {
    if (this.needsBackfill || !this.checkpoint || JSON.stringify(this.queryFilter) !== JSON.stringify(normalizeQuery(query))) {
      return this.#backfill(fetchListIncidents, query, nowMs, maxPages);
    }

    if (!query?.from && !query?.to) {
      this.windowFromMs = windowStart(this.queryFilter, nowMs);
      for (const [id, incident] of this.incidents) {
        if (!this.isWithinWindow(incident)) this.incidents.delete(id);
      }
    }
    const wire = toRestQuery(query);
    let pages = 0;
    try {
      while (true) {
        pages += 1;
        const removed = new Set();
        this.#pendingRemovals = removed;
        const page = await fetchListIncidentChanges({ ...wire, checkpoint: this.checkpoint });
        this.#pendingRemovals = null;
        this.coverage = page.coverage ?? this.coverage;
        this.upstreamUnavailable = Boolean(page.upstreamUnavailable);
        if (page.upstreamUnavailable) {
          this.syncMode = 'reconcile_incomplete';
          return this.getPublicState(nowMs);
        }
        for (const change of page.changes ?? []) {
          if (change.changeType === 'upsert' && change.incident) {
            // This page may predate a signed removal. Its checkpoint would
            // suppress re-entry at the same revision, so require a snapshot.
            if (removed.has(change.incident.id)) this.needsBackfill = true;
            else this.upsertIncident(change.incident, true);
          } else {
            this.removeIncident(change.incidentId, change.revision ?? 0);
          }
        }
        if (this.needsBackfill) {
          this.syncMode = 'reconcile_incomplete';
          return this.getPublicState(nowMs);
        }
        const nextCheckpoint = page.nextCheckpoint || '';
        const done = Boolean(page.caughtUp) && !page.hasMore;
        const stalled = !nextCheckpoint || nextCheckpoint === this.checkpoint;
        if (nextCheckpoint) this.checkpoint = nextCheckpoint;
        if (done) break;
        if (stalled || pages >= maxPages) {
          this.syncMode = stalled ? 'reconcile_stalled' : 'reconcile_incomplete';
          return this.getPublicState(nowMs);
        }
      }
      this.syncMode = 'reconciled';
      this.stats.reconciliations += 1;
      return this.getPublicState(nowMs);
    } catch (err) {
      this.#pendingRemovals = null;
      if (isCursorOrCheckpointError(err)) {
        this.stats.expiredCheckpointRecoveries += 1;
        const state = await this.#backfill(fetchListIncidents, query, nowMs, maxPages);
        if (this.needsBackfill) return state;
        this.syncMode = 'fallback_full_backfill';
        return { ...state, syncMode: this.syncMode };
      }
      throw err;
    }
  }

  getPublicState(nowMs = Date.now()) {
    const from = Math.max(this.windowFromMs, windowStart(this.queryFilter, nowMs));
    const sortedIncidents = [...this.incidents.values()]
      .filter(incident => this.isWithinWindow(incident, from))
      .sort((a, b) => a.id.localeCompare(b.id));
    const { geojson, unlocated } = toGeoJsonAndUnlocated(sortedIncidents);
    const status = describeCoverageBanner(this.coverage, this.upstreamUnavailable, sortedIncidents.length);
    return {
      geojson,
      unlocated,
      pinCount: geojson.features.length,
      unlocatedCount: unlocated.length,
      totalIncidents: sortedIncidents.length,
      status,
      coverage: this.coverage,
      upstreamUnavailable: this.upstreamUnavailable,
      checkpointPresent: Boolean(this.checkpoint),
      syncMode: this.syncMode,
      stats: { ...this.stats },
    };
  }
}
