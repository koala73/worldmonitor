// Pure contract, three-way Read Outcome, and VerdictTrace replay tests (#11761).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLAIM_CATEGORIES,
  DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE,
  PRIMARY_MODALITIES_BY_CATEGORY,
  assessPhysicalCorroboration,
  isValidSpacetime,
  normalizeObservation,
  replayPhysicalIncidents,
} from '../shared/physical-corroboration.ts';
import { runPhysicalVerificationEval } from '../scripts/eval-physical-verification.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeSpacetime(overrides = {}) {
  return {
    lat: 36.2,
    lon: 37.1,
    radiusKm: 20,
    windowStartMs: 1_789_000_000_000,
    windowEndMs: 1_789_086_400_000,
    source: 'explicit',
    locationConfidence: 0.9,
    ...overrides,
  };
}

function makeObs(modality, state, overrides = {}) {
  return {
    modality,
    state,
    summary: `${modality} is ${state}`,
    sourceKey: `test:${modality}:v1`,
    evidenceIds: [`ev:${modality}:${state}`],
    reasonCode: `reason_${state}`,
    ...overrides,
  };
}

describe('PhysicalCorroboration state transitions and rule precedence', () => {
  it('emits sensor-corroborated when a sensor corroborates with confident location', () => {
    const res = assessPhysicalCorroboration(
      [makeObs('thermal', 'corroborated'), makeObs('orbital', 'quiet')],
      null,
      {
        claim: 'Storage depot fire confirmed',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: makeSpacetime(),
        hasTextOrMediaEvidence: true,
      },
    );
    assert.equal(res.state, 'sensor-corroborated');
    assert.deepEqual(res.corroboratedModalities, ['thermal']);
    assert.deepEqual(res.quietModalities, ['orbital']);
    assert.equal(res.locationAbstained, false);
    assert.equal(res.degraded, false);
    assert.deepEqual(res.trace.overrides, []);
    assert.equal(res.trace.finalState, 'sensor-corroborated');
  });

  it('emits observed-quiet only when all primary modalities are quiet', () => {
    const res = assessPhysicalCorroboration(
      [makeObs('orbital', 'quiet', { cloudCoverPct: 5 }), makeObs('thermal', 'quiet')],
      null,
      {
        claim: 'Industrial blaze at terminal',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: makeSpacetime(),
      },
    );
    assert.equal(res.state, 'observed-quiet');
    assert.deepEqual(res.quietModalities, ['orbital', 'thermal']);
    assert.equal(res.degraded, false);
  });

  it('emits sensors-blind when non-primary modalities are quiet but primary modalities are missing', () => {
    const res = assessPhysicalCorroboration(
      [makeObs('thermal', 'quiet')],
      null,
      {
        claim: 'Airspace closed at airport',
        claimCategory: 'airspace_closure',
        resolvedSpacetime: makeSpacetime(),
      },
    );
    assert.equal(res.state, 'sensors-blind');
    assert.ok(res.trace.rulesEvaluated.includes('rule:missing_primary_modality'));
  });

  it('emits unavailable when all primary modalities are unavailable and marks degraded', () => {
    const res = assessPhysicalCorroboration(
      [makeObs('aviation', 'unavailable')],
      null,
      {
        claim: 'Airport departures halted',
        claimCategory: 'airspace_closure',
        resolvedSpacetime: makeSpacetime(),
        hasTextOrMediaEvidence: false,
      },
    );
    assert.equal(res.state, 'unavailable');
    assert.equal(res.degraded, true);
    assert.deepEqual(res.unavailableModalities, ['aviation']);
  });

  it('falls back to media-only-unconfirmed when zero sensors ran and text/media evidence exists', () => {
    const res = assessPhysicalCorroboration([], null, {
      claim: 'Protests block main highway',
      claimCategory: 'general',
      resolvedSpacetime: makeSpacetime(),
      hasTextOrMediaEvidence: true,
    });
    assert.equal(res.state, 'media-only-unconfirmed');
    assert.deepEqual(res.trace.overrides.map((o) => o.ruleId), ['rule:media_only_fallback']);
  });

  it('overrides corroborated sensors to contested-or-recycled when media is recycled across windows', () => {
    const res = assessPhysicalCorroboration(
      [makeObs('thermal', 'corroborated')],
      {
        originCount: 1,
        repostCount: 22,
        recycledAcrossWindows: true,
        priorSeenAt: '2024-05-01T10:00:00Z',
        priorTitle: 'Earlier refinery fire',
      },
      {
        claim: 'Strike sparks refinery blaze',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: makeSpacetime(),
        hasTextOrMediaEvidence: true,
      },
    );
    assert.equal(res.state, 'contested-or-recycled');
    assert.equal(res.trace.overrides.length, 1);
    assert.equal(res.trace.overrides[0]?.ruleId, 'rule:recycled_media_override');
    assert.equal(res.trace.overrides[0]?.fromState, 'sensor-corroborated');
    assert.equal(res.trace.overrides[0]?.toState, 'contested-or-recycled');
    assert.match(res.trace.overrides[0]?.reason ?? '', /2024-05-01T10:00:00Z/);
  });
});

describe('Three-way Read Outcome safety invariant', () => {
  it('never produces observed-quiet across any category when a primary modality is blind or unavailable', () => {
    for (const category of CLAIM_CATEGORIES) {
      const primaries = PRIMARY_MODALITIES_BY_CATEGORY[category];
      for (const tainted of primaries) {
        for (const badState of ['blind', 'unavailable']) {
          const observations = primaries.map((modality) =>
            modality === tainted ? makeObs(modality, badState) : makeObs(modality, 'quiet'),
          );
          const res = assessPhysicalCorroboration(observations, null, {
            claim: `Test ${category} with ${tainted}=${badState}`,
            claimCategory: category,
            resolvedSpacetime: makeSpacetime(),
            hasTextOrMediaEvidence: false,
          });
          assert.notEqual(
            res.state,
            'observed-quiet',
            `Expected ${category} with ${tainted}=${badState} not to collapse into observed-quiet`,
          );
          assert.equal(res.degraded, badState === 'unavailable');
        }
      }
    }
  });
});

describe('Fail-closed malformed input and spacetime gating', () => {
  it('coerces unknown sensor states and invalid cloud cover percentages to unavailable', () => {
    const badStateObs = normalizeObservation({
      modality: 'orbital',
      state: 'unknown_bogus',
      summary: 'bad state',
      sourceKey: 'test:orbital',
      evidenceIds: ['ev:1', ''],
      reasonCode: 'ok',
    });
    assert.equal(badStateObs.state, 'unavailable');
    assert.equal(badStateObs.reasonCode, 'invalid_sensor_state');
    assert.deepEqual(badStateObs.evidenceIds, ['ev:1']);

    const badCloudHigh = normalizeObservation(makeObs('orbital', 'quiet', { cloudCoverPct: 150 }));
    assert.equal(badCloudHigh.state, 'unavailable');
    assert.equal(badCloudHigh.reasonCode, 'invalid_cloud_cover');

    const badCloudNaN = normalizeObservation(makeObs('orbital', 'quiet', { cloudCoverPct: Number.NaN }));
    assert.equal(badCloudNaN.state, 'unavailable');
    assert.equal(badCloudNaN.reasonCode, 'invalid_cloud_cover');
  });

  it('rejects invalid coordinates and inverted time windows in isValidSpacetime', () => {
    assert.equal(isValidSpacetime(null), false);
    assert.equal(isValidSpacetime(makeSpacetime({ lat: 999 })), false);
    assert.equal(isValidSpacetime(makeSpacetime({ lon: -200 })), false);
    assert.equal(isValidSpacetime(makeSpacetime({ radiusKm: 0 })), false);
    assert.equal(
      isValidSpacetime(
        makeSpacetime({ windowStartMs: 2_000_000, windowEndMs: 1_000_000 }),
      ),
      false,
    );
    assert.equal(isValidSpacetime(makeSpacetime({ locationConfidence: 1.2 })), false);
    assert.equal(isValidSpacetime(makeSpacetime()), true);
  });

  it('abstains below threshold (0.749) and permits pinning at threshold (0.75)', () => {
    const below = assessPhysicalCorroboration([makeObs('thermal', 'corroborated')], null, {
      claim: 'Border fire',
      claimCategory: 'fire_industrial',
      resolvedSpacetime: makeSpacetime({
        source: 'geocoder',
        locationConfidence: DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE - 0.001,
      }),
      hasTextOrMediaEvidence: true,
    });
    assert.equal(below.locationAbstained, true);
    assert.equal(below.state, 'media-only-unconfirmed');
    assert.equal(below.trace.overrides[0]?.ruleId, 'rule:location_confidence_gate');

    const atFloor = assessPhysicalCorroboration([makeObs('thermal', 'corroborated')], null, {
      claim: 'Border fire',
      claimCategory: 'fire_industrial',
      resolvedSpacetime: makeSpacetime({
        source: 'geocoder',
        locationConfidence: DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE,
      }),
      hasTextOrMediaEvidence: true,
    });
    assert.equal(atFloor.locationAbstained, false);
    assert.equal(atFloor.state, 'sensor-corroborated');

    const explicitAbstained = assessPhysicalCorroboration([makeObs('thermal', 'corroborated')], null, {
      claim: 'Border fire',
      claimCategory: 'fire_industrial',
      resolvedSpacetime: makeSpacetime({ source: 'abstained', locationConfidence: 0.99 }),
      hasTextOrMediaEvidence: false,
    });
    assert.equal(explicitAbstained.locationAbstained, true);
    assert.equal(explicitAbstained.state, 'sensors-blind');
  });
});

describe('Trace determinism and order invariance', () => {
  it('produces identical verdicts, modality lists, evidence IDs, and overrides regardless of input order', () => {
    const obsA = makeObs('seismic', 'corroborated', { evidenceIds: ['eq:2', 'eq:1'] });
    const obsB = makeObs('orbital', 'blind', { cloudCoverPct: 85, evidenceIds: ['stac:1'] });
    const obsC = makeObs('thermal', 'quiet', { evidenceIds: ['firms:1'] });
    const opts = {
      claim: 'Blast felt near port',
      claimCategory: 'kinetic_strike',
      resolvedSpacetime: makeSpacetime(),
      hasTextOrMediaEvidence: true,
    };

    const forward = assessPhysicalCorroboration([obsA, obsB, obsC], null, opts);
    const reversed = assessPhysicalCorroboration([obsC, obsB, obsA], null, opts);
    assert.deepEqual(reversed, forward);
  });
});

describe('Frozen incident replay integration and invariant enforcement', () => {
  it('passes all frozen incident cases via scripts/eval-physical-verification.mjs', () => {
    const report = runPhysicalVerificationEval();
    assert.ok(report.total >= 12, `expected at least 12 fixture cases, got ${report.total}`);
    assert.equal(report.failed, 0, `unexpected failures: ${JSON.stringify(report.failures)}`);
    assert.deepEqual(report.invariantViolations, []);
  });

  it('flags invariant violations if an implementation ever collapses blind/unavailable into observed-quiet', () => {
    const summary = replayPhysicalIncidents([
      {
        id: 'synthetic-mismatch',
        claim: 'Synthetic mismatch test',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: makeSpacetime(),
        observations: [makeObs('thermal', 'quiet'), makeObs('orbital', 'blind')],
        expectedState: 'observed-quiet',
      },
    ]);
    assert.equal(summary.failed, 1);
    assert.equal(summary.cases[0]?.actualState, 'sensors-blind');
  });
});

describe('Bundle and runtime isolation of shared/physical-corroboration.ts', () => {
  it('contains zero Node, server, or dashboard imports and only erasable TypeScript syntax', () => {
    const source = readFileSync(resolve(repoRoot, 'shared/physical-corroboration.ts'), 'utf8');
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    assert.equal(/(?:^|\n)\s*import\b|\bfrom\s+['"]/.test(codeOnly), false, 'shared/physical-corroboration.ts must have zero imports');
    assert.equal(/\bnode:|src\/|server\//.test(codeOnly), false, 'unexpected runtime-specific path reference');
    assert.equal(/\benum\s+|\bnamespace\s+/.test(codeOnly), false, 'must use erasable TS only (no enum/namespace)');
  });
});
