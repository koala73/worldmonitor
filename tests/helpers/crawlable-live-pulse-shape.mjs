import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveLatestResilienceSnapshotPath } from '../../scripts/build-crawlable-corpus.mjs';
import { OPTIONAL_PULSE_READINGS } from '../../scripts/rehearse-crawlable-pulse-refresh.mjs';
import { validate as validateJsonSchema } from './json-schema-mini.mjs';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

export const LIVE_PULSE_SECTIONS = ['countries', 'chokepoints', 'crises', 'signalConvergence'];

// Top-level keys the freeze writes only when it has something to put in them:
// pizzaIndex needs a current or carried reading (#10925). Either snapshot may
// lack one, so the fixture cannot track the rolling capture's choice (#11151);
// whichever side carries one must carry it well-formed.
// The list lives with the rehearsal, which flips each key, so a key made
// optional here is rehearsed in both states.
export const OPTIONAL_LIVE_PULSE_KEYS = new Set(Object.keys(OPTIONAL_PULSE_READINGS));

function collectJsonShape(value, path, shapes) {
  if (value === null) {
    shapes.add(`${path}:null`);
    return;
  }
  if (Array.isArray(value)) {
    shapes.add(`${path}:array`);
    for (const item of value) collectJsonShape(item, `${path}[]`, shapes);
    return;
  }
  if (typeof value === 'object') {
    shapes.add(`${path}:object`);
    for (const [key, child] of Object.entries(value)) {
      collectJsonShape(child, `${path}.${key}`, shapes);
    }
    return;
  }
  shapes.add(`${path}:${typeof value}`);
}

function pulseSectionShape(value) {
  const shapes = new Set();
  collectJsonShape(value, '$', shapes);
  return [...shapes].sort();
}

export function assertPulseRecordFields(record, fields, path, optionalFields = {}) {
  const schema = {
    type: 'object',
    required: Object.keys(fields),
    additionalProperties: false,
    properties: Object.fromEntries(Object.entries({ ...fields, ...optionalFields })
      .map(([key, types]) => [key, { type: types.split('|') }])),
  };
  assert.deepEqual(validateJsonSchema(schema, record, path), [], `fixture nested shape at ${path}`);
}

export function assertPulseChokepointRecord(record, id) {
  assertPulseRecordFields(record, {
    disruptionScore: 'string', status: 'string', congestion: 'string|null',
    navigationalWarnings: 'string|null', navigationalWarningsAvailable: 'boolean',
    aisDisruptions: 'string|null', aisSnapshotAvailable: 'boolean', description: 'string|null',
    weekMovement: 'string|null',
    partial: 'boolean', asOf: 'string',
  }, `chokepoints.${id}`, {
    // IMF PortWatch official figures; null is withheld. Optional only
    // because freezes before they existed carry the legacy relay AIS
    // count instead, which the page never renders. The freeze suite
    // pins that a new capture carries the official fields.
    officialLatestDate: 'string|null', officialLatestTotal: 'number|null', officialAvg7d: 'number|null',
    baselineAvgDaily: 'number|null', baselineFrom: 'string|null', baselineTo: 'string|null',
    todayTransits: 'string|null', todayCountsAvailable: 'boolean',
    // 30-minute live AIS monitor (hormuz.data-tracking.net), emitted on
    // chokepoints with a fresh live monitor reading (Hormuz, Bab el-Mandeb).
    liveMonitor: 'object',
  });
  assert.ok(
    'officialLatestTotal' in record || 'todayTransits' in record,
    `chokepoints.${id} must carry either the PortWatch figures or the legacy relay count`,
  );
  if (Object.hasOwn(record, 'liveMonitor')) {
    assertPulseRecordFields(record.liveMonitor, {
      in24h: 'integer',
      out24h: 'integer',
      oil7d: 'number',
      bypass7d: 'number',
      darkOut: 'integer',
    }, `chokepoints.${id}.liveMonitor`);
  }
}

export function assertPulseCountryRecords(countries, repoRoot = DEFAULT_REPO_ROOT) {
  assert.ok(countries && typeof countries === 'object' && !Array.isArray(countries));
  assert.ok(Object.keys(countries).length > 0, 'country section must not be empty');
  const resilience = JSON.parse(readFileSync(join(repoRoot, resolveLatestResilienceSnapshotPath(repoRoot)), 'utf8'));
  const supportedCodes = new Set([...resilience.items, ...resilience.greyedOut]
    .map((country) => String(country.countryCode || '').toUpperCase()));
  // Membership, nullable observations, and array lengths vary between freezes.
  // Check every record so a valid sibling cannot hide a missing nested field.
  const articleFields = { title: 'string', source: 'string', url: 'string', publishedAt: 'string' };
  for (const [code, country] of Object.entries(countries)) {
    assert.ok(/^[A-Z]{2}$/.test(code) && supportedCodes.has(code), `unsupported country key: ${code}`);
    const path = `countries.${code}`;
    assertPulseRecordFields(country, {
      partial: 'boolean', score: 'string|null', band: 'string|null', trend: 'string|null',
      advisory: 'string', sanctions: 'string', asOf: 'string|null', retrievedAt: 'string',
      methodologyVersion: 'string', geoConvergence: 'number|null', developments: 'object',
    }, path);
    const developments = country.developments;
    assertPulseRecordFields(developments, {
      headlines: 'array', brief: 'object|null', timeline: 'array|null',
      timelineStatus: 'string', briefSkipped: 'string|null', capturedAt: 'string',
    }, `${path}.developments`);
    for (const [index, headline] of developments.headlines.entries()) {
      assertPulseRecordFields(headline, articleFields, `${path}.developments.headlines[${index}]`, { origin: 'string' });
    }
    if (developments.brief !== null) {
      // Pre-migration briefs carry `model`; evidence-grounded freezes omit it
      // and publish an `evidence` array instead (freeze-crawlable-live-pulse).
      assertPulseRecordFields(developments.brief, {
        text: 'string', generatedAt: 'string', sources: 'array',
      }, `${path}.developments.brief`, { model: 'string', evidence: 'array' });
      for (const [index, source] of developments.brief.sources.entries()) {
        assertPulseRecordFields(source, articleFields, `${path}.developments.brief.sources[${index}]`, { origin: 'string' });
      }
      for (const [index, item] of (developments.brief.evidence ?? []).entries()) {
        assertPulseRecordFields(item, {
          id: 'string', kind: 'string', label: 'string', value: 'string',
          factText: 'string', asOf: 'string',
        }, `${path}.developments.brief.evidence[${index}]`, { url: 'string' });
      }
    }
    for (const [index, event] of (developments.timeline ?? []).entries()) {
      assertPulseRecordFields(event, {
        title: 'string', summary: 'string', sourceUrl: 'string', occurredAt: 'string', domain: 'string',
      }, `${path}.developments.timeline[${index}]`);
    }
  }
}

export function assertPulseFixtureShape(fixture, live, { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const requiredKeys = (snapshot) => Object.keys(snapshot).filter((key) => !OPTIONAL_LIVE_PULSE_KEYS.has(key)).sort();
  assert.deepEqual(requiredKeys(fixture), requiredKeys(live));
  for (const snapshot of [fixture, live]) {
    if (!Object.hasOwn(snapshot, 'pizzaIndex')) continue;
    assertPulseRecordFields(snapshot.pizzaIndex, {
      updatedAt: 'string', level: 'string', label: 'string', venues: 'array', retained: 'boolean',
    }, 'pizzaIndex');
    for (const [index, venue] of snapshot.pizzaIndex.venues.entries()) {
      assertPulseRecordFields(venue, { name: 'string', status: 'string' }, `pizzaIndex.venues[${index}]`);
    }
  }
  for (const snapshot of [fixture, live]) {
    if (!Object.hasOwn(snapshot, 'militaryAir')) continue;
    assertPulseRecordFields(snapshot.militaryAir, {
      attemptedAt: 'string', capturedAt: 'string|null', coverage: 'string|null', total: 'integer|null',
      byType: 'object|null', theaters: 'array|null', failureCode: 'string', retained: 'boolean',
    }, 'militaryAir');
    for (const [index, theater] of (snapshot.militaryAir.theaters ?? []).entries()) {
      assertPulseRecordFields(theater, { id: 'string', name: 'string', total: 'integer' }, `militaryAir.theaters[${index}]`);
    }
  }
  assert.equal(fixture.schemaVersion, live.schemaVersion);
  for (const section of LIVE_PULSE_SECTIONS) {
    if (section === 'countries') {
      assertPulseCountryRecords(fixture.countries, repoRoot);
      assertPulseCountryRecords(live.countries, repoRoot);
      continue;
    }
    assert.deepEqual(
      Object.keys(fixture[section] ?? {}).sort(),
      Object.keys(live[section] ?? {}).sort(),
      `fixture section ${section} must carry the same keys as the committed snapshot`,
    );
    if (section === 'chokepoints') {
      for (const snapshot of [fixture, live]) {
        for (const [id, record] of Object.entries(snapshot.chokepoints)) {
          assertPulseChokepointRecord(record, id);
        }
      }
      continue;
    }
    if (section === 'signalConvergence') {
      for (const snapshot of [fixture, live]) {
        assert.ok(Array.isArray(snapshot.signalConvergence.ciiGeoConvergenceLeaders));
        for (const leader of snapshot.signalConvergence.ciiGeoConvergenceLeaders) {
          assertPulseRecordFields(leader, {
            code: 'string', geoConvergence: 'number', instabilityScore: 'string', asOf: 'string',
          }, 'signalConvergence.ciiGeoConvergenceLeaders[]');
        }
      }
      assert.deepEqual(
        pulseSectionShape({ ...fixture[section], ciiGeoConvergenceLeaders: [] }),
        pulseSectionShape({ ...live[section], ciiGeoConvergenceLeaders: [] }),
        `fixture section ${section} nested shape must match the committed snapshot`,
      );
      continue;
    }
    assert.deepEqual(
      pulseSectionShape(fixture[section]),
      pulseSectionShape(live[section]),
      `fixture section ${section} nested shape must match the committed snapshot`,
    );
  }
}
