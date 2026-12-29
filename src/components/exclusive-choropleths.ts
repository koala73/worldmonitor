import type { MapLayers } from '@/types';

type ChoroplethToggleState = Pick<MapLayers, 'ciiChoropleth' | 'resilienceScore'>;

export function normalizeExclusiveChoropleths(
  layers: MapLayers,
  previousLayers?: ChoroplethToggleState | null,
): MapLayers {
  if (!layers.resilienceScore || !layers.ciiChoropleth) {
    return { ...layers };
  }

  const resilienceJustEnabled = layers.resilienceScore && !(previousLayers?.resilienceScore ?? false);
  const ciiJustEnabled = layers.ciiChoropleth && !(previousLayers?.ciiChoropleth ?? false);

  if (resilienceJustEnabled && !ciiJustEnabled) {
    return { ...layers, ciiChoropleth: false };
  }
  if (ciiJustEnabled && !resilienceJustEnabled) {
    return { ...layers, resilienceScore: false };
  }

  // Both newly enabled (e.g. bookmark restore): CII is the established layer, keep it
  return { ...layers, resilienceScore: false };
}
