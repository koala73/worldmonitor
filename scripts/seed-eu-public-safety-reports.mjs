#!/usr/bin/env node

import { randomInt } from 'node:crypto';
import { Agent, Dispatcher1Wrapper } from 'undici';
import {
  loadEnvFile,
  CHROME_UA,
  allSettledWithConcurrency,
  getBundleSectionTimeoutMs,
  runSeed,
  withRetry,
  SEED_REDIS_RETRY_ATTEMPTS,
  SEED_REDIS_RETRY_BASE_MS,
  isRetryableHttpStatus,
  getResponseHeader,
  parseRetryAfterUncappedMs,
  MAX_RETRY_AFTER_MS,
} from './_seed-utils.mjs';
import proxyUtils from './_proxy-utils.cjs';
import ssrf from './lib/notification-webhook-ssrf.cjs';
import { usIncidentSources, USGS, NWS, CBS, isUsMedia } from './shared/us-public-safety-sources.js';
import { US_LOCAL_FEEDS } from './shared/us-local-feeds.js';
import { fetchApprovedWeatherJson } from './_weather-alert-select.mjs';
import { usQuakes, usLocality, nwsNotices } from './shared/us-incident-evidence.mjs';
import { EU_PUBLIC_SAFETY_SOURCES } from './shared/eu-public-safety-sources.js';
import {
  SOURCE_BYTES,
  DAY_BYTES,
  boundedReportText,
  ingestionGaps,
  budgetOmissionEntry,
  decodeHtmlEntities,
  extractAtomLink,
  normalizeReportZone,
  readReportsCommand,
  writeReportsCommand,
} from './shared/report-retention.mjs';

loadEnvFile(import.meta.url);

const KEY_PREFIX = 'news:report-retention:v1';
const CANONICAL_KEY = `${KEY_PREFIX}:last-run`;
const REVOCATIONS_KEY = 'news:digest:revoked-urls:v1';
const ACTIVATION_KEY = 'seed-activated:news:eu-public-safety-reports';
const COMPLETION_META_KEY = 'seed-completion:news:eu-public-safety-reports';
const CACHE_TTL = 7200; // 120 min > 90-min health staleness budget (3x 30-min interval)
const RSS_MAX_BYTES = 1_500_000;
const MAX_BACKFILL_ITEMS = 100;
// Reserve one existing source quota each for USGS and CBS in the shared US hash.
const LOCAL_BYTES = Math.floor((DAY_BYTES - 2 * SOURCE_BYTES) / US_LOCAL_FEEDS.length);
// Keep room for corrections on their publication date without growing the daily hash.
const LOCAL_NEW_BYTES = LOCAL_BYTES - 2048;
const US_WITHDRAWN_TITLE = 'Location withdrawn';
const MAX_TITLE_CHARS = 500;
const MAX_URL_CHARS = 2048;
const DAY_MS = 24 * 60 * 60 * 1000;
const FUTURE_TOLERANCE_MS = 10 * 60 * 1000;
const DEFAULT_MAX_AGE_MS = 7 * DAY_MS;
const BASE_RETRY_MS = 5 * 60 * 1000;
const MAX_RETRY_MS = 60 * 60 * 1000;
const CHECKPOINT_TTL_SECONDS = 30 * 86400;
const FETCH_TIMEOUT_MS = 10_000;
const FR_PROXY_TIMEOUT_MS = 15_000;
const FR_PROXY_EXITS = 3;
const FR_PROXIED_HOSTS = new Set(['www.sudouest.fr', 'www.nicematin.com']);
const RETRYABLE_PROXY_STATUSES = new Set([403, 406, 429]);
const MAX_REDIRECTS = 3;
const CHUNK_SIZE = 100;

// Matches TRACKING_QUERY_PARAMS + utm_* in server/worldmonitor/news/v1/_report-retention.ts.
const TRACKING_QUERY_PARAMS = new Set([
  'at_medium',
  'at_locale',
  'at_campaign',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'xtor',
  'ref',
]);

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

function stripCdata(input) {
  const lastEnd = input.lastIndexOf(']]>');
  if (lastEnd < 0) return input;
  const parts = [];
  let cursor = 0;
  while (cursor <= lastEnd) {
    const start = input.indexOf('<![CDATA[', cursor);
    if (start < 0 || start > lastEnd) {
      parts.push(input.slice(cursor, lastEnd + 3));
      break;
    }
    const end = input.indexOf(']]>', start + 9);
    if (end < 0) {
      parts.push(input.slice(cursor, lastEnd + 3));
      break;
    }
    if (start > cursor) parts.push(input.slice(cursor, start));
    parts.push(input.slice(start + 9, end));
    cursor = end + 3;
  }
  if (lastEnd + 3 < input.length) parts.push(input.slice(lastEnd + 3));
  return parts.join('');
}

function decodeAllEntities(raw) {
  return decodeHtmlEntities(stripCdata(raw));
}

function stripHtmlTags(input) {
  const lastClose = input.lastIndexOf('>');
  if (lastClose < 0) return input;
  const parts = [];
  let cursor = 0;
  while (cursor <= lastClose) {
    const open = input.indexOf('<', cursor);
    if (open < 0 || open > lastClose) {
      parts.push(input.slice(cursor, lastClose + 1));
      break;
    }
    const close = input.indexOf('>', open + 1);
    if (close < 0) {
      parts.push(input.slice(cursor, lastClose + 1));
      break;
    }
    if (open > cursor) parts.push(input.slice(cursor, open));
    parts.push(' ');
    cursor = close + 1;
  }
  if (lastClose + 1 < input.length) parts.push(input.slice(lastClose + 1));
  return parts.join('');
}

function normalizeText(raw, maxChars) {
  const decoded = stripHtmlTags(decodeAllEntities(boundedReportText(raw, maxChars)))
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFC');
  return decoded.length <= maxChars ? decoded : decoded.slice(0, maxChars).trimEnd();
}

function canonicalizeUrl(raw) {
  if (raw.length > 8192) return null;
  const trimmed = decodeAllEntities(raw).trim();
  if (!trimmed) return null;
  const unwrapped = trimmed.replace(/^https?:\/\/[^/?#*]+\/[^*?#]*\*(?=https?:\/\/)/i, '');
  if (!/^https?:\/\//i.test(unwrapped)) return null;
  let parsed;
  try { parsed = new URL(unwrapped); } catch { return null; }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return null;
  parsed.hash = '';
  const filtered = new URLSearchParams();
  for (const [k, v] of parsed.searchParams.entries()) {
    const lk = k.toLowerCase();
    if (!lk.startsWith('utm_') && !TRACKING_QUERY_PARAMS.has(lk)) filtered.append(k, v);
  }
  filtered.sort();
  parsed.search = filtered.toString();
  const out = parsed.href;
  return out.length <= MAX_URL_CHARS ? out : null;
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

export function checkpointKey(sourceId) {
  return `${KEY_PREFIX}:checkpoint:${hashString(sourceId)}`;
}

function computeRetryDelayMs(consecutiveFailures) {
  if (consecutiveFailures <= 0) return 0;
  return Math.min(MAX_RETRY_MS, BASE_RETRY_MS * Math.pow(2, consecutiveFailures - 1));
}

function utcDay(epochMs) {
  return new Date(epochMs).toISOString().slice(0, 10);
}

function listRetentionDays(nowMs, days) {
  const out = [];
  for (let i = 0; i <= days; i++) out.push(utcDay(nowMs - i * DAY_MS));
  return out;
}

function isAllowedHost(hostname, allowedHosts) {
  const h = hostname.toLowerCase();
  return allowedHosts.some((allowed) => h === allowed || h.endsWith(`.${allowed}`));
}

async function upstashPipeline(commands) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token || commands.length === 0) return [];
  return withRetry(
    async () => {
      const resp = await globalThis.fetch(`${url}/pipeline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(commands),
        signal: AbortSignal.timeout(10_000),
      });
      if (!resp.ok) {
        const err = new Error(`Upstash pipeline HTTP ${resp.status}`);
        err.httpStatus = resp.status;
        if (!isRetryableHttpStatus(resp.status)) {
          err.nonRetryable = true;
        } else if (resp.status === 429) {
          const retryAfterMs = parseRetryAfterUncappedMs(getResponseHeader(resp.headers, 'Retry-After'));
          if (retryAfterMs != null) {
            err.retryAfterMs = retryAfterMs;
            if (retryAfterMs > MAX_RETRY_AFTER_MS) err.nonRetryable = true;
          }
        }
        throw err;
      }
      const data = await resp.json();
      if (!Array.isArray(data) || data.length !== commands.length) {
        throw new Error(`Upstash pipeline returned malformed response (expected ${commands.length} results)`);
      }
      const failed = data.find((entry) => entry && entry.error);
      if (failed) {
        const err = new Error(`Upstash pipeline command failed: ${failed.error}`);
        err.nonRetryable = true;
        throw err;
      }
      return data;
    },
    SEED_REDIS_RETRY_ATTEMPTS - 1,
    SEED_REDIS_RETRY_BASE_MS,
  );
}

async function readRevokedSet() {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    return new Set();
  }
  const res = await upstashPipeline([['SMEMBERS', REVOCATIONS_KEY]]);
  const raw = res[0]?.result;
  if (!Array.isArray(raw)) {
    throw new Error('Invalid revocation set');
  }
  const normalized = new Set();
  for (const u of raw) {
    if (typeof u !== 'string') continue;
    normalized.add(u);
    const c = canonicalizeUrl(u);
    if (c) normalized.add(c);
  }
  return normalized;
}

async function readCheckpoints(specs) {
  const map = new Map();
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    return map;
  }
  const commands = specs.map((spec) => ['GET', checkpointKey(spec.sourceId)]);
  const res = await upstashPipeline(commands);
  for (let i = 0; i < specs.length; i++) {
    const raw = res[i]?.result;
    if (typeof raw !== 'string') continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.sourceId === 'string') {
        map.set(specs[i].sourceId, parsed);
      }
    } catch { /* ignore malformed checkpoint */ }
  }
  return map;
}

const CHECKPOINT_BATCH_SIZE = 32;
const guardedFeedDispatcher = new Dispatcher1Wrapper(
  new Agent({ connect: { lookup: ssrf.createGuardedLookup() } }),
);

function buildCheckpointCommand(prev, checkpoint) {
  checkpoint.gaps = ingestionGaps(prev, checkpoint.lastRunAt, checkpoint.consecutiveFailures > 0);
  return ['SET', checkpointKey(checkpoint.sourceId), JSON.stringify(checkpoint), 'EX', CHECKPOINT_TTL_SECONDS];
}

async function flushCheckpoints(pending) {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN || pending.length === 0) return;
  for (let i = 0; i < pending.length; i += CHECKPOINT_BATCH_SIZE) {
    const batch = pending.slice(i, i + CHECKPOINT_BATCH_SIZE);
    try {
      await upstashPipeline(batch.map((item) => item.cmd));
    } catch (batchErr) {
      if (batch.length === 1) {
        console.warn(`[eu-public-safety-reports] checkpoint write failed for ${batch[0].sourceId}: ${batchErr instanceof Error ? batchErr.message : String(batchErr)}`);
        batch[0].onError?.(batchErr);
        continue;
      }
      // Isolate individual checkpoint write failures so one broken key never drops sibling checkpoints.
      for (const item of batch) {
        try {
          await upstashPipeline([item.cmd]);
        } catch (err) {
          console.warn(`[eu-public-safety-reports] checkpoint write failed for ${item.sourceId}: ${err instanceof Error ? err.message : String(err)}`);
          item.onError?.(err);
        }
      }
    }
  }
}

function budgetKey(day, field) {
  return day + ':' + field.split(':', 1)[0];
}

async function preloadActiveBuckets(nowMs, includeUS) {
  const globalExistingById = new Map();
  const sourceBytes = new Map();
  const allBucketRows = [];
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    return { globalExistingById, sourceBytes, allBucketRows };
  }
  // Keep each REST response within one day budget while bounding concurrency across buckets.
  // Isolate the pilot from the existing daily Redis limit and EU source quotas.
  const days = listRetentionDays(nowMs, DEFAULT_MAX_AGE_MS / DAY_MS);
  const buckets = includeUS ? days.flatMap(day => [day, 'us:' + day]) : days;
  const loaded = await mapSources(buckets, 4, async (day) => {
    const [result] = await upstashPipeline([readReportsCommand(`${KEY_PREFIX}:day:${day}`)]);
    return { day, raw: result?.result };
  });
  for (const { day, raw } of loaded) {
    const entries = Array.isArray(raw)
      ? Array.from({ length: Math.floor(raw.length / 2) }, (_, k) => [String(raw[k * 2]), String(raw[k * 2 + 1])])
      : raw && typeof raw === 'object'
        ? Object.entries(raw)
        : [];
    for (const [field, json] of entries) {
      const rawBytes = Buffer.byteLength(field, 'utf8') + Buffer.byteLength(json, 'utf8');
      const key = budgetKey(day, field);
      sourceBytes.set(key, (sourceBytes.get(key) ?? 0) + rawBytes);
      try {
        const parsed = JSON.parse(json);
        if (parsed && typeof parsed.reportId === 'string') {
          allBucketRows.push({ day, field, report: parsed, rawBytes });
          const prior = globalExistingById.get(field);
          if (!prior || (parsed.revision ?? 1) > (prior.report.revision ?? 1)
            || (parsed.revision === prior.report.revision && parsed.ingestedAt > prior.report.ingestedAt)) {
            globalExistingById.set(field, { day, report: parsed, rawBytes });
          }
        }
      } catch { /* skip malformed stored entry */ }
    }
  }
  return { globalExistingById, sourceBytes, allBucketRows };
}

function isRetryableProxyStatus(status) {
  return RETRYABLE_PROXY_STATUSES.has(status) || (status >= 500 && status <= 599);
}

function isTimeoutError(err) {
  const name = err && typeof err === 'object' && 'name' in err ? err.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const msg = err && typeof err === 'object' && 'message' in err ? String(err.message) : '';
  return /\btimeout\b/i.test(msg);
}

export async function fetchFeedXml(feedUrl, signal, allowedHosts = null, userAgent = CHROME_UA, options = {}) {
  const {
    exactHost = false,
    resolveHostnameRecords = null,
    maxBytes = RSS_MAX_BYTES,
    timeoutMs = FETCH_TIMEOUT_MS,
    firstProxyExit = null,
  } = options;
  let customAgent = null;
  try {
    let currentUrl = new URL(feedUrl);
    const permittedHosts = Array.isArray(allowedHosts) && allowedHosts.length > 0
      ? [...new Set([...allowedHosts.map(h => h.toLowerCase()), currentUrl.hostname.toLowerCase()])]
      : [currentUrl.hostname.toLowerCase()];

    // Railway gets 403 from Sud Ouest and recurring 406 from Nice-Matin.
    // Start at a random Decodo sticky FR port and rotate exits on origin blocks
    // (403/406/429/5xx) or dead tunnels so one challenged exit cannot lock a feed
    // into hour-long backoff across consecutive runs.
    const proxyRaw = FR_PROXIED_HOSTS.has(currentUrl.hostname.toLowerCase()) ? process.env.PROXY_URL : '';
    const startExit = proxyRaw
      ? (Number.isInteger(firstProxyExit) && firstProxyExit >= 0 ? firstProxyExit : randomInt(1_000_000))
      : 0;
    const useProxy = Boolean(proxyRaw && proxyUtils.parseProxyConfigForAttempt(proxyRaw, startExit, { country: 'fr' }));
    const headers = {
      'User-Agent': userAgent,
      Accept: currentUrl.pathname.endsWith('.geojson') ? 'application/geo+json, application/json'
        : 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1',
      ...(useProxy ? { 'Accept-Language': 'fr-FR,fr;q=0.9' } : {}),
    };
    const dispatcher = resolveHostnameRecords
      ? new Dispatcher1Wrapper((customAgent = new Agent({ connect: { lookup: ssrf.createGuardedLookup(resolveHostnameRecords) } })))
      : guardedFeedDispatcher;
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : FETCH_TIMEOUT_MS;
    const proxyDeadlineAt = Date.now() + effectiveTimeoutMs;
    let proxyRetriesUsed = 0;
    let resp = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const host = currentUrl.hostname.toLowerCase();
      const hostAllowed = exactHost ? permittedHosts.includes(host) : isAllowedHost(host, permittedHosts);
      if (currentUrl.protocol !== 'https:' || currentUrl.port !== '' || currentUrl.username || currentUrl.password
        || !hostAllowed || ssrf.blockedNotificationWebhookUrlReason(currentUrl.href)) {
        return { ok: false, errorCode: 'DISALLOWED_REDIRECT' };
      }
      if (useProxy) {
        let proxyResult = null;
        while (true) {
          if (signal?.aborted) return { ok: false, errorCode: 'TIMEOUT' };
          const remainingMs = proxyDeadlineAt - Date.now();
          if (remainingMs <= 0) return { ok: false, errorCode: 'TIMEOUT' };
          const remainingAttempts = FR_PROXY_EXITS - proxyRetriesUsed;
          const attemptTimeoutMs = Math.max(1, Math.floor(remainingMs / remainingAttempts));
          const proxyConfig = proxyUtils.parseProxyConfigForAttempt(proxyRaw, startExit + proxyRetriesUsed, { country: 'fr' });
          if (!proxyConfig) return { ok: false, errorCode: 'FETCH_ERROR' };
          const attemptTimeoutSignal = AbortSignal.timeout(attemptTimeoutMs);
          const attemptSignal = signal
            ? AbortSignal.any([signal, attemptTimeoutSignal])
            : attemptTimeoutSignal;
          let result;
          try {
            result = await proxyUtils.proxyFetch(currentUrl.href, proxyConfig, {
              headers, signal: attemptSignal, timeoutMs: attemptTimeoutMs, maxResponseBytes: maxBytes, truncateAtLimit: true,
            });
          } catch (err) {
            if (signal?.aborted) return { ok: false, errorCode: 'TIMEOUT' };
            const nonRetryableProxyError =
              err?.code === 'RESPONSE_TOO_LARGE' ||
              (err?.proxyConnect && err.status >= 400 && err.status < 500);
            if (!nonRetryableProxyError && proxyRetriesUsed < FR_PROXY_EXITS - 1) {
              proxyRetriesUsed += 1;
              continue;
            }
            return { ok: false, errorCode: isTimeoutError(err) ? 'TIMEOUT' : 'FETCH_ERROR' };
          }
          if (result?.ok) {
            return { ok: true, xml: result.buffer.toString('utf8') };
          }
          const status = Number.isInteger(result?.status) ? result.status : 0;
          const validStatus = status >= 100 && status <= 599;
          if ((!validStatus || isRetryableProxyStatus(status)) && proxyRetriesUsed < FR_PROXY_EXITS - 1) {
            proxyRetriesUsed += 1;
            continue;
          }
          if (!validStatus) return { ok: false, errorCode: 'FETCH_ERROR' };
          proxyResult = result;
          break;
        }
        if (proxyResult.status >= 300 && proxyResult.status < 400) {
          const location = proxyResult.location;
          if (!location || hop === MAX_REDIRECTS) {
            return { ok: false, errorCode: 'REDIRECT_ERROR' };
          }
          try {
            currentUrl = new URL(location, currentUrl);
          } catch {
            return { ok: false, errorCode: 'DISALLOWED_REDIRECT' };
          }
          continue;
        }
        return { ok: false, errorCode: `HTTP_${proxyResult.status}` };
      }

      resp = await globalThis.fetch(currentUrl.href, { headers, redirect: 'manual', signal, dispatcher });
      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get('location');
        if (!location || hop === MAX_REDIRECTS) {
          return { ok: false, errorCode: 'REDIRECT_ERROR' };
        }
        try {
          currentUrl = new URL(location, currentUrl);
        } catch {
          return { ok: false, errorCode: 'DISALLOWED_REDIRECT' };
        }
        continue;
      }
      break;
    }

    if (!resp || !resp.ok) return { ok: false, errorCode: `HTTP_${resp ? resp.status : 0}` };
    if (!resp.body) {
      const text = await resp.text();
      return { ok: true, xml: text.length > maxBytes ? text.slice(0, maxBytes) : text };
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = maxBytes - totalBytes;
        if (remaining <= 0) {
          await reader.cancel();
          break;
        }
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        chunks.push(decoder.decode(slice, { stream: true }));
        totalBytes += slice.byteLength;
        if (totalBytes >= maxBytes) {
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
    const name = err && typeof err === 'object' && 'name' in err ? err.name : '';
    const causeCode = err?.cause?.code ?? err?.code;
    if (causeCode === ssrf.SSRF_BLOCKED_ERROR_CODE) {
      return { ok: false, errorCode: 'DISALLOWED_REDIRECT' };
    }
    const code = name === 'AbortError' || name === 'TimeoutError' ? 'TIMEOUT' : 'FETCH_ERROR';
    return { ok: false, errorCode: code };
  } finally {
    if (customAgent) await customAgent.close().catch(() => {});
  }
}

// Section articles share the publisher's report IDs, deduplication, budget and
// checkpoint. Keep each XML document separate so a truncated one cannot hide
// a malformed boundary or invalidate a successful sibling.
async function fetchPublisher(spec, fetchDeadlineAt = Infinity) {
  const remainingMs = Number.isFinite(fetchDeadlineAt) ? fetchDeadlineAt - Date.now() : Infinity;
  if (remainingMs <= 0) {
    return { ok: false, errorCode: 'TIMEOUT', failedFeeds: [spec.feedUrl] };
  }
  if (spec.sourceId === NWS) {
    try {
      const data = await fetchApprovedWeatherJson(spec.feedUrl, {
        allowedHosts: spec.allowedLinkHosts, timeoutMs: Math.max(1, Math.min(FETCH_TIMEOUT_MS, remainingMs)),
        userAgent: 'WorldMonitor (https://www.worldmonitor.app)',
      });
      return { ok: true, blocks: [], malformedItems: 0, notices: nwsNotices(data, Date.now()) };
    } catch {
      return { ok: false, errorCode: 'NWS_UNAVAILABLE', failedFeeds: [spec.feedUrl] };
    }
  }
  const urls = spec.safetyFeedUrl ? [spec.feedUrl, spec.safetyFeedUrl] : [spec.feedUrl, ...(spec.sections ?? [])];
  const isProxiedFr = Boolean(process.env.PROXY_URL) && urls.some(url => {
    try { return FR_PROXIED_HOSTS.has(new URL(url).hostname.toLowerCase()); } catch { return false; }
  });
  const baseTimeoutMs = spec.state ? 5000 : (isProxiedFr ? FR_PROXY_TIMEOUT_MS : FETCH_TIMEOUT_MS);
  const timeoutMs = Math.max(1, Math.min(baseTimeoutMs, remainingMs));
  const feeds = await Promise.all(urls.map(url =>
    fetchFeedXml(url, AbortSignal.timeout(timeoutMs), spec.allowedLinkHosts,
      spec.state ? 'WorldMonitor/1.0 (https://www.worldmonitor.app)' : CHROME_UA,
      { exactHost: Boolean(spec.state), maxBytes: spec.maxBytes, timeoutMs })));
  let malformedItems = 0;
  const failedFeeds = [];
  const blocks = [];
  for (const [i, feed] of feeds.entries()) {
    const xml = feed.ok ? feed.xml.trim() : '';
    if (spec.format === 'usgs-geojson' && feed.ok) {
      try {
        // USGS has one daily snapshot and no secondary sections.
        return { ok: true, ...usQuakes(xml), failedFeeds, malformedItems };
      } catch {
        failedFeeds.push({ url: urls[i], errorCode: 'MALFORMED_FEED' });
      }
      continue;
    }
    const head = asciiLower(xml.slice(0, 4096));
    const tail = asciiLower(xml.slice(-4096));
    const rss = (head.includes('<rss') && tail.includes('</rss>'))
      || (head.includes('<rdf:rdf') && tail.includes('</rdf:rdf>'));
    const isAtom = !rss && head.includes('<feed') && tail.includes('</feed>');
    if (!rss && !isAtom) {
      malformedItems += scanXmlBlocks(xml, head.includes('<feed') ? 'entry' : 'item').length;
      failedFeeds.push({ url: urls[i], errorCode: feed.ok ? 'MALFORMED_FEED' : feed.errorCode });
      continue;
    }
    for (const block of scanXmlBlocks(xml, isAtom ? 'entry' : 'item')) blocks.push({ block, isAtom });
  }
  if (feeds.every(feed => !feed.ok)) return { ...feeds[0], failedFeeds };
  return { ok: true, blocks, failedFeeds, malformedItems, malformed: failedFeeds.length === urls.length };
}

async function mapSources(items, limit, run) {
  const results = await allSettledWithConcurrency(items, limit, run);
  return results.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

export async function seedEuPublicSafetyReports() {
  const startedAt = Date.now();
  const specs = [...EU_PUBLIC_SAFETY_SOURCES, ...usIncidentSources()];
  const checkpoints = await readCheckpoints(specs);

  // Fetch all due upstream RSS feeds concurrently under a shared phase deadline
  // so fetches leave headroom for Redis preloads, report writes, and checkpoints
  // inside the 90s bundle section timeout, BEFORE snapshotting Redis buckets.
  const sectionTimeoutMs = getBundleSectionTimeoutMs();
  const fetchBudgetMs = sectionTimeoutMs != null
    ? Math.max(1, Math.min(50_000, sectionTimeoutMs > 45_000 ? sectionTimeoutMs - 40_000 : Math.floor(sectionTimeoutMs / 2)))
    : 50_000;
  const fetchDeadlineAt = startedAt + fetchBudgetMs;
  const fetchedFeeds = await mapSources(specs, 24, async (spec) => {
    if (spec.rights?.commercialRedistribution !== true) {
      return { spec, prev: null, skipped: true, rightsIneligible: true, fetched: null };
    }
    const prev = checkpoints.get(spec.sourceId) ?? null;
    if (prev && prev.retryAfterMs > 0 && startedAt < prev.lastRunAt + prev.retryAfterMs) {
      return { spec, prev, skipped: true, rightsIneligible: false, fetched: null };
    }
    const fetched = await fetchPublisher(spec, fetchDeadlineAt);
    return { spec, prev, skipped: false, rightsIneligible: false, fetched };
  });

  const writeNow = Date.now();
  const revokedUrls = await readRevokedSet();
  const { globalExistingById, sourceBytes, allBucketRows } = await preloadActiveBuckets(writeNow, specs.some(s => s.country === 'US'));

  // Repair interrupted cross-day moves even if the feed no longer includes the item.
  if (allBucketRows.length > 0) {
    const toPurgeByDay = new Map();
    for (const { day, field, report, rawBytes } of allBucketRows) {
      const canon = canonicalizeUrl(report.canonicalUrl || '');
      const revoked = revokedUrls.has(report.canonicalUrl) || (canon && revokedUrls.has(canon));
      if (revoked || globalExistingById.get(field)?.day !== day) {
        const list = toPurgeByDay.get(day) ?? [];
        list.push({ field, rawBytes, revoked });
        toPurgeByDay.set(day, list);
      }
    }
    for (const [day, staleEntries] of toPurgeByDay.entries()) {
      const fields = staleEntries.map((e) => e.field);
      await upstashPipeline([['HDEL', `${KEY_PREFIX}:day:${day}`, ...fields]]);
      for (const { field, rawBytes, revoked } of staleEntries) {
        const key = budgetKey(day, field);
        sourceBytes.set(key, Math.max(0, (sourceBytes.get(key) ?? 0) - rawBytes));
        if (revoked) globalExistingById.delete(field);
      }
    }
  }

  let inputCount = 0;
  let storedCount = 0;
  let duplicateCount = 0;
  let updatedCorrectionCount = 0;
  let rejectedCount = 0;
  let storageBudgetRejected = 0;

  // Publisher IDs partition report keys. Limit simultaneous Redis requests and
  // collect results in catalog order, independent of completion order.
  const writeConcurrency = specs.some(spec => spec.state) ? 8 : 1;
  const pendingCheckpoints = [];
  const sources = await mapSources(fetchedFeeds, writeConcurrency, async ({ spec, prev, skipped, rightsIneligible, fetched }) => {
    const media = isUsMedia(spec.sourceId);
    let located = 0;
    if (rightsIneligible) {
      return { sourceId: spec.sourceId, status: 'rights-ineligible' };
    }
    if (skipped) {
      return { sourceId: spec.sourceId, status: 'retry-backoff', retryAfterMs: prev.retryAfterMs };
    }
    if (!fetched.ok) {
      const failures = (prev?.consecutiveFailures ?? 0) + 1;
      const retryAfterMs = computeRetryDelayMs(failures);
      pendingCheckpoints.push({
        sourceId: spec.sourceId,
        cmd: buildCheckpointCommand(prev, {
          sourceId: spec.sourceId,
          lastRunAt: writeNow,
          lastSuccessAt: prev?.lastSuccessAt ?? null,
          lastPublishedAt: prev?.lastPublishedAt ?? null,
          consecutiveFailures: failures,
          retryAfterMs,
          lagMs: prev?.lastPublishedAt != null ? Math.max(0, writeNow - prev.lastPublishedAt) : null,
          lastErrorCode: fetched.errorCode,
        }),
      });
      return { sourceId: spec.sourceId, status: 'fetch-error', failedFeeds: fetched.failedFeeds, errorCode: fetched.errorCode, retryAfterMs };
    }

    // Active warnings are a replace-only snapshot. Never replay withdrawn alerts
    // from the seven-day headline buckets when an update disappears.
    if (spec.sourceId === NWS) {
      const notices = fetched.notices.filter(n => !revokedUrls.has(n.url));
      const lastPublishedAt = notices.length ? Math.max(...notices.map(n => n.sent)) : null;
      const result = { sourceId: NWS, status: 'ok', observedAt: writeNow, notices };
      pendingCheckpoints.push({
        sourceId: NWS,
        cmd: buildCheckpointCommand(prev, {
          sourceId: NWS, lastRunAt: writeNow, lastSuccessAt: writeNow, lastPublishedAt,
          consecutiveFailures: 0, retryAfterMs: 0, lastErrorCode: null,
        }),
        onError: () => {
          const failures = (prev?.consecutiveFailures ?? 0) + 1;
          result.status = 'write-error';
          result.errorCode = 'WRITE_ERROR';
          result.retryAfterMs = computeRetryDelayMs(failures);
          delete result.observedAt;
          delete result.notices;
        },
      });
      return result;
    }
    const { blocks } = fetched;
    const rejections = {};
    function reject(reason) {
      rejections[reason] = (rejections[reason] ?? 0) + 1;
      rejectedCount++;
    }
    inputCount += blocks.length + fetched.malformedItems;
    if (fetched.malformedItems) {
      rejections.malformed = fetched.malformedItems;
      rejectedCount += fetched.malformedItems;
    }
    const writes = new Map();
    const supersededByDay = new Map();
    let kept = 0;
    let omitted = 0;
    let newestPublishedAt = null;

    const candidates = [];
    const localities = new Map();
    for (const { block, isAtom, quake, withdrawal } of blocks) {
      if (withdrawal) {
        const id = computeScheduledReportId(USGS, withdrawal.canonicalUrl);
        const old = globalExistingById.get(id)?.report;
        // Never retain foreign events. Replace only a previously accepted
        // row, keeping its original expiry and clearing location evidence.
        if (old?.sourceId === USGS) candidates.push({
          ...withdrawal, title: 'Withdrawn earthquake', clampedPubMs: old.sourcePublishedAt,
        });
        continue;
      }
      if (quake) {
        if (quake.clampedPubMs > writeNow) reject('future');
        else candidates.push(quake);
        continue;
      }
      const title = normalizeText(extractXmlTag(block, 'title'), MAX_TITLE_CHARS);
      const rawLink = isAtom ? extractAtomLink(block) : extractXmlTag(block, 'link');
      const canonicalUrl = canonicalizeUrl(rawLink);
      const rawDate = isAtom
        ? extractXmlTag(block, 'updated') || extractXmlTag(block, 'published')
        : extractXmlTag(block, 'pubDate') || extractXmlTag(block, 'dc:date') || extractXmlTag(block, 'published');
      const pubMs = Date.parse(normalizeReportZone(decodeAllEntities(rawDate).trim()));
      if (!title || !canonicalUrl || !Number.isFinite(pubMs) || pubMs > writeNow + FUTURE_TOLERANCE_MS) {
        reject(!title ? 'title' : !canonicalUrl ? 'url' : !Number.isFinite(pubMs) ? 'date' : 'future');
        continue;
      }
      const host = new URL(canonicalUrl).hostname;
      if (spec.state ? host !== spec.allowedLinkHosts[0] : !isAllowedHost(host, spec.allowedLinkHosts)) { reject('host'); continue; }

      const clampedPubMs = Math.min(pubMs, writeNow);
      // All copies of one local article version must agree, including across scheduled runs.
      let mediaVersion;
      if (media) {
        mediaVersion = `${clampedPubMs}:${canonicalUrl}`;
        const label = usLocality(title, spec.sourceId)?.label;
        const stored = globalExistingById.get(computeScheduledReportId(spec.sourceId, canonicalUrl))?.report;
        const conflict = (localities.has(mediaVersion) && localities.get(mediaVersion) !== label)
          || (stored?.sourcePublishedAt === clampedPubMs && usLocality(stored.title, spec.sourceId)?.label !== label);
        localities.set(mediaVersion, conflict ? null : label);
      }
      candidates.push({ block, isAtom, title, canonicalUrl, clampedPubMs, mediaVersion });
    }

    if ((spec.state && !blocks.length) || fetched.malformed || (blocks.some(b => !b.withdrawal) && !candidates.length)) {
      const failures = (prev?.consecutiveFailures ?? 0) + 1;
      const retryAfterMs = computeRetryDelayMs(failures);
      pendingCheckpoints.push({
        sourceId: spec.sourceId,
        cmd: buildCheckpointCommand(prev, {
          sourceId: spec.sourceId,
          lastRunAt: writeNow,
          lastSuccessAt: prev?.lastSuccessAt ?? null,
          lastPublishedAt: prev?.lastPublishedAt ?? null,
          consecutiveFailures: failures,
          retryAfterMs,
          lagMs: prev?.lastPublishedAt != null ? Math.max(0, writeNow - prev.lastPublishedAt) : null,
          lastErrorCode: 'MALFORMED_FEED',
        }),
      });
      return { sourceId: spec.sourceId, status: 'malformed-feed', failedFeeds: fetched.failedFeeds, rejections, errorCode: 'MALFORMED_FEED', retryAfterMs };
    }

    if (spec.sourceId === USGS && fetched.generated > 0 && fetched.generated <= writeNow) {
      const present = new Set(blocks.map(b => (b.quake ?? b.withdrawal).canonicalUrl));
      for (const { report } of globalExistingById.values()) {
        if (report.sourceId !== USGS || !report.eventLocation || present.has(report.canonicalUrl)
          || report.sourcePublishedAt <= fetched.generated - DAY_MS || report.sourcePublishedAt > fetched.generated
          || report.ingestedAt >= fetched.generated) continue;
        candidates.push({
          canonicalUrl: report.canonicalUrl, correctionId: String(fetched.generated),
          title: 'Withdrawn earthquake', clampedPubMs: report.sourcePublishedAt,
        });
      }
    }
    candidates.sort((a, b) => spec.sourceId === USGS
      ? Number(b.correctionId) - Number(a.correctionId)
      : b.clampedPubMs - a.clampedPubMs || a.canonicalUrl.localeCompare(b.canonicalUrl));
    const seen = new Set();
    const excludedUrls = new Set();
    let sourceStored = 0;
    let sourceUpdated = 0;
    for (const { block, isAtom, title, canonicalUrl, clampedPubMs, eventLocation, correctionId: revisionId, mediaVersion } of candidates) {
      const outsidePilot = media && !localities.get(mediaVersion);
      const reportId = computeScheduledReportId(spec.sourceId, canonicalUrl);
      const prior = globalExistingById.get(reportId);
      if (outsidePilot && !prior) excludedUrls.add(canonicalUrl);
      if ((spec.sourceId === CBS && !/^https:\/\/www\.cbsnews\.com\/(?:[a-z]+\/)?news\//.test(canonicalUrl))
        || excludedUrls.has(canonicalUrl)) {
        reject('outsidePilot');
        continue;
      }
      const atLimit = !prior && sourceStored >= MAX_BACKFILL_ITEMS;
      const expiresAt = clampedPubMs + Math.min(spec.rights.retentionDays * DAY_MS, DEFAULT_MAX_AGE_MS);
      if (expiresAt <= writeNow || revokedUrls.has(canonicalUrl) || atLimit) {
        reject(expiresAt <= writeNow ? 'expired' : revokedUrls.has(canonicalUrl) ? 'revoked' : 'backfillLimit');
        continue;
      }
      const withdrawLocal = spec.state && outsidePilot && prior;
      let day = (spec.bucketPrefix ?? '') + utcDay(clampedPubMs);
      if (seen.has(reportId)) { duplicateCount++; continue; }
      seen.add(reportId);
      if (spec.state && !outsidePilot) located++;
      const description = !spec.rights.snippetAllowed ? '' : isAtom
        ? extractXmlTag(block, 'summary') || extractXmlTag(block, 'content')
        : extractXmlTag(block, 'description') || extractXmlTag(block, 'content:encoded');
      const permittedSnippet = spec.rights.snippetAllowed
        ? normalizeText(description, spec.rights.maxSnippetChars)
        : '';
      const correctionId = revisionId || normalizeText(extractXmlTag(block, isAtom ? 'id' : 'guid'), 256) || null;

      // A known article can lose its location on correction. Keep a version
      // marker so older copies cannot restore the obsolete headline.
      const retainedTitle = outsidePilot ? US_WITHDRAWN_TITLE : title;
      const existing = prior?.report;
      let isPromotion = false;
      if (existing) {
        if (existing.sourceId !== spec.sourceId) { reject('sourceMismatch'); continue; }
        // USGS can revise the origin time in either direction, even across midnight.
        if (revisionId ? Number(existing.correctionId) >= Number(revisionId) : clampedPubMs < existing.sourcePublishedAt) {
          duplicateCount++;
          continue;
        }
        if (media && existing.title === US_WITHDRAWN_TITLE && clampedPubMs === existing.sourcePublishedAt) {
          duplicateCount++;
          continue;
        }
        const sameContent =
          existing.title === retainedTitle &&
          existing.permittedSnippet === permittedSnippet &&
          existing.correctionId === correctionId &&
          existing.sourcePublishedAt === clampedPubMs;
        if (sameContent) {
          if (existing.retainedFrom === 'scheduled-ingestion') {
            duplicateCount++;
            if (newestPublishedAt === null || clampedPubMs > newestPublishedAt) newestPublishedAt = clampedPubMs;
            continue;
          }
          isPromotion = true;
        }
      }

      // Preserve initial publication time across editorial pubDate refreshes of the same
      // story (same resolved site, within 36h) so late RSS edits do not evict a report from
      // its corroboration cluster.
      const sameSiteRevision = Boolean(existing) && !withdrawLocal && spec.sourceId !== USGS
        && (!media || usLocality(existing.title, spec.sourceId)?.label === localities.get(mediaVersion));
      const priorFirstPublishedAt = sameSiteRevision
        ? (Number.isFinite(existing.firstPublishedAt) ? existing.firstPublishedAt : existing.sourcePublishedAt)
        : undefined;
      const firstPublishedAt = Number.isFinite(priorFirstPublishedAt)
        && priorFirstPublishedAt < clampedPubMs
        && clampedPubMs - priorFirstPublishedAt <= 36 * 3_600_000
        ? priorFirstPublishedAt
        : undefined;

      const record = {
        reportId,
        sourceId: spec.sourceId,
        category: spec.category,
        language: spec.language,
        canonicalUrl,
        title: retainedTitle,
        permittedSnippet,
        sourcePublishedAt: clampedPubMs,
        ...(firstPublishedAt !== undefined ? { firstPublishedAt } : {}),
        ingestedAt: writeNow,
        correctionId: withdrawLocal ? undefined : correctionId,
        revision: existing ? (isPromotion ? (existing.revision ?? 1) : (existing.revision ?? 1) + 1) : 1,
        geographicScope: spec.geographicScope,
        eventLocation: withdrawLocal ? undefined : eventLocation ?? null,
        rights: spec.rights,
        retainedFrom: 'scheduled-ingestion',
      };
      const limit = spec.state ? (prior ? LOCAL_BYTES : LOCAL_NEW_BYTES) : SOURCE_BYTES;
      function allocation(bucket) {
        const serialized = JSON.stringify(record);
        const addedBytes = Buffer.byteLength(reportId) + Buffer.byteLength(serialized);
        const key = budgetKey(bucket, reportId);
        const replaced = prior?.day === bucket ? prior.rawBytes : 0;
        return { key, serialized, addedBytes, total: (sourceBytes.get(key) ?? 0) + addedBytes - replaced };
      }
      let slot = allocation(day);
      if (slot.total > limit) {
        const omissionKey = `${KEY_PREFIX}:omissions:${day}`;
        const omissions = writes.get(omissionKey) ?? [];
        omissions.push(budgetOmissionEntry(record, expiresAt));
        writes.set(omissionKey, omissions);
        storageBudgetRejected++;
        omitted++;
        reject('storageBudget');
        if (!spec.state || !prior) continue;
        // Never put a publishable correction in an older bucket. If the reserve
        // is exhausted, suppress the obsolete row in place until it ages out.
        day = prior.day;
        record.title = US_WITHDRAWN_TITLE;
        record.correctionId = undefined;
        record.eventLocation = undefined;
        slot = allocation(day);
        if (slot.total > limit) continue;
      }

      const { key, serialized, addedBytes, total } = slot;
      sourceBytes.set(key, total);
      const dayKey = `${KEY_PREFIX}:day:${day}`;
      const arr = writes.get(dayKey) ?? [];
      arr.push([reportId, serialized, expiresAt]);
      writes.set(dayKey, arr);
      globalExistingById.set(reportId, { day, report: record, rawBytes: addedBytes });
      if (prior && prior.day !== day) {
        const stale = supersededByDay.get(prior.day) ?? [];
        stale.push({ field: reportId, rawBytes: prior.rawBytes });
        supersededByDay.set(prior.day, stale);
      }
      if (existing) sourceUpdated++;
      else sourceStored++;
      kept++;
      if (newestPublishedAt === null || clampedPubMs > newestPublishedAt) newestPublishedAt = clampedPubMs;
    }

    try {
      for (const [key, entries] of writes) {
        for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
          const chunk = entries.slice(i, i + CHUNK_SIZE);
          const [write] = await upstashPipeline([writeReportsCommand(key, chunk)]);
          if (write?.result !== 1) throw new Error(`Report write failed for ${key}`);
        }
      }
      for (const [oldDay, staleEntries] of supersededByDay.entries()) {
        const fields = staleEntries.map((e) => e.field);
        await upstashPipeline([['HDEL', `${KEY_PREFIX}:day:${oldDay}`, ...fields]]);
        for (const { field, rawBytes } of staleEntries) {
          const oldKey = budgetKey(oldDay, field);
          sourceBytes.set(oldKey, Math.max(0, (sourceBytes.get(oldKey) ?? 0) - rawBytes));
        }
      }

      const effectiveLastPublishedAt =
        newestPublishedAt !== null && prev?.lastPublishedAt != null
          ? Math.max(newestPublishedAt, prev.lastPublishedAt)
          : newestPublishedAt ?? prev?.lastPublishedAt ?? null;
      const result = {
        sourceId: spec.sourceId, status: 'ok', kept, ...(spec.state ? { located } : {}), rejections, storageBudgetRejected: omitted,
        ...(fetched.failedFeeds?.length ? { failedFeeds: fetched.failedFeeds } : {}),
      };
      pendingCheckpoints.push({
        sourceId: spec.sourceId,
        cmd: buildCheckpointCommand(prev, {
          sourceId: spec.sourceId,
          lastRunAt: writeNow,
          lastSuccessAt: writeNow,
          lastPublishedAt: effectiveLastPublishedAt,
          consecutiveFailures: 0,
          retryAfterMs: 0,
          lagMs: effectiveLastPublishedAt !== null ? Math.max(0, writeNow - effectiveLastPublishedAt) : null,
          lastErrorCode: null,
        }),
        onError: () => {
          const failures = (prev?.consecutiveFailures ?? 0) + 1;
          storedCount -= sourceStored;
          updatedCorrectionCount -= sourceUpdated;
          result.status = 'write-error';
          result.errorCode = 'WRITE_ERROR';
          result.retryAfterMs = computeRetryDelayMs(failures);
          delete result.kept;
          delete result.rejections;
          delete result.failedFeeds;
          if (!spec.state) delete result.storageBudgetRejected;
        },
      });

      storedCount += sourceStored;
      updatedCorrectionCount += sourceUpdated;
      return result;
    } catch (err) {
      const failures = (prev?.consecutiveFailures ?? 0) + 1;
      const retryAfterMs = computeRetryDelayMs(failures);
      const errorCode = 'WRITE_ERROR';
      console.warn(`[eu-public-safety-reports] write failed for ${spec.sourceId}: ${err instanceof Error ? err.message : String(err)}`);
      pendingCheckpoints.push({
        sourceId: spec.sourceId,
        cmd: buildCheckpointCommand(prev, {
          sourceId: spec.sourceId,
          lastRunAt: writeNow,
          lastSuccessAt: prev?.lastSuccessAt ?? null,
          lastPublishedAt: prev?.lastPublishedAt ?? null,
          consecutiveFailures: failures,
          retryAfterMs,
          lagMs: prev?.lastPublishedAt != null ? Math.max(0, writeNow - prev.lastPublishedAt) : null,
          lastErrorCode: errorCode,
        }),
      });
      return { sourceId: spec.sourceId, status: 'write-error', errorCode, retryAfterMs,
        ...(spec.state ? { located, storageBudgetRejected: omitted } : {}) };
    }
  });

  await flushCheckpoints(pendingCheckpoints);

  const states = {};
  if (specs.some(s => s.state)) {
    for (const { state } of US_LOCAL_FEEDS) {
      states[state] ??= { listed: 0, enabled: 0, fetched: 0, located: 0, omitted: 0 };
      states[state].listed++;
    }
    for (const [i, spec] of specs.entries()) {
      if (!spec.state) continue;
      const stats = states[spec.state];
      stats.enabled++;
      if (sources[i].status === 'ok' || sources[i].status === 'write-error') stats.fetched++;
      stats.located += sources[i].located ?? 0;
      stats.omitted += sources[i].storageBudgetRejected ?? 0;
    }
  }
  return {
    ...(Object.keys(states).length ? { usStates: states } : {}),
    startedAt,
    finishedAt: Date.now(),
    inputCount,
    storedCount,
    duplicateCount,
    updatedCorrectionCount,
    rejectedCount,
    storageBudgetRejected,
    sources,
  };
}

export function validate(summary) {
  if (!summary || typeof summary.finishedAt !== 'number' || !Array.isArray(summary.sources)) return false;
  return summary.sources.some((s) => s.status === 'ok');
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
