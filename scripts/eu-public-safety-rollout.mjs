#!/usr/bin/env node
/**
 * Reproducible EU public safety France pilot validation and EU-27 rollout runner (#12543).
 *
 * Usage:
 *   node scripts/eu-public-safety-rollout.mjs
 *   node scripts/eu-public-safety-rollout.mjs --json
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { evaluateBenchmark } from './lib/eu-public-safety-benchmark.mjs';
import { evaluatePilotDecision } from './lib/eu-public-safety-pilot.mjs';
import {
  evaluatePerCountryGates,
  queryEuIncidents,
  validateEu27Registry,
  WAVE2_EXPANSION_CODES,
} from './lib/eu-public-safety-rollout.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const benchmarkDir = resolve(__dirname, '../tests/fixtures/eu-public-safety-benchmark');
const rolloutDir = resolve(__dirname, '../tests/fixtures/eu-public-safety-rollout');

function readJson(dir, filename) {
  return JSON.parse(readFileSync(resolve(dir, filename), 'utf8'));
}

function main() {
  const asJson = process.argv.includes('--json');
  const spec = readJson(benchmarkDir, 'benchmark-spec.json');
  const devReference = readJson(benchmarkDir, 'reference-events.json');
  const baselineFixture = readJson(benchmarkDir, 'baseline-candidates.json');
  const pilotFixture = readJson(rolloutDir, 'france-pilot-fixture.json');
  const registry = readJson(rolloutDir, 'eu27-rollout-registry.json');

  const registryValidation = validateEu27Registry(registry, spec);
  if (!registryValidation.valid) {
    console.error(`EU-27 registry validation failed: ${registryValidation.errors.join('; ')}`);
    process.exit(1);
  }

  const francePilot = evaluatePilotDecision({
    spec,
    country: 'FR',
    devReferenceSet: devReference,
    holdoutReferenceSet: pilotFixture.holdoutReferenceSet,
    baselineCandidates: baselineFixture.candidates,
    candidateCandidates: pilotFixture.candidateDevCandidates,
    baselineHoldoutCandidates: pilotFixture.baselineHoldoutCandidates,
    candidateHoldoutCandidates: pilotFixture.candidateHoldoutCandidates,
    observationWindows: pilotFixture.observationWindows,
    evidenceMode: pilotFixture.evidenceMode,
    evidenceSlots: pilotFixture.evidenceSlots,
    recoveryScenarios: pilotFixture.recoveryScenarios,
    sourceHealth: pilotFixture.sourceHealth,
    costMetrics: pilotFixture.costMetrics,
  });

  if (!francePilot.sanitization.sanitized) {
    if (asJson) console.log(JSON.stringify({ francePilot }));
    else console.error('France pilot evidence failed sanitization.');
    process.exitCode = 1;
    return;
  }

  const rolloutCandidates = [
    ...baselineFixture.candidates.filter((c) => c.country !== 'FR'),
    ...pilotFixture.candidateDevCandidates,
  ];
  const rolloutBenchmark = evaluateBenchmark({
    spec,
    referenceSet: devReference,
    candidates: rolloutCandidates,
    observationWindows: {
      ...baselineFixture.observationWindows,
      ...pilotFixture.observationWindows,
    },
  });
  const rolloutHoldoutBenchmark = evaluateBenchmark({
    spec,
    referenceSet: pilotFixture.holdoutReferenceSet,
    candidates: pilotFixture.candidateHoldoutCandidates,
    observationWindows: pilotFixture.observationWindows,
  });

  const waveEvaluation = evaluatePerCountryGates({
    spec,
    registry,
    benchmarkReport: rolloutBenchmark,
    holdoutBenchmarkReport: rolloutHoldoutBenchmark,
    complianceByCountry: {
      FR: {
        holdoutContaminated: !francePilot.holdoutSeparation.clean,
      },
    },
    franceProductionDecision: francePilot.productionRolloutDecision,
    franceBaselineReport: francePilot.baseline.dev,
    evidenceMode: 'synthetic_fixture',
  });

  const euQueryCheck = queryEuIncidents({
    incidents: [
      {
        id: 'xb-fr-be-fr',
        country: 'FR',
        category: 'transport_closure',
        location: { latitude: 50.6292, longitude: 3.0573 },
        occurredAt: '2026-12-10T08:00:00.000Z',
        crossBorderKey: 'e17-lille-kortrijk-2026-12-10',
        source: 'Bison Fute',
      },
      {
        id: 'xb-fr-be-be',
        country: 'BE',
        category: 'transport_closure',
        location: { latitude: 50.8279, longitude: 3.2649 },
        occurredAt: '2026-12-10T08:05:00.000Z',
        crossBorderKey: 'e17-lille-kortrijk-2026-12-10',
        source: 'Vlaams Verkeerscentrum',
      },
      {
        id: 'non-eu-ch-01',
        country: 'CH',
        category: 'evacuation',
        location: { latitude: 47.3769, longitude: 8.5417 },
        occurredAt: '2026-12-10T09:00:00.000Z',
        source: 'Alertswiss',
      },
    ],
    registry,
    countryHealth: {
      DE: { status: 'failed_or_unavailable', reason: 'simulated_single_country_outage' },
    },
  });

  if (asJson) {
    console.log(JSON.stringify({ registryValidation, francePilot, waveEvaluation, euQueryCheck }, null, 2));
    return;
  }

  const fmt = (r) => (r.rate === null ? 'n/a' : `${r.numerator}/${r.denominator} (${(r.rate * 100).toFixed(1)}%)`);
  console.log('=== France Pilot Validation Harness (#12543, synthetic_fixture) ===');
  console.log(
    `FR dev candidate: recall=${fmt(francePilot.candidate.dev.recall)} prec=${fmt(francePilot.candidate.dev.precision)} dup=${fmt(francePilot.candidate.dev.duplicateRate)} loc=${fmt(francePilot.candidate.dev.localityAccuracy)} | gate=${francePilot.candidate.dev.gate.verdict}`,
  );
  console.log(
    `FR holdout candidate: recall=${fmt(francePilot.candidate.holdout.recall)} prec=${fmt(francePilot.candidate.holdout.precision)} dup=${fmt(francePilot.candidate.holdout.duplicateRate)} loc=${fmt(francePilot.candidate.holdout.localityAccuracy)} | gate=${francePilot.candidate.holdout.gate.verdict}`,
  );
  console.log(
    `Decisions: pipeline=${francePilot.pipelineDecision.decision} | productionRollout=${francePilot.productionRolloutDecision.decision} (widerRolloutAllowed=${francePilot.productionRolloutDecision.widerRolloutAllowed})`,
  );
  console.log(`Recovery checks passed: ${francePilot.recovery.passed} | Sanitized: ${francePilot.sanitization.sanitized}`);

  console.log('\n=== Wave 2 Per-Country Inventory & Gate Isolation (DE, IT, ES, BE, NL) ===');
  for (const code of WAVE2_EXPANSION_CODES) {
    const c = waveEvaluation.perCountry[code];
    console.log(
      `${code} | devGate=${c.devGate.verdict} | action=${c.recommendedAction} | inheritsEuAvg=${c.inheritsEuAverage} | liveVerified=${c.liveDeliveryVerified}`,
    );
  }

  console.log('\n=== EU-27 Rollout Registry & Outage-Isolated Query ===');
  console.log(
    `Registry valid=${registryValidation.valid} | count=${registryValidation.countryCount} (pilot=${registryValidation.groupCounts.pilot_fr}, wave2=${registryValidation.groupCounts.wave2_expansion}, remaining=${registryValidation.groupCounts.eu27_remaining})`,
  );
  console.log(
    `EU query check: unique=${euQueryCheck.totalUniqueCount} crossBorderMerged=${euQueryCheck.crossBorderMergedCount} excludedNonMembers=${euQueryCheck.excludedNonMemberCountries.join(',')} outageIsolated=${euQueryCheck.coverage.outageIsolated}`,
  );
}

main();
