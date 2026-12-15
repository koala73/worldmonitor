/**
 * Wave 2 (DE, IT, ES, BE, NL) and EU-27 public safety rollout registry,
 * per-country gate isolation, independent activation/rollback, cross-border
 * deduplication, and EU-wide outage-isolated query engine (#12543).
 */

import { hasUsableCoordinates } from './eu-incident-audit.mjs';
import {
  evaluateCountryGate,
  haversineKm,
  normalizeLocalityName,
  parseTimestampMs,
} from './eu-public-safety-benchmark.mjs';
import { parseDeploymentUtc, scanForDisallowedEvidence } from './eu-public-safety-pilot.mjs';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function parseCompletedSevenDayWindow(windowUtc) {
  if (typeof windowUtc !== 'string') return null;
  const match = windowUtc.match(/^(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/);
  if (!match) return null;
  const winStart = parseTimestampMs(`${match[1]}T00:00:00.000Z`);
  const winEnd = parseTimestampMs(`${match[2]}T00:00:00.000Z`);
  if (winStart === null || winEnd === null || winEnd - winStart !== 7 * DAY_MS) return null;
  return { start: winStart, end: winEnd };
}

export const EU27_CANONICAL_CODES = Object.freeze([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI',
  'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU',
  'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
]);

export const WAVE2_EXPANSION_CODES = Object.freeze(['DE', 'IT', 'ES', 'BE', 'NL']);

export const EU27_REMAINING_CODES = Object.freeze([
  'AT', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'GR', 'HU', 'IE',
  'LV', 'LT', 'LU', 'MT', 'PL', 'PT', 'RO', 'SK', 'SI', 'SE',
]);

export const ACTIVATION_STATES = new Set([
  'inactive',
  'shadow',
  'pilot',
  'active',
  'held',
  'rolled_back',
]);

const VALID_ROLLOUT_GROUPS = new Set(['pilot_fr', 'wave2_expansion', 'eu27_remaining']);
const VALID_LICENSING_STATUSES = new Set([
  'open_public_sector',
  'cc_by',
  'open_government_license',
  'public_rss_metadata',
  'syndication_review_required',
  'pending_verification',
]);

export function validateEu27Registry(registry, spec) {
  const errors = [];
  const countries = Array.isArray(registry?.countries) ? registry.countries : [];

  const canonicalSet = new Set(EU27_CANONICAL_CODES);
  const specSet = new Set((spec?.eu27 ?? []).map((m) => m.code));
  const seenCodes = new Set();
  const groupCounts = { pilot_fr: [], wave2_expansion: [], eu27_remaining: [] };

  for (const record of countries) {
    const code = record?.country;
    if (!code || typeof code !== 'string') {
      errors.push('country record missing ISO2 country code');
      continue;
    }
    if (seenCodes.has(code)) {
      errors.push(`duplicate country record for ${code}`);
      continue;
    }
    seenCodes.add(code);

    if (!canonicalSet.has(code)) {
      errors.push(`non-EU-27 member ${code} must not appear in EU-27 rollout registry`);
      continue;
    }

    if (!VALID_ROLLOUT_GROUPS.has(record.rolloutGroup)) {
      errors.push(`${code}: invalid rolloutGroup ${String(record.rolloutGroup)}`);
    } else {
      groupCounts[record.rolloutGroup].push(code);
    }

    if (!Array.isArray(record.sources) || record.sources.length === 0) {
      errors.push(`${code}: must list at least one official or regional source`);
    } else {
      for (const src of record.sources) {
        if (!src || typeof src !== 'object' || Array.isArray(src)) {
          errors.push(`${code}: invalid source row`);
          continue;
        }
        if (!src.id || !src.name) {
          errors.push(`${code}: source missing id or name`);
        }
        if (!VALID_LICENSING_STATUSES.has(src.licensingStatus)) {
          errors.push(`${code}/${src.id}: invalid licensingStatus ${String(src.licensingStatus)}`);
        }
        if (typeof src.redistributionAllowed !== 'boolean' && src.redistributionAllowed !== 'pending_review') {
          errors.push(`${code}/${src.id}: redistributionAllowed must be boolean or "pending_review"`);
        }
        if (!Number.isFinite(src.publishingCadenceMinutes) || src.publishingCadenceMinutes <= 0) {
          errors.push(`${code}/${src.id}: publishingCadenceMinutes must be positive`);
        }
      }
    }

    if (!Number.isFinite(record.pollingIntervalMinutes) || record.pollingIntervalMinutes <= 0) {
      errors.push(`${code}: pollingIntervalMinutes must be positive`);
    }
    if (!Array.isArray(record.knownGaps)) {
      errors.push(`${code}: knownGaps must be an array`);
    }
    if (!record.activation || !ACTIVATION_STATES.has(record.activation.state)) {
      errors.push(`${code}: invalid activation state ${String(record.activation?.state)}`);
    }
    if (record.activation?.independentRollbackSupported !== true) {
      errors.push(`${code}: independentRollbackSupported must be true`);
    }
    if (!record.activation?.featureFlag || !record.activation?.rollbackProcedure) {
      errors.push(`${code}: activation must specify featureFlag and rollbackProcedure`);
    }
    if (!record.monitoring?.owner || !Number.isFinite(record.monitoring?.recurringBenchmarkCadenceDays)) {
      errors.push(`${code}: monitoring must specify owner and recurringBenchmarkCadenceDays`);
    }

    const live = record.verification?.liveEvidence;
    if (!live) {
      errors.push(`${code}: missing verification.liveEvidence`);
    } else {
      for (const slot of ['scheduledIngestion', 'apiDelivery', 'webhookDelivery']) {
        if (!live[slot]) {
          errors.push(`${code}: missing liveEvidence.${slot}`);
        }
      }
      if (live.liveGateVerdict !== 'pass' && (!record.followUp?.owner || !record.followUp?.issueRef)) {
        errors.push(`${code}: non-passing or pending country must record followUp owner and issueRef`);
      }
    }

    if (record.rolloutGroup === 'eu27_remaining') {
      if (!record.sourceReadinessTier || !record.languageSupportTier) {
        errors.push(`${code}: remaining EU-27 member must declare sourceReadinessTier and languageSupportTier`);
      }
    }
  }

  for (const code of EU27_CANONICAL_CODES) {
    if (!seenCodes.has(code)) {
      errors.push(`missing EU-27 member ${code}`);
    }
  }
  if (specSet.size === 27) {
    for (const code of specSet) {
      if (!seenCodes.has(code)) {
        errors.push(`benchmark spec EU-27 member ${code} missing from rollout registry`);
      }
    }
  }

  if (groupCounts.pilot_fr.length !== 1 || groupCounts.pilot_fr[0] !== 'FR') {
    errors.push(`pilot_fr group must contain only FR (got ${groupCounts.pilot_fr.join(', ')})`);
  }
  const wave2Expected = new Set(WAVE2_EXPANSION_CODES);
  if (
    groupCounts.wave2_expansion.length !== 5
    || groupCounts.wave2_expansion.some((c) => !wave2Expected.has(c))
  ) {
    errors.push(`wave2_expansion group must be exactly DE, IT, ES, BE, NL`);
  }
  if (groupCounts.eu27_remaining.length !== 21) {
    errors.push(`eu27_remaining group must contain 21 countries (got ${groupCounts.eu27_remaining.length})`);
  }

  const sanitization = scanForDisallowedEvidence(registry);
  if (!sanitization.sanitized) {
    errors.length = 0;
    errors.push(`registry contains disallowed secret or PII pattern (${sanitization.violations.length} violation(s))`);
  }

  return {
    valid: errors.length === 0,
    countryCount: seenCodes.size,
    unionMatchesEu27: seenCodes.size === 27 && EU27_CANONICAL_CODES.every((c) => seenCodes.has(c)),
    groupCounts: {
      pilot_fr: groupCounts.pilot_fr.length,
      wave2_expansion: groupCounts.wave2_expansion.length,
      eu27_remaining: groupCounts.eu27_remaining.length,
    },
    sanitized: sanitization.sanitized,
    errors,
  };
}

export function resolveLocalPlaceAlias(name, countryCode, registry) {
  if (!name || typeof name !== 'string') return '';
  const targetNorm = normalizeLocalityName(name);
  const record = (registry?.countries ?? []).find((c) => c.country === countryCode);
  if (!record || !Array.isArray(record.localPlaceAliases)) return name;

  for (const entry of record.localPlaceAliases) {
    if (normalizeLocalityName(entry.canonical) === targetNorm) {
      return entry.canonical;
    }
    for (const alias of entry.aliases ?? []) {
      if (normalizeLocalityName(alias) === targetNorm) {
        return entry.canonical;
      }
    }
  }
  return name;
}

export function checkFranceRegression({ baselineFrReport, currentFrReport, tolerance = 0.03 }) {
  const reasons = [];
  const deltas = {
    recall: null,
    precision: null,
    localityAccuracy: null,
    duplicateRate: null,
  };

  // An earlier pilot approval remains valid, but the regression comparison
  // must cover the same France dev sample in the current scoring week.
  const sample = report => JSON.stringify(report.referenceIds.map((id, i) =>
    [id, report.referenceIdentities[i], report.scoringIdentities[i]]).sort(([a], [b]) => a.localeCompare(b)));
  const comparable = [baselineFrReport, currentFrReport].every(report =>
    report?.country === 'FR' && report.split === 'dev' && report.observationStatus === 'observed'
    && Array.isArray(report.referenceIds) && report.referenceIds.length > 0
    && new Set(report.referenceIds).size === report.referenceIds.length
    && [report.referenceIds, report.referenceIdentities, report.scoringIdentities].every(values =>
      Array.isArray(values) && values.length === report.referenceIds.length
      && values.every(value => typeof value === 'string' && value.trim()))
    && Object.keys(deltas).every(metric => {
      const rate = report[metric]?.rate;
      return Number.isFinite(rate) && rate >= 0 && rate <= 1;
    }))
    && ['windowStartUtc', 'windowEndUtc'].every(field => {
      const start = parseTimestampMs(baselineFrReport[field]);
      return start !== null && start === parseTimestampMs(currentFrReport[field]);
    })
    && sample(baselineFrReport) === sample(currentFrReport);
  if (!comparable) {
    return { evaluated: false, regressed: false, reasons: ['france_regression_evidence_unavailable'], deltas };
  }

  const diff = (curr, base) =>
    curr !== null && base !== null ? Number((curr - base).toFixed(4)) : null;

  deltas.recall = diff(currentFrReport.recall?.rate ?? null, baselineFrReport.recall?.rate ?? null);
  deltas.precision = diff(currentFrReport.precision?.rate ?? null, baselineFrReport.precision?.rate ?? null);
  deltas.localityAccuracy = diff(
    currentFrReport.localityAccuracy?.rate ?? null,
    baselineFrReport.localityAccuracy?.rate ?? null,
  );
  deltas.duplicateRate = diff(
    currentFrReport.duplicateRate?.rate ?? null,
    baselineFrReport.duplicateRate?.rate ?? null,
  );

  if (deltas.recall !== null && deltas.recall < -tolerance) {
    reasons.push('france_recall_regressed');
  }
  if (deltas.precision !== null && deltas.precision < -tolerance) {
    reasons.push('france_precision_regressed');
  }
  if (deltas.localityAccuracy !== null && deltas.localityAccuracy < -tolerance) {
    reasons.push('france_locality_regressed');
  }
  if (deltas.duplicateRate !== null && deltas.duplicateRate > tolerance) {
    reasons.push('france_duplicate_rate_regressed');
  }
  if (baselineFrReport.gate?.verdict === 'pass' && currentFrReport.gate?.verdict !== 'pass') {
    reasons.push(`france_gate_regressed_to_${currentFrReport.gate?.verdict}`);
  }

  return {
    evaluated: true,
    regressed: reasons.length > 0,
    reasons,
    deltas,
  };
}

export function evaluatePerCountryGates({
  spec,
  registry,
  benchmarkReport,
  holdoutBenchmarkReport = null,
  complianceByCountry = {},
  franceBaselineReport = null,
  franceProductionDecision = null,
  evidenceMode = 'synthetic_fixture',
}) {
  const start = parseTimestampMs(spec.window.startUtc);
  const end = parseTimestampMs(spec.window.endUtc);
  const day = 86_400_000;
  const specWaveByCode = new Map((spec.eu27 ?? []).map((member) => [member.code, member.wave]));
  const perCountry = {};
  let totalRecallNum = 0;
  let totalRecallDen = 0;
  let totalPrecisionNum = 0;
  let totalPrecisionDen = 0;

  for (const record of registry.countries) {
    const code = record.country;
    const countryReport = benchmarkReport.perCountry[code];
    const holdoutReport = benchmarkReport.split === 'dev' && holdoutBenchmarkReport?.split === 'holdout'
      ? holdoutBenchmarkReport.perCountry?.[code] : null;

    if (countryReport.observationStatus !== 'unobserved') {
      totalRecallNum += countryReport.recall.numerator;
      totalRecallDen += countryReport.recall.denominator;
      totalPrecisionNum += countryReport.precision.numerator;
      totalPrecisionDen += countryReport.precision.denominator;
    }

    const priorReasons = new Set([
      ...(countryReport.gate?.reasons ?? []),
      ...(holdoutReport?.gate?.reasons ?? []),
    ]);
    const countryCompliance = complianceByCountry[code] ?? {};
    const complianceFlags = {
      ...countryCompliance,
      unverifiedPromotedAsConfirmed:
        priorReasons.has('unverified_promoted_as_confirmed')
        || Boolean(countryCompliance.unverifiedPromotedAsConfirmed),
      staleOrFailedNotDistinguished:
        priorReasons.has('stale_or_failed_not_distinguished_from_empty')
        || Boolean(countryCompliance.staleOrFailedNotDistinguished),
      holdoutContaminated:
        priorReasons.has('holdout_set_contaminated')
        || Boolean(countryCompliance.holdoutContaminated),
      holdoutEvaluated: holdoutReport?.stageCounts.referenceEligible > 0
        && holdoutReport !== countryReport && countryCompliance.holdoutEvaluated !== false,
    };
    const devGate = evaluateCountryGate({
      countryReport,
      spec,
      holdoutReport,
      complianceFlags,
    });
    const holdoutGate = holdoutReport
      ? evaluateCountryGate({
          countryReport: holdoutReport,
          spec,
          complianceFlags,
        })
      : null;

    const live = record.verification?.liveEvidence ?? {};
    const deployed = parseDeploymentUtc(live.deployedAtUtc);
    const specWindowValid = start !== null && end !== null && start % day === 0 && end - start === 7 * day && end <= Date.now();
    const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
    const specWindowLabel = specWindowValid ? `${utcDay(start)}/${utcDay(end)}` : null;
    const liveWindow = parseCompletedSevenDayWindow(live.sevenDayWindowUtc);
    const windowMatches = code === 'FR'
      ? liveWindow !== null && deployed !== null && deployed <= liveWindow.start && liveWindow.end <= end
      : live.sevenDayWindowUtc === specWindowLabel && deployed !== null && deployed <= start;
    const completedWeek = specWindowValid
      && windowMatches
      && countryReport.observationStatus === 'observed' && holdoutReport?.observationStatus === 'observed';
    const liveDeliveryVerified =
      live.scheduledIngestion === 'verified'
      && live.apiDelivery === 'verified'
      && live.webhookDelivery === 'verified'
      && live.liveGateVerdict === 'pass'
      && typeof live.deploymentVersion === 'string' && live.deploymentVersion.trim().length > 0
      && completedWeek;

    const expectedWave = specWaveByCode.get(code) ?? record.benchmarkWave;
    const reportMatchesSpec =
      countryReport?.country === code
      && countryReport?.wave === expectedWave
      && holdoutReport?.country === code
      && holdoutReport?.wave === expectedWave;

    let recommendedAction = 'hold';
    if (devGate.verdict === 'inconclusive_unobserved' || devGate.verdict === 'thin_sample') {
      recommendedAction = 'inconclusive';
    } else if (reportMatchesSpec && complianceFlags.holdoutEvaluated && devGate.verdict === 'pass' && holdoutGate?.verdict === 'pass') {
      recommendedAction =
        evidenceMode === 'live_production' && liveDeliveryVerified ? 'activate' : 'inconclusive';
    } else {
      recommendedAction = 'hold';
    }

    perCountry[code] = {
      country: code,
      name: record.name,
      rolloutGroup: record.rolloutGroup,
      benchmarkWave: record.benchmarkWave,
      inheritsEuAverage: false,
      devGate,
      holdoutGate,
      sampleSize: countryReport.stageCounts.referenceEligible,
      recall: countryReport.recall,
      precision: countryReport.precision,
      duplicateRate: countryReport.duplicateRate,
      localityAccuracy: countryReport.localityAccuracy,
      publicationToApiDelayMs: countryReport.publicationToApiDelayMs,
      liveDeliveryVerified,
      recommendedAction,
      publicCoverageMetadataUpdateAllowed: recommendedAction === 'activate',
      followUp: recommendedAction === 'activate' ? null : record.followUp ?? null,
    };
  }

  const franceRegression = checkFranceRegression({
    baselineFrReport: franceBaselineReport,
    currentFrReport: benchmarkReport.perCountry.FR
      ? { ...benchmarkReport.perCountry.FR, gate: perCountry.FR?.devGate ?? benchmarkReport.perCountry.FR.gate }
      : null,
  });

  const registryByCode = new Map(registry.countries.map((r) => [r.country, r]));
  const frLive = registryByCode.get('FR')?.verification?.liveEvidence;
  const frApprovalMatchesEvidence =
    typeof franceProductionDecision?.verifiedReleaseSha === 'string'
    && typeof franceProductionDecision?.verifiedWindowUtc === 'string'
    && frLive?.deploymentVersion === franceProductionDecision.verifiedReleaseSha
    && frLive?.sevenDayWindowUtc === franceProductionDecision.verifiedWindowUtc;
  const widerActivationBlocked = franceProductionDecision?.decision !== 'go'
    || franceProductionDecision.widerRolloutAllowed !== true
    || !frApprovalMatchesEvidence
    || !franceRegression.evaluated || franceRegression.regressed || perCountry.FR?.recommendedAction !== 'activate';

  if (widerActivationBlocked) {
    for (const code of Object.keys(perCountry)) {
      if (perCountry[code].recommendedAction === 'activate') {
        perCountry[code].recommendedAction = 'hold';
        perCountry[code].publicCoverageMetadataUpdateAllowed = false;
        perCountry[code].followUp = registryByCode.get(code)?.followUp ?? null;
      }
    }
  }

  return {
    evidenceMode,
    euAggregateMetricsInformationalOnly: {
      recall: {
        numerator: totalRecallNum,
        denominator: totalRecallDen,
        rate: totalRecallDen > 0 ? Number((totalRecallNum / totalRecallDen).toFixed(4)) : null,
      },
      precision: {
        numerator: totalPrecisionNum,
        denominator: totalPrecisionDen,
        rate: totalPrecisionDen > 0 ? Number((totalPrecisionNum / totalPrecisionDen).toFixed(4)) : null,
      },
      note: 'EU aggregate is informational only; no country inherits a pass from an EU average.',
    },
    franceRegression,
    widerActivationBlocked,
    perCountry,
  };
}

export function stageCountryActivation(
  registry,
  countryCode,
  targetState,
  evaluationInput = {},
) {
  if (!ACTIVATION_STATES.has(targetState)) {
    return { allowed: false, reason: `invalid_target_state:${targetState}`, updatedRegistry: registry };
  }
  const idx = (registry?.countries ?? []).findIndex((c) => c.country === countryCode);
  if (idx === -1) {
    return { allowed: false, reason: `unknown_country:${countryCode}`, updatedRegistry: registry };
  }

  if (targetState === 'active') {
    const evaluation = evaluationInput.spec && evaluationInput.benchmarkReport
      ? evaluatePerCountryGates({ ...evaluationInput, registry }) : null;
    if (evaluation?.perCountry[countryCode]?.recommendedAction !== 'activate') {
      return { allowed: false, reason: 'country_activation_prerequisites_not_met', updatedRegistry: registry };
    }
  }

  const nextCountries = registry.countries.map((record, i) =>
    i === idx
      ? {
          ...record,
          activation: {
            ...record.activation,
            state: targetState,
          },
        }
      : record,
  );

  return {
    allowed: true,
    reason: null,
    updatedRegistry: {
      ...registry,
      countries: nextCountries,
    },
  };
}

export function rollbackCountry(registry, countryCode, reason) {
  const idx = (registry?.countries ?? []).findIndex((c) => c.country === countryCode);
  if (idx === -1) {
    throw new Error(`Cannot rollback unknown country ${countryCode}`);
  }
  const nextCountries = registry.countries.map((record, i) =>
    i === idx
      ? {
          ...record,
          activation: {
            ...record.activation,
            state: 'rolled_back',
            lastRollbackReason: reason,
          },
        }
      : record,
  );
  return {
    ...registry,
    countries: nextCountries,
  };
}

export function deduplicateCrossBorderIncidents(
  incidents = [],
  { maxDistanceKm = 50, maxTimeDeltaHours = 12 } = {},
) {
  const maxTimeDeltaMs = maxTimeDeltaHours * HOUR_MS;
  const canonical = [];
  const mergedGroups = [];
  let duplicateCount = 0;

  const orderedIncidents = [...incidents].sort((a, b) => {
    const ta = parseTimestampMs(a.occurredAt) ?? parseTimestampMs(a.publishedAt) ?? 0;
    const tb = parseTimestampMs(b.occurredAt) ?? parseTimestampMs(b.publishedAt) ?? 0;
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  });

  for (const incident of orderedIncidents) {
    const incTime = parseTimestampMs(incident.occurredAt) ?? parseTimestampMs(incident.publishedAt);
    let target = incident.crossBorderKey
      ? canonical.find((existing) => existing.crossBorderKey === incident.crossBorderKey) : null;

    for (const existing of canonical) {
      if (target || incTime === null) break;
      if (incident.crossBorderKey && existing.crossBorderKey) continue;
      if (incident.category !== existing.category) continue;
      if ((existing.affectedCountries ?? [existing.country]).includes(incident.country)) continue;

      const existingTime = parseTimestampMs(existing.occurredAt) ?? parseTimestampMs(existing.publishedAt);
      if (existingTime === null || Math.abs(incTime - existingTime) > maxTimeDeltaMs) {
        continue;
      }

      if (hasUsableCoordinates(incident.location) && hasUsableCoordinates(existing.location)) {
        const dist = haversineKm(incident.location, existing.location);
        if (dist <= maxDistanceKm) {
          target = existing;
          break;
        }
      }
    }

    if (target) {
      duplicateCount++;
      if (incident.crossBorderKey) target.crossBorderKey = incident.crossBorderKey;
      const countries = new Set([...(target.affectedCountries ?? [target.country]), incident.country]);
      target.affectedCountries = [...countries].sort();
      target.mergedIncidentIds = [...new Set([...(target.mergedIncidentIds ?? [target.id]), incident.id])];
      target.sourceProvenance = [
        ...(target.sourceProvenance ?? [{ country: target.country, source: target.source ?? null }]),
        { country: incident.country, source: incident.source ?? null },
      ];
      mergedGroups.push({
        canonicalId: target.id,
        mergedId: incident.id,
        affectedCountries: target.affectedCountries,
      });
    } else {
      canonical.push({
        ...incident,
        affectedCountries: [incident.country],
        mergedIncidentIds: [incident.id],
        sourceProvenance: [{ country: incident.country, source: incident.source ?? null }],
      });
    }
  }

  return {
    incidents: canonical,
    duplicateCount,
    mergedGroups,
  };
}

export function queryEuIncidents({
  incidents = [],
  registry,
  acceptedOnly = false,
  countryHealth = {},
  limit = 50,
  cursor = null,
}) {
  const registryByCode = new Map((registry?.countries ?? []).map((c) => [c.country, c]));
  const excludedNonMemberCountries = new Set();
  let excludedNonMemberCount = 0;

  const eligibleIncidents = [];
  for (const incident of incidents) {
    const record = registryByCode.get(incident.country);
    if (!record) {
      excludedNonMemberCount++;
      if (incident.country) excludedNonMemberCountries.add(incident.country);
      continue;
    }
    if (acceptedOnly && record.activation?.state !== 'active') {
      continue;
    }
    eligibleIncidents.push(incident);
  }

  const deduped = deduplicateCrossBorderIncidents(eligibleIncidents);
  const sorted = [...deduped.incidents].sort((a, b) => {
    const ta = parseTimestampMs(a.occurredAt) ?? parseTimestampMs(a.publishedAt) ?? 0;
    const tb = parseTimestampMs(b.occurredAt) ?? parseTimestampMs(b.publishedAt) ?? 0;
    if (tb !== ta) return tb - ta;
    return String(a.id).localeCompare(String(b.id));
  });

  const offset = cursor && /^offset:\d+$/.test(cursor) ? Number(cursor.slice('offset:'.length)) : 0;
  const pageSize = Math.max(1, Math.min(200, Number.isFinite(limit) ? Math.floor(limit) : 50));
  const items = sorted.slice(offset, offset + pageSize);
  const nextCursor = offset + pageSize < sorted.length ? `offset:${offset + pageSize}` : null;

  const countriesWithIncidents = new Set(sorted.flatMap((i) => i.affectedCountries ?? [i.country]));
  const healthyCountries = [];
  const degradedCountries = [];
  const validEmptyCountries = [];
  const unobservedOrInactiveCountries = [];

  for (const record of registry?.countries ?? []) {
    const code = record.country;
    const explicitHealth = countryHealth[code];
    if (explicitHealth?.status === 'failed_or_unavailable' || explicitHealth?.status === 'stale') {
      degradedCountries.push({
        country: code,
        status: explicitHealth.status,
        reason: explicitHealth.reason ?? null,
      });
    } else if (acceptedOnly && record.activation?.state !== 'active') {
      continue;
    } else if (explicitHealth?.status === 'ok') {
      healthyCountries.push(code);
      if (!countriesWithIncidents.has(code)) {
        validEmptyCountries.push(code);
      }
    } else if (countriesWithIncidents.has(code)) {
      healthyCountries.push(code);
    } else {
      unobservedOrInactiveCountries.push(code);
    }
  }

  return {
    items,
    nextCursor,
    totalUniqueCount: sorted.length,
    excludedNonMemberCount,
    excludedNonMemberCountries: [...excludedNonMemberCountries].sort(),
    crossBorderMergedCount: deduped.duplicateCount,
    coverage: {
      healthyCountries,
      degradedCountries,
      validEmptyCountries,
      unobservedOrInactiveCountries,
      outageIsolated: degradedCountries.length > 0 && healthyCountries.length > 0,
    },
  };
}
