// Pure contract, three-way Read Outcome, and VerdictTrace replay tests (#11761).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLAIM_CATEGORIES,
  CORROBORATION_ELIGIBLE_MODALITIES_BY_CATEGORY,
  DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE,
  PRIMARY_MODALITIES_BY_CATEGORY,
  assessPhysicalCorroboration,
  classifyClaimCategory,
  isValidSpacetime,
  normalizeObservation,
  replayPhysicalIncidents,
} from '../shared/physical-corroboration.ts';
import {
  SUPPORTED_SCHEMA_VERSION,
  loadIncidentFixtures,
  runPhysicalVerificationEval,
} from '../scripts/eval-physical-verification.mjs';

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
    observedAtMs: 1_789_040_000_000,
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

  it('emits sensors-blind when only a subset of primary modalities is quiet (partial primary coverage)', () => {
    const res = assessPhysicalCorroboration(
      [makeObs('thermal', 'quiet')],
      null,
      {
        claim: 'Airstrike reported near industrial site',
        claimCategory: 'kinetic_strike',
        resolvedSpacetime: makeSpacetime(),
      },
    );
    assert.equal(res.state, 'sensors-blind');
    assert.ok(res.trace.rulesEvaluated.includes('rule:partial_primary_coverage'));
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

  it('never collapses into observed-quiet when all primary modalities are quiet but a non-primary modality is blind or unavailable', () => {
    const resBlind = assessPhysicalCorroboration(
      [makeObs('aviation', 'quiet'), makeObs('orbital', 'blind')],
      null,
      {
        claim: 'NOTAM airspace restriction reported',
        claimCategory: 'airspace_closure',
        resolvedSpacetime: makeSpacetime(),
        hasTextOrMediaEvidence: false,
      },
    );
    assert.equal(resBlind.state, 'sensors-blind');
    assert.equal(resBlind.degraded, false);
    assert.ok(resBlind.trace.rulesEvaluated.includes('rule:sensor_blind_or_unavailable'));

    const resUnavailable = assessPhysicalCorroboration(
      [makeObs('aviation', 'quiet'), makeObs('orbital', 'unavailable')],
      null,
      {
        claim: 'NOTAM airspace restriction reported',
        claimCategory: 'airspace_closure',
        resolvedSpacetime: makeSpacetime(),
        hasTextOrMediaEvidence: false,
      },
    );
    assert.equal(resUnavailable.state, 'sensors-blind');
    assert.equal(resUnavailable.degraded, true);
    assert.ok(resUnavailable.trace.rulesEvaluated.includes('rule:sensor_blind_or_unavailable'));
  });

  it('treats out-of-window and untimestamped quiet or corroborated observations as blind and non-finite timestamps as unavailable', () => {
    const windowSpacetime = makeSpacetime({ windowStartMs: 1000, windowEndMs: 2000 });

    const beforeWindow = assessPhysicalCorroboration(
      [
        makeObs('thermal', 'quiet', { observedAtMs: 999 }),
        makeObs('orbital', 'quiet', { observedAtMs: 1500 }),
      ],
      null,
      {
        claim: 'Refinery fire outside claim start',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: windowSpacetime,
      },
    );
    assert.equal(beforeWindow.state, 'sensors-blind');
    assert.equal(beforeWindow.degraded, false);
    assert.deepEqual(beforeWindow.quietModalities, ['orbital']);
    assert.deepEqual(beforeWindow.blindModalities, ['thermal']);

    const afterWindow = assessPhysicalCorroboration(
      [
        makeObs('thermal', 'quiet', { observedAtMs: 1500 }),
        makeObs('orbital', 'quiet', { observedAtMs: 2001 }),
      ],
      null,
      {
        claim: 'Refinery fire outside claim end',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: windowSpacetime,
      },
    );
    assert.equal(afterWindow.state, 'sensors-blind');
    assert.deepEqual(afterWindow.blindModalities, ['orbital']);

    const missingQuietTimestamp = assessPhysicalCorroboration(
      [
        makeObs('thermal', 'quiet', { observedAtMs: undefined }),
        makeObs('orbital', 'quiet', { observedAtMs: 1500 }),
      ],
      null,
      {
        claim: 'Missing timestamp cannot prove quiet',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: windowSpacetime,
      },
    );
    assert.equal(missingQuietTimestamp.state, 'sensors-blind');
    assert.deepEqual(missingQuietTimestamp.blindModalities, ['thermal']);

    const missingCorroboratedTimestamp = assessPhysicalCorroboration(
      [
        makeObs('thermal', 'corroborated', { observedAtMs: undefined }),
        makeObs('orbital', 'quiet', { observedAtMs: 1500 }),
      ],
      null,
      {
        claim: 'Missing timestamp cannot corroborate claim window',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: windowSpacetime,
      },
    );
    assert.equal(missingCorroboratedTimestamp.state, 'sensors-blind');
    assert.equal(missingCorroboratedTimestamp.degraded, false);
    assert.deepEqual(missingCorroboratedTimestamp.corroboratedModalities, []);
    assert.deepEqual(missingCorroboratedTimestamp.blindModalities, ['thermal']);

    const timelyCorroborated = assessPhysicalCorroboration(
      [
        makeObs('thermal', 'corroborated', { observedAtMs: 1500 }),
        makeObs('orbital', 'quiet', { observedAtMs: 1500 }),
      ],
      null,
      {
        claim: 'Timely thermal detection corroborates current claim',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: windowSpacetime,
      },
    );
    assert.equal(timelyCorroborated.state, 'sensor-corroborated');
    assert.deepEqual(timelyCorroborated.corroboratedModalities, ['thermal']);

    const nonFiniteCorroborated = assessPhysicalCorroboration(
      [
        makeObs('thermal', 'corroborated', { observedAtMs: Number.NaN }),
        makeObs('orbital', 'corroborated', { observedAtMs: Number.NaN }),
      ],
      null,
      {
        claim: 'Non-finite timestamps yield unavailable',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: windowSpacetime,
      },
    );
    assert.equal(nonFiniteCorroborated.state, 'unavailable');
    assert.equal(nonFiniteCorroborated.degraded, true);
    assert.deepEqual(nonFiniteCorroborated.unavailableModalities, ['orbital', 'thermal']);

    const staleCorroborated = assessPhysicalCorroboration(
      [
        makeObs('thermal', 'corroborated', { observedAtMs: 999 }),
        makeObs('orbital', 'quiet', { observedAtMs: 1500 }),
      ],
      null,
      {
        claim: 'Prior-window thermal detection cannot corroborate current claim',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: windowSpacetime,
      },
    );
    assert.equal(staleCorroborated.state, 'sensors-blind');
    assert.deepEqual(staleCorroborated.corroboratedModalities, []);
    assert.deepEqual(staleCorroborated.blindModalities, ['thermal']);

    const atBoundaries = assessPhysicalCorroboration(
      [
        makeObs('thermal', 'quiet', { observedAtMs: 1000 }),
        makeObs('orbital', 'quiet', { observedAtMs: 2000 }),
      ],
      null,
      {
        claim: 'Timely observations right on inclusive window bounds',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: windowSpacetime,
      },
    );
    assert.equal(atBoundaries.state, 'observed-quiet');
    assert.deepEqual(atBoundaries.quietModalities, ['orbital', 'thermal']);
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

    const badObservedAt = normalizeObservation(makeObs('orbital', 'quiet', { observedAtMs: Number.NaN }));
    assert.equal(badObservedAt.state, 'unavailable');
    assert.equal(badObservedAt.reasonCode, 'invalid_observed_at');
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

  it('snapshots resolvedSpacetime in VerdictTrace so later caller mutations do not alter the trace', () => {
    const spacetime = makeSpacetime({ locationConfidence: 0.92 });
    const res = assessPhysicalCorroboration([makeObs('thermal', 'corroborated')], null, {
      claim: 'Port tank fire',
      claimCategory: 'fire_industrial',
      resolvedSpacetime: spacetime,
    });
    spacetime.locationConfidence = 0.1;
    assert.equal(res.trace.resolvedSpacetime?.locationConfidence, 0.92);
  });
});

describe('Frozen incident replay integration and invariant enforcement', () => {
  it('passes all frozen incident cases via scripts/eval-physical-verification.mjs', () => {
    const report = runPhysicalVerificationEval();
    assert.equal(report.schemaVersion, SUPPORTED_SCHEMA_VERSION);
    assert.ok(report.total >= 13, `expected at least 13 fixture cases, got ${report.total}`);
    assert.equal(report.failed, 0, `unexpected failures: ${JSON.stringify(report.failures)}`);
    assert.deepEqual(report.invariantViolations, []);
  });

  it('reports expected-state mismatches without spuriously flagging invariant violations when the verdict is valid', () => {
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
    assert.equal(summary.cases[0]?.invariantViolation, null);
    assert.deepEqual(summary.invariantViolations, []);
  });

  it('triggers the invariant violation guard when a buggy evaluator collapses blind/unavailable primary reads into observed-quiet', () => {
    const baseResult = assessPhysicalCorroboration(
      [makeObs('thermal', 'quiet'), makeObs('orbital', 'quiet')],
      null,
      { claim: 'Buggy evaluator test', claimCategory: 'fire_industrial', resolvedSpacetime: makeSpacetime() },
    );
    const summary = replayPhysicalIncidents(
      [
        {
          id: 'buggy-blind-to-quiet',
          claim: 'Buggy evaluator test',
          claimCategory: 'fire_industrial',
          resolvedSpacetime: makeSpacetime(),
          observations: [makeObs('thermal', 'quiet'), makeObs('orbital', 'blind')],
          expectedState: 'observed-quiet',
        },
      ],
      {
        assess: () => ({
          ...baseResult,
          state: 'observed-quiet',
          trace: { ...baseResult.trace, finalState: 'observed-quiet' },
        }),
      },
    );
    assert.equal(summary.failed, 1);
    assert.equal(summary.cases[0]?.passed, false);
    assert.equal(
      summary.cases[0]?.invariantViolation,
      'blind/unavailable sensor collapsed into observed-quiet',
    );
    assert.equal(summary.invariantViolations.length, 1);
    assert.equal(summary.invariantViolations[0]?.id, 'buggy-blind-to-quiet');
  });

  it('triggers the invariant violation guard when a buggy evaluator collapses a non-primary blind or unavailable read into observed-quiet', () => {
    const baseResult = assessPhysicalCorroboration(
      [makeObs('aviation', 'quiet'), makeObs('orbital', 'quiet')],
      null,
      { claim: 'Non-primary blind bug', claimCategory: 'airspace_closure', resolvedSpacetime: makeSpacetime() },
    );
    const summary = replayPhysicalIncidents(
      [
        {
          id: 'buggy-nonprimary-blind-to-quiet',
          claim: 'Non-primary blind bug',
          claimCategory: 'airspace_closure',
          resolvedSpacetime: makeSpacetime(),
          observations: [makeObs('aviation', 'quiet'), makeObs('orbital', 'blind')],
          expectedState: 'observed-quiet',
        },
        {
          id: 'buggy-nonprimary-unavailable-to-quiet',
          claim: 'Non-primary unavailable bug',
          claimCategory: 'airspace_closure',
          resolvedSpacetime: makeSpacetime(),
          observations: [makeObs('aviation', 'quiet'), makeObs('orbital', 'unavailable')],
          expectedState: 'observed-quiet',
        },
      ],
      {
        assess: () => ({
          ...baseResult,
          state: 'observed-quiet',
          trace: { ...baseResult.trace, finalState: 'observed-quiet' },
        }),
      },
    );
    assert.equal(summary.failed, 2);
    assert.equal(summary.invariantViolations.length, 2);
    for (const c of summary.cases) {
      assert.equal(c.passed, false);
      assert.equal(c.invariantViolation, 'blind/unavailable sensor collapsed into observed-quiet');
    }
  });

  it('triggers the invariant violation guard when a buggy evaluator collapses out-of-window or untimestamped quiet reads into observed-quiet', () => {
    const windowSpacetime = makeSpacetime({ windowStartMs: 1000, windowEndMs: 2000 });
    const baseResult = assessPhysicalCorroboration(
      [
        makeObs('thermal', 'quiet', { observedAtMs: 1500 }),
        makeObs('orbital', 'quiet', { observedAtMs: 1500 }),
      ],
      null,
      { claim: 'Timeliness invariant test', claimCategory: 'fire_industrial', resolvedSpacetime: windowSpacetime },
    );
    const summary = replayPhysicalIncidents(
      [
        {
          id: 'buggy-out-of-window-quiet',
          claim: 'Out of window quiet bug',
          claimCategory: 'fire_industrial',
          resolvedSpacetime: windowSpacetime,
          observations: [
            makeObs('thermal', 'quiet', { observedAtMs: 999 }),
            makeObs('orbital', 'quiet', { observedAtMs: 1500 }),
          ],
          expectedState: 'observed-quiet',
        },
        {
          id: 'buggy-missing-timestamp-quiet',
          claim: 'Missing timestamp quiet bug',
          claimCategory: 'fire_industrial',
          resolvedSpacetime: windowSpacetime,
          observations: [
            makeObs('thermal', 'quiet', { observedAtMs: undefined }),
            makeObs('orbital', 'quiet', { observedAtMs: 1500 }),
          ],
          expectedState: 'observed-quiet',
        },
      ],
      {
        assess: () => ({
          ...baseResult,
          state: 'observed-quiet',
          trace: { ...baseResult.trace, finalState: 'observed-quiet' },
        }),
      },
    );
    assert.equal(summary.failed, 2);
    assert.equal(summary.invariantViolations.length, 2);
    for (const c of summary.cases) {
      assert.equal(c.passed, false);
      assert.equal(c.invariantViolation, 'blind/unavailable sensor collapsed into observed-quiet');
    }
  });

  it('triggers the invariant violation guard when a buggy evaluator returns observed-quiet with incomplete primary coverage', () => {
    const baseResult = assessPhysicalCorroboration(
      [makeObs('thermal', 'quiet'), makeObs('orbital', 'quiet'), makeObs('seismic', 'quiet')],
      null,
      { claim: 'Incomplete coverage bug', claimCategory: 'kinetic_strike', resolvedSpacetime: makeSpacetime() },
    );
    const summary = replayPhysicalIncidents(
      [
        {
          id: 'buggy-partial-to-quiet',
          claim: 'Incomplete coverage bug',
          claimCategory: 'kinetic_strike',
          resolvedSpacetime: makeSpacetime(),
          observations: [makeObs('thermal', 'quiet')],
          expectedState: 'observed-quiet',
        },
      ],
      {
        assess: () => ({
          ...baseResult,
          state: 'observed-quiet',
          trace: { ...baseResult.trace, finalState: 'observed-quiet' },
        }),
      },
    );
    assert.equal(summary.failed, 1);
    assert.equal(summary.cases[0]?.passed, false);
    assert.equal(
      summary.cases[0]?.invariantViolation,
      'incomplete primary coverage collapsed into observed-quiet',
    );
    assert.equal(summary.invariantViolations.length, 1);
  });

  it('triggers the invariant violation guard when trace.finalState diverges from result.state', () => {
    const baseResult = assessPhysicalCorroboration(
      [makeObs('aviation', 'corroborated')],
      null,
      { claim: 'Divergent trace test', claimCategory: 'airspace_closure', resolvedSpacetime: makeSpacetime() },
    );
    const summary = replayPhysicalIncidents(
      [
        {
          id: 'buggy-trace-divergence',
          claim: 'Divergent trace test',
          claimCategory: 'airspace_closure',
          resolvedSpacetime: makeSpacetime(),
          observations: [makeObs('aviation', 'corroborated')],
          expectedState: 'sensor-corroborated',
        },
      ],
      {
        assess: () => ({
          ...baseResult,
          state: 'sensor-corroborated',
          trace: { ...baseResult.trace, finalState: 'sensors-blind' },
        }),
      },
    );
    assert.equal(summary.failed, 1);
    assert.equal(summary.cases[0]?.passed, false);
    assert.match(summary.cases[0]?.invariantViolation ?? '', /trace\.finalState/);
    assert.equal(summary.invariantViolations.length, 1);
  });

  it('rejects missing, non-integer, or unsupported fixture schemaVersion values in loadIncidentFixtures', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'wm-phys-'));
    try {
      const missingPath = join(tempDir, 'missing-version.json');
      writeFileSync(missingPath, JSON.stringify({ cases: [] }));
      assert.throws(() => loadIncidentFixtures(missingPath), /Unsupported fixture schemaVersion/);

      const stringPath = join(tempDir, 'string-version.json');
      writeFileSync(stringPath, JSON.stringify({ schemaVersion: '1', cases: [] }));
      assert.throws(() => loadIncidentFixtures(stringPath), /Unsupported fixture schemaVersion/);

      const newerPath = join(tempDir, 'v2.json');
      writeFileSync(newerPath, JSON.stringify({ schemaVersion: 2, cases: [] }));
      assert.throws(() => loadIncidentFixtures(newerPath), /Unsupported fixture schemaVersion/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Hardened classification and category corroboration gates', () => {
  it('classifies seismic_event cleanly and rejects non-kinetic strikes, cyberattacks, bare attack/hit, and idiomatic fire claims', () => {
    assert.equal(classifyClaimCategory('M6.2 earthquake hits central Taiwan'), 'seismic_event');
    assert.equal(classifyClaimCategory('Magnitude 5.8 tremor felt near Athens'), 'seismic_event');
    assert.equal(classifyClaimCategory('Magnitude-3.8 earthquake hits northern Tehran'), 'seismic_event');
    assert.equal(classifyClaimCategory('Mw 5.2 earthquake near Tehran'), 'seismic_event');
    assert.equal(classifyClaimCategory('Mw 5.2 near Tehran'), 'seismic_event');
    assert.equal(classifyClaimCategory('A magnitude 5.2 explosion rocked the Isfahan refinery'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('A magnitude 5.2 strike hit Isfahan'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Bomb exploded at magnitude 5.2 near Isfahan'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Warhead impact of magnitude 4.6 near depot'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Explosive device detonated near base'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Mortar and grenade attack near outpost'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Magnitude 4.6 object sighted over desert'), 'general');
    assert.equal(classifyClaimCategory('M6.1 earthquake strikes central Taiwan'), 'seismic_event');
    assert.equal(classifyClaimCategory('Dockworkers labor strike halts operations'), 'general');
    assert.equal(classifyClaimCategory('Dockworkers go on strike at Rotterdam harbor'), 'general');
    assert.equal(classifyClaimCategory('Trade summit held near Rotterdam harbor'), 'general');
    assert.equal(classifyClaimCategory('A burning issue for shipping regulators'), 'general');
    assert.equal(classifyClaimCategory('Prisoners begin hunger strike over conditions'), 'general');
    assert.equal(classifyClaimCategory('Transit workers go on strike in Berlin'), 'general');
    assert.equal(classifyClaimCategory('Cyberattack disrupts municipal web portal'), 'general');
    assert.equal(classifyClaimCategory('Bare attack criticized in parliamentary speech'), 'general');
    assert.equal(classifyClaimCategory('Heatwave hits southern coast'), 'general');
    assert.equal(classifyClaimCategory('Troops under fire agree to fragile ceasefire'), 'general');
    assert.equal(classifyClaimCategory('Firmware vM1.0 release notes published'), 'general');
    assert.equal(classifyClaimCategory('Firmware M6.2 release notes published'), 'general');
    assert.equal(classifyClaimCategory('MW 5 turbine capacity test in Munich'), 'general');
    assert.equal(classifyClaimCategory('MW 5.2 turbine capacity test in Munich'), 'general');

    assert.equal(classifyClaimCategory('Missile strike hits fuel depot near Bandar Abbas'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Bombing at JFK airport left flights cancelled'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Missile strike at JFK airport delays flights'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Drone attack near airport halts departures'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Strike at JFK airport left flights cancelled'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Pilots strike at JFK airport left flights cancelled'), 'airspace_closure');
    assert.equal(classifyClaimCategory('Explosions in Tehran, internet down in Iran'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Airstrike on refinery; internet outage reported across Iran'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Strikes hit Tehran, internet outage reported across Iran'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Power outage strikes Tehran substation'), 'infra_outage');
    assert.equal(classifyClaimCategory('Major grid outage strikes Kyiv region'), 'infra_outage');
    assert.equal(classifyClaimCategory('Wildfire strikes near Los Angeles'), 'fire_industrial');
    assert.equal(classifyClaimCategory('Blaze strikes warehouse district near JFK'), 'fire_industrial');
    assert.equal(classifyClaimCategory('Wildfire near JFK airport delays flights'), 'fire_industrial');
    assert.equal(classifyClaimCategory('Wildfire near Tehran disrupts internet'), 'fire_industrial');
    assert.equal(classifyClaimCategory('Heatwave strikes Athens'), 'general');
    assert.equal(classifyClaimCategory('Air raid in Tehran, internet down in Iran'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('Artillery shells hit depot near Tehran'), 'kinetic_strike');
    assert.equal(classifyClaimCategory('M6.2 earthquake hits Tehran, knocking out internet'), 'seismic_event');
    assert.equal(classifyClaimCategory('M6.2 earthquake hits Tokyo; airport flights delayed'), 'seismic_event');
    assert.equal(classifyClaimCategory('Refinery fire reported at Abadan'), 'fire_industrial');
    assert.equal(classifyClaimCategory('Oil tanker attacked near Bab el-Mandeb'), 'maritime_incident');
    assert.equal(classifyClaimCategory('Tanker burning near Suez'), 'maritime_incident');
    assert.equal(classifyClaimCategory('Tanker strike near Strait of Hormuz'), 'maritime_incident');
    assert.equal(classifyClaimCategory('NOTAM airspace closure closes Beirut airport runway'), 'airspace_closure');
    assert.equal(classifyClaimCategory('Major internet outage across Tehran'), 'infra_outage');
  });

  it('ignores corroboration from ineligible modalities without returning corroborated', () => {
    assert.deepEqual(CORROBORATION_ELIGIBLE_MODALITIES_BY_CATEGORY.general, []);
    assert.deepEqual(CORROBORATION_ELIGIBLE_MODALITIES_BY_CATEGORY.infra_outage, ['outage']);
    const outageRes = assessPhysicalCorroboration(
      [makeObs('outage', 'quiet'), makeObs('seismic', 'corroborated')],
      null,
      {
        claim: 'Nationwide internet outage in Iran',
        claimCategory: 'infra_outage',
        resolvedSpacetime: makeSpacetime(),
      },
    );
    assert.equal(outageRes.state, 'observed-quiet');
    assert.deepEqual(outageRes.corroboratedModalities, []);
    assert.ok(outageRes.trace.rulesEvaluated.includes('rule:ineligible_corroboration_ignored'));

    const kineticOutageRes = assessPhysicalCorroboration(
      [
        makeObs('orbital', 'quiet'),
        makeObs('thermal', 'quiet'),
        makeObs('seismic', 'quiet'),
        makeObs('outage', 'corroborated'),
      ],
      null,
      {
        claim: 'Missile strike near Tehran',
        claimCategory: 'kinetic_strike',
        resolvedSpacetime: makeSpacetime(),
      },
    );
    assert.equal(kineticOutageRes.state, 'observed-quiet');
    assert.deepEqual(kineticOutageRes.corroboratedModalities, []);
    assert.ok(kineticOutageRes.trace.rulesEvaluated.includes('rule:ineligible_corroboration_ignored'));
  });

  it('returns unavailable before missing-primary when all queried observations are unavailable', () => {
    const res = assessPhysicalCorroboration(
      [makeObs('thermal', 'unavailable')],
      null,
      {
        claim: 'NOTAM closes airport runway',
        claimCategory: 'airspace_closure',
        resolvedSpacetime: makeSpacetime(),
        hasTextOrMediaEvidence: false,
      },
    );
    assert.equal(res.state, 'unavailable');
    assert.equal(res.degraded, true);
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
