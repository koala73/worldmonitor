#!/usr/bin/env node
// Offline counterfactual replay evaluator for Cross-Modal Physical Verification (#11761).
// Usage: node scripts/eval-physical-verification.mjs [--fixtures path] [--out report.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { replayPhysicalIncidents } from '../shared/physical-corroboration.ts';

export const DEFAULT_FIXTURES_PATH = new URL(
  '../tests/fixtures/physical-verify/incidents.json',
  import.meta.url,
);

export const SUPPORTED_SCHEMA_VERSION = 1;

/** Loads and validates frozen physical verification fixture envelopes. */
export function loadIncidentFixtures(fixturesPath = DEFAULT_FIXTURES_PATH) {
  const raw = JSON.parse(readFileSync(fixturesPath, 'utf8'));
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.cases)) {
    throw new Error(`Invalid fixture bundle at ${String(fixturesPath)}: expected { schemaVersion, cases[] }`);
  }
  if (raw.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported fixture schemaVersion at ${String(fixturesPath)}: expected ${SUPPORTED_SCHEMA_VERSION}, got ${String(raw.schemaVersion)}`,
    );
  }
  return {
    schemaVersion: SUPPORTED_SCHEMA_VERSION,
    cases: raw.cases,
  };
}

/** Runs deterministic incident replay and returns a compact evaluation report. */
export function runPhysicalVerificationEval(fixturesPath = DEFAULT_FIXTURES_PATH) {
  const { schemaVersion, cases } = loadIncidentFixtures(fixturesPath);
  const summary = replayPhysicalIncidents(cases);
  return {
    evaluatedAt: new Date().toISOString(),
    schemaVersion,
    total: summary.total,
    passed: summary.passed,
    failed: summary.failed,
    invariantViolations: summary.invariantViolations,
    byExpectedState: summary.byExpectedState,
    overrideCount: summary.overrideCount,
    failures: summary.failures.map((failure) => ({
      id: failure.id,
      expectedState: failure.expectedState,
      actualState: failure.actualState,
      mismatches: failure.mismatches,
      invariantViolation: failure.invariantViolation,
    })),
  };
}

function readArgValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1) return null;
  const value = argv[idx + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`Missing value after ${flag}`);
  }
  return value;
}

function main() {
  const argv = process.argv.slice(2);
  const fixturesArg = readArgValue(argv, '--fixtures');
  const outArg = readArgValue(argv, '--out');

  const report = runPhysicalVerificationEval(fixturesArg ?? DEFAULT_FIXTURES_PATH);
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (outArg) writeFileSync(outArg, serialized);
  process.stdout.write(serialized);

  if (report.failed > 0 || report.invariantViolations.length > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
