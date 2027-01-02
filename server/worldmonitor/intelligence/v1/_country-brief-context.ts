// Shared (anonymous-tier) grounding context for the country intel brief.
//
// Why this exists: the v3 cache key hashed the CALLER-supplied context
// snapshot. Anonymous dashboard traffic rebuilds that snapshot from live
// data, so every visitor minted a fresh key and the 6h TTL was illusory —
// ~6.4k uncached LLM generations/day (#4892). Anonymous callers now share
// one server-grounded cache entry per (country, lang, energy-year); the
// caller-personalized path is reserved for premium requests, whose volume
// is small and whose auth makes per-context keys affordable.
//
// The grounding assembly mirrors the MCP `get_country_brief` tool
// (api/mcp/registry/rpc-tools.ts), which already built the same
// "Brief source articles / Headlines" block from the news digest — the
// server is simply the right place to do it once for everyone.

import { getCachedJson } from '../../../_shared/redis';
import { filterRevokedUrls, readRevokedUrlSet } from '../../../_shared/digest-revocations';
import { sanitizeForPromptLine } from '../../../_shared/llm-sanitize.js';
import { countryMentionTerms, mentionsCountry } from '../../../../shared/country-mention.js';
import { isBriefRelevantTitle } from '../../../../shared/brief-relevance.js';
import { headlineWithoutPublisher } from '../../../../shared/headline-publisher.js';

const DIGEST_KEY_EN = 'news:digest:v1:full:en';
const ALERT_POOL_KEY_EN = 'news:alert-pool:v2:full';
const MAX_GROUNDING_ITEMS = 15;
const MAX_SOURCES = 6;
const MAX_CONTEXT_CHARS = 4000;

export interface SharedBriefSource {
  title: string;
  source: string;
  url: string;
  publishedAt: string;
}

export interface SharedCountryContext {
  contextSnapshot: string;
  sources: SharedBriefSource[];
}

const EMPTY_CONTEXT: SharedCountryContext = { contextSnapshot: '', sources: [] };

export interface CountryIntelCacheKeyOpts {
  countryCode: string;
  lang: string;
  isPremium: boolean;
  /** 16-char SHA prefix of effective sources and any used caller context; 'base' when absent. Premium-only. */
  contextHash: string;
  /** Full 64-char SHA-256 hex of the premium framework, or ''. Premium-only input. */
  frameworkHash: string;
  /** OWID energy data-year, or '' when unavailable. */
  energyYear: string;
  /** Audited primary-energy import data-year, or '' when unavailable. */
  energyImportYear: string;
  /** NOTAM-closed or -restricted monitored airports, e.g. 'OEJN:closed'; '' when none. */
  airportTag?: string;
  /** Digest of the country's confirmed watched-site change flags; '' when none. */
  imageryTag?: string;
}

export function deriveCountryIntelCacheKey(opts: CountryIntelCacheKeyOpts): string {
  // v9 retires headline-only briefs: their empty-section disclaimers and
  // "withheld" notices, and their grounding on sports and global items.
  const energyTag = opts.energyYear ? `:e${opts.energyYear}` : '';
  const energyImportTag = opts.energyImportYear ? `:i${opts.energyImportYear}` : '';
  // A closure that starts or ends re-keys the brief instead of waiting out
  // the 6h cache; countries with no NOTAM keep their existing key.
  const airportTag = opts.airportTag ? `:a${opts.airportTag}` : '';
  // Likewise a newly confirmed satellite imagery change re-keys the brief.
  const imageryTag = opts.imageryTag ? `:o${opts.imageryTag}` : '';
  // English v13 and non-English v10 (#11217): prompt titles no longer carry the publisher byline.
  const version = opts.lang === 'en' ? 'v13' : 'v10';
  if (!opts.isPremium) {
    // Anonymous tier: caller inputs must not reach the key, or the shared
    // cache degenerates back into a per-caller one (and one caller's
    // context could mint entries served to everyone).
    return `ci-sebuf:${version}:${opts.countryCode}:${opts.lang}:shared${energyTag}${energyImportTag}${airportTag}${imageryTag}`;
  }
  // Retire premium entries whose parsed sources could differ from their hashed context.
  const premiumVersion = opts.lang === 'en' ? 'v14' : 'v11';
  const fw = opts.frameworkHash ? `:${opts.frameworkHash}` : '';
  const context = opts.lang === 'en' && !opts.frameworkHash ? `sources:${opts.contextHash}` : opts.contextHash;
  return `ci-sebuf:${premiumVersion}:${opts.countryCode}:${opts.lang}:${context}${fw}${energyTag}${energyImportTag}${airportTag}${imageryTag}`;
}

interface DigestItemForBrief {
  title?: unknown;
  snippet?: unknown;
  source?: unknown;
  link?: unknown;
  url?: unknown;
  pubDate?: unknown;
  publishedAt?: unknown;
  date?: unknown;
}

// Local copy of chat-analyst-context's flattenDigest: importing that module
// here would pull the whole analyst context assembly into this handler's
// edge bundle for 15 lines of shape-tolerant flattening.
function flattenDigest(digest: unknown): DigestItemForBrief[] {
  if (!digest || typeof digest !== 'object') return [];
  if (Array.isArray(digest)) return digest as DigestItemForBrief[];
  const d = digest as Record<string, unknown>;
  if (d.categories && typeof d.categories === 'object') {
    const items: DigestItemForBrief[] = [];
    for (const bucket of Object.values(d.categories as Record<string, unknown>)) {
      const b = bucket as Record<string, unknown>;
      if (Array.isArray(b.items)) items.push(...(b.items as DigestItemForBrief[]));
    }
    return items;
  }
  if (Array.isArray(d.items)) return d.items as DigestItemForBrief[];
  return [];
}

function clipText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > maxLen ? `${text.slice(0, maxLen - 1).trim()}...` : text;
}

function normalizeUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : '';
  } catch {
    return '';
  }
}

/** Revoked URLs in the form a brief cites them; the set itself holds raw feed links. */
export function citedForms(urls: ReadonlySet<string>): Set<string> {
  return new Set([...urls].map(normalizeUrl).filter(Boolean));
}

function normalizeDate(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function collectBriefSources(items: DigestItemForBrief[], maxSources = MAX_SOURCES): SharedBriefSource[] {
  const out: SharedBriefSource[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const url = normalizeUrl(item.link ?? item.url);
    const title = clipText(item.title, 160);
    const source = clipText(item.source, 80);
    if (!url || !title || !source || seen.has(url)) continue;
    out.push({ title, source, url, publishedAt: normalizeDate(item.publishedAt ?? item.pubDate ?? item.date) });
    seen.add(url);
    if (out.length >= maxSources) break;
  }
  return out;
}

function briefSourceContextLines(sources: SharedBriefSource[]): string[] {
  return sources.map((source, index) => {
    const payload: Record<string, string> = { title: source.title, source: source.source, url: source.url };
    if (source.publishedAt) payload.publishedAt = source.publishedAt;
    return `Source [${index + 1}]: ${JSON.stringify(payload)}`;
  });
}

export function buildSharedCountryContext(
  digest: unknown,
  countryCode: string,
  revokedUrls: ReadonlySet<string> = new Set(),
  alertPool?: unknown,
): SharedCountryContext {
  // #7084: the stored digest body is deliberately UNFILTERED so a lifted
  // revocation restores its items, which means every reader of
  // news:digest:v1:* has to apply the operator suppression set itself. Skipping
  // it here published a revoked URL in this brief's `sources[]` — and the brief
  // is cached for 6h, so it outlived the digest's own TTL.
  const revokedCitations = citedForms(revokedUrls);
  // Country matching is the shared matcher (shared/country-mention.js):
  // display names, aliases and case-sensitive demonyms, bare ISO codes only
  // for the allowlist. The local copy this replaced matched every uppercase
  // code token, which was safe for "US announces…" and wrong for "African
  // Union (AU)", "2pm ET" or "CM Maryam" — the defect the corpus freeze
  // published (#7748). Raw text, NOT lowercased: demonyms are case-sensitive.
  const terms = countryMentionTerms(countryCode);
  // Sports, entertainment and awards items mention a country without saying
  // anything about its situation (shared/brief-relevance.js).
  const seenUrls = new Set<string>();
  const collectCountryMatches = (raw: unknown): DigestItemForBrief[] => {
    const out: DigestItemForBrief[] = [];
    for (const item of flattenDigest(raw)) {
      if (typeof item.title !== 'string' || item.title.length === 0) continue;
      const text = `${item.title}\n\n${typeof item.snippet === 'string' ? item.snippet : ''}`;
      if (!mentionsCountry(text, terms) || !isBriefRelevantTitle(item.title)) continue;
      const normalized = normalizeUrl(item.link ?? item.url);
      if (normalized) {
        if (seenUrls.has(normalized)) continue;
        if (revokedCitations.size > 0 && revokedCitations.has(normalized)) continue;
        seenUrls.add(normalized);
      }
      out.push(item);
    }
    return filterRevokedUrls(out, revokedUrls).kept;
  };
  const digestMatches = collectCountryMatches(digest);
  const poolMatches = collectCountryMatches(alertPool);

  // No relevant country match → no grounding. The old fallback to top global
  // items produced briefs that read as claims about a country no headline
  // covered; the handler's empty path is the honest answer.
  if (digestMatches.length === 0 && poolMatches.length === 0) return EMPTY_CONTEXT;

  // Reserve source and headline slots for relevant unserved alert-pool items so
  // high-volume countries (>=15 digest items) still surface fresh unserved news.
  let groundingItems: DigestItemForBrief[];
  let reservedHeadlineCount = 0;
  if (poolMatches.length === 0) {
    groundingItems = digestMatches.slice(0, MAX_GROUNDING_ITEMS);
  } else if (digestMatches.length === 0) {
    groundingItems = poolMatches.slice(0, MAX_GROUNDING_ITEMS);
    reservedHeadlineCount = Math.min(groundingItems.length, 5);
  } else {
    const leadPoolCount = Math.min(poolMatches.length, 2);
    const leadDigestCount = Math.min(digestMatches.length, MAX_SOURCES - leadPoolCount);
    const totalPoolTarget = Math.min(poolMatches.length, 5);
    const remainingDigest = digestMatches.slice(leadDigestCount);
    const remainingPool = poolMatches.slice(leadPoolCount);
    const extraPoolCount = Math.min(remainingPool.length, totalPoolTarget - leadPoolCount);
    const extraDigestCount = Math.min(
      remainingDigest.length,
      Math.max(0, MAX_GROUNDING_ITEMS - leadDigestCount - leadPoolCount - extraPoolCount),
    );
    groundingItems = [
      ...digestMatches.slice(0, leadDigestCount),
      ...poolMatches.slice(0, leadPoolCount),
      ...remainingPool.slice(0, extraPoolCount),
      ...remainingDigest.slice(0, extraDigestCount),
    ];
    reservedHeadlineCount = leadDigestCount + totalPoolTarget;
    if (groundingItems.length < MAX_GROUNDING_ITEMS) {
      const restDigest = remainingDigest.slice(extraDigestCount);
      const restPool = remainingPool.slice(extraPoolCount);
      groundingItems.push(...restDigest, ...restPool);
      groundingItems = groundingItems.slice(0, MAX_GROUNDING_ITEMS);
    }
  }
  const sources = collectBriefSources(groundingItems);
  const sourceLines = sources.length > 0 ? ['Brief source articles:', ...briefSourceContextLines(sources)] : [];
  // Digest titles are feed-derived and land one-per-line under a 'Headlines:'
  // marker, so this block carried both gaps #5857 closed elsewhere: no #3724
  // content sanitization at all, and no delimiter guard -- a single newline in
  // a title forges an extra headline the brief reads as a real story. (The
  // sibling source lines above are accidentally safe only because
  // JSON.stringify escapes the newline.)
  const headlineLines = groundingItems
    .map((item) => (typeof item.title === 'string'
      ? clipText(
        sanitizeForPromptLine(headlineWithoutPublisher(item.title, String(item.link ?? item.url ?? ''), String(item.source ?? ''))),
        160,
      )
      : ''))
    .filter(Boolean);
  // Reserve room for the Headlines block (at minimum the lead + reserved pool
  // headlines) before packing Source lines, so long Google News URLs cannot
  // push reserved alert-pool headlines past MAX_CONTEXT_CHARS while `sources`
  // keeps every full URL untouched.
  const minReservedHeadlines = reservedHeadlineCount > 0
    ? Math.min(headlineLines.length, reservedHeadlineCount)
    : Math.min(headlineLines.length, 6);
  const minHeadlinesChars = ['Headlines:', ...headlineLines.slice(0, minReservedHeadlines)].join('\n').length;
  const maxSourceChars = Math.max(0, MAX_CONTEXT_CHARS - minHeadlinesChars - 1);
  const fittedSourceLines: string[] = [];
  if (sourceLines.length > 1) {
    let used = sourceLines[0]!.length;
    for (let i = 1; i < sourceLines.length; i += 1) {
      const next = sourceLines[i]!;
      if (used + 1 + next.length > maxSourceChars) break;
      if (fittedSourceLines.length === 0) fittedSourceLines.push(sourceLines[0]!);
      fittedSourceLines.push(next);
      used += 1 + next.length;
    }
  }
  const contextSnapshot = [...fittedSourceLines, 'Headlines:', ...headlineLines].join('\n').slice(0, MAX_CONTEXT_CHARS);
  return { contextSnapshot, sources };
}

export async function fetchSharedCountryContext(countryCode: string): Promise<SharedCountryContext> {
  try {
    const [digest, alertPool, revoked] = await Promise.all([
      getCachedJson(DIGEST_KEY_EN, true),
      getCachedJson(ALERT_POOL_KEY_EN, true).catch(() => null),
      // Fresh, not memoized: a set from before a new SADD would ground a brief
      // that the serve-time check then has to discard and pay to rebuild.
      readRevokedUrlSet({ fresh: true }),
    ]);
    // Fail CLOSED on an unreadable suppression set, matching the digest
    // endpoint's own replay tiers: this brief is cached for 6h, so grounding it
    // on content we could not check would outlive the incident that caused it.
    if (!revoked.readable) return EMPTY_CONTEXT;
    return buildSharedCountryContext(digest, countryCode, revoked.urls, alertPool);
  } catch {
    return EMPTY_CONTEXT;
  }
}
