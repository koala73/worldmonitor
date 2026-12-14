#!/usr/bin/env node

import { loadEnvFile, CHROME_UA, runSeed } from './_seed-utils.mjs';
import { decodeHtmlEntities } from './_html-entities.mjs';
import { EU_PUBLIC_SAFETY_SOURCES } from './shared/eu-public-safety-sources.js';

loadEnvFile(import.meta.url);

const KEY_PREFIX = 'news:report-retention:v1';
const CANONICAL_KEY = `${KEY_PREFIX}:last-run`;
const REVOCATIONS_KEY = 'news:digest:revoked-urls:v1';
const CACHE_TTL = 7200; // 120 min > 90-min health staleness budget (3x 30-min interval)
const RSS_MAX_BYTES = 1_500_000;
const MAX_BACKFILL_ITEMS = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const FUTURE_TOLERANCE_MS = 10 * 60 * 1000;
const DEFAULT_MAX_AGE_MS = 7 * DAY_MS;
const CHUNK_SIZE = 25;

const TRACKING_PARAM_PREFIXES = ['utm_', 'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'at_medium', 'at_campaign', 'xtor'];

function isTagBoundaryChar(ch) {
  return ch === '>' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '/';
}

function scanXmlBlocks(xml, tagName) {
  const lower = xml.toLowerCase();
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  const blocks = [];
  let cursor = 0;
  while (cursor < lower.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start < 0) break;
    const afterName = start + openToken.length;
    if (!isTagBoundaryChar(lower[afterName])) { cursor = afterName; continue; }
    const openEnd = lower.indexOf('>', afterName);
    if (openEnd < 0) break;
    if (lower[openEnd - 1] === '/') { cursor = openEnd + 1; continue; }
    const closeStart = lower.indexOf(closeToken, openEnd + 1);
    if (closeStart < 0) break;
    blocks.push(xml.slice(openEnd + 1, closeStart));
    cursor = closeStart + closeToken.length;
  }
  return blocks;
}

function extractXmlTag(block, tag) {
  const lower = block.toLowerCase();
  const openToken = `<${tag.toLowerCase()}`;
  const closeToken = `</${tag.toLowerCase()}>`;
  let cursor = 0;
  while (cursor < lower.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start < 0) return '';
    const afterName = start + openToken.length;
    if (!isTagBoundaryChar(lower[afterName])) { cursor = afterName; continue; }
    const openEnd = lower.indexOf('>', afterName);
    if (openEnd < 0) return '';
    if (lower[openEnd - 1] === '/') { cursor = openEnd + 1; continue; }
    const closeStart = lower.indexOf(closeToken, openEnd + 1);
    if (closeStart < 0) return '';
    return block.slice(openEnd + 1, closeStart).trim();
  }
  return '';
}

function normalizeText(raw, maxChars) {
  const stripped = raw.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1');
  const decoded = decodeHtmlEntities(stripped).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().normalize('NFC');
  return decoded.length <= maxChars ? decoded : decoded.slice(0, maxChars).trim();
}

function canonicalizeUrl(raw) {
  const cleaned = decodeHtmlEntities(raw.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1')).trim();
  if (!cleaned) return null;
  let parsed;
  try { parsed = new URL(cleaned); } catch { return null; }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return null;
  parsed.hostname = parsed.hostname.toLowerCase();
  parsed.hash = '';
  const kept = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lk = k.toLowerCase();
    if (!TRACKING_PARAM_PREFIXES.some((p) => lk === p || lk.startsWith(p))) kept.push([k, v]);
  }
  kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  parsed.search = '';
  for (const [k, v] of kept) parsed.searchParams.append(k, v);
  return parsed.toString();
}

function sourceIdPrefix(sourceId) {
  return sourceId
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'src';
}

function hashReportId(sourceId, canonicalUrl) {
  const input = `${sourceId}\0${canonicalUrl}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x01000193) >>> 0;
  }
  return `${sourceIdPrefix(sourceId)}:rep_${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function utcDay(epochMs) {
  return new Date(epochMs).toISOString().slice(0, 10);
}

function computeBucketTtlSeconds(day, retentionDays, nowMs) {
  const dayStartMs = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(dayStartMs)) return retentionDays * 86400;
  const remaining = Math.floor((dayStartMs + retentionDays * DAY_MS - nowMs) / 1000);
  return Math.max(60, Math.min(remaining, retentionDays * 86400));
}

async function upstashPipeline(commands) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token || commands.length === 0) return [];
  const resp = await globalThis.fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) throw new Error(`Upstash pipeline HTTP ${resp.status}`);
  return resp.json();
}

async function readRevokedSet() {
  const res = await upstashPipeline([['GET', REVOCATIONS_KEY]]);
  const raw = res?.[0]?.result;
  const normalized = new Set();
  if (typeof raw === 'string' && raw) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        for (const u of arr) {
          if (typeof u !== 'string') continue;
          normalized.add(u);
          const c = canonicalizeUrl(u);
          if (c) normalized.add(c);
        }
      }
    } catch { /* ignore malformed revocation payload */ }
  }
  return normalized;
}

export async function fetchFeedXml(feedUrl, signal) {
  try {
    const resp = await globalThis.fetch(feedUrl, {
      headers: {
        'User-Agent': CHROME_UA,
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1',
      },
      redirect: 'follow',
      signal,
    });
    if (!resp.ok) return { ok: false, errorCode: `HTTP_${resp.status}` };
    if (!resp.body) {
      const text = await resp.text();
      return { ok: true, xml: text.length > RSS_MAX_BYTES ? text.slice(0, RSS_MAX_BYTES) : text };
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = RSS_MAX_BYTES - totalBytes;
        if (remaining <= 0) {
          await reader.cancel();
          break;
        }
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        chunks.push(decoder.decode(slice, { stream: true }));
        totalBytes += slice.byteLength;
        if (totalBytes >= RSS_MAX_BYTES) {
          await reader.cancel();
          break;
        }
      }
      chunks.push(decoder.decode());
    } finally {
      reader.releaseLock();
    }
    return { ok: true, xml: chunks.join('') };
  } catch (err) {
    const code = err && typeof err === 'object' && 'name' in err && err.name === 'AbortError' ? 'TIMEOUT' : 'FETCH_ERROR';
    return { ok: false, errorCode: code };
  }
}

export async function seedEuPublicSafetyReports() {
  const startedAt = Date.now();
  const revokedUrls = await readRevokedSet();
  let inputCount = 0;
  let storedCount = 0;
  let rejectedCount = 0;
  const sources = [];

  for (const spec of EU_PUBLIC_SAFETY_SOURCES) {
    const fetched = await fetchFeedXml(spec.feedUrl, AbortSignal.timeout(12_000));
    if (!fetched.ok) {
      sources.push({ sourceId: spec.sourceId, status: 'fetch-error', errorCode: fetched.errorCode });
      continue;
    }
    const blocks = scanXmlBlocks(fetched.xml, 'item');
    inputCount += blocks.length;
    const byDay = new Map();
    let kept = 0;

    for (const block of blocks) {
      if (kept >= MAX_BACKFILL_ITEMS) { rejectedCount++; continue; }
      const title = normalizeText(extractXmlTag(block, 'title'), 320);
      const canonicalUrl = canonicalizeUrl(extractXmlTag(block, 'link'));
      const rawDate = extractXmlTag(block, 'pubDate') || extractXmlTag(block, 'dc:date') || extractXmlTag(block, 'published');
      const pubMs = rawDate ? new Date(rawDate.replace(/\bCET\b/g, '+0100').replace(/\bCEST\b/g, '+0200')).getTime() : Number.NaN;
      if (!title || !canonicalUrl || !Number.isFinite(pubMs) || pubMs > startedAt + FUTURE_TOLERANCE_MS || pubMs < startedAt - DEFAULT_MAX_AGE_MS) {
        rejectedCount++;
        continue;
      }
      if (revokedUrls.has(canonicalUrl)) { rejectedCount++; continue; }
      const host = new URL(canonicalUrl).hostname;
      if (!spec.allowedLinkHosts.some((h) => host === h || host.endsWith(`.${h}`))) { rejectedCount++; continue; }

      const day = utcDay(pubMs);
      const reportId = hashReportId(spec.sourceId, canonicalUrl);
      const record = {
        reportId,
        sourceId: spec.sourceId,
        category: spec.category,
        language: spec.language,
        canonicalUrl,
        title,
        permittedSnippet: spec.rights.snippetAllowed
          ? normalizeText(extractXmlTag(block, 'description'), spec.rights.maxSnippetChars)
          : '',
        sourcePublishedAt: Math.min(pubMs, startedAt),
        ingestedAt: startedAt,
        correctionId: normalizeText(extractXmlTag(block, 'guid'), 256) || null,
        revision: 1,
        geographicScope: spec.geographicScope,
        eventLocation: null,
        rights: spec.rights,
        retainedFrom: 'scheduled-ingestion',
      };
      const arr = byDay.get(day) ?? [];
      arr.push([reportId, JSON.stringify(record)]);
      byDay.set(day, arr);
      kept++;
    }

    for (const [day, entries] of byDay.entries()) {
      const key = `${KEY_PREFIX}:day:${day}`;
      const ttl = computeBucketTtlSeconds(day, spec.rights.retentionDays, startedAt);
      for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
        const chunk = entries.slice(i, i + CHUNK_SIZE);
        const args = ['HSET', key];
        for (const [f, v] of chunk) args.push(f, v);
        await upstashPipeline([args, ['EXPIRE', key, ttl]]);
      }
      storedCount += entries.length;
    }

    sources.push({ sourceId: spec.sourceId, status: 'ok', kept });
  }

  return {
    startedAt,
    finishedAt: Date.now(),
    inputCount,
    storedCount,
    rejectedCount,
    sources,
  };
}

function validate(summary) {
  return Boolean(summary && typeof summary.finishedAt === 'number' && Array.isArray(summary.sources));
}

export function declareRecords(summary) {
  return summary?.storedCount ?? 0;
}

const ACTIVATION_KEY = 'seed-activated:news:eu-public-safety-reports';

const isMain = process.argv[1]?.endsWith('seed-eu-public-safety-reports.mjs');
if (isMain) {
  runSeed('news', 'eu-public-safety-reports', CANONICAL_KEY, seedEuPublicSafetyReports, {
    validateFn: validate,
    ttlSeconds: CACHE_TTL,
    sourceVersion: 'eu-public-safety-reports-v1',
    recordCount: declareRecords,
    declareRecords,
    zeroIsValid: true,
    schemaVersion: 1,
    maxStaleMin: 90,
    afterFreshness: async () => {
      await upstashPipeline([['SET', ACTIVATION_KEY, '1']]);
    },
  }).catch((err) => {
    const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
    console.error('FATAL:', (err.message || err) + cause);
    process.exit(1);
  });
}
