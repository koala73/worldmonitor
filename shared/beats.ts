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
}

export const FLAGSHIP_BEATS: readonly BeatDefinition[] = [
  {
    id: 'energy',
    label: 'Energy & Oil/Gas',
    shortLabel: 'Energy',
    tagline: 'Pipelines, storage & SPR levels, grid outages, JODI/EIA flows, and energy disruptions.',
  },
  {
    id: 'shipping',
    label: 'Shipping & Chokepoints',
    shortLabel: 'Shipping',
    tagline: 'Transit anomalies across 13 global chokepoints, PortWatch disruptions, and UKMTO maritime incidents.',
  },
  {
    id: 'commodities',
    label: 'Commodities & Supply Chains',
    shortLabel: 'Commodities',
    tagline: 'Critical minerals, bilateral trade bottlenecks, physical premiums, and food/commodity price stress.',
  },
  {
    id: 'conflict',
    label: 'Conflict, Military & Airspace',
    shortLabel: 'Conflict',
    tagline: 'Military flight surges, NOTAM closures, FIRMS thermal escalation, UCDP events, and sanctions.',
  },
  {
    id: 'cyber',
    label: 'Cyber & Critical Infrastructure',
    shortLabel: 'Cyber',
    tagline: 'Subsea cable faults, BGP/internet outages, critical CVEs, and major cloud/infrastructure disruptions.',
  },
  {
    id: 'macro',
    label: 'Macro, Rates & Geopolitical Markets',
    shortLabel: 'Macro',
    tagline: 'Sovereign yield curves, FX & capital flows, CII economic stress, SEC catalysts, and prediction markets.',
  },
] as const;

const BEAT_BY_ID = new Map<string, BeatDefinition>(
  FLAGSHIP_BEATS.map((beat) => [beat.id, beat]),
);

export function normalizeBeatId(value: unknown): BeatId | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return BEAT_BY_ID.has(trimmed) ? (trimmed as BeatId) : null;
}

export function getBeat(id: string): BeatDefinition | undefined {
  return BEAT_BY_ID.get(id);
}
