/**
 * Approved EU & France public safety and local news source specifications (#12533).
 *
 * `country` and `geographicScope` describe the publisher's origin and editorial
 * coverage area only. They are NEVER treated as an incident's event location.
 */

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

const PUBLISHER_METADATA_RIGHTS = (provider: string): SourceRightsPolicy =>
  Object.freeze({
    license:
      'Publisher-provided RSS metadata; ingest limited to headline, permitted short excerpt, timestamp, publisher credit, and canonical link-out',
    attribution: `Credit ${provider} and link to the original publisher item.`,
    commercialRedistribution: true,
    snippetAllowed: true,
    maxSnippetChars: 240,
    fullTextAllowed: false,
    retentionDays: 7,
  });

export const EU_PUBLIC_SAFETY_SOURCES: readonly EuPublicSafetySourceSpec[] = Object.freeze([
  Object.freeze({
    sourceId: 'CERT-FR',
    feedUrl: 'https://www.cert.cyber.gouv.fr/feed/',
    allowedLinkHosts: Object.freeze(['www.cert.cyber.gouv.fr', 'cert.cyber.gouv.fr', 'www.cert.ssi.gouv.fr']),
    country: 'FR',
    language: 'fr',
    category: 'europe',
    sourceClass: 'official-csirt',
    geographicScope: Object.freeze(['FR']),
    publisherHeadquarters: 'Paris',
    rights: Object.freeze({
      license: 'Licence Ouverte / Open Licence v2.0 (Etalab); commercial reuse permitted with attribution.',
      attribution: 'Credit CERT-FR (ANSSI) and link to the original advisory.',
      commercialRedistribution: true,
      snippetAllowed: true,
      maxSnippetChars: 320,
      fullTextAllowed: false,
      retentionDays: 7,
    }),
  }),
  Object.freeze({
    sourceId: 'EU Civil Protection',
    feedUrl: 'https://civil-protection-humanitarian-aid.ec.europa.eu/node/2/rss_en',
    allowedLinkHosts: Object.freeze(['civil-protection-humanitarian-aid.ec.europa.eu']),
    country: 'EU',
    language: 'en',
    category: 'europe',
    sourceClass: 'official-civil-protection',
    geographicScope: Object.freeze(['EU']),
    publisherHeadquarters: 'Brussels',
    rights: Object.freeze({
      license: 'European Commission reuse notice (Decision 2011/833/EU, CC BY 4.0); commercial reuse permitted with attribution.',
      attribution: 'Credit European Commission DG ECHO and link to the original notice.',
      commercialRedistribution: true,
      snippetAllowed: true,
      maxSnippetChars: 320,
      fullTextAllowed: false,
      retentionDays: 7,
    }),
  }),
  Object.freeze({
    sourceId: 'ICI (France Bleu)',
    feedUrl: 'https://www.ici.fr/rss/a-la-une.xml',
    allowedLinkHosts: Object.freeze(['www.ici.fr', 'ici.fr', 'www.francebleu.fr']),
    country: 'FR',
    language: 'fr',
    category: 'europe',
    sourceClass: 'public-service-local',
    geographicScope: Object.freeze(['FR']),
    publisherHeadquarters: 'Paris',
    rights: PUBLISHER_METADATA_RIGHTS('ICI (France Bleu)'),
  }),
  Object.freeze({
    sourceId: 'Ouest-France',
    feedUrl: 'https://www.ouest-france.fr/rss/une',
    allowedLinkHosts: Object.freeze(['www.ouest-france.fr', 'ouest-france.fr']),
    country: 'FR',
    language: 'fr',
    category: 'europe',
    sourceClass: 'regional-press',
    geographicScope: Object.freeze(['FR-BRE', 'FR-PDL', 'FR-NOR']),
    publisherHeadquarters: 'Rennes',
    rights: PUBLISHER_METADATA_RIGHTS('Ouest-France'),
  }),
  Object.freeze({
    sourceId: 'Sud Ouest',
    feedUrl: 'https://www.sudouest.fr/essentiel/rss.xml',
    allowedLinkHosts: Object.freeze(['www.sudouest.fr', 'sudouest.fr']),
    country: 'FR',
    language: 'fr',
    category: 'europe',
    sourceClass: 'regional-press',
    geographicScope: Object.freeze(['FR-NAQ']),
    publisherHeadquarters: 'Bordeaux',
    rights: PUBLISHER_METADATA_RIGHTS('Sud Ouest'),
  }),
  Object.freeze({
    sourceId: 'La Dépêche du Midi',
    feedUrl: 'https://www.ladepeche.fr/rss.xml',
    allowedLinkHosts: Object.freeze(['www.ladepeche.fr', 'ladepeche.fr']),
    country: 'FR',
    language: 'fr',
    category: 'europe',
    sourceClass: 'regional-press',
    geographicScope: Object.freeze(['FR-OCC']),
    publisherHeadquarters: 'Toulouse',
    rights: PUBLISHER_METADATA_RIGHTS('La Dépêche du Midi'),
  }),
  Object.freeze({
    sourceId: 'Le Progrès',
    feedUrl: 'https://www.leprogres.fr/rss',
    allowedLinkHosts: Object.freeze(['www.leprogres.fr', 'leprogres.fr']),
    country: 'FR',
    language: 'fr',
    category: 'europe',
    sourceClass: 'regional-press',
    geographicScope: Object.freeze(['FR-ARA']),
    publisherHeadquarters: 'Lyon',
    rights: PUBLISHER_METADATA_RIGHTS('Le Progrès'),
  }),
  Object.freeze({
    sourceId: "Dernières Nouvelles d'Alsace",
    feedUrl: 'https://www.dna.fr/rss',
    allowedLinkHosts: Object.freeze(['www.dna.fr', 'dna.fr']),
    country: 'FR',
    language: 'fr',
    category: 'europe',
    sourceClass: 'regional-press',
    geographicScope: Object.freeze(['FR-GES']),
    publisherHeadquarters: 'Strasbourg',
    rights: PUBLISHER_METADATA_RIGHTS("Dernières Nouvelles d'Alsace"),
  }),
  Object.freeze({
    sourceId: 'Nice-Matin',
    feedUrl: 'https://www.nicematin.com/rss',
    allowedLinkHosts: Object.freeze(['www.nicematin.com', 'nicematin.com']),
    country: 'FR',
    language: 'fr',
    category: 'europe',
    sourceClass: 'regional-press',
    geographicScope: Object.freeze(['FR-PAC']),
    publisherHeadquarters: 'Nice',
    rights: PUBLISHER_METADATA_RIGHTS('Nice-Matin'),
  }),
  Object.freeze({
    sourceId: 'BFMTV Police-Justice',
    feedUrl: 'https://www.bfmtv.com/rss/police-justice/',
    allowedLinkHosts: Object.freeze(['www.bfmtv.com', 'bfmtv.com']),
    country: 'FR',
    language: 'fr',
    category: 'europe',
    sourceClass: 'public-safety-vertical',
    geographicScope: Object.freeze(['FR']),
    publisherHeadquarters: 'Paris',
    rights: PUBLISHER_METADATA_RIGHTS('BFMTV Police-Justice'),
  }),
]);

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
