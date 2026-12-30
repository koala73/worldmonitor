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

// A pool is rewritten on every build and kept 30 minutes. Both values match
// the digest's (LABEL_POOL_TTL_SECONDS, LABEL_POOL_WINDOW_MS); a test pins it.
const LABEL_POOL_MAX_AGE_MS = 30 * 60 * 1000;
const LABEL_POOL_WINDOW_MS = 12 * 60 * 60 * 1000;
// The catalog's local-language feeds published about 2,000 headlines an hour
// on 2026-12-10; a pass runs every 15 minutes.
const LABEL_POOL_MAX_TITLES_PER_PASS = 600;
const LABEL_POOL_CONCURRENCY = 4;
// A model call can take this long; none starts closer than this to the deadline.
const LABEL_POOL_CALL_RESERVE_MS = 35_000;
// A labelled title leaves its pool on the edition's next build, which the
// digest warm loop requests about every 15 minutes. Until then the relay
// remembers it.
const LABEL_POOL_RECENT_MS = 60 * 60 * 1000;
// A title the model skipped is asked again after this.
const LABEL_POOL_SKIP_MS = 30 * 60 * 1000;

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
      // Untrimmed: the digest hashes the title as parsed, padding included.
      const title = typeof item?.title === 'string' ? item.title : '';
      if (!title.trim() || seen.has(title)) continue;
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
 * One edition's pass: one MGET for every language's pool, then up to
 * LABEL_POOL_MAX_TITLES_PER_PASS titles to the model, LABEL_POOL_CONCURRENCY
 * calls at a time, none started after `deadlineAt` less a call's reserve.
 * `recent` (scoped key -> expiry ms) belongs to the caller and outlives passes.
 */
async function labelLanguagePools(variant, deps) {
  const {
    pipeline, classify, isValidLabel, classifyKey, batchSize, cacheTtl, recent,
    clock = Date.now, deadlineAt = Infinity,
  } = deps;
  const stats = { pooled: 0, asked: 0, labelled: 0, skipped: 0, deferred: 0, failed: 0 };
  const now = clock();
  for (const [key, expiresAt] of recent) if (expiresAt <= now) recent.delete(key);

  const rows = await pipeline([['MGET', ...LABEL_POOL_LANGUAGES.map(lang => labelPoolKey(variant, lang))]]);
  const values = Array.isArray(rows?.[0]?.result) ? rows[0].result : null;
  if (!values) {
    console.warn(`[Classify] ${variant} label pools unreadable`);
    return stats;
  }
  const picks = selectLabelPoolTitles(LABEL_POOL_LANGUAGES.map((lang, i) => ({ lang, pool: parsePool(values[i]) })), now)
    .map(pick => ({ ...pick, key: labelPoolClassifyKey(classifyKey(pick.title), pick.lang) }))
    .filter(pick => !recent.has(pick.key))
    .slice(0, LABEL_POOL_MAX_TITLES_PER_PASS);
  // `recent` dies with the process: after a restart, skip titles a pass
  // already labelled rather than paying for them again.
  if (picks.length) {
    const labelled = await pipeline([['MGET', ...picks.map(pick => pick.key)]]);
    const existing = Array.isArray(labelled?.[0]?.result) ? labelled[0].result : [];
    for (let i = picks.length - 1; i >= 0; i--) {
      if (existing[i] == null) continue;
      recent.set(picks[i].key, now + LABEL_POOL_RECENT_MS);
      picks.splice(i, 1);
    }
  }
  stats.pooled = picks.length;
  const batches = [];
  for (let b = 0; b < picks.length; b += batchSize) batches.push(picks.slice(b, b + batchSize));

  // A failed call has already walked the whole provider chain. Calls in
  // flight settle; none starts after it, so an outage cannot hold the free
  // fallback the alert pass relies on for the rest of the pass.
  let modelDown = false;
  const worker = async () => {
    for (let chunk = batches.shift(); chunk; chunk = batches.shift()) {
      if (modelDown || clock() > deadlineAt - LABEL_POOL_CALL_RESERVE_MS) {
        stats.deferred += chunk.length;
        continue;
      }
      stats.asked += chunk.length;
      let result = null;
      try {
        result = await classify(chunk.map(pick => pick.title));
      } catch {
        result = null;
      }
      if (!Array.isArray(result)) {
        modelDown = true;
        stats.failed++;
      }
      const labels = new Map();
      for (const entry of Array.isArray(result) ? result : []) {
        if (typeof entry?.i !== 'number' || !chunk[entry.i] || labels.has(entry.i) || !isValidLabel(entry.l, entry.c)) continue;
        labels.set(entry.i, { level: entry.l, category: entry.c, timestamp: clock() });
      }
      const order = [...labels.keys()];
      const written = order.length
        ? await pipeline(order.map(i => ['SET', chunk[i].key, JSON.stringify(labels.get(i)), 'EX', cacheTtl]))
        : [];
      const stored = new Set(order.filter((_, n) => Array.isArray(written) && written[n] && !written[n].error));
      const settledAt = clock();
      chunk.forEach((pick, i) => {
        if (stored.has(i)) stats.labelled++;
        else stats.skipped++;
        recent.set(pick.key, settledAt + (stored.has(i) ? LABEL_POOL_RECENT_MS : LABEL_POOL_SKIP_MS));
      });
    }
  };
  await Promise.all(Array.from({ length: LABEL_POOL_CONCURRENCY }, worker));
  return stats;
}

// Starts `pass(variant, deadlineAt)` without waiting for it, unless that
// edition's previous pass is still running. A model call can outlast its
// deadline through the provider fallbacks, so the classify cycle never waits
// on a pass: the next edition's alert pass would wait with it.
function createLabelPoolRunner(pass) {
  const running = new Set();
  return (variant, deadlineAt) => {
    if (running.has(variant)) return;
    running.add(variant);
    let started;
    try {
      started = Promise.resolve(pass(variant, deadlineAt));
    } catch {
      started = Promise.resolve();
    }
    started.catch(() => {}).finally(() => running.delete(variant));
  };
}

module.exports = {
  createLabelPoolRunner,
  LABEL_POOL_LANGUAGES,
  LABEL_POOL_MAX_TITLES_PER_PASS,
  LABEL_POOL_CALL_RESERVE_MS,
  LABEL_POOL_MAX_AGE_MS,
  LABEL_POOL_WINDOW_MS,
  labelPoolKey,
  labelPoolClassifyKey,
  selectLabelPoolTitles,
  labelLanguagePools,
};
