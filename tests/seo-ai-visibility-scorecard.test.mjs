import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  AI_PLATFORMS,
  PAGE_FAMILIES,
  buildScorecard,
  compareScorecards,
  computeQuerySetDigest,
  formatScorecardMarkdown,
  pageFamiliesForSchemaVersion,
  runCli,
  validateBaseline,
  validateQuerySet,
} from '../scripts/seo-ai-visibility-scorecard.mjs';

const readJson = (relativePath) => JSON.parse(
  readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8'),
);

// The 2026-07-27 baseline was measured with seo-ai-visibility-v1.
const querySet = readJson('docs/research/seo-ai-visibility/query-sets/seo-ai-visibility-v1.json');
const currentQuerySet = readJson('docs/research/seo-ai-visibility/query-set.json');
const archivedQuerySets = new Map(
  readdirSync(new URL('../docs/research/seo-ai-visibility/query-sets/', import.meta.url))
    .map((name) => [name, readJson(`docs/research/seo-ai-visibility/query-sets/${name}`)]),
);
const querySetFor = (querySetId) => (
  querySetId === currentQuerySet.querySetId
    ? currentQuerySet
    : archivedQuerySets.get(`${querySetId}.json`)
);
const baseline = readJson(
  'docs/research/seo-ai-visibility/baselines/2026-07-27.json',
);

const AI_PLATFORMS_V2 = Object.freeze([
  'chatgpt_search',
  'perplexity',
  'google_ai_overview',
  'google_ai_mode',
  'copilot_search',
]);

function fiveSurfaceBaseline(source = baseline) {
  const next = structuredClone(source);
  next.schemaVersion = 2;
  next.aiSurfaces = source.aiSurfaces.flatMap((surface) => (
    surface.platform === 'google_ai'
      ? [
        { ...structuredClone(surface), platform: 'google_ai_overview' },
        { ...structuredClone(surface), platform: 'google_ai_mode' },
      ]
      : [structuredClone(surface)]
  ));
  next.aiObservations = source.aiObservations.map((observation) => ({
    ...structuredClone(observation),
    platform: observation.platform === 'google_ai'
      ? 'google_ai_overview'
      : observation.platform,
  }));
  return next;
}

function buildComparableScorecards() {
  const currentBaseline = structuredClone(baseline);
  currentBaseline.baselineId = '2026-08-27';
  currentBaseline.observedAt = '2026-08-27T12:00:00Z';
  return [
    buildScorecard(querySet, baseline),
    buildScorecard(querySet, currentBaseline),
  ];
}

describe('SEO and AI visibility query registry', () => {
  it('keeps a reviewed 20-30 query set with every required decision field', () => {
    assert.doesNotThrow(() => validateQuerySet(querySet));
    assert.equal(querySet.queries.length, 25);
    assert.deepEqual(
      [...new Set(querySet.queries.map((query) => query.intent))].sort(),
      [
        'branded_entity',
        'category_definition',
        'developer_agent',
        'evaluation',
        'use_case',
      ],
    );
    // The reviewed query set covers the families of its own schema version.
    // PAGE_FAMILIES is the union across versions, so a query set that has not
    // been re-reviewed must not be asked for families added afterwards.
    assert.deepEqual(
      [...new Set(querySet.queries.map((query) => query.targetPage.family))].sort(),
      [...pageFamiliesForSchemaVersion(querySet.schemaVersion)].sort(),
    );
    assert.ok(
      querySet.queries.every((query) => PAGE_FAMILIES.includes(query.targetPage.family)),
      'every reviewed target family must exist in the union taxonomy',
    );
    for (const query of querySet.queries) {
      assert.ok(query.targetAudience.length > 0, query.id);
      assert.ok(query.conversionGoal.length > 0, query.id);
      assert.ok(query.referenceEntities.length > 0, query.id);
      assert.ok(
        query.referenceEntities.every((entity) => entity.name && entity.url),
        `${query.id}: named competitors/sources need URLs`,
      );
    }
  });

  it('tracks active Search Console and AI Overview queries in seo-ai-visibility-v3 across all required intents and families', () => {
    assert.doesNotThrow(() => validateQuerySet(currentQuerySet));
    assert.equal(currentQuerySet.querySetId, 'seo-ai-visibility-v3');
    assert.equal(currentQuerySet.queries.length, 25);
    assert.deepEqual(
      [...new Set(currentQuerySet.queries.map((query) => query.intent))].sort(),
      ['branded_entity', 'category_definition', 'developer_agent', 'evaluation', 'use_case'],
    );
    for (const family of pageFamiliesForSchemaVersion(currentQuerySet.schemaVersion)) {
      assert.ok(
        currentQuerySet.queries.some((query) => query.targetPage.family === family),
        `the current set still covers ${family}`,
      );
    }
  });

  it('archives every earlier query set under its own id and never reuses an id for a new digest', () => {
    assert.ok(archivedQuerySets.size >= 1, 'expected at least one archived query set');
    for (const [name, archived] of archivedQuerySets) {
      assert.equal(name, `${archived.querySetId}.json`);
      assert.doesNotThrow(() => validateQuerySet(archived), name);
      assert.notEqual(
        archived.querySetId,
        currentQuerySet.querySetId,
        `${name}: query-set.json must take a new querySetId when its contract changes`,
      );
      assert.notEqual(computeQuerySetDigest(archived), computeQuerySetDigest(currentQuerySet), name);
    }
  });

  it('rejects duplicate IDs and incomplete competitor/source evidence', () => {
    const duplicate = structuredClone(querySet);
    duplicate.queries[1].id = duplicate.queries[0].id;
    assert.throws(() => validateQuerySet(duplicate), /duplicate query id/);

    const missingReference = structuredClone(querySet);
    missingReference.queries[0].referenceEntities = [];
    assert.throws(
      () => validateQuerySet(missingReference),
      /referenceEntities must contain at least one/,
    );
  });

  it('rejects impossible and non-ISO review dates', () => {
    for (const reviewedAt of ['2026-02-30', 'July 27, 2026']) {
      const invalid = structuredClone(querySet);
      invalid.reviewedAt = reviewedAt;
      assert.throws(
        () => validateQuerySet(invalid),
        /reviewedAt must be an ISO calendar date/,
      );
    }
  });
});

describe('SEO and AI visibility baseline', () => {
  it('validates explicit availability, observation, and reproduction contracts', () => {
    assert.doesNotThrow(() => validateBaseline(baseline, querySet));
    assert.deepEqual(
      [...new Set(baseline.aiObservations.map((row) => row.platform))].sort(),
      [...AI_PLATFORMS].sort(),
    );
    assert.equal(baseline.aiObservations.length, 4);
    assert.equal(baseline.opportunities.length, 5);
    assert.equal(baseline.collectionContext.geography, 'France');
    assert.equal(baseline.collectionContext.locale, 'en');
    assert.deepEqual(
      baseline.aiSurfaces.map(({ platform }) => platform).sort(),
      [...AI_PLATFORMS].sort(),
    );
    assert.deepEqual(
      baseline.referrals.classification.families.map((family) => family.id),
      [
        'chatgpt',
        'perplexity',
        'google_search_ai',
        'copilot_bing',
        'claude',
        'other_ai_search',
        'unknown_direct',
      ],
    );
    assert.deepEqual(baseline.search.googleSearchConsole.queryRows, []);
    assert.deepEqual(baseline.search.googleSearchConsole.pageFamilyRows, []);
    assert.deepEqual(baseline.search.bingWebmaster.queryRows, []);
    assert.deepEqual(baseline.search.bingWebmaster.pageFamilyRows, []);
    assert.deepEqual(baseline.referrals.segments, []);
  });

  it('never lets unavailable data masquerade as zero', () => {
    const invalid = structuredClone(baseline);
    invalid.search.googleSearchConsole.windows[0].metrics.impressions = 0;
    assert.throws(
      () => validateBaseline(invalid, querySet),
      /unavailable metrics must be null/,
    );
  });

  it('validates Bing AI Performance citations as bounded first-party evidence', () => {
    const available = structuredClone(baseline);
    available.search.bingWebmaster.aiPerformance = {
      status: 'available',
      reason: null,
      windows: available.search.bingWebmaster.aiPerformance.windows.map((window) => ({
        ...window,
        metrics: { totalCitations: 12, averageCitedPages: 2 },
        groundingQueries: [{ phrase: 'geopolitical risk API', citationCount: 3 }],
        citedPages: [{ url: 'https://www.worldmonitor.app/docs/api-reference', citationCount: 4 }],
      })),
    };
    assert.doesNotThrow(() => validateBaseline(available, querySet));

    const external = structuredClone(available);
    external.search.bingWebmaster.aiPerformance.windows[0].citedPages[0].url =
      'https://example.com/not-world-monitor';
    assert.throws(
      () => validateBaseline(external, querySet),
      /must be a World Monitor HTTPS URL/,
    );

    const insecure = structuredClone(available);
    insecure.search.bingWebmaster.aiPerformance.windows[0].citedPages[0].url =
      'http://worldmonitor.app/docs/api-reference';
    assert.throws(
      () => validateBaseline(insecure, querySet),
      /must be a World Monitor HTTPS URL/,
    );
  });

  it('rejects unavailable Bing detail, incomplete counts, and duplicate detail entries', () => {
    const unavailable = structuredClone(baseline);
    unavailable.search.bingWebmaster.aiPerformance.windows[0].groundingQueries = [
      { phrase: 'geopolitical risk API', citationCount: 1 },
    ];
    assert.throws(
      () => validateBaseline(unavailable, querySet),
      /groundingQueries must be empty when unavailable/,
    );

    const unavailablePages = structuredClone(baseline);
    unavailablePages.search.bingWebmaster.aiPerformance.windows[0].citedPages = [{
      url: 'https://www.worldmonitor.app/docs/api-reference',
      citationCount: 1,
    }];
    assert.throws(
      () => validateBaseline(unavailablePages, querySet),
      /citedPages must be empty when unavailable/,
    );

    const available = structuredClone(baseline);
    available.search.bingWebmaster.aiPerformance = {
      status: 'available',
      reason: null,
      windows: available.search.bingWebmaster.aiPerformance.windows.map((window) => ({
        ...window,
        metrics: { totalCitations: 12, averageCitedPages: 2 },
        groundingQueries: [{ phrase: 'geopolitical risk API', citationCount: 3 }],
        citedPages: [{
          url: 'https://www.worldmonitor.app/docs/api-reference',
          citationCount: 4,
        }],
      })),
    };

    const missingCount = structuredClone(available);
    delete missingCount.search.bingWebmaster.aiPerformance.windows[0]
      .groundingQueries[0].citationCount;
    assert.throws(
      () => validateBaseline(missingCount, querySet),
      /citationCount must be a finite non-negative number or null/,
    );

    const nullCount = structuredClone(available);
    nullCount.search.bingWebmaster.aiPerformance.windows[0]
      .citedPages[0].citationCount = null;
    assert.throws(
      () => validateBaseline(nullCount, querySet),
      /citationCount must be finite when available/,
    );

    const duplicatePhrase = structuredClone(available);
    duplicatePhrase.search.bingWebmaster.aiPerformance.windows[0]
      .groundingQueries.push({ phrase: 'geopolitical risk API', citationCount: 1 });
    assert.throws(
      () => validateBaseline(duplicatePhrase, querySet),
      /duplicate grounding phrase/,
    );

    const duplicateUrl = structuredClone(available);
    duplicateUrl.search.bingWebmaster.aiPerformance.windows[0]
      .citedPages.push({
        url: 'https://www.worldmonitor.app/docs/api-reference',
        citationCount: 1,
      });
    assert.throws(
      () => validateBaseline(duplicateUrl, querySet),
      /duplicate cited page/,
    );

    const credentialUrl = structuredClone(available);
    credentialUrl.search.bingWebmaster.aiPerformance.windows[0]
      .citedPages[0].url = 'https://operator:secret@worldmonitor.app/docs/api-reference';
    assert.throws(
      () => validateBaseline(credentialUrl, querySet),
      /World Monitor HTTPS URL/,
    );
  });

  it('renders partial Bing detail per window and keeps missing detail unavailable', () => {
    const measured = structuredClone(baseline);
    measured.search.bingWebmaster.aiPerformance = {
      status: 'partial',
      reason: 'Detail exports were only available for one window and field.',
      windows: [
        {
          label: '28d',
          startDate: '2026-06-30',
          endDate: '2026-07-27',
          metrics: { totalCitations: 12, averageCitedPages: 2 },
          groundingQueries: [{ phrase: 'geopolitical risk API', citationCount: null }],
          citedPages: [{
            url: 'https://www.worldmonitor.app/docs/api-reference',
            citationCount: null,
          }],
        },
        {
          label: '90d',
          startDate: '2026-04-29',
          endDate: '2026-07-27',
          metrics: { totalCitations: null, averageCitedPages: null },
          groundingQueries: [],
        },
      ],
    };

    const markdown = formatScorecardMarkdown(buildScorecard(querySet, measured));

    assert.match(markdown, /\| 28d \| 12 \| 2 \| 1 \| 1 \|/);
    assert.match(markdown, /\| 90d \| Unavailable \| Unavailable \| 0 \| Unavailable \|/);
  });

  it('distinguishes an AI brand mention from a direct citation', () => {
    const invalid = structuredClone(baseline);
    invalid.aiObservations[0].directCitation = true;
    invalid.aiObservations[0].citedUrls = [];
    assert.throws(
      () => validateBaseline(invalid, querySet),
      /directCitation must match World Monitor cited URLs/,
    );

    const citationWithoutBrandText = structuredClone(baseline);
    citationWithoutBrandText.aiObservations[0].brandMention = false;
    assert.doesNotThrow(
      () => validateBaseline(citationWithoutBrandText, querySet),
    );

    const contradictory = structuredClone(baseline);
    contradictory.aiObservations[0].directCitation = false;
    assert.throws(
      () => validateBaseline(contradictory, querySet),
      /directCitation must match World Monitor cited URLs/,
    );
  });

  it('represents unavailable AI surfaces without fabricating observations', () => {
    const unavailable = structuredClone(baseline);
    const perplexity = unavailable.aiSurfaces.find(
      ({ platform }) => platform === 'perplexity',
    );
    perplexity.status = 'unavailable';
    perplexity.reason = 'Surface was not available in the recorded geography.';
    unavailable.aiObservations = unavailable.aiObservations.filter(
      ({ platform }) => platform !== 'perplexity',
    );

    assert.doesNotThrow(() => validateBaseline(unavailable, querySet));
    const scorecard = buildScorecard(querySet, unavailable);
    assert.equal(scorecard.ai.targetPossible, 100);
    assert.equal(scorecard.ai.possible, 75);
    assert.equal(scorecard.ai.observed, 3);
    assert.equal(scorecard.ai.coverageRate, 0.04);
  });

  it('validates the explicit five-surface contract and separates its coverage denominators', () => {
    const current = fiveSurfaceBaseline();
    const modeObservation = {
      ...structuredClone(
        current.aiObservations.find(({ platform }) => platform === 'google_ai_overview'),
      ),
      platform: 'google_ai_mode',
      directCitation: false,
      citedUrls: [],
      summary: 'Google AI Mode mentioned World Monitor without a direct citation.',
    };
    current.aiObservations.push(modeObservation);
    const perplexity = current.aiSurfaces.find(({ platform }) => platform === 'perplexity');
    perplexity.status = 'unavailable';
    perplexity.reason = 'The surface was unavailable for this cycle.';
    current.aiObservations = current.aiObservations.filter(
      ({ platform }) => platform !== 'perplexity',
    );

    assert.doesNotThrow(() => validateBaseline(current, querySet));
    assert.deepEqual(
      current.aiSurfaces.map(({ platform }) => platform),
      AI_PLATFORMS_V2,
    );
    const scorecard = buildScorecard(querySet, current);
    assert.equal(scorecard.ai.targetPossible, 125);
    assert.equal(scorecard.ai.possible, 100);
    assert.equal(scorecard.ai.observed, 4);

    const markdown = formatScorecardMarkdown(scorecard);
    assert.match(markdown, /Google AI Overview/);
    assert.match(markdown, /Google AI Mode/);
    assert.match(markdown, /Actual observations: 4\./);
    assert.match(markdown, /Available-surface target: 100 query\/platform pairs\./);
    assert.match(markdown, /Full target matrix: 125 query\/platform pairs\./);
  });

  it('rejects duplicate, unknown, missing, and unavailable five-surface observations', () => {
    const current = fiveSurfaceBaseline();
    const overview = current.aiObservations.find(
      ({ platform }) => platform === 'google_ai_overview',
    );

    const duplicate = structuredClone(current);
    duplicate.aiObservations.push(structuredClone(overview));
    assert.throws(
      () => validateBaseline(duplicate, querySet),
      /duplicate AI observation q01:google_ai_overview/,
    );

    const unknown = structuredClone(current);
    unknown.aiSurfaces.find(
      ({ platform }) => platform === 'google_ai_mode',
    ).platform = 'google_ai_unknown';
    assert.throws(
      () => validateBaseline(unknown, querySet),
      /aiSurfaces\[3\]\.platform is invalid/,
    );

    const missing = structuredClone(current);
    missing.aiSurfaces = missing.aiSurfaces.filter(
      ({ platform }) => platform !== 'google_ai_mode',
    );
    assert.throws(
      () => validateBaseline(missing, querySet),
      /aiSurfaces must contain every supported platform exactly once/,
    );

    const unavailable = structuredClone(current);
    const mode = unavailable.aiSurfaces.find(({ platform }) => platform === 'google_ai_mode');
    mode.status = 'unavailable';
    mode.reason = 'The surface was unavailable for this cycle.';
    unavailable.aiObservations.push({
      ...structuredClone(overview),
      platform: 'google_ai_mode',
    });
    assert.throws(
      () => validateBaseline(unavailable, querySet),
      /aiObservations\[4\]\.platform is unavailable/,
    );
  });

  it('rejects committed property IDs, malformed guardrails, and invalid priorities', () => {
    const property = structuredClone(baseline);
    property.search.googleSearchConsole.property = 'operator-only-property-id';
    assert.throws(
      () => validateBaseline(property, querySet),
      /property must remain null/,
    );

    const guardrails = structuredClone(baseline);
    guardrails.guardrails = 'do not scrape';
    assert.throws(
      () => validateBaseline(guardrails, querySet),
      /guardrails must be a non-empty array/,
    );

    const priority = structuredClone(baseline);
    priority.opportunities[4].priority = 4.5;
    assert.throws(
      () => validateBaseline(priority, querySet),
      /priorities must be exactly the integers 1-5/,
    );

    const duplicateWindow = structuredClone(baseline);
    duplicateWindow.search.googleSearchConsole.windows[1].label = '28d';
    assert.throws(
      () => validateBaseline(duplicateWindow, querySet),
      /window labels must be unique/,
    );
  });

  it('rejects reversed and mislabeled numeric reporting periods', () => {
    const reversed = structuredClone(baseline);
    reversed.search.googleSearchConsole.windows[0].startDate = '2026-07-28';
    assert.throws(
      () => validateBaseline(reversed, querySet),
      /startDate must not be after endDate/,
    );

    const mislabeled = structuredClone(baseline);
    mislabeled.search.googleSearchConsole.windows[0].label = '7d';
    assert.throws(
      () => validateBaseline(mislabeled, querySet),
      /label must match the inclusive calendar-day span/,
    );
  });

  it('rejects impossible calendar dates and malformed UTC observation times', () => {
    const impossibleDate = structuredClone(baseline);
    impossibleDate.search.googleSearchConsole.windows[0].startDate = '2026-02-30';
    impossibleDate.search.googleSearchConsole.windows[0].endDate = '2026-03-29';
    assert.throws(
      () => validateBaseline(impossibleDate, querySet),
      /startDate must be an ISO calendar date/,
    );

    const malformedTimestamp = structuredClone(baseline);
    malformedTimestamp.observedAt = '2026-02-30T17:15:05Z';
    assert.throws(
      () => validateBaseline(malformedTimestamp, querySet),
      /observedAt must be an ISO UTC date-time/,
    );
  });

  it('pins baselines to the exact reviewed query contract', () => {
    const changedQuerySet = structuredClone(querySet);
    changedQuerySet.queries[0].query = 'a materially different category query';

    assert.throws(
      () => validateBaseline(baseline, changedQuerySet),
      /querySetDigest must match the supplied query set/,
    );
  });

  it('rejects evidence recorded after the baseline snapshot', () => {
    const futureObservation = structuredClone(baseline);
    futureObservation.aiObservations[0].observedAt = '2026-07-27T18:00:00Z';
    assert.throws(
      () => validateBaseline(futureObservation, querySet),
      /aiObservations\[0\]\.observedAt must not be after baseline\.observedAt/,
    );

    const futureWindow = structuredClone(baseline);
    futureWindow.search.googleSearchConsole.windows[0] = {
      ...futureWindow.search.googleSearchConsole.windows[0],
      startDate: '2026-07-01',
      endDate: '2026-07-28',
    };
    assert.throws(
      () => validateBaseline(futureWindow, querySet),
      /endDate must not be after the baseline observation date/,
    );

    const futureReview = structuredClone(querySet);
    futureReview.reviewedAt = '2026-07-28';
    assert.throws(
      () => validateBaseline(baseline, futureReview),
      /reviewedAt must not be after baseline\.observedAt/,
    );
  });

  it('rejects metrics outside their measurement domains', () => {
    const availableSource = (metrics) => ({
      status: 'available',
      property: null,
      reason: null,
      windows: baseline.search.googleSearchConsole.windows.map((window) => ({
        ...structuredClone(window),
        metrics,
      })),
      queryRows: [],
      pageFamilyRows: [],
    });
    const invalidMetrics = [
      ['impressions', -1, /impressions must be non-negative/],
      ['ctr', 1.01, /ctr must be between 0 and 1/],
      ['averagePosition', -0.1, /averagePosition must be non-negative/],
    ];

    for (const [metric, value, expected] of invalidMetrics) {
      const invalid = structuredClone(baseline);
      invalid.search.googleSearchConsole = availableSource({
        indexedPages: 1,
        impressions: 10,
        clicks: 1,
        ctr: 0.1,
        averagePosition: 2,
        [metric]: value,
      });
      assert.throws(() => validateBaseline(invalid, querySet), expected);
    }
  });

  it('keeps observation context inside the declared collection contract', () => {
    const wrongGeography = structuredClone(baseline);
    wrongGeography.aiObservations[0].geography = 'United States';
    assert.throws(
      () => validateBaseline(wrongGeography, querySet),
      /geography must equal collectionContext.geography/,
    );

    const undeclaredSignedInState = structuredClone(baseline);
    undeclaredSignedInState.collectionContext.signedInStates = ['signed-out'];
    assert.throws(
      () => validateBaseline(undeclaredSignedInState, querySet),
      /signedInState must be declared in collectionContext.signedInStates/,
    );
  });

  it('validates every committed baseline in the directory', () => {
    const baselinesDir = new URL(
      '../docs/research/seo-ai-visibility/baselines/',
      import.meta.url,
    );
    const names = readdirSync(baselinesDir).filter((name) => name.endsWith('.json'));
    assert.ok(names.length >= 1, 'expected at least one committed baseline');
    for (const name of names) {
      const committed = JSON.parse(
        readFileSync(new URL(name, baselinesDir), 'utf8'),
      );
      const measuredWith = querySetFor(committed.querySetId);
      assert.ok(measuredWith, `${name}: no query set named ${committed.querySetId} in query-set.json or query-sets/`);
      assert.doesNotThrow(() => validateBaseline(committed, measuredWith), name);
    }
  });

  it('keeps the newest baseline opportunity queue aligned with the current query set', () => {
    const baselinesDir = new URL(
      '../docs/research/seo-ai-visibility/baselines/',
      import.meta.url,
    );
    const newestName = readdirSync(baselinesDir)
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
      .sort()
      .at(-1);
    assert.ok(newestName, 'expected at least one dated baseline');
    const newest = JSON.parse(readFileSync(new URL(newestName, baselinesDir), 'utf8'));
    const currentSet = JSON.parse(
      readFileSync(new URL('../docs/research/seo-ai-visibility/query-set.json', import.meta.url), 'utf8'),
    );
    assert.equal(newest.querySetId, currentSet.querySetId);
    const byId = new Map(currentSet.queries.map((entry) => [entry.id, entry.query]));
    for (const opportunity of newest.opportunities) {
      const texts = [opportunity.evidence, opportunity.experiment, opportunity.successCriteria];
      for (const text of texts) {
        for (const match of text.matchAll(/\b(q\d{2})\b/g)) {
          const id = match[1];
          assert.ok(
            byId.has(id),
            `${newestName} opportunity "${opportunity.title}" references unknown query ID ${id}`,
          );
        }
        for (const match of text.matchAll(/\b(q\d{2})\s+"([^"]+)"/g)) {
          const [, id, quoted] = match;
          assert.equal(
            quoted,
            byId.get(id),
            `${newestName} opportunity "${opportunity.title}" pairs ${id} with "${quoted}", expected "${byId.get(id)}"`,
          );
        }
      }
      for (const match of opportunity.successCriteria.matchAll(/\b(q\d{2})\b/g)) {
        const id = match[1];
        assert.ok(
          opportunity.queryIds.includes(id),
          `${newestName} opportunity "${opportunity.title}" mentions ${id} in successCriteria but omits it from queryIds`,
        );
      }
    }
  });
});

describe('scorecard computation', () => {
  it('reports intent and page-family slices without inventing missing search data', () => {
    const scorecard = buildScorecard(querySet, baseline);

    assert.equal(scorecard.querySet.total, 25);
    assert.equal(scorecard.ai.observed, 4);
    assert.equal(scorecard.ai.possible, 100);
    assert.equal(scorecard.ai.brandMentions, 4);
    assert.equal(scorecard.ai.directCitations, 3);
    assert.equal(scorecard.ai.coverageRate, 0.04);
    assert.equal(scorecard.ai.brandMentionRate, 1);
    assert.equal(scorecard.ai.directCitationRate, 0.75);
    assert.equal(scorecard.search.googleSearchConsole.status, 'unavailable');
    assert.equal(
      scorecard.search.googleSearchConsole.windows[0].metrics.impressions,
      null,
    );
    assert.equal(scorecard.referrals.status, 'unavailable');
    assert.equal(scorecard.search.bingWebmaster.aiPerformance.status, 'unavailable');
    assert.equal(Object.keys(scorecard.byIntent).length, 5);
    assert.equal(
      Object.keys(scorecard.byPageFamily).length,
      pageFamiliesForSchemaVersion(baseline.schemaVersion).length,
    );
    assert.equal(
      scorecard.byIntent.category_definition.search.googleSearchConsole
        .windows[0].metrics.impressions,
      null,
    );
    assert.equal(
      scorecard.byPageFamily.homepage.search.googleSearchConsole
        .windows[0].metrics.indexedPages,
      null,
    );
    assert.equal(
      scorecard.referrals.byReferrerFamily.chatgpt.windows[0].metrics.sessions,
      null,
    );
  });

  it('shows how many reviewed queries were reported instead of a partial sum', () => {
    const notReported = 'Not reported by Search Console: below its privacy threshold or no impressions in this window.';
    const measured = structuredClone(baseline);
    measured.search.googleSearchConsole = {
      status: 'partial',
      property: null,
      reason: 'Query rows come from one lookup per reviewed query.',
      windows: [
        {
          label: '28d',
          startDate: '2026-06-30',
          endDate: '2026-07-27',
          metrics: {
            indexedPages: null, impressions: 900, clicks: 90, ctr: 0.1, averagePosition: 5,
          },
        },
      ],
      queryRows: [
        {
          windowLabel: '28d',
          queryId: 'q01',
          metrics: {
            impressions: 100, clicks: 10, ctr: 0.1, averagePosition: 8,
          },
        },
        {
          windowLabel: '28d',
          queryId: 'q02',
          metrics: {
            impressions: null, clicks: null, ctr: null, averagePosition: null,
          },
          reason: notReported,
        },
      ],
      pageFamilyRows: [],
    };

    const scorecard = buildScorecard(querySet, measured);
    const [intentWindow] = scorecard.byIntent.category_definition.search
      .googleSearchConsole.windows;
    // One unreported query makes the intent sum unknown, not smaller.
    assert.deepEqual(intentWindow.metrics, {
      indexedPages: null, impressions: null, clicks: null, ctr: null, averagePosition: null,
    });
    assert.deepEqual(intentWindow.queryCoverage, { queries: 5, rows: 2, reported: 1 });

    const markdown = formatScorecardMarkdown(scorecard);
    assert.match(markdown, /\| Category \/ definition \| 5 \| 28d: 1 of 5 queries reported \|/);
    assert.match(markdown, /## Reviewed query performance/);
    assert.match(markdown, /\| q01 \| best real-time global intelligence dashboard for geopolitical risk monitoring \| Category \/ definition \| 100 imp \/ 10 clicks \/ 10% \/ pos 8 \|/);
    assert.match(markdown, new RegExp(`\\| q02 \\| [^|]+ \\| Category / definition \\| ${RegExp.escape(notReported)} \\|`));
    assert.match(markdown, /\| q03 \| [^|]+ \| Category \/ definition \| No row \|/);

    // A provider can report traffic without a position; the query was still reported.
    const noPosition = structuredClone(measured);
    noPosition.search.googleSearchConsole.queryRows.push({
      windowLabel: '28d',
      queryId: 'q03',
      metrics: {
        impressions: 20, clicks: 1, ctr: 0.05, averagePosition: null,
      },
    });
    assert.deepEqual(
      buildScorecard(querySet, noPosition).byIntent.category_definition.search
        .googleSearchConsole.windows[0].queryCoverage,
      { queries: 5, rows: 3, reported: 2 },
    );

    const unexplained = structuredClone(measured);
    delete unexplained.search.googleSearchConsole.queryRows[1].reason;
    assert.throws(
      () => buildScorecard(querySet, unexplained),
      /queryRows\[1\] has no metrics and must carry a reason/,
    );
  });

  it('aggregates supported query, page-family, and referral outcome rows', () => {
    const measured = structuredClone(baseline);
    measured.search.googleSearchConsole = {
      status: 'available',
      property: null,
      reason: null,
      windows: [
        {
          label: '28d',
          startDate: '2026-06-30',
          endDate: '2026-07-27',
          metrics: {
            indexedPages: 12,
            impressions: 150,
            clicks: 15,
            ctr: 0.1,
            averagePosition: 9.3333,
          },
        },
      ],
      queryRows: [
        {
          windowLabel: '28d',
          queryId: 'q01',
          metrics: {
            impressions: 100,
            clicks: 10,
            ctr: 0.1,
            averagePosition: 8,
          },
        },
        {
          windowLabel: '28d',
          queryId: 'q02',
          metrics: {
            impressions: 50,
            clicks: 5,
            ctr: 0.1,
            averagePosition: 12,
          },
        },
      ],
      pageFamilyRows: [
        {
          windowLabel: '28d',
          pageFamily: 'homepage',
          metrics: {
            indexedPages: 3,
            impressions: 100,
            clicks: 10,
            ctr: 0.1,
            averagePosition: 8,
          },
        },
      ],
    };
    measured.referrals = {
      ...measured.referrals,
      status: 'available',
      property: null,
      reason: null,
      windows: [
        {
          label: '28d',
          startDate: '2026-06-30',
          endDate: '2026-07-27',
          metrics: {
            sessions: 12,
            dashboardLaunches: 4,
            pricingViews: 3,
            signUps: 2,
            proConversions: 1,
            activations: 1,
            apiActions: 1,
            mcpActions: 1,
          },
        },
      ],
      segments: [
        {
          windowLabel: '28d',
          referrerFamily: 'chatgpt',
          landingPageFamily: 'homepage',
          metrics: {
            sessions: 8,
            dashboardLaunches: 4,
            pricingViews: 2,
            signUps: 1,
            proConversions: 1,
            activations: 1,
            apiActions: 0,
            mcpActions: 0,
          },
        },
        {
          windowLabel: '28d',
          referrerFamily: 'perplexity',
          landingPageFamily: 'homepage',
          metrics: {
            sessions: 4,
            dashboardLaunches: 0,
            pricingViews: 1,
            signUps: 1,
            proConversions: 0,
            activations: 0,
            apiActions: 1,
            mcpActions: 1,
          },
        },
      ],
    };

    const scorecard = buildScorecard(querySet, measured);
    const intentMetrics = scorecard.byIntent.category_definition.search
      .googleSearchConsole.windows[0].metrics;
    assert.deepEqual(intentMetrics, {
      indexedPages: null,
      impressions: 150,
      clicks: 15,
      ctr: 0.1,
      averagePosition: 9.3333,
    });
    assert.deepEqual(
      scorecard.byPageFamily.homepage.search.googleSearchConsole
        .windows[0].metrics,
      {
        indexedPages: 3,
        impressions: 100,
        clicks: 10,
        ctr: 0.1,
        averagePosition: 8,
      },
    );
    assert.equal(
      scorecard.referrals.byReferrerFamily.chatgpt.windows[0].metrics
        .proConversions,
      1,
    );
    assert.equal(
      scorecard.referrals.byPageFamily.homepage.windows[0].metrics.sessions,
      12,
    );
  });

  it('renders aggregate-only referral windows without fabricating family slices', () => {
    const measured = structuredClone(baseline);
    measured.referrals = {
      ...measured.referrals,
      status: 'available',
      reason: null,
      windows: [
        {
          label: '28d',
          startDate: '2026-06-30',
          endDate: '2026-07-27',
          metrics: {
            sessions: 100,
            dashboardLaunches: 20,
            pricingViews: 15,
            signUps: 5,
            proConversions: 2,
            activations: 1,
            apiActions: 3,
            mcpActions: 4,
          },
        },
        {
          label: '90d',
          startDate: '2026-04-29',
          endDate: '2026-07-27',
          metrics: {
            sessions: 300,
            dashboardLaunches: 50,
            pricingViews: 40,
            signUps: 15,
            proConversions: 6,
            activations: 4,
            apiActions: 8,
            mcpActions: 10,
          },
        },
      ],
      segments: [],
    };

    const scorecard = buildScorecard(querySet, measured);
    assert.equal(scorecard.referrals.windows[0].metrics.sessions, 100);
    assert.equal(
      scorecard.referrals.byReferrerFamily.chatgpt.windows[0].metrics.sessions,
      null,
    );
    assert.equal(
      scorecard.referrals.byPageFamily.homepage.windows[0].metrics.sessions,
      null,
    );

    const markdown = formatScorecardMarkdown(scorecard);
    assert.match(markdown, /Aggregate referral totals are shown by window/);
    assert.match(markdown, /\| 28d \| 100 \| 20 \| 15 \| 5 \| 2 \| 1 \| 3 \| 4 \|/);
    assert.match(markdown, /\| 90d \| 300 \| 50 \| 40 \| 15 \| 6 \| 4 \| 8 \| 10 \|/);
    assert.match(markdown, /\| ChatGPT \| Unavailable \| Unavailable \|/);
  });

  it('finds new/lost citations and meaningful search changes between periods', () => {
    const previousBaseline = structuredClone(baseline);
    previousBaseline.aiObservations.push({
      ...structuredClone(previousBaseline.aiObservations[0]),
      queryId: 'q21',
      platform: 'chatgpt_search',
      directCitation: false,
      citedUrls: [],
      summary: 'World Monitor was mentioned without a direct citation.',
    });
    const previous = buildScorecard(querySet, previousBaseline);
    const nextBaseline = structuredClone(baseline);
    nextBaseline.baselineId = '2026-08-27';
    nextBaseline.observedAt = '2026-08-27T12:00:00Z';
    nextBaseline.aiObservations[0].directCitation = false;
    nextBaseline.aiObservations[0].citedUrls = [];
    nextBaseline.aiObservations.push({
      ...structuredClone(nextBaseline.aiObservations[0]),
      queryId: 'q21',
      platform: 'chatgpt_search',
      directCitation: true,
      citedUrls: ['https://www.worldmonitor.app/pricing.md'],
    });
    nextBaseline.search.googleSearchConsole = {
      status: 'available',
      property: null,
      reason: null,
      windows: [
        {
          label: '28d',
          startDate: '2026-07-31',
          endDate: '2026-08-27',
          metrics: {
            indexedPages: 210,
            impressions: 1500,
            clicks: 90,
            ctr: 0.06,
            averagePosition: 11.2,
          },
        },
      ],
      queryRows: [],
      pageFamilyRows: [],
    };
    const next = buildScorecard(querySet, nextBaseline);
    previous.search.googleSearchConsole = {
      status: 'available',
      property: null,
      reason: null,
      windows: [
        {
          label: '28d',
          startDate: '2026-06-30',
          endDate: '2026-07-27',
          metrics: {
            indexedPages: 220,
            impressions: 1000,
            clicks: 50,
            ctr: 0.05,
            averagePosition: 13.5,
          },
        },
      ],
    };
    previous.referrals = {
      ...previous.referrals,
      status: 'available',
      windows: [{
        label: '28d',
        startDate: '2026-06-30',
        endDate: '2026-07-27',
        metrics: {
          sessions: 20,
          dashboardLaunches: 5,
          pricingViews: 4,
          signUps: 2,
          proConversions: 1,
          apiActions: 1,
          mcpActions: 0,
        },
      }],
    };
    next.referrals = {
      ...next.referrals,
      status: 'available',
      windows: [{
        label: '28d',
        startDate: '2026-07-31',
        endDate: '2026-08-27',
        metrics: {
          sessions: 35,
          dashboardLaunches: 7,
          pricingViews: 6,
          signUps: 3,
          proConversions: 2,
          apiActions: 2,
          mcpActions: 1,
        },
      }],
    };

    const comparison = compareScorecards(previous, next);

    assert.deepEqual(
      comparison.newCitations.map(({ queryId, platform }) => ({ queryId, platform })),
      [{ queryId: 'q21', platform: 'chatgpt_search' }],
    );
    assert.deepEqual(
      comparison.lostCitations.map(({ queryId, platform }) => ({ queryId, platform })),
      [{ queryId: 'q01', platform: 'chatgpt_search' }],
    );
    assert.equal(comparison.search.googleSearchConsole.windowLabel, '28d');
    assert.equal(comparison.search.googleSearchConsole.metrics.impressions.absolute, 500);
    assert.equal(comparison.search.googleSearchConsole.metrics.impressions.relative, 0.5);
    assert.equal(comparison.search.googleSearchConsole.metrics.ctr.absolute, 0.01);
    assert.equal(comparison.search.googleSearchConsole.metrics.indexedPages.absolute, -10);
    assert.equal(comparison.referrals.windowLabel, '28d');
    assert.equal(comparison.referrals.metrics.sessions.absolute, 15);

    next.comparison = comparison;
    const markdown = formatScorecardMarkdown(next);
    assert.match(markdown, /Indexing regressions: googleSearchConsole \(28d\): 220 → 210/);
    assert.match(markdown, /Referral\/outcome movement: sessions \(28d\): 20 → 35/);
    assert.match(
      markdown,
      /periods 2026-06-30\.\.2026-07-27 → 2026-07-31\.\.2026-08-27/,
    );
  });

  it('separates declared corpus shrinkage from indexing regressions while still flagging surviving-URL losses', () => {
    const makeBaseline = ({ id, observedAt, startDate, endDate, indexedPages, declaredPages }) => {
      const copy = structuredClone(baseline);
      copy.baselineId = id;
      copy.observedAt = observedAt;
      copy.search.googleSearchConsole = {
        status: 'partial',
        property: null,
        reason: 'Window totals and complete inspection count.',
        windows: [{
          label: '28d',
          startDate,
          endDate,
          declaredPages,
          metrics: { indexedPages, impressions: 1000, clicks: 100, ctr: 0.1, averagePosition: 5 },
        }],
        queryRows: [],
        pageFamilyRows: [],
      };
      return copy;
    };

    const prev = buildScorecard(querySet, makeBaseline({
      id: '2026-12-08',
      observedAt: '2026-12-08T12:00:00Z',
      startDate: '2026-11-10',
      endDate: '2026-12-07',
      indexedPages: 954,
      declaredPages: 1087,
    }));
    const shrunkHealthy = buildScorecard(querySet, makeBaseline({
      id: '2026-12-15',
      observedAt: '2026-12-15T12:00:00Z',
      startDate: '2026-11-17',
      endDate: '2026-12-14',
      indexedPages: 785,
      declaredPages: 810,
    }));
    shrunkHealthy.comparison = compareScorecards(prev, shrunkHealthy);
    const healthyMd = formatScorecardMarkdown(shrunkHealthy);
    assert.match(
      healthyMd,
      /Meaningful search changes: googleSearchConsole\.indexedPages \(28d\): 954 → 785 \(-169; declared 1087 → 810, indexed share 87\.8% → 96\.9%\)/,
    );
    assert.match(
      healthyMd,
      /- Declared inventory changes: googleSearchConsole \(28d\): declared 1087 → 810 \(-277\), indexed 954 → 785 \(-169\), indexed share 87\.8% → 96\.9%/,
    );
    assert.match(healthyMd, /- Indexing regressions: none or unavailable/);

    const shrunkWithLoss = buildScorecard(querySet, makeBaseline({
      id: '2026-12-15',
      observedAt: '2026-12-15T12:00:00Z',
      startDate: '2026-11-17',
      endDate: '2026-12-14',
      indexedPages: 750,
      declaredPages: 1077,
    }));
    shrunkWithLoss.comparison = compareScorecards(prev, shrunkWithLoss);
    const lossMd = formatScorecardMarkdown(shrunkWithLoss);
    assert.match(
      lossMd,
      /- Indexing regressions: googleSearchConsole \(28d\): 954\/1087 \(87\.8%\) → 750\/1077 \(69\.6%\), at least 194 surviving URLs lost indexing/,
    );
  });

  it('does not turn sparse audit coverage into new or lost citations', () => {
    const previous = buildScorecard(querySet, baseline);
    const sparse = structuredClone(baseline);
    sparse.baselineId = '2026-08-03';
    sparse.observedAt = '2026-08-03T12:00:00Z';
    sparse.aiObservations = sparse.aiObservations.filter(
      ({ platform }) => platform !== 'chatgpt_search',
    );
    const current = buildScorecard(querySet, sparse);

    const comparison = compareScorecards(previous, current);

    assert.deepEqual(comparison.lostCitations, []);
    assert.deepEqual(comparison.newCitations, []);
    assert.deepEqual(
      comparison.noLongerObserved.map(({ queryId, platform }) => ({
        queryId,
        platform,
      })),
      [{ queryId: 'q01', platform: 'chatgpt_search' }],
    );
  });

  it('marks newly tracked surfaces not comparable across contract versions', () => {
    const previousBaseline = structuredClone(baseline);
    const previousOverview = previousBaseline.aiObservations.find(
      ({ platform }) => platform === 'google_ai',
    );
    previousOverview.directCitation = false;
    previousOverview.citedUrls = [];

    const currentBaseline = fiveSurfaceBaseline();
    currentBaseline.baselineId = '2026-08-27';
    currentBaseline.observedAt = '2026-08-27T12:00:00Z';
    const currentOverview = currentBaseline.aiObservations.find(
      ({ platform }) => platform === 'google_ai_overview',
    );
    currentBaseline.aiObservations.push({
      ...structuredClone(currentOverview),
      platform: 'google_ai_mode',
      summary: 'Google AI Mode directly cited World Monitor.',
    });

    const previous = buildScorecard(querySet, previousBaseline);
    const current = buildScorecard(querySet, currentBaseline);
    const comparison = compareScorecards(previous, current);

    assert.deepEqual(comparison.platformCoverage.previousOnly, []);
    assert.deepEqual(comparison.platformCoverage.currentOnly, ['google_ai_mode']);
    assert.deepEqual(
      comparison.newCitations.map(({ queryId, platform }) => ({ queryId, platform })),
      [{ queryId: 'q01', platform: 'google_ai_overview' }],
    );
    assert.deepEqual(comparison.newlyObserved, []);
    assert.deepEqual(
      comparison.notComparable.current.map(({ queryId, platform }) => ({ queryId, platform })),
      [{ queryId: 'q01', platform: 'google_ai_mode' }],
    );

    current.comparison = comparison;
    const markdown = formatScorecardMarkdown(current);
    assert.match(markdown, /Platform coverage changed/);
    assert.match(markdown, /current-only: Google AI Mode \(`google_ai_mode`\)/);
    assert.match(markdown, /Not comparable.*q01 on Google AI Mode/);
  });

  it('compares like-for-like AI Mode observations in five-surface cycles', () => {
    const previousBaseline = fiveSurfaceBaseline();
    previousBaseline.baselineId = '2026-08-01';
    previousBaseline.observedAt = '2026-08-01T12:00:00Z';
    const overview = previousBaseline.aiObservations.find(
      ({ platform }) => platform === 'google_ai_overview',
    );
    previousBaseline.aiObservations.push({
      ...structuredClone(overview),
      platform: 'google_ai_mode',
      directCitation: false,
      citedUrls: [],
      summary: 'Google AI Mode mentioned World Monitor without a direct citation.',
    });
    const currentBaseline = structuredClone(previousBaseline);
    currentBaseline.baselineId = '2026-08-27';
    currentBaseline.observedAt = '2026-08-27T12:00:00Z';
    const currentMode = currentBaseline.aiObservations.find(
      ({ platform }) => platform === 'google_ai_mode',
    );
    currentMode.directCitation = true;
    currentMode.citedUrls = ['https://www.worldmonitor.app/'];
    currentMode.summary = 'Google AI Mode directly cited World Monitor.';

    const comparison = compareScorecards(
      buildScorecard(querySet, previousBaseline),
      buildScorecard(querySet, currentBaseline),
    );

    assert.deepEqual(
      comparison.newCitations.map(({ queryId, platform }) => ({ queryId, platform })),
      [{ queryId: 'q01', platform: 'google_ai_mode' }],
    );
    assert.deepEqual(comparison.notComparable, { previous: [], current: [] });
  });

  it('compares finite metrics from partial provider exports', () => {
    const [previous, current] = buildComparableScorecards();
    previous.search.googleSearchConsole = {
      status: 'partial',
      reason: 'Indexation was not exported.',
      windows: [{
        label: '28d',
        startDate: '2026-06-30',
        endDate: '2026-07-27',
        metrics: {
          indexedPages: null,
          impressions: 100,
          clicks: 10,
          ctr: 0.1,
          averagePosition: 12,
        },
      }],
    };
    current.search.googleSearchConsole = {
      status: 'partial',
      reason: 'Indexation was not exported.',
      windows: [{
        label: '28d',
        startDate: '2026-07-31',
        endDate: '2026-08-27',
        metrics: {
          indexedPages: null,
          impressions: 250,
          clicks: 30,
          ctr: 0.12,
          averagePosition: 10,
        },
      }],
    };

    const comparison = compareScorecards(previous, current);

    assert.equal(comparison.search.googleSearchConsole.metrics.impressions.absolute, 150);
    assert.equal(comparison.search.googleSearchConsole.metrics.indexedPages, null);
  });

  it('compares and renders Bing AI Performance metrics only across advancing windows', () => {
    const [previous, current] = buildComparableScorecards();
    previous.search.bingWebmaster.aiPerformance = {
      status: 'partial',
      reason: 'Grounding phrase export is incomplete.',
      windows: [{
        label: '28d',
        startDate: '2026-06-30',
        endDate: '2026-07-27',
        metrics: { totalCitations: 20, averageCitedPages: 2 },
        groundingQueries: [],
        citedPages: [],
      }],
    };
    current.search.bingWebmaster.aiPerformance = {
      status: 'partial',
      reason: 'Grounding phrase export is incomplete.',
      windows: [{
        label: '28d',
        startDate: '2026-07-31',
        endDate: '2026-08-27',
        metrics: { totalCitations: 35, averageCitedPages: 3.5 },
        groundingQueries: [],
        citedPages: [],
      }],
    };

    const comparison = compareScorecards(previous, current);
    assert.equal(comparison.search.bingAiPerformance.windowLabel, '28d');
    assert.equal(comparison.search.bingAiPerformance.metrics.totalCitations.absolute, 15);
    assert.equal(comparison.search.bingAiPerformance.metrics.totalCitations.meaningful, true);
    assert.equal(comparison.search.bingAiPerformance.metrics.averageCitedPages.absolute, 1.5);
    current.comparison = comparison;
    const markdown = formatScorecardMarkdown(current);
    assert.match(markdown, /## Bing AI Performance/);
    assert.match(markdown, /Meaningful search changes: .*bingAiPerformance\.totalCitations/);
    assert.match(markdown, /\| 28d \| 35 \| 3\.5 \|/);
  });

  it('prefers the 28d window for comparisons regardless of authored window order', () => {
    const [previous, current] = buildComparableScorecards();
    const searchWindow = (label, startDate, endDate, impressions) => ({
      label,
      startDate,
      endDate,
      metrics: {
        indexedPages: null,
        impressions,
        clicks: 10,
        ctr: 0.1,
        averagePosition: 12,
      },
    });
    previous.search.googleSearchConsole = {
      status: 'partial',
      reason: 'Only aggregate exports were available.',
      windows: [
        searchWindow('90d', '2026-04-29', '2026-07-27', 900),
        searchWindow('28d', '2026-06-30', '2026-07-27', 100),
      ],
    };
    current.search.googleSearchConsole = {
      status: 'partial',
      reason: 'Only aggregate exports were available.',
      windows: [
        searchWindow('28d', '2026-07-31', '2026-08-27', 250),
        searchWindow('90d', '2026-05-30', '2026-08-27', 2000),
      ],
    };

    const comparison = compareScorecards(previous, current);
    const compared = comparison.search.googleSearchConsole;

    assert.equal(compared.windowLabel, '28d');
    assert.equal(compared.metrics.impressions.before, 100);
    assert.equal(compared.metrics.impressions.after, 250);

    current.comparison = comparison;
    const markdown = formatScorecardMarkdown(current);
    assert.match(markdown, /googleSearchConsole\.impressions \(28d\): 100 → 250/);
  });

  it('classifies meaningful changes via the relative arm and guards before=0 ratios', () => {
    const [previous, current] = buildComparableScorecards();
    const referralWindow = (startDate, endDate, metrics) => ({
      label: '28d',
      startDate,
      endDate,
      metrics,
    });
    previous.referrals = {
      ...previous.referrals,
      status: 'available',
      windows: [referralWindow('2026-06-30', '2026-07-27', {
        sessions: 50,
        dashboardLaunches: 5,
        pricingViews: 4,
        signUps: 2,
        proConversions: 1,
        apiActions: 1,
        mcpActions: 0,
      })],
    };
    current.referrals = {
      ...current.referrals,
      status: 'available',
      windows: [referralWindow('2026-07-31', '2026-08-27', {
        sessions: 59,
        dashboardLaunches: 5,
        pricingViews: 4,
        signUps: 2,
        proConversions: 1,
        apiActions: 1,
        mcpActions: 1,
      })],
    };

    const { metrics } = compareScorecards(previous, current).referrals;

    assert.equal(metrics.sessions.absolute, 9);
    assert.equal(metrics.sessions.relative, 0.18);
    assert.equal(metrics.sessions.meaningful, true);
    assert.equal(metrics.mcpActions.relative, null);
    assert.equal(metrics.mcpActions.meaningful, true);
    assert.equal(metrics.dashboardLaunches.meaningful, false);
  });

  it('escapes markdown-significant characters in cited URLs and summaries', () => {
    const hostile = structuredClone(baseline);
    const observation = hostile.aiObservations[0];
    observation.citedUrls = ['https://www.worldmonitor.app/report(2026)?q=a|b'];
    observation.directCitation = true;
    observation.accuracy = 'mixed';
    observation.summary = 'Line one\nwith | pipe';

    const markdown = formatScorecardMarkdown(buildScorecard(querySet, hostile));

    assert.ok(
      markdown.includes('[link](https://www.worldmonitor.app/report%282026%29?q=a\\|b)'),
      'cited URL must be rendered with encoded parentheses and escaped pipe',
    );
    assert.ok(markdown.includes('Line one with \\| pipe'));
    assert.doesNotMatch(markdown, /report\(2026\)/);
  });

  it('does not compare provider metrics for disjoint window labels', () => {
    const [previous, current] = buildComparableScorecards();
    previous.search.googleSearchConsole = {
      status: 'partial',
      reason: 'Only a 28-day export was available.',
      windows: [{
        label: '28d',
        metrics: {
          indexedPages: null,
          impressions: 100,
          clicks: 10,
          ctr: 0.1,
          averagePosition: 12,
        },
      }],
    };
    current.search.googleSearchConsole = {
      status: 'partial',
      reason: 'Only a 7-day export was available.',
      windows: [{
        label: '7d',
        metrics: {
          indexedPages: null,
          impressions: 250,
          clicks: 30,
          ctr: 0.12,
          averagePosition: 10,
        },
      }],
    };

    const comparison = compareScorecards(previous, current);

    assert.equal(comparison.search.googleSearchConsole, null);
  });

  it('rejects provider comparisons whose reporting windows do not advance', () => {
    const [previous, current] = buildComparableScorecards();
    const searchWindow = (startDate, endDate, impressions) => ({
      label: '28d',
      startDate,
      endDate,
      metrics: {
        indexedPages: 10,
        impressions,
        clicks: 10,
        ctr: 0.1,
        averagePosition: 5,
      },
    });
    previous.search.googleSearchConsole = {
      status: 'available',
      windows: [searchWindow('2026-06-30', '2026-07-27', 100)],
    };
    current.search.googleSearchConsole = {
      status: 'available',
      windows: [searchWindow('2026-05-01', '2026-05-28', 200)],
    };

    assert.throws(
      () => compareScorecards(previous, current),
      /googleSearchConsole current 28d window must advance beyond the previous window/,
    );

    current.search.googleSearchConsole.windows = [
      searchWindow('2026-06-30', '2026-07-27', 200),
    ];
    assert.throws(
      () => compareScorecards(previous, current),
      /googleSearchConsole current 28d window must advance beyond the previous window/,
    );
  });

  it('rejects reversed or incompatible scorecard comparisons', () => {
    const [previous, current] = buildComparableScorecards();
    current.generatedAt = previous.generatedAt;
    assert.throws(
      () => compareScorecards(previous, current),
      /current scorecard must be newer than previous scorecard/,
    );

    current.generatedAt = '2026-08-27T12:00:00Z';
    current.collectionContext.geography = 'United States';
    assert.throws(
      () => compareScorecards(previous, current),
      /collectionContext.geography must match/,
    );

    current.collectionContext.geography = previous.collectionContext.geography;
    current.querySetId = 'different-query-set';
    assert.throws(
      () => compareScorecards(previous, current),
      /querySetId must match/,
    );

    current.querySetId = previous.querySetId;
    current.querySetDigest = 'sha256:changed-query-contract';
    assert.throws(
      () => compareScorecards(previous, current),
      /querySetDigest must match/,
    );
  });

  it('does not classify citation changes across different observation contexts', () => {
    const previousBaseline = structuredClone(baseline);
    previousBaseline.aiObservations[0].directCitation = false;
    previousBaseline.aiObservations[0].citedUrls = ['https://example.com/source'];
    const currentBaseline = structuredClone(baseline);
    currentBaseline.baselineId = '2026-08-27';
    currentBaseline.observedAt = '2026-08-27T12:00:00Z';
    currentBaseline.aiObservations[0].signedInState = 'signed-in';

    const comparison = compareScorecards(
      buildScorecard(querySet, previousBaseline),
      buildScorecard(querySet, currentBaseline),
    );

    assert.deepEqual(comparison.newCitations, []);
    assert.deepEqual(comparison.lostCitations, []);
    assert.equal(comparison.newlyObserved[0].signedInState, 'signed-in');
    assert.equal(comparison.noLongerObserved[0].signedInState, 'signed-out');
  });

  it('renders availability, reproducibility, risks, and the top-five work queue', () => {
    const markdown = formatScorecardMarkdown(buildScorecard(querySet, baseline));

    assert.match(markdown, /Google Search Console \\| Unavailable/);
    assert.match(markdown, /Perplexity \\| Mention \\| No direct citation/);
    assert.match(markdown, /France/);
    assert.match(markdown, /signed-out/);
    assert.match(markdown, /signed-in/);
    assert.match(markdown, /\| Query \| Platform \| Observed at \(UTC\) \| Context \|/);
    assert.match(
      markdown,
      /\| q01 \| ChatGPT Search \| 2026-07-27T17:10:00Z \| France \/ en \/ signed-out \|/,
    );
    assert.match(markdown, /## Top five opportunities/);
    assert.doesNotMatch(markdown, /0 impressions/);
  });

  it('reproduces the committed scorecard from a clean output path', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'seo-scorecard-'));
    const output = join(directory, 'scorecard.md');
    try {
      await runCli([
        '--queries',
        'docs/research/seo-ai-visibility/query-sets/seo-ai-visibility-v1.json',
        '--baseline',
        'docs/research/seo-ai-visibility/baselines/2026-07-27.json',
        '--output',
        output,
      ]);
      const generated = readFileSync(output, 'utf8');
      const committed = readFileSync(
        new URL(
          '../docs/research/seo-ai-visibility/scorecards/2026-07-27.md',
          import.meta.url,
        ),
        'utf8',
      );
      assert.equal(generated, committed);
      await runCli([
        '--queries',
        'docs/research/seo-ai-visibility/query-sets/seo-ai-visibility-v1.json',
        '--baseline',
        'docs/research/seo-ai-visibility/baselines/2026-07-27.json',
        '--output',
        output,
        '--check',
      ]);
      writeFileSync(output, 'stale scorecard\n');
      await assert.rejects(
        runCli([
          '--queries',
          'docs/research/seo-ai-visibility/query-sets/seo-ai-visibility-v1.json',
          '--baseline',
          'docs/research/seo-ai-visibility/baselines/2026-07-27.json',
          '--output',
          output,
          '--check',
        ]),
        /is stale/,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('CLI argument validation', () => {
  it('rejects malformed invocations before reading any input', async () => {
    await assert.rejects(runCli(['--bogus']), /unknown argument --bogus/);
    await assert.rejects(runCli(['--queries']), /--queries requires a value/);
    await assert.rejects(runCli(['--baseline', 'b.json']), /--queries is required/);
    await assert.rejects(runCli(['--queries', 'q.json']), /--baseline is required/);
    await assert.rejects(
      runCli(['--queries', 'q.json', '--baseline', 'b.json', '--check']),
      /--check requires --output/,
    );
  });
});
