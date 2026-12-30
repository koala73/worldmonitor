// Scheduled ingestion only. Do not grant rights to general news digest feeds.
export const USGS = 'USGS Earthquakes';
export const CBS = 'CBS News';
export const USGS_GEOJSON_MAX_BYTES = 10_000_000;

const US_SOURCE_IDS = new Set([USGS, CBS]);
const ALL_INCIDENT_CLASSES = Object.freeze([
  'official_advisory', 'civil_unrest', 'security_threat', 'transport_disruption',
  'infrastructure_outage', 'hazard_weather', 'industrial_accident', 'public_health', 'unknown',
]);

export function isUsSource(sourceId) {
  return US_SOURCE_IDS.has(sourceId);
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
  if (process.env.US_INCIDENT_CBS_RIGHTS === '1') sources.push({
    ...metadata, sourceId: CBS, sourceClass: 'regional-press',
    expectedClasses: ALL_INCIDENT_CLASSES,
    feedUrl: 'https://www.cbsnews.com/chicago/latest/rss/main',
    sections: ['newyork', 'losangeles', 'miami'].map(city => `https://www.cbsnews.com/${city}/latest/rss/main`),
    allowedLinkHosts: ['www.cbsnews.com'],
    rights: { ...rights, license: 'Operator-verified headline license', attribution: CBS },
  });
  return sources;
}
