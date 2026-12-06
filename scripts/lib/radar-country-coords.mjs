// Cloudflare Radar rows carry a country code, not a position; the map places
// them at that country's centroid from scripts/data/country-centroids.json.
import countryCentroids from '../data/country-centroids.json' with { type: 'json' };

export const COUNTRY_COORDS = countryCentroids;

export function resolveCountryCoords(code) {
  if (typeof code !== 'string') return null;
  const normalized = code.trim().toUpperCase();
  if (!normalized) return null;
  return COUNTRY_COORDS[normalized] || null;
}

export function toEpochMs(value) {
  if (!value) return 0;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

// An AS-type anomaly has no locationDetails; its country is on asnDetails.
export function mapTrafficAnomaly(item) {
  const coords = resolveCountryCoords(item.locationDetails?.code || item.asnDetails?.location?.code);
  return {
    uuid: item.uuid || '',
    type: item.type || '',
    status: item.status || '',
    startDate: toEpochMs(item.startDate),
    endDate: toEpochMs(item.endDate),
    asn: item.asnDetails?.asn ? String(item.asnDetails.asn) : '',
    asnName: item.asnDetails?.name || '',
    locationCode: item.locationDetails?.code || '',
    locationName: item.locationDetails?.name || '',
    latitude: coords ? coords[0] : 0,
    longitude: coords ? coords[1] : 0,
  };
}
