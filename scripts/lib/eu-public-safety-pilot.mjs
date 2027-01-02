/**
 * France public safety pilot validation harness (#12543).
 *
 * Compares baseline vs candidate on matched dev and holdout inputs using the
 * frozen benchmark evaluator from #12531, checks provider-outage and
 * client-disconnect recovery, enforces separate evidence slots and privacy
 * sanitization, and computes explicit go / hold / rollback / inconclusive
 * rollout decisions without fabricating post-deploy live production results.
 */

import { hasUsableCoordinates } from './eu-incident-audit.mjs';
import {
  evaluateBenchmark,
  evaluateCountryGate,
  haversineKm,
  matchCandidateToReference,
  parseTimestampMs,
  publicationIdentity,
  referenceIdentity,
} from './eu-public-safety-benchmark.mjs';

const PRECISE_PIN_LEVELS = new Set(['point', 'exact', 'street', 'address', 'city', 'locality']);
const DISALLOWED_KEY_PATTERNS = [
  /customer[_-]?id/i,
  /account[_-]?id/i,
  /api[_-]?key/i,
  /secret/i,
  /token/i,
  /authorization/i,
  /raw[_-]?log/i,
];
const DISALLOWED_VALUE_PATTERNS = [
  /\b(?:sk_live|sk_test|wm_live|whsec|ghp|gho)_[A-Za-z0-9_-]{8,}\b/,
  /\b(?:wm|wme)_[a-f0-9]{40}\b/i,
  /\bwms_[A-Za-z0-9._-]{12,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
];

const PRODUCTION_INCIDENT_CLASS_TO_CATEGORY = Object.freeze({
  transport_disruption: 'transport_closure',
  traffic_accident: 'transport_closure',
  infrastructure_outage: 'infrastructure_interruption',
  civil_unrest: 'major_public_disturbance',
  security_threat: 'major_public_disturbance',
  hazard_weather: 'evacuation',
  fire: 'evacuation',
  industrial_accident: 'evacuation',
  official_advisory: 'official_safety_notice',
  public_health: 'official_safety_notice',
  unknown: 'unknown',
  unspecified: 'unknown',
});

const PRODUCTION_LOCATION_PRECISION_VALUES = new Set([
  'point',
  'locality',
  'region',
  'multi_area',
  'unknown',
]);

const PRODUCTION_CONFIDENCE_MAP = Object.freeze({
  low_unverified: { confidence: 'CONFIDENCE_LEVEL_LOW', unverified: true },
  single_source: { confidence: 'CONFIDENCE_LEVEL_MEDIUM', unverified: false },
  corroborated: { confidence: 'CONFIDENCE_LEVEL_HIGH', unverified: false },
  confirmed: { confidence: 'CONFIDENCE_LEVEL_HIGH', unverified: false },
  unspecified: { confidence: 'CONFIDENCE_LEVEL_UNSPECIFIED', unverified: true },
  unknown: { confidence: 'CONFIDENCE_LEVEL_UNSPECIFIED', unverified: true },
});

function normalizeEnumToken(value, prefix = '') {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  return prefix && lower.startsWith(prefix) ? lower.slice(prefix.length) : lower;
}

function normalizeIsoTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = parseTimestampMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

export function adaptProductionIncidentToBenchmarkCandidate(record) {
  if (!record || typeof record !== 'object') {
    throw new TypeError('adaptProductionIncidentToBenchmarkCandidate requires an incident object');
  }

  const rawCountry = record.country
    ?? record.countryCode
    ?? record.country_code
    ?? record.location?.country
    ?? record.location?.countryCode
    ?? record.location?.country_code
    ?? (Array.isArray(record.affectedCountries) ? record.affectedCountries[0] : null)
    ?? (Array.isArray(record.affected_countries) ? record.affected_countries[0] : null)
    ?? null;
  const country = typeof rawCountry === 'string' && rawCountry.trim()
    ? rawCountry.trim().toUpperCase()
    : null;

  const rawIncidentClass = record.incidentClass ?? record.incident_class ?? record.class ?? null;
  let category = 'unknown';
  if (rawIncidentClass !== null && rawIncidentClass !== undefined && rawIncidentClass !== '') {
    const normalizedClass = normalizeEnumToken(String(rawIncidentClass), 'incident_class_');
    category = PRODUCTION_INCIDENT_CLASS_TO_CATEGORY[normalizedClass] ?? 'unknown';
  } else if (typeof record.category === 'string' && record.category.trim()) {
    const normalizedCat = normalizeEnumToken(record.category, 'incident_class_');
    category = PRODUCTION_INCIDENT_CLASS_TO_CATEGORY[normalizedCat] ?? record.category.trim();
  }

  const rawLoc = record.location ?? null;
  const rawPrecision = record.locationPrecision
    ?? record.location_precision
    ?? rawLoc?.precision
    ?? rawLoc?.locationPrecision
    ?? rawLoc?.location_precision
    ?? null;
  const normalizedPrecision = normalizeEnumToken(rawPrecision ?? '', 'location_precision_');
  const locationPrecision = normalizedPrecision === 'unspecified'
    ? 'unknown'
    : PRODUCTION_LOCATION_PRECISION_VALUES.has(normalizedPrecision)
      ? normalizedPrecision
      : (normalizedPrecision || 'unknown');

  const latitude = rawLoc?.latitude ?? rawLoc?.lat ?? record.latitude ?? record.lat;
  const longitude = rawLoc?.longitude ?? rawLoc?.lon ?? rawLoc?.lng ?? record.longitude ?? record.lon ?? record.lng;
  const parsedLocation = typeof latitude === 'number' && typeof longitude === 'number'
    ? { latitude, longitude }
    : null;
  const hasCoordsFlag = record.hasCoordinates ?? record.has_coordinates ?? rawLoc?.hasCoordinates ?? rawLoc?.has_coordinates;
  const suppressPin = Boolean(
    record.suppressPin
    ?? record.suppress_pin
    ?? rawLoc?.suppressPin
    ?? rawLoc?.suppress_pin
    ?? false,
  );
  const coordsUsable = hasCoordsFlag !== false && hasUsableCoordinates(parsedLocation);
  const location = coordsUsable ? parsedLocation : null;
  const stage = coordsUsable && !suppressPin ? 'mapped' : 'served';

  const localityName = record.localityName
    ?? record.locality_name
    ?? rawLoc?.localityName
    ?? rawLoc?.locality_name
    ?? rawLoc?.locality
    ?? rawLoc?.name
    ?? (typeof record.locality === 'string' ? record.locality : record.locality?.name)
    ?? null;

  const rawConfidence = record.confidence ?? record.incidentConfidence ?? record.incident_confidence ?? null;
  const normalizedConfidence = normalizeEnumToken(rawConfidence ?? '', 'incident_confidence_');
  let confidence = 'CONFIDENCE_LEVEL_UNSPECIFIED';
  let unverified = true;
  if (normalizedConfidence in PRODUCTION_CONFIDENCE_MAP) {
    ({ confidence, unverified } = PRODUCTION_CONFIDENCE_MAP[normalizedConfidence]);
  } else if (typeof rawConfidence === 'string' && rawConfidence.startsWith('CONFIDENCE_LEVEL_')) {
    confidence = rawConfidence;
    unverified = rawConfidence === 'CONFIDENCE_LEVEL_LOW' || rawConfidence === 'CONFIDENCE_LEVEL_UNSPECIFIED';
  }

  const occurredAt = normalizeIsoTimestamp(record.occurredAt ?? record.occurred_at);
  const publishedAt = normalizeIsoTimestamp(
    record.publishedAt ?? record.published_at ?? record.firstSeenAt ?? record.first_seen_at,
  );
  const servedAt = normalizeIsoTimestamp(
    record.servedAt ?? record.served_at ?? record.updatedAt ?? record.updated_at,
  );

  const adapted = {
    id: record.id ?? record.incidentId ?? record.incident_id ?? null,
    incidentId: record.incidentId ?? record.incident_id ?? record.id ?? null,
    country,
    localityName,
    location,
    locationPrecision,
    category,
    language: record.language ?? record.primaryLanguage ?? record.primary_language ?? null,
    occurredAt,
    publishedAt,
    servedAt,
    stage,
    confidence,
    unverified,
  };

  const adjudicatedRefId = record.adjudicatedRefId ?? record.adjudicated_ref_id;
  if (adjudicatedRefId) {
    adapted.adjudicatedRefId = adjudicatedRefId;
  }
  const mergedRefIds = record.mergedRefIds ?? record.merged_ref_ids;
  if (Array.isArray(mergedRefIds)) {
    adapted.mergedRefIds = [...mergedRefIds];
  }

  return adapted;
}

function makeRatio(numerator, denominator) {
  return {
    numerator,
    denominator,
    rate: denominator > 0 ? Number((numerator / denominator).toFixed(4)) : null,
  };
}

function roundDelta(candidateRate, baselineRate) {
  if (candidateRate === null || baselineRate === null) return null;
  return Number((candidateRate - baselineRate).toFixed(4));
}

function deltaMs(candidateMs, baselineMs) {
  if (candidateMs === null || baselineMs === null) return null;
  return candidateMs - baselineMs;
}

export function validateHoldoutSeparation(devReferenceSet, holdoutReferenceSet) {
  const errors = [];
  if (devReferenceSet?.split !== 'dev') {
    errors.push(`devReferenceSet.split must be "dev" (got ${String(devReferenceSet?.split)})`);
  }
  if (holdoutReferenceSet?.split !== 'holdout') {
    errors.push(`holdoutReferenceSet.split must be "holdout" (got ${String(holdoutReferenceSet?.split)})`);
  }

  const devEvents = devReferenceSet?.events ?? [];
  const holdoutEvents = holdoutReferenceSet?.events ?? [];
  const devPublications = new Set(devEvents.map(publicationIdentity).filter(Boolean));
  const devIdentities = new Set(devEvents.map(referenceIdentity));
  const devIds = new Set(devEvents.map((e) => e.id));
  const devMatchIds = new Set(devEvents.flatMap((e) => e.adjudicatedMatchIds ?? []));

  const overlappingEventIds = [];
  const overlappingMatchIds = [];

  for (const event of holdoutEvents) {
    if (devIds.has(event.id) || devPublications.has(publicationIdentity(event)) || devIdentities.has(referenceIdentity(event))) {
      overlappingEventIds.push(event.id);
    }
    for (const matchId of event.adjudicatedMatchIds ?? []) {
      if (devMatchIds.has(matchId)) {
        overlappingMatchIds.push(matchId);
      }
    }
  }

  if (overlappingEventIds.length > 0) {
    errors.push(`overlapping dev/holdout events: ${overlappingEventIds.join(', ')}`);
  }
  if (overlappingMatchIds.length > 0) {
    errors.push(`overlapping dev/holdout adjudicatedMatchIds: ${overlappingMatchIds.join(', ')}`);
  }

  return {
    clean: errors.length === 0,
    overlappingEventIds,
    overlappingMatchIds,
    errors,
  };
}

export function scanForDisallowedEvidence(payload, path = '$') {
  const violations = [];

  function walk(node, currentPath) {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      for (const pattern of DISALLOWED_VALUE_PATTERNS) {
        if (pattern.test(node)) {
          violations.push({ path: currentPath, reason: 'disallowed_secret_or_pii_pattern' });
          break;
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], `${currentPath}[${i}]`);
      }
      return;
    }
    if (typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (DISALLOWED_VALUE_PATTERNS.some((pattern) => pattern.test(key))) {
          violations.push({ path: currentPath, reason: 'disallowed_member_name' });
          continue;
        }
        const nextPath = `${currentPath}.${key}`;
        const keyDisallowed = DISALLOWED_KEY_PATTERNS.some((pattern) => pattern.test(key));
        if (keyDisallowed && value !== null && value !== undefined && value !== '') {
          violations.push({ path: nextPath, reason: `disallowed_key:${key}` });
        }
        walk(value, nextPath);
      }
    }
  }

  walk(payload, path);
  return {
    sanitized: violations.length === 0,
    violations,
  };
}

export function analyzeCountryDiagnostics({ spec, referenceSet, candidates, country }) {
  const includedSet = new Set(spec.publicImpactRubric.includedCategories);
  const windowStartMs = parseTimestampMs(spec.window.startUtc);
  const windowEndMs = parseTimestampMs(spec.window.endUtc);
  const rules = spec.matchingRules;
  const localityMaxKm = rules.localityAccuracyMaxKm ?? 25;

  const isInWindow = (ms) => ms !== null && ms >= windowStartMs && ms < windowEndMs;
  const refTimestampMs = (ref) => parseTimestampMs(ref.occurredAt) ?? parseTimestampMs(ref.publishedAt);
  const candTimestampMs = (cand) =>
    parseTimestampMs(cand.occurredAt) ?? parseTimestampMs(cand.publishedAt) ?? parseTimestampMs(cand.servedAt);

  const allCountryRefs = (referenceSet?.events ?? []).filter((e) => e.country === country);
  const inWindowRefs = [];
  const outOfWindowReferenceIds = [];
  for (const ref of allCountryRefs) {
    if (isInWindow(refTimestampMs(ref))) {
      inWindowRefs.push(ref);
    } else {
      outOfWindowReferenceIds.push(ref.id);
    }
  }

  const eligibleRefs = [];
  const negativeReferenceIds = [];
  const nonEligibleCategoryIds = [];
  for (const ref of inWindowRefs) {
    if (!ref.eligible) {
      negativeReferenceIds.push(ref.id);
    } else if (!includedSet.has(ref.category)) {
      nonEligibleCategoryIds.push(ref.id);
    } else {
      eligibleRefs.push(ref);
    }
  }

  const allCountryCandidates = (candidates ?? []).filter((c) => c.country === country);
  const inWindowCandidates = [];
  const outOfWindowCandidateIds = [];
  for (const cand of allCountryCandidates) {
    const servedMs = parseTimestampMs(cand.servedAt);
    const servedOut = servedMs !== null && !isInWindow(servedMs);
    if (!servedOut && isInWindow(candTimestampMs(cand))) {
      inWindowCandidates.push(cand);
    } else {
      outOfWindowCandidateIds.push(cand.id);
    }
  }

  const servedCandidates = inWindowCandidates.filter((c) => c.stage === 'served' || c.stage === 'mapped');

  const matchedExamples = [];
  const falsePositives = [];
  const missingLocationRecords = [];
  const wrongLocationRecords = [];
  const falsePrecisePins = [];
  const matchedRefIds = new Set();
  const refsByIncidentKey = new Map();

  for (const cand of servedCandidates) {
    const matchedRef = matchCandidateToReference(cand, eligibleRefs, rules);
    if (!matchedRef) {
      falsePositives.push({
        candidateId: cand.id,
        category: cand.category,
        localityName: cand.localityName ?? null,
        stage: cand.stage,
        confidence: cand.confidence ?? null,
      });
      continue;
    }

    matchedRefIds.add(matchedRef.id);

    const incidentKey = cand.incidentId ?? cand.id;
    const mergedRefs = refsByIncidentKey.get(incidentKey) ?? new Set();
    mergedRefs.add(matchedRef.id);
    for (const extraRefId of cand.mergedRefIds ?? []) {
      mergedRefs.add(extraRefId);
    }
    refsByIncidentKey.set(incidentKey, mergedRefs);

    let distanceKm = null;
    if (hasUsableCoordinates(cand.location) && hasUsableCoordinates(matchedRef.locality)) {
      distanceKm = haversineKm(cand.location, matchedRef.locality);
    }

    const refPubMs = parseTimestampMs(matchedRef.publishedAt);
    const candServedMs = parseTimestampMs(cand.servedAt);
    const delayMs =
      refPubMs !== null && candServedMs !== null && candServedMs >= refPubMs
        ? candServedMs - refPubMs
        : null;

    const locationPrecision = cand.locationPrecision ?? (cand.stage === 'mapped' ? 'city' : 'none');

    matchedExamples.push({
      candidateId: cand.id,
      incidentId: incidentKey,
      refId: matchedRef.id,
      category: matchedRef.category,
      localityName: matchedRef.locality?.name ?? null,
      distanceKm: distanceKm === null ? null : Number(distanceKm.toFixed(2)),
      delayMs,
      locationPrecision,
    });

    if (!hasUsableCoordinates(cand.location)) {
      missingLocationRecords.push({
        candidateId: cand.id,
        refId: matchedRef.id,
        expectedLocality: matchedRef.locality?.name ?? null,
      });
    } else if (distanceKm !== null && distanceKm > localityMaxKm) {
      const wrongEntry = {
        candidateId: cand.id,
        refId: matchedRef.id,
        claimedLocality: cand.localityName ?? null,
        expectedLocality: matchedRef.locality?.name ?? null,
        distanceKm: distanceKm === null ? null : Number(distanceKm.toFixed(2)),
        locationPrecision,
      };
      wrongLocationRecords.push(wrongEntry);
      if (cand.stage === 'mapped' && PRECISE_PIN_LEVELS.has(locationPrecision)) {
        falsePrecisePins.push(wrongEntry);
      }
    }
  }

  const falseMerges = [];
  for (const [incidentKey, refSet] of refsByIncidentKey.entries()) {
    if (refSet.size > 1) {
      falseMerges.push({
        incidentId: incidentKey,
        mergedRefIds: [...refSet].sort(),
      });
    }
  }

  const missedHighImpactEvents = eligibleRefs
    .filter((ref) => !matchedRefIds.has(ref.id))
    .map((ref) => ({
      refId: ref.id,
      category: ref.category,
      localityName: ref.locality?.name ?? null,
      impact: ref.impact ?? null,
      corroboration: ref.corroboration ?? null,
      occurredAt: ref.occurredAt ?? null,
    }));

  return {
    country,
    split: referenceSet?.split ?? 'unknown',
    matchedExamples,
    exclusions: {
      negativeReferenceIds,
      nonEligibleCategoryIds,
      outOfWindowReferenceIds,
      outOfWindowCandidateIds,
    },
    falsePositives,
    missedHighImpactEvents,
    missingLocationRecords,
    wrongLocationRecords,
    falsePrecisePins,
    falseMerges,
    falseMergeRate: makeRatio(falseMerges.length, refsByIncidentKey.size),
  };
}

export function verifyRecoveryScenarios(scenarios = []) {
  const results = [];
  const failedTypes = [];

  for (const scenario of scenarios) {
    const errors = [];
    function incidentIds(ids, field) {
      if (Array.isArray(ids) && ids.length && ids.every((id) => typeof id === 'string' && id.trim())) return ids;
      errors.push(`${field} must contain non-empty incident IDs`);
      return [];
    }
    if (scenario.type === 'provider_outage') {
      const during = scenario.duringOutage ?? {};
      const after = scenario.afterRecovery ?? {};
      if (during.readStatus !== 'failed_or_unavailable' && during.readStatus !== 'stale') {
        errors.push(`outage readStatus must be failed_or_unavailable or stale (got ${String(during.readStatus)})`);
      }
      if (during.distinguishedFromEmpty !== true) {
        errors.push('outage response was not distinguished from valid_empty');
      }
      if (after.readStatus !== 'ok') {
        errors.push(`post-recovery readStatus must be ok (got ${String(after.readStatus)})`);
      }
      const servedSet = new Set(incidentIds(after.servedIncidentIds, 'servedIncidentIds'));
      const missingRecovered = incidentIds(scenario.expectedRecoveredIncidentIds, 'expectedRecoveredIncidentIds').filter((id) => !servedSet.has(id));
      if (missingRecovered.length > 0) {
        errors.push(`missing recovered incidents after outage: ${missingRecovered.join(', ')}`);
      }
    } else if (scenario.type === 'client_disconnect') {
      if (typeof scenario.syncCursorUsed !== 'string' || !scenario.syncCursorUsed.trim()) {
        errors.push('client disconnect recovery must use a non-empty sync cursor');
      }
      const replayed = incidentIds(scenario.replayedIncidentIds, 'replayedIncidentIds');
      const uniqueReplayed = new Set(replayed);
      if (uniqueReplayed.size !== replayed.length) {
        errors.push(`client disconnect replay emitted ${replayed.length - uniqueReplayed.size} duplicate incident(s)`);
      }
      const missed = incidentIds(scenario.publishedDuringDisconnectIds, 'publishedDuringDisconnectIds').filter((id) => !uniqueReplayed.has(id));
      if (missed.length > 0) {
        errors.push(`client disconnect replay dropped incidents: ${missed.join(', ')}`);
      }
    } else {
      errors.push(`unsupported recovery scenario type: ${String(scenario.type)}`);
    }

    const passed = errors.length === 0;
    if (!passed) {
      failedTypes.push(scenario.type ?? 'unknown');
    }
    results.push({
      id: scenario.id ?? scenario.type,
      type: scenario.type,
      passed,
      errors,
    });
  }

  const seenTypes = new Set(scenarios.map((s) => s.type));
  const missingRequiredTypes = ['provider_outage', 'client_disconnect'].filter((t) => !seenTypes.has(t));
  for (const missingType of missingRequiredTypes) {
    failedTypes.push(missingType);
  }

  return {
    passed: failedTypes.length === 0 && missingRequiredTypes.length === 0,
    missingRequiredTypes,
    failedTypes: [...new Set(failedTypes)],
    scenarios: results,
  };
}

export function parseDeploymentUtc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null;
  const ms = parseTimestampMs(value);
  // Date.parse normalizes some impossible dates into the next month.
  return ms !== null && new Date(ms).toISOString().startsWith(value.slice(0, 19)) ? ms : null;
}

function validateVerifiedEvidenceSlot(key, raw, deploymentMs, scoredWindow, fullyObserved) {
  const errors = [];
  if (key === 'deploymentVersion') {
    if (typeof raw.releaseSha !== 'string' || raw.releaseSha.trim().length === 0) {
      errors.push('missing_release_sha');
    }
    if (deploymentMs === null) errors.push('invalid_deployed_at_utc');
  } else if (key === 'scheduledRuns') {
    if (!Number.isSafeInteger(raw.completedRuns) || raw.completedRuns < 7) errors.push('insufficient_completed_runs');
    const start = parseTimestampMs(scoredWindow?.startUtc);
    const end = parseTimestampMs(scoredWindow?.endUtc);
    const dayMs = 86_400_000;
    if (start === null || end === null || start % dayMs !== 0 || end - start !== 7 * dayMs
      || end > Date.now() || deploymentMs === null || start < deploymentMs || !fullyObserved) {
      errors.push('incomplete_post_deployment_week');
    } else {
      const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
      if (raw.windowUtc !== `${utcDay(start)}/${utcDay(end)}`) errors.push('scheduled_window_mismatch');
    }
  } else if (key === 'consumerOutput') {
    if (raw.apiVerified !== true) errors.push('api_not_verified');
    if (raw.webhookVerified !== true) errors.push('webhook_not_verified');
    if (raw.mapRenderVerified !== true) errors.push('map_render_not_verified');
  }
  return errors;
}

export function evaluateEvidenceSlots(evidenceSlots = {}, scoredWindow, fullyObserved = false) {
  const deploymentMs = parseDeploymentUtc(evidenceSlots.deploymentVersion?.deployedAtUtc);
  const required = ['deploymentVersion', 'scheduledRuns', 'consumerOutput'];
  const slots = {};
  const pendingSlots = [];
  const failedSlots = [];

  for (const key of required) {
    const raw = evidenceSlots[key] ?? { status: 'pending_post_deploy' };
    const status = raw.status ?? 'pending_post_deploy';
    const validationErrors = status === 'verified' ? validateVerifiedEvidenceSlot(key, raw, deploymentMs, scoredWindow, fullyObserved) : [];
    const effectiveStatus = validationErrors.length > 0 ? 'failed' : status;
    slots[key] = { ...raw, status: effectiveStatus, validationErrors };
    if (effectiveStatus === 'failed') {
      failedSlots.push(key);
    } else if (effectiveStatus !== 'verified') {
      pendingSlots.push(key);
    }
  }

  return {
    allVerified: pendingSlots.length === 0 && failedSlots.length === 0,
    hasFailure: failedSlots.length > 0,
    pendingSlots,
    failedSlots,
    slots,
  };
}

export function evaluatePilotDecision({
  spec,
  country = 'FR',
  devReferenceSet,
  holdoutReferenceSet,
  baselineCandidates,
  candidateCandidates,
  baselineHoldoutCandidates,
  candidateHoldoutCandidates,
  observationWindows = {},
  holdoutObservationWindows,
  evidenceMode = 'synthetic_fixture',
  evidenceSlots = {},
  recoveryScenarios = [],
  sourceHealth = null,
  costMetrics = null,
  complianceFlags = {},
  activeDeployment = false,
  regressionTolerance = 0.05,
}) {
  const holdoutSeparation = validateHoldoutSeparation(devReferenceSet, holdoutReferenceSet);
  const holdoutWindows = holdoutObservationWindows ?? observationWindows;
  const resolvedBaselineHoldout = baselineHoldoutCandidates ?? baselineCandidates;
  const resolvedCandidateHoldout = candidateHoldoutCandidates ?? candidateCandidates;
  const effectiveCompliance = {
    ...complianceFlags,
    holdoutContaminated: Boolean(complianceFlags.holdoutContaminated || !holdoutSeparation.clean),
    holdoutEvaluated: complianceFlags.holdoutEvaluated !== false && holdoutSeparation.clean && (holdoutReferenceSet?.events ?? []).some((e) => e.country === country && e.eligible),
  };

  const baselineDevEval = evaluateBenchmark({
    spec,
    referenceSet: devReferenceSet,
    candidates: baselineCandidates,
    observationWindows,
    complianceFlags: effectiveCompliance,
  });
  const candidateDevEval = evaluateBenchmark({
    spec,
    referenceSet: devReferenceSet,
    candidates: candidateCandidates,
    observationWindows,
    complianceFlags: effectiveCompliance,
  });
  const baselineHoldoutEval = evaluateBenchmark({
    spec,
    referenceSet: holdoutReferenceSet,
    candidates: resolvedBaselineHoldout,
    observationWindows: holdoutWindows,
    complianceFlags: effectiveCompliance,
  });
  const candidateHoldoutEval = evaluateBenchmark({
    spec,
    referenceSet: holdoutReferenceSet,
    candidates: resolvedCandidateHoldout,
    observationWindows: holdoutWindows,
    complianceFlags: effectiveCompliance,
  });

  const baselineDev = baselineDevEval.perCountry[country];
  const candidateDev = candidateDevEval.perCountry[country];
  const baselineHoldout = baselineHoldoutEval.perCountry[country];
  const candidateHoldout = candidateHoldoutEval.perCountry[country];
  baselineDev.gate = evaluateCountryGate({
    countryReport: baselineDev, spec, holdoutReport: baselineHoldout, complianceFlags: effectiveCompliance,
  });
  candidateDev.gate = evaluateCountryGate({
    countryReport: candidateDev, spec, holdoutReport: candidateHoldout, complianceFlags: effectiveCompliance,
  });

  const devDiagnostics = analyzeCountryDiagnostics({
    spec,
    referenceSet: devReferenceSet,
    candidates: candidateCandidates,
    country,
  });
  const holdoutDiagnostics = analyzeCountryDiagnostics({
    spec,
    referenceSet: holdoutReferenceSet,
    candidates: resolvedCandidateHoldout,
    country,
  });

  const recovery = verifyRecoveryScenarios(recoveryScenarios);
  const evidence = evaluateEvidenceSlots(evidenceSlots, spec.window,
    candidateDev.observationStatus === 'observed' && candidateHoldout.observationStatus === 'observed');

  const matchedInputDelta = {
    dev: {
      recall: roundDelta(candidateDev.recall.rate, baselineDev.recall.rate),
      precision: roundDelta(candidateDev.precision.rate, baselineDev.precision.rate),
      duplicateRate: roundDelta(candidateDev.duplicateRate.rate, baselineDev.duplicateRate.rate),
      localityAccuracy: roundDelta(candidateDev.localityAccuracy.rate, baselineDev.localityAccuracy.rate),
      medianDelayMs: deltaMs(candidateDev.publicationToApiDelayMs.median, baselineDev.publicationToApiDelayMs.median),
      p95DelayMs: deltaMs(candidateDev.publicationToApiDelayMs.p95, baselineDev.publicationToApiDelayMs.p95),
    },
    holdout: {
      recall: roundDelta(candidateHoldout.recall.rate, baselineHoldout.recall.rate),
      precision: roundDelta(candidateHoldout.precision.rate, baselineHoldout.precision.rate),
      duplicateRate: roundDelta(candidateHoldout.duplicateRate.rate, baselineHoldout.duplicateRate.rate),
      localityAccuracy: roundDelta(candidateHoldout.localityAccuracy.rate, baselineHoldout.localityAccuracy.rate),
      medianDelayMs: deltaMs(
        candidateHoldout.publicationToApiDelayMs.median,
        baselineHoldout.publicationToApiDelayMs.median,
      ),
      p95DelayMs: deltaMs(candidateHoldout.publicationToApiDelayMs.p95, baselineHoldout.publicationToApiDelayMs.p95),
    },
  };

  const hardFailureReasons = [];
  const HARD_FAILURE_CODES = new Set([
    'unverified_promoted_as_confirmed',
    'stale_or_failed_not_distinguished_from_empty',
    'holdout_set_contaminated',
    'missing_timestamp_share_exceeds_limit',
    'invalid_timestamp_share_exceeds_limit',
  ]);
  for (const reason of [...candidateDev.gate.reasons, ...candidateHoldout.gate.reasons]) {
    if (HARD_FAILURE_CODES.has(reason) && !hardFailureReasons.includes(reason)) {
      hardFailureReasons.push(reason);
    }
  }

  const regressionReasons = [];
  for (const [splitName, delta, splitGateVerdict] of [
    ['dev', matchedInputDelta.dev, candidateDev.gate.verdict],
    ['holdout', matchedInputDelta.holdout, candidateHoldout.gate.verdict],
  ]) {
    if (splitGateVerdict === 'thin_sample' || splitGateVerdict === 'inconclusive_unobserved') {
      continue;
    }
    if (delta.recall !== null && delta.recall < -regressionTolerance) {
      regressionReasons.push(`${splitName}_recall_regressed_vs_baseline`);
    }
    if (delta.precision !== null && delta.precision < -regressionTolerance) {
      regressionReasons.push(`${splitName}_precision_regressed_vs_baseline`);
    }
    if (delta.localityAccuracy !== null && delta.localityAccuracy < -regressionTolerance) {
      regressionReasons.push(`${splitName}_locality_regressed_vs_baseline`);
    }
    if (delta.duplicateRate !== null && delta.duplicateRate > regressionTolerance) {
      regressionReasons.push(`${splitName}_duplicate_rate_regressed_vs_baseline`);
    }
  }

  const pipelineReasons = [];
  let pipelineDecision = 'go';

  if (hardFailureReasons.length > 0 || regressionReasons.length > 0) {
    pipelineDecision = 'rollback';
    pipelineReasons.push(...hardFailureReasons, ...regressionReasons);
  } else if (activeDeployment && (!recovery.passed || evidence.hasFailure)) {
    pipelineDecision = 'rollback';
    if (!recovery.passed) pipelineReasons.push('recovery_check_failed_on_active_deployment');
    if (evidence.hasFailure) pipelineReasons.push(...evidence.failedSlots.map((s) => `failed_evidence:${s}`));
  } else if (
    candidateDev.gate.verdict === 'inconclusive_unobserved'
    || candidateDev.gate.verdict === 'thin_sample'
    || candidateHoldout.gate.verdict === 'inconclusive_unobserved'
    || candidateHoldout.gate.verdict === 'thin_sample'
  ) {
    pipelineDecision = 'inconclusive';
    if (candidateDev.gate.verdict === 'inconclusive_unobserved' || candidateDev.gate.verdict === 'thin_sample') {
      pipelineReasons.push(`dev_${candidateDev.gate.verdict}`);
    }
    if (
      candidateHoldout.gate.verdict === 'inconclusive_unobserved'
      || candidateHoldout.gate.verdict === 'thin_sample'
    ) {
      pipelineReasons.push(`holdout_${candidateHoldout.gate.verdict}`);
    }
  } else if (
    candidateDev.gate.verdict !== 'pass'
    || candidateHoldout.gate.verdict !== 'pass'
    || !recovery.passed
    || devDiagnostics.falseMerges.length > 0
    || holdoutDiagnostics.falseMerges.length > 0
    || devDiagnostics.falsePrecisePins.length > 0
    || holdoutDiagnostics.falsePrecisePins.length > 0
    || evidence.hasFailure
  ) {
    pipelineDecision = 'hold';
    if (candidateDev.gate.verdict !== 'pass') {
      pipelineReasons.push(...candidateDev.gate.reasons.map((r) => `dev:${r}`));
    }
    if (candidateHoldout.gate.verdict !== 'pass') {
      pipelineReasons.push(...candidateHoldout.gate.reasons.map((r) => `holdout:${r}`));
    }
    if (!recovery.passed) {
      pipelineReasons.push(...recovery.failedTypes.map((t) => `recovery_failed:${t}`));
    }
    if (devDiagnostics.falseMerges.length > 0) {
      pipelineReasons.push('dev_false_merges_detected');
    }
    if (holdoutDiagnostics.falseMerges.length > 0) {
      pipelineReasons.push('holdout_false_merges_detected');
    }
    if (devDiagnostics.falsePrecisePins.length > 0 || holdoutDiagnostics.falsePrecisePins.length > 0) {
      pipelineReasons.push('false_precise_pins_detected');
      if (devDiagnostics.falsePrecisePins.length > 0) {
        pipelineReasons.push('dev_false_precise_pins_detected');
      }
      if (holdoutDiagnostics.falsePrecisePins.length > 0) {
        pipelineReasons.push('holdout_false_precise_pins_detected');
      }
    }
    if (evidence.hasFailure) {
      pipelineReasons.push(...evidence.failedSlots.map((s) => `failed_evidence:${s}`));
    }
  }

  let productionRolloutDecision = pipelineDecision;
  const productionReasons = [...pipelineReasons];

  if (pipelineDecision !== 'rollback') {
    if (evidenceMode !== 'live_production') {
      if (productionRolloutDecision === 'go') {
        productionRolloutDecision = 'inconclusive';
      }
      productionReasons.push('pre_deploy_synthetic_evidence_only');
    }
    if (!evidence.allVerified) {
      if (evidence.hasFailure) {
        productionRolloutDecision = activeDeployment ? 'rollback' : 'hold';
        productionReasons.push(...evidence.failedSlots.map((s) => `failed_evidence:${s}`));
      } else if (productionRolloutDecision === 'go') {
        productionRolloutDecision = 'inconclusive';
      }
      productionReasons.push(...evidence.pendingSlots.map((s) => `pending_live_evidence:${s}`));
    }
  }

  const report = {
    schemaVersion: spec.schemaVersion,
    country,
    evidenceMode,
    holdoutSeparation,
    baseline: {
      dev: baselineDev,
      holdout: baselineHoldout,
    },
    candidate: {
      dev: candidateDev,
      holdout: candidateHoldout,
    },
    matchedInputDelta,
    diagnostics: {
      dev: devDiagnostics,
      holdout: holdoutDiagnostics,
    },
    recovery,
    sourceHealth,
    costMetrics,
    evidenceSlots: evidence,
    pipelineDecision: {
      decision: pipelineDecision,
      reasons: [...new Set(pipelineReasons)],
    },
    productionRolloutDecision: {
      decision: productionRolloutDecision,
      widerRolloutAllowed: productionRolloutDecision === 'go',
      verifiedReleaseSha: productionRolloutDecision === 'go' ? evidence.slots.deploymentVersion.releaseSha : null,
      verifiedWindowUtc: productionRolloutDecision === 'go' ? evidence.slots.scheduledRuns.windowUtc : null,
      reasons: [...new Set(productionReasons)],
    },
  };

  report.sanitization = scanForDisallowedEvidence(report);
  if (!report.sanitization.sanitized) {
    const nextDecision =
      report.productionRolloutDecision.decision === 'rollback' ? 'rollback' : 'hold';
    // Even violation paths and scenario names can contain sensitive input.
    return {
      sanitization: { sanitized: false, violationCount: report.sanitization.violations.length },
      pipelineDecision: { decision: pipelineDecision, reasons: [...hardFailureReasons, ...regressionReasons] },
      productionRolloutDecision: {
        decision: nextDecision,
        widerRolloutAllowed: false,
        reasons: ['evidence_sanitization_failed'],
      },
    };
  }

  return report;
}
