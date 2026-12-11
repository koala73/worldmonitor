import type { DdosLocationHit } from '@/generated/client/worldmonitor/infrastructure/v1/service_client';

export interface DdosMapLocation {
  countryCode: string;
  countryName: string;
  latitude: number;
  longitude: number;
  percentage: number;
  layer3Percentage: number | null;
  layer7Percentage: number | null;
}

/**
 * Merge L3/L4 and L7 DDoS target lists into one marker per country so both
 * layers remain inspectable without stacking identical country centroids.
 */
export function mergeDdosTargetLocations(
  l3Hits: DdosLocationHit[],
  l7Hits: DdosLocationHit[] = [],
): DdosMapLocation[] {
  const byCountry = new Map<string, DdosMapLocation>();
  const addHit = (hit: DdosLocationHit, layer: 'l3' | 'l7'): void => {
    const code = (hit.countryCode || '').trim().toUpperCase();
    const key = code || `${hit.latitude},${hit.longitude}`;
    const existing = byCountry.get(key);
    const pct = Number.isFinite(hit.percentage) ? hit.percentage : 0;
    if (existing) {
      if (layer === 'l3') existing.layer3Percentage = pct;
      else existing.layer7Percentage = pct;
      existing.percentage = Math.max(existing.layer3Percentage ?? 0, existing.layer7Percentage ?? 0);
      if (!existing.countryName && hit.countryName) existing.countryName = hit.countryName;
      return;
    }
    byCountry.set(key, {
      countryCode: code || hit.countryCode || '',
      countryName: hit.countryName || code || '',
      latitude: hit.latitude,
      longitude: hit.longitude,
      percentage: pct,
      layer3Percentage: layer === 'l3' ? pct : null,
      layer7Percentage: layer === 'l7' ? pct : null,
    });
  };
  for (const hit of l3Hits ?? []) addHit(hit, 'l3');
  for (const hit of l7Hits ?? []) addHit(hit, 'l7');
  return [...byCountry.values()];
}
