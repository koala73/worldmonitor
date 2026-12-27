import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const {
  DIGEST_WARM_ACTIVATION_KEY,
  DIGEST_WARM_BODY_TTL_MS,
  DIGEST_WARM_EXPIRY_MARGIN_MS,
  DIGEST_WARM_HEARTBEAT_INTERVAL_MS,
  DIGEST_WARM_HEARTBEAT_KEY,
  DIGEST_WARM_HEARTBEAT_TTL_SECONDS,
  DIGEST_WARM_OVERDUE_RETRY_MS,
  DIGEST_WARM_REQUEST_TIMEOUT_MS,
  DIGEST_WARM_RESULT_MAX_AGE_MS,
  DIGEST_WARM_SPREAD_MS,
  buildDigestWarmUrl,
  classifyDigestWarmResponse,
  digestWarmDelayMs,
  fetchDigestWarmCell,
  runDigestWarmLoop,
  shouldPublishDigestWarmHeartbeat,
  summarizeDigestWarm,
} = require('../scripts/lib/news-digest-warm.cjs');

const cells = JSON.parse(readFileSync(join(root, 'scripts/shared/news-digest-warm-cells.json'), 'utf8'));
const catalog = JSON.parse(readFileSync(join(root, 'scripts/shared/news-catalog.json'), 'utf8'));
const editions = JSON.parse(readFileSync(join(root, 'scripts/shared/news-digest-editions.json'), 'utf8'));

const coverage = (overrides = {}) => ({
  coverage: { state: 'complete', feedTotal: 40, feedCompleted: 38, servedStale: false, staleReason: '', ...overrides },
});

describe('warm cells', () => {
  const key = (cell) => `${cell.edition}:${cell.lang}`;
  const cellKeys = new Set(cells.map(key));

  it('pairs every edition with each language it places a server feed in, and nothing else', () => {
    const expected = new Set();
    for (const feed of catalog.feeds) {
      for (const placement of feed.placements) {
        if (placement.serverOrder === undefined) continue;
        // Intel feeds build with the full digest.
        const edition = placement.edition === 'intel' ? 'full' : placement.edition;
        expected.add(`${edition}:${feed.lang ?? 'en'}`);
      }
    }
    assert.deepEqual([...cellKeys].sort(), [...expected].sort());
  });

  it('includes full:fr because full places a French feed, and no pair without a feed in that language', () => {
    assert.ok(cellKeys.has('full:fr'));
    assert.ok(!cellKeys.has('tech:fr'), 'tech places no French server feed');
  });

  it('covers every digest edition, and each pair is a valid digest request', () => {
    assert.deepEqual([...new Set(cells.map((cell) => cell.edition))].sort(), [...editions].sort());
    assert.equal(cellKeys.size, cells.length, 'duplicate cells');
    for (const cell of cells) assert.match(cell.lang, /^[a-z]{2,3}$/);
  });

  it('tracks the TTL the digest handler stores its body with', () => {
    const digest = readFileSync(join(root, 'server/worldmonitor/news/v1/list-feed-digest.ts'), 'utf8');
    const store = readFileSync(join(root, 'server/worldmonitor/news/v1/_lastgood-store.ts'), 'utf8');
    const read = digest.match(/cachedFetchJsonWithMeta<ListFeedDigestResponse>\(\s*digestCacheKey,\s*(\d+),/);
    const written = store.match(/const DIGEST_CACHE_TTL_S = (\d+);/);
    assert.ok(read && written, 'digest cache TTL not found');
    assert.equal(DIGEST_WARM_BODY_TTL_MS, Number(read[1]) * 1000);
    assert.equal(DIGEST_WARM_BODY_TTL_MS, Number(written[1]) * 1000);
  });
});

describe('buildDigestWarmUrl', () => {
  it('requests the cell through the API base the classify loop uses', () => {
    assert.equal(
      buildDigestWarmUrl({ edition: 'full', lang: 'pt' }, { API_BASE_URL: 'http://worldmonitor:3000/' }),
      'http://worldmonitor:3000/api/news/v1/list-feed-digest?variant=full&lang=pt',
    );
    assert.equal(
      buildDigestWarmUrl({ edition: 'energy', lang: 'en' }, {}),
      'https://api.worldmonitor.app/api/news/v1/list-feed-digest?variant=energy&lang=en',
    );
  });
});

describe('classifyDigestWarmResponse', () => {
  it('reads a current build as fresh with its feed counts', () => {
    assert.deepEqual(classifyDigestWarmResponse(200, { ...coverage(), generatedAt: '2026-12-27T00:00:00.000Z' }), {
      outcome: 'fresh', reason: '', generatedAt: Date.parse('2026-12-27T00:00:00.000Z'), feedTotal: 40, feedCompleted: 38,
    });
  });

  it('reads a last-good replay as stale and an empty digest as failed', () => {
    assert.equal(classifyDigestWarmResponse(200, coverage({ servedStale: true, staleReason: 'narrower-categories' })).outcome, 'stale');
    assert.deepEqual(classifyDigestWarmResponse(200, coverage({ state: 'unavailable', staleReason: 'build-error' })), {
      outcome: 'failed', reason: 'build-error', feedTotal: 40, feedCompleted: 38,
    });
  });

  it('fails a non-2xx status or a body without coverage', () => {
    assert.deepEqual(classifyDigestWarmResponse(401, null), { outcome: 'failed', reason: 'http-401' });
    assert.deepEqual(classifyDigestWarmResponse(200, { categories: {} }), { outcome: 'failed', reason: 'malformed' });
  });
});

describe('fetchDigestWarmCell', () => {
  it('sends the relay key and user agent', async () => {
    let seen;
    const result = await fetchDigestWarmCell({ edition: 'full', lang: 'de' }, {
      env: {},
      userAgent: 'test-agent',
      relayKey: 'relay-secret',
      fetchImpl: async (url, init) => {
        seen = { url, headers: init.headers, redirect: init.redirect };
        return { ok: true, status: 200, json: async () => coverage() };
      },
    });
    assert.equal(result.outcome, 'fresh');
    assert.equal(seen.url, 'https://api.worldmonitor.app/api/news/v1/list-feed-digest?variant=full&lang=de');
    assert.equal(seen.headers['X-WorldMonitor-Key'], 'relay-secret');
    assert.equal(seen.headers['User-Agent'], 'test-agent');
    assert.equal(seen.redirect, 'error', 'a redirect must not carry the relay key to another origin');
  });

  it('turns a thrown fetch into a failed cell', async () => {
    const timeout = Object.assign(new Error('aborted'), { name: 'TimeoutError' });
    const result = await fetchDigestWarmCell({ edition: 'full', lang: 'de' }, {
      env: {},
      fetchImpl: async () => { throw timeout; },
    });
    assert.deepEqual(result, { outcome: 'failed', reason: 'timeout' });
  });
});

describe('digestWarmDelayMs', () => {
  const now = 10_000_000_000;
  const full = DIGEST_WARM_BODY_TTL_MS + DIGEST_WARM_EXPIRY_MARGIN_MS;
  const fresh = (ageMs) => ({ outcome: 'fresh', generatedAt: now - ageMs });

  it('asks again just after the served body expires, whoever built it', () => {
    assert.equal(digestWarmDelayMs(fresh(0), now), full);
    assert.equal(digestWarmDelayMs(fresh(600_000), now), full - 600_000);
    assert.equal(digestWarmDelayMs(fresh(DIGEST_WARM_BODY_TTL_MS - 1), now), DIGEST_WARM_EXPIRY_MARGIN_MS + 1);
  });

  it('retries slowly when a body outlives its TTL, so a skewed clock or a cached copy cannot cause a request storm', () => {
    assert.equal(digestWarmDelayMs(fresh(DIGEST_WARM_BODY_TTL_MS + 60_000), now), DIGEST_WARM_OVERDUE_RETRY_MS);
    assert.equal(digestWarmDelayMs(fresh(30 * 86_400_000), now), DIGEST_WARM_OVERDUE_RETRY_MS);
    assert.ok(DIGEST_WARM_OVERDUE_RETRY_MS >= 30_000);
  });

  it('waits a whole TTL after a replay, a failure, a missing date or a date in the future', () => {
    for (const result of [
      { outcome: 'stale', generatedAt: now - 3_600_000 },
      { outcome: 'failed', reason: 'timeout' },
      { outcome: 'fresh', generatedAt: Number.NaN },
      { outcome: 'fresh' },
      fresh(-3_600_000),
    ]) assert.equal(digestWarmDelayMs(result, now), full, JSON.stringify(result));
  });
});

describe('runDigestWarmLoop', () => {
  // Virtual clock: sleepers wake in time order, so concurrent cell loops interleave.
  const virtualClock = () => {
    let t = 1_000_000_000;
    const sleepers = [];
    return {
      now: () => t,
      sleep: (ms) => new Promise((resolve) => sleepers.push({ at: t + ms, resolve })),
      async runUntil(end) {
        for (;;) {
          for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
          sleepers.sort((a, b) => a.at - b.at);
          if (!sleepers.length || sleepers[0].at > end) { t = end; return; }
          const next = sleepers.shift();
          t = next.at;
          next.resolve();
        }
      },
    };
  };
  const HOUR = 3_600_000;
  const BUILD_MS = 5_000;

  /** A digest cache as the handler keeps it: a body for one TTL, rebuilt by whoever asks after that. */
  const digestCache = (clock) => {
    const bodies = new Map();
    const stats = { builds: 0, requests: 0, holes: [] };
    return {
      stats,
      bodies,
      fetchCell: async (cell) => {
        const key = `${cell.edition}:${cell.lang}`;
        stats.requests += 1;
        const body = bodies.get(key);
        if (body && clock.now() < body.generatedAt + DIGEST_WARM_BODY_TTL_MS) {
          return { outcome: 'fresh', reason: '', generatedAt: body.generatedAt };
        }
        await clock.sleep(BUILD_MS);
        stats.builds += 1;
        const generatedAt = clock.now();
        if (body) stats.holes.push(generatedAt - body.generatedAt - DIGEST_WARM_BODY_TTL_MS);
        bodies.set(key, { generatedAt });
        return { outcome: 'fresh', reason: '', generatedAt };
      },
    };
  };

  it('leaves each cell expired only for the margin plus its own rebuild', async () => {
    const clock = virtualClock();
    const start = clock.now();
    const cache = digestCache(clock);
    void runDigestWarmLoop(cells, { ...clock, fetchCell: cache.fetchCell });
    await clock.runUntil(start + 6 * HOUR);
    assert.ok(cache.stats.holes.length >= cells.length * 20);
    assert.equal(Math.max(...cache.stats.holes), DIGEST_WARM_EXPIRY_MARGIN_MS + BUILD_MS);
    // One rebuild per TTL and no wasted reads: every request built.
    assert.equal(cache.stats.requests, cache.stats.builds);
    assert.ok(cache.stats.builds <= cells.length * Math.ceil((6 * HOUR) / DIGEST_WARM_BODY_TTL_MS));
  });

  it('follows a body somebody else built part-way through its life, as after a relay restart', async () => {
    const clock = virtualClock();
    const start = clock.now();
    const cache = digestCache(clock);
    cache.bodies.set('full:ja', { generatedAt: start - 700_000 });
    void runDigestWarmLoop([{ edition: 'full', lang: 'ja' }], { ...clock, fetchCell: cache.fetchCell });
    await clock.runUntil(start + 210_000);
    assert.equal(cache.stats.builds, 1);
    assert.deepEqual(cache.stats.holes, [DIGEST_WARM_EXPIRY_MARGIN_MS + BUILD_MS]);
  });

  it('asks again at once when a slow cache write keeps the body a few seconds past generatedAt plus the TTL', async () => {
    const clock = virtualClock();
    const start = clock.now();
    const PUBLISH_MS = 5_000; // the handler's Redis budget for the write
    let body = null;
    const holes = [];
    void runDigestWarmLoop([{ edition: 'full', lang: 'ja' }], {
      ...clock,
      fetchCell: async () => {
        if (!body || clock.now() >= body.expiresAt) {
          await clock.sleep(BUILD_MS);
          const generatedAt = clock.now();
          await clock.sleep(PUBLISH_MS);
          if (body) holes.push(clock.now() - body.expiresAt);
          body = { generatedAt, expiresAt: clock.now() + DIGEST_WARM_BODY_TTL_MS };
        }
        return { outcome: 'fresh', reason: '', generatedAt: body.generatedAt };
      },
    });
    await clock.runUntil(start + 2 * HOUR);
    assert.ok(holes.length >= 7);
    assert.ok(Math.max(...holes) <= DIGEST_WARM_EXPIRY_MARGIN_MS + BUILD_MS + PUBLISH_MS, `hole ${Math.max(...holes)} ms`);
  });

  it('starts first requests evenly across the spread without waiting for earlier ones', async () => {
    const clock = virtualClock();
    const start = clock.now();
    const startedAt = [];
    void runDigestWarmLoop(cells.slice(0, 3), {
      ...clock,
      spreadMs: 600_000,
      fetchCell: () => { startedAt.push(clock.now() - start); return new Promise(() => {}); },
    });
    await clock.runUntil(start + 700_000);
    assert.deepEqual(startedAt, [0, 300_000, 600_000]);
  });

  it('keeps a failing cell on the normal cadence and does not disturb the others', async () => {
    const clock = virtualClock();
    const start = clock.now();
    const calls = { pt: 0, de: 0 };
    const heartbeats = [];
    void runDigestWarmLoop([{ edition: 'full', lang: 'pt' }, { edition: 'full', lang: 'de' }], {
      ...clock,
      fetchCell: async (cell) => {
        calls[cell.lang] += 1;
        if (cell.lang === 'pt') throw new Error('boom');
        return { outcome: 'fresh', reason: '', generatedAt: clock.now(), feedTotal: 10, feedCompleted: 9 };
      },
      onHeartbeat: async (summary) => { heartbeats.push(summary); throw new Error('redis down'); },
    });
    await clock.runUntil(start + HOUR);
    assert.ok(calls.pt >= 4 && calls.pt <= 5, `pt asked ${calls.pt} times`);
    assert.ok(calls.de >= 4 && calls.de <= 5, `de asked ${calls.de} times`);
    // A heartbeat that fails to write does not stop the next one.
    assert.equal(heartbeats.length, 4);
    const summary = heartbeats.at(-1);
    assert.equal(summary.fresh, 1);
    assert.equal(summary.failed, 1);
    assert.deepEqual(summary.failures, ['full:pt:error']);
    assert.deepEqual(summary.languages.de, { cells: 1, served: 1, feedTotal: 10, feedCompleted: 9 });
    assert.deepEqual(summary.languages.pt, { cells: 1, served: 0, feedTotal: 0, feedCompleted: 0 });
  });

  it('does not vouch for cells whose requests stopped answering', async () => {
    const clock = virtualClock();
    const start = clock.now();
    const heartbeats = [];
    let asked = 0;
    void runDigestWarmLoop([{ edition: 'full', lang: 'en' }], {
      ...clock,
      fetchCell: () => (asked++ === 0
        ? Promise.resolve({ outcome: 'fresh', reason: '', generatedAt: clock.now() })
        : new Promise(() => {})),
      onHeartbeat: async (summary) => { heartbeats.push(summary); },
    });
    await clock.runUntil(start + HOUR);
    assert.equal(shouldPublishDigestWarmHeartbeat(heartbeats[0]), true);
    assert.deepEqual(heartbeats.at(-1).failures, ['full:en:overdue']);
    assert.equal(shouldPublishDigestWarmHeartbeat(heartbeats.at(-1)), false);
  });
});

describe('heartbeat', () => {
  const summary = (outcomes) => summarizeDigestWarm(
    outcomes.map((outcome, i) => ({ edition: 'full', lang: `l${i}`, outcome, reason: outcome === 'fresh' ? '' : 'x' })),
    1,
  );

  it('vouches for a cycle where at least half the cells served news', () => {
    assert.equal(shouldPublishDigestWarmHeartbeat(summary(['fresh', 'stale', 'failed', 'failed'])), true);
    assert.equal(summary(['fresh', 'stale', 'failed', 'failed']).recordCount, 2);
  });

  it('withholds the heartbeat when most cells failed or there were none', () => {
    assert.equal(shouldPublishDigestWarmHeartbeat(summary(['fresh', 'failed', 'failed'])), false);
    assert.equal(shouldPublishDigestWarmHeartbeat(summary([])), false);
  });

  it('health budget survives a cycle that a relay restart killed (#11970)', async () => {
    // Three missed heartbeats, plus the first pass a restart starts over:
    // restarts at 05:48, 05:53 and 06:04 each killed a pass partway, so the next
    // heartbeat came 53.5 min after the last against a 51-minute budget (WORLDMONITOR-1GC).
    const { __testing__ } = await import('../api/health.js');
    const { maxStaleMin } = __testing__.SEED_META.newsDigestWarmRelayHeartbeat;
    const firstPassMs = DIGEST_WARM_SPREAD_MS + DIGEST_WARM_REQUEST_TIMEOUT_MS;
    assert.ok(
      maxStaleMin * 60_000 >= 3 * DIGEST_WARM_HEARTBEAT_INTERVAL_MS + firstPassMs,
      `maxStaleMin ${maxStaleMin} must cover three intervals plus one first pass`,
    );
    // A late heartbeat must read as STALE_SEED, not EMPTY.
    assert.ok(DIGEST_WARM_HEARTBEAT_TTL_SECONDS > (maxStaleMin + 1) * 60);
  });

  it('counts a cell until its next answer is due', () => {
    assert.ok(DIGEST_WARM_RESULT_MAX_AGE_MS > DIGEST_WARM_BODY_TTL_MS + DIGEST_WARM_EXPIRY_MARGIN_MS + DIGEST_WARM_REQUEST_TIMEOUT_MS);
  });

  it('is the key health probes, with the activation marker health softens on', () => {
    const health = readFileSync(join(root, 'api/health.js'), 'utf8');
    assert.ok(health.includes(`newsDigestWarmRelayHeartbeat: '${DIGEST_WARM_HEARTBEAT_KEY}'`));
    assert.ok(health.includes(`activationKey: '${DIGEST_WARM_ACTIVATION_KEY}'`));
    assert.ok(health.includes('newsDigestWarmRelayHeartbeat: SEED_META.newsDigestWarmRelayHeartbeat.activationKey'));
  });
});

describe('relay wiring', () => {
  const relay = readFileSync(join(root, 'scripts/ais-relay.cjs'), 'utf8');
  const dockerfile = readFileSync(join(root, 'Dockerfile.relay'), 'utf8');

  it('starts the warm loop over the generated cells', () => {
    assert.match(relay, /const DIGEST_WARM_CELLS = requireShared\('news-digest-warm-cells\.json'\);/);
    assert.match(relay, /^ {2}startDigestWarmLoop\(\);$/m);
    assert.match(relay, /runDigestWarmLoop\(DIGEST_WARM_CELLS, \{\s*fetchCell: \(cell\) => fetchDigestWarmCell\(cell, \{ userAgent: CHROME_UA, relayKey: RELAY_API_KEY \}\),\s*onHeartbeat: publishDigestWarmHeartbeat,\s*\}\)\.catch\(/);
  });

  it('ships the module and the cell list in the relay image', () => {
    assert.ok(dockerfile.includes('COPY scripts/lib/news-digest-warm.cjs ./scripts/lib/news-digest-warm.cjs'));
    assert.ok(dockerfile.includes('COPY scripts/shared/news-digest-warm-cells.json ./scripts/shared/news-digest-warm-cells.json'));
  });
});
