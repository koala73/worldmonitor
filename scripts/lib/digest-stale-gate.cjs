'use strict';

const crypto = require('node:crypto');
const { gateRelayStoryLink } = require('./publisher-link-relay-gate.cjs');
const NEWS_CATALOG = require('../shared/news-catalog.json');
const { headlineInOtherLanguage } = require('./headline-language.cjs');

// 7-day retention + 1-day buffer matching shadow:score-log:v5 so the 36-hour-
// settled pre-classifier loss audit (#11492) sees every alert-pool headline
// the relay classified even after its 24h `:pool:<variant>` cache key expires.
const POOL_CLASSIFIED_KEY_PREFIX = 'shadow:alert-pool-classified:v1:';
const POOL_CLASSIFIED_TTL_SECONDS = 8 * 86_400;

function poolClassifiedDayKey(msOrDay) {
  const day = typeof msOrDay === 'string' ? msOrDay : new Date(msOrDay).toISOString().slice(0, 10);
  return `${POOL_CLASSIFIED_KEY_PREFIX}${day}`;
}

function poolClassifiedField(title) {
  return crypto.createHash('sha256').update(String(title)).digest('hex').slice(0, 16);
}

// The relay classifies the English digest, which also carries local-language
// outlets (fetchInAllLanguages). Their headlines are labelled for the
// dashboard but must not alert: subscribers got each story once per language.
// A Google News query in English returns English headlines whatever `lang`
// routes the feed to, so those keep alerting. `headlineLang` names the
// language of an outlet kept untagged so the English dashboard shows it.
const OTHER_LANGUAGE_FEEDS = (() => {
  const english = new Set();
  const other = new Set();
  const inEnglish = feed => feed.headlineLang
    ? feed.headlineLang === 'en'
    : !feed.lang || feed.lang === 'en' || /^https:\/\/news\.google\.com\/.*[?&]hl=en\b/.test(feed.url);
  for (const feed of NEWS_CATALOG.feeds) (inEnglish(feed) ? english : other).add(feed.name);
  return new Set([...other].filter(name => !english.has(name)));
})();

/**
 * True for a candidate that must not alert: the feed is tagged with another
 * language or the headline reads as one. The pre-classifier loss audit
 * (scripts/audit-alert-preclassifier-loss.mjs) applies the same rule.
 * @param {string} source the feed name the digest stamps on its items
 * @param {string} title
 */
function isOtherLanguageCandidate(source, title) {
  return OTHER_LANGUAGE_FEEDS.has(source) || headlineInOtherLanguage(title);
}

// #7084: should the relay's digest-derived candidates participate in this
// classification pass?
//
// A stale replay carries RSS content that already went through the pass when
// it was served fresh — its titles were classified and any qualifying
// rss_alert already published. Re-running those candidates can re-emit alerts
// for hours-old events (the 45-minute relay recency gate bounds but does not
// close this for young replays). Fresh X candidates are independent inputs and
// must remain eligible during the same pass.
//
// Lives in scripts/lib rather than inline in ais-relay.cjs for the same
// reason as x-poll-cycle.cjs: the relay file boots on import, so anything
// only reachable there can only ever get regex-on-source "coverage" — see
// the comment above createXPollCycle for what that shipped.
function isStaleDigestReplay(digest) {
  return digest?.coverage?.servedStale === true;
}

// #8398: a relay-emitted rss_alert must not carry a link that leaves the
// item's publisher. The digest makes that check at ingest, where it knows the
// feed (its registered host, its catalog linkHosts, the curated family
// domains, a trusted aggregator's origin), and stamps `linkVerified: true` on
// each item whose link passed. The relay trusts that stamp.
//
// The stamp is computed by the digest server and never read from the feed, so
// an RSS item cannot set it. Only the literal boolean counts, and the link
// must still be http(s).
//
// An item without the stamp goes through the relay's own family table
// (publisher-link-relay-gate.cjs), which fails closed for any publisher it
// does not list. That covers a digest or cached feed row built before the
// stamp shipped, and a relay deployed ahead of the API. The table only sees
// the feed label, so on its own it blanked the link of every publisher
// outside its hand-kept list.
function isHttpLink(link) {
  return /^https?:\/\//i.test(link);
}

function candidateLinkFor(item, resolveFamily) {
  const link = typeof item?.link === 'string' ? item.link : '';
  if (!link) return '';
  if (item.linkVerified === true) return isHttpLink(link) ? link : '';
  const source = typeof item?.source === 'string' ? item.source : '';
  let family = '';
  try {
    family = typeof resolveFamily === 'function' ? resolveFamily(source) : source;
  } catch {
    family = '';
  }
  if (typeof family !== 'string' || family.length === 0) return '';
  return gateRelayStoryLink(link, family);
}

// firstSeen may extend recency for re-headlined live blogs and SWR-delayed
// feeds, but never for multi-day backlog items from newly added, recovered,
// or newly rescued feeds (which have no prior story:track row and get
// firstSeen = now on their first clean read).
const FIRST_SEEN_RECENCY_MAX_PUBLISHED_AGE_MS = 24 * 60 * 60 * 1000;

function effectiveCandidateRecencyAt(publishedAt, firstSeen, now = Date.now()) {
  const pub = Number(publishedAt);
  const hasPub = Number.isFinite(pub) && pub > 0;
  const seen = Number(firstSeen);
  const hasSeen = Number.isFinite(seen) && seen > 0;
  if (!hasSeen) return hasPub ? pub : 0;
  if (!hasPub) return Math.min(seen, now);
  if (now - pub > FIRST_SEEN_RECENCY_MAX_PUBLISHED_AGE_MS) return pub;
  return Math.max(pub, Math.min(seen, now));
}

// `poolItems` are fresh items the digest's category cap kept off the
// dashboard (#10978). They follow the served items, so a title in both keeps
// the served copy and its story tracking. Pool candidates carry `fromPool`.
function buildClassifyCandidateMap(digest, xCandidates, variant, now, recencyMs, resolveFamily, poolItems = []) {
  const candidates = new Map();
  const oldestAllowedAt = now - recencyMs;

  if (!isStaleDigestReplay(digest) && digest?.categories) {
    // Spread, so a bucket whose items are not a list still throws.
    const served = Object.values(digest.categories).flatMap(bucket => [...(bucket?.items ?? [])]);
    const pool = Array.isArray(poolItems) ? poolItems : [];
    for (const [index, item] of [...served, ...pool].entries()) {
      if (!item?.title) continue;
      const rawPublishedAt = Number(item.publishedAt);
      const hasPublishedAt = Number.isFinite(rawPublishedAt) && rawPublishedAt > 0;
      const firstSeen = item.storyMeta?.firstSeen > 0 ? Math.min(Number(item.storyMeta.firstSeen), now) : 0;
      const recencyAt = effectiveCandidateRecencyAt(hasPublishedAt ? rawPublishedAt : 0, firstSeen, now);
      if (recencyAt > 0 && recencyAt < oldestAllowedAt) continue;
      // A copy that can alert replaces one that cannot, and a freshly published
      // copy replaces one admitted only via firstSeen so a stale duplicate
      // cannot hide a newer copy from the relay recency gate. A served headline
      // stays served, so it keeps its label key and its place in the summary.
      // The feed tag can be missing or wrong, and a wire feed mixes languages.
      const otherLanguage = isOtherLanguageCandidate(item.source, item.title);
      const prior = candidates.get(item.title);
      const priorAdmittedOnlyByFirstSeen = Boolean(prior && prior.publishedAt > 0 && prior.publishedAt < oldestAllowedAt);
      const publishedInWindow = !hasPublishedAt || rawPublishedAt >= oldestAllowedAt;
      const replacesLanguage = Boolean(prior?.otherLanguage && !otherLanguage);
      const replacesFirstSeenOnly = priorAdmittedOnlyByFirstSeen && publishedInWindow && (!otherLanguage || Boolean(prior?.otherLanguage));
      if (!prior || replacesLanguage || replacesFirstSeenOnly) {
        const effectiveFirstSeen = Math.max(firstSeen, prior?.firstSeen ?? 0);
        candidates.set(item.title, {
          // #10977: score on the publisher a topic feed carries, not the feed.
          source: item.originPublisher || item.source || variant,
          // The tier key can name another edition of the publisher ("BBC
          // Middle East" for a BBC Hausa story). The alert shows the name the
          // aggregator gave, as the dashboard does.
          sourceLabel: (item.originPublisher && item.publisherName) || item.originPublisher || item.source || variant,
          publishedAt: Math.min(item.publishedAt ?? now, now),
          corroborationCount: item.corroborationCount ?? 1,
          // #8398: relay-emitted rss_alert events must not carry a link
          // outside the item's registered publisher set. An unverified
          // link is blanked; the title still classifies and alerts.
          link: candidateLinkFor(item, resolveFamily),
          ...(effectiveFirstSeen > 0 ? { firstSeen: effectiveFirstSeen } : {}),
          ...((prior ? prior.fromPool : index >= served.length) ? { fromPool: true } : {}),
          ...(otherLanguage ? { otherLanguage: true } : {}),
        });
      }
    }
  }

  for (const candidate of xCandidates) {
    if (!candidates.has(candidate.title)) {
      candidates.set(candidate.title, {
        source: candidate.source,
        publishedAt: candidate.publishedAt,
        corroborationCount: candidate.corroborationCount,
        link: candidate.link,
        // No digest build behind it. A title in both inputs keeps the digest
        // candidate above, and with it the build stage of the latency log.
        fromX: true,
      });
    }
  }

  return candidates;
}

// #13302: served headlines older than the relay's recency gate are still on
// the dashboard for up to 96 h. Label them from the same cache so the badge is
// the model's, not the keyword level, but display-only: they never alert and
// stay out of the country threat summary.
function buildDisplayLabelCandidateMap(digest, variant, now, recencyMs, resolveFamily) {
  const candidates = new Map();
  if (isStaleDigestReplay(digest) || !digest?.categories) return candidates;
  const oldestAllowedAt = now - recencyMs;
  const served = Object.values(digest.categories).flatMap(bucket => [...(bucket?.items ?? [])]);
  for (const item of served) {
    if (!item?.title) continue;
    // enrichWithAiCache ignores a label on a headline the LLM already set or a
    // keyword match at confidence 0.9+, so asking for one would be wasted.
    if (item.threat?.source === 'llm' || (Number(item.threat?.confidence) >= 0.9)) continue;
    const rawPublishedAt = Number(item.publishedAt);
    const hasPublishedAt = Number.isFinite(rawPublishedAt) && rawPublishedAt > 0;
    const firstSeen = item.storyMeta?.firstSeen > 0 ? Math.min(Number(item.storyMeta.firstSeen), now) : 0;
    const recencyAt = effectiveCandidateRecencyAt(hasPublishedAt ? rawPublishedAt : 0, firstSeen, now);
    if (!(recencyAt > 0 && recencyAt < oldestAllowedAt)) continue;
    const prior = candidates.get(item.title);
    if (prior && prior.publishedAt >= Math.min(item.publishedAt ?? now, now)) continue;
    candidates.set(item.title, {
      source: item.originPublisher || item.source || variant,
      sourceLabel: (item.originPublisher && item.publisherName) || item.originPublisher || item.source || variant,
      publishedAt: Math.min(item.publishedAt ?? now, now),
      corroborationCount: item.corroborationCount ?? 1,
      link: candidateLinkFor(item, resolveFamily),
      ...(firstSeen > 0 ? { firstSeen } : {}),
      displayOnly: true,
    });
  }
  return candidates;
}

module.exports = {
  buildClassifyCandidateMap,
  buildDisplayLabelCandidateMap,
  effectiveCandidateRecencyAt,
  FIRST_SEEN_RECENCY_MAX_PUBLISHED_AGE_MS,
  isStaleDigestReplay,
  candidateLinkFor,
  isOtherLanguageCandidate,
  POOL_CLASSIFIED_KEY_PREFIX,
  POOL_CLASSIFIED_TTL_SECONDS,
  poolClassifiedDayKey,
  poolClassifiedField,
};
