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

/** Validates a loaded holdout sample entry so unlabeled uploaders cannot pass silently. */
function assertValidFixtureSample(sample, splitName, index, fixturesPath) {
  if (!sample || typeof sample !== 'object') {
    throw new Error(`Invalid holdout sample at ${String(fixturesPath)} (${splitName}[${index}]): expected object`);
  }
  if (typeof sample.uploader !== 'string' || sample.uploader.trim() === '') {
    throw new Error(
      `Invalid holdout sample at ${String(fixturesPath)} (${splitName}[${index}]): non-empty uploader is required`,
    );
  }
  if (typeof sample.predictedCountry !== 'string' || typeof sample.actualCountry !== 'string') {
    throw new Error(
      `Invalid holdout sample at ${String(fixturesPath)} (${splitName}[${index}]): predictedCountry and actualCountry must be strings`,
    );
  }
  if (
    typeof sample.confidence !== 'number' ||
    !Number.isFinite(sample.confidence) ||
    sample.confidence < 0 ||
    sample.confidence > 1
  ) {
    throw new Error(
      `Invalid holdout sample at ${String(fixturesPath)} (${splitName}[${index}]): confidence must be finite in [0, 1]`,
    );
  }
  for (const field of ['originGroupId', 'url', 'dHash']) {
    const val = sample[field];
    if (val !== undefined && val !== null && typeof val !== 'string') {
      throw new Error(
        `Invalid holdout sample at ${String(fixturesPath)} (${splitName}[${index}]): ${field} must be a string or null when supplied`,
      );
    }
  }
}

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
  for (let i = 0; i < raw.referenceSamples.length; i++) {
    assertValidFixtureSample(raw.referenceSamples[i], 'referenceSamples', i, fixturesPath);
  }
  for (let i = 0; i < raw.evaluationSamples.length; i++) {
    assertValidFixtureSample(raw.evaluationSamples[i], 'evaluationSamples', i, fixturesPath);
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
  const calibration = calibrateMinLocationConfidence(referenceSamples, {
    maxConfidentWrongRate: 0,
  });
  const heldOutAtCalibrated = evaluateLocationConfidenceThreshold(
    evaluationSamples,
    calibration.recommendedThreshold,
  );
  const heldOutAtMinConfidence = evaluateLocationConfidenceThreshold(
    evaluationSamples,
    MIN_UNSEEN_LOCATION_CONFIDENCE,
  );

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
    calibration.calibrated &&
    calibration.recommendedThreshold !== null &&
    calibration.recommendedThreshold <= MIN_UNSEEN_LOCATION_CONFIDENCE &&
    heldOutAtCalibrated.pinnedCount > 0 &&
    heldOutAtCalibrated.confidentWrongCount === 0 &&
    heldOutAtMinConfidence.pinnedCount > 0 &&
    heldOutAtMinConfidence.confidentWrongCount === 0;

  return {
    evaluatedAt: new Date().toISOString(),
    schemaVersion,
    minUnseenLocationConfidence: MIN_UNSEEN_LOCATION_CONFIDENCE,
    referenceCount: referenceSamples.length,
    evaluationCount: evaluationSamples.length,
    passed,
    leakage,
    calibration,
    heldOutAtCalibrated,
    heldOutAtMinConfidence,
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
