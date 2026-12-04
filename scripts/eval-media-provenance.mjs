/**
 * Offline evaluator and uploader-held-out calibration gate for media provenance (#11762).
 *
 * Usage:
 *   node scripts/eval-media-provenance.mjs
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIN_UNSEEN_LOCATION_CONFIDENCE,
  assertZeroUploaderLeakage,
  calibrateMinLocationConfidence,
  evaluateLocationConfidenceThreshold,
} from '../server/_shared/media-provenance.ts';

export const DEFAULT_HOLDOUT_FIXTURES_PATH = new URL(
  '../tests/fixtures/physical-verify/uploader-holdout.json',
  import.meta.url,
);

export const SUPPORTED_SCHEMA_VERSION = 1;

/** Loads and validates frozen uploader-holdout fixtures. */
export function loadUploaderHoldoutFixtures(fixturesPath = DEFAULT_HOLDOUT_FIXTURES_PATH) {
  const raw = JSON.parse(readFileSync(fixturesPath, 'utf8'));
  if (
    !raw ||
    typeof raw !== 'object' ||
    !Array.isArray(raw.referenceSamples) ||
    !Array.isArray(raw.evaluationSamples)
  ) {
    throw new Error(
      `Invalid holdout fixture bundle at ${String(fixturesPath)}: expected { schemaVersion, referenceSamples[], evaluationSamples[] }`,
    );
  }
  if (raw.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported holdout fixture schemaVersion at ${String(fixturesPath)}: expected ${SUPPORTED_SCHEMA_VERSION}, got ${String(raw.schemaVersion)}`,
    );
  }
  return {
    schemaVersion: SUPPORTED_SCHEMA_VERSION,
    referenceSamples: raw.referenceSamples,
    evaluationSamples: raw.evaluationSamples,
  };
}

/** Deterministic seeded Fisher-Yates control split preserving evaluation split size. */
function buildSeededRandomControlSplit(allSamples, evalSize, seed = 11762) {
  const copy = [...allSamples];
  let state = seed >>> 0;
  for (let i = copy.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return {
    reference: copy.slice(evalSize),
    evaluation: copy.slice(0, evalSize),
  };
}

/** Runs held-out uploader evaluation, leakage assertions, and random-split comparison. */
export function runMediaProvenanceEval(fixturesPath = DEFAULT_HOLDOUT_FIXTURES_PATH) {
  const { schemaVersion, referenceSamples, evaluationSamples } =
    loadUploaderHoldoutFixtures(fixturesPath);

  const leakage = assertZeroUploaderLeakage(referenceSamples, evaluationSamples);
  const calibration = calibrateMinLocationConfidence(evaluationSamples, {
    maxConfidentWrongRate: 0,
  });
  const heldOutAtMinConfidence = evaluateLocationConfidenceThreshold(
    evaluationSamples,
    MIN_UNSEEN_LOCATION_CONFIDENCE,
  );
  const referenceAtCalibration = calibrateMinLocationConfidence(referenceSamples, {
    maxConfidentWrongRate: 0,
  });

  const combined = [...referenceSamples, ...evaluationSamples];
  const randomControl = buildSeededRandomControlSplit(combined, evaluationSamples.length);
  const randomControlLeakage = assertZeroUploaderLeakage(
    randomControl.reference,
    randomControl.evaluation,
  );
  const randomControlAtUnsafeLowFloor = evaluateLocationConfidenceThreshold(
    randomControl.evaluation,
    0.55,
  );
  const unseenAtUnsafeLowFloor = evaluateLocationConfidenceThreshold(evaluationSamples, 0.55);

  const passed =
    leakage.valid &&
    heldOutAtMinConfidence.pinnedCount > 0 &&
    heldOutAtMinConfidence.confidentWrongCount === 0 &&
    calibration.recommendedThreshold <= MIN_UNSEEN_LOCATION_CONFIDENCE;

  return {
    evaluatedAt: new Date().toISOString(),
    schemaVersion,
    minUnseenLocationConfidence: MIN_UNSEEN_LOCATION_CONFIDENCE,
    referenceCount: referenceSamples.length,
    evaluationCount: evaluationSamples.length,
    passed,
    leakage,
    calibration,
    heldOutAtMinConfidence,
    referenceCalibrationThreshold: referenceAtCalibration.recommendedThreshold,
    unseenAtUnsafeLowFloor,
    randomControl: {
      leakage: randomControlLeakage,
      atUnsafeLowFloor: randomControlAtUnsafeLowFloor,
    },
  };
}

const isCliEntry =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntry) {
  const report = runMediaProvenanceEval();
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exit(1);
}
