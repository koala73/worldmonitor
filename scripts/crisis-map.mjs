// The map on a crisis page (#11513): UCDP's georeferenced events in the
// crisis countries, drawn over country borders for the area the page covers.
// The weekly freeze stores the points in the pulse snapshot and the corpus
// build draws them, so the image carries the snapshot's date.
import { feature as topojsonFeature } from 'topojson-client';

import { resolveIso2 } from './_country-resolver.mjs';
import { MAX_REFERENCE_MONTH_AGE_DAYS } from './active-wars.mjs';
import { withoutHistoricalName } from './shared/ucdp-state-parties.cjs';

export const CRISIS_MAP_SOURCE = 'UCDP Georeferenced Event Dataset (candidate release)';
export const CRISIS_MAP_WINDOW_DAYS = 30;
export const CRISIS_MAP_MAX_EVENTS = 400;
export const CRISIS_MAP_LAYERS = ['conflicts', 'ucdpEvents'];
export const CRISIS_MAP_WIDTH = 1200;
export const CRISIS_MAP_HEIGHT = 750;
const DAY_MS = 24 * 60 * 60 * 1000;

export const VIOLENCE_KINDS = {
  UCDP_VIOLENCE_TYPE_STATE_BASED: { key: 'state', label: 'State-based fighting', color: '#ef4444' },
  UCDP_VIOLENCE_TYPE_NON_STATE: { key: 'non-state', label: 'Fighting between armed groups', color: '#f59e0b' },
  UCDP_VIOLENCE_TYPE_ONE_SIDED: { key: 'one-sided', label: 'Violence against civilians', color: '#c084fc' },
};
const KIND_BY_KEY = new Map(Object.values(VIOLENCE_KINDS).map((kind) => [kind.key, kind]));

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const round3 = (value) => Math.round(value * 1000) / 1000;

function eventCountryCode(event, inPalestine) {
  const name = withoutHistoricalName(event.country);
  if (!name) return null;
  if (name === 'Israel' && inPalestine(Number(event.location?.latitude), Number(event.location?.longitude))) return 'PS';
  return resolveIso2({ name });
}

/**
 * The newest CRISIS_MAP_WINDOW_DAYS of events in the crisis countries and
 * inside the map's [west, south, east, north] bbox, as
 * `[lat, lon, deaths, kind]` rows, deadliest first. Throws when the crisis has
 * no event or its newest event is older than the war count accepts, so a
 * stalled feed carries last week's map rather than publishing an empty one.
 */
export function crisisMapReading(events, coverageCodes, capturedAtMs, { bbox = [-180, -85, 180, 85], inPalestine = () => false, candidateVersion = '' } = {}) {
  const codes = new Set(coverageCodes);
  const [west, south, east, north] = bbox;
  const located = (Array.isArray(events) ? events : []).flatMap((event) => {
    const lat = Number(event?.location?.latitude);
    const lon = Number(event?.location?.longitude);
    const dateMs = Number(event?.dateStart);
    const kind = VIOLENCE_KINDS[event?.violenceType];
    if (!kind || !Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(dateMs)) return [];
    if (lon < west || lon > east || lat < south || lat > north) return [];
    if (!codes.has(eventCountryCode(event, inPalestine))) return [];
    return [{ lat, lon, dateMs, kind: kind.key, deaths: Math.max(0, Math.round(Number(event.deathsBest) || 0)) }];
  });
  if (located.length === 0) throw new Error(`UCDP has no located events for ${[...codes].join(', ')}`);
  const latestMs = Math.max(...located.map((event) => event.dateMs));
  const ageDays = (capturedAtMs - latestMs) / DAY_MS;
  if (ageDays > MAX_REFERENCE_MONTH_AGE_DAYS) {
    throw new Error(`UCDP latest event for ${[...codes].join(', ')} is ${Math.floor(ageDays)} days old`);
  }
  const windowStartMs = latestMs - (CRISIS_MAP_WINDOW_DAYS - 1) * DAY_MS;
  const inWindow = located
    .filter((event) => event.dateMs >= windowStartMs)
    .sort((a, b) => b.deaths - a.deaths || a.dateMs - b.dateMs || a.lat - b.lat || a.lon - b.lon);
  return {
    source: CRISIS_MAP_SOURCE,
    candidateVersion,
    windowStart: isoDay(windowStartMs),
    windowEnd: isoDay(latestMs),
    eventCount: inWindow.length,
    deaths: inWindow.reduce((sum, event) => sum + event.deaths, 0),
    events: inWindow.slice(0, CRISIS_MAP_MAX_EVENTS).map((event) => [round3(event.lat), round3(event.lon), event.deaths, event.kind]),
  };
}

const mercatorY = (lat) => Math.log(Math.tan(Math.PI / 4 + (Math.max(-85, Math.min(85, lat)) * Math.PI) / 360));

// Widens the [west, south, east, north] box to the image's aspect ratio so the
// projection keeps its shape.
function projection([west, south, east, north], width, height) {
  const x0 = (west * Math.PI) / 180;
  const x1 = (east * Math.PI) / 180;
  const y0 = mercatorY(south);
  const y1 = mercatorY(north);
  const scale = Math.min(width / (x1 - x0), height / (y1 - y0));
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  return ([lon, lat]) => [
    width / 2 + ((lon * Math.PI) / 180 - cx) * scale,
    height / 2 - (mercatorY(lat) - cy) * scale,
  ];
}

function ringPath(ring, project) {
  return `${ring.map((point, index) => {
    const [x, y] = project(point);
    return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join('')}Z`;
}

function featureBounds(polygons) {
  let west = Infinity; let south = Infinity; let east = -Infinity; let north = -Infinity;
  for (const polygon of polygons) {
    for (const [lon, lat] of polygon[0]) {
      west = Math.min(west, lon); east = Math.max(east, lon);
      south = Math.min(south, lat); north = Math.max(north, lat);
    }
  }
  return [west, south, east, north];
}

/** The map as SVG: borders for the view, crisis countries lifted, events on top. */
export function crisisMapSvg({ bbox, coverageCodes, reading, topology, width = CRISIS_MAP_WIDTH, height = CRISIS_MAP_HEIGHT }) {
  const project = projection(bbox, width, height);
  const [west, south, east, north] = bbox;
  const padLon = (east - west) * 0.6;
  const padLat = (north - south) * 0.6;
  const covered = new Set(coverageCodes);
  const land = [];
  const crisisLand = [];
  for (const geometry of topology.objects.countries.geometries) {
    const { geometry: shape } = topojsonFeature(topology, geometry);
    if (!shape) continue;
    const polygons = shape.type === 'MultiPolygon' ? shape.coordinates : [shape.coordinates];
    const visible = polygons.filter((polygon) => {
      const [w, s, e, n] = featureBounds([polygon]);
      return e >= west - padLon && w <= east + padLon && n >= south - padLat && s <= north + padLat;
    });
    if (visible.length === 0) continue;
    const d = visible.map((polygon) => polygon.map((ring) => ringPath(ring, project)).join('')).join('');
    (covered.has(resolveIso2({ name: geometry.properties?.name })) ? crisisLand : land).push(d);
  }
  const dots = [...reading.events].reverse().map(([lat, lon, deaths, kind]) => {
    const [x, y] = project([lon, lat]);
    const radius = Math.min(18, 3 + Math.sqrt(deaths) * 1.5);
    return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${radius.toFixed(1)}" fill="${KIND_BY_KEY.get(kind)?.color ?? '#ef4444'}"/>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
    + `<rect width="${width}" height="${height}" fill="#0b1520"/>`
    + `<path d="${land.join('')}" fill="#1a2430" stroke="#3a4756" stroke-width="1" fill-rule="evenodd"/>`
    + `<path d="${crisisLand.join('')}" fill="#26384a" stroke="#7d93a8" stroke-width="1.5" fill-rule="evenodd"/>`
    + `<g fill-opacity="0.7" stroke="#0b1520" stroke-width="0.8">${dots}</g>`
    + '</svg>';
}

/** Dashboard link that opens the live map on the same area with the same layers. */
export function crisisMapDashboardPath({ bbox, zoom }) {
  const [west, south, east, north] = bbox;
  const params = new URLSearchParams({
    lat: ((south + north) / 2).toFixed(4),
    lon: ((west + east) / 2).toFixed(4),
    zoom: zoom.toFixed(2),
    timeRange: 'all',
    layers: CRISIS_MAP_LAYERS.join(','),
  });
  return `/dashboard?${params}`;
}

export function crisisMapLegend(reading) {
  const present = new Set(reading.events.map(([, , , kind]) => kind));
  return Object.values(VIOLENCE_KINDS).filter((kind) => present.has(kind.key));
}
