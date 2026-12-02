/**
 * Military surge analysis for the browser bundle, Vercel Edge and
 * esbuild-bundled server handlers. Detection lives in
 * `shared/military-surge-core.js`, the plain-JS core the Railway findings
 * producer also runs; this module re-exports it and adds the theater posture
 * summaries.
 *
 * Nothing here reaches for the DOM, `import.meta`, or the `@/` alias. The client
 * wrapper lives in `src/services/military-surge.ts` and owns the one process-wide
 * engine; server callers construct their own `MilitarySurgeEngine` per request
 * and inject the news/CII lookups they can actually reach.
 */

import { POSTURE_THEATERS } from './analysis-military-posture-data';
import type { PostureTheater } from './analysis-military-posture-data';
import { MilitarySurgeEngine as MilitarySurgeCoreEngine } from './military-surge-core.js';
import type { MilitaryFlightInput, TheaterActivity } from './military-surge-core.js';

export {
  BASELINE_MIN_SAMPLES,
  BASELINE_WINDOW_HOURS,
  OPERATOR_HOMES,
  PROXIMITY_RADIUS_KM,
  SENSITIVE_REGIONS,
  SURGE_THRESHOLD,
  THEATERS,
  classifyFlight,
  distanceKm,
  findNearbyBases,
  foreignPresenceToSignal,
  getRegionForPosition,
  getTheaterForBase,
  getTheaterForFlight,
  isTransportFlight,
  operatorCountryCode,
  surgeAlertToSignal,
} from './military-surge-core.js';
export type {
  ForeignPresenceAlert,
  GeoRegion,
  MilitaryFlightInput,
  MilitarySurgeEngineOptions,
  MilitarySurgeNewsContext,
  MilitarySurgeSignal,
  MilitarySurgeSignalType,
  MilitaryTheater,
  OperatorHomeRegions,
  SurgeAlert,
  TheaterActivity,
} from './military-surge-core.js';
export { POSTURE_THEATERS };
export type { PostureTheater };

export interface TheaterPostureSummary {
  theaterId: string;
  theaterName: string;
  shortName: string;
  targetNation: string | null;
  // Aircraft counts
  fighters: number;
  tankers: number;
  awacs: number;
  reconnaissance: number;
  transport: number;
  bombers: number;
  drones: number;
  totalAircraft: number;
  // Naval vessel counts (added client-side)
  destroyers: number;
  frigates: number;
  carriers: number;
  submarines: number;
  patrol: number;
  auxiliaryVessels: number;
  totalVessels: number;
  // Combined
  byOperator: Record<string, number>;
  postureLevel: 'normal' | 'elevated' | 'critical';
  strikeCapable: boolean;
  trend: 'increasing' | 'stable' | 'decreasing';
  changePercent: number;
  summary: string;
  headline: string;
  centerLat: number;
  centerLon: number;
  // Theater bounds for vessel matching
  bounds?: { north: number; south: number; east: number; west: number };
}

export function getTheaterPostureSummaries(
  flights: MilitaryFlightInput[],
  activityHistory?: ReadonlyMap<string, TheaterActivity[]>,
): TheaterPostureSummary[] {
  const summaries: TheaterPostureSummary[] = [];

  for (const theater of POSTURE_THEATERS) {
    const theaterFlights = flights.filter(
      (f) =>
        f.lat >= theater.bounds.south &&
        f.lat <= theater.bounds.north &&
        f.lon >= theater.bounds.west &&
        f.lon <= theater.bounds.east
    );

    const byType = {
      fighters: theaterFlights.filter((f) => f.aircraftType === 'fighter').length,
      tankers: theaterFlights.filter((f) => f.aircraftType === 'tanker').length,
      awacs: theaterFlights.filter((f) => f.aircraftType === 'awacs').length,
      reconnaissance: theaterFlights.filter((f) => f.aircraftType === 'reconnaissance').length,
      transport: theaterFlights.filter((f) => f.aircraftType === 'transport').length,
      bombers: theaterFlights.filter((f) => f.aircraftType === 'bomber').length,
      drones: theaterFlights.filter((f) => f.aircraftType === 'drone').length,
    };

    const total = Object.values(byType).reduce((a, b) => a + b, 0);

    const byOperator: Record<string, number> = {};
    for (const f of theaterFlights) {
      byOperator[f.operator] = (byOperator[f.operator] || 0) + 1;
    }

    const postureLevel: 'normal' | 'elevated' | 'critical' =
      total >= theater.thresholds.critical
        ? 'critical'
        : total >= theater.thresholds.elevated
          ? 'elevated'
          : 'normal';

    const strikeCapable =
      byType.tankers >= theater.strikeIndicators.minTankers &&
      byType.awacs >= theater.strikeIndicators.minAwacs &&
      byType.fighters >= theater.strikeIndicators.minFighters;

    const history = activityHistory?.get(theater.id) || [];
    const recent = history.slice(-6);
    const older = history.slice(-12, -6);
    const recentAvg =
      recent.length > 0 ? recent.reduce((a, b) => a + b.totalMilitary, 0) / recent.length : total;
    const olderAvg =
      older.length > 0 ? older.reduce((a, b) => a + b.totalMilitary, 0) / older.length : total;
    const changePercent = olderAvg > 0 ? Math.round(((recentAvg - olderAvg) / olderAvg) * 100) : 0;
    const trend: 'increasing' | 'stable' | 'decreasing' =
      changePercent > 10 ? 'increasing' : changePercent < -10 ? 'decreasing' : 'stable';

    const parts: string[] = [];
    if (byType.fighters > 0) parts.push(`${byType.fighters} fighters`);
    if (byType.tankers > 0) parts.push(`${byType.tankers} tankers`);
    if (byType.awacs > 0) parts.push(`${byType.awacs} AWACS`);
    if (byType.reconnaissance > 0) parts.push(`${byType.reconnaissance} recon`);
    const summary = parts.join(', ') || 'No military aircraft';

    const headline =
      postureLevel === 'critical'
        ? `Critical military buildup - ${theater.name}`
        : postureLevel === 'elevated'
          ? `Elevated military activity - ${theater.name}`
          : `Normal activity - ${theater.name}`;

    summaries.push({
      theaterId: theater.id,
      theaterName: theater.name,
      shortName: theater.shortName,
      targetNation: theater.targetNation,
      // Aircraft
      fighters: byType.fighters,
      tankers: byType.tankers,
      awacs: byType.awacs,
      reconnaissance: byType.reconnaissance,
      transport: byType.transport,
      bombers: byType.bombers,
      drones: byType.drones,
      totalAircraft: total,
      // Vessels (populated client-side)
      destroyers: 0,
      frigates: 0,
      carriers: 0,
      submarines: 0,
      patrol: 0,
      auxiliaryVessels: 0,
      totalVessels: 0,
      // Metadata
      byOperator,
      postureLevel,
      strikeCapable,
      trend,
      changePercent,
      summary,
      headline,
      centerLat: (theater.bounds.north + theater.bounds.south) / 2,
      centerLon: (theater.bounds.east + theater.bounds.west) / 2,
      bounds: theater.bounds,
    });
  }

  return summaries;
}

/**
 * ISO2 codes of the theaters' target nations, for showing a country's
 * instability score beside its theater. The score is context only: it is not
 * an input to the posture level (scripts/shared/theater-posture.js).
 */
export const POSTURE_TARGET_NATION_CODES: Readonly<Record<string, string>> = Object.freeze({
  'Iran': 'IR',
  'Taiwan': 'TW',
  'North Korea': 'KP',
  'Gaza': 'PS',
  'Yemen': 'YE',
});

export function getCriticalPostures(
  flights: MilitaryFlightInput[],
  activityHistory?: ReadonlyMap<string, TheaterActivity[]>,
): TheaterPostureSummary[] {
  return getTheaterPostureSummaries(flights, activityHistory).filter(
    (p) => p.postureLevel === 'critical' || (p.postureLevel === 'elevated' && p.strikeCapable)
  );
}

/** The core engine plus theater posture summaries over its activity history. */
export class MilitarySurgeEngine<TFlight extends MilitaryFlightInput = MilitaryFlightInput> extends MilitarySurgeCoreEngine<TFlight> {
  getTheaterPostureSummaries(flights: TFlight[]): TheaterPostureSummary[] {
    return getTheaterPostureSummaries(flights, this.getActivityHistory());
  }

  getCriticalPostures(flights: TFlight[]): TheaterPostureSummary[] {
    return getCriticalPostures(flights, this.getActivityHistory());
  }
}
