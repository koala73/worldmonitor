/**
 * Which integrated geostationary imagers can see a point (#12257). The satellites
 * and their longitudes come from the archive catalogs themselves, so a satellite
 * added to or renumbered in a catalog is visible here with no second list to edit.
 * Pure geometry: popup storm lookups pick satellites without the SGP4 pass worker.
 */
import type { GeoPoint } from '../../../shared/orbital/pass-geometry.js';
import { EUMETSAT_GEOSTATIONARY } from './archive-eumetsat';
import { GIBS_GEOSTATIONARY } from './archive-gibs';

const DEG = Math.PI / 180;
/** Usable full-disk view limit (78 deg central angle, inside the ~81.3 deg geometric horizon). */
const MIN_COS_CENTRAL_ANGLE = Math.cos(78 * DEG);

/**
 * NORAD IDs of integrated geostationary imagers that can view `point`,
 * ordered closest-to-nadir first. Empty for polar latitudes outside every disk.
 */
export function visibleGeostationaryNoradIds(point: GeoPoint): number[] {
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) return [];
  const latRad = point.lat * DEG;
  const ranked: Array<{ noradId: number; cosGamma: number }> = [];
  for (const slot of [...GIBS_GEOSTATIONARY, ...EUMETSAT_GEOSTATIONARY]) {
    const dLon = ((((point.lon - slot.subLonDeg + 540) % 360) + 360) % 360) - 180;
    const cosGamma = Math.cos(latRad) * Math.cos(dLon * DEG);
    if (cosGamma >= MIN_COS_CENTRAL_ANGLE) {
      ranked.push({ noradId: slot.noradId, cosGamma });
    }
  }
  ranked.sort((a, b) => b.cosGamma - a.cosGamma);
  return ranked.map((entry) => entry.noradId);
}
