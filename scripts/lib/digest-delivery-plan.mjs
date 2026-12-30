/**
 * Build the single story plan consumed by every digest delivery surface.
 *
 * A successful brief compose makes the envelope's capped, filtered stories
 * canonical. When compose misses, delivery falls back to the raw digest pool,
 * normalized to the fields used by cooldown evaluation and delivered-log
 * writes. Source counts always come from the raw clustered pool because a
 * BriefStory retains only its primary source.
 */

import { countPublisherFamilies } from '../shared/publisher-families.js';

function clusterIdForRawStory(story) {
  if (Array.isArray(story?.mergedHashes)
    && story.mergedHashes.length > 0
    && typeof story.mergedHashes[0] === 'string') {
    return story.mergedHashes[0];
  }
  return typeof story?.hash === 'string' ? story.hash : '';
}

function briefStoriesToFormatterShape(briefStories, corroborationByClusterId) {
  return briefStories.map((story) => ({
    title: typeof story?.headline === 'string' ? story.headline : '',
    severity: typeof story?.threatLevel === 'string' ? story.threatLevel : 'high',
    sources: typeof story?.source === 'string' && story.source.length > 0 ? [story.source] : [],
    link: typeof story?.sourceUrl === 'string' ? story.sourceUrl : '',
    description: typeof story?.description === 'string' ? story.description : '',
    phase: 'sustained',
    // Formatters do not render this field, but downstream card identity does.
    hash: typeof story?.clusterId === 'string' ? story.clusterId : '',
    // Set on a story a localized brief had to leave in English.
    ...(story?.lang === 'en' ? { lang: 'en' } : {}),
    // #9213: a BriefStory does not carry the verdict; its raw story does.
    ...(corroborationByClusterId.get(story?.clusterId) ? { corroboration: corroborationByClusterId.get(story.clusterId) } : {}),
  }));
}

function corroborationsByClusterId(rawStories) {
  const byClusterId = new Map();
  for (const story of rawStories) {
    const clusterId = clusterIdForRawStory(story);
    if (clusterId && story?.corroboration && !byClusterId.has(clusterId)) byClusterId.set(clusterId, story.corroboration);
  }
  return byClusterId;
}

function normalizeRawStoryForCooldown(story) {
  const sources = Array.isArray(story?.sources) ? story.sources : [];
  return {
    clusterId: clusterIdForRawStory(story),
    threatLevel: typeof story?.severity === 'string' ? story.severity : 'unknown',
    source: typeof sources[0] === 'string' ? sources[0] : '',
    sourceUrl: typeof story?.link === 'string' ? story.link : '',
    headline: typeof story?.title === 'string' ? story.title : '',
  };
}

function sourceCountsByClusterId(rawStories) {
  const sourceCountByClusterId = new Map();
  for (const story of rawStories) {
    const clusterId = clusterIdForRawStory(story);
    if (!clusterId || sourceCountByClusterId.has(clusterId)) continue;
    // #6428: this count drives the cooldown bypass below, so counting feed
    // LABELS let one newsroom's own editions buy a story past the quiet
    // period. Publishers is the only reading that means "more sources picked
    // this up".
    sourceCountByClusterId.set(clusterId, countPublisherFamilies(story?.sources));
  }
  return sourceCountByClusterId;
}

export function buildDigestDeliveryPlan({ briefStories, rawStories, localizedBriefStories }) {
  const raw = Array.isArray(rawStories) ? rawStories : [];
  const hasBriefStories = Array.isArray(briefStories) && briefStories.length > 0;
  const corroborations = hasBriefStories ? corroborationsByClusterId(raw) : null;
  const canonicalFormatterStories = hasBriefStories
    ? briefStoriesToFormatterShape(briefStories, corroborations)
    : raw;
  // Localized stories only drive channel bodies; cooldown, the delivered log
  // and the webhook keep the canonical English copies.
  const useLocalized = hasBriefStories
    && Array.isArray(localizedBriefStories)
    && localizedBriefStories.length === briefStories.length;

  return {
    formatterStories: useLocalized
      ? briefStoriesToFormatterShape(localizedBriefStories, corroborations)
      : canonicalFormatterStories,
    canonicalFormatterStories,
    cooldownIterableStories: hasBriefStories
      ? briefStories
      : raw.map(normalizeRawStoryForCooldown),
    sourceCountByClusterId: sourceCountsByClusterId(raw),
  };
}
