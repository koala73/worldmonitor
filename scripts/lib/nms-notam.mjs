// Pure helpers for the FAA NOTAM Management Service (NMS-API) seeder
// (scripts/seed-notam-nms.mjs): classify GeoJSON NOTAMs, compact them into the
// seeder's Redis state, apply delta pulls, and project the state into the two
// published keys (airport closures + the airspace map layer).
//
// No I/O here, so tests drive it with fixtures cut from real staging payloads.
// Lives under scripts/ because Railway seed crons build from a scripts-rooted
// source (see scripts/lib/airport-notify-location.mjs).

// Q-code subjects (letters 2-3 of the selection code) for airspace a pilot can
// be kept out of. ATS routes (QAR*) are deliberately absent: route closures are
// navigation detail, not a place on the map.
const AIRSPACE_KIND_BY_SUBJECT = {
  RP: 'prohibited',
  RR: 'restricted',
  RT: 'restricted',
  RD: 'danger',
  RM: 'military',
  RA: 'reserved',
  RO: 'overflight',
};
// FIR, UIR, control area, TMA, control zone, upper control area, ATZ.
const CLOSABLE_AIRSPACE_SUBJECTS = new Set(['AF', 'AU', 'AE', 'AT', 'AC', 'AH', 'AZ']);
const TFR_TEXT = /\bTEMPORARY FLIGHT RESTRICTIONS?\b/;

// Aerodrome closure: Q-code FALC ("aerodrome closed") or a NOTAM whose E) line
// leads with the closure. The ICAO classifier in seed-aviation.mjs also takes
// FA+XX/AS/AU and "AD NOT AVBL"; on the full NMS set those flag routine
// notices ("AD NOT AVBL AS ALTN AD", "AD HOC SLOTS NOT PERMITTED") as closures
// at a third of the monitored airports, so NMS uses this stricter rule.
const CLOSURE_TEXT = /^(?:AD|AERODROME|AIRPORT)(?: AP)? (?:CLSD|CLOSED)\b/;
// A closure that still admits traffic ("CLSD TO NON SKED TRANSIENT GA ACFT EXC
// 24HR PPR") is a restriction, not a closed airport.
const PARTIAL_CLOSURE_TEXT = /\b(?:CLSD|CLOSED) TO\b|\bEXC(?:EPT)?\b|\bPPR\b/;
const EXCEPTION_TEXT = /\bEXC(?:EPT)?\b|\bPPR\b/;
// "CLSD TO ALL TFC" with no exception closes the aerodrome outright.
const CLOSED_TO_ALL_TEXT = /\b(?:CLSD|CLOSED) TO ALL (?:TFC|TRAFFIC|ACFT|FLIGHTS|FLTS?)\b/;
// A closure to one narrow traffic class leaves airline service running, e.g.
// KLAX's standing "CLSD TO NON SKED TRANSIENT GA ACFT EXC 24HR PPR", or KDCA's
// "CLSD TO DIVERSION ACFT" after a ground stop. Counting these flagged major US
// hubs as disrupted. Only the classes listed here drop;
// any other "CLSD TO <class>" (civil, commercial, IFR, size limits) still
// counts as a restriction.
export const NARROW_CLOSURE_TEXT = /\b(?:CLSD|CLOSED) (?:TO|FOR) (?:NON[- ]?SKED|TRANSIENT|VISITING|GA|ULTRALIGHT|STUDENT|TRG|TRAINING|CIV(?:IL)? TRG|PRKG|PARKING|MIL(?:ITARY)? ACFT|[A-Z]{1,3}-\d{1,3}[A-Z]?|COMMERCIAL AIR CARRIER DIVERTS|DIVERSION(?:S| ACFT)?)\b/;
const AIRPORT_RESTRICTION_SUBJECTS = new Set(['RA', 'RO', 'RT', 'RR', 'RP']);

// Written by seed-notam-nms.mjs, read by seed-aviation.mjs's NOTAM side-car.
export const NMS_CLOSURES_KEY = 'aviation:notam:nms:closures:v1';
// Set (no TTL) by the first production NMS publish. From then on NMS is the
// primary closure source, and seed-aviation will not publish without it.
export const NMS_ACTIVATION_KEY = 'seed-activated:aviation:notam-nms:v1';
// seed-notam-nms.mjs's 20-minute health budget (MAX_STALE_MIN) plus 10 minutes
// of grace for a slow run. Older NMS closures are not a current observation
// and must not be republished as one.
export const NMS_CLOSURES_MAX_AGE_MS = 30 * 60_000;

export const AIRSPACE_KINDS = Object.freeze(['closure', 'tfr', 'prohibited', 'restricted', 'danger', 'military', 'reserved', 'overflight']);

const TEXT_MAX = 280;
const MAX_DRAWN_RADIUS_NM = 250;
const UPCOMING_HORIZON_MS = 24 * 3600_000;
const EARTH_RADIUS_NM = 3440.065;
// FAA NMS synthesizes 36-sided (37-vertex closed) polygons for circular
// notices, including whole-FIR 999 NM notices. Detect those rings so we store
// { c, r } instead of 37 coordinate pairs and enforce MAX_DRAWN_RADIUS_NM.
const SYNTHESIZED_CIRCLE_VERTICES = 37;
const CIRCLE_MAX_RADIAL_DEVIATION = 0.12;
// 36 uniform steps around 360° = 10°/step; allow mild geodesic distortion at
// high latitudes while rejecting irregular polygons with angular gaps.
const CIRCLE_STEP_DEG = 360 / (SYNTHESIZED_CIRCLE_VERTICES - 1);
const CIRCLE_MAX_STEP_DEVIATION_DEG = 4;

function haversineNm(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
  return EARTH_RADIUS_NM * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function bearingDeg(from, to) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const lat1 = toRad(from[1]);
  const lat2 = toRad(to[1]);
  const dLon = toRad(to[0] - from[0]);
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180) / Math.PI;
}

/**
 * Detect an FAA-synthesized 37-vertex circular ring (equal radius and uniform
 * ~10° angular progression) and return its center and radius in NM, or null
 * for any genuine polygon.
 */
export function fitSynthesizedCircle(ring) {
  if (!Array.isArray(ring) || ring.length !== SYNTHESIZED_CIRCLE_VERTICES) return null;
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (!validPosition(first) || !validPosition(last)) return null;
  if (Math.abs(first[0] - last[0]) > 1e-3 || Math.abs(first[1] - last[1]) > 1e-3) return null;
  const pts = ring.slice(0, -1);
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const pt of pts) {
    if (!validPosition(pt)) return null;
    const [lon, lat] = pt;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }
  let centerLon;
  if (maxLon - minLon > 180) {
    // Antimeridian-crossing ring: shift negative longitudes into [0, 360].
    let sMin = Infinity;
    let sMax = -Infinity;
    for (const [lon] of pts) {
      const shifted = lon < 0 ? lon + 360 : lon;
      if (shifted < sMin) sMin = shifted;
      if (shifted > sMax) sMax = shifted;
    }
    centerLon = (sMin + sMax) / 2;
    if (centerLon > 180) centerLon -= 360;
  } else {
    centerLon = (minLon + maxLon) / 2;
  }
  const centerLat = (minLat + maxLat) / 2;
  const center = [round(centerLon), round(centerLat)];
  let sumD = 0;
  const dists = new Array(pts.length);
  const anglesDeg = new Array(pts.length);
  for (let i = 0; i < pts.length; i++) {
    const d = haversineNm(center, pts[i]);
    dists[i] = d;
    sumD += d;
    anglesDeg[i] = bearingDeg(center, pts[i]);
  }
  const avgD = sumD / pts.length;
  if (!Number.isFinite(avgD) || avgD <= 0) return null;
  let maxDev = 0;
  for (const d of dists) {
    const dev = Math.abs(d - avgD) / avgD;
    if (dev > maxDev) maxDev = dev;
  }
  if (maxDev >= CIRCLE_MAX_RADIAL_DEVIATION) return null;
  // Require uniform ~10° monotonic angular progression so an irregular polygon
  // whose vertices happen to sit on a circle with large gaps is never collapsed.
  let sign = 0;
  let sweepDeg = 0;
  for (let i = 0; i < anglesDeg.length; i++) {
    let delta = anglesDeg[(i + 1) % anglesDeg.length] - anglesDeg[i];
    if (delta > 180) delta -= 360;
    else if (delta <= -180) delta += 360;
    if (delta === 0) return null;
    const dir = delta > 0 ? 1 : -1;
    if (sign === 0) sign = dir;
    else if (dir !== sign) return null;
    if (Math.abs(Math.abs(delta) - CIRCLE_STEP_DEG) > CIRCLE_MAX_STEP_DEVIATION_DEG) return null;
    sweepDeg += delta;
  }
  if (Math.abs(Math.abs(sweepDeg) - 360) > 1) return null;
  return { center, radiusNm: Math.round(avgD * 10) / 10 };
}

function upper(value) {
  return typeof value === 'string' ? value.toUpperCase() : '';
}

function normalizeText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/** Parse an NMS time ("2026-10-24T14:00:00Z", "...000Z"); PERM and blanks are open-ended (null). */
export function parseNmsTime(value) {
  if (typeof value !== 'string' || value === '' || value.toUpperCase() === 'PERM') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Parse the Q-line style "3939N04302E" / "512615N0003215W" into [lon, lat]. */
export function parseQCoordinates(value) {
  const m = typeof value === 'string' && value.trim().match(/^(\d{2})(\d{2})(\d{2})?([NS])(\d{3})(\d{2})(\d{2})?([EW])$/);
  if (!m) return null;
  const lat = (Number(m[1]) + Number(m[2]) / 60 + Number(m[3] || 0) / 3600) * (m[4] === 'S' ? -1 : 1);
  const lon = (Number(m[5]) + Number(m[6]) / 60 + Number(m[7] || 0) / 3600) * (m[8] === 'W' ? -1 : 1);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return [round(lon), round(lat)];
}

function round(n) {
  return Math.round(n * 1e4) / 1e4;
}

function validPosition(c) {
  return Array.isArray(c) && typeof c[0] === 'number' && typeof c[1] === 'number'
    && Number.isFinite(c[0]) && Number.isFinite(c[1]) && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;
}

/**
 * Reduce an NMS GeometryCollection to what the map draws: polygons when NMS
 * ships them, otherwise a centre point (geometry Point, else the Q-line
 * coordinates). Returns null when the NOTAM carries no position at all.
 */
export function compactGeometry(geometry, notam) {
  // Malformed members read as empty, so one bad feature cannot abort the sync.
  const parts = geometry?.type === 'GeometryCollection'
    ? (Array.isArray(geometry.geometries) ? geometry.geometries : [])
    : geometry ? [geometry] : [];
  const polygons = [];
  let point = null;
  for (const g of parts) {
    if (g?.type === 'Polygon') polygons.push(g.coordinates);
    else if (g?.type === 'MultiPolygon' && Array.isArray(g.coordinates)) polygons.push(...g.coordinates);
    else if (g?.type === 'Point' && !point && validPosition(g.coordinates)) point = [round(g.coordinates[0]), round(g.coordinates[1])];
  }
  let rings = polygons
    .map((poly) => (Array.isArray(poly?.[0]) ? poly[0] : null))
    .filter((ring) => Array.isArray(ring) && ring.length >= 4 && ring.every(validPosition))
    .map((ring) => ring.map(([lon, lat]) => [round(lon), round(lat)]));
  const qPoint = parseQCoordinates(notam?.coordinates);
  // Q-line radius 999 means "whole FIR", and a few NOTAMs carry 600+ NM: drawn
  // literally, one notice paints half a continent. Past the cap the map shows
  // a marker instead of a circle.
  const radiusNm = Number.parseFloat(notam?.radius);
  let drawnRadius = Number.isFinite(radiusNm) && radiusNm > 0 && radiusNm <= MAX_DRAWN_RADIUS_NM ? radiusNm : null;
  // Collapse FAA-synthesized 37-vertex circle rings back to { c, r } using the
  // fitted center and fitted radius together (or a marker when the ring exceeds
  // MAX_DRAWN_RADIUS_NM, e.g. 999 NM whole-FIR notices that previously slipped
  // past the radius cap as giant polygons).
  let circleCenter = null;
  let fallbackCenter = null;
  if (rings.length === 1) {
    const circle = fitSynthesizedCircle(rings[0]);
    if (circle) {
      rings = [];
      fallbackCenter = circle.center;
      if (circle.radiusNm > MAX_DRAWN_RADIUS_NM) {
        drawnRadius = null;
      } else {
        drawnRadius = circle.radiusNm;
        circleCenter = circle.center;
      }
    }
  }
  // The Q-line radius is measured from the Q-line point. The geometry Point is
  // often the aerodrome reference point instead, miles from the area, so a
  // drawn circle takes the collapsed circle's centre or the Q-line centre; a
  // marker keeps the finer Point (falling back to Q-line or collapsed centre).
  if (circleCenter) point = circleCenter;
  else if (drawnRadius !== null && qPoint && !rings.length) point = qPoint;
  if (!point) point = qPoint ?? fallbackCenter;
  if (!point && rings.length) point = rings[0][0];
  if (!point) return null;
  return {
    c: point,
    ...(drawnRadius !== null ? { r: drawnRadius } : {}),
    ...(rings.length ? { p: rings } : {}),
  };
}

/**
 * Classify one NMS NOTAM. Returns null when it matters to neither output.
 * @returns {{ airport?: 'closed' | 'restricted', airspace?: string } | null}
 */
export function classifyNotam(notam) {
  if (!notam || typeof notam !== 'object') return null;
  // A NOTAMC only announces a cancellation; the cancelled NOTAM itself comes
  // back with cancelationDate set, which is what removes it from state.
  if (notam.type === 'C') return null;
  const q = upper(notam.selectionCode);
  const subject = q.slice(1, 3);
  const condition = q.slice(3, 5);
  const text = normalizeText(upper(notam.text));
  const out = {};

  if (NARROW_CLOSURE_TEXT.test(text)) {
    // Not an airport disruption; the airspace checks below still apply.
  } else if (subject === 'FA' && condition === 'LC' || CLOSURE_TEXT.test(text)) {
    const closedToAll = CLOSED_TO_ALL_TEXT.test(text) && !EXCEPTION_TEXT.test(text);
    out.airport = closedToAll || !PARTIAL_CLOSURE_TEXT.test(text) ? 'closed' : 'restricted';
  } else if (AIRPORT_RESTRICTION_SUBJECTS.has(subject) && (condition === 'RE' || condition === 'RT')) {
    out.airport = 'restricted';
  }

  if (TFR_TEXT.test(text)) out.airspace = 'tfr';
  else if (AIRSPACE_KIND_BY_SUBJECT[subject]) out.airspace = AIRSPACE_KIND_BY_SUBJECT[subject];
  else if (CLOSABLE_AIRSPACE_SUBJECTS.has(subject) && condition === 'LC') out.airspace = 'closure';

  return out.airport || out.airspace ? out : null;
}

/**
 * Compact one GeoJSON feature into a state record, or null when irrelevant,
 * malformed, or already cancelled/expired at `nowMs`.
 */
export function compactFeature(feature, nowMs) {
  const notam = feature?.properties?.coreNOTAMData?.notam;
  if (!notam || typeof notam.id !== 'string' || notam.id === '') return null;
  const cls = classifyNotam(notam);
  if (!cls) return null;
  const end = parseNmsTime(notam.effectiveEnd);
  const cancelledAt = parseNmsTime(notam.cancelationDate);
  if (end !== null && end <= nowMs) return null;
  if (cancelledAt !== null && cancelledAt <= nowMs) return null;
  const geo = cls.airspace ? compactGeometry(feature.geometry, notam) : null;
  // An airspace NOTAM with no position can still be an airport closure; drop
  // only the airspace half. An airspace closure is kept without geometry:
  // buildAirspace cannot draw it, but coveredLocations needs it to close the
  // airports in its FIR.
  if (cls.airspace && !geo && cls.airspace !== 'closure') delete cls.airspace;
  if (!cls.airport && !cls.airspace) return null;
  const location = upper(notam.icaoLocation || notam.location);
  return {
    id: notam.id,
    ...(cls.airport ? { a: cls.airport } : {}),
    ...(cls.airspace ? { k: cls.airspace, ...(geo ? { g: geo } : {}) } : {}),
    ...(cls.airport || cls.airspace === 'closure' ? { loc: location } : {}),
    num: typeof notam.number === 'string' ? notam.number : '',
    s: parseNmsTime(notam.effectiveStart),
    e: end,
    ...(notam.schedule ? { sch: 1 } : {}),
    ...(notam.lowerLimit || notam.minimumFl ? { lo: String(notam.lowerLimit || `FL${notam.minimumFl}`) } : {}),
    ...(notam.upperLimit || notam.maximumFl ? { hi: String(notam.upperLimit || `FL${notam.maximumFl}`) } : {}),
    ...(cls.airport ? { txt: normalizeText(notam.text).slice(0, TEXT_MAX) } : {}),
  };
}

/**
 * Compact a stored state record in place of waiting for the next 24h bulk load.
 * Returns a new record without mutating the input so delta syncs keep pure
 * snapshots of legacy state.
 */
export function compactStoredRecord(rec) {
  if (!rec || typeof rec !== 'object') return rec;
  let g = rec.g;
  if (g?.p?.length === 1) {
    const circle = fitSynthesizedCircle(g.p[0]);
    if (circle) {
      g = circle.radiusNm > MAX_DRAWN_RADIUS_NM
        ? { c: g.c ?? circle.center }
        : { c: circle.center, r: circle.radiusNm };
    }
  }
  const keepLoc = Boolean(rec.a || rec.k === 'closure');
  return {
    id: rec.id,
    ...(rec.a ? { a: rec.a } : {}),
    ...(rec.k ? { k: rec.k, ...(g ? { g } : {}) } : {}),
    ...(keepLoc && rec.loc ? { loc: rec.loc } : {}),
    num: rec.num ?? '',
    s: rec.s ?? null,
    e: rec.e ?? null,
    ...(rec.sch ? { sch: 1 } : {}),
    ...(rec.lo ? { lo: rec.lo } : {}),
    ...(rec.hi ? { hi: rec.hi } : {}),
    ...(rec.a && rec.txt ? { txt: rec.txt } : {}),
  };
}

/** True when the record's effective window covers `nowMs`. */
export function isActive(rec, nowMs) {
  return (rec.s === null || rec.s <= nowMs) && (rec.e === null || rec.e > nowMs);
}

/**
 * Apply a batch of NMS features (a full classification file or a delta) to
 * `items` (id → record) in place. Every feature in a delta is the NOTAM's
 * latest version, so a feature that no longer compacts (cancelled, expired,
 * reclassified) deletes its id.
 * @returns {{ upserted: number, removed: number }}
 */
export function applyFeatures(items, features, nowMs) {
  let upserted = 0;
  let removed = 0;
  for (const feature of Array.isArray(features) ? features : []) {
    const id = feature?.properties?.coreNOTAMData?.notam?.id;
    if (typeof id !== 'string' || id === '') continue;
    const rec = compactFeature(feature, nowMs);
    if (rec) {
      items[id] = rec;
      upserted++;
    } else if (id in items) {
      delete items[id];
      removed++;
    }
  }
  return { upserted, removed };
}

const ICAO_LOCATION = /^[A-Z]{4}$/;

/**
 * Record in `locs` (location → FIR) the ICAO location of every NOTAM in
 * `features`, relevant or not. An aerodrome the feed carries NOTAMs for is one
 * where the absence of a closure NOTAM means open; one it carries nothing for
 * stays unknown.
 */
export function noteLocations(locs, features) {
  for (const feature of Array.isArray(features) ? features : []) {
    const notam = feature?.properties?.coreNOTAMData?.notam;
    const location = upper(notam?.icaoLocation || notam?.location);
    if (ICAO_LOCATION.test(location)) locs[location] = upper(notam.affectedFir) || locs[location] || '';
  }
}

/**
 * Locations in `locs` where no closure NOTAM means open. A country-wide
 * airspace closure is filed with the FIR as its location, not on each airport,
 * so an airport whose FIR (or itself) has an airspace closure in effect is left
 * out. A closure filed at another location inside the FIR, such as one control
 * zone, does not close the FIR.
 */
export function coveredLocations(locs, items, nowMs) {
  const closedAirspace = new Set();
  for (const rec of Object.values(items)) {
    if (rec.k === 'closure' && rec.loc && isActive(rec, nowMs)) closedAirspace.add(rec.loc);
  }
  return Object.entries(locs && typeof locs === 'object' ? locs : {})
    .filter(([loc, fir]) => !closedAirspace.has(loc) && !closedAirspace.has(fir))
    .map(([loc]) => loc)
    .sort();
}

/** Drop records whose effective window has closed. Returns the number removed. */
export function pruneExpired(items, nowMs) {
  let removed = 0;
  for (const [id, rec] of Object.entries(items)) {
    if (rec.e !== null && rec.e <= nowMs) {
      delete items[id];
      removed++;
    }
  }
  return removed;
}

/**
 * Airport closures in the shape seed-aviation.mjs merges into
 * aviation:notam:closures:v2. Covers every aerodrome NMS reports; the consumer
 * filters to the airports it monitors. Closed wins over restricted.
 */
export function buildClosures(items, nowMs) {
  const closed = new Map();
  const restricted = new Map();
  for (const rec of Object.values(items)) {
    if (!rec.a || !rec.loc || !isActive(rec, nowMs)) continue;
    // State carries records classified before NARROW_CLOSURE_TEXT existed, and
    // delta runs never reclassify them. The phrase sits near the start of an
    // aerodrome NOTAM, well inside the 280 characters the record keeps.
    if (NARROW_CLOSURE_TEXT.test(upper(rec.txt))) continue;
    const target = rec.a === 'closed' ? closed : restricted;
    if (!target.has(rec.loc)) target.set(rec.loc, rec.txt || (rec.a === 'closed' ? 'Airport closure (NOTAM)' : 'Airspace restriction (NOTAM)'));
  }
  for (const icao of closed.keys()) restricted.delete(icao);
  const reasons = Object.fromEntries([...closed, ...restricted]);
  return { closedIcaos: [...closed.keys()].sort(), restrictedIcaos: [...restricted.keys()].sort(), reasons };
}

/**
 * Airspace layer rows: active now, or starting within the next 24h
 * (`upcoming: true`). Sorted by start so the payload is stable between runs.
 */
export function buildAirspace(items, nowMs) {
  const rows = [];
  for (const rawRec of Object.values(items)) {
    const rec = rawRec?.g?.p?.length === 1 ? compactStoredRecord(rawRec) : rawRec;
    if (!rec?.k || !rec.g) continue;
    const active = isActive(rec, nowMs);
    const upcoming = !active && rec.s !== null && rec.s > nowMs && rec.s - nowMs <= UPCOMING_HORIZON_MS;
    if (!active && !upcoming) continue;
    rows.push({
      id: rec.id,
      kind: rec.k,
      number: rec.num,
      startsAt: rec.s,
      endsAt: rec.e,
      ...(upcoming ? { upcoming: true } : {}),
      ...(rec.sch ? { schedule: '1' } : {}),
      ...(rec.lo ? { lower: rec.lo } : {}),
      ...(rec.hi ? { upper: rec.hi } : {}),
      center: rec.g.c,
      ...(rec.g.r ? { radiusNm: rec.g.r } : {}),
      ...(rec.g.p ? { polygons: rec.g.p } : {}),
      // Open-tab compatibility: parseNotamAirspace checks typeof row.text === 'string'.
      // Tooltips never render raw NOTAM text (src/components/map/notam-airspace-style.ts).
      text: '',
    });
  }
  rows.sort((a, b) => (a.startsAt ?? 0) - (b.startsAt ?? 0) || a.id.localeCompare(b.id));
  return rows;
}

/** True when `payload` is an NMS closures snapshot generated within the freshness budget. */
export function isFreshNmsClosures(payload, nowMs) {
  return !!payload && typeof payload === 'object'
    && Array.isArray(payload.closedIcaos) && Array.isArray(payload.restrictedIcaos)
    && typeof payload.generatedAt === 'number' && nowMs - payload.generatedAt <= NMS_CLOSURES_MAX_AGE_MS;
}

/**
 * Merge closure snapshots ({ closedIcaos, restrictedIcaos, reasons }) from
 * several sources into the aviation:notam:closures:v2 shape, limited to
 * `watchIcaos`. An airport closed by any source is closed. Its reason comes
 * from the earliest source that closed it, else the earliest that restricted
 * it. `sourceByIcao` names the source that supplied the reason.
 *
 * @param {{ label: string, snapshot: object | null }[]} sources
 */
export function mergeClosureSources(sources, watchIcaos) {
  const watch = new Set(watchIcaos);
  const closed = new Set();
  const restricted = new Set();
  // Notes are kept per bucket: a closed airport's alert is titled from its
  // reason, so a closing source's text beats an earlier restriction note.
  const closedNotes = {};
  const restrictedNotes = {};
  for (const { label, snapshot } of sources) {
    if (!snapshot) continue;
    const note = (notes, icao) => {
      if (notes[icao] === undefined && typeof snapshot.reasons?.[icao] === 'string') {
        notes[icao] = { reason: snapshot.reasons[icao], label };
      }
    };
    for (const icao of snapshot.closedIcaos || []) if (watch.has(icao)) { closed.add(icao); note(closedNotes, icao); }
    for (const icao of snapshot.restrictedIcaos || []) if (watch.has(icao)) { restricted.add(icao); note(restrictedNotes, icao); }
  }
  for (const icao of closed) restricted.delete(icao);
  const covered = new Set();
  for (const { snapshot } of sources) {
    for (const icao of Array.isArray(snapshot?.coveredIcaos) ? snapshot.coveredIcaos : []) if (watch.has(icao)) covered.add(icao);
  }
  const reasons = {};
  const sourceByIcao = {};
  for (const icao of [...closed, ...restricted]) {
    const picked = closedNotes[icao] ?? restrictedNotes[icao];
    if (picked) {
      reasons[icao] = picked.reason;
      sourceByIcao[icao] = picked.label;
    }
  }
  return { closedIcaos: [...closed], restrictedIcaos: [...restricted], reasons, sourceByIcao, coveredIcaos: [...covered].sort() };
}
