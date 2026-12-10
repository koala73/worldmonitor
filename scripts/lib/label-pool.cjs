'use strict';

// #12282: labels the headlines a non-English digest build lists in its label
// pool (labelPoolItems in server/worldmonitor/news/v1/list-feed-digest.ts).
// The relay's classify pass otherwise reads only English digests, so a local
// outlet's headline in its own edition kept the English keyword verdict and
// never cleared the category cap. Labels go under a language-scoped key that
// only that edition reads. They never alert and never enter the threat summary.
//
// Lives here rather than in ais-relay.cjs, which boots on import, so the pass
// runs in tests.

const NEWS_CATALOG = require('../shared/news-catalog.json');
const { isOtherLanguageCandidate } = require('./digest-stale-gate.cjs');

// Every language a catalog feed's headlines come in, other than English.
const LABEL_POOL_LANGUAGES = [...new Set(
  NEWS_CATALOG.feeds.map(feed => feed.headlineLang || feed.lang).filter(lang => lang && lang !== 'en'),
)].sort();

// A pool is rewritten on every build and kept 30 minutes.
const LABEL_POOL_MAX_AGE_MS = 30 * 60 * 1000;
const LABEL_POOL_WINDOW_MS = 12 * 60 * 60 * 1000;
// Two model calls per edition per pass, shared by its languages.
const LABEL_POOL_MAX_TITLES_PER_PASS = 100;
// Pools list only titles their edition has no label for yet, so a pass reads
// the head of each in turn; the next pass reaches the rest.
const LABEL_POOL_SCAN_MAX = 4 * LABEL_POOL_MAX_TITLES_PER_PASS;

function labelPoolKey(variant, lang) {
  return `news:label-pool:v1:${variant}:${lang}`;
}

function labelPoolClassifyKey(classifyKey, lang) {
  return `${classifyKey}:lang:${lang}`;
}

function parsePool(raw) {
  if (raw == null) return null;
  try {
    const pool = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return pool && typeof pool === 'object' && Array.isArray(pool.items) ? pool : null;
  } catch {
    return null;
  }
}

// One title per pool in turn, each pool in its own priority order, so one
// busy language cannot spend the pass. Only headlines the relay itself judges
// to be in another language: an English headline gets its label, and any
// alert, from the English pass.
function selectLabelPoolTitles(pools, now) {
  const queues = [];
  for (const { lang, pool } of pools) {
    if (!pool || !(Number(pool.generatedAt) >= now - LABEL_POOL_MAX_AGE_MS)) continue;
    const seen = new Set();
    const titles = [];
    for (const item of pool.items) {
      const title = typeof item?.title === 'string' ? item.title.trim() : '';
      if (!title || seen.has(title)) continue;
      if (!(Number(item.publishedAt) >= now - LABEL_POOL_WINDOW_MS)) continue;
      if (!isOtherLanguageCandidate(item.source, title)) continue;
      seen.add(title);
      titles.push({ lang, title });
    }
    if (titles.length) queues.push(titles);
  }
  const picks = [];
  for (let i = 0; queues.some(queue => i < queue.length); i++) {
    for (const queue of queues) if (i < queue.length) picks.push(queue[i]);
  }
  return picks;
}

/**
 * One edition's pass. Reads every language's pool in one MGET, skips titles
 * that already have a shared or scoped label (or a recent skip marker), and
 * asks the model for at most LABEL_POOL_MAX_TITLES_PER_PASS of the rest.
 */
async function labelLanguagePools(variant, deps) {
  const { mget, classify, isValidLabel, set, setNx, classifyKey, batchSize, cacheTtl, skipTtl, now = Date.now() } = deps;
  const stats = { pooled: 0, asked: 0, labelled: 0, skipped: 0 };
  const rows = await mget(LABEL_POOL_LANGUAGES.map(lang => labelPoolKey(variant, lang)));
  if (!Array.isArray(rows)) return stats;
  const picks = selectLabelPoolTitles(LABEL_POOL_LANGUAGES.map((lang, i) => ({ lang, pool: parsePool(rows[i]) })), now)
    .slice(0, LABEL_POOL_SCAN_MAX);
  stats.pooled = picks.length;
  if (!picks.length) return stats;

  const keyed = picks.map(pick => {
    const shared = classifyKey(pick.title);
    return { ...pick, shared, scoped: labelPoolClassifyKey(shared, pick.lang) };
  });
  const existing = await mget(keyed.flatMap(pick => [pick.shared, pick.scoped]));
  if (!Array.isArray(existing)) return stats;
  const ask = keyed
    .filter((_, i) => existing[2 * i] == null && existing[2 * i + 1] == null)
    .slice(0, LABEL_POOL_MAX_TITLES_PER_PASS);
  stats.asked = ask.length;

  for (let b = 0; b < ask.length; b += batchSize) {
    const chunk = ask.slice(b, b + batchSize);
    const result = await classify(chunk.map(pick => pick.title));
    const labelled = new Set();
    for (const entry of Array.isArray(result) ? result : []) {
      const pick = typeof entry?.i === 'number' ? chunk[entry.i] : undefined;
      if (!pick || labelled.has(entry.i) || !isValidLabel(entry.l, entry.c)) continue;
      labelled.add(entry.i);
      await set(pick.scoped, { level: entry.l, category: entry.c, timestamp: now }, cacheTtl);
      stats.labelled++;
    }
    for (let i = 0; i < chunk.length; i++) {
      if (labelled.has(i)) continue;
      // NX: a skip marker never replaces a label another writer stored.
      await setNx(chunk[i].scoped, { level: '_skip', timestamp: now }, skipTtl);
      stats.skipped++;
    }
  }
  return stats;
}

module.exports = {
  LABEL_POOL_LANGUAGES,
  LABEL_POOL_MAX_TITLES_PER_PASS,
  labelPoolKey,
  labelPoolClassifyKey,
  selectLabelPoolTitles,
  labelLanguagePools,
};
