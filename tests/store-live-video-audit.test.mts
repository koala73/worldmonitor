import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { fetchLiveVideoAudit } from '../convex/readouts/adapters/redisShadow.ts';
import { storeAudit } from '../scripts/store-live-video-audit.mjs';

const watch = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const CANARY = 'https://www.youtube.com/channel/UCNye-wNBqNL5ZzHSJj3l8Bg';
const RUN = 'https://github.com/owner/repo/actions/runs/7';
const catalog = {
  webcams: { mecca: [watch('aaaaaaaaaaa')], kyiv: [watch('bbbbbbbbbbb')], taipei: [watch('ccccccccccc')], oslo: [watch('ddddddddddd')] },
  gridPriority: ['kyiv', 'taipei'],
  news: { nhk: [watch('eeeeeeeeeee'), watch('fffffffffff')] },
  canaries: [CANARY],
};
const attempt = (entry: string, verdict: string, unverifiableFromRunner = false) => ({
  entry, kind: 'video', verdict, why: verdict === 'live' ? 'playing' : 'YouTube player error 150',
  unverifiableFromRunner, evidence: { title: 'PLANTED TITLE', detail: 'PLANTED DETAIL' },
});
const slot = (name: string, surface: string, shownByDefault: boolean, status: string, attempts: unknown[], shownInstead: string | null = null) =>
  ({ slot: name, surface, shownByDefault, status, attempts, shownInstead });
const report = (canary = 'live') => ({
  checkedAt: '2027-01-02T05:22:00.000Z',
  canaries: [attempt(CANARY, canary)],
  slots: [
    slot('webcams/mecca', 'Webcam (Middle East)', false, 'needs-replacement', [attempt(watch('aaaaaaaaaaa'), 'failed')]),
    slot('webcams/kyiv', 'Webcam grid cell 1', true, 'needs-replacement', [attempt(watch('bbbbbbbbbbb'), 'failed')]),
    slot('webcams/taipei', 'Webcam grid cell 2', true, 'needs-replacement', [attempt(watch('ccccccccccc'), 'failed')], 'webcams/oslo'),
    slot('webcams/oslo', 'Webcam (Europe)', false, 'unverifiable-from-runner', [attempt(watch('ddddddddddd'), 'unverifiable', true)]),
    slot('live-news/nhk', 'Live News default (full)', true, 'degraded', [attempt(watch('eeeeeeeeeee'), 'failed'), attempt(watch('fffffffffff'), 'live')]),
  ],
});

describe('live video audit result for the daily readout', () => {
  const realFetch = globalThis.fetch;
  const redis = new Map<string, string>();
  let dir: string;
  let down = 0;
  let sets: string[][] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'live-video-store-'));
    redis.clear();
    sets = [];
    down = 0;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      if (down-- > 0) return new Response('unavailable', { status: 503 });
      const command = JSON.parse(String(init.body)) as string[];
      sets.push(command);
      redis.set(command[1]!, command[2]!);
      return Response.json({ result: 'OK' });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  const store = (content: string | null, now = Date.parse('2027-01-02T05:40:00Z')) => {
    const reportPath = join(dir, 'report.json');
    if (content !== null) writeFileSync(reportPath, content);
    return storeAudit({ reportPath, runUrl: RUN, redisUrl: 'https://redis.test', redisToken: 't', catalog, now, retryDelayMs: 0 });
  };
  /** What the Convex readout gets back from the same Redis. */
  const read = async () => (await fetchLiveVideoAudit({
    redisUrl: 'https://redis.test',
    redisToken: 't',
    fetchImpl: async (_url, init) => {
      const [[, ...keys]] = JSON.parse(String(init?.body)) as string[][];
      return Response.json([{ result: keys!.map((key) => redis.get(key) ?? null) }]);
    },
  })).value;

  it('gives the readout every broken slot, default ones first, without text a stream can set', async () => {
    await store(JSON.stringify(report()));
    const why = 'YouTube player error 150';
    assert.deepEqual(await read(), {
      failure: null,
      result: {
        checkedAt: Date.parse('2027-01-02T05:22:00Z'),
        slots: 5,
        unverifiable: 1,
        runUrl: RUN,
        findings: [
          { slot: 'webcams/kyiv', surface: 'Webcam grid cell 1', status: 'needs-replacement', dark: true, why },
          { slot: 'webcams/taipei', surface: 'Webcam grid cell 2', status: 'needs-replacement', dark: false, why },
          { slot: 'live-news/nhk', surface: 'Live News default (full)', status: 'degraded', dark: false, why },
          { slot: 'webcams/mecca', surface: 'Webcam (Middle East)', status: 'needs-replacement', dark: false, why },
        ],
      },
    });
    assert.doesNotMatch([...redis.values()].join(), /PLANTED/);
    assert.deepEqual(sets[0]!.slice(3), ['EX', String(30 * 24 * 60 * 60)]);
  });

  for (const [name, content, reason] of [
    ['wrote no report', null, /wrote no report/],
    ['wrote half a report', '{"checkedAt":', /not valid JSON/],
    ['skipped slots', JSON.stringify({ ...report(), slots: [] }), /incomplete/],
    ['had no live canary', JSON.stringify(report('failed')), /every audit canary failed twice/],
  ] as const) {
    it(`records why a check that ${name} failed, and keeps the last result`, async () => {
      await store(JSON.stringify(report()));
      rmSync(join(dir, 'report.json'));
      const now = Date.parse('2027-01-03T05:40:00Z');
      await store(content, now);
      const value = await read();
      assert.equal(value?.result?.findings.length, 4);
      assert.equal(value?.failure?.failedAt, now);
      assert.match(value!.failure!.reason, reason);
      assert.doesNotMatch(value!.failure!.reason, /https?:/, 'a long URL makes the email scroll sideways on a phone');
      assert.equal(value?.failure?.runUrl, RUN);
    });
  }

  it('retries a Redis blip and fails the step when Redis stays down', async () => {
    down = 2;
    await store(JSON.stringify(report()));
    assert.equal(redis.size, 1);
    down = 3;
    await assert.rejects(store(JSON.stringify(report())));
  });
});
