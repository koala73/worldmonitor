/**
 * Pre-dashboard-cap report retention store (#12533).
 *
 * Captures eligible reports from RSS/Atom feeds BEFORE dashboard display caps
 * (`ITEMS_PER_FEED = 5` and `MAX_ITEMS_PER_CATEGORY = 20`) and stores them in
 * disjoint UTC-day Redis hashes so downstream API consumers and incident
 * pipelines can read complete, rights-checked history without altering
 * dashboard ranking, response sizes, or digest cache keys, and without
 * triggering any upstream HTTP fetch per API request.
 *
 * Design invariants:
 * - Publisher origin / geographicScope is NEVER treated as an event location
 *   (`eventLocation` is always `null` at ingestion).
 * - Writes are keyed deterministically by `(sourceId, canonicalUrl)` and
 *   committed in bounded chunks; per-source checkpoints advance ONLY after all
 *   chunks succeed, making replay after partial failure strictly idempotent.
 * - Operator revocations (`REVOKED_URLS_KEY`) are enforced both at ingestion,
 *   via explicit purge across active and historical day buckets, and fail-closed
 *   on every read.
 */

import type {
  EuPublicSafetySourceSpec,
  SourceRightsPolicy,
} from '../../../../shared/eu-public-safety-sources';
import { readRevokedUrlSet, type RevocationRead } from '../../../_shared/digest-revocations';
import {
  DAY_BYTES,
  SOURCE_BYTES,
  boundedReportText,
  ingestionGaps,
  budgetOmissionEntry,
  decodeHtmlEntities,
  extractAtomLink,
  normalizeReportZone,
  readReportsCommand,
  writeReportsCommand,
} from '../../../../scripts/shared/report-retention.mjs';
import { hashString } from '../../../_shared/hash';
import { getCachedJson, isRedisConfigured, runRedisPipeline, setCachedJson } from '../../../_shared/redis';
import { FUTURE_DATE_TOLERANCE_MS } from './_rss-cache';

export const REPORT_RETENTION_KEY_PREFIX = 'news:report-retention:v1';
export const DEFAULT_RETENTION_DAYS = 7;
export const MAX_RETENTION_DAYS = 14;
export const MAX_BACKFILL_ITEMS_PER_SOURCE = 100;
export const STORAGE_BUDGET_BYTES_PER_DAY_BUCKET = DAY_BYTES;
export const WRITE_CHUNK_SIZE = 100;
export const BASE_RETRY_MS = 5 * 60 * 1000;
export const MAX_RETRY_MS = 60 * 60 * 1000;
export const MAX_TITLE_CHARS = 500;
export const MAX_URL_CHARS = 2048;

const DAY_MS = 24 * 60 * 60 * 1000;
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

export type RetainedFrom =
  | 'digest'
  | 'beyond-feed-cap'
  | 'beyond-category-cap'
  | 'scheduled-ingestion';

export type RejectionReason =
  | 'missing_date'
  | 'future_date'
  | 'expired_age'
  | 'malformed'
  | 'disallowed_link'
  | 'revoked'
  | 'backfill_limit'
  | 'rights_ineligible'
  | 'storage_budget';

export interface RetainedReport {
  reportId: string;
  sourceId: string;
  category: string;
  language: string;
  canonicalUrl: string;
  title: string;
  permittedSnippet: string;
  sourcePublishedAt: number;
  ingestedAt: number;
  correctionId: string | null;
  revision: number;
  geographicScope: readonly string[];
  /** Always null at ingestion; publisher address/scope is never an event location. */
  eventLocation: null;
  rights: SourceRightsPolicy;
  retainedFrom: RetainedFrom;
}

export interface ReportCandidate {
  sourceId: string;
  category: string;
  language: string;
  canonicalUrl: string;
  title: string;
  permittedSnippet: string;
  sourcePublishedAt: number;
  correctionId: string | null;
  geographicScope: readonly string[];
  rights: SourceRightsPolicy;
  retainedFrom: RetainedFrom;
}

export interface IngestionCheckpoint {
  gaps?: ReturnType<typeof ingestionGaps>;
  sourceId: string;
  lastRunAt: number;
  lastSuccessAt: number | null;
  lastPublishedAt: number | null;
  consecutiveFailures: number;
  retryAfterMs: number;
  lagMs: number | null;
  lastErrorCode: string | null;
}

export interface IngestionReconciliation {
  runId: string;
  startedAt: number;
  finishedAt: number;
  latencyMs: number;
  inputCount: number;
  rejectedCount: number;
  rejectedByReason: Record<RejectionReason, number>;
  duplicateCount: number;
  updatedCorrectionCount: number;
  storedCount: number;
  upstreamFetchCount: number;
}

export interface ParsedRetentionBatch {
  candidates: ReportCandidate[];
  inputCount: number;
  rejectedByReason: Record<RejectionReason, number>;
  malformedFeed: boolean;
}

export interface RetentionStorageAdapter {
  hgetAll(key: string, prefix?: string): Promise<Record<string, string>>;
  hgetAllBatch?(keys: readonly string[], prefix?: string): Promise<Array<Record<string, string>>>;
  hsetChunk(key: string, entries: ReadonlyArray<readonly [string, string, number]>): Promise<void>;
  hdel(key: string, fields: readonly string[]): Promise<number>;
  getCheckpoint(sourceId: string): Promise<IngestionCheckpoint | null>;
  setCheckpoint(checkpoint: IngestionCheckpoint, ttlSeconds: number): Promise<void>;
  setLastRunMetrics?(metrics: IngestionReconciliation, ttlSeconds: number): Promise<void>;
  getLastRunMetrics?(): Promise<IngestionReconciliation | { storageBudgetRejected: number } | null>;
}

export function reportDayBucketKey(utcDay: string): string {
  return `${REPORT_RETENTION_KEY_PREFIX}:day:${utcDay}`;
}

export function reportCheckpointKey(sourceId: string): string {
  return `${REPORT_RETENTION_KEY_PREFIX}:checkpoint:${hashString(sourceId)}`;
}

export function reportLastRunMetricsKey(): string {
  return `${REPORT_RETENTION_KEY_PREFIX}:metrics:last-run`;
}

export function utcDayString(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

export function emptyRejectionCounts(): Record<RejectionReason, number> {
  return {
    missing_date: 0,
    future_date: 0,
    expired_age: 0,
    malformed: 0,
    disallowed_link: 0,
    revoked: 0,
    backfill_limit: 0,
    rights_ineligible: 0,
    storage_budget: 0,
  };
}

function sourceIdPrefix(sourceId: string): string {
  return sourceId
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'src';
}

export function computeReportId(sourceId: string, canonicalUrl: string): string {
  return `${sourceIdPrefix(sourceId)}:${hashString(`${sourceId}\0${canonicalUrl}`)}`;
}

function stripCdata(input: string): string {
  const lastEnd = input.lastIndexOf(']]>');
  if (lastEnd < 0) return input;
  const parts: string[] = [];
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

export function decodeXmlEntities(raw: string): string {
  return decodeHtmlEntities(stripCdata(raw));
}

function stripHtmlTags(input: string): string {
  const lastClose = input.lastIndexOf('>');
  if (lastClose < 0) return input;
  const parts: string[] = [];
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

export function normalizeText(raw: string, maxChars: number): string {
  const cleaned = stripHtmlTags(decodeXmlEntities(boundedReportText(raw, maxChars)))
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFC');
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars).trimEnd();
}

export function canonicalizeReportUrl(raw: string): string | null {
  if (raw.length > 8192) return null;
  const trimmed = decodeXmlEntities(raw).trim();
  if (!trimmed) return null;
  const unwrapped = trimmed.replace(/^https?:\/\/[^/?#*]+\/[^*?#]*\*(?=https?:\/\/)/i, '');
  if (!/^https?:\/\//i.test(unwrapped)) return null;
  try {
    const url = new URL(unwrapped);
    if (url.username || url.password) return null;
    url.hash = '';
    const filtered = new URLSearchParams();
    for (const [key, value] of url.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (!lower.startsWith('utm_') && !TRACKING_QUERY_PARAMS.has(lower)) {
        filtered.append(key, value);
      }
    }
    filtered.sort();
    url.search = filtered.toString();
    const href = url.href;
    return href.length <= MAX_URL_CHARS ? href : null;
  } catch {
    return null;
  }
}

/**
 * Parses RFC 2822, ISO-8601, and European timezone abbreviations (CET/CEST).
 * Fails closed on missing, unparseable, or future-beyond-tolerance timestamps.
 */
export function parseSourceTimestamp(
  raw: string,
  nowMs: number,
  maxAgeMs: number = DEFAULT_RETENTION_DAYS * DAY_MS,
): { ok: true; timestampMs: number } | { ok: false; reason: 'missing_date' | 'future_date' | 'expired_age' } {
  const trimmed = decodeXmlEntities(raw).trim();
  if (!trimmed) return { ok: false, reason: 'missing_date' };
  const parsedMs = new Date(normalizeReportZone(trimmed)).getTime();
  if (Number.isNaN(parsedMs) || parsedMs <= 0) return { ok: false, reason: 'missing_date' };
  if (parsedMs > nowMs + FUTURE_DATE_TOLERANCE_MS) return { ok: false, reason: 'future_date' };
  const clampedMs = Math.min(parsedMs, nowMs);
  if (maxAgeMs > 0 && clampedMs < nowMs - maxAgeMs) return { ok: false, reason: 'expired_age' };
  return { ok: true, timestampMs: clampedMs };
}

const MAX_XML_BYTES = 1_500_000;

function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function isTagBoundaryChar(ch: string | undefined): boolean {
  return ch === '>' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '/';
}

function scanXmlBlocks(xml: string, tagName: string): string[] {
  const lower = asciiLower(xml);
  const openToken = `<${asciiLower(tagName)}`;
  const closeToken = `</${asciiLower(tagName)}>`;
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < lower.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start < 0) break;
    const afterName = start + openToken.length;
    if (!isTagBoundaryChar(lower[afterName])) {
      cursor = afterName;
      continue;
    }
    const openEnd = lower.indexOf('>', afterName);
    if (openEnd < 0) break;
    if (lower[openEnd - 1] === '/') {
      cursor = openEnd + 1;
      continue;
    }
    const closeStart = lower.indexOf(closeToken, openEnd + 1);
    if (closeStart < 0) break;
    blocks.push(xml.slice(openEnd + 1, closeStart));
    cursor = closeStart + closeToken.length;
  }
  return blocks;
}

function extractXmlTag(block: string, tag: string): string {
  const lower = asciiLower(block);
  const openToken = `<${asciiLower(tag)}`;
  const closeToken = `</${asciiLower(tag)}>`;
  let cursor = 0;
  while (cursor < lower.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start < 0) return '';
    const afterName = start + openToken.length;
    if (!isTagBoundaryChar(lower[afterName])) {
      cursor = afterName;
      continue;
    }
    const openEnd = lower.indexOf('>', afterName);
    if (openEnd < 0) return '';
    if (lower[openEnd - 1] === '/') {
      cursor = openEnd + 1;
      continue;
    }
    const closeStart = lower.indexOf(closeToken, openEnd + 1);
    if (closeStart < 0) return '';
    return block.slice(openEnd + 1, closeStart).trim();
  }
  return '';
}

function isHostAllowedForSource(canonicalUrl: string, allowedHosts: readonly string[]): boolean {
  if (allowedHosts.length === 0) return true;
  try {
    const hostname = new URL(canonicalUrl).hostname.toLowerCase();
    return allowedHosts.some((allowed) => {
      const norm = allowed.toLowerCase();
      return hostname === norm || hostname.endsWith(`.${norm}`);
    });
  } catch {
    return false;
  }
}

export function parseFeedReportsForRetention(
  xml: string,
  source: EuPublicSafetySourceSpec,
  opts: {
    nowMs?: number;
    maxAgeMs?: number;
    maxBackfillItems?: number;
    retainedFrom?: RetainedFrom;
  } = {},
): ParsedRetentionBatch {
  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? Math.min(source.rights.retentionDays, DEFAULT_RETENTION_DAYS) * DAY_MS;
  const maxBackfill = Math.max(1, Math.min(opts.maxBackfillItems ?? MAX_BACKFILL_ITEMS_PER_SOURCE, MAX_BACKFILL_ITEMS_PER_SOURCE));
  const retainedFrom = opts.retainedFrom ?? 'scheduled-ingestion';
  const rejectedByReason = emptyRejectionCounts();

  if (typeof xml !== 'string' || !xml.trim()) {
    return { candidates: [], inputCount: 0, rejectedByReason, malformedFeed: true };
  }

  const bounded = xml.length > MAX_XML_BYTES ? xml.slice(0, MAX_XML_BYTES) : xml;
  const trimmed = bounded.trim();
  const lowerHead = asciiLower(trimmed.slice(0, 2048));
  const lowerTail = asciiLower(trimmed.slice(-2048));
  const hasValidRoot =
    (lowerHead.includes('<rss') && lowerTail.includes('</rss>')) ||
    (lowerHead.includes('<feed') && lowerTail.includes('</feed>')) ||
    (lowerHead.includes('<rdf:rdf') && lowerTail.includes('</rdf:rdf>'));
  const itemMatches = scanXmlBlocks(trimmed, 'item');
  const isAtom = itemMatches.length === 0;
  const blocks = isAtom ? scanXmlBlocks(trimmed, 'entry') : itemMatches;

  if (!hasValidRoot) {
    rejectedByReason.malformed = blocks.length;
    return { candidates: [], inputCount: blocks.length, rejectedByReason, malformedFeed: true };
  }
  if (blocks.length === 0) {
    return { candidates: [], inputCount: 0, rejectedByReason, malformedFeed: false };
  }

  const validCandidates: ReportCandidate[] = [];
  for (const block of blocks) {
    if (!source.rights.commercialRedistribution) {
      rejectedByReason.rights_ineligible++;
      continue;
    }

    const rawTitle = extractXmlTag(block, 'title');
    const title = normalizeText(rawTitle, MAX_TITLE_CHARS);
    const rawLink = isAtom ? extractAtomLink(block) : extractXmlTag(block, 'link');
    const canonicalUrl = canonicalizeReportUrl(rawLink);

    if (!title || !canonicalUrl) {
      rejectedByReason.malformed++;
      continue;
    }

    if (!isHostAllowedForSource(canonicalUrl, source.allowedLinkHosts)) {
      rejectedByReason.disallowed_link++;
      continue;
    }

    const rawDate = isAtom
      ? extractXmlTag(block, 'updated') || extractXmlTag(block, 'published')
      : extractXmlTag(block, 'pubDate') || extractXmlTag(block, 'dc:date') || extractXmlTag(block, 'published');
    const parsedDate = parseSourceTimestamp(rawDate, nowMs, maxAgeMs);
    if (!parsedDate.ok) {
      rejectedByReason[parsedDate.reason]++;
      continue;
    }

    const rawGuid = isAtom ? extractXmlTag(block, 'id') : extractXmlTag(block, 'guid');
    const correctionId = rawGuid ? normalizeText(rawGuid, 256) || null : null;

    const rawDesc = isAtom
      ? extractXmlTag(block, 'summary') || extractXmlTag(block, 'content')
      : extractXmlTag(block, 'description') || extractXmlTag(block, 'content:encoded');
    const permittedSnippet = source.rights.snippetAllowed && rawDesc
      ? normalizeText(rawDesc, source.rights.maxSnippetChars)
      : '';

    validCandidates.push({
      sourceId: source.sourceId,
      category: source.category,
      language: source.language,
      canonicalUrl,
      title,
      permittedSnippet,
      sourcePublishedAt: parsedDate.timestampMs,
      correctionId,
      geographicScope: source.geographicScope,
      rights: source.rights,
      retainedFrom,
    });
  }

  validCandidates.sort((a, b) => b.sourcePublishedAt - a.sourcePublishedAt || a.canonicalUrl.localeCompare(b.canonicalUrl));

  let kept = validCandidates;
  if (validCandidates.length > maxBackfill) {
    rejectedByReason.backfill_limit += validCandidates.length - maxBackfill;
    kept = validCandidates.slice(0, maxBackfill);
  }

  return {
    candidates: kept,
    inputCount: blocks.length,
    rejectedByReason,
    malformedFeed: false,
  };
}

export function computeRetryBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 0;
  const exponent = Math.min(consecutiveFailures - 1, 6);
  return Math.min(BASE_RETRY_MS * (2 ** exponent), MAX_RETRY_MS);
}

export async function recordSourceFailure(
  sourceId: string,
  errorCode: string,
  nowMs: number,
  store: RetentionStorageAdapter,
): Promise<IngestionCheckpoint> {
  const prev = await store.getCheckpoint(sourceId);
  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
  const checkpoint: IngestionCheckpoint = {
    sourceId,
    gaps: ingestionGaps(prev, nowMs, true),
    lastRunAt: nowMs,
    lastSuccessAt: prev?.lastSuccessAt ?? null,
    lastPublishedAt: prev?.lastPublishedAt ?? null,
    consecutiveFailures,
    retryAfterMs: computeRetryBackoffMs(consecutiveFailures),
    lagMs: prev?.lastPublishedAt != null ? Math.max(0, nowMs - prev.lastPublishedAt) : null,
    lastErrorCode: errorCode,
  };
  await store.setCheckpoint(checkpoint, (MAX_RETENTION_DAYS + 1) * 86400);
  return checkpoint;
}

function buildNormalizedRevokedUrlSet(urls: ReadonlySet<string>): Set<string> {
  const normalized = new Set<string>();
  for (const raw of urls) {
    normalized.add(raw);
    const canonical = canonicalizeReportUrl(raw);
    if (canonical) normalized.add(canonical);
  }
  return normalized;
}

function reportExpiresAt(report: Pick<RetainedReport, 'rights' | 'sourcePublishedAt'>): number {
  return report.sourcePublishedAt + Math.min(report.rights.retentionDays, DEFAULT_RETENTION_DAYS) * DAY_MS;
}

function supersedes(item: RetainedReport, previous: RetainedReport): boolean {
  return item.revision > previous.revision
    || (item.revision === previous.revision && item.ingestedAt > previous.ingestedAt);
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const idx = next++;
        results[idx] = await fn(items[idx]!, idx);
      }
    }),
  );
  return results;
}

export async function ingestReports(
  batch: {
    sourceId: string;
    candidates: readonly ReportCandidate[];
    preRejectedByReason?: Partial<Record<RejectionReason, number>>;
    inputCount?: number;
    upstreamFetchCount?: number;
  },
  store: RetentionStorageAdapter,
  opts: {
    nowMs?: number;
    runId?: string;
    revokedRead?: RevocationRead;
    storageBudgetBytes?: number;
    chunkSize?: number;
    captureOnly?: boolean;
  } = {},
): Promise<{ reconciliation: IngestionReconciliation; checkpoint: IngestionCheckpoint }> {
  const startedAt = opts.nowMs ?? Date.now();
  const runId = opts.runId ?? `run-${startedAt}-${hashString(batch.sourceId).slice(0, 8)}`;
  const storageBudgetBytes = opts.storageBudgetBytes ?? SOURCE_BYTES;
  const chunkSize = Math.max(1, opts.chunkSize ?? WRITE_CHUNK_SIZE);

  const revoked = opts.revokedRead ?? await readRevokedUrlSet({ fresh: true, raw: true });
  if (!revoked.readable) {
    throw new Error('Cannot ingest retained reports while revocation set is unreadable');
  }
  const normalizedRevokedUrls = buildNormalizedRevokedUrlSet(revoked.urls);

  const rejectedByReason = emptyRejectionCounts();
  if (batch.preRejectedByReason) {
    for (const [reason, count] of Object.entries(batch.preRejectedByReason)) {
      if (reason in rejectedByReason && typeof count === 'number' && count > 0) {
        rejectedByReason[reason as RejectionReason] += count;
      }
    }
  }

  // Group candidates by UTC day bucket so each bucket is read once and written in deterministic chunks.
  const byBucket = new Map<string, ReportCandidate[]>();
  for (const candidate of batch.candidates) {
    if (!candidate.rights.commercialRedistribution) {
      rejectedByReason.rights_ineligible++;
      continue;
    }
    if (normalizedRevokedUrls.has(candidate.canonicalUrl)) {
      rejectedByReason.revoked++;
      continue;
    }
    if (!(reportExpiresAt(candidate) > startedAt)) {
      rejectedByReason.expired_age++;
      continue;
    }
    const day = utcDayString(candidate.sourcePublishedAt);
    const list = byBucket.get(day);
    if (list) list.push(candidate);
    else byBucket.set(day, [candidate]);
  }

  let duplicateCount = 0;
  let updatedCorrectionCount = 0;
  let storedCount = 0;
  let newestPublishedAt: number | null = null;

  // Load active retention day buckets once so cross-day corrections find prior revisions.
  const prefix = sourceIdPrefix(batch.sourceId) + ':';
  const bucketCache = new Map<string, { bytes: number; sizes: Map<string, number> }>();
  const globalExistingById = new Map<string, { day: string; report: RetainedReport }>();
  const daysToPreload = [
    ...new Set<string>([
      ...byBucket.keys(),
      ...(byBucket.size > 0 ? listRetentionDays(startedAt, DEFAULT_RETENTION_DAYS) : []),
    ]),
  ];
  const preloadResults = daysToPreload.length === 0
    ? []
    : store.hgetAllBatch
      ? await store.hgetAllBatch(daysToPreload.map(reportDayBucketKey), prefix)
      : await (async () => {
          const out: Array<Record<string, string>> = [];
          for (const preloadDay of daysToPreload) {
            out.push(await store.hgetAll(reportDayBucketKey(preloadDay), prefix));
          }
          return out;
        })();
  for (let i = 0; i < daysToPreload.length; i++) {
    const preloadDay = daysToPreload[i]!;
    const existingRaw = preloadResults[i] ?? {};
    let bucketBytes = 0;
    const sizes = new Map<string, number>();
    for (const [field, rawJson] of Object.entries(existingRaw)) {
      if (!field.startsWith(prefix)) continue;
      const size = Buffer.byteLength(field, 'utf8') + Buffer.byteLength(rawJson, 'utf8');
      bucketBytes += size;
      sizes.set(field, size);
      try {
        const parsed = JSON.parse(rawJson) as RetainedReport;
        const prev = globalExistingById.get(field);
        if (!prev || supersedes(parsed, prev.report)) {
          globalExistingById.set(field, { day: preloadDay, report: parsed });
        }
      } catch {
        // Ignore corrupted legacy entries; a new write with the same reportId will heal them.
      }
    }
    bucketCache.set(preloadDay, { bytes: bucketBytes, sizes });
  }

  async function removeRows(day: string, fields: string[]): Promise<void> {
    await store.hdel(reportDayBucketKey(day), fields);
    const bucket = bucketCache.get(day)!;
    for (const field of fields) {
      bucket.bytes -= bucket.sizes.get(field) ?? 0;
      bucket.sizes.delete(field);
    }
  }

  // A prior write may have succeeded before its old-day HDEL failed.
  for (const [day, bucket] of bucketCache) {
    const stale = [...bucket.sizes.keys()].filter(id => globalExistingById.has(id) && globalExistingById.get(id)?.day !== day);
    if (stale.length) await removeRows(day, stale);
  }

  const seenInBatch = new Set<string>();

  for (const [day, candidates] of byBucket.entries()) {
    const bucketKey = reportDayBucketKey(day);
    const cachedBucket = bucketCache.get(day)!;
    let bucketBytes = cachedBucket.bytes;

    const toWrite: Array<readonly [string, string, number]> = [];
    const omissions: Array<readonly [string, string, number]> = [];
    const supersededByDay = new Map<string, string[]>();

    for (const candidate of candidates) {
      const reportId = computeReportId(candidate.sourceId, candidate.canonicalUrl);
      if (seenInBatch.has(reportId)) {
        duplicateCount++;
        continue;
      }
      seenInBatch.add(reportId);

      const prior = globalExistingById.get(reportId);
      const existing = prior?.report;
      let isPromotion = false;
      if (existing) {
        if (existing.sourceId !== candidate.sourceId) {
          rejectedByReason.malformed++;
          continue;
        }
        if (candidate.sourcePublishedAt < existing.sourcePublishedAt) {
          duplicateCount++;
          continue;
        }
        const sameContent =
          existing.title === candidate.title &&
          existing.permittedSnippet === candidate.permittedSnippet &&
          existing.correctionId === candidate.correctionId &&
          existing.sourcePublishedAt === candidate.sourcePublishedAt;
        if (sameContent) {
          if (candidate.retainedFrom === 'scheduled-ingestion' && existing.retainedFrom !== 'scheduled-ingestion') {
            isPromotion = true;
          } else {
            duplicateCount++;
            if (newestPublishedAt === null || candidate.sourcePublishedAt > newestPublishedAt) {
              newestPublishedAt = candidate.sourcePublishedAt;
            }
            continue;
          }
        }
      }

      const effectiveRetainedFrom: RetainedFrom =
        existing?.retainedFrom === 'scheduled-ingestion'
          ? 'scheduled-ingestion'
          : candidate.retainedFrom;

      const record: RetainedReport = {
        reportId,
        sourceId: candidate.sourceId,
        category: candidate.category,
        language: candidate.language,
        canonicalUrl: candidate.canonicalUrl,
        title: candidate.title,
        permittedSnippet: candidate.rights.snippetAllowed
          ? candidate.permittedSnippet.slice(0, candidate.rights.maxSnippetChars)
          : '',
        sourcePublishedAt: candidate.sourcePublishedAt,
        ingestedAt: startedAt,
        correctionId: candidate.correctionId,
        revision: existing ? (isPromotion ? existing.revision : existing.revision + 1) : 1,
        geographicScope: candidate.geographicScope,
        eventLocation: null,
        rights: candidate.rights,
        retainedFrom: effectiveRetainedFrom,
      };

      const serialized = JSON.stringify(record);
      const existingBytes = cachedBucket.sizes.get(reportId) ?? 0;
      const addedBytes = Buffer.byteLength(reportId, 'utf8') + Buffer.byteLength(serialized, 'utf8');
      const netDelta = addedBytes - existingBytes;
      if (bucketBytes + netDelta > storageBudgetBytes) {
        omissions.push(budgetOmissionEntry(record, reportExpiresAt(record)));
        rejectedByReason.storage_budget++;
        continue;
      }

      bucketBytes += netDelta;
      cachedBucket.sizes.set(reportId, addedBytes);
      toWrite.push([reportId, serialized, reportExpiresAt(record)]);
      globalExistingById.set(reportId, { day, report: record });
      if (prior && prior.day !== day) {
        const staleList = supersededByDay.get(prior.day) ?? [];
        staleList.push(reportId);
        supersededByDay.set(prior.day, staleList);
      }
      if (existing) updatedCorrectionCount++;
      else storedCount++;

      if (newestPublishedAt === null || candidate.sourcePublishedAt > newestPublishedAt) {
        newestPublishedAt = candidate.sourcePublishedAt;
      }
    }

    for (let i = 0; i < omissions.length; i += chunkSize) {
      await store.hsetChunk(`${REPORT_RETENTION_KEY_PREFIX}:omissions:${day}`, omissions.slice(i, i + chunkSize));
    }
    for (let i = 0; i < toWrite.length; i += chunkSize) {
      const chunk = toWrite.slice(i, i + chunkSize);
      await store.hsetChunk(bucketKey, chunk);
    }
    for (const [oldDay, fields] of supersededByDay.entries()) {
      await removeRows(oldDay, fields);
    }
  }

  const finishedAt = Date.now();
  const prevCheckpoint = opts.captureOnly ? null : await store.getCheckpoint(batch.sourceId);
  const effectiveLastPublishedAt =
    newestPublishedAt !== null && prevCheckpoint?.lastPublishedAt != null
      ? Math.max(newestPublishedAt, prevCheckpoint.lastPublishedAt)
      : newestPublishedAt ?? prevCheckpoint?.lastPublishedAt ?? null;

  // Checkpoint advances ONLY after every chunk write succeeded.
  const checkpoint: IngestionCheckpoint = {
    sourceId: batch.sourceId,
    gaps: ingestionGaps(prevCheckpoint, startedAt, false),
    lastRunAt: startedAt,
    lastSuccessAt: startedAt,
    lastPublishedAt: effectiveLastPublishedAt,
    consecutiveFailures: 0,
    retryAfterMs: 0,
    lagMs: effectiveLastPublishedAt !== null ? Math.max(0, startedAt - effectiveLastPublishedAt) : null,
    lastErrorCode: null,
  };
  if (!opts.captureOnly) await store.setCheckpoint(checkpoint, (MAX_RETENTION_DAYS + 1) * 86400);

  const rejectedCount = Object.values(rejectedByReason).reduce((sum, n) => sum + n, 0);
  const derivedInputCount = rejectedCount + duplicateCount + updatedCorrectionCount + storedCount;
  const reconciliation: IngestionReconciliation = {
    runId,
    startedAt,
    finishedAt,
    latencyMs: Math.max(0, finishedAt - startedAt),
    inputCount: batch.inputCount ?? derivedInputCount,
    rejectedCount,
    rejectedByReason,
    duplicateCount,
    updatedCorrectionCount,
    storedCount,
    upstreamFetchCount: batch.upstreamFetchCount ?? 0,
  };

  if (!opts.captureOnly && store.setLastRunMetrics) {
    await store.setLastRunMetrics(reconciliation, (MAX_RETENTION_DAYS + 1) * 86400);
  }

  return { reconciliation, checkpoint };
}

export function listRetentionDays(nowMs: number, days: number): string[] {
  const clampedDays = Math.max(1, Math.min(days, MAX_RETENTION_DAYS));
  const result: string[] = [];
  for (let offset = 0; offset <= clampedDays; offset++) {
    result.push(utcDayString(nowMs - offset * DAY_MS));
  }
  return result;
}

export async function purgeRevokedReports(
  revokedUrls: ReadonlySet<string>,
  store: RetentionStorageAdapter,
  opts: { nowMs?: number; retentionDays?: number } = {},
): Promise<{ purgedCount: number; scannedBuckets: number }> {
  if (revokedUrls.size === 0) return { purgedCount: 0, scannedBuckets: 0 };
  const normalizedRevokedUrls = buildNormalizedRevokedUrlSet(revokedUrls);
  const nowMs = opts.nowMs ?? Date.now();
  const days = listRetentionDays(nowMs, opts.retentionDays ?? MAX_RETENTION_DAYS);
  let purgedCount = 0;

  for (const day of days) {
    const key = reportDayBucketKey(day);
    const raw = await store.hgetAll(key);
    const toDelete: string[] = [];
    for (const [field, json] of Object.entries(raw)) {
      try {
        const parsed = JSON.parse(json) as Partial<RetainedReport>;
        if (typeof parsed.canonicalUrl === 'string' && normalizedRevokedUrls.has(parsed.canonicalUrl)) {
          toDelete.push(field);
        }
      } catch {
        // Leave non-JSON entries untouched.
      }
    }
    if (toDelete.length > 0) {
      purgedCount += await store.hdel(key, toDelete);
    }
  }

  return { purgedCount, scannedBuckets: days.length };
}

export interface RetainedReportQuery {
  sourceIds?: readonly string[];
  languages?: readonly string[];
  geographicScope?: string;
  sinceMs?: number;
  untilMs?: number;
  retentionDays?: number;
  limit?: number;
}

export interface RetainedReportReadResult {
  reports: RetainedReport[];
  state: 'complete' | 'partial' | 'unavailable';
  storageBudgetRejected?: number;
  readAt: string;
  upstreamFetchCount: 0;
}

/**
 * Reads retained reports strictly from Redis day buckets (zero upstream HTTP
 * fetches). Fails closed whenever operator revocations cannot be read.
 */
export async function readRetainedReports(
  query: RetainedReportQuery,
  store: RetentionStorageAdapter,
  opts: { nowMs?: number; revokedRead?: RevocationRead } = {},
): Promise<RetainedReportReadResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const readAt = new Date(nowMs).toISOString();
  const revoked = opts.revokedRead ?? await readRevokedUrlSet({ raw: true });
  if (!revoked.readable) {
    return { reports: [], state: 'unavailable', readAt, upstreamFetchCount: 0 };
  }
  const normalizedRevokedUrls = buildNormalizedRevokedUrlSet(revoked.urls);

  const days = listRetentionDays(nowMs, query.retentionDays ?? DEFAULT_RETENTION_DAYS);
  const sourceFilter = query.sourceIds?.length ? new Set(query.sourceIds) : null;
  const langFilter = query.languages?.length ? new Set(query.languages.map((l) => l.toLowerCase())) : null;
  const scopeFilter = query.geographicScope?.trim().toUpperCase() || null;
  const sinceMs = query.sinceMs ?? 0;
  const untilMs = query.untilMs ?? Number.MAX_SAFE_INTEGER;
  const limit = Math.max(1, Math.min(query.limit ?? 500, 2000));

  const omissionKeys = days.map((day) => `${REPORT_RETENTION_KEY_PREFIX}:omissions:${day}`);
  const omissionBuckets = store.hgetAllBatch
    ? await store.hgetAllBatch(omissionKeys)
    : await mapWithConcurrency(omissionKeys, 4, (key) => store.hgetAll(key));
  const dayBuckets = await mapWithConcurrency(days, 4, (day) => store.hgetAll(reportDayBucketKey(day)));

  const deduped = new Map<string, RetainedReport>();
  const omissions = new Map<string, { sourcePublishedAt: number; revision: number }>();
  for (let i = 0; i < days.length; i++) {
    const gaps = omissionBuckets[i] ?? {};
    for (const [id, json] of Object.entries(gaps)) {
      let gap: Pick<RetainedReport, 'sourceId' | 'sourcePublishedAt' | 'revision' | 'language' | 'geographicScope'> & { expiresAt: number };
      try {
        gap = JSON.parse(json) as Pick<RetainedReport, 'sourceId' | 'sourcePublishedAt' | 'revision' | 'language' | 'geographicScope'> & { expiresAt: number };
      } catch {
        continue;
      }
      if (gap.expiresAt <= nowMs || gap.sourcePublishedAt < sinceMs || gap.sourcePublishedAt > untilMs) continue;
      if (sourceFilter && !sourceFilter.has(gap.sourceId)) continue;
      if (langFilter && !langFilter.has(gap.language.toLowerCase())) continue;
      if (scopeFilter && !gap.geographicScope.some(code => code.toUpperCase() === scopeFilter || code.toUpperCase().startsWith(`${scopeFilter}-`))) continue;
      if ((omissions.get(id)?.sourcePublishedAt ?? 0) <= gap.sourcePublishedAt) omissions.set(id, gap);
    }
    const raw = dayBuckets[i] ?? {};
    for (const json of Object.values(raw)) {
      let item: RetainedReport;
      try {
        item = JSON.parse(json) as RetainedReport;
      } catch {
        continue;
      }
      if (!item || typeof item.canonicalUrl !== 'string' || normalizedRevokedUrls.has(item.canonicalUrl)) continue;
      if (!item.rights?.commercialRedistribution) continue;
      if (!(reportExpiresAt(item) > nowMs)) continue;
      if (sourceFilter && !sourceFilter.has(item.sourceId)) continue;
      if (langFilter && !langFilter.has(item.language.toLowerCase())) continue;
      if (scopeFilter && !item.geographicScope.some((code) => code.toUpperCase() === scopeFilter || code.toUpperCase().startsWith(`${scopeFilter}-`))) {
        continue;
      }

      const existing = deduped.get(item.reportId);
      if (!existing || supersedes(item, existing)) {
        deduped.set(item.reportId, item);
      }
    }
  }

  const reports = [...deduped.values()]
    .filter(item => item.sourcePublishedAt >= sinceMs && item.sourcePublishedAt <= untilMs)
    .sort((a, b) => b.sourcePublishedAt - a.sourcePublishedAt || a.reportId.localeCompare(b.reportId))
    .slice(0, limit);

  // Reconcile against the entire archive before pagination. An older stored
  // revision cannot satisfy a rejected correction. Redis expires the markers.
  let storageBudgetRejected = 0;
  for (const [id, gap] of omissions) {
    const stored = deduped.get(id);
    if (!stored || stored.sourcePublishedAt < gap.sourcePublishedAt
      || (stored.sourcePublishedAt === gap.sourcePublishedAt && stored.revision < gap.revision)) storageBudgetRejected++;
  }
  return {
    reports,
    state: storageBudgetRejected ? 'partial' : 'complete',
    storageBudgetRejected,
    readAt,
    upstreamFetchCount: 0,
  };
}

export interface ScheduledSourceRunResult {
  sourceId: string;
  status: 'ok' | 'skipped-backoff' | 'malformed' | 'fetch-error';
  reconciliation: IngestionReconciliation | null;
  checkpoint: IngestionCheckpoint;
  errorCode: string | null;
}

export interface ScheduledIngestionSummary {
  runId: string;
  startedAt: number;
  finishedAt: number;
  latencyMs: number;
  upstreamFetchCount: number;
  purgedRevokedCount: number;
  inputCount: number;
  rejectedCount: number;
  rejectedByReason: Record<RejectionReason, number>;
  duplicateCount: number;
  updatedCorrectionCount: number;
  storedCount: number;
  sources: ScheduledSourceRunResult[];
}

export type FetchFeedXml = (
  feedUrl: string,
  signal: AbortSignal,
) => Promise<{ ok: true; xml: string } | { ok: false; errorCode: string }>;

/**
 * Independent scheduled ingestion runner for EU public safety & local sources.
 * Runs decoupled from dashboard requests, honors per-source retry backoff on
 * provider downtime, purges operator-revoked URLs across active and historical
 * buckets, and reconciles input/rejected/duplicate/correction/stored counts.
 */
export async function runScheduledReportIngestion(
  sources: readonly EuPublicSafetySourceSpec[],
  fetchXml: FetchFeedXml,
  store: RetentionStorageAdapter,
  opts: {
    nowMs?: number;
    runId?: string;
    revokedRead?: RevocationRead;
    perFeedTimeoutMs?: number;
    storageBudgetBytes?: number;
    chunkSize?: number;
  } = {},
): Promise<ScheduledIngestionSummary> {
  const startedAt = opts.nowMs ?? Date.now();
  const runId = opts.runId ?? `sched-${startedAt}`;
  const perFeedTimeoutMs = opts.perFeedTimeoutMs ?? 12_000;

  const revoked = opts.revokedRead ?? await readRevokedUrlSet({ fresh: true, raw: true });
  if (!revoked.readable) {
    throw new Error('Cannot run scheduled report ingestion while revocation set is unreadable');
  }

  const purgeResult = await purgeRevokedReports(revoked.urls, store, { nowMs: startedAt });
  const rejectedByReason = emptyRejectionCounts();
  const sourceResults: ScheduledSourceRunResult[] = [];
  let upstreamFetchCount = 0;
  let inputCount = 0;
  let duplicateCount = 0;
  let updatedCorrectionCount = 0;
  let storedCount = 0;

  for (const source of sources) {
    const prev = await store.getCheckpoint(source.sourceId);
    if (prev && prev.retryAfterMs > 0 && startedAt < prev.lastRunAt + prev.retryAfterMs) {
      sourceResults.push({
        sourceId: source.sourceId,
        status: 'skipped-backoff',
        reconciliation: null,
        checkpoint: prev,
        errorCode: prev.lastErrorCode,
      });
      continue;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), perFeedTimeoutMs);
    let fetched: { ok: true; xml: string } | { ok: false; errorCode: string };
    try {
      upstreamFetchCount++;
      fetched = await fetchXml(source.feedUrl, ctrl.signal);
    } catch (err) {
      const code = err instanceof Error ? err.name || 'FETCH_ERROR' : 'FETCH_ERROR';
      fetched = { ok: false, errorCode: code };
    } finally {
      clearTimeout(timer);
    }

    if (!fetched.ok) {
      const checkpoint = await recordSourceFailure(source.sourceId, fetched.errorCode, startedAt, store);
      sourceResults.push({
        sourceId: source.sourceId,
        status: 'fetch-error',
        reconciliation: null,
        checkpoint,
        errorCode: fetched.errorCode,
      });
      continue;
    }

    const parsed = parseFeedReportsForRetention(fetched.xml, source, {
      nowMs: startedAt,
      retainedFrom: 'scheduled-ingestion',
    });

    const allInvalid = parsed.inputCount > 0 && !parsed.candidates.length && !parsed.rejectedByReason.expired_age;
    if (parsed.malformedFeed || allInvalid) {
      inputCount += parsed.inputCount;
      for (const reason of Object.keys(rejectedByReason) as RejectionReason[]) {
        rejectedByReason[reason] += parsed.rejectedByReason[reason];
      }
      const checkpoint = await recordSourceFailure(source.sourceId, 'MALFORMED_FEED', startedAt, store);
      sourceResults.push({
        sourceId: source.sourceId,
        status: 'malformed',
        reconciliation: null,
        checkpoint,
        errorCode: 'MALFORMED_FEED',
      });
      continue;
    }

    const { reconciliation, checkpoint } = await ingestReports(
      {
        sourceId: source.sourceId,
        candidates: parsed.candidates,
        preRejectedByReason: parsed.rejectedByReason,
        inputCount: parsed.inputCount,
        upstreamFetchCount: 1,
      },
      store,
      {
        nowMs: startedAt,
        runId: `${runId}:${source.sourceId}`,
        revokedRead: revoked,
        storageBudgetBytes: opts.storageBudgetBytes,
        chunkSize: opts.chunkSize,
      },
    );

    inputCount += reconciliation.inputCount;
    duplicateCount += reconciliation.duplicateCount;
    updatedCorrectionCount += reconciliation.updatedCorrectionCount;
    storedCount += reconciliation.storedCount;
    for (const reason of Object.keys(rejectedByReason) as RejectionReason[]) {
      rejectedByReason[reason] += reconciliation.rejectedByReason[reason];
    }

    sourceResults.push({
      sourceId: source.sourceId,
      status: 'ok',
      reconciliation,
      checkpoint,
      errorCode: null,
    });
  }

  const finishedAt = Date.now();
  const rejectedCount = Object.values(rejectedByReason).reduce((sum, n) => sum + n, 0);
  const summary: ScheduledIngestionSummary = {
    runId,
    startedAt,
    finishedAt,
    latencyMs: Math.max(0, finishedAt - startedAt),
    upstreamFetchCount,
    purgedRevokedCount: purgeResult.purgedCount,
    inputCount,
    rejectedCount,
    rejectedByReason,
    duplicateCount,
    updatedCorrectionCount,
    storedCount,
    sources: sourceResults,
  };

  if (store.setLastRunMetrics) {
    await store.setLastRunMetrics(
      {
        runId: summary.runId,
        startedAt: summary.startedAt,
        finishedAt: summary.finishedAt,
        latencyMs: summary.latencyMs,
        inputCount: summary.inputCount,
        rejectedCount: summary.rejectedCount,
        rejectedByReason: summary.rejectedByReason,
        duplicateCount: summary.duplicateCount,
        updatedCorrectionCount: summary.updatedCorrectionCount,
        storedCount: summary.storedCount,
        upstreamFetchCount: summary.upstreamFetchCount,
      },
      (MAX_RETENTION_DAYS + 1) * 86400,
    );
  }

  return summary;
}

function parseHashResult(rawValue: unknown): Record<string, string> {
  if (Array.isArray(rawValue)) {
    const out: Record<string, string> = {};
    for (let i = 0; i + 1 < rawValue.length; i += 2) {
      out[String(rawValue[i])] = String(rawValue[i + 1]);
    }
    return out;
  }
  if (rawValue && typeof rawValue === 'object') {
    return rawValue as Record<string, string>;
  }
  return {};
}

/**
 * Production Upstash Redis storage adapter reusing `server/_shared/redis.ts`.
 * Defaults to `raw = true` (unprefixed keys) to share the exact keyspace with
 * the Railway scheduled seeder across production and preview deployments.
 */
export function createRedisReportRetentionStore(options: { raw?: boolean } = {}): RetentionStorageAdapter {
  const raw = options.raw ?? true;
  return {
    async hgetAll(key: string, prefix?: string): Promise<Record<string, string>> {
      if (!isRedisConfigured()) return {};
      const res = await runRedisPipeline([readReportsCommand(key, prefix)], raw);
      if (res.length !== 1 || res[0]?.error) {
        throw new Error(`Redis report read failed for ${key}`);
      }
      return parseHashResult(res[0]?.result);
    },
    async hgetAllBatch(keys: readonly string[], prefix?: string): Promise<Array<Record<string, string>>> {
      if (keys.length === 0) return [];
      if (!isRedisConfigured()) return keys.map(() => ({}));
      const res = await runRedisPipeline(keys.map((key) => readReportsCommand(key, prefix)), raw);
      if (res.length !== keys.length) {
        throw new Error(`Redis report batch read failed (expected ${keys.length} results, got ${res.length})`);
      }
      return res.map((entry, idx) => {
        if (entry?.error) {
          throw new Error(`Redis report read failed for ${keys[idx]}`);
        }
        return parseHashResult(entry?.result);
      });
    },
    async hsetChunk(key: string, entries: ReadonlyArray<readonly [string, string, number]>): Promise<void> {
      if (!isRedisConfigured() || entries.length === 0) return;
      const res = await runRedisPipeline([writeReportsCommand(key, entries)], raw);
      if (res.length !== 1 || res[0]?.error || res[0]?.result !== 1) {
        throw new Error(`Redis HSET chunk failed for ${key}`);
      }
    },
    async hdel(key: string, fields: readonly string[]): Promise<number> {
      if (!isRedisConfigured() || fields.length === 0) return 0;
      const res = await runRedisPipeline([['HDEL', key, ...fields]], raw);
      if (res.length !== 1 || res[0]?.error) {
        throw new Error(`Redis HDEL failed for ${key}`);
      }
      const deleted = Number(res[0]?.result ?? 0);
      return Number.isFinite(deleted) ? deleted : 0;
    },
    async getCheckpoint(sourceId: string): Promise<IngestionCheckpoint | null> {
      if (!isRedisConfigured()) return null;
      return (await getCachedJson(reportCheckpointKey(sourceId), raw)) as IngestionCheckpoint | null;
    },
    async setCheckpoint(checkpoint: IngestionCheckpoint, ttlSeconds: number): Promise<void> {
      if (!isRedisConfigured()) return;
      const ok = await setCachedJson(reportCheckpointKey(checkpoint.sourceId), checkpoint, ttlSeconds, raw);
      if (!ok) {
        throw new Error(`Redis checkpoint SET failed for ${checkpoint.sourceId}`);
      }
    },
    async setLastRunMetrics(metrics: IngestionReconciliation, ttlSeconds: number): Promise<void> {
      if (!isRedisConfigured()) return;
      const ok = await setCachedJson(reportLastRunMetricsKey(), metrics, ttlSeconds, raw);
      if (!ok) {
        console.warn('[report-retention] Redis last-run metrics SET failed');
      }
    },
    async getLastRunMetrics() {
      if (!isRedisConfigured()) return null;
      const scheduled = await getCachedJson(REPORT_RETENTION_KEY_PREFIX + ':last-run', raw) as { storageBudgetRejected?: number } | null;
      if (typeof scheduled?.storageBudgetRejected === 'number') return { storageBudgetRejected: scheduled.storageBudgetRejected };
      return (await getCachedJson(reportLastRunMetricsKey(), raw)) as IngestionReconciliation | null;
    },
  };
}
