/**
 * Belgium Monitor configuration.
 *
 * This variant uses the existing full-world data model as its core, while
 * prioritizing Belgian and Belgian-regional sources, cities and aviation.
 * Premium-only inventory remains represented by the shared catalog, but
 * Belgium defaults and its public build must expose no Pro/paywall surface.
 */
export interface BelgiumVariantConfig {
  focusCountry: 'BE';
  regions: readonly ('brussels' | 'flanders' | 'wallonia')[];
  defaultMapCenter: readonly [number, number];
  defaultMapZoom: number;
  freeOnly: true;
}

export const BELGIUM_VARIANT: BelgiumVariantConfig = {
  focusCountry: 'BE',
  regions: ['brussels', 'flanders', 'wallonia'],
  defaultMapCenter: [50.5039, 4.469936],
  defaultMapZoom: 7,
  freeOnly: true,
};
