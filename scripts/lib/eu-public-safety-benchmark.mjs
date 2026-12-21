/**
 * Frozen seven-day EU-27 public safety coverage benchmark evaluator (#12531).
 *
 * Implements reproducible matching rules, per-country numerator/denominator
 * reporting (recall, precision, duplicates, locality accuracy, median/p95
 * publication-to-API delay), separate reporting of unobserved windows, thin
 * samples, and missing timestamps without scoring unknowns as zero, and
 * frozen pass/fail gate evaluation for the France pilot and EU waves.
 */

import { createHash } from 'node:crypto';
import { EU27_COUNTRY_CODES, hasUsableCoordinates } from './eu-incident-audit.mjs';

const EARTH_RADIUS_KM = 6371;
const HOUR_MS = 60 * 60 * 1000;

export function haversineKm(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function normalizeLocalityName(name) {
  if (typeof name !== 'string') return '';
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// Freeze the incident independently of split-local labels and adjudications.
function referenceFields(event) {
  const lat = Number.isFinite(event.locality?.latitude) ? Number(event.locality.latitude.toFixed(3)) : null;
  const lon = Number.isFinite(event.locality?.longitude) ? Number(event.locality.longitude.toFixed(3)) : null;
  return [
    event.country,
    event.category,
    parseTimestampMs(event.occurredAt) ?? parseTimestampMs(event.publishedAt),
    normalizeLocalityName(event.locality?.name),
    lat,
    lon,
  ];
}

export function referenceIdentity(event) {
  // A split cannot rely on editable impact text or optional source metadata.
  // Treat indistinguishable events at the same place and time conservatively.
  return createHash('sha256').update(JSON.stringify(referenceFields(event))).digest('hex');
}

// The frozen export has no external notice ID. Match the source publication
// independently of editable summary text, but never equate two unknown sources.
export function publicationIdentity(event) {
  const source = normalizeLocalityName(event.source);
  const published = parseTimestampMs(event.publishedAt);
  if (!source || published === null) return null;
  return createHash('sha256').update(JSON.stringify([
    ...referenceFields(event), source, published,
  ])).digest('hex');
}

export function parseTimestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? value : null;
  if (typeof value !== 'string') return null;
  const day = value.match(/^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})(?=T|$)/);
  if (!day) return null;
  const date = new Date(day[0]);
  if (date.getUTCFullYear() !== Number(day[1]) || date.getUTCMonth() + 1 !== Number(day[2])
    || date.getUTCDate() !== Number(day[3])) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function quantile(sortedValues, q) {
  if (sortedValues.length === 0) return null;
  const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil(q * sortedValues.length) - 1));
  return sortedValues[idx];
}

export function median(sortedValues) {
  if (sortedValues.length === 0) return null;
  const mid = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2 === 1) return sortedValues[mid];
  return Math.round((sortedValues[mid - 1] + sortedValues[mid]) / 2);
}

function makeRatio(numerator, denominator) {
  return {
    numerator,
    denominator,
    rate: denominator > 0 ? Number((numerator / denominator).toFixed(4)) : null,
  };
}

export function validateBenchmarkSpec(spec) {
  const errors = [];
  const startMs = parseTimestampMs(spec?.window?.startUtc);
  const endMs = parseTimestampMs(spec?.window?.endUtc);
  if (startMs === null || endMs === null || endMs - startMs !== 168 * HOUR_MS
    || startMs % (24 * HOUR_MS) !== 0 || endMs % (24 * HOUR_MS) !== 0 || spec.window.totalHours !== 168) {
    errors.push('window must span exactly 7 consecutive complete UTC days (168 hours)');
  }
  const codes = new Set((spec?.eu27 ?? []).map((m) => m.code));
  if (codes.size !== 27 || (spec?.eu27?.length ?? 0) !== 27 || [...codes].some((code) => !EU27_COUNTRY_CODES.has(code))) {
    errors.push(`eu27 must contain 27 unique EU member ISO2 codes (got ${codes.size})`);
  }
  const included = new Set(spec?.publicImpactRubric?.includedCategories ?? []);
  const excluded = new Set(spec?.publicImpactRubric?.excludedCategories ?? []);
  for (const cat of included) {
    if (excluded.has(cat)) errors.push(`category ${cat} cannot be both included and excluded`);
  }
  return { valid: errors.length === 0, errors };
}

function passesBasicMatchChecks(candidate, ref, rules, candTime, maxTimeDeltaMs) {
  if (!ref.eligible) return false;
  if (rules.requireExactCountry !== false && ref.country !== candidate.country) return false;
  if (rules.requireCategoryMatch !== false && ref.category !== candidate.category) return false;
  const refTime = parseTimestampMs(ref.occurredAt) ?? parseTimestampMs(ref.publishedAt);
  if (candTime !== null && refTime !== null && Math.abs(candTime - refTime) > maxTimeDeltaMs) {
    return false;
  }
  return true;
}

export function matchCandidateToReference(candidate, referenceEvents, rules) {
  const candTime = parseTimestampMs(candidate.occurredAt)
    ?? parseTimestampMs(candidate.publishedAt)
    ?? parseTimestampMs(candidate.servedAt);
  const maxTimeDeltaMs = (rules.maxTimeDeltaHours ?? 24) * HOUR_MS;

  if (candidate.adjudicatedRefId) {
    const adjudicated = referenceEvents.find((ref) => ref.id === candidate.adjudicatedRefId);
    if (adjudicated && passesBasicMatchChecks(candidate, adjudicated, rules, candTime, maxTimeDeltaMs)) {
      return adjudicated;
    }
    return null;
  }

  const candLocName = normalizeLocalityName(candidate.localityName);
  const maxDistanceKm = rules.matchMaxDistanceKm ?? 50;

  let bestMatch = null;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestDelta = Number.POSITIVE_INFINITY;

  for (const ref of referenceEvents) {
    if (!passesBasicMatchChecks(candidate, ref, rules, candTime, maxTimeDeltaMs)) continue;

    let distanceKm = null;
    if (hasUsableCoordinates(candidate.location) && hasUsableCoordinates(ref.locality)) {
      distanceKm = haversineKm(candidate.location, ref.locality);
    }

    const nameMatches = Boolean(
      rules.allowLocalityNameFallback
      && candLocName
      && candLocName === normalizeLocalityName(ref.locality?.name),
    );
    const geoMatches = distanceKm !== null && distanceKm <= maxDistanceKm;

    if (!geoMatches && !nameMatches) continue;

    const score = distanceKm ?? (nameMatches ? maxDistanceKm : Number.POSITIVE_INFINITY);
    const refTime = parseTimestampMs(ref.occurredAt) ?? parseTimestampMs(ref.publishedAt);
    const delta = candTime === null || refTime === null ? Infinity : Math.abs(candTime - refTime);
    if (score < bestScore || (score === bestScore && delta < bestDelta)) {
      bestDelta = delta;
      bestScore = score;
      bestMatch = ref;
    } else if (score === bestScore && delta === bestDelta) {
      bestMatch = null; // An exact tie needs adjudication.
    }
  }

  return bestMatch;
}

function minSampleSizeForWave(spec, wave) {
  if (wave === 0) return spec.minSampleSizes.wave0_france_pilot;
  if (wave === 1) return spec.minSampleSizes.wave1;
  if (wave === 2) return spec.minSampleSizes.wave2;
  return spec.minSampleSizes.wave3;
}

function thresholdsForWave(spec, wave) {
  return wave === 0 ? spec.thresholds.wave0_france_pilot : spec.thresholds.subsequent_waves;
}

export function evaluateCountryGate({
  countryReport,
  spec,
  holdoutReport,
  complianceFlags = {},
}) {
  const hardFailures = [];
  const totalWindowMs = spec.window.totalHours * HOUR_MS;
  const unobservedMs = Number.isFinite(countryReport.unobservedMs)
    ? countryReport.unobservedMs
    : Math.round(countryReport.unobservedHours * HOUR_MS);
  const maxUnobservedMs = Math.round(totalWindowMs * spec.hardFailureRules.maxUnobservedWindowShare);

  if (complianceFlags.unverifiedPromotedAsConfirmed) {
    hardFailures.push('unverified_promoted_as_confirmed');
  }
  if (complianceFlags.staleOrFailedNotDistinguished) {
    hardFailures.push('stale_or_failed_not_distinguished_from_empty');
  }
  if (complianceFlags.holdoutContaminated) {
    hardFailures.push('holdout_set_contaminated');
  }

  const missingCount = countryReport.publicationToApiDelayMs.missingTimestampCount;
  const reversedCount = countryReport.publicationToApiDelayMs.reversedTimestampCount ?? 0;
  const matchedTotal = countryReport.publicationToApiDelayMs.sampleCount
    + missingCount
    + reversedCount;
  if (matchedTotal > 0) {
    const missingShare = missingCount / matchedTotal;
    const invalidShare = (missingCount + reversedCount) / matchedTotal;
    if (missingShare > spec.hardFailureRules.maxMissingTimestampShare) {
      hardFailures.push('missing_timestamp_share_exceeds_limit');
    } else if (invalidShare > spec.hardFailureRules.maxMissingTimestampShare) {
      hardFailures.push('invalid_timestamp_share_exceeds_limit');
    }
  }

  if (countryReport.observationStatus === 'unobserved' || unobservedMs > maxUnobservedMs) {
    return {
      verdict: hardFailures.length > 0 ? 'fail' : 'inconclusive_unobserved',
      reasons: ['unobserved_window_exceeds_limit', ...hardFailures],
    };
  }

  if (countryReport.thinSample) {
    return {
      verdict: hardFailures.length > 0 ? 'fail' : 'thin_sample',
      reasons: hardFailures.length > 0 ? hardFailures : ['below_minimum_sample_size'],
    };
  }

  const thresholds = thresholdsForWave(spec, countryReport.wave);
  const failures = [...hardFailures];

  if (countryReport.recall.rate === null || countryReport.recall.rate < thresholds.minRecall) {
    failures.push('recall_below_threshold');
  }
  if (countryReport.precision.rate === null || countryReport.precision.rate < thresholds.minPrecision) {
    failures.push('precision_below_threshold');
  }
  if (countryReport.duplicateRate.rate !== null && countryReport.duplicateRate.rate > thresholds.maxDuplicateRate) {
    failures.push('duplicate_rate_above_threshold');
  }
  if (countryReport.localityAccuracy.rate === null || countryReport.localityAccuracy.rate < thresholds.minLocalityAccuracy) {
    failures.push('locality_accuracy_below_threshold');
  }
  if (
    countryReport.publicationToApiDelayMs.median === null
    || countryReport.publicationToApiDelayMs.median > thresholds.maxMedianDelayMs
  ) {
    failures.push('median_delay_above_threshold');
  }
  if (
    countryReport.publicationToApiDelayMs.p95 === null
    || countryReport.publicationToApiDelayMs.p95 > thresholds.maxP95DelayMs
  ) {
    failures.push('p95_delay_above_threshold');
  }

  if (spec.hardFailureRules.requireHoldoutEvaluation && countryReport.split !== 'holdout') {
    const holdoutIds = new Set(holdoutReport?.referenceIds);
    const identities = new Set(holdoutReport?.referenceIdentities);
    const publications = new Set(holdoutReport?.publicationIds);
    const holdoutMatchIds = new Set(holdoutReport?.adjudicatedMatchIds ?? []);
    if (countryReport.split !== 'dev' || holdoutReport?.split !== 'holdout'
      || holdoutReport.country !== countryReport.country || holdoutReport.wave !== countryReport.wave
      || countryReport.windowStartUtc !== spec.window.startUtc || countryReport.windowEndUtc !== spec.window.endUtc
      || holdoutReport.minSampleSize !== minSampleSizeForWave(spec, countryReport.wave)
      || holdoutReport.windowStartUtc !== countryReport.windowStartUtc
      || holdoutReport.windowEndUtc !== countryReport.windowEndUtc
      || ![countryReport, holdoutReport].every(report =>
        Array.isArray(report.publicationIds) && Array.isArray(report.adjudicatedMatchIds))
      || !countryReport.referenceIds?.length || !holdoutIds.size
      || countryReport.referenceIdentities?.length !== countryReport.referenceIds.length
      || holdoutReport.referenceIdentities?.length !== holdoutReport.referenceIds.length
      || complianceFlags.holdoutEvaluated === false) {
      failures.push('holdout_evaluation_required');
    } else if (countryReport.referenceIds.some((id) => holdoutIds.has(id))
      || countryReport.publicationIds.some(id => publications.has(id))
      || countryReport.referenceIdentities.some((key) => identities.has(key))
      || (countryReport.adjudicatedMatchIds ?? []).some((id) => holdoutMatchIds.has(id))) {
      failures.push('holdout_set_contaminated');
    } else if (holdoutReport.gate?.verdict !== 'pass'
      || evaluateCountryGate({ countryReport: holdoutReport, spec, complianceFlags }).verdict !== 'pass') {
      failures.push('holdout_gate_failed');
    }
  }

  return {
    verdict: failures.length === 0 ? 'pass' : 'fail',
    reasons: failures,
  };
}

export function evaluateBenchmark({
  spec,
  referenceSet,
  candidates,
  observationWindows = {},
  complianceFlags = {},
}) {
  const validation = validateBenchmarkSpec(spec);
  if (!validation.valid) {
    throw new Error(`Invalid benchmark spec: ${validation.errors.join('; ')}`);
  }

  const includedSet = new Set(spec.publicImpactRubric.includedCategories);
  const windowStartMs = parseTimestampMs(spec.window.startUtc);
  const windowEndMs = parseTimestampMs(spec.window.endUtc);
  const rules = spec.matchingRules;

  const isInFrozenWindow = (ms) => ms !== null && ms >= windowStartMs && ms < windowEndMs;
  const refTimestampMs = (ref) => parseTimestampMs(ref.occurredAt) ?? parseTimestampMs(ref.publishedAt);
  const isRefInWindow = (ref) => isInFrozenWindow(refTimestampMs(ref));
  const candidateTimestampMs = (cand) =>
    parseTimestampMs(cand.occurredAt) ?? parseTimestampMs(cand.publishedAt) ?? parseTimestampMs(cand.servedAt);
  const isCandidateInWindow = (cand) => {
    const servedMs = parseTimestampMs(cand.servedAt);
    if (servedMs !== null && (servedMs < windowStartMs || servedMs >= windowEndMs)) {
      return false;
    }
    return isInFrozenWindow(candidateTimestampMs(cand));
  };
  const clipAndMergeIntervals = (intervals) => {
    if (!Array.isArray(intervals) || intervals.length === 0) return [];
    const clipped = [];
    for (const iv of intervals) {
      const s = parseTimestampMs(iv.startUtc);
      const e = parseTimestampMs(iv.endUtc);
      if (s === null || e === null) continue;
      const cs = Math.max(windowStartMs, s);
      const ce = Math.min(windowEndMs, e);
      if (ce > cs) clipped.push([cs, ce]);
    }
    clipped.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [s, e] of clipped) {
      const last = merged.at(-1);
      if (last && s <= last[1]) {
        last[1] = Math.max(last[1], e);
      } else {
        merged.push([s, e]);
      }
    }
    return merged;
  };
  const isInMergedIntervals = (ms, merged) =>
    ms !== null && merged.some(([s, e]) => ms >= s && ms < e);
  const perCountry = {};
  const unobservedWindows = [];
  const thinSamples = [];
  const missingByCountry = {};
  let totalReferenceMissing = 0;
  let totalCandidateMissing = 0;

  const totalWindowMs = windowEndMs - windowStartMs;

  for (const member of spec.eu27) {
    const code = member.code;
    const obsEntry = observationWindows[code];
    const hasObservedIntervals = Array.isArray(obsEntry?.observedIntervals);
    const mergedIntervals = hasObservedIntervals ? clipAndMergeIntervals(obsEntry.observedIntervals) : [];
    const intervalMs = mergedIntervals.reduce((sum, [s, e]) => sum + (e - s), 0);
    const observedMs = hasObservedIntervals
      ? Math.max(0, Math.min(totalWindowMs, intervalMs))
      : Number.isFinite(obsEntry?.observedHours)
        ? Math.max(0, Math.min(totalWindowMs, Math.round(obsEntry.observedHours * HOUR_MS)))
        : 0;
    const unobservedMs = totalWindowMs - observedMs;
    const observedHours = observedMs / HOUR_MS;
    const unobservedHours = unobservedMs / HOUR_MS;
    const observationStatus = observedMs === 0
      ? 'unobserved'
      : observedMs < totalWindowMs
        ? 'partial_unobserved'
        : 'observed';

    if (unobservedMs > 0) {
      unobservedWindows.push({ country: code, observedHours, unobservedHours, observationStatus });
    }

    const allCountryRefs = (referenceSet.events ?? []).filter((e) => e.country === code);
    const provenance = {
      split: referenceSet.split,
      referenceIds: allCountryRefs.map((ref) => ref.id),
      referenceIdentities: allCountryRefs.map(referenceIdentity),
      // Regression requires the same scoring inputs, even for relabeled rows
      // that must still count as the same incident for holdout screening.
      scoringIdentities: allCountryRefs.map(ref => createHash('sha256').update(JSON.stringify([
        ref.id, ref.eligible, ref.impact, parseTimestampMs(ref.publishedAt),
        ref.locality?.latitude, ref.locality?.longitude, [...(ref.adjudicatedMatchIds ?? [])].sort(),
      ])).digest('hex')),
      publicationIds: allCountryRefs.map(publicationIdentity).filter(Boolean),
      adjudicatedMatchIds: [...new Set(allCountryRefs.flatMap((ref) => ref.adjudicatedMatchIds ?? []))],
      windowStartUtc: spec.window.startUtc,
      windowEndUtc: spec.window.endUtc,
    };
    const countryRefs = allCountryRefs.filter(isRefInWindow);
    const eligibleRefs = countryRefs.filter((e) => e.eligible && includedSet.has(e.category));
    const negativeRefs = countryRefs.filter((e) => !e.eligible);

    const allCountryCandidates = (candidates ?? []).filter((c) => c.country === code);
    const countryCandidates = allCountryCandidates.filter(isCandidateInWindow);

    const refUnknownWindowMissing = allCountryRefs.filter(
      (r) => r.eligible && includedSet.has(r.category) && refTimestampMs(r) === null,
    ).length;
    const candUnknownWindowMissing = allCountryCandidates.filter((c) => candidateTimestampMs(c) === null).length;

    const refMissingCount =
      eligibleRefs.filter((r) => parseTimestampMs(r.publishedAt) === null).length + refUnknownWindowMissing;
    const candMissingCount =
      countryCandidates.filter((c) => parseTimestampMs(c.publishedAt) === null || parseTimestampMs(c.servedAt) === null).length
      + candUnknownWindowMissing;

    if (refMissingCount > 0 || candMissingCount > 0) {
      missingByCountry[code] = { referenceMissing: refMissingCount, candidateMissing: candMissingCount };
      totalReferenceMissing += refMissingCount;
      totalCandidateMissing += candMissingCount;
    }

    const observableRefs = observationStatus === 'observed'
      ? eligibleRefs
      : observationStatus === 'partial_unobserved' && hasObservedIntervals
        ? eligibleRefs.filter((ref) => isInMergedIntervals(refTimestampMs(ref), mergedIntervals))
        : null;

    const minSampleSize = minSampleSizeForWave(spec, member.wave);
    const effectiveSampleCount = observableRefs ? observableRefs.length : eligibleRefs.length;
    const thinSample = observationStatus !== 'unobserved' && effectiveSampleCount < minSampleSize;
    if (thinSample) {
      thinSamples.push({ country: code, eligibleRefCount: effectiveSampleCount, minSampleSize });
    }

    const servedCandidates = countryCandidates.filter((c) => c.stage === 'served' || c.stage === 'mapped');
    const mappedCandidates = countryCandidates.filter((c) => c.stage === 'mapped' && hasUsableCoordinates(c.location));

    if (observationStatus === 'unobserved') {
      const report = {
        ...provenance,
        country: code,
        name: member.name,
        wave: member.wave,
        observationStatus,
        observedHours,
        unobservedHours,
        observedMs,
        unobservedMs,
        thinSample: false,
        minSampleSize,
        stageCounts: {
          referenceEligible: eligibleRefs.length,
          referenceNegative: negativeRefs.length,
          ingested: countryCandidates.length,
          retained: countryCandidates.filter((c) => c.stage !== 'ingested').length,
          served: servedCandidates.length,
          mapped: mappedCandidates.length,
        },
        recall: makeRatio(0, 0),
        precision: makeRatio(0, 0),
        duplicateRate: makeRatio(0, 0),
        localityAccuracy: makeRatio(0, 0),
        publicationToApiDelayMs: {
          median: null,
          p95: null,
          sampleCount: 0,
          missingTimestampCount: 0,
          reversedTimestampCount: 0,
        },
        missingTimestamps: {
          referenceMissing: refMissingCount,
          candidateMissing: candMissingCount,
        },
      };
      report.gate = evaluateCountryGate({
        countryReport: report,
        spec,
        complianceFlags,
      });
      perCountry[code] = report;
      continue;
    }

    const matchedRefIds = new Set();
    let truePositiveServed = 0;
    let extraDuplicateRecords = 0;
    let localityCorrect = 0;
    let localityEvaluated = 0;
    const delaysMs = [];
    let matchedMissingTimestamp = 0;
    let reversedTimestampCount = 0;
    const recalledIds = new Set();
    const observableIds = new Set(observableRefs?.map(ref => ref.id));

    for (const cand of servedCandidates) {
      const matchedRef = matchCandidateToReference(cand, eligibleRefs, rules);
      // A gap changes the recall denominator, never the identity of the match.
      if (matchedRef && observableIds.has(matchedRef.id)) recalledIds.add(matchedRef.id);
      if (matchedRef) {
        truePositiveServed++;
        if (matchedRefIds.has(matchedRef.id)) {
          extraDuplicateRecords++;
        } else {
          matchedRefIds.add(matchedRef.id);
        }

        if (hasUsableCoordinates(matchedRef.locality)) {
          localityEvaluated++;
          if (cand.stage === 'mapped' && hasUsableCoordinates(cand.location)) {
            const distKm = haversineKm(cand.location, matchedRef.locality);
            if (distKm <= (rules.localityAccuracyMaxKm ?? 25)) {
              localityCorrect++;
            }
          }
        }

        const refPubMs = parseTimestampMs(matchedRef.publishedAt);
        const candServedMs = parseTimestampMs(cand.servedAt);
        if (refPubMs === null || candServedMs === null) {
          matchedMissingTimestamp++;
        } else if (candServedMs < refPubMs) {
          reversedTimestampCount++;
        } else {
          delaysMs.push(candServedMs - refPubMs);
        }
      }
    }

    delaysMs.sort((a, b) => a - b);

    const report = {
      ...provenance,
      country: code,
      name: member.name,
      wave: member.wave,
      observationStatus,
      observedHours,
      unobservedHours,
      observedMs,
      unobservedMs,
      thinSample,
      minSampleSize,
      stageCounts: {
        referenceEligible: eligibleRefs.length,
        referenceNegative: negativeRefs.length,
        ingested: countryCandidates.length,
        retained: countryCandidates.filter((c) => c.stage !== 'ingested').length,
        served: servedCandidates.length,
        mapped: mappedCandidates.length,
      },
      recall: makeRatio(recalledIds.size, observableRefs?.length ?? 0),
      precision: makeRatio(truePositiveServed, servedCandidates.length),
      duplicateRate: makeRatio(extraDuplicateRecords, truePositiveServed),
      localityAccuracy: makeRatio(localityCorrect, localityEvaluated),
      publicationToApiDelayMs: {
        median: median(delaysMs),
        p95: quantile(delaysMs, 0.95),
        sampleCount: delaysMs.length,
        missingTimestampCount: matchedMissingTimestamp,
        reversedTimestampCount,
      },
      missingTimestamps: {
        referenceMissing: refMissingCount,
        candidateMissing: candMissingCount,
      },
    };
    report.gate = evaluateCountryGate({
      countryReport: report,
      spec,
      complianceFlags,
    });
    perCountry[code] = report;
  }

  return {
    schemaVersion: spec.schemaVersion,
    split: referenceSet.split,
    frozenWindowUtc: spec.window,
    eu27Count: spec.eu27.length,
    perCountry,
    separateReporting: {
      unobservedWindows,
      thinSamples,
      missingTimestamps: {
        totalReferenceMissing,
        totalCandidateMissing,
        byCountry: missingByCountry,
      },
    },
  };
}
