// @ts-check
//
// Content-age clock for the curated Energy Atlas registries (#11885).
//
// The pipeline and storage seeders republish hand-curated JSON. No job
// refreshes the evidence, so seed-meta.fetchedAt stays fresh while evidence
// dates can sit unchanged for months. The badge derivers in
// src/shared/{pipeline,storage}-evidence.ts demote REDUCED / OFFLINE to
// DISPUTED once evidence is older than 14 days. This module gives
// /api/health the same clock through the runSeed content-age contract. Health
// shows that age as information only: SEED_META marks these keys
// contentAgeInformational, because curation age is not seeder health (#12183).
//
// The clock is the STALEST evidence date among rows whose badge depends on
// fresh evidence, reported as newestItemAt because that is the field health
// ages. A single freshly curated row must not hide every other stale claim,
// and FLOWING / OPERATIONAL rows never decay, so they are excluded.
//
// The predicates mirror the derivers; tests/energy-evidence-content-age.test.mts
// fails if they drift.

/** Same window as the badge derivers, in minutes. */
export const ENERGY_EVIDENCE_MAX_CONTENT_AGE_MIN = 14 * 24 * 60;

/** @param {any} ev */
function hasPaperworkOrStatement(ev) {
  const hasSanction = (ev.sanctionRefs?.length ?? 0) > 0;
  const hasCommercialHalt = ev.commercialState === 'expired' || ev.commercialState === 'suspended';
  const hasStatement = ev.operatorStatement != null && (ev.operatorStatement.text?.length ?? 0) > 0;
  return hasSanction || hasCommercialHalt || hasStatement;
}

/**
 * True when the pipeline badge drops to DISPUTED as this evidence ages.
 * @param {any} ev
 */
export function pipelineBadgeNeedsFreshEvidence(ev) {
  if (!ev) return false;
  if (ev.lifecycleState === 'cancelled' || ev.lifecycleState === 'closed') return false;
  if (ev.physicalState === 'reduced') return true;
  return ev.physicalState === 'offline' && hasPaperworkOrStatement(ev);
}

/**
 * True when the storage badge drops to DISPUTED as this evidence ages.
 * @param {any} ev
 */
export function storageBadgeNeedsFreshEvidence(ev) {
  if (!ev) return false;
  if (ev.physicalState === 'reduced') return true;
  return ev.physicalState === 'offline' && hasPaperworkOrStatement(ev);
}

/**
 * @param {Record<string, any> | undefined} records
 * @param {(ev: any) => boolean} needsFresh
 * @param {number} runStartedAtMs
 * @returns {{ newestItemAt: number, oldestItemAt: number } | null}
 */
function stalestDependentEvidence(records, needsFresh, runStartedAtMs) {
  let stalest = Infinity;
  for (const record of Object.values(records ?? {})) {
    if (!needsFresh(record?.evidence)) continue;
    const ms = Date.parse(record.evidence.lastEvidenceUpdate ?? '');
    // The derivers treat a missing or unparseable date as stale; null makes
    // health report an unknown evidence age for the same row.
    if (Number.isNaN(ms)) return null;
    if (ms < stalest) stalest = ms;
  }
  // No badge depends on freshness, so nothing can go stale.
  if (stalest === Infinity) return { newestItemAt: runStartedAtMs, oldestItemAt: runStartedAtMs };
  return { newestItemAt: stalest, oldestItemAt: stalest };
}

/**
 * runSeed contentMeta for seed-pipelines-{gas,oil}.mjs.
 * @param {any} data
 * @param {number} runStartedAtMs
 */
export function pipelineEvidenceContentMeta(data, runStartedAtMs) {
  return stalestDependentEvidence(data?.pipelines, pipelineBadgeNeedsFreshEvidence, runStartedAtMs);
}

/**
 * runSeed contentMeta for seed-storage-facilities.mjs.
 * @param {any} data
 * @param {number} runStartedAtMs
 */
export function storageEvidenceContentMeta(data, runStartedAtMs) {
  return stalestDependentEvidence(data?.facilities, storageBadgeNeedsFreshEvidence, runStartedAtMs);
}
