'use strict';

// Publisher URL for a Google News article link (#12377).
//
// Items read through a news.google.com/rss/search feed link a
// news.google.com/rss/articles/<id> redirect. An alert carrying it shows a
// ~400-character Google URL and discloses "(source: news.google.com)". The id
// no longer encodes the URL, so Google is asked for it: the article page
// carries a signature and timestamp, and the batchexecute "garturlreq" call
// returns the publisher URL. Only alerts about to be queued are resolved, so
// this costs two requests per alerted story, not per feed item.
//
// A decoded URL is used only when its host is one of the sites the catalog's
// Google News searches name (`site:` clauses). Anything else, and every
// failure, keeps the Google link the alert carried before.
//
// Dependency-free CJS: ais-relay.cjs boots on require.

const GOOGLE_NEWS_HOST = 'news.google.com';
const ARTICLE_PATH_RE = /^\/(?:rss\/)?articles\/([A-Za-z0-9_-]{16,})$/;
const BATCH_URL = 'https://news.google.com/_/DotsSplashUi/data/batchexecute';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CACHE_LIMIT = 500;

/** The article id of a news.google.com RSS article link, or null. */
function googleNewsArticleId(link) {
  const parsed = URL.parse(String(link ?? '').trim());
  if (!parsed || parsed.protocol !== 'https:' || parsed.hostname !== GOOGLE_NEWS_HOST) return null;
  return parsed.pathname.match(ARTICLE_PATH_RE)?.[1] ?? null;
}

const normalizeHost = (host) => String(host ?? '').trim().toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');

/** Hosts named by `site:` in the catalog's Google News search feeds. */
function googleNewsSiteHosts(catalog) {
  const hosts = new Set();
  for (const feed of catalog?.feeds ?? []) {
    const parsed = URL.parse(String(feed?.url ?? ''));
    if (!parsed || parsed.hostname !== GOOGLE_NEWS_HOST || !parsed.pathname.startsWith('/rss/search')) continue;
    const query = parsed.searchParams.get('q') ?? '';
    for (const match of query.matchAll(/(?:^|[\s(])site:([^\s()]+)/gi)) {
      const host = normalizeHost(match[1].split('/')[0]);
      if (host.includes('.')) hosts.add(host);
    }
  }
  return hosts;
}

function isAllowedPublisherUrl(url, allowedHosts) {
  const parsed = URL.parse(url);
  if (!parsed || parsed.protocol !== 'https:') return false;
  const host = normalizeHost(parsed.hostname);
  if (!host || host === GOOGLE_NEWS_HOST) return false;
  for (const allowed of allowedHosts) {
    if (host === allowed || host.endsWith(`.${allowed}`)) return true;
  }
  return false;
}

/** The URL in a batchexecute "garturlres" answer, or null. */
function parseBatchUrl(text) {
  let rows;
  try {
    rows = JSON.parse(String(text).replace(/^\)\]\}'\s*/, ''));
  } catch {
    return null;
  }
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!Array.isArray(row) || row[0] !== 'wrb.fr' || row[1] !== 'Fbv4je' || typeof row[2] !== 'string') continue;
    try {
      const inner = JSON.parse(row[2]);
      if (Array.isArray(inner) && inner[0] === 'garturlres' && typeof inner[1] === 'string') return inner[1];
    } catch {
      return null;
    }
  }
  return null;
}

function batchBody(id, timestamp, signature) {
  const request = ['garturlreq', [['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, timestamp, signature];
  return `f.req=${encodeURIComponent(JSON.stringify([[['Fbv4je', JSON.stringify(request), null, 'generic']]]))}`;
}

async function decode(id, transport) {
  const page = await transport(`https://news.google.com/rss/articles/${id}`, { method: 'GET', headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' } });
  if (page.status !== 200) return { outcome: `page-http-${page.status}` };
  const signature = page.text.match(/data-n-a-sg="([^"]+)"/)?.[1];
  const timestamp = Number(page.text.match(/data-n-a-ts="(\d+)"/)?.[1]);
  if (!signature || !Number.isFinite(timestamp)) return { outcome: 'no-signature' };
  const batch = await transport(BATCH_URL, {
    method: 'POST',
    headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: batchBody(id, timestamp, signature),
  });
  if (batch.status !== 200) return { outcome: `batch-http-${batch.status}` };
  const url = parseBatchUrl(batch.text);
  return url ? { url } : { outcome: 'no-url' };
}

/**
 * The link an alert should carry: the publisher URL for a Google News article
 * link when Google names one on a catalog site, otherwise `link` unchanged.
 *
 * @param {string} link
 * @param {{
 *   transport: (url: string, init: {method: string, headers: Record<string,string>, body?: string}) => Promise<{status: number, text: string}>,
 *   allowedHosts: Set<string>,
 *   cache?: Map<string, string>,
 * }} options
 * @returns {Promise<{link: string, outcome: string}>}
 */
async function resolveGoogleNewsArticleLink(link, { transport, allowedHosts, cache }) {
  const id = googleNewsArticleId(link);
  if (!id) return { link, outcome: 'not-google' };
  const cached = cache?.get(id);
  if (cached) return { link: cached, outcome: 'cached' };
  let decoded;
  try {
    decoded = await decode(id, transport);
  } catch {
    return { link, outcome: 'error' };
  }
  if (!decoded.url) return { link, outcome: decoded.outcome };
  // Google's answer for an id does not change, so an off-catalog one is kept
  // too: the Google link stands without asking again.
  const allowed = isAllowedPublisherUrl(decoded.url, allowedHosts);
  const kept = allowed ? decoded.url : link;
  if (cache) {
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(id, kept);
  }
  return { link: kept, outcome: allowed ? 'resolved' : 'off-catalog' };
}

// Google answers a cloud IP it is throttling with these; the proxy gets a
// residential exit instead.
const BLOCKED_STATUSES = new Set([403, 429, 503]);

/**
 * A transport that fetches directly and, when the request throws or Google
 * refuses it, once more through `proxy` (a parsed proxy config for
 * `proxyFetchImpl`, from scripts/_proxy-utils.cjs). Each attempt is bounded by
 * `timeoutMs`.
 */
function createGoogleNewsTransport({ fetchImpl, proxyFetchImpl, proxy, timeoutMs = 5_000 }) {
  return async (url, { method, headers, body }) => {
    let direct;
    try {
      const res = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
      direct = { status: res.status, text: await res.text() };
    } catch (err) {
      if (!proxy || !proxyFetchImpl) throw err;
    }
    if (direct && (!BLOCKED_STATUSES.has(direct.status) || !proxy || !proxyFetchImpl)) return direct;
    const res = await proxyFetchImpl(url, proxy, { method, headers, body, accept: headers.Accept ?? '*/*', timeoutMs, maxResponseBytes: 2 * 1024 * 1024 });
    return { status: res.status, text: Buffer.isBuffer(res.buffer) ? res.buffer.toString('utf8') : String(res.buffer ?? '') };
  };
}

module.exports = {
  createGoogleNewsTransport,
  googleNewsArticleId,
  googleNewsSiteHosts,
  resolveGoogleNewsArticleLink,
};
