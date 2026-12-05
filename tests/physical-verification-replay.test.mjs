import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { assessPhysicalCorroboration } from '../shared/physical-corroboration.ts';
import {
  evaluateReplayPacket,
  formatCounterfactualReport,
  loadReplayArchive,
  runCounterfactualReplay,
  runEndToEndAdversarialReplay,
} from '../scripts/replay-physical-verdicts.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const REPLAY_SCRIPT_PATH = resolve(REPO_ROOT, 'scripts/replay-physical-verdicts.mjs');

test('replayPhysicalVerdicts runs offline deterministically with zero network calls', () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Counterfactual replay must not perform live network fetches');
  };
  try {
    const first = runCounterfactualReplay();
    const second = runCounterfactualReplay();

    assert.equal(first.ok, true);
    assert.deepEqual(first, second);
    assert.equal(first.archive.totalPackets, 8);
    assert.equal(first.archive.baselinePassed, 8);
    assert.equal(first.archive.baselineFailed, 0);
    assert.deepEqual(first.archive.missingStateCoverage, []);
    assert.equal(first.diff.changedCount, 0);
    assert.equal(first.incidents.failed, 0);
    assert.equal(first.holdout.ok, true);
    assert.equal(first.holdout.leakageValid, true);
    assert.equal(first.holdout.metrics.confidentWrongCount, 0);
    assert.deepEqual(first.invariantViolations, []);

    const reportText = formatCounterfactualReport(first);
    assert.match(reportText, /Overall gate: PASS/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('negative invariant test rejects any evaluator collapsing blind or unavailable reads to observed-quiet', () => {
  const archive = loadReplayArchive();
  const blindPacket = archive.packets.find((packet) => packet.id === 'archive-cloud-obscured-blind');
  assert.ok(blindPacket, 'expected archive-cloud-obscured-blind fixture packet');

  const brokenSnapshot = evaluateReplayPacket(blindPacket, {
    assess: (observations, mediaProvenance, options) => ({
      ...assessPhysicalCorroboration(observations, mediaProvenance, options),
      state: 'observed-quiet',
    }),
  });

  assert.equal(brokenSnapshot.state, 'observed-quiet');
  assert.ok(brokenSnapshot.invariantViolations.length >= 1);

  const report = runCounterfactualReplay({
    assess: (observations, mediaProvenance, options) => {
      const real = assessPhysicalCorroboration(observations, mediaProvenance, options);
      if (observations.some((obs) => obs.state === 'blind' || obs.state === 'unavailable')) {
        return { ...real, state: 'observed-quiet' };
      }
      return real;
    },
  });

  assert.equal(report.ok, false);
  assert.ok(report.invariantViolations.length > 0);
});

test('counterfactual policy shifts measure abstention, holdout calibration, and recycled dHash effects', () => {
  // Raising floor to 0.85 abstains borderline 0.78 claims without violating holdout calibration.
  const stricter = runCounterfactualReplay({ minLocationConfidence: 0.85 });
  assert.equal(stricter.ok, true);
  assert.equal(stricter.holdout.ok, true);
  const borderlineChange = stricter.diff.changes.find(
    (entry) => entry.id === 'archive-borderline-confidence-078',
  );
  assert.ok(borderlineChange, 'expected borderline 0.78 packet to change when floor moves to 0.85');
  assert.equal(borderlineChange.baselineState, 'sensor-corroborated');
  assert.equal(borderlineChange.candidateState, 'media-only-unconfirmed');
  assert.equal(borderlineChange.baselineLocationAbstained, false);
  assert.equal(borderlineChange.candidateLocationAbstained, true);

  // Lowering floor to 0.60 leaks sub-floor 0.68 claims AND trips the unseen-uploader holdout gate.
  const looser = runCounterfactualReplay({ minLocationConfidence: 0.6 });
  const subfloorChange = looser.diff.changes.find(
    (entry) => entry.id === 'archive-subfloor-confidence-068',
  );
  assert.ok(subfloorChange, 'expected sub-floor 0.68 packet to flip when floor drops to 0.60');
  assert.equal(subfloorChange.baselineState, 'media-only-unconfirmed');
  assert.equal(subfloorChange.candidateState, 'sensor-corroborated');
  assert.ok(looser.holdout.metrics.confidentWrongCount > 0);
  assert.equal(looser.holdout.ok, false);
  assert.equal(looser.ok, false);

  // Tightening dHash Hamming distance to 0 prevents near-duplicate historical match, drops override, and fails gate invariants.
  const exactOnly = runCounterfactualReplay({ maxHammingDistance: 0 });
  const recycledChange = exactOnly.diff.changes.find(
    (entry) => entry.id === 'archive-recycled-dhash-override',
  );
  assert.ok(recycledChange, 'expected recycled dHash packet to change when maxHammingDistance=0');
  assert.equal(recycledChange.baselineState, 'contested-or-recycled');
  assert.equal(recycledChange.candidateState, 'sensor-corroborated');
  assert.equal(recycledChange.baselineRecycled, true);
  assert.equal(recycledChange.candidateRecycled, false);
  assert.ok(recycledChange.baselineOverrides.includes('rule:recycled_media_override'));
  assert.ok(!recycledChange.candidateOverrides.includes('rule:recycled_media_override'));
  assert.equal(exactOnly.ok, false);
  assert.ok(
    exactOnly.invariantViolations.some(
      (entry) => entry.phase === 'candidate' && entry.id === 'archive-recycled-dhash-override',
    ),
  );
});

test('bootstrap endpoints do not invoke or pre-warm physical verdict verification keys', () => {
  const bootstrapSrc = readFileSync(resolve(REPO_ROOT, 'api/bootstrap.js'), 'utf8');
  const tierKeysSrc = readFileSync(resolve(REPO_ROOT, 'api/_bootstrap-tier-keys.js'), 'utf8');

  for (const [label, src] of [
    ['api/bootstrap.js', bootstrapSrc],
    ['api/_bootstrap-tier-keys.js', tierKeysSrc],
  ]) {
    assert.ok(!src.includes('physical:verdict:'), `${label} must not touch physical:verdict: keys`);
    assert.ok(!src.includes('verify-claim-physical'), `${label} must not reference verify-claim-physical`);
  }
});

test('counterfactual replay CLI outputs valid JSON on baseline and exits non-zero with --fail-on-diff on policy shift', () => {
  const raw = execFileSync(process.execPath, [REPLAY_SCRIPT_PATH, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(raw);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.diff.changedCount, 0);
  assert.equal(parsed.e2eAdversarialReplay?.ok, true);
  assert.equal(parsed.e2eAdversarialReplay?.total, 10);
  assert.equal(parsed.e2eAdversarialReplay?.passed, 10);

  assert.throws(
    () => {
      execFileSync(
        process.execPath,
        [REPLAY_SCRIPT_PATH, '--min-confidence', '0.85', '--fail-on-diff', '--json'],
        { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' },
      );
    },
    (err) => {
      assert.equal(typeof err.status, 'number');
      assert.notEqual(err.status, 0);
      const report = JSON.parse(String(err.stdout));
      assert.equal(report.ok, true);
      assert.ok(report.diff.changedCount >= 1);
      return true;
    },
  );
});

test('end-to-end adversarial replay executes all 10 frozen-Redis pipeline scenarios offline', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('End-to-end adversarial replay must run with zero live network fetches');
  };
  try {
    const e2e = await runEndToEndAdversarialReplay();
    assert.equal(e2e.ok, true);
    assert.equal(e2e.total, 10);
    assert.equal(e2e.passed, 10);
    assert.equal(e2e.failed, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
