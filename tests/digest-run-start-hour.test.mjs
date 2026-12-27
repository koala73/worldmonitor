// Sends finish 14-26 minutes after a digest run starts. isDue() used to read
// the clock at each call, so a run that started at 13:34 stopped sending to its
// 13:00 users once the clock passed 14:00, and no later tick matched their hour
// (2026-12-24). The due hour now comes from the run's start time.
//
// These run the real main() and composeBriefsForRun() on a fake clock.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { briefCandidateDue } from '../scripts/lib/brief-compose.mjs';
import { claimDigestDelivery, parseLastSentAtRaw, resolveUncachedAccess } from '../scripts/lib/digest-redis-batch.mjs';

const source = readFileSync(new URL('../scripts/seed-digest-notifications.mjs', import.meta.url), 'utf8');
function fn(signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `${signature} not found`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}

const MIN = 60_000;
const at = (iso) => Date.parse(iso);
const lastSentKey = (userId) => `digest:last-sent:v1:${userId}:full`;

/**
 * One cron run. `composeMin` and `perUserMin` are how long the compose pass
 * and each send take. Returns who compose saw as due and who got a message.
 * `redis` changes only through the script's own reads and writes.
 */
async function runTick(startIso, rules, { redis = new Map(), stories = [{ title: 'Synthetic' }], composeMin = 0, annotateMin = 0, accessMin = 0, perUserMin = 0, access = () => true } = {}) {
  let clock = at(startIso);
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
  const composedDue = [];
  const askedForStories = [];
  const sent = [];
  const context = {
    Date: FakeDate, Map, Set, Intl, Math, Number, parseInt, AbortSignal,
    process: { env: {}, exit(code) { throw new Error(`exit ${code}`); } },
    console: { log() {}, warn() {}, error() {} },
    CONVEX_SITE_URL: 'https://convex.invalid', RELAY_SECRET: 'fake', DIGEST_LOOKBACK_MS: 86_400_000,
    BRIEF_SIGNING_SECRET_MISSING: false, BRIEF_COMPOSE_ENABLED: true, INSIGHTS_KEY: 'k',
    briefL10nBudgetSkipped: 0, briefL10nSpentMs: 0,
    scanAndEnqueueWatchlistStoryEvents: async () => {},
    fetchDigestRules: async () => ({ ok: true, rules }),
    fetchBriefOnlyUserIds: async () => [],
    buildBriefOnlyRules: () => [],
    parseDigestOnlyUser: () => ({ kind: 'unset' }),
    loadBriefL10nConfigOnce: async () => {},
    readRawJsonFromUpstash: async () => null,
    createDigestMemo: () => ({ get: async (rule) => {
      askedForStories.push(rule.userId);
      return stories;
    } }),
    createStoryDescriptionMemo: () => null, briefLlmDeps: {}, buildDigest: null,
    groupEligibleRulesByUser: (all) => all.map((rule) => [rule.userId, [rule]]),
    prefetchLastSentAndAccess: async () => { clock += annotateMin * MIN; return new Set(); },
    // The real pre-compose access pass; each lookup takes accessMin.
    runDigestAccessCache: new Map(), resolveUncachedAccess,
    getUserDigestAccessRecord: async () => { clock += accessMin * MIN; return {}; },
    // Used by composeBriefsForRun once #12954 is merged.
    BRIEF_COMPOSE_CONCURRENCY: 1, mapLimit: async (items, _limit, each) => { for (const item of items) await each(item); },
    runLastSentCache: new Map(), parseLastSentAtRaw, claimDigestDelivery,
    upstashRest: async (command, key, value) => {
      if (command === 'GET') return redis.get(key) ?? null;
      assert.equal(command, 'SET');
      redis.set(key, value);
      return 'OK';
    },
    redisPipeline: async () => [{ result: 1 }],
    fetch: async () => Response.json([{ channelType: 'slack', verified: true, webhookEnvelope: 'fake' }]),
    AI_DIGEST_ENABLED: false, DIGEST_EMAIL_MAX_HTML_BYTES: 100_000,
    selectDigestChannelContent: () => ({}),
    buildDigestDeliveryPlan: ({ rawStories }) => ({
      formatterStories: rawStories, canonicalFormatterStories: rawStories, cooldownIterableStories: [], sourceCountByClusterId: new Map(),
    }),
    formatDigest: () => 'digest', buildChannelBodies: () => ({ slackText: 'digest' }),
    renderDigestEmailHtml: () => ({ html: '', truncated: false, bytes: 0, shownStories: 1 }),
    subjectForBrief: () => 'digest', issueSlotInTz: () => '2026-12-24-1300', emitCooldownShadowLog() {},
    withDeliveryReports: async (deliver) => deliver(),
    sendSlack: async (userId) => { sent.push(userId); clock += perUserMin * MIN; return true; },
    getDigestDeliveryAccess: async (userId, nowMs) => ({ eligible: access(userId, nowMs), isPro: true }),
    briefCandidateDue,
    composeAndStoreBriefForUser: async (userId, annotated) => {
      if (annotated[0].due) composedDue.push(userId);
      clock += (composeMin / rules.length) * MIN;
      return null;
    },
    readCooldownConfig: () => ({ invalidRaw: null, mode: 'off' }),
    digestWindowStartMs: () => 0,
    writeDigestLastRunMeta: async () => {},
    runDiscoveryDropsPass: async () => ({ enabled: false }), resend: null, RESEND_FROM: '',
    shouldExitOnBriefFailures: () => false,
    flushPendingLlmEvents: async () => {},
  };
  await runInNewContext([
    'let digestRunStartedAtMs;',
    fn('function toLocalHour('), fn('function isDue('), fn('async function getLastSentAt('), fn('async function composeBriefsForRun('), fn('async function main() {'),
    'main()',
  ].join('\n'), context);
  return { composedDue, askedForStories, sent };
}

const daily = (userId, digestHour, digestTimezone = 'UTC') => ({ userId, variant: 'full', digestMode: 'daily', digestHour, digestTimezone, channels: ['slack'] });

test('a run that crosses the hour still sends to every user due when it started', async () => {
  const rules = [daily('a', 13), daily('next', 14), daily('b', 13), daily('c', 13)];
  const { composedDue, sent } = await runTick('2026-12-24T13:34:56Z', rules, { composeMin: 24, perUserMin: 2 });
  assert.deepEqual(composedDue, ['a', 'b', 'c']);
  // 'next' was composed as not due (reused prose), so it waits for its own hour.
  assert.deepEqual(sent, ['a', 'b', 'c']);
});

test('the compose pass and the send pass agree when the clock crosses the hour between them', async () => {
  const rules = [daily('a', 13), daily('next', 14)];
  const slowAnnotate = await runTick('2026-12-24T13:55:00Z', rules, { annotateMin: 6 });
  assert.deepEqual([slowAnnotate.composedDue, slowAnnotate.sent], [['a'], ['a']]);
  const slowAccess = await runTick('2026-12-24T13:55:00Z', rules, { accessMin: 3 });
  assert.deepEqual([slowAccess.composedDue, slowAccess.sent], [['a'], ['a']]);
  const slowCompose = await runTick('2026-12-24T13:55:00Z', rules, { composeMin: 6 });
  assert.deepEqual([slowCompose.composedDue, slowCompose.sent], [['a'], ['a']]);
});

test('a late send is not repeated by later ticks, and the next day still sends', async () => {
  for (const mode of ['daily', 'twice_daily', 'weekly']) {
    const rules = [{ ...daily('u', 13), digestMode: mode }];
    const redis = new Map();
    const sentAt = [];
    // Every half-hour tick for 8 days. The first run starts at 13:50 and sends
    // at 14:18; the later ones are served by the :20 tick.
    for (let t = at('2026-12-24T13:50:00Z'); t < at('2027-01-01T13:00:00Z'); t += 30 * MIN) {
      const iso = new Date(t).toISOString();
      const { sent } = await runTick(iso, rules, { redis, composeMin: 28 });
      if (sent.length) sentAt.push(iso.slice(5, 16));
    }
    const every = (hours, count) => Array.from({ length: count }, (_, i) =>
      new Date(at('2026-12-24T13:20:00Z') + (i + 1) * hours * 60 * MIN).toISOString().slice(5, 16));
    const expected = {
      daily: ['12-24T13:50', ...every(24, 7)],
      twice_daily: ['12-24T13:50', ...every(12, 15)],
      weekly: ['12-24T13:50', '12-31T13:20'],
    }[mode];
    assert.deepEqual(sentAt, expected, mode);
  }
});

test('a due user with no stories gets no message and stays unsent', async () => {
  const redis = new Map();
  const { askedForStories, sent } = await runTick('2026-12-24T13:34:00Z', [daily('u', 13)], { redis, stories: null, composeMin: 28 });
  assert.deepEqual([askedForStories, sent, redis.size], [['u'], [], 0]);
});

test('half-hour and 45-minute timezones use their own local hour at the run start', async () => {
  // 08:00-08:59 is 02:30-03:29 UTC in Kolkata and 02:15-03:14 UTC in Kathmandu.
  const rules = [daily('kolkata', 8, 'Asia/Kolkata'), daily('kathmandu', 8, 'Asia/Kathmandu')];
  assert.deepEqual((await runTick('2026-12-24T03:04:00Z', rules, { composeMin: 28 })).sent, ['kolkata', 'kathmandu']);
  assert.deepEqual((await runTick('2026-12-24T02:20:00Z', rules, { composeMin: 28 })).sent, ['kathmandu']);
  assert.deepEqual((await runTick('2026-12-24T03:32:00Z', rules, { composeMin: 28 })).sent, []);
});

test('clock changes neither repeat nor drop a digest', async () => {
  const ny = 'America/New_York';
  // Fall back, 2026-11-01: 01:00-01:59 local happens at 05:00Z and again at 06:00Z.
  const redis = new Map();
  const fall = [];
  for (const iso of ['2026-11-01T05:34:00Z', '2026-11-01T06:04:00Z', '2026-11-01T06:34:00Z']) {
    fall.push(...(await runTick(iso, [daily('u', 1, ny)], { redis, composeMin: 28 })).sent);
  }
  assert.deepEqual(fall, ['u']);

  // Spring forward, 2027-03-14: 08:00 local comes 23 h after the day before.
  // Saturday was served by the :34 tick, so the start-to-start gap is under
  // 23 h. The interval stays on the wall clock so Sunday's send survives.
  const saturday = new Map([[lastSentKey('u'), JSON.stringify({ sentAt: at('2027-03-13T13:34:00Z') })]]);
  const sunday = [];
  for (const iso of ['2027-03-14T12:02:00Z', '2027-03-14T12:32:00Z']) {
    sunday.push(...(await runTick(iso, [daily('u', 8, ny)], { redis: saturday, composeMin: 20 })).sent);
  }
  assert.deepEqual(sunday, ['u']);
});

test('delivery access is still checked at the wall clock, not the run start', async () => {
  const trialEnds = at('2026-12-24T14:00:00Z');
  const { sent } = await runTick('2026-12-24T13:34:00Z', [daily('trial', 13), daily('paid', 13)], {
    composeMin: 28,
    access: (userId, nowMs) => userId === 'paid' || nowMs < trialEnds,
  });
  assert.deepEqual(sent, ['paid']);
});
