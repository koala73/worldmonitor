import { readFileSync } from 'node:fs';

let polygons;
function insideRing(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function usQuakes(text) {
  const feed = JSON.parse(text);
  if (feed.type !== 'FeatureCollection' || !Array.isArray(feed.features)) throw new Error('Invalid USGS feed');
  // The ingestion bundle ships only scripts/. The pilot test verifies this
  // subset against the dashboard's public/data/countries.geojson.
  polygons ??= JSON.parse(readFileSync(new URL('../data/us-land-boundary.json', import.meta.url), 'utf8'));
  const latest = new Map();
  for (const { id, geometry, properties: p } of feed.features) {
    if (typeof id !== 'string' || !/^[a-z0-9_-]{3,40}$/i.test(id)
      || !Number.isSafeInteger(p?.updated) || p.updated <= 0) throw new Error('Invalid USGS revision');
    const prior = latest.get(id);
    if (prior && Number((prior.quake ?? prior.withdrawal).correctionId) >= p.updated) continue;
    const revision = {
      canonicalUrl: 'https://earthquake.usgs.gov/earthquakes/eventpage/' + id,
      correctionId: String(p.updated),
    };
    // Deletions can lack geometry. Carry the version to retention so an old
    // replay cannot restore the previous location.
    if (p.status === 'deleted' || (p.type && p.type !== 'earthquake')) {
      latest.set(id, { withdrawal: revision });
      continue;
    }
    if (geometry?.type !== 'Point' || !Array.isArray(geometry.coordinates) || !p.type) throw new Error('Invalid USGS feature');
    const [longitude, latitude] = geometry.coordinates;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180
      || !Number.isFinite(p.mag) || !Number.isSafeInteger(p.time) || p.time <= 0) throw new Error('Invalid USGS observation');
    if (p.mag < 2.5 || !polygons.some(([outer, ...holes]) =>
      insideRing(outer, longitude, latitude) && !holes.some(h => insideRing(h, longitude, latitude)))) {
      latest.set(id, { withdrawal: revision });
      continue;
    }
    const label = typeof p.place === 'string' && p.place.trim().slice(0, 140);
    if (!label) throw new Error('Invalid USGS place');
    // Keep the USGS distance in the headline. A leading number on a geometry
    // label looks like a private street address to the general geocoder.
    const site = label.replace(/^(\d+) km ([NSEW]{1,3}) of /, '$1km $2 of ');
    latest.set(id, { quake: {
      title: 'M ' + p.mag.toFixed(1) + ' earthquake - ' + label,
      ...revision, clampedPubMs: p.time,
      eventLocation: { latitude, longitude, label: site, countryCode: 'US' },
    } });
  }
  const meta = feed.metadata;
  // Only a complete snapshot can establish that an event has disappeared.
  const generated = meta?.status === 200 && meta.count === feed.features.length
    && Number.isSafeInteger(meta.generated) ? meta.generated : null;
  return { blocks: [...latest.values()], generated };
}

const stateInPrefix = /\b(?:Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming|District of Columbia)\b/i;
const stateAgency = new RegExp(stateInPrefix.source + String.raw`\s+(?:State Police|State Patrol|Highway Patrol)\b`, 'gi');
const regions = [
  ['New Jersey', 'NJ', 160], ['Los Angeles County', 'CA', 110], ['South Florida', 'FL', 250],
];
const cities = [
  ['Chicago', 'IL', 41.878, -87.63, 35],
  ['Los Angeles', 'CA', 34.052, -118.244, 50],
  ['New York City', 'NY', 40.713, -74.006, 35],
  ['Miami', 'FL', 25.762, -80.192, 20],
];

export function usLocality(title) {
  const text = title.replace(/\bNYC\b/g, 'New York City');
  if (/\b(?:not|never)\s+(?:in|across)\b/i.test(text)) return;
  // CBS reports can represent one site. Match the complete place clause so
  // an unknown second place cannot silently disappear from a regional alert.
  const parts = text.split(/\b(in|across)\s+/i);
  if (parts.length !== 3 || /\b(?:near|from|between|toward|into)\b/i.test(parts[0])) return;
  const site = parts[2].replace(/[.!?]$/, '')
    .replace(/, (?:police|officials|authorities|firefighters) (?:say|said|report|reported)$/i, '');
  // An agency's jurisdiction is not an incident site. Keep other place mentions.
  const prefix = parts[0].replace(stateAgency, '');
  if (stateInPrefix.test(prefix) || [...cities, ...regions].some(([name]) => prefix.includes(name))) return;
  const region = regions.find(([name]) => site === name);
  if (region) {
    const [label, admin1, uncertaintyRadiusKm] = region;
    return {
      precision: 'region', label, countryCode: 'US', adminCodes: { countryCode: 'US', admin1 },
      uncertaintyRadiusKm, provenance: 'gazetteer_disambiguated', approximate: true,
      eligibleForPreciseMapQuery: false, redactedPersonalAddress: false,
    };
  }
  const city = cities.find(([name]) => site === name);
  if (!city || parts[1].toLowerCase() !== 'in') return;
  const [label, admin1, latitude, longitude, uncertaintyRadiusKm] = city;
  return {
    precision: 'locality', label, countryCode: 'US', coordinates: { latitude, longitude },
    adminCodes: { countryCode: 'US', admin1 }, uncertaintyRadiusKm, provenance: 'gazetteer_disambiguated',
    approximate: true, eligibleForPreciseMapQuery: false, redactedPersonalAddress: false,
  };
}
