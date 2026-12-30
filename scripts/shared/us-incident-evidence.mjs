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
  polygons ??= JSON.parse(readFileSync(new URL('../../public/data/countries.geojson', import.meta.url), 'utf8'))
    .features.find(f => f.properties['ISO3166-1-Alpha-2'] === 'US').geometry.coordinates;
  const blocks = [];
  for (const { id, geometry, properties: p } of feed.features) {
    if (geometry?.type !== 'Point' || !Array.isArray(geometry.coordinates) || !p?.type
      || typeof id !== 'string' || !/^[a-z0-9_-]{3,40}$/i.test(id)) throw new Error('Invalid USGS feature');
    if (p.type !== 'earthquake' || p.status === 'deleted') continue;
    const [longitude, latitude] = geometry.coordinates;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180
      || !Number.isFinite(p.mag) || !Number.isSafeInteger(p.time) || !Number.isSafeInteger(p.updated)) throw new Error('Invalid USGS observation');
    if (p.mag < 2.5 || !polygons.some(([outer, ...holes]) =>
      insideRing(outer, longitude, latitude) && !holes.some(h => insideRing(h, longitude, latitude)))) continue;
    const label = typeof p.place === 'string' && p.place.trim().slice(0, 140);
    if (!label) continue;
    // Keep the USGS distance in the headline. A leading number on a geometry
    // label looks like a private street address to the general geocoder.
    const site = label.replace(/^(\d+) km ([NSEW]{1,3}) of /, '$1km $2 of ');
    blocks.push({ quake: {
      title: 'M ' + p.mag.toFixed(1) + ' earthquake - ' + label,
      canonicalUrl: 'https://earthquake.usgs.gov/earthquakes/eventpage/' + id,
      clampedPubMs: p.time, correctionId: String(p.updated),
      eventLocation: { latitude, longitude, label: site, countryCode: 'US' },
    } });
  }
  return blocks;
}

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
  const region = regions.find(([name]) => text.includes(name));
  if (region) {
    const [label, admin1, uncertaintyRadiusKm] = region;
    const rest = text.replace(label, '');
    if (!new RegExp('\\b(?:in|across) ' + label + '\\b').test(text)
      || [...cities, ...regions].some(([name]) => rest.includes(name))) return;
    return {
      precision: 'region', label, countryCode: 'US', adminCodes: { countryCode: 'US', admin1 },
      uncertaintyRadiusKm, provenance: 'gazetteer_disambiguated', approximate: true,
      eligibleForPreciseMapQuery: false, redactedPersonalAddress: false,
    };
  }
  const matches = cities.filter(([label]) => text.includes(label));
  if (matches.length !== 1) return;
  const [[label, admin1, latitude, longitude, uncertaintyRadiusKm]] = matches;
  // Require a site, not a publisher, team, person's origin or route endpoint.
  if (!new RegExp('\\bin ' + label + "(?:$|[.!?]|'s |’s |, (?:police|officials|authorities|firefighters)\\b)", 'i').test(text)) return;
  return {
    precision: 'locality', label, countryCode: 'US', coordinates: { latitude, longitude },
    adminCodes: { countryCode: 'US', admin1 }, uncertaintyRadiusKm, provenance: 'gazetteer_disambiguated',
    approximate: true, eligibleForPreciseMapQuery: false, redactedPersonalAddress: false,
  };
}
