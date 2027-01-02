import { LOCAL_BY_SOURCE, US_LOCAL_FEEDS } from './us-local-feeds.js';

export function isUsMedia(source) {
  return source === CBS || LOCAL_BY_SOURCE.has(source);
}

// Scheduled ingestion only. Do not grant rights to general news digest feeds.
export const USGS = 'USGS Earthquakes';
export const NWS = 'National Weather Service';
export const CBS = 'CBS News';
export const USGS_GEOJSON_MAX_BYTES = 10_000_000;

const ALL_INCIDENT_CLASSES = Object.freeze([
  'official_advisory', 'civil_unrest', 'security_threat', 'transport_disruption',
  'traffic_accident', 'fire', 'infrastructure_outage', 'hazard_weather',
  'industrial_accident', 'public_health', 'unknown',
]);

export function isUsSource(sourceId) {
  return sourceId === USGS || sourceId === NWS || isUsMedia(sourceId);
}

export function usIncidentSources() {
  if (process.env.US_INCIDENT_PILOT !== '1') return [];
  const metadata = {
    country: 'US', language: 'en', geographicScope: ['US'], category: 'us', bucketPrefix: 'us:',
  };
  const rights = {
    commercialRedistribution: true, snippetAllowed: false, maxSnippetChars: 0,
    fullTextAllowed: false, retentionDays: 7,
  };
  const sources = [{
    ...metadata, sourceId: USGS, sourceClass: 'official-civil-protection',
    format: 'usgs-geojson', maxBytes: USGS_GEOJSON_MAX_BYTES,
    expectedClasses: ['hazard_weather'],
    feedUrl: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson',
    allowedLinkHosts: ['earthquake.usgs.gov'],
    rights: { ...rights, license: 'USGS public data', attribution: 'U.S. Geological Survey' },
  }];
  if (process.env.US_INCIDENT_NWS === '1') sources.push({
    ...metadata, sourceId: NWS, sourceClass: 'official-civil-protection',
    expectedClasses: ['hazard_weather'],
    feedUrl: 'https://api.weather.gov/alerts/active?severity=Extreme,Severe',
    allowedLinkHosts: ['api.weather.gov'],
    rights: { ...rights, license: 'NWS public alerts', attribution: NWS },
  });
  if (process.env.US_INCIDENT_CBS_RIGHTS === '1') sources.push({
    ...metadata, sourceId: CBS, sourceClass: 'regional-press',
    expectedClasses: ALL_INCIDENT_CLASSES,
    feedUrl: 'https://www.cbsnews.com/chicago/latest/rss/main',
    sections: ['newyork', 'losangeles', 'miami'].map(city => `https://www.cbsnews.com/${city}/latest/rss/main`),
    allowedLinkHosts: ['www.cbsnews.com'],
    rights: { ...rights, license: 'Operator-verified headline license', attribution: CBS },
  });
  // Exact approved hosts only. An operator must verify both redistribution
  // and external processing rights for each publisher before enrollment.
  const approved = new Set((process.env.US_INCIDENT_LOCAL_RIGHTS ?? '').split(',').map(h => h.trim()));
  for (const { sourceId, state, host, feedUrl, agency } of US_LOCAL_FEEDS) {
    if (!approved.has(host)) continue;
    sources.push({
      ...metadata, sourceId, state, sourceClass: agency ? 'official-civil-protection' : 'regional-press',
      expectedClasses: ALL_INCIDENT_CLASSES, feedUrl, allowedLinkHosts: [host],
      rights: { ...rights, license: 'Operator-verified headline license', attribution: sourceId },
    });
  }
  return sources;
}
