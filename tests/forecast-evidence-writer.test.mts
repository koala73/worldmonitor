import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FORECAST_EVIDENCE_KEEP_LINK_SCRIPT, FORECAST_EVIDENCE_MAX_LOOKBACK_MS, FORECAST_EVIDENCE_TTL_S } from '../scripts/_forecast-evidence-archive.mjs';
import { __testing__ } from '../server/worldmonitor/news/v1/list-feed-digest';

const nowMs = 1_750_000_000_000;
const coverage = {
  v: 1,
  coverageStartMs: nowMs - FORECAST_EVIDENCE_MAX_LOOKBACK_MS,
  coverageEndMs: nowMs,
  cutoverVerifiedAtMs: nowMs - 1,
  sourceDigestAtMs: nowMs,
  maxLookbackMs: FORECAST_EVIDENCE_MAX_LOOKBACK_MS,
  retentionSeconds: 15 * 24 * 60 * 60,
  sourceKey: 'digest:accumulator:v1:full:en',
  legacyOldestHash: 'f'.repeat(64),
  legacyOldestScoreMs: nowMs - FORECAST_EVIDENCE_MAX_LOOKBACK_MS - 1,
};

describe('forecast evidence writer cutover gate (#7082)', () => {
  it('distinguishes a confirmed Redis pipeline from an empty/error result', () => {
    assert.equal(__testing__.redisPipelineConfirmed([{ result: 'OK' }], 1), true);
    assert.equal(__testing__.redisPipelineConfirmed([], 1), false);
    assert.equal(__testing__.redisPipelineConfirmed([{ error: 'timeout' }], 1), false);
  });

  it('prunes full/en on the operator flag once tracking and TTL writes are confirmed', () => {
    const complete = {
      evidenceEligible: true,
      cutoverEnabled: true,
      trackingWritesConfirmed: true,
      accumulatorTtlConfirmed: true,
    };
    assert.equal(__testing__.shouldPruneAccumulator(complete), true);
    assert.equal(__testing__.shouldPruneAccumulator({ ...complete, cutoverEnabled: false }), false);
    assert.equal(__testing__.shouldPruneAccumulator({ ...complete, trackingWritesConfirmed: false }), false);
    assert.equal(__testing__.shouldPruneAccumulator({ ...complete, accumulatorTtlConfirmed: false }), false);
  });

  it('preserves confirmed pruning for scopes outside full/en', () => {
    assert.equal(__testing__.shouldPruneAccumulator({
      evidenceEligible: false,
      cutoverEnabled: false,
      trackingWritesConfirmed: true,
      accumulatorTtlConfirmed: true,
    }), true);
    assert.equal(__testing__.shouldPruneAccumulator({
      evidenceEligible: false,
      cutoverEnabled: false,
      trackingWritesConfirmed: false,
      accumulatorTtlConfirmed: true,
    }), false);
  });
});

// ---------------------------------------------------------------------------
// Wiring tests. The gate helpers above are pure and were the ONLY thing this
// suite covered, so the orchestration around them — which pipeline carries
// which commands, whether the marker TTL is refreshed, whether a preview
// deployment writes production keys — shipped untested. These drive the real
// writeStoryTracking through a fake Upstash REST endpoint, so every assertion
// is about a command that actually reached the wire.
// ---------------------------------------------------------------------------

type RedisCall = { url: string; body: unknown };

function fakeUpstash(options: { coverage?: unknown; failEvidence?: boolean; aliasReply?: unknown[] } = {}) {
  const calls: RedisCall[] = [];
  const fetchImpl = async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    // readCachedJson issues GET /get/<key>; pipelines POST a command array.
    if (url.includes('/get/')) {
      calls.push({ url, body: null });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          result: options.coverage === undefined ? null : JSON.stringify(options.coverage),
        }),
      };
    }
    const body = JSON.parse(init?.body ?? '[]');
    calls.push({ url, body });
    const commands: unknown[][] = Array.isArray(body) ? body : [];
    if (options.aliasReply && commands[0]?.[0] === 'EVAL' && commands[0][3] === 'story:alias:publish-lock:v1') {
      return Response.json(options.aliasReply);
    }
    const touchesEvidence = commands.some(
      (command) => typeof command?.[1] === 'string' && String(command[1]).startsWith('forecast:evidence'),
    );
    if (options.failEvidence && touchesEvidence) {
      return { ok: false, status: 500, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => commands.map(() => ({ result: 'OK' })) };
  };
  const commandsOf = (predicate: (verb: string, key: string) => boolean) =>
    calls
      .flatMap(({ body }) => (Array.isArray(body) ? (body as unknown[][]) : []))
      .filter((command) => predicate(String(command?.[0]), String(command?.[1])));
  const transactions = () => calls.filter(({ url }) => url.endsWith('/multi-exec')).map(({ body }) => body as unknown[][]);
  return { calls, fetchImpl, commandsOf, transactions };
}

const storyHash = (index: number) => (index + 1).toString(16).padStart(64, '0');

function storyItem(overrides: Record<string, unknown> = {}) {
  return {
    // Reuters World + reuters.com is a curated family pair. After #8398 the
    // evidence archive rides storyTrackLinkForPersist, so a news.example
    // fixture is blanked (no server-known host) and archived without a link.
    source: 'Reuters World',
    originPublisher: 'Reuters World',
    title: 'Central bank holds rates',
    link: 'https://www.reuters.com/world/europe/x-123',
    publishedAt: nowMs - 60_000,
    isAlert: false,
    level: 'low',
    category: 'markets',
    confidence: 1,
    classSource: 'keyword',
    importanceScore: 10,
    credibilityScore: 10,
    corroborationCount: 1,
    entityCorroborationCount: 1,
    lang: 'en',
    description: 'Officials held rates unchanged.',
    isOpinion: false,
    isFeelGood: false,
    ...overrides,
  };
}

async function runWriter(config: {
  now?: number;
  evidenceReply?: unknown[];
  variant?: string;
  lang?: string;
  vercelEnv?: string;
  cutover?: boolean;
  coverage?: unknown;
  items?: Array<Record<string, unknown>>;
  failEvidence?: boolean;
  aliasReply?: unknown[];
} = {}) {
  const {
    variant = 'full', lang = 'en', vercelEnv = 'production',
    cutover = false, coverage: marker, items = [storyItem()], failEvidence = false,
  } = config;
  const redis = fakeUpstash({ coverage: marker, failEvidence, aliasReply: config.aliasReply });
  const saved = {
    now: Date.now,
    fetch: globalThis.fetch,
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
    vercelEnv: process.env.VERCEL_ENV,
    cutover: process.env.FORECAST_EVIDENCE_CUTOVER_ENABLED,
    localMode: process.env.LOCAL_API_MODE,
  };
  const fakeFetch = redis.fetchImpl as unknown as typeof fetch;
  globalThis.fetch = async (input, init) => {
    const response = await fakeFetch(input, init);
    return config.evidenceReply && String(input).endsWith('/multi-exec')
      ? Response.json(config.evidenceReply)
      : response;
  };
  if (config.now !== undefined) Date.now = () => config.now!;
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
  process.env.VERCEL_ENV = vercelEnv;
  delete process.env.LOCAL_API_MODE;
  if (cutover) process.env.FORECAST_EVIDENCE_CUTOVER_ENABLED = '1';
  else delete process.env.FORECAST_EVIDENCE_CUTOVER_ENABLED;
  try {
    const hashes = items.map((item, index) => typeof item.titleHash === 'string' ? item.titleHash : storyHash(index));
    items.forEach((item, index) => { item.titleHash = hashes[index]; });
    const aliases = config.aliasReply && new Map(hashes.map((hash, i) =>
      [hash, new Set(i === 3 ? [hash, 'another-member'] : [hash])]));
    await __testing__.writeStoryTracking(items as never, variant, lang, hashes, aliases);
  } finally {
    Date.now = saved.now;
    globalThis.fetch = saved.fetch;
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    restore('UPSTASH_REDIS_REST_URL', saved.url);
    restore('UPSTASH_REDIS_REST_TOKEN', saved.token);
    restore('VERCEL_ENV', saved.vercelEnv);
    restore('FORECAST_EVIDENCE_CUTOVER_ENABLED', saved.cutover);
    restore('LOCAL_API_MODE', saved.localMode);
  }
  return redis;
}

describe('forecast evidence publication wiring (#7082)', () => {
  it('indexes each valid hash once across the 80-item boundary, after its SET or EVAL', async () => {
    const items = Array.from({ length: 80 }, () => storyItem());
    items[1].link = '';
    items.push(
      storyItem({ titleHash: storyHash(0), importanceScore: 20, title: 'Better representative' }),
      storyItem({ publishedAt: Number.NaN }),
      storyItem(),
    );
    const redis = await runWriter({ now: nowMs, items });
    const transactions = redis.transactions();
    assert.equal(transactions.length, 2);
    const [first, second] = transactions;
    assert.equal(first.length, 81);
    assert.equal(JSON.parse(String(first[0][2])).title, 'Better representative');
    for (let i = 0; i < 80; i++) {
      const record = first[i];
      const key = `forecast:evidence:record:v1:${storyHash(i)}`;
      if (i === 1) {
        assert.deepEqual(record.slice(0, 4), ['EVAL', FORECAST_EVIDENCE_KEEP_LINK_SCRIPT, '1', key]);
        assert.deepEqual(record.slice(5, 7), [String(FORECAST_EVIDENCE_TTL_S), String(nowMs)]);
      } else {
        assert.deepEqual(record.slice(0, 2), ['SET', key]);
        assert.deepEqual(record.slice(3), ['EX', FORECAST_EVIDENCE_TTL_S]);
      }
    }
    assert.deepEqual(first.at(-1), ['ZADD', 'forecast:evidence:v1',
      ...items.slice(0, 80).flatMap((_, i) => [String(nowMs), storyHash(i)])]);
    assert.equal(second.length, 2);
    assert.deepEqual(second[0].slice(0, 2), ['SET', `forecast:evidence:record:v1:${storyHash(82)}`]);
    assert.deepEqual(second[1], ['ZADD', 'forecast:evidence:v1', String(nowMs), storyHash(82)]);
  });

  it('skips the evidence transaction when every member is dropped', async () => {
    const redis = await runWriter({ coverage, items: [storyItem({ publishedAt: Number.NaN })] });
    assert.deepEqual(redis.transactions(), []);
    assert.deepEqual(redis.commandsOf((verb, key) => verb === 'ZADD' && key === 'forecast:evidence:v1'), []);
  });

  it('keeps every record and score aligned at each transaction boundary in either publication order', async () => {
    const publications = [];
    for (const now of [nowMs, nowMs + 213]) {
      const redis = await runWriter({ now, items: [storyItem(), storyItem({ link: '' })] });
      // A competing writer or interruption can occur only between transactions.
      const transactions = redis.transactions();
      assert.equal(transactions.length, 1);
      publications.push({ now, commands: transactions[0] });
    }
    for (const order of [publications, [...publications].reverse()]) {
      const records = new Map<string, number>();
      const scores = new Map<string, number>();
      for (const { now, commands } of order) {
        for (const command of commands) {
          const [verb, key, value] = command;
          if (verb === 'SET') records.set(String(key), JSON.parse(String(value)).lastSeen);
          // Both branches of the keep-link script write the supplied lastSeen.
          if (verb === 'EVAL') records.set(String(command[3]), Number(command[6]));
          if (verb === 'ZADD') {
            for (let i = 2; i < command.length; i += 2) {
              scores.set(String(command[i + 1]), Number(command[i]));
            }
          }
        }
        for (const hash of [storyHash(0), storyHash(1)]) {
          assert.equal(records.get(`forecast:evidence:record:v1:${hash}`), now);
          assert.equal(scores.get(hash), now);
        }
      }
    }
  });

  const ok = { result: 'OK' };
  const replies = {
    short: [ok, ok],
    'record-error': [{ error: 'record failed' }, ok, { result: 2 }],
    'index-error': [ok, ok, { error: 'index failed' }],
    zero: [ok, ok, { result: 0 }],
  };
  for (const [name, evidenceReply] of Object.entries(replies)) {
    it(`handles a ${name} transaction reply when refreshing coverage`, async (t) => {
      const now = nowMs + 213;
      // Zero newly inserted members means existing scores were refreshed successfully.
      const confirmed = name === 'zero';
      const log = t.mock.method(console, confirmed ? 'info' : 'warn', () => {});
      const redis = await runWriter({ now, coverage, evidenceReply, items: [storyItem(), storyItem()] });
      const message = log.mock.calls.map(({ arguments: args }) => args[0]).join('\n');
      assert.ok(message.includes(`attempted=2 published=${confirmed ? 2 : 0} dropped=0`));
      assert.ok(message.includes(`writes_confirmed=${confirmed} coverage_advanced=${confirmed}`));
      const markers = redis.commandsOf((verb, key) => verb === 'SET' && key === 'forecast:evidence:coverage:v1');
      assert.equal(markers.length, 1);
      assert.deepEqual(markers[0].slice(3), ['EX', FORECAST_EVIDENCE_TTL_S]);
      assert.equal(JSON.parse(String(markers[0][2])).coverageEndMs, confirmed ? now : coverage.coverageEndMs);
    });
  }

  it('publishes a self-contained record and a stable index member per story', async () => {
    const redis = await runWriter({ coverage });
    const sets = redis.commandsOf((verb, key) => verb === 'SET' && key.startsWith('forecast:evidence:record:v1:'));
    const zadds = redis.commandsOf((verb, key) => verb === 'ZADD' && key === 'forecast:evidence:v1');
    assert.equal(sets.length, 1);
    assert.equal(zadds.length, 1);
    // The record carries its own payload — no story:track dependency, which is
    // the whole point of the archive (those rows expire at 7 days).
    const payload = JSON.parse(String(sets[0][2]));
    assert.equal(payload.title, 'Central bank holds rates');
    assert.equal(payload.link, 'https://www.reuters.com/world/europe/x-123');
  });

  it('archives a story whose hostile link the persist gate blanks, without the link (#8398, #8990)', async () => {
    // The evidence member is a second stored copy of the link, with no
    // story:track dependency. A raw representative.link would keep a
    // phishing URL the track row blanks, so the member carries the blanked
    // link. The story itself is still evidence, and dropping it froze the
    // coverage marker on every digest build (#8990).
    const redis = await runWriter({
      coverage,
      items: [storyItem({ link: 'https://evil.example/phish' })],
    });
    assert.deepEqual(redis.commandsOf((verb, key) => verb === 'SET' && key.startsWith('forecast:evidence:record:v1:')), []);
    // Written through the keep-link script, so a stored link for the story survives (#8990).
    const evals = redis.commandsOf((verb) => verb === 'EVAL')
      .filter((command) => String(command[3]).startsWith('forecast:evidence:record:v1:'));
    assert.equal(evals.length, 1);
    assert.equal(evals[0][1], FORECAST_EVIDENCE_KEEP_LINK_SCRIPT);
    const payload = JSON.parse(String(evals[0][4]));
    assert.equal(payload.link, '');
    assert.equal(payload.title, 'Central bank holds rates');
    assert.ok(!JSON.stringify(redis.calls).includes('evil.example/phish'), 'the hostile URL never reaches Redis');
    assert.equal(evals[0][7], 'evil.example', 'the blanked host lets the script drop a stored link on that host');
    assert.equal(redis.commandsOf((verb, key) => verb === 'ZADD' && key === 'forecast:evidence:v1').length, 1);
    const markerSets = redis.commandsOf((verb, key) => verb === 'SET' && key === 'forecast:evidence:coverage:v1');
    assert.equal(markerSets.length, 1);
    const written = JSON.parse(String(markerSets[0][2]));
    assert.ok(written.coverageEndMs > coverage.coverageEndMs, 'a blanked link does not block the coverage advance');
  });

  it('passes the host the ingest gate blanked to the keep-link script (#8990)', async () => {
    const redis = await runWriter({ coverage, items: [storyItem({ link: '', blankedLinkHost: 'gated.example' })] });
    const evals = redis.commandsOf((verb) => verb === 'EVAL')
      .filter((command) => String(command[3]).startsWith('forecast:evidence:record:v1:'));
    assert.equal(evals.length, 1);
    assert.equal(evals[0][7], 'gated.example');
  });

  it('writes NOTHING to the archive from a preview deployment', async () => {
    // Archive keys are written raw, bypassing getKeyPrefix(), and previews
    // share the production Upstash instance — so an unguarded preview build
    // would rewrite the marker that authorises destructive pruning.
    const redis = await runWriter({ vercelEnv: 'preview', coverage });
    assert.deepEqual(redis.commandsOf((_verb, key) => key.startsWith('forecast:evidence')), []);
    assert.equal(redis.calls.some(({ url }) => url.includes('forecast')), false);
    // The accumulator write still happens: it is prefixed, so it is isolated.
    assert.equal(redis.commandsOf((verb, key) => verb === 'ZADD' && key.includes('digest:accumulator')).length, 1);
  });

  it('archives nothing for a non-full/en scope', async () => {
    const redis = await runWriter({ variant: 'finance', coverage });
    assert.deepEqual(redis.commandsOf((_verb, key) => key.startsWith('forecast:evidence')), []);
  });

  it('refreshes the marker TTL even when this cycle cannot advance coverage', async () => {
    // A story that cannot build a member blocks the advance. If that also
    // skipped the SET, the marker's 15-day EX would eventually lapse and
    // recovery would need another backfill run.
    const redis = await runWriter({
      coverage,
      items: [storyItem(), storyItem({ publishedAt: Number.NaN, title: 'Unbuildable' })],
    });
    const markerSets = redis.commandsOf((verb, key) => verb === 'SET' && key === 'forecast:evidence:coverage:v1');
    assert.equal(markerSets.length, 1, 'the marker is re-SET to refresh its TTL');
    assert.equal(markerSets[0][3], 'EX');
    const written = JSON.parse(String(markerSets[0][2]));
    assert.equal(written.coverageEndMs, coverage.coverageEndMs, 'the window did not move: a story was dropped');
  });

  it('requires every fenced alias result before advancing coverage or pruning and never replays a pipeline', async () => {
    const ok = { result: 1 };
    for (const [aliasReply, confirmed] of [
      [[ok, ok], true], [[{ result: 0 }, ok], false], [[{ error: 'script not allowed' }, ok], false],
      [[{ result: 1, error: 'ambiguous' }, ok], false], [[ok], false], [[], false],
    ] as [unknown[], boolean][]) {
      const redis = await runWriter({
        coverage, cutover: true, items: [storyItem(), storyItem(), storyItem(), storyItem()], aliasReply,
      });
      const evals = redis.commandsOf(verb => verb === 'EVAL').filter(cmd => cmd[3] === 'story:alias:publish-lock:v1');
      assert.equal(evals.length, 2, 'one singleton batch and one intact multi-member cohort');
      const [marker] = redis.commandsOf((verb, key) => verb === 'SET' && key === 'forecast:evidence:coverage:v1');
      assert.equal(marker![3], 'EX');
      const end = JSON.parse(String(marker![2])).coverageEndMs;
      if (confirmed) assert.ok(end > coverage.coverageEndMs);
      else assert.equal(end, coverage.coverageEndMs);
      const prunes = redis.commandsOf((verb, key) => verb === 'ZREMRANGEBYSCORE' && key.includes('digest:accumulator'));
      assert.equal(prunes.length, confirmed ? 1 : 0);
    }
  });

  it('advances the coverage window on a clean cycle', async () => {
    const redis = await runWriter({ coverage });
    const markerSets = redis.commandsOf((verb, key) => verb === 'SET' && key === 'forecast:evidence:coverage:v1');
    assert.equal(markerSets.length, 1);
    const written = JSON.parse(String(markerSets[0][2]));
    assert.ok(written.coverageEndMs > coverage.coverageEndMs);
    assert.equal(written.sourceDigestAtMs, written.coverageEndMs, 'the parser invariant is preserved');
  });

  it('does not prune the judged accumulator before the cutover flag is set', async () => {
    const redis = await runWriter({ coverage });
    assert.deepEqual(
      redis.commandsOf((verb, key) => verb === 'ZREMRANGEBYSCORE' && key.includes('digest:accumulator')),
      [],
    );
  });

  it('prunes the judged accumulator once cutover is enabled and the cycle is clean', async () => {
    const redis = await runWriter({ coverage, cutover: true });
    const prunes = redis.commandsOf((verb, key) => verb === 'ZREMRANGEBYSCORE' && key.includes('digest:accumulator'));
    assert.equal(prunes.length, 1);
    assert.equal(prunes[0][2], '-inf');
  });

  it('prunes the judged accumulator on the flag with no coverage marker (#7082)', async () => {
    // Judging stopped reading the accumulator in #8995, so the backfill-certified
    // marker no longer gates this prune. Production has no v1 marker at all.
    const redis = await runWriter({ cutover: true });
    const prunes = redis.commandsOf((verb, key) => verb === 'ZREMRANGEBYSCORE' && key.includes('digest:accumulator'));
    assert.equal(prunes.length, 1);
  });

  it('prunes the judged accumulator on the flag with the v2 continuity marker production carries (#7082)', async () => {
    const redis = await runWriter({
      cutover: true,
      coverage: {
        ...coverage, v: 2, sourceKey: 'forecast:evidence:v1',
        continuityBucketMs: 6 * 60 * 60 * 1000,
        archiveOldestHash: 'f'.repeat(64), archiveOldestScoreMs: coverage.coverageStartMs,
      },
    });
    const prunes = redis.commandsOf((verb, key) => verb === 'ZREMRANGEBYSCORE' && key.includes('digest:accumulator'));
    assert.equal(prunes.length, 1);
  });

  it('prunes the judged accumulator even when the archive write failed (#7082)', async () => {
    // The prune drops accumulator members older than 8 days; it never touches
    // the archive, and no judging path reads the accumulator any more, so an
    // archive outage is not a reason to let full/en grow without bound.
    const redis = await runWriter({ coverage, cutover: true, failEvidence: true });
    assert.equal(
      redis.commandsOf((verb, key) => verb === 'ZREMRANGEBYSCORE' && key.includes('digest:accumulator')).length,
      1,
    );
  });

  it('prunes a non-judged accumulator without needing the cutover flag', async () => {
    // Judging never reads these scopes, so their retention is not gated on the
    // archive — but it is the widened reader contract, not the 48h key TTL.
    const redis = await runWriter({ variant: 'finance' });
    assert.equal(
      redis.commandsOf((verb, key) => verb === 'ZREMRANGEBYSCORE' && key.includes('digest:accumulator')).length,
      1,
    );
  });
});
