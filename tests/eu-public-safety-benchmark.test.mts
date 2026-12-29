import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  evaluateBenchmark,
  evaluateCountryGate,
  haversineKm,
  matchCandidateToReference,
  normalizeLocalityName,
  validateBenchmarkSpec,
} from '../scripts/lib/eu-public-safety-benchmark.mjs';

const spec = JSON.parse(
  readFileSync(new URL('./fixtures/eu-public-safety-benchmark/benchmark-spec.json', import.meta.url), 'utf8'),
);
const devReference = JSON.parse(
  readFileSync(new URL('./fixtures/eu-public-safety-benchmark/reference-events.json', import.meta.url), 'utf8'),
);
const holdoutReference = JSON.parse(
  readFileSync(new URL('./fixtures/eu-public-safety-benchmark/holdout-events.json', import.meta.url), 'utf8'),
);
const baselineFixture = JSON.parse(
  readFileSync(new URL('./fixtures/eu-public-safety-benchmark/baseline-candidates.json', import.meta.url), 'utf8'),
);

describe('frozen seven-day EU-27 public safety coverage benchmark (#12531)', () => {
  it('freezes 7 consecutive complete UTC days, all 27 EU members, and disjoint rubric + holdout split', () => {
    const check = validateBenchmarkSpec(spec);
    assert.equal(check.valid, true, check.errors.join('; '));
    assert.equal(spec.eu27.length, 27);
    assert.equal(spec.window.completeUtcDays, 7);
    assert.equal(spec.window.totalHours, 168);
    const shifted = { ...spec.window, startUtc: '2026-12-07T12:00Z', endUtc: '2026-12-14T12:00Z' };
    assert.equal(validateBenchmarkSpec({ ...spec, window: shifted }).valid, false);
    const members = structuredClone(spec.eu27).reverse();
    assert.equal(validateBenchmarkSpec({ ...spec, eu27: members }).valid, true);
    members.find((m) => m.code === 'FR').code = 'GB';
    assert.equal(validateBenchmarkSpec({ ...spec, eu27: members }).valid, false);

    const devIds = new Set(devReference.events.map((e: { id: string }) => e.id));
    const holdoutIds = new Set(holdoutReference.events.map((e: { id: string }) => e.id));
    for (const id of holdoutIds) {
      assert.equal(devIds.has(id), false, `holdout event ${id} must not overlap dev reference set`);
    }
    assert.equal(devReference.split, 'dev');
    assert.equal(holdoutReference.split, 'holdout');
    assert.ok(holdoutReference.events.some((e: { eligible: boolean }) => e.eligible === false), 'holdout includes negative example');
  });

  it('does not score served coordinates as displayed pins', () => {
    const candidates = structuredClone(baselineFixture.candidates);
    for (const candidate of candidates) candidate.stage = 'served';
    const { FR } = evaluateBenchmark({
      spec, referenceSet: devReference, candidates, observationWindows: baselineFixture.observationWindows,
    }).perCountry;
    assert.equal(FR.stageCounts.served, 14);
    assert.equal(FR.stageCounts.mapped, 0);
    assert.equal(FR.localityAccuracy.numerator, 0);
    assert.equal(FR.localityAccuracy.denominator, 12);
    assert.equal(FR.localityAccuracy.rate, 0);
    assert.ok(FR.gate.reasons.includes('locality_accuracy_below_threshold'));
  });

  it('computes per-country numerators, denominators, multilingual duplicates, locality accuracy, and delay quantiles', () => {
    const result = evaluateBenchmark({
      spec,
      referenceSet: devReference,
      candidates: baselineFixture.candidates,
      observationWindows: baselineFixture.observationWindows,
    });

    assert.equal(result.eu27Count, 27);
    assert.equal(Object.keys(result.perCountry).length, 27);

    const fr = result.perCountry.FR;
    assert.equal(fr.observationStatus, 'observed');
    assert.equal(fr.thinSample, false);
    assert.equal(fr.recall.numerator, 11);
    assert.equal(fr.recall.denominator, 15);
    assert.equal(fr.recall.rate, Number((11 / 15).toFixed(4)));

    // 12 matched served records (11 unique refs + 1 multilingual EN duplicate on ref-fr-01) + 2 false positives
    assert.equal(fr.precision.numerator, 12);
    assert.equal(fr.precision.denominator, 14);
    assert.equal(fr.duplicateRate.numerator, 1);
    assert.equal(fr.duplicateRate.denominator, 12);

    // 12 matched records whose reference event has coordinates (cand-fr-03 is unmapped with null location; cand-fr-05 is in Paris instead of Lille >25km)
    assert.equal(fr.localityAccuracy.numerator, 10);
    assert.equal(fr.localityAccuracy.denominator, 12);
    assert.ok(haversineKm({ latitude: 48.8566, longitude: 2.3522 }, { latitude: 50.6292, longitude: 3.0573 }) > 25);

    // Delay excludes ref-fr-13 (publishedAt: null) rather than scoring it as 0 ms
    assert.equal(fr.publicationToApiDelayMs.sampleCount, 11);
    assert.equal(fr.publicationToApiDelayMs.missingTimestampCount, 1);
    assert.ok(fr.publicationToApiDelayMs.median! > 0);
    assert.ok(fr.publicationToApiDelayMs.p95! >= fr.publicationToApiDelayMs.median!);
    assert.equal(fr.gate.verdict, 'fail');
    assert.deepEqual(fr.gate.reasons, ['holdout_evaluation_required']);

    const frWithHoldout = evaluateCountryGate({
      countryReport: fr,
      spec,
      split: 'dev',
      complianceFlags: { holdoutEvaluated: true },
    });
    assert.equal(frWithHoldout.verdict, 'fail');

    const frHoldoutSplit = evaluateCountryGate({
      countryReport: fr,
      spec,
      split: 'holdout',
    });
    assert.equal(frHoldoutSplit.verdict, 'fail');
  });

  it('requires a passing disjoint holdout evaluated for the same country', () => {
    const candidates = holdoutReference.events.filter((ref) => ref.country === 'FR' && ref.eligible)
      .map((ref) => ({
        ...ref, id: 'candidate-' + ref.id, adjudicatedRefId: ref.id,
        location: ref.locality, stage: 'mapped', servedAt: ref.publishedAt,
      }));
    const observationWindows = baselineFixture.observationWindows;
    const holdout = evaluateBenchmark({ spec, referenceSet: holdoutReference, candidates, observationWindows });
    assert.equal(holdout.perCountry.FR.gate.verdict, 'thin_sample');
    // Only this unit test uses a two-event minimum. The frozen pilot still requires 15.
    const testSpec = structuredClone(spec);
    testSpec.minSampleSizes.wave0_france_pilot = 2;
    const evaluate = (referenceSet, rows) => evaluateBenchmark({
      spec: testSpec, referenceSet, candidates: rows, observationWindows,
    }).perCountry.FR;
    const countryReport = evaluate(devReference, baselineFixture.candidates);
    const gate = (holdoutReport) => evaluateCountryGate({ spec: testSpec, countryReport, holdoutReport });
    const passing = evaluate(holdoutReference, candidates);
    assert.equal(gate(passing).verdict, 'pass');
    assert.ok(countryReport.publicationIds.length > 0);
    for (const missing of ['source', 'publishedAt']) {
      const copy = { ...devReference.events[0], id: 'renamed', impact: 'Reworded', adjudicatedMatchIds: [], [missing]: null };
      const duplicate = evaluate({ ...holdoutReference, events: [...holdoutReference.events, copy] }, candidates);
      assert.ok(gate(duplicate).reasons.includes('holdout_set_contaminated'), missing);
    }
    const reused = { ...passing, publicationIds: [countryReport.publicationIds[0]] };
    assert.ok(gate(reused).reasons.includes('holdout_set_contaminated'));
    assert.equal(evaluateCountryGate({ spec, countryReport, holdoutReport: passing }).verdict, 'fail');
    assert.equal(gate(evaluate(holdoutReference, [])).verdict, 'fail');
    assert.equal(gate(holdout.perCountry.FR).verdict, 'fail');
    assert.equal(gate(evaluate({ ...devReference, split: 'holdout' }, baselineFixture.candidates)).verdict, 'fail');
  });

  it('breaks location ties by time and separates observable recall from delay and precision', () => {
    const early = { ...devReference.events[0], occurredAt: '2026-12-08T08:00Z', publishedAt: '2026-12-08T08:10Z' };
    const late = { ...early, id: 'late', occurredAt: '2026-12-08T18:00Z', publishedAt: '2026-12-08T18:10Z' };
    const events = [early, late];
    const candidates = events.map((ref) => ({
      ...ref, stage: 'mapped', servedAt: ref.occurredAt, location: ref.locality,
    }));
    const evaluate = (window) => evaluateBenchmark({
      spec, referenceSet: { split: 'dev', events }, candidates, observationWindows: { FR: window },
    }).perCountry.FR;
    const full = evaluate({ observedHours: 168 });
    assert.equal(full.recall.numerator, 2);
    assert.equal(full.duplicateRate.numerator, 0);
    assert.equal(full.publicationToApiDelayMs.reversedTimestampCount, 2);
    assert.equal(full.publicationToApiDelayMs.missingTimestampCount, 0);
    assert.equal(full.publicationToApiDelayMs.median, null);
    assert.ok(!full.gate.reasons.includes('missing_timestamp_share_exceeds_limit'));
    candidates.pop();
    const partial = evaluate({ observedIntervals: [{ startUtc: '2026-12-08T12:00Z', endUtc: spec.window.endUtc }] });
    assert.equal(partial.recall.rate, 0, 'a gap cannot redirect the morning match to the evening event');
    candidates[0].occurredAt = '2026-12-08T13:00Z';
    const tied = evaluate({ observedIntervals: [{ startUtc: '2026-12-08T12:00Z', endUtc: spec.window.endUtc }] });
    assert.equal(tied.recall.numerator, 0);
    assert.equal(tied.precision.numerator, 0);
    assert.equal(partial.precision.rate, 1);
    assert.equal(matchCandidateToReference(candidates[0], [early, { ...early, id: 'tie' }], spec.matchingRules), null);
  });

  it('reports unobserved windows, thin samples, and missing timestamps separately without scoring unknowns as zero', () => {
    const result = evaluateBenchmark({
      spec,
      referenceSet: devReference,
      candidates: baselineFixture.candidates,
      observationWindows: baselineFixture.observationWindows,
    });

    // MT is unobserved: rates must be null, never 0, and gate must be inconclusive_unobserved
    const mt = result.perCountry.MT;
    assert.equal(mt.observationStatus, 'unobserved');
    assert.equal(mt.recall.rate, null);
    assert.equal(mt.precision.rate, null);
    assert.equal(mt.duplicateRate.rate, null);
    assert.equal(mt.localityAccuracy.rate, null);
    assert.equal(mt.publicationToApiDelayMs.median, null);
    assert.equal(mt.gate.verdict, 'inconclusive_unobserved');
    assert.ok(result.separateReporting.unobservedWindows.some((w: { country: string }) => w.country === 'MT'));

    // DE is observed but has 3 eligible events < Wave 1 minSampleSize (10) -> thin_sample
    const de = result.perCountry.DE;
    assert.equal(de.thinSample, true);
    assert.equal(de.duplicateRate.numerator, 1);
    assert.equal(de.duplicateRate.denominator, 3);
    assert.equal(de.gate.verdict, 'thin_sample');
    assert.ok(result.separateReporting.thinSamples.some((t: { country: string }) => t.country === 'DE'));

    // IT has cand-it-01 with servedAt: null -> missing timestamp reported separately, delay is null (never 0),
    // and 100% missing share triggers the hard failure even on a thin sample
    const itReport = result.perCountry.IT;
    assert.equal(itReport.publicationToApiDelayMs.sampleCount, 0);
    assert.equal(itReport.publicationToApiDelayMs.missingTimestampCount, 1);
    assert.equal(itReport.publicationToApiDelayMs.median, null);
    assert.equal(itReport.gate.verdict, 'fail');
    assert.ok(itReport.gate.reasons.includes('missing_timestamp_share_exceeds_limit'));
    assert.equal(result.separateReporting.missingTimestamps.byCountry.IT.candidateMissing, 1);
    assert.equal(result.separateReporting.missingTimestamps.byCountry.FR.referenceMissing, 1);
  });

  it('enforces frozen hard failure rules for pilot and wave gates', () => {
    const result = evaluateBenchmark({
      spec,
      referenceSet: devReference,
      candidates: baselineFixture.candidates,
      observationWindows: baselineFixture.observationWindows,
    });

    const fr = result.perCountry.FR;
    const unverifiedFail = evaluateCountryGate({
      countryReport: fr,
      spec,
      complianceFlags: { unverifiedPromotedAsConfirmed: true },
    });
    assert.equal(unverifiedFail.verdict, 'fail');
    assert.ok(unverifiedFail.reasons.includes('unverified_promoted_as_confirmed'));

    const staleConfusionFail = evaluateCountryGate({
      countryReport: fr,
      spec,
      complianceFlags: { staleOrFailedNotDistinguished: true },
    });
    assert.equal(staleConfusionFail.verdict, 'fail');
    assert.ok(staleConfusionFail.reasons.includes('stale_or_failed_not_distinguished_from_empty'));

    // PL has 144/168 observed hours -> 14.3% unobserved > 10% limit -> inconclusive_unobserved
    assert.equal(result.perCountry.PL.gate.verdict, 'inconclusive_unobserved');
  });

  it('matches candidates deterministically by country, category, time window, and locality without adjudicatedRefId', () => {
    const unadjudicatedCandidates = baselineFixture.candidates.map((c: Record<string, unknown>) => {
      const { adjudicatedRefId: _ignored, ...rest } = c;
      return rest;
    });
    const result = evaluateBenchmark({
      spec,
      referenceSet: devReference,
      candidates: unadjudicatedCandidates,
      observationWindows: baselineFixture.observationWindows,
    });
    assert.equal(result.perCountry.FR.recall.numerator, 11);
    assert.equal(result.perCountry.FR.precision.numerator, 12);
    assert.equal(result.perCountry.FR.duplicateRate.numerator, 1);
    assert.equal(result.perCountry.FR.localityAccuracy.numerator, 10);
    assert.equal(result.perCountry.DE.recall.numerator, 2);
  });

  it('preserves Greek and Cyrillic locality names, enforces rules on adjudicated links, bounds the 7-day window, and excludes unobserved intervals from recall', () => {
    assert.equal(normalizeLocalityName('Αθήνα'), 'αθηνα');
    assert.equal(normalizeLocalityName('София'), 'софия');

    const greekRef = {
      id: 'ref-gr-01',
      country: 'GR',
      category: 'transport_closure',
      eligible: true,
      occurredAt: '2026-12-09T10:00:00.000Z',
      publishedAt: '2026-12-09T10:15:00.000Z',
      locality: { name: 'Αθήνα', latitude: null, longitude: null },
    };
    const greekCand = {
      id: 'cand-gr-01',
      country: 'GR',
      category: 'transport_closure',
      occurredAt: '2026-12-09T10:05:00.000Z',
      publishedAt: '2026-12-09T10:20:00.000Z',
      servedAt: '2026-12-09T10:30:00.000Z',
      localityName: 'Αθήνα',
      location: null,
      stage: 'served',
    };
    assert.equal(matchCandidateToReference(greekCand, [greekRef], spec.matchingRules)?.id, 'ref-gr-01');

    // Adjudicated link with mismatched category must be rejected
    const badAdjudicated = {
      ...greekCand,
      id: 'cand-gr-bad-cat',
      category: 'evacuation',
      adjudicatedRefId: 'ref-gr-01',
    };
    assert.equal(matchCandidateToReference(badAdjudicated, [greekRef], spec.matchingRules), null);

    // Out-of-window reference and post-window candidate must not change frozen 7-day scores
    const outOfWindowRef = {
      ...greekRef,
      id: 'ref-gr-outside',
      occurredAt: '2026-12-15T01:00:00.000Z',
      publishedAt: '2026-12-15T01:10:00.000Z',
    };
    const postWindowCand = {
      ...greekCand,
      id: 'cand-gr-late',
      servedAt: '2026-12-14T00:05:00.000Z',
    };
    const windowResult = evaluateBenchmark({
      spec,
      referenceSet: { split: 'dev', events: [greekRef, outOfWindowRef] },
      candidates: [postWindowCand],
      observationWindows: { GR: { observedHours: 168 } },
    });
    assert.equal(windowResult.perCountry.GR.recall.denominator, 1);
    assert.equal(windowResult.perCountry.GR.recall.numerator, 0);

    // Partial observation without intervals returns unknown recall (null); with intervals scores only observable refs
    const partialUnknown = evaluateBenchmark({
      spec,
      referenceSet: { split: 'dev', events: [greekRef] },
      candidates: [],
      observationWindows: { GR: { observedHours: 160 } },
    });
    assert.equal(partialUnknown.perCountry.GR.recall.rate, null);

    const partialInterval = evaluateBenchmark({
      spec,
      referenceSet: { split: 'dev', events: [greekRef] },
      candidates: [],
      observationWindows: {
        GR: {
          observedIntervals: [
            { startUtc: '2026-12-07T00:00:00.000Z', endUtc: '2026-12-09T09:00:00.000Z' },
            { startUtc: '2026-12-09T11:00:00.000Z', endUtc: '2026-12-14T00:00:00.000Z' },
          ],
        },
      },
    });
    assert.equal(partialInterval.perCountry.GR.observedHours, 166);
    assert.equal(partialInterval.perCountry.GR.recall.denominator, 0);
    assert.equal(partialInterval.perCountry.GR.recall.rate, null);

    // Allowed observation gap with 15 total refs but only 14 inside observedIntervals (<15) must fail minSampleSize (thin_sample)
    const partialUndersized = evaluateBenchmark({
      spec,
      referenceSet: devReference,
      candidates: baselineFixture.candidates,
      observationWindows: {
        FR: {
          observedIntervals: [{ startUtc: '2026-12-07T09:00:00.000Z', endUtc: '2026-12-14T00:00:00.000Z' }],
        },
      },
      complianceFlags: { holdoutEvaluated: true },
    });
    assert.equal(partialUndersized.perCountry.FR.observedHours, 159);
    assert.equal(partialUndersized.perCountry.FR.thinSample, true);
    assert.equal(partialUndersized.perCountry.FR.gate.verdict, 'thin_sample');

    // Unknown-timestamp records are reported in missingTimestamps without being scored inside the window
    const unknownTsRef = { ...greekRef, id: 'ref-gr-no-ts', occurredAt: null, publishedAt: null };
    const unknownTsCand = { ...greekCand, id: 'cand-gr-no-ts', occurredAt: null, publishedAt: null, servedAt: null };
    const unknownTsResult = evaluateBenchmark({
      spec,
      referenceSet: { split: 'dev', events: [unknownTsRef] },
      candidates: [unknownTsCand],
      observationWindows: { GR: { observedHours: 168 } },
    });
    assert.equal(unknownTsResult.perCountry.GR.stageCounts.referenceEligible, 0);
    assert.equal(unknownTsResult.perCountry.GR.missingTimestamps.referenceMissing, 1);
    assert.equal(unknownTsResult.perCountry.GR.missingTimestamps.candidateMissing, 1);

    // Empty observedIntervals array means 0 observed hours (unobserved), never NaN
    const emptyIntervals = evaluateBenchmark({
      spec,
      referenceSet: devReference,
      candidates: [],
      observationWindows: { FR: { observedIntervals: [] } },
      complianceFlags: { holdoutEvaluated: true },
    });
    assert.equal(emptyIntervals.perCountry.FR.observedHours, 0);
    assert.equal(emptyIntervals.perCountry.FR.observationStatus, 'unobserved');
    assert.equal(emptyIntervals.perCountry.FR.gate.verdict, 'inconclusive_unobserved');

    // Exact 10% unobserved window (16.8h = 60,480,000 ms) is within the <=10% limit
    const exact10PctGap = evaluateBenchmark({
      spec,
      referenceSet: devReference,
      candidates: baselineFixture.candidates,
      observationWindows: {
        FR: {
          observedIntervals: [{ startUtc: '2026-12-07T16:48:00.000Z', endUtc: '2026-12-14T00:00:00.000Z' }],
        },
      },
      complianceFlags: { holdoutEvaluated: true },
    });
    assert.notEqual(exact10PctGap.perCountry.FR.gate.verdict, 'inconclusive_unobserved');

    // Compliance hard failure overrides inconclusive_unobserved when coverage is incomplete
    const hardFailUnderGap = evaluateBenchmark({
      spec,
      referenceSet: devReference,
      candidates: baselineFixture.candidates,
      observationWindows: { FR: { observedHours: 144 } },
      complianceFlags: { unverifiedPromotedAsConfirmed: true },
    });
    assert.equal(hardFailUnderGap.perCountry.FR.gate.verdict, 'fail');
    assert.ok(hardFailUnderGap.perCountry.FR.gate.reasons.includes('unverified_promoted_as_confirmed'));
  });

  it('penalizes unlocated served matches in localityAccuracy so a broken geocoder cannot pass the gate', () => {
    const eligibleFrRefs = devReference.events.filter(
      (e: { country: string; eligible: boolean }) => e.country === 'FR' && e.eligible,
    );
    assert.equal(eligibleFrRefs.length, 15);

    const brokenGeocoderCandidates = eligibleFrRefs.slice(0, 13).map(
      (ref: {
        id: string;
        country: string;
        category: string;
        occurredAt: string;
        publishedAt: string | null;
        locality: { name: string; latitude: number; longitude: number };
      }, idx: number) => ({
        id: `cand-broken-${ref.id}`,
        country: ref.country,
        category: ref.category,
        localityName: ref.locality.name,
        location: idx === 0 ? { latitude: ref.locality.latitude, longitude: ref.locality.longitude } : null,
        stage: idx === 0 ? 'mapped' : 'served',
        occurredAt: ref.occurredAt,
        publishedAt: ref.publishedAt,
        servedAt: ref.publishedAt
          ? new Date(Date.parse(ref.publishedAt) + 10 * 60_000).toISOString()
          : '2026-12-12T21:30:00.000Z',
      }),
    );

    const testSpec = structuredClone(spec);
    testSpec.minSampleSizes.wave0_france_pilot = 2;
    const holdoutCandidates = holdoutReference.events
      .filter((ref: { country: string; eligible: boolean }) => ref.country === 'FR' && ref.eligible)
      .map((ref: { id: string; locality: unknown; publishedAt: string }) => ({
        ...ref,
        id: `candidate-${ref.id}`,
        adjudicatedRefId: ref.id,
        location: ref.locality,
        stage: 'mapped',
        servedAt: ref.publishedAt,
      }));
    const passingHoldout = evaluateBenchmark({
      spec: testSpec,
      referenceSet: holdoutReference,
      candidates: holdoutCandidates,
      observationWindows: baselineFixture.observationWindows,
    }).perCountry.FR;
    assert.equal(passingHoldout.gate.verdict, 'pass');

    const devReport = evaluateBenchmark({
      spec: testSpec,
      referenceSet: devReference,
      candidates: brokenGeocoderCandidates,
      observationWindows: baselineFixture.observationWindows,
    }).perCountry.FR;

    assert.equal(devReport.recall.numerator, 13);
    assert.equal(devReport.precision.numerator, 13);
    assert.equal(devReport.localityAccuracy.numerator, 1);
    assert.equal(devReport.localityAccuracy.denominator, 13);
    assert.equal(devReport.localityAccuracy.rate, Number((1 / 13).toFixed(4)));
    assert.equal(devReport.gate.verdict, 'fail');
    assert.ok(devReport.gate.reasons.includes('locality_accuracy_below_threshold'));

    const gatedWithHoldout = evaluateCountryGate({
      spec: testSpec,
      countryReport: devReport,
      holdoutReport: passingHoldout,
    });
    assert.equal(gatedWithHoldout.verdict, 'fail');
    assert.deepEqual(gatedWithHoldout.reasons, ['locality_accuracy_below_threshold']);
  });

  it('fails closed when reversed timestamps push invalid timestamp share above maxMissingTimestampShare', () => {
    const testSpec = structuredClone(spec);
    testSpec.minSampleSizes.wave0_france_pilot = 2;
    const holdoutCandidates = holdoutReference.events
      .filter((ref: { country: string; eligible: boolean }) => ref.country === 'FR' && ref.eligible)
      .map((ref: { id: string; locality: unknown; publishedAt: string }) => ({
        ...ref,
        id: `candidate-${ref.id}`,
        adjudicatedRefId: ref.id,
        location: ref.locality,
        stage: 'mapped',
        servedAt: ref.publishedAt,
      }));
    const passingHoldout = evaluateBenchmark({
      spec: testSpec,
      referenceSet: holdoutReference,
      candidates: holdoutCandidates,
      observationWindows: baselineFixture.observationWindows,
    }).perCountry.FR;

    // 1) Pure reversed timestamps: 4 of 14 dated FR refs have servedAt < publishedAt (4/14 = 28.6% > 20%)
    //    and 0 missing timestamps; all other metrics pass.
    const datedFrRefs = devReference.events.filter(
      (e: { country: string; eligible: boolean; publishedAt: string | null }) =>
        e.country === 'FR' && e.eligible && e.publishedAt !== null,
    );
    const pureReversedCandidates = datedFrRefs.map(
      (ref: {
        id: string;
        country: string;
        category: string;
        occurredAt: string;
        publishedAt: string;
        locality: { name: string; latitude: number; longitude: number };
      }, idx: number) => ({
        id: `cand-rev-${ref.id}`,
        country: ref.country,
        category: ref.category,
        localityName: ref.locality.name,
        location: { latitude: ref.locality.latitude, longitude: ref.locality.longitude },
        stage: 'mapped',
        occurredAt: ref.occurredAt,
        publishedAt: ref.publishedAt,
        servedAt: new Date(
          Date.parse(ref.publishedAt) + (idx < 4 ? -5 * 60_000 : 10 * 60_000),
        ).toISOString(),
        adjudicatedRefId: ref.id,
      }),
    );
    const pureReversedReport = evaluateBenchmark({
      spec: testSpec,
      referenceSet: devReference,
      candidates: pureReversedCandidates,
      observationWindows: baselineFixture.observationWindows,
    }).perCountry.FR;
    assert.equal(pureReversedReport.publicationToApiDelayMs.missingTimestampCount, 0);
    assert.equal(pureReversedReport.publicationToApiDelayMs.reversedTimestampCount, 4);
    const pureReversedGate = evaluateCountryGate({
      spec: testSpec,
      countryReport: pureReversedReport,
      holdoutReport: passingHoldout,
    });
    assert.equal(pureReversedGate.verdict, 'fail');
    assert.ok(pureReversedGate.reasons.includes('invalid_timestamp_share_exceeds_limit'));
    assert.ok(!pureReversedGate.reasons.includes('missing_timestamp_share_exceeds_limit'));

    // 2) Dilution attempt: 3 missing (3/15 = 20%, right at limit) + 2 reversed -> combined 5/15 = 33.3% > 20%
    const eligibleFrRefs = devReference.events.filter(
      (e: { country: string; eligible: boolean }) => e.country === 'FR' && e.eligible,
    );
    const dilutedCandidates = eligibleFrRefs.map(
      (ref: {
        id: string;
        country: string;
        category: string;
        occurredAt: string;
        publishedAt: string | null;
        locality: { name: string; latitude: number; longitude: number };
      }, idx: number) => {
        let servedAt: string | null;
        if (idx < 2) {
          servedAt = null; // plus ref-fr-13 (publishedAt: null) => 3 missing total
        } else if (idx < 4 && ref.publishedAt) {
          servedAt = new Date(Date.parse(ref.publishedAt) - 5 * 60_000).toISOString();
        } else {
          servedAt = ref.publishedAt
            ? new Date(Date.parse(ref.publishedAt) + 10 * 60_000).toISOString()
            : '2026-12-12T21:30:00.000Z';
        }
        return {
          id: `cand-dilute-${ref.id}`,
          country: ref.country,
          category: ref.category,
          localityName: ref.locality.name,
          location: { latitude: ref.locality.latitude, longitude: ref.locality.longitude },
          stage: 'mapped',
          occurredAt: ref.occurredAt,
          publishedAt: ref.publishedAt,
          servedAt,
          adjudicatedRefId: ref.id,
        };
      },
    );
    const dilutedReport = evaluateBenchmark({
      spec: testSpec,
      referenceSet: devReference,
      candidates: dilutedCandidates,
      observationWindows: baselineFixture.observationWindows,
    }).perCountry.FR;
    assert.equal(dilutedReport.publicationToApiDelayMs.missingTimestampCount, 3);
    assert.equal(dilutedReport.publicationToApiDelayMs.reversedTimestampCount, 2);
    const dilutedGate = evaluateCountryGate({
      spec: testSpec,
      countryReport: dilutedReport,
      holdoutReport: passingHoldout,
    });
    assert.equal(dilutedGate.verdict, 'fail');
    assert.ok(dilutedGate.reasons.includes('invalid_timestamp_share_exceeds_limit'));
  });

  it('enforces maxTimeDeltaMs on servedAt-only candidates in matchCandidateToReference', () => {
    const ref = devReference.events[0]; // ref-fr-01, occurredAt 2026-12-07T07:15:00.000Z
    const staleServedOnly = {
      id: 'cand-served-only-stale',
      country: ref.country,
      category: ref.category,
      localityName: ref.locality.name,
      location: { latitude: ref.locality.latitude, longitude: ref.locality.longitude },
      occurredAt: null,
      publishedAt: null,
      servedAt: '2026-12-08T08:15:00.000Z', // 25 hours after ref.occurredAt (> 24h)
      stage: 'mapped',
    };
    assert.equal(matchCandidateToReference(staleServedOnly, [ref], spec.matchingRules), null);
    assert.equal(
      matchCandidateToReference({ ...staleServedOnly, adjudicatedRefId: ref.id }, [ref], spec.matchingRules),
      null,
    );

    const freshServedOnly = {
      ...staleServedOnly,
      id: 'cand-served-only-fresh',
      servedAt: '2026-12-07T09:15:00.000Z', // 2 hours after ref.occurredAt (<= 24h)
    };
    assert.equal(matchCandidateToReference(freshServedOnly, [ref], spec.matchingRules)?.id, ref.id);
  });
});
