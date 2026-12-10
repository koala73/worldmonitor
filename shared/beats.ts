/**
 * Horizontal Intelligence Beats — canonical registry and plan caps.
 *
 * Unlike country follows (vertical geography), beats track cross-border
 * functional domains powered by WorldMonitor's proprietary telemetry,
 * chokepoints, orbital imagery, and correlation findings.
 *
 * Plan ladder:
 *   - Free: up to 1 beat (+ up to 3 countries)
 *   - Pro:  all 6 flagship beats (+ worldwide countries)
 */

export const FREE_TIER_BEAT_LIMIT = 1;
export const PAID_BEAT_LIMIT = 6;

export const BEAT_IDS = [
  'energy',
  'shipping',
  'commodities',
  'conflict',
  'cyber',
  'macro',
] as const;

export type BeatId = (typeof BEAT_IDS)[number];

export interface BeatDefinition {
  readonly id: BeatId;
  readonly label: string;
  readonly shortLabel: string;
  readonly tagline: string;
  readonly digestEditions: readonly string[];
  readonly newsCategories: readonly string[];
  readonly eventTypes: readonly string[];
  readonly relatedPanels: readonly string[];
}

export const FLAGSHIP_BEATS: readonly BeatDefinition[] = [
  {
    id: 'energy',
    label: 'Energy & Oil/Gas',
    shortLabel: 'Energy',
    tagline: 'Pipelines, storage & SPR levels, grid outages, JODI/EIA flows, and energy disruptions.',
    digestEditions: ['energy', 'full'],
    newsCategories: ['energy', 'oil', 'gas', 'commodities'],
    eventTypes: ['energy_disruption', 'chokepoint_disruption'],
    relatedPanels: ['energy'],
  },
  {
    id: 'shipping',
    label: 'Shipping & Chokepoints',
    shortLabel: 'Shipping',
    tagline: 'Transit anomalies across 13 global chokepoints, PortWatch disruptions, and UKMTO maritime incidents.',
    digestEditions: ['full', 'commodity'],
    newsCategories: ['maritime', 'shipping', 'trade', 'middleeast'],
    eventTypes: ['chokepoint_disruption', 'maritime_incident'],
    relatedPanels: ['cascade', 'commodities'],
  },
  {
    id: 'commodities',
    label: 'Commodities & Supply Chains',
    shortLabel: 'Commodities',
    tagline: 'Critical minerals, bilateral trade bottlenecks, physical premiums, and food/commodity price stress.',
    digestEditions: ['commodity', 'full'],
    newsCategories: ['commodities', 'trade', 'finance', 'energy'],
    eventTypes: ['chokepoint_disruption', 'supply_chain_disruption'],
    relatedPanels: ['commodities', 'economic'],
  },
  {
    id: 'conflict',
    label: 'Conflict, Military & Airspace',
    shortLabel: 'Conflict',
    tagline: 'Military flight surges, NOTAM closures, FIRMS thermal escalation, UCDP events, and sanctions.',
    digestEditions: ['full'],
    newsCategories: ['politics', 'middleeast', 'europe', 'asia', 'intel'],
    eventTypes: ['intelligence_finding', 'military_surge', 'conflict_escalation'],
    relatedPanels: ['cii', 'intel', 'insights'],
  },
  {
    id: 'cyber',
    label: 'Cyber & Critical Infrastructure',
    shortLabel: 'Cyber',
    tagline: 'Subsea cable faults, BGP/internet outages, critical CVEs, and major cloud/infrastructure disruptions.',
    digestEditions: ['tech', 'full'],
    newsCategories: ['security', 'cyber', 'cloud', 'tech'],
    eventTypes: ['cyber_threat', 'internet_outage'],
    relatedPanels: ['cascade', 'tech'],
  },
  {
    id: 'macro',
    label: 'Macro, Rates & Geopolitical Markets',
    shortLabel: 'Macro',
    tagline: 'Sovereign yield curves, FX & capital flows, CII economic stress, SEC catalysts, and prediction markets.',
    digestEditions: ['finance', 'full'],
    newsCategories: ['finance', 'markets', 'centralbanks', 'bonds', 'forex'],
    eventTypes: ['watchlist_story_alert', 'market_alert'],
    relatedPanels: ['markets', 'economic', 'fx', 'polymarket'],
  },
] as const;

const BEAT_BY_ID = new Map<string, BeatDefinition>(
  FLAGSHIP_BEATS.map((beat) => [beat.id, beat]),
);

export function isValidBeatId(value: unknown): value is BeatId {
  return typeof value === 'string' && BEAT_BY_ID.has(value);
}

export function normalizeBeatId(value: unknown): BeatId | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return BEAT_BY_ID.has(trimmed) ? (trimmed as BeatId) : null;
}

export function getBeat(id: string): BeatDefinition | undefined {
  return BEAT_BY_ID.get(id);
}
