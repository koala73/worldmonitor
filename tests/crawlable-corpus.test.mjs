import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';

import { Window } from 'happy-dom';
import ts from 'typescript';

import {
  aisComponent,
  THREAT_LEVEL,
  warningComponent,
} from '../server/worldmonitor/supply-chain/v1/_scoring.mjs';

import {
  DATASET_ID as OPEN_DATA_DATASET_ID,
  DEFAULT_OUT_DIR as OPEN_DATA_OUT_DIR,
  LICENSE as OPEN_DATA_LICENSE,
} from '../scripts/build-open-data-chokepoints.mjs';

import {
  CHOKEPOINT_OPEN_DATA,
  buildCiiRankingEntries,
  buildChokepointHubRows,
  normalizeActiveWars,
  buildCorpus,
  buildMicrostateCoverageStory,
  assertCountryBriefPresentation,
  assertCountryDevelopmentsRendered,
  assertDevelopmentsCoverage,
  DEVELOPMENTS_COVERAGE_RATIO_ENV,
  MIN_DEVELOPMENTS_COVERAGE_RATIO_WITH_COUNTRY_INDEX,
  resolveDevelopmentsCoverageRatioOverride,
  snapshotAttemptedCountryIndex,
  CHOKEPOINT_PAGE_CONTENT_VERSION,
  ANSWER_PAGE_CONTENT_VERSION,
  ANSWER_PAGE_LASTMOD_PATHS,
  CHOKEPOINT_PAGE_LASTMOD_PATHS,
  COMPARISON_PAGE_LASTMOD_PATHS,
  comparisonPageLastmod,
  CII_COUNTRY_PAGE_CONTENT_VERSION,
  CII_RANKING_PAGE_CONTENT_VERSION,
  COUNTRIES_INDEX_CONTENT_VERSION,
  chokepointMetaDescription,
  countryDatasetDownload,
  countryMetaDescription,
  COUNTRY_PAGE_CONTENT_VERSION,
  CRISIS_PAGE_CONTENT_VERSION,
  CRISIS_TRACKED_BY,
  DATASET_SCHEMA_CONTENT_VERSION,
  datasetObservationCoverage,
  datasetTemporalCoverage,
  describeAvailableEvidence,
  describeHeadlineIneligibilityReason,
  describeInventoryScope,
  developmentsHasDatedItem,
  latestDatedChangelogRelease,
  RESEARCH_PAGE_CONTENT_VERSION,
  SUPPORTED_READING_MIN_COVERAGE,
  GENERATED_DIRS,
  gitFileLastmod,
  hasObservedValue,
  laterDate,
  loadCorpusData,
  normalizeCrisisEditorial,
  crisisPageTitle,
  crisisFaqs,
  renderCrisisCountryReadings,
  MAX_LIVE_PULSE_SNAPSHOT_AGE_DAYS,
  MAX_TWENTY_FOUR_HOUR_MOVEMENT_CLAIM_AGE_DAYS,
  assertLivePulseMovementClaim,
  livePulseMovementClaim,
  livePulseMovementClaimLastmod,
  livePulseSnapshotAgeDays,
  newestDevelopmentsInstant,
  renderCountryAnalysis,
  renderCountryDevelopments,
  renderCountryPage,
  resolveChokepointObservation,
  resolveLatestLivePulseSnapshotPath,
  resolveLatestResilienceSnapshotPath,
  SOURCE_CATALOG_LASTMOD_PATHS,
  sourcePageLastmod,
  TOOLS_PAGE_CONTENT_VERSION,
  withSchemaContext,
} from '../scripts/build-crawlable-corpus.mjs';
import {
  chokepointCoverageMetrics,
  chokepointEvidenceNarrative,
  MAX_FUTURE_SKEW_MS,
  MAX_LIVE_SNAPSHOT_AGE_MS,
  chokepointOfficialMetrics,
  loadCountryRisk,
} from '../scripts/crawlable-live-tools.mjs';
import {
  CHOKEPOINT_CONTENT,
  CHOKEPOINT_SCORE_CONTEXT_ONLY,
  CHOKEPOINT_SCORE_INPUTS,
} from '../scripts/chokepoint-page-content.mjs';
import {
  COMPARISON_HUB_MATRIX_ROWS,
  COMPARISON_MATRIX_COLUMNS,
  COMPARISON_PAGES,
} from '../scripts/build-comparison-pages.mjs';
import { buildSitemapEntries } from '../scripts/build-sitemap.mjs';
import { OPTIONAL_PULSE_READINGS } from '../scripts/rehearse-crawlable-pulse-refresh.mjs';
import { MAX_REFERENCE_MONTH_AGE_DAYS } from '../scripts/active-wars.mjs';
import { answerFact } from '../scripts/answer-facts.mjs';
import { FREE_ACCOUNT_CALLS_PER_DAY } from '../api/mcp/upgrade-constants.ts';
import { buildLlmsFullText } from '../scripts/build-llms-full.mjs';
import { CHOKEPOINT_ANSWER_HEAD_ATTRIBUTE, chokepointAnswerHead, replaceChokepointAnswerHead } from '../scripts/crawlable-chokepoint-live.mjs';
import { formatPortwatchDay } from '../scripts/crawlable-live-tools.mjs';
import { htmlToMarkdown } from '../api/_md-url-twin.ts';
import {
  auditCorpusFamily,
  auditMicrostateCorpusSimilarity,
  CORPUS_FAMILY_LIMITS,
  corpusFamilyViolations,
  maskedSentences,
  wordShingles,
} from '../scripts/audit-microstate-corpus-similarity.mjs';
import { buildMicrostateCoverageStoryContent } from '../scripts/microstate-coverage-stories.mjs';
import { buildSourceCatalog, sourceProviderDisplayName } from '../scripts/crawlable-sources-page.mjs';
import { resolveSourceOrigin, sourceOriginLabel } from '../scripts/source-origin.mjs';
import { USE_CASES_CONTENT_VERSION } from '../scripts/build-use-cases.mjs';
import { COVERAGE_CONTENT_VERSION, COVERAGE_PAGE_PATH, TOOL_ACCESS_LABEL } from '../scripts/build-coverage-catalog.mjs';
import { TOOL_REGISTRY, toolAccess } from '../api/mcp/registry/index.ts';
import { LIVE_TOPIC_PAGES_CONTENT_VERSION } from '../scripts/build-live-topic-pages.mjs';
import { LIVE_TOPIC_PAGES } from '../scripts/live-pages/index.mjs';
import { LIVE_PAGE_LINKS_PATH } from '../scripts/live-pages/related-links.mjs';
import { RELATED_READING_PATH } from '../scripts/related-reading.mjs';
import { SEARCH_LINK_FAMILIES } from '../scripts/lib/search-links.mjs';
import { searchLinksPath } from '../scripts/search-links.mjs';
import { MAX_RELATED_COUNTRIES } from '../scripts/country-related-links.mjs';
import { ACCURACY_CONTENT_VERSION } from '../scripts/build-accuracy-page.mjs';
import { SITUATION_CONTENT_VERSION, SITUATION_PAGE_INPUT_PATHS } from '../scripts/build-situation-page.mjs';
import { COMPARISONS_CONTENT_VERSION, WORLD_MONITOR_PRICE_CELL } from '../scripts/build-comparison-pages.mjs';
import { shiftLivePulseDates } from './helpers/shift-live-pulse-dates.mjs';
import { rawCatalogProviderNames, rawManifestActiveEntries } from './helpers/raw-catalog-providers.mjs';
import { validate as validateJsonSchema } from './helpers/json-schema-mini.mjs';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

// Rendering tests need independent mutable data, but not repeated Git and source scans.
// Loader, clock, snapshot-injection and build tests below still load fresh data.
let renderingFixture;
async function corpusDataForRendering() {
  renderingFixture ??= loadCorpusData({ rootDir: repoRoot });
  return structuredClone(await renderingFixture);
}

// The default production build, shared by the tests that only read its output.
// Tests that build a modified corpus or inject a snapshot still build their own.
let defaultCorpusOutDir;
let defaultCorpus;
function defaultCorpusBuild() {
  defaultCorpus ??= (async () => {
    defaultCorpusOutDir = mkdtempSync(join(tmpdir(), 'wm-crawlable-corpus-'));
    const manifest = await buildCorpus({
      rootDir: repoRoot,
      outDir: defaultCorpusOutDir,
      baseUrl: 'https://www.worldmonitor.app',
    });
    return { outDir: defaultCorpusOutDir, manifest };
  })();
  return defaultCorpus;
}
after(() => {
  if (defaultCorpusOutDir) rmSync(defaultCorpusOutDir, { recursive: true, force: true });
});

// data.sources keys whose files decide the related-country links on every
// country page (scripts/country-related-links.mjs), so they move its lastmod.
const COUNTRY_RELATED_LINK_SOURCES = ['crisisRegistry', 'tensionPairs', 'countryCentroids', 'countryBboxes'];

// Synthetic story clock for direct buildMicrostateCoverageStory /
// renderCountryAnalysis / countryDatasetDownload calls. The assertions on
// those outputs match structure, never this value, so any date works; naming
// it once keeps the file's remaining date literals self-explanatory.
const STORY_CAPTURED_AT = '2026-08-29';

function read(outDir, path) {
  return readFileSync(join(outDir, path), 'utf8');
}

const LIVE_PULSE_SECTIONS = ['countries', 'chokepoints', 'crises', 'signalConvergence'];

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

function assertPulseRecordFields(record, fields, path, optionalFields = {}) {
  const schema = {
    type: 'object',
    required: Object.keys(fields),
    additionalProperties: false,
    properties: Object.fromEntries(Object.entries({ ...fields, ...optionalFields })
      .map(([key, types]) => [key, { type: types.split('|') }])),
  };
  assert.deepEqual(validateJsonSchema(schema, record, path), [], `fixture nested shape at ${path}`);
}

function assertPulseCountryRecords(countries) {
  assert.ok(countries && typeof countries === 'object' && !Array.isArray(countries));
  assert.ok(Object.keys(countries).length > 0, 'country section must not be empty');
  const resilience = JSON.parse(read(repoRoot, resolveLatestResilienceSnapshotPath(repoRoot)));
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

// Top-level keys the freeze writes only when it has something to put in them:
// pizzaIndex needs a current or carried reading (#10925). Either snapshot may
// lack one, so the fixture cannot track the rolling capture's choice (#11151);
// whichever side carries one must carry it well-formed.
// Optional because captures before them lack the key, and the freeze writes
// pizzaIndex only when it has a reading.
// The list lives with the rehearsal, which flips each key, so a key made
// optional here is rehearsed in both states.
const OPTIONAL_LIVE_PULSE_KEYS = new Set(Object.keys(OPTIONAL_PULSE_READINGS));

function assertPulseFixtureShape(fixture, live) {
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
      assertPulseCountryRecords(fixture.countries);
      assertPulseCountryRecords(live.countries);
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
          });
          assert.ok(
            'officialLatestTotal' in record || 'todayTransits' in record,
            `chokepoints.${id} must carry either the PortWatch figures or the legacy relay count`,
          );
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

function calendarDateAllowances(source) {
  const allowances = new Map();
  for (const [, line] of source.matchAll(/^[^\S\r\n]*\/\/ #7533-allowlist: (.+)$/gm)) {
    for (const [, date, count] of line.matchAll(/(?<!\d)(20\d{2}-\d{2}-\d{2})\s+x([1-9]\d*)(?!\d)/g)) {
      allowances.set(date, (allowances.get(date) ?? 0) + Number(count));
    }
  }
  return allowances;
}

function calendarDateAllowanceViolations(source) {
  const code = source.replace(/^[^\S\r\n]*\/\/.*$/gm, ' ');
  const allowed = calendarDateAllowances(source);
  const actual = new Map();
  for (const [, date] of code.matchAll(/(?<!\d)(20\d{2}-\d{2}-\d{2})(?!\d)/g)) {
    actual.set(date, (actual.get(date) ?? 0) + 1);
  }
  return [...new Set([...allowed.keys(), ...actual.keys()])]
    .sort()
    .filter((date) => (allowed.get(date) ?? 0) !== (actual.get(date) ?? 0))
    .map((date) => `${date}: expected ${allowed.get(date) ?? 0}, found ${actual.get(date) ?? 0}`);
}

function writeRankedAuditSnapshot(corpusDir, {
  code,
  slug,
  rank = 1,
  overallScore = 70,
  headlineEligible = true,
}) {
  writeFileSync(
    join(corpusDir, `countries/${slug}/resilience.json`),
    JSON.stringify({ countryCode: code, rank, overallScore, headlineEligible }),
  );
}

function jsonLdObjects(html) {
  // Tolerate attributes on the open tag (`nonce`, `id`). The corpus emits none
  // today, but a bare-literal match would silently skip an attributed block
  // rather than fail -- and skipping blocks is the #7502 defect class.
  return [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)]
    .map(([, raw]) => JSON.parse(raw));
}

function proseWordCount(value) {
  return String(value || '').trim().split(/\s+/).filter(Boolean).length;
}

function assertDefaultSpeakable(node, label) {
  assert.deepEqual(
    node?.speakable,
    { '@type': 'SpeakableSpecification', cssSelector: ['h1', '.lede'] },
    `${label} must carry SpeakableSpecification`,
  );
}

function htmlDocument(html, url) {
  const window = new Window({ url });
  window.document.write(html);
  return window.document;
}

function words(value) {
  return String(value || '')
    .toLocaleLowerCase('en-US')
    .match(/[\p{L}\p{N}]+(?:[’'][\p{L}\p{N}]+)*/gu) || [];
}

function pairwiseUniqueShare(left, right) {
  const leftShingles = wordShingles(left);
  const rightShingles = wordShingles(right);
  const shared = [...leftShingles].filter((shingle) => rightShingles.has(shingle)).length;
  return 1 - (shared / Math.max(leftShingles.size, rightShingles.size));
}

function decodeBasicHtml(value) {
  return String(value || '')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function unpublishedHeadingParagraph(html, headingRe) {
  const match = html.match(new RegExp(`<h3>${headingRe}</h3>\\s*<p>([\\s\\S]*?)</p>`));
  return decodeBasicHtml(match?.[1] || '');
}

const DATASET_DESCRIPTION_MIN_LENGTH = 50;
const DATASET_DESCRIPTION_MAX_LENGTH = 5000;
const SOURCE_DOMAIN_IDS = new Set([
  'geopolitics',
  'military',
  'news',
  'finance',
  'energy',
  'infrastructure',
  'environment',
  'aviation',
  'china',
  'technology',
]);

describe('sources catalog domain assignment', () => {
  it('rejects an empty active-provider catalog', () => {
    assert.throws(() => buildSourceCatalog([]), /Source catalog cannot be empty/);
  });

  it('assigns mineral production hosts to energy instead of failing the corpus build', () => {
    const catalog = buildSourceCatalog([
      {
        provider: 'British Geological Survey World Mineral Statistics',
        host: 'ogcapi.bgs.ac.uk',
        kind: 'structured',
        references: [{ path: 'scripts/seed-mineral-production.mjs' }],
      },
      {
        provider: 'USGS ScienceBase (Mineral Commodity Summaries)',
        host: 'www.sciencebase.gov',
        kind: 'structured',
        references: [{ path: 'scripts/seed-mineral-production.mjs' }],
      },
    ]);
    assert.deepEqual(
      Object.fromEntries(catalog.map((row) => [row.provider, row.domainId])),
      {
        'British Geological Survey World Mineral Statistics': 'energy',
        'USGS ScienceBase (Mineral Commodity Summaries)': 'energy',
      },
    );
  });

  it('assigns VIA Rail Tracker (unofficial) to infrastructure instead of failing the corpus build', () => {
    const catalog = buildSourceCatalog([
      {
        provider: 'VIA Rail Tracker (unofficial)',
        host: 'tsimobile.viarail.ca',
        kind: 'structured',
        references: [{ path: 'scripts/viarail-live.mjs' }],
      },
    ]);
    assert.equal(catalog[0].domainId, 'infrastructure');
  });

  it('assigns the structured Sequoia provider to technology', () => {
    const catalog = buildSourceCatalog([
      {
        provider: 'www.sequoiacap.com',
        host: 'www.sequoiacap.com',
        kind: 'structured',
        references: [{ path: 'src/config/variants/tech.ts' }],
      },
    ]);
    assert.equal(catalog[0].domainId, 'technology');
  });

  it('assigns Toronto Transit Commission (TTC) GTFS-RT to infrastructure instead of failing the corpus build', () => {
    const catalog = buildSourceCatalog([
      {
        provider: 'Toronto Transit Commission (TTC) GTFS-RT',
        host: 'gtfsrt.ttc.ca',
        kind: 'structured',
        references: [{ path: 'scripts/seed-ttc-alerts.mjs' }],
      },
    ]);
    assert.equal(catalog[0].domainId, 'infrastructure');
  });

  it('assigns SaskAlert to environment instead of failing the corpus build', () => {
    const catalog = buildSourceCatalog([
      {
        provider: 'SaskAlert',
        host: 'emergencyalert.saskatchewan.ca',
        kind: 'structured',
        references: [{ path: 'scripts/lib/saskalert.mjs' }],
      },
    ]);
    assert.equal(catalog[0].domainId, 'environment');
  });

  it('keeps C4S CAD and TPS Open Data on distinct catalog domains', () => {
    const catalog = buildSourceCatalog([
      {
        provider: 'Toronto Police Service',
        host: 'services.arcgis.com',
        kind: 'structured',
        references: [{ path: 'scripts/lib/toronto-official-cad.mjs' }],
      },
      {
        provider: 'Toronto Police Service Open Data',
        host: 'data.tps.ca',
        kind: 'structured',
        references: [{ path: 'scripts/lib/tps-open-data.mjs' }],
      },
      {
        provider: 'Toronto Police Service Open Data',
        host: 'www.tps.ca',
        kind: 'structured',
        references: [{ path: 'scripts/lib/tps-open-data.mjs' }],
      },
    ]);
    assert.deepEqual(
      Object.fromEntries(catalog.map((row) => [row.provider, row.domainId])),
      {
        'Toronto Police Service': 'environment',
        'Toronto Police Service Open Data': 'geopolitics',
      },
    );
  });

  it('assigns Manitoba 511 to infrastructure instead of failing the corpus build', () => {
    const catalog = buildSourceCatalog([
      {
        provider: 'Manitoba 511',
        host: 'www.manitoba511.ca',
        kind: 'structured',
        references: [{ path: 'scripts/lib/provincial-511.mjs' }],
      },
    ]);
    assert.equal(catalog[0].domainId, 'infrastructure');
  });

  it('assigns the demographics providers to finance and economics', () => {
    const catalog = buildSourceCatalog([
      {
        provider: 'United Nations Population Division',
        host: 'population.un.org',
        kind: 'structured',
        references: [{ path: 'scripts/_demographics-capability-source.mjs' }],
      },
      {
        provider: 'ILOSTAT',
        host: 'sdmx.ilo.org',
        kind: 'structured',
        references: [{ path: 'scripts/_demographics-capability-source.mjs' }],
      },
    ]);

    assert.deepEqual(
      Object.fromEntries(catalog.map((row) => [row.provider, row.domainId])),
      {
        ILOSTAT: 'finance',
        'United Nations Population Division': 'finance',
      },
    );
  });

  it('still fails closed when a structured provider has no catalog domain', () => {
    assert.throws(
      () => buildSourceCatalog([{
        provider: 'Unclassified Structured Provider',
        host: 'example.invalid',
        kind: 'structured',
        references: [{ path: 'scripts/seed-example.mjs' }],
      }]),
      /Source provider needs a catalog domain: Unclassified Structured Provider/,
    );
  });
});

describe('sources catalog origin countries', () => {
  it('infers national ccTLDs and government suffixes', () => {
    assert.equal(resolveSourceOrigin({ provider: '24.hu', hosts: ['24.hu'] }), 'HU');
    assert.equal(resolveSourceOrigin({
      provider: 'Bank of Canada',
      hosts: ['www.bankofcanada.ca'],
    }), 'CA');
    assert.equal(resolveSourceOrigin({
      provider: 'U.S. Geological Survey (USGS)',
      hosts: ['earthquake.usgs.gov'],
    }), 'US');
  });

  it('uses publisher home country for generic-TLD outlets', () => {
    assert.equal(resolveSourceOrigin({
      provider: 'www.aljazeera.com',
      hosts: ['www.aljazeera.com'],
    }), 'QA');
    assert.equal(resolveSourceOrigin({
      provider: 'www.bbc.com',
      hosts: ['www.bbc.com'],
    }), 'GB');
    assert.equal(sourceOriginLabel('QA'), 'Qatar');
  });

  it('classifies every crisis-desk publisher added by #6813-#6830 and the Annahar follow-up', () => {
    const expectedOrigins = new Map([
      ['actuniger.com', 'NE'],
      ['airinfoagadez.com', 'NE'],
      ['annahar.com', 'LB'],
      ['amu.tv', 'AF'],
      ['ayibopost.com', 'HT'],
      ['dhakatribune.com', 'BD'],
      ['efectococuyo.com', 'VE'],
      ['english.enabbaladi.net', 'SY'],
      ['english.wafa.ps', 'PS'],
      ['havanatimes.org', 'CU'],
      ['lefaso.net', 'BF'],
      ['libyaherald.com', 'LY'],
      ['lorientlejour.com', 'LB'],
      ['madamasr.com', 'EG'],
      ['nation.africa', 'KE'],
      ['oko.press', 'PL'],
      ['pajhwok.com', 'AF'],
      ['sanaacenter.org', 'YE'],
      ['syriadirect.org', 'SY'],
      ['tchadinfos.com', 'TD'],
      ['thedailystar.net', 'BD'],
      ['theguardianpostcameroon.com', 'CM'],
      ['tvp.info', 'PL'],
      ['yemenonline.info', 'YE'],
      ['www.14ymedio.com', 'CU'],
      ['www.972mag.com', 'IL'],
      ['www.alwihdainfo.com', 'TD'],
      ['www.caracaschronicles.com', 'VE'],
      ['www.egyptindependent.com', 'EG'],
      ['www.haitilibre.com', 'HT'],
      ['www.naharnet.com', 'LB'],
      ['www.radiondekeluka.org', 'CF'],
      ['www.studiotamani.org', 'ML'],
    ]);

    for (const [host, country] of expectedOrigins) {
      assert.equal(
        resolveSourceOrigin({ provider: host, hosts: [host] }),
        country,
        `${host} must resolve to ${country}`,
      );
    }
  });

  it('marks international organizations as having no national origin', () => {
    assert.equal(resolveSourceOrigin({
      provider: 'International Monetary Fund (IMF)',
      hosts: ['api.imf.org'],
    }), null);
    assert.equal(sourceOriginLabel(null), 'International');
  });

  it('classifies GitHub-owned platform hosts as international', () => {
    for (const host of [
      'api.github.com',
      'blog.github.com',
      'raw.githubusercontent.com',
      'www.githubstatus.com',
    ]) {
      assert.equal(
        resolveSourceOrigin({ provider: host, hosts: [host] }),
        null,
        `${host} must use the catalog's global-platform classification`,
      );
    }
  });

  it('does not infer Serbia from the vanity domain lobste.rs', () => {
    assert.equal(resolveSourceOrigin({ provider: 'lobste.rs', hosts: ['lobste.rs'] }), 'US');
  });

  it('fails closed when one provider resolves to conflicting countries', () => {
    assert.throws(
      () => resolveSourceOrigin({
        provider: 'Conflicting Provider',
        hosts: ['24.hu', 'www.bbc.com'],
      }),
      /Source provider has conflicting origin countries: Conflicting Provider/,
    );
  });

  it('fails closed when a generic-TLD provider has no origin country', () => {
    assert.throws(
      () => buildSourceCatalog([{
        provider: 'Unknown Wire',
        host: 'unknown-wire.example',
        kind: 'structured',
        references: [{ path: 'scripts/seed-market.mjs' }],
      }]),
      /Source provider needs a catalog origin country: Unknown Wire/,
    );
  });
});

describe('sources catalog provider names', () => {
  it('uses public source names while retaining hostnames as separate metadata', () => {
    assert.equal(sourceProviderDisplayName('acleddata.com', ['acleddata.com']), 'ACLED');
    assert.equal(sourceProviderDisplayName('en.wikipedia.org', ['en.wikipedia.org']), 'Wikipedia');
    assert.equal(
      sourceProviderDisplayName('it.usembassy.gov', ['it.usembassy.gov']),
      'U.S. Embassy & Consulates in Italy',
    );
    assert.equal(sourceProviderDisplayName('airlinegeeks.com', ['airlinegeeks.com']), 'AirlineGeeks');
    assert.equal(sourceProviderDisplayName('feeds.arstechnica.com', ['feeds.arstechnica.com']), 'Ars Technica');
    assert.equal(sourceProviderDisplayName('api.gdeltproject.org', ['api.gdeltproject.org']), 'GDELT');
  });
});

const SOURCE_COUNTRY_FILTER_NOTE = (
  'This list shows monitored sources based in the selected country or region. Sources based elsewhere also cover it.'
);

describe('sources catalog country note layout', () => {
  it('does not cap the country filter note below the sentence length', () => {
    const src = readFileSync(join(repoRoot, 'scripts/crawlable-sources-page.mjs'), 'utf8');
    const rule = src.match(/\.catalog-country-note \{([^}]+)\}/)?.[1];
    assert.ok(rule, 'sources page must style the country coverage note');
    const maxWidth = rule.match(/max-width:\s*([^;]+)/)?.[1]?.trim();
    if (!maxWidth) return;
    const chMatch = maxWidth.match(/^(\d+(?:\.\d+)?)ch$/);
    assert.ok(
      chMatch && Number(chMatch[1]) >= SOURCE_COUNTRY_FILTER_NOTE.length,
      `country note max-width ${maxWidth} wraps a ${SOURCE_COUNTRY_FILTER_NOTE.length}-character sentence on a full-width catalog; omit max-width or size it to the sentence`,
    );
  });
});

function isJsonLdType(value, expectedType) {
  const type = value?.['@type'];
  return type === expectedType || (Array.isArray(type) && type.includes(expectedType));
}

function collectDatasets(value, datasets = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectDatasets(item, datasets);
    return datasets;
  }
  if (!value || typeof value !== 'object') return datasets;

  if (isJsonLdType(value, 'Dataset')) datasets.push(value);
  for (const child of Object.values(value)) collectDatasets(child, datasets);
  return datasets;
}

function isAbsoluteHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

// The daily chokepoint archive is the one Dataset whose downloads this build
// does not write: vercel.json rewrites them to api/open-data-chokepoints.js.
// The rewrite alone is not proof, since it also matches names the handler
// answers with 404. The exemption covers only the three undated files, which
// tests/open-data-chokepoints-archive.test.mjs drives through the real handler.
const SERVED_OPEN_DATA_FILES = new Set(['index.json', 'latest.json', 'latest.csv']);

function isServedOpenDataDownload(pathname) {
  if (!pathname.startsWith(CHOKEPOINT_OPEN_DATA.basePath)) return false;
  const config = JSON.parse(readFileSync(join(repoRoot, 'vercel.json'), 'utf8'));
  const rewrite = config.rewrites.find((entry) => entry.destination.startsWith('/api/open-data-chokepoints?'));
  assert.ok(rewrite, 'vercel.json must rewrite the chokepoint open dataset to its handler');
  const [prefix, pattern] = rewrite.source.split(':file');
  assert.equal(prefix, CHOKEPOINT_OPEN_DATA.basePath, 'the open dataset rewrite must cover the advertised base path');
  const file = pathname.slice(prefix.length);
  return SERVED_OPEN_DATA_FILES.has(file) && new RegExp(`^${pattern}$`).test(file);
}

describe('open dataset download exemption', () => {
  it('covers only files the handler serves without a date lookup', () => {
    for (const file of SERVED_OPEN_DATA_FILES) {
      assert.equal(isServedOpenDataDownload(`/data/v1/chokepoints/${file}`), true, file);
    }
    const datedFile = `${new Date().toISOString().slice(0, 10)}.json`;
    for (const file of ['missing.json', datedFile, 'latest.xml', 'README.md']) {
      assert.equal(isServedOpenDataDownload(`/data/v1/chokepoints/${file}`), false, file);
    }
    assert.equal(isServedOpenDataDownload('/chokepoints/status.json'), false);
  });
});

function assertDatasetDownloadsAreGenerated(html, outDir, route, baseUrl = 'https://www.worldmonitor.app') {
  const datasets = jsonLdObjects(html).flatMap((entry) => collectDatasets(entry));
  const downloads = datasets.flatMap((dataset) => {
    const distributions = Array.isArray(dataset.distribution)
      ? dataset.distribution
      : dataset.distribution == null
        ? []
        : [dataset.distribution];
    return distributions.filter((item) => isJsonLdType(item, 'DataDownload'));
  });
  if (datasets.length === 0) return;
  assert.ok(downloads.length > 0, `${route} Dataset must expose at least one DataDownload`);
  const origin = new URL(baseUrl).origin;
  for (const item of downloads) {
    assert.notEqual(
      item.encodingFormat,
      'text/html',
      `${route} Dataset download must be machine-readable, not self-referential HTML`,
    );
    assert.ok(isAbsoluteHttpUrl(item.contentUrl), `${route} DataDownload contentUrl must be absolute`);
    const url = new URL(item.contentUrl);
    assert.equal(url.origin, origin, `${route} DataDownload must stay on ${origin}`);
    assert.doesNotMatch(
      url.pathname,
      /^\/api\//,
      `${route} DataDownload must not point at an authenticated API route: ${item.contentUrl}`,
    );
    if (isServedOpenDataDownload(url.pathname)) continue;
    const relativePath = url.pathname.replace(/^\/+/, '');
    assert.ok(
      existsSync(join(outDir, relativePath)),
      `${route} DataDownload ${item.contentUrl} must map to generated file ${relativePath}`,
    );
    if (item.encodingFormat === 'application/json') {
      assert.doesNotThrow(
        () => JSON.parse(read(outDir, relativePath)),
        `${route} JSON DataDownload ${item.contentUrl} must contain valid JSON`,
      );
    }
  }
}

function assertDatasetGoogleProperties(html, route, { requireDataset = false, requireCatalogLinkage = false } = {}) {
  const datasets = jsonLdObjects(html).flatMap((entry) => collectDatasets(entry));
  if (requireDataset) {
    assert.ok(datasets.length > 0, `${route} must contain a Dataset JSON-LD object`);
  }

  for (const [index, dataset] of datasets.entries()) {
    assert.ok(
      Array.isArray(dataset.keywords)
        && dataset.keywords.length > 0
        && dataset.keywords.every((keyword) => (
          typeof keyword === 'string' && keyword.trim().length > 0
        )),
      `${route} Dataset ${index + 1} must declare non-empty domain keywords`,
    );
    const description = typeof dataset.description === 'string' ? dataset.description.trim() : '';
    assert.ok(
      description.length >= DATASET_DESCRIPTION_MIN_LENGTH,
      `${route} Dataset ${index + 1} description must be at least ${DATASET_DESCRIPTION_MIN_LENGTH} characters`,
    );
    assert.ok(
      description.length <= DATASET_DESCRIPTION_MAX_LENGTH,
      `${route} Dataset ${index + 1} description must be at most ${DATASET_DESCRIPTION_MAX_LENGTH} characters`,
    );

    // A creator must be BOTH anchored on the canonical @id and self-describing.
    // An @id alone would reference a node no generated page declares, so a
    // per-page parser resolves it to nothing (#7459b); a name alone would mint a
    // competing anonymous Organization. Require both together.
    const creators = Array.isArray(dataset.creator) ? dataset.creator : [dataset.creator];
    assert.ok(
      creators.some((creator) => (
        creator
        && creator['@id'] === 'https://www.worldmonitor.app/#organization'
        && (creator['@type'] === 'Person' || creator['@type'] === 'Organization')
        && typeof creator.name === 'string'
        && creator.name.trim().length > 0
      )),
      `${route} Dataset ${index + 1} creator must be the canonical Organization AND carry @type + name so the reference resolves in-page`,
    );

    const licenses = Array.isArray(dataset.license) ? dataset.license : [dataset.license];
    assert.ok(
      licenses.some((license) => (
        isAbsoluteHttpUrl(license)
        || (
          license?.['@type'] === 'CreativeWork'
          && typeof license.name === 'string'
          && license.name.trim().length > 0
          && isAbsoluteHttpUrl(license.url)
        )
      )),
      `${route} Dataset ${index + 1} must link to a specific license URL`,
    );

    if (requireCatalogLinkage) {
      assert.equal(
        dataset.isAccessibleForFree,
        true,
        `${route} Dataset ${index + 1} must declare isAccessibleForFree`,
      );
      assert.ok(
        dataset.includedInDataCatalog
          && (
            isJsonLdType(dataset.includedInDataCatalog, 'DataCatalog')
            || typeof dataset.includedInDataCatalog['@id'] === 'string'
          ),
        `${route} Dataset ${index + 1} must link includedInDataCatalog`,
      );
      const measured = Array.isArray(dataset.variableMeasured)
        ? dataset.variableMeasured
        : dataset.variableMeasured == null
          ? []
          : [dataset.variableMeasured];
      assert.ok(
        measured.length > 0,
        `${route} Dataset ${index + 1} must declare variableMeasured`,
      );
      const distributions = Array.isArray(dataset.distribution)
        ? dataset.distribution
        : dataset.distribution == null
          ? []
          : [dataset.distribution];
      assert.ok(
        distributions.some((item) => (
          isJsonLdType(item, 'DataDownload')
          && isAbsoluteHttpUrl(item.contentUrl)
        )),
        `${route} Dataset ${index + 1} must expose a DataDownload distribution`,
      );
      if (dataset.temporalCoverage) {
        assert.equal(
          dataset.temporalCoverage,
          datasetTemporalCoverage(dataset.temporalCoverage),
          `${route} Dataset ${index + 1} temporalCoverage must be an observation date or closed interval`,
        );
      }
    }

    if (requireCatalogLinkage) {
      assert.ok(
        dataset.spatialCoverage,
        `${route} Dataset ${index + 1} must declare spatialCoverage`,
      );
    }
    if (dataset.spatialCoverage != null) {
      // Google's Dataset parser uses an exact allowlist here: non-empty Text or
      // a literal Place. It rejects Place subtypes such as Country.
      const coverages = Array.isArray(dataset.spatialCoverage)
        ? dataset.spatialCoverage
        : [dataset.spatialCoverage];
      assert.ok(
        coverages.length > 0,
        `${route} Dataset ${index + 1} spatialCoverage must be Text or exact @type Place, got []`,
      );
      for (const coverage of coverages) {
        assert.ok(
          typeof coverage === 'string'
            ? coverage.trim().length > 0
            : coverage?.['@type'] === 'Place',
          `${route} Dataset ${index + 1} spatialCoverage must be Text or exact @type Place, got ${JSON.stringify(coverage?.['@type'] ?? coverage)}`,
        );
      }
    }
  }

  return datasets;
}

describe('Dataset spatialCoverage Google contract', () => {
  function datasetHtml(spatialCoverage) {
    return `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Dataset',
      name: 'Contract test dataset',
      description: 'A focused contract fixture with enough detail for the Google Dataset description requirement.',
      keywords: ['contract fixture'],
      creator: {
        '@id': 'https://www.worldmonitor.app/#organization',
        '@type': 'Organization',
        name: 'World Monitor',
      },
      license: 'https://www.worldmonitor.app/docs/terms',
      spatialCoverage,
    })}</script>`;
  }

  it('accepts only non-empty Text or exact Place values on every Dataset route', () => {
    assert.doesNotThrow(() => assertDatasetGoogleProperties(
      datasetHtml('Worldwide'),
      '/tools/signal-convergence/',
    ));
    assert.doesNotThrow(() => assertDatasetGoogleProperties(
      datasetHtml({ '@type': 'Place', name: 'Norway' }),
      '/countries/',
    ));

    for (const invalidCoverage of [
      { '@type': 'Country', name: 'Norway' },
      { '@type': ['Place', 'Country'], name: 'Norway' },
      [],
    ]) {
      assert.throws(
        () => assertDatasetGoogleProperties(
          datasetHtml(invalidCoverage),
          '/countries/',
        ),
        /spatialCoverage must be Text or exact @type Place/,
      );
    }
  });
});

function assertDataCatalogPresent(html, route) {
  const catalogs = jsonLdObjects(html).filter((entry) => isJsonLdType(entry, 'DataCatalog'));
  assert.ok(catalogs.length > 0, `${route} must emit a DataCatalog JSON-LD node`);
  const catalog = catalogs[0];
  assert.ok(typeof catalog['@id'] === 'string' && catalog['@id'].includes('#data-catalog'), `${route} DataCatalog must use a stable @id`);
  assert.equal(catalog.isAccessibleForFree, true, `${route} DataCatalog must be free`);
  assert.ok(typeof catalog.name === 'string' && catalog.name.trim().length > 0, `${route} DataCatalog must have a name`);
  const CANONICAL_ORG_ROLE = {
    '@id': 'https://www.worldmonitor.app/#organization',
    '@type': 'Organization',
    name: 'World Monitor',
    url: 'https://www.worldmonitor.app/',
  };
  assert.deepEqual(
    catalog.publisher,
    CANONICAL_ORG_ROLE,
    `${route} DataCatalog.publisher must reference the canonical Organization`,
  );
  assert.deepEqual(
    catalog.creator,
    CANONICAL_ORG_ROLE,
    `${route} DataCatalog.creator must reference the canonical Organization`,
  );
  return catalog;
}

// A root JSON-LD node with no `@context` has no vocabulary binding: `@type`
// resolves to nothing, and every schema.org consumer discards the block
// silently rather than erroring. #7491 shipped 62 such blocks across the 31
// CII-covered country pages (found in #7502), which undid the
// Dataset/DataCatalog work from #7379 on exactly the highest-intent pages and
// was invisible to every existing assertion. Nested nodes inherit the root
// context, so only the top-level block of each script tag is checked.
const SCHEMA_ORG_CONTEXT_URLS = new Set(['https://schema.org', 'http://schema.org']);

function jsonLdContextIsResolvable(context) {
  if (typeof context === 'string') {
    return SCHEMA_ORG_CONTEXT_URLS.has(context.replace(/\/$/, ''));
  }
  if (Array.isArray(context)) return context.some((entry) => jsonLdContextIsResolvable(entry));
  if (context && typeof context === 'object') return jsonLdContextIsResolvable(context['@vocab']);
  return false;
}

function assertJsonLdContexts(html, route) {
  const blocks = jsonLdObjects(html);
  assert.ok(blocks.length > 0, `${route} must emit at least one JSON-LD block`);
  for (const [index, block] of blocks.entries()) {
    const type = Array.isArray(block['@type']) ? block['@type'].join('+') : block['@type'];
    const label = block['@id'] || type || `block ${index + 1}`;
    assert.ok(
      jsonLdContextIsResolvable(block['@context']),
      `${route} JSON-LD block ${index + 1} (${label}) must declare a schema.org @context; without one @type binds to no vocabulary and consumers discard the block silently`,
    );
    // A context binds a vocabulary; a type is what binds an entity. Now that
    // the context is stamped unconditionally, a typeless node (a bare `@id`
    // reference, or an array flattened into an object) would sail through the
    // check above while still describing nothing.
    assert.ok(
      typeof type === 'string' && type.length > 0,
      `${route} JSON-LD block ${index + 1} (${label}) must declare an @type; a context without one binds a vocabulary but no entity`,
    );
  }
  // Returned so the caller can prove the sweep actually ran: a loop that never
  // executes is indistinguishable from one where every page passed.
  return blocks.length;
}

// Walk what the build actually wrote, not the manifest's route list. The two
// disagree: `manifest.sections.changelog` reports one route for fourteen
// published pages, so a manifest-driven sweep silently skips the thirteen
// `/reference/changelog/page/N/` pages (229 of 242 covered). A structured-data
// guard that skips pages is the defect class it exists to catch.
function generatedPageRoutes(outDir) {
  const routes = [];
  const visit = (relative) => {
    for (const entry of readdirSync(join(outDir, relative), { withFileTypes: true })) {
      if (entry.isDirectory()) visit(join(relative, entry.name));
      else if (entry.name === 'index.html') routes.push(`/${relative === '.' ? '' : `${relative}/`}`);
    }
  };
  visit('.');
  return routes.sort();
}

function decodeHtmlAttribute(value) {
  return value
    .replaceAll('&#39;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function pageMetaDescription(html, route) {
  const raw = html.match(/<meta name="description" content="([^"]*)">/)?.[1];
  assert.ok(raw, `${route} must have a meta description`);
  return decodeHtmlAttribute(raw);
}

function pageLastmod(html) {
  return html.match(/<meta name="lastmod" content="([^"]+)">/)?.[1] ?? null;
}

function assertSourceDerivedTemporalCoverage(dataset, {
  route,
  observationInterval,
  lastmod,
  index = 1,
  publishedDate,
} = {}) {
  const expected = datasetTemporalCoverage(observationInterval);
  assert.equal(
    dataset.temporalCoverage,
    expected,
    `${route} Dataset ${index} temporalCoverage must come from the artifact observation interval`,
  );
  // Equality alone is a tautology: both sides derive from the same value through
  // the same normalizer, so a malformed interval makes both undefined and the
  // assertion passes over a Dataset with no temporalCoverage at all. When the
  // artifact declared an interval, require the Dataset to actually carry it.
  if (observationInterval) {
    assert.match(
      String(dataset.temporalCoverage ?? ''),
      /^\d{4}-\d{2}(-\d{2})?(\/\d{4}-\d{2}(-\d{2})?)?$/,
      `${route} Dataset ${index} declared observation interval ${observationInterval} but published temporalCoverage ${JSON.stringify(dataset.temporalCoverage)}`,
    );
  }
  if (expected && lastmod && expected !== lastmod) {
    assert.notEqual(
      dataset.temporalCoverage,
      lastmod,
      `${route} Dataset ${index} temporalCoverage must not reuse page lastmod`,
    );
  }
  if (dataset.datePublished) {
    assert.equal(
      dataset.datePublished,
      publishedDate ?? expected,
      `${route} Dataset ${index} datePublished must match the published snapshot date`,
    );
  }
}

function productionScriptNonce() {
  const config = JSON.parse(readFileSync(join(repoRoot, 'vercel.json'), 'utf8'));
  const csp = config.headers
    .flatMap((rule) => rule.headers || [])
    .find((header) => header.key === 'Content-Security-Policy' && header.value.includes("'strict-dynamic'"));
  const nonce = csp?.value.match(/'nonce-([^']+)'/)?.[1];
  assert.ok(nonce, 'production CSP must declare a strict-dynamic script nonce');
  return nonce;
}

// The corpus-wide @context sweep is an absence assertion — it stays green if
// the rule is deleted, weakened, or never sees a block. These controls prove it
// still rejects each way the defect can present.
describe('JSON-LD @context guard', () => {
  const ldBlock = (value) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
  const route = '/countries/taiwan/';

  it('rejects a top-level block with no @context (the #7502 shape)', () => {
    const html = ldBlock({ '@context': 'https://schema.org', '@type': 'WebPage' })
      + ldBlock({ '@type': 'Dataset', '@id': 'https://www.worldmonitor.app/countries/taiwan/#cii-dataset' });
    assert.throws(
      () => assertJsonLdContexts(html, route),
      /block 2 \(https:\/\/www\.worldmonitor\.app\/countries\/taiwan\/#cii-dataset\) must declare a schema\.org @context/,
    );
  });

  it('rejects a top-level block whose @context resolves to a non-schema.org vocabulary', () => {
    const html = ldBlock({ '@context': 'https://example.invalid/vocab', '@type': 'Dataset' });
    assert.throws(() => assertJsonLdContexts(html, route), /must declare a schema\.org @context/);
  });

  it('rejects a block that binds a vocabulary but no entity', () => {
    const html = ldBlock({ '@context': 'https://schema.org', '@id': 'https://www.worldmonitor.app/countries/taiwan/#cii-dataset' });
    assert.throws(() => assertJsonLdContexts(html, route), /must declare an @type/);
  });

  it('sees a block whose open tag carries attributes', () => {
    // A bare-literal tag match would return zero blocks here and pass by
    // vacuity if the "at least one block" floor were ever relaxed.
    const html = '<script type="application/ld+json" nonce="wm-static-bootstrap">'
      + JSON.stringify({ '@type': 'Dataset' })
      + '</script>';
    assert.throws(() => assertJsonLdContexts(html, route), /must declare a schema\.org @context/);
  });

  it('rejects a page that emits no JSON-LD at all', () => {
    assert.throws(() => assertJsonLdContexts('<html><body>no structured data</body></html>', route), /must emit at least one JSON-LD block/);
  });

  it('stamps a missing or unusable @context and preserves a deliberate one', () => {
    // The stamp is what makes the defect unreproducible, so both branches are
    // pinned: forgetting the key gets it back, and choosing a vocabulary keeps
    // it. `null`/`''` count as forgetting -- they bind no vocabulary either.
    assert.deepEqual(
      withSchemaContext({ '@type': 'Dataset', name: 'CII' }),
      { '@context': 'https://schema.org', '@type': 'Dataset', name: 'CII' },
    );
    for (const unusable of [null, '', undefined]) {
      assert.equal(
        withSchemaContext({ '@context': unusable, '@type': 'Dataset' })['@context'],
        'https://schema.org',
        `a ${JSON.stringify(unusable)} @context binds no vocabulary and must be replaced`,
      );
    }
    const deliberate = { '@context': 'https://example.invalid/vocab', '@type': 'Dataset' };
    assert.deepEqual(withSchemaContext(deliberate), deliberate);
    assert.equal(withSchemaContext(null), null);
  });

  it('accepts schema.org string, array, and @vocab contexts', () => {
    assert.doesNotThrow(() => assertJsonLdContexts(
      ldBlock({ '@context': 'https://schema.org', '@type': 'Dataset' })
      + ldBlock({ '@context': 'https://schema.org/', '@type': 'Dataset' })
      + ldBlock({ '@context': ['https://schema.org', { wm: 'https://www.worldmonitor.app/#' }], '@type': 'Dataset' })
      + ldBlock({ '@context': { '@vocab': 'https://schema.org/' }, '@type': 'Dataset' }),
      route,
    ));
  });
});

// Asserts /crises/how-many-wars/ and its hub link against the snapshot the
// corpus was built from, and returns which branch the page rendered.
function assertHowManyWarsAnswer(outDir, snapshot) {
  const wars = normalizeActiveWars(snapshot.activeWars, snapshot.capturedAt);
  const page = read(outDir, 'crises/how-many-wars/index.html');
  const title = page.match(/<title>([^<]*)<\/title>/)[1];
  const description = page.match(/<meta name="description" content="([^"]*)">/)[1];
  const lede = page.match(/<p class="lede answer" data-how-many-wars-answer>([^<]*)<\/p>/)[1];
  const lastmod = page.match(/<meta name="lastmod" content="([^"]+)">/)[1];
  const ld = jsonLdObjects(page);
  const webPage = ld.find((entry) => entry['@type'] === 'WebPage');
  assert.match(page, /<h1>How many wars are there right now\?<\/h1>/);
  assert.ok([...title].length <= 60, title);
  assert.ok(description.length <= 160, description);
  // Every date the page shows or declares is the update date or the newest
  // UCDP event, and the update date is the one JSON-LD and the sitemap carry.
  assert.equal(webPage.dateModified, lastmod);
  assert.match(page, new RegExp(`Page updated <time datetime="${lastmod}">`));
  const shownDates = new Set([...page.matchAll(/<time datetime="([^"]+)"/g)].map((match) => match[1]));
  assert.deepEqual([...shownDates].filter((date) => date !== lastmod && date !== wars?.latestEventDate), []);
  assert.deepEqual(ld.filter((entry) => entry.dateModified && entry.dateModified !== lastmod), []);
  const faq = ld.find((entry) => entry['@type'] === 'FAQPage');
  const shownFaq = [...page.matchAll(/<details data-answer-faq><summary>([^<]*)<\/summary><p>([^<]*)<\/p><\/details>/g)]
    .map(([, question, answer]) => [decodeHtmlAttribute(question), decodeHtmlAttribute(answer)]);
  assert.deepEqual(faq.mainEntity.map((entry) => [entry.name, entry.acceptedAnswer.text]), shownFaq);
  assert.equal(shownFaq[0][0], 'How many wars are there right now?');
  assert.match(page, /href="\/crises\/"/, 'the answer page links back to the hub');
  const hub = read(outDir, 'crises/index.html');
  if (!wars) {
    assert.match(lede, /^World Monitor withholds the count this week\./);
    assert.doesNotMatch(page, /data-conflict/);
    assert.doesNotMatch(hub, /data-how-many-wars-link/);
    return 'withheld';
  }
  // The count is recomputed here from the frozen list, independently of the
  // page code: one conflict per unordered pair of sides, and a country with
  // an unidentified pair on its own.
  const pairs = new Set(wars.conflicts.map((row) => (row.sideA && row.sideB
    ? [row.sideA, row.sideB].sort().join(' | ')
    : `unidentified ${row.name}`)));
  const conflicts = pairs.size;
  const noun = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  const counted = `${noun(conflicts, 'armed conflict', 'armed conflicts')}`;
  assert.ok(conflicts <= wars.countryCount);
  assert.ok(
    title === `How Many Wars Are There? ${noun(conflicts, 'Armed Conflict', 'Armed Conflicts')} in ${wars.monthLabel}`
      || title === `How Many Wars Are There? ${noun(conflicts, 'Conflict', 'Conflicts')} in ${wars.monthLabel}`,
    title,
  );
  assert.ok(description.startsWith(`${counted} in ${noun(wars.countryCount, 'country', 'countries')} in ${wars.monthLabel}:`), description);
  // Sentence one holds the count World Monitor derives; the definition
  // behind it follows in the same paragraph.
  assert.ok(lede.startsWith(`In ${wars.monthLabel}, the latest month of UCDP conflict data, World Monitor counts ${counted} across ${noun(wars.countryCount, 'country', 'countries')} that each recorded at least ${wars.threshold} deaths`), lede);
  assert.match(lede, /pair of warring sides that caused the most deaths there \(a UCDP dyad\)/);
  if (wars.belowThresholdCount > 0) {
    assert.match(lede, new RegExp(`${wars.belowThresholdCount} more countr(?:y|ies) recorded state-based fighting with fewer than ${wars.threshold} deaths`));
  }
  assert.equal([...page.matchAll(/<tr data-conflict>/g)].length, conflicts);
  assert.equal(ld.find((entry) => entry['@type'] === 'ItemList').numberOfItems, conflicts);
  if (wars.candidateVersion) {
    assert.match(page, new RegExp(`candidate release ${wars.candidateVersion.replace(/\./g, '\\.')}`));
  }
  assert.doesNotMatch(page, /candidate release ,/, 'a snapshot without a release version leaves no gap');
  assert.match(hub, new RegExp(`<p data-how-many-wars-link>[^<]*${counted}: <a href="/crises/how-many-wars/">`));
  return 'counted';
}

// Asserts /tools/live-military-flights/ against the snapshot the corpus was
// built from, and returns which branch the page rendered.
function assertMilitaryFlightsAnswer(outDir, snapshot) {
  const page = read(outDir, 'tools/live-military-flights/index.html');
  const title = page.match(/<title>([^<]*)<\/title>/)[1];
  const description = decodeHtmlAttribute(page.match(/<meta name="description" content="([^"]*)">/)[1]);
  const lede = decodeHtmlAttribute(page.match(/<p class="lede answer" data-military-flights-answer>([^<]*)<\/p>/)[1]);
  const lastmod = page.match(/<meta name="lastmod" content="([^"]+)">/)[1];
  const ld = jsonLdObjects(page);
  const webPage = ld.find((entry) => entry['@type'] === 'WebPage');
  assert.match(page, /<h1>Where can I see live military flights\?<\/h1>/);
  assert.ok([...title].length <= 60, title);
  assert.ok(description.length <= 160, description);
  assert.equal(webPage.dateModified, lastmod);
  assert.deepEqual(ld.filter((entry) => entry.dateModified && entry.dateModified !== lastmod), []);
  const faq = ld.find((entry) => entry['@type'] === 'FAQPage');
  const shownFaq = [...page.matchAll(/<details data-answer-faq><summary>([^<]*)<\/summary><p>([^<]*)<\/p><\/details>/g)]
    .map(([, question, answer]) => [decodeHtmlAttribute(question), decodeHtmlAttribute(answer)]);
  assert.deepEqual(faq.mainEntity.map((entry) => [entry.name, entry.acceptedAnswer.text]), shownFaq);
  assert.equal(shownFaq[0][0], 'Where can I see live military flights?');
  assert.ok(shownFaq.some(([question, answer]) => question === 'Can I see every military aircraft?' && answer.startsWith('No.')));
  // The answer names where to look before any figure, on both branches.
  assert.match(lede, /^You can watch military flights live on the World Monitor map/);
  const where = page.match(/<ul data-military-flights-where>([\s\S]*?)<\/ul>/)[1];
  const dashboard = new URL(decodeHtmlAttribute(where.match(/href="([^"]*\/dashboard[^"]*)"/)[1]));
  assert.equal(dashboard.pathname, '/dashboard');
  assert.deepEqual(dashboard.searchParams.get('layers').split(','), ['military']);
  assert.match(where, /href="\/tools\/airspace-disruption-checker\/"/);
  assert.match(where, /<code>get_global_air_activity<\/code> \(Pro or API plan\)/);
  // adsb.lol data is ODbL: every rendering credits it with the licence and link.
  assert.match(page, /<a href="https:\/\/adsb\.lol\/">adsb\.lol<\/a>, made available under the <a href="https:\/\/opendatacommons\.org\/licenses\/odbl\/1-0\/">Open Database License \(ODbL\) 1\.0<\/a>/);
  assert.match(page, /href="\/tools\/"/, 'the page links back to the tools hub');
  const reading = snapshot.militaryAir;
  const shownTimes = [...page.matchAll(/<time datetime="([^"]+)"/g)].map((match) => match[1]);
  if (!(reading?.coverage === 'global' && reading.total > 0
    && snapshot.capturedAtMs - Date.parse(reading.capturedAt) <= 14 * 86_400_000)) {
    assert.match(lede, /This page states no worldwide count this week: the weekly snapshot holds no worldwide reading from the last 14 days\./);
    assert.doesNotMatch(page, /data-military-count/);
    assert.equal(title, 'Where to See Live Military Flights | World Monitor');
    assert.deepEqual([...new Set(shownTimes)], [lastmod]);
    return 'withheld';
  }
  assert.ok(title.includes(`${reading.total} Tracked`), title);
  assert.ok(description.includes(`${reading.total} military aircraft`), description);
  assert.match(page, new RegExp(`<data data-military-count value="${reading.total}">`));
  assert.deepEqual([...new Set(shownTimes)].sort(), [lastmod, reading.capturedAt].sort());
  assert.equal([...page.matchAll(/<tr data-military-type>/g)].length, Object.keys(reading.byType).length);
  assert.equal([...page.matchAll(/<tr data-military-theater>/g)].length, reading.theaters.length);
  if (reading.theaters.length > 0) {
    assert.match(page, /Regions overlap/, 'the page says theater rows do not add up to the total');
  } else {
    assert.doesNotMatch(page, /data-military-theaters/, 'no region rows means no region table');
  }
  return 'stated';
}

// The figures the free OSINT page states, in the order it lists them. Each is
// a registry fact the other answer pages already publish, never a new number.
const FREE_OSINT_FIGURE_IDS = ['active-wars', 'chokepoints-disrupted', 'hormuz-status', 'military-air'];

// Asserts /tools/free-osint-tool/ against the snapshot the corpus was built
// from, and returns which branch the page rendered.
function assertFreeOsintAnswer(outDir, snapshot) {
  const page = read(outDir, 'tools/free-osint-tool/index.html');
  const title = page.match(/<title>([^<]*)<\/title>/)[1];
  const description = decodeHtmlAttribute(page.match(/<meta name="description" content="([^"]*)">/)[1]);
  const lede = decodeHtmlAttribute(page.match(/<p class="lede answer" data-free-osint-answer>([^<]*)<\/p>/)[1]);
  const lastmod = page.match(/<meta name="lastmod" content="([^"]+)">/)[1];
  const ld = jsonLdObjects(page);
  const webPage = ld.find((entry) => entry['@type'] === 'WebPage');
  assert.match(page, /<h1>Is there a free OSINT tool\?<\/h1>/);
  assert.equal(title, 'Is There a Free OSINT Tool? World Monitor, for World Events');
  assert.ok([...title].length <= 60, title);
  assert.ok(description.length <= 160, description);
  assert.equal(webPage.dateModified, lastmod);
  assert.deepEqual(ld.filter((entry) => entry.dateModified && entry.dateModified !== lastmod), []);
  const faq = ld.find((entry) => entry['@type'] === 'FAQPage');
  const shownFaq = [...page.matchAll(/<details data-answer-faq><summary>([^<]*)<\/summary><p>([^<]*)<\/p><\/details>/g)]
    .map(([, question, answer]) => [decodeHtmlAttribute(question), decodeHtmlAttribute(answer)]);
  assert.deepEqual(faq.mainEntity.map((entry) => [entry.name, entry.acceptedAnswer.text]), shownFaq);
  assert.deepEqual(shownFaq[0], ['Is there a free OSINT tool?', lede]);
  // "Which AI is best" gets a sourcing answer, never a ranking of models.
  const ai = shownFaq.find(([question]) => question === 'Which AI is best for OSINT?');
  assert.ok(ai, 'the page answers the AI question');
  assert.doesNotMatch(ai[1], /\b(?:is|are) the best\b/i);
  assert.ok(ai[1].includes(`up to ${FREE_ACCOUNT_CALLS_PER_DAY} tool calls a day`), ai[1]);
  assert.match(ai[1], /source and a date/);
  // The answer names World Monitor and the snapshot day in its first sentence,
  // and says plainly which kind of OSINT it does not do.
  const day = new Date(`${snapshot.capturedAt}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });
  const firstSentence = lede.match(/^Yes\. (.*?\.)(?= [A-Z]|$)/)[1];
  assert.ok(firstSentence.startsWith(`As of ${day}, World Monitor is a free, open-source (AGPL-3.0) OSINT dashboard for world events`), firstSentence);
  assert.match(lede, /no account/);
  assert.match(lede, /It does not look up people, usernames, email addresses or domains\./);
  assert.equal(new URL(decodeHtmlAttribute(page.match(/<ul data-free-osint-free>[\s\S]*?href="([^"]*)"/)[1])).pathname, '/dashboard', 'the page links the free dashboard');
  assert.match(page, /href="\/docs\/mcp-quickstart"/);
  assert.match(page, /href="https:\/\/github\.com\/koala73\/worldmonitor"/);
  assert.match(page, /href="\/tools\/"/, 'the page links back to the tools hub');
  const livePulse = snapshot;
  const activeWars = normalizeActiveWars(snapshot.activeWars, snapshot.capturedAt);
  const facts = FREE_OSINT_FIGURE_IDS.map((id) => answerFact(id, { livePulse, activeWars })).filter(Boolean);
  const shownFigures = [...page.matchAll(/<li data-osint-figure><a href="([^"]+)">([^<]*)<\/a>: ([^<]*) \(<time datetime="([^"]+)">/g)]
    .map(([, href, label, value, asOf]) => ({ href, label: decodeHtmlAttribute(label), value: decodeHtmlAttribute(value), asOf }));
  assert.deepEqual(shownFigures, facts.map((fact) => ({ href: fact.path, label: fact.label, value: fact.value, asOf: fact.asOf })));
  const wars = facts.find((fact) => fact.id === 'active-wars');
  if (!wars) {
    assert.doesNotMatch(lede, /armed conflict/);
    return facts.length === 0 ? 'withheld' : 'partial';
  }
  assert.ok(lede.includes(`Its weekly snapshot counts ${wars.value}`), lede);
  assert.ok(description.includes(`${wars.value} in ${new Date(`${wars.asOf}-01T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' })}.`), description);
  assert.doesNotMatch(description, /this week/i, 'the UCDP count is monthly');
  return 'stated';
}

describe('crawlable corpus generator', () => {
  it('rejects an invalid authored topic target before replacing generated pages', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'wm-invalid-topic-'));
    const countryCodes = CHOKEPOINT_CONTENT.hormuz_strait.countryCodes;
    try {
      mkdirSync(join(outDir, 'countries'), { recursive: true });
      writeFileSync(join(outDir, 'countries/index.html'), 'Existing country hub');
      CHOKEPOINT_CONTENT.hormuz_strait.countryCodes = ['XX'];
      await assert.rejects(buildCorpus({ rootDir: repoRoot, outDir }), /hormuz_strait.*countryCodes.*XX/);
      assert.equal(read(outDir, 'countries/index.html'), 'Existing country hub');
    } finally {
      CHOKEPOINT_CONTENT.hormuz_strait.countryCodes = countryCodes;
      rmSync(outDir, { recursive: true, force: true });
    }
  });
  it('keeps decimal values inside one masked sentence', () => {
    assert.deepEqual(
      maskedSentences('Tuvalu reports 12.5% coverage. The inventory is partial.', ['Tuvalu']),
      ['<country> reports <number> coverage', 'the inventory is partial'],
    );
  });

  it('rejects a microstate coverage story when its cited source gap becomes observed', async () => {
    const data = await corpusDataForRendering();
    const tuvalu = structuredClone(data.countries.find(({ code }) => code === 'TV'));
    const debtDimension = tuvalu.domains
      .flatMap(({ dimensions }) => dimensions)
      .find(({ id }) => id === 'externalDebtCoverage');
    assert.ok(debtDimension, 'Tuvalu must include the external debt dimension');
    debtDimension.coverage = 1;
    debtDimension.imputationClass = '';

    assert.throws(
      () => buildMicrostateCoverageStory({
        country: tuvalu,
        capturedAt: STORY_CAPTURED_AT,
        methodologyFormula: 'World Monitor CRI v3',
      }),
      /TV coverage story cites dimensions that are no longer coverage gaps: externalDebtCoverage/,
    );
  });

  it('rejects a below-floor microstate story when displayed coverage reaches the floor', async () => {
    const data = await corpusDataForRendering();
    const tuvalu = structuredClone(data.countries.find(({ code }) => code === 'TV'));
    tuvalu.dimensionCoverage = 0.65;

    assert.throws(
      () => buildMicrostateCoverageStory({
        country: tuvalu,
        capturedAt: STORY_CAPTURED_AT,
        methodologyFormula: 'World Monitor CRI v3',
      }),
      /TV coverage story requires displayed coverage below the 65% publication floor/,
    );
  });

  it('rejects a microstate story when a cited gap changes imputation class', async () => {
    const data = await corpusDataForRendering();
    const sanMarino = structuredClone(data.countries.find(({ code }) => code === 'SM'));
    const cohesionDimension = sanMarino.domains
      .flatMap(({ dimensions }) => dimensions)
      .find(({ id }) => id === 'socialCohesion');
    assert.ok(cohesionDimension, 'San Marino must include the social cohesion dimension');
    cohesionDimension.imputationClass = 'unmonitored';

    assert.throws(
      () => buildMicrostateCoverageStory({
        country: sanMarino,
        capturedAt: STORY_CAPTURED_AT,
        methodologyFormula: 'World Monitor CRI v3',
      }),
      /SM coverage story has stale source-gap claims: socialCohesion: imputation class "unmonitored" \(expected "source-failure"\)/,
    );
  });

  it('rejects a microstate story when a cited provider family changes', () => {
    assert.throws(
      () => buildMicrostateCoverageStoryContent({
        code: 'MO',
        coveragePercent: 61,
        coverageFloor: 65,
        gaps: [
          { id: 'healthPublicService', imputationClass: '', sources: ['WHO'] },
          { id: 'informationCognitive', imputationClass: '', sources: ['Different provider'] },
          { id: 'externalDebtCoverage', imputationClass: 'unmonitored', sources: ['World Bank'] },
        ],
      }),
      /MO coverage story has stale source-gap claims: informationCognitive: sources \["Different provider"\] \(expected \["Reporters Without Borders"\]\)/,
    );
  });

  it('derives the San Marino gap count while preserving cited-gap subset validation', async () => {
    const data = await corpusDataForRendering();
    const baseline = data.countries.find(({ code }) => code === 'SM');
    const buildStory = (country) => buildMicrostateCoverageStory({
      country,
      capturedAt: STORY_CAPTURED_AT,
      methodologyFormula: 'World Monitor CRI v3',
    });
    const baselineGapCount = Number(
      buildStory(structuredClone(baseline)).introduction.match(/yet (\d+) dimension gaps/)?.[1],
    );
    assert.ok(
      Number.isInteger(baselineGapCount) && baselineGapCount > 0,
      'San Marino story must report its current gap count',
    );

    const sanMarino = structuredClone(baseline);
    const healthDimension = sanMarino.domains
      .flatMap(({ dimensions }) => dimensions)
      .find(({ id }) => id === 'healthPublicService');
    assert.ok(healthDimension, 'San Marino must include the health dimension');
    healthDimension.coverage = 0;

    assert.match(
      buildStory(sanMarino).introduction,
      new RegExp(`yet ${baselineGapCount + 1} dimension gaps`),
    );
  });

  it('rejects the Macau story when a cited observed dimension loses its reading', async () => {
    const data = await corpusDataForRendering();
    const macau = structuredClone(data.countries.find(({ code }) => code === 'MO'));
    const tradeDimension = macau.domains
      .flatMap(({ dimensions }) => dimensions)
      .find(({ id }) => id === 'tradePolicy');
    assert.ok(tradeDimension, 'Macau must include the trade policy dimension');
    tradeDimension.coverage = 0;

    assert.throws(
      () => buildMicrostateCoverageStory({
        country: macau,
        capturedAt: STORY_CAPTURED_AT,
        methodologyFormula: 'World Monitor CRI v3',
      }),
      /MO coverage story cites dimensions that no longer have observed readings: tradePolicy/,
    );
  });

  it('uses current crisis membership in a microstate coverage story', async () => {
    const data = await corpusDataForRendering();
    const tuvalu = structuredClone(data.countries.find(({ code }) => code === 'TV'));
    tuvalu.crisisMemberships = [{ slug: 'test-tracker', shortTitle: 'Test tracker' }];
    const story = buildMicrostateCoverageStory({
      country: tuvalu,
      capturedAt: STORY_CAPTURED_AT,
      methodologyFormula: 'World Monitor CRI v3',
    });

    const analysis = renderCountryAnalysis({
      country: tuvalu,
      capturedAt: STORY_CAPTURED_AT,
      methodologyFormula: 'World Monitor CRI v3',
      rankedCount: 0,
    });

    assert.match(story.crisis, /The crisis registry links Tuvalu to Test tracker/);
    assert.doesNotMatch(story.crisis, /No fixed crawlable crisis tracker has Tuvalu in scope/);
    assert.match(analysis.html, /The crisis registry links Tuvalu to <a href="\/crises\/test-tracker\/">Test tracker<\/a>/);
    assert.doesNotMatch(analysis.html, /No fixed crawlable crisis tracker has Tuvalu in scope/);
  });

  it('formats observed readings in a microstate coverage story', async () => {
    const data = await corpusDataForRendering();
    const sanMarino = data.countries.find(({ code }) => code === 'SM');
    const story = buildMicrostateCoverageStory({
      country: sanMarino,
      capturedAt: STORY_CAPTURED_AT,
      methodologyFormula: 'World Monitor CRI v3',
    });

    assert.match(story.evidence, /Liquid-reserve adequacy \d+(?:\.\d+)? \(\d+%\)/);
  });

  it('rejects a similarity audit when a country page has no main content', () => {
    const corpusDir = mkdtempSync(join(tmpdir(), 'wm-microstate-audit-'));
    try {
      for (const slug of ['japan', 'germany', 'tuvalu', 'macau', 'san-marino']) {
        const countryDir = join(corpusDir, 'countries', slug);
        mkdirSync(countryDir, { recursive: true });
        const body = slug === 'tuvalu'
          ? '<article>Tuvalu content outside the main element.</article>'
          : `<main>${slug} has a complete country page for this audit fixture.</main>`;
        writeFileSync(join(countryDir, 'index.html'), `<!doctype html><html><body>${body}</body></html>`);
      }
      writeRankedAuditSnapshot(corpusDir, { code: 'JP', slug: 'japan' });
      writeRankedAuditSnapshot(corpusDir, { code: 'DE', slug: 'germany', rank: 2 });

      assert.throws(
        () => auditMicrostateCorpusSimilarity({ corpusDir }),
        /\/countries\/tuvalu\/ must contain non-empty <main> content/,
      );
      writeFileSync(
        join(corpusDir, 'countries/tuvalu/index.html'),
        '<!doctype html><html><body><main>Only four words here.</main></body></html>',
      );
      assert.throws(
        () => auditMicrostateCorpusSimilarity({ corpusDir }),
        /\/countries\/tuvalu\/ must contain enough <main> content for a 5-word shingle/,
      );
    } finally {
      rmSync(corpusDir, { recursive: true, force: true });
    }
  });

  it('fails the similarity audit when the microstate pages converge', () => {
    const corpusDir = mkdtempSync(join(tmpdir(), 'wm-microstate-converge-'));
    try {
      const floorBodies = {
        japan: 'Japan publishes a complete ranked resilience profile with observed inputs across every dimension. The island economy reports fiscal, trade, energy and health series through standard providers each month.',
        germany: 'German federal statistics describe industrial output, border management and reserve adequacy in distinct vocabulary, so this ranked fixture shares almost no five-word phrases with its neighbour.',
      };
      for (const [slug, body] of Object.entries(floorBodies)) {
        const countryDir = join(corpusDir, 'countries', slug);
        mkdirSync(countryDir, { recursive: true });
        writeFileSync(join(countryDir, 'index.html'), `<!doctype html><html><body><main>${body}</main></body></html>`);
      }
      writeRankedAuditSnapshot(corpusDir, { code: 'JP', slug: 'japan' });
      writeRankedAuditSnapshot(corpusDir, { code: 'DE', slug: 'germany', rank: 2 });
      const cohort = [
        ['tuvalu', 'Tuvalu', 62],
        ['macau', 'Macau', 61],
        ['san-marino', 'San Marino', 64],
      ];
      for (const [slug, name, coverage] of cohort) {
        const countryDir = join(corpusDir, 'countries', slug);
        mkdirSync(countryDir, { recursive: true });
        writeFileSync(
          join(countryDir, 'index.html'),
          `<!doctype html><html><body><main>${name} resilience evidence. ${name} reaches ${coverage}% coverage and stays below the publication floor. The snapshot lists observed readings for ${name} without an overall score.</main></body></html>`,
        );
      }

      const result = auditMicrostateCorpusSimilarity({ corpusDir });
      assert.ok(result.floor.jaccard < 0.1, `ranked floor fixture must stay dissimilar, got ${result.floor.jaccard}`);
      assert.ok(
        result.pairs.every((pair) => pair.jaccard > result.threshold),
        'near-identical microstate pages must exceed the ranked-page floor threshold',
      );
      assert.ok(result.maskedSentenceSharing.share >= 0.4, 'templated pages must trip the masked-sentence limit');
      assert.equal(
        result.maskedSentenceSharing.sharedCount,
        result.maskedSentenceSharing.sentenceCounts.TV,
        'every masked Tuvalu sentence must count as shared when the pages are templated',
      );
    } finally {
      rmSync(corpusDir, { recursive: true, force: true });
    }
  });

  const invalidFloorSnapshots = [
    ['a mismatched country code', { code: 'FR' }],
    ['headlineEligible false', { headlineEligible: false }],
    ['a non-integer rank', { rank: 2.5 }],
    ['a rank below 1', { rank: 0 }],
    ['a non-finite overall score', { overallScore: null }],
  ];
  for (const [label, override] of invalidFloorSnapshots) {
    it(`rejects a similarity floor page with ${label}`, () => {
      const corpusDir = mkdtempSync(join(tmpdir(), 'wm-microstate-floor-'));
      try {
        for (const slug of ['japan', 'germany']) {
          const countryDir = join(corpusDir, 'countries', slug);
          mkdirSync(countryDir, { recursive: true });
          writeFileSync(
            join(countryDir, 'index.html'),
            `<!doctype html><html><body><main>${slug} has a complete ranked country page for the audit floor.</main></body></html>`,
          );
        }
        writeRankedAuditSnapshot(corpusDir, { code: 'JP', slug: 'japan' });
        writeRankedAuditSnapshot(corpusDir, { code: 'DE', slug: 'germany', rank: 2, ...override });

        assert.throws(
          () => auditMicrostateCorpusSimilarity({ corpusDir }),
          /\/countries\/germany\/ must be a headline-eligible ranked page with a published overall score/,
        );
      } finally {
        rmSync(corpusDir, { recursive: true, force: true });
      }
    });
  }

  it('requires the exact shared Tier-1 country set for CII publication', async () => {
    const data = await corpusDataForRendering();
    const livePulse = structuredClone(data.livePulse);
    livePulse.countries.NO = { ...livePulse.countries.US };
    delete livePulse.countries.US;

    assert.throws(
      () => buildCiiRankingEntries(data.countries, livePulse),
      /missing US; unexpected NO/,
    );
  });

  it('rejects a calendar-invalid CII observation timestamp', async () => {
    const data = await corpusDataForRendering();
    const livePulse = structuredClone(data.livePulse);
    const countryCode = Object.keys(livePulse.countries).find((code) => {
      const pulse = livePulse.countries[code];
      return pulse.partial !== true && pulse.score != null && pulse.score !== '';
    });
    assert.ok(countryCode, 'expected a publishable CII country');
    livePulse.countries[countryCode] = {
      ...livePulse.countries[countryCode],
      asOf: '2026-02-30T00:00:00.000Z',
    };

    assert.throws(
      () => buildCiiRankingEntries(data.countries, livePulse),
      new RegExp(`CII pulse timestamp is invalid for ${countryCode}`),
    );
  });

  it('publishes the war list only while its month is current, and rejects a malformed one', async () => {
    // The fixed fixture reading, so this holds whatever the weekly freeze committed.
    const record = JSON.parse(readFileSync(join(repoRoot, 'tests/fixtures/crawlable-live-pulse-fixture.json'), 'utf8')).activeWars;
    const monthEnd = new Date(`${record.referenceMonth}-01T00:00:00Z`);
    monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1);
    const daysAfterMonthEnd = (days) => new Date(monthEnd.getTime() + days * 86_400_000).toISOString().slice(0, 10);
    const capturedAt = daysAfterMonthEnd(14);
    assert.equal(normalizeActiveWars(undefined, capturedAt), null, 'older snapshots build without it');
    assert.match(normalizeActiveWars(record, capturedAt).monthLabel, /^[A-Z][a-z]+ \d{4}$/);
    assert.ok(normalizeActiveWars(record, daysAfterMonthEnd(75)), 'a carried reading is current for 75 days');
    assert.equal(normalizeActiveWars(record, daysAfterMonthEnd(76)), null, 'and then ages out');
    const unsorted = { ...record, conflicts: [...record.conflicts].reverse() };
    assert.throws(() => normalizeActiveWars(unsorted, capturedAt), /malformed/);
    const belowThreshold = {
      ...record,
      conflicts: record.conflicts.map((row, index) => (index === 0 ? { ...row, deaths: 3 } : row)),
    };
    assert.throws(() => normalizeActiveWars(belowThreshold, capturedAt), /malformed/);
  });

  it('rejects a chokepoint pulse key that is not in the registry', async () => {
    const data = await corpusDataForRendering();
    assert.doesNotThrow(
      () => buildChokepointHubRows(data.chokepoints, data.livePulse),
      'the committed pulse must match the registry exactly',
    );
    const livePulse = structuredClone(data.livePulse);
    const [firstChokepoint] = data.chokepoints;
    livePulse.chokepoints.obsolete_strait = { ...livePulse.chokepoints[firstChokepoint.id] };

    assert.throws(
      () => buildChokepointHubRows(data.chokepoints, livePulse),
      /unexpected obsolete_strait/,
    );
    const missingPulse = structuredClone(data.livePulse);
    delete missingPulse.chokepoints[firstChokepoint.id];
    assert.throws(
      () => buildChokepointHubRows(data.chokepoints, missingPulse),
      new RegExp(`missing ${firstChokepoint.id}`),
    );
  });

  it('emits temporalCoverage only from a committed observation interval', () => {
    assert.equal(datasetTemporalCoverage('2026-05-28'), '2026-05-28');
    assert.equal(datasetTemporalCoverage('2026-01-01/2026-01-31'), '2026-01-01/2026-01-31');
    assert.equal(datasetTemporalCoverage(undefined), undefined);
    assert.equal(datasetTemporalCoverage(''), undefined);
    assert.equal(datasetTemporalCoverage('2026-08-29T00:00:00Z'), undefined);
    assert.equal(datasetTemporalCoverage('schema-edit'), undefined);
  });

  it('derives Dataset temporalCoverage from all exported observation dates', () => {
    assert.equal(
      datasetObservationCoverage([
        '2026-09-03T00:15:00.000Z',
        '2026-09-01T23:45:00.000Z',
        '2026-09-02T12:00:00.000Z',
      ]),
      '2026-09-01/2026-09-03',
    );
    assert.equal(
      datasetObservationCoverage([
        '2026-09-03T00:15:00.000Z',
        '2026-09-03T23:45:00.000Z',
      ]),
      '2026-09-03',
    );
    assert.equal(datasetObservationCoverage([]), undefined);
  });

  it('uses one observed-value contract for every numeric page family', () => {
    const cases = [
      ['country zero coverage', 50, { coverage: 0 }, false],
      ['country not-applicable zero', 0, { coverage: 1, evidenceState: 'not-applicable' }, false],
      ['country fallback midpoint', 50, { coverage: 0.3, evidenceState: 'unmonitored' }, false],
      ['country source failure score', 61, { coverage: 0.21, evidenceState: 'source-failure' }, false],
      ['country stable-absence imputed score', 88, { coverage: 0.42, evidenceState: 'stable-absence' }, false],
      ['country observed zero', 0, { coverage: 1 }, true],
      ['chokepoint observed zero', '0', { coverage: true }, true],
      ['crisis observed zero', 0, { coverage: true }, true],
      ['tool observed score', 87, { coverage: true }, true],
    ];

    for (const [label, value, evidence, expected] of cases) {
      assert.equal(hasObservedValue(value, evidence), expected, label);
    }

    // The predicate must reject the WHOLE imputation vocabulary, not an enumerated
    // subset of it. proto/worldmonitor/resilience/v1/resilience.proto documents the
    // four-class union; a class is set only when observedWeight === 0, so every
    // non-empty class means "no observation" no matter what score accompanies it.
    for (const evidenceState of ['stable-absence', 'unmonitored', 'source-failure', 'not-applicable']) {
      assert.equal(
        hasObservedValue(50, { coverage: 1, evidenceState }),
        false,
        `${evidenceState} is fully imputed and must never publish as a measured score`,
      );
    }
    assert.equal(
      hasObservedValue(50, { coverage: 1, evidenceState: 'some-future-class' }),
      false,
      'an unrecognised imputation class must fail closed, not publish',
    );
  });

  it('never ranks a withheld pillar or domain as weakest or strongest', async () => {
    const data = await corpusDataForRendering();
    const source = data.countries.find((entry) => Number.isInteger(entry.rank)
      && (entry.pillars?.length ?? 0) >= 3
      && (entry.domains?.length ?? 0) >= 6);
    assert.ok(source, 'need a ranked country with full pillar and domain detail');

    const render = (country) => renderCountryAnalysis({
      country,
      capturedAt: data.resilience.capturedAt,
      methodologyFormula: 'test-formula',
      rankedCount: 170,
    });

    // Baseline: with everything observed the published wording is unchanged.
    const baseline = render(structuredClone(source));
    assert.match(baseline.html, /is the weakest pillar at \d/);
    assert.match(baseline.html, /Top domain: /);

    // Now withhold the lowest-scoring pillar and blank out one whole domain.
    const degraded = structuredClone(source);
    const lowestPillar = [...degraded.pillars].sort((a, b) => a.score - b.score)[0];
    lowestPillar.coverage = 0;
    const lowestDomain = [...degraded.domains].sort((a, b) => a.score - b.score)[0];
    for (const dimension of lowestDomain.dimensions) dimension.imputationClass = 'unmonitored';
    const { html } = render(degraded);

    // The whole point: no claim may name an entry whose score renders as a dash.
    assert.doesNotMatch(html, /is the weakest pillar at —/, 'must not call a withheld pillar the weakest');
    assert.doesNotMatch(html, /is strongest at —/, 'must not call a withheld pillar the strongest');
    assert.doesNotMatch(html, /is the lowest of the six underlying domains at —/, 'must not call a withheld domain the lowest');
    assert.doesNotMatch(html, /Top domain: [^.]*, —\./, 'must not report a withheld domain as the top domain');
    // It still degrades to a statement, not silence.
    assert.match(html, /Pillars with an observed reading, weakest first:/);
  });

  it('dates chokepoint observations without git history', () => {
    const gitless = resolveChokepointObservation();
    assert.equal(gitless.capturedAt, '2026-04-09');
    assert.equal(gitless.volumeObservedAt, '2026-03-14');
    const newerRegistry = resolveChokepointObservation({
      registryGitLastmod: '2026-05-01',
    });
    assert.equal(newerRegistry.capturedAt, '2026-05-01');
    assert.equal(newerRegistry.volumeObservedAt, '2026-03-14');
  });

  it('rejects invalid chokepoint hub status and congestion before publication', async () => {
    const data = await corpusDataForRendering();
    const [firstChokepoint] = data.chokepoints;
    const validPulse = data.livePulse.chokepoints[firstChokepoint.id];
    assert.ok(validPulse, 'committed pulse must include the first registry chokepoint');
    assert.equal(
      buildChokepointHubRows(data.chokepoints, {
        ...data.livePulse,
        chokepoints: {
          ...data.livePulse.chokepoints,
          [firstChokepoint.id]: { ...validPulse, congestion: 'Elevated', aisSnapshotAvailable: true },
        },
      }).find((row) => row.chokepoint.id === firstChokepoint.id)?.congestion,
      'Elevated',
    );
    assert.equal(
      buildChokepointHubRows(data.chokepoints, {
        ...data.livePulse,
        chokepoints: {
          ...data.livePulse.chokepoints,
          [firstChokepoint.id]: { ...validPulse, congestion: 'Not reported', aisSnapshotAvailable: true },
        },
      }).find((row) => row.chokepoint.id === firstChokepoint.id)?.congestion,
      'Not reported',
    );
    // Construct the legacy shape explicitly. This used to pass `data.livePulse`
    // straight through and relied on the COMMITTED snapshot predating the
    // #7535 availability flags — so the moment a refresh landed, the fixture
    // stopped being legacy and the assertion inverted (#7530, and the same
    // class as #7533). Strip the flag instead of hoping the snapshot lacks it.
    const { aisSnapshotAvailable: _dropped, ...legacyPulse } = validPulse;
    assert.ok(
      !('aisSnapshotAvailable' in legacyPulse),
      'the legacy fixture must actually lack the availability flag',
    );
    assert.equal(
      buildChokepointHubRows(data.chokepoints, {
        ...data.livePulse,
        chokepoints: { ...data.livePulse.chokepoints, [firstChokepoint.id]: legacyPulse },
      }).find((row) => row.chokepoint.id === firstChokepoint.id)?.congestion,
      'Not reported',
      'legacy pulses without the AIS availability flag must fail closed',
    );

    for (const [label, pulse] of [
      ['object status', { ...validPulse, status: { label: 'Yellow' } }],
      ['numeric status', { ...validPulse, status: 42 }],
      ['unknown status', { ...validPulse, status: 'Orange' }],
      ['lowercase status', { ...validPulse, status: 'yellow' }],
      ['status below score band', { ...validPulse, disruptionScore: '70', status: 'Green' }],
      ['status above score band', { ...validPulse, disruptionScore: '5', status: 'Red' }],
      ['status in adjacent score band', { ...validPulse, disruptionScore: '19', status: 'Yellow' }],
      ['object congestion', { ...validPulse, congestion: { level: 'Normal' }, aisSnapshotAvailable: true }],
      ['numeric congestion', { ...validPulse, congestion: 3, aisSnapshotAvailable: true }],
      ['unknown congestion', { ...validPulse, congestion: 'Severe', aisSnapshotAvailable: true }],
      ['lowercase congestion', { ...validPulse, congestion: 'normal', aisSnapshotAvailable: true }],
    ]) {
      const invalidLivePulse = {
        ...data.livePulse,
        chokepoints: {
          ...data.livePulse.chokepoints,
          [firstChokepoint.id]: pulse,
        },
      };
      assert.throws(
        () => buildChokepointHubRows(data.chokepoints, invalidLivePulse),
        new RegExp(`Chokepoint hub pulse is invalid for ${firstChokepoint.id}`),
        `${label} must fail the chokepoint hub build`,
      );
    }
  });

  it('tracks every material chokepoint page input in its lastmod clock', () => {
    assert.deepEqual(CHOKEPOINT_PAGE_LASTMOD_PATHS, [
      'src/config/chokepoint-registry.ts',
      'src/config/trade-routes.ts',
      'scripts/chokepoint-page-content.mjs',
      'scripts/chokepoint-eia-baselines.mjs',
      'scripts/live-pages/related-links.mjs',
      'scripts/data/search-links/chokepoints.json',
    ]);
  });

  it('tracks every live compare-page statistic in its lastmod clock', () => {
    assert.deepEqual(COMPARISON_PAGE_LASTMOD_PATHS, [
      'scripts/build-comparison-pages.mjs',
      'scripts/comparison-page-narratives.mjs',
      'scripts/comparison-shortlist.mjs',
      'shared/product-facts.generated.json',
      'shared/product-catalog.generated.json',
      'public/.well-known/mcp/server-card.json',
      'shared/source-attribution-manifest.json',
      'src/config/chokepoint-registry.ts',
      'scripts/data/related-reading.json',
    ]);
  });

  it('folds every JSON file the shortlist module reads into the compare lastmod clock', () => {
    const source = readFileSync(join(repoRoot, 'scripts/comparison-shortlist.mjs'), 'utf8');
    const reads = [...source.matchAll(/readRepoJson\('([^']+)'\)/g)].map(([, path]) => path);
    assert.ok(reads.length >= 2, 'expected the shortlist module to read the product facts and catalog');
    for (const path of reads) {
      assert.ok(COMPARISON_PAGE_LASTMOD_PATHS.includes(path), `${path} feeds the shortlist page but not its lastmod`);
    }
  });

  // laterDate is imported rather than re-implemented, so the family-clock
  // assertions below share one implementation with the builder. These literal
  // cases are what keeps that from being circular: a regression in laterDate
  // itself fails here, before it can agree with itself elsewhere.
  it('folds a set of dates to the latest valid one', () => {
    assert.equal(laterDate('2026-01-02', '2026-03-04', '2026-02-03'), '2026-03-04');
    assert.equal(laterDate('2026-03-04', '2026-01-02'), '2026-03-04');
    assert.equal(laterDate('2026-01-02', null, undefined), '2026-01-02');
    assert.equal(laterDate('2026-01-02', 'not-a-date', '2026-01-02T05:00:00Z'), '2026-01-02');
    assert.equal(laterDate('2026-01-02', '2026-01-02'), '2026-01-02');
    assert.equal(laterDate(null, undefined, ''), null);
    assert.equal(laterDate(), null);
  });

  it('advances comparison lastmod when the attribution manifest is newer than the generator', () => {
    assert.equal(
      comparisonPageLastmod({
        contentVersion: '2026-01-02',
        pathLastmods: ['2026-02-03', '2026-03-04', '2026-01-02'],
      }),
      '2026-03-04',
    );
  });

  it('selects a stale committed pulse for builds but rejects it for publishing', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'wm-pulse-resolve-'));
    try {
      const snapshotDir = join(fixtureRoot, 'docs', 'snapshots');
      mkdirSync(snapshotDir, { recursive: true });
      const latest = '2026-01-12';
      const sections = {
        countries: [], chokepoints: [], crises: [], signalConvergence: {},
      };
      for (const capturedAt of ['2026-01-05', latest, '2026-01-09']) {
        writeFileSync(
          join(snapshotDir, `crawlable-live-pulse-${capturedAt}.json`),
          JSON.stringify({ capturedAt, ...sections }),
        );
      }
      assert.equal(
        resolveLatestLivePulseSnapshotPath(fixtureRoot),
        join('docs', 'snapshots', `crawlable-live-pulse-${latest}.json`),
        'the resolver must pick the highest-dated snapshot, not the first or last written',
      );
      const freshnessCheck = join(repoRoot, 'scripts/check-crawlable-live-pulse.mjs');
      const check = () => execFileSync(process.execPath, [freshnessCheck], {
        cwd: fixtureRoot, encoding: 'utf8', stdio: 'pipe',
      });
      assert.throws(check, {
        status: 1,
        stderr: new RegExp(`${latest}\\.json is \\d+ days old \\(max 10\\)`),
      });

      const today = new Date().toISOString().slice(0, 10);
      writeFileSync(
        join(snapshotDir, `crawlable-live-pulse-${today}.json`),
        JSON.stringify({ capturedAt: today, ...sections }),
      );
      assert.match(check(), /Live-pulse snapshot is fresh/);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  // Release-tag publishes pin the reference date to the tagged commit, so a
  // tag published days after it was cut is judged by the snapshot it carried
  // at release time (v2.11.9 failed both Docker publishes on this).
  it('measures pulse age against SNAPSHOT_FRESHNESS_AS_OF when the workflow pins it', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'wm-pulse-as-of-'));
    try {
      const snapshotDir = join(fixtureRoot, 'docs', 'snapshots');
      mkdirSync(snapshotDir, { recursive: true });
      writeFileSync(
        join(snapshotDir, 'crawlable-live-pulse-2026-01-12.json'),
        JSON.stringify({
          capturedAt: '2026-01-12', countries: [], chokepoints: [], crises: [], signalConvergence: {},
        }),
      );
      const check = (asOf) => execFileSync(
        process.execPath,
        [join(repoRoot, 'scripts/check-crawlable-live-pulse.mjs')],
        { cwd: fixtureRoot, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, SNAPSHOT_FRESHNESS_AS_OF: asOf } },
      );
      assert.match(check('2026-01-14'), /Live-pulse snapshot is fresh/);
      assert.throws(() => check('2026-01-23'), {
        status: 1,
        stderr: /2026-01-12\.json is 11 days old \(max 10\) as of 2026-01-23/,
      });
      for (const invalid of ['soon', '2026-13-01', '2026-01-14T00:00:00Z']) {
        assert.throws(() => check(invalid), { status: 1, stderr: /SNAPSHOT_FRESHNESS_AS_OF/ });
      }
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  // The refresh cron and the staleness ceiling are one contract. The ceiling
  // was 45 days against a monthly cron, which let pages headed "Approx.
  // 24-hour movement" ship on data up to six weeks old (#7530). Assert the two
  // still agree so relaxing one alone cannot silently reopen that gap, and that
  // the branch key advances as fast as the schedule does — a month-keyed branch
  // under a weekly cron would find week 1's PR and skip weeks 2-4.
  it('keeps the pulse staleness ceiling within reach of the refresh cron', () => {
    const workflow = readFileSync(
      resolve(repoRoot, '.github/workflows/crawlable-pulse-refresh.yml'),
      'utf8',
    );
    const cron = workflow.match(/^\s*- cron: '([^']+)'/m)?.[1];
    assert.ok(cron, 'the pulse refresh workflow must declare a cron schedule');

    const [, , dayOfMonth, month, dayOfWeek] = cron.split(/\s+/);
    let cadenceDays;
    if (dayOfMonth === '*' && month === '*' && dayOfWeek !== '*') cadenceDays = 7;
    else if (dayOfMonth !== '*' && month === '*') cadenceDays = 31;
    else if (dayOfMonth === '*' && month === '*' && dayOfWeek === '*') cadenceDays = 1;
    else assert.fail(`unrecognised pulse refresh cadence: ${cron}`);

    assert.ok(
      MAX_LIVE_PULSE_SNAPSHOT_AGE_DAYS > cadenceDays,
      `the ${MAX_LIVE_PULSE_SNAPSHOT_AGE_DAYS}-day ceiling must exceed the ${cadenceDays}-day refresh cadence, or a healthy refresh cycle blocks publishing`,
    );
    assert.ok(
      MAX_LIVE_PULSE_SNAPSHOT_AGE_DAYS <= cadenceDays * 2,
      `the ${MAX_LIVE_PULSE_SNAPSHOT_AGE_DAYS}-day ceiling tolerates more than two missed ${cadenceDays}-day refreshes; pages advertising 24-hour movement would ship on data that old`,
    );

    if (cadenceDays <= 7) {
      assert.match(
        workflow,
        /period=\$\(date -u \+%G-W%V\)/,
        'a weekly-or-faster cron needs a branch key that advances weekly; a %Y-%m key makes runs 2-4 of a month no-op',
      );
    }
  });

  // The 10-day freeze ceiling is a pipeline fuse. Pages that still say
  // "approximately 24 hours" need a tighter claim fuse: a three-day-old
  // reading is inside the freeze bound and still a false recency claim (#8072).
  it('does not let a 24-hour recency claim outlive a two-day-old pulse', () => {
    assert.equal(MAX_TWENTY_FOUR_HOUR_MOVEMENT_CLAIM_AGE_DAYS, 2);
    assert.ok(
      MAX_TWENTY_FOUR_HOUR_MOVEMENT_CLAIM_AGE_DAYS < MAX_LIVE_PULSE_SNAPSHOT_AGE_DAYS,
      'the recency-claim fuse must be stricter than the freeze-job ceiling',
    );
    assert.equal(livePulseMovementClaim(1).recencyOk, true);
    assert.equal(livePulseMovementClaim(2).recencyOk, true);
    assert.equal(livePulseMovementClaim(2.01).recencyOk, false);
    assert.equal(livePulseMovementClaim(1).intervalPhrase, 'over approximately 24 hours');
    assert.equal(livePulseMovementClaim(3).intervalPhrase, 'over a 24-hour comparison window');
    assert.equal(livePulseMovementClaim(1).metricLabel, 'Approx. 24-hour movement');
    assert.equal(livePulseMovementClaim(3).metricLabel, '24-hour comparison-window movement');
    assert.equal(livePulseMovementClaim(1).propertyName, 'Approximate 24-hour movement');
    assert.equal(livePulseMovementClaim(3).propertyName, '24-hour comparison-window movement');

    assert.doesNotThrow(() => assertLivePulseMovementClaim(
      'up 4 points over approximately 24 hours, as of Sep 11, 2026',
      { pagePath: '/countries/iran/', ageDays: 1 },
    ));
    assert.throws(
      () => assertLivePulseMovementClaim(
        "Iran's Country Instability Index is 73/100 · High, up 4 points over approximately 24 hours, as of Sep 9, 2026, 6:37 AM UTC.",
        { pagePath: '/countries/iran/', ageDays: 3 },
      ),
      /\/countries\/iran\/ claims "over approximately 24 hours"/,
    );
    assert.doesNotThrow(() => assertLivePulseMovementClaim(
      "Iran's Country Instability Index is 73/100 · High, up 4 points over a 24-hour comparison window, as of Sep 9, 2026, 6:37 AM UTC.",
      { pagePath: '/countries/iran/', ageDays: 3 },
    ));
    assert.doesNotThrow(() => assertLivePulseMovementClaim(
      'See current scores, available 24-hour comparison-window movement, severity levels.',
      { pagePath: '/country-instability-index/', ageDays: 3 },
    ));
    assert.throws(
      () => assertLivePulseMovementClaim(
        'See current scores, available 24-hour movement, severity levels.',
        { pagePath: '/country-instability-index/', ageDays: 3 },
      ),
      /available 24-hour movement/,
    );
  });

  it('publishes CII movement and reference copy in reader terms', async () => {
    const data = await corpusDataForRendering();
    const capturedAtMs = Date.parse(`${data.livePulse.capturedAt}T00:00:00Z`);
    const now = capturedAtMs + 86_400_000;
    const egypt = data.countries.find((country) => country.code === 'EG');
    assert.ok(egypt, 'Egypt must be in the country corpus');
    const readerText = (html) => html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\b[^>]*>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&middot;/g, '·')
      .replace(/&#39;|&#x27;/g, "'")
      .replace(/\s+/g, ' ');
    const metaDescription = (html) => html.match(/<meta name="description" content="([^"]*)">/)?.[1] ?? '';
    const renderWithTrend = (trend) => {
      const livePulse = structuredClone(data.livePulse);
      livePulse.countries.EG.trend = trend;
      const ranking = buildCiiRankingEntries(data.countries, livePulse, { now });
      const html = renderCountryPage({
        country: egypt,
        baseUrl: 'https://www.worldmonitor.app',
        capturedAt: data.resilience.capturedAt,
        lastmod: data.lastmod.countries,
        methodologyFormula: data.resilience.methodologyFormula || 'unknown',
        rankedCount: data.countries.filter((country) => country.rank != null).length,
        snapshotNote: data.resilience.snapshotNote,
        snapshotPath: data.sources.resilienceSnapshot,
        bbox: data.countryBboxByCode.get('EG') || null,
        livePulse,
        ciiEntry: ranking.byCode.get('EG'),
        now,
      });
      return { html, text: readerText(html), meta: metaDescription(html) };
    };

    const falling = renderWithTrend('Falling -2');
    assert.match(falling.text, /Egypt's Country Instability Index is \d+\/100 · \w+ , down 2 points over approximately 24 hours, as of /);
    assert.match(falling.html, /data-live-trend>Falling -2<\/strong>/);

    // A measured zero reads as a fact, not as "stable or unavailable".
    const unchanged = renderWithTrend('Unchanged');
    assert.match(unchanged.text, /Egypt's Country Instability Index is \d+\/100 · \w+ , unchanged over approximately 24 hours, as of /);
    assert.match(unchanged.html, /data-live-trend>Unchanged<\/strong>/);
    assert.match(unchanged.meta, /and is unchanged over approximately 24 hours/);

    // No earlier reading: the header drops the movement clause entirely.
    const noPrior = renderWithTrend('No earlier reading');
    assert.match(noPrior.text, /Egypt's Country Instability Index is \d+\/100 · \w+ , as of /);
    assert.match(noPrior.html, /data-live-trend>No earlier reading<\/strong>/);
    assert.match(noPrior.meta, /with 24-hour movement unchanged or not yet measured/);

    // Legacy snapshots conflated both cases, so they support no movement claim.
    const legacy = renderWithTrend('Stable or unavailable');
    assert.match(legacy.text, /Egypt's Country Instability Index is \d+\/100 · \w+ , as of /);
    assert.match(legacy.html, /data-live-trend>Unavailable<\/strong>/);

    for (const { html, text, meta } of [falling, unchanged, noPrior, legacy]) {
      assert.doesNotMatch(`${text} ${meta}`, /stable or unavailable/i);
      assert.doesNotMatch(text, /API result/);
      assert.doesNotMatch(text, /crawlable crisis|registry boundary/);
      assert.doesNotMatch(text, /docs\/snapshots\//);
      assert.doesNotMatch(text, /; method /);
      assert.ok(
        !text.includes(data.resilience.methodologyFormula),
        'the scoring formula id is machine metadata, not reader prose',
      );
      assert.match(text, /World Monitor reference pages\. Dated snapshots are published here; live readings are labelled separately\./);
      assert.match(text, /Enable JavaScript to load the live reading\./);
      assert.match(text, /Egypt has no dedicated crisis tracker; the \d+ trackers cover selected crises\. That is a coverage limit, not a statement about risk\./);
      assert.match(text, /Scores come from the \w+ \d{1,2}, \d{4} snapshot\. /);
      assert.match(text, /Source: World Monitor Country Resilience Index snapshot, \w+ \d{1,2}, \d{4}\./);
      // Peers are ordered by rank distance, so each carries its rank.
      assert.match(text, /Nearest ranked peers: .*?\(#\d+, \d+(?:\.\d+)?\)/);
      // The machine-readable source path stays on the element for auditors.
      assert.ok(html.includes(`data-snapshot-source="${data.sources.resilienceSnapshot}"`));
    }
  });

  it('rewrites the CII lede with the live reading the card shows (#11893)', async () => {
    const data = await corpusDataForRendering();
    const japan = data.countries.find((country) => country.code === 'JP');
    assert.ok(japan, 'Japan must be in the country corpus');
    const now = Date.parse(`${data.livePulse.capturedAt}T00:00:00Z`) + 86_400_000;
    const livePulse = structuredClone(data.livePulse);
    Object.assign(livePulse.countries.JP, { partial: false, score: '7', band: 'Low', trend: 'Rising +1' });
    const ranking = buildCiiRankingEntries(data.countries, livePulse, { now });
    const html = renderCountryPage({
      country: japan,
      baseUrl: 'https://www.worldmonitor.app',
      capturedAt: data.resilience.capturedAt,
      lastmod: data.lastmod.countries,
      methodologyFormula: data.resilience.methodologyFormula || 'unknown',
      rankedCount: data.countries.filter((country) => country.rank != null).length,
      snapshotNote: data.resilience.snapshotNote,
      snapshotPath: data.sources.resilienceSnapshot,
      bbox: data.countryBboxByCode.get('JP') || null,
      livePulse,
      ciiEntry: ranking.byCode.get('JP'),
      now,
    });
    const window = new Window({ url: 'https://www.worldmonitor.app/countries/japan/' });
    const { document } = window;
    document.body.innerHTML = html.match(/<body[^>]*>([\s\S]*)<\/body>/)[1];
    const lede = () => document.querySelector('.lede').textContent.replace(/\s+/g, ' ');
    assert.match(lede(), /^Japan's Country Instability Index is 7\/100 · Low, up 1 point over approximately 24 hours, as of /);

    const computedAt = now + 3_600_000;
    const previousSessionStorage = globalThis.sessionStorage;
    const stored = new Map();
    globalThis.sessionStorage = {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, value),
      removeItem: (key) => stored.delete(key),
    };
    const originalFetch = globalThis.fetch;
    const originalNow = Date.now;
    Date.now = () => computedAt + 60_000;
    globalThis.fetch = async (url) => ({
      ok: true,
      status: 200,
      json: async () => (String(url).includes('get-country-risk')
        ? {
          advisoryLevel: 'normal',
          sanctionsCount: 23,
          fetchedAt: computedAt,
          cii: { combinedScore: 23, dynamicScore: -2, trend: 'TREND_DIRECTION_FALLING', computedAt, methodologyVersion: 'v14' },
        }
        : { exp: Date.now() + 3_600_000 }),
    });
    try {
      await loadCountryRisk(document.querySelector('[data-live-country-risk]'));
    } finally {
      globalThis.fetch = originalFetch;
      Date.now = originalNow;
      if (previousSessionStorage === undefined) delete globalThis.sessionStorage;
      else globalThis.sessionStorage = previousSessionStorage;
    }

    assert.equal(document.querySelector('[data-live-score]').textContent, '23');
    assert.match(lede(), /^Japan's Country Instability Index is 23\/100 · Low, down 2 points over approximately 24 hours, as of \w{3} \d{1,2}, \d{4}, \d{1,2}:\d{2} [AP]M UTC\.$/);
    assert.equal(document.querySelector('.lede time').getAttribute('datetime'), new Date(computedAt).toISOString());
  });

  it('derives CII movement copy from live-pulse snapshot age', async () => {
    const data = await corpusDataForRendering();
    const capturedAtMs = Date.parse(`${data.livePulse.capturedAt}T00:00:00Z`);
    assert.ok(Number.isFinite(capturedAtMs), 'loaded pulse must have a capturedAt date');

    const staleRanking = buildCiiRankingEntries(data.countries, data.livePulse, {
      now: capturedAtMs + 3.5 * 86_400_000,
    });
    assert.equal(staleRanking.movementClaim.recencyOk, false);
    const staleMoving = staleRanking.entries.find((entry) => typeof entry.change24h === 'number');
    assert.ok(staleMoving, 'expected a CII country with numeric movement');
    assert.match(staleMoving.movementText, /over a 24-hour comparison window/);
    assert.doesNotMatch(staleMoving.movementText, /approximately 24 hours/);

    const freshRanking = buildCiiRankingEntries(data.countries, data.livePulse, {
      now: capturedAtMs + 86_400_000,
    });
    assert.equal(freshRanking.movementClaim.recencyOk, true);
    const freshMoving = freshRanking.entries.find((entry) => typeof entry.change24h === 'number');
    assert.ok(freshMoving, 'expected a CII country with numeric movement');
    assert.match(freshMoving.movementText, /over approximately 24 hours/);

    const staleCountry = data.countries.find((country) => country.code === staleMoving.code);
    const stalePage = renderCountryPage({
      country: staleCountry,
      baseUrl: 'https://www.worldmonitor.app',
      capturedAt: data.resilience.capturedAt,
      lastmod: data.lastmod.countries,
      methodologyFormula: data.resilience.methodologyFormula || 'unknown',
      rankedCount: data.countries.filter((country) => country.rank != null).length,
      snapshotNote: data.resilience.snapshotNote,
      snapshotPath: data.sources.resilienceSnapshot,
      bbox: data.countryBboxByCode.get(staleCountry.code) || null,
      livePulse: data.livePulse,
      ciiEntry: staleMoving,
    });
    assert.doesNotMatch(stalePage, /approximately 24 hours/);
    assert.doesNotMatch(stalePage, /Approx\. 24-hour movement/);
    assert.match(stalePage, /over a 24-hour comparison window/);
    assert.match(stalePage, /24-hour comparison-window movement/);
    assert.doesNotThrow(() => assertLivePulseMovementClaim(stalePage, {
      pagePath: `/countries/${staleCountry.slug}/`,
      ageDays: staleMoving.ageDays,
    }));

    const freshLastmod = livePulseMovementClaimLastmod(
      data.livePulse.capturedAt,
      capturedAtMs + 86_400_000,
    );
    const staleLastmod = livePulseMovementClaimLastmod(
      data.livePulse.capturedAt,
      capturedAtMs + 3.5 * 86_400_000,
    );
    assert.equal(freshLastmod, null);
    assert.equal(
      staleLastmod,
      new Date(capturedAtMs + MAX_TWENTY_FOUR_HOUR_MOVEMENT_CLAIM_AGE_DAYS * 86_400_000)
        .toISOString()
        .slice(0, 10),
    );
    const freshClock = await loadCorpusData({
      rootDir: repoRoot,
      now: capturedAtMs + 86_400_000,
    });
    const staleClock = await loadCorpusData({
      rootDir: repoRoot,
      now: capturedAtMs + 3.5 * 86_400_000,
    });
    assert.ok(
      laterDate(staleClock.lastmod.ciiCountries, staleLastmod) === staleClock.lastmod.ciiCountries,
      'expired recency copy must fold the transition date into the CII lastmod clock',
    );
    assert.ok(
      staleClock.lastmod.ciiCountries >= freshClock.lastmod.ciiCountries,
      'a rebuild after the two-day boundary must not advertise an earlier CII lastmod',
    );
  });

  it('requires the API key before freezing the crawlable pulse', () => {
    const workflow = readFileSync(
      resolve(repoRoot, '.github/workflows/crawlable-pulse-refresh.yml'),
      'utf8',
    );
    const guardIndex = workflow.indexOf('- name: Require WorldMonitor API key');
    const freezeIndex = workflow.indexOf('- name: Freeze the current pulse');
    assert.ok(guardIndex >= 0, 'the pulse refresh workflow must guard its required API key');
    assert.ok(freezeIndex > guardIndex, 'the required-key guard must run before the freeze command');
    const guardStep = workflow.slice(guardIndex, freezeIndex);
    assert.match(guardStep, /WORLDMONITOR_API_KEY: \$\{\{ secrets\.WORLDMONITOR_API_KEY \}\}/);
    assert.match(
      guardStep,
      /if \[ -z "\$\{WORLDMONITOR_API_KEY:-\}" \]; then[\s\S]*?exit 1[\s\S]*?fi/,
      'an empty WORLDMONITOR_API_KEY must fail the workflow before the freeze',
    );
  });

  // The corpus fixture has no untruncated unranked country, so the "omit the
  // note when nothing is omitted" branch is unobservable end-to-end. Pin it
  // directly: a note that appears when nothing is hidden would tell a reader
  // evidence is missing when it is not.
  it('describes the inventory scope only when rows are actually omitted', () => {
    const country = (coverages) => ({
      domains: [{ id: 'd', dimensions: coverages.map((coverage, index) => ({ id: `dim${index}`, coverage })) }],
    });

    assert.equal(describeInventoryScope(country([0.2, 0.4, 0.9])), null, 'nothing omitted');
    assert.equal(
      describeInventoryScope(country([0.2, 0.4, 1, 1])),
      'Showing 2 of 4 active dimensions, weakest evidence first; 2 more at full coverage.',
    );
  });

  it('advances the sources lastmod when the shared page template changes', () => {
    const baseline = sourcePageLastmod({
      manifestLastmod: '2026-08-10',
      rendererLastmod: '2026-08-11',
      sharedTemplateLastmod: '2026-08-12',
      generatorContentVersion: '2026-08-09',
      pageContentVersion: '2026-08-08',
    });
    const afterTemplateChange = sourcePageLastmod({
      manifestLastmod: '2026-08-10',
      rendererLastmod: '2026-08-11',
      sharedTemplateLastmod: '2026-08-13',
      generatorContentVersion: '2026-08-09',
      pageContentVersion: '2026-08-08',
    });
    assert.equal(baseline, '2026-08-12');
    assert.equal(afterTemplateChange, '2026-08-13');
  });

  it('advances the sources lastmod for every catalog identity input', () => {
    assert.deepEqual(SOURCE_CATALOG_LASTMOD_PATHS, [
      'scripts/crawlable-sources-search.mjs',
      'scripts/source-catalog-identity.mjs',
      'shared/source-geography.json',
      'scripts/shared/publisher-families.js',
      'scripts/shared/publisher-name.js',
      'scripts/shared/crawlable-crises.json',
      'scripts/shared/news-catalog.json',
    ]);
    for (let index = 0; index < SOURCE_CATALOG_LASTMOD_PATHS.length; index += 1) {
      const catalogInputLastmods = SOURCE_CATALOG_LASTMOD_PATHS.map(() => '2026-08-10');
      catalogInputLastmods[index] = '2026-08-13';
      assert.equal(
        sourcePageLastmod({
          manifestLastmod: '2026-08-10',
          rendererLastmod: '2026-08-11',
          originLastmod: '2026-08-09',
          catalogInputLastmods,
          sharedTemplateLastmod: '2026-08-12',
          generatorContentVersion: '2026-08-09',
          pageContentVersion: '2026-08-08',
        }),
        '2026-08-13',
        `${SOURCE_CATALOG_LASTMOD_PATHS[index]} must advance the sources lastmod`,
      );
    }
  });

  // #6492 added public/sources/ to GENERATED_DIRS and not to .gitignore, so
  // every built worktree carried it as untracked noise. Nothing tied the two
  // lists together, so the next directory added would repeat it.
  it('gitignores every directory the build deletes and rewrites', () => {
    const ignored = new Set(
      readFileSync(join(repoRoot, '.gitignore'), 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#')),
    );
    for (const dir of GENERATED_DIRS) {
      // 'reference/changelog' is covered by the broader 'public/reference/'.
      const [topLevel] = dir.split('/');
      assert.ok(
        ignored.has(`public/${topLevel}/`),
        `public/${topLevel}/ is missing from .gitignore — the build rewrites it every run, so it must not be tracked`,
      );
    }
  });

  it('keeps future long source names inside the meta-description boundary', () => {
    const descriptions = new Set();
    for (let length = 1; length <= 100; length += 1) {
      const cases = [
        {
          name: 'A'.repeat(length),
          description: countryMetaDescription({
            name: 'A'.repeat(length),
            rank: 999_999,
            rankedCount: 999_999,
          }),
        },
        {
          name: 'B'.repeat(length),
          description: countryMetaDescription({
            name: 'B'.repeat(length),
            rank: null,
            rankedCount: 999_999,
            lowConfidence: true,
          }),
        },
        {
          name: 'D'.repeat(length),
          description: countryMetaDescription({
            name: 'D'.repeat(length),
            rank: null,
            rankedCount: 999_999,
            lowConfidence: false,
          }),
        },
        {
          name: 'C'.repeat(length),
          description: chokepointMetaDescription('C'.repeat(length)),
        },
      ];

      for (const { name, description } of cases) {
        assert.ok(description.length >= 155 && description.length <= 160);
        assert.ok(description.startsWith(name), 'fallback must retain the page-specific name');
        assert.match(description, /\.$/, 'fallback must remain a complete sentence');
        assert.ok(!descriptions.has(description), 'boundary descriptions must remain unique');
        descriptions.add(description);
      }
    }
  });

  it('does not treat a shallow boundary commit as a source update', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'wm-corpus-shallow-'));
    const sourceRoot = join(tempRoot, 'source');
    const shallowRoot = join(tempRoot, 'shallow');
    const gitEnv = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
    );
    try {
      mkdirSync(sourceRoot);
      execFileSync('git', ['init', '--initial-branch=main'], { cwd: sourceRoot, env: gitEnv });
      execFileSync(
        'git',
        ['config', 'user.email', 'corpus-test@worldmonitor.app'],
        { cwd: sourceRoot, env: gitEnv },
      );
      execFileSync(
        'git',
        ['config', 'user.name', 'Corpus Test'],
        { cwd: sourceRoot, env: gitEnv },
      );

      writeFileSync(join(sourceRoot, 'material.txt'), 'material version one\n');
      execFileSync('git', ['add', 'material.txt'], { cwd: sourceRoot, env: gitEnv });
      execFileSync('git', ['commit', '-m', 'add material'], {
        cwd: sourceRoot,
        env: {
          ...gitEnv,
          GIT_AUTHOR_DATE: '2026-06-01T00:00:00Z',
          GIT_COMMITTER_DATE: '2026-06-01T00:00:00Z',
        },
      });

      writeFileSync(join(sourceRoot, 'unrelated.txt'), 'release-only change\n');
      execFileSync('git', ['add', 'unrelated.txt'], { cwd: sourceRoot, env: gitEnv });
      execFileSync('git', ['commit', '-m', 'release change'], {
        cwd: sourceRoot,
        env: {
          ...gitEnv,
          GIT_AUTHOR_DATE: '2026-07-28T00:00:00Z',
          GIT_COMMITTER_DATE: '2026-07-28T00:00:00Z',
        },
      });

      execFileSync(
        'git',
        ['clone', '--depth', '1', pathToFileURL(sourceRoot).href, shallowRoot],
        { env: gitEnv },
      );
      assert.equal(
        execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
          cwd: shallowRoot,
          encoding: 'utf8',
          env: gitEnv,
        }).trim(),
        'true',
      );
      assert.equal(gitFileLastmod(shallowRoot, 'material.txt'), null);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  // #7980: schema `author` is the machine half of attribution. A Google quality
  // rater and a human reader see the page, so every generated page also renders
  // who stands behind the number. The byline lives in the shared page shell, not
  // in each body, so a `footerBody` override cannot drop it — assert it on the
  // families that do override, plus the whole corpus.
  // A free reader must not follow a page to a Pro-only tool unwarned (#11892).
  it('labels every MCP tool a page names with its registry access tier', async () => {
    const { outDir } = await defaultCorpusBuild();
    const coveragePage = `${COVERAGE_PAGE_PATH.replace(/^\/|\/$/g, '')}/index.html`;
    const pages = readdirSync(outDir, { recursive: true })
      .map(String)
      .filter((path) => path.endsWith('.html') && path !== coveragePage);
    const unlabeled = [];
    for (const page of pages) {
      const html = read(outDir, page);
      for (const tool of TOOL_REGISTRY) {
        const label = TOOL_ACCESS_LABEL[toolAccess(tool)];
        for (const match of html.matchAll(new RegExp(`<code>${tool.name}</code>(.{0,${label.length + 3}})`, 'g'))) {
          if (!match[1].startsWith(` (${label})`)) unlabeled.push(`${page}: ${tool.name}`);
        }
      }
    }
    assert.deepEqual(unlabeled, []);
    assert.match(read(outDir, 'tools/live-military-flights/index.html'), /get_global_air_activity MCP tool \(Pro or API plan\)/);
  });

  it('renders a maintainer byline on every generated page (#7980)', async () => {
    const { outDir } = await defaultCorpusBuild();
    const pages = readdirSync(outDir, { recursive: true })
      .map(String)
      .filter((path) => path.endsWith('.html'));
    assert.ok(pages.length > 200, `expected the full corpus, saw ${pages.length} pages`);
    for (const page of pages) {
      const html = read(outDir, page);
      assert.match(html, /<p class="byline">/, `${page} must render a byline`);
      assert.match(html, /World Monitor research team/, `${page} must name who maintains it`);
      assert.match(html, /href="\/docs\/corrections"/, `${page} byline must link the corrections log`);
      // #8603: /docs is a 307 to /docs/documentation, so the byline must name
      // a 200 methodology page instead of the docs root.
      assert.match(html, /href="\/docs\/algorithms"/, `${page} byline must link a 200 methodology page`);
      assert.doesNotMatch(html, /href="\/docs"/, `${page} must not link the /docs redirect`);
    }
    // The families that pass their own footerBody still carry it.
    for (const page of ['use-cases/index.html', 'compare/index.html', 'sources/index.html']) {
      assert.match(read(outDir, page), /<p class="byline">/, page);
    }
    // The CII hub is the page the issue named: a published 0-100 score.
    assert.match(read(outDir, 'country-instability-index/index.html'), /<p class="byline">/);
  });

  it('names tracker and reference sources in reader terms, keeping repo paths as provenance attributes', async () => {
    const { outDir } = await defaultCorpusBuild();
    const visibleText = (html) => html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\b[^>]*>/gi, ' ')
      .replace(/<[^>]+>/g, ' ');
    for (const [page, expected] of [
      ['chokepoints/index.html', /Sources: World Monitor weekly pulse snapshot and World Monitor chokepoint registry/],
      ['chokepoints/index.html', /Baseline source: U\.S\. EIA World Oil Transit Chokepoints \(2023\)/],
      ['crises/index.html', /Scope source:\s+World Monitor crisis registry/],
      ['chokepoints/strait-of-hormuz/index.html', /World Monitor chokepoint registry and trade-route reference/],
      ['crises/red-sea-security/index.html', /World Monitor weekly pulse snapshot/],
      ['tools/signal-convergence/index.html', /World Monitor weekly pulse snapshot/],
    ]) {
      const html = read(outDir, page);
      const text = visibleText(html);
      assert.doesNotMatch(text, /docs\/snapshots\/|src\/config\/|crawlable-live-pulse|shared\/[\w-]+\.json|scripts\/[\w-]+\.mjs/, `${page} shows a repository path to readers`);
      assert.match(text, expected, `${page} names its source in reader terms`);
      assert.match(html, /data-snapshot-source="(?:docs\/snapshots\/|src\/config\/|shared\/|scripts\/)[^"]+"/, `${page} keeps the repo path as provenance`);
    }
    const repoPath = /docs\/[\w./-]+|CHANGELOG\.md/;
    for (const [page, expected, provenance] of [
      ['accuracy/index.html', /Source: World Monitor forecast scorecard snapshot/, /data-snapshot-source="docs\/snapshots\/[^"]+"/],
      ['research/strait-of-hormuz-transit-report-2026-07/index.html', /Snapshot: World Monitor chokepoint transit snapshot, retrieved \d{4}-\d{2}-\d{2}\./, /data-snapshot-source="docs\/snapshots\/[^"]+"/],
      ['tools/signal-convergence/index.html', /Cited from the\s+Geographic Convergence Detection methodology/, /data-snapshot-source="docs\/geographic-convergence\.mdx"/],
      ['reference/changelog/index.html', /Source: World Monitor release notes/, /data-snapshot-source="CHANGELOG\.md"/],
    ]) {
      const html = read(outDir, page);
      // Release notes legitimately name repository files, so judge only the
      // page's own framing: the lede and every source line.
      const framing = [...html.matchAll(/<p class="(?:lede|source)"[^>]*>[\s\S]*?<\/p>/g)]
        .map((match) => visibleText(match[0])).join(' ');
      assert.doesNotMatch(framing, repoPath, `${page} shows a repository path to readers`);
      assert.match(framing, expected, `${page} names its source in reader terms`);
      assert.match(html, provenance, `${page} keeps the repo path as provenance`);
    }
  });

  it('builds a non-trivial static corpus with canonical raw HTML pages', async () => {
    const { outDir, manifest } = await defaultCorpusBuild();
    // A plain block keeps the body's indentation, and its blame, unchanged.
    {
      const clock = await loadCorpusData({ rootDir: repoRoot });
      const countriesLastmod = clock.lastmod.countries;
      const ciiCountriesLastmod = clock.lastmod.ciiCountries;
      const ciiIndexLastmod = clock.lastmod.countryInstabilityIndex;

      assert.equal(manifest.sections.countries.count, 196);
      assert.equal(manifest.sections.countryInstabilityIndex.count, 1);
      assert.equal(manifest.sections.chokepoints.count, 13);
      // Derived, not frozen: a frozen count is exactly the drift #7656 removed from
      // the seeder, where a hand-maintained copy of this registry silently diverged.
      assert.equal(
        manifest.sections.crises.count,
        JSON.parse(read(repoRoot, 'scripts/shared/crawlable-crises.json')).length,
      );
      // The three live tools, the two answer pages (military flights, free
      // OSINT tool) and the topic pages.
      assert.equal(manifest.sections.tools.count, 5 + LIVE_TOPIC_PAGES.length);
      assert.equal(manifest.sections.research.count, 1);
      assert.equal(manifest.sections.useCases.count, 12);
      assert.equal(manifest.sections.accuracy.count, 1);
      assert.equal(manifest.sections.situation.count, 1);
      assert.equal(manifest.sections.situation.index, '/monitor-the-situation/');
  assert.equal(manifest.sections.comparisons.count, 22);
      assert.equal(manifest.sections.sources.count, manifest.sections.sources.routes.length + 1);
      assert.ok(manifest.sections.sources.routes.length > 1);
      assert.equal(manifest.generatorContentVersion, '2026-09-01');
      const sitemapEntries = buildSitemapEntries({
        repoRoot,
        publicDir: outDir,
        existingSitemapSource: '',
        resolveMaterialLastmod: () => '2026-07-28',
        // Real current date: a pinned 'today' silently expires the moment any
        // material source is committed after it (this fixture went stale on
        // 2026-07-28 and failed every PR touching a corpus-backing file).
        today: new Date().toISOString().slice(0, 10),
      });
      const corpusLocations = new Set(
        sitemapEntries
          .filter((entry) => entry.family === 'content-corpus')
          .map((entry) => new URL(entry.loc).pathname),
      );
      assert.ok(corpusLocations.has('/sources/'), 'root sitemap must publish the sources catalog');
      for (const route of manifest.sections.sources.routes) {
        assert.ok(corpusLocations.has(route), `${route} must be published in the sitemap`);
      }
      const manifestLocations = new Set([
        manifest.sections.countries.index,
        ...manifest.sections.countries.routes,
        manifest.sections.countryInstabilityIndex.index,
        ...manifest.sections.countryInstabilityIndex.routes,
        manifest.sections.chokepoints.index,
        ...manifest.sections.chokepoints.routes,
        manifest.sections.crises.index,
        ...manifest.sections.crises.routes,
        manifest.sections.howManyWars.index,
        manifest.sections.tools.index,
        ...manifest.sections.tools.routes,
        manifest.sections.research.index,
        ...manifest.sections.research.routes,
        manifest.sections.useCases.index,
        ...manifest.sections.useCases.routes,
        manifest.sections.coverage.index,
        ...manifest.sections.coverage.routes,
        manifest.sections.accuracy.index,
        ...manifest.sections.accuracy.routes,
        manifest.sections.situation.index,
        ...manifest.sections.situation.routes,
        manifest.sections.comparisons.index,
        ...manifest.sections.comparisons.routes,
        manifest.sections.changelog.index,
        ...manifest.sections.changelog.routes,
        manifest.sections.sources.index,
        ...manifest.sections.sources.routes,
      ]);
      assert.deepEqual(corpusLocations, manifestLocations);
      for (const route of corpusLocations) {
        const html = read(outDir, `${route.slice(1)}index.html`);
        const canonicals = [...html.matchAll(/<link rel="canonical" href="([^"]+)">/g)].map(match => match[1]);
        assert.deepEqual(canonicals, [`https://www.worldmonitor.app${route}`]);
        for (const [, rawHref] of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)) {
          const url = new URL(decodeHtmlAttribute(rawHref), 'https://www.worldmonitor.app');
          if (url.origin !== 'https://www.worldmonitor.app' || url.pathname !== '/') continue;
          assert.ok(!['c', 'country', 'chokepoint'].some(key => url.searchParams.has(key)), `${route} publishes a legacy dashboard link: ${url}`);
        }
      }
      const liveScriptTag = `<script type="module" nonce="${productionScriptNonce()}" src="/tools/live-tools.js"></script>`;
      assert.ok(manifest.sections.changelog.count >= 2, `expected paginated changelog pages, got ${manifest.sections.changelog.count}`);
      assert.equal(
        manifest.sections.changelog.routes.length,
        1,
        'sitemap changelog inventory must only include the index',
      );
      assert.ok(
        manifest.sections.changelog.paginationRoutes.length >= 1,
        'generator must still emit changelog pagination routes',
      );
      assert.ok(manifest.sections.glossary.count >= 15, `expected existing glossary manifest entries, got ${manifest.sections.glossary.count}`);

      const searchLandingRoutes = [
        ...manifest.sections.countries.routes,
        ...manifest.sections.chokepoints.routes,
      ];
      const descriptions = new Map();
      for (const route of searchLandingRoutes) {
        const description = pageMetaDescription(
          read(outDir, `${route.slice(1)}index.html`),
          route,
        );
        assert.ok(
          description.length >= 155 && description.length <= 160,
          `${route} meta description must be 155-160 characters, got ${description.length}`,
        );
        assert.doesNotMatch(
          description,
          /…$/,
          `${route} meta description must be a complete sentence, not a truncated lede`,
        );
        assert.ok(
          !descriptions.has(description),
          `${route} duplicates the meta description for ${descriptions.get(description)}`,
        );
        descriptions.set(description, route);
      }

      // Chokepoint pages carry a "Template revision <date>" stamp that
      // self-describes as a methodology-revision stamp, yet pointed nowhere:
      // the #7503 withdrawal of three derived fields across all 13 pages was a
      // material revision no reader could trace (#7530). Both families that
      // publish a revision stamp must link the log.
      for (const route of [
        ...manifest.sections.countries.routes,
        ...manifest.sections.chokepoints.routes,
      ]) {
        const html = read(outDir, `${route.slice(1)}index.html`);
        assert.match(
          html,
          /href="\/docs\/corrections"/,
          `${route} must link the corrections log`,
        );
        assert.doesNotMatch(
          html,
          /Post-P1-1/,
          `${route} must not publish ticket jargon`,
        );
      }

      // Google requires Dataset descriptions to be 50-5000 characters and
      // recommends creator and license. Walk every generated JSON-LD object
      // recursively so this catches both the country snapshot Dataset and
      // nested datasets such as research report distributions, not only one
      // representative page.
      const generatedRoutes = new Set(
        Object.values(manifest.sections)
          .filter((section) => !section.generatedBy)
          .flatMap((section) => [section.index, ...(section.routes ?? [])])
          .filter(Boolean),
      );
      const datasetRequiredRoutes = new Set([
        manifest.sections.countryInstabilityIndex.index,
        ...manifest.sections.countries.routes,
        ...manifest.sections.chokepoints.routes,
        ...manifest.sections.crises.routes,
        ...manifest.sections.research.routes,
        manifest.sections.accuracy.index,
      ]);
      const catalogLinkedRoutes = new Set([
        manifest.sections.countryInstabilityIndex.index,
        ...manifest.sections.countries.routes,
        ...manifest.sections.chokepoints.routes,
        ...manifest.sections.crises.routes,
        ...manifest.sections.research.routes,
        manifest.sections.accuracy.index,
      ]);
      // The hub asserted four scoring inputs flatly — "combines active
      // navigational warnings, AIS signal disruptions, congestion, and transit
      // counts" — while the detail pages it indexes withheld three of them, so
      // the entry point contradicted the corpus (#7530). The answer must state
      // the coverage this snapshot actually has.
      {
        const hub = read(outDir, 'chokepoints/index.html');
        const congestionPublished = clock.chokepoints
          .filter((chokepoint) => (
            clock.livePulse.chokepoints?.[chokepoint.id]?.aisSnapshotAvailable === true
          )).length;
        const total = clock.chokepoints.length;
        const expected = congestionPublished === total
          ? `all ${total} waterways publish an AIS congestion reading`
          : congestionPublished === 0
            ? `none of the ${total} waterways publish an AIS congestion reading`
            : `${congestionPublished} of ${total} waterways publish an AIS congestion reading`;
        assert.ok(
          hub.includes(expected),
          `the chokepoint hub must state its real AIS congestion coverage; expected "${expected}"`,
        );
        assert.match(
          hub,
          /withheld rather than published as a measured zero or a calm reading/,
          'the hub must state the withholding rule it shares with the detail pages',
        );
      }

      // The unranked inventory is weakest-first and capped at 12, so a country
      // like Tuvalu showed its 12 worst dimensions out of 23 with no note —
      // the 7 at full coverage never enter the pool and 2 more are dropped by
      // the cap, so the page read as uniformly poor coverage (#7530). Whenever
      // rows are omitted the page must say so, and the numbers must be the
      // page's own, not a restatement of the cap.
      {
        let checkedTruncated = 0;
        for (const route of manifest.sections.countries.routes) {
          const html = read(outDir, `${route.slice(1)}index.html`);
          const section = html.match(
            /<h3>Dimension evidence inventory<\/h3>([\s\S]*?)<\/ul>/,
          );
          if (!section) continue;
          const shown = (section[1].match(/<li>/g) || []).length;
          const note = section[1].match(
            /data-inventory-scope>Showing (\d+) of (\d+) active dimensions, weakest evidence first/,
          );
          if (!note) continue;
          checkedTruncated += 1;
          assert.equal(
            Number(note[1]),
            shown,
            `${route} inventory note claims ${note[1]} rows but renders ${shown}`,
          );
          assert.ok(
            Number(note[2]) > shown,
            `${route} claims to omit dimensions but its total (${note[2]}) is not greater than the ${shown} shown`,
          );
        }
        assert.ok(
          checkedTruncated > 0,
          'expected at least one country page whose dimension inventory is truncated',
        );
      }

      // No page may describe an absence in prose. "No additional status note
      // was supplied." was frozen into the snapshot for chokepoints whose
      // upstream sent no note and rendered as real body text in <main> on 7 of
      // 13 pages — often the only sentence the live section contributed
      // (#7530). Absence now has no page representation: the paragraph is
      // emitted `hidden` and empty.
      for (const route of manifest.sections.chokepoints.routes) {
        const html = read(outDir, `${route.slice(1)}index.html`);
        assert.doesNotMatch(
          html,
          /No additional status note was supplied/,
          `${route} must not publish a placeholder sentence in place of an absent status note`,
        );
        const paragraph = html.match(/<p data-chokepoint-description[^>]*>([\s\S]*?)<\/p>/);
        assert.ok(paragraph, `${route} must carry the status-note paragraph`);
        if (!paragraph[1].trim()) {
          assert.match(
            paragraph[0],
            /<p data-chokepoint-description[^>]*\bhidden\b/,
            `${route} has no status note, so its paragraph must be hidden rather than an empty <p>`,
          );
        }
      }

      const countryObservationRoutes = new Set(manifest.sections.countries.routes);
      const liveObservationRoutes = new Set(manifest.sections.chokepoints.routes);
      const crisisObservationRoutes = new Set(manifest.sections.crises.routes);
      // #7502: sweep every page the build wrote, including the paginated
      // changelog pages the manifest's route list omits.
      const writtenRoutes = generatedPageRoutes(outDir);
      // Membership, not count: a walk that returned the right NUMBER of wrong
      // pages would satisfy a `>=` comparison while leaving real routes unswept.
      const sweptRoutes = new Set(writtenRoutes);
      const missedRoutes = [...generatedRoutes].filter((route) => !sweptRoutes.has(route));
      assert.deepEqual(
        missedRoutes,
        [],
        `the @context sweep skipped manifest routes: ${missedRoutes.join(', ')}`,
      );
      let sweptPages = 0;
      let sweptBlocks = 0;
      for (const route of writtenRoutes) {
        sweptBlocks += assertJsonLdContexts(read(outDir, `${route.slice(1)}index.html`), route);
        sweptPages += 1;
      }
      // Without this the sweep is an absence assertion that also passes when it
      // is unwired: delete the loop above and every per-page check silently
      // stops running. Tallying makes the wiring itself falsifiable.
      assert.equal(
        sweptPages,
        writtenRoutes.length,
        `the @context sweep must inspect every written page (swept ${sweptPages} of ${writtenRoutes.length})`,
      );
      assert.ok(
        sweptBlocks >= sweptPages * 3,
        `every corpus page carries at least a page node, DataCatalog and BreadcrumbList (swept ${sweptBlocks} blocks across ${sweptPages} pages)`,
      );

      for (const route of generatedRoutes) {
        const html = read(outDir, `${route.slice(1)}index.html`);
        assertDatasetGoogleProperties(
          html,
          route,
          {
            requireDataset: datasetRequiredRoutes.has(route),
            requireCatalogLinkage: catalogLinkedRoutes.has(route),
          },
        );
        if (catalogLinkedRoutes.has(route)) {
          assertDataCatalogPresent(html, route);
        }
        if (countryObservationRoutes.has(route)) {
          const datasets = jsonLdObjects(html).flatMap((entry) => collectDatasets(entry));
          for (const [index, dataset] of datasets.entries()) {
            const isCiiDataset = dataset['@id']?.endsWith('#cii-dataset');
            assertSourceDerivedTemporalCoverage(dataset, {
              route,
              observationInterval: isCiiDataset
                ? manifest.sections.countryInstabilityIndex.sourceCapturedAt
                : manifest.sections.countries.sourceCapturedAt,
              lastmod: pageLastmod(html),
              index: index + 1,
            });
          }
        }
        if (liveObservationRoutes.has(route)) {
          const reference = JSON.parse(read(outDir, `${route.slice(1)}reference.json`));
          const datasets = jsonLdObjects(html).flatMap((entry) => collectDatasets(entry));
          for (const [index, dataset] of datasets.entries()) {
            assertSourceDerivedTemporalCoverage(dataset, {
              route,
              observationInterval: reference.capturedAt,
              lastmod: pageLastmod(html),
              index: index + 1,
            });
          }
        }
        if (crisisObservationRoutes.has(route)) {
          const tracker = JSON.parse(read(outDir, `${route.slice(1)}tracker.json`));
          const datasets = jsonLdObjects(html).flatMap((entry) => collectDatasets(entry));
          for (const [index, dataset] of datasets.entries()) {
            assertSourceDerivedTemporalCoverage(dataset, {
              route,
              observationInterval: tracker.maintainedPulse?.referencePeriod,
              publishedDate: manifest.sections.crises.sourceCapturedAt,
              lastmod: pageLastmod(html),
              index: index + 1,
            });
          }
        }
        assertDatasetDownloadsAreGenerated(html, outDir, route);
      }
      assertDataCatalogPresent(read(outDir, 'countries/index.html'), '/countries/');
      assertDataCatalogPresent(
        read(outDir, 'country-instability-index/index.html'),
        '/country-instability-index/',
      );
      assertDataCatalogPresent(read(outDir, 'chokepoints/index.html'), '/chokepoints/');
      assertDataCatalogPresent(read(outDir, 'crises/index.html'), '/crises/');
      assertDataCatalogPresent(read(outDir, 'research/index.html'), '/research/');

      // Each audience hub hands its reader to a dashboard view with that job's
      // layers on, and to the monitoring workflow written for the same job.
      const knownLayers = new Set(
        [...readFileSync(resolve(repoRoot, 'src/config/map-layer-definitions.ts'), 'utf8')
          .matchAll(/^\s+(\w+):\s+def\(/gm)].map((match) => match[1]),
      );
      for (const [route, useCase, expectedLayers] of [
        ['crises', 'verify-breaking-news', ['conflicts', 'hotspots']],
        ['chokepoints', 'monitor-supply-chain-disruptions', ['ais', 'waterways', 'tradeRoutes']],
        ['countries', 'monitor-country-risk', ['ciiChoropleth']],
      ]) {
        const hub = htmlDocument(read(outDir, `${route}/index.html`), `https://www.worldmonitor.app/${route}/`);
        const cta = hub.querySelector('a.cta[data-dashboard-link]');
        assert.ok(cta, `/${route}/ needs a dashboard CTA`);
        const target = new URL(cta.getAttribute('href'));
        assert.equal(target.pathname, '/dashboard', `/${route}/ CTA must open the dashboard`);
        const layers = (target.searchParams.get('layers') ?? '').split(',').filter(Boolean);
        for (const layer of expectedLayers) assert.ok(layers.includes(layer), `/${route}/ CTA missing ${layer}`);
        for (const layer of layers) assert.ok(knownLayers.has(layer), `/${route}/ CTA names unknown layer ${layer}`);
        assert.equal(target.searchParams.get('wm_content_source'), `worldmonitor-${route}`, `/${route}/ CTA must carry content source`);
        assert.equal(target.searchParams.get('wm_content_medium'), 'owned-content', `/${route}/ CTA must carry content medium`);
        assert.equal(target.searchParams.get('wm_content_campaign'), `${route}-hub`, `/${route}/ CTA must carry content campaign`);
        assert.equal(target.searchParams.get('wm_content_destination'), 'dashboard', `/${route}/ CTA must carry content destination`);
        assert.equal(target.searchParams.get('wm_content_placement'), 'hub-cta-dashboard', `/${route}/ CTA must carry content placement`);
        assert.ok(
          hub.querySelector(`a[href="/use-cases/${useCase}/"]`),
          `/${route}/ must link /use-cases/${useCase}/`,
        );
      }

      const datasetTemplateContracts = [
        {
          name: 'CII hub',
          route: '/country-instability-index/',
          id: '#dataset',
          identifier: `world-monitor-cii-${clock.ciiRanking.methodologyVersion}`,
          artifact: 'country-instability-index/cii-ranking.json',
          dataset: 'country-instability-index',
          observationRows: 'countries',
        },
        {
          name: 'countries hub',
          route: '/countries/',
          id: '#dataset',
          identifier: 'country-resilience-ranking',
          artifact: 'countries/resilience-ranking.json',
          dataset: 'country-resilience-ranking',
        },
        {
          name: 'country resilience',
          route: '/countries/norway/',
          id: '#resilience-dataset',
        },
        {
          name: 'country CII',
          route: '/countries/ukraine/',
          id: '#cii-dataset',
          artifact: 'countries/ukraine/cii.json',
          dataset: 'country-instability-index',
        },
        {
          name: 'chokepoints hub',
          route: '/chokepoints/',
          id: '#status-dataset',
          identifier: 'world-monitor-chokepoint-status',
          artifact: 'chokepoints/status.json',
          dataset: 'maritime-chokepoint-status',
          observationRows: 'chokepoints',
        },
        {
          name: 'chokepoint detail',
          route: '/chokepoints/strait-of-hormuz/',
          id: '#chokepoint-dataset',
        },
        {
          name: 'crisis tracker',
          route: '/crises/red-sea-security/',
          id: '#crisis-dataset',
        },
        {
          name: 'signal convergence',
          route: '/tools/signal-convergence/',
          id: '#signal-convergence-dataset',
          identifier: 'signal-convergence-reference',
        },
        {
          name: 'research transit',
          route: '/research/strait-of-hormuz-transit-report-2026-07/',
          match: (dataset) => dataset.name?.startsWith('Strait of Hormuz daily transit calls'),
        },
        {
          name: 'forecast accuracy scorecard',
          route: '/accuracy/',
          id: '#dataset',
          identifier: 'forecast-resolution-scorecard',
          artifact: 'accuracy/scorecard.json',
          dataset: 'forecast-resolution-scorecard',
        },
      ];
      assert.equal(datasetTemplateContracts.length, 10, 'the Dataset contract must cover every template family');
      for (const contract of datasetTemplateContracts) {
        const html = read(outDir, `${contract.route.slice(1)}index.html`);
        const dataset = collectDatasets(jsonLdObjects(html)).find((entry) => (
          contract.match?.(entry) || entry['@id']?.endsWith(contract.id)
        ));
        assert.ok(dataset, `${contract.name} Dataset template must be generated`);
        assert.ok(Array.isArray(dataset.keywords) && dataset.keywords.length > 0,
          `${contract.name} Dataset must expose keywords`);
        if (contract.identifier) {
          assert.equal(dataset.identifier, contract.identifier,
            `${contract.name} Dataset identifier must be stable across captures`);
        }
        if (contract.artifact) {
          const artifact = JSON.parse(read(outDir, contract.artifact));
          assert.equal(artifact.dataset, contract.dataset,
            `${contract.name} Dataset download must describe its published dataset`);
          if (contract.observationRows) {
            assert.equal(
              dataset.temporalCoverage,
              datasetObservationCoverage(
                artifact[contract.observationRows].map((row) => row.observedAt),
              ),
              `${contract.name} Dataset temporalCoverage must span every exported observation`,
            );
          }
        }
      }

      for (const path of [
        'countries/index.html',
        'country-instability-index/index.html',
        'country-instability-index/cii-ranking.json',
        'countries/norway/index.html',
        'countries/norway/resilience.json',
        'countries/resilience-ranking.json',
        'countries/ukraine/cii.json',
        'chokepoints/index.html',
        'chokepoints/status.json',
        'chokepoints/strait-of-hormuz/index.html',
        'chokepoints/strait-of-hormuz/reference.json',
        'crises/index.html',
        'crises/red-sea-security/index.html',
        'crises/red-sea-security/tracker.json',
        'tools/index.html',
        'tools/live-tools.js',
        'tools/natural-hazard-pulse/index.html',
        'tools/airspace-disruption-checker/index.html',
        'tools/signal-convergence/index.html',
        'tools/signal-convergence/reference.json',
        'reference/changelog/index.html',
        'reference/changelog/page/2/index.html',
        'sources/index.html',
        'accuracy/index.html',
        'accuracy/scorecard.json',
        'monitor-the-situation/index.html',
        'crawlable-corpus.json',
      ]) {
        assert.ok(existsSync(join(outDir, path)), `missing generated file ${path}`);
      }
      assert.ok(
        !existsSync(join(outDir, 'countries/live-risk.js')),
        'country pages must reuse the shared live-tools runtime',
      );

      const norway = read(outDir, 'countries/norway/index.html');
      assert.match(norway, /<h1>Norway country risk and resilience<\/h1>/);
      assert.match(norway, /<link rel="canonical" href="https:\/\/www\.worldmonitor\.app\/countries\/norway\/">/);
      assert.match(norway, /<link rel="alternate" hreflang="x-default" href="https:\/\/www\.worldmonitor\.app\/countries\/norway\/">/);
      assert.match(norway, /<link rel="alternate" hreflang="en" href="https:\/\/www\.worldmonitor\.app\/countries\/norway\/">/);
      assert.doesNotMatch(norway, /hreflang="zh/, 'English crawlable corpus pages must not advertise zh alternates');
      assert.match(norway, new RegExp(`<meta name="lastmod" content="${countriesLastmod}">`));
      // The repo path is machine attribution, kept on the element; readers get
      // the snapshot's name and date.
      assert.ok(norway.includes(`data-snapshot-source="${manifest.sources.resilienceSnapshot}"`));
      assert.match(norway, /Source: World Monitor Country Resilience Index snapshot, \w+ \d{1,2}, \d{4}\./);
      const snapshotNorway = JSON.parse(read(repoRoot, manifest.sources.resilienceSnapshot))
        .items.find((item) => item.countryCode === 'NO');
      assert.equal(snapshotNorway?.headlineEligible, true, 'Norway is the headline-eligible fixture country');
      assert.ok(
        norway.includes(`<span>Overall score</span><strong>${snapshotNorway.overallScore.toFixed(1).replace(/\.0$/, '')}</strong>`),
        'headline-eligible countries must retain their published score',
      );
      assert.doesNotMatch(norway, /id="app"/, 'country page must be raw static HTML, not the SPA shell');
      assert.match(norway, /data-live-country-risk data-country-code="NO" data-country-name="Norway"/);
      assert.match(norway, /data-published-pulse/);
      assert.match(norway, /Instability combines current information/);
      assert.match(norway, /do not combine the scores/);
      // #7376: no-JS HTML ships published pulse values, never Connecting…/Loading placeholders.
      assert.doesNotMatch(norway, /Connecting…/);
      assert.doesNotMatch(norway, /data-live-band>Loading/);
      assert.doesNotMatch(norway, /Requesting the latest available result/);
      assert.match(norway, /data-live-advisory>[^<]+/);
      assert.match(norway, /data-live-sanctions>[^<]+/);
      // Norway is a partial record: advisory and sanctions publish, but the
      // upstream supplied no computedAt, so the tile must carry an UNDATED
      // <span> rather than a <time datetime> fabricated from the freeze clock.
      assert.match(norway, /<span data-live-updated>/);
      assert.doesNotMatch(
        norway,
        /<time data-live-updated/,
        'a partial country pulse must not publish a machine-readable retrieval timestamp',
      );
      assert.match(norway, /data-live-score>—/);
      assert.match(norway, /data-live-band>No current score/);
      assert.match(norway, /data-live-trend>Unavailable/);
      const ukraine = read(outDir, 'countries/ukraine/index.html');
      assert.match(ukraine, new RegExp(`<meta name="lastmod" content="${ciiCountriesLastmod}">`));
      assert.match(ukraine, /<title>Ukraine Instability Index &amp; Country Risk \| World Monitor<\/title>/);
      assert.match(ukraine, /<h1>Ukraine Country Instability Index<\/h1>/);
      assert.match(ukraine, /Ukraine's Country Instability Index is <strong>\d+\/100 &middot; [^<]+<\/strong>/);
      assert.match(ukraine, /<summary>What is Ukraine&#39;s Country Instability Index\?<\/summary>/);
      const ukraineFaq = jsonLdObjects(ukraine).find((entry) => entry['@type'] === 'FAQPage');
      assert.match(ukraineFaq?.mainEntity?.[0]?.name || '', /Country Instability Index/);
      assert.match(ukraine, /data-live-score>\d/);
      assert.doesNotMatch(ukraine, /data-live-score>—/);
      assert.doesNotMatch(ukraine, /Connecting…/);
      // A scored country carries a real upstream timestamp, so it does get <time>.
      assert.match(ukraine, /<time data-live-updated datetime="20\d{2}-\d{2}-\d{2}T/);
      // Ukraine and Norway are individually asserted above, but neither would
      // notice a freeze that degraded published scores across the corpus. Pin a
      // floor on how many country pages actually ship a numeric score.
      const scoredCountryPages = manifest.sections.countries.routes.filter((route) => (
        /data-live-score>\d/.test(read(outDir, `${route.slice(1)}index.html`))
      )).length;
      assert.ok(
        scoredCountryPages >= 25,
        `expected at least 25 country pages to publish a numeric instability score, got ${scoredCountryPages}`,
      );
      const ciiTargetedCountryPages = manifest.sections.countries.routes.filter((route) => (
        /<h1>[^<]+ Country Instability Index<\/h1>/.test(read(outDir, `${route.slice(1)}index.html`))
      ));
      assert.equal(ciiTargetedCountryPages.length, 31);
      assert.equal(
        ciiTargetedCountryPages.every((route) => (
          /data-live-score>\d/.test(read(outDir, `${route.slice(1)}index.html`))
        )),
        true,
        'only country pages with a published CII score may target Country Instability Index',
      );
      // Compare against the live country clock, not a calendar date:
      // freeze:crawlable-live-pulse advances capturedAt every run.
      assert.equal(
        manifest.sections.countries.routes.every((route) => (
          new RegExp(`<meta name="lastmod" content="${countriesLastmod}">`).test(
            read(outDir, `${route.slice(1)}index.html`),
          )
        )),
        true,
        'all country pages must use the current country content clock',
      );

      const ciiIndex = read(outDir, 'country-instability-index/index.html');
      const ciiDocument = htmlDocument(
        ciiIndex,
        'https://www.worldmonitor.app/country-instability-index/',
      );
      const methodologyDoc = readFileSync(
        join(repoRoot, 'docs/methodology/cii-risk-scores.mdx'),
        'utf8',
      );
      assert.match(
        methodologyDoc,
        /^description: "Editorial methodology behind the Country Instability Index\b/m,
      );
      assert.match(
        methodologyDoc,
        /^The Country Instability Index answers one operational question:$/m,
      );
      assert.match(ciiIndex, /<title>Country Instability Index: Live Rankings \| World Monitor<\/title>/);
      assert.match(ciiIndex, /<h1>Country Instability Index<\/h1>/);
      assert.match(ciiIndex, new RegExp(`<meta name="lastmod" content="${ciiIndexLastmod}">`));
      // The version and country count come from the capture, not literals:
      // the weekly refresh moves them (a v8 pin failed v14's refresh, #9693).
      const { methodologyVersion, entries: ciiCountries } = clock.ciiRanking;
      assert.match(methodologyVersion, /^v\d+$/);
      assert.ok(ciiCountries.length >= 20, `CII ranking lists only ${ciiCountries.length} countries`);
      assert.ok(ciiIndex.includes(`data-cii-methodology-version="${methodologyVersion}"`));
      // Reader copy names the snapshot and the live reading; the repo path and
      // the conflated "stable or unavailable" cell stay off the page.
      assert.match(ciiIndex, /Source: World Monitor Country Instability Index snapshot, \w+ \d{1,2}, \d{4}\./);
      assert.ok(ciiIndex.includes(`data-snapshot-source="${manifest.sources.livePulseSnapshot}"`));
      assert.match(ciiIndex, /Enable JavaScript to load the live reading\./);
      assert.doesNotMatch(ciiIndex, /stable or unavailable|API result/i);
      const movementClaim = clock.ciiRanking.movementClaim
        ?? livePulseMovementClaim(livePulseSnapshotAgeDays(clock.livePulse.capturedAt));
      assert.match(
        ciiIndex,
        new RegExp(`CII ${methodologyVersion} currently monitors ${ciiCountries.length} countries and ${movementClaim.rankingReports.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`),
      );
      const ciiQuestion = 'Which countries are most unstable right now?';
      const ciiQuestionHeading = [...ciiDocument.querySelectorAll('h2')]
        .find((heading) => heading.textContent.trim() === ciiQuestion);
      assert.ok(ciiQuestionHeading, `CII hub needs the exact H2 "${ciiQuestion}"`);
      const ciiAnswer = ciiQuestionHeading.nextElementSibling?.textContent.trim() || '';
      assert.ok(
        proseWordCount(ciiAnswer) >= 40 && proseWordCount(ciiAnswer) <= 60,
        `CII hub answer is ${proseWordCount(ciiAnswer)} words, need 40-60`,
      );
      assert.ok(
        ciiQuestionHeading.compareDocumentPosition(
          ciiDocument.querySelector('table[data-cii-ranking]'),
        ) & 4,
        'CII hub FAQ answer must appear before the ranking table',
      );
      assert.equal(ciiDocument.querySelectorAll('[data-cii-country]').length, 31);
      assert.equal(
        ciiDocument.querySelectorAll('[data-cii-country] [data-cii-score]').length,
        31,
      );
      assert.equal(
        [...ciiDocument.querySelectorAll('[data-cii-country]')].every((row) => (
          /^\d+(?:\.\d+)?$/.test(row.querySelector('[data-cii-score]')?.textContent || '')
          && Boolean(row.querySelector('time[data-cii-updated][datetime]'))
        )),
        true,
        'every CII ranking row must publish a numeric score and authoritative timestamp',
      );
      const ciiLd = jsonLdObjects(ciiIndex);
      const ciiCollection = ciiLd.find((entry) => entry['@type'] === 'CollectionPage');
      const ciiDataset = ciiLd.find((entry) => entry['@type'] === 'Dataset');
      const ciiItemList = ciiLd.find((entry) => entry['@type'] === 'ItemList');
      const ciiFaq = ciiLd.find((entry) => entry['@type'] === 'FAQPage');
      assert.equal(ciiFaq?.mainEntity?.[0]?.name, ciiQuestion);
      assert.equal(ciiFaq?.mainEntity?.[0]?.acceptedAnswer?.text, ciiAnswer);
      for (const entry of ciiItemList.itemListElement.slice(0, 3)) {
        assert.match(ciiAnswer, new RegExp(`\\b${entry.name}\\b`));
      }
      const ciiUpdatedText = ciiDocument
        .querySelector('time[data-cii-ranking-updated][datetime]')
        ?.textContent.trim()
        .replace(/^Latest published score /, '');
      assert.ok(ciiUpdatedText && ciiAnswer.includes(ciiUpdatedText));
      assert.doesNotMatch(ciiAnswer, /\btoday\b/i);
      assert.deepEqual(ciiCollection?.mainEntity, {
        '@id': 'https://www.worldmonitor.app/country-instability-index/#dataset',
      });
      assert.equal(ciiDataset?.measurementTechnique, `World Monitor CII ${methodologyVersion}`);
      assert.deepEqual(ciiDataset?.mainEntity, {
        '@id': 'https://www.worldmonitor.app/country-instability-index/#ranking',
      });
      assert.equal(ciiItemList?.numberOfItems, ciiCountries.length);
      assert.equal(ciiItemList?.itemListElement?.length, ciiCountries.length);
      // Pick both countries FROM the pulse by the property under test. These
      // were hardcoded to United Arab Emirates (stable) and Afghanistan
      // (moving), which is a live value: the first refresh gave the UAE a
      // numeric movement and inverted the assertion (#7530, same class as
      // #7533). The invariant is "ambiguous movement publishes no number",
      // not "the UAE is ambiguous".
      const movementOf = (name) => ciiItemList.itemListElement
        .find((entry) => entry.item?.name === name)?.item?.additionalProperty
        ?.find((property) => property.name === movementClaim.propertyName);
      const ciiByName = new Map(
        clock.ciiRanking.entries.map((entry) => [entry.country.name, entry]),
      );
      const stableName = clock.ciiRanking.entries
        .find((entry) => entry.change24h == null)?.country?.name;
      const movingName = clock.ciiRanking.entries
        .find((entry) => typeof entry.change24h === 'number')?.country?.name;

      if (stableName) {
        assert.equal(
          movementOf(stableName),
          undefined,
          `ambiguous stable movement must not publish a numeric JSON-LD value (${stableName})`,
        );
        const stableSlug = clock.countries.find((entry) => entry.name === stableName)?.slug;
        const stablePage = read(outDir, `countries/${stableSlug}/index.html`);
        // No numeric movement means no movement clause: the header goes
        // straight from the band to the timestamp, and the metric names the
        // missing reading instead of "stable or unavailable".
        assert.doesNotMatch(stablePage, /stable or unavailable/i);
        assert.match(stablePage, /<\/strong>, as of <time datetime=/);
        assert.match(stablePage, /data-live-trend>(?:No earlier reading|Unavailable)<\/strong>/);
        const stableCiiDataset = jsonLdObjects(stablePage)
          .flatMap((entry) => collectDatasets(entry))
          .find((entry) => entry['@id']?.endsWith('#cii-dataset'));
        assert.equal(
          stableCiiDataset.variableMeasured.find(
            (property) => property.name === movementClaim.propertyName,
          ),
          undefined,
        );
        if (!movementClaim.recencyOk) {
          assert.doesNotMatch(stablePage, /approximately 24 hours/);
          assert.doesNotMatch(stablePage, /Approx\. 24-hour movement/);
        }
      }

      assert.ok(movingName, 'expected at least one CII country with a numeric 24-hour movement');
      assert.equal(
        movementOf(movingName)?.value,
        ciiByName.get(movingName).change24h,
        `${movingName} must publish its own movement value`,
      );

      const ukraineLd = jsonLdObjects(ukraine);
      const ukrainePage = ukraineLd.find((entry) => entry['@type'] === 'WebPage');
      const ukraineDatasets = ukraineLd.flatMap((entry) => collectDatasets(entry));
      const ukraineCiiDataset = ukraineDatasets.find((entry) => entry['@id']?.endsWith('#cii-dataset'));
      const ukraineResilienceDataset = ukraineDatasets.find((entry) => entry['@id']?.endsWith('#resilience-dataset'));
      assert.deepEqual(ukrainePage?.mainEntity, {
        '@id': 'https://www.worldmonitor.app/countries/ukraine/#cii-dataset',
      });
      assert.equal(ukraineCiiDataset?.measurementTechnique, `World Monitor CII ${methodologyVersion}`);
      assert.equal(ukraineCiiDataset?.spatialCoverage?.['@type'], 'Place');
      assert.ok(ukraineResilienceDataset, 'CII country pages must retain the CRI Dataset');
      assert.ok(norway.includes(liveScriptTag), 'country live script must match the production CSP nonce');
      // Deep-link CTA into the live map (opens the maximized country brief). `&` is HTML-escaped.
      // Untagged: `ref=` would be captured as an affiliate referral code, and a
      // utm_* tag is a 308 hop through the middleware index-noise strip (#8603).
      assert.match(norway, /<a class="cta" href="https:\/\/www\.worldmonitor\.app\/dashboard\?country=NO&amp;expanded=1">Open Norway on the live map/);
      // Only World Monitor's own links: a captured article URL keeps its
      // publisher's utm_* tags, and which articles land on Norway's page moves
      // with every weekly capture (#11151).
      const ownHrefs = [...norway.matchAll(/href="([^"]*)"/g)]
        .map(([, href]) => href.replaceAll('&amp;', '&'))
        .filter((href) => href.startsWith('/') || href.startsWith('https://www.worldmonitor.app'));
      assert.ok(ownHrefs.length > 0);
      for (const href of ownHrefs) {
        assert.doesNotMatch(href, /[?&]ref=/, `corpus links must never use the affiliate ref= param: ${href}`);
        assert.doesNotMatch(href, /[?&]utm_[a-z]+=/, `corpus links must not carry utm_*; middleware 308s it away: ${href}`);
      }
      // Social preview + trust-link contracts.
      assert.match(norway, /<meta property="og:image" content="https:\/\/www\.worldmonitor\.app\/favico\/og-image\.png">/);
      assert.match(norway, /<meta name="twitter:card" content="summary_large_image">/);
      assert.match(norway, /href="\/docs\/methodology\/country-resilience-index"/);
      assert.match(
        norway,
        /<img src="https:\/\/www\.worldmonitor\.app\/favico\/og-image\.png" alt="[^"]+" width="120" height="63"/,
        'corpus pages must expose a real image for multimodal retrieval (#7382)',
      );

      const corpusData = await loadCorpusData({ rootDir: repoRoot });
      const countryByCode = new Map(corpusData.countries.map((country) => [country.code, country]));
      const unavailableCoverage = new Set();
      for (const crisis of corpusData.crises) {
        const window = new Window();
        try {
          const crisisHtml = read(outDir, `crises/${crisis.slug}/index.html`);
          window.document.write(crisisHtml);
          for (const covered of crisis.coverage) {
            const row = window.document.querySelector(`main [data-crisis-country][data-country-code="${covered.code}"]`);
            assert.ok(row, `${crisis.slug} retains coverage for ${covered.code}`);
            const country = countryByCode.get(covered.code);
            if (!country) {
              unavailableCoverage.add(covered.code);
              assert.equal(row.querySelector('a'), null);
              assert.ok(row.textContent.includes(covered.name));
              continue;
            }
            const href = `/countries/${country.slug}/`;
            assert.equal(row.querySelector('a')?.getAttribute('href'), href, `${crisis.slug} links ${covered.code} in coverage`);
            assert.ok(existsSync(join(outDir, href, 'index.html')));
            assert.ok(htmlToMarkdown(crisisHtml).includes(`](${href})`));
            const countryWindow = new Window();
            try {
              countryWindow.document.write(read(outDir, `${href}index.html`));
              assert.ok(countryWindow.document.querySelector(`main a[href="/crises/${crisis.slug}/"]`));
            } finally {
              countryWindow.close();
            }
          }
        } finally {
          window.close();
        }
      }
      assert.deepEqual([...unavailableCoverage], ['PS']);
      const topicWindow = new Window();
      try {
        const requiredPaths = [
          ...Object.entries(JSON.parse(readFileSync(join(repoRoot, 'tests/fixtures/editorial-corpus-links.json'), 'utf8')))
            .flatMap(([article, targets]) => targets.filter((target) => target.startsWith('/chokepoints/'))
              .map((target) => [target, `/blog/posts/${article}/`])),
          ...corpusData.chokepoints.map(({ slug }) => [
            `/chokepoints/${slug}/`, '/blog/posts/what-is-a-maritime-chokepoint/',
          ]),
          ...Object.entries({
            'suez-canal': ['egypt'],
            'bab-el-mandeb': ['yemen', 'djibouti', 'eritrea'],
            'strait-of-malacca': ['malaysia', 'indonesia', 'singapore'],
            'panama-canal': ['panama'],
            'taiwan-strait': ['taiwan', 'china'],
            'strait-of-gibraltar': ['spain', 'morocco'],
            'bosporus-strait': ['turkey'],
            'korea-strait': ['south-korea', 'japan'],
            'dover-strait': ['united-kingdom', 'france'],
            'kerch-strait': ['ukraine', 'russia'],
            'lombok-strait': ['indonesia'],
            'cape-of-good-hope': ['south-africa'],
          }).flatMap(([waterway, countries]) => countries.flatMap((country) => [
            [`/chokepoints/${waterway}/`, `/countries/${country}/`],
            [`/countries/${country}/`, `/chokepoints/${waterway}/`],
          ])),
          ...[
            ['bab-el-mandeb', 'red-sea-security'],
            ['kerch-strait', 'ukraine-war'],
            ['suez-canal', 'red-sea-security'],
            ['bosporus-strait', 'ukraine-war'],
            ['strait-of-hormuz', 'iran-israel-escalation'],
          ].flatMap(([waterway, crisis]) => [
            [`/chokepoints/${waterway}/`, `/crises/${crisis}/`],
            [`/crises/${crisis}/`, `/chokepoints/${waterway}/`],
          ]),
          ...['iran', 'oman', 'bahrain', 'kuwait', 'qatar', 'saudi-arabia', 'united-arab-emirates'].flatMap((slug) => [
            [`/countries/${slug}/`, '/chokepoints/strait-of-hormuz/'],
            ['/chokepoints/strait-of-hormuz/', `/countries/${slug}/`],
          ]),
          ['/chokepoints/strait-of-hormuz/', '/crises/hormuz-gulf-security/'],
          ['/crises/hormuz-gulf-security/', '/chokepoints/strait-of-hormuz/'],
          ['/chokepoints/strait-of-hormuz/', '/blog/posts/energy-shock-monitoring-chokepoints-worldmonitor/'],
        ];
        for (const [source, target] of requiredPaths) {
          const html = read(outDir, `${source}index.html`);
          topicWindow.document.body.innerHTML = html;
          const links = topicWindow.document.querySelectorAll(`main a[href="${target}"]`);
          assert.notEqual(source, target);
          assert.equal(links.length, 1, `${source} links ${target} once in content`);
          assert.ok(target.startsWith('/blog/posts/')
            ? existsSync(join(repoRoot, 'blog-site/src/content/blog', `${target.split('/')[3]}.md`))
            : existsSync(join(outDir, target, 'index.html')));
          assert.equal(links[0].hasAttribute('target'), false);
          assert.equal(links[0].relList.contains('nofollow'), false);
          assert.equal(links[0].closest('[data-nosnippet]'), null);
          assert.ok(htmlToMarkdown(html).includes(`](${target})`));
          topicWindow.document.querySelector('header').append(links[0]);
          assert.equal(topicWindow.document.querySelector(`main a[href="${target}"]`), null);
          assert.equal(htmlToMarkdown(topicWindow.document.documentElement.outerHTML).includes(`](${target})`), false);
        }
        topicWindow.document.body.innerHTML = read(outDir, 'countries/norway/index.html');
        assert.equal(topicWindow.document.querySelector('main a[href="/chokepoints/strait-of-hormuz/"]'), null);
        assert.doesNotMatch(topicWindow.document.querySelector('main').textContent, /Related chokepoint trackers/);
      } finally {
        topicWindow.close();
      }
      const microstateCohort = JSON.parse(readFileSync(
        join(repoRoot, 'server/worldmonitor/resilience/v1/cohorts/microstate-territories.json'),
        'utf8',
      ));
      const microstateCodes = new Set((microstateCohort.iso2 || []).map((code) => String(code).toUpperCase()));
      for (const country of corpusData.countries) {
        assert.equal(
          country.microstateTerritory,
          microstateCodes.has(country.code),
          `${country.code} must match microstate cohort membership`,
        );
      }
      const vercelConfig = JSON.parse(readFileSync(join(repoRoot, 'vercel.json'), 'utf8'));
      const redirectPairs = new Set(
        vercelConfig.redirects.map((redirect) => `${redirect.source} -> ${redirect.destination}`),
      );

      for (const country of corpusData.countries) {
        assert.equal(country.name, country.identity.commonName, `${country.code} must use its common name`);
        assert.match(country.identity.sameAs, /^https:\/\/www\.wikidata\.org\/wiki\/Q\d+$/);
        assert.ok(country.identity.officialName, `${country.code} must retain an official name`);
        for (const legacySlug of country.legacySlugs) {
          assert.ok(
            redirectPairs.has(`/countries/${legacySlug} -> /countries/${country.slug}/`),
            `${legacySlug} must permanently redirect to ${country.slug}`,
          );
          assert.ok(
            redirectPairs.has(`/countries/${legacySlug}/ -> /countries/${country.slug}/`),
            `${legacySlug}/ must permanently redirect to ${country.slug}/`,
          );
        }
        const route = `/countries/${country.slug}/`;
        const countryHtml = read(outDir, `${route.slice(1)}index.html`);
        const countryDocument = htmlDocument(countryHtml, `https://www.worldmonitor.app${route}`);
        // A withheld brief is silent: its skip reason is pipeline
        // bookkeeping, and no page may print a model id or the retired
        // evidence-limit notices.
        assert.equal(countryDocument.querySelector('[data-brief-unavailable]'), null, `${route} prints a brief skip reason`);
        assert.doesNotMatch(countryHtml, /do not establish this|claims were withheld|deepseek|gpt-oss/i, `${route} leaks a notice or model id`);
        if (country.rank == null) {
          assert.match(countryHtml, /Nearest ranked comparators:/);
          assert.doesNotMatch(
            countryDocument.querySelector('[data-country-analysis]')?.textContent,
            /\b[A-Z]{2} · /,
            `${route} must not prefix unpublished copy with ISO scaffolding`,
          );
          const comparisonHeading = [...countryDocument.querySelectorAll('[data-country-analysis] h3')]
            .find((heading) => heading.textContent === 'Nearest ranked comparators');
          const comparisonText = comparisonHeading?.nextElementSibling?.textContent ?? '';
          assert.ok(country.peers.length > 0, `${route} must name ranked comparators`);
          for (const peer of country.peers) {
            assert.notEqual(peer.rank, null, `${route} comparator ${peer.name} must be ranked`);
            assert.ok(comparisonText.includes(peer.name), `${route} must include ${peer.name} as a ranked comparator`);
            assert.ok(
              !comparisonText.includes(`${peer.name} (`),
              `${route} must not reveal ${peer.name}'s score in an ineligible comparison set`,
            );
          }
        } else {
          const peerDistances = country.peers.map((peer) => Math.abs(peer.rank - country.rank));
          assert.deepEqual(
            peerDistances,
            [...peerDistances].sort((left, right) => left - right),
            `${route} must order its comparison peers by rank distance`,
          );
          assert.match(countryHtml, /Nearest ranked peers:/);
        }
        const articleWordCount = words(
          countryDocument.querySelector('[data-country-analysis]')?.textContent,
        ).length;
        assert.ok(
          articleWordCount >= 400,
          `${route} analysis must contain at least 400 country-specific words, got ${articleWordCount}`,
        );
        const pageWordCount = words(countryDocument.querySelector('main')?.textContent).length;
        // Upper bound leaves room for the published live-pulse tiles (#7376) on
        // top of the #7371 country-analysis prose target. Only the unranked tier
        // gets the wider ceiling: the truncation clause and the support-threshold
        // note cost the widest of those pages ~30 words and pushed Monaco,
        // Taiwan, Nauru, Palau and Andorra past 900 (#7609). Ranked pages never
        // carry that copy -- the heaviest is 841 -- so raising the bound for all
        // 196 would hand 191 pages 50 words of slack they did not need.
        // #7615 adds a variable-length Recent developments section. Count the
        // rendered section itself: a fixed allowance would let one short item
        // hide unrelated growth in the base page content.
        const developmentsWordCount = words(
          countryDocument.querySelector('[data-country-developments]')?.textContent,
        ).length;
        // The related-country links and the Pro/API link are a navigation
        // block with their own bound (scripts/country-related-links.mjs: at
        // most five one-line links plus one CTA sentence), so they are counted
        // like developments rather than eating the prose budget. The bounds
        // below keep that block from becoming a second prose section. They are
        // per part, not one total: the total grows with the country's name
        // (Saint Vincent and the Grenadines appears three times), so a single
        // cap sat a word or two above the longest names and a data-only crisis
        // or tension edit would have broken it. Data-driven lines get a
        // per-line cap; the fixed heading, intro and Pro/API sentence get a
        // bound of the template plus three copies of the name.
        const relatedLinksBlock = countryDocument.querySelector('[data-country-related-links]');
        const relatedLinksWordCount = words(relatedLinksBlock?.textContent).length;
        const relatedLinkItems = [...(relatedLinksBlock?.querySelectorAll('[data-related-countries] li') || [])];
        assert.ok(
          relatedLinkItems.length >= 1 && relatedLinkItems.length <= MAX_RELATED_COUNTRIES,
          `${route} must list 1-${MAX_RELATED_COUNTRIES} related countries, got ${relatedLinkItems.length}`,
        );
        const relatedLinkItemWords = relatedLinkItems.map((item) => words(item.textContent).length);
        for (const itemWords of relatedLinkItemWords) {
          assert.ok(itemWords <= 30, `${route} related-country lines must stay one short line, got ${itemWords} words`);
        }
        const relatedLinksFrameWords = relatedLinksWordCount - relatedLinkItemWords.reduce((sum, count) => sum + count, 0);
        assert.ok(
          relatedLinksFrameWords > 0 && relatedLinksFrameWords <= 55 + 3 * words(country.name).length,
          `${route} related-links heading, intro and Pro/API sentence must stay short, got ${relatedLinksFrameWords} words`,
        );
        // The live-data links (scripts/live-pages/related-links.mjs) are the
        // same kind of navigation block: a heading and one short line per
        // live page, at most five lines (the US profile).
        const liveLinksBlock = countryDocument.querySelector('[data-live-data-links]');
        const liveLinkItems = [...(liveLinksBlock?.querySelectorAll('li') || [])];
        assert.ok(liveLinkItems.length >= 2 && liveLinkItems.length <= 5, `${route} must list 2-5 live data links, got ${liveLinkItems.length}`);
        for (const item of liveLinkItems) {
          assert.ok(words(item.textContent).length <= 10, `${route} live data lines must stay one short line`);
        }
        const liveLinksWordCount = words(liveLinksBlock?.textContent).length;
        // Search links (scripts/lib/search-links.mjs) are a third navigation
        // block: a one-word heading and 0-5 query anchors of at most 10 words.
        const searchLinksBlock = countryDocument.querySelector('[data-search-links]');
        const searchLinkItems = [...(searchLinksBlock?.querySelectorAll('li') || [])];
        assert.ok(searchLinkItems.length <= 5, `${route} must list at most 5 search links, got ${searchLinkItems.length}`);
        for (const item of searchLinkItems) {
          assert.ok(words(item.textContent).length <= 10, `${route} search-link lines must stay one short line`);
        }
        const searchLinksWordCount = words(searchLinksBlock?.textContent).length;
        assert.ok(
          searchLinksWordCount - searchLinkItems.reduce((sum, item) => sum + words(item.textContent).length, 0) <= 1,
          `${route} search-links block must be its heading and its links`,
        );
        const navigationWordCount = relatedLinksWordCount + liveLinksWordCount + searchLinksWordCount;
        const basePageWordCeiling = country.headlineEligible === false ? 950 : 900;
        const pageWordCeiling = basePageWordCeiling + developmentsWordCount + navigationWordCount;
        assert.ok(
          // The 600-word floor is for page content, so the navigation blocks
          // do not count toward it.
          pageWordCount - navigationWordCount >= 600 && pageWordCount <= pageWordCeiling,
          `${route} main content must contain at least 600 words besides the navigation links and no more than ${basePageWordCeiling} base words plus ${developmentsWordCount} developments words and ${navigationWordCount} navigation words; got ${pageWordCount}`,
        );
      }

      const macau = countryByCode.get('MO');
      assert.equal(macau.name, 'Macau');
      assert.equal(macau.slug, 'macau');
      assert.ok(existsSync(join(outDir, 'countries/macau/index.html')));
      assert.ok(!existsSync(join(outDir, 'countries/macao-s-a-r/index.html')));
      const macauPage = jsonLdObjects(read(outDir, 'countries/macau/index.html'))
        .find((entry) => entry['@type'] === 'WebPage');
      assert.deepEqual(macauPage?.about?.alternateName, ['Macao SAR']);
      assert.doesNotMatch(JSON.stringify(macauPage), /Macao S A R/);

      const countriesIndex = read(outDir, 'countries/index.html');
      const countriesDocument = htmlDocument(countriesIndex, 'https://www.worldmonitor.app/countries/');
      // The hub eyebrow names its reader, not the internal "corpus" build term.
      assert.equal(countriesDocument.querySelector('.eyebrow')?.textContent, 'For country-risk analysts');
      const rankingRows = countriesDocument.querySelectorAll('table[data-country-ranking] tbody tr');
      assert.equal(rankingRows.length, corpusData.countries.length);
      assert.equal(
        countriesDocument.querySelector('table[data-country-ranking] thead')?.textContent.includes('Score'),
        true,
      );
      const countriesLd = jsonLdObjects(countriesIndex);
      const countryCollection = countriesLd.find((entry) => entry['@type'] === 'CollectionPage');
      const countryItemList = countriesLd.find((entry) => entry['@type'] === 'ItemList');
      const countryDataset = countriesLd.find((entry) => entry['@type'] === 'Dataset');
      const countryFaq = countriesLd.find((entry) => entry['@type'] === 'FAQPage');
      assert.equal(countryCollection?.name, 'Country risk, instability and resilience by country');
      assert.equal(countryCollection?.['@id'], 'https://www.worldmonitor.app/countries/#webpage');
      assertDefaultSpeakable(countryCollection, 'countries hub CollectionPage');
      assert.equal(countryDataset?.['@id'], 'https://www.worldmonitor.app/countries/#dataset');
      assert.deepEqual(countryCollection?.breadcrumb, {
        '@id': 'https://www.worldmonitor.app/countries/#breadcrumb',
      });
      assert.equal(countryItemList?.numberOfItems, corpusData.countries.length);
      assert.equal(countryItemList?.itemListElement?.length, corpusData.countries.length);
      assert.equal(countryDataset?.variableMeasured?.name, 'Country resilience score');
      const hubHeadings = [...countriesDocument.querySelectorAll('h2')].map((node) => node.textContent.trim());
      assert.deepEqual(hubHeadings, [
        `Which countries are most resilient in ${corpusData.resilience.capturedAt.slice(0, 4)}?`,
        'How is the Country Resilience Index calculated?',
      ]);
      assert.equal(countryFaq?.mainEntity?.length, 2);
      for (const question of hubHeadings) {
        const qa = countryFaq.mainEntity.find((entity) => entity.name === question);
        assert.ok(qa, `countries hub FAQPage is missing ${question}`);
        const answer = qa.acceptedAnswer.text;
        const answerWords = proseWordCount(answer);
        assert.ok(
          answerWords >= 40 && answerWords <= 60,
          `${question} answer is ${answerWords} words, need 40-60`,
        );
        assert.ok(
          countriesIndex.includes(answer),
          `countries hub FAQ answer for ${question} must match visible copy`,
        );
      }
      const rankedCountries = corpusData.countries
        .filter((country) => Number.isInteger(country.rank))
        .sort((a, b) => a.rank - b.rank);
      const resilienceAnswer = countryFaq.mainEntity[0].acceptedAnswer.text;
      const snapshotDateLabel = countriesDocument
        .querySelector('table[data-country-ranking] caption')
        ?.textContent.trim()
        .replace(/ Country Resilience Index snapshot$/, '');
      assert.ok(snapshotDateLabel, 'countries hub ranking caption needs a snapshot date');
      assert.ok(
        resilienceAnswer.includes(
          `${snapshotDateLabel} Country Resilience Index snapshot ranks ${rankedCountries.length} of ${corpusData.countries.length} countries`,
        ),
      );
      for (const country of rankedCountries.slice(0, 3)) {
        assert.match(resilienceAnswer, new RegExp(`\\b${country.name}\\b`));
      }
      assert.doesNotMatch(resilienceAnswer, /\btoday\b/i);
      const rankedListItem = countryItemList.itemListElement.find((entry) => entry.item?.additionalProperty);
      assert.ok(rankedListItem, 'ranked hub ItemList entries need a Country node with a score PropertyValue');
      assert.equal(rankedListItem.item['@type'], 'Country');
      assert.equal(rankedListItem.item.additionalProperty['@type'], 'PropertyValue');
      assert.equal(rankedListItem.item.additionalProperty.name, 'Country Resilience Index score');
      assert.equal(typeof rankedListItem.item.additionalProperty.value, 'number');
      const unpublishedListItem = countryItemList.itemListElement.find((entry, index) => (
        corpusData.countries[index]?.headlineEligible === false
      ));
      assert.ok(unpublishedListItem, 'unpublished countries must remain in the hub ItemList');
      assert.equal(unpublishedListItem.item?.additionalProperty, undefined);

      const sampleCodes = ['AD', 'CD', 'IR', 'JP', 'KP', 'MO', 'NO', 'NR', 'UA', 'US'];
      const sampleArticles = [];
      for (const code of sampleCodes) {
        const country = countryByCode.get(code);
        assert.ok(country, `missing corpus country ${code}`);
        const route = `/countries/${country.slug}/`;
        const html = read(outDir, `${route.slice(1)}index.html`);
        const document = htmlDocument(html, `https://www.worldmonitor.app${route}`);
        const article = document.querySelector('[data-country-analysis]');
        assert.ok(article, `${route} must render a country analysis block`);
        const mainText = document.querySelector('main')?.textContent || '';
        sampleArticles.push({ route, text: mainText });

        const faqEntries = [...document.querySelectorAll('[data-country-faq]')];
        const ciiTargeted = /<h1>[^<]+ Country Instability Index<\/h1>/.test(html);
        assert.ok(
          faqEntries.length >= 2 && faqEntries.length <= (ciiTargeted ? 4 : 3),
          `${route} must show 2-3 CRI FAQs, plus one CII FAQ when retargeted`,
        );
        if (ciiTargeted) {
          assert.match(faqEntries[0]?.textContent || '', /Country Instability Index/);
        }
        const pageLd = jsonLdObjects(html);
        const faqPage = pageLd.find((entry) => entry['@type'] === 'FAQPage');
        assert.equal(faqPage?.mainEntity?.length, faqEntries.length);
        const dataset = pageLd
          .flatMap((entry) => collectDatasets(entry))
          .find((entry) => entry['@id']?.endsWith('#resilience-dataset'));
        assert.ok(dataset, `${route} must retain its Country Resilience Index dataset`);
        const measurements = new Map(
          dataset.variableMeasured.map((measurement) => [measurement.name, measurement.value]),
        );
        if (country.headlineEligible === false) {
          assert.equal(measurements.has('Overall resilience score'), false);
          assert.equal(measurements.has('Rank'), false);
          assert.equal(measurements.has('30-day score change'), false);
          assert.equal(
            [...measurements.keys()].some((name) => /pillar|score/i.test(name)),
            false,
          );
        } else {
          assert.equal(measurements.get('Overall resilience score'), country.overallScore);
        }
        assert.equal(measurements.get('Dimension coverage'), country.dimensionCoverage);
        assert.equal(dataset.identifier, code);
        assert.equal(dataset.url, `https://www.worldmonitor.app${route}`);
      }

      for (let left = 0; left < sampleArticles.length; left += 1) {
        for (let right = left + 1; right < sampleArticles.length; right += 1) {
          const share = pairwiseUniqueShare(sampleArticles[left].text, sampleArticles[right].text);
          assert.ok(
            share >= 0.4,
            `${sampleArticles[left].route} and ${sampleArticles[right].route} must be at least 40% unique, got ${(share * 100).toFixed(1)}%`,
          );
        }
      }

      const uk = read(outDir, 'countries/united-kingdom/index.html');
      assert.match(uk, /<h1>United Kingdom Country Instability Index<\/h1>/);
      assert.doesNotMatch(uk, /<h1>Uk /);
      const dprk = read(outDir, 'countries/north-korea/index.html');
      assert.match(
        dprk,
        /<title>North Korea Instability Index &amp; Country Risk \| World Monitor<\/title>/,
      );

      // The expectation is derived from the snapshot, NOT from a copy of the
      // generator's own withheld-state list -- an oracle that enumerates the same
      // strings as the code under test cannot detect a missing class.
      // A dimension carries an imputationClass only when observedWeight === 0.
      const isObservedDimension = (dimension) => String(dimension.imputationClass || '') === ''
        && Number(dimension.coverage) > 0
        && Number.isFinite(Number(dimension.score));

      let withheldDimensionRows = 0;
      let observedZeroDimensionRows = 0;
      let expectedWithheldTotal = 0;
      let expectedObservedZeroTotal = 0;
      for (const country of rankedCountries) {
        const route = `/countries/${country.slug}/`;
        const html = read(outDir, `${route.slice(1)}index.html`);
        const document = htmlDocument(html, `https://www.worldmonitor.app${route}`);
        const rows = [...document.querySelectorAll('[data-country-analysis] table tbody tr')];
        const dimensions = (country.domains || []).flatMap((domain) => domain.dimensions || []);
        expectedWithheldTotal += dimensions.filter((d) => !isObservedDimension(d)).length;
        expectedObservedZeroTotal += dimensions
          .filter((d) => isObservedDimension(d) && Number(d.score) === 0).length;

        let reachedWithheldRows = false;
        let previousObservedScore = Number.NEGATIVE_INFINITY;
        let withheldOnThisPage = 0;
        for (const row of rows) {
          const cells = [...row.querySelectorAll('td')].map((cell) => cell.textContent.trim());
          const [dimension, , score, , evidenceState] = cells;
          if (score === '—') {
            withheldDimensionRows++;
            withheldOnThisPage++;
            reachedWithheldRows = true;
            assert.doesNotMatch(
              evidenceState,
              /^(?:Fresh|Stale)$/i,
              `${route} must not label ${dimension} fresh or stale without coverage`,
            );
            assert.doesNotMatch(
              html,
              new RegExp(`\\blow ${dimension.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')} \\d`),
              `${route} prose must not rank withheld dimension ${dimension}`,
            );
            continue;
          }
          assert.equal(reachedWithheldRows, false, `${route} must sort all observed dimensions before withheld rows`);
          const numericScore = Number(score);
          assert.ok(Number.isFinite(numericScore), `${route} observed dimension ${dimension} needs a numeric score`);
          if (numericScore === 0) observedZeroDimensionRows++;
          assert.ok(
            numericScore >= previousObservedScore,
            `${route} observed dimensions must remain sorted weakest first`,
          );
          previousObservedScore = numericScore;
        }
        assert.equal(
          withheldOnThisPage,
          dimensions.filter((d) => !isObservedDimension(d)).length,
          `${route} must withhold exactly the dimensions the snapshot reports as unobserved`,
        );
      }
      assert.ok(withheldDimensionRows > 0, 'the resilience snapshot must exercise withheld dimension rows');
      assert.equal(
        withheldDimensionRows,
        expectedWithheldTotal,
        'every unobserved dimension in the snapshot must render as withheld, and no observed one may',
      );
      // Positive control: genuine zeroes still publish. Selected from the snapshot so a
      // refresh moves the subject instead of reddening the suite.
      assert.ok(expectedObservedZeroTotal > 0, 'the snapshot must contain an observed dimension score of zero');
      assert.equal(
        observedZeroDimensionRows,
        expectedObservedZeroTotal,
        'an observed country dimension score of zero must remain publishable',
      );

      const zeroScoredChokepoint = corpusData.chokepoints
        .find((chokepoint) => Number(corpusData.livePulse.chokepoints?.[chokepoint.id]?.disruptionScore) === 0);
      assert.ok(zeroScoredChokepoint, 'the pulse must contain an observed chokepoint score of zero');
      assert.match(
        read(outDir, `chokepoints/${zeroScoredChokepoint.slug}/index.html`),
        /data-chokepoint-score>0<\/span>/,
        'an observed chokepoint score of zero must remain publishable',
      );

      const zeroCrisis = corpusData.crises
        .map((crisis) => ({
          crisis,
          row: (corpusData.livePulse.crises?.[crisis.slug]?.rows || [])
            .find((candidate) => Number(candidate.events) === 0 && Number(candidate.fatalities) === 0),
        }))
        .find((entry) => entry.row);
      assert.ok(zeroCrisis, 'the pulse must contain observed crisis counts of zero');
      const crisisDocument = htmlDocument(
        read(outDir, `crises/${zeroCrisis.crisis.slug}/index.html`),
        `https://www.worldmonitor.app/crises/${zeroCrisis.crisis.slug}/`,
      );
      // Scoped to the country's own element: an unanchored regex can slide past this
      // row and match an identical sibling, which would hide over-withholding here.
      const zeroCrisisValue = crisisDocument.querySelector(
        `[data-crisis-country][data-country-code="${zeroCrisis.row.code}"] [data-crisis-country-value]`,
      );
      assert.ok(zeroCrisisValue, `${zeroCrisis.crisis.slug} must render a ${zeroCrisis.row.code} row`);
      assert.match(
        zeroCrisisValue.textContent.trim(),
        /^0 events · 0 fatalities · \d{4}-\d{2}-\d{2}$/,
        'observed crisis counts of zero must remain publishable',
      );

      const convergenceExample = corpusData.livePulse.signalConvergence?.referenceExamples?.[0];
      assert.ok(convergenceExample, 'signal convergence must publish an example');
      assert.match(
        read(outDir, 'tools/signal-convergence/index.html'),
        new RegExp(`<strong>${String(convergenceExample.score)}</strong>`),
        'an observed tool score must remain publishable',
      );

      const taiwan = read(outDir, 'countries/taiwan/index.html');
      assert.match(
        taiwan,
        /<span>Overall score<\/span><strong>—<\/strong>/,
        'headline-ineligible countries must not render a numeric score',
      );
      const taiwanDataset = JSON.parse(read(outDir, 'countries/taiwan/resilience.json'));
      assert.equal(taiwanDataset.rank, null);
      assert.equal(taiwanDataset.overallScore, null);
      assert.equal(taiwanDataset.level, 'unpublished');
      assert.equal(taiwanDataset.sourceStatus, 'low-confidence');
      assert.equal(taiwanDataset.confidence, 'low');
      assert.match(taiwan, /does not meet the published ranking eligibility criteria/);
      assert.match(taiwan, /Ranking requires coverage of at least 65%/);
      assert.match(taiwan, /population of at least 200,000/);
      assert.match(taiwan, /coverage falls below 55%/);
      assert.match(taiwan, /imputation share exceeds 40%/);
      // Taiwan's figures, and which quality gates they miss, move with every
      // monthly snapshot, so the expected sentences come from the snapshot.
      const taiwanCountry = countryByCode.get('TW');
      assert.equal(taiwanCountry?.headlineEligible, false, 'Taiwan is the greyed-out fixture country');
      const taiwanWhy = unpublishedHeadingParagraph(taiwan, 'Why Taiwan is unpublished');
      assert.equal(taiwanWhy, describeHeadlineIneligibilityReason(taiwanCountry));
      assert.doesNotMatch(
        taiwanWhy,
        /Ranking requires coverage of at least 65%/,
        'eligibility thresholds in FAQ/JSON-LD must not be the Why-unpublished analysis reason',
      );
      const taiwanCovered = unpublishedHeadingParagraph(taiwan, 'What the snapshot does cover');
      assert.equal(
        taiwanCovered,
        describeAvailableEvidence(taiwanCountry),
        'available-evidence copy must lead with the best-covered observed dimensions, not only weak usable rows',
      );
      assert.ok(taiwan.includes(`coverage is ${Math.round(taiwanCountry.dimensionCoverage * 100)}%`));
      assert.match(taiwan, /World Bank/);
      assert.match(taiwan, /WHO/);
      assert.match(taiwan, /Nearest ranked comparators:/);
      assert.match(taiwan, /Taiwan is included separately in the rankable universe/);
      assert.doesNotMatch(taiwan, /special administrative region/);
      // Derive the score and band from the pulse. Pinning "48/100 (Normal)"
      // made this assertion a hostage to the live CII: it goes red on the next
      // refresh for a reason that has nothing to do with the contract under
      // test, which is that the sentence is rendered at all (#7530, #7533).
      {
        const taiwanCii = clock.ciiRanking.entries.find(
          (entry) => entry.country.name === 'Taiwan',
        );
        assert.ok(taiwanCii, 'Taiwan must be in the CII ranking');
        // Assert the CII figure and band are published, not one exact phrasing.
        // countryMetaDescription picks the longest candidate that fits the
        // 155-160 window, so the winning subject/verb pair legitimately changes
        // when the score's digit count changes.
        assert.match(
          taiwan,
          new RegExp(`${taiwanCii.score}\\/100 \\(${taiwanCii.band}\\)`),
          `Taiwan must publish its CII score and band (${taiwanCii.score}/100 ${taiwanCii.band})`,
        );
        assert.match(taiwan, /[Ii]nstability [Ii]ndex/);
      }
      assert.doesNotMatch(taiwan, /\bTW · /);
      assert.doesNotMatch(
        taiwan,
        /below the threshold/,
        'ineligible country copy must not blame ranking exclusion on coverage alone',
      );
      const taiwanWebPage = jsonLdObjects(taiwan)
        .find((entry) => entry['@type'] === 'WebPage');
      const taiwanResilienceDataset = jsonLdObjects(taiwan)
        .flatMap((entry) => collectDatasets(entry))
        .find((entry) => entry['@id']?.endsWith('#resilience-dataset'));
      assertDefaultSpeakable(taiwanWebPage, 'taiwan country WebPage');
      assert.deepEqual(taiwanWebPage?.mainEntity, {
        '@id': 'https://www.worldmonitor.app/countries/taiwan/#cii-dataset',
      });
      assert.equal(taiwanWebPage?.mainEntity?.value, undefined);
      assert.equal(taiwanWebPage?.mainEntity?.overallScore, undefined);
      assert.match(
        taiwanResilienceDataset?.description ?? '',
        /does not meet the published ranking eligibility criteria/,
      );
      assert.doesNotMatch(
        taiwanResilienceDataset?.description ?? '',
        /below the ranking threshold|input coverage is below/i,
      );
      // #7502: on CII-covered pages both Datasets are siblings of the WebPage
      // rather than nested under it, so each must bind its own vocabulary or it
      // parses as nothing at all.
      for (const fragment of ['#cii-dataset', '#resilience-dataset']) {
        const block = jsonLdObjects(taiwan).find((entry) => entry['@id']?.endsWith(fragment));
        assert.ok(block, `taiwan must emit a top-level ${fragment} block`);
        assert.equal(block['@type'], 'Dataset', `taiwan ${fragment} must be a Dataset`);
        assert.ok(
          jsonLdContextIsResolvable(block['@context']),
          `taiwan ${fragment} must bind schema.org so it parses as a Dataset`,
        );
      }

      for (const slug of ['taiwan', 'palau', 'san-marino']) {
        const html = read(outDir, `countries/${slug}/index.html`);
        const sourceGaps = unpublishedHeadingParagraph(html, 'Source inventory gaps');
        assert.match(
          sourceGaps,
          /marked source unavailable in this snapshot/,
          `${slug} must describe upstream unavailability in the current snapshot`,
        );
        assert.doesNotMatch(
          sourceGaps,
          /source-universe limit/,
          `${slug} must not explain an upstream outage as structural exclusion`,
        );
      }

      const headlineIneligible = corpusData.countries
        .filter((country) => country.headlineEligible === false);
      assert.equal(headlineIneligible.length, corpusData.resilience.totals.greyedOutCount);
      for (const country of headlineIneligible) {
        const html = read(outDir, `countries/${country.slug}/index.html`);
        assert.doesNotMatch(
          html,
          /<span>Overall score<\/span><strong>\d/,
          `${country.name} must not render a numeric resilience score`,
        );
        assert.doesNotMatch(
          html,
          /below the threshold/,
          `${country.name} must not explain ranking exclusion as low coverage`,
        );
      }
      const coveredIneligible = headlineIneligible.find((country) => (
        Number(country.dimensionCoverage) >= 0.65
      ));
      assert.ok(
        coveredIneligible,
        'snapshot must include an ineligible country with coverage at or above 65%',
      );
      const coveredHtml = read(outDir, `countries/${coveredIneligible.slug}/index.html`);
      const coveredCoverage = `${Math.round(Number(coveredIneligible.dimensionCoverage) * 100)}%`;
      const coveredWhy = unpublishedHeadingParagraph(
        coveredHtml,
        `Why ${coveredIneligible.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is unpublished`,
      );
      assert.equal(
        coveredWhy,
        describeHeadlineIneligibilityReason(coveredIneligible),
        `${coveredIneligible.name} Why-unpublished paragraph must be the eligibility reason, not gap copy`,
      );
      assert.match(
        coveredHtml,
        /does not meet the published ranking eligibility criteria/,
      );
      assert.match(
        coveredHtml,
        new RegExp(`coverage is ${coveredCoverage}`),
        `${coveredIneligible.name} must keep coverage as a separate fact`,
      );
      assert.match(
        coveredHtml,
        /population of at least 200,000/,
        `${coveredIneligible.name} must quote the population-or-high-coverage ranking rule`,
      );
      assert.doesNotMatch(
        coveredHtml,
        /below the 65% ranking floor/,
        `${coveredIneligible.name} must not explain ranking exclusion as low coverage`,
      );
      assert.match(
        coveredHtml,
        /<h3>Source inventory gaps<\/h3>/,
        `${coveredIneligible.name} must keep source-gap copy on a separate heading`,
      );
      if (coveredIneligible.lowConfidence !== true) {
        assert.doesNotMatch(
          coveredHtml,
          /flagged low-confidence/,
          `${coveredIneligible.name} must not be described as low-confidence when the snapshot is not`,
        );
      }
      const coveredWebPage = jsonLdObjects(coveredHtml)
        .find((entry) => entry['@type'] === 'WebPage');
      const coveredResilienceDataset = jsonLdObjects(coveredHtml)
        .flatMap((entry) => collectDatasets(entry))
        .find((entry) => entry['@id']?.endsWith('#resilience-dataset'));
      assert.ok(coveredWebPage, `${coveredIneligible.name} must publish a WebPage`);
      assert.match(
        coveredResilienceDataset?.description ?? '',
        /does not meet the published ranking eligibility criteria/,
      );
      assert.match(
        coveredResilienceDataset?.description ?? '',
        /Ranking requires coverage of at least 65%/,
      );
      assert.doesNotMatch(
        coveredResilienceDataset?.description ?? '',
        /below the ranking threshold|input coverage is below/i,
      );

      const unrankedSampleCodes = ['AD', 'MO', 'SM', 'SY', 'TV', 'TW'];
      const unrankedArticles = [];
      const rankedNames = new Set(
        corpusData.countries.filter((country) => country.rank != null).map((country) => country.name),
      );
      for (const code of unrankedSampleCodes) {
        const country = countryByCode.get(code);
        assert.ok(country, `missing unranked corpus country ${code}`);
        const route = `/countries/${country.slug}/`;
        const html = read(outDir, `${route.slice(1)}index.html`);
        const document = htmlDocument(html, `https://www.worldmonitor.app${route}`);
        const analysis = document.querySelector('[data-country-analysis]');
        assert.ok(analysis, `${route} must render unpublished analysis`);
        const mainText = document.querySelector('main')?.textContent || '';
        if (['TV', 'SM', 'MO'].includes(code)) {
          const evidenceQuestion = `What evidence is available for ${country.name}?`;
          const evidenceFaq = [...document.querySelectorAll('[data-country-faq]')]
            .find((node) => node.querySelector('summary')?.textContent === evidenceQuestion);
          assert.ok(evidenceFaq, `${route} must show a microstate evidence FAQ`);
          assert.match(evidenceFaq.textContent || '', /observed dimension readings|dimensions have observed readings/);
          assert.doesNotMatch(evidenceFaq.textContent || '', /Observed feeds/);
          const faqLabel = {
            TV: 'State continuity',
            SM: 'Liquid-reserve adequacy',
            MO: 'Import concentration',
          }[code];
          assert.match(evidenceFaq.textContent || '', new RegExp(faqLabel));
          assert.doesNotMatch(evidenceFaq.textContent || '', /overall score[^.]*\d|country rank[^.]*\d/i);
          const faqPage = jsonLdObjects(html).find((entry) => entry['@type'] === 'FAQPage');
          const faqAnswer = faqPage?.mainEntity?.find((entry) => entry.name === evidenceQuestion);
          assert.match(faqAnswer?.acceptedAnswer?.text || '', /observed dimension readings|dimensions have observed readings/);
          assert.doesNotMatch(faqAnswer?.acceptedAnswer?.text || '', /Observed feeds/);
          assert.match(faqAnswer?.acceptedAnswer?.text || '', new RegExp(faqLabel));
          assert.doesNotMatch(faqAnswer?.acceptedAnswer?.text || '', /overall score[^.]*\d|country rank[^.]*\d/i);
          // Coverage-story pages replace the shared "How to read this page" block,
          // including the score-disclosure paragraph and the snapshot comparability
          // note, with a country-specific reading guide; issue #7527 named those
          // shared frames as the duplication to remove. Pin the swap so restoring
          // any of them is a deliberate change, re-measured against the gates below.
          assert.match(html, /<h2>How to use this evidence<\/h2>/);
          assert.doesNotMatch(html, /<h2>How to read this page<\/h2>/);
          assert.doesNotMatch(html, /does not publish a resilience score for/);
          assert.doesNotMatch(html, /class="snapshot-note"/);
          assert.match(html, /href="\/docs\/corrections"/);
        }
        analysis.querySelectorAll('[data-country-faq]').forEach((node) => node.remove());
        unrankedArticles.push({
          code,
          route,
          text: analysis.textContent || '',
          mainText,
        });
        assert.match(html, /Nearest ranked comparators:/);
        assert.doesNotMatch(html, new RegExp(`\\b${code} · `));
        for (const peer of country.peers) {
          assert.ok(rankedNames.has(peer.name), `${route} peer ${peer.name} must be ranked`);
        }
      }
      // Every unranked page publishes an inventory about its own evidence base,
      // so that inventory has to survive a reader checking it. Sweep the whole
      // unranked tier, not a sample: the arithmetic in the scope note must close
      // over all three buckets, and an "observed" row below the support
      // threshold must carry the sentence that explains why it is still absent
      // from the supported readings (#7609).
      const unrankedCorpusCountries = corpusData.countries
        .filter((entry) => entry.headlineEligible === false);
      assert.ok(
        unrankedCorpusCountries.length >= 20,
        `expected a non-trivial unranked tier to sweep, got ${unrankedCorpusCountries.length}`,
      );
      // Counted, not just skipped: `if (scope)` and the sub-threshold filter both
      // pass vacuously on a page that renders neither, so a copy change that
      // dropped both paragraphs everywhere would turn this whole sweep green.
      let scopeNotesChecked = 0;
      let thresholdNotesChecked = 0;
      for (const country of unrankedCorpusCountries) {
        const route = `/countries/${country.slug}/`;
        const document = htmlDocument(
          read(outDir, `${route.slice(1)}index.html`),
          `https://www.worldmonitor.app${route}`,
        );
        const scope = (document.querySelector('[data-inventory-scope]')?.textContent || '').trim();
        if (scope) {
          scopeNotesChecked += 1;
          // Anchored to the words, not to digit order: a flat /\d+/g stream
          // re-attributes captures the moment the sentence gains a number.
          const head = scope.match(/^Showing (\d+) of (\d+) active dimensions/);
          assert.ok(head, `${route} inventory scope note lost its expected shape: "${scope}"`);
          const atFullCoverage = Number(scope.match(/(\d+) more at full coverage/)?.[1] ?? 0);
          const omittedForBrevity = Number(scope.match(/(\d+) omitted for brevity/)?.[1] ?? 0);
          assert.equal(
            Number(head[1]) + atFullCoverage + omittedForBrevity,
            Number(head[2]),
            `${route} inventory scope note does not account for every active dimension: "${scope}"`,
          );
        }
        const subThresholdObserved = [...document.querySelectorAll('[data-country-analysis] ul.routes li')]
          .map((node) => (node.textContent || '').trim())
          .filter((text) => /;\s*observed\.$/.test(text))
          // NaN, not 100, when a row stops matching: a default that reads as
          // "above the floor" would silently empty this list and pass the page.
          .filter((text) => !(Number(text.match(/(\d+)% coverage/)?.[1] ?? NaN)
            >= SUPPORTED_READING_MIN_COVERAGE * 100));
        const thresholdNote = (document.querySelector('[data-inventory-support-threshold]')?.textContent || '').trim();
        if (thresholdNote) thresholdNotesChecked += 1;
        assert.equal(
          subThresholdObserved.length > 0,
          thresholdNote !== '',
          `${route} shows ${subThresholdObserved.length} sub-threshold observed rows but ${thresholdNote ? 'explains' : 'never explains'} the support threshold`,
        );
      }
      assert.ok(
        scopeNotesChecked >= 20,
        `the arithmetic sweep is vacuous: only ${scopeNotesChecked} of ${unrankedCorpusCountries.length} unranked pages published a scope note`,
      );
      assert.ok(
        thresholdNotesChecked >= 15,
        `the support-threshold sweep is vacuous: only ${thresholdNotesChecked} of ${unrankedCorpusCountries.length} unranked pages published a threshold note`,
      );
      const syria = read(outDir, 'countries/syria/index.html');
      assert.match(syria, /Macro-fiscal position/);
      assert.match(syria, /IMF/);
      const expectedMicrostateReadings = {
        TV: { id: 'borderSecurity', label: 'Border security', source: 'UCDP' },
        SM: { id: 'liquidReserveAdequacy', label: 'Liquid-reserve adequacy', source: 'World Bank' },
        MO: { id: 'importConcentration', label: 'Import concentration', source: 'UN Comtrade' },
      };
      for (const code of ['TV', 'SM', 'MO']) {
        const country = countryByCode.get(code);
        const html = read(outDir, `countries/${country.slug}/index.html`);
        const evidence = unpublishedHeadingParagraph(html, 'What the snapshot does cover');
        const expected = expectedMicrostateReadings[code];
        const dimension = country.domains
          .flatMap((domain) => domain.dimensions || [])
          .find((candidate) => candidate.id === expected.id);
        assert.ok(dimension, `${code} fixture must retain ${expected.id}`);
        const expectedReading = `${expected.label} ${Number(dimension.score).toFixed(1).replace(/\.0$/, '')} (${Math.round(Number(dimension.coverage) * 100)}%)`;
        assert.ok(evidence.includes(expectedReading), `${code} must publish ${expectedReading}`);
        assert.match(
          evidence,
          /supported dimension readings|dimensions carry usable observed inputs|dimension measurements backed by observed data/,
        );
        assert.match(evidence, new RegExp(expected.source));
        assert.doesNotMatch(evidence, /Observed feeds/);
        assert.match(evidence, /none is an overall score or country rank|rather than a hidden composite result|publication rule blocks an overall number/);
      }
      const andorra = read(outDir, 'countries/andorra/index.html');
      assert.doesNotMatch(andorra, /<summary>What is Andorra&#39;s Country Instability Index\?<\/summary>/);
      assert.equal(countryByCode.get('AD')?.lowConfidence, false);
      const andorraDataset = JSON.parse(read(outDir, 'countries/andorra/resilience.json'));
      assert.equal(andorraDataset.confidence, 'standard');
      assert.equal(andorraDataset.sourceStatus, 'unpublished');
      assert.ok(andorra.includes(`coverage is ${Math.round(countryByCode.get('AD').dimensionCoverage * 100)}%`));
      assert.match(andorra, /recorded population of at least 200,000/);
      assert.match(andorra, /<span>Confidence<\/span><strong>Standard<\/strong>/);
      assert.doesNotMatch(andorra, /flagged low-confidence/);
      assert.doesNotMatch(
        andorra,
        /a low-confidence listing/,
        'covered-ineligible meta description must not call a standard-confidence snapshot low-confidence',
      );
      assert.match(andorra, /an unpublished listing/);
      assert.match(andorra, /in the rankable universe as a UN member/);
      assert.match(
        andorra,
        /Sovereign fiscal buffer<\/strong>: 0% coverage; not applicable/,
      );
      assert.doesNotMatch(
        andorra,
        /sovereign-wealth records does not contribute/,
      );
      const iraq = countryByCode.get('IQ');
      assert.ok(iraq, 'snapshot must include unpublished Iraq');
      const iraqHtml = read(outDir, 'countries/iraq/index.html');
      const iraqWhy = unpublishedHeadingParagraph(iraqHtml, 'Why Iraq is unpublished');
      assert.equal(iraqWhy, describeHeadlineIneligibilityReason(iraq));
      assert.match(iraqWhy, /recorded population of at least 200,000/);
      assert.doesNotMatch(iraqWhy, /below the 65% ranking floor/);
      assert.doesNotMatch(
        iraqHtml,
        /Iraq.{0,120}(fewer than 200,000|microstate)|microstate.{0,80}Iraq/,
        'Iraq copy must not imply the country is below the 200,000 population gate',
      );
      for (let left = 0; left < unrankedArticles.length; left += 1) {
        for (let right = left + 1; right < unrankedArticles.length; right += 1) {
          const share = pairwiseUniqueShare(unrankedArticles[left].text, unrankedArticles[right].text);
          assert.ok(
            share >= 0.4,
            `${unrankedArticles[left].route} and ${unrankedArticles[right].route} unranked pair must be at least 40% unique, got ${(share * 100).toFixed(1)}%`,
          );
        }
      }
      const microstateMainPages = unrankedArticles.filter(({ code }) => ['TV', 'SM', 'MO'].includes(code));
      for (let left = 0; left < microstateMainPages.length; left += 1) {
        for (let right = left + 1; right < microstateMainPages.length; right += 1) {
          const share = pairwiseUniqueShare(
            microstateMainPages[left].mainText,
            microstateMainPages[right].mainText,
          );
          assert.ok(
            share >= 0.4,
            `${microstateMainPages[left].route} and ${microstateMainPages[right].route} main content must be at least 40% unique, got ${(share * 100).toFixed(1)}%`,
          );
        }
      }
      const coverageStoryExpectations = {
        TV: { source: /World Bank/, reason: /very small reporting population falls below the standalone reporting thresholds/ },
        MO: { source: /WHO and Reporters Without Borders/, reason: /included in China series in others/ },
        SM: { source: /UN Comtrade/, reason: /Very small sovereign states do not receive a complete standalone record/ },
      };
      for (const [code, expected] of Object.entries(coverageStoryExpectations)) {
        const country = countryByCode.get(code);
        const html = read(outDir, `countries/${country.slug}/index.html`);
        const document = htmlDocument(html, `https://www.worldmonitor.app/countries/${country.slug}/`);
        const story = document.querySelector('[data-country-coverage-story]')?.textContent || '';
        assert.match(story, expected.source, `${country.name} must name its excluding source`);
        assert.match(story, expected.reason, `${country.name} must explain its own source gap`);
      }
      const similarity = auditMicrostateCorpusSimilarity({ corpusDir: outDir });
      for (const pair of similarity.pairs) {
        assert.ok(
          pair.jaccard <= similarity.threshold,
          `${pair.codes.join(' / ')} 5-gram Jaccard ${(pair.jaccard * 100).toFixed(1)}% must be within five points of the ${(similarity.floor.jaccard * 100).toFixed(1)}% ranked-page floor`,
        );
      }
      assert.ok(
        similarity.maskedSentenceSharing.share < 0.4,
        `masked sentences shared across TV / MO / SM must be below 40%, got ${(similarity.maskedSentenceSharing.share * 100).toFixed(1)}%`,
      );

      const liveRiskScript = read(outDir, 'tools/live-tools.js');
      assert.match(liveRiskScript, /\/api\/wm-session/);
      assert.match(liveRiskScript, /\/api\/intelligence\/v1\/get-country-risk\?country_code=/);
      assert.match(liveRiskScript, /credentials:\s*'include'/);
      assert.match(liveRiskScript, /preflightSession:\s*true/);
      assert.match(liveRiskScript, /response\.status === 401/);
      assert.match(liveRiskScript, /payload\.upstreamUnavailable === true/);

      const norwayLd = jsonLdObjects(norway);
      const norwayWebPage = norwayLd.find((entry) => entry['@type'] === 'WebPage');
      assert.ok(norwayWebPage?.about?.['@type'] === 'Country' && norwayWebPage.about?.name === 'Norway');
      assert.equal(norwayWebPage?.mainEntity?.['@type'], 'Dataset');
      assert.equal(
        norwayLd.some((entry) => entry['@type'] === 'Dataset'),
        false,
        'generic country JSON-LD must keep its resilience Dataset embedded in WebPage.mainEntity',
      );
      assert.equal(norwayWebPage?.primaryImageOfPage?.['@type'], 'ImageObject');
      assert.equal(
        norwayWebPage?.primaryImageOfPage?.contentUrl,
        'https://www.worldmonitor.app/favico/og-image.png',
      );
      assert.ok(norwayLd.some((entry) => entry['@type'] === 'BreadcrumbList'));
      const switzerland = read(outDir, 'countries/switzerland/index.html');
      assert.match(switzerland, /<strong>Official name:<\/strong> Swiss Confederation/);
      const switzerlandWebPage = jsonLdObjects(switzerland).find((entry) => entry['@type'] === 'WebPage');
      assert.ok(switzerlandWebPage?.about?.alternateName?.includes('Swiss Confederation'));
      assert.equal(switzerlandWebPage?.about?.sameAs, 'https://www.wikidata.org/wiki/Q39');
      const norwayDataset = norwayLd
        .flatMap((entry) => collectDatasets(entry))
        .find((entry) => entry['@id']?.endsWith('#resilience-dataset'));
      assert.ok(norwayDataset, 'country page must expose a Dataset mainEntity');
      // Compare against the live resilience clock, not a calendar date: the
      // monthly snapshot refresh advances capturedAt, and a frozen copy of it
      // is exactly the #7533 failure class.
      assert.equal(
        norwayDataset.dateModified,
        clock.resilience.capturedAt,
        'country Dataset dateModified must track the published snapshot',
      );
      assertSourceDerivedTemporalCoverage(norwayDataset, {
        route: '/countries/norway/',
        observationInterval: manifest.sections.countries.sourceCapturedAt,
        lastmod: pageLastmod(norway),
      });
      assert.equal(norwayDataset.isAccessibleForFree, true);
      assert.ok(norwayDataset.includedInDataCatalog?.['@id']?.includes('#data-catalog'));
      assert.match(
        JSON.stringify(norwayDataset.distribution),
        /\/countries\/norway\/resilience\.json/,
      );
      assert.doesNotMatch(
        JSON.stringify(norwayDataset.distribution),
        /\/api\//,
        'country Dataset downloads must be static artifacts, not API routes',
      );
      const norwaySnapshot = JSON.parse(read(outDir, 'countries/norway/resilience.json'));
      assert.equal(norwaySnapshot.countryCode, 'NO');
      assert.equal(norwaySnapshot.dataset, 'country-resilience-snapshot');
      assert.match(norway, /href="\/countries\/norway\/resilience\.json"/);
      assert.equal(
        norwayDataset.spatialCoverage?.identifier,
        'NO',
        'country Dataset spatialCoverage must identify the country by code',
      );
      assert.equal(
        norwayDataset.spatialCoverage?.geo?.['@type'],
        'GeoShape',
        'country Dataset spatialCoverage must carry the bbox as a GeoShape',
      );
      assertDataCatalogPresent(norway, '/countries/norway/');

      const russiaDataset = jsonLdObjects(read(outDir, 'countries/russia/index.html'))
        .flatMap(entry => collectDatasets(entry))
        .find(entry => entry.spatialCoverage?.identifier === 'RU');
      assert.deepEqual(russiaDataset.spatialCoverage.geo, [
        { '@type': 'GeoShape', box: '41.21 19.6 81.29 180' },
        { '@type': 'GeoShape', box: '41.21 -180 81.29 -169.7' },
      ], 'Russia metadata must describe two ordinary boxes across the dateline');

      const chokepointsIndex = read(outDir, 'chokepoints/index.html');
      const chokepointsDocument = htmlDocument(
        chokepointsIndex,
        'https://www.worldmonitor.app/chokepoints/',
      );
      assert.equal(chokepointsDocument.querySelector('.eyebrow')?.textContent, 'For supply-chain risk teams');
      const chokepointRows = [...chokepointsDocument.querySelectorAll(
        'table[data-chokepoint-status] tbody tr',
      )];
      assert.equal(chokepointRows.length, corpusData.chokepoints.length);
      for (const chokepoint of corpusData.chokepoints) {
        const pulse = corpusData.livePulse.chokepoints[chokepoint.id];
        const row = chokepointRows.find((candidate) => (
          candidate.querySelector('a')?.getAttribute('href') === `/chokepoints/${chokepoint.slug}/`
        ));
        assert.ok(row, `chokepoint hub is missing ${chokepoint.displayName}`);
        assert.ok(row.querySelector('[data-hub-region]')?.textContent.trim());
        assert.equal(Number(row.querySelector('[data-hub-score]')?.textContent), Number(pulse.disruptionScore));
        assert.equal(row.querySelector('[data-hub-status]')?.textContent.trim(), pulse.status);
        assert.equal(
          row.querySelector('[data-hub-congestion]')?.textContent.trim(),
          pulse.aisSnapshotAvailable === true ? pulse.congestion : 'Not reported',
        );
        assert.equal(row.querySelector('time[data-hub-updated]')?.getAttribute('datetime'), pulse.asOf);
      }
      assert.ok(
        chokepointRows.some((row) => row.querySelector('[data-hub-score]')?.textContent.trim() === '0'),
        'chokepoint hub must publish a numeric zero score',
      );
      assert.match(chokepointsIndex, /Persian Gulf ↔ Gulf of Oman/);
      assert.ok(chokepointsIndex.includes(corpusData.sources.livePulseSnapshot));
      assert.ok(chokepointsIndex.includes(corpusData.sources.chokepointRegistry));
      assert.doesNotMatch(chokepointsIndex, /\b\d+ routes?\b/i, 'chokepoint index must not expose raw "N routes" counts');
      for (const chokepoint of corpusData.chokepoints.filter((entry) => entry.id.includes('_'))) {
        assert.ok(!chokepointsIndex.includes(chokepoint.id), `chokepoint hub must not expose raw id ${chokepoint.id}`);
      }
      const chokepointsLd = jsonLdObjects(chokepointsIndex);
      const chokepointCollection = chokepointsLd.find((entry) => entry['@type'] === 'CollectionPage');
      const chokepointDataset = chokepointsLd.find((entry) => entry['@type'] === 'Dataset');
      const chokepointItemList = chokepointsLd.find((entry) => entry['@type'] === 'ItemList');
      const chokepointFaq = chokepointsLd.find((entry) => entry['@type'] === 'FAQPage');
      const chokepointCatalog = chokepointsLd.find((entry) => entry['@type'] === 'DataCatalog');
      assert.ok(chokepointDataset && chokepointItemList && chokepointFaq && chokepointCatalog);
      assertDefaultSpeakable(chokepointCollection, 'chokepoints hub CollectionPage');
      assert.doesNotMatch(chokepointsDocument.title, /\blive\b/i, 'built chokepoint hub title must not claim live status');
      assert.ok(chokepointsDocument.title.includes(corpusData.livePulse.capturedAt), 'built chokepoint hub title must state its capture date');
      const chokepointLede = chokepointsDocument.querySelector('.lede')?.textContent ?? '';
      assert.doesNotMatch(chokepointLede, /\blive\b/i, 'built chokepoint hub lede must not claim live status');
      assert.ok(chokepointLede.includes(corpusData.livePulse.capturedAt), 'built chokepoint hub lede must state its capture date');
      assert.doesNotMatch(chokepointCollection.description, /\blive\b/i, 'built chokepoint hub CollectionPage description must not claim live status');
      assert.ok(chokepointCollection.description.includes(corpusData.livePulse.capturedAt), 'built chokepoint hub CollectionPage description must state its capture date');
      assert.deepEqual(chokepointCollection.mainEntity, {
        '@id': 'https://www.worldmonitor.app/chokepoints/#status-dataset',
      });
      assert.deepEqual(chokepointDataset.mainEntity, {
        '@id': 'https://www.worldmonitor.app/chokepoints/#status-list',
      });
      assert.equal(chokepointItemList['@id'], 'https://www.worldmonitor.app/chokepoints/#status-list');
      assert.equal(chokepointItemList.numberOfItems, corpusData.chokepoints.length);
      assert.equal(chokepointItemList.itemListElement.length, corpusData.chokepoints.length);
      assert.equal(chokepointItemList.itemListOrder, 'https://schema.org/ItemListUnordered');
      assert.deepEqual(chokepointDataset.creator, {
        '@id': 'https://www.worldmonitor.app/#organization',
        '@type': 'Organization',
        name: 'World Monitor',
        url: 'https://www.worldmonitor.app/',
      });
      assert.ok(chokepointDataset.license);
      assert.doesNotMatch(
        chokepointDataset.description,
        /\blive\b/i,
        'frozen weekly chokepoint snapshot dataset must not describe itself as live',
      );
      assert.ok(
        chokepointDataset.description.includes(corpusData.livePulse.capturedAt),
        'frozen weekly chokepoint snapshot dataset description must state its capture date',
      );
      assert.equal(chokepointDataset.datePublished, corpusData.livePulse.capturedAt);
      const latestChokepointUpdate = Object.values(corpusData.livePulse.chokepoints)
        .map((pulse) => pulse.asOf)
        .sort()
        .at(-1);
      assert.equal(chokepointDataset.dateModified, latestChokepointUpdate);
      const chokepointArtifact = JSON.parse(read(outDir, 'chokepoints/status.json'));
      assert.equal(
        chokepointDataset.temporalCoverage,
        datasetObservationCoverage(chokepointArtifact.chokepoints.map((row) => row.observedAt)),
      );
      assert.ok(chokepointDataset.measurementTechnique);
      assert.ok(chokepointDataset.variableMeasured.length >= 3);
      assert.equal(chokepointDataset.distribution['@type'], 'DataDownload');
      assert.equal(chokepointDataset.includedInDataCatalog['@id'], chokepointCatalog['@id']);

      const archiveDataset = chokepointsLd.find((entry) => entry['@id']?.endsWith('#daily-archive'));
      assert.ok(archiveDataset, 'chokepoint hub must describe the daily open-data archive');
      assert.equal(archiveDataset['@type'], 'Dataset');
      assert.equal(archiveDataset.identifier, OPEN_DATA_DATASET_ID);
      assert.equal(archiveDataset.license, OPEN_DATA_LICENSE.url);
      assert.notEqual(archiveDataset.license, chokepointDataset.license.url, 'the archive is CC BY, not the Terms of Service');
      assert.equal(CHOKEPOINT_OPEN_DATA.basePath, `/${OPEN_DATA_OUT_DIR.replace(/^public\//, '')}/`);
      assert.deepEqual(
        archiveDataset.distribution.map((item) => [item.encodingFormat, item.contentUrl]),
        [
          ['application/json', 'https://www.worldmonitor.app/data/v1/chokepoints/latest.json'],
          ['text/csv', 'https://www.worldmonitor.app/data/v1/chokepoints/latest.csv'],
        ],
      );
      assert.equal(archiveDataset.url, 'https://www.worldmonitor.app/data/v1/chokepoints/README.md');
      const openDataSection = chokepointsDocument.querySelector('[data-chokepoint-open-data]');
      assert.match(openDataSection?.textContent ?? '', /CC BY 4\.0/);
      assert.equal(openDataSection.querySelector('a[rel="license"]')?.getAttribute('href'), OPEN_DATA_LICENSE.url);
      assert.deepEqual(
        [...chokepointsDocument.querySelectorAll('[data-chokepoint-open-data-files] a')].map((link) => link.getAttribute('href')),
        ['latest.json', 'latest.csv', 'index.json', 'README.md', 'schema.json'].map((name) => `/data/v1/chokepoints/${name}`),
      );
      for (const name of ['README.md', 'schema.json']) {
        assert.ok(existsSync(join(repoRoot, 'public/data/v1/chokepoints', name)), `${name} is a committed static file`);
      }
      for (const [index, listEntry] of chokepointItemList.itemListElement.entries()) {
        const visibleRow = chokepointRows[index];
        assert.equal(listEntry.url, visibleRow.querySelector('a').href);
        assert.equal(listEntry.item.url, visibleRow.querySelector('a').href);
        const properties = Object.fromEntries(
          listEntry.item.additionalProperty.map((property) => [property.name, property.value]),
        );
        assert.equal(properties['Disruption score'], Number(visibleRow.querySelector('[data-hub-score]').textContent));
        assert.equal(properties.Status, visibleRow.querySelector('[data-hub-status]').textContent.trim());
        const itemPulse = corpusData.livePulse.chokepoints[corpusData.chokepoints[index].id];
        if (itemPulse?.aisSnapshotAvailable === true) {
          assert.equal(properties['AIS congestion'], visibleRow.querySelector('[data-hub-congestion]').textContent.trim());
        } else {
          assert.equal(properties['AIS congestion'], undefined);
        }
      }
      const chokepointFaqHeadings = [...chokepointsDocument.querySelectorAll('h2[data-chokepoint-hub-faq]')];
      const chokepointQuestions = chokepointFaqHeadings
        .map((heading) => heading.textContent.trim());
      assert.ok(chokepointQuestions.length >= 2 && chokepointQuestions.every((question) => question.endsWith('?')));
      assert.equal(chokepointFaq.mainEntity.length, chokepointQuestions.length);
      for (const question of chokepointQuestions) {
        const heading = chokepointFaqHeadings
          .find((candidate) => candidate.textContent.trim() === question);
        const visibleAnswer = heading.nextElementSibling?.textContent.trim();
        const schemaQuestion = chokepointFaq.mainEntity.find((entry) => entry.name === question);
        assert.equal(schemaQuestion?.acceptedAnswer?.text, visibleAnswer);
      }
      const scoreAnswer = chokepointFaq.mainEntity.find(
        (entry) => entry.name === 'How does World Monitor score chokepoint status?',
      )?.acceptedAnswer?.text;
      // Exact clauses, not per-label presence: a hand-written answer that keeps
      // all four inputs and splices PortWatch movement in as a fifth passes any
      // containment check, and that is the #7614 defect verbatim.
      const proseList = (items) => `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
      assert.ok(
        scoreAnswer.includes(
          `scores each waterway 0-100 from ${proseList(CHOKEPOINT_SCORE_INPUTS.map((input) => input.label))}.`,
        ),
        'the hub FAQ must publish exactly the canonical score inputs, in order',
      );
      assert.ok(
        scoreAnswer.includes(
          `${proseList([...CHOKEPOINT_SCORE_CONTEXT_ONLY])} are published as context rather than score inputs.`,
        ),
        'the hub FAQ must disclose exactly the canonical context-only metrics',
      );
      assert.doesNotMatch(
        chokepointFaq.mainEntity.map((entry) => entry.acceptedAnswer.text).join(' '),
        /Green means open|Yellow means restricted|Red means effectively closed|maps? to passage status/,
      );
      const sparseMetricsAnswer = chokepointFaq.mainEntity.find(
        (entry) => entry.name === 'Why do some chokepoint pages show fewer metrics than others?',
      )?.acceptedAnswer?.text;
      assert.match(
        sparseMetricsAnswer,
        /The latest daily transit count, its 7-day average and the week-over-week movement are IMF PortWatch figures and are withheld together when PortWatch has no history for the waterway; the year-earlier comparison is omitted when no baseline was stored/,
        'the hub FAQ must describe the PortWatch figures as one source and the baseline comparison as separately omittable',
      );
      assert.doesNotMatch(
        sparseMetricsAnswer,
        /each depend on their own source availability|either can appear without the other/,
        'the hub FAQ must not describe the daily count and the movement as independent sources now that both are PortWatch',
      );
      assert.match(
        sparseMetricsAnswer,
        /Unavailable values can appear as an em dash or be hidden/,
        'the hub FAQ must describe both missing-value renderings used by chokepoint pages',
      );

      const [firstChokepoint] = corpusData.chokepoints;
      const validPulse = corpusData.livePulse.chokepoints[firstChokepoint.id];
      for (const [label, pulse] of [
        ['null score', { ...validPulse, disruptionScore: null }],
        ['empty score', { ...validPulse, disruptionScore: '' }],
        ['non-decimal score', { ...validPulse, disruptionScore: '40 points' }],
        ['negative score', { ...validPulse, disruptionScore: -1 }],
        ['score above 100', { ...validPulse, disruptionScore: 101 }],
        ['missing status', { ...validPulse, status: '' }],
        ['missing observed AIS congestion', { ...validPulse, congestion: '', aisSnapshotAvailable: true }],
        ['impossible timestamp', { ...validPulse, asOf: '2026-02-31T13:37:22.049Z' }],
      ]) {
        const invalidLivePulse = {
          ...corpusData.livePulse,
          chokepoints: {
            ...corpusData.livePulse.chokepoints,
            [firstChokepoint.id]: pulse,
          },
        };
        assert.throws(
          () => buildChokepointHubRows(corpusData.chokepoints, invalidLivePulse),
          new RegExp(`Chokepoint hub pulse is invalid for ${firstChokepoint.id}`),
          `${label} must fail the chokepoint hub build`,
        );
      }
      const missingPulse = {
        ...corpusData.livePulse,
        chokepoints: { ...corpusData.livePulse.chokepoints },
      };
      delete missingPulse.chokepoints[firstChokepoint.id];
      assert.throws(
        () => buildChokepointHubRows(corpusData.chokepoints, missingPulse),
        new RegExp(`missing ${firstChokepoint.id}`),
        'a missing registry member must fail the chokepoint hub build',
      );
      const extraPulse = {
        ...corpusData.livePulse,
        chokepoints: {
          ...corpusData.livePulse.chokepoints,
          obsolete_strait: validPulse,
        },
      };
      assert.throws(
        () => buildChokepointHubRows(corpusData.chokepoints, extraPulse),
        /unexpected obsolete_strait/,
        'an extra pulse key must fail the chokepoint hub build',
      );

      const sourcesPage = read(outDir, 'sources/index.html');
      const sourcePages = manifest.sections.sources.routes.map((route) => ({
        route, html: read(outDir, `${route.slice(1)}index.html`),
      }));
      const sourcesCatalogHtml = sourcePages.map(({ html }) => html).join('\n');
      // The deployed Markdown converter omits navigation. The directory must
      // survive as content, including later pages that have no domain card.
      const contentHtml = sourcesPage.replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, '');
      const sourceMarkdown = htmlToMarkdown(contentHtml, 'Sources');
      const llmsFull = buildLlmsFullText({ rootDir: repoRoot });
      for (const { route } of sourcePages) {
        assert.ok(sourceMarkdown.includes(`](${route})`), `${route} must be a Markdown content link`);
        assert.ok(llmsFull.includes(`](https://www.worldmonitor.app${route})`), `${route} must be linked in llms-full.txt`);
      }
      for (const { route, html } of [{ route: '/sources/', html: sourcesPage }, ...sourcePages]) {
        const rawBytes = Buffer.byteLength(html, 'utf8');
        const brotliBytes = brotliCompressSync(Buffer.from(html), {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
        }).length;
        // After splitting: hub 60 KB; largest leaf 100 KB / 12.3 KB Brotli.
        // New providers add pages automatically. These limits guard template bloat.
        assert.ok(rawBytes <= 150_000, `${route} raw size ${rawBytes} B exceeds 150000 B`);
        assert.ok(brotliBytes <= 20_000, `${route} Brotli size ${brotliBytes} B exceeds 20000 B`);
        assert.ok((html.match(/<[a-z][^>]*>/gi) || []).length <= 1_200, `${route} exceeds the 1200 opening-tag rendering budget`);
        assert.ok((html.match(/class="provider-card"/g) || []).length <= 60, `${route} must paginate beyond 60 providers`);
        assert.ok(html.includes(`rel="canonical" href="https://www.worldmonitor.app${route}"`));
      }
      assert.doesNotMatch(sourcesPage, /class="provider-card"/, 'the directory must not eagerly render all provider cards');
      const sourceNodes = jsonLdObjects(sourcesPage);
      const directoryList = sourceNodes.find((node) => node['@type'] === 'CollectionPage').mainEntity;
      assert.equal(directoryList.numberOfItems, sourcePages.length);
      assert.deepEqual(directoryList.itemListElement.map((entry) => new URL(entry.url).pathname), manifest.sections.sources.routes);
      const unescapeAttribute = decodeHtmlAttribute;
      const listedProviders = [];
      const listedUrls = [];
      for (const { route, html } of sourcePages) {
        assert.ok(sourcesPage.includes(`href="${route}"`), `${route} must be linked from the no-script directory`);
        const list = jsonLdObjects(html).find((node) => node['@type'] === 'CollectionPage').mainEntity;
        const cards = new Map([...html.matchAll(/<article class="provider-card" id="([^"]+)" data-provider="([^"]*)"/g)]
          .map((match) => [match[1], unescapeAttribute(match[2])]));
        assert.equal(list.numberOfItems, cards.size);
        assert.equal(list.itemListOrder, 'https://schema.org/ItemListUnordered');
        list.itemListElement.forEach((entry, index) => {
          assert.equal(entry['@type'], 'ListItem');
          assert.equal(entry.position, index + 1);
          const url = new URL(entry.url);
          assert.equal(url.pathname, route);
          const provider = cards.get(url.hash.slice(1));
          assert.ok(provider, `${entry.url} must resolve to its static provider card`);
          assert.equal(entry.name, corpusData.sourceCatalog.find((item) => item.provider === provider).displayName);
          listedProviders.push(provider);
          listedUrls.push(url.pathname + url.hash);
        });
      }
      assert.deepEqual([...listedProviders].sort(), corpusData.sourceCatalog.map((provider) => provider.provider).sort());
      assert.equal(listedProviders.length, corpusData.sourceStats.providerCount, 'the linked static inventory must match the published provider count');
      const catalog = sourceNodes.find((node) => node['@type'] === 'DataCatalog');
      assert.equal(catalog.dataset.length, corpusData.crises.length + 1);
      for (const dataset of catalog.dataset) {
        assert.ok(dataset['@id'], `${dataset.name} must reuse its detail-page identity`);
        assert.equal(dataset['@type'], 'Dataset');
        for (const field of ['name', 'description']) {
          assert.ok(typeof dataset[field] === 'string' && dataset[field].trim(),
            `${dataset['@id']} must carry ${field} on the catalog page`);
        }
        const detailPath = new URL(dataset['@id']).pathname.slice(1) + 'index.html';
        const details = jsonLdObjects(read(outDir, detailPath)).flatMap((node) => collectDatasets(node));
        const detail = details.find((node) => node['@id'] === dataset['@id']);
        assert.ok(detail, `${dataset['@id']} must identify a Dataset on the generated detail page`);
        for (const field of ['name', 'description', 'url', 'creator', 'license', 'keywords', 'distribution']) {
          assert.ok(dataset[field], `${dataset['@id']} must carry ${field}`);
          assert.deepEqual(dataset[field], detail[field], `${dataset['@id']} ${field} must match its detail page`);
        }
      }
      assert.match(sourcesPage, /<h1>See every source behind World Monitor\.<\/h1>/);
      assert.match(sourcesPage, /<link rel="canonical" href="https:\/\/www\.worldmonitor\.app\/sources\/">/);
      assert.doesNotMatch(sourcesPage, /id="app"/, 'sources page must be raw static HTML, not the SPA shell');
      // The hero counts render from the committed attribution manifest with the
      // same active-host predicate as scripts/source-attribution.mjs
      // sourceAttributionStats — a formula fork would advertise numbers the
      // audited docs inventory does not back.
      const attributionManifest = JSON.parse(
        readFileSync(join(repoRoot, 'shared/source-attribution-manifest.json'), 'utf8'),
      );
      const activeAttributionEntries = rawManifestActiveEntries(attributionManifest);
      const activeProviderNames = rawCatalogProviderNames(attributionManifest);
      assert.ok(
        sourcesPage.includes(`<strong>${activeAttributionEntries.length}</strong>`),
        'sources page must render the tracked active-host count',
      );
      assert.match(
        sourcesPage,
        new RegExp(`${activeProviderNames.size} active providers across ${activeAttributionEntries.length} observed source hosts`),
        'sources page must label provider and host counts as different inventory layers',
      );
      assert.match(sourcesPage, /id="source-search"/);
      assert.match(sourcesPage, /id="source-country"/);
      assert.match(sourcesPage, /id="source-coverage"/);
      assert.match(sourcesPage, />Country of origin</);
      assert.match(sourcesPage, />Country covered</);
      assert.match(sourcesPage, /data-source-catalog/);
      assert.match(sourcesPage, /data-source-filter="all"/);
      const renderedProviders = [...sourcesCatalogHtml.matchAll(/data-provider="([^"]+)"/g)]
        .map((match) => match[1]);
      assert.equal(
        renderedProviders.length,
        activeProviderNames.size,
        'sources page must render one crawlable catalog row for every active provider',
      );
      assert.equal(
        new Set(renderedProviders).size,
        activeProviderNames.size,
        'sources page must not duplicate providers in the complete catalog',
      );
      assert.deepEqual(
        new Set(renderedProviders.map(decodeHtmlAttribute)),
        activeProviderNames,
        'sources page must render the exact active provider set from the attribution manifest',
      );
      assert.match(
        sourcesCatalogHtml,
        /data-provider="L&#39;Orient Today"[\s\S]*?lorientlejour\.com/,
        "sources page must list L'Orient Today under its own host",
      );
      assert.match(
        sourcesCatalogHtml,
        /data-provider="Annahar"[\s\S]*?annahar\.com/,
        'sources page must list Annahar under its own host',
      );
      assert.match(
        sourcesCatalogHtml,
        /data-provider="OKO.press"[\s\S]*?oko\.press/,
        'sources page must list OKO.press under its own host',
      );
      assert.match(
        sourcesCatalogHtml,
        /data-provider="PAP"[\s\S]*?pap\.pl/,
        'sources page must list PAP under its own host',
      );
      assert.doesNotMatch(
        sourcesCatalogHtml,
        /data-provider="news\.google\.com"|<h3>Google News<\/h3>/,
        'sources page must not list Google News as a publisher',
      );
      assert.doesNotMatch(
        sourcesCatalogHtml,
        /FeedBurner-hosted publishers|<h3>FeedBurner/,
        'sources page must not list FeedBurner as a publisher',
      );
      assert.match(
        sourcesCatalogHtml,
        /data-provider="NDTV"[\s\S]*?Origin: India[\s\S]*?Covers: India/,
        'NDTV must appear as an Indian publisher with India coverage',
      );
      assert.match(
        sourcesCatalogHtml,
        /<h3>BBC<\/h3>[\s\S]*?Origin: United Kingdom[\s\S]*?Covers:[^<]*India/,
        'BBC Hindi must keep BBC origin while declaring India coverage',
      );
      assert.match(
        sourcesCatalogHtml,
        /<h3>Reuters<\/h3>[\s\S]*?Origin: United Kingdom[\s\S]*?Covers:[^<]*India/,
        'India-focused Reuters routes must stay Reuters with India coverage',
      );
      assert.doesNotMatch(
        sourcesCatalogHtml,
        /via Google News|acquisition transport/i,
        'the public catalog must not expose feed transport mechanics',
      );
      const renderedDomains = [...sourcesCatalogHtml.matchAll(/data-source-domain="([^"]+)"/g)]
        .map((match) => match[1]);
      assert.equal(renderedDomains.length, activeProviderNames.size);
      assert.ok(renderedDomains.every((domain) => SOURCE_DOMAIN_IDS.has(domain)));
      const renderedKinds = [...sourcesCatalogHtml.matchAll(/data-source-kind="([^"]+)"/g)]
        .map((match) => match[1]);
      const renderedCountries = [...sourcesCatalogHtml.matchAll(/data-source-country="([^"]+)"/g)]
        .map((match) => match[1]);
      assert.equal(renderedCountries.length, activeProviderNames.size);
      assert.ok(renderedCountries.every((country) => /^[a-z]{2}$|^intl$/.test(country)));
      const renderedCoverage = [...sourcesCatalogHtml.matchAll(/data-source-coverage="([^"]*)"/g)]
        .map((match) => match[1]);
      assert.equal(renderedCoverage.length, activeProviderNames.size);
      assert.doesNotMatch(
        sourcesCatalogHtml,
        /audited upstream|audited &amp; attributed/i,
        'inventory reconciliation must not be presented as completed rights review',
      );
      const searchIndex = JSON.parse(read(outDir, 'sources/search-index.json'));
      assert.equal(searchIndex.length, activeProviderNames.size);
      assert.deepEqual(searchIndex.map((entry) => entry.url).sort(), listedUrls.sort(), 'search must index every static provider exactly once');
      for (const entry of searchIndex) {
        const url = new URL(entry.url, 'https://www.worldmonitor.app');
        const html = read(outDir, `${url.pathname.slice(1)}index.html`);
        assert.ok(html.includes(`id="${url.hash.slice(1)}"`), `${entry.url} must resolve`);
      }
      const filterScript = [...sourcesPage.matchAll(/<script nonce="wm-static-bootstrap">([\s\S]*?)<\/script>/g)].at(-1)?.[1];
      assert.ok(filterScript);
      const window = new Window({ url: 'https://www.worldmonitor.app/sources/' });
      window.document.write(sourcesPage);
      let fetchCount = 0;
      let failSearch = true;
      window.fetch = async (url) => {
        assert.equal(url, '/sources/search-index.json');
        fetchCount += 1;
        return { ok: !failSearch, json: async () => searchIndex };
      };
      window.eval(filterScript);
      const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
      await settle();
      assert.equal(fetchCount, 0, 'initial render must not download the global search index');
      const search = window.document.getElementById('source-search');
      const results = () => [...window.document.querySelectorAll('.source-result')];
      const change = async (id, value) => {
        const field = window.document.getElementById(id);
        field.value = value;
        field.dispatchEvent(new window.Event(id === 'source-search' ? 'input' : 'change'));
        await settle();
      };
      await change('source-search', 'Hyperliquid');
      assert.match(window.document.getElementById('source-results').textContent, /Search is unavailable/);
      assert.equal(window.document.getElementById('source-no-results').hidden, true, 'failure must not claim no matching providers');
      failSearch = false;
      await change('source-search', 'Hyperliquid');
      assert.equal(results().length, 1, 'global search must find providers across domain pages');
      assert.ok(results()[0].href.includes('/sources/finance/'));
      await change('source-search', 'a provider that cannot exist');
      assert.equal(results().length, 0);
      assert.equal(window.document.getElementById('source-no-results').hidden, false);
      await change('source-search', '');
      await change('source-domain', 'news');
      assert.equal(results().length, 60, 'search must cap live result nodes');
      const firstResults = results().map((link) => link.href);
      window.document.getElementById('source-more').click();
      await settle();
      assert.equal(results().length, 60);
      assert.ok(results().every((link) => !firstResults.includes(link.href)), 'next page must advance results');
      window.document.querySelector('[data-source-filter="all"]').click();
      await settle();
      assert.equal(results().length, 0, 'reset must restore the small directory');
      await change('source-country', 'hu');
      assert.equal(results().length, searchIndex.filter((entry) => entry.country === 'hu').length);
      assert.equal(window.document.getElementById('source-country-note').textContent, SOURCE_COUNTRY_FILTER_NOTE);
      await change('source-country', 'all');
      await change('source-coverage', 'in');
      assert.ok(results().some((link) => link.textContent.startsWith('BBC')));
      assert.ok(results().some((link) => link.textContent.startsWith('NDTV')));
      await change('source-country', 'in');
      assert.ok(results().some((link) => link.textContent.startsWith('NDTV')));
      assert.ok(results().every((link) => !link.textContent.startsWith('BBC')));
      await change('source-domain', 'news');
      await change('source-kind', 'feed');
      await change('source-search', 'NDTV');
      const expected = searchIndex.filter((entry) => entry.search.includes('ndtv') && entry.country === 'in'
        && entry.coverage.includes('in') && entry.domain === 'news' && entry.kinds.includes('feed'));
      assert.deepEqual(results().map((link) => new URL(link.href).pathname + new URL(link.href).hash), expected.map((entry) => entry.url));
      assert.ok(expected.length > 0, 'combined filters must retain a real provider');
      assert.equal(fetchCount, 2, 'a failed fetch must retry, then filter changes reuse the index');
      window.close();
      const bookmark = searchIndex.find((entry) => entry.name === 'Hyperliquid');
      const bookmarkWindow = new Window({ url: `https://www.worldmonitor.app/sources/${new URL(bookmark.url, 'https://www.worldmonitor.app').hash}` });
      bookmarkWindow.document.write(sourcesPage);
      bookmarkWindow.fetch = async () => ({ ok: true, json: async () => searchIndex });
      bookmarkWindow.eval(filterScript);
      await settle();
      assert.equal(bookmarkWindow.location.pathname + bookmarkWindow.location.hash, bookmark.url, 'old provider bookmarks must reach the new static card');
      bookmarkWindow.close();
      const raceWindow = new Window({ url: 'https://www.worldmonitor.app/sources/' });
      raceWindow.document.write(sourcesPage);
      let finishFetch;
      raceWindow.fetch = () => new Promise((resolve) => { finishFetch = resolve; });
      raceWindow.eval(filterScript);
      const raceSearch = raceWindow.document.getElementById('source-search');
      raceSearch.value = 'Hyperliquid';
      raceSearch.dispatchEvent(new raceWindow.Event('input'));
      raceWindow.document.querySelector('[data-source-filter="all"]').click();
      finishFetch({ ok: true, json: async () => searchIndex });
      await settle();
      assert.equal(raceWindow.document.querySelectorAll('.source-result').length, 0, 'a late search response must not undo reset');
      raceWindow.close();
      assert.doesNotMatch(sourcesPage, /[?&]ref=/);
      assert.match(sourcesPage, /href="\/docs\/data-sources#finance-%26-economics"/);
      assert.match(sourcesPage, /href="\/docs\/source-attribution"/);
      assert.doesNotMatch(sourcesPage, /utm_source=/, 'source-catalog links must not carry utm_source; middleware 308s it away');

      const hormuz = read(outDir, 'chokepoints/strait-of-hormuz/index.html');
      assert.match(hormuz, /<h1>Is the Strait of Hormuz open\?<\/h1>/);
      // The heading keeps the open/closed query. The title and description
      // answer it from the published reading (the traffic band, the share of
      // the year-earlier level and its PortWatch day) and keep the ship-count
      // words (#11421): engines cited pages with the answer in the title ahead
      // of this one (#11509). Asserted against the frozen pulse, not pinned.
      const hormuzPulse = clock.livePulse.chokepoints?.hormuz_strait ?? null;
      const hormuzTitle = hormuz.match(/<title>([^<]*)<\/title>/)[1];
      const hormuzDescription = hormuz.match(/<meta name="description" content="([^"]*)">/)[1];
      if (chokepointAnswerHead({ displayName: 'Strait of Hormuz', pulse: hormuzPulse }) === null) {
        assert.equal(hormuzTitle, 'Strait of Hormuz Ships per Day vs Normal | World Monitor');
        assert.match(hormuzDescription, /^How many ships cross the Strait of Hormuz today\? IMF PortWatch daily transits against the year-earlier normal/);
      } else {
        const portwatchDay = formatPortwatchDay(hormuzPulse.officialLatestDate);
        const titleMatch = hormuzTitle.match(/^Strait of Hormuz \(([A-Z][a-z]{2} \d{1,2})\): (Severely Restricted|Restricted|Reduced|Steady), Ships (\d+(?:\.\d)?%) of Normal$/);
        assert.ok(titleMatch, `Hormuz title states band, share and day: ${hormuzTitle}`);
        assert.equal(titleMatch[1], portwatchDay.replace(/, \d{4}$/, ''));
        assert.ok(hormuzTitle.indexOf(')') < 60, 'the day survives a 60-character cut');
        const descriptionMatch = hormuzDescription.match(/^(Severely restricted|Restricted|Reduced|Steady): Strait of Hormuz ships per day were (\d+(?:\.\d)?%) of normal in the (?:seven|7) days to ([A-Z][a-z]{2} \d{1,2}, \d{4}) \(IMF PortWatch[^)]*\)\. .*?(\d+(?:\.\d)?)(?:\/100| of 100) \((Red|Yellow|Green)\)/);
        assert.ok(descriptionMatch, `Hormuz description states band, share, day and score: ${hormuzDescription}`);
        assert.ok(hormuzDescription.length >= 155 && hormuzDescription.length <= 160, hormuzDescription);
        const [, band, share, day, score, scoreBand] = descriptionMatch;
        assert.equal(band.toLowerCase(), titleMatch[2].toLowerCase());
        assert.equal(share, titleMatch[3]);
        assert.equal(day, portwatchDay);
        assert.equal(Number(score), Number(hormuzPulse.disruptionScore));
        assert.equal(scoreBand, hormuzPulse.status);
        // The head and the answer under the H1 state the same reading.
        const lede = hormuz.match(/<p class="lede answer" data-chokepoint-open-status>([^<]*)<\/p>/)[1];
        assert.ok(lede.startsWith(`${band}: traffic through the Strait of Hormuz was ${share} of its year-earlier level in the seven published days to ${day}`), lede);
        for (const [attribute, key] of [['property', 'og:title'], ['name', 'twitter:title']]) {
          assert.equal(hormuz.match(new RegExp(`<meta ${attribute}="${key}" content="([^"]*)">`))[1], hormuzTitle, key);
        }
        for (const [attribute, key] of [['property', 'og:description'], ['name', 'twitter:description']]) {
          assert.equal(hormuz.match(new RegExp(`<meta ${attribute}="${key}" content="([^"]*)">`))[1], hormuzDescription, key);
        }
        // The WebPage is dated by the reading it states, the day the page shows.
        const webPage = jsonLdObjects(hormuz).find((entry) => entry['@type'] === 'WebPage');
        const shownDay = hormuz.match(/<time data-live-updated datetime="([^"]+)"/)[1].slice(0, 10);
        assert.equal(webPage.dateModified, String(hormuzPulse.asOf).slice(0, 10));
        assert.equal(webPage.dateModified, shownDay);
        assert.equal(webPage.description, hormuzDescription);
        // The middleware rewrites this head from the request-time reading; it
        // must find every tag it replaces in the page the corpus writes.
        assert.match(hormuz, new RegExp(`${CHOKEPOINT_ANSWER_HEAD_ATTRIBUTE}="true"`));
        const requestDay = new Date(Date.parse(hormuzPulse.asOf) + 86_400_000).toISOString().slice(0, 10);
        const rewritten = replaceChokepointAnswerHead(hormuz, { title: 'T', description: 'D', dateModified: requestDay });
        assert.ok(rewritten, 'the built Hormuz head can be rewritten by the middleware');
        assert.match(rewritten, /<title>T<\/title>/);
        assert.equal(jsonLdObjects(rewritten).find((entry) => entry['@type'] === 'WebPage').dateModified, requestDay);
        // The guard's refusal cases run on a fixed page in
        // tests/middleware-live-chokepoint-page.test.mts, whatever this pulse holds.
      }
      assert.ok(hormuzDescription.includes('ships'), 'the description keeps the ship-count query words (#11421)');
      assert.ok(/ships/i.test(hormuzTitle), 'the title keeps the ship-count query words (#11421)');
      const babElMandeb = read(outDir, 'chokepoints/bab-el-mandeb/index.html');
      assert.match(babElMandeb, /<title>Bab el-Mandeb Ship Transits vs a Year Ago \| World Monitor<\/title>/);
      assert.match(babElMandeb, /<meta name="description" content="How many ships cross Bab el-Mandeb today\? IMF PortWatch daily transits against the year-earlier average/);
      // Its year-earlier baseline was already depressed, so no authored copy may call it normal (the status band reads Steady for the same reason).
      assert.doesNotMatch(babElMandeb.match(/<title>[^<]*<\/title>[\s\S]*?<meta name="description" content="[^"]*"/)[0], /\bnormal\b/i);
      assert.ok(babElMandeb.includes('means steady, not back to normal'), 'the FAQ says the baseline is not a normal level');
      for (const [page, name] of [[hormuz, 'the Strait of Hormuz'], [babElMandeb, 'Bab el-Mandeb']]) {
        assert.ok(page.includes(`How many ships pass through ${name} each day?`), `${name} answers the ship-count question in its FAQ`);
      }
      assert.match(hormuz, /<link rel="canonical" href="https:\/\/www\.worldmonitor\.app\/chokepoints\/strait-of-hormuz\/">/);
      assert.match(hormuz, /about 20% of the world.s seaborne crude oil/);
      assert.doesNotMatch(hormuz, /a very large share of the world.s seaborne crude oil/);
      // Deep-link CTA into the live map (pans to + opens the waterway popup).
      assert.match(hormuz, /<a class="cta" href="https:\/\/www\.worldmonitor\.app\/dashboard\?chokepoint=hormuz_strait">Open Strait of Hormuz on the live map/);
      assert.match(hormuz, /href="\/docs\/methodology\/chokepoints"/);
      // Human trade-route names replace the old raw route-id dump.
      assert.match(hormuz, /Persian Gulf → Europe \(Oil\)/);
      assert.doesNotMatch(hormuz, /Canonical ID|Energy baseline|Route IDs:/, 'chokepoint page must not dump raw registry fields');
      // Cross-link to the matching glossary term.
      assert.match(hormuz, /href="\/blog\/glossary\/strait-of-hormuz\/"/);
      assert.match(hormuz, /data-live-chokepoint data-chokepoint-id="hormuz_strait"/);
      assert.match(hormuz, /data-published-pulse/);
      // #7613: keep the open/closed query while answering only from the
      // evidence this snapshot can support. Read the score and band from the
      // committed pulse rather than pinning one capture's wording: the
      // 2026-10-12 refresh moved Hormuz from a partial pulse with no transit
      // count to a full one, and the pinned sentences failed the refresh
      // (#9115). The exact narrative of every chokepoint page is checked
      // against chokepointEvidenceNarrative further down.
      assert.match(hormuz, /<h2>Is the Strait of Hormuz open right now\?<\/h2>/);
      const hormuzPassage = hormuz.match(/data-chokepoint-open-status>([^<]*)</)?.[1] ?? '';
      assert.match(
        hormuzPassage,
        /^(?:(?:Severely restricted|Restricted|Reduced|Steady): traffic through the Strait of Hormuz was [\d.]+% of its year-earlier level in the seven published days to .+ \(IMF PortWatch(?:, latest day \d+ days? old)?\)\. )?As of .+ (?:World Monitor cannot verify operational passage status from this snapshot|The status compares traffic with its year-earlier level; it is not an official open or closed declaration|The (?:Green|Yellow|Red) disruption score is a risk signal; it does not verify unrestricted passage or operational closure)\.$/,
        'the passage answers from source coverage',
      );
      assert.doesNotMatch(
        hormuzPassage,
        /\b(?:is|remains|was)\s+(?:open|closed|reopened)\b/i,
        'the passage must never state a closure verdict',
      );
      const hormuzDriver = hormuz.match(/data-chokepoint-score-driver>([^<]*)</)?.[1] ?? '';
      assert.match(
        hormuzDriver,
        new RegExp(`^The score of ${hormuzPulse.disruptionScore} \\(${hormuzPulse.status}\\) has this evidence basis\\. Configured geopolitical baseline: `),
      );
      assert.match(
        hormuzDriver,
        /Observed score inputs: .+\. Context only \(not score inputs\): AIS event count (?:\(.+\)|unavailable); IMF PortWatch latest daily count (?:\(.+\)|unavailable)\.$/,
      );
      assert.doesNotMatch(hormuz, /data-chokepoint-status-mapping/);
      assert.ok(hormuz.includes(liveScriptTag), 'chokepoint live script must match the production CSP nonce');
      assert.doesNotMatch(hormuz, /id="app"/, 'chokepoint page must be raw static HTML, not the SPA shell');
      assert.doesNotMatch(hormuz, /Connecting…/);
      assert.doesNotMatch(hormuz, /data-chokepoint-score>—/);
      assert.doesNotMatch(hormuz, /data-chokepoint-band>Loading/);
      assert.match(hormuz, /<time data-live-updated datetime="20\d{2}-\d{2}-\d{2}T/);
      assert.match(hormuz, /data-chokepoint-score>\d/);
      // The page headlines the IMF PortWatch official daily count (2026-10-22:
      // the relay's AIS zone-exit count reached the page as "38 transits"
      // against PortWatch's 4). Which branch Hormuz is on follows the committed
      // pulse; a freeze from before the fields existed withholds the figures.
      // The per-chokepoint loop below holds every page to its own record.
      const hormuzDocument = htmlDocument(
        hormuz,
        'https://www.worldmonitor.app/chokepoints/strait-of-hormuz/',
      );
      // The generator's own publish-or-withhold rule and label formatting.
      const hormuzOfficial = chokepointOfficialMetrics(hormuzPulse);
      if (hormuzOfficial.latestTransits != null) {
        assert.ok(
          hormuz.includes(`data-chokepoint-official-transits>${hormuzOfficial.latestTransits}</span><small data-chokepoint-official-date>${hormuzOfficial.latestDate}<`),
          `Hormuz must publish the official count ${hormuzOfficial.latestTransits} with its date`,
        );
        assert.ok(hormuz.includes(`data-chokepoint-official-average>${hormuzOfficial.average}<`));
        assert.match(hormuz, /IMF PortWatch counted \d[\d,]* transits? (?:through the Strait of Hormuz )?on /);
      } else {
        assert.match(hormuz, /data-chokepoint-official-transits>—</);
        assert.doesNotMatch(
          hormuz,
          /data-chokepoint-official-transits>0</,
          'a chokepoint without a published PortWatch day must not render a numeric 0',
        );
        assert.match(hormuz, /data-chokepoint-official-average>—</);
        assert.match(hormuz, /No IMF PortWatch daily transit count is published for this snapshot/);
      }
      assert.match(hormuz, /Daily transit counts are official IMF PortWatch figures/, 'the source is attributed by name');
      assert.doesNotMatch(
        hormuz,
        /Today's transits|data-chokepoint-transits\b|data-transit-measurement-note|observed transit count|not currently publishing a transit count|Transit counts require observed AIS crossings/,
        'the relay AIS count and its framing must not reach the page',
      );
      if (hormuzPulse.todayTransits != null) {
        assert.doesNotMatch(
          hormuz,
          new RegExp(`>\\s*${String(hormuzPulse.todayTransits).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*<`),
          'a legacy relay count in the frozen record must not be rendered',
        );
      }
      // Visibility follows the pulse's availability flags, not a fixed
      // expectation. This asserted `hidden === true` unconditionally, which was
      // only true while the committed snapshot predated the #7535 flags; the
      // first refresh that carried them inverted it (#7530, same class as
      // #7533). The contract is that a tile is present in SSR for hydration and
      // hidden exactly when its own source is unavailable.
      for (const [selector, available] of [
        ['[data-chokepoint-warnings]', hormuzPulse.navigationalWarningsAvailable === true],
        ['[data-chokepoint-ais-disruptions]', hormuzPulse.aisSnapshotAvailable === true],
        ['[data-chokepoint-congestion]', hormuzPulse.aisSnapshotAvailable === true],
      ]) {
        const metric = hormuzDocument.querySelector(selector)?.closest('.metric');
        assert.ok(metric, `${selector} must remain in SSR for hydration recovery`);
        assert.equal(
          metric.hidden,
          !available,
          `${selector} must be hidden exactly when its source is unavailable`
            + ` (available=${available})`,
        );
      }
      assert.match(hormuz, /<span>Navigational warnings<\/span>/);
      assert.match(hormuz, /<span>AIS disruptions<\/span>/);
      assert.match(hormuz, /<span>AIS congestion<\/span>/);
      assert.match(
        hormuz,
        new RegExp(`data-chokepoint-movement>${
          String(clock.livePulse.chokepoints.hormuz_strait.weekMovement).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        }<`),
        'week-over-week movement must render the pulse value verbatim',
      );
      assert.doesNotMatch(
        hormuz,
        /AIS-derived feed has no data/,
        'the withhold wording must not name AIS -- dataAvailable is PortWatch presence, so the count can be withheld while AIS is healthy',
      );
      // Operator-facing review-hygiene text must never reach crawlable HTML.
      assert.doesNotMatch(
        hormuz,
        /review recommended/i,
        'internal threat-baseline review notes must not be published to crawlers',
      );

      const hormuzLd = jsonLdObjects(hormuz);
      const hormuzPage = hormuzLd.find((entry) => entry['@type'] === 'WebPage');
      assertDefaultSpeakable(hormuzPage, 'hormuz chokepoint WebPage');
      assert.ok(hormuzPage?.about?.['@type'] === 'Place' && hormuzPage.about?.name === 'Strait of Hormuz');
      const hormuzGeos = Array.isArray(hormuzPage.about.geo)
        ? hormuzPage.about.geo
        : [hormuzPage.about.geo].filter(Boolean);
      assert.ok(
        hormuzGeos.some((geo) => geo?.['@type'] === 'GeoCoordinates'),
        'chokepoint Place must keep GeoCoordinates',
      );
      const hormuzDataset = collectDatasets(hormuzPage)[0];
      assert.ok(hormuzDataset, 'chokepoint page must expose a Dataset mainEntity');
      assert.equal(
        hormuzDataset.dateModified,
        laterDate(corpusData.lastmod.chokepoints, DATASET_SCHEMA_CONTENT_VERSION.chokepoint),
        'chokepoint page template change must advance Dataset dateModified with page lastmod',
      );
      assert.equal(
        pageLastmod(hormuz),
        corpusData.lastmod.chokepoints,
        'chokepoint transit-withhold template change must advance page lastmod',
      );
      assertSourceDerivedTemporalCoverage(hormuzDataset, {
        route: '/chokepoints/strait-of-hormuz/',
        observationInterval: JSON.parse(read(outDir, 'chokepoints/strait-of-hormuz/reference.json')).capturedAt,
        lastmod: pageLastmod(hormuz),
      });
      const hormuzShapes = [
        ...hormuzGeos,
        hormuzDataset?.spatialCoverage?.geo,
      ].filter((geo) => geo?.['@type'] === 'GeoShape');
      assert.ok(hormuzShapes.length > 0, 'chokepoint Place/Dataset must include GeoShape corridor extent');
      assert.ok(
        typeof hormuzShapes[0].box === 'string' || typeof hormuzShapes[0].line === 'string',
        'chokepoint GeoShape must declare box or line coordinates',
      );
      assert.match(
        JSON.stringify(hormuzDataset.distribution),
        /\/chokepoints\/strait-of-hormuz\/reference\.json/,
      );
      assert.doesNotMatch(
        JSON.stringify(hormuzDataset.distribution),
        /\/api\//,
        'chokepoint Dataset downloads must be static artifacts, not API routes',
      );
      const hormuzReference = JSON.parse(read(outDir, 'chokepoints/strait-of-hormuz/reference.json'));
      assert.equal(hormuzReference.dataset, 'chokepoint-reference');
      assert.equal(hormuzReference.id, 'hormuz_strait');
      assert.ok(hormuzReference.capturedAt);
      assert.ok(hormuzReference.modelledTradeRoutes.length > 0);
      assert.equal(hormuzDataset.url, 'https://www.worldmonitor.app/chokepoints/strait-of-hormuz/');
      assert.equal(hormuzDataset.identifier, 'hormuz_strait');
      assert.equal(hormuzDataset.temporalCoverage, hormuzReference.capturedAt);
      const hormuzMeasurements = new Map(
        hormuzDataset.variableMeasured.map((measurement) => [measurement.name, measurement.value]),
      );
      assert.equal(hormuzMeasurements.get('Geographic coordinates'), '26.5°N, 56.5°E');
      assert.equal(hormuzMeasurements.get('Connected waters'), 'Persian Gulf ↔ Gulf of Oman');
      assert.equal(hormuzMeasurements.get('Energy shock model support'), 'Yes');
      assert.equal(hormuzMeasurements.get('Modelled trade routes'), hormuzReference.modelledTradeRoutes.length);
      assert.ok(
        hormuzDataset.variableMeasured.every((measurement) => measurement['@type'] === 'PropertyValue' && measurement.value != null && measurement.value !== ''),
        'chokepoint variableMeasured must be valued PropertyValue entries',
      );
      assert.doesNotMatch(
        JSON.stringify(hormuzDataset),
        /Disruption score|Congestion|AIS disruptions|Daily vessel transits/,
        'chokepoint Dataset metadata must describe the generated reference artifact, not live API fields',
      );
      // The deepEqual above already pins variableMeasured exactly, so an
      // object-shaped `{name: 'Transit count', value: 0}` entry cannot slip in.
      // This adds the case-insensitive bare-string form the alternation above
      // misses (it only names "Daily vessel transits").
      assert.doesNotMatch(
        JSON.stringify(hormuzDataset),
        /transit/i,
        'chokepoint Dataset must not carry a transit count in any casing -- the AIS window is not part of this reference artifact',
      );
      const additionalProps = Array.isArray(hormuzPage.about.additionalProperty)
        ? hormuzPage.about.additionalProperty
        : [hormuzPage.about.additionalProperty].filter(Boolean);
      assert.ok(
        additionalProps.some((prop) => prop.name === 'Connects'),
        'chokepoint Place must expose connects/routes as additionalProperty',
      );
      assertDataCatalogPresent(hormuz, '/chokepoints/strait-of-hormuz/');

      // A chokepoint with no modelled trade routes must degrade gracefully — never "0 routes".
      const dover = read(outDir, 'chokepoints/dover-strait/index.html');
      assert.doesNotMatch(dover, /0 routes?|none configured/);
      assert.match(dover, /tracked as a strategic waterway reference/);
      assert.match(dover, /<table data-chokepoint-routes>/);

      const corpus = await loadCorpusData({ rootDir: repoRoot });
      const chokepointArticles = [];
      for (const cp of corpus.chokepoints) {
        const route = `/chokepoints/${cp.slug}/`;
        const html = read(outDir, `chokepoints/${cp.slug}/index.html`);
        const document = htmlDocument(html, `https://www.worldmonitor.app${route}`);
        const analysis = document.querySelector('[data-chokepoint-analysis]');
        assert.ok(analysis, `${route} must render a chokepoint analysis block`);
        const faqEntries = [...document.querySelectorAll('[data-chokepoint-faq]')];
        assert.ok(
          faqEntries.length >= 2 && faqEntries.length <= 3,
          `${route} must show 2-3 FAQs`,
        );
        const pageLd = jsonLdObjects(html);
        const faqPage = pageLd.find((entry) => entry['@type'] === 'FAQPage');
        assert.equal(faqPage?.mainEntity?.length, faqEntries.length, `${route} FAQPage must match visible FAQs`);
        assert.match(
          analysis.querySelector('h2')?.textContent ?? '',
          /\?$/,
          `${route} analysis heading must be question-shaped`,
        );
        const table = document.querySelector('table[data-chokepoint-routes]');
        assert.ok(table, `${route} must publish a trade-route table`);
        assert.ok(
          table.querySelector('time[datetime]'),
          `${route} trade-route table must stamp figures with time datetime`,
        );
        assert.doesNotMatch(
          analysis.textContent,
          /no (corridor|trade-route) table/i,
          `${route} must not say the rendered corridor table is absent`,
        );
        assert.doesNotMatch(
          analysis.textContent,
          /(already in the|in the same) (trade-route )?table/i,
          `${route} must not claim off-page alternatives live in this page’s table`,
        );
        const articleWordCount = words(analysis.textContent).length;
        assert.ok(
          articleWordCount >= 400,
          `${route} analysis must contain at least 400 waterway-specific words, got ${articleWordCount}`,
        );
        const pageWordCount = words(document.querySelector('main')?.textContent).length;
        assert.ok(
          pageWordCount >= 600 && pageWordCount <= 1400,
          `${route} main content must contain 600-1400 words, got ${pageWordCount}`,
        );
        const dataset = pageLd.flatMap((entry) => collectDatasets(entry))[0];
        const reference = JSON.parse(read(outDir, `chokepoints/${cp.slug}/reference.json`));
        assert.equal(dataset.url, `https://www.worldmonitor.app${route}`);
        assert.equal(dataset.identifier, cp.id);
        assert.equal(dataset.temporalCoverage, reference.capturedAt);
        assert.ok(
          Array.isArray(dataset.variableMeasured)
            && dataset.variableMeasured.every((measurement) => (
              measurement['@type'] === 'PropertyValue'
              && measurement.value != null
              && measurement.value !== ''
            )),
          `${route} Dataset variableMeasured must be valued PropertyValue entries`,
        );
        const pageGeo = pageLd.find((entry) => entry['@type'] === 'WebPage')?.about?.geo;
        const geos = [pageGeo, dataset.spatialCoverage?.geo].flat().filter(Boolean);
        assert.ok(
          geos.some((geo) => geo?.['@type'] === 'GeoShape'),
          `${route} Place/Dataset must include GeoShape`,
        );
        chokepointArticles.push({ route, text: analysis.textContent });
      }
      const uniquenessSample = chokepointArticles.filter((entry) => (
        /strait-of-hormuz|suez-canal|panama-canal|dover-strait|taiwan-strait/.test(entry.route)
      ));
      assert.equal(uniquenessSample.length, 5, 'country-standard uniqueness sample must resolve five chokepoints');
      for (let left = 0; left < uniquenessSample.length; left += 1) {
        for (let right = left + 1; right < uniquenessSample.length; right += 1) {
          const share = pairwiseUniqueShare(uniquenessSample[left].text, uniquenessSample[right].text);
          assert.ok(
            share >= 0.4,
            `${uniquenessSample[left].route} and ${uniquenessSample[right].route} must be at least 40% unique, got ${(share * 100).toFixed(1)}%`,
          );
        }
      }

      // Drive the withhold expectation off the SNAPSHOT rather than off whichever
      // chokepoint happened to have AIS traffic on the freeze date.
      const pulseSnapshot = JSON.parse(
        readFileSync(resolve(repoRoot, corpus.sources.livePulseSnapshot), 'utf8'),
      );
      const chokepointSlugs = new Map(
        corpus.chokepoints.map((cp) => [cp.id, { slug: cp.slug, name: cp.displayName }]),
      );
      let publishedCounts = 0;
      let withheldCounts = 0;
      for (const [cpId, pulse] of Object.entries(pulseSnapshot.chokepoints ?? {})) {
        const meta = chokepointSlugs.get(cpId);
        if (!meta) continue;
        const page = read(outDir, `chokepoints/${meta.slug}/index.html`);
        // Every page keeps the query heading, but the answer follows source
        // coverage instead of turning the risk band into a closure verdict.
        assert.match(
          page,
          new RegExp(`<h2>Is the ${meta.name} open right now\\?</h2>`),
          `${meta.name} must carry the open/closed query heading`,
        );
        const document = htmlDocument(page, `https://www.worldmonitor.app/chokepoints/${meta.slug}/`);
        const passageText = document.querySelector('[data-chokepoint-open-status]')?.textContent ?? '';
        const asOfText = passageText.match(/(?:^|\(IMF PortWatch[^)]*\)\. )As of (.*?), (?:(?:no|\d[\d,]*) (?:navigational warnings?|AIS disruption events?)|source coverage|IMF PortWatch counted|no IMF PortWatch daily transit count)/)?.[1];
        assert.ok(asOfText, `${meta.name} passage evidence must carry an as-of timestamp`);
        const official = chokepointOfficialMetrics(pulse);
        const expectedNarrative = chokepointEvidenceNarrative({
          displayName: meta.name,
          score: pulse.disruptionScore,
          bandLabel: pulse.status,
          description: pulse.description,
          asOfText,
          asOf: pulse.asOf,
          partial: pulse.partial === true
            || official.latestTransits == null
            || pulse.navigationalWarningsAvailable !== true
            || pulse.aisSnapshotAvailable !== true,
          warningsLabel: pulse.navigationalWarningsAvailable === true
            ? pulse.navigationalWarnings
            : null,
          congestionLabel: pulse.aisSnapshotAvailable === true ? pulse.congestion : null,
          aisEventCountLabel: pulse.aisSnapshotAvailable === true ? pulse.aisDisruptions : null,
          officialLatestDate: pulse.officialLatestDate,
          officialLatestTotal: pulse.officialLatestTotal,
          officialAvg7d: pulse.officialAvg7d,
          baselineAvgDaily: pulse.baselineAvgDaily,
          baselineFrom: pulse.baselineFrom,
          baselineTo: pulse.baselineTo,
        });
        assert.equal(passageText, expectedNarrative.passage, `${meta.name} must use the shared passage policy`);
        assert.equal(
          document.querySelector('[data-chokepoint-score-driver]')?.textContent,
          expectedNarrative.scoreDriver,
          `${meta.name} must use the shared score-driver policy`,
        );
        // A status leads the passage exactly when the baseline share exists.
        assert.equal(
          /^(?:Severely restricted|Restricted|Reduced|Steady): traffic through /.test(passageText),
          official.baselineShare !== null,
          `${meta.name} must lead with a traffic status exactly when a baseline share is published`,
        );
        // The coverage clause can open its own sentence ("Source coverage …")
        // after the dated signals sentence, so match it case-insensitively.
        if (/source coverage/i.test(expectedNarrative.passage)) {
          assert.match(
            passageText,
            official.baselineShare !== null
              ? /The status compares traffic with its year-earlier level; it is not an official open or closed declaration\./
              : /cannot verify operational passage status/,
          );
        } else {
          assert.match(passageText, /IMF PortWatch counted \d/);
          assert.match(passageText, /does not verify unrestricted passage or operational closure/);
        }
        if (official.baselineShare !== null) {
          assert.match(passageText, new RegExp(`${official.baselineShare} of the ${official.baselineAverage}-a-day average for `));
        } else {
          assert.doesNotMatch(passageText, /a-day average for/, `${meta.name} must not invent a baseline comparison`);
        }
        assert.doesNotMatch(
          passageText,
          / is (?:open|restricted|effectively closed) to commercial shipping/,
          `${meta.name} must not convert the score band into passage status`,
        );
        assert.match(
          page,
          new RegExp(`data-chokepoint-score-driver>The score of ${pulse.disruptionScore} \\(${pulse.status}\\)`),
          `${meta.name} must attribute its score`,
        );
        // Absence and coverage notes are never the threat weight, whatever the
        // frozen description carries for this snapshot.
        assert.doesNotMatch(
          page,
          /Configured geopolitical baseline: No active disruptions/,
          `${meta.name} must not quote absence as the threat baseline`,
        );
        assert.doesNotMatch(
          page,
          /Configured geopolitical baseline: Traffic down/,
          `${meta.name} must not quote the transit anomaly as the threat baseline`,
        );
        const withheldRe = /No IMF PortWatch daily transit count is published for this snapshot/;
        if (official.latestTransits != null) {
          publishedCounts++;
          assert.ok(
            page.includes(`data-chokepoint-official-transits>${official.latestTransits}</span><small data-chokepoint-official-date>${official.latestDate}<`),
            `${meta.name} has a published PortWatch day of ${official.latestTransits} and must publish it with its date`,
          );
          assert.ok(
            page.includes(`data-chokepoint-official-average>${official.average ?? '—'}<`),
            `${meta.name} must render the 7-day average exactly as the shared formatter does`,
          );
          assert.doesNotMatch(page, withheldRe, `${meta.name} publishes a count and must not carry the withhold sentence`);
          assert.ok(
            page.includes(`data-chokepoint-movement>${pulse.weekMovement ?? 'Unavailable'}<`),
            `${meta.name} has a published count and must keep week movement visible`,
          );
        } else {
          withheldCounts++;
          assert.match(page, /data-chokepoint-official-transits>—</);
          assert.doesNotMatch(
            page,
            /data-chokepoint-official-transits>0</,
            `${meta.name} must not render a numeric 0 for an unpublished PortWatch day`,
          );
          assert.match(page, /data-chokepoint-official-average>—</);
          assert.ok(
            page.includes(`data-chokepoint-movement>${pulse.weekMovement ?? '—'}<`),
            `${meta.name} must keep week movement independent from the latest day`,
          );
          assert.match(page, withheldRe);
        }
        assert.doesNotMatch(
          page,
          /Today's transits|data-chokepoint-transits\b|observed transit count|not currently publishing a transit count/,
          `${meta.name} must not present the relay AIS count as transits`,
        );
        const pageDocument = htmlDocument(page, `https://www.worldmonitor.app/chokepoints/${meta.slug}/`);
        // Each source governs only its own tile, and the tile is hidden exactly
        // when that source is unavailable. This asserted `hidden === true`
        // unconditionally, which held only while the committed snapshot
        // predated the #7535 flags (#7530, same class as #7533).
        for (const [selector, available] of [
          ['[data-chokepoint-warnings]', pulse.navigationalWarningsAvailable === true],
          ['[data-chokepoint-ais-disruptions]', pulse.aisSnapshotAvailable === true],
          ['[data-chokepoint-congestion]', pulse.aisSnapshotAvailable === true],
        ]) {
          assert.equal(
            pageDocument.querySelector(selector)?.closest('.metric')?.hidden,
            !available,
            `${meta.name} must hide ${selector} exactly when its source is unavailable`
              + ` (available=${available})`,
          );
        }
      }
      assert.equal(
        publishedCounts + withheldCounts,
        Object.keys(pulseSnapshot.chokepoints ?? {}).length,
        'every frozen chokepoint pulse must map to a generated page',
      );
      // Whether this week's capture withholds any count is live data (2026-10-26
      // published all 13, #9693); the fixture build below always covers both.

      const crisesIndex = read(outDir, 'crises/index.html');
      // With a current UCDP war list the hub answers the question first and
      // keeps the trackers below it. Without one (a month aged out, nothing
      // to carry) it falls back to the tracker layout, and a weekly refresh
      // in that state must still verify.
      const wars = clock.activeWars;
      if (!wars) {
        assert.match(crisesIndex, /<h1>Current crisis trackers<\/h1>/);
        assert.doesNotMatch(crisesIndex, /data-active-war/);
      } else {
        assert.match(crisesIndex, /<h1>Wars happening right now<\/h1>/);
        assert.match(crisesIndex, /<title>Wars Happening Right Now: Global Conflict Tracker<\/title>/);
        assert.match(crisesIndex, /<meta name="description" content="Live global conflict tracker: /);
        assert.match(crisesIndex, /<h2>Current crisis trackers<\/h2>/);
        const warRows = [...crisesIndex.matchAll(/<tr data-active-war="([^"]+)"><td>(\d+)<\/td>(.*?)<\/tr>/g)];
        assert.deepEqual(warRows.map(([, key]) => key), wars.conflicts.map((row) => row.code ?? row.name));
        assert.deepEqual(warRows.map(([, , rank]) => Number(rank)), wars.conflicts.map((_, index) => index + 1));
        // A row links a tracker only when exactly one tracker covers its country;
        // UCDP files Gaza under Israel, which three trackers cover.
        const registry = JSON.parse(read(repoRoot, 'scripts/shared/crawlable-crises.json'));
        for (const [[, code, , cells], row] of warRows.map((match, index) => [match, wars.conflicts[index]])) {
          const trackers = registry.filter((crisis) => crisis.coverage.some((country) => country.code === code));
          const tracker = cells.match(/<a href="\/crises\/([^/]+)\/">/)?.[1] ?? null;
          assert.equal(tracker, trackers.length === 1 ? trackers[0].slug : null, `${row.name} tracker link`);
          const countryPage = clock.countries.find((country) => country.code === row.code);
          assert.ok(
            cells.startsWith(countryPage ? `<td><a href="/countries/${countryPage.slug}/">${row.name}</a></td>` : `<td>${row.name}</td>`),
            `${row.name} links its country page when one exists`,
          );
        }
        const crisesLd = jsonLdObjects(crisesIndex);
        const collectionPage = crisesLd.find((entry) => entry['@type'] === 'CollectionPage');
        assert.match(collectionPage.dateModified ?? '', /^\d{4}-\d{2}-\d{2}$/, 'crises hub CollectionPage must include dateModified');
        assert.match(crisesIndex, /data-active-wars-live-summary/);
        assert.ok(
          crisesIndex.indexOf('data-dashboard-link') < crisesIndex.indexOf('data-active-wars>'),
          'crises hub dashboard CTA must render above the UCDP war table',
        );
        const warsFaq = crisesLd.find((entry) => entry['@type'] === 'FAQPage');
        assert.equal(warsFaq.mainEntity[0].name, 'What wars are happening right now?');
        assert.match(warsFaq.mainEntity[0].acceptedAnswer.text, new RegExp(`^In ${wars.monthLabel}, .* ${wars.countryCount} countries recorded at least 25 deaths`));
        assert.equal(crisesLd.find((entry) => entry['@type'] === 'ItemList').itemListElement.length, wars.countryCount);
      }
      assert.match(crisesIndex, /href="\/crises\/red-sea-security\/"/);
      assertDataCatalogPresent(crisesIndex, '/crises/');
      assertDefaultSpeakable(
        jsonLdObjects(crisesIndex).find((entry) => entry['@type'] === 'CollectionPage'),
        'crises hub CollectionPage',
      );

      const redSea = read(outDir, 'crises/red-sea-security/index.html');
      assert.match(redSea, /data-live-crisis/);
      assert.match(redSea, /data-country-code="YE" data-country-name="Yemen"/);
      assert.match(redSea, /Missing countries are unavailable, not zero/);
      assert.match(redSea, /HAPI\/HDX humanitarian conflict summaries/);
      // The open/closed question links to each related waterway's live page
      // above the fold, not only from the related-trackers list at the bottom.
      const redSeaStatus = redSea.match(/<p data-crisis-chokepoint-status>(.*?)<\/p>/)?.[1] ?? '';
      assert.match(redSeaStatus, /<a href="\/chokepoints\/bab-el-mandeb\/">is the Bab el-Mandeb open\?<\/a>/);
      assert.ok(redSea.indexOf('data-crisis-chokepoint-status') < redSea.indexOf('data-live-crisis'), 'status links sit above the crisis pulse');
      const hormuzCrisis = read(outDir, 'crises/hormuz-gulf-security/index.html');
      assert.match(hormuzCrisis, /data-crisis-chokepoint-status>[^\n]*<a href="\/chokepoints\/strait-of-hormuz\/">is the Strait of Hormuz open\?<\/a>/);
      assert.ok(redSea.includes(liveScriptTag), 'crisis live script must match the production CSP nonce');
      assert.doesNotMatch(redSea, /id="app"/);
      assert.doesNotMatch(redSea, /Connecting…/);
      assert.doesNotMatch(redSea, /data-crisis-events>—/);
      assert.doesNotMatch(redSea, /data-crisis-period>Loading/);
      // The pulse stores these as already-formatted display strings, so the withholding
      // guard must not round-trip them through Number() and drop the separators.
      for (const crisis of corpus.crises) {
        const pulse = corpus.livePulse.crises?.[crisis.slug];
        if (!pulse) continue;
        const html = read(outDir, `crises/${crisis.slug}/index.html`);
        for (const [key, attribute] of [
          ['eventsTotal', 'data-crisis-events'],
          ['fatalities', 'data-crisis-fatalities'],
          ['politicalViolenceEvents', 'data-crisis-political'],
        ]) {
          if (pulse[key] == null) continue;
          assert.match(
            html,
            new RegExp(`${attribute}>${String(pulse[key]).replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}<`),
            `${crisis.slug} must render ${key} exactly as the pulse formatted it`,
          );
        }
      }
      assert.match(redSea, /<time data-live-updated datetime="20\d{2}-\d{2}-\d{2}T/);
      assert.match(redSea, /Maintained month snapshot/);
      assert.match(redSea, /data-crisis-period>20\d{2}-\d{2}-\d{2}/);
      assert.match(redSea, /Ask WM Analyst about live Red Sea exposure/);
      assert.match(redSea, /href="\/docs\/panels\/chat-analyst"/);
      const redSeaLd = jsonLdObjects(redSea);
      const redSeaPage = redSeaLd.find((entry) => entry['@type'] === 'WebPage');
      assertDefaultSpeakable(redSeaPage, 'red-sea crisis WebPage');
      const redSeaDataset = collectDatasets(redSeaPage)[0];
      assert.ok(redSeaDataset, 'crisis page must expose a Dataset mainEntity');
      const redSeaReference = JSON.parse(read(outDir, 'crises/red-sea-security/tracker.json'));
      assertSourceDerivedTemporalCoverage(redSeaDataset, {
        route: '/crises/red-sea-security/',
        observationInterval: redSeaReference.maintainedPulse?.referencePeriod,
        publishedDate: corpus.livePulse.capturedAt,
        lastmod: pageLastmod(redSea),
      });
      assert.equal(
        redSeaDataset.dateModified,
        laterDate(corpus.livePulse.crises['red-sea-security'].asOf.slice(0, 10), DATASET_SCHEMA_CONTENT_VERSION.crisis),
        'page links must not advance the crisis Dataset observation clock',
      );
      assert.equal(
        pageLastmod(redSea),
        corpus.lastmod.crises,
        'crisis page lastmod must advance with its changed Dataset schema',
      );
      assert.equal(
        sitemapEntries.find((entry) => (
          new URL(entry.loc).pathname === '/crises/red-sea-security/'
        ))?.lastmod,
        corpus.lastmod.crises,
        'crisis sitemap lastmod must advance with its changed Dataset schema',
      );
      assert.equal(redSeaDataset.isAccessibleForFree, true);
      assert.match(
        JSON.stringify(redSeaDataset.distribution),
        /\/crises\/red-sea-security\/tracker\.json/,
      );
      assert.doesNotMatch(
        JSON.stringify(redSeaDataset.distribution),
        /\/api\//,
        'crisis Dataset downloads must be static artifacts, not API routes',
      );
      assert.equal(redSeaReference.dataset, 'crisis-tracker');
      assert.ok(redSeaReference.coverage.some((country) => country.code === 'YE'));
      assert.ok(redSeaReference.maintainedPulse?.referencePeriod);
      // The download is a machine-readable artifact: totals must be numbers, not
      // Intl-formatted display strings like "9,824".
      for (const key of ['eventsTotal', 'fatalities', 'politicalViolenceEvents']) {
        const value = redSeaReference.maintainedPulse[key];
        assert.equal(
          typeof value,
          'number',
          `maintainedPulse.${key} must be a raw number, got ${JSON.stringify(value)}`,
        );
      }
      assert.equal(
        redSeaReference.maintainedPulse.eventsTotal,
        redSeaReference.maintainedPulse.rows.reduce((total, row) => total + row.events, 0),
        'maintainedPulse.eventsTotal must equal the sum of its published rows',
      );
      assert.deepEqual(redSeaDataset.variableMeasured, [
        { '@type': 'PropertyValue', name: 'Tracker scope', value: 'Red Sea security' },
        { '@type': 'PropertyValue', name: 'Covered countries', value: 4, unitText: 'countries' },
        { '@type': 'PropertyValue', name: 'Recorded conflict events', value: redSeaReference.maintainedPulse.eventsTotal, unitText: 'events' },
        { '@type': 'PropertyValue', name: 'Recorded fatalities', value: redSeaReference.maintainedPulse.fatalities, unitText: 'fatalities' },
        { '@type': 'PropertyValue', name: 'Political violence events', value: redSeaReference.maintainedPulse.politicalViolenceEvents, unitText: 'events' },
        { '@type': 'PropertyValue', name: 'Humanitarian reference period', value: redSeaReference.maintainedPulse.referencePeriod },
      ]);
      assert.equal(redSeaDataset['@id'], 'https://www.worldmonitor.app/crises/red-sea-security/#crisis-dataset');
      assert.equal(redSeaDataset.url, 'https://www.worldmonitor.app/crises/red-sea-security/');
      assert.equal(redSeaDataset.identifier, 'crisis-tracker-red-sea-security');
      assert.equal(redSeaDataset.datePublished, corpus.livePulse.capturedAt);
      assert.match(redSeaDataset.measurementTechnique, /HAPI\/HDX/);
      assertDataCatalogPresent(redSea, '/crises/red-sea-security/');

      const toolsIndex = read(outDir, 'tools/index.html');
      assert.match(toolsIndex, /<h1>Check a current operational signal<\/h1>/);
      // The hub cards state corpus sizes as fact, so they must track the registries
      // this same build rendered. A literal here shipped "Four curated geographic
      // scopes" against a 14-tracker corpus.
      assert.match(
        toolsIndex,
        new RegExp(`href="/crises/"[^]*?<span>${corpus.crises.length} curated geographic scopes</span>`),
        'the tools hub crisis count must match the rendered registry',
      );
      assert.match(
        toolsIndex,
        new RegExp(`href="/chokepoints/"[^]*?<span>${corpus.chokepoints.length} canonical waterways</span>`),
        'the tools hub chokepoint count must match the rendered registry',
      );
      assertDefaultSpeakable(
        jsonLdObjects(toolsIndex).find((entry) => entry['@type'] === 'CollectionPage'),
        'tools hub CollectionPage',
      );
      const useCasesIndex = read(outDir, 'use-cases/index.html');
      assertDefaultSpeakable(
        jsonLdObjects(useCasesIndex).find((entry) => entry['@type'] === 'CollectionPage'),
        'use-cases hub CollectionPage',
      );
      const breakingNews = read(outDir, 'use-cases/verify-breaking-news/index.html');
      const breakingNewsLd = jsonLdObjects(breakingNews);
      assertDefaultSpeakable(
        breakingNewsLd.find((entry) => entry['@type'] === 'WebPage'),
        'breaking-news WebPage',
      );
      assert.ok(
        breakingNewsLd.some((entry) => entry['@type'] === 'HowTo'),
        'HowTo-shaped use-case pages must emit HowTo JSON-LD (#7462)',
      );
      const compareHub = read(outDir, 'compare/index.html');
      // Count distinct referring HTML pages, not repeated anchors or source strings.
      const comparisonReferrers = new Map(COMPARISON_PAGES.map(({ path }) => [path, new Set()]));
      for (const file of readdirSync(outDir, { recursive: true }).filter((file) => file.endsWith('.html') && !file.startsWith('compare/'))) {
        const html = read(outDir, file);
        for (const [, href] of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)) {
          if (comparisonReferrers.has(href)) comparisonReferrers.get(href).add(file);
        }
      }
      for (const [path, referrers] of comparisonReferrers) {
        assert.ok(referrers.size >= 3, `${path}: expected at least 3 distinct inbound pages outside /compare/, got ${referrers.size}`);
        const html = read(outDir, `compare/${path.split('/')[2]}/index.html`);
        const section = html.match(/<h2>Related comparisons<\/h2>([\s\S]*?)<\/ul>/)?.[1] || '';
        const siblings = [...section.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
        assert.ok(siblings.length >= 3 && siblings.length <= 4, `${path}: expected 3–4 related comparisons`);
        assert.equal(new Set(siblings).size, siblings.length);
        for (const sibling of siblings) {
          assert.ok(sibling !== path && comparisonReferrers.has(sibling), `${path}: invalid sibling ${sibling}`);
        }
      }
      const compareHubLd = jsonLdObjects(compareHub);
      assertDefaultSpeakable(
        compareHubLd.find((entry) => entry['@type'] === 'CollectionPage'),
        'compare hub CollectionPage',
      );
      assert.match(compareHub, /<h1>Compare World Monitor<\/h1>/);
      for (const page of COMPARISON_PAGES) {
        assert.match(compareHub, new RegExp('href="' + page.path.replaceAll('/', '/') + '"'));
      }
      assert.match(compareHub, /href="\/blog\/posts\/worldmonitor-vs-traditional-intelligence-tools\/"/);
      assert.match(compareHub, /distinguishes published prices from enterprise-negotiated licensing/);
      assert.doesNotMatch(compareHub, /full price matrix/);
      for (const page of COMPARISON_PAGES) {
        const html = read(outDir, 'compare/' + page.slug + '/index.html');
        const ld = jsonLdObjects(html);
        const h1 = (html.match(/<h1>([^<]+)<\/h1>/)?.[1] ?? '').replaceAll('&#39;', "'").replaceAll('&amp;', '&');
        assert.ok(
          h1.toLowerCase().includes(page.h1.toLowerCase()),
          page.slug + ' H1 must contain its own h1 string',
        );
        assert.match(html, /<title>[^<]*World Monitor[^<]*<\/title>/);
        assert.ok(
          ld.some((entry) => entry['@type'] === 'WebPage'),
          page.slug + ' must emit WebPage JSON-LD',
        );
        assert.ok(
          ld.some((entry) => entry['@type'] === 'FAQPage'),
          page.slug + ' must emit FAQPage JSON-LD (#7610)',
        );
        const categorySlugs = ['liveuamap-alternatives', 'acled-alternatives', 'crisis24-alternatives',
          'dataminr-alternatives', 'factal-alternatives', 'gdelt-alternatives', 'recorded-future-alternatives',
          'best-geopolitical-risk-dashboards', 'mcp-servers-for-geopolitical-data', 'chokepoint-monitoring-tools',
          'free-geopolitical-risk-dashboards'];
        if (categorySlugs.includes(page.slug)) {
          const itemList = ld.find((entry) => entry['@type'] === 'ItemList');
          assert.ok(itemList, page.slug + ' must emit ItemList JSON-LD (#7749)');
          const expectedNames = page.itemList?.map((item) => item.name) ?? page.matrixRows.map(([name]) => name);
          assert.equal(itemList.numberOfItems, expectedNames.length);
          assert.deepEqual(itemList.itemListElement.map((item) => item.name), expectedNames);
          assert.deepEqual(itemList.itemListElement.map((item) => item.position), expectedNames.map((_, i) => i + 1));
          assert.equal(itemList.itemListOrder, page.itemList
            ? 'https://schema.org/ItemListOrderAscending' : 'https://schema.org/ItemListUnordered');
        } else {
          assert.ok(!ld.some((entry) => entry['@type'] === 'ItemList'), 'head-to-head pages do not declare a category list');
        }
        assert.match(
          html,
          /When to choose them instead/,
          page.slug + ' must include a concession section (#7610 non-negotiable rule)',
        );
        for (const cell of COMPARISON_MATRIX_COLUMNS) {
          const headerCell = cell.replaceAll('&', '&amp;');
          assert.match(html, new RegExp('<th>' + headerCell + '</th>'), page.slug + ' matrix must contain header cell: ' + cell);
        }
        assert.doesNotMatch(html, /id="app"/);
        for (const competitor of page.competitors) {
          const renderedName = competitor.replaceAll("&", "&amp;").replaceAll("'", "&#39;");
          assert.match(html, new RegExp(renderedName.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')), page.slug + ' must name competitor: ' + competitor);
        }
      }
      const liveuamapPage = read(outDir, 'compare/liveuamap-alternatives/index.html');
      assert.match(liveuamapPage, /Multi-domain fusion/i);
      assert.match(liveuamapPage, /maritime/i);
      const riskDashboards = read(outDir, 'compare/best-geopolitical-risk-dashboards/index.html');
      assert.match(riskDashboards, /Self-serve real-time monitoring with an API and MCP server/i);
      assert.match(riskDashboards, /<a href="\/blog\/authors\/elie-habib\/" rel="author">Elie Habib<\/a>/);
      assert.match(riskDashboards, /<h3 data-rank="1">1\. World Monitor, best for /);
      assert.ok(
        jsonLdObjects(riskDashboards).some((entry) => entry['@type'] === 'BlogPosting'),
        'the buyer\'s shortlist must emit BlogPosting JSON-LD',
      );
      const acledPage = read(outDir, 'compare/worldmonitor-vs-acled/index.html');
      assert.match(acledPage, /wins on historical depth/i);
      assert.match(acledPage, /complement/i);
      const gdeltPage = read(outDir, 'compare/worldmonitor-vs-gdelt/index.html');
      assert.match(gdeltPage, /wins on archive depth/i);

      // Hub plus one child page per comparison seed.
      assert.deepEqual(
        manifest.sections.comparisons.routes,
        [
          '/compare/liveuamap-alternatives/',
          '/compare/best-geopolitical-risk-dashboards/',
          '/compare/worldmonitor-vs-liveuamap/',
          '/compare/worldmonitor-vs-acled/',
          '/compare/worldmonitor-vs-gdelt/',
          '/compare/worldmonitor-vs-dataminr/',
          '/compare/worldmonitor-vs-recorded-future/',
          '/compare/worldmonitor-vs-deepstatemap/',
          '/compare/worldmonitor-vs-osiris/',
          '/compare/mcp-servers-for-geopolitical-data/',
          '/compare/chokepoint-monitoring-tools/',
          '/compare/free-geopolitical-risk-dashboards/',
          '/compare/travel-risk-intelligence-vs-assistance/',
          '/compare/acled-alternatives/',
          '/compare/crisis24-alternatives/',
          '/compare/dataminr-alternatives/',
          '/compare/factal-alternatives/',
          '/compare/gdelt-alternatives/',
          '/compare/recorded-future-alternatives/',
          '/compare/worldmonitor-vs-crisis24/',
          '/compare/worldmonitor-vs-factal/',
        ],
      );
      assert.equal(manifest.sections.comparisons.count, 22);

      // Hub master matrix: independent literal expectations, not derived from
      // the exported rows the renderer itself consumes (#7610).
      assert.ok(compareHub.includes('<h2>Master comparison matrix</h2>'));
      assert.ok(compareHub.includes('<th>Product</th>'));
      assert.ok(compareHub.includes('<th>Price</th>'));
      for (const vendor of ['Liveuamap', 'ACLED (myACLED)', 'GDELT Project', 'Dataminr', 'Recorded Future', 'IMF PortWatch']) {
        assert.match(compareHub, new RegExp('<td>' + vendor.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&') + '</td>'));
      }
      // First data row must carry both a product cell and a real price cell.
      assert.ok(
        compareHub.includes(`<td>World Monitor</td><td>${WORLD_MONITOR_PRICE_CELL}</td>`),
        'hub master matrix first row must carry Product and Price cells',
      );

      // Every matrix row must carry the Product column and a separate Price cell.
      for (const page of COMPARISON_PAGES) {
        const html = read(outDir, 'compare/' + page.slug + '/index.html');
        assert.ok(html.includes('<th>Product</th><th>Price</th>'), page.slug + ' matrix must lead with Product then Price');
        assert.ok(html.indexOf('<th>Product</th>') < html.indexOf('<th>Price</th>'), page.slug + ' must render Product before Price');
      }

      // Liveuamap alternatives page: literal competitor set including the two
      // issue-required additions.
      const liveuamapDefinition = COMPARISON_PAGES.find((page) => page.slug === 'liveuamap-alternatives');
      const liveuamapCompetitors = liveuamapDefinition.competitors;
      assert.deepEqual(
        liveuamapCompetitors,
        ['Liveuamap', 'Deep State Map', 'ACLED', 'ConflictZone.io', 'ISW', 'UNOSAT', 'ICG CrisisWatch', 'ConflictRadar'],
      );
      assert.deepEqual(
        liveuamapDefinition.itemList,
        [
          { name: 'World Monitor', position: 1 },
          { name: 'Liveuamap', position: 2 },
          { name: 'Deep State Map', position: 3 },
          { name: 'ACLED', position: 4 },
          { name: 'ConflictZone.io', position: 5 },
          { name: 'ISW', position: 6 },
          { name: 'UNOSAT', position: 7 },
          { name: 'ICG CrisisWatch', position: 8 },
          { name: 'ConflictRadar', position: 9 },
        ],
      );
      const liveuamapItemList = jsonLdObjects(liveuamapPage).find((entry) => entry['@type'] === 'ItemList');
      assert.deepEqual(
        liveuamapItemList.itemListElement.map(({ name, position }) => ({ name, position })),
        liveuamapDefinition.itemList,
      );
      assert.match(liveuamapPage, /ICG CrisisWatch/);
      assert.match(liveuamapPage, /ConflictRadar/);

      const comparisonRows = [
        ...COMPARISON_HUB_MATRIX_ROWS,
        ...COMPARISON_PAGES.flatMap((page) => page.matrixRows),
      ];
      const mcpColumn = COMPARISON_MATRIX_COLUMNS.indexOf('MCP server');
      const verifiedMcpProducts = [
        'World Monitor',
        'GDELT',
        'war-dashboard-data',
        'world-intel-mcp',
        'Off-Nadir Delta',
        'Satellite MCP',
        'OSINT MCP',
        'IMF PortWatch',
        // Hosted MCP, generally available 2026-09-28 per its support site.
        'Recorded Future',
        // Public MCP tools/list and a keyless world brief on 2026-12-02.
        'OSIRIS',
      ];
      for (const row of comparisonRows) {
        const hasVerifiedMcp = verifiedMcpProducts.some((name) => row[0].includes(name));
        if (hasVerifiedMcp) {
          assert.doesNotMatch(row[mcpColumn], /^(?:No|Unverified)$/i, row[0] + ' has verified MCP evidence');
        } else {
          assert.equal(row[mcpColumn], 'Unverified', row[0] + ' MCP status must preserve the unverified evidence state');
        }
      }

      const worldMonitorRows = comparisonRows.filter((row) => row[0].startsWith('World Monitor'));
      for (const row of worldMonitorRows) {
        assert.equal(
          row[2],
          'Source-dependent: live and minute-level feeds plus daily, weekly, and monthly datasets',
          row[0] + ' must not publish one refresh interval for every source',
        );
      }
      for (const page of COMPARISON_PAGES) {
        const html = read(outDir, 'compare/' + page.slug + '/index.html');
        assert.doesNotMatch(html, /5[-–]15 min/i, page.slug + ' must not publish a universal 5-15 minute cadence');
      }

      // False "no public API" claim must never return (#7610 correction).
      for (const page of COMPARISON_PAGES) {
        const html = read(outDir, 'compare/' + page.slug + '/index.html');
        assert.doesNotMatch(html, /Liveuamap[^.]*no public API/i, page.slug + ' must not claim Liveuamap has no public API');
      }
      assert.ok(liveuamapPage.includes('$150'), 'liveuamap alternatives must cite the corrected $150 API price');
      assert.ok(liveuamapPage.includes('1,000 requests/day'));
      const vsLiveuamapPage = read(outDir, 'compare/worldmonitor-vs-liveuamap/index.html');
      assert.ok(vsLiveuamapPage.includes('Does Liveuamap have an API?'), 'head-to-head must carry the corrected API FAQ');
      assert.ok(vsLiveuamapPage.includes('Yes. Liveuamap sells API access'));
      assert.ok(vsLiveuamapPage.includes('liveuamap.com/promo/api'));

      // Unnamed third-party enterprise price claims must never be published.
      const dataminrPage = read(outDir, 'compare/worldmonitor-vs-dataminr/index.html');
      const recordedFuturePage = read(outDir, 'compare/worldmonitor-vs-recorded-future/index.html');
      const enterpriseVendors = ['Dataminr', 'Recorded Future', 'Crisis24'];
      const undisclosedEnterprisePrices = new Set([
        'Enterprise-negotiated (undisclosed)',
        'Undisclosed (enterprise-negotiated)',
      ]);
      const comparisonHtml = [
        compareHub,
        ...COMPARISON_PAGES.map((page) => read(outDir, 'compare/' + page.slug + '/index.html')),
      ];
      for (const vendor of enterpriseVendors) {
        const priceCells = comparisonHtml.flatMap((html) => [
          ...html.matchAll(new RegExp(`<tr><td>${vendor}(?=\\s|\\(|<)[^<]*</td><td>([^<]*)</td>`, 'g')),
        ].map((match) => match[1]));
        assert.ok(priceCells.length > 0, `${vendor} must appear in a generated comparison matrix`);
        for (const price of priceCells) {
          assert.ok(undisclosedEnterprisePrices.has(price), `${vendor} must not publish an unsupported price`);
        }
      }
      for (const [label, html] of [['dataminr', dataminrPage], ['recorded-future', recordedFuturePage]]) {
        assert.doesNotMatch(html, /six figures|\$100K|\$300K/i, label + ' must omit enterprise figures without a named source');
        assert.match(html, /does not publish list pricing/);
      }
      assert.doesNotMatch(recordedFuturePage, /cyber-only/i);
      assert.match(recordedFuturePage, /physical[^.]*geopolitical risk/i);

      assert.doesNotMatch(acledPage, /CC-BY-NC|myACLED free tier|Daily event coding/i);
      assert.match(acledPage, /Research, Partner, and Enterprise/);

      const chokepointComparisonPage = read(outDir, 'compare/chokepoint-monitoring-tools/index.html');
      assert.equal(manifest.sections.chokepoints.count, 13);
      assert.doesNotMatch(chokepointComparisonPage, /\b14 chokepoints\b|28 vs 14/i);
      assert.match(chokepointComparisonPage, /\b13 chokepoints\b/);

      // Required alternative H2 headings on their pages (#7610).
      const headingExpectations = [
        ['worldmonitor-vs-acled', 'ACLED alternative'],
        ['worldmonitor-vs-dataminr', 'Dataminr alternatives'],
        ['worldmonitor-vs-recorded-future', 'Recorded Future alternatives'],
      ];
      for (const [slug, heading] of headingExpectations) {
        const html = read(outDir, 'compare/' + slug + '/index.html');
        assert.match(html, new RegExp('<h2>' + heading + '</h2>'), slug + ' must emit the required H2');
      }

      // Hub description guard: 90-160 chars, asserted through the exported builder.
      const hubDescription = compareHubLd.find((entry) => entry['@type'] === 'CollectionPage')?.description;
      assert.ok(hubDescription, 'compare hub must emit a description');
      assert.ok(hubDescription.length >= 90 && hubDescription.length <= 160, 'hub description must be 90-160 chars, got ' + hubDescription.length);
      assert.match(toolsIndex, /href="\/tools\/natural-hazard-pulse\/"/);
      assert.match(toolsIndex, /href="\/tools\/airspace-disruption-checker\/"/);
      assert.match(toolsIndex, /href="\/tools\/signal-convergence\/"/);

      const convergence = read(outDir, 'tools/signal-convergence/index.html');
      assert.match(convergence, /Geographic Convergence Score/);
      assert.match(convergence, /type_score = event_types × 25/);
      assert.match(convergence, /Taiwan Strait Buildup/);
      assert.match(convergence, /<strong>87<\/strong>/);
      assert.match(convergence, /href="\/docs\/geographic-convergence"/);
      assert.doesNotMatch(convergence, /id="app"/);
      const convergencePage = jsonLdObjects(convergence).find((entry) => entry['@type'] === 'WebPage');
      const convergenceDataset = collectDatasets(convergencePage)[0];
      assert.equal(convergenceDataset['@id'], 'https://www.worldmonitor.app/tools/signal-convergence/#signal-convergence-dataset');
      assert.equal(convergenceDataset.url, 'https://www.worldmonitor.app/tools/signal-convergence/');
      const convergenceCapturedAt = corpus.livePulse.signalConvergence.capturedAt;
      assert.equal(convergenceDataset.identifier, 'signal-convergence-reference');
      assert.equal(convergenceDataset.datePublished, convergenceCapturedAt);
      assert.equal(convergenceDataset.spatialCoverage, 'Worldwide');
      assert.equal(convergenceDataset.variableMeasured[1].value, 3);
      assert.equal(convergenceDataset.variableMeasured[2].value, 3);

      const hazard = read(outDir, 'tools/natural-hazard-pulse/index.html');
      assert.match(hazard, /data-natural-hazard-tool/);
      assert.match(hazard, /<option value="">Worldwide<\/option>/);
      assert.match(hazard, /<option value="JP" data-bounds="31\.11,129\.85,45\.51,145\.77">Japan<\/option>/);
      assert.doesNotMatch(hazard, /<option value="US"/);
      // Bare ISO2 codes must never surface as user-facing option labels.
      assert.doesNotMatch(hazard, /<option value="[A-Z]{2}"[^>]*>[A-Z]{2}<\/option>/);
      assert.match(hazard, /Countries with oversized or discontinuous envelopes are omitted/i);
      assert.match(hazard, /approximate geographic filter, not a territorial polygon/i);
      // Sources are trust links, not bare tokens.
      assert.match(hazard, /<a href="https:\/\/eonet\.gsfc\.nasa\.gov\/">NASA EONET<\/a>/);
      assert.match(hazard, /<a href="https:\/\/www\.gdacs\.org\/">GDACS<\/a>/);
      assert.match(hazard, /href="\/docs\/natural-disasters"/);
      assert.doesNotMatch(hazard, /id="app"/);

      const airspace = read(outDir, 'tools/airspace-disruption-checker/index.html');
      assert.match(airspace, /data-airspace-tool/);
      assert.match(airspace, /Commercial disruption and observed military aircraft are independent evidence domains/);
      assert.match(airspace, /Unknown.+not counted as normal/s);
      assert.match(airspace, /capped at 100 returned observations/);
      assert.match(airspace, /<option value="JP" data-bounds="31\.11,129\.85,45\.51,145\.77" selected>Japan<\/option>/);
      assert.doesNotMatch(airspace, /<option value="US"/);
      assert.doesNotMatch(airspace, /id="app"/);

      const liveToolsScript = read(outDir, 'tools/live-tools.js');
      assert.match(liveToolsScript, /\/api\/supply-chain\/v1\/get-chokepoint-status/);
      assert.match(liveToolsScript, /\/api\/conflict\/v1\/get-humanitarian-summary/);
      assert.match(liveToolsScript, /\/api\/natural\/v1\/list-natural-events/);
      assert.match(liveToolsScript, /\/api\/aviation\/v1\/list-airport-delays/);
      assert.match(liveToolsScript, /\/api\/military\/v1\/list-military-flights/);
      assert.match(liveToolsScript, /response\.status === 401/);
      assert.match(liveToolsScript, /credentials:\s*'include'/);
      assert.doesNotMatch(liveToolsScript, /list-natural-events\?days=/);
      assert.doesNotMatch(liveToolsScript, /generation:/);

      // Every live tool now reads a session-gated RPC. Without the preflight a
      // page load spends a guaranteed 401 before the retry mints a session, and
      // Hazard Pulse — which was the last call site missing it — is exactly the
      // shape that regresses silently, because the retry still renders.
      const liveToolsSource = readFileSync(join(repoRoot, 'scripts/crawlable-live-tools.mjs'), 'utf8');
      const callSites = [...liveToolsSource.matchAll(/(?<!function\s)\brequestLiveJson\(/g)]
        .map((match) => {
          let depth = 0;
          for (let i = match.index + match[0].length - 1; i < liveToolsSource.length; i += 1) {
            if (liveToolsSource[i] === '(') depth += 1;
            else if (liveToolsSource[i] === ')' && (depth -= 1) === 0) {
              return liveToolsSource.slice(match.index, i + 1);
            }
          }
          throw new Error('unbalanced requestLiveJson call');
        });
      assert.ok(callSites.length >= 6, 'expected to find the live-tool RPC call sites');
      for (const call of callSites) {
        assert.match(
          call,
          /preflightSession:\s*true/,
          `every requestLiveJson call must preflight an anonymous session: ${call.slice(0, 80)}`,
        );
      }

      const changelogIndex = read(outDir, 'reference/changelog/index.html');
      const changelogPage2 = read(outDir, 'reference/changelog/page/2/index.html');
      assert.match(changelogIndex, /<link rel="next" href="https:\/\/www\.worldmonitor\.app\/reference\/changelog\/page\/2\/">/);
      const changelogWindow = new Window();
      try {
        changelogWindow.document.write(changelogIndex);
        const renderedBullets = [...changelogWindow.document.querySelectorAll('article.card:first-of-type li')]
          .map((item) => item.textContent);
        assert.deepEqual(renderedBullets, clock.changelog[0].bullets);
      } finally {
        changelogWindow.close();
      }
      assert.match(
        changelogIndex,
        /name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1"/,
      );
      assert.match(changelogPage2, /<link rel="prev" href="https:\/\/www\.worldmonitor\.app\/reference\/changelog\/">/);
      assert.match(changelogPage2, /name="robots" content="noindex, follow"/);
    }
  });

  it('uses the same chokepoint timestamp window as the freeze producer', async () => {
    const corpusData = await corpusDataForRendering();
    const [firstChokepoint] = corpusData.chokepoints;
    const validPulse = corpusData.livePulse.chokepoints[firstChokepoint.id];
    const capturedAtMs = corpusData.livePulse.capturedAtMs;
    const isoFromCapture = (offsetMs) => new Date(capturedAtMs + offsetMs).toISOString();
    const withAsOf = (asOf) => ({
      ...corpusData.livePulse,
      chokepoints: {
        ...corpusData.livePulse.chokepoints,
        [firstChokepoint.id]: { ...validPulse, asOf },
      },
    });
    const invalidFor = (asOf, label) => {
      assert.throws(
        () => buildChokepointHubRows(corpusData.chokepoints, withAsOf(asOf)),
        new RegExp(`Chokepoint hub pulse is invalid for ${firstChokepoint.id}`),
        label,
      );
    };

    assert.doesNotThrow(
      () => buildChokepointHubRows(corpusData.chokepoints, withAsOf(isoFromCapture(-47 * 60 * 60 * 1000))),
      'a fetchedAt 47 hours before capturedAtMs must remain accepted',
    );
    invalidFor(
      isoFromCapture(-MAX_LIVE_SNAPSHOT_AGE_MS - 1),
      'a fetchedAt older than 48 hours before capturedAtMs must fail',
    );
    invalidFor(
      isoFromCapture(MAX_FUTURE_SKEW_MS + 1),
      'a fetchedAt beyond the 5-minute future-skew limit must fail',
    );
    assert.doesNotThrow(
      () => buildChokepointHubRows(corpusData.chokepoints, corpusData.livePulse),
      'committed same-day asOf values must remain accepted',
    );
  });

  it('loads deterministic source data without network access', async () => {
    const now = Date.now();
    const data = await loadCorpusData({ rootDir: repoRoot, now });
    assert.match(
      data.sources.resilienceSnapshot,
      /^docs\/snapshots\/resilience-ranking-\d{4}-\d{2}-\d{2}\.json$/,
    );
    assert.match(
      data.sources.livePulseSnapshot,
      /^docs\/snapshots\/crawlable-live-pulse-\d{4}-\d{2}-\d{2}\.json$/,
    );
    assert.equal(data.sources.liveToolsScript, 'scripts/crawlable-live-tools.mjs');
    assert.equal(data.sources.countryBboxes, 'shared/country-bboxes.js');
    assert.equal(data.sources.crisisRegistry, 'scripts/shared/crawlable-crises.json');
    assert.equal(data.sources.sourcePageRenderer, 'scripts/crawlable-sources-page.mjs');
    assert.equal(data.sources.sourceOrigin, 'scripts/source-origin.mjs');
    assert.deepEqual(data.sources.sourceCatalogInputs, SOURCE_CATALOG_LASTMOD_PATHS);
    assert.equal(data.sources.sharedPageTemplate, 'scripts/build-crawlable-corpus.mjs');
    assert.match(data.resilience.capturedAt, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(data.sources.resilienceSnapshot.includes(data.resilience.capturedAt));
    // Family lastmods use material + page versions + pulse where the HTML
    // publishes pulse values. CORPUS_GENERATOR_CONTENT_VERSION stays out
    // (#7463). Research lastmod is the report dateModified, not a rebuild stamp.
    // Do not pin a calendar date: freeze:crawlable-live-pulse advances capturedAt.
    assert.equal(
      data.lastmod.countries,
      laterDate(
        data.resilience.capturedAt,
        data.livePulse.capturedAt,
        livePulseMovementClaimLastmod(data.livePulse.capturedAt, now),
        gitFileLastmod(repoRoot, data.sources.countryRegions),
        gitFileLastmod(repoRoot, data.sources.microstateTerritories),
        gitFileLastmod(repoRoot, RELATED_READING_PATH),
        gitFileLastmod(repoRoot, LIVE_PAGE_LINKS_PATH),
        gitFileLastmod(repoRoot, searchLinksPath('countries')),
        ...COUNTRY_RELATED_LINK_SOURCES.map((key) => gitFileLastmod(repoRoot, data.sources[key])),
        COUNTRY_PAGE_CONTENT_VERSION,
      ),
      'countries lastmod must fold snapshot, pulse, movement-claim expiry, geographic inputs, related reading, search links, related-country inputs and the page content version',
    );
    // #7518 set COUNTRY_PAGE_CONTENT_VERSION and CII_COUNTRY_PAGE_CONTENT_VERSION
    // to the same date, so the two clocks coincide by value. Pin the DERIVATION
    // instead, which stays falsifiable if either constant moves.
    assert.equal(
      data.lastmod.ciiCountries,
      laterDate(data.lastmod.countries, CII_COUNTRY_PAGE_CONTENT_VERSION),
      'the CII country clock must derive from the generic country clock',
    );
    // A report edition's dateModified advances the research clock (the Hormuz
    // report's 1.0.1 summary rewording, 2026-11-10), so pin the derivation.
    assert.equal(
      data.lastmod.research,
      laterDate(
        ...data.researchReports.map(({ report }) => report.dateModified),
        RESEARCH_PAGE_CONTENT_VERSION,
      ),
    );
    assert.equal(
      data.lastmod.chokepoints,
      laterDate(
        ...CHOKEPOINT_PAGE_LASTMOD_PATHS.map((path) => gitFileLastmod(repoRoot, path)),
        data.livePulse.capturedAt,
        CHOKEPOINT_PAGE_CONTENT_VERSION,
      ),
      'chokepoints lastmod must fold every material page input, the pulse and the content version',
    );
    assert.equal(
      data.lastmod.sources,
      sourcePageLastmod({
        manifestLastmod: gitFileLastmod(repoRoot, data.sources.sourceAttributionManifest),
        rendererLastmod: gitFileLastmod(repoRoot, data.sources.sourcePageRenderer),
        originLastmod: gitFileLastmod(repoRoot, data.sources.sourceOrigin),
        catalogInputLastmods: data.sources.sourceCatalogInputs.map((path) => gitFileLastmod(repoRoot, path)),
        sharedTemplateLastmod: gitFileLastmod(repoRoot, data.sources.sharedPageTemplate),
        snapshotDate: data.livePulse.capturedAt,
      }),
      'source-page lastmod must include catalog inputs, templates and the pulse snapshot',
    );
    assert.equal(
      data.lastmod.comparisons,
      comparisonPageLastmod({
        contentVersion: COMPARISONS_CONTENT_VERSION,
        pathLastmods: COMPARISON_PAGE_LASTMOD_PATHS.map((path) => gitFileLastmod(repoRoot, path)),
        snapshotDate: data.livePulse.capturedAt,
      }),
      'comparisons lastmod must fold the copy, registries, and referenced snapshot',
    );
    assert.equal(
      data.crises.length,
      JSON.parse(read(repoRoot, 'scripts/shared/crawlable-crises.json')).length,
      'the loaded crisis set must match the registry, never a frozen count',
    );
    assert.ok(data.crises.some((crisis) => crisis.slug === 'ukraine-war' && crisis.coverage.some((country) => country.code === 'UA')));
    assert.ok(data.countryBounds.some((country) => country.code === 'JP' && country.bounds[0] === 31.11));
    assert.ok(!data.countryBounds.some((country) => country.code === 'US'));
    assert.ok(data.countryBounds.every(({ bounds: [south, west, north, east] }) => (
      north - south <= 45 && east - west <= 60
    )));
    assert.ok(data.countries.some((country) => country.slug === 'norway' && Number.isInteger(country.rank)));
    assert.ok(data.chokepoints.some((chokepoint) => chokepoint.slug === 'strait-of-hormuz' && chokepoint.id === 'hormuz_strait'));
    assert.ok(data.glossaryTerms.some((term) => term.slug === 'country-resilience-index'));
    assert.ok(data.changelog.length > 0);
    assert.ok(data.changelog.every((entry) => entry.bullets.length > 0 && entry.bullets.length <= 8));
    assert.match(data.lastmod.chokepoints, /^\d{4}-\d{2}-\d{2}$/);
  });

  it('answers how many wars there are with a dated count of conflicts by pair of sides (#11509)', async () => {
    const { outDir } = await defaultCorpusBuild();
    const snapshot = JSON.parse(read(repoRoot, resolveLatestLivePulseSnapshotPath(repoRoot)));
    assertHowManyWarsAnswer(outDir, snapshot);
  });

  it('answers whether there is a free OSINT tool with dated figures, linked from the tools hub (#11509)', async () => {
    const { outDir, manifest } = await defaultCorpusBuild();
    const snapshot = JSON.parse(read(repoRoot, resolveLatestLivePulseSnapshotPath(repoRoot)));
    assert.equal(assertFreeOsintAnswer(outDir, snapshot), 'stated', 'the committed snapshot states the war count');
    assert.ok(manifest.sections.tools.routes.includes('/tools/free-osint-tool/'), 'the sitemap inventory lists the page');
    assert.match(read(outDir, 'tools/index.html'), /<a class="card" href="\/tools\/free-osint-tool\/">/);
    // The page states the free-account allowance, so the file that sets it
    // must move the page's date.
    assert.ok(
      ANSWER_PAGE_LASTMOD_PATHS.includes('api/mcp/upgrade-constants.ts'),
      'the allowance source is a date input for the answer pages',
    );
  });

  it('answers where to see live military flights, linked from the tools hub and the airspace checker (#11509)', async () => {
    const { outDir, manifest } = await defaultCorpusBuild();
    const snapshot = JSON.parse(read(repoRoot, resolveLatestLivePulseSnapshotPath(repoRoot)));
    assertMilitaryFlightsAnswer(outDir, snapshot);
    assert.ok(manifest.sections.tools.routes.includes('/tools/live-military-flights/'), 'the sitemap inventory lists the page');
    assert.match(read(outDir, 'tools/index.html'), /<a class="card" href="\/tools\/live-military-flights\/">/);
    const airspace = read(outDir, 'tools/airspace-disruption-checker/index.html');
    assert.match(airspace, /href="\/tools\/live-military-flights\/"/);
    assert.match(airspace, /adsb\.lol and Wingbits/);
    assert.doesNotMatch(airspace, /OpenSky\/Wingbits/);
  });


  it('keeps source category titles within 60 characters and unique', async () => {
    const { outDir, manifest } = await defaultCorpusBuild();
    const titles = new Map();
    const seen = new Map();
    for (const route of manifest.sections.sources.routes) {
      const window = new Window();
      try {
        window.document.write(read(outDir, `${route.slice(1)}index.html`));
        const title = window.document.querySelector('title')?.textContent ?? '';
        const ogTitle = window.document.querySelector('meta[property="og:title"]')?.getAttribute('content');
        const twitterTitle = window.document.querySelector('meta[name="twitter:title"]')?.getAttribute('content');
        assert.equal(ogTitle, title, route);
        assert.equal(twitterTitle, title, route);
        assert.ok([...title].length <= 60, `${route} title is ${[...title].length} code points`);
        assert.ok(!seen.has(title), `${route} repeats the title of ${seen.get(title)}`);
        seen.set(title, route);
        titles.set(route, title);
      } finally {
        window.close();
      }
    }
    assert.equal(titles.get('/sources/energy/'), 'Energy & Commodities Data Sources | World Monitor');
    assert.equal(titles.get('/sources/china/'), 'China Coverage: Data Sources and Providers | World Monitor');

    const sourcesHtml = read(outDir, 'sources/index.html');
    const sourcesWindow = new Window();
    try {
      sourcesWindow.document.write(sourcesHtml);
      const sourcesTitle = sourcesWindow.document.querySelector('title')?.textContent ?? '';
      assert.equal(sourcesWindow.document.querySelector('meta[property="og:title"]')?.getAttribute('content'), sourcesTitle);
      assert.equal(sourcesWindow.document.querySelector('meta[name="twitter:title"]')?.getAttribute('content'), sourcesTitle);
      assert.equal(sourcesTitle, 'Global Data Sources: OSINT, Markets, Energy | World Monitor');
    } finally {
      sourcesWindow.close();
    }
    assert.equal(
      jsonLdObjects(sourcesHtml).find((node) => node['@type'] === 'CollectionPage')?.name,
      'World Monitor data source catalog',
    );

    const toolsWindow = new Window();
    try {
      toolsWindow.document.write(read(outDir, 'tools/index.html'));
      const toolsTitle = toolsWindow.document.querySelector('title')?.textContent ?? '';
      assert.equal(toolsWindow.document.querySelector('meta[property="og:title"]')?.getAttribute('content'), toolsTitle);
      assert.equal(toolsWindow.document.querySelector('meta[name="twitter:title"]')?.getAttribute('content'), toolsTitle);
      assert.equal(toolsTitle, 'Live Tools: Outages, Fear & Greed, Oil, Debt | World Monitor');
      for (const href of [
        '/tools/internet-outages/',
        '/tools/fear-and-greed-index/',
        '/tools/crude-oil-inventories/',
        '/tools/national-debt-clock/',
      ]) {
        assert.ok(toolsWindow.document.querySelector(`a[href="${href}"]`), href);
      }
      const toolsDescription = toolsWindow.document.querySelector('meta[name="description"]')?.getAttribute('content') ?? '';
      assert.ok(toolsDescription.startsWith('Check hazards, airspace, shipping, outages'), toolsDescription);
    } finally {
      toolsWindow.close();
    }

    const compareWindow = new Window();
    try {
      compareWindow.document.write(read(outDir, 'compare/chokepoint-monitoring-tools/index.html'));
      const compareTitle = compareWindow.document.querySelector('title')?.textContent ?? '';
      assert.equal(compareWindow.document.querySelector('meta[property="og:title"]')?.getAttribute('content'), compareTitle);
      assert.equal(compareWindow.document.querySelector('meta[name="twitter:title"]')?.getAttribute('content'), compareTitle);
      assert.equal(compareTitle, 'Chokepoint Monitoring Tools (2026) | World Monitor');
      const compareDescription = compareWindow.document.querySelector('meta[name="description"]')?.getAttribute('content') ?? '';
      assert.ok(compareDescription.startsWith('Compare chokepoint monitoring tools for Hormuz, Suez, and Malacca'), compareDescription);
    } finally {
      compareWindow.close();
    }

    const ciiWindow = new Window();
    try {
      ciiWindow.document.write(read(outDir, 'country-instability-index/index.html'));
      const description = ciiWindow.document.querySelector('meta[name="description"]')?.getAttribute('content') ?? '';
      const phrase = description.match(/available 24-hour comparison-window movement|available 24-hour movement/)?.[0];
      const count = description.match(/(\d+) Tier-1 countries/)?.[1];
      assert.ok(phrase, description);
      assert.ok(count, description);
      const expected = `Live Country Instability Index rankings: scores, ${phrase}, severity and update times for ${count} Tier-1 countries.`;
      assert.equal(description, expected);
      const shortVariant = `Live Country Instability Index rankings: scores, available 24-hour movement, severity and update times for ${count} Tier-1 countries.`;
      assert.ok([...shortVariant].length >= 120, `${[...shortVariant].length} code points`);
    } finally {
      ciiWindow.close();
    }
  });
});

describe('live-pulse snapshot injection (#7533)', () => {
  const FIXTURE_RELATIVE_PATH = 'tests/fixtures/crawlable-live-pulse-fixture.json';
  // The fixture's date is owned by this file, not by the freeze workflow:
  // that ownership is what keeps these clocks from inheriting whatever the
  // freeze last committed.
  const FIXTURE_PULSE_DATE = '2026-01-15';

  const shiftedPulseJson = (capturedAt) => {
    const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
    const deltaDays = Math.round(
      (Date.parse(`${capturedAt}T00:00:00Z`) - Date.parse(`${fixture.capturedAt}T00:00:00Z`)) / 86_400_000,
    );
    const shifted = shiftLivePulseDates(fixture, deltaDays);
    assert.equal(shifted.capturedAt, capturedAt, 'the shift helper must land exactly on the requested date');
    return JSON.stringify(shifted);
  };

  const writeShiftedPulseDir = (capturedAt) => {
    // Build the payload BEFORE creating the temp dir so a shift-helper
    // regression cannot leak an empty directory behind its assertion.
    const payload = shiftedPulseJson(capturedAt);
    const dir = mkdtempSync(join(tmpdir(), 'wm-pulse-inject-'));
    writeFileSync(join(dir, `crawlable-live-pulse-${capturedAt}.json`), payload);
    return dir;
  };

  it('resolves the newest committed pulse by default and honours an injected snapshot', async () => {
    const live = await loadCorpusData({ rootDir: repoRoot });
    assert.match(
      live.sources.livePulseSnapshot,
      /^docs\/snapshots\/crawlable-live-pulse-\d{4}-\d{2}-\d{2}\.json$/,
      'the default must stay the newest committed snapshot',
    );
    assert.ok(live.sources.livePulseSnapshot.includes(live.livePulse.capturedAt));

    const data = await loadCorpusData({ rootDir: repoRoot, livePulseSnapshotPath: FIXTURE_RELATIVE_PATH });
    assert.equal(data.sources.livePulseSnapshot, FIXTURE_RELATIVE_PATH);
    assert.equal(data.livePulse.capturedAt, FIXTURE_PULSE_DATE);
    // NOTE: this fixture's date is deliberately far in the past, so it does
    // NOT drive the family clocks — the content versions dominate the fold.
    // These assertions pin the derivation shape with the fixture date folded
    // in; the coupling itself (a family clock tracking the pulse date) is
    // proven with teeth by the dominating-pulse guard test below, whose
    // injected date strictly exceeds every other fold input.
  });

  it('rejects an injected snapshot that is missing or shape-invalid', async () => {
    await assert.rejects(
      () => loadCorpusData({ rootDir: repoRoot, livePulseSnapshotPath: 'tests/fixtures/no-such-pulse.json' }),
      /ENOENT|no such file/i,
      'a missing injected snapshot must fail loudly, not silently fall back to the resolver',
    );
    // A correctly-named pulse file whose capturedAt contradicts its filename
    // must fail the same coherence check the default path enforces.
    const mismatchDir = mkdtempSync(join(tmpdir(), 'wm-pulse-mismatch-'));
    try {
      writeFileSync(
        join(mismatchDir, 'crawlable-live-pulse-1999-12-31.json'),
        readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH)),
      );
      await assert.rejects(
        () => loadCorpusData({
          rootDir: repoRoot,
          livePulseSnapshotPath: join(mismatchDir, 'crawlable-live-pulse-1999-12-31.json'),
        }),
        /does not match capturedAt/,
        'an injected snapshot whose filename date contradicts capturedAt must be rejected',
      );
      const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
      writeFileSync(
        join(mismatchDir, 'crawlable-live-pulse-fixture.json'),
        JSON.stringify({ ...fixture, capturedAt: 'not-a-date' }),
      );
      await assert.rejects(
        () => loadCorpusData({
          rootDir: repoRoot,
          livePulseSnapshotPath: join(mismatchDir, 'crawlable-live-pulse-fixture.json'),
        }),
        /capturedAt/,
        'an injected snapshot with a noncanonical filename must still reject an invalid capturedAt',
      );
      // And so must one that is structurally incomplete: the injected path
      // keeps the resolver's shape contract even though it skips its fuse.
      const { crises: _dropped, ...sectionless } = fixture;
      writeFileSync(
        join(mismatchDir, 'crawlable-live-pulse-1999-12-30.json'),
        JSON.stringify(sectionless),
      );
      await assert.rejects(
        () => loadCorpusData({
          rootDir: repoRoot,
          livePulseSnapshotPath: join(mismatchDir, 'crawlable-live-pulse-1999-12-30.json'),
        }),
        /missing required live-pulse sections/,
        'an injected snapshot missing a required section must be rejected',
      );
    } finally {
      rmSync(mismatchDir, { recursive: true, force: true });
    }
  });

  it('keeps the fixture fixed sets in step with the registries the freeze captures', async () => {
    // The freeze refuses to publish unless it captures every registered crisis
    // and chokepoint, so the next capture always carries the registry's full
    // set. Comparing the fixture only with the committed capture lets a
    // registry change pass its own PR and fail the next weekly refresh:
    // #10180 added four crises and the 2026-11-09 refresh PR (#10331) failed.
    const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
    const crisisSlugs = JSON.parse(read(repoRoot, 'scripts/shared/crawlable-crises.json'))
      .map((crisis) => crisis.slug);
    assert.deepEqual(
      Object.keys(fixture.crises).sort(),
      [...crisisSlugs].sort(),
      `${FIXTURE_RELATIVE_PATH} crises must match shared/crawlable-crises.json; add a record for each new crisis`,
    );
    const { CHOKEPOINT_REGISTRY } = await import(
      pathToFileURL(join(repoRoot, 'src/config/chokepoint-registry.ts')).href
    );
    assert.deepEqual(
      Object.keys(fixture.chokepoints).sort(),
      CHOKEPOINT_REGISTRY.map((entry) => entry.id).sort(),
      `${FIXTURE_RELATIVE_PATH} chokepoints must match src/config/chokepoint-registry.ts`,
    );
  });

  it('builds the full corpus against the injected fixture snapshot', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'wm-pulse-fixture-corpus-'));
    try {
      // The fixture is a frozen copy of a real freeze output: its shape must
      // stay in lockstep with the live snapshot schema, or the injection path
      // would keep testing a structure production no longer produces.
      const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
      const live = JSON.parse(readFileSync(join(repoRoot, resolveLatestLivePulseSnapshotPath(repoRoot)), 'utf8'));
      assertPulseFixtureShape(fixture, live);

      const manifest = await buildCorpus({
        rootDir: repoRoot,
        outDir,
        baseUrl: 'https://www.worldmonitor.app',
        livePulseSnapshotPath: FIXTURE_RELATIVE_PATH,
      });
      assert.equal(manifest.sources.livePulseSnapshot, FIXTURE_RELATIVE_PATH);
      // The whole pipeline (CII skew validation, chokepoint hub rows, crisis
      // pages) accepted the coherently shifted fixture, and the rendered page
      // credits the fixture rather than whatever the freeze last committed.
      const chokepointsIndex = read(outDir, 'chokepoints/index.html');
      assert.ok(chokepointsIndex.includes(FIXTURE_RELATIVE_PATH));
      const chokepointDataset = jsonLdObjects(chokepointsIndex)
        .find((entry) => entry['@type'] === 'Dataset');
      assert.equal(chokepointDataset?.datePublished, FIXTURE_PULSE_DATE);
      // The fixture pins one chokepoint on each side of the publish-or-withhold
      // rule, which a live capture may not (#9693 published every count).
      const withheldRe = /No IMF PortWatch daily transit count is published for this snapshot/;
      assert.equal(fixture.chokepoints.hormuz_strait.officialLatestTotal, null);
      const hormuz = read(outDir, 'chokepoints/strait-of-hormuz/index.html');
      assert.match(hormuz, withheldRe);
      assert.match(hormuz, /data-chokepoint-official-transits>—</);
      assert.equal(typeof fixture.chokepoints.dover_strait.officialLatestTotal, 'number');
      const dover = read(outDir, 'chokepoints/dover-strait/index.html');
      assert.doesNotMatch(dover, withheldRe);
      assert.match(dover, /data-chokepoint-official-transits>\d/);
      // The fixture's December 2025 month is fresh against its capture, so
      // the answer page states the count whatever the weekly pulse holds.
      assert.equal(assertHowManyWarsAnswer(outDir, fixture), 'counted');
      assert.equal(assertFreeOsintAnswer(outDir, fixture), 'stated');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('keeps the free OSINT answer and its other figures when the war count is withheld (#11509)', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'wm-free-osint-corpus-'));
    const pulseDir = mkdtempSync(join(tmpdir(), 'wm-free-osint-pulse-'));
    try {
      const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
      const snapshot = { ...fixture };
      delete snapshot.activeWars;
      const pulsePath = join(pulseDir, 'crawlable-live-pulse-fixture.json');
      writeFileSync(pulsePath, JSON.stringify(snapshot));
      await buildCorpus({ rootDir: repoRoot, outDir, baseUrl: 'https://www.worldmonitor.app', livePulseSnapshotPath: pulsePath });
      assert.equal(assertFreeOsintAnswer(outDir, snapshot), 'partial');
      const page = read(outDir, 'tools/free-osint-tool/index.html');
      assert.match(page, /<li data-osint-figure><a href="\/chokepoints\/">/, 'the chokepoint figure stays');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(pulseDir, { recursive: true, force: true });
    }
  });

  it('states the frozen military air count with its exact time, and dates a carried one by its own (#11509)', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'wm-military-air-corpus-'));
    const pulseDir = mkdtempSync(join(tmpdir(), 'wm-military-air-pulse-'));
    try {
      const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
      // Instants derived from the fixture's capture, so its dates stay owned
      // by the fixture (#7533). It was captured at 08:21:30 UTC.
      const instant = (offsetMs) => new Date(fixture.capturedAtMs + offsetMs).toISOString();
      const captured = instant(90_000);
      const militaryAir = {
        attemptedAt: instant(95_000),
        capturedAt: captured,
        coverage: 'global',
        total: 52,
        byType: { transport: 20, unknown: 14, tanker: 8, special_ops: 6, fighter: 4 },
        theaters: [{ id: 'baltic-theater', name: 'Baltic Theater', total: 14 }, { id: 'iran-theater', name: 'Iran Theater', total: 9 }],
        failureCode: '',
        retained: false,
      };
      const pulsePath = join(pulseDir, 'crawlable-live-pulse-fixture.json');
      const build = async (reading) => {
        const snapshot = { ...fixture, militaryAir: reading };
        writeFileSync(pulsePath, JSON.stringify(snapshot));
        await buildCorpus({ rootDir: repoRoot, outDir, baseUrl: 'https://www.worldmonitor.app', livePulseSnapshotPath: pulsePath });
        assertPulseFixtureShape(snapshot, JSON.parse(read(repoRoot, resolveLatestLivePulseSnapshotPath(repoRoot))));
        return snapshot;
      };
      assert.equal(assertMilitaryFlightsAnswer(outDir, await build(militaryAir)), 'stated');
      const page = read(outDir, 'tools/live-military-flights/index.html');
      assert.equal(page.match(/<title>([^<]*)<\/title>/)[1], 'Live Military Flights: 52 Tracked on January 15, 2026');
      const lede = decodeHtmlAttribute(page.match(/data-military-flights-answer>([^<]*)</)[1]);
      assert.ok(lede.includes('At 08:23 UTC on January 15, 2026, World Monitor tracked 52 military aircraft worldwide in adsb.lol and Wingbits flight-tracking data, leaving out any reported on the ground.'), lede);
      assert.ok(page.includes(`<time datetime="${captured}">08:23 UTC on January 15, 2026</time>`));
      assert.match(page, /<td>Special operations<\/td><td><data value="6">6<\/data><\/td>/);
      assert.doesNotMatch(page, /carried forward/);

      const carried = { ...militaryAir, capturedAt: instant(-7 * 86_400_000), retained: true, failureCode: 'not-global' };
      assert.equal(assertMilitaryFlightsAnswer(outDir, await build(carried)), 'stated');
      assert.match(read(outDir, 'tools/live-military-flights/index.html'), /carried forward/);

      // Every aircraft can sit outside the posture regions, and the tool omits
      // regions with none, so a worldwide reading can carry no region rows.
      assert.equal(assertMilitaryFlightsAnswer(outDir, await build({ ...militaryAir, theaters: [] })), 'stated');

      const old = { ...carried, capturedAt: instant(-14 * 86_400_000 - 1) };
      assert.equal(assertMilitaryFlightsAnswer(outDir, await build(old)), 'withheld');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(pulseDir, { recursive: true, force: true });
    }
  });

  it('withholds the war count when the UCDP month is too old for "right now" (#11509)', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'wm-stale-wars-corpus-'));
    const pulseDir = mkdtempSync(join(tmpdir(), 'wm-stale-wars-pulse-'));
    try {
      const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
      // Three months before the fixture's fresh month ended more than
      // ACTIVE_WARS_MAX_AGE_DAYS before its capture.
      const [year, month] = fixture.activeWars.referenceMonth.split('-').map(Number);
      const staleStart = new Date(Date.UTC(year, month - 4, 1));
      const referenceMonth = staleStart.toISOString().slice(0, 7);
      const latestEventDate = new Date(Date.UTC(year, month - 3, 0)).toISOString().slice(0, 10);
      const stale = { ...fixture, activeWars: { ...fixture.activeWars, referenceMonth, latestEventDate } };
      assert.equal(normalizeActiveWars(stale.activeWars, stale.capturedAt), null, 'the fixture month is stale');
      const pulsePath = join(pulseDir, 'crawlable-live-pulse-fixture.json');
      writeFileSync(pulsePath, JSON.stringify(stale));
      await buildCorpus({ rootDir: repoRoot, outDir, baseUrl: 'https://www.worldmonitor.app', livePulseSnapshotPath: pulsePath });
      assert.equal(assertHowManyWarsAnswer(outDir, stale), 'withheld');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(pulseDir, { recursive: true, force: true });
    }
  });

  it('detects nested fixture schema drift', () => {
    const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
    const drifted = structuredClone(fixture);
    const [firstCountry] = Object.values(drifted.countries);
    assert.ok(firstCountry, 'the fixture must contain a country record');
    delete firstCountry.methodologyVersion;
    assert.throws(
      () => assertPulseFixtureShape(drifted, fixture),
      /nested shape/,
    );
  });

  it('accepts a Pizza Index reading on either side but rejects a malformed one or an unknown key (#11151)', () => {
    const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
    delete fixture.pizzaIndex;
    const live = structuredClone(fixture);
    live.pizzaIndex = {
      updatedAt: new Date(Date.parse(`${fixture.capturedAt}T00:00:00Z`)).toISOString(),
      level: '5',
      label: 'Normal Activity',
      venues: [{ name: 'Test Pizza', status: 'No data' }],
      retained: false,
    };
    assert.doesNotThrow(() => assertPulseFixtureShape(fixture, live));
    assert.doesNotThrow(() => assertPulseFixtureShape(live, fixture));

    live.pizzaIndex.venues = [{ name: 'Test Pizza' }];
    assert.throws(() => assertPulseFixtureShape(fixture, live), /nested shape at pizzaIndex\.venues\[0\]/);
    live.pizzaIndex = { level: '5' };
    assert.throws(() => assertPulseFixtureShape(live, fixture), /nested shape at pizzaIndex/);

    assert.throws(() => assertPulseFixtureShape({ ...fixture, unexpected: true }, fixture));
  });

  it('accepts an empty convergence leader list but rejects malformed leaders', () => {
    const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
    const live = structuredClone(fixture);
    live.signalConvergence.ciiGeoConvergenceLeaders = [];
    assert.doesNotThrow(() => assertPulseFixtureShape(fixture, live));
    assert.doesNotThrow(() => assertPulseFixtureShape(live, fixture));
    live.signalConvergence.ciiGeoConvergenceLeaders = [{ code: 'FI', geoConvergence: 'bad' }];
    assert.throws(() => assertPulseFixtureShape(fixture, live), /nested shape/);
  });

  it('accepts additional countries and a permitted country capture shortfall', () => {
    const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
    const live = structuredClone(fixture);
    assert.ok(!Object.hasOwn(live.countries, 'TO'));
    live.countries.TO = structuredClone(live.countries.US);
    assert.doesNotThrow(() => assertPulseFixtureShape(fixture, live));
    for (const code of Object.keys(live.countries).slice(0, 5)) delete live.countries[code];
    assert.doesNotThrow(() => assertPulseFixtureShape(fixture, live));
  });

  it('accepts supported country record variants independently of country membership', () => {
    const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
    const live = structuredClone(fixture);
    const developments = live.countries.US.developments;
    developments.headlines[0].origin = 'country-index';
    developments.brief.sources[0].origin = 'country-index';
    developments.timeline = null;
    developments.timelineStatus = 'unavailable';
    live.countries.TO = structuredClone(live.countries.US);
    live.countries.TO.developments.brief = null;
    live.countries.TO.developments.headlines = [];
    assert.doesNotThrow(() => assertPulseFixtureShape(fixture, live));
  });

  it('rejects malformed and unsupported country keys, including partial records', () => {
    const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
    for (const code of ['us', 'USA', 'ZZ']) {
      for (const partial of [false, true]) {
        const live = structuredClone(fixture);
        live.countries[code] = { ...structuredClone(live.countries.US), partial };
        assert.throws(() => assertPulseFixtureShape(fixture, live), /unsupported country key/);
        assert.throws(() => assertPulseFixtureShape(live, fixture), /unsupported country key/);
      }
    }
  });

  it('rejects malformed country records even when a valid sibling has the expected fields', () => {
    const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
    const mutations = [
      (record) => { delete record.methodologyVersion; },
      (record) => { record.score = 34; },
      (record) => { record.developments = []; },
      (record) => { delete record.developments.headlines[0].url; },
      (record) => { record.developments.headlines.push(null); },
      (record) => { record.developments.headlines[0].origin = 1; },
      (record) => { record.developments.brief.sources[0].publishedAt = {}; },
      (record) => { record.developments.brief.sources[0].extra = true; },
      (record) => { delete record.developments.timeline[0].sourceUrl; },
    ];
    for (const mutate of mutations) {
      const live = structuredClone(fixture);
      live.countries.TO = structuredClone(live.countries.US);
      live.countries.TO.developments.timeline = structuredClone(fixture.countries.UA.developments.timeline);
      mutate(live.countries.TO);
      assert.throws(() => assertPulseFixtureShape(fixture, live), /nested shape.*TO/);
    }
    for (const malformed of [null, [], 'country']) {
      const live = structuredClone(fixture);
      live.countries.TO = malformed;
      assert.throws(() => assertPulseFixtureShape(fixture, live), /nested shape.*TO/);
    }
  });

  it('preserves section, schema version, and fixed-set contracts', () => {
    const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
    for (const mutate of [
      (live) => { delete live.countries; },
      (live) => { live.schemaVersion += 1; },
      (live) => { live.countries = {}; },
      (live) => { live.countries = []; },
      ...['chokepoints', 'crises', 'signalConvergence'].map((section) => (live) => {
        delete live[section][Object.keys(live[section])[0]];
      }),
      (live) => { Object.values(live.chokepoints)[0].disruptionScore = {}; },
    ]) {
      const live = structuredClone(fixture);
      mutate(live);
      assert.throws(() => assertPulseFixtureShape(fixture, live));
    }
  });

  it('accepts unavailable chokepoint observations without changing the fixed set', () => {
    const fixture = JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE_PATH), 'utf8'));
    const live = structuredClone(fixture);
    const record = Object.values(live.chokepoints)[0];
    for (const field of [
      'officialLatestDate', 'officialLatestTotal', 'officialAvg7d', 'baselineAvgDaily', 'baselineFrom', 'baselineTo',
      'description', 'congestion', 'navigationalWarnings', 'aisDisruptions', 'weekMovement',
    ]) {
      record[field] = null;
    }
    record.navigationalWarningsAvailable = false;
    record.aisSnapshotAvailable = false;
    record.partial = true;
    assert.doesNotThrow(() => assertPulseFixtureShape(fixture, live));
    delete record.weekMovement;
    assert.throws(() => assertPulseFixtureShape(fixture, live), /nested shape/);
    record.weekMovement = null;
    // A legacy record carries the relay count instead of the official figures;
    // one with neither is not a chokepoint pulse at all.
    for (const field of ['officialLatestDate', 'officialLatestTotal', 'officialAvg7d', 'baselineAvgDaily', 'baselineFrom', 'baselineTo']) {
      delete record[field];
    }
    assert.throws(() => assertPulseFixtureShape(fixture, live), /either the PortWatch figures or the legacy relay count/);
    record.todayTransits = null;
    record.todayCountsAvailable = false;
    assert.doesNotThrow(() => assertPulseFixtureShape(fixture, live));
    record.officialLatestTotal = '4';
    assert.throws(() => assertPulseFixtureShape(fixture, live), /nested shape/);
  });

  it('derives every family lastmod from a pulse that dominates every other input', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const dayAfter = (date) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const pulseDir = writeShiftedPulseDir(today);
    try {
      // The injected date must STRICTLY exceed every non-pulse input, or a
      // builder that stops folding the pulse is unobservable: on the day a
      // content version or commit equals "today", the fold's other inputs
      // already produce that date. Escalating past the newest non-pulse input
      // keeps the pulse coupling falsifiable on every calendar day.
      let data = await loadCorpusData({ rootDir: repoRoot, livePulseSnapshotPath: join(pulseDir, `crawlable-live-pulse-${today}.json`) });
      const latestOther = [
        data.resilience.capturedAt,
        data.lastmod.sources,
        gitFileLastmod(repoRoot, data.sources.countryRegions),
        gitFileLastmod(repoRoot, data.sources.microstateTerritories),
        ...CHOKEPOINT_PAGE_LASTMOD_PATHS.map((path) => gitFileLastmod(repoRoot, path)),
        ...COUNTRY_RELATED_LINK_SOURCES.map((key) => gitFileLastmod(repoRoot, data.sources[key])),
        gitFileLastmod(repoRoot, RELATED_READING_PATH),
        gitFileLastmod(repoRoot, LIVE_PAGE_LINKS_PATH),
        ...SEARCH_LINK_FAMILIES.map((family) => gitFileLastmod(repoRoot, searchLinksPath(family))),
        COUNTRY_PAGE_CONTENT_VERSION,
        CII_COUNTRY_PAGE_CONTENT_VERSION,
        COUNTRIES_INDEX_CONTENT_VERSION,
        CII_RANKING_PAGE_CONTENT_VERSION,
        CHOKEPOINT_PAGE_CONTENT_VERSION,
        CRISIS_PAGE_CONTENT_VERSION,
        COMPARISONS_CONTENT_VERSION,
        ACCURACY_CONTENT_VERSION,
        SITUATION_CONTENT_VERSION,
        ...SITUATION_PAGE_INPUT_PATHS.map((path) => gitFileLastmod(repoRoot, path)),
        ...COMPARISON_PAGE_LASTMOD_PATHS.map((path) => gitFileLastmod(repoRoot, path)),
        ANSWER_PAGE_CONTENT_VERSION,
        ...ANSWER_PAGE_LASTMOD_PATHS.map((path) => gitFileLastmod(repoRoot, path)),
      ].filter(Boolean).sort().at(-1);
      const pulseDate = !latestOther || latestOther < today ? today : dayAfter(latestOther);
      if (pulseDate !== today) {
        writeFileSync(
          join(pulseDir, `crawlable-live-pulse-${pulseDate}.json`),
          shiftedPulseJson(pulseDate),
        );
        data = await loadCorpusData({ rootDir: repoRoot, livePulseSnapshotPath: join(pulseDir, `crawlable-live-pulse-${pulseDate}.json`) });
      }

      const outDir = mkdtempSync(join(tmpdir(), 'wm-pulse-guard-corpus-'));
      try {
        const manifest = await buildCorpus({
          rootDir: repoRoot,
          outDir,
          baseUrl: 'https://www.worldmonitor.app',
          livePulseSnapshotPath: join(pulseDir, `crawlable-live-pulse-${pulseDate}.json`),
        });
        assert.equal(data.lastmod.sources, pulseDate, 'a newer pulse must advance the sources catalog clock');
        const pageFor = (route) => `${route.slice(1)}index.html`;
        for (const route of [manifest.sections.comparisons.index, ...manifest.sections.comparisons.routes]) {
          const document = htmlDocument(read(outDir, pageFor(route)), `https://www.worldmonitor.app${route}`);
          const reference = document.querySelector('[data-measurement-snapshot]');
          assert.ok(reference, `${route} needs a snapshot reference`);
          assert.equal(reference.querySelector('time').getAttribute('datetime'), pulseDate);
          const downloadPath = reference.querySelector('a').getAttribute('href').slice(1);
          const download = JSON.parse(read(outDir, downloadPath));
          assert.equal(download.capturedAt, pulseDate, `${route} must link the actual referenced snapshot`);
          assert.equal(data.lastmod.comparisons, pulseDate, 'new snapshot must advance comparison lastmod');
        }
        const countriesLastmod = laterDate(
          data.resilience.capturedAt,
          pulseDate,
          gitFileLastmod(repoRoot, data.sources.countryRegions),
          gitFileLastmod(repoRoot, data.sources.microstateTerritories),
          gitFileLastmod(repoRoot, RELATED_READING_PATH),
          gitFileLastmod(repoRoot, LIVE_PAGE_LINKS_PATH),
          gitFileLastmod(repoRoot, searchLinksPath('countries')),
          ...COUNTRY_RELATED_LINK_SOURCES.map((key) => gitFileLastmod(repoRoot, data.sources[key])),
          COUNTRY_PAGE_CONTENT_VERSION,
        );
        // Self-check the premise: with the escalated date the fold must land
        // on the pulse date itself, or the selection above is wrong.
        assert.equal(countriesLastmod, pulseDate, 'the injected pulse must dominate the country clock inputs');
        const expectations = new Map([
          ['countries', [countriesLastmod, 'countries/norway/index.html']],
          ['ciiCountries', [
            laterDate(countriesLastmod, CII_COUNTRY_PAGE_CONTENT_VERSION),
            'countries/ukraine/index.html',
          ]],
          ['countriesIndex', [
            laterDate(countriesLastmod, COUNTRIES_INDEX_CONTENT_VERSION),
            pageFor(manifest.sections.countries.index),
          ]],
          ['countryInstabilityIndex', [
            laterDate(
              countriesLastmod,
              CII_RANKING_PAGE_CONTENT_VERSION,
              gitFileLastmod(repoRoot, searchLinksPath('country-instability-index')),
            ),
            'country-instability-index/index.html',
          ]],
          ['chokepoints', [
            laterDate(
              ...CHOKEPOINT_PAGE_LASTMOD_PATHS.map((path) => gitFileLastmod(repoRoot, path)),
              pulseDate,
              CHOKEPOINT_PAGE_CONTENT_VERSION,
            ),
            'chokepoints/index.html',
          ]],
          ['crises', [
            laterDate(
              gitFileLastmod(repoRoot, data.sources.crisisRegistry),
              gitFileLastmod(repoRoot, data.sources.crisisEditorial),
              gitFileLastmod(repoRoot, RELATED_READING_PATH),
              gitFileLastmod(repoRoot, LIVE_PAGE_LINKS_PATH),
              gitFileLastmod(repoRoot, searchLinksPath('crises')),
              pulseDate,
              data.resilience.capturedAt,
              ...data.crises.map((crisis) => crisis.editorial.lastReviewed),
              CRISIS_PAGE_CONTENT_VERSION,
            ),
            'crises/index.html',
          ]],
          ['howManyWars', [
            laterDate(
              pulseDate,
              ANSWER_PAGE_CONTENT_VERSION,
              ...ANSWER_PAGE_LASTMOD_PATHS.map((path) => gitFileLastmod(repoRoot, path)),
            ),
            pageFor(manifest.sections.howManyWars.index),
          ]],
          ['militaryFlights', [
            laterDate(
              pulseDate,
              ANSWER_PAGE_CONTENT_VERSION,
              ...ANSWER_PAGE_LASTMOD_PATHS.map((path) => gitFileLastmod(repoRoot, path)),
            ),
            'tools/live-military-flights/index.html',
          ]],
          ['freeOsint', [
            laterDate(
              pulseDate,
              ANSWER_PAGE_CONTENT_VERSION,
              ...ANSWER_PAGE_LASTMOD_PATHS.map((path) => gitFileLastmod(repoRoot, path)),
            ),
            'tools/free-osint-tool/index.html',
          ]],
          ['tools', [
            laterDate(
              gitFileLastmod(repoRoot, data.sources.liveToolsScript),
              gitFileLastmod(repoRoot, searchLinksPath('tools')),
              TOOLS_PAGE_CONTENT_VERSION,
            ),
            'tools/natural-hazard-pulse/index.html',
          ]],
          // The hub links every live topic page, so their code moves it too.
          ['toolsIndex', [
            laterDate(
              gitFileLastmod(repoRoot, data.sources.liveToolsScript),
              gitFileLastmod(repoRoot, searchLinksPath('tools')),
              TOOLS_PAGE_CONTENT_VERSION,
              LIVE_TOPIC_PAGES_CONTENT_VERSION,
              ...data.sources.liveTopicPagesInputs.map((path) => gitFileLastmod(repoRoot, path)),
            ),
            'tools/index.html',
          ]],
          ['liveTopics', [
            laterDate(
              LIVE_TOPIC_PAGES_CONTENT_VERSION,
              ...data.sources.liveTopicPagesInputs.map((path) => gitFileLastmod(repoRoot, path)),
              gitFileLastmod(repoRoot, searchLinksPath('tools')),
              data.livePulse.liveTopics ? pulseDate : null,
            ),
            pageFor(LIVE_TOPIC_PAGES[0].path),
          ]],
          ['research', [
            laterDate(
              ...data.researchReports.map(({ report }) => report.dateModified),
              RESEARCH_PAGE_CONTENT_VERSION,
            ),
            pageFor(manifest.sections.research.index),
          ]],
          ['useCases', [
            laterDate(
              USE_CASES_CONTENT_VERSION,
              gitFileLastmod(repoRoot, data.sources.useCases),
              gitFileLastmod(repoRoot, 'scripts/data/use-case-workflows.mjs'),
              gitFileLastmod(repoRoot, searchLinksPath('use-cases')),
            ),
            pageFor(manifest.sections.useCases.index),
          ]],
          ['coverage', [
            laterDate(
              COVERAGE_CONTENT_VERSION,
              ...data.sources.coverageInputs.map((path) => gitFileLastmod(repoRoot, path)),
            ),
            pageFor(manifest.sections.coverage.index),
          ]],
          ['accuracy', [
            laterDate(
              ACCURACY_CONTENT_VERSION,
              gitFileLastmod(repoRoot, data.sources.accuracy),
              pulseDate,
            ),
            pageFor(manifest.sections.accuracy.index),
          ]],
          ['situation', [
            laterDate(
              SITUATION_CONTENT_VERSION,
              ...data.sources.situationInputs.map((path) => gitFileLastmod(repoRoot, path)),
              gitFileLastmod(repoRoot, data.sources.crisisRegistry),
              gitFileLastmod(repoRoot, searchLinksPath('monitor-the-situation')),
              pulseDate,
            ),
            pageFor(manifest.sections.situation.index),
          ]],
          ['sources', [
            sourcePageLastmod({
              manifestLastmod: gitFileLastmod(repoRoot, data.sources.sourceAttributionManifest),
              rendererLastmod: gitFileLastmod(repoRoot, data.sources.sourcePageRenderer),
              originLastmod: gitFileLastmod(repoRoot, data.sources.sourceOrigin),
              catalogInputLastmods: data.sources.sourceCatalogInputs.map((path) => gitFileLastmod(repoRoot, path)),
              sharedTemplateLastmod: gitFileLastmod(repoRoot, data.sources.sharedPageTemplate),
              snapshotDate: data.livePulse.capturedAt,
            }),
            pageFor(manifest.sections.sources.index),
          ]],
          ['changelog', [
            laterDate(
              gitFileLastmod(repoRoot, data.sources.changelog),
              latestDatedChangelogRelease(data.changelog),
            ),
            'reference/changelog/index.html',
          ]],
          ['comparisons', [
            comparisonPageLastmod({
              contentVersion: COMPARISONS_CONTENT_VERSION,
              pathLastmods: COMPARISON_PAGE_LASTMOD_PATHS.map((path) => gitFileLastmod(repoRoot, path)),
              snapshotDate: pulseDate,
            }),
            pageFor(manifest.sections.comparisons.index),
          ]],
        ]);
        // Population floor: the guard must account for EVERY family the
        // builder emits, so a future family (or a new pulse fold inside an
        // existing one) cannot silently join lastmod without a clock
        // assertion (#7533 class).
        assert.deepEqual(
          [...expectations.keys()].sort(),
          Object.keys(data.lastmod).sort(),
          'the guard must cover every lastmod family the builder emits',
        );
        const failures = [];
        for (const [family, [expected, pagePath]] of expectations) {
          if (data.lastmod[family] !== expected) {
            failures.push(`${family}: clock ${data.lastmod[family]} != derived ${expected}`);
          }
          const rendered = pageLastmod(read(outDir, pagePath));
          if (rendered !== data.lastmod[family]) {
            failures.push(`${family}: ${pagePath} renders ${rendered}, clock says ${data.lastmod[family]}`);
          }
        }
        // One aggregate assertion: a regression anywhere reports every broken
        // family at once, on the PR that introduced it, instead of surfacing
        // one hidden pin per month in the freeze workflow (#7533).
        assert.deepEqual(
          failures,
          [],
          'family clocks must all track their derivations against an injected pulse',
        );
        // The tools clock folds the tools search-link ledger; the methodology
        // review date the convergence page states must not.
        const reviewedOn = laterDate(gitFileLastmod(repoRoot, data.sources.liveToolsScript), TOOLS_PAGE_CONTENT_VERSION);
        assert.equal(data.toolsReviewedOn, reviewedOn);
        assert.match(
          read(outDir, 'tools/signal-convergence/index.html'),
          new RegExp(`Methodology reference, last reviewed ${new Date(`${reviewedOn}T00:00:00Z`).toLocaleDateString('en-US', {
            month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
          })}\\.`),
        );
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(pulseDir, { recursive: true, force: true });
    }
  });

  describe('shiftLivePulseDates invariants', () => {
    const sample = () => ({
      capturedAt: '2026-01-15',
      capturedAtMs: Date.parse('2026-01-15T08:21:30.873Z'),
      asOf: '2026-01-15T08:12:23.057Z',
      offsetAsOf: '2026-01-15T13:42:00.250+05:30',
      tzless: '2026-01-15T10:00:00',
      referencePeriod: '2025-12',
      snapshotPath: 'docs/snapshots/resilience-ranking-2026-08-29.json',
      note: 'Founded in 1905; peak season 2019-2020.',
      counts: [0, 42, 1_499_999_999_999],
      nested: { publishedAt: '2026-01-15T23:45:00.000Z' },
    });

    it('moves every clock by one shared delta and leaves content fixed', () => {
      const shifted = shiftLivePulseDates(sample(), 30);
      assert.equal(shifted.capturedAt, '2026-02-14');
      assert.equal(shifted.capturedAtMs, Date.parse('2026-01-15T08:21:30.873Z') + 30 * 86_400_000);
      assert.equal(shifted.asOf, '2026-02-14T08:12:23.057Z');
      // Non-UTC offsets normalize to canonical UTC millisecond precision.
      assert.equal(shifted.offsetAsOf, '2026-02-14T08:12:00.250Z');
      // Tz-less datetimes are NOT clocks this helper understands: leaving
      // them fixed fails loudly at the skew validators instead of silently
      // desyncing one clock from the cohort.
      assert.equal(shifted.tzless, '2026-01-15T10:00:00');
      // Content, not clocks.
      assert.equal(shifted.referencePeriod, '2025-12');
      assert.equal(shifted.snapshotPath, 'docs/snapshots/resilience-ranking-2026-08-29.json');
      assert.equal(shifted.note, 'Founded in 1905; peak season 2019-2020.');
      // Sub-cutoff numbers (scores, counts, epoch-seconds) stay put.
      assert.deepEqual(shifted.counts, [0, 42, 1_499_999_999_999]);
      assert.equal(shifted.nested.publishedAt, '2026-02-14T23:45:00.000Z');
    });

    it('shifts backwards with the same coherence', () => {
      const shifted = shiftLivePulseDates(sample(), -232);
      assert.equal(shifted.capturedAt, '2025-05-28');
      assert.equal(shifted.capturedAtMs, Date.parse('2026-01-15T08:21:30.873Z') - 232 * 86_400_000);
      assert.equal(shifted.asOf, '2025-05-28T08:12:23.057Z');
    });
  });

  // #7533 lint guard. Every calendar-date occurrence in this file's code must
  // be counted on one of the #7533-allowlist lines below. A changed count is
  // a new calendar pin — the exact defect class that broke CI one
  // assertion per month as the freeze rewrote the pulse snapshot. A literal
  // earns its allowance only by being genuinely static (a content
  // version, a pure-function fixture) or deliberately test-owned (the fixture
  // date). Snapshot-coupled dates must be derived from the loaded clock.
  // The scan deliberately covers every carrier, not just whole single-quoted
  // literals: double quotes, template literals, tz-less datetimes, and dates
  // embedded inside longer strings (HTML fixtures, snapshot paths) are all
  // counted. Full-line comments are stripped first so this allowance list — and
  // prose comments — are never misread as pins.
  // #7533-allowlist: 2026-01-02 x12 2026-01-05 x1 2026-01-09 x1 2026-01-15 x10 — laterDate unit pins, synthetic resolver-test snapshots, committed pulse fixture date (test-owned)
  // #7533-allowlist: 2026-01-01 x2 2026-01-31 x2 — datasetTemporalCoverage observation-interval range fixture
  // #7533-allowlist: 2025-05-28 x2 2026-02-14 x4 — shiftLivePulseDates unit-test fixtures (derived from 2026-01-15 +-30/232d)
  // #7533-allowlist: 2026-02-03 x2 2026-02-30 x2 2026-02-31 x1 2001-02-29 x1 — laterDate unit pin; invalid-calendar CII/chokepoint timestamp and crisis-editorial date fixtures
  // #7533-allowlist: 2026-03-04 x6 2026-03-14 x2 2026-04-09 x1 2026-05-01 x2 — laterDate unit pin; resolveChokepointObservation fallback constants
  // #7533-allowlist: 2026-05-28 x2 — datasetTemporalCoverage pure-function fixture
  // #7533-allowlist: 2026-01-12 x4 2026-01-14 x2 2026-01-23 x2 2026-13-01 x1 — stale synthetic snapshot and SNAPSHOT_FRESHNESS_AS_OF reference dates for the publishing freshness check
  // #7533-allowlist: 2026-06-01 x2 2026-07-28 x3 — synthetic git-commit and sitemap stub dates
  // #7533-allowlist: 2026-08-08 x3 2026-08-09 x4 2026-08-10 x4 2026-08-11 x3 2026-08-12 x3 2026-08-13 x4 — sourcePageLastmod pure-function fixtures
  // #7533-allowlist: 2026-08-29 x5 — STORY_CAPTURED_AT synthetic story clock and static snapshot-path fixtures
  // #7533-allowlist: 2026-09-01 x4 — CORPUS_GENERATOR_CONTENT_VERSION and synthetic development fixtures
  // #7533-allowlist: 2026-09-02 x21 — synthetic developments timestamps (incl. the nofollow index-row render fixture, #7748, and the evidence-grounded brief fixtures)
  // #7533-allowlist: 2026-09-03 x14. Static DataCatalog and ItemList render fixtures, datasetObservationCoverage fixtures.
  // #7533-allowlist: 2026-10-01 x1 2026-10-24 x1 2026-11-02 x2 — crisisFaqs pure-function fixtures (partial-coverage figures answer)
  it('rejects undocumented calendar-date literals in this file', () => {
    const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    assert.ok(calendarDateAllowances(source).size >= 20, 'the #7533-allowlist comment must stay populated');
    assert.deepEqual(
      calendarDateAllowanceViolations(source),
      [],
      'calendar-date occurrences must match the documented `// #7533-allowlist:` counts or be derived from the loaded clock (#7533)',
    );
  });

  it('rejects new occurrences that reuse an allowlisted date', () => {
    const date = ['2026', '09', '03'].join('-');
    const source = `// #7533-allowlist: ${date} x1 — synthetic fixture
const fixture = '${date}';
const snapshotCoupledPin = '${date}';`;
    assert.deepEqual(
      calendarDateAllowanceViolations(source),
      [`${date}: expected 1, found 2`],
    );
  });

  it('detects calendar dates embedded in ISO instants', () => {
    const date = ['2026', '09', '03'].join('-');
    assert.deepEqual(
      calendarDateAllowanceViolations(`const capturedAt = '${date}T00:00:00.000Z';`),
      [`${date}: expected 0, found 1`],
    );
  });
});

describe('country recent developments', () => {
  const HEADLINE = {
    title: 'Sudan aid convoy reaches Darfur amid talks',
    source: 'UN News',
    url: 'https://news.un.org/feed/view/en/story/2026/09/1168270',
    publishedAt: '2026-09-02T10:00:00.000Z',
  };
  const BRIEF = {
    text: 'SITUATION NOW\nSudan aid convoys move under escort [1].',
    model: 'test-model',
    generatedAt: '2026-09-02T12:00:00.000Z',
    sources: [
      HEADLINE,
      {
        title: 'Darfur harvest outlook',
        source: 'Test Wire',
        url: 'https://example.test/darfur-harvest',
        publishedAt: '2026-09-01T08:00:00.000Z',
      },
    ],
  };
  const TIMELINE = [{
    title: 'Port call logged in SD',
    summary: 'A scheduled call completed.',
    sourceUrl: 'https://example.test/port-call',
    occurredAt: '2026-09-02T06:00:00.000Z',
    domain: 'maritime',
  }];
  const DEVELOPMENTS = {
    headlines: [HEADLINE],
    brief: BRIEF,
    timeline: TIMELINE,
    briefSkipped: null,
    capturedAt: '2026-09-03T00:00:00.000Z',
  };
  const CII_ENTRY = {
    score: 62.5,
    band: 'Elevated',
    movementText: 'up 12 points over the past day',
    asOf: '2026-09-02T14:00:00.000Z',
    change24h: 12,
  };

  describe('evidence-grounded briefs', () => {
    const RISK = 'Sudan has a Country Instability Index score of 72.5 of 100, in the High band.';
    const LINK = 'Sudan aid convoys reach Darfur while Sudan is linked to the Bab el-Mandeb chokepoint.';
    const EVIDENCE = [
      { id: 'E1', kind: 'cii', label: 'Country Instability Index', value: '72.5 of 100 (High)', asOf: '2026-09-02T11:00:00.000Z',
        factText: 'Sudan has a Country Instability Index score of 72.5 of 100, in the High band, as of Sep 2, 2026.' },
      { id: 'E2', kind: 'chokepoint', label: 'Bab el-Mandeb', value: 'Bab el-Mandeb', asOf: '2026-09-02T11:00:00.000Z',
        factText: 'Sudan is linked to the Bab el-Mandeb chokepoint.', url: 'https://www.worldmonitor.app/chokepoints/bab-el-mandeb/' },
      { id: 'E3', kind: 'market', label: 'Polymarket', value: '40%', asOf: '2026-09-02T11:00:00.000Z',
        factText: "A Polymarket market related to Sudan, 'Sudan ceasefire by December 31?', priced Yes at 40% on Sep 2, 2026.", url: 'https://polymarket.com/event/sudan-ceasefire' },
    ];
    const structured = (sections) => ({
      ...DEVELOPMENTS,
      brief: {
        text: ['SITUATION NOW', 'Sudan aid convoy reaches Darfur amid talks [1]',
          ...sections.flatMap((section) => [section.heading, ...section.claims.map((claim) => `${claim.text} ${[...claim.sourceIndexes.map((i) => `[${i}]`), ...claim.evidenceIds.map((id) => `[${id}]`)].join('')}`)])].join('\n'),
        generatedAt: BRIEF.generatedAt,
        sources: BRIEF.sources,
        evidence: EVIDENCE,
      },
    });
    const RISKS = { key: 'risks', heading: 'KEY RISKS', claims: [{ text: RISK, sourceIndexes: [], evidenceIds: ['E1'] }] };
    const MEANS = { key: 'implications', heading: 'WHAT THIS MEANS FOR SUDAN', claims: [{ text: LINK, sourceIndexes: [1], evidenceIds: ['E2'] }] };

    it('renders the analytical sections, cited data points and an automated-summary credit', () => {
      const developments = structured([MEANS, RISKS]);
      const html = renderCountryDevelopments({ countryCode: 'SD', countryName: 'Sudan', developments });
      assert.ok(html.includes('data-intel-brief'));
      assert.ok(!html.includes('<h3>Situation now</h3>'), 'Recent developments already lists the situation');
      assert.ok(html.includes('<h3>What this means for Sudan</h3>'));
      assert.ok(html.includes(`<p>${RISK} [E1]</p>`));
      assert.ok(html.includes('data-brief-evidence'));
      assert.ok(html.includes('<a href="https://www.worldmonitor.app/chokepoints/bab-el-mandeb/">E2 · Bab el-Mandeb: Bab el-Mandeb</a>'));
      assert.ok(html.includes('<time datetime="2026-09-02T11:00:00.000Z">September 2, 2026</time>'));
      assert.ok(!html.includes('E3 · Polymarket'), 'only cited data points are listed');
      assert.ok(html.includes('Automated summary of 1 cited report and 2 World Monitor data points'));
      assert.doesNotMatch(html, /test-model|do not establish|withheld/);
      assertCountryDevelopmentsRendered({ pagePath: '/countries/sudan/', html, developments, countryCode: 'SD', countryName: 'Sudan' });
      assertCountryBriefPresentation({ pagePath: '/countries/sudan/', html, sources: developments.brief.sources, evidence: EVIDENCE });
    });

    it('titles every published section and rejects malformed evidence', () => {
      const outlook = { key: 'outlook', heading: 'OUTLOOK', claims: [{ text: "A Polymarket market related to Sudan, 'Sudan ceasefire by December 31?', priced Yes at 40% on Sep 2, 2026.", sourceIndexes: [], evidenceIds: ['E3'] }] };
      const html = renderCountryDevelopments({ countryCode: 'SD', countryName: 'Sudan', developments: structured([MEANS, RISKS, outlook]) });
      for (const heading of ['What this means for Sudan', 'Key risks', 'Outlook']) {
        assert.ok(html.includes(`<h3>${heading}</h3>`), heading);
      }
      const developments = structured([RISKS]);
      assert.throws(() => renderCountryDevelopments({ countryCode: 'SD', countryName: 'Sudan', developments: {
        ...developments, brief: { ...developments.brief, evidence: 'E1' },
      } }), /malformed evidence/);
      assert.throws(() => renderCountryDevelopments({ countryCode: 'SD', countryName: 'Sudan', developments: {
        ...developments, brief: { ...developments.brief, evidence: [{ ...EVIDENCE[0], url: 'http://insecure.test/cii' }, ...EVIDENCE.slice(1)] },
      } }), /https URL/);
    });

    it('marks an external data-point link nofollow', () => {
      const outlook = { key: 'outlook', heading: 'OUTLOOK', claims: [{ text: "A Polymarket market related to Sudan, 'Sudan ceasefire by December 31?', priced Yes at 40% on Sep 2, 2026.", sourceIndexes: [], evidenceIds: ['E3'] }] };
      const html = renderCountryDevelopments({ countryCode: 'SD', countryName: 'Sudan', developments: structured([outlook]) });
      assert.ok(html.includes('<a href="https://polymarket.com/event/sudan-ceasefire" rel="nofollow noopener">'));
    });

    it('renders no brief block when only the Situation survived', () => {
      const developments = structured([]);
      const html = renderCountryDevelopments({ countryCode: 'SD', countryName: 'Sudan', developments });
      assert.ok(!html.includes('data-intel-brief'));
      assert.ok(html.includes(HEADLINE.url), 'the situation is still on the page as a development');
      assertCountryDevelopmentsRendered({ pagePath: '/countries/sudan/', html, developments, countryCode: 'SD', countryName: 'Sudan' });
    });

    it('fails the build when a rendered claim is missing or a data point is unsupported', () => {
      const developments = structured([RISKS]);
      assert.throws(() => assertCountryDevelopmentsRendered({ pagePath: '/countries/sudan/', html: '<section data-country-developments></section>', developments, countryCode: 'SD', countryName: 'Sudan' }), /dropped/);
      const tampered = renderCountryDevelopments({ countryCode: 'SD', countryName: 'Sudan', developments }).replace('72.5 of 100', '95 of 100');
      assert.throws(() => assertCountryBriefPresentation({ pagePath: '/countries/sudan/', html: tampered, sources: developments.brief.sources, evidence: EVIDENCE }), /unsupported citation/);
      assert.throws(() => renderCountryDevelopments({ countryCode: 'SD', countryName: 'Sudan', developments: {
        ...developments, brief: { ...developments.brief, text: developments.brief.text.replace('[E1]', '[E9]') },
      } }), /does not carry/);
    });

    it('drops legacy evidence-limit notices and the model id from pre-migration briefs', () => {
      const html = renderCountryDevelopments({ countryCode: 'SD', countryName: 'Sudan', developments: {
        ...DEVELOPMENTS,
        brief: { ...BRIEF, model: 'deepseek/deepseek-v4-flash', text: `${BRIEF.text}\n\nOUTLOOK\nThe supplied headlines do not establish this.\n\nSome generated claims were withheld because they did not match the supplied source titles.` },
      } });
      assert.ok(html.includes('Sudan aid convoys move under escort [1].'));
      assert.doesNotMatch(html, /deepseek|do not establish|withheld|<h3>Outlook<\/h3>/);
    });
  });

  it('renders headlines, brief and timeline as dated, sourced items', () => {
    const html = renderCountryDevelopments({
      countryName: 'Sudan',
      developments: DEVELOPMENTS,
      ciiEntry: CII_ENTRY,
    });
    assert.ok(html.includes('data-country-developments'));
    assert.ok(html.includes('<h2>Recent developments in Sudan</h2>'));
    assert.ok(html.includes('<a href="https://news.un.org/feed/view/en/story/2026/09/1168270">Sudan aid convoy reaches Darfur amid talks</a>'));
    assert.ok(html.includes('<time datetime="2026-09-02T10:00:00.000Z">'));
    assert.ok(html.includes('UN News'));
    // Movement states co-occurrence with the frozen window, never causation.
    assert.ok(html.includes('62.5/100'));
    assert.ok(html.includes('Reporting captured in the same window is listed below.'));
    assert.ok(!html.toLowerCase().includes('driven by'));
    // Brief body as structure (section heading + paragraph, never a <br>
    // blob), and an automated-summary credit with the cited report count.
    assert.ok(html.includes('data-intel-brief'));
    assert.ok(html.includes('<h3>Situation now</h3>'));
    assert.ok(html.includes('Sudan aid convoys move under escort [1].'));
    assert.ok(html.includes('<time datetime="2026-09-02T12:00:00.000Z">'));
    assert.ok(html.includes('Automated summary of 2 cited reports'));
    // Timeline event with summary, domain and source link.
    assert.ok(html.includes('data-intel-timeline'));
    assert.ok(html.includes('Port call logged in SD'));
    assert.ok(html.includes('<a href="https://example.test/port-call">source</a>'));
  });

  it('drops a model preamble and never publishes it', () => {
    const html = renderCountryDevelopments({
      countryCode: 'GE',
      countryName: 'Georgia',
      developments: {
        ...DEVELOPMENTS,
        brief: {
          ...BRIEF,
          text: '**INTELLIGENCE BRIEF: GE (GEORGIA)**\n**CLASSIFICATION:** CONFIDENTIAL\n\n**SITUATION NOW**\nSudan faces an energy inflection point [1].',
        },
      },
    });
    assert.ok(!html.includes('CONFIDENTIAL'));
    assert.ok(!html.includes('INTELLIGENCE BRIEF'));
    assert.ok(html.includes('<h3>Situation now</h3>'));
    assert.ok(html.includes('<p>Sudan faces an energy inflection point [1].</p>'));
  });

  it('withholds a brief grounded on a single source but keeps the dated headline', () => {
    const html = renderCountryDevelopments({
      countryCode: 'BT',
      countryName: 'Bhutan',
      developments: {
        headlines: [HEADLINE],
        brief: { ...BRIEF, sources: [HEADLINE] },
        timeline: [],
        briefSkipped: null,
        capturedAt: '2026-09-03T00:00:00.000Z',
      },
    });
    assert.ok(html.includes('data-country-developments'));
    assert.ok(html.includes(`href="${HEADLINE.url}"`));
    assert.ok(!html.includes('data-intel-brief'), 'a 24/48/72h outlook off one article is not published');
    // The render guard applies the same rule, so the withheld brief is not "dropped".
    assertCountryDevelopmentsRendered({
      pagePath: '/countries/bhutan/',
      html,
      developments: { headlines: [HEADLINE], brief: { ...BRIEF, sources: [HEADLINE] }, timeline: [], briefSkipped: null },
      countryCode: 'BT',
      countryName: 'Bhutan',
    });
  });

  it('fails the build on a malformed committed brief instead of withholding it', async () => {
    const fixturePath = join(repoRoot, 'tests/fixtures/crawlable-live-pulse-fixture.json');
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
    const today = new Date().toISOString().slice(0, 10);
    const deltaDays = Math.round(
      (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${fixture.capturedAt}T00:00:00Z`)) / 86_400_000,
    );
    const shifted = shiftLivePulseDates(fixture, deltaDays);
    const withBrief = Object.entries(shifted.countries).find(([, row]) => row.developments?.brief);
    assert.ok(withBrief, 'the fixture carries at least one brief');
    withBrief[1].developments.brief.sources = [];
    const dir = mkdtempSync(join(tmpdir(), 'wm-pulse-malformed-'));
    const snapshotPath = join(dir, `crawlable-live-pulse-${today}.json`);
    writeFileSync(snapshotPath, JSON.stringify(shifted));
    try {
      await assert.rejects(
        loadCorpusData({ rootDir: repoRoot, livePulseSnapshotPath: snapshotPath }),
        /brief carries no grounding sources/,
        'load-time normalization must not hide a malformed brief behind thin-grounding',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies the publish rules to the committed snapshot at load time', async () => {
    // The freeze already applies these rules, so the committed rows pass them
    // with or without the loader. Break two briefs in a copy of the committed
    // snapshot, or this test stays green when the loader stops applying them.
    const committedPath = resolveLatestLivePulseSnapshotPath(repoRoot);
    const snapshot = JSON.parse(read(repoRoot, committedPath));
    const [markdownCode, thinCode] = Object.entries(snapshot.countries)
      .filter(([, row]) => row.developments?.brief?.sources?.length >= 2)
      .map(([code]) => code);
    assert.ok(markdownCode && thinCode, 'the committed snapshot carries two multi-source briefs');
    const markdownBrief = snapshot.countries[markdownCode].developments.brief;
    markdownBrief.text = markdownBrief.text.replace(/^(\S+)/, '**$1**');
    const thinBrief = snapshot.countries[thinCode].developments.brief;
    thinBrief.sources = thinBrief.sources.slice(0, 1);
    thinBrief.text = thinBrief.text.replace(/\[\d+\]/g, '[1]');
    const dir = mkdtempSync(join(tmpdir(), 'wm-pulse-publish-rules-'));
    const snapshotPath = join(dir, committedPath.split('/').pop());
    writeFileSync(snapshotPath, JSON.stringify(snapshot));
    let data;
    try {
      data = await loadCorpusData({ rootDir: repoRoot, livePulseSnapshotPath: snapshotPath });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const markdownRow = data.livePulse.countries[markdownCode].developments;
    assert.ok(markdownRow.brief, `${markdownCode} keeps its brief once the markdown is stripped`);
    assert.ok(!markdownRow.brief.text.includes('**'), `${markdownCode} brief still carries markdown`);
    const thinRow = data.livePulse.countries[thinCode].developments;
    assert.equal(thinRow.brief, null, `${thinCode} publishes a brief off one source`);
    assert.equal(thinRow.briefSkipped, 'thin-grounding');
    const rows = Object.entries(data.livePulse.countries)
      .map(([code, row]) => [code, row.developments])
      .filter(([, developments]) => developments && typeof developments === 'object');
    assert.ok(rows.length > 0, 'the fixture snapshot carries developments');
    let briefs = 0;
    let withheld = 0;
    for (const [code, developments] of rows) {
      if (developments.brief) {
        briefs += 1;
        assert.ok(developments.brief.sources.length >= 2, `${code} publishes a brief off ${developments.brief.sources.length} source`);
        assert.ok(!developments.brief.text.includes('**'), `${code} brief still carries markdown`);
        assert.ok(!/^WHAT THIS MEANS FOR [A-Z]{2}\s*$/m.test(developments.brief.text), `${code} brief still carries the ISO code heading`);
      } else if (developments.briefSkipped === 'unsupported-citation') {
        withheld += 1;
        assert.ok(developments.headlines.length >= 1);
      } else if (developments.briefSkipped === 'thin-grounding') {
        assert.ok(developments.headlines.length >= 1, `${code} withheld a brief but kept no headline`);
      }
    }
    assert.ok(briefs + withheld > 0, 'the fixture must exercise published or withheld briefs');
  });

  it('rejects literal markdown emphasis and ISO brief-heading leaks (#7738)', () => {
    for (const tag of ['h3', 'p']) {
      assert.throws(() => assertCountryBriefPresentation({
        pagePath: '/countries/norway/',
        html: `<main><${tag}>WHAT THIS MEANS FOR NO: Shipping risks remain [1].</${tag}></main>`,
      }), /heading leaks/);
      assert.doesNotThrow(() => assertCountryBriefPresentation({
        pagePath: '/countries/dr-congo/',
        html: `<main><${tag}>What this means for DR Congo: Shipping risks remain [1].</${tag}></main>`,
      }));
    }
    assert.throws(
      () => assertCountryBriefPresentation({
        pagePath: '/countries/norway/',
        html: '<main><h3>Country brief</h3><p>**NBIM** proposed a sale [1].</p></main>',
      }),
      /literal markdown emphasis/,
    );
    assert.throws(
      () => assertCountryBriefPresentation({
        pagePath: '/countries/norway/',
        html: '<main><h3>WHAT THIS MEANS FOR NO</h3><p>Named entity impact [1].</p></main>',
      }),
      /heading leaks ISO code/,
    );
    assert.throws(
      () => assertCountryBriefPresentation({
        pagePath: '/countries/norway/',
        html: '<main><h3>What this means for NO</h3><p>Named entity impact [1].</p></main>',
      }),
      /heading leaks ISO code/,
    );
    assert.throws(
      () => assertCountryBriefPresentation({
        pagePath: '/countries/norway/',
        html: '<main><h3>Country brief</h3><p>WHAT THIS MEANS FOR NO<br>Named entity impact [1].</p></main>',
      }),
      /brief heading leaks an ISO-3166 alpha-2 code/,
    );
    assert.doesNotThrow(() => assertCountryBriefPresentation({
      pagePath: '/countries/norway/',
      html: '<main><h3>What this means for Norway</h3><p><strong>NBIM</strong> proposed a sale [1].</p></main>',
    }));
    assert.doesNotThrow(() => assertCountryBriefPresentation({
      pagePath: '/countries/tools/',
      html: '<main><h3>WATCH FOR AI</h3><p>Unrelated heading.</p></main>',
    }));
    assert.doesNotThrow(() => assertCountryBriefPresentation({
      pagePath: '/countries/norway/',
      html: '<main><p>Analysts asked what this means for us.</p><div data-intel-brief><h3>What this means for Norway</h3></div></main>',
    }));
  });

  it('renders frozen intel briefs as HTML with country names, not markdown or ISO codes (#7738)', () => {
    const html = renderCountryDevelopments({
      countryName: 'Norway',
      developments: {
        headlines: [],
        brief: {
          text: [
            'SITUATION NOW',
            'Norway’s sovereign wealth fund proposed cutting U.S. Treasury holdings [1].',
            '',
            'WHAT THIS MEANS FOR NO',
            '• **Norges Bank Investment Management (NBIM)**: could adjust U.S. Treasury holdings [1].',
            '• **Russian ship seizure**: sparks diplomatic retaliation from Moscow.',
            '',
            'KEY RISKS',
            '• **Russian actions**: maritime restrictions.',
            '',
            'OUTLOOK',
            'NEXT 24H: The officials respond.',
            '',
            'WATCH ITEMS',
            'NBIM asset allocation announcement · Russian maritime declarations',
          ].join('\n'),
          model: 'test-model',
          generatedAt: '2026-09-02T08:16:38.074Z',
          sources: [
            { ...HEADLINE, title: 'Norway fund: Norges Bank Investment Management (NBIM) considers U.S. Treasury holdings' },
            { ...HEADLINE, title: 'Russian ship seizure: Moscow weighs Russian actions', source: 'Reuters', url: 'https://example.test/second' },
          ],
        },
        timeline: [],
        briefSkipped: null,
        capturedAt: '2026-09-02T08:16:38.074Z',
      },
    });
    assertCountryBriefPresentation({ pagePath: '/countries/norway/', html });
    assert.ok(!html.includes('**'), 'emphasis markers must not reach the page');
    assert.ok(html.includes('Norges Bank Investment Management (NBIM)'));
    assert.ok(html.includes('<h3>What this means for Norway</h3>'));
    assert.ok(!/\bFOR [A-Z]{2}\b/.test(html.replace(/<[^>]+>/g, ' ')));
    const combined = renderCountryDevelopments({
      countryName: 'Norway',
      developments: {
        headlines: [],
        brief: {
          text: '### **WHAT THIS MEANS FOR NO**\nSudan infrastructure impact [1].',
          model: 'test-model',
          generatedAt: '2026-09-02T08:16:38.074Z',
          sources: [HEADLINE, { ...HEADLINE, source: 'Reuters', url: 'https://example.test/second' }],
        },
        timeline: [],
        briefSkipped: null,
        capturedAt: '2026-09-02T08:16:38.074Z',
      },
    });
    assertCountryBriefPresentation({ pagePath: '/countries/norway/', html: combined });
    assert.ok(combined.includes('<h3>What this means for Norway</h3>'));
    assert.ok(html.includes('<h3>Situation now</h3>'));
    assert.ok(html.includes('Norway’s sovereign wealth fund proposed cutting U.S. Treasury holdings [1].'));
  });

  it('appends brief-only sources without duplicating headline URLs', () => {
    const html = renderCountryDevelopments({ countryName: 'Sudan', developments: DEVELOPMENTS });
    const harvestCount = (html.match(/https:\/\/example\.test\/darfur-harvest/g) || []).length;
    const headlineCount = (html.match(/https:\/\/news\.un\.org\/feed\/view\/en\/story\/2026\/09\/1168270/g) || []).length;
    assert.equal(harvestCount, 1, 'a brief-cited URL beyond the headlines renders once');
    assert.equal(headlineCount, 1, 'a URL in both headlines and brief sources renders once');
  });

  it('rejects unsupported names added after normalization in the rendered brief (#7865)', () => {
    const html = renderCountryDevelopments({ countryName: 'Sudan', developments: DEVELOPMENTS });
    const input = { pagePath: '/countries/sudan/', html, sources: BRIEF.sources };
    assertCountryBriefPresentation(input);
    assert.throws(() => assertCountryBriefPresentation({
      ...input,
      html: html.replace('Sudan aid convoys move under escort [1].', 'Tamar faces disruption [1].'),
    }), /unsupported citation/);
    assert.throws(() => assertCountryBriefPresentation({ ...input, sources: [] }), /missing source titles/);
    for (const claim of ['Outlook for Tamar deteriorates [1].', '3M faces disruption [1].', '7-Eleven faces disruption [1].']) {
      assert.throws(() => assertCountryBriefPresentation({
        ...input,
        html: html.replace('Sudan aid convoys move under escort [1].', `Sudan aid convoys move under escort [1].</p><p>${claim}`),
      }), /unsupported citation/, claim);
    }
  });

  it('preserves supported prose that starts with a section label', () => {
    const text = 'SITUATION NOW\nSudan aid convoys move under escort [1].\nOutlook for Sudan aid convoys remains uncertain [1].\nSudan aid convoys move under escort [1].';
    const sources = [{ ...BRIEF.sources[0], title: 'Outlook for Sudan aid convoys remains uncertain' }, BRIEF.sources[1]];
    const developments = { ...DEVELOPMENTS, brief: { ...BRIEF, text, sources } };
    const html = renderCountryDevelopments({ countryName: 'Sudan', developments });
    assert.ok(html.includes('<p>Outlook for Sudan aid convoys remains uncertain [1].</p>'));
    assertCountryBriefPresentation({ pagePath: '/countries/sudan/', html, sources });
  });

  it('explains an empty snapshot without presenting the note as a development', () => {
    const html = renderCountryDevelopments({
      countryName: 'Palau',
      developments: { headlines: [], brief: null, timeline: [], briefSkipped: 'no-grounding', capturedAt: '2026-09-03T00:00:00.000Z' },
    });
    assert.doesNotMatch(html, /data-brief-unavailable|grounding sources/);
    assert.match(html, /No recent reporting on Palau was captured in this snapshot\./);
    assert.match(renderCountryDevelopments({ countryName: 'Palau', developments: null }), /No recent reporting on Palau/);
    assert.equal(developmentsHasDatedItem({ headlines: [], brief: null, timeline: [] }), false);
    for (const signals of [
      { ciiEntry: CII_ENTRY },
      { pulse: { score: CII_ENTRY.score, band: CII_ENTRY.band, trend: 'stable', asOf: CII_ENTRY.asOf } },
    ]) {
      const emptyHtml = renderCountryDevelopments({
        countryName: 'Palau',
        developments: { headlines: [], brief: null, timeline: [], briefSkipped: 'no-grounding' },
        ...signals,
      });
      assert.match(emptyHtml, /data-developments-empty/);
      assert.doesNotMatch(emptyHtml, /Reporting captured in the same window/);
    }
  });

  it('renders nothing for a withheld brief and never exposes its reason', () => {
    for (const briefSkipped of ['thin-grounding', 'uncurated-grounding', 'unsupported-citation', 'no-service-key', 'failed', 'empty', '<script>', 'constructor']) {
      const html = renderCountryDevelopments({
        countryName: 'Sudan', developments: { ...DEVELOPMENTS, brief: null, briefSkipped },
      });
      assert.doesNotMatch(html, /data-brief-unavailable|No country brief|publishers|grounding|withheld|request failed|<script>/i);
      assert.ok(!html.includes('data-intel-brief'));
      assert.ok(html.includes(HEADLINE.url), 'keep the lighter sourced developments');
    }
  });

  it('throws on unattributable rows instead of publishing them', () => {
    assert.throws(
      () => renderCountryDevelopments({
        countryName: 'Sudan',
        developments: { ...DEVELOPMENTS, headlines: [{ ...HEADLINE, url: 'http://insecure.test/x' }] },
      }),
      /missing title, source, https URL, or ISO publication time/,
    );
    assert.throws(
      () => renderCountryDevelopments({
        countryName: 'Sudan',
        developments: { ...DEVELOPMENTS, headlines: [{ ...HEADLINE, url: 'https://' }] },
      }),
      /missing title, source, https URL, or ISO publication time/,
    );
    assert.throws(
      () => renderCountryDevelopments({
        countryName: 'Sudan',
        developments: { ...DEVELOPMENTS, timeline: [{ ...TIMELINE[0], occurredAt: 'not-a-date' }] },
      }),
      /missing title, ISO occurrence time/,
    );
    assert.throws(
      () => renderCountryDevelopments({
        countryName: 'Sudan',
        developments: { ...DEVELOPMENTS, timeline: [{ ...TIMELINE[0], sourceUrl: undefined }] },
      }),
      /valid source URL/,
    );
    assert.throws(
      () => renderCountryDevelopments({
        countryName: 'Sudan',
        developments: { ...DEVELOPMENTS, timeline: [{ ...TIMELINE[0], sourceUrl: 'http://insecure.test/event' }] },
      }),
      /valid source URL/,
    );
    assert.throws(
      () => renderCountryDevelopments({
        countryName: 'Sudan',
        developments: { ...DEVELOPMENTS, timeline: [{ ...TIMELINE[0], sourceUrl: 'https://' }] },
      }),
      /valid source URL/,
    );
    assert.throws(
      () => renderCountryDevelopments({
        countryName: 'Sudan',
        developments: { ...DEVELOPMENTS, brief: { text: '  ', model: '', generatedAt: null, sources: [] } },
      }),
      /brief carries no text/,
    );
  });

  it('rejects ungrounded or invalidly cited briefs', () => {
    assert.throws(
      () => renderCountryDevelopments({
        countryName: 'Sudan',
        developments: { ...DEVELOPMENTS, brief: { ...BRIEF, generatedAt: 'not-a-date' } },
      }),
      /canonical ISO generation time/,
    );
    assert.throws(
      () => renderCountryDevelopments({
        countryName: 'Sudan',
        developments: { ...DEVELOPMENTS, brief: { ...BRIEF, text: 'Citation omitted.' } },
      }),
      /brief carries no source citation/,
    );
    assert.throws(
      () => renderCountryDevelopments({
        countryName: 'Sudan',
        developments: { ...DEVELOPMENTS, brief: { ...BRIEF, sources: [] } },
      }),
      /brief carries no grounding sources/,
    );
    assert.throws(
      () => renderCountryDevelopments({
        countryName: 'Sudan',
        developments: {
          ...DEVELOPMENTS,
          brief: { ...BRIEF, sources: [{ ...HEADLINE, url: 'https://' }] },
        },
      }),
      /missing title, source, https URL, or ISO publication time/,
    );
    assert.throws(
      () => renderCountryDevelopments({
        countryName: 'Sudan',
        developments: { ...DEVELOPMENTS, brief: { ...BRIEF, text: 'Unsupported index [3].' } },
      }),
      /out-of-range source citation/,
    );
  });

  it('escapes injected markup in frozen rows', () => {
    const html = renderCountryDevelopments({
      countryName: 'Sudan',
      developments: {
        ...DEVELOPMENTS,
        headlines: [{ ...HEADLINE, title: '<script>alert(1)</script>' }],
      },
    });
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  it('escapes every interpolated field, not just headline titles', () => {
    const html = renderCountryDevelopments({
      countryName: 'Sudan"><img src=x onerror=alert(1)>',
      developments: {
        headlines: [{ ...HEADLINE, source: 'Wire</small><script>alert(2)</script>' }],
        brief: { ...BRIEF, text: 'Sudan <b>bold</b> claim [1]', model: 'm"x' },
        timeline: [{ ...TIMELINE[0], summary: 'Done <iframe src="x"></iframe>', domain: 'd"e' }],
        briefSkipped: null,
        capturedAt: '2026-09-03T00:00:00.000Z',
      },
    });
    for (const raw of [
      '<img src=x', '<script>alert(2)</script>', '<b>bold</b>', '<iframe src="x">',
    ]) {
      assert.ok(!html.includes(raw), `unescaped markup reaches the page: ${raw}`);
    }
    assert.ok(html.includes('Sudan&quot;&gt;'), 'the country name is escaped in heading and aria label');
    assert.ok(!html.includes('m&quot;x') && !html.includes('m"x'), 'the brief model is never rendered');
  });

  it('falls back to the frozen pulse for the movement sentence', () => {
    const html = renderCountryDevelopments({
      countryName: 'Sudan',
      developments: DEVELOPMENTS,
      ciiEntry: null,
      pulse: {
        partial: false,
        score: 55,
        band: 'Moderate',
        trend: 'Rising',
        asOf: '2026-09-02T14:00:00.000Z',
      },
    });
    assert.ok(html.includes('frozen instability pulse records'));
    assert.ok(html.includes('Reporting captured in the same window is listed below.'));
    const silent = renderCountryDevelopments({
      countryName: 'Sudan',
      developments: DEVELOPMENTS,
      ciiEntry: null,
      pulse: { partial: true, score: null, band: '', trend: '' },
    });
    assert.ok(!silent.includes('Reporting captured in the same window'),
      'a partial pulse with no observed score renders no movement sentence');
  });

  it('selects the newest instant across headlines, brief and timeline', () => {
    assert.equal(newestDevelopmentsInstant(DEVELOPMENTS), '2026-09-02T12:00:00.000Z');
    assert.equal(newestDevelopmentsInstant({ headlines: [], brief: null, timeline: [], briefSkipped: null, capturedAt: '2026-09-03T00:00:00.000Z' }), null);
    assert.equal(newestDevelopmentsInstant(null), null);
  });

  it('classifies dated-item presence for the pipeline tripwire', () => {
    assert.equal(developmentsHasDatedItem(DEVELOPMENTS), true);
    assert.equal(developmentsHasDatedItem({ headlines: [HEADLINE], brief: null, timeline: [] }), true);
    assert.equal(developmentsHasDatedItem({ headlines: [], brief: null, timeline: [], briefSkipped: 'no-service-key' }), false);
    assert.equal(developmentsHasDatedItem(null), false);
  });

  it('fails the build when frozen rows never reach the page', () => {
    const html = renderCountryDevelopments({ countryName: 'Sudan', developments: DEVELOPMENTS });
    assertCountryDevelopmentsRendered({ pagePath: '/countries/sudan/', html, developments: DEVELOPMENTS });
    // Empty developments require no section and never throw.
    assertCountryDevelopmentsRendered({
      pagePath: '/countries/palau/',
      html: '<html><body>no section here</body></html>',
      developments: { headlines: [], brief: null, timeline: [] },
    });
    assert.throws(
      () => assertCountryDevelopmentsRendered({
        pagePath: '/countries/sudan/',
        html: html.replaceAll('https://news.un.org/feed/view/en/story/2026/09/1168270', ''),
        developments: DEVELOPMENTS,
      }),
      /dropped frozen headline/,
    );
    assert.throws(
      () => assertCountryDevelopmentsRendered({
        pagePath: '/countries/sudan/',
        html: html.replaceAll('Sudan aid convoys move under escort [1].', ''),
        developments: DEVELOPMENTS,
      }),
      /dropped its frozen intel brief/,
      'the last-line anchor must catch a truncated brief the first line misses',
    );
    assert.throws(
      () => assertCountryDevelopmentsRendered({
        pagePath: '/countries/sudan/',
        html: html.replaceAll('https://example.test/darfur-harvest', ''),
        developments: DEVELOPMENTS,
      }),
      /dropped frozen brief source/,
    );
    assert.throws(
      () => assertCountryDevelopmentsRendered({
        pagePath: '/countries/sudan/',
        html: html.replaceAll('Port call logged in SD', ''),
        developments: DEVELOPMENTS,
      }),
      /dropped frozen timeline event/,
    );
    assert.throws(
      () => assertCountryDevelopmentsRendered({
        pagePath: '/countries/sudan/',
        html: html.replaceAll('datetime="2026-09-02T06:00:00.000Z"', ''),
        developments: DEVELOPMENTS,
      }),
      /dropped the date of frozen timeline event/,
    );
    assert.throws(
      () => assertCountryDevelopmentsRendered({
        pagePath: '/countries/sudan/',
        html: '<html><body>no section here</body></html>',
        developments: DEVELOPMENTS,
      }),
      /missing its recent-developments section/,
    );
  });

  it('requires full country developments coverage only for new-shape snapshots', () => {
    // Full coverage passes, and so does the partial coverage a real capture
    // produces: the news cycle does not mention most countries, so a fully
    // keyed freeze covers roughly a third of indexed pages (61 of 196 on
    // 2026-09-04). Demanding equality here rejected every snapshot the freeze
    // could make, leaving the weekly refresh unable to publish.
    assertDevelopmentsCoverage({
      carriesDevelopments: true,
      developmentsPageCount: 196,
      indexedCountryPageCount: 196,
    });
    assertDevelopmentsCoverage({
      carriesDevelopments: true,
      developmentsPageCount: 61,
      indexedCountryPageCount: 196,
    });

    // A collapse is what this gate exists to catch.
    assert.throws(
      () => assertDevelopmentsCoverage({
        carriesDevelopments: true,
        developmentsPageCount: 0,
        indexedCountryPageCount: 196,
      }),
      /captured dated country developments for 0 of 196 indexed country pages; expected at least 20/,
      'a snapshot that carries developments but renders none is a broken pipeline',
    );
    assert.throws(
      () => assertDevelopmentsCoverage({
        carriesDevelopments: true,
        developmentsPageCount: 19,
        indexedCountryPageCount: 196,
      }),
      /expected at least 20/,
      'just under the floor still fails, so the floor is not decorative',
    );
    assertDevelopmentsCoverage({
      carriesDevelopments: true,
      developmentsPageCount: 20,
      indexedCountryPageCount: 196,
    });

    // The floor scales with the indexed set rather than being a magic number.
    assert.throws(
      () => assertDevelopmentsCoverage({
        carriesDevelopments: true,
        developmentsPageCount: 0,
        indexedCountryPageCount: 3,
      }),
      /expected at least 1/,
    );

    // A snapshot that predates the developments capture is not gated at all.
    assertDevelopmentsCoverage({
      carriesDevelopments: false,
      developmentsPageCount: 0,
      indexedCountryPageCount: 196,
    });
  });

  it('raises the coverage floor once the freeze attempted the per-country index (#7748)', () => {
    // The digest alone covered 61 of 196; with the index most of the rest
    // are reachable. A capture that ran with the index yet covers only the
    // digest-era share means the top-up broke, and must not ship green.
    assert.equal(MIN_DEVELOPMENTS_COVERAGE_RATIO_WITH_COUNTRY_INDEX, 0.6);
    assert.throws(
      () => assertDevelopmentsCoverage({
        carriesDevelopments: true,
        developmentsPageCount: 61,
        indexedCountryPageCount: 196,
        countryIndexAttempted: true,
      }),
      /captured dated country developments for 61 of 196 indexed country pages; expected at least 118 for an index-era capture.*developmentsCountryIndex.*CRAWLABLE_DEVELOPMENTS_COVERAGE_RATIO/,
    );
    assert.throws(
      () => assertDevelopmentsCoverage({
        carriesDevelopments: true,
        developmentsPageCount: 117,
        indexedCountryPageCount: 196,
        countryIndexAttempted: true,
      }),
      /expected at least 118/,
    );
    assertDevelopmentsCoverage({
      carriesDevelopments: true,
      developmentsPageCount: 118,
      indexedCountryPageCount: 196,
      countryIndexAttempted: true,
    });
    // The same 61 still passes a capture frozen before the index existed.
    assertDevelopmentsCoverage({
      carriesDevelopments: true,
      developmentsPageCount: 61,
      indexedCountryPageCount: 196,
      countryIndexAttempted: false,
    });
    // The declaration is the snapshot's own, and it is "attempted", not
    // "answered": a gate that relaxed exactly when the index failed would
    // be no gate, so every recorded state raises the floor.
    for (const state of ['available', 'partial', 'unavailable', 'error', 'not-requested']) {
      assert.equal(snapshotAttemptedCountryIndex({ coverage: { developmentsCountryIndex: { state } } }), true, `state=${state}`);
    }
    assert.equal(snapshotAttemptedCountryIndex({ coverage: { developmentsCountryIndex: {} } }), false);
    assert.equal(snapshotAttemptedCountryIndex({ coverage: {} }), false);
    assert.equal(snapshotAttemptedCountryIndex(null), false);
  });

  it('lets an operator override the floor for one measured week, and refuses a malformed override', () => {
    assert.equal(DEVELOPMENTS_COVERAGE_RATIO_ENV, 'CRAWLABLE_DEVELOPMENTS_COVERAGE_RATIO');
    assert.equal(resolveDevelopmentsCoverageRatioOverride({}), null);
    assert.equal(resolveDevelopmentsCoverageRatioOverride({ [DEVELOPMENTS_COVERAGE_RATIO_ENV]: '' }), null);
    assert.equal(resolveDevelopmentsCoverageRatioOverride({ [DEVELOPMENTS_COVERAGE_RATIO_ENV]: ' 0.4 ' }), 0.4);
    for (const bad of ['0', '1.5', 'sixty', '-0.2', '60%']) {
      assert.throws(
        () => resolveDevelopmentsCoverageRatioOverride({ [DEVELOPMENTS_COVERAGE_RATIO_ENV]: bad }),
        /must be a ratio in \(0, 1\]/,
        `${bad} must not silently keep the default`,
      );
    }
    // 61 of 196 fails the index-era floor and passes under an override of 0.3.
    assertDevelopmentsCoverage({
      carriesDevelopments: true,
      developmentsPageCount: 61,
      indexedCountryPageCount: 196,
      countryIndexAttempted: true,
      ratioOverride: 0.3,
    });
    assert.throws(
      () => assertDevelopmentsCoverage({
        carriesDevelopments: true,
        developmentsPageCount: 58,
        indexedCountryPageCount: 196,
        countryIndexAttempted: true,
        ratioOverride: 0.3,
      }),
      /expected at least 59 \(operator override 0.3\)/,
    );
  });

  it('holds an index-era snapshot to the raised floor through the real build, and honours the override', async () => {
    const fixturePath = join(repoRoot, 'tests/fixtures/crawlable-live-pulse-fixture.json');
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
    const today = new Date().toISOString().slice(0, 10);
    const deltaDays = Math.round(
      (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${fixture.capturedAt}T00:00:00Z`)) / 86_400_000,
    );
    const shifted = shiftLivePulseDates(fixture, deltaDays);
    // The fixture predates the index: declare an index-era capture whose
    // index answered seed-unavailable, leaving the digest-era coverage.
    shifted.coverage.developmentsCountryIndex = {
      state: 'unavailable', requestCount: 1, servedCount: 0, unavailableCount: 1, errorCount: 0, countryCount: 0,
    };
    const dir = mkdtempSync(join(tmpdir(), 'wm-pulse-index-floor-'));
    const snapshotPath = join(dir, `crawlable-live-pulse-${today}.json`);
    writeFileSync(snapshotPath, JSON.stringify(shifted));
    const outDir = join(dir, 'out');
    const previous = process.env[DEVELOPMENTS_COVERAGE_RATIO_ENV];
    try {
      delete process.env[DEVELOPMENTS_COVERAGE_RATIO_ENV];
      const data = await loadCorpusData({ rootDir: repoRoot, livePulseSnapshotPath: snapshotPath });
      const covered = data.countries.filter((country) => developmentsHasDatedItem(data.livePulse.countries[country.code]?.developments)).length;
      assert.ok(covered < Math.ceil(data.countries.length * MIN_DEVELOPMENTS_COVERAGE_RATIO_WITH_COUNTRY_INDEX),
        'the fixture must sit under the index-era floor for this test to mean anything');
      await assert.rejects(
        buildCorpus({ rootDir: repoRoot, outDir, livePulseSnapshotPath: snapshotPath }),
        /for an index-era capture/,
        'an index-era capture with digest-era coverage must not build',
      );
      process.env[DEVELOPMENTS_COVERAGE_RATIO_ENV] = '0.1';
      await buildCorpus({ rootDir: repoRoot, outDir, livePulseSnapshotPath: snapshotPath });
      process.env[DEVELOPMENTS_COVERAGE_RATIO_ENV] = 'lots';
      await assert.rejects(
        buildCorpus({ rootDir: repoRoot, outDir, livePulseSnapshotPath: snapshotPath }),
        /must be a ratio in \(0, 1\]/,
      );
    } finally {
      if (previous === undefined) delete process.env[DEVELOPMENTS_COVERAGE_RATIO_ENV];
      else process.env[DEVELOPMENTS_COVERAGE_RATIO_ENV] = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders an index row nofollow and a digest row as an ordinary link (#7748)', () => {
    const digest = { title: 'Bhutan hydropower export deal signed', source: 'Test Wire', url: 'https://example.test/bhutan-hydro', publishedAt: '2026-09-02T10:00:00.000Z' };
    const index = { title: 'Bhutan tightens <monetary> policy & rates', source: 'kuenselonline.example', url: 'https://kuenselonline.example/rates?a=1&b=2', publishedAt: '2026-09-02T11:00:00.000Z', origin: 'country-index' };
    const html = renderCountryDevelopments({
      countryCode: 'BT',
      countryName: 'Bhutan',
      developments: { headlines: [digest, index], brief: null, timeline: [], briefSkipped: 'uncurated-grounding' },
    });
    assert.ok(html.includes('<a href="https://example.test/bhutan-hydro">Bhutan hydropower export deal signed</a>'));
    assert.ok(html.includes('<a href="https://kuenselonline.example/rates?a=1&amp;b=2" rel="nofollow">Bhutan tightens &lt;monetary&gt; policy &amp; rates</a>'));
    assert.ok(html.includes('kuenselonline.example'));
    assert.ok(!html.includes('<monetary>'), 'an open-web title is escaped like any other');
    assertCountryDevelopmentsRendered({
      pagePath: '/countries/bhutan/',
      html,
      developments: { headlines: [digest, index], brief: null, timeline: [] },
      countryCode: 'BT',
      countryName: 'Bhutan',
    });
  });

  it('passes frozen developments through to the dataset download', () => {
    const base = {
      capturedAt: STORY_CAPTURED_AT,
      methodologyFormula: 'World Monitor CRI v3',
      rankedCount: 100,
      snapshotPath: 'docs/snapshots/resilience-ranking-2026-08-29.json',
    };
    const country = { code: 'SD', name: 'Sudan', slug: 'sudan', headlineEligible: true };
    const withItems = JSON.parse(countryDatasetDownload(country, { ...base, developments: DEVELOPMENTS }));
    assert.deepEqual(withItems.developments.headlines, DEVELOPMENTS.headlines);
    assert.equal(withItems.developments.brief.text, BRIEF.text);
    const withoutItems = JSON.parse(countryDatasetDownload(country, base));
    assert.equal(withoutItems.developments, null);
    const explicitlyEmpty = JSON.parse(countryDatasetDownload(country, {
      ...base,
      developments: { headlines: [], brief: null, timeline: [], briefSkipped: 'no-grounding' },
    }));
    assert.equal(explicitlyEmpty.developments, null);
    const explicitlyEmptyWithNullTimeline = JSON.parse(countryDatasetDownload(country, {
      ...base,
      developments: { headlines: [], brief: null, timeline: null, briefSkipped: 'no-grounding' },
    }));
    assert.equal(explicitlyEmptyWithNullTimeline.developments, null);
  });

  it('wires developments into the rendered country page and its JSON-LD', async () => {
    const data = await corpusDataForRendering();
    const country = data.countries.find((entry) => entry.code === 'NO');
    assert.ok(country, 'fixture must include Norway');
    const livePulse = structuredClone(data.livePulse);
    livePulse.countries.NO = { ...(livePulse.countries.NO || {}), developments: DEVELOPMENTS };
    const pageArgs = {
      country,
      baseUrl: 'https://www.worldmonitor.app',
      capturedAt: data.resilience.capturedAt,
      lastmod: data.lastmod.countries,
      methodologyFormula: data.resilience.methodologyFormula || 'unknown',
      rankedCount: data.countries.filter((entry) => entry.rank != null).length,
      snapshotNote: data.resilience.snapshotNote,
      snapshotPath: data.sources.resilienceSnapshot,
      bbox: data.countryBboxByCode.get(country.code) || null,
      livePulse,
      ciiEntry: data.ciiRanking.byCode.get(country.code) || null,
    };
    const html = renderCountryPage(pageArgs);
    assert.ok(html.includes('<h2>Recent developments in Norway</h2>'));
    assert.ok(html.includes('https://news.un.org/feed/view/en/story/2026/09/1168270'));
    const webPage = jsonLdObjects(html).find((entry) => entry['@type'] === 'WebPage');
    assert.equal(webPage.dateModified, '2026-09-02T12:00:00.000Z',
      'WebPage dateModified must reflect the newest frozen item (the brief)');
    // Strip the developments explicitly rather than trusting that today's news
    // did not mention Norway: the committed snapshot is refreshed weekly, so a
    // negative case keyed on real content flips the moment it does.
    const withoutDevelopments = structuredClone(data.livePulse);
    withoutDevelopments.countries.NO = { ...(withoutDevelopments.countries.NO || {}) };
    delete withoutDevelopments.countries.NO.developments;
    const plain = renderCountryPage({ ...pageArgs, livePulse: withoutDevelopments });
    assert.ok(plain.includes('data-developments-empty'),
      'a country with no frozen developments says no reporting was captured');
    assert.ok(!plain.includes('data-brief-unavailable'));
    const plainWebPage = jsonLdObjects(plain).find((entry) => entry['@type'] === 'WebPage');
    assert.ok(!('dateModified' in plainWebPage), 'no items means no dateModified claim');
  });

  it('sweeps every frozen pulse brief for markdown and ISO heading leaks (#7738)', async () => {
    const data = await corpusDataForRendering();
    const names = new Map(data.countries.map((entry) => [entry.code, entry.name]));
    let briefCount = 0;
    let withheldCount = 0;
    for (const [code, row] of Object.entries(data.livePulse?.countries || {})) {
      const developments = row?.developments;
      if (developments?.briefSkipped === 'unsupported-citation') {
        withheldCount += 1;
        const html = renderCountryDevelopments({ countryName: names.get(code), developments });
        assert.ok(!html.includes('data-intel-brief'));
        const dataset = JSON.parse(countryDatasetDownload(data.countries.find((entry) => entry.code === code), { developments }));
        assert.equal(dataset.developments.brief, null);
      }
      if (!developments?.brief?.text) continue;
      briefCount += 1;
      const name = names.get(code);
      assert.ok(name, `pulse country ${code} must resolve to a display name`);
      const html = renderCountryDevelopments({ countryName: name, developments });
      assertCountryBriefPresentation({
        pagePath: `/countries/${code}/`,
        html,
        sources: developments.brief.sources,
        evidence: developments.brief.evidence || [],
      });
    }
    assert.ok(briefCount + withheldCount >= 10, 'the sweep must inspect published and withdrawn briefs');
  });
});
describe('GEO residue #7616 (U2b changelog lastmod)', () => {
  it('advertises the newer of the changelog file date and the latest dated release', async () => {
    const data = await loadCorpusData({ rootDir: repoRoot });
    const dated = data.changelog
      .map((release) => release.date)
      .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date ?? ''))
      .sort();
    const latestRelease = dated[dated.length - 1];
    assert.ok(latestRelease, 'changelog must contain a dated release');
    const fileDate = gitFileLastmod(repoRoot, 'CHANGELOG.md');
    const expected = fileDate >= latestRelease ? fileDate : latestRelease;
    assert.equal(
      data.lastmod.changelog,
      expected,
      `changelog lastmod must track file commits (${fileDate}), not freeze at the newest release heading (${latestRelease})`,
    );
  });
});

describe('GEO residue #7616 (U5 sources DataCatalog)', () => {
  const renderSources = async () => {
    const { renderSourcesIndex } = await import('../scripts/crawlable-sources-page.mjs');
    const { dataCatalogLd } = await import('../scripts/build-crawlable-corpus.mjs');
    const escapeHtml = (value) => String(value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const absoluteUrl = (base, path) => `${String(base).replace(/\/+$/, '')}${path}`;
    const helpers = {
      absoluteUrl,
      breadcrumbLd: () => '',
      dataCatalogLd,
      escapeHtml,
      pageDocument: ({ jsonLd, body }) => JSON.stringify({ jsonLd, body }),
    };
    return renderSourcesIndex({
      sourceStats: { providerCount: 747, activeHosts: 760, structuredHosts: 331, feedHosts: 461 },
      sourceCatalog: [],
      catalogDatasets: [
        {
          '@type': 'Dataset',
          name: 'Ukraine war tracker',
          description: 'Monthly country-level conflict summaries for the Ukraine war corpus entry, with bounded coverage and provenance.',
          url: 'https://www.worldmonitor.app/crises/ukraine-war/',
          creator: { '@id': 'https://www.worldmonitor.app/#organization', '@type': 'Organization', name: 'World Monitor' },
          license: 'https://www.worldmonitor.app/docs/terms',
          distribution: [{ '@type': 'DataDownload', contentUrl: 'https://www.worldmonitor.app/crises/ukraine-war/tracker.json' }],
        },
      ],
      baseUrl: 'https://www.worldmonitor.app',
      lastmod: '2026-09-03',
      helpers,
    });
  };

  it('emits a DataCatalog node with datasets, modification date, and provider count', async () => {
    const { jsonLd } = JSON.parse(await renderSources());
    const nodes = Array.isArray(jsonLd) ? jsonLd : [jsonLd];
    const catalog = nodes.find((node) => node?.['@type'] === 'DataCatalog');
    assert.ok(catalog, 'sources page must emit a DataCatalog node');
    assert.ok(Array.isArray(catalog.dataset) && catalog.dataset.length > 0, 'DataCatalog must list datasets');
    assert.equal(catalog.dateModified, '2026-09-03', 'DataCatalog date must track the page lastmod');
    const measured = catalog.variableMeasured ?? catalog.additionalProperty;
    assert.equal(measured?.['@type'], 'PropertyValue', 'provider count must be a PropertyValue');
    assert.equal(measured?.value, 747, 'PropertyValue must carry the live provider count');
  });

  it('shows a visible catalog date with live counts and an extractable data-source answer', async () => {
    const { body } = JSON.parse(await renderSources());
    assert.match(
      body,
      /Catalog last updated 2026-09-03 · 747 active providers across 760 source hosts/,
      'visible catalog line must show the date with live counts',
    );
    assert.match(body, /<h2[^>]*>Where does World Monitor get its data\?<\/h2>/);
    const answer = body.match(/<h2[^>]*>Where does World Monitor get its data\?<\/h2>\s*<p>([\s\S]*?)<\/p>/);
    assert.ok(answer, 'the data-source question needs an extractable answer paragraph');
    const words = answer[1].replace(/<[^>]+>/g, '').trim().split(/\s+/).length;
    assert.ok(words >= 40 && words <= 60, `answer must be 40-60 words, got ${words}`);
  });
});
describe('GEO residue #7869 (sources ItemList)', () => {
  // Round 7 measured all 748 elements present but as bare strings — no ListItem
  // wrapper, no URL — with 43 display names repeated. The repeats are real
  // distinct catalog entries (Yahoo Finance reached through three hosts,
  // Euronews through eight language editions), so the fix is not to drop them
  // but to make each element addressable: a ListItem whose url points at that
  // provider's own card anchor.
  const CATALOG = [
    {
      provider: 'finance.yahoo.com',
      displayName: 'Yahoo Finance',
      domainId: 'finance',
      originCountry: 'US',
      hosts: ['finance.yahoo.com'],
      kinds: ['feed'],
      coveredCountries: [],
      transportHosts: [],
    },
    {
      provider: 'query1.finance.yahoo.com',
      displayName: 'Yahoo Finance',
      domainId: 'finance',
      originCountry: 'US',
      hosts: ['query1.finance.yahoo.com'],
      kinds: ['structured'],
      coveredCountries: [],
      transportHosts: [],
    },
  ];

  const renderCatalog = async (sourceCatalog) => {
    const { renderSourcesIndex } = await import('../scripts/crawlable-sources-page.mjs');
    const { dataCatalogLd } = await import('../scripts/build-crawlable-corpus.mjs');
    const escapeHtml = (value) => String(value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return JSON.parse(renderSourcesIndex({
      sourceStats: { providerCount: sourceCatalog.length, activeHosts: sourceCatalog.length, structuredHosts: 1, feedHosts: 1 },
      sourceCatalog,
      catalogDatasets: [],
      baseUrl: 'https://www.worldmonitor.app',
      lastmod: '2026-09-03',
      helpers: {
        absoluteUrl: (base, path) => `${String(base).replace(/\/+$/, '')}${path}`,
        breadcrumbLd: () => '',
        dataCatalogLd,
        escapeHtml,
        pageDocument: ({ jsonLd, body, extraStyles }) => JSON.stringify({ jsonLd, body, extraStyles }),
      },
    }));
  };

  const itemListOf = (jsonLd) => (Array.isArray(jsonLd) ? jsonLd : [jsonLd])
    .find((node) => node?.mainEntity?.['@type'] === 'ItemList')?.mainEntity;

  it('keeps every anchor inside the character class that makes the unescaped id safe', async () => {
    // The card markup interpolates the anchor into id="..." without escapeHtml
    // — as it does for several sibling data-* attributes. What makes that safe
    // is the slug's character class, not the caller — so pin the class here. A
    // future relaxation (preserving dots for readability, say) would otherwise
    // remove the escaping guarantee with nothing going red.
    const { sourceCardAnchors } = await import('../scripts/crawlable-sources-page.mjs');
    const anchors = sourceCardAnchors([
      { provider: 'finance.yahoo.com' },
      { provider: 'Reuters & Co' },
      { provider: 'El Pa\u00eds' },
      { provider: '"><script>alert(1)</script>' },
      { provider: '\u4e2d\u6587\u30cb\u30e5\u30fc\u30b9' },
    ]);
    for (const anchor of anchors.values()) {
      assert.match(anchor, /^provider-[a-z0-9-]+$/, `${anchor} must not carry a character that can break out of an id attribute`);
    }
  });

  it('offsets the cards past the sticky chrome so a fragment actually reveals one', async () => {
    // A fragment that resolves is not the same as a card the reader can see.
    // The page header (sticky, top: 0, 146px) and .catalog-controls (sticky,
    // top: 68px, bottom 167px) sit above the grid, and a card is 180px tall —
    // so without a scroll offset, following #provider-x parks 167 of those
    // 180px under chrome. Measured in Chromium against the generated page
    // before the offset landed: the card arrived at viewport y = -0.06.
    const { jsonLd, extraStyles } = await renderCatalog(CATALOG);
    assert.ok(itemListOf(jsonLd).itemListElement.every((element) => element.url.includes('#provider-')));
    const rule = extraStyles.match(/\.provider-card \{([^}]*)\}/);
    assert.ok(rule, 'the page must still ship a .provider-card rule');
    const offset = rule[1].match(/scroll-margin-top:\s*(\d+)px/);
    assert.ok(offset, '.provider-card must set scroll-margin-top or every ListItem url lands under the sticky bars');
    assert.ok(
      Number(offset[1]) >= 167,
      `scroll-margin-top must clear the sticky bars' 167px, got ${offset[1]}px`,
    );
  });

  it('derives every anchor from its own provider key alone', async () => {
    // An anchor is published data — one per ListItem url — so it must be a pure
    // function of its own key. Three weaker shapes were tried and each leaked
    // something about the rest of the catalog into an individual anchor:
    // arrival order, then catalog membership, then an arrival-ordered fallback
    // that fired on a digest collision. Each assertion below pins one leak, and
    // the literal expected values pin the derivation itself — without them a
    // mutant that hashes a different field, or slices different digest
    // characters, satisfies every structural claim.
    const { sourceCardAnchors } = await import('../scripts/crawlable-sources-page.mjs');
    const anchorOf = (catalog, key) => sourceCardAnchors(catalog).get(key);

    // (0) The exact derivation: slug of the key, then 16 hex of sha1(key).
    // Pins WHICH bytes are hashed and WHICH characters are taken.
    assert.equal(
      anchorOf([{ provider: 'finance.yahoo.com' }], 'finance.yahoo.com'),
      'provider-finance-yahoo-com-4af3021e4e1cad36',
      'the anchor must be the key slug plus the first 16 hex of sha1 of the key itself',
    );

    // (1) The digest follows the provider key, not any other field on the entry.
    // A mutant hashing the whole entry (or displayName) passes everything else.
    assert.equal(
      anchorOf([{ provider: 'finance.yahoo.com', displayName: 'Yahoo Finance' }], 'finance.yahoo.com'),
      anchorOf([{ provider: 'finance.yahoo.com', displayName: 'RENAMED' }], 'finance.yahoo.com'),
      'renaming a provider must not move its anchor — the digest covers the key alone',
    );

    // (2) Keys that slugify alike stay distinct.
    const colliders = [{ provider: 'a.b' }, { provider: 'a-b' }, { provider: 'a b' }];
    const forward = sourceCardAnchors(colliders);
    assert.equal(new Set(forward.values()).size, colliders.length, 'colliding slugs must not collapse onto one anchor');

    // (3) Reordering the catalog moves nothing.
    const reversed = sourceCardAnchors([...colliders].reverse());
    for (const { provider } of colliders) {
      assert.equal(reversed.get(provider), forward.get(provider), `${provider} must keep its anchor when the catalog is reordered`);
    }

    // (4) Adding a collider — before OR after an existing entry — moves nothing.
    // Appending alone cannot catch an arrival-ordered scheme, because the
    // existing entry is still first; the prepend is what does.
    assert.equal(forward.get('a.b'), anchorOf([{ provider: 'a.b' }], 'a.b'), 'appending a collider must not move a published anchor');
    assert.equal(
      anchorOf([{ provider: 'zzz' }, { provider: 'a.b' }], 'a.b'),
      anchorOf([{ provider: 'a.b' }], 'a.b'),
      'inserting a provider BEFORE an existing one must not move its anchor',
    );

    // (5) An anchor does not depend on the catalog at all.
    assert.equal(
      anchorOf([{ provider: 'finance.yahoo.com' }], 'finance.yahoo.com'),
      anchorOf([{ provider: 'zzz' }, { provider: 'finance.yahoo.com' }, { provider: 'aaa' }], 'finance.yahoo.com'),
      'an anchor must not depend on which other providers are present',
    );

    // (6) A real same-slug digest collision. These two keys share a slug AND a
    // 24-bit sha1 prefix, which is what made the previous 6-hex scheme fall back
    // to an arrival-ordered suffix and swap ownership on reversal. At 64 bits
    // they separate, so no fallback is reachable and neither anchor moves.
    const COLLIDE_A = 'a-b-c-d-e-f.g.h-i-j-k-l-m-n-o-p-com';
    const COLLIDE_B = 'a.b-c.d-e-f-g-h.i.j.k-l-m-n-o-p-com';
    const pair = [{ provider: COLLIDE_A }, { provider: COLLIDE_B }];
    const pairForward = sourceCardAnchors(pair);
    const pairReversed = sourceCardAnchors([...pair].reverse());
    assert.equal(new Set(pairForward.values()).size, 2, 'a 24-bit digest collision must not collapse two providers onto one anchor');
    assert.equal(pairForward.get(COLLIDE_A), pairReversed.get(COLLIDE_A), 'a digest-colliding pair must still be order-stable');
    assert.equal(pairForward.get(COLLIDE_B), pairReversed.get(COLLIDE_B), 'a digest-colliding pair must still be order-stable');
    for (const anchor of pairForward.values()) {
      assert.doesNotMatch(anchor, /-\d+$/, 'no anchor may carry an arrival-ordered numeric suffix');
    }

    // (7) A key with nothing left after slugging still gets a distinct anchor.
    const empty = sourceCardAnchors([{ provider: '---' }, { provider: '!!!' }]);
    assert.equal(new Set(empty.values()).size, 2, 'two unsluggable keys must still get distinct anchors');
    for (const anchor of empty.values()) assert.match(anchor, /^provider-source-[0-9a-f]{16}$/);

    // (8) A repeated key is one entity, so it collapses to one entry and one
    // anchor rather than tripping the collision guard.
    const duplicated = sourceCardAnchors([{ provider: 'x' }, { provider: 'x' }]);
    assert.equal(duplicated.size, 1, 'a duplicate key can only ever yield one anchor');
    assert.equal(
      duplicated.get('x'),
      anchorOf([{ provider: 'x' }], 'x'),
      'a repeated key must not push its own anchor onto a fallback',
    );

    // (9) Two DISTINCT catalog keys that normalise alike must not silently share
    // an id. `null` and `undefined` both coerce to the empty string, so a guard
    // comparing normalised keys would pass them and render one id on two cards.
    assert.throws(
      () => sourceCardAnchors([{ provider: null }, { provider: undefined }]),
      /anchor collision/,
      'two entries that normalise to the same key must fail loudly, not share a card id',
    );
  });

  it('wraps every catalog entry in a ListItem carrying a position and a resolvable url', async () => {
    const { jsonLd } = await renderCatalog(CATALOG);
    const list = itemListOf(jsonLd);
    assert.ok(list, 'the sources page must emit a CollectionPage/ItemList');
    assert.equal(list.numberOfItems, CATALOG.length);
    assert.equal(list.itemListElement.length, CATALOG.length);
    list.itemListElement.forEach((element, index) => {
      assert.equal(element['@type'], 'ListItem', 'bare strings are not an enumeration a parser can key on');
      assert.equal(element.position, index + 1, 'positions must be 1-based and dense');
      assert.equal(element.name, CATALOG[index].displayName);
      assert.match(
        element.url,
        /^https:\/\/www\.worldmonitor\.app\/sources\/#provider-/,
        'each element must resolve to its own card on the page it enumerates',
      );
    });
  });

  it('gives repeated display names distinct urls, and puts every url on a real anchor', async () => {
    const { jsonLd, body } = await renderCatalog(CATALOG);
    const list = itemListOf(jsonLd);
    const names = new Set(list.itemListElement.map((element) => element.name));
    assert.equal(names.size, 1, 'this fixture deliberately repeats one display name');
    const urls = new Set(list.itemListElement.map((element) => element.url));
    assert.equal(urls.size, CATALOG.length, 'repeated names must still be distinct entries');
    for (const url of urls) {
      const anchor = url.slice(url.indexOf('#') + 1);
      assert.ok(
        body.includes(`<article class="provider-card" id="${anchor}"`),
        `${anchor} must name a provider card on the page, or the url is a dead fragment`,
      );
    }
  });
});

describe('GEO residue #7616 (U2a citations and prose)', () => {
  const repo = (path) => readFileSync(join(repoRoot, path), 'utf8');

  it('links crisis scope sources to a resolvable location, not a bare repo path', () => {
    const generator = repo('scripts/build-crawlable-corpus.mjs');
    assert.doesNotMatch(
      generator,
      /Scope source: \$\{CRISIS_REGISTRY_PATH\}/,
      'crisis scope citations must link a resolvable URL, not interpolate the bare repo path',
    );
    assert.match(
      generator,
      /github\.com\/koala73\/worldmonitor\/blob\/main\/scripts\/shared\/crawlable-crises\.json/,
      'crisis scope citations must point at the versioned registry location',
    );
  });

  it('keeps internal issue numbers out of rendered corpus prose', () => {
    assert.doesNotMatch(
      repo('scripts/build-use-cases.mjs'),
      /Canonical treatment \(\#\d+\)/,
      'the verify-news canonical note must not leak its internal issue number',
    );
    assert.match(
      repo('scripts/build-use-cases.mjs'),
      /Canonical treatment:/,
      'the verify-news canonical note must keep its substance',
    );
    assert.doesNotMatch(
      repo('shared/research-reports/strait-of-hormuz-transit-report-2026-07.mjs'),
      /Issue #\d+/,
      'published report justification must not leak internal issue numbers',
    );
  });
});

describe('chokepoint disruption-score methodology', () => {
  const repo = (path) => readFileSync(join(repoRoot, path), 'utf8');

  // The join table between one published input and every surface that has to
  // account for it: the term the server adds, the identifiers that term may be
  // derived from, the identifier the methodology page documents, and the clause
  // the detail-page score driver renders. Adding a fifth entry to
  // CHOKEPOINT_SCORE_INPUTS reds every test below until each surface names it,
  // which is the drift #7614 was filed for. It lives here rather than beside
  // the labels so the browser-shipped module stays free of server identifiers.
  //
  // Derivation is guarded as tightly as the sum. The anomaly bonus reads
  // PortWatch daily history, so a maintainer who reaches one field further and
  // folds in wowChangePct adds a fifth input without touching the score line.
  const SCORE_TERMS = {
    threat: {
      term: 'threatScore',
      from: ['THREAT_LEVEL', 'Record', 'string', 'number', 'cp', 'threatLevel'],
      methodologyTerm: 'threatLevelWeight',
      driverClause: /Configured geopolitical baseline: /,
      implementationValues: { war_zone: 70, critical: 40, high: 30, elevated: 15, normal: 0 },
      methodologyClauses: [
        '| `war_zone` | 70 |',
        '| `critical` | 40 |',
        '| `high` | 30 |',
        '| `elevated` | 15 |',
        '| `normal` | 0 |',
      ],
    },
    warnings: {
      term: 'matchedWarnings',
      from: ['warningsByChokepoint', 'get', 'cp', 'id'],
      methodologyTerm: 'warningComponent',
      driverClause: /2 warnings/,
      methodologyClauses: ['`warningComponent = min(15, activeWarnings * 5)`'],
    },
    ais: {
      term: 'maxSeverity',
      from: ['matchedDisruptions', 'reduce', 'max', 'd', 'score', 'SEVERITY_SCORE', 'Record',
        'string', 'number', 'severity', 'Math'],
      methodologyTerm: 'aisComponent',
      driverClause: /maximum AIS congestion severity High/,
      methodologyClauses: ['`aisComponent = min(15, maxCongestionSeverity * 5)`'],
    },
    anomaly: {
      term: 'anomalyBonus',
      from: ['anomaly', 'signal'],
      methodologyTerm: 'anomalyBonus',
      driverClause: /PortWatch daily-transit anomaly: Traffic down 60%/,
      implementationExpression: 'anomaly.signal ? 10 : 0',
      methodologyClauses: ['`anomalyBonus = 10`'],
    },
  };

  // The score line, verbatim. An identifier scan alone would miss a bare
  // numeric term (`+ 5`) and any reformatting that hides one, so this is pinned
  // rather than parsed. Reformatting it is meant to red: the published formula
  // has to be re-read whenever the real one moves.
  const SCORE_EXPRESSION = 'Math.min(100, computeDisruptionScore(threatScore, matchedWarnings.length, maxSeverity) + anomalyBonus)';

  // TypeScript syntax that survives the identifier regex but names no value.
  const NON_IDENTIFIER_KEYWORDS = new Set(['as', 'const', 'return', 'typeof', 'new', 'in', 'of']);

  function chokepointStatusSource() {
    return repo('server/worldmonitor/supply-chain/v1/get-chokepoint-status.ts');
  }

  function identifiersIn(expression) {
    return new Set((expression.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? [])
      .filter((name) => !NON_IDENTIFIER_KEYWORDS.has(name)));
  }

  function parsedSource(source) {
    return ts.createSourceFile('score-contract.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  }

  function functionDeclarationOf(sourceFile, name) {
    const matches = [];
    const visit = (node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === name) matches.push(node);
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    assert.equal(matches.length, 1, `expected one ${name} function declaration`);
    return matches[0];
  }

  function variableDeclarationOf(sourceFile, name, functionName = null) {
    const scope = functionName ? functionDeclarationOf(sourceFile, functionName) : sourceFile;
    const matches = [];
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
        matches.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(scope);
    assert.equal(matches.length, 1, `expected one ${name} variable declaration`);
    assert.ok(matches[0].initializer, `${name} must have an initializer`);
    return matches[0];
  }

  function declarationOf(source, name, functionName = null) {
    const sourceFile = parsedSource(source);
    return variableDeclarationOf(sourceFile, name, functionName).initializer.getText(sourceFile);
  }

  function sectionAtLevel(text, heading, level = 2) {
    const lines = text.split('\n');
    const marker = `${'#'.repeat(level)} ${heading}`;
    const start = lines.indexOf(marker);
    assert.notEqual(start, -1, `expected a "${heading}" section`);
    let end = lines.length;
    for (let index = start + 1; index < lines.length; index++) {
      const match = lines[index].match(/^(#+) /);
      if (match && match[1].length <= level) {
        end = index;
        break;
      }
    }
    return lines.slice(start + 1, end).join('\n').trim();
  }

  function section(text, heading) {
    return sectionAtLevel(text, heading, 2);
  }

  function normalizedProse(text) {
    return text
      .replace(/\s+/g, ' ')
      .replace(/\s+([，。])/g, '$1')
      .replace(/([，。])\s+/g, '$1')
      .trim();
  }

  function formulaTerms(sectionBody) {
    const formula = sectionBody.match(/```text\n([\s\S]*?)```/);
    assert.ok(formula, 'the score section must publish the formula in a text block');
    const expression = formula[1].match(/disruptionScore\s*=\s*min\(\s*100,\s*([\s\S]*?)\s*\)/);
    assert.ok(expression, 'the score formula must use disruptionScore = min(100, ...)');
    return expression[1].split('+').map((term) => term.trim());
  }

  function bulletsUnderHeading(text, heading) {
    const lines = section(text, heading).split('\n');
    const start = lines.findIndex((line) => line.startsWith('- '));
    assert.ok(start !== -1, `expected a bullet list under "${heading}"`);
    const bullets = [];
    for (const line of lines.slice(start)) {
      if (!line.startsWith('- ')) break;
      bullets.push(line.slice(2).trim());
    }
    return bullets;
  }

  const BLOG_EXPLAINER = 'blog-site/src/content/blog/what-is-a-maritime-chokepoint.md';
  const METHODOLOGY = 'docs/methodology/chokepoints.mdx';
  const ZH_METHODOLOGY = 'docs/zh/methodology/chokepoints.mdx';
  const FINANCE_DATA = 'docs/finance-data.mdx';
  const ZH_FINANCE_DATA = 'docs/zh/finance-data.mdx';
  const RELAY = 'scripts/ais-relay.cjs';
  const SCORE_HEADING = 'How WorldMonitor scores chokepoint status';
  const englishList = (items) => `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
  const englishContextOnly = englishList(CHOKEPOINT_SCORE_CONTEXT_ONLY);
  const EN_METHODOLOGY_EXCLUSION = `Those four terms are the whole formula. ${englishContextOnly} are published as context and never enter the score.`;
  const ZH_METHODOLOGY_EXCLUSION = '这四项即为公式全部。AIS 事件计数、中继通行计数和 PortWatch 周环比变动均作为背景信息发布，不进入评分。';
  const EN_METHODOLOGY_PROVENANCE = 'PortWatch feeds both sides: `anomalyBonus` reads its daily transit history through `supply_chain:portwatch:v1`, while the week-over-week figure is presentation only.';
  const ZH_METHODOLOGY_PROVENANCE = 'PortWatch 同时服务于两侧：`anomalyBonus` 通过 `supply_chain:portwatch:v1` 读取其每日通行历史，而周环比数字仅用于展示。';
  const EN_FINANCE_INPUTS = `Four inputs set the score: ${englishList(CHOKEPOINT_SCORE_INPUTS.map(({ label }) => label))}.`;
  const EN_FINANCE_PROVENANCE = 'The anomaly bonus adds 10 points when PortWatch daily transit history shows a drop of at least 50% against the prior 30-day baseline and the threat level is `war_zone` or `critical`.';
  const EN_FINANCE_EXCLUSION = `${englishContextOnly} are context only. They do not change the score.`;
  const ZH_FINANCE_INPUTS = '评分有四项输入：地缘政治威胁基线权重、活跃 NGA 航行警告、AIS 拥堵严重度，以及 PortWatch 每日通行量在高威胁条件下急剧下降时的通行异常加分。';
  const ZH_FINANCE_PROVENANCE = '仅当 PortWatch 每日通行历史比之前 30 天基线下降至少 50%，且威胁等级为 `war_zone` 或 `critical` 时，异常加分才增加 10 分。';
  const ZH_FINANCE_EXCLUSION = 'AIS 事件计数、中继通行计数和 PortWatch 周环比变动仅作背景信息。它们不改变评分。';

  function assertScoreTermSources(statusSource) {
    for (const [id, { term, from }] of Object.entries(SCORE_TERMS)) {
      const allowed = new Set([...from, term]);
      for (const name of identifiersIn(declarationOf(statusSource, term))) {
        assert.ok(
          allowed.has(name),
          `${term} now derives from ${name}, which the published label for "${id}" does not account for`,
        );
      }
    }
  }

  function assertAnomalyProducer(relaySource) {
    assert.equal(
      declarationOf(relaySource, 'history', 'seedTransitSummaries'),
      'cpData?.history ?? []',
      'the anomaly history must come from PortWatch daily transit history',
    );
    const anomaly = declarationOf(relaySource, 'anomaly', 'seedTransitSummaries');
    assert.equal(
      anomaly,
      'detectTrafficAnomaly(history, threatLevel)',
      'the anomaly signal must use PortWatch daily history and the canonical threat level',
    );
    assert.doesNotMatch(anomaly, /wowChangePct|relayTransit|todayTotal/);
  }

  function assertNumericScoreContract(statusSource, methodologySections) {
    assert.deepEqual(THREAT_LEVEL, SCORE_TERMS.threat.implementationValues);
    assert.deepEqual([0, 1, 2, 3, 10].map(warningComponent), [0, 5, 10, 15, 15]);
    assert.deepEqual([0, 1, 2, 3, 4].map(aisComponent), [0, 5, 10, 15, 15]);
    assert.equal(
      declarationOf(statusSource, 'anomalyBonus'),
      SCORE_TERMS.anomaly.implementationExpression,
    );
    for (const [label, body] of methodologySections) {
      const text = normalizedProse(body);
      for (const { methodologyClauses } of Object.values(SCORE_TERMS)) {
        for (const clause of methodologyClauses) {
          assert.ok(text.includes(clause), `${label} must publish ${clause}`);
        }
      }
    }
  }

  function numericMethodologySection(text, scoreHeading, threatHeading) {
    return `${section(text, scoreHeading)}\n${section(text, threatHeading)}`;
  }

  function assertFormulaContracts(sections) {
    const expected = CHOKEPOINT_SCORE_INPUTS.map(({ id }) => SCORE_TERMS[id].methodologyTerm);
    for (const [label, body] of sections) {
      assert.deepEqual(
        formulaTerms(body),
        expected,
        `${label} must publish exactly the score terms in CHOKEPOINT_SCORE_INPUTS`,
      );
    }
  }

  function assertExactExclusion(body, expected, label) {
    assert.ok(
      normalizedProse(body).includes(expected),
      `${label} must publish the complete context-only exclusion clause`,
    );
  }

  it('adds exactly the declared inputs to the published score', () => {
    const source = chokepointStatusSource();
    assert.equal(
      declarationOf(source, 'disruptionScore'),
      SCORE_EXPRESSION,
      'the disruption score is assembled differently than the published formula claims; '
      + 'restate the inputs in CHOKEPOINT_SCORE_INPUTS (scripts/chokepoint-page-content.mjs) '
      + 'and update SCORE_TERMS here if a server identifier was only renamed',
    );
    const summed = identifiersIn(SCORE_EXPRESSION);
    for (const { id } of CHOKEPOINT_SCORE_INPUTS) {
      const declaration = SCORE_TERMS[id];
      assert.ok(declaration, `score input "${id}" has no entry in SCORE_TERMS`);
      assert.ok(summed.has(declaration.term), `published input "${id}" does not reach the score`);
    }
    assert.equal(
      Object.keys(SCORE_TERMS).length,
      CHOKEPOINT_SCORE_INPUTS.length,
      'SCORE_TERMS covers a term the surfaces no longer publish',
    );
    // The score must reach the response unmodified; a second adjustment on the
    // way out would be a fifth input the score line never shows.
    assert.match(source, /\n {6}disruptionScore,\n/);
    // Three of the four terms are collapsed into computeDisruptionScore, so the
    // call site alone cannot see a fifth input added inside it.
    const weighted = repo('server/worldmonitor/supply-chain/v1/_scoring.mjs')
      .match(/export function computeDisruptionScore\([^)]*\) \{([\s\S]*?)\n\}/);
    assert.ok(weighted, '_scoring.mjs must export computeDisruptionScore');
    assert.equal(
      weighted[1].trim(),
      'return Math.min(100, threatLevel + warningComponent(warningCount) + aisComponent(maxCongestionSeverity));',
      'the weighted components changed; restate the inputs in CHOKEPOINT_SCORE_INPUTS '
      + '(scripts/chokepoint-page-content.mjs) before widening this guard',
    );
  });

  it('keeps each score term on the evidence its published label names', () => {
    assertScoreTermSources(chokepointStatusSource());
    assertAnomalyProducer(repo(RELAY));
  });

  it('ties every published numeric score rule to the implementation', () => {
    const llmsFull = repo('public/llms-full.txt');
    assertNumericScoreContract(chokepointStatusSource(), [
      [METHODOLOGY, numericMethodologySection(repo(METHODOLOGY), 'Score Badge', 'Threat Taxonomy')],
      [ZH_METHODOLOGY, numericMethodologySection(repo(ZH_METHODOLOGY), '评分徽章', '威胁分类')],
      ['public/llms-full.txt (methodology)', numericMethodologySection(llmsFull, 'Score Badge', 'Threat Taxonomy')],
    ]);
  });

  it('publishes one input list across the blog explainer and llms-full.txt', () => {
    const labels = CHOKEPOINT_SCORE_INPUTS.map((input) => input.label);
    assert.deepEqual(bulletsUnderHeading(repo(BLOG_EXPLAINER), SCORE_HEADING), labels);
    assert.deepEqual(bulletsUnderHeading(repo('public/llms-full.txt'), SCORE_HEADING), labels);
  });

  it('discloses the same excluded metrics in every section that states the formula', () => {
    assert.deepEqual(
      CHOKEPOINT_SCORE_CONTEXT_ONLY,
      ['AIS event counts', 'relay transit counts', 'PortWatch week-over-week movement'],
      'the published context-only list changed; confirm each entry is still absent from the score '
      + 'and restate it on every surface below',
    );
    const llmsFull = repo('public/llms-full.txt');
    const sections = [
      [BLOG_EXPLAINER, section(repo(BLOG_EXPLAINER), SCORE_HEADING), 'Nothing else moves the number. AIS event counts, relay transit counts, and PortWatch week-over-week movement are published as context rather than score inputs.'],
      [METHODOLOGY, section(repo(METHODOLOGY), 'Score Badge'), EN_METHODOLOGY_EXCLUSION],
      [ZH_METHODOLOGY, section(repo(ZH_METHODOLOGY), '评分徽章'), ZH_METHODOLOGY_EXCLUSION],
      [FINANCE_DATA, sectionAtLevel(repo(FINANCE_DATA), 'Supply Chain Disruption Intelligence', 3), EN_FINANCE_EXCLUSION],
      [ZH_FINANCE_DATA, sectionAtLevel(repo(ZH_FINANCE_DATA), '供应链中断情报', 3), ZH_FINANCE_EXCLUSION],
      ['public/llms-full.txt (explainer)', section(llmsFull, SCORE_HEADING), 'Nothing else moves the number. AIS event counts, relay transit counts, and PortWatch week-over-week movement are published as context rather than score inputs.'],
      ['public/llms-full.txt (methodology)', section(llmsFull, 'Score Badge'), EN_METHODOLOGY_EXCLUSION],
    ];
    for (const [label, body, expected] of sections) {
      assertExactExclusion(body, expected, label);
    }
  });

  it('keeps the methodology formula on the same terms the surfaces publish', () => {
    const llmsFull = repo('public/llms-full.txt');
    const english = section(repo(METHODOLOGY), 'Score Badge');
    const chinese = section(repo(ZH_METHODOLOGY), '评分徽章');
    const generated = section(llmsFull, 'Score Badge');
    assertFormulaContracts([
      [METHODOLOGY, english],
      [ZH_METHODOLOGY, chinese],
      ['public/llms-full.txt (methodology)', generated],
    ]);
    assert.ok(normalizedProse(english).includes(EN_METHODOLOGY_PROVENANCE));
    assert.ok(normalizedProse(chinese).includes(ZH_METHODOLOGY_PROVENANCE));
    assert.ok(normalizedProse(generated).includes(EN_METHODOLOGY_PROVENANCE));
  });

  it('keeps finance documentation on the score contract', () => {
    const sections = [
      [FINANCE_DATA, sectionAtLevel(repo(FINANCE_DATA), 'Supply Chain Disruption Intelligence', 3), [EN_FINANCE_INPUTS, EN_FINANCE_PROVENANCE, EN_FINANCE_EXCLUSION]],
      [ZH_FINANCE_DATA, sectionAtLevel(repo(ZH_FINANCE_DATA), '供应链中断情报', 3), [ZH_FINANCE_INPUTS, ZH_FINANCE_PROVENANCE, ZH_FINANCE_EXCLUSION]],
    ];
    for (const [label, body, clauses] of sections) {
      const text = normalizedProse(body);
      for (const clause of clauses) {
        assert.ok(text.includes(clause), `${label} must publish the complete four-input score contract`);
      }
    }
  });

  it('reads a complete initializer after an internal semicolon', () => {
    const source = chokepointStatusSource();
    const mutated = source.replace(
      'return Math.max(max, score);',
      'return Math.max(max, score, wowChangePct);',
    );
    assert.notEqual(mutated, source, 'the maxSeverity mutation must apply');
    assert.match(declarationOf(mutated, 'maxSeverity'), /wowChangePct/);
    assert.throws(() => assertScoreTermSources(mutated), /wowChangePct/);
  });

  it('rejects an anomaly-bonus coefficient change', () => {
    const source = chokepointStatusSource();
    const mutated = source.replace('anomaly.signal ? 10 : 0', 'anomaly.signal ? 15 : 0');
    assert.notEqual(mutated, source, 'the anomalyBonus mutation must apply');
    assert.throws(() => assertNumericScoreContract(mutated, [
      [METHODOLOGY, numericMethodologySection(repo(METHODOLOGY), 'Score Badge', 'Threat Taxonomy')],
      [ZH_METHODOLOGY, numericMethodologySection(repo(ZH_METHODOLOGY), '评分徽章', '威胁分类')],
    ]));
  });

  it('rejects an extra published formula term', () => {
    const source = repo(METHODOLOGY);
    const mutated = source.replace(
      'threatLevelWeight + warningComponent + aisComponent + anomalyBonus',
      'threatLevelWeight + warningComponent + aisComponent + anomalyBonus + wowChangePct',
    );
    assert.notEqual(mutated, source, 'the formula-term mutation must apply');
    assert.throws(() => assertFormulaContracts([
      [METHODOLOGY, section(mutated, 'Score Badge')],
    ]));
  });

  it('rejects reversed context-only prose', () => {
    const source = repo(METHODOLOGY);
    const mutated = source.replace(
      'are published as context and never enter\nthe score.',
      'are published as score inputs and enter\nthe score.',
    );
    assert.notEqual(mutated, source, 'the exclusion mutation must apply');
    assert.throws(() => assertExactExclusion(
      section(mutated, 'Score Badge'),
      EN_METHODOLOGY_EXCLUSION,
      METHODOLOGY,
    ));
  });

  it('rejects score drift in the Chinese methodology mirror', () => {
    const source = repo(ZH_METHODOLOGY);
    const mutated = source.replace(
      'threatLevelWeight + warningComponent + aisComponent + anomalyBonus',
      'threatLevelWeight + warningComponent + aisComponent',
    );
    assert.notEqual(mutated, source, 'the Chinese formula mutation must apply');
    assert.throws(() => assertFormulaContracts([
      [ZH_METHODOLOGY, section(mutated, '评分徽章')],
    ]));
  });

  it('rejects anomaly producer drift from PortWatch daily history', () => {
    const source = repo(RELAY);
    const mutated = source.replace(
      'detectTrafficAnomaly(history, threatLevel)',
      'detectTrafficAnomaly([cpData?.wowChangePct], threatLevel)',
    );
    assert.notEqual(mutated, source, 'the anomaly-producer mutation must apply');
    assert.throws(() => assertAnomalyProducer(mutated));
  });

  it('accounts for every score input on the detail-page driver', () => {
    const { scoreDriver } = chokepointEvidenceNarrative({
      displayName: 'Strait of Hormuz',
      score: 80,
      bandLabel: 'Red',
      description: 'Active conflict — blockade risk; Traffic down 60% vs 30-day baseline',
      asOfText: '4 September 2026',
      partial: false,
      warningsLabel: '2 warnings',
      congestionLabel: 'High',
      aisEventCountLabel: '3 AIS disruptions',
      // Derived, not a literal: this file's calendar-date guard (#7533) only
      // admits dates taken from the loaded clock or documented in an allowlist.
      officialLatestDate: new Date(Date.UTC(2026, 7, 31)).toISOString().slice(0, 10),
      officialLatestTotal: 6,
    });
    for (const { id } of CHOKEPOINT_SCORE_INPUTS) {
      assert.match(
        scoreDriver,
        SCORE_TERMS[id].driverClause,
        `the detail-page score driver never accounts for input "${id}"`,
      );
    }
    assert.match(scoreDriver, /Context only \(not score inputs\)/);
  });
});

it('checks rendered brief claims as visible text after HTML escaping', () => {
  const sources = [{ title: "'Tomb Raider: Legacy Of Atlantis' shows the Greece level", url: 'https://example.com/news', source: 'Example' }];
  const html = '<main><div data-intel-brief><p>The Greece level of &#39;Tomb Raider: Legacy Of Atlantis&#39; was shown. [1]</p></div></main>';
  assert.doesNotThrow(() => assertCountryBriefPresentation({ pagePath: '/countries/greece/', html, sources }));
  assert.throws(() => assertCountryBriefPresentation({ pagePath: '/countries/greece/', html: html.replace('Atlantis', 'Olympus'), sources }), /unsupported citation/);
});

it('retains API country-name aliases through the final country page renderer', async () => {
  const { renderEvidenceGroundedCountryBrief } = await import('../server/worldmonitor/intelligence/v1/get-country-intel-brief.ts');
  const { displayNameForIso2 } = await import('../server/_shared/country-normalize.ts');
  const data = await corpusDataForRendering();
  const capturedAt = new Date(data.livePulse.capturedAt).toISOString();
  for (const [code, name] of [['HK', 'Hong Kong'], ['CD', 'DR Congo']]) {
    const country = data.countries.find((entry) => entry.code === code);
    const sources = [
      { title: `${name} announces new trade rules`, source: 'Reuters', url: 'https://www.reuters.com/world/trade', publishedAt: capturedAt },
      { title: `${name} reviews trade rules`, source: 'BBC News', url: 'https://www.bbc.com/news/trade', publishedAt: capturedAt },
    ];
    const evidence = [{
      id: 'E1', kind: 'advisory', label: 'Travel advisory', value: 'Exercise Increased Caution', asOf: capturedAt,
      factText: `The most severe government travel advisory World Monitor tracks for ${name} is Exercise Increased Caution.`,
    }];
    const rendered = renderEvidenceGroundedCountryBrief(JSON.stringify({
      situation: [{ text: `${name} announces new trade rules.`, sources: [1] }],
      implications: [{ text: `${name} announces new trade rules while its travel advisory is Exercise Increased Caution.`, sources: [1], evidence: ['E1'] }],
      risks: [], outlook: [], watch: [],
    }), sources, evidence, displayNameForIso2(code));
    assert.ok(rendered);
    assert.equal(rendered.sections.length, 2, `${code}: both claims must survive validation`);
    const { text } = rendered;
    const livePulse = structuredClone(data.livePulse);
    livePulse.countries[code].developments = { headlines: sources, brief: { text, sources, evidence: rendered.evidence, generatedAt: capturedAt }, timeline: [] };
    const html = renderCountryPage({
      country, baseUrl: 'https://www.worldmonitor.app', capturedAt: data.resilience.capturedAt,
      lastmod: data.lastmod.countries, methodologyFormula: data.resilience.methodologyFormula,
      rankedCount: data.countries.filter((entry) => entry.rank != null).length,
      snapshotNote: data.resilience.snapshotNote, snapshotPath: data.sources.resilienceSnapshot,
      bbox: data.countryBboxByCode.get(code), livePulse,
      ciiEntry: data.ciiRanking.byCode.get(code),
    });
    assert.ok(html.includes('data-intel-brief'), `${code} must retain the API brief`);
    assert.ok(html.includes(`<h3>What this means for ${name}</h3>`), `${code} must use the page name`);
    assert.ok(html.includes(`${name} announces new trade rules while its travel advisory is Exercise Increased Caution. [1][E1]`));
    assert.ok(!html.includes('<h3>Situation now</h3>'), 'Recent developments already lists the situation');
  }
});

describe('crisis tracker editorial (#8605)', () => {
  const registry = JSON.parse(readFileSync(join(repoRoot, 'scripts/shared/crawlable-crises.json'), 'utf8'));
  const editorial = JSON.parse(readFileSync(join(repoRoot, 'scripts/data/crisis-editorial.json'), 'utf8'));
  const crises = registry.map((crisis) => ({ slug: crisis.slug }));
  const withEntry = (slug, patch) => editorial.map((entry) => (entry.slug === slug ? patch(structuredClone(entry)) : entry));
  const first = editorial[0].slug;

  it('accepts the committed editorial for every registry crisis', () => {
    const bySlug = normalizeCrisisEditorial(editorial, crises);
    assert.deepEqual([...bySlug.keys()].sort(), registry.map((crisis) => crisis.slug).sort());
  });

  it('fails the build when a crisis loses its editorial entry', () => {
    assert.throws(
      () => normalizeCrisisEditorial(editorial.filter((entry) => entry.slug !== first), crises),
      new RegExp(`Crisis editorial missing for ${first}`),
    );
  });

  it('requires a source URL on every timeline milestone', () => {
    assert.throws(
      () => normalizeCrisisEditorial(withEntry(first, (entry) => {
        delete entry.timeline[0].sourceUrl;
        return entry;
      }), crises),
      /timeline 1 needs a valid source URL/,
    );
  });

  it('rejects Wikipedia, plain-http and unsourced background citations', () => {
    for (const [sourceUrls, message] of [
      [['https://en.wikipedia.org/wiki/Example'], /cites Wikipedia/],
      [['http://reliefweb.int/report'], /source must use https/],
      [[], /background paragraph without a source/],
    ]) {
      assert.throws(
        () => normalizeCrisisEditorial(withEntry(first, (entry) => {
          entry.background[0].sourceUrls = sourceUrls;
          return entry;
        }), crises),
        message,
      );
    }
  });

  it('rejects impossible calendar days in review and timeline dates', () => {
    // Date.parse rolls 2026-02-30 over to March 2 instead of failing.
    assert.throws(
      () => normalizeCrisisEditorial(withEntry(first, (entry) => {
        entry.lastReviewed = '2026-02-30';
        return entry;
      }), crises),
      /needs an ISO lastReviewed date/,
    );
    assert.throws(
      () => normalizeCrisisEditorial(withEntry(first, (entry) => {
        entry.timeline[0].date = '2001-02-29';
        return entry;
      }), crises),
      /timeline 1 needs a YYYY-MM or YYYY-MM-DD date/,
    );
    assert.doesNotThrow(() => normalizeCrisisEditorial(withEntry(first, (entry) => {
      entry.timeline[0].date = entry.timeline[0].date.slice(0, 7);
      return entry;
    }), crises));
  });

  it('rejects an out-of-order timeline and a watch item naming no real dashboard view', () => {
    assert.throws(
      () => normalizeCrisisEditorial(withEntry(first, (entry) => {
        entry.timeline.reverse();
        return entry;
      }), crises),
      /timeline must be in chronological order/,
    );
    assert.throws(
      () => normalizeCrisisEditorial(withEntry(first, (entry) => {
        entry.whatToWatch[0].trackedBy = 'Crystal Ball';
        return entry;
      }), crises),
      /names an unknown dashboard surface: Crystal Ball/,
    );
    // A static reference layer cannot show the change an indicator asks for.
    assert.throws(
      () => normalizeCrisisEditorial(withEntry(first, (entry) => {
        entry.whatToWatch[0].trackedBy = 'Conflict Zones';
        return entry;
      }), crises),
      /names an unknown dashboard surface: Conflict Zones/,
    );
    assert.throws(
      () => normalizeCrisisEditorial(withEntry('red-sea-security', (entry) => {
        entry.analystBriefing.question = 'Not a question';
        return entry;
      }), crises),
      /analystBriefing question must end with a question mark/,
    );
  });

  it('names only panels and layers that exist in the dashboard config', () => {
    const panels = readFileSync(join(repoRoot, 'src/config/panels.ts'), 'utf8');
    const layers = readFileSync(join(repoRoot, 'src/config/map-layer-definitions.ts'), 'utf8');
    for (const [name, kind] of CRISIS_TRACKED_BY) {
      const quoted = `'${name}'`;
      assert.ok((kind === 'panel' ? panels : layers).includes(quoted), `${kind} ${name} must exist in the dashboard config`);
    }
  });

  it('renders every crisis page past 700 main-text words with family overlap under 0.30', async () => {
    const { outDir } = await defaultCorpusBuild();
    const audit = auditCorpusFamily({ corpusDir: outDir, family: 'crises' });
    assert.equal(audit.pageCount, registry.length);
    assert.deepEqual(CORPUS_FAMILY_LIMITS.crises, { minWords: 700, maxMeanJaccard: 0.3 });
    assert.deepEqual(corpusFamilyViolations(audit), []);
  });

  it('flags thin or converging family pages and refuses to check a family with no limits', () => {
    const pages = [{ route: '/crises/a/', words: 650 }, { route: '/crises/b/', words: 900 }];
    assert.deepEqual(corpusFamilyViolations({ family: 'crises', pages, meanPairwiseJaccard: 0.31 }), [
      '/crises/a/ has 650 main-text words; the floor is 700',
      'crises mean pairwise 5-shingle overlap is 0.310; the ceiling is 0.3',
    ]);
    assert.throws(
      () => corpusFamilyViolations({ family: 'blog', pages, meanPairwiseJaccard: 0 }),
      /No --check limits are defined for the blog family/,
    );
  });

  it('rejects a family page too short to form a 5-word shingle', () => {
    const corpusDir = mkdtempSync(join(tmpdir(), 'wm-family-audit-'));
    try {
      for (const [slug, body] of [['a', 'Four words only here.'], ['b', 'Another page with plenty of words for one shingle.']]) {
        mkdirSync(join(corpusDir, 'crises', slug), { recursive: true });
        writeFileSync(join(corpusDir, 'crises', slug, 'index.html'), `<!doctype html><html><body><main>${body}</main></body></html>`);
      }
      assert.throws(
        () => auditCorpusFamily({ corpusDir, family: 'crises' }),
        /\/crises\/a\/ must contain enough <main> content for a 5-word shingle/,
      );
    } finally {
      rmSync(corpusDir, { recursive: true, force: true });
    }
  });

  it('agrees the verb and drops "highest" when one of several countries has a CII reading', () => {
    const crisis = { coverage: [{ code: 'YE', name: 'Yemen' }, { code: 'DJ', name: 'Djibouti' }, { code: 'ER', name: 'Eritrea' }] };
    const html = renderCrisisCountryReadings({
      crisis,
      countryByCode: new Map(),
      ciiByCode: new Map([['YE', { score: 81, band: 'Critical', trend: 'Rising +2' }]]),
      rankedCount: 170,
    });
    assert.match(html, /Only Yemen, of the 3 covered countries, has a Country Instability Index reading: 81 \(Critical\)\./);
    assert.doesNotMatch(html, /1 of the 3 covered countries have|The highest is/);
  });

  it('scopes the figures answer to the countries summed and dates it as the published snapshot', () => {
    const crisis = {
      shortTitle: 'Horn of Africa',
      coverage: [{ code: 'ET', name: 'Ethiopia' }, { code: 'SO', name: 'Somalia' }, { code: 'ER', name: 'Eritrea' }],
      editorial: { question: 'What is happening in the Horn of Africa?', lastReviewed: '2026-10-24', background: [{ text: 'Current state.' }] },
    };
    const pulse = {
      referencePeriod: '2026-10-01',
      missingCountries: ['Eritrea'],
      rows: [{ code: 'ET', name: 'Ethiopia' }, { code: 'SO', name: 'Somalia' }],
    };
    const figures = crisisFaqs({
      crisis,
      pulse,
      publishedTotals: { eventsTotal: 120, fatalities: 300 },
      publishedDate: '2026-11-02',
    })[1];
    assert.match(figures.question, /published/i);
    assert.doesNotMatch(figures.question, /latest/i);
    assert.match(figures.answer, /published November 2, 2026/);
    assert.match(figures.answer, /across Ethiopia and Somalia for/);
    assert.doesNotMatch(figures.answer, /3 covered countries/);
    assert.match(figures.answer, /Eritrea has no summary for that period and is not included/);

    const complete = crisisFaqs({
      crisis,
      pulse: { ...pulse, missingCountries: [], rows: [...pulse.rows, { code: 'ER', name: 'Eritrea' }] },
      publishedTotals: { eventsTotal: 130, fatalities: 310 },
      publishedDate: '2026-11-02',
    })[1];
    assert.match(complete.answer, /across Ethiopia, Somalia and Eritrea for/);
    assert.doesNotMatch(complete.answer, /not included/);
  });

  it('requires a question that fits the page title', () => {
    assert.throws(
      () => normalizeCrisisEditorial(withEntry(first, (entry) => {
        entry.question = 'What is happening';
        return entry;
      }), crises),
      /question must end with a question mark/,
    );
    assert.throws(
      () => normalizeCrisisEditorial(withEntry(first, (entry) => {
        entry.question = `What is happening in ${'a very long place name '.repeat(3)}?`;
        return entry;
      }), crises),
      /title ".+" exceeds 60 characters/,
    );
  });

  it('drops the brand, never the question, when the branded title passes 60 characters', () => {
    const reviewed = editorial[0].lastReviewed;
    const year = reviewed.slice(0, 4);
    assert.equal(
      crisisPageTitle('What is happening in Sudan?', reviewed),
      `What is happening in Sudan? ${year} tracker | World Monitor`,
    );
    assert.equal(
      crisisPageTitle('What is happening in the Strait of Hormuz?', reviewed),
      `What is happening in the Strait of Hormuz? ${year} tracker`,
    );
    const [entry] = normalizeCrisisEditorial(withEntry(first, (item) => {
      item.question = 'What is happening in the Horn of Africa?';
      return item;
    }), crises).values();
    assert.ok(entry, 'a long question that fits without the brand is accepted');
    assert.throws(
      () => normalizeCrisisEditorial(withEntry(first, (entry) => {
        delete entry.question;
        return entry;
      }), crises),
      /question/,
    );
  });

  // A pilot page draws its war map when the snapshot the build read carries a
  // crisisMaps reading for it within the war count's age limit (#11513); every
  // other page keeps its question title. The expectation comes from that
  // snapshot, so the committed capture and the fixture each prove their own
  // state: the first capture with readings failed a test that assumed none.
  const drawsMap = (snapshot, slug) => {
    const reading = snapshot.crisisMaps?.[slug];
    if (!Array.isArray(reading?.events) || reading.events.length === 0) return false;
    const ageDays = (Date.parse(snapshot.capturedAt) - Date.parse(reading.windowEnd)) / 86_400_000;
    return ageDays <= MAX_REFERENCE_MONTH_AGE_DAYS;
  };

  function assertCrisisPageTitles(outDir, snapshot) {
    const normalized = normalizeCrisisEditorial(editorial, crises);
    const titles = new Set();
    let maps = 0;
    for (const entry of editorial) {
      const crisis = registry.find((item) => item.slug === entry.slug);
      const window = new Window();
      try {
        window.document.write(read(outDir, `crises/${entry.slug}/index.html`));
        const doc = window.document;
        const title = doc.querySelector('title').textContent;
        const { map } = normalized.get(entry.slug);
        const expectMap = drawsMap(snapshot, entry.slug);
        assert.ok(map || !snapshot.crisisMaps?.[entry.slug], `${entry.slug} has a crisisMaps reading but no editorial map view`);
        assert.equal(doc.querySelector('main [data-crisis-map]') !== null, expectMap, `${entry.slug} draws a map only for its snapshot reading`);
        if (expectMap) {
          maps += 1;
          assert.equal(title, map.pageTitle);
          assert.equal(doc.querySelector('main h1').textContent, map.heading);
        } else {
          assert.equal(title, crisisPageTitle(entry.question, entry.lastReviewed));
          assert.ok(title.startsWith(`${entry.question} ${entry.lastReviewed.slice(0, 4)} tracker`), title);
          assert.equal(doc.querySelector('main h1').textContent, entry.question);
        }
        assert.ok([...title].length <= 60, `${entry.slug} title runs ${[...title].length} characters: ${title}`);
        assert.ok(!titles.has(title), `${entry.slug} repeats a crisis title`);
        titles.add(title);
        assert.equal(doc.querySelector('meta[property="og:title"]').getAttribute('content'), title);
        assert.equal(doc.querySelector('main .eyebrow').textContent, crisis.title);

        const visible = [...doc.querySelectorAll('main [data-crisis-faq]')].map((item) => ({
          question: item.querySelector('summary').textContent,
          answer: item.querySelector('p').textContent,
        }));
        assert.equal(visible[0].question, entry.question);
        assert.ok(visible[0].answer.startsWith(entry.background.at(-1).text), `${entry.slug} answers from the latest sourced paragraph`);
        assert.ok(visible.at(-1).answer.startsWith(crisis.coverage[0].name), `${entry.slug} lists its coverage`);

        const faqLd = [...doc.querySelectorAll('script[type="application/ld+json"]')]
          .flatMap((script) => [JSON.parse(script.textContent)].flat())
          .flatMap((node) => node['@graph'] || [node])
          .find((node) => node['@type'] === 'FAQPage');
        assert.ok(faqLd, `${entry.slug} publishes FAQPage`);
        assert.deepEqual(
          faqLd.mainEntity.map((q) => ({ question: q.name, answer: q.acceptedAnswer.text })),
          visible,
          `${entry.slug} FAQPage matches the visible questions`,
        );
      } finally {
        window.close();
      }
    }
    return maps;
  }

  it('titles each page with its question, or its map when the capture draws one, and answers it in matching FAQ markup', async () => {
    const { outDir } = await defaultCorpusBuild();
    const snapshot = JSON.parse(readFileSync(resolve(repoRoot, resolveLatestLivePulseSnapshotPath(repoRoot)), 'utf8'));
    assertCrisisPageTitles(outDir, snapshot);
  });

  it('titles the fixture\'s mapped pilot page with its map (#11513)', async () => {
    const fixturePath = join(repoRoot, 'tests/fixtures/crawlable-live-pulse-fixture.json');
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
    const outDir = mkdtempSync(join(tmpdir(), 'wm-crisis-titles-'));
    try {
      await buildCorpus({ rootDir: repoRoot, outDir, baseUrl: 'https://www.worldmonitor.app', livePulseSnapshotPath: fixturePath });
      assert.equal(assertCrisisPageTitles(outDir, fixture), 1, 'the fixture draws exactly its one crisisMaps reading');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('cites each milestone and the review date on the rendered page', async () => {
    const { outDir } = await defaultCorpusBuild();
    for (const entry of editorial) {
      const window = new Window();
      try {
        window.document.write(read(outDir, `crises/${entry.slug}/index.html`));
        const items = [...window.document.querySelectorAll('main [data-crisis-timeline] li')];
        assert.equal(items.length, entry.timeline.length, `${entry.slug} renders every milestone`);
        items.forEach((item, index) => {
          assert.equal(item.querySelector('a')?.getAttribute('href'), new URL(entry.timeline[index].sourceUrl).href);
        });
        assert.equal(
          window.document.querySelector('main [data-crisis-reviewed] time')?.getAttribute('datetime'),
          entry.lastReviewed,
        );
        const readings = window.document.querySelectorAll('main [data-crisis-readings] tbody tr');
        assert.equal(readings.length, registry.find((crisis) => crisis.slug === entry.slug).coverage.length);
      } finally {
        window.close();
      }
    }
  });
});
