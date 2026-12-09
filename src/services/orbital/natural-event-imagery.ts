/**
 * Per-hazard satellite imagery policy for natural-event map popups (#12257).
 *
 * Each supported hazard names its sensor order and evidence kind up front:
 * floods try Sentinel-1 radar first (sees through cloud), severe storms use
 * storm-scale geostationary frames around the advisory time, volcanoes try
 * optical (Sentinel-2 / Landsat) with radar fallback, landslides try
 * Sentinel-2 with radar fallback, and wildfires keep optical/radar burn views.
 * Out-of-scope hazards (earthquakes, drought, dust, ice, temperature extremes)
 * return null so popups never offer an empty or misleading 10 m scene.
 */
import type { NaturalEventCategory } from '@/types';
import type { ImagingProfileId } from './archive-stac';

export type NaturalEventImageryHazard = 'wildfires' | 'floods' | 'severeStorms' | 'volcanoes' | 'landslides';

export type NaturalEventImageryPolicy =
  | {
      readonly mode: 'stac';
      readonly hazard: Exclude<NaturalEventImageryHazard, 'severeStorms'>;
      /** Ordered sensor profiles for the popup's latest image; first profile with a scene wins. */
      readonly latestProfiles: readonly ImagingProfileId[];
      /** Ordered sensor profiles for before/after comparison. */
      readonly compareProfiles: readonly ImagingProfileId[];
      /** Key under `orbitalWatch.popup.*` naming what evidence the row shows. */
      readonly evidenceKey: string;
      /** Alternate evidence key when the loaded scene is from a fallback sensor (not `latestProfiles[0]`). */
      readonly fallbackEvidenceKey?: string;
    }
  | {
      readonly mode: 'geostationary';
      readonly hazard: 'severeStorms';
      /** Half-size of the storm crop box in km (frames the cyclone rather than a 10 m patch). */
      readonly cropHalfSizeKm: number;
      /** Key under `orbitalWatch.popup.*` naming what evidence the row shows. */
      readonly evidenceKey: string;
    };

/** Half-size of a storm geostationary crop (1,200 km across). */
export const STORM_CROP_HALF_SIZE_KM = 600;

export const NATURAL_EVENT_IMAGERY_POLICY: Readonly<Partial<Record<NaturalEventCategory, NaturalEventImageryPolicy>>> = {
  wildfires: {
    mode: 'stac',
    hazard: 'wildfires',
    latestProfiles: ['sentinel-2', 'landsat', 'sentinel-1'],
    compareProfiles: ['sentinel-2', 'sentinel-1'],
    evidenceKey: 'evidenceWildfires',
  },
  floods: {
    mode: 'stac',
    hazard: 'floods',
    latestProfiles: ['sentinel-1', 'sentinel-2', 'landsat'],
    compareProfiles: ['sentinel-1', 'sentinel-2'],
    evidenceKey: 'evidenceFloods',
    fallbackEvidenceKey: 'evidenceFloodsOptical',
  },
  severeStorms: {
    mode: 'geostationary',
    hazard: 'severeStorms',
    cropHalfSizeKm: STORM_CROP_HALF_SIZE_KM,
    evidenceKey: 'evidenceStorms',
  },
  volcanoes: {
    mode: 'stac',
    hazard: 'volcanoes',
    latestProfiles: ['sentinel-2', 'landsat', 'sentinel-1'],
    compareProfiles: ['sentinel-2', 'landsat', 'sentinel-1'],
    evidenceKey: 'evidenceVolcanoes',
    fallbackEvidenceKey: 'evidenceVolcanoesRadar',
  },
  landslides: {
    mode: 'stac',
    hazard: 'landslides',
    latestProfiles: ['sentinel-2', 'sentinel-1'],
    compareProfiles: ['sentinel-2', 'sentinel-1'],
    evidenceKey: 'evidenceLandslides',
    fallbackEvidenceKey: 'evidenceLandslidesRadar',
  },
};

export function naturalEventImageryPolicy(category: NaturalEventCategory | string | undefined): NaturalEventImageryPolicy | null {
  if (!category) return null;
  return NATURAL_EVENT_IMAGERY_POLICY[category as NaturalEventCategory] ?? null;
}
