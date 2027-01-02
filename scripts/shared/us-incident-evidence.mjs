import { gunzipSync } from 'node:zlib';
import { LOCAL_BY_SOURCE } from './us-local-feeds.js';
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

let gazetteer;
const counties = new Map();
const nationalNames = new Set();
let countryNames;
function places() {
  if (!gazetteer) {
    countryNames = JSON.parse(readFileSync(new URL('./country-names.json', import.meta.url), 'utf8'));
    gazetteer = new Map();
    const bytes = readFileSync(new URL('../data/us-incident-places.json.gz', import.meta.url));
    for (const [state, label, lat, lon] of JSON.parse(gunzipSync(bytes).toString())) {
      if (lon === undefined) counties.set(lat, { state, label });
      // Carson City is both the municipality and its own county equivalent.
      // Keep the county code for NWS and the municipal point for local news.
      if (lat === '32510') continue;
      nationalNames.add(label);
      const key = state + ':' + label;
      // Multiple places of the same name within one state are ambiguous.
      gazetteer.set(key, gazetteer.has(key) ? null : { label, lat, lon });
    }
  }
  return gazetteer;
}

const LOCAL_WEEKDAY_SUFFIX = / (?:on (?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)|(?:early |late )?(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)(?: morning| afternoon| night)?|overnight|last night)$/i;
const LOCAL_ATTRIBUTION_SUFFIX = /, (?:police|officials|authorities|firefighters)\b.*$/i;
const OREGON_QUALIFIER_BEFORE_END = /, OR(?=[.!?]?$| (?:on (?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)|(?:early |late )?(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)(?: morning| afternoon| night)?|overnight|last night)(?:, (?:police|officials|authorities|firefighters)\b.*)?[.!?]?$|, (?:police|officials|authorities|firefighters)\b)/;
const MUNICIPAL_AGENCY_RE = /([\p{Lu}][\p{L}.' -]{1,40}?)\s+(?:(?:[Mm]etro(?:politan)?\s+)?(?:[Ff]ire(?:fighters|\s+(?:[Dd]epartment|[Dd]ept\.?|crews?|fighters))?|[Pp]olice(?:\s+(?:[Dd]epartment|[Dd]ept\.?))?)|FD|PD)\b/gu;
const AGENCY_PERSONNEL_AFTER_RE = /^\.?\s+(?:officers?|deput(?:y|ies)|detectives?|sergeants?|captains?|chiefs?|lieutenants?|firefighters?|paramedics?|employees?|workers?|veterans?)\b/i;
const RESPONDING_AGENCY_ACTION_RE = /^\s+(?:respond(?:s|ed|ing)?|investigat(?:e|es|ed|ing)|battl(?:e|es|ed|ing)|fight(?:s|ing)?|contain(?:s|ed|ing)?|extinguish(?:es|ed|ing)?|search(?:es|ed|ing)?|confirm(?:s|ed|ing)?|probe|report(?:s|ed|ing)?|say|said|rush(?:es|ed|ing)?|descend(?:s|ed|ing)?|swarm(?:s|ed|ing)?)\b/i;
const MUTUAL_AID_RE = /\b(?:(?:provid(?:e|es|ed|ing)|giv(?:e|es|ing)|send(?:s|ing)?|sent|offer(?:s|ed|ing)?|render(?:s|ed|ing)?|lend(?:s|ing)?)\s+mutual\s+aid|assist(?:s|ed|ing)?|sent\s+to\s+help|helping\s+(?:battle|fight|contain))\b/i;
const MAX_MUNICIPAL_MUTUAL_AID_KM = 25;

function distanceKm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

function conflictsWithMunicipalAgency(prefix, state, place, index) {
  if (place.lon === undefined || MUTUAL_AID_RE.test(prefix)) return false;
  for (const match of prefix.matchAll(MUNICIPAL_AGENCY_RE)) {
    const afterMatch = prefix.slice(match.index + match[0].length);
    const personnel = afterMatch.match(AGENCY_PERSONNEL_AFTER_RE);
    if (personnel && !RESPONDING_AGENCY_ACTION_RE.test(afterMatch.slice(personnel[0].length))) continue;
    const words = match[1].trim().split(/\s+/);
    for (let i = 0; i < words.length; i++) {
      const candidate = words.slice(i).join(' ');
      const key = state + ':' + candidate;
      if (!index.has(key)) continue;
      const agencyPlace = index.get(key);
      if (agencyPlace && agencyPlace.lon !== undefined && agencyPlace.label !== place.label
        && distanceKm(agencyPlace.lat, agencyPlace.lon, place.lat, place.lon) > MAX_MUNICIPAL_MUTUAL_AID_KM) {
        return true;
      }
      break;
    }
  }
  return false;
}

function localSite(title, state) {
  // Only exempt "to" when its object is an incident immediately before
  // the site clause. A destination or a second location still blocks the match.
  const routeText = (state === 'OR' ? title.replace(OREGON_QUALIFIER_BEFORE_END, '') : title)
    .replace(/\bto (?=(?:(?:a|an|the) )?(?:(?:fatal|deadly|major|reported|possible) )?(?:(?:house|warehouse|building|apartment|vehicle|brush) )?(?:fire|shooting|stabbing|explosion|crash|flooding|evacuation) (?:in|across)\b)/gi, '');
  if (/\b(?:not|never|near|outside|from|toward|between|into|to|and|or)\b/i.test(routeText)) return;
  // Accept a leading city only when it directly modifies an incident.
  const prefix = title.match(/^([\p{Lu}][\p{L}.' -]{1,60}?) (?:house fire|warehouse fire|shooting|stabbing|explosion|crash|flooding|evacuation)\b/iu);
  const index = places();
  const parts = title.split(/\b(?:in|across)\s+/i);
  if (parts.length === 1 && prefix) parts.push(prefix[1]);
  else if (prefix && nationalNames.has(prefix[1])) return;
  if (parts.length !== 2) return;
  const site = parts[1].replace(/[.!?]$/, '')
    .replace(LOCAL_ATTRIBUTION_SUFFIX, '')
    .replace(/[.!?]$/, '')
    .replace(LOCAL_WEEKDAY_SUFFIX, '');
  const [name, qualifier, extra] = site.split(/,\s*/);
  if (extra !== undefined || (qualifier !== undefined && qualifier !== state)) return;
  if (!qualifier && Object.hasOwn(countryNames, name.toLowerCase())) return;
  const place = index.get(state + ':' + name);
  if (!place) return;
  if (conflictsWithMunicipalAgency(parts[0], state, place, index)) return;
  const region = place.lon === undefined;
  return {
    precision: region ? 'region' : 'locality', label: place.label, countryCode: 'US',
    ...(region ? {} : { coordinates: { latitude: place.lat, longitude: place.lon } }),
    adminCodes: { countryCode: 'US', admin1: state }, uncertaintyRadiusKm: region ? 150 : 50,
    provenance: 'gazetteer_disambiguated', approximate: true,
    eligibleForPreciseMapQuery: false, redactedPersonalAddress: false,
  };
}

export function usLocality(title, source) {
  const local = LOCAL_BY_SOURCE.get(source);
  if (local) return localSite(title, local.state);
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

// SAME is a six-digit subdivision + county FIPS code. A single whole county
// is the narrowest area we support. Never turn zone or multi-county alerts into pins.
export function nwsLocation(code) {
  places();
  const county = counties.get(code);
  if (!county) return;
  return {
    precision: 'region', label: county.label, countryCode: 'US',
    adminCodes: { countryCode: 'US', admin1: county.state }, uncertaintyRadiusKm: 150,
    approximate: true, eligibleForPreciseMapQuery: false, provenance: 'official_notice',
    redactedPersonalAddress: false,
  };
}

export function nwsNotices(data, now) {
  const updated = Date.parse(data?.updated);
  if (data?.type !== 'FeatureCollection' || !Array.isArray(data.features) || data.pagination?.next
    || !Number.isFinite(updated) || updated > now + 60000 || now - updated > 5400000) {
    throw new Error('Invalid or stale NWS snapshot');
  }
  const notices = new Map();
  for (const { id, properties: p } of data.features) {
    const codes = p?.geocode?.SAME;
    const sent = Date.parse(p?.sent);
    const expires = Math.min(Date.parse(p?.expires), p?.ends ? Date.parse(p.ends) : Infinity);
    if (p?.status !== 'Actual' || !['Alert', 'Update'].includes(p.messageType)
      || !['Extreme', 'Severe'].includes(p.severity) || !/^[A-Za-z ]{2,70} Warning$/.test(p.event)
      || !/^https:\/\/api\.weather\.gov\/alerts\/urn:oid:[\w.-]+$/.test(id)
      || !Array.isArray(codes) || codes.length !== 1 || typeof codes[0] !== 'string' || !/^0\d{5}$/.test(codes[0])
      || !(sent > 0 && sent <= now && expires > now)) continue;
    // Forecast zones can carry a single county SAME code too. Require both
    // NWS area fields to identify the exact county in the gazetteer.
    const county = codes[0].slice(1);
    const location = nwsLocation(county);
    if (!location) continue;
    const expected = location.adminCodes.admin1 + 'C' + county.slice(-3);
    const ugc = p.geocode.UGC;
    if (!Array.isArray(ugc) || ugc.length !== 1 || ugc[0] !== expected
      || !Array.isArray(p.affectedZones) || p.affectedZones.length !== 1
      || p.affectedZones[0] !== 'https://api.weather.gov/zones/county/' + expected) continue;
    notices.set(id, { url: id, event: p.event, county, sent, expires });
  }
  return [...notices.values()];
}
