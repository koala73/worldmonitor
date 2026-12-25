import { getCorsHeaders, getPublicCorsHeaders, isDisallowedOrigin } from './_cors.js';
import { jsonResponse } from './_json-response.js';
import { readRawJsonFromUpstash, redisPipeline, setCachedData } from './_upstash-json.js';
import { captureSilentError } from './_sentry-edge.js';

export const config = { runtime: 'edge' };

const SOURCE_URL = 'https://www.miit.gov.cn/';
const CACHE_KEY = 'miit:news-listing:v1';
const CACHE_TTL_SECONDS = 300;
// www.miit.gov.cn times out from the edge often enough to page Sentry
// (WORLDMONITOR-17C). Keep the last good parse for the whole listing window
// and serve it, re-filtered by age, when the live listing fails.
const LAST_GOOD_KEY = 'miit:news-listing:last-good:v1';
// Official homepage listings can go quiet across multi-day Chinese public
// holidays (National Day, Spring Festival). A wall-clock seven-day ms window
// measured from listing midnight +08 cliffs at the next China midnight and
// returns zero rows even while the markup still carries dated official
// articles (Sentry WORLDMONITOR-17K). Keep calendar days in Asia/Shanghai and
// allow two weeks so holiday gaps do not 502 the adapter.
const MAX_LISTING_AGE_DAYS = 14;
const LAST_GOOD_TTL_SECONDS = MAX_LISTING_AGE_DAYS * 86400;
// After a live listing failure that last-good can cushion, skip miit.gov.cn
// for one successful-cache window. Five minutes matches CACHE_TTL_SECONDS:
// long enough to stop the 60s edge retry storm, short enough that the next
// probe happens as soon as a normal listing cache would have expired.
const FAILURE_COOLDOWN_KEY = 'miit:news-listing:failure-cooldown:v1';
const FAILURE_COOLDOWN_TTL_SECONDS = CACHE_TTL_SECONDS;
const XML_CONTROLS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

function chinaCalendarDaysBetween(day, nowMs) {
  const articleDay = new Date(`${day}T00:00:00+08:00`);
  if (!Number.isFinite(articleDay.getTime())) return Number.POSITIVE_INFINITY;
  if (new Date(articleDay.getTime() + 8 * 3600000).toISOString().slice(0, 10) !== day) {
    return Number.POSITIVE_INFINITY;
  }
  const nowDay = new Date(nowMs + 8 * 3600000).toISOString().slice(0, 10);
  const [ay, am, ad] = day.split('-').map(Number);
  const [ny, nm, nd] = nowDay.split('-').map(Number);
  return (Date.UTC(ny, nm - 1, nd) - Date.UTC(ay, am - 1, ad)) / 86400000;
}

function decodeText(value) {
  const named = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
  return value.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/gi, (entity, code) => {
    if (!code.startsWith('#')) return named[code.toLowerCase()];
    const point = code[1].toLowerCase() === 'x' ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
      ? String.fromCodePoint(point) : entity;
  }).replace(XML_CONTROLS, '').trim();
}

function cdata(value) {
  return `<![CDATA[${value.replace(XML_CONTROLS, '').split(']]>').join(']]]]><![CDATA[>')}]]>`;
}

function listingText(value) {
  let previous;
  do {
    previous = value;
    value = value.replace(/<[^<>]*>/g, '');
  } while (value !== previous);
  return value;
}

export function parseMiitNews(html, nowMs = Date.now()) {
  const items = new Map();
  for (const match of html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    const row = match[1];
    const day = row.match(/<span\b[^>]*>\s*(\d{4}-\d{2}-\d{2})\s*<\/span>/i)?.[1];
    const anchor = row.match(/<a\b([^>]*)>([\s\S]*?)<\/a>/i);
    const href = anchor?.[1].match(/\shref\s*=\s*(["'])(.*?)\1/i)?.[2];
    if (!day || !anchor || !href) continue;
    const date = new Date(`${day}T00:00:00+08:00`);
    const ageDays = chinaCalendarDaysBetween(day, nowMs);
    if (!Number.isFinite(date.getTime()) || date.getTime() > nowMs
      || ageDays < 0 || ageDays > MAX_LISTING_AGE_DAYS) continue;
    let url;
    try { url = new URL(decodeText(href), SOURCE_URL); } catch { continue; }
    if (!['http:', 'https:'].includes(url.protocol) || url.hostname !== 'www.miit.gov.cn'
      || url.username || url.password || url.port
      || !/^\/(?:[\w-]+\/)+art\/\d{4}\/art_[\da-f]+\.html$/i.test(url.pathname)) continue;
    url.protocol = 'https:';
    url.search = '';
    url.hash = '';
    const title = decodeText(anchor[1].match(/\stitle\s*=\s*(["'])(.*?)\1/i)?.[2]
      ?? listingText(anchor[2]));
    if (!title || items.has(url.href)) continue;
    items.set(url.href, { title, link: url.href, date: date.toISOString() });
  }
  return [...items.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 30);
}

function withinListingWindow(item, nowMs) {
  const dateMs = Date.parse(item?.date ?? '');
  if (!Number.isFinite(dateMs) || dateMs > nowMs) return false;
  const day = new Date(dateMs + 8 * 3600000).toISOString().slice(0, 10);
  return chinaCalendarDaysBetween(day, nowMs) <= MAX_LISTING_AGE_DAYS;
}

async function readLastGood() {
  try {
    const stored = await readRawJsonFromUpstash(LAST_GOOD_KEY);
    if (!Array.isArray(stored)) return [];
    const nowMs = Date.now();
    return stored.filter((item) => withinListingWindow(item, nowMs));
  } catch {
    return [];
  }
}

function cooldownRemainingSeconds(stored, nowMs) {
  if (stored == null) return 0;
  const expiresAt = stored && typeof stored === 'object' ? Number(stored.expiresAt) : NaN;
  if (!Number.isFinite(expiresAt)) return FAILURE_COOLDOWN_TTL_SECONDS;
  if (expiresAt <= nowMs) return 0;
  return Math.max(1, Math.min(FAILURE_COOLDOWN_TTL_SECONDS, Math.ceil((expiresAt - nowMs) / 1000)));
}

const COOLDOWN_READ_ERROR = Symbol('cooldown-read-error');

async function readFailureCooldown() {
  try {
    return await readRawJsonFromUpstash(FAILURE_COOLDOWN_KEY);
  } catch {
    // Fail open: a cooldown read error must not block last-good or a live retry.
    return COOLDOWN_READ_ERROR;
  }
}

async function claimFailureCooldown() {
  try {
    const expiresAt = Date.now() + FAILURE_COOLDOWN_TTL_SECONDS * 1000;
    const results = await redisPipeline([[
      'SET', FAILURE_COOLDOWN_KEY, JSON.stringify({ expiresAt }), 'EX', String(FAILURE_COOLDOWN_TTL_SECONDS), 'NX',
    ]]);
    if (results == null) return 'error';
    const entry = results[0];
    if (!entry || entry.error) return 'error';
    if (entry.result === 'OK') return 'won';
    if (entry.result == null) return 'lost';
    return 'error';
  } catch {
    return 'error';
  }
}

async function clearFailureCooldown() {
  try {
    await redisPipeline([['DEL', FAILURE_COOLDOWN_KEY]]);
  } catch { /* A leftover cooldown expires on its own TTL. */ }
}

function rssResponse(items, maxAgeSeconds) {
  return new Response(renderMiitRss(items), {
    headers: {
      ...getPublicCorsHeaders(),
      'Content-Type': 'application/rss+xml; charset=utf-8',
      'Cache-Control': maxAgeSeconds > 0
        ? `public, max-age=${maxAgeSeconds}, s-maxage=${maxAgeSeconds}`
        : 'no-store',
    },
  });
}

export function renderMiitRss(items) {
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
<title>MIIT (China)</title><link>${SOURCE_URL}</link><language>zh-CN</language>
<description>Official Ministry of Industry and Information Technology news</description>
${items.map((item) => `<item><title>${cdata(item.title)}</title><link>${item.link}</link>
<guid>${item.link}</guid><pubDate>${new Date(item.date).toUTCString()}</pubDate>
<source url="${SOURCE_URL}">MIIT (China)</source></item>`).join('\n')}
</channel></rss>`;
}

export default async function handler(req, ctx) {
  const cors = getCorsHeaders(req);
  if (isDisallowedOrigin(req)) return jsonResponse({ error: 'Origin not allowed' }, 403, cors);
  try {
    let items = null;
    try {
      const cached = await readRawJsonFromUpstash(CACHE_KEY);
      if (Array.isArray(cached) && cached.length > 0) items = cached;
    } catch { /* The source remains readable when Redis is unavailable. */ }
    const storedCooldown = !items ? await readFailureCooldown() : null;
    if (storedCooldown !== COOLDOWN_READ_ERROR && cooldownRemainingSeconds(storedCooldown, Date.now()) > 0) {
      const cooledLastGood = await readLastGood();
      // Serve last-good without touching miit.gov.cn or Sentry. If last-good
      // has aged out, fail open and retry the live listing.
      if (cooledLastGood.length > 0) {
        return rssResponse(cooledLastGood, cooldownRemainingSeconds(storedCooldown, Date.now()));
      }
    }
    if (!items) {
      const response = await fetch(SOURCE_URL, {
        headers: { 'User-Agent': 'WorldMonitor/1.0 (+https://worldmonitor.app)', Accept: 'text/html' },
        redirect: 'manual',
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error(`MIIT HTTP ${response.status}`);
      const html = await response.text();
      if (html.length > 1_000_000) throw new Error('MIIT listing exceeds size limit');
      items = parseMiitNews(html);
      if (items.length === 0) throw new Error('MIIT listing has no dated official articles');
      try {
        await Promise.all([
          setCachedData(CACHE_KEY, items, CACHE_TTL_SECONDS),
          setCachedData(LAST_GOOD_KEY, items, LAST_GOOD_TTL_SECONDS),
          clearFailureCooldown(),
        ]);
      } catch { /* Cache is a load shield. */ }
    }
    return rssResponse(items, CACHE_TTL_SECONDS);
  } catch (error) {
    // AbortSignal.timeout(10000) on the official listing fetch surfaces as
    // TimeoutError / AbortError when www.miit.gov.cn is slow or unreachable
    // from the edge. Timeouts stay warning even on 502 (WORLDMONITOR-17C).
    // Any listing failure that last-good can cushion is also a warning, and
    // only the first failure in a cooldown window is captured: later hits
    // return above without fetching or reporting again.
    const errName = error instanceof Error ? error.name : '';
    const isTransientTimeout = errName === 'AbortError' || errName === 'TimeoutError';
    const lastGood = await readLastGood();
    const servedFallback = lastGood.length > 0;
    if (servedFallback) {
      // Claim the cooldown before capturing so concurrent first failures
      // emit one warning. A lost NX claim means another request already
      // reported it. Redis claim errors fail open and still capture.
      const claim = await claimFailureCooldown();
      if (claim !== 'lost') {
        captureSilentError(error, {
          tags: { route: 'api/miit-news', step: 'listing' },
          fingerprint: ['api/miit-news', 'listing', error instanceof Error ? error.name : 'Error'],
          ctx,
          level: 'warning',
        });
      }
      // Match the cooldown TTL so POPs hold the fallback for the same window
      // instead of missing every 60s. A lost claim reuses the existing
      // remaining window; a missing last-good still 502s no-store.
      let maxAgeSeconds = FAILURE_COOLDOWN_TTL_SECONDS;
      if (claim === 'lost') {
        const storedCooldown = await readFailureCooldown();
        maxAgeSeconds = storedCooldown === COOLDOWN_READ_ERROR
          ? FAILURE_COOLDOWN_TTL_SECONDS
          : cooldownRemainingSeconds(storedCooldown, Date.now());
      }
      return rssResponse(lastGood, maxAgeSeconds);
    }
    captureSilentError(error, {
      tags: { route: 'api/miit-news', step: 'listing' },
      fingerprint: ['api/miit-news', 'listing', error instanceof Error ? error.name : 'Error'],
      ctx,
      ...(isTransientTimeout ? { level: 'warning' } : {}),
    });
    return jsonResponse({ error: 'MIIT official news unavailable' }, 502, {
      ...cors, 'Cache-Control': 'no-store',
    });
  }
}
