// What the dashboard must say next to ship data from each AIS provider: the
// source credits its licence requires, and where it receives no ships.
//
// Provider ids are those of shared/ais-feeds.js, as published in the vessel
// snapshot's `status.sources`. Credits are per provider, not per message: the
// snapshot does not say which upstream source delivered a given position, so a
// provider's view credits every source that provider redistributes.

export interface AisCreditPart {
  text: string;
  href?: string;
}

export interface AisCredit {
  /** One short line for the map. */
  short: AisCreditPart[];
  /** The full lines, as the provider publishes them. */
  full: AisCreditPart[][];
}

const CC_BY_4 = 'https://creativecommons.org/licenses/by/4.0/';
const NLOD_2 = 'https://data.norge.no/nlod/en/2.0';
const KYSTVERKET_AIS = 'https://www.kystverket.no/sjotransport-og-havn/ais/tilgang-pa-ais-data/';

// Wording from https://pelyr.com/sources and https://pelyr.com/pelyr-data-license
// (section 3.1). The keyed /v1/sources directory carries the same entries.
const PELYR_CREDIT: AisCredit = {
  short: [
    { text: 'Pelyr', href: 'https://pelyr.com' },
    { text: ' · ' },
    { text: 'Fintraffic / digitraffic.fi', href: 'https://www.digitraffic.fi/' },
    { text: ' (' },
    { text: 'CC BY 4.0', href: CC_BY_4 },
    { text: ') · ' },
    { text: 'BarentsWatch', href: 'https://www.barentswatch.no/' },
    { text: ' · ' },
    { text: 'Kystverket', href: 'https://www.kystverket.no/' },
    { text: ' (' },
    { text: 'NLOD 2.0', href: NLOD_2 },
    { text: ') · ' },
    { text: 'Public AIS', href: 'https://publicais.org/ais-sources-and-licenses/' },
  ],
  full: [
    [
      { text: 'AIS data from Pelyr (pelyr.com), ' },
      { text: 'Pelyr Data Licence 2.0', href: 'https://pelyr.com/pelyr-data-license' },
      { text: '.' },
    ],
    [
      { text: 'Source: Fintraffic / digitraffic.fi, license ' },
      { text: 'CC 4.0 BY', href: CC_BY_4 },
      { text: '. Converted and combined by Pelyr. Provided as is, without warranty; see the licence.' },
    ],
    [
      { text: 'Data delivered by BarentsWatch (barentswatch.no), data owner Kystverket, ' },
      { text: 'NLOD 2.0', href: NLOD_2 },
      { text: '. Converted and combined by Pelyr.' },
    ],
    [
      { text: 'Contains data under the Norwegian licence for Open Government data (' },
      { text: 'NLOD', href: NLOD_2 },
      { text: ') distributed by Kystverket (Norwegian Coastal Administration). Converted and combined by Pelyr.' },
    ],
    [
      { text: 'AIS data from Public AIS (publicais.org). Converted and combined by Pelyr.' },
    ],
  ],
};

// Wording from https://openwaters.io/ais/faq/license/. The /v0 stream carries
// no per-message source, so every source Open Waters lists is credited.
const OPENWATERS_CREDIT: AisCredit = {
  short: [
    { text: 'Open Waters AIS', href: 'https://openwaters.io/ais/faq/license/' },
    { text: ' · ' },
    { text: 'Fintraffic / digitraffic.fi', href: 'https://www.digitraffic.fi/en/terms-of-service/' },
    { text: ' (' },
    { text: 'CC BY 4.0', href: CC_BY_4 },
    { text: ') · ' },
    { text: 'BarentsWatch', href: 'https://www.barentswatch.no/en/articles/api-terms-and-conditions/' },
    { text: ' · ' },
    { text: 'Kystverket', href: KYSTVERKET_AIS },
    { text: ' (' },
    { text: 'NLOD 2.0', href: NLOD_2 },
    { text: ') · ' },
    { text: 'AISHub contributors', href: 'https://www.aishub.net' },
    { text: ' · volunteer data (' },
    { text: 'ODbL 1.0', href: 'https://opendatacommons.org/licenses/odbl/1-0/' },
    { text: ')' },
  ],
  full: [
    [
      { text: 'Contains data under the ' },
      { text: 'Norwegian Licence for Open Government Data (NLOD) 2.0', href: NLOD_2 },
      { text: ' distributed by the ' },
      { text: 'Norwegian Coastal Administration', href: KYSTVERKET_AIS },
      { text: '.' },
    ],
    [
      { text: 'Data delivered by ' },
      { text: 'BarentsWatch', href: 'https://www.barentswatch.no/en/articles/api-terms-and-conditions/' },
      { text: '. AIS data from the Norwegian Coastal Administration under ' },
      { text: 'NLOD 2.0', href: NLOD_2 },
      { text: '.' },
    ],
    [
      { text: 'Source: ' },
      { text: 'Fintraffic / digitraffic.fi', href: 'https://www.digitraffic.fi/en/terms-of-service/' },
      { text: ', license ' },
      { text: 'CC BY 4.0', href: CC_BY_4 },
      { text: '.' },
    ],
    [
      { text: 'Contains information from the ' },
      { text: 'Open Waters AIS volunteer database', href: 'https://openwaters.io/ais/faq/license/' },
      { text: ', available under the ' },
      { text: 'Open Database License (ODbL) 1.0', href: 'https://opendatacommons.org/licenses/odbl/1-0/' },
      { text: '.' },
    ],
    [
      { text: 'Data: ' },
      { text: 'AISHub contributors', href: 'https://www.aishub.net' },
      { text: '.' },
    ],
  ],
};

// aisstream.io publishes no attribution requirement, and the dashboard never
// showed one for it, so it has no entry.
const AIS_CREDITS: Readonly<Record<string, AisCredit>> = {
  pelyr: PELYR_CREDIT,
  openwaters: OPENWATERS_CREDIT,
};

/** The credits owed for the active feeds, in feed order, each provider once. */
export function aisCreditsForSources(sources: readonly string[] | undefined): AisCredit[] {
  const seen = new Set<string>();
  const credits: AisCredit[] = [];
  for (const source of sources ?? []) {
    if (!Object.prototype.hasOwnProperty.call(AIS_CREDITS, source) || seen.has(source)) continue;
    const credit = AIS_CREDITS[source];
    if (!credit) continue;
    seen.add(source);
    credits.push(credit);
  }
  return credits;
}

/**
 * Chokepoints where a feed receives no ships, by chokepoint id (the ids of
 * server/worldmonitor/supply-chain/v1/get-chokepoint-status.ts). A coverage
 * test of the Pelyr feed found no vessels in these three. Update this table
 * when a provider's coverage changes.
 */
export const AIS_COVERAGE_GAPS: Readonly<Record<string, readonly string[]>> = {
  hormuz_strait: ['pelyr'],
  suez: ['pelyr'],
  bab_el_mandeb: ['pelyr'],
};

/**
 * True when every active feed is known to receive no ships at this chokepoint.
 * An empty source list proves nothing, so it reports coverage.
 */
export function lacksAisCoverage(chokepointId: string, sources: readonly string[] | undefined): boolean {
  if (!Object.prototype.hasOwnProperty.call(AIS_COVERAGE_GAPS, chokepointId)) return false;
  const gaps = AIS_COVERAGE_GAPS[chokepointId];
  const active = (sources ?? []).filter(Boolean);
  if (!gaps || active.length === 0) return false;
  return active.every((source) => gaps.includes(source));
}

/**
 * The relay names its chokepoint boxes differently (scripts/ais-relay.cjs
 * CHOKEPOINTS). Its congestion disruptions carry these names.
 */
const RELAY_CHOKEPOINT_IDS: Readonly<Record<string, string>> = {
  'Strait of Hormuz': 'hormuz_strait',
  'Suez Canal': 'suez',
  'Bab el-Mandeb Strait': 'bab_el_mandeb',
};

/**
 * True when the relay chokepoint with this name lies where no active feed
 * receives ships. Its box can still catch ships near the strait, such as those
 * anchored off Dubai and Fujairah for Hormuz, so a count there is not a count
 * of the strait.
 */
export function relayChokepointLacksAisCoverage(name: string, sources: readonly string[] | undefined): boolean {
  if (!Object.prototype.hasOwnProperty.call(RELAY_CHOKEPOINT_IDS, name)) return false;
  const id = RELAY_CHOKEPOINT_IDS[name];
  return id ? lacksAisCoverage(id, sources) : false;
}

/** The chokepoint ids without AIS coverage for these feeds, in table order. */
export function chokepointsWithoutAisCoverage(sources: readonly string[] | undefined): string[] {
  return Object.keys(AIS_COVERAGE_GAPS).filter((id) => lacksAisCoverage(id, sources));
}

/** The linked names of the short credits, for footers that take name and URL pairs. */
export function aisCreditLinks(sources: readonly string[] | undefined): Array<{ name: string; url: string }> {
  return aisCreditsForSources(sources).flatMap((credit) => credit.short
    .filter((part): part is Required<AisCreditPart> => Boolean(part.href))
    .map((part) => ({ name: part.text, url: part.href })));
}
