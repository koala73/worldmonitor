#!/usr/bin/env node
/**
 * Offline Counterfactual Replay CI Gate & Policy Diff Tool (#11766, Phase 5 of #11767).
 *
 * Replays frozen multi-modal incident packets through media provenance collapse,
 * cross-modal Read Outcome adjudication, Phase 1 incident fixtures, and Phase 2
 * uploader-held-out confidence calibration with zero live network calls.
 *
 * Usage:
 *   node scripts/replay-physical-verdicts.mjs
 *   node scripts/replay-physical-verdicts.mjs --min-confidence 0.85 --max-hamming 4 --json
 *   node scripts/replay-physical-verdicts.mjs --min-confidence 0.85 --fail-on-diff
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE,
  PRIMARY_MODALITIES_BY_CATEGORY,
  assessPhysicalCorroboration,
  replayPhysicalIncidents,
} from '../shared/physical-corroboration.ts';
import {
  DEFAULT_DHASH_HAMMING_THRESHOLD,
  DEFAULT_RECYCLED_WINDOW_GAP_MS,
  assertZeroUploaderLeakage,
  collapseMediaProvenance,
  evaluateLocationConfidenceThreshold,
  toMediaProvenanceInput,
} from '../server/_shared/media-provenance.ts';
import { DEFAULT_FIXTURES_PATH, loadIncidentFixtures } from './eval-physical-verification.mjs';
import { DEFAULT_HOLDOUT_FIXTURES_PATH, loadUploaderHoldoutFixtures } from './eval-media-provenance.mjs';

export const DEFAULT_ARCHIVE_PATH = new URL(
  '../tests/fixtures/physical-verify/replay-archive.json',
  import.meta.url,
);

export const SUPPORTED_ARCHIVE_SCHEMA_VERSION = 1;

const BASELINE_STATES_CHECKLIST = [
  'sensor-corroborated',
  'observed-quiet',
  'sensors-blind',
  'unavailable',
  'contested-or-recycled',
  'media-only-unconfirmed',
];

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Loads and validates a frozen Phase 5 counterfactual replay archive. */
export function loadReplayArchive(archivePath = DEFAULT_ARCHIVE_PATH) {
  const raw = JSON.parse(readFileSync(archivePath, 'utf8'));
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.packets)) {
    throw new Error(`Invalid replay archive at ${String(archivePath)}: expected { schemaVersion, packets[] }`);
  }
  if (raw.schemaVersion !== SUPPORTED_ARCHIVE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported replay archive schemaVersion at ${String(archivePath)}: expected ${SUPPORTED_ARCHIVE_SCHEMA_VERSION}, got ${String(raw.schemaVersion)}`,
    );
  }
  return {
    schemaVersion: SUPPORTED_ARCHIVE_SCHEMA_VERSION,
    archiveId: typeof raw.archiveId === 'string' ? raw.archiveId : 'replay-archive',
    packets: raw.packets,
  };
}

function collectReadOutcomeViolations(packet, result, overrideIds) {
  const violations = [];
  const observations = Array.isArray(packet.observations) ? packet.observations : [];

  if (result.state === 'observed-quiet') {
    const hasBlindOrUnavailable = observations.some(
      (obs) => obs.state === 'blind' || obs.state === 'unavailable',
    );
    if (hasBlindOrUnavailable || observations.length === 0) {
      violations.push(
        `Packet "${packet.id}" collapsed blind/unavailable/empty sensor observations into "observed-quiet"`,
      );
    }

    const category = packet.claimCategory ?? 'general';
    const primaryModalities = PRIMARY_MODALITIES_BY_CATEGORY[category] ?? PRIMARY_MODALITIES_BY_CATEGORY.general;
    const observedModalities = new Set(observations.map((obs) => obs.modality));
    const missingPrimary = primaryModalities.filter((modality) => !observedModalities.has(modality));
    if (missingPrimary.length > 0) {
      violations.push(
        `Packet "${packet.id}" reported "observed-quiet" while missing primary modalities: ${missingPrimary.join(', ')}`,
      );
    }
  }

  const forbidden = packet.expected?.forbiddenStates ?? [];
  if (forbidden.includes(result.state)) {
    violations.push(`Packet "${packet.id}" entered forbidden state "${result.state}"`);
  }

  if (Array.isArray(packet.expected?.requiredOverrideRuleIds)) {
    for (const ruleId of packet.expected.requiredOverrideRuleIds) {
      if (!overrideIds.includes(ruleId)) {
        violations.push(`Packet "${packet.id}" missed expected override rule "${ruleId}"`);
      }
    }
  }

  return violations;
}

/** Runs one frozen packet through media collapse and physical corroboration under a given policy. */
export function evaluateReplayPacket(packet, policy = {}) {
  const mediaItems = Array.isArray(packet.mediaItems) ? packet.mediaItems : [];
  const historicalSightings = Array.isArray(packet.historicalSightings) ? packet.historicalSightings : [];
  const provenanceSummary = collapseMediaProvenance(mediaItems, {
    maxHammingDistance: policy.maxHammingDistance ?? DEFAULT_DHASH_HAMMING_THRESHOLD,
    historicalSightings,
    currentClaimAtMs: packet.claimedAtMs,
    recycledWindowGapMs: policy.recycledWindowGapMs ?? DEFAULT_RECYCLED_WINDOW_GAP_MS,
  });

  const mediaInput = mediaItems.length > 0 ? toMediaProvenanceInput(provenanceSummary) : null;
  const assess = typeof policy.assess === 'function' ? policy.assess : assessPhysicalCorroboration;
  const minLocationConfidence = policy.minLocationConfidence ?? DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE;

  const result = assess(packet.observations ?? [], mediaInput, {
    claim: packet.claim,
    claimCategory: packet.claimCategory,
    resolvedSpacetime: packet.resolvedSpacetime,
    hasTextOrMediaEvidence: Boolean(packet.hasTextOrMediaEvidence) || mediaItems.length > 0,
    minLocationConfidence,
  });

  const overrideRuleIds = result.trace.overrides.map((override) => override.ruleId);
  const invariantViolations = collectReadOutcomeViolations(packet, result, overrideRuleIds);

  return {
    id: packet.id,
    state: result.state,
    locationAbstained: result.locationAbstained,
    degraded: result.degraded,
    originCount: provenanceSummary.originCount,
    repostCount: provenanceSummary.repostCount,
    recycledAcrossWindows: provenanceSummary.recycledAcrossWindows,
    corroboratedModalities: result.corroboratedModalities,
    overrideRuleIds,
    invariantViolations,
  };
}

function validateBaselinePacketExpectation(packet, snapshot) {
  const expected = packet.expected;
  if (!expected || typeof expected !== 'object') {
    return [`Missing expected assertion block on packet "${packet.id}"`];
  }
  const mismatches = [];
  if (snapshot.state !== expected.state) {
    mismatches.push(`state: expected "${expected.state}", got "${snapshot.state}"`);
  }
  if (snapshot.locationAbstained !== expected.locationAbstained) {
    mismatches.push(
      `locationAbstained: expected ${String(expected.locationAbstained)}, got ${String(snapshot.locationAbstained)}`,
    );
  }
  if (snapshot.degraded !== expected.degraded) {
    mismatches.push(`degraded: expected ${String(expected.degraded)}, got ${String(snapshot.degraded)}`);
  }
  if (snapshot.originCount !== expected.originCount) {
    mismatches.push(`originCount: expected ${String(expected.originCount)}, got ${String(snapshot.originCount)}`);
  }
  if (snapshot.repostCount !== expected.repostCount) {
    mismatches.push(`repostCount: expected ${String(expected.repostCount)}, got ${String(snapshot.repostCount)}`);
  }
  if (snapshot.recycledAcrossWindows !== expected.recycledAcrossWindows) {
    mismatches.push(
      `recycledAcrossWindows: expected ${String(expected.recycledAcrossWindows)}, got ${String(snapshot.recycledAcrossWindows)}`,
    );
  }
  return mismatches;
}

/** Computes packet-level verdict deltas and aggregate policy shift counts between two runs. */
export function diffVerdictSnapshots(baselineSnapshots, candidateSnapshots) {
  const baselineById = new Map(baselineSnapshots.map((s) => [s.id, s]));
  const changes = [];
  let abstentionDelta = 0;
  let corroborationDelta = 0;
  let contestedDelta = 0;
  let quietDelta = 0;
  let blindDelta = 0;

  for (const candidate of candidateSnapshots) {
    const base = baselineById.get(candidate.id);
    if (!base) continue;

    if (candidate.locationAbstained !== base.locationAbstained) {
      abstentionDelta += candidate.locationAbstained ? 1 : -1;
    }
    if ((candidate.state === 'sensor-corroborated') !== (base.state === 'sensor-corroborated')) {
      corroborationDelta += candidate.state === 'sensor-corroborated' ? 1 : -1;
    }
    if ((candidate.state === 'contested-or-recycled') !== (base.state === 'contested-or-recycled')) {
      contestedDelta += candidate.state === 'contested-or-recycled' ? 1 : -1;
    }
    if ((candidate.state === 'observed-quiet') !== (base.state === 'observed-quiet')) {
      quietDelta += candidate.state === 'observed-quiet' ? 1 : -1;
    }
    if ((candidate.state === 'sensors-blind') !== (base.state === 'sensors-blind')) {
      blindDelta += candidate.state === 'sensors-blind' ? 1 : -1;
    }

    const changedFields = [];
    if (candidate.state !== base.state) changedFields.push('state');
    if (candidate.locationAbstained !== base.locationAbstained) changedFields.push('locationAbstained');
    if (candidate.recycledAcrossWindows !== base.recycledAcrossWindows) changedFields.push('recycledAcrossWindows');
    if (candidate.originCount !== base.originCount) changedFields.push('originCount');
    if (!arraysEqual(candidate.overrideRuleIds, base.overrideRuleIds)) changedFields.push('overrideRuleIds');

    if (changedFields.length > 0) {
      changes.push({
        id: candidate.id,
        changedFields,
        baselineState: base.state,
        candidateState: candidate.state,
        baselineLocationAbstained: base.locationAbstained,
        candidateLocationAbstained: candidate.locationAbstained,
        baselineRecycled: base.recycledAcrossWindows,
        candidateRecycled: candidate.recycledAcrossWindows,
        baselineOverrides: base.overrideRuleIds,
        candidateOverrides: candidate.overrideRuleIds,
      });
    }
  }

  return {
    totalPackets: candidateSnapshots.length,
    changedCount: changes.length,
    abstentionDelta,
    corroborationDelta,
    contestedDelta,
    quietDelta,
    blindDelta,
    changes,
  };
}

function evaluateHoldoutGate(holdoutPath, minLocationConfidence) {
  const holdout = loadUploaderHoldoutFixtures(holdoutPath);
  const leakage = assertZeroUploaderLeakage(holdout.referenceSamples, holdout.evaluationSamples);
  const metrics = evaluateLocationConfidenceThreshold(holdout.evaluationSamples, minLocationConfidence);
  const ok = leakage.valid && metrics.confidentWrongCount === 0 && metrics.pinnedCount > 0;
  return {
    ok,
    leakageValid: leakage.valid,
    overlappingUploaders: leakage.overlappingUploaders,
    overlappingOrigins: leakage.overlappingOrigins,
    metrics,
  };
}

/** Runs baseline invariants, candidate counterfactual replay, Phase 1 incidents, and Phase 2 holdout gates. */
export function runCounterfactualReplay(options = {}) {
  const archivePath = options.archivePath ?? DEFAULT_ARCHIVE_PATH;
  const incidentsPath = options.incidentsPath ?? DEFAULT_FIXTURES_PATH;
  const holdoutPath = options.holdoutPath ?? DEFAULT_HOLDOUT_FIXTURES_PATH;

  const baselinePolicy = {
    minLocationConfidence: DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE,
    maxHammingDistance: DEFAULT_DHASH_HAMMING_THRESHOLD,
    recycledWindowGapMs: DEFAULT_RECYCLED_WINDOW_GAP_MS,
    ...(options.assess ? { assess: options.assess } : {}),
  };
  const candidatePolicy = {
    minLocationConfidence: options.minLocationConfidence ?? baselinePolicy.minLocationConfidence,
    maxHammingDistance: options.maxHammingDistance ?? baselinePolicy.maxHammingDistance,
    recycledWindowGapMs: options.recycledWindowGapMs ?? baselinePolicy.recycledWindowGapMs,
    ...(options.assess ? { assess: options.assess } : {}),
  };

  const archive = loadReplayArchive(archivePath);
  const baselineSnapshots = [];
  const candidateSnapshots = [];
  const baselineFailures = [];
  const invariantViolations = [];

  for (const packet of archive.packets) {
    const baseSnapshot = evaluateReplayPacket(packet, baselinePolicy);
    baselineSnapshots.push(baseSnapshot);
    const mismatches = validateBaselinePacketExpectation(packet, baseSnapshot);
    if (mismatches.length > 0) {
      baselineFailures.push({ id: packet.id, mismatches });
    }
    for (const violation of baseSnapshot.invariantViolations) {
      invariantViolations.push({ phase: 'baseline', id: packet.id, message: violation });
    }

    const candidateSnapshot = evaluateReplayPacket(packet, candidatePolicy);
    candidateSnapshots.push(candidateSnapshot);
    for (const violation of candidateSnapshot.invariantViolations) {
      invariantViolations.push({ phase: 'candidate', id: packet.id, message: violation });
    }
  }

  const incidentBundle = loadIncidentFixtures(incidentsPath);
  const incidentsSummary = replayPhysicalIncidents(
    incidentBundle.cases,
    options.assess ? { assess: options.assess } : undefined,
  );
  for (const violation of incidentsSummary.invariantViolations) {
    invariantViolations.push({ phase: 'incidents', ...violation });
  }

  const holdout = evaluateHoldoutGate(holdoutPath, candidatePolicy.minLocationConfidence);
  const diff = diffVerdictSnapshots(baselineSnapshots, candidateSnapshots);
  const seenStates = new Set(baselineSnapshots.map((s) => s.state));
  const missingStateCoverage = BASELINE_STATES_CHECKLIST.filter((state) => !seenStates.has(state));

  const archiveBaselineOk = baselineFailures.length === 0 && missingStateCoverage.length === 0;
  const incidentsOk = incidentsSummary.failed === 0 && incidentsSummary.invariantViolations.length === 0;
  const ok = archiveBaselineOk && invariantViolations.length === 0 && incidentsOk && holdout.ok;

  return {
    schemaVersion: SUPPORTED_ARCHIVE_SCHEMA_VERSION,
    archiveId: archive.archiveId,
    ok,
    policy: {
      baseline: {
        minLocationConfidence: baselinePolicy.minLocationConfidence,
        maxHammingDistance: baselinePolicy.maxHammingDistance,
        recycledWindowGapMs: baselinePolicy.recycledWindowGapMs,
      },
      candidate: {
        minLocationConfidence: candidatePolicy.minLocationConfidence,
        maxHammingDistance: candidatePolicy.maxHammingDistance,
        recycledWindowGapMs: candidatePolicy.recycledWindowGapMs,
      },
    },
    archive: {
      totalPackets: archive.packets.length,
      baselinePassed: archive.packets.length - baselineFailures.length,
      baselineFailed: baselineFailures.length,
      baselineFailures,
      missingStateCoverage,
      baselineSnapshots,
      candidateSnapshots,
    },
    diff,
    incidents: {
      total: incidentsSummary.total,
      passed: incidentsSummary.passed,
      failed: incidentsSummary.failed,
      overrideCount: incidentsSummary.overrideCount,
      invariantViolations: incidentsSummary.invariantViolations,
    },
    holdout,
    invariantViolations,
  };
}

let cachedVerifyModule;

async function loadVerifyClaimPhysicalModule() {
  if (cachedVerifyModule) return cachedVerifyModule;
  const targetUrl = new URL('../server/worldmonitor/news/v1/verify-claim-physical.ts', import.meta.url).href;
  try {
    cachedVerifyModule = await import(targetUrl);
    return cachedVerifyModule;
  } catch {
    const { register } = await import('tsx/esm/api');
    register();
    cachedVerifyModule = await import(targetUrl);
    return cachedVerifyModule;
  }
}

function makeFrozenCache(entries) {
  return async (key) => (Object.hasOwn(entries, key) ? { status: 'hit', value: entries[key] } : { status: 'miss' });
}

/**
 * Replays 10 frozen-Redis adversarial end-to-end cases directly through `runVerifyClaimPhysical`
 * to guarantee pipeline wiring across spacetime resolution, adapter guards, and Read Outcome gates.
 */
export async function runEndToEndAdversarialReplay() {
  const { runVerifyClaimPhysical } = await loadVerifyClaimPhysicalModule();
  const T0 = Date.UTC(2026, 10, 10, 12, 0, 0);

  const scenarios = [
    {
      id: 'e2e-live-default-quiet',
      input: { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      deps: {
        nowMs: T0,
        readCache: makeFrozenCache({
          'wildfire:fires-bootstrap:v1': { fetchedAt: T0 - 20 * 60_000, fireDetections: [], pagination: { totalCount: 0 } },
          'seed-meta:wildfire:fires-bootstrap': { fetchedAt: T0 - 20 * 60_000, sourceState: 'ok' },
          'thermal:escalation:v1': { fetchedAt: new Date(T0 - 20 * 60_000).toISOString(), clusters: [], dataAvailable: true },
        }),
      },
      assertCase: (res) => res.physicalState === 'observed-quiet',
    },
    {
      id: 'e2e-prescribed-burn-rejected',
      input: { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      deps: {
        nowMs: T0,
        readCache: makeFrozenCache({
          'wildfire:fires-bootstrap:v1': {
            fetchedAt: T0 - 60_000,
            fireDetections: [
              { id: 'rx-1', location: { latitude: 35.69, longitude: 51.39 }, frp: 85, confidence: 'FIRE_CONFIDENCE_HIGH', detectedAt: T0 - 120_000, kind: 'prescribed', emergency: true },
              { id: 'low-1', location: { latitude: 35.69, longitude: 51.39 }, frp: 80, confidence: 'FIRE_CONFIDENCE_LOW', detectedAt: T0 - 120_000, emergency: true },
            ],
            pagination: { totalCount: 2 },
          },
          'seed-meta:wildfire:fires-bootstrap': { fetchedAt: T0 - 60_000, sourceState: 'ok' },
          'thermal:escalation:v1': { fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true },
        }),
      },
      assertCase: (res) => res.physicalState === 'observed-quiet',
    },
    {
      id: 'e2e-canada-only-wildfire-error',
      input: { claim: 'Refinery fire near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      deps: {
        nowMs: T0,
        readCache: makeFrozenCache({
          'wildfire:fires-bootstrap:v1': { fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } },
          'seed-meta:wildfire:fires-bootstrap': { fetchedAt: T0 - 60_000 },
          'seed-meta:wildfire:fires': { fetchedAt: T0 - 60_000, sourceState: 'degraded', errorCode: 'BC_WILDFIRE_SOURCE_FAILED' },
          'thermal:escalation:v1': { fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true },
        }),
      },
      assertCase: (res) => res.physicalState === 'observed-quiet',
    },
    {
      id: 'e2e-deep-tectonic-quake-ignored',
      input: { claim: 'Missile strike near Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      deps: {
        nowMs: T0,
        readCache: makeFrozenCache({
          'wildfire:fires-bootstrap:v1': { fetchedAt: T0 - 60_000, fireDetections: [], pagination: { totalCount: 0 } },
          'seed-meta:wildfire:fires-bootstrap': { fetchedAt: T0 - 60_000, sourceState: 'ok' },
          'thermal:escalation:v1': { fetchedAt: T0 - 60_000, clusters: [], dataAvailable: true },
          'orbital:point-passes:v1:35.69:51.39': { stale: false, archiveStatus: 'complete', acquisitions: [], passes: [] },
          'seismology:earthquakes:v1': {
            earthquakes: [
              { id: 'deep-quake', magnitude: 5.4, depthKm: 45, occurredAt: T0 - 120_000, place: 'Deep fault', location: { latitude: 35.69, longitude: 51.39 } },
            ],
          },
          'seed-meta:seismology:earthquakes': { fetchedAt: T0 - 30_000 },
        }),
      },
      assertCase: (res) =>
        res.physicalState === 'sensors-blind' &&
        res.observations.find((o) => o.modality === 'seismic')?.state === 'blind',
    },
    {
      id: 'e2e-minor-quake-m45-floor',
      input: { claim: 'M3.8 earthquake shakes northern Tehran', lat: 35.69, lon: 51.39, mediaUrls: [] },
      deps: {
        nowMs: T0,
        readCache: makeFrozenCache({
          'seismology:earthquakes:v1': { earthquakes: [] },
          'seed-meta:seismology:earthquakes': { fetchedAt: T0 - 30_000 },
        }),
      },
      assertCase: (res) =>
        res.physicalState === 'sensors-blind' &&
        res.observations[0]?.reasonCode === 'seismic_below_catalog_magnitude_floor',
    },
    {
      id: 'e2e-maritime-inland-riyadh',
      input: { claim: 'Tanker vessel incident reported near Riyadh', lat: 24.71, lon: 46.67, mediaUrls: [] },
      deps: {
        nowMs: T0,
        readCache: makeFrozenCache({
          'maritime:ukmto-incidents:v1': { dataAvailable: true, fetchedAt: T0 - 60_000, incidents: [] },
        }),
      },
      assertCase: (res) =>
        res.physicalState === 'sensors-blind' &&
        res.observations[0]?.reasonCode === 'maritime_inland_target',
    },
    {
      id: 'e2e-routine-navwarn-ignored',
      input: { claim: 'Tanker attack in Strait of Hormuz', mediaUrls: [] },
      deps: {
        nowMs: T0,
        readCache: makeFrozenCache({
          'maritime:ukmto-incidents:v1': { dataAvailable: true, fetchedAt: T0 - 60_000, stale: false, incidents: [] },
          'maritime:navwarnings:v3': {
            dataAvailable: true,
            warnings: [
              { id: 'hydro-1', issuedAt: T0 - 120_000, title: 'Survey', area: 'Strait of Hormuz', text: 'Routine hydrographic cable buoy unlit' },
            ],
          },
        }),
      },
      assertCase: (res) => res.physicalState === 'observed-quiet',
    },
    {
      id: 'e2e-nonkinetic-labor-strike',
      input: { claim: 'Workers go on labor strike in Paris', mediaUrls: [] },
      deps: {
        nowMs: T0,
        readCache: makeFrozenCache({}),
        spacetimeDeps: {
          cachedFetch: async () => {
            throw new Error('non-physical general claim must not invoke geocoder');
          },
        },
      },
      assertCase: (res) =>
        res.physicalState === 'media-only-unconfirmed' &&
        res.verdictTrace?.rulesEvaluated?.includes('rule:claim_not_physically_observable') === true,
    },
    {
      id: 'e2e-power-grid-outage-blind',
      input: { claim: 'Power outage strikes Tehran substation', lat: 35.69, lon: 51.39, mediaUrls: [] },
      deps: {
        nowMs: T0,
        readCache: makeFrozenCache({
          'infra:outages:v1': { fetchedAt: T0 - 30_000, outages: [] },
          'seed-meta:infra:outages': { fetchedAt: T0 - 30_000 },
        }),
      },
      assertCase: (res) =>
        res.physicalState === 'sensors-blind' &&
        res.observations[0]?.reasonCode === 'outage_power_grid_not_monitored',
    },
    {
      id: 'e2e-aviation-moderate-delay',
      input: { claim: 'NOTAM closes JFK runway today', lat: 40.6413, lon: -73.7781, mediaUrls: [] },
      deps: {
        nowMs: T0,
        readCache: makeFrozenCache({
          'aviation:delays:faa:v1': {
            alerts: [{ iata: 'JFK', severity: 'FLIGHT_DELAY_SEVERITY_MODERATE', updatedAt: T0 - 120_000, reason: 'Volume' }],
          },
          'aviation:delays:intl:v3': { alerts: [], coverage: [] },
          'seed-meta:aviation:notam': { fetchedAt: T0 - 60_000 },
          'seed-meta:aviation:faa': { fetchedAt: T0 - 60_000 },
          'seed-meta:aviation:intl': { fetchedAt: T0 - 60_000 },
        }),
        sensorDeps: {
          loadNotams: async () => ({
            data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: ['KJFK'] },
            unavailable: false,
          }),
        },
      },
      assertCase: (res) =>
        res.physicalState === 'sensors-blind' &&
        res.observations[0]?.reasonCode === 'aviation_nonsevere_disruption_observed',
    },
  ];

  const defaultFrozenLoadNotams = async () => ({
    data: { closedIcaos: [], restrictedIcaos: [], reasons: {}, coveredIcaos: [] },
    unavailable: false,
  });

  const cases = [];
  for (const scenario of scenarios) {
    const scenarioDeps = {
      ...scenario.deps,
      sensorDeps: {
        loadNotams: defaultFrozenLoadNotams,
        ...(scenario.deps.sensorDeps ?? {}),
      },
    };
    const res = await runVerifyClaimPhysical(scenario.input, scenarioDeps);
    const passed = Boolean(scenario.assertCase(res));
    cases.push({
      id: scenario.id,
      passed,
      physicalState: res.physicalState,
      reasonCodes: (res.observations ?? []).map((o) => o.reasonCode),
    });
  }

  const passedCount = cases.filter((c) => c.passed).length;
  return {
    ok: passedCount === scenarios.length,
    total: scenarios.length,
    passed: passedCount,
    failed: scenarios.length - passedCount,
    cases,
  };
}

/** Formats a human-readable counterfactual replay gate summary. */
export function formatCounterfactualReport(report) {
  const lines = [
    `Counterfactual Physical Verification Gate (${report.archiveId})`,
    `Archive baseline: ${report.archive.baselinePassed}/${report.archive.totalPackets} matched`,
    `Incident fixtures: ${report.incidents.passed}/${report.incidents.total} passed`,
    `Holdout calibration (floor=${report.holdout.metrics.threshold}): leakageValid=${report.holdout.leakageValid}, confidentWrong=${report.holdout.metrics.confidentWrongCount}, pinned=${report.holdout.metrics.pinnedCount}/${report.holdout.metrics.total}`,
    ...(report.e2eAdversarialReplay
      ? [`E2E adversarial replay: ${report.e2eAdversarialReplay.passed}/${report.e2eAdversarialReplay.total} passed`]
      : []),
    `Policy diff: ${report.diff.changedCount} packet(s) changed (abstentionDelta=${report.diff.abstentionDelta}, corroborationDelta=${report.diff.corroborationDelta}, contestedDelta=${report.diff.contestedDelta})`,
    `Invariant violations: ${report.invariantViolations.length}`,
  ];
  for (const change of report.diff.changes) {
    lines.push(`  - ${change.id}: ${change.baselineState} -> ${change.candidateState} (${change.changedFields.join(', ')})`);
  }
  lines.push(`Overall gate: ${report.ok ? 'PASS' : 'FAIL'}`);
  return lines.join('\n');
}

function parseBoundedNumber(raw, flagName, min, max) {
  if (raw === undefined || raw === '') {
    throw new Error(`Missing numeric value for ${flagName}`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid value "${raw}" for ${flagName}: expected number in [${min}, ${max}]`);
  }
  return value;
}

function parseCliArgs(argv) {
  const args = {
    json: false,
    failOnDiff: false,
    outPath: undefined,
    archivePath: undefined,
    incidentsPath: undefined,
    holdoutPath: undefined,
    minLocationConfidence: undefined,
    maxHammingDistance: undefined,
    recycledWindowGapMs: undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--json') {
      args.json = true;
    } else if (token === '--fail-on-diff') {
      args.failOnDiff = true;
    } else if (token === '--out') {
      args.outPath = argv[++i];
      if (!args.outPath) throw new Error('Missing file path after --out');
    } else if (token === '--archive') {
      args.archivePath = argv[++i];
      if (!args.archivePath) throw new Error('Missing file path after --archive');
    } else if (token === '--incidents') {
      args.incidentsPath = argv[++i];
      if (!args.incidentsPath) throw new Error('Missing file path after --incidents');
    } else if (token === '--holdout') {
      args.holdoutPath = argv[++i];
      if (!args.holdoutPath) throw new Error('Missing file path after --holdout');
    } else if (token === '--min-confidence') {
      args.minLocationConfidence = parseBoundedNumber(argv[++i], '--min-confidence', 0, 1);
    } else if (token === '--max-hamming') {
      args.maxHammingDistance = Math.trunc(parseBoundedNumber(argv[++i], '--max-hamming', 0, 64));
    } else if (token === '--recycled-gap-hours') {
      const hours = parseBoundedNumber(argv[++i], '--recycled-gap-hours', 0, 24 * 365);
      args.recycledWindowGapMs = Math.round(hours * 3_600_000);
    } else {
      throw new Error(`Unknown CLI argument: ${token}`);
    }
  }
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cli = parseCliArgs(process.argv.slice(2));
  const baseReport = runCounterfactualReplay({
    archivePath: cli.archivePath,
    incidentsPath: cli.incidentsPath,
    holdoutPath: cli.holdoutPath,
    minLocationConfidence: cli.minLocationConfidence,
    maxHammingDistance: cli.maxHammingDistance,
    recycledWindowGapMs: cli.recycledWindowGapMs,
  });
  const e2eAdversarialReplay = await runEndToEndAdversarialReplay();
  const report = {
    ...baseReport,
    ok: baseReport.ok && e2eAdversarialReplay.ok,
    e2eAdversarialReplay,
  };

  if (cli.outPath) {
    writeFileSync(cli.outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (cli.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatCounterfactualReport(report)}\n`);
  }

  const diffBlocked = cli.failOnDiff && report.diff.changedCount > 0;
  process.exitCode = report.ok && !diffBlocked ? 0 : 1;
}
