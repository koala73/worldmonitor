import type { EuPublicSafetySourceClass, SourceRightsPolicy } from '../../shared/eu-public-safety-sources';

export declare const USGS: 'USGS Earthquakes';
export declare const NWS: 'National Weather Service';
export declare const CBS: 'CBS News';
export declare const USGS_GEOJSON_MAX_BYTES: number;

export interface UsIncidentSourceSpec {
  readonly sourceId: string;
  readonly sourceClass: EuPublicSafetySourceClass;
  readonly country: 'US';
  readonly state?: string;
  readonly language: 'en';
  readonly geographicScope: readonly string[];
  readonly category: 'us';
  readonly bucketPrefix: 'us:';
  readonly expectedClasses: readonly string[];
  readonly feedUrl: string;
  readonly sections?: readonly string[];
  readonly allowedLinkHosts: readonly string[];
  readonly format?: 'usgs-geojson';
  readonly maxBytes?: number;
  readonly rights: SourceRightsPolicy;
}

export declare function isUsMedia(source: string): boolean;
export declare function isUsSource(sourceId: string): boolean;
export declare function usIncidentSources(): UsIncidentSourceSpec[];
