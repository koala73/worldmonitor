// Health must report when curated Energy Atlas evidence goes stale (#11885).
//
// The pipeline and storage seeders republish hand-curated JSON on a weekly
// cron, so seed-meta.fetchedAt stays fresh even when every evidence date in
// the payload is months old. The badge derivers demote REDUCED / OFFLINE to
// DISPUTED after 14 days; these tests pin the content-age wiring that makes
// /api/health say the same thing instead of leaving it to the badges.

import { strict as assert } from 'node:assert';
import { describe, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  derivePipelinePublicBadge,
  PIPELINE_EVIDENCE_STALENESS_DAYS,
} from '../src/shared/pipeline-evidence';
import {
  deriveStoragePublicBadge,
  STORAGE_EVIDENCE_STALENESS_DAYS,
} from '../src/shared/storage-evidence';
import {
  ENERGY_EVIDENCE_MAX_CONTENT_AGE_MIN,
  pipelineBadgeNeedsFreshEvidence,
  storageBadgeNeedsFreshEvidence,
  pipelineEvidenceContentMeta,
  storageEvidenceContentMeta,
} from '../scripts/_energy-evidence-age.mjs';
import { GAS_RUN_SEED_OPTS } from '../scripts/seed-pipelines-gas.mjs';
import { OIL_RUN_SEED_OPTS } from '../scripts/seed-pipelines-oil.mjs';
import { STORAGE_RUN_SEED_OPTS } from '../scripts/seed-storage-facilities.mjs';
import { assessContentAge } from '../api/_content-age.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const load = (f: string) => JSON.parse(readFileSync(resolve(__dirname, '../scripts/data', f), 'utf-8'));
const gas = load('pipelines-gas.json');
const oil = load('pipelines-oil.json');
const storage = load('storage-facilities.json');

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-06T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

// Synthetic evidence matrix covering every branch of both derivers.
const STATES = ['flowing', 'reduced', 'offline', 'unknown', 'operational', 'under_construction', undefined];
const SOURCES = ['operator', 'regulator', 'press', 'satellite', 'ais-relay', 'gem', undefined];
const COMMERCIAL = ['under_contract', 'expired', 'suspended', 'unknown'];
const STATEMENTS = [null, 'legacy string statement', { text: '' }, { text: 'Operator notice', url: 'https://example.com', date: '2026-11-30' }];
const SANCTIONS = [[], [{ authority: 'EU', listId: 'x', date: '2025-01-01', url: 'https://example.com' }]];
const LIFECYCLE = [undefined, 'cancelled', 'closed'];

function* matrix() {
  for (const physicalState of STATES)
    for (const physicalStateSource of SOURCES)
      for (const commercialState of COMMERCIAL)
        for (const operatorStatement of STATEMENTS)
          for (const sanctionRefs of SANCTIONS)
            for (const lifecycleState of LIFECYCLE)
              yield { physicalState, physicalStateSource, commercialState, operatorStatement, sanctionRefs, lifecycleState } as any;
}

// A badge "needs fresh evidence" exactly when aging the evidence changes it.
const pipelineFlips = (ev: any) =>
  derivePipelinePublicBadge({ ...ev, lastEvidenceUpdate: iso(NOW - DAY) }, NOW) !==
  derivePipelinePublicBadge({ ...ev, lastEvidenceUpdate: iso(NOW - 30 * DAY) }, NOW);
const storageFlips = (ev: any) =>
  deriveStoragePublicBadge({ ...ev, lastEvidenceUpdate: iso(NOW - DAY) }, NOW) !==
  deriveStoragePublicBadge({ ...ev, lastEvidenceUpdate: iso(NOW - 30 * DAY) }, NOW);

describe('freshness-dependent predicate matches the shared badge derivers', () => {
  test('health budget equals the badge staleness window', () => {
    assert.equal(ENERGY_EVIDENCE_MAX_CONTENT_AGE_MIN, PIPELINE_EVIDENCE_STALENESS_DAYS * 24 * 60);
    assert.equal(ENERGY_EVIDENCE_MAX_CONTENT_AGE_MIN, STORAGE_EVIDENCE_STALENESS_DAYS * 24 * 60);
  });

  test('pipeline predicate agrees with derivePipelinePublicBadge on every synthetic bundle', () => {
    for (const ev of matrix()) {
      assert.equal(pipelineBadgeNeedsFreshEvidence(ev), pipelineFlips(ev), JSON.stringify(ev));
    }
  });

  test('storage predicate agrees with deriveStoragePublicBadge on every synthetic bundle', () => {
    for (const ev of matrix()) {
      assert.equal(storageBadgeNeedsFreshEvidence(ev), storageFlips(ev), JSON.stringify(ev));
    }
  });

  test('predicates agree with the derivers on every curated row', () => {
    for (const p of [...Object.values<any>(gas.pipelines), ...Object.values<any>(oil.pipelines)]) {
      assert.equal(pipelineBadgeNeedsFreshEvidence(p.evidence), pipelineFlips(p.evidence), p.id);
    }
    for (const f of Object.values<any>(storage.facilities)) {
      assert.equal(storageBadgeNeedsFreshEvidence(f.evidence), storageFlips(f.evidence), f.id);
    }
  });
});

const pipe = (id: string, evidence: any) => ({ id, evidence });
const reduced = (date?: string) => ({ physicalState: 'reduced', physicalStateSource: 'press', sanctionRefs: [], lastEvidenceUpdate: date });
const flowing = (date?: string) => ({ physicalState: 'flowing', physicalStateSource: 'gem', sanctionRefs: [], lastEvidenceUpdate: date });

describe('evidence content-age clock', () => {
  test('clock is the stalest freshness-dependent row, so one fresh row cannot mask stale ones', () => {
    const data = { pipelines: {
      a: pipe('a', reduced('2026-11-30T00:00:00Z')),
      b: pipe('b', reduced('2026-04-22T00:00:00Z')),
      c: pipe('c', flowing('2025-01-01T00:00:00Z')),
    } };
    const meta = pipelineEvidenceContentMeta(data, NOW);
    assert.equal(meta?.newestItemAt, Date.parse('2026-04-22T00:00:00Z'));
    assert.equal(meta?.oldestItemAt, Date.parse('2026-04-22T00:00:00Z'));
  });

  test('flowing / operational rows never age the clock', () => {
    const data = { pipelines: { c: pipe('c', flowing('2020-01-01T00:00:00Z')) } };
    assert.deepEqual(pipelineEvidenceContentMeta(data, NOW), { newestItemAt: NOW, oldestItemAt: NOW });
  });

  test('a freshness-dependent row with a missing or invalid date reads as stale (null)', () => {
    assert.equal(pipelineEvidenceContentMeta({ pipelines: { a: pipe('a', reduced(undefined)) } }, NOW), null);
    assert.equal(pipelineEvidenceContentMeta({ pipelines: { a: pipe('a', reduced('not a date')) } }, NOW), null);
  });

  test('storage clock uses facilities', () => {
    const data = { facilities: {
      x: { id: 'x', evidence: { physicalState: 'operational', physicalStateSource: 'operator', sanctionRefs: [], lastEvidenceUpdate: '2020-01-01T00:00:00Z' } },
      y: { id: 'y', evidence: { physicalState: 'reduced', physicalStateSource: 'press', sanctionRefs: [], lastEvidenceUpdate: '2026-11-28T00:00:00Z' } },
    } };
    assert.equal(storageEvidenceContentMeta(data, NOW)?.newestItemAt, Date.parse('2026-11-28T00:00:00Z'));
  });
});

describe('seeders opt into the content-age contract', () => {
  for (const [name, opts, contentMeta] of [
    ['pipelines-gas', GAS_RUN_SEED_OPTS, pipelineEvidenceContentMeta],
    ['pipelines-oil', OIL_RUN_SEED_OPTS, pipelineEvidenceContentMeta],
    ['storage-facilities', STORAGE_RUN_SEED_OPTS, storageEvidenceContentMeta],
  ] as const) {
    test(`${name} passes contentMeta + the 14-day budget to runSeed`, () => {
      assert.equal(opts.contentMeta, contentMeta);
      assert.equal(opts.maxContentAgeMin, ENERGY_EVIDENCE_MAX_CONTENT_AGE_MIN);
    });
  }

  test('health reads a row demoted by stale evidence as STALE_CONTENT, and a fresh one as fresh', () => {
    const stale = { pipelines: { a: pipe('a', reduced(iso(NOW - 15 * DAY))) } };
    const fresh = { pipelines: { a: pipe('a', reduced(iso(NOW - 13 * DAY))) } };
    const asMeta = (d: any) => ({ ...pipelineEvidenceContentMeta(d, NOW), maxContentAgeMin: ENERGY_EVIDENCE_MAX_CONTENT_AGE_MIN });
    assert.equal(assessContentAge(asMeta(stale), NOW)?.contentStale, true);
    assert.equal(assessContentAge(asMeta(fresh), NOW)?.contentStale, false);
  });
});
