#!/usr/bin/env node

/**
 * Seed research data to Redis for 4 research endpoints:
 * - listArxivPapers (all tracked categories)
 * - listHackernewsItems (top feed)
 * - listTechEvents (Techmeme ICS + dev.events RSS) — relay also seeds this
 * - listTrendingRepos (python, javascript, typescript daily; github.com/trending, GitHub search fallback)
 */

import ARXIV_CATEGORIES from './shared/research-arxiv-categories.json' with { type: 'json' };

import { loadEnvFile, CHROME_UA, runSeed, writeExtraKeyWithMeta, sleep, httpRetryError } from './_seed-utils.mjs';
import { decodeHtmlEntities } from './_html-entities.mjs';

loadEnvFile(import.meta.url);

// The canonical key's staleness gate. Exported so the TTL invariant below is pinned by a test.
export const RESEARCH_MAX_STALE_MIN = 150;
// 3h. MUST outlive the health staleness gate (RESEARCH_MAX_STALE_MIN → 9000s) so a merely-late
// tick degrades to STALE_SEED (last-good still served) instead of an EMPTY crit, and it is ≈3×
// the ~hourly cron so a single arXiv blip stays a graceful exit-0 RETRY rather than exit-1 +
// `researchArxivHnTrending` EMPTY in prod (issue #5409). Was 3600 (≈1× cron, BELOW the gate).
export const ARXIV_TTL = 10800;
// ≈3× the hourly cron, like ARXIV_TTL: 600s left every HN feed EMPTY for ~50 min of each hour.
export const HN_TTL = 10800;
const TECH_EVENTS_TTL = 28800; // 8h — outlives maxStaleMin:480 for health buffer
// Distinct seed-meta key for this seeder's tech-events mirror. MUST NOT share
// seed-meta:research:tech-events with scripts/ais-relay.cjs: the relay writes
// research:tech-events-bootstrap:v1 (the payload /api/health counts and
// bootstrap hydration serves) plus that meta, and defers its boot seed while
// the meta is younger than its 6h interval. The default meta-key derivation
// strips ':v1', so this file's extra-key write used to refresh the relay's
// meta on every hourly seed-research run (Railway cron 0 */1 * * *; two live
// meta writes on 2026-09-23 were 62min apart) while never writing the
// bootstrap payload — the relay then postponed its first seed on every restart
// (age always < 6h), the bootstrap key silently expired, and health reported
// EMPTY records=0 next to a fresh seedAge. seed-health intervalMin 240 is the
// declared expected interval, not this seeder's real write cadence. See
// incident 2026-09-23.
export const TECH_EVENTS_SEED_META_KEY = 'seed-meta:research:tech-events:seeder';
// ≈3× the hourly cron, like ARXIV_TTL and HN_TTL.
export const TRENDING_TTL = 10800;

// ─── arXiv Papers ───

const arxivCategoryKey = category => `research:arxiv:v1:${category}::50`;

// Parse arXiv Atom XML into paper records. Pure — split out so the fetch path stays testable.
function parseArxivEntries(xml) {
  const papers = [];
  const entryBlocks = xml.split('<entry>').slice(1);
  for (const block of entryBlocks) {
    const id = (block.match(/<id>([\s\S]*?)<\/id>/)?.[1] || '').trim().split('/').pop() || '';
    const title = (block.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '').trim().replace(/\s+/g, ' ');
    const summary = (block.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] || '').trim().replace(/\s+/g, ' ');
    const published = block.match(/<published>([\s\S]*?)<\/published>/)?.[1]?.trim() || '';
    const publishedAt = published ? new Date(published).getTime() : 0;
    const urlMatch = block.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/);
    const paperUrl = urlMatch?.[1] || `https://arxiv.org/abs/${id}`;

    const authors = [];
    const authorMatches = block.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g);
    for (const m of authorMatches) authors.push(m[1].trim());

    const cats = [];
    const catMatches = block.matchAll(/<category[^>]*term="([^"]+)"/g);
    for (const m of catMatches) cats.push(m[1]);

    if (title && id) papers.push({ id, title, summary, authors, categories: cats, publishedAt, url: paperUrl });
  }
  return papers;
}

// arXiv's own Retry-After is honoured, but capped: eleven categories each
// waiting out a provider-wide hint would stall the whole seed run well past
// its cron interval, and the next tick is a better retry than a long sleep.
const MAX_ARXIV_RETRY_AFTER_MS = 10_000;

// arXiv allows one request every three seconds, retries included.
const ARXIV_MIN_INTERVAL_MS = 3_000;

// Fetch ONE arXiv category with a bounded retry. arXiv intermittently times out (#5409); a
// transient timeout can leave a category empty, so retry once before giving up.
// Returns [] on a non-retryable HTTP error; throws only if
// every attempt failed (the caller isolates that per-category). `fetchFn`/`sleepFn` injectable
// for tests.
export async function fetchArxivCategory(cat, { fetchFn = fetch, retries = 1, sleepFn = sleep } = {}) {
  const url = `https://export.arxiv.org/api/query?search_query=cat:${cat}&sortBy=submittedDate&sortOrder=descending&start=0&max_results=50`;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const resp = await fetchFn(url, {
        headers: { Accept: 'application/xml', 'User-Agent': CHROME_UA },
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) {
        // Classify before giving up. arXiv answers an overloaded or rate-limited
        // caller with 503 (and a Retry-After), which is precisely the transient
        // case the retry above exists for — returning [] here exited the loop
        // without ever using it, and reported the outage downstream as a
        // category that simply published nothing.
        const err = httpRetryError(resp);
        if (err.nonRetryable) { console.warn(`  arXiv ${cat}: HTTP ${resp.status}`); return []; }
        throw err;
      }
      return parseArxivEntries(await resp.text());
    } catch (e) {
      lastErr = e;
      // arXiv's request interval before the retry, or the server's own hint when it sent one
      const hinted = Number.isFinite(lastErr?.retryAfterMs) ? lastErr.retryAfterMs : 0;
      if (attempt < retries) await sleepFn(Math.min(MAX_ARXIV_RETRY_AFTER_MS, Math.max(ARXIV_MIN_INTERVAL_MS, hinted)));
    }
  }
  throw lastErr;
}

// Fetch categories independently (#5409). A total outage returns {} so runSeed
// takes the last-good RETRY path.
export async function fetchArxivPapers({ fetchFn = fetch, retries = 1, sleepFn = sleep } = {}) {
  const results = {};
  for (const cat of ARXIV_CATEGORIES) {
    try {
      const papers = await fetchArxivCategory(cat, { fetchFn, retries, sleepFn });
      if (papers.length > 0) results[arxivCategoryKey(cat)] = { papers, pagination: undefined };
      console.log(`  arXiv ${cat}: ${papers.length} papers`);
    } catch (e) {
      console.warn(`  arXiv ${cat} failed: ${e?.message || e} — other categories unaffected`);
    }
    await sleepFn(ARXIV_MIN_INTERVAL_MS);
  }
  return results;
}

// ─── Hacker News ───

export async function fetchHackerNews() {
  const feeds = ['top', 'new', 'best', 'ask', 'show', 'job'];
  const results = {};

  for (const feed of feeds) {
    try {
      const idsResp = await fetch(`https://hacker-news.firebaseio.com/v0/${feed}stories.json`, {
        headers: { 'User-Agent': CHROME_UA },
        signal: AbortSignal.timeout(10_000),
      });
      if (!idsResp.ok) { console.warn(`  HN ${feed}: HTTP ${idsResp.status}`); continue; }
      const allIds = await idsResp.json();
      if (!Array.isArray(allIds)) continue;

      const ids = allIds.slice(0, 30);
      const items = [];

      for (let i = 0; i < ids.length; i += 10) {
        const batch = ids.slice(i, i + 10);
        const batchResults = await Promise.all(
          batch.map(async (id) => {
            try {
              const res = await fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, {
                headers: { 'User-Agent': CHROME_UA },
                signal: AbortSignal.timeout(5_000),
              });
              if (!res.ok) return null;
              const raw = await res.json();
              if (!raw || (raw.type !== 'story' && raw.type !== 'job')) return null;
              return {
                id: raw.id || 0, title: raw.title || '', url: raw.url || '',
                score: raw.score || 0, commentCount: raw.descendants || 0,
                by: raw.by || '', submittedAt: (raw.time || 0) * 1000,
              };
            } catch { return null; }
          }),
        );
        items.push(...batchResults.filter(Boolean));
      }

      const cacheKey = `research:hackernews:v1:${feed}:30`;
      if (items.length > 0) {
        results[cacheKey] = { items, pagination: undefined };
      }
      console.log(`  HN ${feed}: ${items.length} stories`);
    } catch (error) {
      console.warn(`  HN ${feed} failed: ${error?.message || error}`);
    }
  }
  return results;
}

// ─── Tech Events (Techmeme ICS + dev.events RSS) ───

// All-day DTEND is exclusive (RFC 5545), so the event's last day is the day before it.
function inclusiveIcsEndDate(startDate, dtend) {
  if (!dtend || dtend <= startDate) return startDate;
  const lastDay = new Date(Date.UTC(Number(dtend.slice(0, 4)), Number(dtend.slice(4, 6)) - 1, Number(dtend.slice(6, 8)) - 1));
  return lastDay.toISOString().slice(0, 10).replace(/-/g, '');
}

async function fetchTechEvents() {
  const ICS_URL = 'https://www.techmeme.com/newsy_events.ics';
  const RSS_URL = 'https://dev.events/rss.xml';
  const events = [];

  // Techmeme ICS
  try {
    const resp = await fetch(ICS_URL, {
      headers: { 'User-Agent': CHROME_UA },
      signal: AbortSignal.timeout(8_000),
    });
    if (resp.ok) {
      const ics = await resp.text();
      const blocks = ics.split('BEGIN:VEVENT').slice(1);
      for (const block of blocks) {
        const summary = block.match(/SUMMARY:(.+)/)?.[1]?.trim() || '';
        const location = block.match(/LOCATION:(.+)/)?.[1]?.trim() || '';
        const dtstart = block.match(/DTSTART;VALUE=DATE:(\d+)/)?.[1] || '';
        const dtend = inclusiveIcsEndDate(dtstart, block.match(/DTEND;VALUE=DATE:(\d+)/)?.[1]);
        const url = block.match(/URL:(.+)/)?.[1]?.trim() || '';
        const uid = block.match(/UID:(.+)/)?.[1]?.trim() || '';
        if (!summary || !dtstart) continue;
        let type = 'other';
        if (summary.startsWith('Earnings:')) type = 'earnings';
        else if (summary.startsWith('IPO')) type = 'ipo';
        else if (location) type = 'conference';
        events.push({
          id: uid, title: summary, type, location,
          startDate: `${dtstart.slice(0, 4)}-${dtstart.slice(4, 6)}-${dtstart.slice(6, 8)}`,
          endDate: `${dtend.slice(0, 4)}-${dtend.slice(4, 6)}-${dtend.slice(6, 8)}`,
          url, source: 'techmeme', description: '',
        });
      }
      console.log(`  Techmeme ICS: ${events.length} events`);
    }
  } catch (e) { console.warn(`  Techmeme ICS: ${e.message}`); }

  // dev.events RSS
  const rssCount = events.length;
  try {
    const resp = await fetch(RSS_URL, {
      headers: { 'User-Agent': CHROME_UA, Accept: 'application/rss+xml, text/xml, */*' },
      signal: AbortSignal.timeout(8_000),
    });
    if (resp.ok) {
      const rss = await resp.text();
      const items = rss.matchAll(/<item>([\s\S]*?)<\/item>/g);
      for (const m of items) {
        const block = m[1];
        const title = (block.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>|<title>(.*?)<\/title>/)?.[1] ||
                       block.match(/<title>(.*?)<\/title>/)?.[1] || '').trim();
        const link = block.match(/<link>(.*?)<\/link>/)?.[1]?.trim() || '';
        const desc = (block.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/)?.[1] ||
                      block.match(/<description>([\s\S]*?)<\/description>/)?.[1] || '').trim();
        const guid = block.match(/<guid[^>]*>(.*?)<\/guid>/)?.[1]?.trim() || '';
        if (!title) continue;
        const dateMatch = desc.match(/on\s+(\w+\s+\d{1,2},?\s+\d{4})/i);
        let startDate = null;
        if (dateMatch) { const p = new Date(`${dateMatch[1]} GMT`); if (!Number.isNaN(p.getTime())) startDate = p.toISOString().split('T')[0]; }
        if (!startDate) continue;
        events.push({
          id: guid || `dev-${title.slice(0, 20)}`, title, type: 'conference',
          location: '', startDate, endDate: startDate, url: link,
          source: 'dev.events', description: '',
        });
      }
      console.log(`  dev.events RSS: ${events.length - rssCount} events`);
    }
  } catch (e) { console.warn(`  dev.events RSS: ${e.message}`); }

  // Deduplicate by normalized title and start date
  const seen = new Set();
  const deduped = events.filter(e => {
    const key = e.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 30) + e.startDate;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.startDate.localeCompare(b.startDate));

  console.log(`  Tech events total: ${deduped.length} (deduplicated)`);
  return {
    success: true, count: deduped.length,
    conferenceCount: deduped.filter(e => e.type === 'conference').length,
    mappableCount: 0, lastUpdated: new Date().toISOString(),
    events: deduped, error: '',
  };
}

// ─── Trending Repos ───

const TRENDING_CARD_RE = /<article class="Box-row">([\s\S]*?)<\/article>/g;
const parseCount = (text) => Number(String(text ?? '').replace(/,/g, '')) || 0;
const cleanText = (html) => decodeHtmlEntities(String(html ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

// Parse github.com/trending HTML into repo records. Pure, so it is tested against a captured page.
// The repo name comes from the card's <h2> link: the card also links /sponsors/<user> and contributors.
export function parseGitHubTrendingHtml(html, lang) {
  const repos = [];
  for (const [, card] of String(html ?? '').matchAll(TRENDING_CARD_RE)) {
    const fullName = card.match(/<h2[^>]*>[\s\S]*?href="\/([\w.-]+\/[\w.-]+)"/)?.[1];
    if (!fullName) continue;
    // Counts are read only after the description, so text like "100 stars today" in it cannot win.
    const stats = card.slice(card.lastIndexOf('</p>') + 1);
    const count = (suffix) => parseCount(stats.match(new RegExp(`/${suffix}"[^>]*>[^<]*(?:<svg[\\s\\S]*?</svg>)?\\s*([\\d,]+)\\s*</a>`))?.[1]);
    repos.push({
      fullName,
      description: cleanText(card.match(/<p class="[^"]*">([\s\S]*?)<\/p>/)?.[1]),
      language: cleanText(card.match(/itemprop="programmingLanguage">([^<]*)</)?.[1]) || lang,
      stars: count('stargazers'),
      starsToday: parseCount(stats.match(/([\d,]+) stars? today/)?.[1]),
      forks: count('forks'),
      url: `https://github.com/${fullName}`,
    });
  }
  return repos;
}

async function fetchTrendingFromGitHubTrending(lang) {
  const resp = await fetch(`https://github.com/trending/${lang}?since=daily`, {
    headers: { Accept: 'text/html', 'User-Agent': CHROME_UA },
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) return null;
  const repos = parseGitHubTrendingHtml(await resp.text(), lang);
  // Cards that parse without star counts mean the markup changed: fall back rather than publish zeros.
  if (repos.length && !repos.every((r) => r.stars > 0 && r.starsToday > 0)) {
    console.warn(`  Trending ${lang}: github.com/trending markup unrecognised, falling back to search`);
    return null;
  }
  return repos;
}

async function fetchTrendingFromGitHubSearch(lang) {
  const since = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
  const resp = await fetch(
    `https://api.github.com/search/repositories?q=language:${lang}+created:>${since}&sort=stars&order=desc&per_page=50`,
    {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': CHROME_UA },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!resp.ok) return null;
  const data = await resp.json();
  if (!Array.isArray(data?.items)) return null;
  return data.items.map(r => ({
    fullName: r.full_name, description: r.description || '',
    language: r.language || '', stars: r.stargazers_count || 0,
    starsToday: 0, forks: r.forks_count || 0,
    url: r.html_url,
  }));
}

export async function fetchTrendingRepos() {
  const languages = ['python', 'javascript', 'typescript'];
  const results = {};

  for (const lang of languages) {
    try {
      let source = 'github.com/trending';
      // A rejected trending fetch (timeout, network) must still reach the search fallback.
      let repos = await fetchTrendingFromGitHubTrending(lang).catch((e) => {
        console.warn(`  Trending ${lang}: github.com/trending failed (${e.message}), falling back to search`);
        return null;
      });
      if (!repos?.length) { source = 'GitHub search'; repos = await fetchTrendingFromGitHubSearch(lang); }
      if (!repos || repos.length === 0) { console.warn(`  Trending ${lang}: no data from any source`); continue; }

      const cacheKey = `research:trending:v1:${lang}:daily:50`;
      results[cacheKey] = { repos, pagination: undefined };
      console.log(`  Trending ${lang}: ${repos.length} repos from ${source}`);
      await sleep(500);
    } catch (e) {
      console.warn(`  Trending ${lang}: ${e.message}`);
    }
  }
  return results;
}

// ─── Main ───

async function fetchAll() {
  const [arxiv, hn, techEvents, trending] = await Promise.allSettled([
    fetchArxivPapers(),
    fetchHackerNews(),
    fetchTechEvents(),
    fetchTrendingRepos(),
  ]);

  const allData = {
    arxiv: arxiv.status === 'fulfilled' ? arxiv.value : null,
    hn: hn.status === 'fulfilled' ? hn.value : null,
    techEvents: techEvents.status === 'fulfilled' ? techEvents.value : null,
    trending: trending.status === 'fulfilled' ? trending.value : null,
  };

  if (arxiv.status === 'rejected') console.warn(`  arXiv failed: ${arxiv.reason?.message || arxiv.reason}`);
  if (hn.status === 'rejected') console.warn(`  HN failed: ${hn.reason?.message || hn.reason}`);
  if (techEvents.status === 'rejected') console.warn(`  TechEvents failed: ${techEvents.reason?.message || techEvents.reason}`);
  if (trending.status === 'rejected') console.warn(`  Trending failed: ${trending.reason?.message || trending.reason}`);

  if (!allData.arxiv && !allData.hn && !allData.trending) throw new Error('All research fetches failed');

  // Publish these independent feeds even when every arXiv category is unavailable.
  if (allData.hn) { for (const [key, data] of Object.entries(allData.hn)) await writeExtraKeyWithMeta(key, data, HN_TTL, data.items?.length ?? 0); }
  if (allData.techEvents?.events?.length > 0) await writeTechEventsMirror(allData.techEvents);
  if (allData.trending) { for (const [key, data] of Object.entries(allData.trending)) await writeExtraKeyWithMeta(key, data, TRENDING_TTL, data.repos?.length ?? 0); }

  return allData.arxiv ?? {};
}

// Persist the tech-events mirror under the SEEDER-owned meta key. Extracted so
// the write path stays behaviorally testable (see
// tests/seed-research-tech-events-meta-ownership.test.mjs): the meta key
// override is load-bearing — the default derivation would collide with the
// relay-owned seed-meta:research:tech-events and starve the bootstrap payload.
export async function writeTechEventsMirror(techEvents, deps = {}) {
  const earliest = new Date();
  earliest.setUTCDate(earliest.getUTCDate() - 1);
  const earliestDay = earliest.toISOString().slice(0, 10);
  if (!techEvents.events.some(event =>
    event.source !== 'curated' && (event.endDate || event.startDate) >= earliestDay)) return;
  const write = deps.writeExtraKeyWithMeta ?? writeExtraKeyWithMeta;
  await write('research:tech-events:v1', techEvents, TECH_EVENTS_TTL, techEvents.events.length, TECH_EVENTS_SEED_META_KEY);
}

export function declareRecords(data) {
  return Object.values(data).reduce((count, category) => count + category.papers.length, 0);
}

export const ARXIV_SEED_OPTIONS = {
  publishTransform: data => ({ recordCount: declareRecords(data) }),
  ttlSeconds: ARXIV_TTL,
  sourceVersion: 'arxiv-hn-gitter',
  declareRecords: coverage => coverage.recordCount,
  schemaVersion: 1,
  maxStaleMin: RESEARCH_MAX_STALE_MIN,
  // runSeed preserves category snapshots during aggregate retries and advances
  // the heartbeat only after the category writes complete.
  extraKeys: ARXIV_CATEGORIES.map(category => {
    const key = arxivCategoryKey(category);
    return {
      key,
      transform: categories => categories[key] ?? { papers: [] },
      declareRecords: data => data.papers.length,
      skipWhenEmpty: true,
      allowMissingOnSkip: true,
    };
  }),
};

// Only run the seeder when invoked directly, so tests can import the fetch helpers above
// without the top-level runSeed firing (mirrors seed-economy.mjs). `.endsWith` avoids the
// import.meta.url-vs-argv symlink realpath fail-open (see test-ci-gotchas).
if (process.argv[1]?.endsWith('seed-research.mjs')) {
  runSeed('research', 'arxiv-hn-trending', 'research:arxiv:coverage:v1', fetchAll, ARXIV_SEED_OPTIONS).catch((err) => {
    const _cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : ''; console.error('FATAL:', (err.message || err) + _cause);
    process.exit(1);
  });
}
