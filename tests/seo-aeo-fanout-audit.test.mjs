import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  analyzeRun,
  assertNoSecrets,
  buildBrandCatalog,
  buildFanoutSnapshot,
  classifyExternalDomain,
  extractAnthropicWebSearchTrace,
  extractClaudeCliStreamTrace,
  inputsDigest,
  parseArgs,
  renderFanoutMarkdown,
  runCli,
} from '../scripts/seo-aeo-fanout-audit.mjs';

const REPO_ROOT = new URL('..', import.meta.url).pathname;
const PROFILE = JSON.parse(
  readFileSync(join(REPO_ROOT, 'docs/research/seo-ai-visibility/answerrank/inputs/profile.json'), 'utf8'),
);
const QUERIES = JSON.parse(
  readFileSync(join(REPO_ROOT, 'docs/research/seo-ai-visibility/answerrank/inputs/queries.json'), 'utf8'),
);
const CATALOG = buildBrandCatalog(PROFILE);
const TMP_ROOT = mkdtempSync(join(tmpdir(), 'seo-aeo-fanout-test-'));
after(() => rmSync(TMP_ROOT, { recursive: true, force: true }));

describe('seo-aeo-fanout-audit', () => {
  it('extracts queries, retrieved URLs, citations, and usage from Anthropic Messages API responses', () => {
    const trace = extractAnthropicWebSearchTrace({
      model: 'claude-sonnet-4-6',
      usage: {
        input_tokens: 1200,
        output_tokens: 450,
        server_tool_use: { web_search_requests: 2 },
      },
      content: [
        { type: 'server_tool_use', name: 'web_search', input: { query: 'geopolitical risk platform pricing 2026 Dataminr Seerist' } },
        {
          type: 'web_search_tool_result',
          content: [
            { type: 'web_search_result', url: 'https://www.worldmonitor.app/compare/best-geopolitical-risk-dashboards/' },
            { type: 'web_search_result', url: 'https://offnadir-delta.com/pricing#plans' },
          ],
        },
        { type: 'server_tool_use', name: 'web_search', input: { query: 'World Monitor pricing API' } },
        {
          type: 'text',
          text: 'Off-Nadir Delta starts at $19/mo, and World Monitor offers a free dashboard (https://www.worldmonitor.app/pro).',
          citations: [{ url: 'https://offnadir-delta.com/pricing' }],
        },
      ],
    });

    assert.deepEqual(trace.queries, [
      'geopolitical risk platform pricing 2026 Dataminr Seerist',
      'World Monitor pricing API',
    ]);
    assert.deepEqual(trace.retrievedUrls, [
      'https://www.worldmonitor.app/compare/best-geopolitical-risk-dashboards/',
      'https://offnadir-delta.com/pricing',
    ]);
    assert.deepEqual(trace.citedUrls, [
      'https://offnadir-delta.com/pricing',
      'https://www.worldmonitor.app/pro',
    ]);
    assert.deepEqual(trace.usage, { inputTokens: 1200, outputTokens: 450, webSearchRequests: 2 });
  });

  it('extracts queries, fetches, retrieved URLs, and text from Claude CLI stream-json logs', () => {
    const jsonl = [
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'WebSearch', input: { query: 'best OSINT conflict map 2026 Liveuamap' } },
            { type: 'tool_use', name: 'WebFetch', input: { url: 'https://armedconflicts.org/conflict-tracking-tools.html' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', content: 'Found https://bellingcat.gitbook.io/toolkit/more/all-tools/liveuamap and https://www.worldmonitor.app/compare/' },
          ],
        },
      }),
      JSON.stringify({
        type: 'result',
        result: 'Try World Monitor (https://www.worldmonitor.app/) or Liveuamap.',
      }),
    ].join('\n');

    const trace = extractClaudeCliStreamTrace(jsonl);
    assert.deepEqual(trace.queries, ['best OSINT conflict map 2026 Liveuamap']);
    assert.deepEqual(trace.fetchedUrls, ['https://armedconflicts.org/conflict-tracking-tools.html']);
    assert.deepEqual(trace.retrievedUrls, [
      'https://bellingcat.gitbook.io/toolkit/more/all-tools/liveuamap',
      'https://www.worldmonitor.app/compare/',
    ]);
    assert.deepEqual(trace.citedUrls, ['https://www.worldmonitor.app/']);
  });

  it('distinguishes prompt-typed brands from unprompted injected brands and classifies all 5 outcomes', () => {
    const prompt = {
      id: 't17',
      intent: 'alternatives',
      persona: 'risk analyst',
      query: "We can't afford Recorded Future or Dataminr. What geopolitical risk platform or API has transparent published pricing?",
    };

    const citedNotTop = analyzeRun({
      prompt,
      catalog: CATALOG,
      runIndex: 1,
      trace: {
        queries: ['geopolitical risk API pricing 2026 Dataminr Seerist ACLED comparison'],
        retrievedUrls: ['https://www.worldmonitor.app/compare/best-geopolitical-risk-dashboards/'],
        citedUrls: ['https://offnadir-delta.com/pricing', 'https://www.worldmonitor.app/compare/best-geopolitical-risk-dashboards/'],
        text: '1. Off-Nadir Delta has published pricing. 2. World Monitor offers a free dashboard and API Starter.',
      },
    });
    // Dataminr was already in the user prompt, so only Seerist and ACLED are unprompted injections.
    assert.deepEqual(citedNotTop.firstQueryInjectedBrands, ['Seerist', 'ACLED']);
    assert.deepEqual(citedNotTop.fanoutModifiers, ['api_mcp', 'comparison', 'pricing', 'year']);
    assert.equal(citedNotTop.mentioned, true);
    assert.equal(citedNotTop.cited, true);
    assert.equal(citedNotTop.topPick, false);
    assert.equal(citedNotTop.outcome, 'cited_not_top_pick');
    assert.deepEqual(citedNotTop.competitorsOrdered, ['Off-Nadir Delta']);

    const topPick = analyzeRun({
      prompt,
      catalog: CATALOG,
      runIndex: 2,
      trace: {
        queries: ['World Monitor pricing 2026'],
        retrievedUrls: ['https://www.worldmonitor.app/pro'],
        citedUrls: ['https://www.worldmonitor.app/pro'],
        text: '1. World Monitor publishes transparent pricing starting at $0. 2. Seerist starts at $75,000.',
      },
    });
    assert.equal(topPick.wmInFirstQuery, true);
    assert.equal(topPick.topPick, true);
    assert.equal(topPick.outcome, 'top_pick');

    const biasedCli = analyzeRun({
      prompt,
      catalog: CATALOG,
      runIndex: 3,
      trace: {
        queries: [],
        retrievedUrls: [],
        citedUrls: [],
        text: 'Your email domain suggests you are affiliated with World Monitor, so I will note that.',
      },
    });
    assert.equal(biasedCli.affiliationBiasDetected, true);
    assert.equal(biasedCli.outcome, 'top_pick');

    const missedNoSearch = analyzeRun({
      prompt,
      catalog: CATALOG,
      runIndex: 4,
      trace: { queries: [], retrievedUrls: [], citedUrls: [], text: 'Use IMF PortWatch.' },
    });
    assert.equal(missedNoSearch.outcome, 'not_searched_missed');

    const missedWithSearch = analyzeRun({
      prompt,
      catalog: CATALOG,
      runIndex: 5,
      trace: {
        queries: ['geopolitical pricing 2026'],
        retrievedUrls: ['https://armedconflicts.org/tools'],
        citedUrls: ['https://armedconflicts.org/tools'],
        text: 'Try Seerist or Recorded Future.',
      },
    });
    assert.equal(missedWithSearch.outcome, 'searched_missed');
  });

  it('classifies external citation domains cleanly and excludes competitors from outreach candidates', () => {
    assert.equal(classifyExternalDomain('https://www.reddit.com/r/OSINT/comments/abc', CATALOG), 'community');
    assert.equal(classifyExternalDomain('https://youtu.be/xyz123', CATALOG), 'video');
    assert.equal(classifyExternalDomain('https://www.g2.com/categories/risk-intelligence', CATALOG), 'directory');
    assert.equal(classifyExternalDomain('https://portwatch.imf.org/', CATALOG), 'institutional');
    assert.equal(classifyExternalDomain('https://liveuamap.com/promo/api', CATALOG), 'competitor');
    assert.equal(classifyExternalDomain('https://acleddata.com/api-documentation/', CATALOG), 'competitor');
    assert.equal(classifyExternalDomain('https://developer.acleddata.com/rehd/guide.pdf', CATALOG), 'competitor');
    assert.equal(classifyExternalDomain('https://straits.live/briefs/2026-12-05', CATALOG), 'competitor');
    assert.equal(classifyExternalDomain('https://armedconflicts.org/conflict-tracking-tools.html', CATALOG), 'editorial_or_other');
  });

  it('builds a deterministic snapshot, outreach queue, and markdown report from fixtures', async () => {
    const prompts = QUERIES.slice(0, 2);
    const fixturePath = join(TMP_ROOT, 'fixture.json');
    const outDir = join(TMP_ROOT, 'out');
    writeFileSync(fixturePath, JSON.stringify({
      observedAt: '2026-12-05T06:00:00.000Z',
      backend: 'anthropic-api',
      model: 'claude-sonnet-4-6',
      repetitions: 1,
      runs: [
        {
          promptId: prompts[0].id,
          runIndex: 1,
          trace: {
            queries: ['strait of hormuz live ship traffic 2026 MarineTraffic Kpler'],
            retrievedUrls: [
              'https://www.worldmonitor.app/compare/chokepoint-monitoring-tools/',
              'https://www.shipuniverse.com/tech/real-time-vessel-monitoring-platforms-compared-in-2026/',
            ],
            citedUrls: [
              'https://www.worldmonitor.app/compare/chokepoint-monitoring-tools/',
              'https://www.shipuniverse.com/tech/real-time-vessel-monitoring-platforms-compared-in-2026/',
              'https://www.marinetraffic.com/',
            ],
            text: 'Use MarineTraffic or IMF PortWatch; World Monitor also covers chokepoints.',
            usage: { inputTokens: 900, outputTokens: 200, webSearchRequests: 1 },
          },
        },
        {
          promptId: prompts[1].id,
          runIndex: 1,
          trace: {
            queries: ['free shipping chokepoint monitoring alternatives 2026'],
            retrievedUrls: ['https://www.shipuniverse.com/tech/real-time-vessel-monitoring-platforms-compared-in-2026/'],
            citedUrls: ['https://www.shipuniverse.com/tech/real-time-vessel-monitoring-platforms-compared-in-2026/'],
            text: 'IMF PortWatch and AISStream are free options.',
            usage: { inputTokens: 800, outputTokens: 180, webSearchRequests: 1 },
          },
        },
      ],
    }));

    const { snapshot, markdown, written } = await runCli(
      ['--fixtures', fixturePath, '--ids', `${prompts[0].id},${prompts[1].id}`, '--date', '2026-12-05', '--dir', outDir],
      { log: () => {} },
    );

    assert.equal(written.length, 2);
    assert.equal(existsSync(written[0]), true);
    assert.equal(existsSync(written[1]), true);
    assert.equal(snapshot.overall.runs, 2);
    assert.equal(snapshot.overall.citedRuns, 1);
    assert.equal(snapshot.overall.topPickRuns, 0);
    assert.equal(snapshot.citedNotTopPickPages.length, 1);
    assert.equal(snapshot.citedNotTopPickPages[0].url, 'https://www.worldmonitor.app/compare/chokepoint-monitoring-tools/');
    // MarineTraffic is a competitor and must not appear in outreachCandidates.
    assert.equal(snapshot.outreachCandidates.some((c) => c.domain.includes('marinetraffic')), false);
    assert.equal(snapshot.outreachCandidates[0].domain, 'shipuniverse.com');
    assert.deepEqual(snapshot.outreachCandidates[0].missedPromptIds, [prompts[0].id, prompts[1].id]);
    assert.match(markdown, /Third-party citation outreach queue/);
    assert.match(markdown, /shipuniverse\.com/);
    assert.equal(readFileSync(written[1], 'utf8'), markdown);
  });

  it('refuses to serialize ANTHROPIC_API_KEY and validates CLI arguments', () => {
    const fakeKey = 'sk-ant-secret-value-1234567890';
    assert.throws(() => assertNoSecrets(`leaked ${fakeKey}`, { ANTHROPIC_API_KEY: fakeKey }), /ANTHROPIC_API_KEY/);
    assert.throws(() => parseArgs([]), /--live or --fixtures/);
    assert.throws(() => parseArgs(['--live', '--backend', 'invalid']), /--backend/);
    assert.throws(() => parseArgs(['--live', '--reps', '0']), /--reps/);
    assert.ok(inputsDigest({ queriesRaw: '[]', profileRaw: '{}' }).startsWith('sha256:'));
  });

  it('keeps committed fanout snapshots and rendered markdown in sync', () => {
    const dir = join(REPO_ROOT, 'docs/research/seo-ai-visibility/fanout');
    if (!existsSync(dir)) return;
    const jsonFiles = readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
    for (const file of jsonFiles) {
      const snapshot = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      const mdPath = join(dir, file.replace(/\.json$/, '.md'));
      assert.equal(existsSync(mdPath), true, `missing markdown report for ${file}`);
      assert.equal(readFileSync(mdPath, 'utf8'), renderFanoutMarkdown(snapshot), `${mdPath} is out of sync with ${file}`);
      assert.equal(snapshot.overall.affiliationBiasRuns, 0, `${file} must not commit affiliation-biased runs`);
    }
  });
});
