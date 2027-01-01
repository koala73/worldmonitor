import { COUNTRY_NAME_TO_ISO2, normalizeCountryToken } from '../scripts/shared/country-name-to-iso2.cjs';
import { buildSanctionsChanges } from '../scripts/_sanctions-changes.mjs';
import { describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { gzipSync, gunzipSync } from 'node:zlib';
import { mergeSanctionEntries, semaTargetCountry, SEMA_SOURCE, SEMA_TIMEOUT_MS, SANCTIONS_SOURCE_VERSION, sanctionsListContentMeta } from '../scripts/_sema-sanctions.mjs';
import { EU_SOURCE, EU_TIMEOUT_MS } from '../scripts/_eu-sanctions.mjs';
import { EU_OJ_ROW_ID, EU_OJ_TIMEOUT_MS, ingestEuOfficialJournal, listingsAlreadyIn } from '../scripts/_eu-official-journal.mjs';
import { UK_SOURCE, UK_TIMEOUT_MS } from '../scripts/_uk-sanctions.mjs';
import { UN_SOURCE, UN_TIMEOUT_MS } from '../scripts/_un-sanctions.mjs';
import { CSL_ROW_ID, CSL_SOURCES, CSL_TIMEOUT_MS } from '../scripts/_csl-sanctions.mjs';
import { URP_ROW_ID, URP_SOURCES } from '../scripts/_us-restricted-sanctions.mjs';
import { projectCountrySanctions } from '../shared/country-sanctions-signals.mjs';
import { assertSanctionsCountSourcesMapped } from '../scripts/shared/sanctions-count-authorities.js';
import { __testing__ as health } from '../api/health.js';
import { readSeedSnapshot, verifySeedKey, runSeed, writeExtraKeyWithMeta } from '../scripts/_seed-utils.mjs';
import { buildEnvelope } from '../scripts/_seed-envelope-source.mjs';
import { withSeedLockFence } from './helpers/seed-lock-fence.mjs';

const source = readFileSync('scripts/seed-sanctions-pressure.mjs', 'utf8');
const pure = source.replace(/^import\s.*$/gm, '').replace(/loadEnvFile\([^)]+\);/, '').split('async function fetchSource')[0];
const tail = source.slice(source.indexOf('async function fetchSanctionsPressure()')).replace(/^export /gm, '');
const normalize = value => JSON.parse(JSON.stringify(value));
const now = Date.UTC(2026, 8, 25);
// OFAC's lists change slowly; a Railway container that loses egress for two 6h
// runs must not drop ~20k OFAC entities (2026-09-27: 12h retention published 0 SDN).
const RETAIN_MS = 48 * 3600000;
// Written by earlier builds for the EU, 1260H and UFLPA lists.
const LEGACY_EXTENDED_RETAIN_MS = 7 * 86400000;
// The EU file (#12666) and the US restricted-party release each have one
// publisher, so their last validated rows are kept longest.
const LONG_RETAIN_MS = 30 * 86400000;
const LONG_RETAIN_SOURCES = [EU_SOURCE, ...URP_SOURCES];
const retainMsFor = source => (LONG_RETAIN_SOURCES.includes(source) ? LONG_RETAIN_MS : RETAIN_MS);
const row = (source, i, countryCodes = []) => ({
  id: source === SEMA_SOURCE ? `sema-ca:iran:1-part-2:${i}` : `${source}:${i}`,
  name: `${source} Person ${i}`, sourceLists: [source], countryCodes, countryNames: countryCodes,
  programs: ['TEST'], entityType: 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL', effectiveAt: '0',
  isNew: false, _aliases: [`Alias ${source} ${i}`], _identifiers: [],
});
const canadian = Array.from({ length: 80 }, (_, i) => ({ ...row(SEMA_SOURCE, i + 1), _regime: 'Iran', _targetCountryCodes: ['IR'] }));
const cslRow = (source, i) => ({
  id: `${source}:${i.toString(16).padStart(56, '0')}`, name: `${source} Firm ${i}`, sourceLists: [source],
  countryCodes: ['CN'], countryNames: [], programs: [], entityType: 'SANCTIONS_ENTITY_TYPE_UNSPECIFIED',
  effectiveAt: '0', _aliases: [], _identifiers: [], _notice: '90 FR 14032', _url: 'https://www.bis.gov/regulations/ear/744',
});
const cslLists = Object.fromEntries(CSL_SOURCES.map(source => [source, Array.from({ length: 40 }, (_, i) => cslRow(source, i + 1))]));
const urpRow = (source, i) => ({
  id: `${source}:us_list-firm-${i}`, name: `${source} Company ${i}`, sourceLists: [source],
  countryCodes: [], countryNames: [], programs: [], entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
  effectiveAt: '0', _aliases: [], _identifiers: [], _notice: 'FR Doc 2026-11571',
  _url: 'https://www.federalregister.gov/documents/2026/06/10/2026-11571/notice',
});
const urpLists = Object.fromEntries(URP_SOURCES.map(source => [source, Array.from({ length: 20 }, (_, i) => urpRow(source, i + 1))]));

async function publish({ ofacCountryCodes = ['RU'], successes = ['SDN', 'CONSOLIDATED', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE, 'CSL', 'URP'], cslRecords = cslLists, urpRecords = urpLists, stored = null, preview = [], previousState = null, history = null, activated = false, clock = now, writeError = false, readError = false, semaRecords = canadian, semaQuarantined = [], previousMeta = null, io = {} } = {}) {
  const writes = [];
  let options;
  const context = vm.createContext({
    console: { log() {}, warn() {} }, Buffer, gzipSync, gunzipSync, COUNTRY_NAME_TO_ISO2, normalizeCountryToken,
    Date: class extends Date { static now() { return clock; } },
    SEMA_SOURCE, SEMA_TIMEOUT_MS, EU_SOURCE, EU_TIMEOUT_MS, UK_SOURCE, UK_TIMEOUT_MS, UN_SOURCE, UN_TIMEOUT_MS,
    CSL_TIMEOUT_MS, mergeSanctionEntries, semaTargetCountry, sanctionsListContentMeta, projectCountrySanctions, buildSanctionsChanges,
    assertSanctionsCountSourcesMapped, buildEnvelope, randomUUID,
    SANCTIONS_SOURCE_VERSION, SANCTIONS_MAX_CONTENT_AGE_MIN: 43200,
    readSeedSnapshot: async key => {
      if (readError) throw new Error('synthetic cache read failure');
      if (key === 'sanctions:changes:v1') return history;
      if (key === 'seed-activated:sanctions:changes') return activated ? 1 : null;
      return stored;
    },
    verifySeedKey: async key => key === 'sanctions:pressure:v1' ? { entries: preview } : previousState,
    fetchSource: async ({ label }) => {
      if (!successes.includes(label)) throw new Error('synthetic source timeout');
      return { entries: [row(label, 1, ofacCountryCodes)], datasetDate: now - 86400000 };
    },
    EU_OJ_ROW_ID, EU_OJ_TIMEOUT_MS, listingsAlreadyIn,
    ingestEuOfficialJournal: options => ingestEuOfficialJournal({ ...options, fetchFn: async () => { throw new Error('EU_OJ_FIXTURE_OFF'); } }),
    ingestEuEntries: async () => successes.includes(EU_SOURCE)
      ? { records: [row(EU_SOURCE, 1, [])], publishedAtMs: now - 86400000, error: null }
      : { records: [], publishedAtMs: 0, error: 'EU_INGEST_FAILED' },
    ingestUkEntries: async () => successes.includes(UK_SOURCE)
      ? { records: [row(UK_SOURCE, 1, [])], publishedAtMs: now - 86400000, error: null }
      : { records: [], publishedAtMs: 0, error: 'UK_INGEST_FAILED' },
    ingestUnEntries: async () => successes.includes(UN_SOURCE)
      ? { records: [row(UN_SOURCE, 1, [])], publishedAtMs: now - 86400000, error: null }
      : { records: [], publishedAtMs: 0, error: 'UN_INGEST_FAILED' },
    ingestSemaEntries: async () => successes.includes(SEMA_SOURCE)
      ? { records: semaRecords, quarantined: semaQuarantined, publishedAtMs: now - 2 * 86400000, error: null }
      : { records: [], publishedAtMs: 0, error: 'SEMA_INVALID_RECORD' },
    CSL_SOURCES, CSL_ROW_ID,
    ingestCslEntries: async () => successes.includes('CSL')
      ? { lists: Object.fromEntries(CSL_SOURCES.map(source => [source,
        { records: cslRecords[source] ?? [], publishedAt: now - 3 * 86400000, error: cslRecords[source]?.length ? null : 'CSL_LIST_MISSING' }])), error: null }
      : { lists: {}, error: 'ECONNRESET' },
    URP_SOURCES, URP_ROW_ID,
    ingestUsRestrictedEntries: async () => successes.includes('URP')
      ? { lists: Object.fromEntries(URP_SOURCES.map(source => [source,
        { records: urpRecords[source] ?? [], publishedAt: now - 86400000, error: urpRecords[source]?.length ? null : 'URP_LIST_MISSING' }])), error: null }
      : { lists: {}, error: 'HTTP 503' },
    writeExtraKeyWithMeta: async (...args) => {
      if (writeError) throw new Error('synthetic cache write failure');
      writes.push(normalize(args));
    },
    getOptionalUpstashCreds: () => ({ restUrl: 'https://sanctions.test', token: 'test' }),
    upstashCommand: async (_creds, command) => writes.push(normalize(command)),
    readExistingSeedMetaStrict: async (domain, resource) => {
      assert.equal(`${domain}:${resource}`, 'sanctions:entities');
      return previousMeta;
    },
    runSeed: (_d, _r, _k, _f, opts) => { options = opts; },
    ...io,
  });
  vm.runInContext(`${pure}\n${tail}`, context);
  const data = await context.fetchSanctionsPressure();
  return { data, options, writes, context };
}

async function save(fresh) {
  await fresh.options.beforePublish(fresh.data, {});
  return fresh.writes.find(([key]) => key === 'sanctions:source-snapshots:v1')[1];
}

describe('sanctions source lifecycle', () => {
  it('does not reset missing history after the durable activation marker exists', async () => {
    const fresh = await publish({ activated: true });
    assert.equal(fresh.data._changes, null);
    assert.equal(fresh.options.validateFn(fresh.data), true);
    await fresh.options.beforePublish(fresh.data, {});
    assert.deepEqual(fresh.writes, []);
  });
  it('publishes durable changes before advancing source snapshots and keeps private history out of pressure', async () => {
    const first = await publish();
    const stored = await save(first);
    const next = await publish({ stored, history: normalize(first.data._changes), clock: now + 6 * 3600000,
      semaRecords: [...canadian, row(SEMA_SOURCE, 81)] });
    assert.equal(next.data._changes.events.length, 1);
    assert.equal(next.data._changes.events[0].op, 'added');
    assert.equal(next.data._changes.events[0].list, SEMA_SOURCE);
    assert.equal(next.options.publishTransform(next.data)._changes, undefined);
    await save(next);
    const [key, log, ttl, count, metaKey, metaTtl, , diagnostics] = next.writes[0];
    assert.equal(key, 'sanctions:changes:v1');
    assert.equal(log.events.length, 1);
    assert.equal(count, 1);
    assert.equal(ttl, 100 * 86400);
    assert.equal(metaTtl, ttl);
    assert.equal(metaKey, 'seed-meta:sanctions:changes');
    assert.equal(diagnostics.sourceState, 'ok');
    assert.equal(next.writes[1][0], 'sanctions:source-snapshots:v1');
    assert.deepEqual(next.writes[2], ['SET', 'seed-activated:sanctions:changes', '1']);
    const failed = await publish({ stored, history: normalize(first.data._changes), successes: [], clock: now + 6 * 3600000 });
    await save(failed);
    assert.equal(failed.data._changes.events.length, 0);
    assert.equal(failed.data._changes.gaps.filter(g => g.reason === 'retained').length, 6 + CSL_SOURCES.length + URP_SOURCES.length);
    assert.equal(failed.writes[0][7].sourceState, 'degraded', 'every gap list still has retained rows');
    const invalid = await publish({ stored, history: {} });
    assert.equal(invalid.data._changes, null);
    await invalid.options.beforePublish(invalid.data, {});
    assert.deepEqual(invalid.writes, []);
  });

  it('health accepts a quiet present change log, rejects a missing log and reports held sources', () => {
    const key = health.STANDALONE_KEYS.sanctionsChanges;
    assert.equal(key, 'sanctions:changes:v1');
    assert.equal(health.SEED_META.sanctionsChanges.maxStaleMin, 720);
    const classify = (size, extra = {}) => health.classifyKey('sanctionsChanges', key, { allowOnDemand: false }, {
      now, containmentEvidenceByName: new Map(), keyStrens: new Map([[key, size]]), keyErrors: new Map(),
      keyMetaValues: new Map([[health.SEED_META.sanctionsChanges.key, JSON.stringify({ fetchedAt: now, recordCount: 0, ...extra })]]),
      keyMetaErrors: new Map(),
    });
    assert.equal(classify(1024).status, 'OK');
    assert.equal(classify(0).status, 'EMPTY');
    assert.equal(classify(1024, { sourceState: 'error', errorCode: 'SANCTIONS_CHANGES_HELD' }).status, 'SEED_ERROR');
    const missing = activated => health.classifyKey('sanctionsChanges', key, { allowOnDemand: true }, {
      now, containmentEvidenceByName: new Map(), keyStrens: new Map([[key, 0]]), keyErrors: new Map(),
      keyMetaValues: new Map(), keyMetaErrors: new Map(),
      activationStates: new Map([['sanctionsChanges', activated]]),
    });
    assert.equal(missing(false).status, 'EMPTY_ON_DEMAND');
    assert.equal(missing(true).status, 'EMPTY');
  });

  it('captures the actual preceding state clock and keeps expired or legacy baselines unknown', async () => {
    for (const previousState of [null, { entryIds: ['SDN:1'] },
      { entryIds: ['SDN:1'], observedAt: String(now - 7 * 3600000) }]) {
      const { data, options } = await publish({ previousState });
      const canonical = options.publishTransform(data);
      assert.equal(data._state.observedAt, String(now));
      assert.equal(canonical._state.comparison.to, String(now));
      assert.equal(canonical._state.comparison.from, previousState?.observedAt ?? null);
      assert.equal(canonical._state.comparison.kind, !previousState
        ? 'baseline-unavailable' : previousState.observedAt ? 'id-set-difference' : 'window-unavailable');
      assert.ok(Buffer.byteLength(JSON.stringify(canonical._state)) <= 4096);
    }
  });

  it('preserves quarantine counts on retained cohorts without exposing private lists', async () => {
    const semaQuarantined = [{ id: 'private-id', reason: 'INVALID_IMO' }];
    const fresh = await publish({ semaQuarantined });
    const stored = await save(fresh);
    const retained = await publish({ successes: [], stored, clock: now + RETAIN_MS - 1 });
    const meta = retained.options.publishTransform(retained.data)._state;
    assert.equal(meta.sourceHealth[SEMA_SOURCE].quarantinedCount, 1);
    assert.equal(meta.sourceHealth[SEMA_SOURCE].lastSuccessAt, now);
    assert.equal(meta.sourceHealth[SEMA_SOURCE].lastAttemptAt, now + RETAIN_MS - 1);
    assert.equal(meta.sourceHealth[SEMA_SOURCE].retainedUntil, now + RETAIN_MS);
    assert.equal(JSON.stringify(meta).includes('private-id'), false);
    const expired = await publish({ successes: [], stored, clock: now + RETAIN_MS });
    const expiry = expired.options.publishTransform(expired.data)._state;
    assert.equal(expiry.cohort.computationAt, String(now + RETAIN_MS));
    assert.equal(expiry.sourceHealth[SEMA_SOURCE].status, 'unavailable');
    assert.equal(expiry.sourceHealth[SEMA_SOURCE].quarantinedCount, null);
    assert.equal(expiry.sourceHealth[SEMA_SOURCE].lastSuccessAt, null);
    assert.equal(expiry.sourceHealth[SEMA_SOURCE].retainedUntil, null);
  });

  it('does not invent quarantine zero for retained snapshots written before the compact schema', async () => {
    const snapshots = normalize((await publish()).data._sourceSnapshots);
    for (const snapshot of Object.values(snapshots)) delete snapshot.quarantinedCount;
    const stored = { version: 1, encoding: 'gzip-base64', data: gzipSync(JSON.stringify(snapshots)).toString('base64') };
    const retained = await publish({ successes: [], stored, clock: now + 6 * 3600000 });
    const canonical = retained.options.publishTransform(retained.data);
    for (const source of ['SDN', 'CONSOLIDATED', SEMA_SOURCE]) {
      assert.equal(canonical._state.sourceHealth[source].quarantinedCount, null);
      assert.equal(canonical._state.sourceHealth[source].lastSuccessAt, now);
    }
  });

  it('reports each failed OFAC source while Canada succeeds', async () => {
    for (const successes of [[EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE], ['SDN', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE], ['CONSOLIDATED', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE]]) {
      const { data, options } = await publish({ successes });
      const result = await options.afterPublish(data, {});
      assert.equal(result.freshnessMetaPatch.sourceState, 'error');
      assert.deepEqual(normalize(result.freshnessMetaPatch.failedSources), ['SDN', 'CONSOLIDATED'].filter(s => !successes.includes(s)));
      assert.equal(result.completionState, 'DEGRADED');
      const key = health.BOOTSTRAP_KEYS.sanctionsPressure;
      const meta = { fetchedAt: now, recordCount: data.totalCount, ...result.freshnessMetaPatch };
      const verdict = health.classifyKey('sanctionsPressure', key, { allowOnDemand: false }, {
        now, containmentEvidenceByName: new Map(), keyStrens: new Map([[key, 1024]]), keyErrors: new Map(),
        keyMetaValues: new Map([[health.SEED_META.sanctionsPressure.key, JSON.stringify(meta)]]), keyMetaErrors: new Map(),
      });
      assert.equal(verdict.status, 'SEED_ERROR');
      assert.equal(verdict.errorCode, 'OFAC_INGEST_FAILED');
    }
  });

  it('reports degraded OFAC country attribution as a seed error while every source succeeds', async () => {
    const { data, options } = await publish({ ofacCountryCodes: [] });
    const result = await options.afterPublish(data, {});
    assert.equal(result.freshnessMetaPatch.sourceState, 'degraded');
    assert.equal(result.freshnessMetaPatch.errorCode, 'SANCTIONS_ATTRIBUTION_DEGRADED');
    assert.equal(result.freshnessMetaPatch.failedSources.length, 0);
    assert.equal(result.freshnessMetaPatch.attribution.unattributedShare, 1);
    assert.equal(result.completionState, 'DEGRADED');
    assert.equal(options.publishTransform(data)._ofacAttribution, undefined, 'the diagnostics stay out of the public payload');
    const key = health.BOOTSTRAP_KEYS.sanctionsPressure;
    const meta = { fetchedAt: now, recordCount: data.totalCount, ...result.freshnessMetaPatch };
    const verdict = health.classifyKey('sanctionsPressure', key, { allowOnDemand: false }, {
      now, containmentEvidenceByName: new Map(), keyStrens: new Map([[key, 1024]]), keyErrors: new Map(),
      keyMetaValues: new Map([[health.SEED_META.sanctionsPressure.key, JSON.stringify(meta)]]), keyMetaErrors: new Map(),
    });
    assert.equal(verdict.status, 'SEED_ERROR');
    assert.equal(verdict.errorCode, 'SANCTIONS_ATTRIBUTION_DEGRADED');
  });

  it('publishes SEMA target failures as attribution seed errors, independently of healthy OFAC', async () => {
    const semaRecords = canadian.map(entry => ({ ...entry, _targetCountryCodes: [] }));
    const { data, options } = await publish({ semaRecords });
    const result = await options.afterPublish(data, {});
    assert.equal(result.freshnessMetaPatch.attribution.degraded, false);
    assert.equal(result.freshnessMetaPatch.semaAttribution.regimes.Iran.unattributedShare, 1);
    assert.equal(result.freshnessMetaPatch.errorCode, 'SANCTIONS_ATTRIBUTION_DEGRADED');
    assert.equal(result.completionState, 'DEGRADED');
    assert.equal(options.publishTransform(data)._semaAttribution, undefined);
  });

  it('rebuilds absent legacy targets only for retained SEMA health records', async () => {
    const withoutTargets = canadian.map(({ _targetCountryCodes, ...entry }) => entry);
    const fresh = await publish({ semaRecords: withoutTargets });
    assert.equal(fresh.data._semaAttribution.regimes.Iran.unattributedShare, 1,
      'fresh missing target fields must still expose parser failures');
    const stored = await save(fresh);
    const retained = await publish({ stored, successes: ['SDN', 'CONSOLIDATED', 'CSL', 'URP'], clock: now + 6 * 3600000 });
    assert.equal(retained.data._sourceHealth[SEMA_SOURCE].status, 'retained');
    assert.equal(retained.data._semaAttribution.regimes.Iran.unattributedShare, 0);
    assert.equal(retained.data._semaAttribution.degraded, false);
    const result = await retained.options.afterPublish(retained.data, {});
    assert.equal(result.freshnessMetaPatch.errorCode, 'SEMA_INGEST_FAILED', 'the real source outage remains visible');
    assert.equal(Object.hasOwn(retained.data._sourceSnapshots[SEMA_SOURCE].records[0], '_targetCountryCodes'), false,
      'health normalization does not rewrite retained evidence or change-history baselines');

    const explicitFailure = await publish({ semaRecords: canadian.map(entry => ({ ...entry, _targetCountryCodes: [] })) });
    const retainedFailure = await publish({ stored: await save(explicitFailure),
      successes: ['SDN', 'CONSOLIDATED', 'CSL', 'URP'], clock: now + 6 * 3600000 });
    assert.equal(retainedFailure.data._semaAttribution.degraded, true, 'explicit failure evidence is preserved');
  });

  it('logs the attribution summary on healthy runs', async () => {
    const logs = [];
    const { data } = await publish({ io: { console: { log: line => logs.push(line), warn() {} } } });
    assert.equal(data._ofacAttribution.degraded, false);
    assert.equal(data._semaAttribution.degraded, false);
    const line = logs.find(line => line.startsWith('  Sanctions attribution: '));
    assert.ok(line, 'healthy runs emit the monitorable summary');
    const summary = JSON.parse(line.slice('  Sanctions attribution: '.length));
    assert.deepEqual(summary.attribution, normalize(data._ofacAttribution));
    assert.equal(summary.semaRegimeCount, 1);
    assert.equal(summary.semaUnattributedCount, 0);
  });

  it('publishes aircraft resolution failures as seed errors despite whole-list headroom', async () => {
    const { data, options } = await publish({ io: { fetchSource: async ({ label }) => ({ datasetDate: now,
      entries: [...Array.from({ length: 99 }, (_, i) => row(label, i + 1, ['RU'])),
        ...Array.from({ length: 5 }, (_, i) => ({ ...row(label, 100 + i, ['IR']), entityType: 'SANCTIONS_ENTITY_TYPE_AIRCRAFT', _aircraftHasCurrentTail: true }))],
    }) } });
    const result = await options.afterPublish(data, {});
    assert.equal(result.freshnessMetaPatch.attribution.unattributedShare, 0);
    assert.equal(result.freshnessMetaPatch.attribution.unattributedAircraftShare, 1);
    assert.equal(result.freshnessMetaPatch.attribution.unresolvedAircraftWithTailCount, 10);
    assert.equal(data._sourceSnapshots.SDN.records.at(-1)._aircraftHasCurrentTail, true);
    assert.ok(options.publishTransform(data).entries.every(entry => !Object.hasOwn(entry, '_aircraftHasCurrentTail')));
    assert.equal(result.freshnessMetaPatch.errorCode, 'SANCTIONS_ATTRIBUTION_DEGRADED');
    assert.equal(result.completionState, 'DEGRADED');
  });

  it('keeps health OK and names the quarantined Canadian rows in source health', async () => {
    const quarantined = ['116', '117', '118', '119', '120'].map(item => ({ id: `sema-ca:iran:1-part-2:${item}`, reason: 'INVALID_IMO' }));
    const { data, options } = await publish({ semaQuarantined: quarantined });
    assert.equal(data.semaCount, 80);
    const result = await options.afterPublish(data, {});
    assert.equal(result.freshnessMetaPatch.sourceState, 'ok');
    assert.equal(result.completionState, 'OK');
    assert.deepEqual(normalize(result.freshnessMetaPatch.sourceHealth[SEMA_SOURCE].quarantined), quarantined);
    assert.equal(result.freshnessMetaPatch.sourceHealth.SDN.quarantined, undefined);
    const key = health.BOOTSTRAP_KEYS.sanctionsPressure;
    const meta = { fetchedAt: now, recordCount: data.totalCount, ...result.freshnessMetaPatch };
    const verdict = health.classifyKey('sanctionsPressure', key, { allowOnDemand: false }, {
      now, containmentEvidenceByName: new Map(), keyStrens: new Map([[key, 1024]]), keyErrors: new Map(),
      keyMetaValues: new Map([[health.SEED_META.sanctionsPressure.key, JSON.stringify(meta)]]), keyMetaErrors: new Map(),
    });
    assert.equal(verdict.status, 'OK');
  });

  it('retains all 80 Canadian records and both OFAC cohorts with their original clocks and aliases', async () => {
    const fresh = await publish();
    const stored = await save(fresh);
    const failed = await publish({ successes: [], stored, clock: now + 6 * 3600000 });
    assert.equal(failed.data.totalCount, 85);
    assert.equal(failed.data.semaCount, 80);
    assert.equal(failed.data.sdnCount, 1);
    assert.equal(failed.data.consolidatedCount, 1);
    const snapshot = failed.data._sourceSnapshots[SEMA_SOURCE];
    assert.deepEqual(normalize(snapshot.records[79]._aliases), ['Alias sema-ca 80']);
    assert.equal(snapshot.fetchedAt, now);
    assert.equal(snapshot.retainedUntil, now + RETAIN_MS);
    assert.equal(failed.data.datasetDate, fresh.data.datasetDate);
    const retried = await publish({ successes: [], stored: await save(failed), clock: now + 12 * 3600000 });
    assert.equal(retried.data.totalCount, 85, 'two missed 6h runs keep every retained source');
    assert.equal(retried.data._sourceSnapshots[SEMA_SOURCE].retainedUntil, snapshot.retainedUntil);
    assert.equal(retried.data._sourceSnapshots[SEMA_SOURCE].publishedAt, snapshot.publishedAt);
  });

  it('never promotes the legacy preview to a complete Canadian source', async () => {
    const { data } = await publish({ successes: ['SDN'], preview: canadian.slice(0, 60) });
    assert.equal(data.semaCount, 0);
  });

  it('publishes an explicit empty error once every fixed source deadline expires', async () => {
    const stored = await save(await publish());
    const { data, options } = await publish({ successes: [], stored, clock: now + LONG_RETAIN_MS });
    assert.equal(data.totalCount, 0);
    assert.equal(options.zeroIsValid, true);
    assert.equal(options.validateFn(data), true);
    const result = await options.afterPublish(data, {});
    assert.equal(result.freshnessMetaPatch.sourceState, 'error');
    assert.equal(result.freshnessMetaPatch.sourceHealth[SEMA_SOURCE].status, 'unavailable');
    assert.equal(result.freshnessMetaPatch.sourceHealth[SEMA_SOURCE].retainedUntil, null);
  });

  it('strips private snapshots and source health and contains history publication failure', async () => {
    const { data, options } = await publish({ writeError: true });
    const publicData = options.publishTransform(data);
    assert.ok(!('_sourceSnapshots' in publicData));
    assert.ok(!('_sourceHealth' in publicData));
    await assert.doesNotReject(options.beforePublish(data, {}));
    assert.equal(options.validateFn(data), true);
  });

  it('contains history read and credential failures without advancing history or baselines', async () => {
    for (const io of [
      { readSeedSnapshot: async key => {
        if (key === 'sanctions:changes:v1') throw new Error('history read failed');
        return null;
      } },
      { getOptionalUpstashCreds: () => null },
    ]) {
      const fresh = await publish({ io });
      await assert.doesNotReject(fresh.options.beforePublish(fresh.data, {}));
      assert.deepEqual(fresh.writes, []);
      assert.equal(fresh.options.validateFn(fresh.data), true);
      assert.ok(fresh.data._entityIndex.length > 0);
    }
  });

  it('clears source failure metadata on complete recovery', async () => {
    const { data, options } = await publish();
    const result = await options.afterPublish(data, {});
    assert.equal(result.freshnessMetaPatch.sourceState, 'ok');
    assert.equal(result.freshnessMetaPatch.errorCode, null);
    assert.deepEqual(normalize(result.freshnessMetaPatch.failedSources), []);
  });

  it('replaces the recovered source cohort so removed designations do not return', async () => {
    const stored = await save(await publish());
    const recovered = await publish({ stored, clock: now + 3600000, semaRecords: canadian.slice(1) });
    assert.equal(recovered.data.semaCount, 79);
    assert.ok(!recovered.data._entityIndex.some(entry => entry.id === canadian[0].id));
    assert.equal(recovered.data._sourceSnapshots[SEMA_SOURCE].fetchedAt, now + 3600000);
  });

  it('does not replace an unknown last-good cohort when its cache read fails', async () => {
    await assert.rejects(publish({ readError: true }), /synthetic cache read failure/);
  });

  it('rejects malformed, future-dated, extended-deadline, duplicate and cross-source snapshots', async () => {
    const original = (await publish()).data._sourceSnapshots;
    const mutate = [
      snapshot => { snapshot.records[0].id = 'sema-ca:unspecified:unspecified:0'; },
      snapshot => { snapshot.fetchedAt = now + 2 * 3600000; snapshot.retainedUntil = snapshot.fetchedAt + RETAIN_MS; },
      snapshot => { snapshot.retainedUntil += 1; },
      snapshot => { snapshot.records.push(snapshot.records[0]); },
      snapshot => { snapshot.records[0].sourceLists = ['SDN']; },
    ];
    for (const change of mutate) {
      const snapshots = normalize(original);
      change(snapshots[SEMA_SOURCE]);
      const stored = { version: 1, encoding: 'gzip-base64', data: gzipSync(JSON.stringify(snapshots)).toString('base64') };
      const { data } = await publish({ successes: ['SDN'], stored, clock: now + 3600000 });
      assert.equal(data.semaCount, 0);
      assert.equal(data._sourceHealth[SEMA_SOURCE].status, 'unavailable');
    }
  });

  // A snapshot written by the 12h build must survive the deploy that introduces
  // 48h, or the first failed run after deploy drops a still-live cohort.
  it('accepts 12h-era snapshots and updates their deadlines from the original fetch', async () => {
    const legacy = normalize((await publish()).data._sourceSnapshots);
    for (const snapshot of Object.values(legacy)) snapshot.retainedUntil = snapshot.fetchedAt + 12 * 3600000;
    const stored = { version: 1, encoding: 'gzip-base64', data: gzipSync(JSON.stringify(legacy)).toString('base64') };
    for (const clock of [now + 6 * 3600000, now + 30 * 3600000]) {
      const { data } = await publish({ successes: [], stored, clock });
      assert.equal(data.totalCount, 85, `retained at +${(clock - now) / 3600000}h`);
      for (const [source, snapshot] of Object.entries(data._sourceSnapshots)) {
        assert.equal(snapshot.fetchedAt, now);
        assert.equal(snapshot.retainedUntil, now + retainMsFor(source));
      }
    }
    const partlyExpired = await publish({ successes: [], stored, clock: now + RETAIN_MS });
    assert.equal(partlyExpired.data.totalCount, 1, 'only the EU row outlives the 48h lists');
    const expired = await publish({ successes: [], stored, clock: now + LONG_RETAIN_MS });
    assert.equal(expired.data.totalCount, 0);
  });

  it('preserves the private snapshot key at its own TTL when a whole run fails', async () => {
    const { options } = await publish();
    const ttls = Object.fromEntries(options.preserveKeyTtls.map(({ key, ttlSeconds }) => [key, ttlSeconds]));
    for (const key of ['sanctions:source-snapshots:v1', 'seed-meta:sanctions:source-snapshots']) {
      assert.equal(ttls[key] * 1000, LONG_RETAIN_MS + 6 * 3600000, `${key} must outlive the longest retention deadline`);
      assert.ok(!options.preserveKeys.includes(key), `${key} must not also sit in the canonical-TTL cohort`);
    }
  });

  it('bounds decoding and rejects invalid compressed snapshots without losing a healthy sibling', async () => {
    for (const stored of [
      { version: 1, encoding: 'gzip-base64', data: 'not a gzip stream' },
      { version: 1, encoding: 'gzip-base64', data: gzipSync(' '.repeat(32 * 1024 * 1024 + 1)).toString('base64') },
    ]) {
      const { data } = await publish({ successes: ['SDN'], stored });
      assert.equal(data.sdnCount, 1);
      assert.equal(data.semaCount, 0);
    }
  });

  it('keeps EU rows for 30 days, including snapshots written with a 48-hour or seven-day deadline', async () => {
    const first = await publish();
    const previousState = { entryIds: normalize(first.options.extraKeys[0].transform(first.data).entryIds), observedAt: String(now) };
    const successes = ['SDN', 'CONSOLIDATED', UK_SOURCE, UN_SOURCE, SEMA_SOURCE, 'CSL', 'URP'];
    const inIndex = data => data._entityIndex.some(entry => entry.id === `${EU_SOURCE}:1`);

    // Production state on the first run after deploy: a deadline written by an earlier build.
    for (const legacyRetainMs of [RETAIN_MS, LEGACY_EXTENDED_RETAIN_MS]) {
      const legacy = normalize(first.data._sourceSnapshots);
      legacy[EU_SOURCE].retainedUntil = now + legacyRetainMs;
      const stored = { version: 1, encoding: 'gzip-base64', data: gzipSync(JSON.stringify(legacy)).toString('base64') };

      const down = await publish({ successes, stored, previousState, clock: now + legacyRetainMs });
      const health = down.data._sourceHealth[EU_SOURCE];
      assert.equal(health.status, 'retained');
      assert.equal(health.lastSuccessAt, now, 'a retained miss never advances the success clock');
      assert.equal(health.retainedUntil, now + LONG_RETAIN_MS);
      assert.equal(inIndex(down.data), true, 'EU names stay searchable');
      assert.equal(down.data.totalCount, first.data.totalCount);
      await down.options.afterPublish(down.data, {});
      const meta = down.writes.find(([key]) => key === 'sanctions:entities:v1')[7];
      assert.equal(meta.sourceState, 'degraded', 'the outage stays visible');
      assert.equal(meta.errorCode, 'EU_INGEST_FAILED');

      const retained = await save(down);
      const last = await publish({ successes, stored: retained, previousState, clock: now + LONG_RETAIN_MS - 1 });
      assert.equal(last.data._sourceHealth[EU_SOURCE].status, 'retained');
      const expired = await publish({ successes, stored: retained, previousState, clock: now + LONG_RETAIN_MS });
      assert.equal(expired.data._sourceHealth[EU_SOURCE].status, 'unavailable');
      assert.equal(inIndex(expired.data), false);
    }
  });

  describe('EU listings read from the laws that the official file lacks (#12666)', () => {
    const DOWN = ['SDN', 'CONSOLIDATED', UK_SOURCE, UN_SOURCE, SEMA_SOURCE, 'CSL', 'URP'];
    const HOUR = 3600000;
    const lawRow = (number, extra = {}) => ({ ...row(EU_SOURCE, 1), id: `${EU_SOURCE}:oj-32026R2829-1-${number}`,
      name: `Law Listing ${number}`, programs: ['EU-UKR'], effectiveAt: String(now), _aliases: [], ...extra });
    const supplementOf = (...records) => ({ version: 1, acts: ['32026R2829'], records, deletions: [], lists: {} });
    const journal = (supplement, error = null) => ({ ingestEuOfficialJournal: async () => ({ supplement, error }) });
    const stateOf = run => normalize(run.options.extraKeys[0].transform(run.data));
    const euIds = run => normalize(run.data._entityIndex.map(entry => entry.id).filter(id => id.startsWith(`${EU_SOURCE}:`))).sort();

    it('adds the names, counts them once as new, and keeps the source degraded', async () => {
      const first = await publish();
      let asked;
      const down = await publish({ successes: DOWN, stored: await save(first), previousState: stateOf(first), clock: now + 6 * HOUR,
        io: { ingestEuOfficialJournal: async options => { asked = options; return { supplement: supplementOf(lawRow(1), lawRow(2)), error: null }; } } });
      assert.deepEqual(normalize(asked.heldRecords.map(record => record.id)), [`${EU_SOURCE}:1`]);
      assert.equal(asked.publishedAt, now - 86400000);
      assert.deepEqual(normalize(asked.previous.records), [], 'the first run found nothing to add');
      assert.ok(asked.timeoutMs > 0 && asked.timeoutMs <= EU_OJ_TIMEOUT_MS);

      assert.deepEqual(euIds(down), [`${EU_SOURCE}:1`, `${EU_SOURCE}:oj-32026R2829-1-1`, `${EU_SOURCE}:oj-32026R2829-1-2`]);
      assert.equal(down.data.totalCount, first.data.totalCount + 2);
      assert.equal(down.data.newEntryCount, 2);
      const health = down.data._sourceHealth[EU_SOURCE];
      assert.deepEqual([health.status, health.errorCode, health.recordCount], ['retained', 'EU_INGEST_FAILED', 3]);
      assert.equal(health.retainedUntil, now + LONG_RETAIN_MS, 'laws add names, so the 30 days do not restart');
      assert.equal(down.data._changes.events.length, 0, 'the change log still compares whole files only');
      assert.doesNotThrow(() => down.options.publishTransform(down.data), 'the published totals agree with the source counts');

      // The next run passes the stored result back and does not count the names again.
      const next = await publish({ successes: DOWN, stored: await save(down), previousState: stateOf(down), clock: now + 12 * HOUR,
        io: { ingestEuOfficialJournal: async options => { asked = options; return { supplement: options.previous, error: 'HTTP 503' }; } } });
      assert.deepEqual(normalize(asked.previous), supplementOf(lawRow(1), lawRow(2)));
      assert.deepEqual(euIds(next), euIds(down), 'an Official Journal outage loses nothing');
      assert.equal(next.data.newEntryCount, 0);
    });

    it('returns to the official file without counting the same names as new twice', async () => {
      const first = await publish();
      const down = await publish({ successes: DOWN, stored: await save(first), previousState: stateOf(first), history: normalize(first.data._changes),
        activated: true, clock: now + 6 * HOUR, io: journal(supplementOf(lawRow(1), lawRow(2), lawRow(3))) });
      const official = (id, name) => ({ ...row(EU_SOURCE, id), name, programs: ['EU-UKR'], effectiveAt: String(now), _aliases: [] });
      const recovered = await publish({ stored: await save(down), previousState: stateOf(down), history: normalize(down.data._changes),
        activated: true, clock: now + 12 * HOUR, io: {
          ingestEuEntries: async () => ({ error: null, publishedAtMs: now + 12 * HOUR,
            records: [row(EU_SOURCE, 1), { ...official(501, 'Law Listing 1'), effectiveAt: String(now + 86400000) }, official(502, 'Law Listing 2'), official(503, 'Not In Any Law Read')] }),
        } });
      assert.equal(recovered.data._sourceHealth[EU_SOURCE].status, 'ok');
      assert.deepEqual(euIds(recovered), [...[1, 501, 502, 503].map(id => `${EU_SOURCE}:${id}`), lawRow(3).id],
        'names the file now has use its rows; a name it still lacks stays');
      assert.deepEqual(normalize(recovered.data.entries.filter(entry => entry.isNew).map(entry => entry.id)), [`${EU_SOURCE}:503`]);
      assert.equal(recovered.data.newEntryCount, 1);
      assert.deepEqual(normalize(recovered.data._sourceSnapshots[EU_SOURCE].supplement.records.map(record => record.id)), [lawRow(3).id]);
      assert.equal(recovered.data._changes.events.some(event => event.op === 'removed'), false, 'law IDs never appear as removals');
      assert.deepEqual(normalize(recovered.data._changes.events.filter(event => event.op === 'added').map(event => event.id)),
        [501, 502, 503].map(id => `${EU_SOURCE}:${id}`), 'the change log records each listing when the file returns');
    });

    // The file came back on 2026-12-21 as its 2026-12-16 edition, without 402 names the laws list.
    it('keeps adding names while the official file downloads', async () => {
      const first = await publish();
      let asked;
      const both = await publish({ stored: await save(first), previousState: stateOf(first), clock: now + 6 * HOUR,
        io: { ingestEuOfficialJournal: async options => { asked = options; return { supplement: supplementOf(lawRow(1), lawRow(2)), error: null }; } } });
      assert.deepEqual(normalize(asked.heldRecords), normalize(both.data._sourceSnapshots[EU_SOURCE].records), 'compared with the file just downloaded');
      assert.equal(asked.publishedAt, both.data._sourceSnapshots[EU_SOURCE].publishedAt);
      assert.deepEqual(euIds(both), [`${EU_SOURCE}:1`, lawRow(1).id, lawRow(2).id]);
      const health = both.data._sourceHealth[EU_SOURCE];
      assert.deepEqual([health.status, health.errorCode, health.recordCount], ['ok', null, 3]);
      assert.equal(both.data.newEntryCount, 2);
      assert.doesNotThrow(() => both.options.publishTransform(both.data), 'the published totals agree with the source counts');

      const next = await publish({ stored: await save(both), previousState: stateOf(both), clock: now + 12 * HOUR,
        io: { ingestEuOfficialJournal: async ({ previous }) => ({ supplement: previous, error: 'HTTP 503' }) } });
      assert.deepEqual(euIds(next), euIds(both));
      assert.equal(next.data._sourceHealth[EU_SOURCE].status, 'ok');
      assert.equal(next.data.newEntryCount, 0);
    });

    it('still counts a returning name as new when the run that added it never published', async () => {
      const first = await publish();
      const unpublished = await publish({ successes: DOWN, stored: await save(first), previousState: stateOf(first), clock: now + 6 * HOUR, io: journal(supplementOf(lawRow(1))) });
      const recovered = await publish({ stored: await save(unpublished), previousState: stateOf(first), clock: now + 12 * HOUR,
        io: { ingestEuEntries: async () => ({ error: null, publishedAtMs: now + 12 * HOUR,
          records: [row(EU_SOURCE, 1), { ...row(EU_SOURCE, 501), name: 'Law Listing 1', programs: ['EU-UKR'], effectiveAt: String(now), _aliases: [] }] }) } });
      assert.deepEqual(normalize(recovered.data.entries.filter(entry => entry.isNew).map(entry => entry.id)), [`${EU_SOURCE}:501`]);
    });

    it('counts the stored names when the official file downloads but is not usable', async () => {
      const first = await publish();
      const down = await publish({ successes: DOWN, stored: await save(first), clock: now + 6 * HOUR, io: journal(supplementOf(lawRow(1), lawRow(2))) });
      const future = await publish({ stored: await save(down), clock: now + 12 * HOUR,
        io: { ingestEuEntries: async () => ({ error: null, publishedAtMs: now + 30 * 86400000, records: [row(EU_SOURCE, 1)] }) } });
      assert.equal(future.data._sourceHealth[EU_SOURCE].status, 'retained');
      assert.deepEqual(euIds(future), euIds(down));
      assert.equal(future.data._sourceHealth[EU_SOURCE].recordCount, 3);
    });

    it('publishes none of a malformed result, and nothing once the stored file expires', async () => {
      const first = await publish();
      const stored = await save(first);
      const bad = [supplementOf(lawRow(1), { ...lawRow(2), name: '' }), supplementOf(row(EU_SOURCE, 2)), supplementOf(lawRow(1), lawRow(1)), { version: 1 }, null];
      for (const supplement of bad) {
        const run = await publish({ successes: DOWN, stored, clock: now + 6 * HOUR, io: journal(supplement) });
        assert.deepEqual(euIds(run), [`${EU_SOURCE}:1`]);
        assert.equal(run.data._sourceHealth[EU_SOURCE].recordCount, 1);
      }
      const unread = { ingestEuOfficialJournal: () => assert.fail('additions need a stored file to add to') };
      const expired = await publish({ successes: DOWN, stored, clock: now + LONG_RETAIN_MS, io: unread });
      assert.equal(expired.data._sourceHealth[EU_SOURCE].status, 'unavailable');
      assert.deepEqual(euIds(expired), []);
    });
  });

  it('does not count a list as new designations when it recovers after its retained rows expired', async () => {
    const first = await publish();
    const stateOf = run => normalize(run.options.extraKeys[0].transform(run.data));
    const historyOf = run => normalize(run.data._changes);
    const successes = ['SDN', 'CONSOLIDATED', UK_SOURCE, UN_SOURCE, SEMA_SOURCE, 'CSL', 'URP'];

    // A Canadian designation before the outage gives the change log an event to keep.
    const added = await publish({ successes, stored: await save(first), previousState: stateOf(first), history: historyOf(first),
      activated: true, clock: now + 6 * 3600000, semaRecords: [...canadian, row(SEMA_SOURCE, 81)] });
    assert.equal(added.data._changes.events.length, 1);

    // The run that drops the expired EU rows writes the state and history the recovery run reads.
    const expired = await publish({ successes, stored: await save(added), previousState: stateOf(added),
      history: historyOf(added), activated: true, clock: now + LONG_RETAIN_MS,
      semaRecords: [...canadian, row(SEMA_SOURCE, 81)] });
    assert.equal(expired.data._sourceHealth[EU_SOURCE].status, 'unavailable');
    assert.equal(expired.data.newEntryCount, 0);
    assert.equal(expired.data._changes.events.filter(event => event.list === EU_SOURCE).length, 0, 'expiry logs no removals');

    const stored = await save(expired);
    const recover = io => publish({ stored, previousState: stateOf(expired), history: historyOf(expired),
      activated: true, clock: now + LONG_RETAIN_MS + 6 * 3600000, semaRecords: [...canadian, row(SEMA_SOURCE, 81)], io });
    const recovered = await recover();
    assert.equal(recovered.data._sourceHealth[EU_SOURCE].status, 'ok');
    assert.equal(recovered.data.newEntryCount, 0, 'the returning EU list is not a wave of new designations');
    const changes = recovered.data._changes;
    assert.equal(changes.events.filter(event => event.list === EU_SOURCE).length, 0, 'the change log records no EU additions');
    assert.deepEqual(normalize(changes.events.map(({ list, op }) => ({ list, op }))), [{ list: SEMA_SOURCE, op: 'added' }],
      'the earlier event survives the outage');
    assert.ok(changes.gaps.some(gap => gap.list === EU_SOURCE && gap.reason === 'unavailable'), 'the outage stays recorded as a gap');

    // A designation published during the outage is still new on recovery.
    const delta = await recover({ ingestEuEntries: async () => ({ records: [row(EU_SOURCE, 1, []), row(EU_SOURCE, 2, [])], publishedAtMs: now, error: null }) });
    assert.equal(delta.data.newEntryCount, 1);
    assert.deepEqual(normalize(delta.data.entries.filter(entry => entry.isNew).map(entry => entry.id)), [`${EU_SOURCE}:2`]);
  });

  it('does not count a merged member as new when the list that held its primary ID drops out', async () => {
    // One vessel on the EU and UK lists merges under the EU ID, with the UK ID absorbed.
    const vessel = source => ({ ...row(source, 1, []), name: 'Shared Tanker', entityType: 'SANCTIONS_ENTITY_TYPE_VESSEL',
      _identifiers: ['imo:9123456'] });
    const io = {
      ingestEuEntries: async () => ({ records: [vessel(EU_SOURCE)], publishedAtMs: now - 86400000, error: null }),
      ingestUkEntries: async () => ({ records: [vessel(UK_SOURCE)], publishedAtMs: now - 86400000, error: null }),
    };
    const first = await publish({ io });
    const merged = first.data._entityIndex.find(entry => entry.id === `${EU_SOURCE}:1`);
    assert.deepEqual(normalize(merged.sl), [EU_SOURCE, UK_SOURCE].sort(), 'the fixture merges the two rows');
    assert.ok(!first.data._entityIndex.some(entry => entry.id === `${UK_SOURCE}:1`));
    const previousState = normalize(first.options.extraKeys[0].transform(first.data));

    const expired = await publish({ successes: ['SDN', 'CONSOLIDATED', UK_SOURCE, UN_SOURCE, SEMA_SOURCE, 'CSL', 'URP'],
      stored: await save(first), previousState, clock: now + LONG_RETAIN_MS, io: { ingestUkEntries: io.ingestUkEntries } });
    assert.equal(expired.data._sourceHealth[EU_SOURCE].status, 'unavailable');
    assert.ok(expired.data._entityIndex.some(entry => entry.id === `${UK_SOURCE}:1`), 'the UK row now stands alone');
    assert.equal(expired.data.newEntryCount, 0, 'a designation already known under the merged ID is not new');
  });

  it('writes complete selected companions, including empty companions after expiry', async () => {
    const stored = await save(await publish());
    for (const clock of [now + 3600000, now + RETAIN_MS, now + LEGACY_EXTENDED_RETAIN_MS, now + LONG_RETAIN_MS]) {
      const { data, options, writes } = await publish({ successes: [], stored, clock });
      const count = clock < now + RETAIN_MS ? 85 : clock < now + LONG_RETAIN_MS ? 1 : 0;
      // Retained CSL and US restricted-party rows are screened but never counted as sanctions pressure.
      const screened = clock < now + RETAIN_MS ? count + CSL_SOURCES.length * 40 + URP_SOURCES.length * 20
        : clock < now + LONG_RETAIN_MS ? count + URP_SOURCES.length * 20 : count;
      assert.equal(options.publishTransform(data).totalCount, count);
      assert.equal(options.validateFn(options.publishTransform(data)), true);
      assert.equal(options.declareRecords(options.publishTransform(data)), count);
      assert.equal(options.extraKeys[0].transform(data).entryIds.length, count);
      await options.afterPublish(data, {});
      const index = writes.find(([key]) => key === 'sanctions:entities:v1');
      assert.equal(index[1].data.length, screened);
      assert.equal(index[1]._seed.recordCount, screened);
      assert.equal(index[1]._seed.state, screened ? 'OK' : 'OK_ZERO');
      assert.ok(index[1]._seed.groupId);
      assert.equal(index[3], screened);
      // Every source outage degrades the screening index health; it is an error
      // once any source has no retained rows left.
      assert.equal(index[7].sourceState, clock < now + RETAIN_MS ? 'degraded' : 'error');
      assert.equal(index[7].errorCode, 'SEMA_INGEST_FAILED');
      assert.deepEqual([...index[7].failedSources].sort(), ['CONSOLIDATED', 'SDN', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE, ...CSL_SOURCES, ...URP_SOURCES].sort());
      assert.deepEqual(writes.find(([key]) => key === 'sanctions:country-counts:v1')[1], clock < now + RETAIN_MS ? { RU: 2 } : {});
    }
  });
});

describe('US Consolidated Screening List in the sanctions seed (#9352)', () => {
  it('screens CSL rows but keeps them out of pressure, country counts and pressure health', async () => {
    const { data, options, writes } = await publish();
    const index = data._entityIndex.filter(entry => entry.id.startsWith('CSL-'));
    assert.equal(index.length, CSL_SOURCES.length * 40);
    assert.deepEqual(index[0].sl, ['CSL-EL']);
    assert.equal(index[0].et, 'unspecified');
    assert.deepEqual(index[0].cc, ['CN']);
    assert.equal(data.totalCount, 85, 'pressure counts OFAC, EU, UK, UN and SEMA only');
    assert.ok(!data.countries.some(country => country.countryCode === 'CN'));
    assert.equal(data._countryCounts.CN, undefined);
    assert.deepEqual(Object.keys(data.pressureMetadata.sourceHealth).sort(), ['CONSOLIDATED', 'SDN', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE].sort());
    const result = await options.afterPublish(data, {});
    assert.deepEqual(Object.keys(result.freshnessMetaPatch.sourceHealth).sort(), ['CONSOLIDATED', 'SDN', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE].sort());
    assert.equal(writes.find(([key]) => key === 'sanctions:entities:v1')[7].sourceState, 'ok');
  });

  it('a CSL outage degrades screening only, never the pressure publication', async () => {
    const { data, options } = await publish({ successes: ['SDN', 'CONSOLIDATED', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE] });
    const result = await options.afterPublish(data, {});
    assert.equal(result.freshnessMetaPatch.sourceState, 'ok');
    assert.equal(result.freshnessMetaPatch.failedSources.length, 0);
    assert.equal(result.completionState, 'OK');
  });

  it('reports every source missing from the screening index, not only the CSL lists', async () => {
    const entityMeta = writes => writes.find(([key]) => key === 'sanctions:entities:v1')[7];
    const ofacDown = await publish({ successes: ['CONSOLIDATED', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE, 'CSL', 'URP'] });
    await ofacDown.options.afterPublish(ofacDown.data, {});
    const meta = entityMeta(ofacDown.writes);
    assert.equal(meta.sourceState, 'error');
    assert.equal(meta.errorCode, 'OFAC_INGEST_FAILED');
    assert.deepEqual([...meta.failedSources], ['SDN']);
    const cslDown = await publish({ successes: ['SDN', 'CONSOLIDATED', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE, 'URP'] });
    await cslDown.options.afterPublish(cslDown.data, {});
    assert.equal(entityMeta(cslDown.writes).errorCode, 'CSL_INGEST_FAILED');
    assert.equal(entityMeta(cslDown.writes).failedSources.length, CSL_SOURCES.length);
  });

  it('logs a CSL designation with its Federal Register citation and list page, after a baseline run', async () => {
    const first = await publish();
    assert.ok(first.data._changes.gaps.filter(g => g.list.startsWith('CSL-')).every(g => g.reason === 'baseline-unavailable'),
      'the first run starts a baseline instead of logging every CSL row as added');
    assert.equal(first.data._changes.events.length, 0);
    const stored = await save(first);
    const added = { ...cslLists, 'CSL-EL': [...cslLists['CSL-EL'], cslRow('CSL-EL', 41)] };
    const next = await publish({ stored, history: normalize(first.data._changes), clock: now + 6 * 3600000, cslRecords: added });
    const [event] = next.data._changes.events;
    assert.equal(next.data._changes.events.length, 1);
    assert.equal(event.op, 'added');
    assert.equal(event.list, 'CSL-EL');
    assert.equal(event.et, 'unspecified');
    assert.equal(event.notice, '90 FR 14032');
    assert.equal(event.url, 'https://www.bis.gov/regulations/ear/744');
    // The stored history now holds a CSL event; the next run must still accept it.
    const third = await publish({ stored: await save(next), history: normalize(next.data._changes),
      clock: now + 12 * 3600000, cslRecords: added });
    assert.notEqual(third.data._changes, null, 'history with a CSL event validates on the next run');
    assert.equal(third.data._changes.events.length, 1);
    assert.equal(third.data._changes.events[0].notice, '90 FR 14032');
  });

  it('bounds the CSL download by the fetch-phase deadline', async () => {
    let seen;
    const { options } = await publish({ io: { ingestCslEntries: async args => { seen = args; return { lists: {}, error: 'CSL_FETCH_DEADLINE' }; } } });
    assert.equal(seen.deadlineAt, now + options.fetchPhaseTimeoutMs - 30_000);
  });

  it('writes no change history when the source snapshots cannot be encoded', async () => {
    const first = await publish();
    first.data._sourceSnapshots = { ...first.data._sourceSnapshots, 'CSL-EL': { records: [{ name: 'x'.repeat(33 * 1024 * 1024) }] } };
    await first.options.beforePublish(first.data, {});
    assert.deepEqual(first.writes.filter(([key]) => key === 'sanctions:changes:v1'), [],
      'an oversized snapshot must not leave history ahead of its baseline');
  });

  it('holds a CSL list that loses more than 5% of its rows instead of logging mass removals', async () => {
    const first = await publish();
    const stored = await save(first);
    const shrunk = { ...cslLists, 'CSL-DPL': cslLists['CSL-DPL'].slice(0, 30) };
    const next = await publish({ stored, history: normalize(first.data._changes), clock: now + 6 * 3600000, cslRecords: shrunk });
    assert.equal(next.data._changes.events.length, 0);
    assert.ok(next.data._changes.gaps.some(g => g.list === 'CSL-DPL' && g.reason === 'held'));
    assert.ok(next.data._changes.heldSources.includes('CSL-DPL'));
  });
});

async function withLocalRedis(run) {
  const original = { fetch: globalThis.fetch, exit: process.exit, log: console.log, warn: console.warn };
  const listeners = new Set(process.rawListeners('SIGTERM'));
  const env = Object.fromEntries(['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'WM_SEED_RETRY_DELAY_MS'].map(key => [key, process.env[key]]));
  const store = new Map();
  const logs = [];
  process.env.UPSTASH_REDIS_REST_URL = 'https://sanctions-redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture-token';
  process.env.WM_SEED_RETRY_DELAY_MS = '0';
  console.log = (...args) => logs.push(args.join(' '));
  console.warn = (...args) => logs.push(args.join(' '));
  process.exit = code => { throw Object.assign(new Error('fixture exit'), { exitCode: code }); };
  function command([op, key, value]) {
    if (op === 'SET') { store.set(key, value); return 'OK'; }
    if (op === 'GET') return store.get(key) ?? null;
    if (op === 'STRLEN') return Buffer.byteLength(store.get(key) ?? '');
    if (op === 'DEL') return Number(store.delete(key));
    if (op === 'EXPIRE' || op === 'EVAL') return 1;
    throw new Error(`unexpected fixture command ${op}`);
  }
  globalThis.fetch = withSeedLockFence(async (url, init = {}) => {
    assert.equal(new URL(url).hostname, 'sanctions-redis.test', 'no real network allowed');
    const match = String(url).match(/\/get\/([^/?#]+)$/);
    if (match) return Response.json({ result: store.get(decodeURIComponent(match[1])) ?? null });
    const body = JSON.parse(init.body);
    return Response.json(Array.isArray(body[0]) ? body.map(c => ({ result: command(c) })) : { result: command(body) });
  });
  try { return await run({ store, logs }); }
  finally {
    globalThis.fetch = original.fetch;
    process.exit = original.exit;
    console.log = original.log;
    console.warn = original.warn;
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    for (const listener of process.rawListeners('SIGTERM')) if (!listeners.has(listener)) process.removeListener('SIGTERM', listener);
  }
}

it('uses the real strict Redis reader to distinguish missing snapshots from HTTP errors', async () => {
  await withLocalRedis(async () => {
    const firstRun = await publish({ io: { readSeedSnapshot } });
    assert.equal(firstRun.data.totalCount, 85);
    for (const status of [401, 503]) {
      globalThis.fetch = async () => new Response('fixture read failure', { status });
      assert.equal(await verifySeedKey('sanctions:source-snapshots:v1'), null, 'legacy helper degrades HTTP failures');
      await assert.rejects(publish({ io: { readSeedSnapshot } }), new RegExp(`HTTP ${status}`));
    }
    for (const body of [{ error: 'ERR fixture read error' }, {}, { result: '' }]) {
      globalThis.fetch = async () => Response.json(body);
      await assert.rejects(publish({ io: { readSeedSnapshot } }), /Redis snapshot read/);
    }
  });
});

it('publishes all-source expiry through real runSeed with empty companions and persisted error metadata', async () => {
  await withLocalRedis(async ({ store, logs }) => {
    const stored = await save(await publish());
    const { data, options } = await publish({ successes: [], stored, clock: now + LONG_RETAIN_MS, io: { writeExtraKeyWithMeta } });
    await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => data, options), error => error.exitCode === 0);
    const canonical = JSON.parse(store.get('sanctions:pressure:v1'));
    assert.equal(canonical.data.totalCount, 0);
    assert.equal(canonical.data._state.cohort.computationAt, String(now + LONG_RETAIN_MS));
    assert.equal(canonical.data._state.sourceHealth.SDN.status, 'unavailable');
    assert.equal(canonical.data._state.sourceHealth.SDN.lastSuccessAt, null);
    assert.deepEqual(canonical.data.entries, []);
    assert.equal(canonical._seed.state, 'OK_ZERO', 'envelope state describes successful empty publication, not source health');
    const entityKey = health.BOOTSTRAP_KEYS.sanctionsEntities;
    const empty = JSON.parse(store.get(entityKey));
    assert.deepEqual(empty.data, []);
    assert.equal(empty._seed.state, 'OK_ZERO');
    assert.deepEqual(health.dataLenCommand(entityKey), ['STRLEN', entityKey]);
    assert.equal(JSON.parse(store.get('seed-meta:sanctions:entities')).sourceState, 'error');
    assert.deepEqual(JSON.parse(store.get('sanctions:country-counts:v1')), {});
    const meta = JSON.parse(store.get('seed-meta:sanctions:pressure'));
    assert.equal(meta.sourceState, 'error');
    assert.equal(meta.errorCode, 'SEMA_INGEST_FAILED');
    assert.deepEqual(meta.failedSources, ['SDN', 'CONSOLIDATED', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE]);
    assert.equal(meta.recordCount, 0);
    assert.ok(logs.some(line => line.includes('DEGRADED')));
    const key = health.BOOTSTRAP_KEYS.sanctionsPressure;
    const verdict = health.classifyKey('sanctionsPressure', key, { allowOnDemand: false }, {
      now: Date.now(), containmentEvidenceByName: new Map(), keyStrens: new Map([[key, store.get(key).length]]), keyErrors: new Map(),
      keyMetaValues: new Map([[health.SEED_META.sanctionsPressure.key, JSON.stringify(meta)]]), keyMetaErrors: new Map(),
    });
    assert.equal(verdict.status, 'SEED_ERROR');
  });
});

it('persists a held retained miss through real runSeed seed-meta', async (t) => {
  // Pin the real clock to the fixture's, whose publication dates are fixed.
  const missAt = now + 6 * 3600000;
  t.mock.timers.enable({ apis: ['Date'], now: missAt + 5_000 });
  await withLocalRedis(async ({ store }) => {
    const stored = await save(await publish({ clock: missAt - 6 * 3600000 }));
    const { data, options } = await publish({ successes: ['CONSOLIDATED', SEMA_SOURCE, 'CSL', 'URP'], stored, clock: missAt,
      io: { writeExtraKeyWithMeta } });
    await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => data, options), error => error.exitCode === 0);
    for (const [name, key] of [['sanctionsPressure', health.BOOTSTRAP_KEYS.sanctionsPressure],
      ['sanctionsEntities', health.BOOTSTRAP_KEYS.sanctionsEntities]]) {
      const meta = JSON.parse(store.get(health.SEED_META[name].key));
      assert.equal(meta.sourceState, 'degraded', name);
      assert.equal(meta.lastSourceAttemptAt, missAt, name);
      assert.equal(meta.sourceHealth.SDN.consecutiveFailures, 1, name);
      const entry = health.classifyKey(name, key, { allowOnDemand: false }, {
        now: Date.now(), containmentEvidenceByName: new Map(), keyStrens: new Map([[key, store.get(key).length]]), keyErrors: new Map(),
        keyMetaValues: new Map([[health.SEED_META[name].key, JSON.stringify(meta)]]), keyMetaErrors: new Map(),
      });
      assert.equal(health.healthStatusBucket(entry, Date.now()), 'ok', name);
    }
  });
});

it('identifies each complete index independently of timestamp and count', async () => {
  const ids = new Set();
  for (const country of ['RU', 'IR']) {
    const { data, options, writes } = await publish({ ofacCountryCodes: [country] });
    const expected = normalize(data._entityIndex);
    await options.afterPublish(data, {});
    const [, value] = writes.find(([key]) => key === 'sanctions:entities:v1');
    assert.deepEqual(value.data, expected);
    const { groupId } = value._seed;
    assert.match(groupId, /^[0-9a-f-]{36}$/);
    ids.add(groupId);
    assert.deepEqual(value._seed, { fetchedAt: now, recordCount: expected.length,
      sourceVersion: SANCTIONS_SOURCE_VERSION, schemaVersion: 1, state: 'OK', groupId });
  }
  assert.equal(ids.size, 2);
});

it('fails the run when the entity-index seed-meta carrying the miss counts is not saved', async () => {
  // writeSeedMeta reports a non-2xx metadata write as `false`, not a throw. If
  // the run finished anyway, the next run would read stale counts and restart
  // at 1, so a second consecutive miss would be held quietly again.
  await withLocalRedis(async ({ store }) => {
    const oldMeta = JSON.stringify({ fetchedAt: now, sourceState: 'ok', recordCount: 82 });
    store.set('seed-meta:sanctions:pressure', oldMeta);
    store.set('seed-meta:sanctions:entities', oldMeta);
    const redis = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const command = init?.body && JSON.parse(init.body);
      if (command?.[0] === 'SET' && command[1] === 'seed-meta:sanctions:entities') return new Response(null, { status: 503 });
      return redis(url, init);
    };
    const { data, options } = await publish({ successes: ['CONSOLIDATED', SEMA_SOURCE, 'CSL', 'URP'], io: {
      writeExtraKeyWithMeta,
    } });
    await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => data, options),
      /seed-meta:sanctions:entities was not saved/);
    assert.ok(JSON.parse(store.get('sanctions:entities:v1'))._seed.groupId);
    assert.equal(store.get('seed-meta:sanctions:entities'), oldMeta);
    assert.equal(store.get('seed-meta:sanctions:pressure'), oldMeta, 'a failed count write must not claim completed freshness');
  });
});

it('fails without claiming completed freshness if a companion write fails after canonical publication', async () => {
  await withLocalRedis(async ({ store, logs }) => {
    const oldMeta = JSON.stringify({ fetchedAt: now, sourceState: 'error', recordCount: 82 });
    store.set('seed-meta:sanctions:pressure', oldMeta);
    const { data, options } = await publish({ successes: [], io: {
      writeExtraKeyWithMeta: async (...args) => {
        if (args[0] === 'sanctions:country-counts:v1') throw new Error('fixture companion write failure');
        return writeExtraKeyWithMeta(...args);
      },
    } });
    await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => data, options), /fixture companion write failure/);
    assert.equal(JSON.parse(store.get('sanctions:pressure:v1')).data.totalCount, 0);
    assert.equal(JSON.parse(store.get('sanctions:pressure:v1')).data._state.cohort.computationAt, String(now));
    assert.equal(store.get('seed-meta:sanctions:pressure'), oldMeta, 'a partial publication must not claim completed freshness');
    assert.ok(!logs.some(line => line.includes('DEGRADED')));
  });
});

it('keeps the preceding canonical cohort and private baseline when the publication guard rejects a contradiction', async () => {
  await withLocalRedis(async ({ store }) => {
    const { data, options } = await publish({ io: { writeExtraKeyWithMeta } });
    const priorCanonical = JSON.stringify(buildEnvelope({ fetchedAt: now - 1, recordCount: 1,
      sourceVersion: SANCTIONS_SOURCE_VERSION, schemaVersion: 1, state: 'OK', data: { marker: 'prior canonical' } }));
    const priorState = JSON.stringify({ entryIds: ['SDN:1'], observedAt: String(now - 1) });
    const priorIndex = JSON.stringify(buildEnvelope({ fetchedAt: now - 1, recordCount: 0,
      sourceVersion: SANCTIONS_SOURCE_VERSION, schemaVersion: 1, state: 'OK_ZERO', groupId: randomUUID(), data: [] }));
    store.set('sanctions:entities:v1', priorIndex);
    store.set('sanctions:pressure:v1', priorCanonical);
    store.set('sanctions:pressure:state:v1', priorState);
    data.datasetDate = String(now);
    data.pressureMetadata.cohort.datasetDate = String(now);
    await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => data, options),
      /Invalid canonical sanctions publication: Contradictory source cohort/);
    assert.equal(store.get('sanctions:pressure:v1'), priorCanonical);
    assert.equal(store.get('sanctions:entities:v1'), priorIndex);
    assert.equal(store.get('sanctions:pressure:state:v1'), priorState);
    assert.equal(store.has('sanctions:source-snapshots:v1'), false);
    assert.equal(store.has('seed-meta:sanctions:pressure'), false);
  });
});

it('refreshes core publication on a history failure while preserving the history baseline', async () => {
  await withLocalRedis(async ({ store }) => {
    const priorAt = now - 7 * 3600000;
    const first = await publish({ previousState: { entryIds: ['SDN:1'], observedAt: String(priorAt) },
      io: { writeExtraKeyWithMeta } });
    await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => first.data, first.options),
      error => error.exitCode === 0);
    const previousHistory = store.get('sanctions:changes:v1');
    const previousSnapshots = store.get('sanctions:source-snapshots:v1');
    const failed = await publish({ clock: now + 6 * 3600000, io: {
      verifySeedKey,
      writeExtraKeyWithMeta: async (key, ...args) => {
        if (key === 'sanctions:changes:v1') throw new Error('fixture publication failure');
        return writeExtraKeyWithMeta(key, ...args);
      },
    } });
    assert.equal(failed.data.pressureMetadata.comparison.from, String(now));
    await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => failed.data, failed.options),
      error => error.exitCode === 0);
    assert.equal(store.get('sanctions:changes:v1'), previousHistory);
    assert.equal(store.get('sanctions:source-snapshots:v1'), previousSnapshots);
    const canonical = JSON.parse(store.get('sanctions:pressure:v1')).data;
    assert.equal(canonical._state.comparison.from, String(now));
    assert.equal(canonical._state.cohort.computationAt, String(now + 6 * 3600000));
    assert.equal(JSON.parse(store.get('sanctions:pressure:state:v1')).data.observedAt, String(now + 6 * 3600000));
  });
});

it('captures a missing expired state through the real Redis reader rather than reconstructing a 24-hour baseline', async () => {
  await withLocalRedis(async ({ store }) => {
    const first = await publish({ io: { writeExtraKeyWithMeta } });
    await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => first.data, first.options),
      error => error.exitCode === 0);
    store.delete('sanctions:pressure:state:v1');
    const next = await publish({ clock: now + 19 * 3600000, io: { verifySeedKey, writeExtraKeyWithMeta } });
    assert.equal(next.data.pressureMetadata.comparison.kind, 'baseline-unavailable');
    assert.equal(next.data.pressureMetadata.comparison.from, null);
    await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => next.data, next.options),
      error => error.exitCode === 0);
    const canonical = JSON.parse(store.get('sanctions:pressure:v1')).data;
    assert.equal(canonical._state.comparison.from, null);
    assert.equal(canonical._state.comparison.to, String(now + 19 * 3600000));
    assert.equal(canonical._state.cohort.computationAt, JSON.parse(store.get('sanctions:pressure:state:v1')).data.observedAt);
    assert.equal(projectCountrySanctions(canonical, 'IR', Number(canonical.fetchedAt)).sanctionsNewDesignations, null);
  });
});

it('keeps malformed and mixed-invalid IDs unknown through the real saved-state reader and canonical publisher', async () => {
  await withLocalRedis(async ({ store }) => {
    for (const entryIds of [[null], [{}], [3], ['not-a-sanctions-id'], ['SDN:1', null],
      ['SDN:1', 'sema-ca:iran:1-part-2:0']]) {
      const previousState = { observedAt: String(now - 7 * 3600000), entryIds };
      store.set('sanctions:pressure:state:v1', JSON.stringify(buildEnvelope({
        fetchedAt: now - 7 * 3600000, recordCount: entryIds.length,
        sourceVersion: SANCTIONS_SOURCE_VERSION, schemaVersion: 1, state: 'OK', data: previousState,
      })));
      assert.deepEqual(await verifySeedKey('sanctions:pressure:state:v1'), previousState);
      const semaRecords = canadian.map(record => ({ ...record, countryCodes: ['IR'], countryNames: ['Iran'] }));
      const next = await publish({ semaRecords, io: { verifySeedKey, writeExtraKeyWithMeta } });
      await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => next.data, next.options),
        error => error.exitCode === 0);
      const canonical = JSON.parse(store.get('sanctions:pressure:v1')).data;
      const result = projectCountrySanctions(canonical, 'IR', Number(canonical.fetchedAt));
      assert.equal(result.state, 'observed');
      assert.equal(result.sanctionsDesignations, 0, 'SEMA target states do not supply country evidence');
      assert.equal(result.sanctionsNewDesignations, null, JSON.stringify(entryIds));
      assert.equal(result.websiteCounts.sanctionsNewDesignations, null);
      assert.equal(result.comparison.kind, 'baseline-unavailable');
      assert.equal(result.comparison.from, null);
      assert.equal(result.countryRow, null);
    }
  });
});

it('keeps old canonical metadata and state when the canonical SET fails after source snapshots are saved', async () => {
  await withLocalRedis(async ({ store }) => {
    const first = await publish({ io: { writeExtraKeyWithMeta } });
    await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => first.data, first.options),
      error => error.exitCode === 0);
    const oldCanonical = store.get('sanctions:pressure:v1');
    const oldState = store.get('sanctions:pressure:state:v1');
    const next = await publish({ clock: now + 6 * 3600000, io: { verifySeedKey, writeExtraKeyWithMeta } });
    const fixtureFetch = globalThis.fetch;
    globalThis.fetch = withSeedLockFence(async (url, init = {}) => {
      const command = init.body ? JSON.parse(init.body) : null;
      if (command?.[0] === 'SET' && command[1] === 'sanctions:pressure:v1') {
        return new Response('fixture canonical write failure', { status: 400 });
      }
      return fixtureFetch(url, init);
    });
    await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => next.data, next.options),
      /HTTP 400/);
    assert.equal(store.get('sanctions:pressure:v1'), oldCanonical);
    assert.equal(store.get('sanctions:pressure:state:v1'), oldState);
    assert.equal(JSON.parse(oldCanonical).data._state.cohort.computationAt, String(now));
  });
});

it('publishes retained success clocks through the last millisecond and unavailable evidence at exact expiry', async () => {
  await withLocalRedis(async ({ store }) => {
    const first = await publish({ semaQuarantined: [{ id: 'private-id', reason: 'INVALID_IMO' }],
      io: { writeExtraKeyWithMeta } });
    await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => first.data, first.options),
      error => error.exitCode === 0);
    for (const clock of [now + RETAIN_MS - 1, now + RETAIN_MS]) {
      const next = await publish({ successes: [], clock,
        io: { verifySeedKey, readSeedSnapshot, writeExtraKeyWithMeta } });
      await assert.rejects(runSeed('sanctions', 'pressure', 'sanctions:pressure:v1', async () => next.data, next.options),
        error => error.exitCode === 0);
      const canonical = JSON.parse(store.get('sanctions:pressure:v1')).data;
      const meta = canonical._state;
      assert.equal(meta.cohort.computationAt, String(clock));
      assert.equal(meta.comparison.from, String(clock < now + RETAIN_MS ? now : clock - 1));
      const retained = clock < now + RETAIN_MS;
      assert.equal(meta.sourceHealth[SEMA_SOURCE].status, retained ? 'retained' : 'unavailable');
      assert.equal(meta.sourceHealth[SEMA_SOURCE].lastSuccessAt, retained ? now : null);
      assert.equal(meta.sourceHealth[SEMA_SOURCE].retainedUntil, retained ? now + RETAIN_MS : null);
      assert.equal(meta.sourceHealth[SEMA_SOURCE].quarantinedCount, retained ? 1 : null);
      assert.equal(meta.sourceHealth[SEMA_SOURCE].publishedAt, retained ? now - 2 * 86400000 : null);
      assert.equal(meta.sourceHealth[EU_SOURCE].status, 'retained', 'EU outlives the 48h sources through the real publication guard');
      assert.equal(meta.sourceHealth[EU_SOURCE].retainedUntil, now + LONG_RETAIN_MS);
      assert.equal(projectCountrySanctions(canonical, 'IR', Number(canonical.fetchedAt)).state, 'observed');
      assert.equal(projectCountrySanctions(canonical, 'IR', Number(canonical.fetchedAt)).partial, true);
      assert.equal(JSON.stringify(meta).includes('private-id'), false);
    }
  });
});

describe('US restricted-party lists (1260H, Section 889, FCC Covered List, UFLPA) in the sanctions seed', () => {
  it('screens the rows but keeps them out of pressure, country counts and pressure health', async () => {
    const { data, options, writes } = await publish();
    const index = data._entityIndex.filter(entry => URP_SOURCES.some(source => entry.id.startsWith(`${source}:`)));
    assert.equal(index.length, URP_SOURCES.length * 20);
    assert.deepEqual(index[0].sl, [URP_SOURCES[0]]);
    assert.equal(index[0].et, 'entity');
    assert.equal(data.totalCount, 85, 'pressure counts OFAC, EU, UK, UN and SEMA only');
    assert.deepEqual(Object.keys(data.pressureMetadata.sourceHealth).sort(), ['CONSOLIDATED', 'SDN', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE].sort());
    await options.afterPublish(data, {});
    assert.equal(writes.find(([key]) => key === 'sanctions:entities:v1')[7].sourceState, 'ok');
  });

  it('an outage degrades the screening index only and names its own error code', async () => {
    const down = await publish({ successes: ['SDN', 'CONSOLIDATED', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE, 'CSL'] });
    const result = await down.options.afterPublish(down.data, {});
    assert.equal(result.completionState, 'OK');
    const meta = down.writes.find(([key]) => key === 'sanctions:entities:v1')[7];
    assert.equal(meta.errorCode, 'URP_INGEST_FAILED');
    assert.deepEqual([...meta.failedSources].sort(), [...URP_SOURCES].sort());
  });

  it('keeps all four lists for 30 days when the publisher disappears, including snapshots with older deadlines', async () => {
    const first = await publish();
    // Production state on the first run after deploy: deadlines written by earlier builds.
    const withDeadline = retainMs => {
      const legacy = normalize(first.data._sourceSnapshots);
      for (const source of URP_SOURCES) legacy[source].retainedUntil = now + retainMs;
      return { version: 1, encoding: 'gzip-base64', data: gzipSync(JSON.stringify(legacy)).toString('base64') };
    };
    const history = normalize(first.data._changes);
    const io = { ingestUsRestrictedEntries: async () => ({ lists: {}, error: 'HTTP 404' }) };

    for (const legacyRetainMs of [RETAIN_MS, LEGACY_EXTENDED_RETAIN_MS]) {
      const legacyRun = await publish({ stored: withDeadline(legacyRetainMs), history, clock: now + legacyRetainMs, io });
      for (const source of URP_SOURCES) {
        assert.equal(legacyRun.data._sourceHealth[source].status, 'retained', `${source} written with ${legacyRetainMs}`);
        assert.equal(legacyRun.data._sourceHealth[source].retainedUntil, now + LONG_RETAIN_MS);
      }
    }

    const stored = withDeadline(RETAIN_MS);
    const down = await publish({ stored, history, clock: now + RETAIN_MS, io });
    for (const source of URP_SOURCES) {
      const health = down.data._sourceHealth[source];
      assert.equal(health.status, 'retained', source);
      assert.equal(health.lastSuccessAt, now);
      assert.equal(health.retainedUntil, now + LONG_RETAIN_MS);
    }
    assert.equal(down.data.totalCount, first.data.totalCount);
    assert.equal(down.data._entityIndex.length, first.data._entityIndex.length);
    assert.equal(down.data._changes.events.length, 0);
    const retained = await save(down);
    const changesMeta = down.writes.find(([key]) => key === 'sanctions:changes:v1')[7];
    assert.equal(changesMeta.errorCode, 'SANCTIONS_CHANGES_SOURCE_FAILED');
    assert.deepEqual(changesMeta.failedSources.sort(), [...URP_SOURCES].sort());
    await down.options.afterPublish(down.data, {});
    const indexMeta = down.writes.find(([key]) => key === 'sanctions:entities:v1')[7];
    assert.equal(indexMeta.errorCode, 'URP_INGEST_FAILED');
    assert.deepEqual(indexMeta.failedSources.sort(), [...URP_SOURCES].sort());

    const latestHistory = normalize(down.data._changes);
    const retry = await publish({ stored: retained, history: latestHistory, clock: now + LONG_RETAIN_MS - 1, io });
    for (const source of URP_SOURCES) {
      assert.equal(retry.data._sourceHealth[source].status, 'retained');
      assert.equal(retry.data._sourceHealth[source].retainedUntil, now + LONG_RETAIN_MS);
    }

    const expired = await publish({ stored: retained, history: latestHistory, clock: now + LONG_RETAIN_MS, io });
    for (const source of URP_SOURCES) {
      assert.equal(expired.data._sourceHealth[source].status, 'unavailable');
      assert.ok(!expired.data._entityIndex.some(entry => entry.id.startsWith(`${source}:`)));
      assert.ok(expired.data._changes.gaps.some(gap => gap.list === source && gap.reason === 'unavailable'));
    }
    assert.equal(expired.data._changes.events.length, 0);

    const urpRecords = { ...urpLists, 'US-UFLPA': [...urpLists['US-UFLPA'], urpRow('US-UFLPA', 21)] };
    const recovered = await publish({ stored: retained, history: latestHistory, clock: now + LONG_RETAIN_MS - 1, urpRecords });
    assert.deepEqual(normalize(recovered.data._changes.events.map(({ list, op }) => ({ list, op }))), [
      { list: 'US-UFLPA', op: 'added' },
    ]);
  });

  it('stores a deadline that the previous build accepts, so a rollback keeps the saved lists', async () => {
    const io = { ingestUsRestrictedEntries: async () => ({ lists: {}, error: 'HTTP 404' }) };
    const fresh = await publish();
    const stored = await save(fresh);
    const down = await publish({ stored, clock: now + 6 * 3600000, io });
    for (const saved of [stored, await save(down)]) {
      const snapshots = JSON.parse(gunzipSync(Buffer.from(saved.data, 'base64')).toString('utf8'));
      for (const source of URP_SOURCES) {
        // The build before the 30-day limit rejects any US deadline it did not write.
        assert.equal(snapshots[source].retainedUntil, now + RETAIN_MS, source);
        assert.equal(snapshots[source].records.length, 20);
      }
      const later = await publish({ stored: saved, clock: now + LONG_RETAIN_MS - 1, io });
      for (const source of URP_SOURCES) assert.equal(later.data._sourceHealth[source].retainedUntil, now + LONG_RETAIN_MS, source);
    }
  });

  it('passes the date the UFLPA rows were last known current to later runs, through a failed one', async () => {
    const asOf = now - 3 * 86400000;
    const held = [];
    const ingest = error => async ({ heldUflpa }) => {
      held.push(heldUflpa?.asOf);
      return { lists: Object.fromEntries(URP_SOURCES.map(source => [source, { records: error ? [] : urpLists[source],
        publishedAt: error ? 0 : now - 86400000, error, ...(source === 'US-UFLPA' && !error && { asOf }) }])), error: null };
    };
    const first = await publish({ io: { ingestUsRestrictedEntries: ingest(null) } });
    const failed = await publish({ stored: await save(first), clock: now + 6 * 3600000, io: { ingestUsRestrictedEntries: ingest('HTTP 403') } });
    await publish({ stored: await save(failed), clock: now + 12 * 3600000, io: { ingestUsRestrictedEntries: ingest(null) } });
    assert.deepEqual(held, [undefined, asOf, asOf]);
  });

  it('logs a new listing with its Federal Register citation after a baseline run', async () => {
    const first = await publish();
    assert.ok(first.data._changes.gaps.filter(g => URP_SOURCES.includes(g.list)).every(g => g.reason === 'baseline-unavailable'));
    const added = { ...urpLists, 'US-UFLPA': [...urpLists['US-UFLPA'], urpRow('US-UFLPA', 21)] };
    const next = await publish({ stored: await save(first), history: normalize(first.data._changes),
      clock: now + 6 * 3600000, urpRecords: added });
    assert.equal(next.data._changes.events.length, 1);
    const [event] = next.data._changes.events;
    assert.equal(event.op, 'added');
    assert.equal(event.list, 'US-UFLPA');
    assert.equal(event.notice, 'FR Doc 2026-11571');
    assert.match(event.url, /^https:\/\/www\.federalregister\.gov\//);
  });

  it('runs the download alongside SEMA with a deadline that leaves the CSL its budget', async () => {
    let seen;
    const { options } = await publish({ io: { ingestUsRestrictedEntries: async args => { seen = args; return { lists: {}, error: 'URP_FETCH_DEADLINE' }; } } });
    assert.equal(seen.deadlineAt, now + options.fetchPhaseTimeoutMs - 30_000 - CSL_TIMEOUT_MS);
  });
});

// A source miss the seeder serves last-good rows through is held for one run;
// a second consecutive miss, or a miss with nothing retained, still alarms.
describe('sanctions health across retained source misses', () => {
  const HOUR = 3600000;
  const ALL = ['SDN', 'CONSOLIDATED', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE, 'CSL', 'URP'];
  const NAMES = ['sanctionsPressure', 'sanctionsEntities', 'sanctionsChanges'];
  const KEYS = {
    sanctionsPressure: health.BOOTSTRAP_KEYS.sanctionsPressure,
    sanctionsEntities: health.BOOTSTRAP_KEYS.sanctionsEntities ?? health.STANDALONE_KEYS.sanctionsEntities,
    sanctionsChanges: health.STANDALONE_KEYS.sanctionsChanges,
  };
  const without = source => ALL.filter(candidate => candidate !== source);

  // One seeder run through both publication hooks, as runSeed calls them.
  async function cycle({ successes = ALL, clock, previous = null, ofacCountryCodes } = {}) {
    const run = await publish({ successes, clock, ofacCountryCodes, stored: previous?.stored ?? null,
      history: previous?.history ?? null, previousMeta: previous?.meta.sanctionsEntities ?? null });
    await run.options.beforePublish(run.data, {});
    const { freshnessMetaPatch } = await run.options.afterPublish(run.data, {});
    const written = key => run.writes.find(([name]) => name === key);
    // runSeed stamps seed-meta after the canonical write, so fetchedAt trails the run.
    const stamp = (recordCount, extra) => normalize({ fetchedAt: clock + 5_000, recordCount, ...extra });
    const changes = written('sanctions:changes:v1');
    const entities = written('sanctions:entities:v1');
    return {
      stored: written('sanctions:source-snapshots:v1')[1],
      history: changes[1],
      meta: {
        sanctionsPressure: stamp(run.data.totalCount, freshnessMetaPatch),
        sanctionsEntities: stamp(entities[3], entities[7]),
        sanctionsChanges: stamp(changes[3], changes[7]),
      },
    };
  }

  function verdict(name, meta, at) {
    const key = KEYS[name];
    const entry = health.classifyKey(name, key, { allowOnDemand: false }, {
      now: at, containmentEvidenceByName: new Map(), keyStrens: new Map([[key, 1024]]), keyErrors: new Map(),
      keyMetaValues: new Map([[health.SEED_META[name].key, JSON.stringify(meta)]]), keyMetaErrors: new Map(),
    });
    return { entry, bucket: health.healthStatusBucket(entry, at) };
  }

  const buckets = (run, names, at) => Object.fromEntries(names.map(name => [name, verdict(name, run.meta[name], at).bucket]));
  const every = (names, bucket) => Object.fromEntries(names.map(name => [name, bucket]));
  // The `source:status` keys the health sweep would open Sentry incidents for.
  const incidents = (run, names, at) => health.collectFailureLogProblems(
    Object.fromEntries(names.map(name => [name, verdict(name, run.meta[name], at).entry])), at).sigKeys;

  for (const [label, failing, names] of [
    ['OFAC SDN', 'SDN', NAMES],
    ['SEMA', SEMA_SOURCE, NAMES],
    ['CSL', 'CSL', ['sanctionsEntities', 'sanctionsChanges']],
    ['US restricted-party', 'URP', ['sanctionsEntities', 'sanctionsChanges']],
  ]) {
    it(`holds one retained ${label} miss and warns on the second consecutive miss`, async () => {
      const good = await cycle({ clock: now });
      const first = await cycle({ successes: without(failing), clock: now + 6 * HOUR, previous: good });
      for (const name of names) {
        assert.equal(first.meta[name].sourceState, 'degraded', name);
        assert.ok(first.meta[name].failedSources.length > 0, name);
        assert.equal(first.meta[name].lastSourceAttemptAt, now + 6 * HOUR, name);
        for (const source of first.meta[name].failedSources) {
          const state = first.meta[name].sourceHealth[source];
          assert.equal(state.consecutiveFailures, 1, `${name} ${source}`);
          assert.equal(state.firstFailureAt, now + 6 * HOUR, `${name} ${source}`);
          assert.equal(state.lastSuccessAt, now, `${name} ${source}`);
          assert.ok(state.retainedUntil > now + 6 * HOUR, `${name} ${source}`);
        }
      }
      assert.deepEqual(buckets(first, names, now + 6 * HOUR + 60_000), every(names, 'ok'), 'one retained miss does not alarm');
      assert.deepEqual(incidents(first, names, now + 6 * HOUR + 60_000), [], 'one retained miss opens no incident');

      const second = await cycle({ successes: without(failing), clock: now + 12 * HOUR, previous: first });
      for (const name of names) {
        for (const source of second.meta[name].failedSources) {
          assert.equal(second.meta[name].sourceHealth[source].consecutiveFailures, 2, `${name} ${source}`);
          assert.equal(second.meta[name].sourceHealth[source].firstFailureAt, now + 6 * HOUR, `${name} ${source}`);
        }
        const { entry } = verdict(name, second.meta[name], now + 12 * HOUR + 60_000);
        assert.equal(entry.status, 'SEED_ERROR', name);
        assert.equal(entry.consecutiveSourceFailures, 2, name);
      }
      assert.deepEqual(buckets(second, names, now + 12 * HOUR + 60_000), every(names, 'warn'), 'a second consecutive miss alarms');
      assert.deepEqual(incidents(second, names, now + 12 * HOUR + 60_000), names.map(name => `${name}:SEED_ERROR`).sort());

      const recovered = await cycle({ clock: now + 18 * HOUR, previous: second });
      for (const name of names) assert.equal(recovered.meta[name].sourceState, 'ok', name);
      const again = await cycle({ successes: without(failing), clock: now + 24 * HOUR, previous: recovered });
      for (const name of names) {
        for (const source of again.meta[name].failedSources) {
          assert.equal(again.meta[name].sourceHealth[source].consecutiveFailures, 1, `a recovery restarts the ${name} count`);
        }
      }
      assert.deepEqual(buckets(again, names, now + 24 * HOUR + 60_000), every(names, 'ok'));
    });
  }

  it('warns when a held miss outlasts the next scheduled run', async () => {
    const good = await cycle({ clock: now });
    const first = await cycle({ successes: without('SDN'), clock: now + 6 * HOUR, previous: good });
    for (const name of ['sanctionsPressure', 'sanctionsEntities']) {
      assert.equal(verdict(name, first.meta[name], now + 13 * HOUR + 60_000).bucket, 'warn', name);
    }
  });

  it('reports a failed source with nothing retained as an error on the first miss', async () => {
    const run = await cycle({ successes: without('SDN'), clock: now });
    for (const name of NAMES) {
      assert.equal(run.meta[name].sourceState, 'error', name);
      const { entry, bucket } = verdict(name, run.meta[name], now + 60_000);
      assert.equal(entry.status, 'SEED_ERROR', name);
      assert.equal(bucket, 'warn', name);
    }
  });

  it('reports a miss after its retention window ends as an error', async () => {
    const good = await cycle({ clock: now });
    const expired = await cycle({ successes: without('SDN'), clock: now + RETAIN_MS, previous: good });
    for (const name of NAMES) {
      assert.equal(expired.meta[name].sourceState, 'error', name);
      assert.equal(verdict(name, expired.meta[name], now + RETAIN_MS + 60_000).bucket, 'warn', name);
    }
  });

  it('ends a held miss when the retained source data expires', async () => {
    const good = await cycle({ clock: now });
    const first = await cycle({ successes: without('SDN'), clock: now + RETAIN_MS - HOUR, previous: good });
    for (const name of NAMES) {
      assert.equal(verdict(name, first.meta[name], now + RETAIN_MS - HOUR + 60_000).bucket, 'ok', `${name} is held while retained`);
      assert.equal(verdict(name, first.meta[name], now + RETAIN_MS + 60_000).bucket, 'warn', `${name} after retention`);
    }
  });

  it('does not hold a retained miss that coincides with degraded country attribution', async () => {
    const good = await cycle({ clock: now, ofacCountryCodes: [] });
    const first = await cycle({ successes: without('SDN'), clock: now + 6 * HOUR, previous: good, ofacCountryCodes: [] });
    assert.equal(first.meta.sanctionsPressure.sourceState, 'error');
    assert.equal(verdict('sanctionsPressure', first.meta.sanctionsPressure, now + 6 * HOUR + 60_000).bucket, 'warn');
  });

  it('does not hold a retained miss of every source at once', async () => {
    const good = await cycle({ clock: now });
    const outage = await cycle({ successes: [], clock: now + 6 * HOUR, previous: good });
    for (const name of NAMES) {
      assert.equal(outage.meta[name].sourceState, 'degraded', name);
      assert.equal(verdict(name, outage.meta[name], now + 6 * HOUR + 60_000).bucket, 'warn', name);
    }
  });

  it('lists the same sources in each health policy as the seeder publishes', () => {
    const pressure = ['SDN', 'CONSOLIDATED', EU_SOURCE, UK_SOURCE, UN_SOURCE, SEMA_SOURCE];
    assert.deepEqual(health.SEED_META.sanctionsPressure.sourceFailure.sources, pressure);
    for (const name of ['sanctionsEntities', 'sanctionsChanges']) {
      assert.deepEqual(health.SEED_META[name].sourceFailure.sources, [...pressure, ...CSL_SOURCES, ...URP_SOURCES], name);
    }
  });
});
