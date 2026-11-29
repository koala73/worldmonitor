import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  DATAFORSEO_AIO_ENDPOINT,
  assertNoSecrets,
  collectAioSnapshot,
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
      assert.match(md, /`\/crises\/` \| 2 \| 1200/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends Basic auth with a timeout signal and keeps credentials out of serialized output', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(SAMPLE_RESPONSE), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const { snapshot, markdown } = await runCli(['--live', '--stdout'], {
      env: { DATAFORSEO_LOGIN: 'user-secret-login', DATAFORSEO_PASSWORD: 'pass-secret-value' },
      now: () => Date.parse('2026-11-29T00:00:00.000Z'),
      fetchImpl,
      log: () => {},
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, DATAFORSEO_AIO_ENDPOINT);
    assert.ok(calls[0].init.signal, 'outbound fetch must carry an AbortSignal');
    assert.match(calls[0].init.headers.authorization, /^Basic /);
    assert.equal(snapshot.totalCitations, 3);
    const serialized = JSON.stringify(snapshot) + markdown;
    assert.ok(!serialized.includes('user-secret-login'));
    assert.ok(!serialized.includes('pass-secret-value'));
  });

  it('refuses to write output that contains a credential or auth marker', () => {
    assert.throws(() => assertNoSecrets('Bearer Basic abc'), /refusing to write/);
    assert.throws(() => assertNoSecrets('leaked my-secret-pass', { secrets: ['my-secret-pass'] }), /credential/);
  });

  it('fails closed on non-OK HTTP responses from DataForSEO', async () => {
    const transport = createLiveTransport({
      login: 'u',
      password: 'p',
      fetchImpl: async () => new Response('unauthorized', { status: 401 }),
    });
    await assert.rejects(() => transport.fetchAioKeywords(), /HTTP 401/);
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
        env: { DATAFORSEO_LOGIN: 'u', DATAFORSEO_PASSWORD: 'p' },
        fetchImpl: async () => new Response(JSON.stringify(SAMPLE_RESPONSE), { status: 200 }),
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
});
