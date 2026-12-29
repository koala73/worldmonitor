import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
process.env.UPSTASH_REDIS_REST_URL ??= 'https://stub.upstash.io';
process.env.UPSTASH_REDIS_REST_TOKEN ??= 'stub-token';
process.env.CONVEX_URL ??= 'https://stub.convex.cloud';
process.env.CONVEX_NOTIFICATION_RELAY_SECRET ??= 'stub-secret';
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, ...rest) {
  if (request === 'resend') return { Resend: class {} };
  if (request === 'convex/browser') return { ConvexHttpClient: class { async query() {} } };
  return originalLoad.call(this, request, parent, ...rest);
};
const {
  BEAT_ID_SET,
  classifyStoryBeats,
  classifyEventBeats,
  eventMatchesBeatScope,
} = require('../scripts/lib/beat-classifier.cjs');
const {
  freeTierBeatScope,
  FREE_DELIVERY_MAX_BEATS,
} = require('../scripts/lib/free-tier-delivery.cjs');
const {
  reorderForFollowedBias,
  composeBriefFromDigestStories,
} = await import('../scripts/lib/brief-compose.mjs');
const {
  eventMatchesDeliveryScope,
  shouldNotify,
} = require('../scripts/notification-relay.cjs');
const { BEAT_IDS, FREE_TIER_BEAT_LIMIT } = await import('../shared/beats.ts');
const { briefFollowedBeatsScope } = await import('../scripts/lib/digest-email-html.mjs');

describe('Horizontal beats delivery — beat classifier', () => {
  it('classifies digest stories across all 6 flagship beats via category and keywords', () => {
    assert.deepEqual(
      classifyStoryBeats({ primaryTitle: 'Brent crude surges after OPEC+ output cut' }),
      ['energy'],
    );
    assert.deepEqual(
      classifyStoryBeats({ primaryTitle: 'Oil tanker rerouted around Bab el-Mandeb chokepoint' }),
      ['shipping'],
    );
    assert.deepEqual(
      classifyStoryBeats({ primaryTitle: 'China announces export ban on rare earth minerals' }),
      ['commodities'],
    );
    assert.deepEqual(
      classifyStoryBeats({ primaryTitle: 'NOTAM airspace closed following overnight missile barrage' }),
      ['conflict'],
    );
    assert.deepEqual(
      classifyStoryBeats({ primaryTitle: 'Subsea cable fault triggers widespread BGP outage' }),
      ['cyber'],
    );
    assert.deepEqual(
      classifyStoryBeats({ primaryTitle: 'Federal Reserve signals rate cut as inflation cools' }),
      ['macro'],
    );
    // Category mapping works even when headline has generic phrasing
    assert.deepEqual(
      classifyStoryBeats({ category: 'maritime', primaryTitle: 'Unusual congestion reported' }),
      ['shipping'],
    );
    assert.deepEqual(
      classifyStoryBeats({ category: 'economic', primaryTitle: 'Quarterly outlook revised' }),
      ['macro'],
    );
    // Avoids false positives (including non-cyber infrastructure) and ignores inherited Object.prototype keys
    assert.deepEqual(
      classifyStoryBeats({ category: 'general', primaryTitle: 'Local museum opens renaissance exhibition' }),
      [],
    );
    assert.deepEqual(
      classifyStoryBeats({ category: 'infrastructure', primaryTitle: 'Train derailment in Ohio' }),
      [],
    );
    assert.deepEqual(
      classifyStoryBeats({ category: 'constructor', primaryTitle: 'Routine update' }),
      [],
    );
    assert.deepEqual(
      classifyEventBeats({ eventType: 'toString', payload: { category: '__proto__' } }),
      [],
    );
    // Unknown event types never fall through to keyword matching
    assert.deepEqual(
      classifyEventBeats({ eventType: 'weather_alert', payload: { title: 'Ransomware warning issued' } }),
      [],
    );
    // Single-stock market_alert without macro keywords does not classify as macro
    assert.deepEqual(
      classifyEventBeats({ eventType: 'market_alert', payload: { title: 'ACME Corp drops 5% after earnings' } }),
      [],
    );
  });

  it('classifies realtime relay events by eventType, explicit payload tag, and keywords', () => {
    assert.deepEqual(classifyEventBeats({ eventType: 'cyber_threat', payload: {} }), ['cyber']);
    assert.deepEqual(classifyEventBeats({ eventType: 'chokepoint_disruption', payload: {} }), ['shipping']);
    assert.deepEqual(classifyEventBeats({ eventType: 'conflict_escalation', payload: {} }), ['conflict']);
    assert.deepEqual(
      classifyEventBeats({
        eventType: 'market_alert',
        payload: { title: 'Brent crude oil spikes 7% on refinery fire and inflation fears' },
      }),
      ['energy', 'macro'],
    );
    assert.deepEqual(
      classifyEventBeats({
        eventType: 'rss_alert',
        payload: { title: 'LNG pipeline outage hits European gas supply' },
      }),
      ['energy'],
    );
    assert.deepEqual(
      classifyEventBeats({
        eventType: 'rss_alert',
        payload: { beat: 'commodities', title: 'Generic supply notice' },
      }),
      ['commodities'],
    );
  });

  it('matches eventMatchesBeatScope cleanly and ignores invalid entries', () => {
    const ev = { eventType: 'cyber_threat', payload: { countryCode: 'DE' } };
    assert.equal(eventMatchesBeatScope(ev, ['cyber']), true);
    assert.equal(eventMatchesBeatScope(ev, ['CYBER']), true);
    assert.equal(eventMatchesBeatScope(ev, ['energy', 'bogus']), false);
    assert.equal(eventMatchesBeatScope(ev, []), false);
    assert.equal(eventMatchesBeatScope(ev, null), false);
  });
});

describe('Horizontal beats delivery — digest brief composer bias', () => {
  it('lifts followed-beat stories within their severity lane without displacing critical stories (R10)', () => {
    const stories = [
      { id: 'c1', threatLevel: 'critical', countryCode: 'JP', primaryTitle: 'Major earthquake strikes Honshu' },
      { id: 'h1', threatLevel: 'high', countryCode: 'FR', primaryTitle: 'Parliament debates budget bill' },
      { id: 'h2', threatLevel: 'high', countryCode: 'SA', primaryTitle: 'Brent crude surges on refinery outage' },
      { id: 'h3', threatLevel: 'high', countryCode: 'BR', primaryTitle: 'Municipal transport strike continues' },
      { id: 'm1', threatLevel: 'medium', countryCode: 'NO', primaryTitle: 'LNG pipeline maintenance extended' },
    ];
    const reordered = reorderForFollowedBias(stories, null, new Set(['energy']));
    assert.deepEqual(
      reordered.map((s) => s.id),
      ['c1', 'h2', 'h1', 'h3', 'm1'],
    );
  });

  it('returns the original array reference when no stories match the followed beats', () => {
    const stories = [
      { id: 'h1', threatLevel: 'high', countryCode: 'FR', primaryTitle: 'Parliament debates budget bill' },
    ];
    const reordered = reorderForFollowedBias(stories, null, new Set(['shipping']));
    assert.equal(reordered, stories);
  });

  it('preserves beat preference end-to-end through composeBriefFromDigestStories even when unfollowed story scores higher in the same lane', () => {
    const digestStories = [
      {
        title: 'Major earthquake strikes Honshu coast',
        description: 'Seismic alert issued after offshore quake.',
        link: 'https://example.com/quake',
        sources: ['Reuters'],
        severity: 'critical',
        currentScore: 90,
        category: 'disaster',
        countryCode: 'JP',
        storyHash: 'hash_crit',
      },
      {
        title: 'Parliament debates annual budget reforms in Paris',
        description: 'Lawmakers vote on fiscal measures.',
        link: 'https://example.com/budget',
        sources: ['AP News'],
        severity: 'high',
        currentScore: 80,
        category: 'politics',
        countryCode: 'FR',
        storyHash: 'hash_unfollowed_80',
      },
      {
        title: 'Brent crude surges after OPEC+ output cut and refinery fire',
        description: 'Energy markets tighten on supply disruption.',
        link: 'https://example.com/oil',
        sources: ['Bloomberg'],
        severity: 'high',
        currentScore: 79,
        category: 'energy',
        countryCode: 'SA',
        storyHash: 'hash_energy_79',
      },
    ];
    const envelope = composeBriefFromDigestStories(
      { userId: 'user_beat_e2e', sensitivity: 'high', digestTimezone: 'UTC' },
      digestStories,
      { clusters: 3, multiSource: 3, critical: 1, high: 2, sources: 3, regions: 3 },
      { nowMs: Date.parse('2026-12-10T08:00:00Z'), followedBeats: ['energy'] },
    );
    assert.ok(envelope?.data?.stories?.length === 3);
    // Critical stays #1 (R10); followed Energy story (score 79) beats unfollowed high story (score 80).
    assert.match(envelope.data.stories[0].headline, /earthquake/i);
    assert.match(envelope.data.stories[1].headline, /Brent crude/i);
    assert.match(envelope.data.stories[2].headline, /Parliament debates/i);

    // Followed-country tiebreak also lifts lower-scored followed country in same lane (#7).
    const countryEnvelope = composeBriefFromDigestStories(
      { userId: 'user_country_e2e', sensitivity: 'high', digestTimezone: 'UTC' },
      digestStories,
      { clusters: 3, multiSource: 3, critical: 1, high: 2, sources: 3, regions: 3 },
      { nowMs: Date.parse('2026-12-10T08:00:00Z'), followedCountries: ['SA'] },
    );
    assert.match(countryEnvelope.data.stories[0].headline, /earthquake/i);
    assert.match(countryEnvelope.data.stories[1].headline, /Brent crude/i);

    // When synthesis.rankedStoryHashes is supplied, LLM editorial ranking still wins (#7).
    const llmEnvelope = composeBriefFromDigestStories(
      { userId: 'user_llm_e2e', sensitivity: 'high', digestTimezone: 'UTC' },
      digestStories,
      { clusters: 3, multiSource: 3, critical: 1, high: 2, sources: 3, regions: 3 },
      {
        nowMs: Date.parse('2026-12-10T08:00:00Z'),
        followedBeats: ['energy'],
        synthesis: {
          rankedStoryHashes: ['hash_crit', 'hash_unfollowed_80', 'hash_energy_79'],
        },
      },
    );
    assert.match(llmEnvelope.data.stories[0].headline, /earthquake/i);
    assert.match(llmEnvelope.data.stories[1].headline, /Parliament debates/i);
    assert.match(llmEnvelope.data.stories[2].headline, /Brent crude/i);
  });
});

describe('Horizontal beats delivery — shared/beats.ts parity (#3)', () => {
  it('keeps CJS/MJS beat lists and free limits in exact sync with shared/beats.ts', () => {
    assert.deepEqual([...BEAT_ID_SET].sort(), [...BEAT_IDS].sort());
    assert.equal(FREE_DELIVERY_MAX_BEATS, FREE_TIER_BEAT_LIMIT);
    const seederSrc = readFileSync(
      resolve(__dirname, '..', 'scripts', 'seed-digest-notifications.mjs'),
      'utf8',
    );
    const match = seederSrc.match(/const FREE_TIER_BEAT_LIMIT\s*=\s*(\d+)/);
    assert.ok(match, 'seed-digest-notifications.mjs must declare FREE_TIER_BEAT_LIMIT');
    assert.equal(Number(match[1]), FREE_TIER_BEAT_LIMIT);
  });
});

describe('Horizontal beats delivery — digest brief beat clamp honors the 7-day digest trial', () => {
  const NOW = Date.parse('2026-12-11T08:00:00Z');
  const DAY = 24 * 60 * 60 * 1000;
  const beats = ['energy', 'shipping', 'cyber'];

  it('keeps every followed beat for a free account inside an active digest trial', () => {
    const access = { tier: 0, digestTrialStartedAt: NOW - DAY, digestTrialEndsAt: NOW + 6 * DAY };
    assert.deepEqual(briefFollowedBeatsScope(access, beats, NOW, FREE_TIER_BEAT_LIMIT), beats);
  });

  it('clamps a free account to FREE_TIER_BEAT_LIMIT once the trial has ended or never started', () => {
    const expired = { tier: 0, digestTrialStartedAt: NOW - 8 * DAY, digestTrialEndsAt: NOW - DAY };
    const none = { tier: 0, digestTrialStartedAt: null, digestTrialEndsAt: null };
    assert.deepEqual(briefFollowedBeatsScope(expired, beats, NOW, FREE_TIER_BEAT_LIMIT), beats.slice(0, FREE_TIER_BEAT_LIMIT));
    assert.deepEqual(briefFollowedBeatsScope(none, beats, NOW, FREE_TIER_BEAT_LIMIT), beats.slice(0, FREE_TIER_BEAT_LIMIT));
  });

  it('keeps every beat for Pro and fails open when entitlement is unknown', () => {
    assert.deepEqual(briefFollowedBeatsScope({ tier: 1, digestTrialStartedAt: null, digestTrialEndsAt: null }, beats, NOW, FREE_TIER_BEAT_LIMIT), beats);
    assert.deepEqual(briefFollowedBeatsScope(null, beats, NOW, FREE_TIER_BEAT_LIMIT), beats);
  });

  it('is the clamp the digest seeder applies to followed beats', () => {
    const seederSrc = readFileSync(
      resolve(__dirname, '..', 'scripts', 'seed-digest-notifications.mjs'),
      'utf8',
    );
    assert.match(seederSrc, /followedBeatsUsed = briefFollowedBeatsScope\(/);
    assert.doesNotMatch(seederSrc, /followedBeats\.slice\(0, FREE_TIER_BEAT_LIMIT\)/);
  });
});

describe('Horizontal beats delivery — realtime relay scope & free-tier clamp', () => {
  it('clamps free tier beats to FREE_DELIVERY_MAX_BEATS (1) and preserves all for Pro', () => {
    assert.equal(FREE_DELIVERY_MAX_BEATS, 1);
    assert.deepEqual(freeTierBeatScope(0, []), { ok: false, beats: [] });
    assert.deepEqual(freeTierBeatScope(0, undefined), { ok: false, beats: [] });
    assert.deepEqual(freeTierBeatScope(0, ['energy', 'shipping', 'cyber']), {
      ok: true,
      beats: ['energy'],
    });
    assert.deepEqual(freeTierBeatScope(1, ['energy', 'shipping', 'cyber']), {
      ok: true,
      beats: ['energy', 'shipping', 'cyber'],
    });
  });

  it('admits TIER_LOCAL events via followedBeats only when rule.countries is empty (fail-closed Country Scope)', () => {
    const cyberEvent = {
      eventType: 'cyber_threat',
      severity: 'critical',
      payload: { countryCode: 'DE', title: 'Ransomware disrupts German grid operator' },
    };
    assert.equal(eventMatchesDeliveryScope(cyberEvent, { countries: [] }), false);
    assert.equal(eventMatchesDeliveryScope(cyberEvent, { countries: ['US'] }), false);
    assert.equal(
      eventMatchesDeliveryScope(cyberEvent, { countries: [], followedBeats: ['cyber'] }),
      true,
    );
    // Populated country scope is opt-in narrowing: followedBeats must NOT override it.
    assert.equal(
      eventMatchesDeliveryScope(cyberEvent, { countries: ['US'], followedBeats: ['cyber'] }),
      false,
    );
    assert.equal(
      eventMatchesDeliveryScope(cyberEvent, { countries: ['US'], followedBeats: ['shipping'] }),
      false,
    );
  });

  it('does not grant the 78 local-news bar to a beat-only rule for an unchosen country (#5)', () => {
    const prev = process.env.IMPORTANCE_SCORE_LIVE;
    process.env.IMPORTANCE_SCORE_LIVE = '1';
    try {
      const sudanConflictNews = {
        eventType: 'rss_alert',
        severity: 'critical',
        payload: {
          primaryCountryCode: 'SD',
          importanceScore: 79,
          title: 'Heavy artillery shelling reported in Khartoum',
        },
      };
      const beatOnlyRule = {
        countries: [],
        followedBeats: ['conflict'],
        eventTypes: [],
        sensitivity: 'critical',
        digestMode: 'realtime',
      };
      const countryScopedRule = {
        countries: ['SD'],
        eventTypes: [],
        sensitivity: 'critical',
        digestMode: 'realtime',
      };
      assert.equal(shouldNotify(beatOnlyRule, sudanConflictNews), false);
      assert.equal(shouldNotify(countryScopedRule, sudanConflictNews), true);
    } finally {
      if (prev === undefined) delete process.env.IMPORTANCE_SCORE_LIVE;
      else process.env.IMPORTANCE_SCORE_LIVE = prev;
    }
  });
});

describe('Horizontal beats delivery — followed-beats-fetch.cjs', () => {
  it('fetches, normalizes, and fails soft on HTTP errors', async () => {
    const prevSite = process.env.CONVEX_SITE_URL;
    const prevSecret = process.env.CONVEX_NOTIFICATION_RELAY_SECRET;
    const prevFetch = globalThis.fetch;
    process.env.CONVEX_SITE_URL = 'https://test.convex.site';
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET = 'secret-test';

    const modPath = require.resolve('../scripts/lib/followed-beats-fetch.cjs');
    delete require.cache[modPath];
    const { fetchFollowedBeats } = require(modPath);

    try {
      let capturedUrl = null;
      globalThis.fetch = async (url) => {
        capturedUrl = url;
        return new Response(JSON.stringify({ beats: ['ENERGY', 'shipping', 'bogus', 'energy'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };
      const beats = await fetchFollowedBeats('user_123');
      assert.equal(capturedUrl, 'https://test.convex.site/relay/followed-beats');
      assert.deepEqual(beats, ['energy', 'shipping']);

      globalThis.fetch = async () => new Response('fail', { status: 503 });
      assert.deepEqual(await fetchFollowedBeats('user_123'), []);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevSite === undefined) delete process.env.CONVEX_SITE_URL;
      else process.env.CONVEX_SITE_URL = prevSite;
      if (prevSecret === undefined) delete process.env.CONVEX_NOTIFICATION_RELAY_SECRET;
      else process.env.CONVEX_NOTIFICATION_RELAY_SECRET = prevSecret;
      delete require.cache[modPath];
    }
  });
});
