#!/usr/bin/env node
/**
 * Digest notification cron — Railway scheduled job, runs every 30 minutes.
 *
 * For each enabled alert rule with digestMode != "realtime":
 *   1. Checks isDue() against digest:last-sent:v1:${userId}:${variant}
 *   2. ZRANGEBYSCORE digest:accumulator:v1:${variant} to get stories in window
 *   3. Batch HMGET story:track:v1:${hash} for digest metadata
 *   4. Derives phase, filters fading/non-matching severity, sorts by currentScore
 *   5. SMEMBERS story:sources:v1:${hash} for source attribution
 *   6. Formats and dispatches to each configured channel
 *   7. Updates digest:last-sent:v1:${userId}:${variant}
 */
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  markdownToTelegramHtml,
  markdownToSlackMrkdwn,
  markdownToDiscord,
  truncateDiscordContent,
  escapeDigestText,
  formatDigestItemTitle,
} from './_digest-markdown.mjs';
import { loadEnvFile } from './_env-file.mjs';

loadEnvFile(import.meta.url);

const require = createRequire(import.meta.url);
const DIGEST_DIPLOMACY_DATA = require('./shared/diplomacy-keywords.json');
// Watchlist story alerts (#4922 U3): stocks.json feeds the ticker
// dictionary; loaded via the createRequire JSON pattern this file already
// uses for diplomacy-keywords.json (avoids the two-sided `with {type:
// 'json'}` bundler/node trap — see vercel-edge-gotchas).
const WATCHLIST_STOCKS_DATA = require('../shared/stocks.json');
const { createDeliveryReporter, deliveryErrorClass } = require('./lib/notification-delivery.cjs');
const { decrypt, encrypt } = require('./lib/crypto.cjs');
const {
  assertNotificationWebhookDeliveryUrlSafe,
  postJsonWithPinnedAddress,
} = require('./lib/notification-webhook-ssrf.cjs');
const {
  buildWebhookDeliveryHeaders,
  resolveWebhookSigningSecret,
} = require('./lib/notification-webhook-signing.cjs');
const { buildTeamsDigestPayload, sendTeamsPayload } = require('./lib/notification-teams.cjs');
const { buildNotionDigestDocument, deliverNotionDocument } = require('./lib/notification-notion.cjs');
const { COMPARE_AND_DELETE_SCRIPT } = require('./shared/compare-and-delete-script.cjs');
const { callLLM } = require('./lib/llm-chain.cjs');
const { createAiRoutingPolicyResolver, withAiRoutingPolicy } = require('./lib/ai-routing-policy.cjs');
const { flushPendingLlmEvents } = require('./lib/llm-telemetry.cjs');
const { fetchUserPreferences, extractUserContext, formatUserProfile } = require('./lib/user-context.cjs');
const { fetchFollowedCountries } = require('./lib/followed-countries-fetch.cjs');
const { fetchFollowedBeats } = require('./lib/followed-beats-fetch.cjs');
const { Resend } = require('resend');
const { normalizeResendSender } = require('./lib/resend-from.cjs');
const {
  appendUnsubscribeText,
  engagementTagsFor,
  injectUnsubscribeFooterHtml,
  listUnsubscribeHeaders,
  unsubscribeUrlFor,
} = require('./lib/email-unsubscribe.cjs');
const { sendResendEmail } = require('./lib/resend-send.cjs');
import { readRawJsonFromUpstash, redisPipeline } from '../api/_upstash-json.js';
import { classifyFeelGood } from '../server/_shared/feelgood-classifier.js';
import { classifyEphemeralLiveCoverage } from '../shared/ephemeral-live-classifier.js';
import {
  deriveNotificationStoryPhase,
} from '../shared/story-phase.js';
import { shouldDropOpinionTrack } from './lib/digest-opinion-track-filter.mjs';
import { runDiscoveryDropsPass } from './lib/discovery-drops.mjs';
import {
  briefCandidateDue,
  buildBriefOnlyRules,
  briefComposeTimesFromPointerCells,
  orderBriefOnlyRulesByStaleness,
  composeBriefFromDigestStories,
  compareRules,
  deriveThreadsFromOrderedStories,
  digestStoryToSynthesisShape,
  extractInsights,
  groupEligibleRulesByUser,
  MAX_STORIES_PER_USER,
  shouldExitNonZero as shouldExitOnBriefFailures,
} from './lib/brief-compose.mjs';
import {
  applyDigestScoreFloor,
  createDigestMemo,
  carouselUrlsFrom,
  digestWindowStartMs,
  getDigestScoreMin,
  pickWinningCandidateWithPool,
  readTimeAgeCutoffMs,
  runSynthesisWithFallback,
  selectCanonicalSendRule,
  shouldDropTrackByAge,
  subjectForBrief,
  uncacheableDigestResult,
} from './lib/digest-orchestration-helpers.mjs';
import {
  DIGEST_CRITICAL_LIMIT,
  DIGEST_EMAIL_MAX_HTML_BYTES,
  DIGEST_HIGH_LIMIT,
  DIGEST_MEDIUM_LIMIT,
  briefFollowedBeatsScope,
  evaluateDigestDeliveryAccess,
  formatTrialDayBannerText,
  renderDigestEmailHtml,
} from './lib/digest-email-html.mjs';
import { issueSlotInTz } from '../shared/brief-filter.js';
import {
  MIN_CORROBORATING_PUBLISHERS,
  countPublisherFamilies,
} from '../shared/publisher-families.js';
import {
  createStoryDescriptionMemo,
  enrichBriefEnvelopeWithLLM,
  generateDigestProse,
  generateDigestProsePublic,
  greetingBucket,
  leadGroundsAgainstStory,
  mapLimit,
  memoizeSuccessfulCalls,
} from './lib/brief-llm.mjs';
import { createKeyedTurns } from './lib/keyed-turns.mjs';
import { parseDigestOnlyUser } from './lib/digest-only-user.mjs';
import { fetchDigestRules } from './lib/digest-rules-fetch.mjs';
import {
  isSynthesisStale,
  resolveNonDueSynthesisReuse,
  DEFAULT_NONDUE_SYNTHESIS_REUSE_MIN,
} from './lib/brief-synthesis-reuse.mjs';
import { assertBriefEnvelope } from '../server/_shared/brief-render.js';
import { signBriefUrl, BriefUrlError } from './lib/brief-url-sign.mjs';
import {
  deduplicateStories,
  groupTopicsPostDedup,
  readOrchestratorConfig,
} from './lib/brief-dedup.mjs';
import { stripSourceSuffix } from './lib/brief-dedup-jaccard.mjs';
import { writeReplayLog } from './lib/brief-dedup-replay-log.mjs';
import { readStoryTracksChunked } from './lib/story-track-batch-reader.mjs';
import {
  aggregateResults as aggregateDeliveredResults,
  buildDeliveredCommand,
  writeDeliveredCommands,
} from './lib/digest-delivered-log.mjs';
import { readCooldownConfig } from './lib/digest-cooldown-config.mjs';
import { evaluateCooldown } from './lib/digest-cooldown-decision.mjs';
import { emitCooldownShadowLog } from './lib/digest-cooldown-shadow-log.mjs';
import { buildDigestDeliveryPlan } from './lib/digest-delivery-plan.mjs';
import { selectDigestChannelContent } from './lib/digest-channel-content.mjs';
import { BRIEF_REDIS_TIMEOUT_MS, briefL10nEnvOverrideWarning, briefL10nOutcome, briefL10nTarget, fetchBriefL10nConfig, localizeBrief, readBriefL10nConfig, storeBrief } from './lib/brief-l10n.mjs';
import { isRtlLanguage } from '../shared/ui-languages.js';
import { briefIntlLocale, briefPlural, briefT, formatBriefDate } from '../shared/brief-strings.js';
import { truncateForDisplay } from '../shared/brief-text.js';
import {
  attachDigestCorroboration,
  digestCoverageText,
  buildDigestWebhookPayload,
  readStoryCorroboration,
  storyCorroborationField,
} from './lib/digest-corroboration.mjs';
import { buildTickerDictionary } from '../shared/ticker-extract.js';
import { scanAndEnqueueWatchlistStoryEvents as scanWatchlistStoryEvents } from './lib/watchlist-story-scan.mjs';
import {
  BASE_STORY_TRACK_FIELDS,
  createDigestAccumulatorCache,
} from './lib/digest-accumulator-cache.mjs';
import {
  claimDigestDelivery,
  mgetStringsRaw as mgetStringsRawWithPipeline,
  parseCachedDigestAccessRecord,
  parseLastSentAtRaw,
  prefetchCooldownRowsFailOpen,
  prefetchLastSentAndAccess as prefetchLastSentAndAccessBatch,
  resolveUncachedAccess,
} from './lib/digest-redis-batch.mjs';

const EPHEMERAL_LIVE_LOG_TITLE_SAMPLE_LIMIT = 5;
const EPHEMERAL_LIVE_LOG_TITLE_MAX_CHARS = 160;

function compactDroppedEphemeralLiveTitle(title) {
  const compact = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!compact) return '<missing title>';
  return compact.length > EPHEMERAL_LIVE_LOG_TITLE_MAX_CHARS
    ? `${compact.slice(0, EPHEMERAL_LIVE_LOG_TITLE_MAX_CHARS - 3)}...`
    : compact;
}

// ── Config ────────────────────────────────────────────────────────────────────

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL ?? '';
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN ?? '';
const CONVEX_SITE_URL =
  process.env.CONVEX_SITE_URL ??
  (process.env.CONVEX_URL ?? '').replace('.convex.cloud', '.convex.site');
const RELAY_SECRET = process.env.CONVEX_NOTIFICATION_RELAY_SECRET ?? '';
const { recordDelivery, withDeliveryReports } = createDeliveryReporter({ siteUrl: CONVEX_SITE_URL, secret: RELAY_SECRET, source: 'digest' });
const ANALYST_RELAY_SECRET = process.env.RELAY_SHARED_SECRET ?? '';
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? '';
const RESEND_API_KEY = process.env.RESEND_API_KEY ?? '';
// Brief/digest is an editorial daily read, not an incident alarm — route it
// off the `alerts@` mailbox so recipients don't see a scary "alert" from-name
// in their inbox. normalizeResendSender coerces a bare email address into a
// "Name <addr>" wrapper at runtime (with a loud warning), so a Railway env
// like `RESEND_FROM_BRIEF=brief@worldmonitor.app` can't re-introduce the bug
// that `.env.example` documents.
const RESEND_FROM =
  normalizeResendSender(
    process.env.RESEND_FROM_BRIEF ?? process.env.RESEND_FROM_EMAIL,
    'WorldMonitor Brief',
  ) ?? 'WorldMonitor Brief <brief@worldmonitor.app>';
const DIGEST_LAST_RUN_KEY = 'digest:last-run';
const DIGEST_LAST_RUN_META_KEY = 'seed-meta:digest:last-run';
const DIGEST_LAST_RUN_TTL_SECONDS = 7 * 24 * 60 * 60;
let digestRunStartedAtMs = null;

if (process.env.DIGEST_CRON_ENABLED === '0') {
  console.log('[digest] DIGEST_CRON_ENABLED=0 — skipping run');
  process.exit(0);
}

if (!UPSTASH_URL || !UPSTASH_TOKEN) {
  console.error('[digest] UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not set');
  process.exit(1);
}
if (!CONVEX_SITE_URL || !RELAY_SECRET) {
  console.error('[digest] CONVEX_SITE_URL / CONVEX_NOTIFICATION_RELAY_SECRET not set');
  process.exit(1);
}

const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

const DIGEST_MAX_ITEMS = 30;
const DIGEST_LOOKBACK_MS = 24 * 60 * 60 * 1000; // 24h default lookback on first send
const AI_DIGEST_ENABLED = process.env.AI_DIGEST_ENABLED !== '0';
const ENTITLEMENT_CACHE_TTL = 900; // 15 min

// ── Brief composer (consolidation of the retired seed-brief-composer) ──────

const BRIEF_URL_SIGNING_SECRET = process.env.BRIEF_URL_SIGNING_SECRET ?? '';
const WORLDMONITOR_PUBLIC_BASE_URL =
  process.env.WORLDMONITOR_PUBLIC_BASE_URL ?? 'https://worldmonitor.app';
const BRIEF_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
// Brief story window: derived per-rule from the rule's lastSentAt via
// digestWindowStartMs, identical to the send-loop window. The previous
// fixed-24h constant decoupled the canonical brief lead from the
// stories the email/Slack body actually shipped, reintroducing the
// cross-surface divergence the canonical-brain refactor is designed to
// eliminate (especially severe for weekly users — 7d email body vs 24h
// lead).
const INSIGHTS_KEY = 'news:insights:v1';

// Operator kill switch — used to intentionally silence brief compose
// without surfacing a Railway red flag. Distinguished from "secret
// missing in a production rollout" which IS worth flagging.
const BRIEF_COMPOSE_DISABLED_BY_OPERATOR = process.env.BRIEF_COMPOSE_ENABLED === '0';
const BRIEF_COMPOSE_ENABLED =
  !BRIEF_COMPOSE_DISABLED_BY_OPERATOR && BRIEF_URL_SIGNING_SECRET !== '';
const BRIEF_SIGNING_SECRET_MISSING =
  !BRIEF_COMPOSE_DISABLED_BY_OPERATOR && BRIEF_URL_SIGNING_SECRET === '';

// Phase 3b LLM enrichment. Kept separate from AI_DIGEST_ENABLED so
// the email-digest AI summary and the brief editorial prose can be
// toggled independently (e.g. kill the brief LLM without silencing
// the email's AI summary during a provider outage).
const BRIEF_LLM_ENABLED = process.env.BRIEF_LLM_ENABLED !== '0';
// Localized brief siblings (l10n PR 3). Disabled until main() reads the
// Convex switch (BRIEF_L10N_ENABLED / BRIEF_L10N_LANGS on the Convex
// deployment, the same source the Settings page reads). briefL10nSpentMs is
// the cumulative lookup + translation time this run, capped by passBudgetMs.
let briefL10nConfig = readBriefL10nConfig({ ...process.env, BRIEF_L10N_ENABLED: '0', BRIEF_L10N_LANGS: '' });
let briefL10nSpentMs = 0;
let briefL10nBudgetSkipped = 0;
function briefL10nPassBudgetLeft() {
  return briefL10nSpentMs < briefL10nConfig.passBudgetMs;
}
// Users translate in turn: they share the pass budget, and readers of one
// language share cached story text, so only the first pays for a story.
const briefL10nInTurn = createKeyedTurns();
// One read of the Convex switch per run (the cron is one process per tick);
// both compose passes share it.
let briefL10nConfigLoad = null;
function loadBriefL10nConfigOnce() {
  briefL10nConfigLoad ??= fetchBriefL10nConfig({
    siteUrl: CONVEX_SITE_URL,
    secret: RELAY_SECRET,
    env: process.env,
    fetchImpl: (...args) => globalThis.fetch(...args),
  }).then((config) => {
    briefL10nConfig = config;
    const envWarning = briefL10nEnvOverrideWarning(process.env);
    if (envWarning) console.warn(`[digest] brief l10n: ${envWarning}`);
    if (config.enabled) console.log(`[digest] brief l10n on: langs=${[...config.allow].join(',')}`);
  });
  return briefL10nConfigLoad;
}
// #4917: freshness budget for reusing the prior envelope's prose on
// non-due compose ticks (minutes; 0 disables reuse and restores the
// pre-#4917 synthesize-every-tick behavior). Due ticks always
// synthesize fresh regardless of this setting.
const NONDUE_SYNTHESIS_REUSE_MS = (() => {
  const raw = Number.parseInt(process.env.DIGEST_NONDUE_SYNTHESIS_REUSE_MIN ?? '', 10);
  const minutes = Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_NONDUE_SYNTHESIS_REUSE_MIN;
  return minutes * 60_000;
})();

// Wall-clock budget for the default-brief pass (#9758), which runs after
// deliveries. The cron ticks every ~30 min; a cold start needs a fresh
// synthesis for every default-brief user, so the pass stops starting new
// users at this budget and the rest are reached on later ticks.
const BRIEF_ONLY_COMPOSE_BUDGET_MS = (() => {
  const raw = Number.parseInt(process.env.DIGEST_BRIEF_ONLY_BUDGET_MIN ?? '', 10);
  return (Number.isFinite(raw) && raw > 0 ? raw : 8) * 60_000;
})();

// Free-tier follow limit (PR C / U10). Mirrors the UI cap at
// `src/components/FollowCountryButton.ts` and the server-side mutation
// cap at `convex/followedCountries.ts::followCountry`. Three layers
// total — UI / mutation / composer — per the
// `paywalled-feature-needs-three-layer-entitlement-gate` pattern. The
// composer clamp catches the post-downgrade case: a user accumulated
// >3 follows as Pro then downgraded to free; existing rows are
// grandfathered (mutation only blocks NEW writes), but the composer
// must still bias only the first 3 in addedAt order so the soft uplift
// matches what's gated.
const FREE_TIER_FOLLOW_LIMIT = 3;
const FREE_TIER_BEAT_LIMIT = 1;

// Phase 3c — analyst-backed whyMatters enrichment via an internal Vercel
// edge endpoint. When the endpoint is reachable + returns a string, it
// takes priority over the direct-Gemini path. On any failure the cron
// falls through to its existing Gemini cache+LLM chain. Env override
// lets local dev point at a preview deployment or `localhost:3000`.
const BRIEF_WHY_MATTERS_ENDPOINT_URL =
  process.env.BRIEF_WHY_MATTERS_ENDPOINT_URL ??
  `${WORLDMONITOR_PUBLIC_BASE_URL}/api/internal/brief-why-matters`;

/**
 * Lowercase + collapse whitespace to mirror extractor-side gate in
 * server/worldmonitor/news/v1/list-feed-digest.ts
 * (normalizeForDescriptionEquality). Duplicated (not imported) because
 * that module is .ts on a different loader path; a shared .mjs helper
 * would be a cleaner home if more surfaces adopt this check.
 */
function normalizeForDescriptionEquality(s) {
  return String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

// The trimmed story payload the endpoint validates. It is the whole request
// body, so it is also the per-run memo key below.
function analystWhyMattersPayload(story) {
  // `description` is NEW for prompt-v2 — when
  // upstream has a real one (falls back to headline via
  // shared/brief-filter.js:134), it gives the LLM a grounded sentence
  // beyond the headline. Skip when it equals the headline (no signal).
  const payload = {
    headline: story.headline ?? '',
    source: story.source ?? '',
    threatLevel: story.threatLevel ?? '',
    category: story.category ?? '',
    country: story.country ?? '',
  };
  if (
    typeof story.description === 'string' &&
    story.description.length > 0 &&
    // Normalize-equality (case + whitespace) mirrors the extractor-side gate
    // in list-feed-digest.ts (normalizeForDescriptionEquality) so a feed
    // whose description only differs from the headline by casing/spacing
    // doesn't leak as "grounding" content here.
    normalizeForDescriptionEquality(story.description) !==
      normalizeForDescriptionEquality(story.headline ?? '')
  ) {
    payload.description = story.description;
  }
  return payload;
}

/**
 * POST one story to the analyst whyMatters endpoint. Returns the
 * string on success, null on any failure (auth, non-200, parse error,
 * timeout, missing value). The cron's `generateWhyMatters` is
 * responsible for falling through to the direct-Gemini path on null.
 *
 * Ground-truth signal: logs `source` (cache|analyst|gemini) and
 * `producedBy` (analyst|gemini|null) at the call site so the cron's
 * log stream has a forensic trail of which path actually produced each
 * story's whyMatters — needed for shadow-diff review and for the
 * "stop writing v2" decision once analyst coverage is proven.
 * (See feedback_gate_on_ground_truth_not_configured_state.md.)
 */
async function postAnalystWhyMatters(payload) {
  if (!ANALYST_RELAY_SECRET) return null;
  try {
    const resp = await fetch(BRIEF_WHY_MATTERS_ENDPOINT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ANALYST_RELAY_SECRET}`,
        'Content-Type': 'application/json',
        // Explicit UA — Node undici's default is short/empty enough to
        // trip middleware.ts's "No user-agent or suspiciously short"
        // 403 path. Defense-in-depth alongside the PUBLIC_API_PATHS
        // allowlist. Distinct from ops curl / UptimeRobot so log grep
        // disambiguates cron traffic from operator traffic.
        'User-Agent': 'worldmonitor-digest-notifications/1.0',
        Accept: 'application/json',
      },
      body: JSON.stringify({ story: payload }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      console.warn(`[digest] brief-why-matters endpoint HTTP ${resp.status}`);
      return null;
    }
    const data = await resp.json();
    if (!data || typeof data.whyMatters !== 'string') return null;
    // Emit the ground-truth provenance at the call site. `source` tells
    // us cache vs. live; `producedBy` tells us which LLM wrote the
    // string (or the cached value's original producer on cache hits).
    const src = typeof data.source === 'string' ? data.source : 'unknown';
    const producedBy = typeof data.producedBy === 'string' ? data.producedBy : 'unknown';
    console.log(
      `[brief-llm] whyMatters source=${src} producedBy=${producedBy} hash=${data.hash ?? 'n/a'}`,
    );
    return data.whyMatters;
  } catch (err) {
    console.warn(
      `[digest] brief-why-matters endpoint call failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

// Every recipient whose brief carries a story sends the same payload, so one
// run shares one endpoint call per distinct payload (see memoizeSuccessfulCalls).
const postAnalystWhyMattersOncePerPayload = memoizeSuccessfulCalls(
  postAnalystWhyMatters,
  (payload) => JSON.stringify(payload),
);

function callAnalystWhyMatters(story) {
  return postAnalystWhyMattersOncePerPayload(analystWhyMattersPayload(story));
}

// Personalised digest prose carries the user's profile and greeting, so it
// honours that user's AI routing policy (docs/internal/ai-routing-policy.md).
// Story-level calls (why-matters, descriptions) use shared story content only.
const resolveAiRoutingPolicy = createAiRoutingPolicyResolver({ siteUrl: CONVEX_SITE_URL, secret: RELAY_SECRET });

// Dependencies injected into brief-llm.mjs. Defined near the top so
// the upstashRest helper below is in scope when this closure runs
// inside composeAndStoreBriefForUser().
const briefLlmDeps = {
  callLLM,
  callAnalystWhyMatters,
  async cacheGet(key) {
    const raw = await upstashRest('GET', key);
    if (typeof raw !== 'string' || raw.length === 0) return null;
    try { return JSON.parse(raw); } catch { return null; }
  },
  async cacheSet(key, value, ttlSec) {
    await upstashRest('SETEX', key, String(ttlSec), JSON.stringify(value));
  },
};

// ── Redis helpers ──────────────────────────────────────────────────────────────

async function fetchNonDueSynthesisReuse(userId, { nowMs, maxAgeMs, currentStories }) {
  const miss = { reuse: false, reason: 'no_prior_envelope' };
  let envelope;
  let priorSynthesizedAt;
  try {
    const rawPtr = await upstashRest('GET', `brief:latest:${userId}`);
    if (typeof rawPtr !== 'string' || rawPtr.length === 0) return miss;
    const ptr = JSON.parse(rawPtr);
    if (!ptr || typeof ptr.issueSlot !== 'string' || ptr.issueSlot.length === 0) return miss;
    // A stale pointer rules out reuse. Legacy pointers still need the envelope's issuedAt.
    priorSynthesizedAt = ptr.synthesizedAt;
    if (Number.isFinite(priorSynthesizedAt) && isSynthesisStale(nowMs - priorSynthesizedAt, maxAgeMs)) {
      return { reuse: false, reason: 'stale' };
    }
    const rawEnv = await upstashRest('GET', `brief:${userId}:${ptr.issueSlot}`);
    if (typeof rawEnv !== 'string' || rawEnv.length === 0) return miss;
    envelope = JSON.parse(rawEnv);
  } catch {
    return miss;
  }
  return resolveNonDueSynthesisReuse(envelope, { nowMs, maxAgeMs, currentStories, priorSynthesizedAt });
}

async function upstashRest(...args) {
  const res = await fetch(`${UPSTASH_URL}/${args.map(encodeURIComponent).join('/')}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_TOKEN}`,
      'User-Agent': 'worldmonitor-digest/1.0',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    console.warn(`[digest] Upstash error ${res.status} for command ${args[0]}`);
    return null;
  }
  const json = await res.json();
  return json.result;
}

async function upstashPipeline(commands) {
  if (commands.length === 0) return [];
  const res = await fetch(`${UPSTASH_URL}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_TOKEN}`,
      'Content-Type': 'application/json',
      'User-Agent': 'worldmonitor-digest/1.0',
    },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    console.warn(`[digest] pipeline error ${res.status}`);
    return [];
  }
  return res.json();
}

function mgetStringsRaw(keys, timeoutMs = 5_000) {
  return mgetStringsRawWithPipeline(keys, redisPipeline, timeoutMs);
}

function compactDigestLastRunReason(reason) {
  return String(reason ?? 'unknown').replace(/\s+/g, ' ').trim().slice(0, 240);
}

async function writeDigestLastRunMeta({
  startedAtMs,
  finishedAtMs = Date.now(),
  status = 'ok',
  sentCount = 0,
  errorReason = null,
  ownershipMissingRules = 0,
}) {
  const run = {
    fetchedAt: finishedAtMs,
    recordCount: 1,
    status,
    sentCount,
    startedAt: startedAtMs,
    durationMs: Math.max(0, finishedAtMs - startedAtMs),
  };
  if (errorReason) run.errorReason = compactDigestLastRunReason(errorReason);
  // Rules that named a legacy channel without ownership proof. Only the owner
  // can repair it by reconnecting, so it is reported here and never fails the run.
  if (ownershipMissingRules > 0) run.ownershipMissingRules = ownershipMissingRules;

  try {
    const result = await upstashPipeline([
      ['SET', DIGEST_LAST_RUN_KEY, JSON.stringify(run), 'EX', String(DIGEST_LAST_RUN_TTL_SECONDS)],
      ['SET', DIGEST_LAST_RUN_META_KEY, JSON.stringify(run), 'EX', String(DIGEST_LAST_RUN_TTL_SECONDS)],
    ]);
    const ok = Array.isArray(result)
      && result.length === 2
      && result.every((cell) => cell && typeof cell === 'object' && !('error' in cell));
    if (!ok) {
      console.warn('[digest] last-run health write did not confirm both keys');
    }
    return ok;
  } catch (err) {
    console.warn(`[digest] last-run health write failed: ${err?.message ?? err}`);
    return false;
  }
}

// ── Schedule helpers ──────────────────────────────────────────────────────────

function toLocalHour(nowMs, timezone) {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: 'numeric',
      hour12: false,
    });
    const parts = fmt.formatToParts(new Date(nowMs));
    const hourPart = parts.find((p) => p.type === 'hour');
    return hourPart ? parseInt(hourPart.value, 10) : -1;
  } catch {
    return -1;
  }
}

/**
 * Read digest:last-sent:v1:{userId}:{variant} from Upstash. Returns
 * null on miss / parse error / network hiccup so the caller can treat
 * "first send" and "transient lookup failure" the same way (both fall
 * through to isDue's `lastSentAt === null` branch). Extracted so the
 * compose-flow's per-rule annotation pass and the send loop can share
 * one source of truth — Codex Round-3 High #1 + Round-4 fixes.
 *
 * @param {{ userId: string; variant?: string }} rule
 * @returns {Promise<number | null>}
 */
const runLastSentCache = new Map();

async function getLastSentAt(rule) {
  if (!rule?.userId || !rule.variant) return null;
  const key = `digest:last-sent:v1:${rule.userId}:${rule.variant}`;
  if (runLastSentCache.has(key)) return runLastSentCache.get(key);
  try {
    const raw = await upstashRest('GET', key);
    const sentAt = parseLastSentAtRaw(raw);
    // Only cache confirmed timestamps from single-key GET: upstashRest returns
    // null on both misses and HTTP 500s, so caching null here would suppress
    // retry on the send pass (confirmed misses from MGET prefetch are still
    // cached in prefetchLastSentAndAccess).
    if (sentAt !== null) runLastSentCache.set(key, sentAt);
    return sentAt;
  } catch {
    return null;
  }
}

/**
 * Build the synthesis context (profile, greeting) for the canonical
 * synthesis call. profile is the formatted user-context line block;
 * greeting is the time-of-day-appropriate opener. Both are stripped
 * by `generateDigestProsePublic` for the share-URL surface; this
 * function is for the personalised path only.
 *
 * Defensive: prefs lookup failures degrade to a non-personalised
 * synthesis (profile=null) rather than blocking the brief — same
 * pattern the legacy generateAISummary used.
 *
 * @param {{ userId: string; variant?: string; digestTimezone?: string }} rule
 * @param {number} nowMs
 * @returns {Promise<{ profile: string | null; greeting: string | null }>}
 */
async function buildSynthesisCtx(rule, nowMs, prefsResult) {
  if (!rule?.userId) return { profile: null, greeting: null };
  let profile = null;
  try {
    const { data: prefs } = prefsResult ?? await fetchUserPreferences(rule.userId, rule.variant ?? 'full');
    if (prefs) {
      const ctx = extractUserContext(prefs);
      profile = formatUserProfile(ctx, rule.variant ?? 'full');
    }
  } catch {
    /* prefs unavailable — degrade to non-personalised */
  }
  const tz = rule.digestTimezone ?? 'UTC';
  const localHour = toLocalHour(nowMs, tz);
  const greeting = localHour >= 5 && localHour < 12 ? 'Good morning'
    : localHour >= 12 && localHour < 17 ? 'Good afternoon'
    : localHour >= 17 && localHour < 22 ? 'Good evening'
    : 'Good evening';
  return { profile, greeting };
}

/**
 * The due hour is the hour the run started in. A run can cross into the next
 * hour; reading the clock per rule skipped every user reached after that, and
 * no later tick matched their hour. The compose and send passes must use the
 * same runStartMs, or they disagree on who is due.
 *
 * The interval stays on the wall clock. lastSentAt is already a run start, so
 * start-to-start can fall under 23 h on the day clocks go forward.
 */
function isDue(rule, lastSentAt, runStartMs) {
  const tz = rule.digestTimezone ?? 'UTC';
  const primaryHour = rule.digestHour ?? 8;
  const localHour = toLocalHour(runStartMs, tz);
  const hourMatches = rule.digestMode === 'twice_daily'
    ? localHour === primaryHour || localHour === (primaryHour + 12) % 24
    : localHour === primaryHour;
  if (!hourMatches) return false;
  if (lastSentAt === null) return true;
  const minIntervalMs =
    rule.digestMode === 'daily'        ? 23 * 3600000
    : rule.digestMode === 'twice_daily' ? 11 * 3600000
    : rule.digestMode === 'weekly'      ? 6.5 * 24 * 3600000
    : 0;
  return (Date.now() - lastSentAt) >= minIntervalMs;
}

// ── Story helpers ─────────────────────────────────────────────────────────────

function flatArrayToObject(flat) {
  const obj = {};
  for (let i = 0; i + 1 < flat.length; i += 2) {
    obj[flat[i]] = flat[i + 1];
  }
  return obj;
}

function derivePhase(track, nowMs = Date.now()) {
  return deriveNotificationStoryPhase({
    mentionCount: parseInt(track.mentionCount ?? '1', 10),
    firstSeen: parseInt(track.firstSeen ?? '0', 10),
    lastSeen: parseInt(track.lastSeen ?? String(nowMs), 10),
  }, nowMs);
}

function matchesSensitivity(ruleSensitivity, severity) {
  if (ruleSensitivity === 'all') return true;
  if (ruleSensitivity === 'high') return severity === 'high' || severity === 'critical';
  return severity === 'critical';
}

// ── Watchlist story alerts (#4922 item e / U3) ───────────────────────────────
//
// @notification-source: rss
//   The watchlist publisher below builds payload.title from RSS story-track
//   rows (title persisted at ingest by list-feed-digest). Payload shape is
//   fixed by the U3 design: { title, link, source, tickers, importanceScore,
//   coalesceKey } — no `description` field is emitted. Registered in
//   tests/notification-relay-payload-audit.test.mjs.
//
// Once per cron tick (every 30 min), independent of digest rules and digest
// delivery: scan the story accumulator, extract tickers from title +
// description, and enqueue one `watchlist_story_alert` event per story whose
// importance score clears WATCHLIST_STORY_SCORE_MIN. The notification relay
// fans events out to PRO users whose alert rule opted in AND whose
// rule.tickers intersects payload.tickers.
//
// Re-alert protection: publisher-side SET NX on the shared scan-dedup
// keyspace, keyed on the coalesceKey (`watchlist:${storyHash}` — stable
// story identity) via the shared buildDedupMaterial helper, 24h TTL — a
// story that stays in the 24h scan window alerts once, not every 30-min
// tick. LPUSH failure rolls the dedup key back so the next tick retries
// (ais-relay publishNotificationEvent parity).

const WATCHLIST_TICKER_DICTIONARY = buildTickerDictionary(WATCHLIST_STOCKS_DATA?.symbols ?? []);
let runAccumulatorCache = null;

function getRunAccumulatorCache() {
  if (!runAccumulatorCache) {
    runAccumulatorCache = createDigestAccumulatorCache({
      upstashRest,
      upstashPipeline,
      readStoryTracksChunked,
    });
  }
  return runAccumulatorCache;
}

function digestTrackFieldsForAccumulator(accKey) {
  const parts = String(accKey ?? '').split(':');
  // digest:accumulator:v1:<variant>:<lang>
  const variant = parts[3] || 'full';
  const lang = parts[4] || 'en';
  return [...BASE_STORY_TRACK_FIELDS, storyCorroborationField(variant, lang)];
}

/**
 * One watchlist scan per cron tick. Best-effort and self-contained: any
 * failure logs and returns — it must never block digest delivery, and a
 * digest failure must never block it (hence the call sits at the very top
 * of main(), before the digest-rules fetch).
 */
async function scanAndEnqueueWatchlistStoryEvents(nowMs) {
  return scanWatchlistStoryEvents(nowMs, {
    env: process.env,
    upstashRest,
    upstashPipeline,
    readStoryTracksChunked,
    accumulatorCache: getRunAccumulatorCache(),
    fieldsForAccumulator: digestTrackFieldsForAccumulator,
    tickerDictionary: WATCHLIST_TICKER_DICTIONARY,
    logger: console,
    scanWindowMs: DIGEST_LOOKBACK_MS,
  });
}

const DIGEST_DIPLOMACY_KEYWORDS = DIGEST_DIPLOMACY_DATA.diplomacyKeywords;
const DIGEST_FLASHPOINT_KEYWORDS = DIGEST_DIPLOMACY_DATA.flashpointKeywords;
const DIGEST_DIPLOMACY_FLASHPOINT_PAIRS = DIGEST_DIPLOMACY_DATA.diplomacyFlashpointPairs;

function digestSignalText(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Word-start containment in digest-normalized text. Mirrors
// shared/brief-filter.js:containsKeywordToken — prevents 'pact' inside
// 'impact' (false positive) while still matching 'iran' inside
// 'iranian' (demonym preserved). PR #3909 review (P2).
function digestContainsKeywordToken(text, kw) {
  if (!kw) return false;
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)${escaped}`).test(text);
}

function digestHasDiplomacyFlashpointSignal(title) {
  const text = digestSignalText(title);
  if (
    DIGEST_DIPLOMACY_FLASHPOINT_PAIRS.some(([entity, action]) =>
      digestContainsKeywordToken(text, entity) && digestContainsKeywordToken(text, action),
    )
  ) {
    return true;
  }
  return DIGEST_DIPLOMACY_KEYWORDS.some((kw) => digestContainsKeywordToken(text, kw)) &&
    DIGEST_FLASHPOINT_KEYWORDS.some((kw) => digestContainsKeywordToken(text, kw));
}

function digestPercentile(sortedNumbers, pct) {
  if (sortedNumbers.length === 0) return 0;
  const idx = Math.min(sortedNumbers.length - 1, Math.floor((sortedNumbers.length - 1) * pct));
  return sortedNumbers[idx];
}

function logDigestImportanceObservability(stories, { variant, lang, sensitivity }) {
  if (!Array.isArray(stories) || stories.length === 0) return;
  const clusterSizes = stories
    .map((s) => Array.isArray(s.mergedHashes) && s.mergedHashes.length > 0 ? s.mergedHashes.length : 1)
    .sort((a, b) => a - b);
  const diplomacyHits = stories.filter((s) => digestHasDiplomacyFlashpointSignal(s.title)).length;
  // #6428: a metric named corroboration must count publishers, or the number
  // an operator reads while diagnosing a quiet notification run overstates
  // independence exactly like the gates used to.
  const corroborationHits = stories.filter((s) =>
    countPublisherFamilies(s.sources) >= MIN_CORROBORATING_PUBLISHERS ||
    (Array.isArray(s.mergedHashes) && s.mergedHashes.length >= 2)
  ).length;
  if (diplomacyHits === 0 && corroborationHits === 0) return;
  console.log(
    `[digest] buildDigest importance signals variant=${variant} lang=${lang} ` +
      `sensitivity=${sensitivity} diplomacy=${diplomacyHits} ` +
      `corroboration=${corroborationHits} ` +
      `clusterSizeP50=${digestPercentile(clusterSizes, 0.5)} ` +
      `clusterSizeP90=${digestPercentile(clusterSizes, 0.9)}`,
  );
}

// ── Digest content ────────────────────────────────────────────────────────────

// Dedup lives in scripts/lib/brief-dedup.mjs (orchestrator) with the
// legacy Jaccard in scripts/lib/brief-dedup-jaccard.mjs. The orchestrator
// reads DIGEST_DEDUP_MODE at call time — default 'jaccard' keeps
// behaviour identical to pre-embedding production. stripSourceSuffix
// is imported from the Jaccard module so the text/HTML formatters
// below keep their current per-story title cleanup.

async function buildDigest(rule, windowStartMs) {
  const variant = rule.variant ?? 'full';
  const lang = rule.lang ?? 'en';
  const accKey = `digest:accumulator:v1:${variant}:${lang}`;

  // Shared per-run accumulator/track cache: each (variant, lang) accumulator
  // and story:track:v1:<hash> is loaded from Upstash once per 30-min cron tick
  // across Watchlist + Pass 1 + send loop + Pass 2, regardless of per-user
  // millisecond lastSentAt timestamps. Returns null on any chunk failure so
  // the bail-on-failure contract (skipping the tick rather than shipping a
  // partial digest) stays intact.
  const windowData = await getRunAccumulatorCache().getAccumulatorWindow(
    accKey,
    windowStartMs,
    [...BASE_STORY_TRACK_FIELDS, storyCorroborationField(variant, lang)],
  );
  if (windowData === null || windowData.incomplete) return uncacheableDigestResult(null);
  let cacheablePool = true;
  if (windowData.hashes.length === 0) return null;
  const { hashes, trackResults } = windowData;

  // READ-time freshness cutoff is anchored to the rule's own digest
  // window. Daily user (24h window) → 48h cutoff; weekly user (7d
  // window) → 8d cutoff. See: skill ingest-gate-tightening-leaves-
  // residue-in-read-path. Legacy rows without publishedAt fall through
  // (back-compat); pre-deploy residue with no publishedAt is handled
  // by audit --mode=residue (one-shot).
  const ageCutoffMs = readTimeAgeCutoffMs(windowStartMs);

  const stories = [];
  let droppedStaleAtRead = 0;
  let droppedOpinion = 0;
  let droppedFeelGood = 0;
  let droppedEphemeralLive = 0;
  const droppedEphemeralLiveTitleSamples = [];
  for (let i = 0; i < hashes.length; i++) {
    const raw = trackResults[i]?.result;
    if (!Array.isArray(raw) || raw.length === 0) continue;
    const track = flatArrayToObject(raw);
    if (!track.title || !track.severity) continue;

    if (shouldDropTrackByAge(track, ageCutoffMs)) {
      droppedStaleAtRead++;
      continue;
    }

    // Non-event brief exclusion (F3). The brief is event-driven intelligence
    // — an op-ed or historical explainer is not an event.
    // Ingest stamps `isOpinion` on the story:track:v1 row. Explicit "1" and
    // "0" are authoritative; only unstamped legacy rows are classified at
    // read time by the pure helper below.
    if (shouldDropOpinionTrack(track)) {
      droppedOpinion++;
      continue;
    }

    // Feel-good / lifestyle exclusion (sibling to the opinion filter
    // above). Same plumbing: trust the ingest stamp when present;
    // re-classify pre-stamp residue rows from persisted title/link/
    // description. The brief is event-driven; a vintage-warplane
    // veterans' reunion in a 9,800-person town is not an event. See
    // docs/plans/2026-05-17-001-fix-feelgood-lifestyle-filter-plan.md.
    //
    // M6 / adv-005 — opinion+feel-good counter asymmetry: a row matched
    // by BOTH classifiers (columnist-nostalgia essay; op-ed-with-tribute
    // framing) increments only droppedOpinion above — the opinion
    // `continue` already fired. droppedFeelGood is therefore "rows the
    // feel-good filter dropped *after* opinion passed on them in this
    // run," not "all feel-good content seen." Applies to stamped,
    // residue-classified, and mixed paths equally. See Operational
    // Notes in the plan for the operator-facing version.
    const stampedFeelGood = track.isFeelGood === '1';
    const feelGoodStampMissing = typeof track.isFeelGood !== 'string' || track.isFeelGood.length === 0;
    if (
      stampedFeelGood ||
      (feelGoodStampMissing && classifyFeelGood({
        title: track.title,
        link: track.link ?? '',
        description: typeof track.description === 'string' ? track.description : '',
      }))
    ) {
      droppedFeelGood++;
      continue;
    }

    // Ephemeral live-programming exclusion. This is intentionally a digest/
    // brief read-path filter, not a global news-feed drop: live video teasers
    // can be acceptable inside a live news surface, but a delayed daily brief
    // should not tell readers hours later to "WATCH LIVE" a briefing that may
    // address something.
    const stampedEphemeralLive = track.isEphemeralLiveCoverage === '1';
    const ephemeralLiveStampMissing =
      typeof track.isEphemeralLiveCoverage !== 'string' ||
      track.isEphemeralLiveCoverage.length === 0;
    if (
      stampedEphemeralLive ||
      (ephemeralLiveStampMissing && classifyEphemeralLiveCoverage({
        title: track.title,
        link: track.link ?? '',
        description: typeof track.description === 'string' ? track.description : '',
      }))
    ) {
      droppedEphemeralLive++;
      if (droppedEphemeralLiveTitleSamples.length < EPHEMERAL_LIVE_LOG_TITLE_SAMPLE_LIMIT) {
        droppedEphemeralLiveTitleSamples.push(compactDroppedEphemeralLiveTitle(track.title));
      }
      continue;
    }

    const phase = derivePhase(track);
    if (phase === 'fading') continue;
    if (!matchesSensitivity(rule.sensitivity ?? 'high', track.severity)) continue;

    stories.push({
      hash: hashes[i],
      title: track.title,
      link: track.link ?? '',
      severity: track.severity,
      currentScore: parseInt(track.currentScore ?? '0', 10),
      mentionCount: parseInt(track.mentionCount ?? '1', 10),
      phase,
      sources: [],
      // Cleaned RSS description from list-feed-digest's parseRssXml; empty
      // on old story:track rows (pre-fix, 48h bleed) and feeds without a
      // description. Downstream adapter falls back to the cleaned headline.
      description: typeof track.description === 'string' ? track.description : '',
      // EventCategory persisted by parseRssXml + buildStoryTrackHsetFields
      // (`isFeelGood` PR added the field; the category sibling closes the
      // 8/8 'General' threads-card gap PR #3697 exposed). Defensive empty
      // string on missing/non-string: shared/brief-filter.js's
      // `asTrimmedString(raw.category) || 'General'` fallback covers
      // pre-stamp residue rows. Display-side word-wise titleCase happens
      // once at the envelope-build site in shared/brief-filter.js.
      category: typeof track.category === 'string' ? track.category : '',
      // Cross-title entity corroboration persisted by list-feed-digest.
      // This is distinct from exact-title source sets: the brief composer
      // uses it only for the narrow lead/card coherence override when
      // the LLM's top-ranked story is a corroborated flashpoint-diplomacy
      // development.
      entityCorroborationCount: parseInt(track.entityCorroborationCount ?? '0', 10) || 0,
      // #9213: the verdict list-feed-digest served for this variant, stored
      // on the track row; attachDigestCorroboration resolves it per item.
      corroboration: readStoryCorroboration(track, variant, lang),
    });
  }

  if (droppedStaleAtRead > 0) {
    const cutoffH = Math.round((Date.now() - ageCutoffMs) / (60 * 60 * 1000));
    console.warn(
      `[digest] buildDigest read-time freshness floor dropped ${droppedStaleAtRead} ` +
        `stale items (window cutoff: ${cutoffH}h ago) — likely pre-deploy residue`,
    );
  }

  if (droppedOpinion > 0) {
    console.log(
      `[digest] buildDigest opinion filter dropped ${droppedOpinion} ` +
        `op-ed/analysis item(s) from the pool (variant=${rule.variant ?? 'full'} ` +
        `lang=${rule.lang ?? 'en'} sensitivity=${rule.sensitivity ?? 'high'})`,
    );
  }

  if (droppedFeelGood > 0) {
    console.log(
      `[digest] buildDigest feel-good filter dropped ${droppedFeelGood} ` +
        `feel-good/lifestyle item(s) from the pool (variant=${rule.variant ?? 'full'} ` +
        `lang=${rule.lang ?? 'en'} sensitivity=${rule.sensitivity ?? 'high'})`,
    );
  }

  if (droppedEphemeralLive > 0) {
    const titleSampleSuffix = droppedEphemeralLiveTitleSamples.length > 0
      ? ` sample_titles=${JSON.stringify(droppedEphemeralLiveTitleSamples)}`
      : '';
    console.log(
      `[digest] buildDigest ephemeral-live filter dropped ${droppedEphemeralLive} ` +
        `live-programming teaser(s) from the pool (variant=${rule.variant ?? 'full'} ` +
        `lang=${rule.lang ?? 'en'} sensitivity=${rule.sensitivity ?? 'high'})` +
        titleSampleSuffix,
    );
  }

  if (stories.length === 0) {
    return cacheablePool ? null : uncacheableDigestResult(null);
  }

  stories.sort((a, b) => b.currentScore - a.currentScore);
  const cfg = readOrchestratorConfig(process.env);
  // Sample tsMs BEFORE dedup so briefTickId anchors to tick-start, not
  // to dedup-completion. Dedup can take a few seconds on cold-cache
  // embed calls; we want the replay log's tick id to reflect when the
  // tick began processing, which is the natural reading of
  // "briefTickId" for downstream readers.
  const tsMs = Date.now();
  const { reps: dedupedAll, embeddingByHash, logSummary } =
    await deduplicateStories(stories);
  // Replay log (opt-in via DIGEST_DEDUP_REPLAY_LOG=1). Best-effort — any
  // failure is swallowed by writeReplayLog. Runs AFTER dedup so the log
  // captures the real rep + cluster assignments. RuleId omits userId on
  // purpose: dedup input is shared across users of the same (variant,
  // lang, sensitivity), and we don't want user identity in log keys.
  // See docs/brainstorms/2026-04-23-001-brief-dedup-recall-gap.md §5 Phase 1.
  //
  // AWAITED on purpose: this script exits via explicit process.exit(1)
  // on the brief-compose failure gate (~line 1539) and on main().catch
  // (~line 1545). process.exit does NOT drain in-flight promises like
  // natural exit does, so a `void` call here would silently drop the
  // last N ticks' replay records — exactly the runs where measurement
  // fidelity matters most. writeReplayLog has its own internal try/
  // catch + early return when the flag is off, so awaiting is free on
  // the disabled path and bounded by the 10s Upstash pipeline timeout
  // on the enabled path.
  // Codex PR #3617 P1 — hydrate sources on `dedupedAll` BEFORE
  // writeReplayLog so the replay records carry the canonical source
  // count Sprint 1 / U6 needs to evaluate +5-evolution bypasses. The
  // pre-fix order wrote replay records with `sources: []` (hydration
  // happened later, only on the post-cap `top` slice), which made U6
  // structurally unable to detect source-count evolution.
  //
  // Implementation: run SMEMBERS for every rep's mergedHashes BEFORE
  // the replay-log write. `top` (built later as a slice of dedupedAll)
  // shares object references with the reps we're hydrating here, so the
  // later "hydrate top.sources" block becomes a no-op and is removed
  // below. Cost: one Upstash pipeline with ~30 SMEMBERS commands per
  // tick — bounded by the dedup output size (typically 20-30 reps).
  {
    const hashesToHydrate = [];
    for (let i = 0; i < dedupedAll.length; i++) {
      dedupedAll[i].sources = [];
      const repHashes = Array.isArray(dedupedAll[i].mergedHashes)
        ? dedupedAll[i].mergedHashes
        : [dedupedAll[i].hash];
      for (const h of repHashes) {
        if (typeof h === 'string' && h.length > 0) hashesToHydrate.push(h);
      }
    }
    if (hashesToHydrate.length > 0) {
      try {
        const sourcesByHash = await getRunAccumulatorCache().getSourcesForHashes(hashesToHydrate);
        for (let i = 0; i < dedupedAll.length; i++) {
          const repHashes = Array.isArray(dedupedAll[i].mergedHashes)
            ? dedupedAll[i].mergedHashes
            : [dedupedAll[i].hash];
          for (const h of repHashes) {
            if (typeof h !== 'string' || h.length === 0) continue;
            const arr = sourcesByHash.get(h);
            if (arr === undefined) {
              cacheablePool = false;
              continue;
            }
            for (const src of arr) {
              if (!dedupedAll[i].sources.includes(src)) dedupedAll[i].sources.push(src);
            }
          }
        }
      } catch (err) {
        // Best-effort: if the source pipeline fails, replay-log carries
        // empty source arrays (the pre-fix shape). Mark the pool uncacheable
        // so subsequent users/passes retry source hydration instead of
        // inheriting source-empty stories from the shared memo.
        cacheablePool = false;
        console.warn(
          `[digest] U6 pre-hydrate sources failed: ${err?.message ?? err} — replay records will carry empty sources for this tick`,
        );
      }
    }
  }
  // #9213: per-item corroboration, after sources are hydrated.
  attachDigestCorroboration(dedupedAll, stories);
  const ruleKey = `${variant}:${lang}:${rule.sensitivity ?? 'high'}`;
  await writeReplayLog({
    stories,
    reps: dedupedAll,
    embeddingByHash,
    cfg,
    tickContext: {
      briefTickId: `${ruleKey}:${tsMs}`,
      ruleId: ruleKey,
      tsMs,
    },
  });
  // Apply the absolute-score floor AFTER dedup so the floor runs on
  // the representative's score (mentionCount-sum doesn't change the
  // score field; the rep is the highest-scoring member of its
  // cluster). At DIGEST_SCORE_MIN=0 this is a no-op.
  const scoreFloor = getDigestScoreMin();
  const deduped = applyDigestScoreFloor(dedupedAll, scoreFloor);
  if (scoreFloor > 0 && dedupedAll.length !== deduped.length) {
    console.log(
      `[digest] score floor dropped ${dedupedAll.length - deduped.length} ` +
        `of ${dedupedAll.length} clusters (DIGEST_SCORE_MIN=${scoreFloor})`,
    );
  }
  // If the floor drained every cluster, return null with a distinct
  // log line so operators can tell "floor too high" apart from "no
  // stories in window" (the caller treats both as a skip but the
  // root causes are different — without this line the main-loop
  // "No stories in window" message never fires because [] is truthy
  // and silences the diagnostic at the caller's guard).
  if (deduped.length === 0) {
    if (scoreFloor > 0 && dedupedAll.length > 0) {
      console.log(
        `[digest] score floor dropped ALL ${dedupedAll.length} clusters ` +
          `(DIGEST_SCORE_MIN=${scoreFloor}) — skipping user`,
      );
    }
    return cacheablePool ? null : uncacheableDigestResult(null);
  }
  const sliced = deduped.slice(0, DIGEST_MAX_ITEMS);

  // Secondary topic-grouping pass: re-orders `sliced` so related stories
  // form contiguous blocks. Disabled via DIGEST_DEDUP_TOPIC_GROUPING=0.
  // Gate on the sidecar Map being non-empty — this is the precise
  // signal for "primary embed path produced vectors". Gating on
  // cfg.mode is WRONG: the embed path can run AND fall back to
  // Jaccard at runtime (try/catch inside deduplicateStories), leaving
  // cfg.mode==='embed' but embeddingByHash empty. The Map size is the
  // only ground truth. Kill-switch (mode=jaccard) and runtime fallback
  // both produce size=0 → shouldGroupTopics=false → no misleading
  // "topic grouping failed: missing embedding" warn.
  // Errors from the helper are returned (not thrown) and MUST NOT
  // cascade into the outer Jaccard fallback — they just preserve
  // primary order.
  const shouldGroupTopics = cfg.topicGroupingEnabled && embeddingByHash.size > 0;
  const { reps: top, topicCount, error: topicErr } = shouldGroupTopics
    ? groupTopicsPostDedup(sliced, cfg, embeddingByHash)
    : { reps: sliced, topicCount: sliced.length, error: null };
  if (topicErr) {
    console.warn(
      `[digest] topic grouping failed, preserving primary order: ${topicErr.message}`,
    );
  }
  if (logSummary) {
    const finalLog =
      shouldGroupTopics && !topicErr
        ? logSummary.replace(
            /clusters=(\d+) /,
            `clusters=$1 topics=${topicCount} `,
          )
        : logSummary;
    console.log(finalLog);
  }

  // Codex PR #3617 P1 — sources are already hydrated on `dedupedAll`
  // BEFORE the writeReplayLog call above (so U6 replay records carry
  // canonical source counts). `top` items are references to the same
  // objects, so they already have `sources` populated. The redundant
  // hydration block that lived here pre-fix has been removed; it would
  // have RESET (top[i].sources = []) and re-fetched, doubling the
  // SMEMBERS pipeline cost per tick for no functional benefit.

  logDigestImportanceObservability(top, {
    variant,
    lang,
    sensitivity: rule.sensitivity ?? 'high',
  });

  return cacheablePool ? top : uncacheableDigestResult(top);
}

// target: 'plain' | 'telegram' | 'slack' | 'discord'. Chat targets return
// channel-escaped text with each title linked to its original report (#9214).
function formatDigest(stories, nowMs, target = 'plain', lang = 'en') {
  if (!stories || stories.length === 0) return null;
  const esc = (text) => escapeDigestText(text, target);
  const dateStr = lang === 'en'
    ? new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(nowMs))
    : formatBriefDate(lang, nowMs, 'full');
  const levelName = (level) => (lang === 'en'
    ? level.toUpperCase()
    : briefT(lang, `threat.${level}`).toLocaleUpperCase(briefIntlLocale(lang)));

  // RTL channels: keep the Latin source list's brackets and commas in order (U+2068 FSI … U+2069 PDI).
  const isolate = (text) => (isRtlLanguage(lang) ? `\u2068${text}\u2069` : text);
  // A story the brief left in English reads left to right (U+2066 LRI … U+2069 PDI).
  const inEnglish = (item) => item.lang === 'en' && lang !== 'en';
  const ltr = (item, text) => (inEnglish(item) && isRtlLanguage(lang) ? `\u2066${text}\u2069` : text);
  const lines = [esc(briefT(lang, 'digest.header', { date: dateStr })), ''];

  const buckets = { critical: [], high: [], medium: [] };
  for (const s of stories) {
    const b = buckets[s.severity] ?? buckets.high;
    b.push(s);
  }

  const SEVERITY_LIMITS = { critical: DIGEST_CRITICAL_LIMIT, high: DIGEST_HIGH_LIMIT, medium: DIGEST_MEDIUM_LIMIT };

  for (const [level, items] of Object.entries(buckets)) {
    if (items.length === 0) continue;
    const limit = SEVERITY_LIMITS[level] ?? DIGEST_MEDIUM_LIMIT;
    lines.push(esc(briefPlural(lang, 'digest.levelLine', items.length, { level: levelName(level) })));
    for (const item of items.slice(0, limit)) {
      const src = item.sources.length > 0
        ? ` ${isolate(`[${item.sources.slice(0, 3).join(', ')}${item.sources.length > 3 ? ` +${item.sources.length - 3}` : ''}]`)}`
        : '';
      const coverage = digestCoverageText(item, lang);
      lines.push(`  \u2022 ${ltr(item, formatDigestItemTitle(stripSourceSuffix(item.title), item.link, target))}${esc(src)}${coverage ? esc(` \u00b7 ${coverage}`) : ''}`);
      // Append the RSS description as a short context line when upstream
      // persisted one. Truncated at a word boundary to ~200 chars to keep
      // the plain-text email terse. Empty \u2192 no context line (R6).
      if (typeof item.description === 'string' && item.description.length > 0) {
        const trimmed = truncateForDisplay(item.description, 200, inEnglish(item) ? 'en' : lang);
        lines.push(`    ${ltr(item, esc(trimmed))}`);
      }
    }
    if (items.length > limit) lines.push(esc(`  ${briefT(lang, 'digest.andMore', { n: items.length - limit })}`));
    lines.push('');
  }

  lines.push(esc(briefT(lang, 'digest.viewDashboard')));
  return lines.join('\n');
}

// ── (Removed) standalone generateAISummary ───────────────────────────────────
//
// Prior to 2026-04-25 a separate `generateAISummary()` here ran a
// second LLM call per send to produce the email's exec-summary
// block, independent of the brief envelope's `digest.lead`. That
// asymmetry was the root cause of the email/brief contradiction
// (different inputs, different leads, different ranked stories).
//
// The synthesis is now produced ONCE per user by
// `generateDigestProse(userId, fullPool, sensitivity, deps, ctx)`
// in composeAndStoreBriefForUser, written into
// `envelope.data.digest.lead`, and read by every channel
// (email HTML, plain-text, Telegram, Slack, Discord, webhook). See
// docs/plans/2026-04-25-002-fix-brief-email-two-brain-divergence-plan.md.
//
// The `digest:ai-summary:v1:*` cache rows from the legacy code path
// expire on their existing 1h TTL — no cleanup pass needed.

// ── Channel deactivation ──────────────────────────────────────────────────────

// `channel` is the link the refused send used, so a link made since then stays on.
async function deactivateChannel(userId, channelType, channel) {
  try {
    const res = await fetch(`${CONVEX_SITE_URL}/relay/deactivate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${RELAY_SECRET}`,
        'User-Agent': 'worldmonitor-digest/1.0',
      },
      body: JSON.stringify({ userId, channelType, channelId: channel?._id, linkedAt: channel?.linkedAt }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      console.warn(`[digest] Deactivate failed ${userId}/${channelType}: ${res.status}`);
    }
  } catch (err) {
    console.warn(`[digest] Deactivate request failed for ${userId}/${channelType}:`, err.message);
  }
}

// ── Send functions ────────────────────────────────────────────────────────────

const TELEGRAM_MAX_LEN = 4096;

function sanitizeTelegramHtml(html) {
  let out = html.replace(/<[^>]*$/, '');
  for (const [tag, openRe, closeRe] of [
    ['b', /<b>/g, /<\/b>/g],
    ['i', /<i>/g, /<\/i>/g],
    ['u', /<u>/g, /<\/u>/g],
    ['s', /<s>/g, /<\/s>/g],
    ['code', /<code>/g, /<\/code>/g],
    ['pre', /<pre>/g, /<\/pre>/g],
  ]) {
    const opens = (out.match(openRe) || []).length;
    const closes = (out.match(closeRe) || []).length;
    for (let i = closes; i < opens; i++) out += `</${tag}>`;
  }
  // Digest titles are <a href> links (#9214); a cut inside one must close it.
  const linkOpens = (out.match(/<a\s/g) || []).length;
  const linkCloses = (out.match(/<\/a>/g) || []).length;
  for (let i = linkCloses; i < linkOpens; i++) out += '</a>';
  return out;
}

function truncateTelegramHtml(html, limit = TELEGRAM_MAX_LEN) {
  if (html.length <= limit) {
    const sanitized = sanitizeTelegramHtml(html);
    return sanitized.length <= limit ? sanitized : truncateTelegramHtml(sanitized, limit);
  }
  const truncated = html.slice(0, limit - 30);
  const lastNewline = truncated.lastIndexOf('\n');
  const cutPoint = lastNewline > limit * 0.6 ? lastNewline : truncated.length;
  return sanitizeTelegramHtml(truncated.slice(0, cutPoint) + '\n\n[truncated]');
}

/**
 * Send the 3-image brief carousel to a Telegram chat via sendMediaGroup.
 * Telegram fetches each URL server-side, so our carousel edge function
 * has to be publicly reachable (it is — HMAC is the only credential).
 *
 * Caption goes on the FIRST image only (Telegram renders one shared
 * caption beneath the album). The caller still calls sendTelegram()
 * afterward for the long-form text — carousel is the header, text is
 * the body.
 */
async function sendTelegramBriefCarousel(userId, chatId, caption, magazineUrl) {
  if (!TELEGRAM_BOT_TOKEN) return false;
  const urls = carouselUrlsFrom(magazineUrl);
  if (!urls) return false;
  const media = urls.map((url, i) => ({
    type: 'photo',
    media: url,
    ...(i === 0 ? { caption, parse_mode: 'HTML' } : {}),
  }));
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMediaGroup`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-digest/1.0' },
        body: JSON.stringify({ chat_id: chatId, media }),
        signal: AbortSignal.timeout(20000),
      },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn(`[digest] Telegram carousel ${res.status} for ${userId}: ${body.slice(0, 300)}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`[digest] Telegram carousel error for ${userId}: ${err.code || err.message}`);
    return false;
  }
}

async function sendTelegram(userId, chatId, text, channel) {
  if (!TELEGRAM_BOT_TOKEN) {
    console.warn('[digest] Telegram: TELEGRAM_BOT_TOKEN not set, skipping');
    return false;
  }
  const safeText = truncateTelegramHtml(text);
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-digest/1.0' },
        body: JSON.stringify({
          chat_id: chatId,
          text: safeText,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(10000),
      },
    );
    if (res.status === 403) {
      console.warn(`[digest] Telegram 403 for ${userId}, deactivating`);
      await deactivateChannel(userId, 'telegram', channel);
      return false;
    } else if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn(`[digest] Telegram send failed ${res.status} for ${userId}: ${body.slice(0, 300)}`);
      return false;
    }
    console.log(`[digest] Telegram delivered to ${userId}`);
    return true;
  } catch (err) {
    console.warn(`[digest] Telegram send error for ${userId}: ${err.code || err.message}`);
    return false;
  }
}

const SLACK_RE = /^https:\/\/hooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[a-zA-Z0-9]+$/;
const DISCORD_RE = /^https:\/\/discord\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?$/;

async function sendSlack(userId, webhookEnvelope, text, channel) {
  let webhookUrl;
  try { webhookUrl = decrypt(webhookEnvelope); } catch (err) {
    return recordDelivery(userId, 'slack', channel, 'Decrypt failed');
  }
  if (!SLACK_RE.test(webhookUrl)) return recordDelivery(userId, 'slack', channel, 'URL rejected');
  let safeUrl;
  let resolvedAddresses;
  try {
    ({ url: safeUrl, resolvedAddresses } = await assertNotificationWebhookDeliveryUrlSafe(webhookUrl));
  } catch (err) {
    return recordDelivery(userId, 'slack', channel, deliveryErrorClass(err, 'URL rejected'));
  }
  try {
    const res = await postJsonWithPinnedAddress(
      safeUrl,
      JSON.stringify({ text, unfurl_links: false }),
      { 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-digest/1.0' },
      resolvedAddresses,
    );
    return recordDelivery(userId, 'slack', channel, res.ok ? null : `HTTP ${res.status}`);
  } catch (err) {
    return recordDelivery(userId, 'slack', channel, deliveryErrorClass(err));
  }
}

async function sendDiscord(userId, webhookEnvelope, text, channel) {
  let webhookUrl;
  try { webhookUrl = decrypt(webhookEnvelope); } catch (err) {
    return recordDelivery(userId, 'discord', channel, 'Decrypt failed');
  }
  if (!DISCORD_RE.test(webhookUrl)) return recordDelivery(userId, 'discord', channel, 'URL rejected');
  let safeUrl;
  let resolvedAddresses;
  try {
    ({ url: safeUrl, resolvedAddresses } = await assertNotificationWebhookDeliveryUrlSafe(webhookUrl));
  } catch (err) {
    return recordDelivery(userId, 'discord', channel, deliveryErrorClass(err, 'URL rejected'));
  }
  const content = truncateDiscordContent(text);
  try {
    const res = await postJsonWithPinnedAddress(
      safeUrl,
      // Headlines can carry @everyone/@here or role mentions; never let a
      // digest ping anyone. Matches the real-time relay's payload.
      JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      { 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-digest/1.0' },
      resolvedAddresses,
    );
    return recordDelivery(userId, 'discord', channel, res.ok ? null : `HTTP ${res.status}`);
  } catch (err) {
    return recordDelivery(userId, 'discord', channel, deliveryErrorClass(err));
  }
}

async function sendTeams(userId, webhookEnvelope, payload, channel) {
  let webhookUrl;
  try { webhookUrl = decrypt(webhookEnvelope); } catch (err) {
    return recordDelivery(userId, 'teams', channel, 'Decrypt failed');
  }
  const result = await sendTeamsPayload(webhookUrl, payload, { userAgent: 'worldmonitor-digest/1.0' });
  return recordDelivery(userId, 'teams', channel, result.ok ? null
    : result.status ? `HTTP ${result.status}` : deliveryErrorClass(result.error, 'URL rejected'));
}

async function acquireNotionRefreshLock(userId) {
  const token = randomUUID();
  const key = `wm:notion:refresh-lock:${userId}`;
  try {
    // 45s lease covers worst-case reload (5s) + Notion token refresh (10s) + retried Convex save (10s+) with margin.
    const res = await redisPipeline([['SET', key, token, 'NX', 'EX', '45']], 3000, true);
    return Array.isArray(res) && res[0]?.result === 'OK' ? token : null;
  } catch {
    return null;
  }
}

async function releaseNotionRefreshLock(userId, token) {
  const key = `wm:notion:refresh-lock:${userId}`;
  try {
    await redisPipeline([['EVAL', COMPARE_AND_DELETE_SCRIPT, '1', key, token]], 3000, true);
  } catch {}
}

async function reloadNotionChannel(userId) {
  if (!CONVEX_SITE_URL || !RELAY_SECRET) return null;
  const res = await fetch(`${CONVEX_SITE_URL}/relay/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RELAY_SECRET}`, 'User-Agent': 'worldmonitor-digest/1.0' },
    body: JSON.stringify({ userId }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`reloadNotionChannel HTTP ${res.status}`);
  const channels = await res.json();
  return Array.isArray(channels) ? (channels.find((c) => c.channelType === 'notion') ?? null) : null;
}

async function persistNotionState(userId, linkedAt, state) {
  if (!CONVEX_SITE_URL || !RELAY_SECRET || typeof linkedAt !== 'number') return { ok: false };
  const res = await fetch(`${CONVEX_SITE_URL}/relay/notion-state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RELAY_SECRET}`, 'User-Agent': 'worldmonitor-digest/1.0' },
    body: JSON.stringify({ userId, expectedLinkedAt: linkedAt, ...state }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return { ok: false };
  const body = await res.json().catch(() => null);
  return { ok: body?.ok === true, updated: Boolean(body?.updated) };
}

function notionPendingLatestKey(userId, channel) {
  if (!userId || typeof channel?.linkedAt !== 'number' || !channel?.notionTargetId) return null;
  const gen = typeof channel.notionTargetGeneration === 'number' ? channel.notionTargetGeneration : 0;
  return `wm:notion:pending-latest:${userId}:${channel.linkedAt}:${channel.notionTargetId}:${gen}`;
}

async function loadPendingNotionLatestPage(userId, channel) {
  const key = notionPendingLatestKey(userId, channel);
  if (!key) return { ok: true, pending: null };
  try {
    const res = await redisPipeline([['GET', key]], 3000, true);
    if (!Array.isArray(res) || res.length === 0 || res[0]?.error) {
      return { ok: false, pending: null };
    }
    const raw = res[0]?.result;
    if (raw === null || raw === undefined || raw === '') return { ok: true, pending: null };
    if (typeof raw !== 'string') return { ok: false, pending: null };
    return { ok: true, pending: JSON.parse(raw) };
  } catch {
    return { ok: false, pending: null };
  }
}

async function savePendingNotionLatestPage(userId, channel, pending) {
  const key = notionPendingLatestKey(userId, channel);
  if (!key || !pending) return false;
  try {
    const res = await redisPipeline([['SET', key, JSON.stringify(pending), 'EX', '604800']], 3000, true);
    const acked = Array.isArray(res) && res[0]?.result === 'OK' && !res[0]?.error;
    if (!acked) {
      console.warn(`[digest] failed to persist pending Notion latest page key=${key}`);
    }
    return acked;
  } catch (err) {
    console.warn(`[digest] failed to persist pending Notion latest page key=${key}:`, err?.message || err);
    return false;
  }
}

async function clearPendingNotionLatestPage(userId, channel) {
  const key = notionPendingLatestKey(userId, channel);
  if (!key) return;
  try {
    await redisPipeline([['DEL', key]], 3000, true);
  } catch {}
}

function notionPendingTokensKey(userId, linkedAt) {
  if (!userId || typeof linkedAt !== 'number') return null;
  return `wm:notion:pending-tokens:${userId}:${linkedAt}`;
}

async function loadPendingNotionTokens(userId, linkedAt) {
  const key = notionPendingTokensKey(userId, linkedAt);
  if (!key) return null;
  try {
    const res = await redisPipeline([['GET', key]], 3000, true);
    const raw = Array.isArray(res) ? res[0]?.result : null;
    return typeof raw === 'string' && raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function savePendingNotionTokens(userId, linkedAt, pending) {
  const key = notionPendingTokensKey(userId, linkedAt);
  if (!key || !pending) return;
  try {
    await redisPipeline([['SET', key, JSON.stringify(pending), 'EX', '86400']], 3000, true);
  } catch {}
}

async function clearPendingNotionTokens(userId, linkedAt) {
  const key = notionPendingTokensKey(userId, linkedAt);
  if (!key) return;
  try {
    await redisPipeline([['DEL', key]], 3000, true);
  } catch {}
}

async function sendNotion(userId, document, channel) {
  const mode = channel?.notionWriteMode === 'update_latest_brief' ? 'update_latest_brief' : 'create_page';
  const result = await deliverNotionDocument({
    userId,
    channel,
    mode,
    document,
    decrypt,
    encrypt,
    persistState: (state) => persistNotionState(userId, channel?.linkedAt, state),
    reloadChannel: reloadNotionChannel,
    acquireRefreshLock: acquireNotionRefreshLock,
    releaseRefreshLock: releaseNotionRefreshLock,
    loadPendingLatestPage: () => loadPendingNotionLatestPage(userId, channel),
    savePendingLatestPage: (pending) => savePendingNotionLatestPage(userId, channel, pending),
    clearPendingLatestPage: () => clearPendingNotionLatestPage(userId, channel),
    loadPendingTokens: () => loadPendingNotionTokens(userId, channel?.linkedAt),
    savePendingTokens: (pending) => savePendingNotionTokens(userId, channel?.linkedAt, pending),
    clearPendingTokens: () => clearPendingNotionTokens(userId, channel?.linkedAt),
    userAgent: 'worldmonitor-digest/1.0',
    deliveryErrorClass,
  });
  // null: the connection changed mid-delivery, so nothing was attempted.
  if (result.skipped) return null;
  return recordDelivery(userId, 'notion', channel, result.ok ? null : (result.errorClass || 'Delivery failed'));
}

async function sendEmail(email, subject, text, html, channel = null, occurrence = '', lang = 'en') {
  const unsubscribeUrl = unsubscribeUrlFor(channel, 'brief');
  const label = briefT(lang, 'digest.unsubscribe');
  const payload = {
    from: RESEND_FROM, to: email, subject,
    text: appendUnsubscribeText(text, unsubscribeUrl, label),
    html: injectUnsubscribeFooterHtml(html, unsubscribeUrl, label),
    headers: listUnsubscribeHeaders(unsubscribeUrl),
    tags: engagementTagsFor(channel, 'brief'),
  };
  // sendResendEmail bounds the call at 10s. A send Resend accepted but answered
  // late reads as a failure, so last-sent stays unwritten and the next tick
  // re-sends; keying the exact payload lets Resend drop an identical replay
  // while a re-rendered digest (new content) still goes out under a new key.
  // The body carries only the date, so `occurrence` (the scheduled local hour)
  // keeps a twice_daily evening send from colliding with an identical morning one.
  const idempotencyKey = `digest-${createHash('sha256').update(JSON.stringify([occurrence, payload.to, payload.subject, payload.text, payload.html])).digest('hex')}`;
  const result = await sendResendEmail(resend, payload, { logPrefix: '[digest]', idempotencyKey });
  if (result.ok) console.log(`[digest] Email delivered to ${email}`);
  return result.ok;
}

async function sendWebhook(userId, webhookEnvelope, stories, aiSummary, webhookSecretEnvelope, channel) {
  let url;
  let signingSecret;
  try {
    url = decrypt(webhookEnvelope);
    signingSecret = resolveWebhookSigningSecret(decrypt, webhookSecretEnvelope);
  } catch (err) {
    return recordDelivery(userId, 'webhook', channel, 'Decrypt failed');
  }
  let safeUrl;
  let resolvedAddresses;
  try {
    ({ url: safeUrl, resolvedAddresses } = await assertNotificationWebhookDeliveryUrlSafe(url));
  } catch (err) {
    return recordDelivery(userId, 'webhook', channel, deliveryErrorClass(err, 'URL rejected'));
  }
  const payload = JSON.stringify(buildDigestWebhookPayload(stories, aiSummary));
  try {
    const resp = await postJsonWithPinnedAddress(
      safeUrl,
      payload,
      {
        'Content-Type': 'application/json',
        'User-Agent': 'worldmonitor-digest/1.0',
        ...buildWebhookDeliveryHeaders({ body: payload, eventType: 'digest', secret: signingSecret }),
      },
      resolvedAddresses,
    );
    return recordDelivery(userId, 'webhook', channel, resp.ok ? null : `HTTP ${resp.status}`);
  } catch (err) {
    return recordDelivery(userId, 'webhook', channel, deliveryErrorClass(err));
  }
}

// ── Entitlement check ────────────────────────────────────────────────────────

/**
 * Resolve the caller's entitlement tier (0 = free, 1 = pro, etc).
 * Reads the relay:entitlement:{userId} cache first; falls back to the
 * /relay/entitlement HTTP action and back-fills the cache.
 *
 * Failure mode: returns `null` when neither cache nor relay yields a
 * usable number. Callers MUST treat null as "unknown" — never "free"
 * — so a transient relay outage doesn't accidentally clamp legitimate
 * paying users out of paywalled affordances. The digest cron's
 * `getDigestDeliveryAccess` treats null as no access and skips the send
 * until a later run can resolve the tier (fail-closed), while brief
 * composition still runs for an unknown tier, as it always has.
 * The followed-country composer clamp uses null → "skip clamp": it only
 * widens a ranking bias, so a transient outage must not demote a
 * paying user's brief.
 */
const runDigestAccessCache = new Map();

/**
 * Best-effort Redis cache write kept outside fail-closed try blocks so a
 * transient Redis SET error never turns a valid entitlement into a denial.
 */
async function cacheRelayValue(key, value, ttlSeconds) {
  try {
    await upstashRest('SET', key, value, 'EX', String(ttlSeconds));
  } catch (err) {
    console.warn(`[digest] relay cache SET failed for ${key}:`, err?.message ?? String(err));
  }
}

// `skipCache`: the prefetch MGET already showed Redis cannot answer.
async function getUserDigestAccessRecord(userId, { skipCache = false } = {}) {
  if (runDigestAccessCache.has(userId)) {
    return runDigestAccessCache.get(userId);
  }
  const tierKey = `relay:entitlement:${userId}`;
  const trialKey = `relay:digest-trial:${userId}`;
  if (!skipCache) try {
    const [tierRes, trialRes] = await Promise.allSettled([
      upstashRest('GET', tierKey),
      upstashRest('GET', trialKey),
    ]);
    const cachedTier = tierRes.status === 'fulfilled' ? tierRes.value : null;
    const cachedTrial = trialRes.status === 'fulfilled' ? trialRes.value : null;
    const record = parseCachedDigestAccessRecord(cachedTier, cachedTrial);
    if (record) {
      runDigestAccessCache.set(userId, record);
      return record;
    }
  } catch { /* cache miss — fall through to Convex */ }

  let record = null;
  try {
    const res = await fetch(`${CONVEX_SITE_URL}/relay/entitlement`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${RELAY_SECRET}`,
        'User-Agent': 'worldmonitor-digest/1.0',
      },
      body: JSON.stringify({ userId }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null; // unknown — caller decides fail-open/fail-closed polarity
    const data = await res.json();
    const safeTier = Number.isFinite(data?.tier) ? data.tier : 0;
    const digestTrialStartedAt =
      typeof data?.digestTrialStartedAt === 'number' && Number.isFinite(data.digestTrialStartedAt)
        ? data.digestTrialStartedAt
        : null;
    const digestTrialEndsAt =
      typeof data?.digestTrialEndsAt === 'number' && Number.isFinite(data.digestTrialEndsAt)
        ? data.digestTrialEndsAt
        : null;
    record = { tier: safeTier, digestTrialStartedAt, digestTrialEndsAt };
  } catch {
    return null;
  }

  // Keep relay:entitlement:${userId} as a bare numeric tier string because
  // scripts/notification-relay.cjs parses Number(cached). Trial timestamps
  // live in relay:digest-trial:${userId} (or explicit "none" sentinel).
  const trialCachePayload =
    record.digestTrialStartedAt !== null && record.digestTrialEndsAt !== null
      ? JSON.stringify({ startedAt: record.digestTrialStartedAt, endsAt: record.digestTrialEndsAt })
      : 'none';
  await Promise.all([
    cacheRelayValue(tierKey, String(record.tier), ENTITLEMENT_CACHE_TTL),
    cacheRelayValue(trialKey, trialCachePayload, ENTITLEMENT_CACHE_TTL),
  ]);
  runDigestAccessCache.set(userId, record);
  return record;
}

async function getDigestDeliveryAccess(userId, nowMs = Date.now()) {
  const record = await getUserDigestAccessRecord(userId);
  return evaluateDigestDeliveryAccess(record, nowMs);
}

// ── Per-channel body composition ─────────────────────────────────────────────

const DIVIDER = '─'.repeat(40);

/**
 * Compose the per-channel message bodies for a single digest rule.
 * Keeps the per-channel formatting logic out of main() so its cognitive
 * complexity stays within the lint budget.
 */
/** Localized Teams digest card labels; English stays on the module defaults. */
function teamsDigestLabels(lang) {
  return {
    openBrief: briefT(lang, 'teams.openBrief'),
    openDashboard: briefT(lang, 'teams.openDashboard'),
    execSummary: briefT(lang, 'teams.execSummary'),
    stories: (n) => briefPlural(lang, 'teams.stories', n),
    more: (n) => briefT(lang, 'teams.more', { n }),
  };
}

function buildChannelBodies(storyLists, aiSummary, magazineUrl, lang = 'en', trialDay = null) {
  const trialPrefixPlain =
    typeof trialDay === 'number' && trialDay >= 1 && trialDay <= 7
      ? `Pro Digest — Trial day ${trialDay} of 7\n\n`
      : '';
  // storyLists: formatDigest output per target. The chat lists are already
  // channel-escaped and carry per-story links, so they are not escaped again.
  const { plain: storyListPlain, telegram, slack, discord } = storyLists;
  // The URL is already HMAC-signed and shape-validated at sign time
  // (userId regex + YYYY-MM-DD), but we still escape it per-target
  // as defence-in-depth — same discipline injectBriefCta uses for
  // the email button. Each target has different metacharacter rules.
  const telegramSafeUrl = magazineUrl
    ? String(magazineUrl)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
    : '';
  const slackSafeUrl = magazineUrl
    ? String(magazineUrl).replace(/[<>|]/g, '')
    : '';
  const openLabel = briefT(lang, 'digest.openMagazine');
  const execCaps = briefT(lang, 'digest.execSummaryCaps');
  const briefFooterPlain = magazineUrl
    ? `\n\n${DIVIDER}\n\n📖 ${openLabel}:\n${magazineUrl}`
    : '';
  const briefFooterTelegram = magazineUrl
    ? `\n\n${DIVIDER}\n\n📖 <a href="${telegramSafeUrl}">${escapeDigestText(openLabel, 'telegram')}</a>`
    : '';
  const briefFooterSlack = magazineUrl
    ? `\n\n${DIVIDER}\n\n📖 <${slackSafeUrl}|${openLabel.replace(/[<>|]/g, '')}>`
    : '';
  const briefFooterDiscord = magazineUrl
    ? `\n\n${DIVIDER}\n\n📖 [${openLabel.replace(/[[\]]/g, '')}](${magazineUrl})`
    : '';
  if (!aiSummary) {
    return {
      text: `${trialPrefixPlain}${storyListPlain}${briefFooterPlain}`,
      telegramText: `${telegram}${briefFooterTelegram}`,
      slackText: `${slack}${briefFooterSlack}`,
      discordText: `${discord}${briefFooterDiscord}`,
    };
  }
  return {
    text: `${trialPrefixPlain}${execCaps}\n\n${aiSummary}\n\n${DIVIDER}\n\n${storyListPlain}${briefFooterPlain}`,
    telegramText: `<b>${escapeDigestText(execCaps, 'telegram')}</b>\n\n${markdownToTelegramHtml(aiSummary)}\n\n${DIVIDER}\n\n${telegram}${briefFooterTelegram}`,
    slackText: `*${execCaps}*\n\n${markdownToSlackMrkdwn(aiSummary)}\n\n${DIVIDER}\n\n${slack}${briefFooterSlack}`,
    discordText: `**${execCaps}**\n\n${markdownToDiscord(aiSummary)}\n\n${DIVIDER}\n\n${discord}${briefFooterDiscord}`,
  };
}

// injectEmailSummary lives in scripts/lib/email-summary-html.mjs so
// the multi-section HTML assembly can be unit-tested without
// dragging the cron's env-checking side effects into the test
// runtime. Imported at the top alongside the other lib helpers.

// ── Brief composition (runs once per cron tick, before digest loop) ─────────

// A user's compose is mostly waiting on Redis, Convex and the LLM. Work shared
// between users (pool builds, public prose, story prose, translations) still
// runs one at a time, see createKeyedTurns. Two saves about half the pass while
// adding little to the providers' peak load.
const BRIEF_COMPOSE_CONCURRENCY = 2;

function prefetchLastSentAndAccess(groupedRules) {
  return prefetchLastSentAndAccessBatch(groupedRules, {
    mgetStrings: mgetStringsRaw,
    lastSentCache: runLastSentCache,
    accessCache: runDigestAccessCache,
    timeoutMs: 5_000,
  });
}

/**
 * Write brief:{userId}:{issueSlot} for every eligible user and
 * brief:latest:{userId} as the latest-pointer for share/readback, then
 * return { briefByUser, counters } for the digest loop + main's
 * end-of-run exit gate. One brief per user regardless of how many
 * variants they have enabled.
 *
 * Returns empty counters when brief composition is disabled,
 * insights are unavailable, or the signing secret is missing. Never
 * throws — the digest send path must remain independent of the
 * brief path, so main() handles exit-codes at the very end AFTER
 * the digest has been dispatched.
 *
 * @param {unknown[]} rules
 * @param {number} nowMs
 * @param {{ deadlineMs?: number; digestFor?: ReturnType<typeof createDigestMemo>; describeStory?: ReturnType<typeof createStoryDescriptionMemo> }} [opts]
 * @returns {Promise<{ briefByUser: Map<string, object>; composeSuccess: number; composeFailed: number }>}
 */
async function composeBriefsForRun(rules, nowMs, { deadlineMs, digestFor: sharedDigestFor, describeStory } = {}) {
  const briefByUser = new Map();
  // Missing secret without explicit operator-disable = misconfigured
  // rollout. Count it as a compose failure so the end-of-run exit
  // gate trips and Railway flags the run red. Digest send still
  // proceeds (compose failures must never block notification
  // delivery to users).
  if (BRIEF_SIGNING_SECRET_MISSING) {
    console.error(
      '[digest] brief: BRIEF_URL_SIGNING_SECRET not configured. Set BRIEF_COMPOSE_ENABLED=0 to silence intentionally.',
    );
    return { briefByUser, composeSuccess: 0, composeFailed: 1 };
  }
  if (!BRIEF_COMPOSE_ENABLED) return { briefByUser, composeSuccess: 0, composeFailed: 0 };
  await loadBriefL10nConfigOnce();

  // The brief's story list now comes from the same digest accumulator
  // the email reads (buildDigest). news:insights:v1 is still consulted
  // for the global "clusters / multi-source" stat-page numbers, but no
  // longer for the story list itself. A failed or empty insights fetch
  // is NOT fatal — we fall back to zeroed numbers and still ship the
  // brief, because the stories are what matter. (A mismatched brief
  // was far worse than a brief with dashes on the stats page.)
  let insightsNumbers = { clusters: 0, multiSource: 0 };
  try {
    // raw = true pins the bare-key read (#7674): the seeder fleet publishes
    // bare rows and must keep doing so even if VERCEL_ENV ever leaks into
    // this container's runtime. The api readers of this key are hard-locked
    // raw too (api/latest-brief.ts and the brief routes).
    const insightsRaw = await readRawJsonFromUpstash(INSIGHTS_KEY, 3_000, true);
    if (insightsRaw) insightsNumbers = extractInsights(insightsRaw).numbers;
  } catch (err) {
    console.warn('[digest] brief: insights read failed, using zeroed stats:', err.message);
  }

  // Memoize buildDigest by (variant, lang, sensitivity, windowStart) for
  // this cron run. The key and its sensitivity default live in
  // scripts/lib/digest-orchestration-helpers.mjs (createDigestMemo) so
  // tests/digest-memo-sensitivity.test.mjs can prove a stricter user never
  // inherits a looser populator's pool, rather than grepping this file.
  const digestFor = sharedDigestFor ?? createDigestMemo(buildDigest, { nowMs, lookbackMs: DIGEST_LOOKBACK_MS });

  // Pre-annotate every eligible rule with its lastSentAt + isDue
  // status. The compose flow uses this to prefer a "due-this-tick"
  // candidate as the canonical synthesis source, falling back to any
  // eligible candidate when nothing is due (preserving today's
  // dashboard refresh contract for weekly users on non-due ticks).
  // Codex Round-3 High #1 + Round-4 High #1 + Round-4 Medium #2.
  //
  // Prefetch all rule last-sent and user entitlement/trial keys in one
  // chunked MGET before annotating; both compose and send read from the
  // same runLastSentCache / runDigestAccessCache so they stay in sync.
  const groupedRules = [...groupEligibleRulesByUser(rules)];
  const accessMisses = await prefetchLastSentAndAccess(groupedRules);
  // The 900 s access cache does not outlive the 30 min cron gap, so most users
  // need a Convex lookup. Do those a few at a time before the serial loop.
  const unknownAccess = await resolveUncachedAccess(groupedRules, {
    accessCache: runDigestAccessCache,
    accessMisses,
    lookup: getUserDigestAccessRecord,
  });

  const annotatedByUser = new Map();
  for (const [userId, candidates] of groupedRules) {
    const allBriefOnly = candidates.every((r) => r.briefOnly);
    if (!allBriefOnly && !unknownAccess.has(userId)) {
      // Skip only a KNOWN ineligible account (free, or an ended trial) so an
      // expired trial's leftover daily rule stops spending LLM compose. An
      // unknown tier (entitlement outage) still composes, as before the
      // trial: a transient outage must not cost a paying user their brief.
      // Wall clock, not the run's nowMs: earlier users' work can carry the
      // run past a trial's end. nowMs still fixes digest content and slot.
      const access = await getDigestDeliveryAccess(userId, Date.now());
      if (!access.eligible && !access.unknown) continue;
    }
    const annotated = [];
    for (const rule of candidates) {
      // Brief-only rules are never sent, so they have no last-sent record.
      const lastSentAt = rule.briefOnly ? null : await getLastSentAt(rule);
      annotated.push({ rule, lastSentAt, due: briefCandidateDue(rule, lastSentAt, (r, last) => isDue(r, last, nowMs)) });
    }
    annotatedByUser.set(userId, annotated);
  }

  let composeSuccess = 0;
  let composeFailed = 0;
  let composeDeferred = 0;
  await mapLimit([...annotatedByUser], BRIEF_COMPOSE_CONCURRENCY, async ([userId, annotated]) => {
    // A bounded pass (the default-brief pass) stops starting new users at its
    // deadline; the rest are composed on a later tick.
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
      composeDeferred++;
      return;
    }
    try {
      const hit = await composeAndStoreBriefForUser(userId, annotated, insightsNumbers, digestFor, nowMs, describeStory);
      if (hit) {
        briefByUser.set(userId, hit);
        composeSuccess++;
      }
    } catch (err) {
      composeFailed++;
      if (err instanceof BriefUrlError) {
        console.warn(`[digest] brief: sign failed for ${userId} (${err.code}): ${err.message}`);
      } else {
        console.warn(`[digest] brief: compose failed for ${userId}:`, err.message);
      }
    }
  });
  console.log(
    `[digest] brief: compose_success=${composeSuccess} compose_failed=${composeFailed} ` +
      `deferred=${composeDeferred} total_users=${annotatedByUser.size}`,
  );
  if (briefL10nBudgetSkipped > 0) {
    console.log(`[digest] brief l10n pass budget exhausted after ${briefL10nSpentMs}ms; skipped=${briefL10nBudgetSkipped} users sent English`);
  }
  return { briefByUser, composeSuccess, composeFailed };
}

/**
 * Per-user: pick a winning candidate (DUE rules first, then any
 * eligible rule), pull its digest pool, run canonical synthesis
 * over the FULL pre-cap pool, then compose the envelope with the
 * synthesis spliced in. SETEX the envelope, sign the magazine URL.
 *
 * Returns the entry the caller should stash in briefByUser, or null
 * when no candidate had stories. The entry's `synthesisLevel` field
 * tells the send loop which fallback path produced the lead (1 =
 * canonical, 2 = degraded, 3 = stub) — drives the email subject-line
 * ternary and the parity log.
 *
 * @param {string} userId
 * @param {Array<{ rule: object; lastSentAt: number | null; due: boolean }>} annotated
 * @param {{ clusters: number; multiSource: number }} insightsNumbers
 * @param {(rule: object) => Promise<unknown[]>} digestFor
 * @param {number} nowMs
 * @param {(story: object) => Promise<string|null>} [describeStory]
 */
async function composeAndStoreBriefForUser(userId, annotated, insightsNumbers, digestFor, nowMs, describeStory) {
  // Two-pass walk extracted to a pure helper so it can be unit-tested
  // (A6.l + A6.m). When no candidate has a non-empty pool — OR when
  // every non-empty candidate has its stories filtered out by the
  // composer (URL/headline/shape filters) — returns null.
  //
  // The `tryCompose` callback is the filter-rejection fall-through:
  // before the original PR, the legacy loop kept trying lower-priority
  // candidates whenever compose returned null. Without this hook the
  // helper would claim the first non-empty pool as winner and the
  // caller would bail on filter-drop, suppressing briefs that a
  // lower-priority candidate would have produced.
  //
  // We compose WITHOUT synthesis here (cheap — pure JS, no I/O) just
  // to check filter survival; the real composition with synthesis
  // splice-in happens once below, after the winner is locked in.
  const log = (line) => console.log(line);
  const winnerResult = await pickWinningCandidateWithPool(
    annotated,
    digestFor,
    log,
    userId,
    (cand, stories) => {
      const test = composeBriefFromDigestStories(
        cand.rule,
        stories,
        insightsNumbers,
        { nowMs },
      );
      return test ?? null;
    },
  );
  if (!winnerResult) return null;
  const { winner, stories: winnerStories } = winnerResult;

  // Brief language lookup (l10n PR 3). Off: no call. On: one relay call per
  // composed user, reused by buildSynthesisCtx below. A failed lookup or an
  // exhausted pass budget means English.
  let prefsResult = null;
  let targetLang = null;
  if (briefL10nConfig.enabled) {
    if (briefL10nPassBudgetLeft()) {
      const lookupStarted = Date.now();
      try {
        prefsResult = await fetchUserPreferences(userId, winner.rule.variant ?? 'full', {
          includeBriefLanguage: true,
          timeoutMs: 3_000,
        });
      } catch {
        prefsResult = null;
      }
      briefL10nSpentMs += Date.now() - lookupStarted;
      if (prefsResult?.error) prefsResult = null;
      targetLang = briefL10nTarget(prefsResult?.briefLanguage, briefL10nConfig);
    } else {
      briefL10nBudgetSkipped += 1;
    }
  }

  // ── Canonical synthesis (3-level fallback chain) ────────────────────
  //
  // L1: full pre-cap pool + personalised ctx (profile, greeting). The
  //     desired outcome — single LLM call per user, lead anchored on
  //     the wider story set the model has the most signal from.
  // L2: post-cap envelope-only + empty ctx. Mirrors today's
  //     enrichBriefEnvelopeWithLLM behavior — used when L1 returns
  //     null (LLM down across all providers, parse failure).
  // L3: stub from assembleStubbedBriefEnvelope. The brief still
  //     ships; only the lead text degrades. Email subject downgrades
  //     from "Intelligence Brief" to "Digest" (driven by
  //     synthesisLevel === 3 in the send loop).
  const sensitivity = winner.rule.sensitivity ?? 'high';
  let synthesis = null;
  let publicLead = null;
  let synthesisLevel = 3;  // pessimistic default; bumped on success
  let synthesisReused = false;
  // When this brief's prose was generated: this tick unless it is reused, in
  // which case the reused prose keeps its original time (written to the
  // brief:latest pointer so the next reuse check ages it correctly).
  let synthesizedAt = nowMs;
  if (BRIEF_LLM_ENABLED) {
    // Synthesis-boundary adapter. `winnerStories` is the raw
    // buildDigest pool ({ title, severity, sources }); the synthesis
    // path (buildDigestPrompt / checkLeadGrounding / hashDigestInput)
    // reads { headline, threatLevel, source, category, country }.
    // Without this mapping every prompt story line rendered as
    // "[h:hash] [] undefined — …" and the model confabulated the
    // whole brief. Adapt ONCE here — runSynthesisWithFallback's L2
    // slice and generateDigestProsePublic both inherit the adapted
    // shape. composeBriefFromDigestStories below KEEPS the raw
    // `winnerStories` (digestStoryToUpstreamTopStory expects the raw
    // shape). See plan 2026-05-14-001 F2 / Phase 2.
    const synthesisStories = winnerStories.map(digestStoryToSynthesisShape);

    // #4917: on a non-due tick the compose only refreshes the dashboard
    // preview — nothing is delivered — so a young prior envelope's prose
    // can stand in for the paid synthesis + public-lead calls, provided
    // it still grounds against the CURRENT pool (pool rotation or an L3
    // stub lead fails the gate and pays a fresh generation). Due ticks
    // never enter this branch: delivered digests are always fresh
    // (`winner.due` is preferred by pickWinningCandidateWithPool, so a
    // due candidate with stories is always the winner).
    if (!winner.due && NONDUE_SYNTHESIS_REUSE_MS > 0) {
      const decision = await fetchNonDueSynthesisReuse(userId, {
        nowMs,
        maxAgeMs: NONDUE_SYNTHESIS_REUSE_MS,
        currentStories: synthesisStories,
      });
      if (decision.reuse) {
        synthesis = decision.synthesis;
        publicLead = decision.publicLead;
        synthesisLevel = 1;
        synthesisReused = true;
        synthesizedAt = decision.synthesizedAt;
        console.log(
          `[digest] synthesis reused user=${userId} ` +
            `age_min=${Math.round(decision.ageMs / 60_000)} public=${publicLead ? 1 : 0}`,
        );
      } else if (decision.reason !== 'no_prior_envelope') {
        console.log(`[digest] synthesis reuse declined user=${userId} reason=${decision.reason}`);
      }
    }

    if (!synthesisReused) {
      const ctx = await buildSynthesisCtx(winner.rule, nowMs, prefsResult ?? undefined);
      const result = await runSynthesisWithFallback(
        userId,
        synthesisStories,
        sensitivity,
        ctx,
        withAiRoutingPolicy(briefLlmDeps, await resolveAiRoutingPolicy(userId)),
        (level, kind, err) => {
          if (kind === 'throw') {
            console.warn(
              `[digest] brief: synthesis L${level} threw for ${userId} — falling to L${level + 1}:`,
              err?.message,
            );
          } else if (kind === 'success' && level === 2) {
            console.log(`[digest] synthesis level=2_degraded user=${userId}`);
          } else if (kind === 'success' && level === 3) {
            console.log(`[digest] synthesis level=3_stub user=${userId}`);
          }
        },
      );
      synthesis = result.synthesis;
      synthesisLevel = result.level;
      // Public synthesis — parallel call. Profile-stripped; cache-
      // shared across all users for the same (date, sensitivity,
      // story-pool). Captures the FULL prose object (lead + signals +
      // threads) since each personalised counterpart in the envelope
      // can carry profile bias and the public surface needs sibling
      // safe-versions of all three. Failure is non-fatal — the
      // renderer's public-mode fail-safes (omit pull-quote / omit
      // signals page / category-derived threads stub) handle absence
      // rather than leaking the personalised version. Same adapted
      // pool as the personalised synthesis.
      try {
        const pub = await generateDigestProsePublic(synthesisStories, sensitivity, briefLlmDeps);
        if (pub) publicLead = pub;  // { lead, threads, signals, rankedStoryHashes }
      } catch (err) {
        console.warn(`[digest] brief: publicLead generation failed for ${userId}:`, err?.message);
      }
    }
  }

  // PR C / U10: fetch the user's followed-countries watchlist, then
  // apply the free-tier safety-net clamp. Three-layer gate: UI cap
  // (FollowCountryButton) + mutation cap (followedCountries.ts) +
  // this composer clamp (post-downgrade safety). Memory:
  // `paywalled-feature-needs-three-layer-entitlement-gate`.
  //
  // Failure modes are absorbed by fetchFollowedCountries (it returns
  // [] on any soft error, never throws) — the bias is purely an
  // uplift, so missing data degrades to today's behavior, not to a
  // wrong brief.
  let followedCountriesUsed = [];
  let followedBeatsUsed = [];
  try {
    const [followed, followedBeats] = await Promise.all([
      fetchFollowedCountries(userId),
      fetchFollowedBeats(userId),
    ]);
    if (followed.length > 0 || followedBeats.length > 0) {
      const access = await getUserDigestAccessRecord(userId);
      const tier = access ? access.tier : null;
      // tier === null (relay unreachable) → fail-open: skip the clamp,
      // honor the user's full followed list. Same polarity as
      // brief composition on an unknown tier. A transient outage must
      // not silently demote a paying user's bias.
      const isFree = tier !== null && tier < 1;
      followedCountriesUsed = isFree ? followed.slice(0, FREE_TIER_FOLLOW_LIMIT) : followed;
      // An active 7-day digest trial lifts the Convex beat cap, so the brief
      // keeps every followed beat for trial accounts (briefFollowedBeatsScope).
      followedBeatsUsed = briefFollowedBeatsScope(access, followedBeats, Date.now(), FREE_TIER_BEAT_LIMIT);
    }
  } catch (err) {
    console.warn(`[digest] brief: followed-countries/beats fetch threw for ${userId}:`, err?.message);
  }

  // Compose envelope with synthesis pre-baked. The composer applies
  // severity/topic-cluster ordering BEFORE the cap, with
  // rankedStoryHashes only as a tie-breaker inside similarly severe
  // blocks, so critical clusters survive MAX_STORIES_PER_USER.
  const dropStats = {
    severity: 0,
    headline: 0,
    url: 0,
    shape: 0,
    cap: 0,
    source_topic_cap: 0,
    institutional_static_page: 0,
    ephemeral_live: 0,
    in: winnerStories.length,
  };
  const orderStats = {
    leadDiplomacyOverride: false,
  };
  const envelope = composeBriefFromDigestStories(
    winner.rule,
    winnerStories,
    insightsNumbers,
    {
      nowMs,
      onDrop: (ev) => { dropStats[ev.reason] = (dropStats[ev.reason] ?? 0) + 1; },
      onOrder: (ev) => { orderStats.leadDiplomacyOverride = ev.leadDiplomacyOverride === true; },
      synthesis: synthesis || publicLead
        ? {
            ...(synthesis ?? {}),
            publicLead: publicLead?.lead ?? undefined,
            publicSignals: publicLead?.signals ?? undefined,
            publicThreads: publicLead?.threads ?? undefined,
          }
        : undefined,
      followedCountries: followedCountriesUsed,
      followedBeats: followedBeatsUsed,
    },
  );

  // Operator-visible signal that the followed-country / followed-beat bias did
  // (or did not) participate in this user's compose. Distinct log
  // line so the brief-filter-drops grep stays clean. Captures the
  // clamped list (post free-tier truncation) so an operator
  // reading the log can recompute "why was this story boosted".
  // Empty list → no-op (and we don't log to keep volume sane).
  if (followedCountriesUsed.length > 0) {
    console.log(
      `[digest] brief followed-bias user=${userId} ` +
        `count=${followedCountriesUsed.length} ` +
        `countries=${followedCountriesUsed.join(',')}`,
    );
  }
  if (followedBeatsUsed.length > 0) {
    console.log(
      `[digest] brief followed-beats-bias user=${userId} ` +
        `count=${followedBeatsUsed.length} ` +
        `beats=${followedBeatsUsed.join(',')}`,
    );
  }

  // Per-attempt filter-drop line for the winning candidate. Same
  // shape today's log emits — operators can keep their existing
  // queries. The `due` field is new; legacy parsers ignore unknown
  // fields.
  const out = envelope?.data?.stories?.length ?? 0;
  console.log(
    `[digest] brief filter drops user=${userId} ` +
      `sensitivity=${sensitivity} ` +
      `variant=${winner.rule.variant ?? 'full'} ` +
      `due=${winner.due} ` +
      `outcome=${envelope ? 'shipped' : 'rejected'} ` +
      `in=${dropStats.in} ` +
      `dropped_severity=${dropStats.severity} ` +
      `dropped_url=${dropStats.url} ` +
      `dropped_headline=${dropStats.headline} ` +
      `dropped_shape=${dropStats.shape} ` +
      `dropped_cap=${dropStats.cap} ` +
      `dropped_source_topic_cap=${dropStats.source_topic_cap} ` +
      `dropped_institutional_static_page=${dropStats.institutional_static_page} ` +
      `dropped_ephemeral_live=${dropStats.ephemeral_live} ` +
      `out=${out}`,
  );

  if (!envelope) return null;

  // ── Lead ↔ final-card-#1 coherence (F4) ─────────────────────────────
  //
  // The synthesis emits `lead` and `rankedStoryHashes` as independent
  // fields with no constraint that the lead is ABOUT the story that
  // renders first. And `rankedStoryHashes[0]` is NOT
  // `data.stories[0]` — `orderBriefCandidates` re-sorts by severity /
  // topic-block / score with the LLM rank only as a tie-breaker. So
  // the coherence check must run AFTER `filterTopStories` has produced
  // the final order, against `envelope.data.stories[0]` — never
  // `rankedStoryHashes[0]`. It runs here in the orchestration layer
  // (not inside the pure `composeBriefFromDigestStories`) so the
  // composer stays I/O-free; `data.stories` is identical before and
  // after `enrichBriefEnvelopeWithLLM` (skipDigestProse → per-story
  // only), so checking now is equivalent to checking post-enrich.
  //
  // Measure-first (plan F4, option b): emit a telemetry line every
  // brief and a warn on mismatch — ship the brief as-is. Once the
  // mismatch RATE is known in production, decide between regenerating
  // the lead bound to stories[0] or having the LLM emit a separate
  // leadStoryHash. See docs/plans/2026-05-14-001-…-plan.md (F4).
  if (synthesis?.lead && Array.isArray(envelope?.data?.stories) && envelope.data.stories.length > 0) {
    const card1 = envelope.data.stories[0];
    const card1Headline = typeof card1?.headline === 'string' ? card1.headline : '';
    // leadGroundsAgainstStory: true iff the lead shares ≥1 proper-noun
    // anchor with card #1's headline (fixed threshold of 1 — coherence
    // asks "same story?", not "how grounded?"). checkLeadGrounding is
    // the wrong fit here: a single headline can carry ≥4 anchors,
    // tripping its size-based threshold up to 2.
    const coherent = leadGroundsAgainstStory(synthesis.lead, card1Headline);
    const coherentVia = !coherent
      ? 'mismatch'
      : (orderStats.leadDiplomacyOverride ? 'lead_diplomacy_override' : 'natural');
    console.log(
      `[digest] lead card1 coherence user=${userId} ` +
        `coherent=${coherent} synthesis_level=${synthesisLevel} ` +
        `coherent_via=${coherentVia} ` +
        `card1_clusterId=${card1?.clusterId ?? '?'}`,
    );
    if (!coherent) {
      console.warn(
        `[digest] LEAD/CARD-#1 INCOHERENCE user=${userId} — digest.lead does not ` +
          `reference the rendered first story. ` +
          `lead="${synthesis.lead.slice(0, 90)}" card1="${card1Headline.slice(0, 90)}"`,
      );
    }
  }

  // Per-story whyMatters and description enrichment. The canonical synthesis is
  // already spliced into the envelope above; `skipDigestProse: true`
  // makes this pass fill ONLY per-story fields and leave
  // `envelope.data.digest` untouched. Without the flag,
  // enrichBriefEnvelopeWithLLM re-synthesises the digest prose here
  // (a second, ctx-free generateDigestProse call) and overwrites the
  // compose-pass synthesis — the "call site 2" parity regression.
  // See docs/plans/2026-05-14-001-fix-brief-pipeline-parity-grounding-opinion-plan.md.
  // Failures fall through cleanly — the stub `whyMatters` from the
  // composer is acceptable.
  let finalEnvelope = envelope;
  if (BRIEF_LLM_ENABLED) {
    try {
      const enriched = await enrichBriefEnvelopeWithLLM(envelope, winner.rule, briefLlmDeps, { skipDigestProse: true, describeStory });
      // Defence in depth: re-validate the enriched envelope against
      // the renderer's strict contract before we SETEX it. If
      // enrichment produced a structurally broken shape (bad cache
      // row, code bug, upstream type drift) we'd otherwise SETEX it
      // and /api/brief would 404 the user's brief at read time. Fall
      // back to the unenriched envelope — which is already known to
      // pass assertBriefEnvelope() because composeBriefFromDigestStories
      // asserted on construction.
      try {
        assertBriefEnvelope(enriched);
        finalEnvelope = enriched;
      } catch (assertErr) {
        console.warn(`[digest] brief: enriched envelope failed assertion for ${userId} — shipping unenriched:`, assertErr?.message);
      }
    } catch (err) {
      console.warn(`[digest] brief: per-story enrichment threw for ${userId} — shipping unenriched envelope:`, err?.message);
    }
  }

  // ── Threads ↔ story-walk consistency (F7 / Phase 6) ─────────────────
  //
  // Re-derive the rendered "On The Desk" threads from the FINAL ordered
  // story walk — one thread per topic-cluster, in walk order — instead
  // of the LLM's independent `synthesis.threads` judgment that the
  // composer spliced in. This closes the 2026-05-13 bug where the
  // threads page listed topics in an order the story walk did not
  // follow and a story (hantavirus) was covered by no thread. The LLM
  // still emits `synthesis.threads` (it stays the checkLeadGrounding
  // haystack) — only the RENDERED threads change. Runs here, after
  // `enrichBriefEnvelopeWithLLM`, so each teaser is the LLM per-story
  // description; re-asserts before shipping and falls back to the
  // prior (synthesis/stub) threads if the derived shape somehow fails.
  if (Array.isArray(finalEnvelope?.data?.stories) && finalEnvelope?.data?.digest) {
    const derivedThreads = deriveThreadsFromOrderedStories(finalEnvelope.data.stories);
    if (derivedThreads.length > 0) {
      const withThreads = {
        ...finalEnvelope,
        data: {
          ...finalEnvelope.data,
          digest: {
            ...finalEnvelope.data.digest,
            threads: derivedThreads,
            // Derived threads carry no personalised content (category +
            // per-story description), so the share-URL surface renders
            // the same set — keep publicThreads in sync when present.
            ...(finalEnvelope.data.digest.publicThreads !== undefined
              ? { publicThreads: derivedThreads }
              : {}),
          },
        },
      };
      try {
        assertBriefEnvelope(withThreads);
        finalEnvelope = withThreads;
      } catch (threadErr) {
        console.warn(
          `[digest] brief: derived-threads envelope failed assertion for ${userId} — keeping prior threads:`,
          threadErr?.message,
        );
      }
    }
  }

  // Localized sibling (l10n PR 3). Runs after the final stories and threads
  // are fixed so the sibling mirrors the canonical envelope exactly. Any
  // failure leaves the user on the English brief.
  let localizedEnvelope = null;
  let localizedSynthesis = null;
  if (targetLang && BRIEF_LLM_ENABLED) await briefL10nInTurn('translate', async () => {
    if (briefL10nPassBudgetLeft()) {
      const l10nStarted = Date.now();
      // Neither the policy lookup nor the translation may outlive the pass budget.
      const passLeftMs = () => briefL10nConfig.passBudgetMs - briefL10nSpentMs - (Date.now() - l10nStarted);
      // The per-user cap starts before the policy lookup, so it covers both.
      const userDeadline = l10nStarted + briefL10nConfig.userBudgetMs;
      const leftMs = () => Math.min(userDeadline - Date.now(), passLeftMs());
      let outcome;
      let deadlineTimer;
      try {
        const deadline = new Promise((resolve) => {
          deadlineTimer = setTimeout(resolve, Math.max(0, leftMs()), null);
        });
        const policy = await Promise.race([
          resolveAiRoutingPolicy(userId).then((value) => ({ value })),
          deadline,
        ]);
        outcome = policy
          ? await localizeBrief({
            envelope: finalEnvelope,
            synthesis,
            lang: targetLang,
            sharedDeps: briefLlmDeps,
            userDeps: withAiRoutingPolicy(briefLlmDeps, policy.value),
            userId,
            budgetMs: Math.max(1, Math.min(userDeadline - Date.now(), passLeftMs())),
          })
          : { ok: false, reason: 'pass-budget', stats: null };
      } catch (err) {
        outcome = { ok: false, reason: `throw:${err?.message ?? err}`, stats: null };
      } finally {
        clearTimeout(deadlineTimer);
      }
      briefL10nSpentMs += Date.now() - l10nStarted;
      if (outcome.ok) {
        localizedEnvelope = outcome.envelope;
        localizedSynthesis = outcome.synthesis;
      }
      const st = outcome.stats ?? {};
      console.log(
        `[digest] brief l10n user=${userId} lang=${targetLang} ${briefL10nOutcome(outcome, finalEnvelope.data.stories.length)}`
          + ` shared_ms=${st.sharedMs ?? 0} user_ms=${st.userMs ?? 0}`
          + ` shared_hit=${st.sharedHits ?? 0}/${(st.sharedHits ?? 0) + (st.sharedMisses ?? 0)}`
          + ` user_hit=${st.userHits ?? 0}/${(st.userHits ?? 0) + (st.userMisses ?? 0)}`,
      );
    } else {
      briefL10nBudgetSkipped += 1;
    }
  });

  // Slot (YYYY-MM-DD-HHMM in the user's tz) is what routes the
  // magazine URL + Redis key. Using the same tz the composer used to
  // produce envelope.data.date guarantees the slot's date portion
  // matches the displayed date. Two same-day compose runs produce
  // distinct slots so each digest dispatch freezes its own URL.
  const briefTz = winner.rule?.digestTimezone ?? 'UTC';
  const issueSlot = issueSlotInTz(nowMs, briefTz);
  // synthesizedAt and composedAt ride on the pointer, not the envelope (the
  // renderer rejects unknown envelope keys); the api readers use issueSlot
  // only. synthesizedAt ages reused prose; composedAt (every compose, reused
  // prose included) orders the budgeted default-brief pass.
  const latestPointer = JSON.stringify({ issueSlot, synthesizedAt, composedAt: nowMs });
  // raw = true pins the bare-key write (#7674): the digest composer publishes
  // the envelopes every api/brief reader resolves raw; see the insights read
  // above for the VERCEL_ENV-leak rationale.
  const stored = await storeBrief({
    userId,
    issueSlot,
    envelope: finalEnvelope,
    latestPointer,
    localized: localizedEnvelope,
    clearStaleLocalized: briefL10nConfig.enabled,
    ttlSeconds: BRIEF_TTL_SECONDS,
    indexedAtMs: Date.now(),
  }, (commands) => redisPipeline(commands, BRIEF_REDIS_TIMEOUT_MS, true));
  if (stored.otherErrors.length > 0) {
    console.warn(`[digest] brief index/sibling write error user=${userId}: ${stored.otherErrors.join('; ')}`);
  }
  // The magazine and carousel read the stored sibling. Without it they render
  // English, so the email and channels go out in English too.
  if (stored.siblingFailed) {
    localizedEnvelope = null;
    localizedSynthesis = null;
  }
  const briefLang = localizedEnvelope ? targetLang : 'en';

  const magazineUrl = await signBriefUrl({
    userId,
    issueDate: issueSlot,
    baseUrl: WORLDMONITOR_PUBLIC_BASE_URL,
    secret: BRIEF_URL_SIGNING_SECRET,
  });
  return {
    envelope: finalEnvelope,
    magazineUrl,
    chosenVariant: winner.rule.variant,
    // synthesisLevel goes here — NOT in the envelope (renderer's
    // assertNoExtraKeys would reject it). Read by the send loop for
    // the email subject-line ternary and the parity log.
    synthesisLevel,
    // Canonical synthesis ({lead, threads, signals, rankedStoryHashes}
    // or null for L3 stub / BRIEF_LLM_ENABLED=false). The send pass
    // reads this DIRECTLY instead of re-synthesising — a second
    // synthesis call diverges from the compose pass and breaks the
    // parity contract (the "call site 3" regression). See plan
    // docs/plans/2026-05-14-001-fix-brief-pipeline-parity-grounding-opinion-plan.md.
    synthesis,
    // l10n PR 3: channel bodies read these; everything else stays canonical.
    lang: briefLang,
    localizedEnvelope,
    localizedSynthesis,
  };
}

// ── Main ──────────────────────────────────────────────────────────────────────

/**
 * Paid users who need a default in-app brief (Convex `/relay/brief-only-users`).
 * Never fatal: on any failure the run composes for digest rules only, as it
 * did before this list existed.
 *
 * @returns {Promise<string[]>}
 */
/**
 * Each default-brief user's last compose time, from the brief:latest pointer
 * (one pipeline for all users; parsing in briefComposeTimesFromPointerCells).
 * On a failed pipeline or read the map is empty and the pass keeps the Convex
 * order for this tick.
 *
 * @param {string[]} userIds
 * @returns {Promise<Map<string, number>>}
 */
async function fetchBriefComposeTimes(userIds) {
  if (userIds.length === 0) return new Map();
  // Chunked MGET (100 keys/command, raw = true bare seeder-owned keys).
  const values = await mgetStringsRaw(userIds.map((id) => `brief:latest:${id}`), 5_000);
  const cells = values ? userIds.map((id) => ({ result: values.get(`brief:latest:${id}`) ?? null })) : null;
  const times = briefComposeTimesFromPointerCells(userIds, cells);
  if (!times) {
    console.warn('[digest] brief: brief-only staleness read failed; composing in Convex order this tick');
    return new Map();
  }
  return times;
}

async function fetchBriefOnlyUserIds() {
  try {
    const res = await fetch(`${CONVEX_SITE_URL}/relay/brief-only-users`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${RELAY_SECRET}`,
        'User-Agent': 'worldmonitor-digest/1.0',
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      console.warn('[digest] brief: brief-only users fetch failed:', res.status);
      return [];
    }
    const body = await res.json();
    return Array.isArray(body) ? body.filter((id) => typeof id === 'string') : [];
  } catch (err) {
    console.warn('[digest] brief: brief-only users fetch threw:', err?.message);
    return [];
  }
}

async function main() {
  const nowMs = Date.now();
  digestRunStartedAtMs = nowMs;
  console.log('[digest] Cron run start:', new Date(nowMs).toISOString());

  // Watchlist story alerts (#4922 U3): enqueue BEFORE the digest-rules fetch
  // so a failed/empty rules fetch can't suppress the scan, and independent of
  // whether any story also ships in a digest. Never throws.
  await scanAndEnqueueWatchlistStoryEvents(nowMs);

  // Retries network errors, timeouts, 5xx and 429 a few times before giving
  // up (scripts/lib/digest-rules-fetch.mjs). A run that never obtains its
  // rules delivered nothing, so it still exits non-zero: resolving main()
  // here let the 2026-09-16 relay-auth outage (#8208) show as a green cron
  // until the /api/health staleness window elapsed (#8215). The seed-meta
  // write stays first so health still sees the reason.
  const rulesFetch = await fetchDigestRules({
    url: `${CONVEX_SITE_URL}/relay/digest-rules`,
    secret: RELAY_SECRET,
    fetchImpl: (...args) => fetch(...args),
  });
  if (!rulesFetch.ok) {
    console.error('[digest] Fetch rules failed:', rulesFetch.errorReason);
    await writeDigestLastRunMeta({
      startedAtMs: nowMs,
      status: 'error',
      errorReason: rulesFetch.errorReason,
    });
    await flushPendingLlmEvents();
    process.exit(1);
  }
  let rules = rulesFetch.rules;

  if (!Array.isArray(rules)) {
    console.error('[digest] Malformed rules response: expected an array');
    await writeDigestLastRunMeta({
      startedAtMs: nowMs,
      status: 'error',
      errorReason: 'fetch_rules_malformed',
    });
    await flushPendingLlmEvents();
    process.exit(1);
  }

  // Paid users without a digest rule still get today's in-app brief (default
  // compose-only rules, appended before compose). Fetched before the empty and
  // single-user checks so a run with no digest rules still composes them.
  let briefOnlyUserIds = await fetchBriefOnlyUserIds();

  if (rules.length === 0 && briefOnlyUserIds.length === 0) {
    console.log('[digest] No digest rules found — nothing to do');
    await writeDigestLastRunMeta({ startedAtMs: nowMs, sentCount: 0 });
    return;
  }

  // Operator single-user test filter. Self-expiring by design: the env
  // var MUST carry an `|until=<ISO8601>` suffix within 48h, or it's
  // IGNORED. Rationale: the naive `DIGEST_ONLY_USER=user_xxx` format
  // from PR #3255 was a sticky footgun — if an operator set it for a
  // one-off validation and forgot to unset it, the cron would silently
  // filter out every other user indefinitely while still completing
  // normally and exiting 0, creating a prolonged partial outage with
  // "green" runs. Mandatory expiry + hard 48h cap + loud warn at run
  // start makes the test surface self-cleanup even if the operator
  // walks away.
  //
  // Format: DIGEST_ONLY_USER=user_xxxxxxxxxxxxxxxxxxxxxx|until=2026-04-22T18:00Z
  // Legacy bare-userId format is rejected (fall-through to normal
  // fan-out) with a loud warn explaining the new syntax.
  const onlyUserFilter = parseDigestOnlyUser(
    (process.env.DIGEST_ONLY_USER ?? '').trim(),
    nowMs,
  );
  if (onlyUserFilter.kind === 'active') {
    const remainingMin = Math.round((onlyUserFilter.untilMs - nowMs) / 60_000);
    console.warn(
      `⚠️  [digest] DIGEST_ONLY_USER ACTIVE — filtering to userId=${onlyUserFilter.userId}. ` +
        `Expires in ${remainingMin} min (${new Date(onlyUserFilter.untilMs).toISOString()}). ` +
        `All other users are EXCLUDED from this run. Unset DIGEST_ONLY_USER after testing.`,
    );
    const before = rules.length;
    rules = rules.filter((r) => r && r.userId === onlyUserFilter.userId);
    briefOnlyUserIds = briefOnlyUserIds.filter((id) => id === onlyUserFilter.userId);
    console.log(
      `[digest] DIGEST_ONLY_USER — filtered ${before} rules → ${rules.length}`,
    );
    if (rules.length === 0 && briefOnlyUserIds.length === 0) {
      console.warn(
        `[digest] No rules matched userId=${onlyUserFilter.userId} — nothing to do (exiting green).`,
      );
      await writeDigestLastRunMeta({ startedAtMs: nowMs, sentCount: 0 });
      return;
    }
  } else if (onlyUserFilter.kind === 'reject') {
    // Malformed / expired / cap-exceeded — log LOUDLY and fan out normally
    // so a forgotten flag cannot produce a silent partial outage.
    console.warn(
      `[digest] DIGEST_ONLY_USER present but IGNORED: ${onlyUserFilter.reason}. ` +
        `Proceeding with normal fan-out. Format: ` +
        `DIGEST_ONLY_USER=user_xxx|until=<ISO8601 within 48h>.`,
    );
  }
  // kind === 'unset' → normal fan-out, no log (production default)

  // Compose per-user brief envelopes once per run (extracted so main's
  // complexity score stays in the biome budget). Failures MUST NOT
  // block digest sends — we carry counters forward and apply the
  // exit-non-zero gate AFTER the digest dispatch so Railway still
  // surfaces compose-layer breakage without skipping user-visible
  // digest delivery.
  // Default compose-only rules for paid users without a digest rule. They never
  // enter the send loop below (it iterates `rules`), so nothing is delivered;
  // they are composed after deliveries (see the default-brief pass below).
  const briefOnlyRules = buildBriefOnlyRules(briefOnlyUserIds, rules);
  // Both compose passes share story descriptions, never recipient prose.
  const composeOptions = typeof createDigestMemo === 'function' ? {
    digestFor: createDigestMemo(buildDigest, { nowMs, lookbackMs: DIGEST_LOOKBACK_MS }),
    describeStory: createStoryDescriptionMemo(briefLlmDeps),
  } : {};
  const runDigestMemo = composeOptions.digestFor;
  let { briefByUser, composeSuccess, composeFailed } = await composeBriefsForRun(rules, nowMs, composeOptions);

  // Sprint 1 / U2 — option (a) canonical-send mapping. Build a per-user
  // rule index ONCE so each iteration of the send loop can resolve the
  // user's canonical winner rule in O(1). The compose phase already
  // identified the winner via pickWinningCandidateWithPool and stamped
  // its variant into briefByUser[userId].chosenVariant; we use that as
  // the per-user filter below to drop non-winner rules from the send
  // fan-out. Rules without a string userId are skipped here so the
  // index lookup in the loop is a single map.get() rather than a re-
  // filter each iteration.
  const userRulesByUserId = new Map();
  for (const rule of rules) {
    if (!rule || typeof rule.userId !== 'string') continue;
    const list = userRulesByUserId.get(rule.userId);
    if (list) list.push(rule);
    else userRulesByUserId.set(rule.userId, [rule]);
  }

  let sentCount = 0;
  let sendFailed = 0;
  // Rules that named a verified channel without ownership proof. That state is
  // stored user data only the owner can repair, so health records the count
  // apart from send failures and it never marks or fails a run.
  let ownershipMissingRules = 0;
  // Users whose send was delivered or refused this tick, per channel type.
  // A channel send that returns false is retried on the next tick, so one
  // destination that keeps refusing (a deleted webhook, a bounced address)
  // must not mark the run unhealthy. A type that refused several users and
  // delivered to none is a provider or configuration outage.
  const channelOutcomes = new Map();
  const CHANNEL_OUTAGE_MIN_USERS = 3;
  // Sprint 1 / U2 hardening — track which users we've already warned
  // about a compose-miss so each user gets ONE warn per cron tick, not
  // one per rule iteration. See the briefForUser-missing branch below.
  const composeMissUsers = new Set();

  // Sprint 1 / U5 — cooldown mode resolved ONCE per cron tick. Operator
  // surface is `DIGEST_COOLDOWN_MODE` ∈ {shadow, off}; default 'shadow'.
  // Anything else (typo, garbage, even 'enforce' which Sprint 2 will
  // introduce) fails closed to 'shadow' with `invalidRaw` populated for
  // a startup warn — see `feedback_kill_switch_default_on_typo`.
  //
  // Resolved at the top of the run (not per rule) because the env value
  // can't change mid-tick, and we want the typo-warn to fire ONCE per
  // cron run, not once per user. The decision evaluator below is invoked
  // with `mode` as a per-call option so a future per-user shadow-subset
  // gate can short-circuit by passing `mode: 'off'` for excluded users
  // (decision artifact becomes null → shadow logger silently skips them
  // per `feedback_gate_on_ground_truth_not_configured_state`).
  const cooldownConfig = readCooldownConfig(process.env);
  if (cooldownConfig.invalidRaw !== null) {
    console.warn(
      `[digest] cooldown unrecognised DIGEST_COOLDOWN_MODE=${JSON.stringify(cooldownConfig.invalidRaw)} — ` +
        `falling back to 'shadow' (safe default; Sprint 1 has no enforce mode). Valid: shadow | off.`,
    );
  }

  for (const rule of rules) {
    try {
      if (!rule.userId || !rule.variant) continue;

      // Sprint 1 / U2 — drop non-winner rules under option (a) WHEN
      // compose succeeded for this user. The compose phase already
      // picked ONE rule per user-slot; only that rule drives the send.
      // Non-winner rules silently fall through here (their pools are
      // absorbed into the winner's at the accumulator/dedup layer
      // upstream — see brief-dedup.mjs).
      //
      // Codex PR #3614 P1 — composeBriefsForRun returns an empty map
      // when BRIEF_SIGNING_SECRET is missing OR brief compose is
      // disabled OR a per-user compose error was caught upstream. The
      // pre-fix canonical filter dropped EVERY rule for those users —
      // turning a brief-compose outage / config disable into a digest-
      // send outage. Now: when briefForUser is missing, the canonical
      // filter is skipped and we fall through to the legacy per-rule
      // send path (multi-rule divergence reappears for THAT USER ONLY
      // for THIS TICK only — acceptable trade-off because silent
      // suppression of an entire user's digest is worse than a one-
      // tick divergence on the path back to recovery). magazineUrl
      // resolves to null at line ~1793 (brief?.magazineUrl ?? null);
      // the carousel + CTA paths already gate on magazineUrl being
      // truthy, so this branch produces a brief-less email/text body
      // that still delivers the curated story list.
      const briefForUser = briefByUser.get(rule.userId);
      if (briefForUser) {
        const canonicalRule = selectCanonicalSendRule(
          briefForUser,
          userRulesByUserId.get(rule.userId) ?? [],
        );
        if (!canonicalRule || canonicalRule !== rule) continue;
      } else {
        if (!composeMissUsers.has(rule.userId)) {
          console.warn(
            `[digest] compose-miss user=${rule.userId} — briefByUser has no entry. ` +
              `Falling through to per-rule send (no magazineUrl, multi-rule users will see ` +
              `pre-U2 per-rule body divergence for this tick). Investigate: ` +
              `BRIEF_SIGNING_SECRET unset, brief compose disabled, OR composeBriefForUser ` +
              `caught a per-user error (Sentry should carry the trace).`,
          );
          composeMissUsers.add(rule.userId);
        }
        // Fall through — no canonical filter; this rule iterates
        // through isDue / getDigestDeliveryAccess / buildDigest / send normally.
      }

      const lastSentKey = `digest:last-sent:v1:${rule.userId}:${rule.variant}`;
      // Reuse the same getLastSentAt helper the compose pass used so
      // the two flows agree on lastSentAt for every rule. Codex Round-3
      // High #1 — winner-from-due-candidates pre-condition.
      const lastSentAt = await getLastSentAt(rule);

      if (!isDue(rule, lastSentAt, nowMs)) continue;

      const deliveryAccess = await getDigestDeliveryAccess(rule.userId, Date.now());
      if (!deliveryAccess.eligible) {
        console.log(`[digest] Skipping ${rule.userId} — not PRO or active trial`);
        continue;
      }

      const windowStart = digestWindowStartMs(lastSentAt, nowMs, DIGEST_LOOKBACK_MS);
      const stories = runDigestMemo
        ? await runDigestMemo.get(rule, windowStart)
        : await buildDigest(rule, windowStart);
      if (!stories) {
        console.log(`[digest] No stories in window for ${rule.userId} (${rule.variant})`);
        continue;
      }

      const ruleChannelSet = new Set(rule.channels ?? []);
      if (ruleChannelSet.size === 0) continue;
      const readChannels = async (startDelivery) => {
        const chRes = await fetch(`${CONVEX_SITE_URL}/relay/channels`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${RELAY_SECRET}`,
            'User-Agent': 'worldmonitor-digest/1.0',
          },
          // Omitting deliveryChannels reads the inventory without beginning
          // another delivery attempt. Both reads enforce suppression.
          body: JSON.stringify({ userId: rule.userId, deliveryChannels: startDelivery ? rule.channels : undefined }),
          signal: AbortSignal.timeout(10000),
        });
        if (!chRes.ok) throw new Error(`Channel lookup HTTP ${chRes.status}`);
        const channels = await chRes.json();
        if (!Array.isArray(channels)) throw new Error('Invalid channel list');
        return channels;
      };
      const lookupStarted = Date.now();
      const channels = await readChannels(true);
      const eligible = ch => ruleChannelSet.has(ch.channelType) && ch.verified;
      const owned = ch => eligible(ch) &&
        (ch.channelType !== 'email' || ch.emailOwnership === 'verified_account') &&
        (ch.channelType !== 'telegram' || ch.telegramOwnership === 'verified_callback');
      const deliverableChannels = channels.filter(owned);
      if (channels.some(ch => ruleChannelSet.has(ch.channelType) && (ch.ownershipMissing || (eligible(ch) && !owned(ch))))) {
        // Legacy rows from before the 2026-09 ownership rollout. The rollout
        // forbids backfilling proof, so the owner must reconnect; this is not
        // a delivery failure. The rule still sends to any owned channel.
        console.warn('[digest] Verified channel missing ownership proof');
        ownershipMissingRules++;
      }
      if (deliverableChannels.length === 0) {
        // A channel linked after the first read belongs to the next tick.
        // Never start a second delivery attempt during this comparison.
        if (channels.length === 0 && (await readChannels(false)).some(ch =>
          owned(ch) && !(ch.linkedAt >= lookupStarted))) {
          throw new Error('Channel lookup omitted a verified destination');
        }
        console.log(`[digest] No deliverable channels for ${rule.userId} — skipping`);
        continue;
      }

      // Sprint 1 / U2 — option (a) canonical send.
      //
      // We are guaranteed to be on the WINNING rule for this user-slot
      // (the canonical-rule filter above dropped every non-winner). So:
      //
      //   - The send pass reads the canonical synthesis the COMPOSE pass
      //     already produced (carried on the briefByUser entry as
      //     `synthesis`). It does NOT re-synthesise. A second
      //     runSynthesisWithFallback call here would diverge from the
      //     compose pass — different `stories` pool, different ctx,
      //     temperature 0.4 — and break the compose↔send parity contract
      //     (the "call site 3" parity regression). See plan
      //     docs/plans/2026-05-14-001-fix-brief-pipeline-parity-grounding-opinion-plan.md
      //     (F1) + Codex review.
      //   - Every channel body — email HTML + plain text + Telegram +
      //     Slack + Discord + webhook — reads from this single synthesis
      //     output. There is no per-rule fan-out, no winner-vs-non-winner
      //     channel divergence, and no separate per-rule magazine URL.
      //   - The magazine URL (briefByUser[userId].magazineUrl) points at
      //     the SAME rule's envelope this synthesis was derived from, so
      //     subscribers experience full email-body ↔ magazine consistency.
      //
      // Reuse briefForUser fetched above (Codex PR #3614 P2 — was a
      // duplicate Map.get on the same key). In the compose-miss
      // fallback path `brief` is undefined → no synthesis to read → no
      // editorial block this tick (the story list still ships); the
      // path is rare and self-healing on the next compose.
      const brief = briefForUser;
      // synthesisLevel is sourced from the compose pass — not recomputed.
      const synthesisLevel = brief?.synthesisLevel ?? 3;
      // Gate: AI_DIGEST_ENABLED + per-rule opt-out + synthesisLevel ∈
      // {1,2}. For L3 (stub) or opt-out, briefSynthesis/briefLead stay
      // null and the channel bodies render no editorial block — exactly
      // today's behaviour. The persisted envelope always carries a
      // `digest.lead` (even the L3 stub), so reading the synthesis from
      // the briefByUser entry (NOT the envelope) is what keeps L3 /
      // opt-out users from getting a fake "Executive Summary".
      // briefSynthesis/briefLead stay canonical English (subject, parity
      // log, webhook); channelSynthesis/channelLead are the localized copies
      // when the brief was localized (l10n PR 3).
      const {
        canonicalSynthesis: briefSynthesis,
        canonicalLead: briefLead,
        channelSynthesis,
        channelLead,
      } = selectDigestChannelContent({
        brief,
        aiDigestEnabled: AI_DIGEST_ENABLED,
        ruleAiDigestEnabled: rule.aiDigestEnabled,
      });

      const deliveryPlan = buildDigestDeliveryPlan({
        briefStories: brief?.envelope?.data?.stories,
        rawStories: stories,
        localizedBriefStories: brief?.localizedEnvelope?.data?.stories,
      });
      const {
        formatterStories,
        canonicalFormatterStories,
        cooldownIterableStories,
        sourceCountByClusterId,
      } = deliveryPlan;

      const localizedLang = brief?.localizedEnvelope?.lang;
      const channelLang = typeof localizedLang === 'string' ? localizedLang : 'en';
      const storyListPlain = formatDigest(formatterStories, nowMs, 'plain', channelLang);
      if (!storyListPlain) continue;

      const magazineUrl = brief?.magazineUrl ?? null;
      const { text, telegramText, slackText, discordText } = buildChannelBodies(
        {
          plain: storyListPlain,
          telegram: formatDigest(formatterStories, nowMs, 'telegram', channelLang),
          slack: formatDigest(formatterStories, nowMs, 'slack', channelLang),
          discord: formatDigest(formatterStories, nowMs, 'discord', channelLang),
        },
        channelLead,
        magazineUrl,
        channelLang,
        deliveryAccess.trialDay,
      );
      // Email gets the FULL structured synthesis (lead + threads +
      // signals) so the editorial block matches the old Brain B
      // multi-paragraph richness — not just the magazine pull-quote.
      // Non-email channels (Telegram/Slack/Discord/webhook) keep the
      // single-string lead since their formats favour brevity. The
      // canonical-synthesis contract still holds: every channel reads
      // from the same generateDigestProse output for this rule.
      //
      // renderDigestEmailHtml also enforces DIGEST_EMAIL_MAX_HTML_BYTES so
      // Gmail never clips the message (its cut-off is ~102KB of HTML). Over
      // the cap it drops the lowest-priority story cards and links to the
      // full brief instead of cutting markup mid-tag.
      const unsubscribeBytes = Math.max(0, ...deliverableChannels
        .filter((ch) => ch.channelType === 'email')
        .map((ch) => Buffer.byteLength(injectUnsubscribeFooterHtml(
          '', unsubscribeUrlFor(ch, 'brief'), briefT(channelLang, 'digest.unsubscribe'),
        ), 'utf8')));
      const { html, truncated: htmlTruncated, bytes: htmlBytes, shownStories } = renderDigestEmailHtml({
        stories: formatterStories,
        nowMs,
        synthesis: channelSynthesis,
        magazineUrl,
        maxBytes: DIGEST_EMAIL_MAX_HTML_BYTES - unsubscribeBytes,
        lang: channelLang,
        trialDay: deliveryAccess.trialDay,
      });
      if (htmlTruncated) {
        console.warn(
          `[digest] email HTML size-capped for ${rule.userId}: `
          + `${shownStories}/${formatterStories.length} stories, ${htmlBytes} bytes`,
        );
      }

      const shortDate = channelLang === 'en'
        ? new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(nowMs))
        : formatBriefDate(channelLang, nowMs, 'short');
      const subject = subjectForBrief({ briefLead, synthesisLevel, shortDate, lang: channelLang });

      // Sprint 1 / U5 — cooldown shadow-mode evaluation (per-cluster,
      // per-channel, BEFORE the channel send). The decision is computed
      // and accumulated; the send loop below is unchanged. Sprint 2 will
      // wire the decision into the send-loop guard. Until then, the
      // accumulator's only consumer is the shadow log line emitted after
      // the send loop completes for this user-rule.
      //
      // Why before the send (not after): the U4 delivered-log writes
      // happen AFTER each channel's send returns true, and we want the
      // cooldown evaluator to see the previous tick's row, not the row
      // we're about to write. Moving the GET to "after send" would race
      // with the writer and turn every re-send into a `conflicts: 1`
      // observation — masking the real cooldown signal we're trying to
      // measure.
      //
      // The evaluator is short-circuited by `mode === 'off'` (decision
      // === null). When that happens we skip the per-cluster GET pipeline
      // entirely — no Upstash traffic, no log line. This makes the
      // operator-side kill switch instant: flip Railway env to 'off',
      // next tick spends zero on cooldown.
      const cooldownDecisions = [];
      const ruleIdComposite = `${rule.variant ?? 'full'}:${rule.lang ?? 'en'}:${rule.sensitivity ?? 'high'}`;
      // Slot string mirrors the brief composer: `issueSlotInTz(nowMs, tz)`.
      // We use the same tz the composer used (rule.digestTimezone, default
      // 'UTC') so the slot naming aligns 1:1 with the brief envelope's
      // magazine URL slot. Operators grepping the shadow log by slot get
      // the same slot string they'd see in `brief:${userId}:${issueSlot}`.
      const cooldownSlot = issueSlotInTz(nowMs, rule.digestTimezone ?? 'UTC');
      if (
        cooldownConfig.mode === 'shadow'
        && Array.isArray(cooldownIterableStories)
        && cooldownIterableStories.length > 0
      ) {
        // Outer loop: one decision per (channel, cluster) tuple. Same
        // shape as the U4 writer's iteration so the shadow log's
        // `total` aligns with the writer's eventual write count under
        // healthy paths. Sequential awaits — same rationale as the U4
        // writer (≤12 clusters × ≤5 channels per user = ≤60 GETs;
        // bursty parallelism would compete with the rest of the cron's
        // Upstash traffic for no measurable latency win).
        //
        // Codex PR #3617 round-4 P2 — iterate cooldownIterableStories
        // (NOT briefEnvelopeStories) so the compose-miss fallback path
        // also gets U5 coverage. See the cooldownIterableStories
        // construction above for the unified-shape rationale.
        // Batch all (channel, cluster) delivered-log lookups for this user
        // into one chunked MGET instead of up to 60 sequential HTTP GETs.
        const cooldownKeys = [];
        for (const ch of deliverableChannels) {
          for (const briefStory of cooldownIterableStories) {
            const clusterId = typeof briefStory?.clusterId === 'string' ? briefStory.clusterId : '';
            if (clusterId) {
              cooldownKeys.push(`digest:sent:v1:${rule.userId}:${ch.channelType}:${ruleIdComposite}:${clusterId}`);
            }
          }
        }
        let prefetchedCooldownRows = null;
        if (typeof prefetchCooldownRowsFailOpen === 'function' && typeof mgetStringsRaw === 'function') {
          prefetchedCooldownRows = await prefetchCooldownRowsFailOpen(
            cooldownKeys,
            mgetStringsRaw,
            { userId: rule.userId, timeoutMs: 5_000, warn: (msg) => console.warn(msg) },
          );
        }

        for (const ch of deliverableChannels) {
          for (const briefStory of cooldownIterableStories) {
            const clusterId = typeof briefStory?.clusterId === 'string' ? briefStory.clusterId : '';
            if (!clusterId) {
              // Same defensive branch as the U4 writer below — a v4
              // envelope MUST carry clusterId. Skip the GET here so we
              // don't construct a malformed key; the U4-side warn will
              // fire on the same iteration when the writer runs.
              continue;
            }
            const key = `digest:sent:v1:${rule.userId}:${ch.channelType}:${ruleIdComposite}:${clusterId}`;
            let lastDeliveredAt = null;
            let lastDeliveredSourceCount = null;
            let lastDeliveredTier = null;
            // Greptile PR #3617 P2 — read prior headline for the
            // EVOLUTION_NEW_FACT bypass. Older v4 rows written before
            // this fix won't carry the field; null is the safe default
            // (the evaluator skips the bypass when either side is null).
            let lastDeliveredHeadline = null;
            try {
              const raw = prefetchedCooldownRows !== null
                ? prefetchedCooldownRows.get(key)
                : await upstashRest('GET', key);
              if (typeof raw === 'string' && raw.length > 0) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') {
                  if (Number.isFinite(parsed.sentAt)) lastDeliveredAt = parsed.sentAt;
                  if (Number.isFinite(parsed.sourceCount)) lastDeliveredSourceCount = parsed.sourceCount;
                  if (typeof parsed.severity === 'string') lastDeliveredTier = parsed.severity;
                  if (typeof parsed.headline === 'string' && parsed.headline.length > 0) {
                    lastDeliveredHeadline = parsed.headline;
                  }
                }
              }
            } catch (err) {
              // GET failed (transient Upstash, JSON parse error). Treat
              // as "no prior delivery" — the safe default in shadow mode
              // is `decision='allow'`, which never affects subsequent
              // sends. A real enforcement path (Sprint 2) will need to
              // decide whether to fail-open or fail-closed here; shadow
              // mode is fail-open by definition.
              console.warn(
                `[digest] U5 cooldown: GET failed for key=${key}: ${err?.message ?? err} — treating as no prior delivery`,
              );
            }
            const sourceDomain = (() => {
              const url = typeof briefStory?.sourceUrl === 'string' ? briefStory.sourceUrl : '';
              if (!url) return '';
              try {
                return new URL(url).hostname.toLowerCase();
              } catch {
                return '';
              }
            })();
            const severity = typeof briefStory?.threatLevel === 'string' ? briefStory.threatLevel : 'unknown';
            // Codex PR #3617 P1 — real source count from the raw clustered
            // story (sources[].length), not the BriefStory.source 0/1 collapse.
            // Falls back to 0 when the cluster doesn't appear in the raw
            // stories Map (defensive — shouldn't happen on the option-(a)
            // canonical-rule path, but a future bug shouldn't crash the cron).
            const currentSourceCount = sourceCountByClusterId.get(clusterId) ?? 0;
            const decision = evaluateCooldown({
              userId: rule.userId,
              slot: cooldownSlot,
              clusterId,
              channel: ch.channelType,
              ruleId: ruleIdComposite,
              type: null, // invoke stub classifier
              severity,
              currentSourceCount,
              currentTier: severity,
              lastDeliveredAt,
              lastDeliveredSourceCount,
              lastDeliveredTier,
              // Greptile PR #3617 P2 — drives EVOLUTION_NEW_FACT bypass.
              lastDeliveredHeadline,
              classifierInputs: {
                sourceDomain,
                headline: typeof briefStory?.headline === 'string' ? briefStory.headline : '',
              },
              options: { mode: cooldownConfig.mode, nowMs },
            });
            // `decision === null` is unreachable here (we guarded on
            // `mode === 'shadow'` at the loop entry) but defensive —
            // protects the shadow logger from a future code path that
            // calls evaluateCooldown with mode='off' inside the shadow
            // branch.
            if (decision !== null) cooldownDecisions.push(decision);
          }
        }
      }

      let anyDelivered = false;
      // Sprint 1 / U4 — per-channel/per-cluster delivered-log accumulator.
      // We aggregate tri-state counts across every (channel, cluster)
      // write for THIS user-rule send so the post-loop log line can
      // report a single summary instead of one line per cluster (with
      // ~12 clusters × ~5 channels that's 60 lines per user otherwise).
      // This sits ALONGSIDE the existing `anyDelivered` write below — the
      // delivered-log keys feed U5's cooldown evaluator (per-cluster
      // grain), the `digest:last-sent:v1:{user}:{variant}` write feeds
      // the cron's isDue gate (per-rule grain). Two separate concerns;
      // both writes happen on success.
      const deliveredLogResults = [];

      // Re-check trial eligibility against wall-clock Date.now() immediately before
      // channel dispatch so a 7-day trial that expired during buildDigest / channel
      // fetch / cooldown reads is never delivered past expiresAt.
      if (!deliveryAccess.isPro) {
        const preDispatchAccess = await getDigestDeliveryAccess(rule.userId, Date.now());
        if (!preDispatchAccess.eligible) {
          console.log(`[digest] Skipping ${rule.userId} — trial expired before dispatch`);
          continue;
        }
      }

      // The cached timestamp selects the content window. Only Redis can
      // confirm that no other worker has sent or claimed this delivery.
      if (!await claimDigestDelivery(lastSentKey, lastSentAt, redisPipeline)) continue;
      await withDeliveryReports(async () => {
        for (const ch of deliverableChannels) {
          let ok = false;
          let attempted = true;
          if (ch.channelType === 'telegram' && ch.chatId) {
            // Phase 8: send the 3-image carousel first (best-effort), then
            // the full text. Caption on the carousel is a short teaser —
            // the long-form story list goes in the text message below so
            // it remains forwardable / quotable on its own.
            if (magazineUrl) {
              const caption = `<b>${escapeDigestText(briefT(channelLang, 'digest.telegramCaption', { date: shortDate }), 'telegram')}</b>\n${escapeDigestText(briefPlural(channelLang, 'digest.threadsOnDesk', formatterStories.length), 'telegram')}`;
              await sendTelegramBriefCarousel(rule.userId, ch.chatId, caption, magazineUrl);
            }
            ok = await sendTelegram(rule.userId, ch.chatId, telegramText, ch);
          } else if (ch.channelType === 'slack' && ch.webhookEnvelope) {
            ok = await sendSlack(rule.userId, ch.webhookEnvelope, slackText, ch);
          } else if (ch.channelType === 'discord' && ch.webhookEnvelope) {
            ok = await sendDiscord(rule.userId, ch.webhookEnvelope, discordText, ch);
          } else if (ch.channelType === 'teams' && ch.webhookEnvelope) {
            // Same stories, lead and brief link as the other channels, as an
            // Adaptive Card (#9215). The card renders its own story list, so it
            // takes formatterStories rather than a formatDigest text target;
            // titles get the same source-suffix strip formatDigest applies.
            ok = await sendTeams(rule.userId, ch.webhookEnvelope, buildTeamsDigestPayload({
              title: storyListPlain.split('\n')[0],
              summary: channelLead,
              stories: formatterStories.map((story) => ({ ...story, title: stripSourceSuffix(story.title) })),
              briefUrl: magazineUrl,
              ...(channelLang === 'en' ? {} : { labels: teamsDigestLabels(channelLang) }),
            }), ch);
          } else if (ch.channelType === 'notion' && ch.tokenEnvelope && ch.notionTargetId) {
            const updateMode = ch.notionWriteMode === 'update_latest_brief';
            ok = await sendNotion(rule.userId, buildNotionDigestDocument({
              title: storyListPlain.split('\n')[0],
              summary: channelLead,
              stories: formatterStories.map((story) => ({ ...story, title: stripSourceSuffix(story.title) })),
              briefUrl: magazineUrl,
              updateMode,
              ...(channelLang === 'en' ? {} : { labels: teamsDigestLabels(channelLang) }),
            }), ch);
          } else if (ch.channelType === 'email' && ch.email) {
            // cooldownSlot is YYYY-MM-DD-HHMM; the hour prefix stays fixed across
            // retries within one scheduled hour.
            ok = await sendEmail(ch.email, subject, text, html, ch, cooldownSlot.slice(0, 13), channelLang);
          } else if (ch.channelType === 'webhook' && ch.webhookEnvelope) {
            // Webhook payload's `summary` field reads the canonical
            // briefLead — same string the email exec block + magazine
            // pull-quote use. Codex Round-1 Medium #6 (channel-scope
            // parity).
            //
            // Codex PR #3617 round-5 P1 — pass formatterStories (NOT raw
            // stories). Pre-fix the webhook serialised the full raw pool
            // (up to DIGEST_MAX_ITEMS=30) while every other channel
            // consumed formatterStories (post-cap, post-filter — what
            // U4/U5 also iterate via cooldownIterableStories). Webhook
            // users were therefore receiving cards that were never
            // shadow-evaluated and never seeded delivered-log rows for
            // future cooldown enforcement. Aligning to formatterStories
            // closes the channel-coverage gap so the webhook payload
            // exactly matches what U4 stamped + U5 evaluated for that
            // (user, rule, tick).
            ok = await sendWebhook(rule.userId, ch.webhookEnvelope, canonicalFormatterStories, briefLead, ch.webhookSecret, ch);
          } else {
            attempted = false;
          }
          if (attempted && ok !== null) {
            const outcome = channelOutcomes.get(ch.channelType) ?? { delivered: new Set(), refused: new Set() };
            (ok ? outcome.delivered : outcome.refused).add(rule.userId);
            channelOutcomes.set(ch.channelType, outcome);
          }
          if (ok) {
            anyDelivered = true;
            // The delivery plan is bounded by the digest pool (DIGEST_MAX_ITEMS).
            // Flush only this successful channel, including compose-miss stories.
            if (Array.isArray(cooldownIterableStories) && cooldownIterableStories.length > 0) {
              const commands = [];
              for (const briefStory of cooldownIterableStories) {
                const clusterId = typeof briefStory?.clusterId === 'string'
                  ? briefStory.clusterId
                  : '';
                if (!clusterId) {
                  // Defensive: a v4 envelope MUST carry clusterId per
                  // assertBriefEnvelope. Under compose-miss, clusterId is
                  // derived from raw mergedHashes[0]/hash — always present
                  // for valid raw stories. Skip the write on missing
                  // clusterId either way (malformed key would throw).
                  console.warn(
                    `[digest] U4 delivered-log: brief story missing clusterId — ` +
                      `user=${rule.userId} channel=${ch.channelType} headline=${JSON.stringify(briefStory?.headline ?? '<missing>')}. ` +
                      `Skipping log write for this cluster.`,
                  );
                  continue;
                }
                try {
                  commands.push(buildDeliveredCommand({
                    userId: rule.userId,
                    channel: ch.channelType,
                    ruleId: ruleIdComposite,
                    clusterId,
                    sentAt: nowMs,
                    sourceCount: sourceCountByClusterId.get(clusterId) ?? 0,
                    severity: briefStory.threatLevel,
                    headline: briefStory.headline,
                  }));
                } catch (err) {
                  console.warn(
                    `[digest] U4 delivered-log: invalid entry for ` +
                      `user=${rule.userId} channel=${ch.channelType} clusterId=${clusterId}: ${err?.message ?? err}`,
                  );
                  deliveredLogResults.push({ written: 0, conflicts: 0, errors: 1 });
                }
              }
              const results = await writeDeliveredCommands(commands);
              deliveredLogResults.push(...results);
            }
          }
        }
      });
      // Report all attempted cooldown writes for this user and rule.
      if (deliveredLogResults.length > 0) {
        const aggregate = aggregateDeliveredResults(deliveredLogResults);
        const logFn = aggregate.errors > 0 ? console.warn : console.log;
        logFn(
          `[digest] U4 delivered-log user=${rule.userId} ` +
            `rule=${ruleIdComposite} ` +
            `written=${aggregate.written} conflicts=${aggregate.conflicts} errors=${aggregate.errors} ` +
            `total=${deliveredLogResults.length}`,
        );
      }

      // Sprint 1 / U5 — shadow-mode cooldown summary line. ONE line per
      // user-rule send (not per cluster, not per channel) so a busy cron
      // doesn't flood Sentry. Skipped entirely when no decisions were
      // accumulated (mode='off' OR no brief envelope OR all clusters
      // missing clusterId). The logger promotes to console.warn when
      // any decision had `classificationMissing: true` — that's real
      // signal for Sprint 3's classifier work.
      //
      // The line is independent of `anyDelivered` — we want the would-
      // have-suppressed counter even on no-channel-success ticks (those
      // are the operator-visible cases where shadow telemetry matters
      // most: "we'd have suppressed even MORE if the send had succeeded").
      emitCooldownShadowLog({
        userId: rule.userId,
        ruleId: ruleIdComposite,
        slot: cooldownSlot,
        decisions: cooldownDecisions,
      });

      if (anyDelivered) {
        await upstashRest(
          'SET', lastSentKey, JSON.stringify({ sentAt: nowMs }), 'EX', '691200', // 8 days
        );
        if (typeof runLastSentCache !== 'undefined') {
          runLastSentCache.set(lastSentKey, nowMs);
        }
        sentCount++;
        // Story count reports the formatter-shape length (post-cap,
        // post-filter slice) — what the user actually received in their
        // digest. Pre-U7-fix this read `stories.length` (raw 30 from
        // buildDigest), which over-counted by up to ~18 vs the cards
        // the user saw.
        console.log(
          `[digest] Sent ${formatterStories.length} stories to ${rule.userId} (${rule.variant}, ${rule.digestMode})`,
        );
        // Parity observability. Gated on AI_DIGEST_ENABLED + per-rule
        // aiDigestEnabled — without this guard, opt-out users (briefLead
        // is intentionally null) trigger PARITY REGRESSION every tick
        // (null !== '<envelope stub lead>'), flooding Sentry with
        // false positives. Greptile P1 on PR #3396.
        //
        // Sprint 1 / U2 — option (a) made `winner_match=true` the
        // UNIVERSAL invariant: the canonical-rule filter at the top of
        // the loop ensures every send is the user's winning rule for
        // this slot. Two consequences:
        //
        // 1. `winner_match=false` was previously "expected divergence
        //    for a non-winner rule send"; under option (a) it can ONLY
        //    indicate a bug — most likely briefByUser missing the user
        //    OR chosenVariant drifting between compose and send. Treat
        //    as a hard alarm, not a periodic mismatch warning.
        // 2. `channels_equal=false` while `winner_match=true` retains
        //    its pre-U2 meaning — canonical-synthesis cache row drift.
        //    Same PARITY REGRESSION alarm semantics.
        //
        // Both alarms warn on the same console.warn channel so Sentry's
        // console-breadcrumb hook surfaces them without explicit
        // captureMessage calls.
        if (AI_DIGEST_ENABLED && rule.aiDigestEnabled !== false && !brief) {
          // Compose-miss path: `briefByUser` had no entry for this user,
          // so the canonical-rule filter was skipped and this rule fell
          // through to the legacy per-rule send (see the compose-miss
          // branch above). There is NO canonical envelope to compare
          // against — `brief` is undefined — so winner_match and
          // channels_equal are both n/a. winnerVariant would be '' here,
          // which would make winner_match=false and trip a FALSE
          // PARITY REGRESSION every compose-miss tick. The compose-miss
          // itself is already logged separately (`[digest] compose-miss
          // user=…`), so emit an informational parity line and skip both
          // alarms. Plan 2026-05-14-001 F1, Phase 1 step 5.
          console.log(
            `[digest] brief lead parity user=${rule.userId} ` +
              `rule=${rule.variant ?? 'full'}:${rule.sensitivity ?? 'high'}:${rule.lang ?? 'en'} ` +
              `winner_match=n/a ` +
              `synthesis_level=${synthesisLevel} ` +
              `exec_len=${(briefLead ?? '').length} ` +
              `brief_lead_len=0 ` +
              `channels_equal=n/a ` +
              `public_lead_len=0 ` +
              `reason=compose-miss`,
          );
        } else if (AI_DIGEST_ENABLED && rule.aiDigestEnabled !== false) {
          const envLead = brief?.envelope?.data?.digest?.lead ?? '';
          const winnerVariant = brief?.chosenVariant ?? '';
          const winnerMatch = winnerVariant === (rule.variant ?? 'full');
          // channels_equal is `n/a` when there is no channel synthesis
          // (L3 stub, aiDigest opt-out, or — defensively — compose-miss):
          // briefLead is intentionally null and there is nothing to
          // compare. The persisted envelope ALWAYS carries a
          // `digest.lead` (the L3 stub included), so comparing null
          // against it would emit a misleading `channels_equal=false`
          // and, pre-fix, a false PARITY REGRESSION every tick for
          // every L3 / opt-out user. See plan
          // docs/plans/2026-05-14-001-fix-brief-pipeline-parity-grounding-opinion-plan.md
          // (F1, Phase 1 step 5).
          const hasChannelSynthesis = briefLead != null;
          const channelsEqual = hasChannelSynthesis ? (briefLead === envLead) : 'n/a';
          const publicLead = brief?.envelope?.data?.digest?.publicLead ?? '';
          console.log(
            `[digest] brief lead parity user=${rule.userId} ` +
              `rule=${rule.variant ?? 'full'}:${rule.sensitivity ?? 'high'}:${rule.lang ?? 'en'} ` +
              `winner_match=${winnerMatch} ` +
              `synthesis_level=${synthesisLevel} ` +
              `exec_len=${(briefLead ?? '').length} ` +
              `brief_lead_len=${envLead.length} ` +
              `channels_equal=${channelsEqual} ` +
              `public_lead_len=${publicLead.length}`,
          );
          if (!winnerMatch) {
            // This branch is reached ONLY when `brief` exists (the
            // compose-miss case is handled in the `!brief` branch
            // above with winner_match=n/a). Under option (a) it is
            // unreachable in practice — the canonical-rule filter at
            // the top of the loop drops every non-winner rule before
            // this point. If we ever see it in production with a
            // present `brief`, the canonical-rule filter has been
            // bypassed OR briefByUser/chosenVariant drifted between
            // compose and send. Hard alarm.
            console.warn(
              `[digest] PARITY REGRESSION user=${rule.userId} — winner_match=false under option (a). ` +
                `Expected: winner_variant=${winnerVariant || '<missing>'} === rule_variant=${rule.variant ?? 'full'}. ` +
                `Investigate: canonical-rule filter bypass OR compose↔send chosenVariant drift.`,
            );
          } else if (hasChannelSynthesis && channelsEqual === false) {
            // Channel lead != envelope lead while a channel synthesis
            // exists — a real contract break. After the Phase-1 parity
            // fix the send pass reads the SAME synthesis object the
            // compose pass spliced into the envelope, so for L1/L2 this
            // is now unreachable UNLESS envelope.data.digest.lead was
            // mutated after compose (e.g. a stray enrichment path
            // re-running digest prose). If this fires, that invariant
            // broke — investigate post-compose envelope mutation.
            console.warn(
              `[digest] PARITY REGRESSION user=${rule.userId} — winner-rule channel lead != envelope lead. ` +
                `Post-Phase-1 the send pass reads the compose-pass synthesis directly; ` +
                `a mismatch means envelope.data.digest.lead was mutated after compose.`,
            );
          }
        }
      }
    } catch (err) {
      // One user's failure (a transient Upstash or embedding timeout) must
      // not end the tick for every user after it. last-sent was not
      // written, so the rule is retried on the next tick while still due.
      sendFailed++;
      // Log the error object, as main().catch did, so its stack survives.
      console.warn(`[digest] send failed user=${rule?.userId} variant=${rule?.variant}:`, err);
    }
  }

  console.log(`[digest] Cron run complete: ${sentCount} digest(s) sent`);

  // Heartbeat for the send phase (#11970). The default-brief pass below runs
  // for up to BRIEF_ONLY_COMPOSE_BUDGET_MS, and a deploy that stopped the
  // container during it left no heartbeat for a run that had already
  // delivered every digest. The writes at the end of the run replace this one.
  const channelOutages = [...channelOutcomes]
    .filter(([, outcome]) => outcome.delivered.size === 0 && outcome.refused.size >= CHANNEL_OUTAGE_MIN_USERS)
    .map(([channelType]) => channelType)
    .sort();
  if (channelOutages.length > 0) {
    console.warn(`[digest] channel outage: every attempted send refused for ${channelOutages.join(', ')}`);
  }
  const sendErrors = [
    ...(sendFailed > 0 ? [`send_failed:${sendFailed}:sent:${sentCount}`] : []),
    ...(channelOutages.length > 0 ? [`channel_outage:${channelOutages.join(',')}`] : []),
  ];
  if (ownershipMissingRules > 0) {
    console.warn(`[digest] ${ownershipMissingRules} rule(s) named a verified channel without ownership proof; the owner must reconnect it`);
  }
  const sendPhaseRun = sendErrors.length > 0
    ? { startedAtMs: nowMs, status: 'error', sentCount, errorReason: sendErrors.join(';'), ownershipMissingRules }
    : { startedAtMs: nowMs, sentCount, ownershipMissingRules };
  await writeDigestLastRunMeta(sendPhaseRun);

  // Default-brief pass: in-app briefs for paid users without a digest rule.
  // Runs after deliveries so it never delays a scheduled digest, and under a
  // time budget so a cold start (every user needs a fresh synthesis) cannot
  // push the run past the next tick. Users are taken stalest first, so whoever
  // the budget skips is first on the next tick. Its compose results count
  // toward the failure gate below.
  if (briefOnlyRules.length) {
    console.log(`[digest] brief: ${briefOnlyRules.length} paid users without a digest rule get a default in-app brief`);
    const composedAtByUser = await fetchBriefComposeTimes(briefOnlyRules.map((r) => r.userId));
    const briefOnly = await composeBriefsForRun(orderBriefOnlyRulesByStaleness(briefOnlyRules, composedAtByUser), nowMs, {
      deadlineMs: Date.now() + BRIEF_ONLY_COMPOSE_BUDGET_MS,
      ...composeOptions,
    });
    composeSuccess += briefOnly.composeSuccess;
    composeFailed += briefOnly.composeFailed;
  }

  // Targeted Discovery Drop pass (PR3): stays inert while DISCOVERY_DROPS_ENABLED
  // is unset/false until PR1 shadow validation satisfies SC1 and SC2.
  try {
    const dropResult = await runDiscoveryDropsPass({
      resend,
      from: RESEND_FROM,
      convexSiteUrl: CONVEX_SITE_URL,
      onlyUserId: onlyUserFilter.kind === 'active' ? onlyUserFilter.userId : null,
      env: process.env,
    });
    if (dropResult.enabled) {
      console.log(`[digest] discovery-drops: sent=${dropResult.sent} failed=${dropResult.failed} skipped=${JSON.stringify(dropResult.skipped)}`);
    }
  } catch (err) {
    console.warn('[digest] discovery-drops pass failed:', err instanceof Error ? err.message : String(err));
  }

  // Brief-compose failure gate. Runs at the very end so a compose-
  // layer outage (Upstash blip, insights key stale, signing secret
  // missing) never blocks digest delivery to users — but Railway
  // still flips the run red so ops see the signal. Denominator is
  // attempted writes (shouldExitNonZero enforces this).
  if (shouldExitOnBriefFailures({ success: composeSuccess, failed: composeFailed })) {
    console.warn(
      `[digest] brief: exiting non-zero — compose_failed=${composeFailed} compose_success=${composeSuccess} crossed the threshold`,
    );
    await writeDigestLastRunMeta({
      startedAtMs: nowMs,
      status: 'error',
      sentCount,
      errorReason: [...sendErrors, `brief_compose_failed:${composeFailed}:success:${composeSuccess}`].join(';'),
      ownershipMissingRules,
    });
    // process.exit does not drain in-flight promises — flush fire-and-forget
    // llm_call telemetry first (bounded by the 1.5s fetch timeout).
    await flushPendingLlmEvents();
    process.exit(1);
  }

  // Per-rule send failures. A partial failure is recorded as a SEED_ERROR
  // heartbeat but keeps the run green, since the failed rules are retried
  // on the next tick. A tick where no send succeeded still exits non-zero,
  // so an Upstash, relay or channel-provider outage keeps Railway red.
  if (sendErrors.length > 0) {
    await writeDigestLastRunMeta(sendPhaseRun);
    if (sentCount === 0) {
      console.warn(`[digest] send: exiting non-zero — nothing sent (${sendPhaseRun.errorReason})`);
      await flushPendingLlmEvents();
      process.exit(1);
    }
    return;
  }

  await writeDigestLastRunMeta({ startedAtMs: nowMs, sentCount, ownershipMissingRules });
}

main().catch(async (err) => {
  const finishedAtMs = Date.now();
  console.error('[digest] Fatal:', err);
  await writeDigestLastRunMeta({
    startedAtMs: digestRunStartedAtMs ?? finishedAtMs,
    finishedAtMs,
    status: 'error',
    errorReason: `fatal:${err?.message ?? err}`,
  });
  await flushPendingLlmEvents();
  process.exit(1);
});
