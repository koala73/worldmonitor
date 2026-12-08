export { haversineKm as distanceKm } from './geo-distance.js';

/** The `SignalType` member this module emits, redeclared to stay alias-free. */
export type MilitarySurgeSignalType = 'military_surge';

/** Minimal flight shape: the fields the surge algorithms actually read. */
export interface MilitaryFlightInput {
  id: string;
  callsign: string;
  aircraftType: string;
  aircraftModel?: string;
  operator: string;
  lat: number;
  lon: number;
}

export interface GeoRegion {
  id: string;
  name: string;
  lat: number;
  lon: number;
  radiusKm: number;
}

export interface OperatorHomeRegions {
  operator: string;
  country: string;
  /** Region IDs where this operator's presence is "normal". */
  homeRegions: string[];
  /** Minimum aircraft to trigger an alert when outside home. */
  alertThreshold: number;
}

export interface MilitaryTheater {
  id: string;
  name: string;
  baseIds: string[];
  centerLat: number;
  centerLon: number;
}

export interface ForeignPresenceAlert<TFlight extends MilitaryFlightInput = MilitaryFlightInput> {
  id: string;
  operator: TFlight['operator'];
  operatorCountry: string;
  region: GeoRegion;
  aircraftCount: number;
  flights: TFlight[];
  firstDetected: Date;
}

export interface SurgeAlert {
  id: string;
  theater: MilitaryTheater;
  type: 'airlift' | 'fighter' | 'reconnaissance';
  currentCount: number;
  baselineCount: number;
  surgeMultiple: number;
  aircraftTypes: Map<string, number>;
  nearbyBases: string[];
  firstDetected: Date;
  lastUpdated: Date;
}

export interface TheaterActivity {
  theaterId: string;
  timestamp: number;
  transportCount: number;
  fighterCount: number;
  reconCount: number;
  totalMilitary: number;
  flightIds: string[];
}

export interface MilitarySurgeSignal {
  id: string;
  type: MilitarySurgeSignalType;
  source: string;
  title: string;
  description: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  confidence: number;
  category: string;
  timestamp: Date;
  location?: { lat: number; lon: number; name: string };
  data: Record<string, unknown>;
  metadata: Record<string, unknown>;
}

/** Focal-point news lookups, injected because they live in a client service. */
export interface MilitarySurgeNewsContext {
  getCorrelation(countryCodes: string[]): string | null;
  getFocalPoint(countryCode: string): { displayName: string; newsMentions: number; urgency: string } | null;
}

export interface MilitarySurgeEngineOptions {
  now?: () => number;
  newsContext?: MilitarySurgeNewsContext | null;
  /** Theater activity samples carried over from an earlier run; the engine appends to these arrays. */
  activityHistory?: ReadonlyMap<string, TheaterActivity[]>;
  /** Activity samples kept per theater (default 200). Pass Infinity when the caller prunes to the baseline window itself. */
  maxSamples?: number;
}

export declare const SENSITIVE_REGIONS: GeoRegion[];
export declare const OPERATOR_HOMES: OperatorHomeRegions[];
export declare const THEATERS: MilitaryTheater[];
export declare const SURGE_THRESHOLD: number;
export declare const BASELINE_WINDOW_HOURS: number;
export declare const BASELINE_MIN_SAMPLES: number;
export declare const PROXIMITY_RADIUS_KM: number;

export declare function getTheaterForBase(baseId: string): MilitaryTheater | null;
export declare function findNearbyBases(lat: number, lon: number): { baseId: string; baseName: string; distance: number }[];
export declare function isTransportFlight(flight: MilitaryFlightInput): boolean;
export declare function classifyFlight(flight: MilitaryFlightInput): 'transport' | 'fighter' | 'recon' | 'other';
export declare function getTheaterForFlight(flight: MilitaryFlightInput): MilitaryTheater | null;
export declare function getRegionForPosition(lat: number, lon: number): GeoRegion | null;
export declare function operatorCountryCode(operator: string): string | null;
export declare function foreignPresenceToSignal(
  alert: ForeignPresenceAlert,
  newsContext?: MilitarySurgeNewsContext | null,
): MilitarySurgeSignal;
export declare function surgeAlertToSignal(surge: SurgeAlert): MilitarySurgeSignal;

export declare class MilitarySurgeEngine<TFlight extends MilitaryFlightInput = MilitaryFlightInput> {
  constructor(options?: MilitarySurgeEngineOptions);
  analyzeFlightsForSurge(flights: TFlight[]): SurgeAlert[];
  getActiveSurges(): SurgeAlert[];
  /** Every theater's activity samples, for a caller that persists them between runs. */
  readonly activityHistory: ReadonlyMap<string, TheaterActivity[]>;
  getTheaterActivity(theaterId: string): TheaterActivity[];
  detectForeignMilitaryPresence(flights: TFlight[]): ForeignPresenceAlert<TFlight>[];
  getActiveForeignPresence(): ForeignPresenceAlert<TFlight>[];
  foreignPresenceToSignal(alert: ForeignPresenceAlert<TFlight>): MilitarySurgeSignal;
}
