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

type DdosLayerFields = Pick<DdosMapLocation, 'layer3Percentage' | 'layer7Percentage'>;

export interface DdosLayerShare {
  label: 'L3/L4' | 'L7';
  percentage: number;
}

/** A country that appears only in the L7 ranking gets the L7 marker colour. */
export function isLayer7OnlyDdos(loc: DdosLayerFields): boolean {
  return loc.layer3Percentage == null && loc.layer7Percentage != null;
}

/** Marker colour for the globe, matching DeckGL's ddosHit / ddosHitLayer7 fills. */
export function ddosMarkerHex(loc: DdosLayerFields): string {
  return isLayer7OnlyDdos(loc) ? '#ec4899' : '#b400ff';
}

/** The per-layer attack shares a tooltip lists, L3/L4 first. */
export function ddosLayerShares(loc: DdosLayerFields): DdosLayerShare[] {
  const shares: DdosLayerShare[] = [];
  if (typeof loc.layer3Percentage === 'number') shares.push({ label: 'L3/L4', percentage: loc.layer3Percentage });
  if (typeof loc.layer7Percentage === 'number') shares.push({ label: 'L7', percentage: loc.layer7Percentage });
  return shares;
}

/**
 * The map layer that hosts DDoS target markers: Internet Disruptions when it is
 * on, otherwise Cyber Threats, where users look for attacks (#12330). Null
 * hides the markers.
 */
export function ddosMarkerLayer(layers: { outages?: boolean; cyberThreats?: boolean }): 'outages' | 'cyberThreats' | null {
  if (layers.outages) return 'outages';
  if (layers.cyberThreats) return 'cyberThreats';
  return null;
}
