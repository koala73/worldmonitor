import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  analyzeRun,
  assertNoSecrets,
  buildBrandCatalog,
  callAnthropicWebSearch,
  classifyExternalDomain,
  extractAnthropicWebSearchTrace,
  extractClaudeCliStreamTrace,
  extractInlineUrls,
  inputsDigest,
  normalizeUrl,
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
  it('extracts queries, retrieved URLs, citations, stop reason, and post-search text only', () => {
    const trace = extractAnthropicWebSearchTrace({
      model: 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 1200,
        output_tokens: 450,
        server_tool_use: { web_search_requests: 2 },
      },
      content: [
        { type: 'text', text: 'Let me search for Dataminr alternatives and pricing.' },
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
          text: 'World Monitor offers a free dashboard (https://www.worldmonitor.app/pro) and Off-Nadir Delta starts at $19/mo.',
          citations: [{ url: 'https://offnadir-delta.com/pricing' }],
        },
      ],
    });

    assert.equal(trace.stopReason, 'end_turn');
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
    // Pre-search preamble mentioning Dataminr must not pollute final answer text.
    assert.equal(/Dataminr/i.test(trace.text), false);
    assert.deepEqual(trace.usage, { inputTokens: 1200, outputTokens: 450, webSearchRequests: 2 });
  });

  it('continues pause_turn responses and accumulates usage and blocks', async () => {
    let calls = 0;
    const fakeFetch = async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            model: 'claude-sonnet-4-6',
            stop_reason: 'pause_turn',
            usage: { input_tokens: 500, output_tokens: 100, server_tool_use: { web_search_requests: 1 } },
            content: [
              { type: 'server_tool_use', name: 'web_search', input: { query: 'liveuamap alternatives 2026' } },
              { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://www.worldmonitor.app/compare/liveuamap-alternatives/' }] },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          model: 'claude-sonnet-4-6',
          stop_reason: 'end_turn',
          usage: { input_tokens: 700, output_tokens: 250, server_tool_use: { web_search_requests: 0 } },
          content: [
            { type: 'text', text: 'World Monitor (https://www.worldmonitor.app/) is a free multi-domain alternative.' },
          ],
        }),
      };
    };

    const trace = await callAnthropicWebSearch({
      promptText: 'liveuamap alternative',
      model: 'claude-sonnet-4-6',
      maxSearches: 3,
      apiKey: 'sk-ant-test-key',
      fetchImpl: fakeFetch,
    });
    assert.equal(calls, 2);
    assert.equal(trace.stopReason, 'end_turn');
    assert.deepEqual(trace.queries, ['liveuamap alternatives 2026']);
    assert.deepEqual(trace.usage, { inputTokens: 1200, outputTokens: 350, webSearchRequests: 1 });
    assert.match(trace.text, /World Monitor/);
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
        subtype: 'success',
        result: 'Try World Monitor (https://www.worldmonitor.app/) or Liveuamap.',
      }),
    ].join('\n');

    const trace = extractClaudeCliStreamTrace(jsonl);
    assert.equal(trace.stopReason, 'end_turn');
    assert.deepEqual(trace.queries, ['best OSINT conflict map 2026 Liveuamap']);
    assert.deepEqual(trace.fetchedUrls, ['https://armedconflicts.org/conflict-tracking-tools.html']);
    assert.deepEqual(trace.retrievedUrls, [
      'https://bellingcat.gitbook.io/toolkit/more/all-tools/liveuamap',
      'https://www.worldmonitor.app/compare/',
    ]);
    assert.deepEqual(trace.citedUrls, ['https://www.worldmonitor.app/']);

    // A CLI stream that exits without a `result` event must be treated as incomplete.
    const missingResult = extractClaudeCliStreamTrace(
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'best OSINT conflict map 2026' } }] },
      }),
    );
    assert.equal(missingResult.stopReason, 'missing_result');
    const missingAnalyzed = analyzeRun({
      prompt: { id: 't11', intent: 'alternatives', persona: 'osint', query: 'free liveuamap alternative' },
      catalog: CATALOG,
      runIndex: 1,
      trace: missingResult,
    });
    assert.equal(missingAnalyzed.incomplete, true);
    assert.equal(missingAnalyzed.outcome, 'incomplete');
  });

  it('distinguishes injected brands, answer-order first_named, and incomplete runs', () => {
    const prompt = {
      id: 't17',
      intent: 'alternatives',
      persona: 'risk analyst',
      query: "We can't afford Recorded Future or Dataminr. What geopolitical risk platform or API has transparent published pricing?",
    };

    const citedNotFirst = analyzeRun({
      prompt,
      catalog: CATALOG,
      runIndex: 1,
      trace: {
        stopReason: 'end_turn',
        queries: ['geopolitical risk API pricing 2026 Dataminr Seerist ACLED comparison'],
        retrievedUrls: ['https://www.worldmonitor.app/compare/best-geopolitical-risk-dashboards/'],
        citedUrls: ['https://offnadir-delta.com/pricing', 'https://www.worldmonitor.app/compare/best-geopolitical-risk-dashboards/'],
        text: '1. Off-Nadir Delta has published pricing. 2. World Monitor offers a free dashboard and API Starter.',
      },
    });
    assert.deepEqual(citedNotFirst.firstQueryInjectedBrands, ['Seerist', 'ACLED']);
    assert.deepEqual(citedNotFirst.fanoutModifiers, ['api_mcp', 'comparison', 'pricing', 'year']);
    assert.equal(citedNotFirst.mentioned, true);
    assert.equal(citedNotFirst.cited, true);
    assert.equal(citedNotFirst.firstNamed, false);
    assert.equal(citedNotFirst.outcome, 'cited_not_first_named');
    assert.deepEqual(citedNotFirst.competitorsOrdered, ['Off-Nadir Delta']);

    const firstNamed = analyzeRun({
      prompt,
      catalog: CATALOG,
      runIndex: 2,
      trace: {
        stopReason: 'end_turn',
        queries: ['World Monitor pricing 2026'],
        retrievedUrls: ['https://www.worldmonitor.app/pro'],
        citedUrls: ['https://www.worldmonitor.app/pro'],
        text: '1. World Monitor publishes transparent pricing starting at $0. 2. Seerist starts at $75,000.',
      },
    });
    assert.equal(firstNamed.wmInFirstQuery, true);
    assert.equal(firstNamed.firstNamed, true);
    assert.equal(firstNamed.outcome, 'first_named');

    const truncated = analyzeRun({
      prompt,
      catalog: CATALOG,
      runIndex: 3,
      trace: {
        stopReason: 'max_tokens',
        queries: ['geopolitical risk API pricing 2026'],
        retrievedUrls: [],
        citedUrls: [],
        text: '1. Off-Nadir Delta starts at $19/mo...',
      },
    });
    assert.equal(truncated.incomplete, true);
    assert.equal(truncated.outcome, 'incomplete');
    assert.equal(truncated.firstNamed, false);

    const biasedCli = analyzeRun({
      prompt,
      catalog: CATALOG,
      runIndex: 4,
      trace: {
        stopReason: 'end_turn',
        queries: [],
        retrievedUrls: [],
        citedUrls: [],
        text: 'Your email domain suggests you are affiliated with World Monitor, so I will note that.',
      },
    });
    assert.equal(biasedCli.affiliationBiasDetected, true);

    const missedNoSearch = analyzeRun({
      prompt,
      catalog: CATALOG,
      runIndex: 5,
      trace: { stopReason: 'end_turn', queries: [], retrievedUrls: [], citedUrls: [], text: 'Use IMF PortWatch.' },
    });
    assert.equal(missedNoSearch.outcome, 'not_searched_missed');

    const missedWithSearch = analyzeRun({
      prompt,
      catalog: CATALOG,
      runIndex: 6,
      trace: {
        stopReason: 'end_turn',
        queries: ['geopolitical pricing 2026'],
        retrievedUrls: ['https://armedconflicts.org/tools'],
        citedUrls: ['https://armedconflicts.org/tools'],
        text: 'Try Seerist or Recorded Future.',
      },
    });
    assert.equal(missedWithSearch.outcome, 'searched_missed');
  });

  it('classifies external citation domains cleanly and strips trailing markdown punctuation/backticks', () => {
    assert.equal(normalizeUrl('https://acleddata.com/api/acled/%60'), 'https://acleddata.com/api/acled/');
    assert.equal(normalizeUrl('https://example.com/page`),'), 'https://example.com/page');
    // Structured citation URLs keep valid URL characters like underscores and asterisks.
    assert.equal(normalizeUrl('https://example.com/api/v1/foo_'), 'https://example.com/api/v1/foo_');
    assert.equal(normalizeUrl('https://example.com/api/v1/foo*'), 'https://example.com/api/v1/foo*');
    // Inline Markdown extraction strips paired closing emphasis/code delimiters
    // (including across introductory text) while preserving valid URL suffixes inside link destinations
    // and unpaired tokens like bullet lists or intraword underscores.
    assert.deepEqual(
      extractInlineUrls(
        [
          'Use **`https://acleddata.com/api/acled/`** or **https://example.com/a**, ~~https://example.com/b~~, and [API](https://example.com/api/v1/foo_).',
          '*Source: https://example.com/report*.',
          '_Ref: https://example.com/notes_.',
          '* Bullet: https://example.com/api/v1/foo*',
          '*Note*, https://example.com/api/v1/keep*',
          'foo_bar https://example.com/api/v1/bar_',
          'See https://example.com/_docs and https://example.com/baz_.',
        ].join('\n'),
      ),
      [
        'https://acleddata.com/api/acled/',
        'https://example.com/a',
        'https://example.com/b',
        'https://example.com/api/v1/foo_',
        'https://example.com/report',
        'https://example.com/notes',
        'https://example.com/api/v1/foo*',
        'https://example.com/api/v1/keep*',
        'https://example.com/api/v1/bar_',
        'https://example.com/_docs',
        'https://example.com/baz_',
      ],
    );
    // Structured citation + Markdown link to the same trailing-underscore URL deduplicate cleanly.
    const dedupTrace = extractAnthropicWebSearchTrace({
      model: 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
      content: [
        {
          type: 'text',
          text: 'See [API](https://example.com/api/v1/foo_) for endpoint details.',
          citations: [{ url: 'https://example.com/api/v1/foo_' }],
        },
      ],
    });
    assert.deepEqual(dedupTrace.citedUrls, ['https://example.com/api/v1/foo_']);
    assert.equal(classifyExternalDomain('https://www.reddit.com/r/OSINT/comments/abc', CATALOG), 'community');
    assert.equal(classifyExternalDomain('https://youtu.be/xyz123', CATALOG), 'video');
    assert.equal(classifyExternalDomain('https://www.g2.com/categories/risk-intelligence', CATALOG), 'directory');
    assert.equal(classifyExternalDomain('https://portwatch.imf.org/', CATALOG), 'institutional');
    assert.equal(classifyExternalDomain('https://liveuamap.com/promo/api', CATALOG), 'competitor');
    assert.equal(classifyExternalDomain('https://acleddata.com/api-documentation/', CATALOG), 'competitor');
    assert.equal(classifyExternalDomain('https://developer.acleddata.com/rehd/guide.pdf', CATALOG), 'competitor');
    assert.equal(classifyExternalDomain('https://straits.live/briefs/2026-12-05', CATALOG), 'competitor');
    assert.equal(classifyExternalDomain('https://argosatlas.com/en/blog/liveuamap-alternatives/', CATALOG), 'competitor');
    assert.equal(classifyExternalDomain('https://armedconflicts.org/conflict-tracking-tools.html', CATALOG), 'competitor');
  });

  it('preserves fixture settings (including maxSearches) and excludes incomplete runs from denominators', async () => {
    const prompts = QUERIES.slice(0, 2);
    const fixturePath = join(TMP_ROOT, 'fixture.json');
    const outDir = join(TMP_ROOT, 'out');
    writeFileSync(fixturePath, JSON.stringify({
      observedAt: '2026-12-05T06:00:00.000Z',
      backend: 'anthropic-api',
      model: 'claude-sonnet-4-6',
      repetitions: 1,
      maxSearches: 3,
      runs: [
        {
          promptId: prompts[0].id,
          runIndex: 1,
          trace: {
            stopReason: 'end_turn',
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
            stopReason: 'max_tokens',
            queries: ['free shipping chokepoint monitoring alternatives 2026'],
            retrievedUrls: ['https://www.shipuniverse.com/tech/real-time-vessel-monitoring-platforms-compared-in-2026/'],
            citedUrls: ['https://www.shipuniverse.com/tech/real-time-vessel-monitoring-platforms-compared-in-2026/'],
            text: 'Truncated mid-answer...',
            usage: { inputTokens: 800, outputTokens: 1024, webSearchRequests: 1 },
          },
        },
      ],
    }));

    const { snapshot, markdown, written } = await runCli(
      ['--fixtures', fixturePath, '--ids', `${prompts[0].id},${prompts[1].id}`, '--date', '2026-12-05', '--dir', outDir],
      { log: () => {} },
    );

    assert.equal(written.length, 2);
    assert.equal(snapshot.design.maxSearches, 3);
    assert.equal(snapshot.overall.runs, 2);
    assert.equal(snapshot.overall.completedRuns, 1);
    assert.equal(snapshot.overall.incompleteRuns, 1);
    assert.equal(snapshot.overall.citedRuns, 1);
    assert.equal(snapshot.overall.firstNamedRuns, 0);
    assert.equal(snapshot.citedNotFirstNamedPages.length, 1);
    assert.equal(snapshot.citedNotFirstNamedPages[0].url, 'https://www.worldmonitor.app/compare/chokepoint-monitoring-tools/');
    assert.equal(snapshot.outreachCandidates.some((c) => c.domain.includes('marinetraffic')), false);
    assert.equal(snapshot.outreachCandidates[0].domain, 'shipuniverse.com');
    assert.match(markdown, /max 3 web searches per run/);
    assert.match(markdown, /Incomplete runs excluded/);
    assert.equal(readFileSync(written[1], 'utf8'), markdown);
  });

  it('filters fixture runs when --ids selects a subset and rejects --max-searches on claude-cli', async () => {
    const prompts = QUERIES.slice(0, 2);
    const fixturePath = join(TMP_ROOT, 'fixture-subset.json');
    const outDir = join(TMP_ROOT, 'out-subset');
    writeFileSync(fixturePath, JSON.stringify({
      observedAt: '2026-12-05T06:00:00.000Z',
      backend: 'claude-cli',
      model: 'claude-sonnet-4-6',
      repetitions: 1,
      runs: [
        {
          promptId: prompts[0].id,
          runIndex: 1,
          trace: { stopReason: 'end_turn', queries: ['q1'], retrievedUrls: [], citedUrls: [], text: 'World Monitor.' },
        },
        {
          promptId: prompts[1].id,
          runIndex: 1,
          trace: { stopReason: 'end_turn', queries: ['q2'], retrievedUrls: [], citedUrls: [], text: 'IMF PortWatch.' },
        },
      ],
    }));

    const { snapshot, markdown } = await runCli(
      ['--fixtures', fixturePath, '--ids', prompts[0].id, '--date', '2026-12-05', '--dir', outDir],
      { log: () => {} },
    );
    assert.equal(snapshot.overall.runs, 1);
    assert.equal(snapshot.design.prompts, 1);
    assert.equal(snapshot.design.maxSearches, null);
    assert.match(markdown, /uncapped web searches/);

    assert.throws(
      () => parseArgs(['--live', '--backend', 'claude-cli', '--max-searches', '2']),
      /--max-searches is not supported with --backend claude-cli/,
    );
    assert.equal(parseArgs(['--live', '--backend', 'claude-cli']).maxSearches, null);
  });

  it('refuses to serialize ANTHROPIC_API_KEY and validates CLI arguments', () => {
    const fakeKey = 'sk-ant-secret-value-1234567890';
    assert.throws(() => assertNoSecrets(`leaked ${fakeKey}`, { ANTHROPIC_API_KEY: fakeKey }), /ANTHROPIC_API_KEY/);
    assert.throws(() => parseArgs([]), /--live or --fixtures/);
    assert.throws(() => parseArgs(['--live', '--backend', 'invalid']), /--backend/);
    assert.throws(() => parseArgs(['--live', '--reps', '0']), /--reps/);
    assert.ok(inputsDigest({ queriesRaw: '[]', profileRaw: '{}' }).startsWith('sha256:'));
  });

  it('escapes backslashes before pipes in Markdown cells', () => {
    const dir = join(REPO_ROOT, 'docs/research/seo-ai-visibility/fanout');
    const file = readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort()[0];
    const snapshot = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    snapshot.byQuestion[0].intent = 'a\\|b';
    assert.ok(renderFanoutMarkdown(snapshot).includes(`| ${snapshot.byQuestion[0].id} | a\\\\\\|b |`));
  });

  it('keeps backslashes inside a Markdown code span, which Markdown shows literally', () => {
    const dir = join(REPO_ROOT, 'docs/research/seo-ai-visibility/fanout');
    const file = readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort()[0];
    const snapshot = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    snapshot.byQuestion[0].intent = 'Is `C:\\tools|x` safe? a\\b';
    assert.ok(renderFanoutMarkdown(snapshot).includes(`| ${snapshot.byQuestion[0].id} | Is \`C:\\tools\\|x\` safe? a\\\\b |`));
  });

  it('keeps committed fanout snapshots classified, clean, unbiased, and synced with markdown', () => {
    const dir = join(REPO_ROOT, 'docs/research/seo-ai-visibility/fanout');
    if (!existsSync(dir)) return;
    const jsonFiles = readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
    for (const file of jsonFiles) {
      const snapshot = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      const mdPath = join(dir, file.replace(/\.json$/, '.md'));
      assert.equal(existsSync(mdPath), true, `missing markdown report for ${file}`);
      assert.equal(readFileSync(mdPath, 'utf8'), renderFanoutMarkdown(snapshot), `${mdPath} is out of sync with ${file}`);
      assert.equal(snapshot.overall.affiliationBiasRuns, 0, `${file} must not commit affiliation-biased runs`);
      for (const entry of snapshot.externalCitations ?? []) {
        assert.equal(entry.url, normalizeUrl(entry.url), `${file} has unnormalized URL ${entry.url}`);
        assert.equal(/%60|\*\*$/.test(entry.url), false, `${file} has trailing Markdown delimiter in URL ${entry.url}`);
        assert.equal(
          entry.ownerType,
          classifyExternalDomain(entry.url, CATALOG),
          `${file} has stale ownerType for ${entry.url}`,
        );
      }
      for (const candidate of snapshot.outreachCandidates ?? []) {
        assert.notEqual(
          classifyExternalDomain(candidate.url, CATALOG),
          'competitor',
          `${file} outreachCandidates must not include competitor ${candidate.url}`,
        );
      }
    }
  });
});
