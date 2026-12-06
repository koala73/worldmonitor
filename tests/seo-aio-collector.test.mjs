import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  OPENSEO_MCP_ENDPOINT,
  OPENSEO_PROJECT_ID,
  assertNoSecrets,
  collectAioSnapshot,
  compareAioSnapshots,
  createFixtureTransport,
  createLiveTransport,
  formatAioMarkdown,
  runCli,
} from '../scripts/seo-aio-collect.mjs';

const SAMPLE_RESPONSE = {
  tasks: [{
    status_code: 20000,
    result: [{
      items: [
        {
          keyword_data: { keyword: 'Where Is War Happening Right Now', keyword_info: { search_volume: 480 } },
          ranked_serp_element: { serp_item: { type: 'ai_overview_reference', rank_group: 1, etv: 18.4, relative_url: '/crises/' } },
        },
        {
          keyword_data: { keyword: 'what wars are currently happening', keyword_info: { search_volume: 720 } },
          ranked_serp_element: { serp_item: { type: 'ai_overview_reference', rank_group: 11, etv: 25, relative_url: '/crises/' } },
        },
        {
          keyword_data: { keyword: 'debt clock live', keyword_info: { search_volume: 720 } },
          ranked_serp_element: { serp_item: { type: 'ai_overview_reference', rank_group: 4, etv: 50, relative_url: '/tools/national-debt-clock/' } },
        },
        {
          keyword_data: { keyword: 'ignored organic row', keyword_info: { search_volume: 9999 } },
          ranked_serp_element: { serp_item: { type: 'organic', rank_group: 1, etv: 100, relative_url: '/' } },
        },
      ],
    }],
  }],
};

describe('Google AI Overview citation collector', () => {
  it('collects and aggregates ai_overview_reference rows from fixtures deterministically', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wm-aio-fixture-'));
    try {
      writeFileSync(join(dir, 'ranked_keywords_aio.json'), JSON.stringify(SAMPLE_RESPONSE));
      const transport = createFixtureTransport(dir);
      const snapshot = await collectAioSnapshot({ transport, observedAt: '2026-11-29T00:00:00.000Z' });
      assert.equal(snapshot.availability, 'available');
      assert.equal(snapshot.totalCitations, 3);
      assert.equal(snapshot.uniqueUrls, 2);
      assert.deepEqual(snapshot.byUrl, [
        { url: '/crises/', citations: 2, totalSearchVolume: 1200 },
        { url: '/tools/national-debt-clock/', citations: 1, totalSearchVolume: 720 },
      ]);
      assert.equal(snapshot.keywords[0].keyword, 'debt clock live');
      assert.equal(snapshot.keywords[1].keyword, 'what wars are currently happening');
      const md = formatAioMarkdown(snapshot);
      assert.match(md, /Total cited keywords: \*\*3\*\* across \*\*2\*\* URLs/);
      assert.match(md, /\| \/crises\/ \| 2 \| 1200 \|/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // OpenSEO answers tools/call with the DataForSEO rows as JSON text content.
  const SAMPLE_ITEMS = SAMPLE_RESPONSE.tasks[0].result[0].items;
  const toolReply = (id, payload, { sse = false, isError = false } = {}) => {
    const message = JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) },
    });
    return sse
      ? new Response(`event: message\ndata: ${message}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      : new Response(message, { status: 200, headers: { 'content-type': 'application/json' } });
  };

  it('calls get_ranked_keywords over OpenSEO MCP with a Bearer key and keeps the key out of output', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, init, body });
      return toolReply(body.id, { keywords: SAMPLE_ITEMS, totalCount: SAMPLE_ITEMS.length });
    };
    const { snapshot, markdown } = await runCli(['--live', '--stdout'], {
      env: { OPENSEO_API_KEY: 'oseo_secretkeyvalue' },
      now: () => Date.parse('2026-11-29T00:00:00.000Z'),
      fetchImpl,
      log: () => {},
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, OPENSEO_MCP_ENDPOINT);
    assert.ok(calls[0].init.signal, 'outbound fetch must carry an AbortSignal');
    assert.equal(calls[0].init.headers.authorization, 'Bearer oseo_secretkeyvalue');
    assert.equal(calls[0].body.method, 'tools/call');
    assert.equal(calls[0].body.params.name, 'get_ranked_keywords');
    assert.deepEqual(
      { ...calls[0].body.params.arguments },
      {
        projectId: OPENSEO_PROJECT_ID,
        target: 'worldmonitor.app',
        locationCode: 2840,
        languageCode: 'en',
        resultTypes: ['ai_overview_reference'],
        sortBy: 'search_volume',
        limit: 100,
        offset: 0,
      },
    );
    assert.equal(snapshot.availability, 'available');
    assert.equal(snapshot.totalCitations, 3);
    const serialized = JSON.stringify(snapshot) + markdown;
    assert.ok(!serialized.includes('secretkeyvalue'));
  });

  it('pages through OpenSEO results 100 at a time, reads SSE replies, and marks rows past offset 1000 partial', async () => {
    const row = (n) => ({
      keyword_data: { keyword: `kw ${n}`, keyword_info: { search_volume: 10 } },
      ranked_serp_element: { serp_item: { type: 'ai_overview_reference', rank_group: 1, relative_url: `/p${n % 3}/` } },
    });
    const offsets = [];
    const pagedFetch = (total) => async (_url, init) => {
      const body = JSON.parse(init.body);
      const { offset, limit } = body.params.arguments;
      offsets.push(offset);
      const keywords = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => row(offset + i));
      return toolReply(body.id, { keywords, totalCount: total }, { sse: offset % 200 === 100 });
    };
    const transport = createLiveTransport({ apiKey: 'oseo_k', fetchImpl: pagedFetch(250) });
    const snapshot = await collectAioSnapshot({ transport, observedAt: '2026-12-08T00:00:00.000Z' });
    assert.deepEqual(offsets, [0, 100, 200]);
    assert.equal(snapshot.totalCitations, 250);
    assert.equal(snapshot.availability, 'available');

    offsets.length = 0;
    const capped = await collectAioSnapshot({
      transport: createLiveTransport({ apiKey: 'oseo_k', fetchImpl: pagedFetch(1500) }),
      observedAt: '2026-12-08T00:00:00.000Z',
    });
    assert.equal(offsets.at(-1), 1000);
    assert.equal(capped.totalCitations, 1100);
    assert.equal(capped.availability, 'partial');
    assert.match(capped.reason, /1500 matching rows/);
  });

  it('refuses to write output that contains a credential or auth marker', () => {
    assert.throws(() => assertNoSecrets('Bearer Basic abc'), /refusing to write/);
    assert.throws(() => assertNoSecrets('leaked my-secret-pass', { secrets: ['my-secret-pass'] }), /credential/);
  });

  it('fails closed on non-OK HTTP, JSON-RPC errors, and tool errors from OpenSEO', async () => {
    const transport = (fetchImpl) => createLiveTransport({ apiKey: 'oseo_k', fetchImpl });
    await assert.rejects(
      () => transport(async () => new Response('unauthorized', { status: 401 })).fetchAioKeywords(),
      /HTTP 401/,
    );
    await assert.rejects(
      () => transport(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Unknown tool' } }), { status: 200 })).fetchAioKeywords(),
      /Unknown tool/,
    );
    await assert.rejects(
      () => transport(async () => toolReply(1, 'Not enough credits', { isError: true })).fetchAioKeywords(),
      /Not enough credits/,
    );
    await assert.rejects(
      () => transport(async () => toolReply(1, { keywords: [] })).fetchAioKeywords(),
      /no totalCount/,
    );
    await assert.rejects(() => runCli(['--live', '--stdout'], { env: {}, log: () => {} }), /OPENSEO_API_KEY is required/);
  });

  it('rejects non-20000 top-level status, malformed payloads, and invalid --date values', async () => {
    await assert.rejects(
      () => collectAioSnapshot({
        transport: { kind: 'test', fetchAioKeywords: async () => ({ status_code: 40100, status_message: 'Bad auth' }) },
        observedAt: '2026-11-29T00:00:00.000Z',
      }),
      /Bad auth/,
    );
    await assert.rejects(
      () => collectAioSnapshot({
        transport: { kind: 'test', fetchAioKeywords: async () => ({ tasks: [] }) },
        observedAt: '2026-11-29T00:00:00.000Z',
      }),
      /contains no task/,
    );
    await assert.rejects(
      () => runCli(['--live', '--date', '2026-02-30'], {
        env: { OPENSEO_API_KEY: 'oseo_k' },
        fetchImpl: async () => { throw new Error('must not fetch'); },
      }),
      /not a valid calendar date/,
    );
  });

  it('marks truncated responses as partial when total_count exceeds returned items', async () => {
    const truncated = structuredClone(SAMPLE_RESPONSE);
    truncated.tasks[0].result[0].total_count = 350;
    const snapshot = await collectAioSnapshot({
      transport: { kind: 'test', fetchAioKeywords: async () => truncated },
      observedAt: '2026-11-29T00:00:00.000Z',
    });
    assert.equal(snapshot.availability, 'partial');
    assert.equal(snapshot.reportedTotalCount, 350);
    assert.match(snapshot.reason, /350 matching rows/);
  });

  it('compares with the newest earlier snapshot when writing files, and says when there is none', async () => {
    const fixtures = mkdtempSync(join(tmpdir(), 'wm-aio-fixture-'));
    const out = mkdtempSync(join(tmpdir(), 'wm-aio-out-'));
    try {
      writeFileSync(join(fixtures, 'ranked_keywords_aio.json'), JSON.stringify(SAMPLE_RESPONSE));
      const first = await runCli(['--fixtures', fixtures, '--out-dir', out, '--date', '2026-11-29'], { log: () => {} });
      assert.equal(first.snapshot.comparison, null);
      assert.match(first.markdown, /No earlier snapshot to compare with\./);

      const later = structuredClone(SAMPLE_RESPONSE);
      later.tasks[0].result[0].items = later.tasks[0].result[0].items.filter((item) => item.keyword_data.keyword !== 'debt clock live');
      later.tasks[0].result[0].items.push({
        keyword_data: { keyword: 'is the strait of hormuz open', keyword_info: { search_volume: 2900 } },
        ranked_serp_element: { serp_item: { type: 'ai_overview_reference', rank_group: 2, relative_url: '/chokepoints/strait-of-hormuz/' } },
      }, {
        keyword_data: { keyword: 'kerch strait', keyword_info: { search_volume: 880 } },
        ranked_serp_element: { serp_item: { type: 'ai_overview_reference', rank_group: 4, relative_url: '/chokepoints/kerch-strait/' } },
      });
      writeFileSync(join(fixtures, 'ranked_keywords_aio.json'), JSON.stringify(later));
      const second = await runCli(['--fixtures', fixtures, '--out-dir', out, '--date', '2026-12-08'], { log: () => {} });
      assert.deepEqual(
        { ...second.snapshot.comparison, newlyCited: second.snapshot.comparison.newlyCited.map((row) => row.keyword), noLongerCited: second.snapshot.comparison.noLongerCited.map((row) => row.keyword) },
        {
          previousDate: '2026-11-29',
          previousCitations: 3,
          citationsChange: 1,
          previousUniqueUrls: 2,
          complete: true,
          newlyCitedCount: 2,
          noLongerCitedCount: 1,
          newlyCited: ['is the strait of hormuz open', 'kerch strait'],
          noLongerCited: ['debt clock live'],
        },
      );
      assert.match(second.markdown, /## Change since 2026-11-29/);
      assert.match(second.markdown, /Cited searches: 3 → 4 \(\+1\)/);
      assert.match(second.markdown, /\| is the strait of hormuz open \| 2900 \| \/chokepoints\/strait-of-hormuz\/ \|/);
      const written = JSON.parse(readFileSync(join(out, '2026-12-08.json'), 'utf8'));
      assert.equal(written.comparison.previousDate, '2026-11-29');

      // A rerun for the earlier date ignores the later file, so reruns are stable.
      const rerun = await runCli(['--fixtures', fixtures, '--out-dir', out, '--date', '2026-11-29'], { log: () => {} });
      assert.equal(rerun.snapshot.comparison, null);
    } finally {
      rmSync(fixtures, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('escapes DataForSEO keywords and URLs so no cell renders as a link, image, HTML or extra column', () => {
    const keyword = 'x | [click](https://evil.example) ![i](a.png) <img src=x> `tick` www.evil.example';
    const relativeUrl = '/a|b/`c`/[l](http://e.example)/<s>';
    const row = { keyword, rankGroup: 1, searchVolume: 10, etv: 0, relativeUrl };
    const markdown = formatAioMarkdown({
      observedAt: '2026-12-01T00:00:00.000Z',
      source: 'test',
      reason: null,
      totalCitations: 1,
      uniqueUrls: 1,
      byUrl: [{ url: relativeUrl, citations: 1, totalSearchVolume: 10 }],
      keywords: [row],
      comparison: {
        previousDate: '2026-11-24',
        complete: true,
        previousCitations: 1,
        citationsChange: 0,
        newlyCitedCount: 1,
        noLongerCitedCount: 1,
        newlyCited: [row],
        noLongerCited: [row],
      },
    });
    const hostileRows = markdown.split('\n').filter((line) => line.includes('evil') || line.startsWith('| /a') || line.startsWith('| `/a'));
    // Newly cited, no longer cited, by URL, top keywords.
    assert.equal(hostileRows.length, 4);
    for (const line of hostileRows) {
      // Only unescaped pipes delimit cells; each table here has 3 or 4 columns.
      const delimiters = line.match(/(?<!\\)\|/g).length;
      assert.ok(delimiters === 4 || delimiters === 5, line);
      assert.doesNotMatch(line, /(?<!\\)[[\]()<>`]/, line);
      assert.doesNotMatch(line, /https?:\/\//, line);
      assert.doesNotMatch(line, /www\.evil/, line);
    }
  });

  it('withholds keyword-level changes when either snapshot is partial', () => {
    const snapshot = (availability, keywords) => ({
      observedAt: '2026-12-01T00:00:00.000Z',
      availability,
      totalCitations: keywords.length,
      uniqueUrls: 1,
      keywords: keywords.map((keyword) => ({ keyword, searchVolume: 10, relativeUrl: '/' })),
    });
    const comparison = compareAioSnapshots(snapshot('partial', ['a', 'b']), snapshot('available', ['b', 'c']));
    // A partial snapshot is a subset of the cited searches, so a keyword missing
    // from it is not a lost citation and an extra one is not a gain: the
    // per-keyword differences are withheld, not reported as lower bounds.
    assert.equal(comparison.complete, false);
    assert.equal(comparison.citationsChange, null);
    assert.equal(comparison.newlyCitedCount, null);
    assert.equal(comparison.noLongerCitedCount, null);
    assert.deepEqual(comparison.newlyCited, []);
    assert.deepEqual(comparison.noLongerCited, []);
    assert.equal(comparison.previousCitations, 2);
    const markdown = formatAioMarkdown({
      ...snapshot('available', ['b', 'c']),
      byUrl: [],
      source: 'test',
      reason: null,
      comparison,
    });
    assert.match(markdown, /not compared keyword by keyword/);
    assert.doesNotMatch(markdown, /Newly cited/);
  });
});
