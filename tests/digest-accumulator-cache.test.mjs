import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BASE_STORY_TRACK_FIELDS,
  createDigestAccumulatorCache,
  parseZRangeWithScores,
} from '../scripts/lib/digest-accumulator-cache.mjs';
import { readStoryTracksChunked } from '../scripts/lib/story-track-batch-reader.mjs';
import { scanAndEnqueueWatchlistStoryEvents } from '../scripts/lib/watchlist-story-scan.mjs';
import { buildTickerDictionary } from '../shared/ticker-extract.js';

describe('digest-accumulator-cache', () => {
  it('parses ZRANGEBYSCORE WITHSCORES pairs and ignores malformed entries', () => {
    assert.deepEqual(parseZRangeWithScores(['h1', '1000', 'h2', '2000', '', '3000', 'h3', 'NaN']), [
      { hash: 'h1', scoreMs: 1000 },
      { hash: 'h2', scoreMs: 2000 },
    ]);
    assert.equal(parseZRangeWithScores(null), null);
  });

  it('loads each accumulator and story hash once across users with distinct lastSentAt windows and widens incrementally', async () => {
    let clock = 7_000;
    const zrangeCalls = [];
    const hmgetCalls = [];
    const smembersCalls = [];

    const zset = new Map([
      ['digest:accumulator:v1:full:en', [
        { hash: 'old-week', scoreMs: 1_000 },
        { hash: 'day-a', scoreMs: 5_000 },
        { hash: 'day-b', scoreMs: 8_000 },
      ]],
    ]);
    const tracks = new Map([
      ['old-week', { title: 'Weekly story', currentScore: '80', severity: 'high', 'corroboration:full:en': '2' }],
      ['day-a', { title: 'Daily story A', currentScore: '75', severity: 'high', 'corroboration:full:en': '3' }],
      ['day-b', { title: 'Daily story B', currentScore: '90', severity: 'critical', 'corroboration:full:en': '4' }],
    ]);
    const sources = new Map([
      ['day-a', ['Reuters', 'AP']],
      ['day-b', ['BBC']],
    ]);

    const upstashRest = async (...args) => {
      if (args[0] === 'ZRANGEBYSCORE') {
        zrangeCalls.push(args);
        assert.equal(args[4], 'WITHSCORES');
        const min = Number(args[2]);
        const max = Number(args[3]);
        return (zset.get(args[1]) ?? [])
          .filter((e) => e.scoreMs >= min && e.scoreMs <= max)
          .flatMap((e) => [e.hash, String(e.scoreMs)]);
      }
      throw new Error(`unexpected upstashRest: ${args.join(' ')}`);
    };

    const upstashPipeline = async (commands) => {
      if (commands[0]?.[0] === 'HMGET') {
        hmgetCalls.push(commands);
        return commands.map((cmd) => {
          const hash = cmd[1].replace('story:track:v1:', '');
          const row = tracks.get(hash) ?? {};
          return { result: cmd.slice(2).map((field) => row[field] ?? null) };
        });
      }
      if (commands[0]?.[0] === 'SMEMBERS') {
        smembersCalls.push(commands);
        return commands.map((cmd) => {
          const hash = cmd[1].replace('story:sources:v1:', '');
          return { result: sources.get(hash) ?? [] };
        });
      }
      throw new Error(`unexpected pipeline: ${JSON.stringify(commands)}`);
    };

    const cache = createDigestAccumulatorCache({
      now: () => clock,
      upstashRest,
      upstashPipeline,
      readStoryTracksChunked,
    });

    const fields = [...BASE_STORY_TRACK_FIELDS, 'corroboration:full:en'];

    // A refresh moved day-b beyond the run start (7_000) before the
    // first read. Pin each accumulator separately and reuse that bound.
    clock = 10_000;
    // User 1: 24h window [4_000, 10_000] -> loads day-a and day-b.
    const w1 = await cache.getAccumulatorWindow('digest:accumulator:v1:full:en', 4_000, fields);
    assert.deepEqual(w1?.hashes, ['day-a', 'day-b']);
    assert.equal(zrangeCalls.length, 1);
    assert.equal(zrangeCalls[0][3], '10000');
    clock = 12_000;
    assert.equal(hmgetCalls.length, 1);
    assert.equal(hmgetCalls[0].length, 2);

    // User 2: narrower window [6_000, 10_000] (different ms lastSentAt) -> 0 Redis calls!
    const w2 = await cache.getAccumulatorWindow('digest:accumulator:v1:full:en', 6_000, fields);
    assert.deepEqual(w2?.hashes, ['day-b']);
    assert.equal(zrangeCalls.length, 1, 'narrower window must not re-query ZRANGEBYSCORE');
    assert.equal(hmgetCalls.length, 1, 'narrower window must not re-fetch HMGET');

    // User 3: wider weekly window [0, 10_000] -> widens only [0, 4_000] and HMGETs only old-week!
    const w3 = await cache.getAccumulatorWindow('digest:accumulator:v1:full:en', 0, fields);
    assert.deepEqual(w3?.hashes, ['old-week', 'day-a', 'day-b']);
    assert.equal(zrangeCalls.length, 2);
    assert.deepEqual(zrangeCalls[1].slice(2, 4), ['0', '4000']);
    assert.equal(hmgetCalls.length, 2);
    assert.equal(hmgetCalls[1].length, 1, 'only newly discovered hash old-week should be HMGET-fetched');
    assert.equal(hmgetCalls[1][0][1], 'story:track:v1:old-week');

    await cache.getAccumulatorWindow('digest:accumulator:v1:tech:en', 0, fields);
    assert.equal(zrangeCalls[2][3], '12000');
    // Sources cache fetches each hash at most once across calls.
    const s1 = await cache.getSourcesForHashes(['day-a', 'day-b']);
    assert.deepEqual(s1.get('day-a'), ['Reuters', 'AP']);
    assert.equal(smembersCalls.length, 1);
    const s2 = await cache.getSourcesForHashes(['day-a', 'day-b']);
    assert.deepEqual(s2.get('day-b'), ['BBC']);
    assert.equal(smembersCalls.length, 1, 'repeat source lookups must hit in-memory cache');
  });

  it('preserves bail-on-failure (returns null) when a track chunk fails and does not cache unconfirmed hashes', async () => {
    let failTrackRead = true;
    const upstashRest = async (...args) => {
      if (args[0] === 'ZRANGEBYSCORE') return ['h1', '5000'];
      throw new Error(`unexpected ${args[0]}`);
    };
    const upstashPipeline = async (commands) => {
      if (failTrackRead) return [];
      return commands.map(() => ({ result: ['Title 1'] }));
    };

    const cache = createDigestAccumulatorCache({
      upstashRest,
      upstashPipeline,
      readStoryTracksChunked,
    });

    const first = await cache.getAccumulatorWindow('digest:accumulator:v1:full:en', 0, ['title']);
    assert.equal(first, null, 'chunk failure must bail with null');

    failTrackRead = false;
    const retry = await cache.getAccumulatorWindow('digest:accumulator:v1:full:en', 0, ['title']);
    assert.deepEqual(retry?.hashes, ['h1']);
    assert.deepEqual(retry?.trackResults[0]?.result, ['title', 'Title 1']);
  });

  it('shares loaded tracks and sources between watchlist scan and subsequent digest builds', async () => {
    let hmgetExecutions = 0;
    let smembersExecutions = 0;
    const upstashRest = async (...args) => {
      if (args[0] === 'ZRANGEBYSCORE') {
        return args[1].includes(':full:') ? ['h1', '9000'] : [];
      }
      if (args[0] === 'SET') return 'OK';
      if (args[0] === 'LPUSH') return 1;
      throw new Error(`unexpected ${args[0]}`);
    };
    const upstashPipeline = async (commands) => {
      if (commands[0]?.[0] === 'HMGET') {
        hmgetExecutions += 1;
        return commands.map((cmd) => ({
          result: cmd.slice(2).map((field) => {
            if (field === 'title') return 'Microsoft faces antitrust probe';
            if (field === 'currentScore') return '82';
            if (field === 'severity') return 'high';
            if (field === 'link') return 'https://www.reuters.com/technology/msft';
            return null;
          }),
        }));
      }
      if (commands[0]?.[0] === 'SMEMBERS') {
        smembersExecutions += 1;
        return commands.map(() => ({ result: ['Reuters'] }));
      }
      throw new Error(`unexpected pipeline: ${JSON.stringify(commands)}`);
    };

    const cache = createDigestAccumulatorCache({
      upstashRest,
      upstashPipeline,
      readStoryTracksChunked,
    });
    const fullFields = [...BASE_STORY_TRACK_FIELDS, 'corroboration:full:en'];
    const dictionary = buildTickerDictionary([{ symbol: 'MSFT', name: 'Microsoft' }]);

    const scanResult = await scanAndEnqueueWatchlistStoryEvents(10_000, {
      env: { WATCHLIST_STORY_SCORE_MIN: '69' },
      upstashRest,
      accumulatorCache: cache,
      fieldsForAccumulator: () => fullFields,
      tickerDictionary: dictionary,
      logger: { log() {}, warn() {} },
    });
    assert.equal(scanResult.enqueued, 1);
    assert.equal(hmgetExecutions, 1);
    assert.equal(smembersExecutions, 1);

    // Subsequent digest read on the same full:en window pays zero HMGET and zero SMEMBERS!
    const digestWin = await cache.getAccumulatorWindow('digest:accumulator:v1:full:en', 5_000, fullFields);
    assert.deepEqual(digestWin?.hashes, ['h1']);
    const digestSources = await cache.getSourcesForHashes(['h1']);
    assert.deepEqual(digestSources.get('h1'), ['Reuters']);
    assert.equal(hmgetExecutions, 1);
    assert.equal(smembersExecutions, 1);
  });

  it('deduplicates overlapping story hashes across watchlist accumulators without refetching base fields', async () => {
    const hmgetCalls = [];
    const upstashRest = async (...args) => {
      if (args[0] === 'ZRANGEBYSCORE') {
        if (args[1].includes(':full:')) return ['shared1', '9000'];
        if (args[1].includes(':finance:')) return ['shared1', '9000', 'finOnly', '9500'];
        return [];
      }
      if (args[0] === 'SET') return 'OK';
      if (args[0] === 'LPUSH') return 1;
      throw new Error(`unexpected ${args[0]}`);
    };
    const upstashPipeline = async (commands) => {
      if (commands[0]?.[0] === 'HMGET') {
        for (const cmd of commands) {
          hmgetCalls.push({ key: cmd[1], fields: cmd.slice(2) });
        }
        return commands.map((cmd) => ({
          result: cmd.slice(2).map((field) => {
            if (field === 'title') return cmd[1].endsWith('shared1') ? 'Microsoft earnings beat' : 'Nvidia chip demand surges';
            if (field === 'currentScore') return '80';
            if (field === 'severity') return 'high';
            if (field === 'link') return 'https://www.reuters.com/markets/story';
            if (field.startsWith('corroboration:')) return 'corroborated|2';
            return null;
          }),
        }));
      }
      if (commands[0]?.[0] === 'SMEMBERS') {
        return commands.map(() => ({ result: ['Reuters'] }));
      }
      throw new Error(`unexpected pipeline: ${JSON.stringify(commands)}`);
    };

    const cache = createDigestAccumulatorCache({
      upstashRest,
      upstashPipeline,
      readStoryTracksChunked,
    });
    const fieldsForAccumulator = (accKey) => {
      const variant = accKey.split(':')[3];
      return [...BASE_STORY_TRACK_FIELDS, `corroboration:${variant}:en`];
    };
    const dictionary = buildTickerDictionary([
      { symbol: 'MSFT', name: 'Microsoft' },
      { symbol: 'NVDA', name: 'Nvidia' },
    ]);

    const scanResult = await scanAndEnqueueWatchlistStoryEvents(10_000, {
      env: { WATCHLIST_STORY_SCORE_MIN: '69' },
      upstashRest,
      accumulatorCache: cache,
      fieldsForAccumulator,
      tickerDictionary: dictionary,
      logger: { log() {}, warn() {} },
    });

    assert.equal(scanResult.enqueued, 2);
    const sharedReads = hmgetCalls.filter((c) => c.key === 'story:track:v1:shared1');
    assert.equal(sharedReads.length, 2, 'shared1 fetched once for full:en base+corroboration, then only corroboration:finance:en');
    assert.ok(sharedReads[0].fields.includes('title'));
    assert.deepEqual(
      sharedReads[1].fields,
      ['corroboration:finance:en'],
      'overlapping hash must not re-fetch BASE_STORY_TRACK_FIELDS on the second accumulator',
    );
    const finOnlyReads = hmgetCalls.filter((c) => c.key === 'story:track:v1:finOnly');
    assert.equal(finOnlyReads.length, 1);
    assert.ok(finOnlyReads[0].fields.includes('title'));
    assert.ok(finOnlyReads[0].fields.includes('corroboration:finance:en'));
  });

  it('marks window incomplete on per-row HMGET errors and retries failed hashes on next call', async () => {
    let failOnce = true;
    const upstashRest = async () => ['h1', '1000', 'h2', '2000'];
    const upstashPipeline = async (commands) => {
      return commands.map((cmd) => {
        if (failOnce && cmd[1] === 'story:track:v1:h2') {
          failOnce = false;
          return { error: 'ERR transient row error' };
        }
        return { result: ['Title', 'high'] };
      });
    };

    const cache = createDigestAccumulatorCache({
      upstashRest,
      upstashPipeline,
      readStoryTracksChunked,
    });

    const first = await cache.getAccumulatorWindow('digest:accumulator:v1:full:en', 500, ['title', 'severity']);
    assert.ok(first !== null);
    assert.equal(first.incomplete, true, 'per-row HMGET error must flag window as incomplete');
    assert.deepEqual(first.trackResults[1], { result: [] });

    const second = await cache.getAccumulatorWindow('digest:accumulator:v1:full:en', 500, ['title', 'severity']);
    assert.ok(second !== null);
    assert.equal(second.incomplete, false, 'retry after recovery succeeds completely');
    assert.deepEqual(second.trackResults[1], { result: ['title', 'Title', 'severity', 'high'] });
  });

  it('keeps a recovered overlapping-hash track result during sequential watchlist scan', async () => {
    let failFirstSharedRead = true;
    const upstashRest = async (...args) => {
      if (args[0] === 'ZRANGEBYSCORE') {
        if (args[1].includes(':full:')) return ['shared1', '9000'];
        if (args[1].includes(':finance:')) return ['shared1', '9000'];
        return [];
      }
      if (args[0] === 'SET') return 'OK';
      if (args[0] === 'LPUSH') return 1;
      throw new Error(`unexpected ${args[0]}`);
    };
    const upstashPipeline = async (commands) => {
      if (commands[0]?.[0] === 'HMGET') {
        return commands.map((cmd) => {
          if (failFirstSharedRead && cmd[1] === 'story:track:v1:shared1') {
            failFirstSharedRead = false;
            return { error: 'ERR transient full:en row failure' };
          }
          return {
            result: cmd.slice(2).map((field) => {
              if (field === 'title') return 'Microsoft earnings beat';
              if (field === 'currentScore') return '80';
              if (field === 'severity') return 'high';
              if (field === 'link') return 'https://www.reuters.com/markets/story';
              return null;
            }),
          };
        });
      }
      if (commands[0]?.[0] === 'SMEMBERS') {
        return commands.map(() => ({ result: ['Reuters'] }));
      }
      throw new Error(`unexpected pipeline: ${JSON.stringify(commands)}`);
    };

    const cache = createDigestAccumulatorCache({
      upstashRest,
      upstashPipeline,
      readStoryTracksChunked,
    });
    const dictionary = buildTickerDictionary([{ symbol: 'MSFT', name: 'Microsoft' }]);
    const scanResult = await scanAndEnqueueWatchlistStoryEvents(10_000, {
      env: { WATCHLIST_STORY_SCORE_MIN: '69' },
      upstashRest,
      accumulatorCache: cache,
      fieldsForAccumulator: () => [...BASE_STORY_TRACK_FIELDS],
      tickerDictionary: dictionary,
      logger: { log() {}, warn() {} },
    });

    assert.equal(scanResult.enqueued, 1, 'recovered finance:en read must replace empty full:en row');
  });

  it('omits failed SMEMBERS rows from the returned Map while preserving confirmed empty sets and retries failed hashes', async () => {
    let failSecondHash = true;
    const cache = createDigestAccumulatorCache({
      upstashRest: async () => [],
      upstashPipeline: async (commands) =>
        commands.map((cmd) => {
          if (cmd[1] === 'story:sources:v1:empty-confirmed') return { result: [] };
          if (cmd[1] === 'story:sources:v1:flaky') {
            if (failSecondHash) {
              failSecondHash = false;
              return { error: 'ERR transient SMEMBERS row error' };
            }
            return { result: ['Reuters'] };
          }
          return { result: ['AP'] };
        }),
      readStoryTracksChunked,
    });

    const first = await cache.getSourcesForHashes(['ok', 'empty-confirmed', 'flaky']);
    assert.deepEqual(first.get('ok'), ['AP']);
    assert.equal(first.has('empty-confirmed'), true);
    assert.deepEqual(first.get('empty-confirmed'), []);
    assert.equal(
      first.has('flaky'),
      false,
      'failed SMEMBERS hash must be omitted from Map so callers can detect incomplete source hydration',
    );

    const second = await cache.getSourcesForHashes(['ok', 'empty-confirmed', 'flaky']);
    assert.equal(second.has('flaky'), true);
    assert.deepEqual(second.get('flaky'), ['Reuters']);
  });

  it('throws on invalid SMEMBERS pipeline response and returns null without caching when ZRANGEBYSCORE fails', async () => {
    let failRange = true;
    const cache = createDigestAccumulatorCache({
      upstashRest: async () => {
        if (failRange) {
          failRange = false;
          return null;
        }
        return ['h1', '1000'];
      },
      upstashPipeline: async (commands) => {
        if (commands[0]?.[0] === 'SMEMBERS') return []; // short response
        return commands.map(() => ({ result: ['Story Title', 'high'] }));
      },
      readStoryTracksChunked,
    });

    await assert.rejects(
      () => cache.getSourcesForHashes(['h1']),
      /Invalid story:sources SMEMBERS pipeline response/,
    );
    assert.equal(
      await cache.getAccumulatorWindow('digest:accumulator:v1:full:en', 500, ['title', 'severity']),
      null,
      'ZRANGEBYSCORE null must return null without caching an empty range',
    );
    const recovered = await cache.getAccumulatorWindow('digest:accumulator:v1:full:en', 500, ['title', 'severity']);
    assert.ok(recovered !== null);
    assert.deepEqual(recovered.hashes, ['h1']);
  });

  it('isolates single-accumulator ZRANGEBYSCORE failure in watchlist scan while still bailing on track-chunk failure', async () => {
    let failFinanceRange = true;
    let failTrackChunks = false;
    const upstashRest = async (...args) => {
      if (args[0] === 'ZRANGEBYSCORE') {
        if (args[1].includes(':full:')) return ['full1', '9000'];
        if (args[1].includes(':finance:')) {
          if (failFinanceRange) return null;
          return ['fin1', '9500'];
        }
        return [];
      }
      if (args[0] === 'SET') return 'OK';
      if (args[0] === 'LPUSH') return 1;
      throw new Error(`unexpected ${args[0]}`);
    };
    const upstashPipeline = async (commands) => {
      if (commands[0]?.[0] === 'HMGET') {
        if (failTrackChunks) return [];
        return commands.map((cmd) => ({
          result: cmd.slice(2).map((field) => {
            if (field === 'title') {
              return cmd[1].endsWith('full1')
                ? 'Microsoft unveils new cloud chips'
                : 'Nvidia raises quarterly guidance';
            }
            if (field === 'currentScore') return '85';
            if (field === 'severity') return 'high';
            if (field === 'link') return 'https://www.reuters.com/markets/story';
            return null;
          }),
        }));
      }
      if (commands[0]?.[0] === 'SMEMBERS') {
        return commands.map(() => ({ result: ['Reuters'] }));
      }
      throw new Error(`unexpected pipeline: ${JSON.stringify(commands)}`);
    };

    const cache = createDigestAccumulatorCache({
      upstashRest,
      upstashPipeline,
      readStoryTracksChunked,
    });
    const dictionary = buildTickerDictionary([
      { symbol: 'MSFT', name: 'Microsoft' },
      { symbol: 'NVDA', name: 'Nvidia' },
    ]);

    const isolated = await scanAndEnqueueWatchlistStoryEvents(10_000, {
      env: { WATCHLIST_STORY_SCORE_MIN: '69' },
      upstashRest,
      accumulatorCache: cache,
      fieldsForAccumulator: () => [...BASE_STORY_TRACK_FIELDS],
      tickerDictionary: dictionary,
      logger: { log() {}, warn() {} },
    });
    assert.equal(isolated.skipped, undefined, 'single accumulator ZRANGEBYSCORE failure must not abort the scan');
    assert.equal(isolated.enqueued, 1, 'already-loaded full:en event must still enqueue');

    // Failed finance:en range must not have been cached as empty, and a
    // subsequent story-track chunk failure must still bail the whole tick.
    failFinanceRange = false;
    failTrackChunks = true;
    const trackBail = await scanAndEnqueueWatchlistStoryEvents(10_000, {
      env: { WATCHLIST_STORY_SCORE_MIN: '69' },
      upstashRest,
      accumulatorCache: cache,
      fieldsForAccumulator: () => [...BASE_STORY_TRACK_FIELDS],
      tickerDictionary: dictionary,
      logger: { log() {}, warn() {} },
    });
    assert.equal(trackBail.skipped, 'track_read_failed', 'track-chunk failure must preserve whole-tick bail-out');
    assert.equal(trackBail.enqueued, 0);
  });
});
