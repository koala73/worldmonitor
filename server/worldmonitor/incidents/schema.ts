export type IncidentId = string & { readonly __brand: 'IncidentId' };
export type ReportId = string & { readonly __brand: 'ReportId' };
export type PublisherFamilyId = string & { readonly __brand: 'PublisherFamilyId' };

export function asIncidentId(value: string): IncidentId {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('IncidentId must be a non-empty string');
  return trimmed as IncidentId;
}

export function asReportId(value: string): ReportId {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('ReportId must be a non-empty string');
  return trimmed as ReportId;
}

export function asPublisherFamilyId(value: string): PublisherFamilyId {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('PublisherFamilyId must be a non-empty string');
  return trimmed as PublisherFamilyId;
}

export type IncidentClass =
  | 'civil_unrest'
  | 'security_threat'
  | 'transport_disruption'
  | 'traffic_accident'
  | 'fire'
  | 'infrastructure_outage'
  | 'hazard_weather'
  | 'public_health'
  | 'industrial_accident'
  | 'official_advisory'
  | 'unknown';

export type IncidentSeverity = 'critical' | 'high' | 'medium' | 'low' | 'unknown';

export type IncidentConfidence =
  | 'confirmed'
  | 'corroborated'
  | 'single_source'
  | 'low_unverified';

export type SourceAuthority =
  | 'official'
  | 'wire'
  | 'major_media'
  | 'local_media'
  | 'aggregator_signal'
  | 'unknown';

export type ReportKind =
  | 'current_incident'
  | 'planned_action'
  | 'historical_reference'
  | 'correction'
  | 'denial'
  | 'general_policy';

export type InclusionDecision =
  | {
      readonly included: true;
      readonly reportKind: 'current_incident' | 'planned_action' | 'correction' | 'denial';
      readonly reason: string;
    }
  | {
      readonly included: false;
      readonly reportKind: 'historical_reference' | 'general_policy' | 'unrelated';
      readonly reason: string;
    };

export type DisruptedService =
  | 'rail'
  | 'road'
  | 'air'
  | 'power'
  | 'water'
  | 'telecom'
  | 'hospital'
  | 'school'
  | 'port'
  | 'public_building';

export type EvacuationStatus = 'ordered' | 'advised' | 'none' | 'unknown';

export type ClosureArea =
  | 'site'
  | 'district'
  | 'municipality'
  | 'corridor'
  | 'region'
  | 'cross_border'
  | 'none'
  | 'unknown';

export interface ObservableImpact {
  readonly evacuation: EvacuationStatus;
  readonly disruptedServices: readonly DisruptedService[];
  readonly closureArea: ClosureArea;
  readonly durationMinutes: number | 'unknown';
  readonly affectedPopulation: number | 'unknown';
  readonly casualties: {
    readonly fatalities: number | 'unknown';
    readonly injuries: number | 'unknown';
  };
}

export interface LocalizedText {
  readonly language: string;
  readonly originalTitle: string;
  readonly originalSummary?: string;
  readonly translatedTitle?: string;
  readonly translatedSummary?: string;
}

export type LocationPrecision = 'point' | 'locality' | 'region' | 'multi_area' | 'unknown';

export type LocationProvenance =
  | 'provider_geometry'
  | 'official_notice'
  | 'gazetteer_disambiguated'
  | 'multi_place_evidence'
  | 'conflicting_evidence'
  | 'missing';

export interface GeoPoint {
  readonly latitude: number;
  readonly longitude: number;
}

export interface AdminCodes {
  readonly countryCode: string;
  readonly nuts1?: string;
  readonly nuts2?: string;
  readonly nuts3?: string;
  readonly inseeCode?: string;
  readonly admin1?: string;
  readonly admin2?: string;
}

export interface IncidentArea {
  readonly name: string;
  readonly countryCode: string;
  readonly precision: 'point' | 'locality' | 'region';
  readonly coordinates?: GeoPoint;
  readonly uncertaintyRadiusKm?: number;
  readonly adminCodes?: AdminCodes;
}

interface IncidentLocationBase {
  readonly label: string;
  readonly provenance: LocationProvenance;
  readonly approximate: boolean;
  readonly redactedPersonalAddress: boolean;
  readonly conflictNote?: string;
}

export type IncidentLocation =
  | (IncidentLocationBase & {
      readonly precision: 'point';
      readonly coordinates: GeoPoint;
      readonly uncertaintyRadiusKm: number;
      readonly countryCode: string;
      readonly adminCodes: AdminCodes;
      readonly eligibleForPreciseMapQuery: true;
    })
  | (IncidentLocationBase & {
      readonly precision: 'locality';
      readonly coordinates: GeoPoint;
      readonly uncertaintyRadiusKm: number;
      readonly countryCode: string;
      readonly adminCodes: AdminCodes;
      readonly eligibleForPreciseMapQuery: true;
    })
  | (IncidentLocationBase & {
      readonly precision: 'region';
      readonly coordinates?: GeoPoint;
      readonly uncertaintyRadiusKm: number;
      readonly countryCode: string;
      readonly adminCodes: AdminCodes;
      readonly approximate: true;
      readonly eligibleForPreciseMapQuery: false;
    })
  | (IncidentLocationBase & {
      readonly precision: 'multi_area';
      readonly areas: readonly IncidentArea[];
      readonly countryCodes: readonly string[];
      readonly approximate: true;
      readonly eligibleForPreciseMapQuery: false;
    })
  | (IncidentLocationBase & {
      readonly precision: 'unknown';
      readonly countryCode?: string;
      readonly provenance: 'missing' | 'conflicting_evidence';
      readonly approximate: true;
      readonly eligibleForPreciseMapQuery: false;
    });

export interface PrecisionRenderRule {
  readonly precision: LocationPrecision;
  readonly renderMode: 'exact_pin' | 'locality_pin_with_ring' | 'region_overlay' | 'multi_area_overlay' | 'suppress_pin';
  readonly includeInPreciseMapQuery: boolean;
  readonly clientGuidance: string;
}

export const PRECISION_RENDER_POLICY: Readonly<Record<LocationPrecision, PrecisionRenderRule>> = {
  point: {
    precision: 'point',
    renderMode: 'exact_pin',
    includeInPreciseMapQuery: true,
    clientGuidance: 'Render a standard map pin at coordinates; show uncertainty radius when > 0.5 km.',
  },
  locality: {
    precision: 'locality',
    renderMode: 'locality_pin_with_ring',
    includeInPreciseMapQuery: true,
    clientGuidance: 'Render a locality pin paired with an approximate uncertainty ring so users know it is town-level.',
  },
  region: {
    precision: 'region',
    renderMode: 'region_overlay',
    includeInPreciseMapQuery: false,
    clientGuidance: 'Suppress precise point pins; highlight the administrative region boundary or show in regional list.',
  },
  multi_area: {
    precision: 'multi_area',
    renderMode: 'multi_area_overlay',
    includeInPreciseMapQuery: false,
    clientGuidance: 'Suppress a single pin; render corridor or multi-area badges for each affected locality.',
  },
  unknown: {
    precision: 'unknown',
    renderMode: 'suppress_pin',
    includeInPreciseMapQuery: false,
    clientGuidance: 'Suppress map pin completely; surface only in non-spatial incident feed with provenance note.',
  },
};

export type LifecycleState = 'new' | 'developing' | 'resolved' | 'withdrawn' | 'unknown';

export type IncidentChangeKind =
  | 'created'
  | 'updated'
  | 'location_corrected'
  | 'reopened'
  | 'resolved'
  | 'withdrawn'
  | 'merged'
  | 'split'
  | 'tombstoned';

export interface IncidentTimestamps {
  readonly occurredAt: number | null;
  readonly firstSeenAt: number;
  readonly updatedAt: number;
  readonly resolvedAt: number | null;
  readonly withdrawnAt: number | null;
  readonly expiresAt: number | null;
}

export interface SourceLineageEntry {
  readonly reportId: ReportId;
  readonly source: string;
  readonly publisherFamily: PublisherFamilyId;
  readonly authority: SourceAuthority;
  readonly language: string;
  readonly originalTitle: string;
  readonly originalSummary?: string;
  readonly translatedTitle?: string;
  readonly translatedSummary?: string;
  readonly originalUrl?: string;
  readonly publishedAt: number;
  readonly firstPublishedAt?: number;
  readonly ingestedAt: number;
  readonly reportKind: ReportKind;
  readonly isLowConfidenceSignal: boolean;
  readonly syndicatedFrom?: PublisherFamilyId;
}

export interface CorroborationSummary {
  readonly independentFamilyCount: number;
  readonly totalReportCount: number;
  readonly families: readonly PublisherFamilyId[];
  readonly hasOfficialConfirmation: boolean;
  readonly hasLowConfidenceOnly: boolean;
}

export interface IncidentRevision {
  readonly revision: number;
  readonly recordedAt: number;
  readonly changeKind: IncidentChangeKind;
  readonly summary: string;
  readonly reportIds: readonly ReportId[];
  readonly supersededById?: IncidentId;
  readonly splitIntoIds?: readonly IncidentId[];
}

export interface IncidentTombstone {
  readonly reason: 'merged' | 'split' | 'withdrawn' | 'removed';
  readonly at: number;
  readonly replacementIds: readonly IncidentId[];
  readonly note: string;
}

export interface IncidentRecord {
  /** Preserve operator-selected fields across snapshot replay and evidence rebuilds. */
  readonly splitOverrides?: { readonly location: boolean; readonly title: boolean };
  readonly id: IncidentId;
  readonly revision: number;
  readonly title: string;
  readonly summary: string;
  readonly originalLanguage: string;
  readonly translations: readonly LocalizedText[];
  readonly incidentClass: IncidentClass;
  readonly severity: IncidentSeverity;
  readonly confidence: IncidentConfidence;
  readonly corroboration: CorroborationSummary;
  readonly impact: ObservableImpact;
  readonly location: IncidentLocation;
  readonly lifecycle: LifecycleState;
  readonly timestamps: IncidentTimestamps;
  readonly sources: readonly SourceLineageEntry[];
  readonly history: readonly IncidentRevision[];
  readonly tombstone?: IncidentTombstone;
}

export interface ProviderGeometryInput {
  readonly latitude: number;
  readonly longitude: number;
  readonly precision?: 'point' | 'locality' | 'region';
  readonly uncertaintyRadiusKm?: number;
  readonly label?: string;
  readonly countryCode?: string;
  readonly adminCodes?: Partial<AdminCodes>;
  readonly provenance?: Exclude<LocationProvenance, 'missing' | 'conflicting_evidence'>;
}

export interface RawIncidentReport {
  readonly reportId: string;
  readonly source: string;
  readonly sourceType?: string;
  readonly authority?: SourceAuthority;
  readonly originPublisher?: string;
  readonly originPublisherTrusted?: boolean;
  readonly wireOrigin?: string;
  readonly syndicationKey?: string;
  readonly language: string;
  readonly title: string;
  readonly summary?: string;
  readonly translatedTitle?: string;
  readonly translatedSummary?: string;
  readonly url?: string;
  readonly publishedAt: number;
  readonly firstPublishedAt?: number;
  readonly occurredAt?: number | null;
  readonly ingestedAt?: number;
  readonly expiresAt?: number | null;
  readonly providerGeometry?: ProviderGeometryInput;
  readonly secondaryGeometries?: readonly ProviderGeometryInput[];
  readonly publisherHqCoordinates?: GeoPoint;
  readonly countryHint?: string;
  readonly regionHint?: string;
  readonly placeHints?: readonly string[];
  /** Verified site text to exclude from keyword classification, e.g. Storm Lake. */
  readonly incidentSiteLabel?: string;
  readonly reportKindHint?: ReportKind;
  readonly lifecycleHint?: 'active' | 'resolved' | 'reopened' | 'withdrawn';
  readonly targetIncidentId?: string;
  readonly externalEventKey?: string;
  readonly affectedPopulation?: number | null;
  readonly durationMinutes?: number | null;
  readonly fatalities?: number | null;
  readonly injuries?: number | null;
}

export interface ClassifiedReport {
  readonly reportId: ReportId;
  readonly inclusion: InclusionDecision;
  readonly incidentClass: IncidentClass;
  readonly severity: IncidentSeverity;
  readonly authority: SourceAuthority;
  readonly publisherFamily: PublisherFamilyId;
  readonly isLowConfidenceSignal: boolean;
  readonly impact: ObservableImpact;
  readonly localizedText: LocalizedText;
  readonly lifecycleSignal: 'active' | 'resolved' | 'reopened' | 'withdrawn' | null;
  readonly syndicatedFrom?: PublisherFamilyId;
}

export interface SerializedIncidentStore {
  readonly version: 1;
  readonly incidents: readonly IncidentRecord[];
  readonly ingestedReportIds: readonly ReportId[];
  readonly reportToIncident: Readonly<Record<string, IncidentId>>;
  readonly reportSnapshots: Readonly<Record<string, RawIncidentReport>>;
}
