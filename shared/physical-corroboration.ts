/**
 * Pure, runtime-neutral contract and evaluator for Cross-Modal Physical Verification (#11761).
 *
 * Enforces WorldMonitor's three-way Read Outcome contract across physical sensor
 * modalities so an obstructed pass (`blind`) or feed failure (`unavailable`) can
 * never be reported as `observed-quiet`. Emits a deterministic `VerdictTrace`
 * for counterfactual replay.
 *
 * Kept free of Node, browser, or server imports and restricted to erasable
 * TypeScript syntax so Browser, Vercel Edge, and Node 24 native type-stripping
 * can import this module directly without a build step.
 */

export const SENSOR_MODALITIES = [
  'orbital',
  'thermal',
  'maritime',
  'aviation',
  'outage',
  'seismic',
] as const;

export type SensorModality = (typeof SENSOR_MODALITIES)[number];

export const SENSOR_READ_STATES = [
  'corroborated',
  'quiet',
  'blind',
  'unavailable',
] as const;

export type SensorReadState = (typeof SENSOR_READ_STATES)[number];

export const PHYSICAL_CLAIM_STATES = [
  'sensor-corroborated',
  'media-only-unconfirmed',
  'contested-or-recycled',
  'observed-quiet',
  'sensors-blind',
  'unavailable',
] as const;

export type PhysicalClaimState = (typeof PHYSICAL_CLAIM_STATES)[number];

export const CLAIM_CATEGORIES = [
  'kinetic_strike',
  'fire_industrial',
  'maritime_incident',
  'airspace_closure',
  'infra_outage',
  'seismic_event',
  'general',
] as const;

export type ClaimCategory = (typeof CLAIM_CATEGORIES)[number];

export const SPACETIME_SOURCES = [
  'explicit',
  'cluster',
  'geocoder',
  'abstained',
] as const;

export type SpacetimeSource = (typeof SPACETIME_SOURCES)[number];

export const DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE = 0.75;

export const PHYSICAL_VERDICT_CAVEAT =
  'Sensor observability, not a truth ruling: corroborated means a physical feed recorded an anomaly in the claimed window; blind or unavailable means the sensor could not observe it.';

export const PRIMARY_MODALITIES_BY_CATEGORY: Readonly<Record<ClaimCategory, readonly SensorModality[]>> = {
  kinetic_strike: ['orbital', 'thermal', 'seismic'],
  fire_industrial: ['thermal'],
  maritime_incident: ['maritime'],
  airspace_closure: ['aviation'],
  infra_outage: ['outage'],
  seismic_event: ['seismic'],
  general: [],
};

export const CORROBORATION_ELIGIBLE_MODALITIES_BY_CATEGORY: Readonly<
  Record<ClaimCategory, readonly SensorModality[]>
> = {
  kinetic_strike: ['orbital', 'thermal', 'seismic', 'aviation', 'maritime'],
  fire_industrial: ['thermal', 'orbital'],
  maritime_incident: ['maritime', 'orbital'],
  airspace_closure: ['aviation'],
  infra_outage: ['outage'],
  seismic_event: ['seismic'],
  general: [],
};

const AIRSPACE_SUBJECT_RE =
  /\b(airspace|notam|airport|runway|ground stop|flight|flights|tarmac|airfield)\b/i;
const AIRSPACE_ACTION_RE =
  /\b(notam|ground stop|tfr|closed|closure|closes|closing|grounded|halted|suspended|diverted|restricted|restriction|shutdown|blocked|delays?|delayed|cancelled|canceled|disrupted|disruption)\b/i;
const MARITIME_SUBJECT_RE =
  /\b(tanker|tankers|vessel|vessels|ship|ships|shipping|ukmto|maritime|strait|hormuz|bab el-?mandeb|suez|malacca|bosporus|bosphorus|harbour|harbor|cargo|frigate|navy|naval|red sea)\b/i;
const MARITIME_ACTION_RE =
  /\b(ukmto|incident|incidents|attack|attacked|attacks|strike|strikes|struck|hit|hits|missile|missiles|drone|drones|torpedo|mine|mined|mining|piracy|hijack|hijacked|seized|seizure|boarded|boarding|collision|collided|grounded|grounding|aground|sunk|sinking|sank|capsize|capsized|explosion|explosions|blast|fire|fires|burning|blaze|distress|mayday|blockade|blockaded|closed|closure|disruption|disrupted|halted|suspended|harassed|intercepted|fired\s+upon|shelled|damaged|leak|spill|suspicious\s+approach)\b/i;
const INFRA_OUTAGE_RE =
  /\b(internet|outage|outages|blackout|blackouts|telecom|telecommunications|fiber|fibre|submarine cable|undersea cable|bgp|connectivity|power outage|power grid|grid failure|grid outage)\b/i;
const SEISMIC_EVENT_RE =
  /\b(earthquake|earthquakes|quake|quakes|seismic|seismicity|tremor|tremors|aftershock|aftershocks|foreshock|tsunami)\b/i;
const SEISMIC_MW_SHORTHAND_RE = /\bMw(?:\s*[-:]\s*|\s*)[2-9]\.\d\b/;
const KINETIC_STRONG_RE =
  /\b(airstrike|airstrikes|air\s+strike|air\s+strikes|air\s+raids?|airraids?|missile|missiles|rockets?|bombs?|bombed|bombing|bombardment|shelling|shelled|shells?|artillery|ordnance|munitions?|shrapnel|exploded|explodes?|exploding|explosion|explosions|explosives?|detonated|detonates?|detonating|detonation|detonations|warheads?|grenades?|mortars?|ieds?|blast|blasts|torpedo|ballistic)\b/i;
const KINETIC_DRONE_RE =
  /\b(?:(?:attack|combat|kamikaze|one-way|armed|military|shahed|reconnaissance)\s+drones?|drones?\s+(?:strike|strikes|attack|attacks|swarm|hit|hits|struck|targeted|crashed|downed|shot|intercepted))\b/i;
const KINETIC_QUALIFIED_ATTACK_RE =
  /\b(?:missile|rocket|drone|air|bomb|mortar|artillery|kinetic|terror|militant|insurgent|ballistic)\s+attacks?\b|\battacks?\s+(?:on|against|near|at)\s+(?:airbase|airfield|airport|base|refinery|depot|port|plant|embassy|convoy|power\s+plant|power\s+grid|substation|nuclear|facility|barracks|oilfield)\b/i;
const NON_KINETIC_STRIKE_CLAUSE_RE =
  /\b(?:labou?r|hunger|union|workers?|teachers?|nurses?|doctors?|pilots?|rail|railroad|transit|transport|airline|port|dockworkers?|miners?|general|wildcat|sit-down|sympathy|solidarity|climate|school|rent|buyers?|outages?|blackouts?|wildfires?|fires?|blazes?|earthquakes?|quakes?|tremors?|tsunamis?|heatwaves?|cold\s+snaps?|storms?|thunderstorms?|hurricanes?|typhoons?|cyclones?|tornad(?:o|oes)|blizzards?|floods?|flooding|droughts?|frosts?|freezes?|lightning|birds?|landslides?|avalanches?|mudslides?|outbreaks?|epidemics?|pandemics?|famines?|crises|crisis|recessions?|disasters?|traged(?:y|ies)|panics?)\s+strikes?\b|\b(?:on|go(?:ing|es)?\s+on|went\s+on|threaten(?:s|ed|ing)?\s+to)\s+strike\b|\bstrikes?\s+(?:vote|action|threat|talks?|deadline|notice|settlement|fund)\b/gi;
const KINETIC_STRIKE_WORD_RE = /\bstrikes?\b/i;
const NON_THERMAL_FIRE_CLAUSE_RE =
  /\b(?:cease[-\s]?fire|under\s+fire|came\s+under\s+fire|line\s+of\s+fire|friendly\s+fire|hold\s+fire|cross[-\s]?fire|gun[-\s]?fire|small[-\s]?arms\s+fire|open(?:ed|s|ing)?\s+fire|return(?:ed|s|ing)?\s+fire|exchange(?:d|s|ing)?\s+fire|drew\s+fire|suppressing\s+fire|rapid\s+fire)\b/gi;
const FIRE_STRONG_RE = /\b(wildfire|wildfires|blaze|blazes|arson|conflagration|factory fire)\b/i;
const FIRE_WORD_RE = /\bfires?\b/i;
const NON_THERMAL_BURNING_RE = /\bburning\s+(?:issue|issues|question|questions|desire)\b/gi;
const BURNING_WORD_RE = /\bburning\b/i;

/** Deterministic physical claim category classification ordered from specific to general. */
export function classifyClaimCategory(claim: string): ClaimCategory {
  const strikeCleaned = claim.replace(NON_KINETIC_STRIKE_CLAUSE_RE, ' ');
  const fireCleaned = claim.replace(NON_THERMAL_FIRE_CLAUSE_RE, ' ');
  const burningCleaned = claim.replace(NON_THERMAL_BURNING_RE, ' ');
  const maritimeCleaned = strikeCleaned
    .replace(NON_THERMAL_FIRE_CLAUSE_RE, ' ')
    .replace(NON_THERMAL_BURNING_RE, ' ');

  const hasStrongKinetic =
    KINETIC_STRONG_RE.test(claim) ||
    KINETIC_DRONE_RE.test(claim) ||
    KINETIC_QUALIFIED_ATTACK_RE.test(claim);
  const hasKineticWord = KINETIC_STRIKE_WORD_RE.test(strikeCleaned);
  const hasSeismic = SEISMIC_EVENT_RE.test(claim);
  const hasFire =
    FIRE_STRONG_RE.test(claim) ||
    FIRE_WORD_RE.test(fireCleaned) ||
    BURNING_WORD_RE.test(burningCleaned);

  if (
    !hasStrongKinetic &&
    !hasKineticWord &&
    !hasSeismic &&
    !hasFire &&
    AIRSPACE_SUBJECT_RE.test(claim) &&
    AIRSPACE_ACTION_RE.test(claim)
  ) {
    return 'airspace_closure';
  }
  if (MARITIME_SUBJECT_RE.test(claim) && MARITIME_ACTION_RE.test(maritimeCleaned)) {
    return 'maritime_incident';
  }
  if (hasStrongKinetic) {
    return 'kinetic_strike';
  }
  if (hasSeismic) {
    return 'seismic_event';
  }
  if (hasFire) {
    return 'fire_industrial';
  }
  if (!hasKineticWord && INFRA_OUTAGE_RE.test(claim)) {
    return 'infra_outage';
  }
  if (hasKineticWord) {
    return 'kinetic_strike';
  }
  if (SEISMIC_MW_SHORTHAND_RE.test(claim)) {
    return 'seismic_event';
  }
  return 'general';
}

export interface ResolvedSpacetime {
  readonly lat: number;
  readonly lon: number;
  readonly radiusKm: number;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly source: SpacetimeSource;
  readonly locationConfidence: number;
}

export interface SensorObservation {
  readonly modality: SensorModality;
  readonly state: SensorReadState;
  readonly summary: string;
  readonly observedAtMs?: number;
  readonly distanceKm?: number;
  readonly cloudCoverPct?: number;
  readonly sourceKey: string;
  readonly evidenceIds: readonly string[];
  readonly reasonCode: string;
  readonly sourceDegraded?: boolean;
}

export interface MediaProvenanceInput {
  readonly originCount: number;
  readonly repostCount: number;
  readonly recycledAcrossWindows: boolean;
  readonly priorSeenAt?: string;
  readonly priorTitle?: string;
}

export interface VerdictRuleOverride {
  readonly ruleId: string;
  readonly fromState: PhysicalClaimState;
  readonly toState: PhysicalClaimState;
  readonly reason: string;
}

export interface VerdictTrace {
  readonly claim: string;
  readonly claimCategory: ClaimCategory;
  readonly resolvedSpacetime: ResolvedSpacetime | null;
  readonly locationAbstained: boolean;
  readonly sensorsQueried: readonly SensorModality[];
  readonly evidenceIds: readonly string[];
  readonly rulesEvaluated: readonly string[];
  readonly overrides: readonly VerdictRuleOverride[];
  readonly finalState: PhysicalClaimState;
}

export interface PhysicalCorroborationOptions {
  readonly claim: string;
  readonly claimCategory?: ClaimCategory;
  readonly resolvedSpacetime?: ResolvedSpacetime | null;
  readonly hasTextOrMediaEvidence?: boolean;
  readonly minLocationConfidence?: number;
}

export interface PhysicalCorroborationResult {
  readonly state: PhysicalClaimState;
  readonly corroboratedModalities: readonly SensorModality[];
  readonly quietModalities: readonly SensorModality[];
  readonly blindModalities: readonly SensorModality[];
  readonly unavailableModalities: readonly SensorModality[];
  readonly locationAbstained: boolean;
  readonly degraded: boolean;
  readonly caveat: string;
  readonly trace: VerdictTrace;
}

export interface PhysicalIncidentFixtureCase {
  readonly id: string;
  readonly description?: string;
  readonly claim: string;
  readonly claimCategory?: ClaimCategory;
  readonly resolvedSpacetime?: ResolvedSpacetime | null;
  readonly hasTextOrMediaEvidence?: boolean;
  readonly minLocationConfidence?: number;
  readonly mediaProvenance?: MediaProvenanceInput | null;
  readonly observations: readonly SensorObservation[];
  readonly expectedState: PhysicalClaimState;
  readonly expectedLocationAbstained?: boolean;
  readonly expectedDegraded?: boolean;
  readonly expectedOverrideRuleIds?: readonly string[];
}

export interface PhysicalReplayCaseResult {
  readonly id: string;
  readonly passed: boolean;
  readonly expectedState: PhysicalClaimState;
  readonly actualState: PhysicalClaimState;
  readonly mismatches: readonly string[];
  readonly invariantViolation: string | null;
  readonly result: PhysicalCorroborationResult;
}

export interface PhysicalReplaySummary {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly invariantViolations: readonly { readonly id: string; readonly message: string }[];
  readonly byExpectedState: Readonly<Record<string, { readonly total: number; readonly passed: number; readonly failed: number }>>;
  readonly overrideCount: number;
  readonly failures: readonly PhysicalReplayCaseResult[];
  readonly cases: readonly PhysicalReplayCaseResult[];
}

const SENSOR_READ_STATE_SET: ReadonlySet<string> = new Set(SENSOR_READ_STATES);
const CLAIM_CATEGORY_SET: ReadonlySet<string> = new Set(CLAIM_CATEGORIES);
const SPACETIME_SOURCE_SET: ReadonlySet<string> = new Set(SPACETIME_SOURCES);

/** Validates spatial coordinates, time window, source kind, and confidence bounds. */
export function isValidSpacetime(st: ResolvedSpacetime | null | undefined): st is ResolvedSpacetime {
  if (!st || typeof st !== 'object') return false;
  if (!Number.isFinite(st.lat) || st.lat < -90 || st.lat > 90) return false;
  if (!Number.isFinite(st.lon) || st.lon < -180 || st.lon > 180) return false;
  if (!Number.isFinite(st.radiusKm) || st.radiusKm <= 0) return false;
  if (!Number.isFinite(st.windowStartMs) || !Number.isFinite(st.windowEndMs)) return false;
  if (st.windowStartMs > st.windowEndMs) return false;
  if (!Number.isFinite(st.locationConfidence) || st.locationConfidence < 0 || st.locationConfidence > 1) return false;
  return typeof st.source === 'string' && SPACETIME_SOURCE_SET.has(st.source);
}

/** Fail-closed normalizer ensuring invalid sensor states or cloud values never coerce to `quiet`. */
export function normalizeObservation(obs: SensorObservation): SensorObservation {
  const evidenceIds = Array.isArray(obs.evidenceIds)
    ? obs.evidenceIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];

  if (typeof obs.state !== 'string' || !SENSOR_READ_STATE_SET.has(obs.state)) {
    return {
      ...obs,
      evidenceIds,
      state: 'unavailable',
      reasonCode: 'invalid_sensor_state',
    };
  }

  if (
    obs.cloudCoverPct !== undefined &&
    (!Number.isFinite(obs.cloudCoverPct) || obs.cloudCoverPct < 0 || obs.cloudCoverPct > 100)
  ) {
    return {
      ...obs,
      evidenceIds,
      state: 'unavailable',
      reasonCode: 'invalid_cloud_cover',
    };
  }

  if (obs.observedAtMs !== undefined && !Number.isFinite(obs.observedAtMs)) {
    return {
      ...obs,
      evidenceIds,
      state: 'unavailable',
      reasonCode: 'invalid_observed_at',
    };
  }

  return {
    ...obs,
    evidenceIds,
  };
}

function normalizeObservationsForSpacetime(
  observations: readonly SensorObservation[],
  spacetime: ResolvedSpacetime | null,
): SensorObservation[] {
  return observations.map((rawObs) => {
    const obs = normalizeObservation(rawObs);
    if (obs.state === 'quiet' || obs.state === 'corroborated') {
      if (obs.observedAtMs === undefined) {
        return {
          ...obs,
          state: 'blind',
          reasonCode: 'missing_observation_timestamp',
        };
      }
      if (
        spacetime !== null &&
        (obs.observedAtMs < spacetime.windowStartMs || obs.observedAtMs > spacetime.windowEndMs)
      ) {
        return {
          ...obs,
          state: 'blind',
          reasonCode: 'outside_claim_window',
        };
      }
    }
    return obs;
  });
}

function collectModalitiesInState(
  observations: readonly SensorObservation[],
  targetState: SensorReadState,
): SensorModality[] {
  const present = new Set<SensorModality>();
  for (const obs of observations) {
    if (obs.state === targetState) present.add(obs.modality);
  }
  return SENSOR_MODALITIES.filter((modality) => present.has(modality));
}

function resolveCategory(raw: ClaimCategory | undefined): ClaimCategory {
  return typeof raw === 'string' && CLAIM_CATEGORY_SET.has(raw) ? raw : 'general';
}

function resolveConfidenceFloor(raw: number | undefined): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 1
    ? raw
    : DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE;
}

/** Deterministically aggregates normalized sensor reads and media provenance into a traced verdict. */
export function assessPhysicalCorroboration(
  observations: readonly SensorObservation[],
  mediaProvenance: MediaProvenanceInput | null | undefined,
  options: PhysicalCorroborationOptions,
): PhysicalCorroborationResult {
  const claimCategory = resolveCategory(options.claimCategory);
  const minConfidence = resolveConfidenceFloor(options.minLocationConfidence);
  const spacetime = isValidSpacetime(options.resolvedSpacetime) ? options.resolvedSpacetime : null;
  const locationAbstained =
    !spacetime || spacetime.source === 'abstained' || spacetime.locationConfidence < minConfidence;

  const normalized = normalizeObservationsForSpacetime(observations, spacetime);

  const queriedSet = new Set<SensorModality>();
  const evidenceSet = new Set<string>();
  for (const obs of normalized) {
    queriedSet.add(obs.modality);
    for (const id of obs.evidenceIds) evidenceSet.add(id);
  }

  const sensorsQueried = SENSOR_MODALITIES.filter((modality) => queriedSet.has(modality));
  const evidenceIds = [...evidenceSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const corroboratedModalities = collectModalitiesInState(normalized, 'corroborated');
  const quietModalities = collectModalitiesInState(normalized, 'quiet');
  const blindModalities = collectModalitiesInState(normalized, 'blind');
  const unavailableModalities = collectModalitiesInState(normalized, 'unavailable');
  const degraded = unavailableModalities.length > 0 || normalized.some((obs) => obs.sourceDegraded === true);

  const primarySet = new Set<SensorModality>(PRIMARY_MODALITIES_BY_CATEGORY[claimCategory]);
  const eligibleSet = new Set<SensorModality>(
    CORROBORATION_ELIGIBLE_MODALITIES_BY_CATEGORY[claimCategory],
  );
  const eligibleCorroborated = corroboratedModalities.filter((modality) =>
    eligibleSet.has(modality),
  );
  const primaryObs = normalized.filter((obs) => primarySet.has(obs.modality));
  const observedPrimarySet = new Set<SensorModality>(primaryObs.map((obs) => obs.modality));
  const allPrimaryModalitiesObserved = [...primarySet].every((modality) =>
    observedPrimarySet.has(modality),
  );

  const rulesEvaluated: string[] = [];
  const overrides: VerdictRuleOverride[] = [];

  // Rule 1: aggregate physical sensor observations without collapsing blind/unavailable/missing to quiet.
  rulesEvaluated.push('rule:sensor_aggregation');
  if (corroboratedModalities.length > 0 && eligibleCorroborated.length === 0) {
    rulesEvaluated.push('rule:ineligible_corroboration_ignored');
  }
  let state: PhysicalClaimState;
  if (eligibleCorroborated.length > 0) {
    state = 'sensor-corroborated';
  } else if (normalized.length === 0 || normalized.every((obs) => obs.state === 'unavailable')) {
    state = 'unavailable';
  } else if (primaryObs.length === 0) {
    rulesEvaluated.push('rule:missing_primary_modality');
    state = 'sensors-blind';
  } else if (
    allPrimaryModalitiesObserved &&
    blindModalities.length === 0 &&
    unavailableModalities.length === 0
  ) {
    state = 'observed-quiet';
  } else {
    if (!allPrimaryModalitiesObserved) {
      rulesEvaluated.push('rule:partial_primary_coverage');
    } else if (blindModalities.length > 0 || unavailableModalities.length > 0) {
      rulesEvaluated.push('rule:sensor_blind_or_unavailable');
    }
    state = 'sensors-blind';
  }

  // Rule 2: fail closed when location confidence is absent, abstained, or below the unseen-uploader floor.
  rulesEvaluated.push('rule:location_confidence_gate');
  if (locationAbstained) {
    const abstainedState: PhysicalClaimState = options.hasTextOrMediaEvidence
      ? 'media-only-unconfirmed'
      : state === 'unavailable'
        ? 'unavailable'
        : 'sensors-blind';
    if (state !== abstainedState) {
      const reason = spacetime
        ? `location confidence ${spacetime.locationConfidence} below floor ${minConfidence} or abstained`
        : 'missing or invalid spacetime';
      overrides.push({
        ruleId: 'rule:location_confidence_gate',
        fromState: state,
        toState: abstainedState,
        reason,
      });
      state = abstainedState;
    }
  }

  // Rule 3: preserve media/text evidence distinction when zero sensors were queried.
  rulesEvaluated.push('rule:media_only_fallback');
  if (normalized.length === 0 && options.hasTextOrMediaEvidence === true && state === 'unavailable') {
    overrides.push({
      ruleId: 'rule:media_only_fallback',
      fromState: state,
      toState: 'media-only-unconfirmed',
      reason: 'no physical sensors queried; only text or media evidence present',
    });
    state = 'media-only-unconfirmed';
  }

  // Rule 4: flag recycled media from prior windows even if a current sensor saw an unrelated anomaly.
  rulesEvaluated.push('rule:recycled_media_override');
  if (mediaProvenance?.recycledAcrossWindows === true) {
    const priorDetails: string[] = [];
    if (mediaProvenance.priorSeenAt) priorDetails.push(`first seen ${mediaProvenance.priorSeenAt}`);
    if (mediaProvenance.priorTitle) priorDetails.push(`title "${mediaProvenance.priorTitle}"`);
    const reason =
      priorDetails.length > 0
        ? `media fingerprint recycled across windows (${priorDetails.join(', ')})`
        : 'media fingerprint recycled across windows';
    overrides.push({
      ruleId: 'rule:recycled_media_override',
      fromState: state,
      toState: 'contested-or-recycled',
      reason,
    });
    state = 'contested-or-recycled';
  }

  const trace: VerdictTrace = {
    claim: options.claim,
    claimCategory,
    resolvedSpacetime: spacetime === null ? null : { ...spacetime },
    locationAbstained,
    sensorsQueried,
    evidenceIds,
    rulesEvaluated,
    overrides,
    finalState: state,
  };

  return {
    state,
    corroboratedModalities: eligibleCorroborated,
    quietModalities,
    blindModalities,
    unavailableModalities,
    locationAbstained,
    degraded,
    caveat: PHYSICAL_VERDICT_CAVEAT,
    trace,
  };
}

export interface ReplayPhysicalIncidentsOptions {
  readonly assess?: typeof assessPhysicalCorroboration;
}

/** Replays frozen incident fixtures and enforces the Read Outcome safety invariant across every case. */
export function replayPhysicalIncidents(
  cases: readonly PhysicalIncidentFixtureCase[],
  options: ReplayPhysicalIncidentsOptions = {},
): PhysicalReplaySummary {
  const evaluate = options.assess ?? assessPhysicalCorroboration;
  const results: PhysicalReplayCaseResult[] = [];
  const failures: PhysicalReplayCaseResult[] = [];
  const invariantViolations: { readonly id: string; readonly message: string }[] = [];
  const byStateMutable: Record<string, { total: number; passed: number; failed: number }> = {};
  let overrideCount = 0;

  for (const item of cases) {
    const result = evaluate(item.observations, item.mediaProvenance, {
      claim: item.claim,
      claimCategory: item.claimCategory,
      resolvedSpacetime: item.resolvedSpacetime,
      hasTextOrMediaEvidence: item.hasTextOrMediaEvidence,
      minLocationConfidence: item.minLocationConfidence,
    });

    overrideCount += result.trace.overrides.length;

    const mismatches: string[] = [];
    if (result.state !== item.expectedState) {
      mismatches.push(`state: expected ${item.expectedState}, got ${result.state}`);
    }
    if (item.expectedLocationAbstained !== undefined && result.locationAbstained !== item.expectedLocationAbstained) {
      mismatches.push(
        `locationAbstained: expected ${String(item.expectedLocationAbstained)}, got ${String(result.locationAbstained)}`,
      );
    }
    if (item.expectedDegraded !== undefined && result.degraded !== item.expectedDegraded) {
      mismatches.push(`degraded: expected ${String(item.expectedDegraded)}, got ${String(result.degraded)}`);
    }
    if (item.expectedOverrideRuleIds !== undefined) {
      const actualRuleIds = result.trace.overrides.map((entry) => entry.ruleId);
      const expectedIds = item.expectedOverrideRuleIds;
      const sameOverrides =
        actualRuleIds.length === expectedIds.length &&
        actualRuleIds.every((ruleId, idx) => ruleId === expectedIds[idx]);
      if (!sameOverrides) {
        mismatches.push(
          `overrides: expected [${expectedIds.join(', ')}], got [${actualRuleIds.join(', ')}]`,
        );
      }
    }

    // Hard Read Outcome invariant: blind, unavailable, out-of-window/untimely, or missing primary coverage can never yield observed-quiet.
    const itemSpacetime = isValidSpacetime(item.resolvedSpacetime) ? item.resolvedSpacetime : null;
    const normalizedObs = normalizeObservationsForSpacetime(item.observations, itemSpacetime);
    const primarySet = new Set<SensorModality>(
      PRIMARY_MODALITIES_BY_CATEGORY[resolveCategory(item.claimCategory)],
    );
    const observedPrimary = new Set<SensorModality>(
      normalizedObs.filter((obs) => primarySet.has(obs.modality)).map((obs) => obs.modality),
    );
    const hasAnyBlindOrUnavailable = normalizedObs.some(
      (obs) => obs.state === 'blind' || obs.state === 'unavailable',
    );
    const hasMissingPrimary = [...primarySet].some((modality) => !observedPrimary.has(modality));

    let invariantViolation: string | null = null;
    if ((hasAnyBlindOrUnavailable || hasMissingPrimary) && result.state === 'observed-quiet') {
      invariantViolation = hasAnyBlindOrUnavailable
        ? 'blind/unavailable sensor collapsed into observed-quiet'
        : 'incomplete primary coverage collapsed into observed-quiet';
      invariantViolations.push({ id: item.id, message: invariantViolation });
    } else if (result.trace.finalState !== result.state) {
      invariantViolation = `trace.finalState (${result.trace.finalState}) diverged from state (${result.state})`;
      invariantViolations.push({ id: item.id, message: invariantViolation });
    }

    const passed = mismatches.length === 0 && invariantViolation === null;
    const caseResult: PhysicalReplayCaseResult = {
      id: item.id,
      passed,
      expectedState: item.expectedState,
      actualState: result.state,
      mismatches,
      invariantViolation,
      result,
    };

    results.push(caseResult);
    if (!passed) failures.push(caseResult);

    const bucket = byStateMutable[item.expectedState] ?? { total: 0, passed: 0, failed: 0 };
    bucket.total += 1;
    if (passed) bucket.passed += 1;
    else bucket.failed += 1;
    byStateMutable[item.expectedState] = bucket;
  }

  return {
    total: results.length,
    passed: results.length - failures.length,
    failed: failures.length,
    invariantViolations,
    byExpectedState: byStateMutable,
    overrideCount,
    failures,
    cases: results,
  };
}
