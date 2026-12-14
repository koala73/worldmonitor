#!/usr/bin/env node

import { loadEnvFile, CHROME_UA, runSeed } from './_seed-utils.mjs';
import { decodeHtmlEntities } from './_html-entities.mjs';
import { EU_PUBLIC_SAFETY_SOURCES } from './shared/eu-public-safety-sources.js';

loadEnvFile(import.meta.url);

const KEY_PREFIX = 'news:report-retention:v1';
const CANONICAL_KEY = `${KEY_PREFIX}:last-run`;
const REVOCATIONS_KEY = 'news:digest:revoked-urls:v1';
const ACTIVATION_KEY = 'seed-activated:news:eu-public-safety-reports';
const COMPLETION_META_KEY = 'seed-completion:news:eu-public-safety-reports';
const CACHE_TTL = 7200; // 120 min > 90-min health staleness budget (3x 30-min interval)
const RSS_MAX_BYTES = 1_500_000;
const MAX_BACKFILL_ITEMS = 100;
const MAX_RETENTION_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const FUTURE_TOLERANCE_MS = 10 * 60 * 1000;
const DEFAULT_MAX_AGE_MS = 7 * DAY_MS;
const CHUNK_SIZE = 25;

const TRACKING_PARAM_PREFIXES = ['utm_', 'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'at_medium', 'at_campaign', 'xtor'];

function asciiLower(s) {
  return s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function isTagBoundaryChar(ch) {
  return ch === '>' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '/';
}

function scanXmlBlocks(xml, tagName) {
  const lower = asciiLower(xml);
  const openToken = `<${asciiLower(tagName)}`;
  const closeToken = `</${asciiLower(tagName)}>`;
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
  const lower = asciiLower(block);
  const openToken = `<${asciiLower(tag)}`;
  const closeToken = `</${asciiLower(tag)}>`;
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

const FRENCH_NAMED_ENTITIES = {
  laquo: '\u00AB',
  raquo: '\u00BB',
  euro: '\u20AC',
  eacute: '\u00E9',
  egrave: '\u00E8',
  ecirc: '\u00EA',
  agrave: '\u00E0',
  ccedil: '\u00E7',
  ocirc: '\u00F4',
  ucirc: '\u00FB',
  ugrave: '\u00F9',
  icirc: '\u00EE',
  iuml: '\u00EF',
  oelig: '\u0153',
};

function decodeAllEntities(raw) {
  const stripped = raw.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1');
  return decodeHtmlEntities(stripped).replace(
    /&([a-zA-Z]+);/g,
    (match, name) => FRENCH_NAMED_ENTITIES[name.toLowerCase()] ?? match,
  );
}

function normalizeText(raw, maxChars) {
  const decoded = decodeAllEntities(raw)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFC');
  return decoded.length <= maxChars ? decoded : decoded.slice(0, maxChars).trimEnd();
}

function canonicalizeUrl(raw) {
  const cleaned = decodeAllEntities(raw).trim();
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

// Matches shared/hash.ts hashString byte-for-byte so scheduled and Edge paths produce identical reportIds.
function hashString(input) {
  let h = 0xcbf29ce484222325n;
  const FNV_PRIME = 0x100000001b3n;
  const MASK_52 = (1n << 52n) - 1n;
  for (let i = 0; i < input.length; i++) {
    h ^= BigInt(input.charCodeAt(i));
    h = (h * FNV_PRIME) & MASK_52;
  }
  return Number(h).toString(36);
}

export function computeScheduledReportId(sourceId, canonicalUrl) {
  return `${sourceIdPrefix(sourceId)}:${hashString(`${sourceId}\0${canonicalUrl}`)}`;
}

function utcDay(epochMs) {
  return new Date(epochMs).toISOString().slice(0, 10);
}

function listRetentionDays(nowMs, days) {
  const out = [];
  for (let i = 0; i < days; i++) out.push(utcDay(nowMs - i * DAY_MS));
  return out;
}

function computeBucketTtlSeconds(day, retentionDays, nowMs) {
  const clampedDays = Math.max(1, Math.min(retentionDays, MAX_RETENTION_DAYS));
  const dayStartMs = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(dayStartMs)) return (clampedDays + 1) * 86400;
  const remaining = Math.floor((dayStartMs + (clampedDays + 1) * DAY_MS - nowMs) / 1000);
  return Math.max(60, Math.min(remaining, (clampedDays + 1) * 86400));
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
  const data = await resp.json();
  if (!Array.isArray(data) || data.length !== commands.length) {
    throw new Error(`Upstash pipeline returned malformed response (expected ${commands.length} results)`);
  }
  const failed = data.find((entry) => entry && entry.error);
  if (failed) {
    throw new Error(`Upstash pipeline command failed: ${failed.error}`);
  }
  return data;
}

async function readRevokedSet() {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    return new Set();
  }
  const res = await upstashPipeline([['SMEMBERS', REVOCATIONS_KEY]]);
  if (!Array.isArray(res) || res.length !== 1 || res[0]?.error) {
    throw new Error(`Failed to read revocations set ${REVOCATIONS_KEY}`);
  }
  const raw = res[0]?.result;
  const normalized = new Set();
  if (Array.isArray(raw)) {
    for (const u of raw) {
      if (typeof u !== 'string') continue;
      normalized.add(u);
      const c = canonicalizeUrl(u);
      if (c) normalized.add(c);
    }
  }
  return normalized;
}

async function preloadActiveBuckets(nowMs) {
  const globalExistingById = new Map();
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    return globalExistingById;
  }
  const days = listRetentionDays(nowMs, MAX_RETENTION_DAYS);
  const commands = days.map((day) => ['HGETALL', `${KEY_PREFIX}:day:${day}`]);
  const res = await upstashPipeline(commands);
  if (!Array.isArray(res) || res.length !== days.length || res.some((r) => r?.error)) {
    throw new Error('Failed to preload active retention day buckets');
  }
  for (let i = 0; i < days.length; i++) {
    const day = days[i];
    const raw = res[i]?.result;
    const entries = Array.isArray(raw)
      ? Array.from({ length: Math.floor(raw.length / 2) }, (_, k) => [String(raw[k * 2]), String(raw[k * 2 + 1])])
      : raw && typeof raw === 'object'
        ? Object.entries(raw)
        : [];
    for (const [field, json] of entries) {
      try {
        const parsed = JSON.parse(json);
        if (parsed && typeof parsed.reportId === 'string') {
          const prior = globalExistingById.get(field);
          if (!prior || (parsed.revision ?? 1) >= (prior.report.revision ?? 1)) {
            globalExistingById.set(field, { day, report: parsed });
          }
        }
      } catch { /* skip malformed stored entry */ }
    }
  }
  return globalExistingById;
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
  // Fetch all upstream RSS feeds before snapshotting Redis buckets so concurrent Edge
  // dashboard writes during the network fetch window are not overwritten by a stale snapshot.
  const fetchedFeeds = [];
  for (const spec of EU_PUBLIC_SAFETY_SOURCES) {
    const fetched = await fetchFeedXml(spec.feedUrl, AbortSignal.timeout(12_000));
    fetchedFeeds.push({ spec, fetched });
  }

  const writeNow = Date.now();
  const revokedUrls = await readRevokedSet();
  const globalExistingById = await preloadActiveBuckets(writeNow);

  // Purge any previously stored reports whose canonical URL is now revoked.
  if (revokedUrls.size > 0 && globalExistingById.size > 0) {
    const toPurgeByDay = new Map();
    for (const [field, { day, report }] of globalExistingById.entries()) {
      const canon = canonicalizeUrl(report.canonicalUrl || '');
      if (revokedUrls.has(report.canonicalUrl) || (canon && revokedUrls.has(canon))) {
        const list = toPurgeByDay.get(day) ?? [];
        list.push(field);
        toPurgeByDay.set(day, list);
        globalExistingById.delete(field);
      }
    }
    for (const [day, fields] of toPurgeByDay.entries()) {
      await upstashPipeline([['HDEL', `${KEY_PREFIX}:day:${day}`, ...fields]]);
    }
  }

  let inputCount = 0;
  let storedCount = 0;
  let updatedCorrectionCount = 0;
  let rejectedCount = 0;
  const sources = [];

  for (const { spec, fetched } of fetchedFeeds) {
    if (!fetched.ok) {
      sources.push({ sourceId: spec.sourceId, status: 'fetch-error', errorCode: fetched.errorCode });
      continue;
    }
    const blocks = scanXmlBlocks(fetched.xml, 'item');
    inputCount += blocks.length;
    const byDay = new Map();
    const supersededByDay = new Map();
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

      const clampedPubMs = Math.min(pubMs, startedAt);
      const day = utcDay(clampedPubMs);
      const reportId = computeScheduledReportId(spec.sourceId, canonicalUrl);
      const permittedSnippet = spec.rights.snippetAllowed
        ? normalizeText(extractXmlTag(block, 'description'), spec.rights.maxSnippetChars)
        : '';
      const correctionId = normalizeText(extractXmlTag(block, 'guid'), 256) || null;

      const prior = globalExistingById.get(reportId);
      const existing = prior?.report;
      if (existing) {
        if (clampedPubMs < existing.sourcePublishedAt) { continue; }
        const sameContent =
          existing.title === title &&
          existing.permittedSnippet === permittedSnippet &&
          existing.correctionId === correctionId &&
          existing.sourcePublishedAt === clampedPubMs;
        if (sameContent) { continue; }
      }

      const record = {
        reportId,
        sourceId: spec.sourceId,
        category: spec.category,
        language: spec.language,
        canonicalUrl,
        title,
        permittedSnippet,
        sourcePublishedAt: clampedPubMs,
        ingestedAt: startedAt,
        correctionId,
        revision: existing ? (existing.revision ?? 1) + 1 : 1,
        geographicScope: spec.geographicScope,
        eventLocation: null,
        rights: spec.rights,
        retainedFrom: 'scheduled-ingestion',
      };
      const arr = byDay.get(day) ?? [];
      arr.push([reportId, JSON.stringify(record)]);
      byDay.set(day, arr);
      globalExistingById.set(reportId, { day, report: record });
      if (prior && prior.day !== day) {
        const stale = supersededByDay.get(prior.day) ?? [];
        stale.push(reportId);
        supersededByDay.set(prior.day, stale);
      }
      if (existing) updatedCorrectionCount++;
      else storedCount++;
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
    }
    for (const [oldDay, fields] of supersededByDay.entries()) {
      await upstashPipeline([['HDEL', `${KEY_PREFIX}:day:${oldDay}`, ...fields]]);
    }

    sources.push({ sourceId: spec.sourceId, status: 'ok', kept });
  }

  return {
    startedAt,
    finishedAt: Date.now(),
    inputCount,
    storedCount,
    updatedCorrectionCount,
    rejectedCount,
    sources,
  };
}

function validate(summary) {
  return Boolean(summary && typeof summary.finishedAt === 'number' && Array.isArray(summary.sources));
}

export function declareRecords(summary) {
  return (summary?.storedCount ?? 0) + (summary?.updatedCorrectionCount ?? 0);
}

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
      const completedAt = Date.now();
      await upstashPipeline([
        ['SET', ACTIVATION_KEY, '1'],
        ['SET', COMPLETION_META_KEY, JSON.stringify({ completedAt }), 'EX', CACHE_TTL],
      ]);
    },
  }).catch((err) => {
    const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
    console.error('FATAL:', (err.message || err) + cause);
    process.exit(1);
  });
}
