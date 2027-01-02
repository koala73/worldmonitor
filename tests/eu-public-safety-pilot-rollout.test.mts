import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, it } from 'node:test';

import { evaluateBenchmark, parseTimestampMs } from '../scripts/lib/eu-public-safety-benchmark.mjs';
import {
  adaptProductionIncidentToBenchmarkCandidate,
  analyzeCountryDiagnostics,
  evaluatePilotDecision,
  scanForDisallowedEvidence,
  validateHoldoutSeparation,
  verifyRecoveryScenarios,
} from '../scripts/lib/eu-public-safety-pilot.mjs';
import {
  checkFranceRegression,
  deduplicateCrossBorderIncidents,
  EU27_CANONICAL_CODES,
  EU27_REMAINING_CODES,
  evaluatePerCountryGates,
  queryEuIncidents,
  resolveLocalPlaceAlias,
  rollbackCountry,
  stageCountryActivation,
  validateEu27Registry,
  WAVE2_EXPANSION_CODES,
} from '../scripts/lib/eu-public-safety-rollout.mjs';

const spec = JSON.parse(
  readFileSync(new URL('./fixtures/eu-public-safety-benchmark/benchmark-spec.json', import.meta.url), 'utf8'),
);
const devReference = JSON.parse(
  readFileSync(new URL('./fixtures/eu-public-safety-benchmark/reference-events.json', import.meta.url), 'utf8'),
);
const thinHoldoutReference = JSON.parse(
  readFileSync(new URL('./fixtures/eu-public-safety-benchmark/holdout-events.json', import.meta.url), 'utf8'),
);
const baselineFixture = JSON.parse(
  readFileSync(new URL('./fixtures/eu-public-safety-benchmark/baseline-candidates.json', import.meta.url), 'utf8'),
);
const pilotFixture = JSON.parse(
  readFileSync(new URL('./fixtures/eu-public-safety-rollout/france-pilot-fixture.json', import.meta.url), 'utf8'),
);
const registry = JSON.parse(
  readFileSync(new URL('./fixtures/eu-public-safety-rollout/eu27-rollout-registry.json', import.meta.url), 'utf8'),
);

describe('France public safety pilot validation harness (#12543)', () => {
  it('evaluates baseline vs candidate on matched dev and holdout splits and keeps pre-deploy synthetic rollout inconclusive', () => {
    const result = evaluatePilotDecision({
      spec,
      country: 'FR',
      devReferenceSet: devReference,
      holdoutReferenceSet: pilotFixture.holdoutReferenceSet,
      baselineCandidates: baselineFixture.candidates,
      candidateCandidates: pilotFixture.candidateDevCandidates,
      baselineHoldoutCandidates: pilotFixture.baselineHoldoutCandidates,
      candidateHoldoutCandidates: pilotFixture.candidateHoldoutCandidates,
      observationWindows: pilotFixture.observationWindows,
      evidenceMode: 'synthetic_fixture',
      evidenceSlots: pilotFixture.evidenceSlots,
      recoveryScenarios: pilotFixture.recoveryScenarios,
      sourceHealth: pilotFixture.sourceHealth,
      costMetrics: pilotFixture.costMetrics,
    });

    assert.equal(result.holdoutSeparation.clean, true);
    assert.equal(result.candidate.dev.recall.numerator, 13);
    assert.equal(result.candidate.dev.recall.denominator, 15);
    assert.equal(result.candidate.dev.gate.verdict, 'pass');
    assert.equal(result.candidate.holdout.recall.numerator, 13);
    assert.equal(result.candidate.holdout.recall.denominator, 15);
    assert.equal(result.candidate.holdout.gate.verdict, 'pass');

    assert.ok(result.matchedInputDelta.dev.recall! > 0, 'candidate improves recall over baseline on dev');
    assert.ok(result.matchedInputDelta.holdout.recall! > 0, 'candidate improves recall over baseline on holdout');

    assert.equal(result.pipelineDecision.decision, 'go');
    assert.equal(result.productionRolloutDecision.decision, 'inconclusive');
    assert.equal(result.productionRolloutDecision.widerRolloutAllowed, false);
    assert.ok(result.productionRolloutDecision.reasons.includes('pre_deploy_synthetic_evidence_only'));
    assert.ok(result.productionRolloutDecision.reasons.includes('pending_live_evidence:deploymentVersion'));
    assert.ok(result.productionRolloutDecision.reasons.includes('pending_live_evidence:scheduledRuns'));
    assert.ok(result.productionRolloutDecision.reasons.includes('pending_live_evidence:consumerOutput'));
    assert.equal(result.sanitization.sanitized, true);
  });

  beforeEach((t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-15T00:00:00Z') });
  });

  const VERIFIED_LIVE_EVIDENCE_SLOTS = {
    deploymentVersion: { status: 'verified', releaseSha: 'abc1234', deployedAtUtc: '2026-12-07T00:00:00.000Z' },
    scheduledRuns: { status: 'verified', completedRuns: 2016, windowUtc: '2026-12-07/2026-12-14' },
    consumerOutput: { status: 'verified', apiVerified: true, webhookVerified: true, mapRenderVerified: true },
  };

  const livePilot = {
    spec,
    country: 'FR',
    devReferenceSet: devReference,
    holdoutReferenceSet: pilotFixture.holdoutReferenceSet,
    baselineCandidates: baselineFixture.candidates,
    candidateCandidates: pilotFixture.candidateDevCandidates,
    baselineHoldoutCandidates: pilotFixture.baselineHoldoutCandidates,
    candidateHoldoutCandidates: pilotFixture.candidateHoldoutCandidates,
    observationWindows: pilotFixture.observationWindows,
    evidenceMode: 'live_production',
    evidenceSlots: VERIFIED_LIVE_EVIDENCE_SLOTS,
    recoveryScenarios: pilotFixture.recoveryScenarios,
    sourceHealth: pilotFixture.sourceHealth,
    costMetrics: pilotFixture.costMetrics,
  };

  it('requires a complete scored UTC week after deployment', () => {
    for (const change of [
      { completedRuns: 1 },
      { windowUtc: '2026-12-07/2026-12-08' },
      { windowUtc: '2026-12-01/2026-12-08' },
      { windowUtc: '2026-12-08/2026-12-15' },
      { windowUtc: 'invalid' },
      { deployedAtUtc: '2026-12-07T00:00:01Z' },
      { deployedAtUtc: '2026-02-30T00:00:00Z' },
      { deployedAtUtc: 'invalid' },
    ]) {
      const evidenceSlots = structuredClone(VERIFIED_LIVE_EVIDENCE_SLOTS);
      Object.assign('deployedAtUtc' in change ? evidenceSlots.deploymentVersion : evidenceSlots.scheduledRuns, change);
      const result = evaluatePilotDecision({ ...livePilot, evidenceSlots });
      assert.equal(result.productionRolloutDecision.widerRolloutAllowed, false, JSON.stringify(change));
    }
    for (const key of ['observationWindows', 'holdoutObservationWindows']) {
      const result = evaluatePilotDecision({ ...livePilot, [key]: { FR: { observedHours: 167 } } });
      assert.equal(result.evidenceSlots.allVerified, false);
    }
  });

  it('requires incident IDs on both sides of each recovery probe', () => {
    for (const [index, key] of [[0, 'expectedRecoveredIncidentIds'], [0, 'servedIncidentIds'],
      [1, 'publishedDuringDisconnectIds'], [1, 'replayedIncidentIds']] as const) {
      for (const value of [undefined, [], [' '], 'invalid']) {
        const scenarios = structuredClone(pilotFixture.recoveryScenarios);
        const target = key === 'servedIncidentIds' ? scenarios[index].afterRecovery : scenarios[index];
        target[key] = value;
        assert.deepEqual(verifyRecoveryScenarios(scenarios).failedTypes, [scenarios[index].type], key);
      }
    }
  });

  it('rejects relabeled events, explicit holdout vetoes and blank recovery cursors', () => {
    const copy = { ...devReference.events[0], id: 'changed', adjudicatedMatchIds: [] };
    const holdout = { split: 'holdout', events: [copy] };
    assert.equal(validateHoldoutSeparation(devReference, holdout).clean, false);
    const reworded = { ...copy, impact: copy.impact.replace('90 minutes', 'ninety minutes') };
    assert.notEqual(reworded.impact, copy.impact);
    assert.equal(validateHoldoutSeparation(devReference, { split: 'holdout', events: [reworded] }).clean, false);
    for (const missing of ['source', 'publishedAt']) {
      const incomplete = { ...reworded, [missing]: null };
      assert.equal(validateHoldoutSeparation(devReference, { split: 'holdout', events: [incomplete] }).clean, false, missing);
    }
    const distinctCoords = {
      ...copy,
      locality: { ...copy.locality, latitude: copy.locality.latitude + 1, longitude: copy.locality.longitude + 1 },
    };
    assert.equal(validateHoldoutSeparation(devReference, { split: 'holdout', events: [distinctCoords] }).clean, true);
    copy.occurredAt = '2026-12-08T07:15:00Z';
    assert.equal(validateHoldoutSeparation(devReference, holdout).clean, true);
    const veto = evaluatePilotDecision({ ...livePilot, complianceFlags: { holdoutEvaluated: false } });
    assert.notEqual(veto.productionRolloutDecision.decision, 'go');
    const baseline = evaluatePilotDecision({ ...livePilot, baselineCandidates: livePilot.candidateCandidates,
      baselineHoldoutCandidates: livePilot.candidateHoldoutCandidates });
    assert.equal(baseline.baseline.dev.gate.verdict, 'pass');
    const scenarios = structuredClone(livePilot.recoveryScenarios);
    scenarios[1].syncCursorUsed = '  ';
    assert.equal(verifyRecoveryScenarios(scenarios).passed, false);
  });

  it('bounds timestamps and compares the actual pin distance before rounding', () => {
    const candidate = adaptProductionIncidentToBenchmarkCandidate({
      occurredAt: '2026-11-31T00:00:00Z', publishedAt: 8640000000000001, servedAt: 8640000000000000,
    });
    assert.equal(candidate.occurredAt, null);
    assert.equal(candidate.publishedAt, null);
    assert.ok(candidate.servedAt);
    assert.equal(parseTimestampMs(candidate.servedAt), 8640000000000000);
    assert.equal(parseTimestampMs('+275760-02-30T00:00:00.000Z'), null);
    assert.equal(parseTimestampMs('+002026-12-07T08:00:00.000Z'), Date.parse('2026-12-07T08:00:00Z'));
    assert.equal(parseTimestampMs('+002026-02-29T08:00:00Z'), null);
    assert.equal(parseTimestampMs('+002024-02-29'), Date.parse('2024-02-29'));
    const location = { ...devReference.events[0].locality };
    location.latitude += 25.004 * 180 / (Math.PI * 6371);
    const diag = analyzeCountryDiagnostics({ spec, referenceSet: devReference, country: 'FR',
      candidates: [{ ...pilotFixture.candidateDevCandidates[0], location }] });
    assert.equal(diag.falsePrecisePins[0].distanceKm, 25);
  });

  it('suppresses sensitive member names and invalid registry values', () => {
    const name = 'person@example.org';
    const result = evaluatePilotDecision({ ...livePilot, sourceHealth: { [name]: 1 } });
    assert.equal(result.sanitization.sanitized, false);
    assert.ok(!JSON.stringify(result).includes(name));
    const bad = structuredClone(registry);
    bad.countries[0].sources.push(null);
    assert.ok(validateEu27Registry(bad, spec).errors.some((msg: string) => msg.includes('invalid source row')));
    bad.countries[0].sources[0].licensingStatus = name;
    const validation = validateEu27Registry(bad, spec);
    assert.equal(validation.valid, false);
    assert.ok(!JSON.stringify(validation.errors).includes(name));
  });

  it('requires a distinct passing holdout and the France production decision before any activation', () => {
    const liveRegistry = structuredClone(registry);
    for (const record of liveRegistry.countries) {
      record.verification.liveEvidence = {
        deploymentVersion: 'abc1234', deployedAtUtc: spec.window.startUtc,
        sevenDayWindowUtc: '2026-12-07/2026-12-14', liveGateVerdict: 'pass',
        scheduledIngestion: 'verified', apiDelivery: 'verified', webhookDelivery: 'verified',
      };
    }
    const benchmarkReport = evaluateBenchmark({
      spec, referenceSet: devReference, candidates: pilotFixture.candidateDevCandidates,
      observationWindows: pilotFixture.observationWindows,
    });
    const holdoutBenchmarkReport = evaluateBenchmark({
      spec, referenceSet: pilotFixture.holdoutReferenceSet, candidates: pilotFixture.candidateHoldoutCandidates,
      observationWindows: pilotFixture.observationWindows,
    });
    for (const report of [benchmarkReport, holdoutBenchmarkReport]) {
      report.perCountry.NL = { ...report.perCountry.FR, country: 'NL', wave: 1, minSampleSize: 10 };
      report.perCountry.DE = { ...report.perCountry.FR, country: 'DE', wave: 1, minSampleSize: 10 };
    }
    const input = {
      spec, registry: liveRegistry, benchmarkReport, holdoutBenchmarkReport, evidenceMode: 'live_production',
      complianceByCountry: { FR: { holdoutEvaluated: true } },
      franceProductionDecision: evaluatePilotDecision(livePilot).productionRolloutDecision,
      franceBaselineReport: evaluatePilotDecision(livePilot).baseline.dev,
    };
    const flags = { gateVerdict: 'pass', liveEvidenceVerified: true, francePilotPassed: true };
    assert.equal(stageCountryActivation(registry, 'DE', 'active', flags).allowed, false);
    assert.equal(stageCountryActivation(registry, 'DE', 'active', input).allowed, false);
    for (const change of [{ deploymentVersion: '' }, { sevenDayWindowUtc: null },
      { deployedAtUtc: spec.window.endUtc }, { liveGateVerdict: 'pending_post_deploy' }]) {
      const partial = structuredClone(liveRegistry);
      Object.assign(partial.countries.find((row: {country: string}) => row.country === 'DE').verification.liveEvidence, change);
      assert.equal(stageCountryActivation(partial, 'DE', 'active', input).allowed, false);
    }
    const activatedDe = stageCountryActivation(liveRegistry, 'DE', 'active', input);
    assert.equal(activatedDe.allowed, true);
    const activatedNl = stageCountryActivation(activatedDe.updatedRegistry, 'NL', 'active', input);
    assert.equal(activatedNl.allowed, true);
    const afterRollback = rollbackCountry(activatedNl.updatedRegistry, 'DE', 'de_provider_latency_spike');
    const deState = afterRollback.countries.find((c: { country: string }) => c.country === 'DE');
    const nlState = afterRollback.countries.find((c: { country: string }) => c.country === 'NL');
    const frState = afterRollback.countries.find((c: { country: string }) => c.country === 'FR');
    assert.equal(deState.activation.state, 'rolled_back');
    assert.equal(deState.activation.lastRollbackReason, 'de_provider_latency_spike');
    assert.equal(nlState.activation.state, 'active');
    assert.equal(frState.activation.state, 'pilot');
    const query = queryEuIncidents({ registry: afterRollback, acceptedOnly: true,
      incidents: [{ id: 'de', country: 'DE' }, { id: 'nl', country: 'NL' }],
      countryHealth: { DE: { status: 'failed_or_unavailable' } } });
    assert.deepEqual(query.items.map((row: {id: string}) => row.id), ['nl']);
    assert.equal(query.coverage.degradedCountries[0].country, 'DE');
    const allowed = evaluatePerCountryGates(input);
    assert.equal(allowed.perCountry.DE.recommendedAction, 'activate');
    const recoveryScenarios = structuredClone(pilotFixture.recoveryScenarios);
    recoveryScenarios[1].replayedIncidentIds.pop();
    const rollback = evaluatePilotDecision({ ...livePilot, activeDeployment: true, recoveryScenarios });
    assert.equal(rollback.productionRolloutDecision.decision, 'rollback');
    const failing = structuredClone(holdoutBenchmarkReport);
    failing.perCountry.FR.recall.rate = 0;
    for (const change of [
      { benchmarkReport: holdoutBenchmarkReport },
      { holdoutBenchmarkReport: benchmarkReport },
      { holdoutBenchmarkReport: { ...benchmarkReport, split: 'holdout' } },
      { holdoutBenchmarkReport: null },
      { holdoutBenchmarkReport: failing },
      { franceProductionDecision: undefined },
      { franceProductionDecision: rollback.productionRolloutDecision },
    ]) {
      const result = evaluatePerCountryGates({ ...input, ...change });
      assert.equal(result.widerActivationBlocked, true);
      for (const code of ['FR', 'DE']) {
        assert.equal(result.perCountry[code].publicCoverageMetadataUpdateAllowed, false);
        assert.notEqual(result.perCountry[code].recommendedAction, 'activate');
      }
    }
  });

  it('allows later-week country activation when France was verified in an earlier completed week', (t) => {
    const shiftIso = (iso: string, days: number) => new Date(Date.parse(iso) + days * 86_400_000).toISOString();
    const shiftEvents = <T extends Record<string, unknown>>(rows: T[], days: number): T[] =>
      rows.map((row) => ({
        ...row,
        ...(typeof row.occurredAt === 'string' ? { occurredAt: shiftIso(row.occurredAt, days) } : {}),
        ...(typeof row.publishedAt === 'string' ? { publishedAt: shiftIso(row.publishedAt, days) } : {}),
        ...(typeof row.servedAt === 'string' ? { servedAt: shiftIso(row.servedAt, days) } : {}),
      }));

    const week2Spec = {
      ...spec,
      window: {
        ...spec.window,
        startUtc: '2026-12-14T00:00:00.000Z',
        endUtc: '2026-12-21T00:00:00.000Z',
      },
    };
    const week2DevReport = evaluateBenchmark({
      spec: week2Spec,
      referenceSet: { ...devReference, events: shiftEvents(devReference.events, 7) },
      candidates: shiftEvents(pilotFixture.candidateDevCandidates, 7),
      observationWindows: pilotFixture.observationWindows,
    });
    const week2HoldoutReport = evaluateBenchmark({
      spec: week2Spec,
      referenceSet: { ...pilotFixture.holdoutReferenceSet, events: shiftEvents(pilotFixture.holdoutReferenceSet.events, 7) },
      candidates: shiftEvents(pilotFixture.candidateHoldoutCandidates, 7),
      observationWindows: pilotFixture.observationWindows,
    });
    for (const report of [week2DevReport, week2HoldoutReport]) {
      report.perCountry.DE = { ...report.perCountry.FR, country: 'DE', wave: 1, minSampleSize: 10 };
    }

    const week1PilotDecision = evaluatePilotDecision(livePilot).productionRolloutDecision;
    t.mock.timers.setTime(Date.parse('2026-12-22T00:00:00Z'));

    const liveRegistry = structuredClone(registry);
    const frRecord = liveRegistry.countries.find((row: { country: string }) => row.country === 'FR');
    frRecord.verification.liveEvidence = {
      deploymentVersion: 'abc1234',
      deployedAtUtc: '2026-12-07T00:00:00.000Z',
      sevenDayWindowUtc: '2026-12-07/2026-12-14',
      liveGateVerdict: 'pass',
      scheduledIngestion: 'verified',
      apiDelivery: 'verified',
      webhookDelivery: 'verified',
    };
    const deRecord = liveRegistry.countries.find((row: { country: string }) => row.country === 'DE');
    deRecord.verification.liveEvidence = {
      deploymentVersion: 'def5678',
      deployedAtUtc: '2026-12-14T00:00:00.000Z',
      sevenDayWindowUtc: '2026-12-14/2026-12-21',
      liveGateVerdict: 'pass',
      scheduledIngestion: 'verified',
      apiDelivery: 'verified',
      webhookDelivery: 'verified',
    };

    const week2Input = {
      spec: week2Spec,
      registry: liveRegistry,
      benchmarkReport: week2DevReport,
      holdoutBenchmarkReport: week2HoldoutReport,
      evidenceMode: 'live_production',
      franceProductionDecision: week1PilotDecision,
      franceBaselineReport: evaluateBenchmark({
        spec: week2Spec,
        referenceSet: { ...devReference, events: shiftEvents(devReference.events, 7) },
        candidates: shiftEvents(baselineFixture.candidates, 7),
        observationWindows: pilotFixture.observationWindows,
      }).perCountry.FR,
    };

    const evaluated = evaluatePerCountryGates(week2Input);
    assert.equal(evaluated.widerActivationBlocked, false);
    assert.equal(evaluated.perCountry.FR.liveDeliveryVerified, true);
    assert.equal(evaluated.perCountry.DE.recommendedAction, 'activate');
    assert.equal(stageCountryActivation(liveRegistry, 'DE', 'active', week2Input).allowed, true);

    const baseline = week2Input.franceBaselineReport;
    const reordered = {
      ...baseline,
      referenceIds: [...baseline.referenceIds].reverse(),
      referenceIdentities: [...baseline.referenceIdentities].reverse(),
      scoringIdentities: [...baseline.scoringIdentities].reverse(),
    };
    assert.equal(checkFranceRegression({ baselineFrReport: reordered, currentFrReport: week2DevReport.perCountry.FR }).evaluated, true);
    const changedEvents = shiftEvents(devReference.events, 7);
    changedEvents[0] = { ...changedEvents[0], adjudicatedMatchIds: ['different'] };
    const relabeled = evaluateBenchmark({
      spec: week2Spec, referenceSet: { ...devReference, events: changedEvents },
      candidates: shiftEvents(baselineFixture.candidates, 7), observationWindows: pilotFixture.observationWindows,
    }).perCountry.FR;
    for (const franceBaselineReport of [
      { ...baseline, referenceIds: ['replacement', ...baseline.referenceIds.slice(1)] },
      { ...baseline, referenceIds: [...baseline.referenceIds].reverse() },
      relabeled,
      undefined,
      evaluatePilotDecision(livePilot).baseline.dev,
      { ...week2Input.franceBaselineReport, precision: { rate: null } },
    ]) {
      const incomplete = { ...week2Input, franceBaselineReport };
      const blocked = evaluatePerCountryGates(incomplete);
      assert.equal(blocked.widerActivationBlocked, true);
      assert.equal(blocked.franceRegression.evaluated, false);
      assert.equal(blocked.perCountry.DE.publicCoverageMetadataUpdateAllowed, false);
      assert.equal(stageCountryActivation(liveRegistry, 'DE', 'active', incomplete).allowed, false);
    }

    const staleDe = structuredClone(liveRegistry);
    staleDe.countries.find((row: { country: string }) => row.country === 'DE').verification.liveEvidence.sevenDayWindowUtc =
      '2026-12-07/2026-12-14';
    assert.equal(stageCountryActivation(staleDe, 'DE', 'active', week2Input).allowed, false);

    const futureFr = structuredClone(liveRegistry);
    futureFr.countries.find((row: { country: string }) => row.country === 'FR').verification.liveEvidence.sevenDayWindowUtc =
      '2026-12-21/2026-12-28';
    assert.equal(evaluatePerCountryGates({ ...week2Input, registry: futureFr }).widerActivationBlocked, true);

    const mismatchedFrRelease = structuredClone(liveRegistry);
    mismatchedFrRelease.countries.find((row: { country: string }) => row.country === 'FR').verification.liveEvidence.deploymentVersion =
      'different-release';
    assert.equal(evaluatePerCountryGates({ ...week2Input, registry: mismatchedFrRelease }).widerActivationBlocked, true);

    const wrongWaveDev = structuredClone(week2DevReport);
    const wrongWaveHoldout = structuredClone(week2HoldoutReport);
    wrongWaveDev.perCountry.DE.wave = 3;
    wrongWaveHoldout.perCountry.DE.wave = 3;
    assert.equal(
      stageCountryActivation(liveRegistry, 'DE', 'active', {
        ...week2Input,
        benchmarkReport: wrongWaveDev,
        holdoutBenchmarkReport: wrongWaveHoldout,
      }).allowed,
      false,
    );

    const sharedMatchHoldout = structuredClone(week2HoldoutReport);
    sharedMatchHoldout.perCountry.DE.adjudicatedMatchIds = [week2DevReport.perCountry.DE.adjudicatedMatchIds[0] ?? 'shared-match'];
    const sharedMatchDev = structuredClone(week2DevReport);
    sharedMatchDev.perCountry.DE.adjudicatedMatchIds = ['shared-match'];
    sharedMatchHoldout.perCountry.DE.adjudicatedMatchIds = ['shared-match'];
    const contaminatedGate = evaluatePerCountryGates({
      ...week2Input,
      benchmarkReport: sharedMatchDev,
      holdoutBenchmarkReport: sharedMatchHoldout,
    });
    assert.ok(contaminatedGate.perCountry.DE.devGate.reasons.includes('holdout_set_contaminated'));

    const dateOnlySpec = {
      ...week2Spec,
      window: { ...week2Spec.window, startUtc: '2026-12-14', endUtc: '2026-12-21' },
    };
    const dateOnlyDev = structuredClone(week2DevReport);
    const dateOnlyHoldout = structuredClone(week2HoldoutReport);
    for (const r of [dateOnlyDev, dateOnlyHoldout]) {
      for (const code of ['FR', 'DE']) {
        r.perCountry[code].windowStartUtc = '2026-12-14';
        r.perCountry[code].windowEndUtc = '2026-12-21';
      }
    }
    const dateOnlyEval = evaluatePerCountryGates({
      ...week2Input,
      spec: dateOnlySpec,
      benchmarkReport: dateOnlyDev,
      holdoutBenchmarkReport: dateOnlyHoldout,
    });
    assert.equal(dateOnlyEval.perCountry.DE.recommendedAction, 'activate');
  });

  it('reaches production go only when live_production mode and all three separate evidence slots are verified', () => {
    const result = evaluatePilotDecision(livePilot);

    assert.equal(result.pipelineDecision.decision, 'go');
    assert.equal(result.productionRolloutDecision.decision, 'go');
    assert.equal(result.productionRolloutDecision.widerRolloutAllowed, true);
    assert.deepEqual(result.productionRolloutDecision.reasons, []);

    const contradictoryEvidence = evaluatePilotDecision({
      spec,
      country: 'FR',
      devReferenceSet: devReference,
      holdoutReferenceSet: pilotFixture.holdoutReferenceSet,
      baselineCandidates: baselineFixture.candidates,
      candidateCandidates: pilotFixture.candidateDevCandidates,
      baselineHoldoutCandidates: pilotFixture.baselineHoldoutCandidates,
      candidateHoldoutCandidates: pilotFixture.candidateHoldoutCandidates,
      observationWindows: pilotFixture.observationWindows,
      evidenceMode: 'live_production',
      evidenceSlots: {
        deploymentVersion: { status: 'verified', releaseSha: null, deployedAtUtc: null },
        scheduledRuns: { status: 'verified', completedRuns: 0, windowUtc: null },
        consumerOutput: { status: 'verified', apiVerified: true, webhookVerified: false, mapRenderVerified: false },
      },
      recoveryScenarios: pilotFixture.recoveryScenarios,
      sourceHealth: pilotFixture.sourceHealth,
      costMetrics: pilotFixture.costMetrics,
    });

    assert.equal(contradictoryEvidence.evidenceSlots.allVerified, false);
    assert.equal(contradictoryEvidence.evidenceSlots.hasFailure, true);
    assert.deepEqual(contradictoryEvidence.evidenceSlots.failedSlots, [
      'deploymentVersion',
      'scheduledRuns',
      'consumerOutput',
    ]);
    assert.equal(contradictoryEvidence.productionRolloutDecision.decision, 'hold');
    assert.equal(contradictoryEvidence.productionRolloutDecision.widerRolloutAllowed, false);
  });

  it('marks insufficient holdout samples as inconclusive', () => {
    const result = evaluatePilotDecision({
      spec,
      country: 'FR',
      devReferenceSet: devReference,
      holdoutReferenceSet: thinHoldoutReference,
      baselineCandidates: baselineFixture.candidates,
      candidateCandidates: pilotFixture.candidateDevCandidates,
      baselineHoldoutCandidates: [],
      candidateHoldoutCandidates: [],
      observationWindows: pilotFixture.observationWindows,
      evidenceMode: 'live_production',
      evidenceSlots: VERIFIED_LIVE_EVIDENCE_SLOTS,
      recoveryScenarios: pilotFixture.recoveryScenarios,
    });

    assert.equal(result.candidate.holdout.gate.verdict, 'thin_sample');
    assert.equal(result.pipelineDecision.decision, 'inconclusive');
    assert.equal(result.productionRolloutDecision.decision, 'inconclusive');
    assert.equal(result.productionRolloutDecision.widerRolloutAllowed, false);
  });

  it('returns hold when frozen thresholds miss without regression and rollback on holdout contamination or baseline regression', () => {
    const contaminatedHoldout = {
      ...pilotFixture.holdoutReferenceSet,
      events: [...pilotFixture.holdoutReferenceSet.events, devReference.events[0]],
    };
    const sep = validateHoldoutSeparation(devReference, contaminatedHoldout);
    assert.equal(sep.clean, false);
    assert.deepEqual(sep.overlappingEventIds, ['ref-fr-01']);

    const contaminatedResult = evaluatePilotDecision({
      spec,
      country: 'FR',
      devReferenceSet: devReference,
      holdoutReferenceSet: contaminatedHoldout,
      baselineCandidates: baselineFixture.candidates,
      candidateCandidates: pilotFixture.candidateDevCandidates,
      baselineHoldoutCandidates: pilotFixture.baselineHoldoutCandidates,
      candidateHoldoutCandidates: pilotFixture.candidateHoldoutCandidates,
      observationWindows: pilotFixture.observationWindows,
      evidenceMode: 'live_production',
      evidenceSlots: VERIFIED_LIVE_EVIDENCE_SLOTS,
      recoveryScenarios: pilotFixture.recoveryScenarios,
    });
    assert.equal(contaminatedResult.pipelineDecision.decision, 'rollback');
    assert.equal(contaminatedResult.productionRolloutDecision.decision, 'rollback');
    assert.ok(contaminatedResult.pipelineDecision.reasons.includes('holdout_set_contaminated'));

    const regressedResult = evaluatePilotDecision({
      spec,
      country: 'FR',
      devReferenceSet: devReference,
      holdoutReferenceSet: pilotFixture.holdoutReferenceSet,
      baselineCandidates: baselineFixture.candidates,
      candidateCandidates: pilotFixture.candidateDevCandidates.slice(0, 6),
      baselineHoldoutCandidates: pilotFixture.baselineHoldoutCandidates,
      candidateHoldoutCandidates: pilotFixture.candidateHoldoutCandidates,
      observationWindows: pilotFixture.observationWindows,
      evidenceMode: 'live_production',
      evidenceSlots: VERIFIED_LIVE_EVIDENCE_SLOTS,
      recoveryScenarios: pilotFixture.recoveryScenarios,
    });
    assert.equal(regressedResult.pipelineDecision.decision, 'rollback');
    assert.ok(regressedResult.pipelineDecision.reasons.includes('dev_recall_regressed_vs_baseline'));

    const holdoutMissedResult = evaluatePilotDecision({
      spec,
      country: 'FR',
      devReferenceSet: devReference,
      holdoutReferenceSet: pilotFixture.holdoutReferenceSet,
      baselineCandidates: baselineFixture.candidates,
      candidateCandidates: pilotFixture.candidateDevCandidates,
      baselineHoldoutCandidates: pilotFixture.baselineHoldoutCandidates,
      candidateHoldoutCandidates: pilotFixture.baselineHoldoutCandidates,
      observationWindows: pilotFixture.observationWindows,
      evidenceMode: 'live_production',
      evidenceSlots: VERIFIED_LIVE_EVIDENCE_SLOTS,
      recoveryScenarios: pilotFixture.recoveryScenarios,
    });
    assert.equal(holdoutMissedResult.pipelineDecision.decision, 'hold');
    assert.equal(holdoutMissedResult.productionRolloutDecision.decision, 'hold');
    assert.equal(holdoutMissedResult.productionRolloutDecision.widerRolloutAllowed, false);
  });

  it('reports missed high-impact events, false precise pins, false merges, exclusions, recovery failures, and PII leaks', () => {
    const diag = analyzeCountryDiagnostics({
      spec,
      referenceSet: devReference,
      candidates: [
        ...baselineFixture.candidates.filter((c: { country: string }) => c.country === 'FR'),
        {
          id: 'cand-false-merge',
          incidentId: 'inc-merged-bad',
          country: 'FR',
          localityName: 'Paris',
          location: { latitude: 48.8809, longitude: 2.3553 },
          locationPrecision: 'point',
          category: 'evacuation',
          occurredAt: '2026-12-07T07:15:00.000Z',
          publishedAt: '2026-12-07T07:25:00.000Z',
          servedAt: '2026-12-07T07:45:00.000Z',
          stage: 'mapped',
          adjudicatedRefId: 'ref-fr-01',
          mergedRefIds: ['ref-fr-02'],
        },
      ],
      country: 'FR',
    });

    assert.ok(diag.missedHighImpactEvents.length > 0, 'records missed high-impact events');
    assert.ok(diag.exclusions.negativeReferenceIds.length === 3, 'records excluded negative reference events');
    assert.equal(diag.falsePrecisePins.length, 1, 'flags Paris-pinned Lille incident as false precise pin');
    assert.equal(diag.falsePrecisePins[0].refId, 'ref-fr-05');
    assert.equal(diag.falseMerges.length, 1, 'flags distinct reference events collapsed onto one incidentId');
    assert.deepEqual(diag.falseMerges[0].mergedRefIds, ['ref-fr-01', 'ref-fr-02']);

    const badRecovery = verifyRecoveryScenarios([
      {
        id: 'bad-outage',
        type: 'provider_outage',
        duringOutage: { readStatus: 'valid_empty', distinguishedFromEmpty: false },
        afterRecovery: { readStatus: 'ok', servedIncidentIds: [] },
        expectedRecoveredIncidentIds: ['cand-fr-01-fr'],
      },
      {
        id: 'bad-disconnect',
        type: 'client_disconnect',
        syncCursorUsed: '',
        publishedDuringDisconnectIds: ['a', 'b'],
        replayedIncidentIds: ['a', 'a'],
      },
    ]);
    assert.equal(badRecovery.passed, false);
    assert.deepEqual(badRecovery.failedTypes.sort(), ['client_disconnect', 'provider_outage']);

    const leakCheck = scanForDisallowedEvidence({
      customerId: 'cust_12345',
      note: 'contact ops@example.com with sk_live_abcdef123456',
    });
    assert.equal(leakCheck.sanitized, false);
    assert.ok(leakCheck.violations.length >= 2);

    const wmKeyHex = '0123456789abcdef0123456789abcdef01234567';
    for (const credential of [
      `wm_${wmKeyHex}`,
      `wme_${wmKeyHex.toUpperCase()}`,
      'wms_prod_session_token_9876543210',
    ]) {
      const credCheck = scanForDisallowedEvidence({ note: `leaked ${credential}` });
      assert.equal(credCheck.sanitized, false, `must reject credential ${credential}`);
      assert.equal(credCheck.violations[0].reason, 'disallowed_secret_or_pii_pattern');
    }
  });

  it('flags mislocalized locality pins as falsePrecisePins and holds rollout even when localityAccuracy stays above threshold', () => {
    const devWithMislocalizedLocality = pilotFixture.candidateDevCandidates.map((cand: Record<string, unknown>) =>
      cand.id === 'cand-fr-05'
        ? {
            ...cand,
            localityName: 'Paris',
            location: { latitude: 48.8566, longitude: 2.3522 },
            locationPrecision: 'locality',
          }
        : cand,
    );

    const diag = analyzeCountryDiagnostics({
      spec,
      referenceSet: devReference,
      candidates: devWithMislocalizedLocality,
      country: 'FR',
    });
    assert.equal(diag.falsePrecisePins.length, 1);
    assert.equal(diag.falsePrecisePins[0].refId, 'ref-fr-05');
    assert.equal(diag.falsePrecisePins[0].locationPrecision, 'locality');

    const result = evaluatePilotDecision({
      ...livePilot,
      candidateCandidates: devWithMislocalizedLocality,
    });
    assert.equal(result.candidate.dev.gate.verdict, 'pass', '12/13 locality accuracy still clears 0.80 threshold');
    assert.equal(result.pipelineDecision.decision, 'hold');
    assert.ok(result.pipelineDecision.reasons.includes('false_precise_pins_detected'));
    assert.ok(result.pipelineDecision.reasons.includes('dev_false_precise_pins_detected'));
    assert.equal(result.productionRolloutDecision.decision, 'hold');
    assert.equal(result.productionRolloutDecision.widerRolloutAllowed, false);
  });

  it('triggers rollback when reversed timestamps push invalid_timestamp_share_exceeds_limit over threshold', () => {
    const devWithReversedTimestamps = pilotFixture.candidateDevCandidates.map(
      (cand: Record<string, unknown>, idx: number) =>
        idx < 4
          ? {
              ...cand,
              servedAt: '2026-12-07T00:00:01.000Z',
            }
          : cand,
    );
    const result = evaluatePilotDecision({
      ...livePilot,
      candidateCandidates: devWithReversedTimestamps,
    });
    assert.ok(result.candidate.dev.gate.reasons.includes('invalid_timestamp_share_exceeds_limit'));
    assert.equal(result.pipelineDecision.decision, 'rollback');
    assert.ok(result.pipelineDecision.reasons.includes('invalid_timestamp_share_exceeds_limit'));
    assert.equal(result.productionRolloutDecision.decision, 'rollback');
    assert.equal(result.productionRolloutDecision.widerRolloutAllowed, false);
  });

  it('adapts production IncidentRecord / ListIncidentsResponse payloads into benchmark candidates for evaluatePilotDecision', () => {
    const classCases = [
      ['transport_disruption', 'transport_closure'],
      ['traffic_accident', 'transport_closure'],
      ['INCIDENT_CLASS_INFRASTRUCTURE_OUTAGE', 'infrastructure_interruption'],
      ['civil_unrest', 'major_public_disturbance'],
      ['security_threat', 'major_public_disturbance'],
      ['hazard_weather', 'evacuation'],
      ['fire', 'evacuation'],
      ['industrial_accident', 'evacuation'],
      ['official_advisory', 'official_safety_notice'],
      ['public_health', 'official_safety_notice'],
      ['unknown', 'unknown'],
    ] as const;

    for (const [incidentClass, expectedCategory] of classCases) {
      const adapted = adaptProductionIncidentToBenchmarkCandidate({
        id: `prod-${incidentClass}`,
        countryCode: 'fr',
        incidentClass,
        locationPrecision: 'locality',
        location: { latitude: 48.8566, longitude: 2.3522, localityName: 'Paris' },
        confidence: 'corroborated',
        occurredAt: '2026-12-08T10:00:00.000Z',
        firstSeenAt: '2026-12-08T10:05:00.000Z',
        updatedAt: '2026-12-08T10:15:00.000Z',
      });
      assert.equal(adapted.category, expectedCategory, incidentClass);
      assert.equal(adapted.country, 'FR');
      assert.equal(adapted.locationPrecision, 'locality');
      assert.equal(adapted.stage, 'mapped');
      assert.equal(adapted.confidence, 'CONFIDENCE_LEVEL_HIGH');
      assert.equal(adapted.unverified, false);
      assert.equal(adapted.publishedAt, '2026-12-08T10:05:00.000Z');
      assert.equal(adapted.servedAt, '2026-12-08T10:15:00.000Z');
    }

    const suppressedPin = adaptProductionIncidentToBenchmarkCandidate({
      id: 'prod-suppressed',
      country: 'FR',
      incident_class: 'official_advisory',
      location_precision: 'region',
      location: { latitude: 48.8566, longitude: 2.3522 },
      suppress_pin: true,
      confidence: 'low_unverified',
      occurred_at: '2026-12-08T10:00:00.000Z',
      first_seen_at: '2026-12-08T10:02:00.000Z',
      updated_at: '2026-12-08T10:10:00.000Z',
    });
    assert.equal(suppressedPin.stage, 'served');
    assert.equal(suppressedPin.locationPrecision, 'region');
    assert.equal(suppressedPin.confidence, 'CONFIDENCE_LEVEL_LOW');
    assert.equal(suppressedPin.unverified, true);

    const noCoords = adaptProductionIncidentToBenchmarkCandidate({
      id: 'prod-nocoords',
      country: 'FR',
      incidentClass: 'public_health',
      locationPrecision: 'multi_area',
      hasCoordinates: false,
      location: { latitude: 48.8566, longitude: 2.3522 },
      confidence: 'single_source',
      occurredAt: '2026-12-08T10:00:00.000Z',
      publishedAt: '2026-12-08T10:05:00.000Z',
      servedAt: '2026-12-08T10:12:00.000Z',
    });
    assert.equal(noCoords.stage, 'served');
    assert.equal(noCoords.location, null);
    assert.equal(noCoords.locationPrecision, 'multi_area');
    assert.equal(noCoords.confidence, 'CONFIDENCE_LEVEL_MEDIUM');
    assert.equal(noCoords.unverified, false);

    const categoryToProdClass: Record<string, string> = {
      transport_closure: 'transport_disruption',
      infrastructure_interruption: 'infrastructure_outage',
      major_public_disturbance: 'civil_unrest',
      evacuation: 'industrial_accident',
      official_safety_notice: 'official_advisory',
    };

    const toProdResponse = (candidates: Array<Record<string, unknown>>) => ({
      incidents: candidates.map((c) => ({
        id: c.id,
        incidentId: c.incidentId,
        countryCode: c.country,
        incidentClass: categoryToProdClass[String(c.category)] ?? 'unknown',
        locationPrecision: c.locationPrecision === 'city' ? 'locality' : c.locationPrecision,
        location: {
          ...(c.location as Record<string, unknown>),
          localityName: c.localityName,
        },
        hasCoordinates: true,
        suppress_pin: false,
        confidence: 'confirmed',
        language: c.language,
        occurredAt: c.occurredAt,
        firstSeenAt: c.publishedAt,
        updatedAt: c.servedAt,
        adjudicatedRefId: c.adjudicatedRefId,
      })),
    });

    const devResponse = toProdResponse(pilotFixture.candidateDevCandidates);
    const holdoutResponse = toProdResponse(pilotFixture.candidateHoldoutCandidates);

    const adaptedPilot = evaluatePilotDecision({
      ...livePilot,
      candidateCandidates: devResponse.incidents.map(adaptProductionIncidentToBenchmarkCandidate),
      candidateHoldoutCandidates: holdoutResponse.incidents.map(adaptProductionIncidentToBenchmarkCandidate),
    });
    assert.equal(adaptedPilot.pipelineDecision.decision, 'go');
    assert.equal(adaptedPilot.productionRolloutDecision.decision, 'go');
    assert.equal(adaptedPilot.productionRolloutDecision.widerRolloutAllowed, true);
  });

  it('never downgrades a hold decision to inconclusive under synthetic mode or pending slots, and escalates evidence failures regardless of mode', () => {
    const syntheticHold = evaluatePilotDecision({
      spec,
      country: 'FR',
      devReferenceSet: devReference,
      holdoutReferenceSet: pilotFixture.holdoutReferenceSet,
      baselineCandidates: baselineFixture.candidates,
      candidateCandidates: pilotFixture.candidateDevCandidates,
      baselineHoldoutCandidates: pilotFixture.baselineHoldoutCandidates,
      candidateHoldoutCandidates: pilotFixture.baselineHoldoutCandidates,
      observationWindows: pilotFixture.observationWindows,
      evidenceMode: 'synthetic_fixture',
      evidenceSlots: pilotFixture.evidenceSlots,
      recoveryScenarios: pilotFixture.recoveryScenarios,
    });
    assert.equal(syntheticHold.pipelineDecision.decision, 'hold');
    assert.equal(syntheticHold.productionRolloutDecision.decision, 'hold');
    assert.equal(syntheticHold.productionRolloutDecision.widerRolloutAllowed, false);
    assert.ok(syntheticHold.productionRolloutDecision.reasons.includes('pre_deploy_synthetic_evidence_only'));
    assert.ok(syntheticHold.productionRolloutDecision.reasons.includes('pending_live_evidence:deploymentVersion'));

    const livePendingHold = evaluatePilotDecision({
      ...livePilot,
      candidateHoldoutCandidates: pilotFixture.baselineHoldoutCandidates,
      evidenceSlots: {
        ...VERIFIED_LIVE_EVIDENCE_SLOTS,
        consumerOutput: { status: 'pending_post_deploy', apiVerified: false, webhookVerified: false, mapRenderVerified: false },
      },
    });
    assert.equal(livePendingHold.pipelineDecision.decision, 'hold');
    assert.equal(livePendingHold.productionRolloutDecision.decision, 'hold');
    assert.ok(livePendingHold.productionRolloutDecision.reasons.includes('pending_live_evidence:consumerOutput'));

    const failedEvidenceSlots = {
      deploymentVersion: { status: 'verified', releaseSha: null, deployedAtUtc: null },
      scheduledRuns: { status: 'pending_post_deploy', completedRuns: 0, windowUtc: null },
      consumerOutput: { status: 'pending_post_deploy', apiVerified: false, webhookVerified: false, mapRenderVerified: false },
    };
    const syntheticEvidenceFailure = evaluatePilotDecision({
      ...livePilot,
      evidenceMode: 'synthetic_fixture',
      evidenceSlots: failedEvidenceSlots,
      activeDeployment: false,
    });
    assert.equal(syntheticEvidenceFailure.evidenceSlots.hasFailure, true);
    assert.equal(syntheticEvidenceFailure.productionRolloutDecision.decision, 'hold');
    assert.ok(syntheticEvidenceFailure.productionRolloutDecision.reasons.includes('failed_evidence:deploymentVersion'));

    const syntheticActiveEvidenceFailure = evaluatePilotDecision({
      ...livePilot,
      evidenceMode: 'synthetic_fixture',
      evidenceSlots: failedEvidenceSlots,
      activeDeployment: true,
    });
    assert.equal(syntheticActiveEvidenceFailure.productionRolloutDecision.decision, 'rollback');

    const thinSampleEvidenceFailure = evaluatePilotDecision({
      ...livePilot,
      holdoutReferenceSet: thinHoldoutReference,
      baselineHoldoutCandidates: [],
      candidateHoldoutCandidates: [],
      evidenceMode: 'synthetic_fixture',
      evidenceSlots: failedEvidenceSlots,
      activeDeployment: false,
    });
    assert.equal(thinSampleEvidenceFailure.pipelineDecision.decision, 'inconclusive');
    assert.equal(thinSampleEvidenceFailure.productionRolloutDecision.decision, 'hold');
    assert.ok(thinSampleEvidenceFailure.productionRolloutDecision.reasons.includes('failed_evidence:deploymentVersion'));
  });
});

describe('Wave 2 inventories and EU-27 full rollout registry (#12543)', () => {
  it('validates 27 distinct EU members matching benchmark-spec union and rejects nonmembers', () => {
    const check = validateEu27Registry(registry, spec);
    assert.equal(check.valid, true, check.errors.join('; '));
    assert.equal(check.countryCount, 27);
    assert.equal(check.unionMatchesEu27, true);
    assert.deepEqual(check.groupCounts, {
      pilot_fr: 1,
      wave2_expansion: 5,
      eu27_remaining: 21,
    });
    assert.equal(check.sanitized, true);

    const union = new Set(['FR', ...WAVE2_EXPANSION_CODES, ...EU27_REMAINING_CODES]);
    assert.equal(union.size, 27);
    for (const code of EU27_CANONICAL_CODES) {
      assert.equal(union.has(code), true);
    }

    const withNonMember = {
      ...registry,
      countries: [
        ...registry.countries,
        { ...registry.countries[0], country: 'CH', name: 'Switzerland' },
      ],
    };
    const rejected = validateEu27Registry(withNonMember, spec);
    assert.equal(rejected.valid, false);
    assert.ok(rejected.errors.some((e: string) => e.includes('non-EU-27 member CH')));
  });

  it('resolves local and minority-language place aliases across Wave 2 countries', () => {
    assert.equal(resolveLocalPlaceAlias('Munich', 'DE', registry), 'München');
    assert.equal(resolveLocalPlaceAlias('Bozen', 'IT', registry), 'Bolzano');
    assert.equal(resolveLocalPlaceAlias('San Sebastian', 'ES', registry), 'Donostia-San Sebastián');
    assert.equal(resolveLocalPlaceAlias('Brussel', 'BE', registry), 'Bruxelles');
    assert.equal(resolveLocalPlaceAlias("'s-Gravenhage", 'NL', registry), 'Den Haag');
  });

  it('records the CLI fixture verdict for every country', () => {
    const { waveEvaluation } = JSON.parse(execFileSync(process.execPath,
      ['scripts/eu-public-safety-rollout.mjs', '--json'], { cwd: new URL('../', import.meta.url), encoding: 'utf8' }));
    for (const { country, verification } of registry.countries) {
      const verdict = waveEvaluation.perCountry[country].devGate.verdict;
      assert.equal(verification.fixtureGateVerdict, verdict === 'pass' ? 'pass_on_synthetic_fixture' : verdict, country);
    }
  });

  it('enforces per-country gate isolation so no country inherits a pass from an EU average, and detects France regression', () => {
    const benchmarkReport = evaluateBenchmark({
      spec,
      referenceSet: devReference,
      candidates: baselineFixture.candidates,
      observationWindows: baselineFixture.observationWindows,
    });

    const evalResult = evaluatePerCountryGates({
      spec,
      registry,
      benchmarkReport,
      franceBaselineReport: benchmarkReport.perCountry.FR,
      evidenceMode: 'synthetic_fixture',
    });

    for (const code of WAVE2_EXPANSION_CODES) {
      assert.equal(evalResult.perCountry[code].inheritsEuAverage, false);
      assert.equal(evalResult.perCountry[code].publicCoverageMetadataUpdateAllowed, false);
      assert.ok(evalResult.perCountry[code].followUp?.owner, `${code} must record follow-up owner`);
      assert.ok(evalResult.perCountry[code].followUp?.issueRef, `${code} must record follow-up issue`);
    }
    assert.equal(evalResult.perCountry.IT.devGate.verdict, 'fail');
    assert.equal(evalResult.perCountry.IT.recommendedAction, 'hold');
    assert.equal(evalResult.perCountry.DE.devGate.verdict, 'thin_sample');
    assert.equal(evalResult.perCountry.DE.recommendedAction, 'inconclusive');

    const regressedFr = {
      ...benchmarkReport.perCountry.FR,
      recall: { numerator: 8, denominator: 15, rate: 0.5333 },
      gate: { verdict: 'fail', reasons: ['recall_below_threshold'] },
    };
    const regression = checkFranceRegression({
      baselineFrReport: {
        ...benchmarkReport.perCountry.FR,
        gate: { verdict: 'pass', reasons: [] },
      },
      currentFrReport: regressedFr,
    });
    assert.equal(regression.regressed, true);
    assert.ok(regression.reasons.includes('france_recall_regressed'));
  });


  it('deduplicates cross-border EU incidents, excludes nonmembers, paginates, and isolates single-country outages', () => {
    const incidents = [
      {
        id: 'inc-fr-lille',
        country: 'FR',
        category: 'transport_closure',
        location: { latitude: 50.6292, longitude: 3.0573 },
        occurredAt: '2026-12-10T08:00:00.000Z',
        source: 'Bison Fute',
      },
      {
        id: 'inc-be-kortrijk',
        country: 'BE',
        category: 'transport_closure',
        location: { latitude: 50.8279, longitude: 3.2649 },
        occurredAt: '2026-12-10T08:10:00.000Z',
        source: 'Vlaams Verkeerscentrum',
      },
      {
        id: 'inc-de-aachen',
        country: 'DE',
        category: 'official_safety_notice',
        location: { latitude: 50.7753, longitude: 6.0839 },
        occurredAt: '2026-12-11T09:00:00.000Z',
        crossBorderKey: 'aachen-heerlen-storm-2026-12-11',
        source: 'BBK NINA',
      },
      {
        id: 'inc-nl-heerlen',
        country: 'NL',
        category: 'official_safety_notice',
        location: { latitude: 50.8882, longitude: 5.9795 },
        occurredAt: '2026-12-11T09:02:00.000Z',
        crossBorderKey: 'aachen-heerlen-storm-2026-12-11',
        source: 'NL-Alert',
      },
      {
        id: 'inc-es-barcelona',
        country: 'ES',
        category: 'evacuation',
        location: { latitude: 41.3874, longitude: 2.1686 },
        occurredAt: '2026-12-12T10:00:00.000Z',
        source: 'Proteccio Civil Catalunya',
      },
      {
        id: 'inc-non-eu-ch',
        country: 'CH',
        category: 'evacuation',
        location: { latitude: 47.3769, longitude: 8.5417 },
        occurredAt: '2026-12-12T11:00:00.000Z',
        source: 'Alertswiss',
      },
      {
        id: 'inc-non-eu-gb',
        country: 'GB',
        category: 'transport_closure',
        location: { latitude: 51.5074, longitude: -0.1278 },
        occurredAt: '2026-12-12T11:05:00.000Z',
        source: 'National Highways',
      },
    ];

    const earlier = { ...incidents[2], id: 'a', crossBorderKey: null };
    const exact = deduplicateCrossBorderIncidents([earlier, incidents[2], incidents[3]]);
    assert.deepEqual(exact.incidents[0].affectedCountries, ['DE']);
    assert.deepEqual(exact.incidents[1].affectedCountries, ['DE', 'NL']);
    assert.equal(deduplicateCrossBorderIncidents([{ ...incidents[0], occurredAt: null }, incidents[1]]).duplicateCount, 0);

    const dedupCheck = deduplicateCrossBorderIncidents(incidents.slice(0, 4));
    assert.equal(dedupCheck.incidents.length, 2);
    assert.equal(dedupCheck.duplicateCount, 2);
    assert.deepEqual(dedupCheck.incidents[0].affectedCountries, ['BE', 'FR']);
    assert.deepEqual(dedupCheck.incidents[1].affectedCountries, ['DE', 'NL']);

    const page1 = queryEuIncidents({
      incidents,
      registry,
      limit: 2,
      countryHealth: {
        PL: { status: 'failed_or_unavailable', reason: 'rcb_upstream_503' },
        IT: { status: 'ok' },
      },
    });

    assert.equal(page1.totalUniqueCount, 3);
    assert.equal(page1.items.length, 2);
    assert.equal(page1.nextCursor, 'offset:2');
    assert.equal(page1.excludedNonMemberCount, 2);
    assert.deepEqual(page1.excludedNonMemberCountries, ['CH', 'GB']);
    assert.equal(page1.crossBorderMergedCount, 2);
    assert.equal(page1.coverage.outageIsolated, true);
    assert.equal(page1.coverage.degradedCountries.length, 1);
    assert.equal(page1.coverage.degradedCountries[0].country, 'PL');
    assert.deepEqual(page1.coverage.validEmptyCountries, ['IT']);
    assert.ok(page1.coverage.unobservedOrInactiveCountries.includes('AT'));
    assert.ok(!page1.coverage.validEmptyCountries.includes('AT'));

    const reversedPage1 = queryEuIncidents({
      incidents: [...incidents].reverse(),
      registry,
      limit: 2,
      countryHealth: {
        PL: { status: 'failed_or_unavailable', reason: 'rcb_upstream_503' },
        IT: { status: 'ok' },
      },
    });
    assert.deepEqual(
      reversedPage1.items.map((i: { id: string }) => i.id),
      page1.items.map((i: { id: string }) => i.id),
    );

    const sameCountryAndConflictingKeys = deduplicateCrossBorderIncidents([
      {
        id: 'fr-paris-a',
        country: 'FR',
        category: 'transport_closure',
        location: { latitude: 48.8566, longitude: 2.3522 },
        occurredAt: '2026-12-10T08:00:00.000Z',
        source: 'Bison Fute',
      },
      {
        id: 'fr-paris-b',
        country: 'FR',
        category: 'transport_closure',
        location: { latitude: 48.8606, longitude: 2.3376 },
        occurredAt: '2026-12-10T08:30:00.000Z',
        source: 'SNCF',
      },
      {
        id: 'xb-key-fr',
        country: 'FR',
        category: 'evacuation',
        location: { latitude: 50.6292, longitude: 3.0573 },
        occurredAt: '2026-12-10T09:00:00.000Z',
        crossBorderKey: 'event-alpha',
      },
      {
        id: 'xb-key-be',
        country: 'BE',
        category: 'evacuation',
        location: { latitude: 50.8279, longitude: 3.2649 },
        occurredAt: '2026-12-10T09:05:00.000Z',
        crossBorderKey: 'event-beta',
      },
    ]);
    assert.equal(sameCountryAndConflictingKeys.incidents.length, 4);
    assert.equal(sameCountryAndConflictingKeys.duplicateCount, 0);

    const page2 = queryEuIncidents({
      incidents,
      registry,
      limit: 2,
      cursor: page1.nextCursor,
      countryHealth: {
        PL: { status: 'failed_or_unavailable', reason: 'rcb_upstream_503' },
        IT: { status: 'ok' },
      },
    });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.nextCursor, null);
  });

  it('preserves rollback under sanitization failure, detects holdout regression, and blocks non-FR activation when FR prerequisite is unmet', () => {
    const holdoutRegressed = evaluatePilotDecision({
      spec,
      country: 'FR',
      devReferenceSet: devReference,
      holdoutReferenceSet: pilotFixture.holdoutReferenceSet,
      baselineCandidates: baselineFixture.candidates,
      candidateCandidates: pilotFixture.candidateDevCandidates,
      baselineHoldoutCandidates: pilotFixture.candidateHoldoutCandidates,
      candidateHoldoutCandidates: pilotFixture.candidateHoldoutCandidates.slice(0, 11),
      observationWindows: pilotFixture.observationWindows,
      evidenceMode: 'live_production',
      evidenceSlots: {
        deploymentVersion: {
          status: 'verified',
          releaseSha: 'abc1234',
          deployedAtUtc: '2026-12-07T00:00:00.000Z',
          operatorEmail: 'leak@example.com',
        },
        scheduledRuns: { status: 'verified', completedRuns: 2016, windowUtc: '2026-12-07/2026-12-14' },
        consumerOutput: { status: 'verified', apiVerified: true, webhookVerified: true, mapRenderVerified: true },
      },
      recoveryScenarios: pilotFixture.recoveryScenarios,
    });
    assert.equal(holdoutRegressed.pipelineDecision.decision, 'rollback');
    assert.ok(holdoutRegressed.pipelineDecision.reasons.includes('holdout_recall_regressed_vs_baseline'));
    assert.equal(holdoutRegressed.sanitization.sanitized, false);
    assert.doesNotMatch(JSON.stringify(holdoutRegressed), /operatorEmail|leak@example.com/);
    assert.equal(holdoutRegressed.productionRolloutDecision.decision, 'rollback');
    assert.ok(holdoutRegressed.productionRolloutDecision.reasons.includes('evidence_sanitization_failed'));

    const liveRegistry = structuredClone(registry);
    const deRecord = liveRegistry.countries.find((c: { country: string }) => c.country === 'DE');
    deRecord.verification.liveEvidence = {
      scheduledIngestion: 'verified',
      apiDelivery: 'verified',
      webhookDelivery: 'verified',
    };
    const syntheticReport = evaluateBenchmark({
      spec,
      referenceSet: devReference,
      candidates: baselineFixture.candidates,
      observationWindows: baselineFixture.observationWindows,
    });
    syntheticReport.perCountry.DE = {
      ...syntheticReport.perCountry.FR,
      country: 'DE',
      stageCounts: { ...syntheticReport.perCountry.FR.stageCounts, referenceEligible: 15 },
      recall: { numerator: 13, denominator: 15, rate: 0.8667 },
      precision: { numerator: 13, denominator: 13, rate: 1 },
      duplicateRate: { numerator: 0, denominator: 13, rate: 0 },
      localityAccuracy: { numerator: 13, denominator: 13, rate: 1 },
      gate: { verdict: 'fail', reasons: ['unverified_promoted_as_confirmed'] },
    };
    const preservedFailure = evaluatePerCountryGates({
      spec,
      registry: liveRegistry,
      benchmarkReport: syntheticReport,
      complianceByCountry: { DE: { holdoutEvaluated: true } },
      evidenceMode: 'live_production',
    });
    assert.equal(preservedFailure.perCountry.DE.devGate.verdict, 'fail');
    assert.ok(preservedFailure.perCountry.DE.devGate.reasons.includes('unverified_promoted_as_confirmed'));

    syntheticReport.perCountry.DE.gate = {
      verdict: 'fail',
      reasons: [
        'unverified_promoted_as_confirmed',
        'stale_or_failed_not_distinguished_from_empty',
        'holdout_set_contaminated',
      ],
    };
    const cannotClearPriorFailures = evaluatePerCountryGates({
      spec,
      registry: liveRegistry,
      benchmarkReport: syntheticReport,
      complianceByCountry: {
        DE: {
          holdoutEvaluated: true,
          unverifiedPromotedAsConfirmed: false,
          staleOrFailedNotDistinguished: false,
          holdoutContaminated: false,
        },
      },
      evidenceMode: 'live_production',
    });
    assert.equal(cannotClearPriorFailures.perCountry.DE.devGate.verdict, 'fail');
    assert.ok(cannotClearPriorFailures.perCountry.DE.devGate.reasons.includes('unverified_promoted_as_confirmed'));
    assert.ok(
      cannotClearPriorFailures.perCountry.DE.devGate.reasons.includes('stale_or_failed_not_distinguished_from_empty'),
    );
    assert.ok(cannotClearPriorFailures.perCountry.DE.devGate.reasons.includes('holdout_set_contaminated'));

    syntheticReport.perCountry.DE.gate = { verdict: 'pass', reasons: [] };
    const blockedByFr = evaluatePerCountryGates({
      spec,
      registry: liveRegistry,
      benchmarkReport: syntheticReport,
      complianceByCountry: { DE: { holdoutEvaluated: true } },
      evidenceMode: 'live_production',
    });
    assert.equal(blockedByFr.widerActivationBlocked, true);
    assert.equal(blockedByFr.perCountry.DE.recommendedAction, 'hold');
    assert.equal(blockedByFr.perCountry.DE.publicCoverageMetadataUpdateAllowed, false);
  });

  it('tracks the 10 approved France Wave 0 sources and records deferred sources in gaps and exclusions', () => {
    const fr = registry.countries.find((c: { country: string }) => c.country === 'FR');
    assert.ok(fr);
    const sourceNames = fr.sources.map((s: { name: string }) => s.name);
    assert.deepEqual(sourceNames, [
      'CERT-FR',
      'EU Civil Protection',
      'ICI (France Bleu)',
      'Ouest-France',
      'Sud Ouest',
      'La Dépêche du Midi',
      'Le Progrès',
      "Dernières Nouvelles d'Alsace",
      'Nice-Matin',
      'BFMTV Police-Justice',
    ]);
    for (const deferred of ['Météo-France Vigilance CAP', 'Bison Futé / DIR Highway Closures', 'Préfectures RSS']) {
      assert.ok(
        fr.knownGaps.some((g: string) => g.includes(deferred)),
        `FR knownGaps should record deferred source ${deferred}`,
      );
      assert.ok(
        fr.remainingExclusions.some((e: string) => e.includes(deferred)),
        `FR remainingExclusions should record deferred source ${deferred}`,
      );
    }
  });
});
