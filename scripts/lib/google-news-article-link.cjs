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
  // The bare path 302s to this spelling, which the proxy does not follow.
  const page = await transport(`https://news.google.com/rss/articles/${id}?hl=en-US&gl=US&ceid=US:en`, { method: 'GET', headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' } });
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
  // A cached null is a refusal: each caller keeps its own spelling of the link.
  if (cache?.has(id)) return { link: cache.get(id) ?? link, outcome: 'cached' };
  // Sightings of one article that overlap share a single lookup.
  const inflight = cache ? inflightLookups(cache) : null;
  let pending = inflight?.get(id);
  if (!pending) {
    pending = lookup(id, transport, allowedHosts, cache);
    inflight?.set(id, pending);
    pending.finally(() => inflight?.delete(id));
  }
  const { url, outcome } = await pending;
  return { link: url ?? link, outcome };
}

const inflightByCache = new WeakMap();
function inflightLookups(cache) {
  let inflight = inflightByCache.get(cache);
  if (!inflight) inflightByCache.set(cache, inflight = new Map());
  return inflight;
}

async function lookup(id, transport, allowedHosts, cache) {
  let decoded;
  try {
    decoded = await decode(id, transport);
  } catch {
    return { outcome: 'error' };
  }
  if (!decoded.url) return { outcome: decoded.outcome };
  // Google's answer for an id does not change, so an off-catalog one is kept
  // too: the Google link stands without asking again.
  const allowed = isAllowedPublisherUrl(decoded.url, allowedHosts);
  if (cache) {
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(id, allowed ? decoded.url : null);
  }
  return allowed ? { url: decoded.url, outcome: 'resolved' } : { outcome: 'off-catalog' };
}

// Google answers a cloud IP it is throttling with these; the proxy gets a
// residential exit instead.
const BLOCKED_STATUSES = new Set([403, 429, 503]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;
// An article page is about 600 KB; nothing Google should send comes close.
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** A response body as text, refusing one larger than `maxBytes` without reading past it. */
async function readCapped(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text) > maxBytes) throw new Error(`response larger than ${maxBytes} bytes`);
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`response larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

/**
 * A transport that fetches directly and, when the request throws or Google
 * refuses it, once more through `proxy` (a parsed proxy config for
 * `proxyFetchImpl`, from scripts/_proxy-utils.cjs). A direct attempt is
 * bounded by `timeoutMs`, a proxied one by `proxyTimeoutMs`: the ~600 KB
 * article page takes about 5 s through the tunnel.
 */
function createGoogleNewsTransport({ fetchImpl, proxyFetchImpl, proxy, timeoutMs = 5_000, proxyTimeoutMs = 10_000 }) {
  return async (url, { method, headers, body }) => {
    let direct;
    try {
      const res = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
      direct = { status: res.status, text: await readCapped(res, MAX_RESPONSE_BYTES) };
    } catch (err) {
      if (!proxy || !proxyFetchImpl) throw err;
    }
    if (direct && (!BLOCKED_STATUSES.has(direct.status) || !proxy || !proxyFetchImpl)) return direct;
    // proxyFetch times its tunnel and its response separately, and each
    // redirect starts over, so one deadline bounds the whole attempt. At the
    // deadline the hop in flight is aborted (proxyFetch closes its tunnel) and
    // no further hop starts.
    const deadline = Date.now() + proxyTimeoutMs;
    const controller = new AbortController();
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`proxy deadline of ${proxyTimeoutMs}ms passed`);
        controller.abort(err);
        reject(err);
      }, proxyTimeoutMs);
    });
    try {
      return await Promise.race([followProxied(url, { method, headers, body }, deadline, controller.signal), expired]);
    } finally {
      clearTimeout(timer);
    }
  };

  // proxyFetch returns a redirect as-is; follow Google's own, nowhere else.
  async function followProxied(url, init, deadline, signal) {
    let target = url;
    for (let hop = 0; ; hop++) {
      if (signal.aborted) throw signal.reason;
      const timeoutMs = Math.max(1, deadline - Date.now());
      const res = await proxyFetchImpl(target, proxy, { method: init.method, headers: init.headers, body: init.body, accept: init.headers.Accept ?? '*/*', timeoutMs, signal, maxResponseBytes: MAX_RESPONSE_BYTES });
      const next = REDIRECT_STATUSES.has(res.status) && res.location ? URL.parse(res.location, target) : null;
      if (next && hop < MAX_REDIRECTS && next.protocol === 'https:' && next.hostname === GOOGLE_NEWS_HOST) {
        target = next.href;
        continue;
      }
      return { status: res.status, text: Buffer.isBuffer(res.buffer) ? res.buffer.toString('utf8') : String(res.buffer ?? '') };
    }
  }
}

/**
 * `payload` with its link replaced by what `resolveLink` returns. Any failure
 * or empty answer returns `payload` itself, so an alert is never lost to it.
 *
 * The replaced link stays as `url`: the notification relay checks both fields
 * against the operator's blocked links, so a block on the Google link still
 * holds, and every sink sends `link` before `url`.
 */
async function payloadWithResolvedLink(payload, resolveLink) {
  if (!payload || typeof payload.link !== 'string' || !payload.link) return payload;
  try {
    const link = await resolveLink(payload.link);
    return typeof link === 'string' && link && link !== payload.link
      ? { ...payload, link, url: payload.url ?? payload.link }
      : payload;
  } catch {
    return payload;
  }
}

module.exports = {
  createGoogleNewsTransport,
  googleNewsArticleId,
  googleNewsSiteHosts,
  payloadWithResolvedLink,
  resolveGoogleNewsArticleLink,
};
