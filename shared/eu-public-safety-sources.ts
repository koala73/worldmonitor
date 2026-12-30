/**
 * Typed wrapper around the canonical EU & France public safety source list (#12533).
 */

// @ts-expect-error — plain ESM data module shared with Railway seeders under scripts/
import { EU_PUBLIC_SAFETY_SOURCES as RAW_SOURCES } from '../scripts/shared/eu-public-safety-sources.js';

// @ts-expect-error — same ESM boundary as the EU registry above
import { usIncidentSources } from '../scripts/shared/us-public-safety-sources.js';

export type EuPublicSafetySourceClass =
  | 'official-csirt'
  | 'official-civil-protection'
  | 'public-service-local'
  | 'regional-press'
  | 'public-safety-vertical';

export interface SourceRightsPolicy {
  license: string;
  attribution: string;
  commercialRedistribution: boolean;
  snippetAllowed: boolean;
  maxSnippetChars: number;
  fullTextAllowed: false;
  retentionDays: number;
}

export interface EuPublicSafetySourceSpec {
  sourceId: string;
  feedUrl: string;
  /** Additional publisher section for scheduled incident ingestion only. */
  safetyFeedUrl?: string;
  allowedLinkHosts: readonly string[];
  country: string;
  language: string;
  category: string;
  sourceClass: EuPublicSafetySourceClass;
  /** NUTS-1 / ISO 3166-2 editorial coverage codes; never an event location. */
  geographicScope: readonly string[];
  /** Publisher headquarters city kept strictly for provenance, never geocoded as an incident. */
  publisherHeadquarters: string;
  rights: SourceRightsPolicy;
}

export const EU_PUBLIC_SAFETY_SOURCES: readonly EuPublicSafetySourceSpec[] = RAW_SOURCES as readonly EuPublicSafetySourceSpec[];

// These feeds are restricted to scheduled incident ingestion.
export const US_INCIDENT_SOURCES: readonly Pick<EuPublicSafetySourceSpec, 'sourceId' | 'sourceClass' | 'country' | 'rights'>[] = usIncidentSources();

const SOURCE_BY_ID = new Map<string, EuPublicSafetySourceSpec>(
  EU_PUBLIC_SAFETY_SOURCES.map((spec) => [spec.sourceId, spec]),
);

const SOURCE_BY_URL = new Map<string, EuPublicSafetySourceSpec>(
  EU_PUBLIC_SAFETY_SOURCES.map((spec) => [spec.feedUrl, spec]),
);

export function getEuPublicSafetySource(sourceId: string): EuPublicSafetySourceSpec | undefined {
  return SOURCE_BY_ID.get(sourceId);
}

export function getEuPublicSafetySourceByUrl(feedUrl: string): EuPublicSafetySourceSpec | undefined {
  return SOURCE_BY_URL.get(feedUrl);
}
