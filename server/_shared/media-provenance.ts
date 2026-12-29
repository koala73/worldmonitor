/**
 * Media provenance, perceptual repost collapse, and uploader-held-out confidence
 * calibration for Cross-Modal Physical Verification (#11762, Phase 2 of #11767).
 *
 * Prevents viral repost chains or recycled historical footage from masquerading as
 * independent visual sightings, and calibrates location confidence on disjoint
 * unseen uploaders so photographer/channel leakage cannot inflate accuracy.
 *
 * Kept pure TypeScript without Node built-ins or browser UI imports so API,
 * server, and Node test runners share a single contract.
 */

import type { MediaProvenanceInput } from '../../shared/physical-corroboration.js';

export const DEFAULT_DHASH_HAMMING_THRESHOLD = 6;
export const DEFAULT_RECYCLED_WINDOW_GAP_MS = 24 * 60 * 60 * 1000;
export const MIN_UNSEEN_LOCATION_CONFIDENCE = 0.75;
export const MEDIA_SIGHTING_KEY_PREFIX = 'media:sighting:v1:';
export const MEDIA_SIGHTING_TTL_SECONDS = 30 * 24 * 60 * 60;
export const MAX_MEDIA_ITEMS_PER_CLAIM = 32;
export const DEFAULT_HOLDOUT_EVAL_FRACTION = 0.4;
export const DEFAULT_CONFIDENCE_CANDIDATES: readonly number[] = [
  0.5,
  0.55,
  0.6,
  0.65,
  0.7,
  0.75,
  0.8,
  0.85,
  0.9,
  0.95,
];

export interface MediaItemInput {
  readonly id?: string;
  readonly url?: string | null;
  readonly dHash?: string | null;
  readonly seenAtMs: number;
  readonly uploader?: string | null;
  readonly outlet?: string | null;
  readonly title?: string | null;
}

export interface HistoricalMediaSighting {
  readonly canonicalUrl?: string | null;
  readonly url?: string | null;
  readonly dHash?: string | null;
  readonly firstSeenAtMs: number;
  readonly firstSeenUploader?: string | null;
  readonly outlet?: string | null;
  readonly title?: string | null;
}

export interface MediaOriginGroup {
  readonly originId: string;
  readonly canonicalUrl: string | null;
  readonly representativeDHash: string | null;
  readonly firstSeenAtMs: number;
  readonly firstSeenAt: string;
  readonly firstSeenUploader: string;
  readonly firstSeenOutlet: string;
  readonly itemCount: number;
  readonly repostCount: number;
  readonly uploaders: readonly string[];
  readonly outlets: readonly string[];
  readonly recycledAcrossWindows: boolean;
  readonly priorSeenAt: string | null;
  readonly priorSeenAtMs: number | null;
  readonly priorTitle: string | null;
}

export interface MediaProvenanceSummary {
  readonly originCount: number;
  readonly totalItems: number;
  readonly repostCount: number;
  readonly truncated: boolean;
  readonly droppedItemCount: number;
  readonly recycledAcrossWindows: boolean;
  readonly priorSeenAt: string | null;
  readonly priorTitle: string | null;
  readonly origins: readonly MediaOriginGroup[];
}

export interface CollapseMediaProvenanceOptions {
  readonly maxHammingDistance?: number;
  readonly historicalSightings?: readonly HistoricalMediaSighting[];
  /** Reference time (epoch ms) for cross-window checks; defaults per origin to its latest current member `seenAtMs`. */
  readonly currentClaimAtMs?: number;
  readonly recycledWindowGapMs?: number;
}

export interface MediaEvalSample {
  readonly id: string;
  readonly uploader: string;
  readonly outlet?: string;
  readonly url?: string | null;
  readonly dHash?: string | null;
  readonly originGroupId?: string | null;
  readonly predictedCountry: string;
  readonly actualCountry: string;
  readonly confidence: number;
}

export interface UploaderHoldoutSplit {
  readonly reference: readonly MediaEvalSample[];
  readonly evaluation: readonly MediaEvalSample[];
}

export interface UploaderLeakageCheck {
  readonly valid: boolean;
  readonly overlappingUploaders: readonly string[];
  readonly overlappingOrigins: readonly string[];
  readonly missingUploaderSampleIds: readonly string[];
}

export interface ThresholdEvaluationMetrics {
  readonly threshold: number | null;
  readonly total: number;
  readonly pinnedCount: number;
  readonly abstainedCount: number;
  readonly abstentionRate: number;
  readonly correctPinnedCount: number;
  readonly confidentWrongCount: number;
  readonly confidentWrongRate: number;
  readonly pinnedAccuracy: number | null;
  readonly overallAccuracy: number;
}

export interface ThresholdCalibrationResult {
  readonly calibrated: boolean;
  readonly recommendedThreshold: number | null;
  readonly maxConfidentWrongRate: number;
  readonly candidates: readonly ThresholdEvaluationMetrics[];
  readonly chosenMetrics: ThresholdEvaluationMetrics;
}

export interface LocationConfidenceGateResult {
  readonly allowed: boolean;
  readonly abstained: boolean;
  readonly confidence: number | null;
  readonly threshold: number | null;
  readonly reason: string | null;
}

const DHASH_WIDTH = 9;
const DHASH_HEIGHT = 8;
const DHASH_HEX_RE = /^[0-9a-f]{16}$/;
const MAX_VALID_DATE_MS = 8_640_000_000_000_000;
const UNIVERSAL_TRACKING_PARAM_RE =
  /^(?:utm_[a-z0-9_]+|fbclid|gclid|mc_cid|mc_eid|igshid|si|ref_src|ref_url)$/i;
const RESIZE_PARAM_RE = /^(?:w|h|width|height|quality|q|fit|auto|fm|dpr|resize|crop)$/i;
const TWITTER_RENDITION_PARAM_RE = /^(?:format|name)$/i;
const CLOUDFLARE_IMAGE_PROXY_PREFIX = '/cdn-cgi/image/';
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isValidTimestampMs(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_VALID_DATE_MS;
}

function shouldStripQueryParam(cleanHost: string, key: string): boolean {
  if (UNIVERSAL_TRACKING_PARAM_RE.test(key) || RESIZE_PARAM_RE.test(key)) return true;
  if (cleanHost === 'pbs.twimg.com' || cleanHost.endsWith('.twimg.com')) {
    return TWITTER_RENDITION_PARAM_RE.test(key);
  }
  return false;
}

/** Normalizes an uploader or channel identifier for case-insensitive leakage checks. */
export function normalizeUploaderKey(uploader: string | null | undefined): string {
  return typeof uploader === 'string' ? uploader.trim().toLowerCase() : '';
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isBlockedIpv4Octets(o1: number, o2: number, o3: number): boolean {
  if (o1 === 0 || o1 === 10 || o1 === 127 || o1 >= 224) return true;
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true;
  if (o1 === 169 && o2 === 254) return true;
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
  if (o1 === 192 && o2 === 0 && (o3 === 0 || o3 === 2)) return true;
  if (o1 === 192 && o2 === 88 && o3 === 99) return true;
  if (o1 === 192 && o2 === 168) return true;
  if (o1 === 198 && (o2 === 18 || o2 === 19)) return true;
  if (o1 === 198 && o2 === 51 && o3 === 100) return true;
  if (o1 === 203 && o2 === 0 && o3 === 113) return true;
  return false;
}

function isBlockedEmbeddedIpv4(hi: number, lo: number): boolean {
  return isBlockedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff);
}

function isDisallowedIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return false;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return false;
    octets.push(value);
  }
  const [o1, o2, o3] = octets as [number, number, number, number];
  return isBlockedIpv4Octets(o1, o2, o3);
}

function expandIpv6Words(bare: string): number[] | null {
  const halves = bare.split('::');
  if (halves.length > 2) return null;

  const parseSection = (section: string): number[] | null => {
    if (section === '') return [];
    const tokens = section.split(':');
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        if (i !== tokens.length - 1 || !isValidIpv4Format(token)) return null;
        const octs = token.split('.').map(Number) as [number, number, number, number];
        words.push((octs[0] << 8) | octs[1], (octs[2] << 8) | octs[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        words.push(Number.parseInt(token, 16));
      }
    }
    return words;
  };

  if (halves.length === 1) {
    const words = parseSection(halves[0]!);
    return words && words.length === 8 ? words : null;
  }

  const left = parseSection(halves[0]!);
  const right = parseSection(halves[1]!);
  if (!left || !right || left.length + right.length >= 8) return null;
  const zeros = Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...zeros, ...right];
}

function isValidIpv4Format(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function isDisallowedIpv6(rawHost: string): boolean {
  let bare = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const zoneIdx = bare.indexOf('%');
  if (zoneIdx !== -1) bare = bare.slice(0, zoneIdx);
  const words = expandIpv6Words(bare);
  if (!words) return true;

  const [w0, w1, w2, w3, w4, w5, w6, w7] = words as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const isHighSevenZero = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0;
  // Unspecified :: and loopback ::1
  if (isHighSevenZero && (w7 === 0 || w7 === 1)) return true;
  // ULA fc00::/7
  if ((w0 & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10 and deprecated site-local fec0::/10
  if ((w0 & 0xffc0) === 0xfe80 || (w0 & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((w0 & 0xff00) === 0xff00) return true;
  // 2001:db8::/32 documentation prefix and 2001::/23 IETF protocol assignments (incl. Teredo)
  if (w0 === 0x2001 && (w1 === 0x0db8 || w1 < 0x0200)) return true;
  // Local-use NAT64 64:ff9b:1::/48 and discard-only 100::/64
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0x0001) return true;
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) return true;
  // Embedded-IPv4: ::ffff:0:0/96 (v4-mapped)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
    return isBlockedEmbeddedIpv4(w6, w7);
  }
  // Embedded-IPv4: ::ffff:0:0:0/96 (SIIT)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xffff && w5 === 0) {
    return isBlockedEmbeddedIpv4(w6, w7);
  }
  // Embedded-IPv4: 64:ff9b::/96 (NAT64)
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return isBlockedEmbeddedIpv4(w6, w7);
  }
  // Embedded-IPv4: ::/96 (IPv4-compatible)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return isBlockedEmbeddedIpv4(w6, w7);
  }
  // Embedded-IPv4: 2002::/16 (6to4)
  if (w0 === 0x2002) {
    return isBlockedEmbeddedIpv4(w1, w2);
  }
  return false;
}

function isDisallowedMediaHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (host.startsWith('[') || host.includes(':')) return isDisallowedIpv6(host);
  if (/^\d+$/.test(host)) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (!host.includes('.')) return true;
  return isDisallowedIpv4(host);
}

function canonicalizeMediaUrlInternal(rawUrl: string | null | undefined, depth: number): string | null {
  if (typeof rawUrl !== 'string' || depth > 2) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (isDisallowedMediaHost(parsed.hostname)) return null;

  // Unwrap Cloudflare /cdn-cgi/image/<options>/<target> resize paths when deterministic.
  if (parsed.pathname.startsWith(CLOUDFLARE_IMAGE_PROXY_PREFIX)) {
    const rest = parsed.pathname.slice(CLOUDFLARE_IMAGE_PROXY_PREFIX.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0) return null;
    const target = rest.slice(slashIdx + 1);
    if (!target || target.startsWith('//')) return null;
    if (/^https?:\/\//i.test(target)) {
      return canonicalizeMediaUrlInternal(`${target}${parsed.search}`, depth + 1);
    }
    const cleanTarget = target.replace(/^\/+/, '');
    const unwrapped = `${parsed.origin}/${cleanTarget}${parsed.search}`;
    return canonicalizeMediaUrlInternal(unwrapped, depth + 1);
  }

  const cleanHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const portSegment = parsed.port && parsed.port !== '443' ? `:${parsed.port}` : '';
  const cleanPath = parsed.pathname || '/';

  const keptParams: [string, string][] = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    if (!shouldStripQueryParam(cleanHost, key)) {
      keptParams.push([key, value]);
    }
  }
  keptParams.sort((a, b) => compareStrings(a[0], b[0]));

  const query = new URLSearchParams(keptParams).toString();
  return `https://${cleanHost}${portSegment}${cleanPath}${query ? `?${query}` : ''}`;
}

/**
 * Canonicalizes a public HTTPS media URL into a stable **provenance key only**
 * (rejecting private/loopback hosts and credentials, unwrapping deterministic
 * CDN resize proxies, stripping tracking and scoped rendition query params,
 * and sorting distinct parameter keys while preserving repeated-key value order).
 *
 * Hostname validation here does not resolve DNS records or validate redirects;
 * a non-null return value does not authorize an outbound fetch. Callers that
 * fetch media must enforce separate outbound SSRF/DNS/redirect guards.
 */
export function canonicalizeMediaUrl(rawUrl: string | null | undefined): string | null {
  return canonicalizeMediaUrlInternal(rawUrl, 0);
}

/** Validates and canonicalizes a 64-bit hexadecimal dHash string (`16` lowercase hex digits). */
export function normalizeDHash64(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase().replace(/^0x/, '');
  return DHASH_HEX_RE.test(trimmed) ? trimmed : null;
}

/**
 * Computes a deterministic 64-bit difference hash (dHash) over row-major
 * grayscale luminance samples by downsampling to 9x8 and comparing adjacent columns.
 */
export function computeDHash64FromGrayscale(
  pixels: readonly number[] | Uint8Array,
  width: number,
  height: number,
): string | null {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < DHASH_WIDTH ||
    height < DHASH_HEIGHT
  ) {
    return null;
  }
  if (!pixels || pixels.length < width * height) return null;

  const grid = new Array<number>(DHASH_WIDTH * DHASH_HEIGHT);
  for (let ty = 0; ty < DHASH_HEIGHT; ty++) {
    const yStart = Math.floor((ty * height) / DHASH_HEIGHT);
    const yEnd = Math.max(yStart + 1, Math.floor(((ty + 1) * height) / DHASH_HEIGHT));
    for (let tx = 0; tx < DHASH_WIDTH; tx++) {
      const xStart = Math.floor((tx * width) / DHASH_WIDTH);
      const xEnd = Math.max(xStart + 1, Math.floor(((tx + 1) * width) / DHASH_WIDTH));
      let sum = 0;
      let count = 0;
      for (let y = yStart; y < yEnd; y++) {
        const rowOffset = y * width;
        for (let x = xStart; x < xEnd; x++) {
          const val = pixels[rowOffset + x];
          if (typeof val !== 'number' || !Number.isFinite(val)) return null;
          sum += val;
          count += 1;
        }
      }
      grid[ty * DHASH_WIDTH + tx] = sum / count;
    }
  }

  let hash = 0n;
  for (let y = 0; y < DHASH_HEIGHT; y++) {
    const rowOffset = y * DHASH_WIDTH;
    for (let x = 0; x < DHASH_HEIGHT; x++) {
      const bit = grid[rowOffset + x]! > grid[rowOffset + x + 1]! ? 1n : 0n;
      hash = (hash << 1n) | bit;
    }
  }

  return hash.toString(16).padStart(16, '0');
}

/** Computes Hamming distance (0..64) between two normalized 64-bit dHash strings. */
export function hammingDistance64(
  hashA: string | null | undefined,
  hashB: string | null | undefined,
): number | null {
  const normA = normalizeDHash64(hashA);
  const normB = normalizeDHash64(hashB);
  if (!normA || !normB) return null;

  let xor = BigInt(`0x${normA}`) ^ BigInt(`0x${normB}`);
  let distance = 0;
  while (xor !== 0n) {
    xor &= xor - 1n;
    distance += 1;
  }
  return distance;
}

/** Returns four 16-bit LSH band Redis keys for bounded historical sighting lookup. */
export function dHashBandKeys(hash: string | null | undefined): readonly string[] {
  const norm = normalizeDHash64(hash);
  if (!norm) return [];
  return [
    `${MEDIA_SIGHTING_KEY_PREFIX}b0:${norm.slice(0, 4)}`,
    `${MEDIA_SIGHTING_KEY_PREFIX}b1:${norm.slice(4, 8)}`,
    `${MEDIA_SIGHTING_KEY_PREFIX}b2:${norm.slice(8, 12)}`,
    `${MEDIA_SIGHTING_KEY_PREFIX}b3:${norm.slice(12, 16)}`,
  ];
}

class DisjointSet {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }

  find(index: number): number {
    let root = index;
    while (this.parent[root] !== root) {
      root = this.parent[root]!;
    }
    let cur = index;
    while (cur !== root) {
      const next = this.parent[cur]!;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      if (ra < rb) this.parent[rb] = ra;
      else this.parent[ra] = rb;
    }
  }
}

interface NormalizedMediaItem {
  readonly id: string;
  readonly canonicalUrl: string | null;
  readonly dHash: string | null;
  readonly seenAtMs: number;
  readonly uploader: string;
  readonly outlet: string;
  readonly title: string | null;
}

interface NormalizedHistoricalSighting {
  readonly canonicalUrl: string | null;
  readonly dHash: string | null;
  readonly firstSeenAtMs: number;
  readonly firstSeenUploader: string | null;
  readonly outlet: string | null;
  readonly title: string | null;
}

function resolveMaxHammingDistance(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_DHASH_HAMMING_THRESHOLD;
  return Math.max(0, Math.min(64, Math.floor(raw)));
}

function resolveWindowGapMs(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_RECYCLED_WINDOW_GAP_MS;
  }
  return raw;
}

function normalizeLabel(raw: string | null | undefined, fallback: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || fallback;
}

function normalizeMediaItems(items: readonly MediaItemInput[]): NormalizedMediaItem[] {
  const normalized: NormalizedMediaItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || !isValidTimestampMs(item.seenAtMs)) continue;
    const canonicalUrl = canonicalizeMediaUrl(item.url);
    const dHash = normalizeDHash64(item.dHash);
    if (!canonicalUrl && !dHash) continue;

    const outletRaw = normalizeLabel(item.outlet, '');
    const uploader = normalizeLabel(item.uploader, outletRaw || 'unknown');
    const outlet = outletRaw || uploader;
    const title = normalizeLabel(item.title, '') || null;
    const id = normalizeLabel(item.id, '') || `${canonicalUrl ?? ''}|${dHash ?? ''}|${item.seenAtMs}`;

    normalized.push({
      id,
      canonicalUrl,
      dHash,
      seenAtMs: item.seenAtMs,
      uploader,
      outlet,
      title,
    });
  }

  normalized.sort(
    (a, b) =>
      a.seenAtMs - b.seenAtMs ||
      compareStrings(a.canonicalUrl ?? '', b.canonicalUrl ?? '') ||
      compareStrings(a.dHash ?? '', b.dHash ?? '') ||
      compareStrings(a.uploader, b.uploader) ||
      compareStrings(a.outlet, b.outlet) ||
      compareStrings(a.id, b.id) ||
      compareStrings(a.title ?? '', b.title ?? ''),
  );
  return normalized;
}

function normalizeHistoricalSightings(
  sightings: readonly HistoricalMediaSighting[] | undefined,
): NormalizedHistoricalSighting[] {
  if (!Array.isArray(sightings) || sightings.length === 0) return [];
  const normalized: NormalizedHistoricalSighting[] = [];
  for (const entry of sightings) {
    if (!entry || !isValidTimestampMs(entry.firstSeenAtMs)) continue;
    const canonicalUrl = canonicalizeMediaUrl(entry.canonicalUrl ?? entry.url);
    const dHash = normalizeDHash64(entry.dHash);
    if (!canonicalUrl && !dHash) continue;
    const firstSeenUploader = normalizeLabel(entry.firstSeenUploader, '') || null;
    const outlet = normalizeLabel(entry.outlet, '') || null;
    const title = normalizeLabel(entry.title, '') || null;
    normalized.push({
      canonicalUrl,
      dHash,
      firstSeenAtMs: entry.firstSeenAtMs,
      firstSeenUploader,
      outlet,
      title,
    });
  }
  normalized.sort(
    (a, b) =>
      a.firstSeenAtMs - b.firstSeenAtMs ||
      compareStrings(a.canonicalUrl ?? '', b.canonicalUrl ?? '') ||
      compareStrings(a.dHash ?? '', b.dHash ?? '') ||
      compareStrings(a.firstSeenUploader ?? '', b.firstSeenUploader ?? '') ||
      compareStrings(a.outlet ?? '', b.outlet ?? '') ||
      compareStrings(a.title ?? '', b.title ?? ''),
  );
  return normalized;
}

/**
 * Deterministically collapses duplicate URLs and perceptually similar (`dHash`
 * Hamming distance <= threshold) reposts into single-origin groups, preserving
 * earliest timestamp/uploader provenance and flagging cross-window reuse against
 * `options.currentClaimAtMs` (defaulting per origin to its latest current member).
 */
export function collapseMediaProvenance(
  items: readonly MediaItemInput[],
  options: CollapseMediaProvenanceOptions = {},
): MediaProvenanceSummary {
  const maxHamming = resolveMaxHammingDistance(options.maxHammingDistance);
  const gapMs = resolveWindowGapMs(options.recycledWindowGapMs);
  const currentClaimAtMs = isValidTimestampMs(options.currentClaimAtMs)
    ? options.currentClaimAtMs
    : null;

  const sorted = normalizeMediaItems(items);
  const bounded = sorted.slice(0, MAX_MEDIA_ITEMS_PER_CLAIM);
  const droppedItemCount = sorted.length - bounded.length;
  const truncated = droppedItemCount > 0;
  if (bounded.length === 0) {
    return {
      originCount: 0,
      totalItems: 0,
      repostCount: 0,
      truncated: false,
      droppedItemCount: 0,
      recycledAcrossWindows: false,
      priorSeenAt: null,
      priorTitle: null,
      origins: [],
    };
  }

  const sightings = normalizeHistoricalSightings(options.historicalSightings);
  const dsu = new DisjointSet(bounded.length + sightings.length);
  for (let i = 0; i < bounded.length; i++) {
    const a = bounded[i]!;
    for (let j = i + 1; j < bounded.length; j++) {
      const b = bounded[j]!;
      const sameUrl = a.canonicalUrl !== null && b.canonicalUrl !== null && a.canonicalUrl === b.canonicalUrl;
      const dist = hammingDistance64(a.dHash, b.dHash);
      if (sameUrl || (dist !== null && dist <= maxHamming)) {
        dsu.union(i, j);
      }
    }
  }

  // Group historical records sharing an exact canonical URL or dHash, then attach matching current items.
  const histUrlOwner = new Map<string, number>();
  const histHashOwner = new Map<string, number>();
  for (let s = 0; s < sightings.length; s++) {
    const sighting = sightings[s]!;
    const histNode = bounded.length + s;
    if (sighting.canonicalUrl !== null) {
      const prev = histUrlOwner.get(sighting.canonicalUrl);
      if (prev !== undefined) dsu.union(prev, histNode);
      else histUrlOwner.set(sighting.canonicalUrl, histNode);
    }
    if (sighting.dHash !== null) {
      const prev = histHashOwner.get(sighting.dHash);
      if (prev !== undefined) dsu.union(prev, histNode);
      else histHashOwner.set(sighting.dHash, histNode);
    }
    for (let i = 0; i < bounded.length; i++) {
      const item = bounded[i]!;
      const exactUrl = sighting.canonicalUrl !== null && item.canonicalUrl === sighting.canonicalUrl;
      const exactHash = sighting.dHash !== null && item.dHash === sighting.dHash;
      if (exactUrl || exactHash) {
        dsu.union(i, histNode);
      }
    }
  }

  const buckets = new Map<number, NormalizedMediaItem[]>();
  for (let i = 0; i < bounded.length; i++) {
    const root = dsu.find(i);
    const list = buckets.get(root) ?? [];
    list.push(bounded[i]!);
    buckets.set(root, list);
  }

  const origins: MediaOriginGroup[] = [];

  for (const [root, members] of buckets.entries()) {
    const earliest = members[0]!;
    const latest = members[members.length - 1]!;
    const canonicalUrl = members.find((m) => m.canonicalUrl !== null)?.canonicalUrl ?? null;
    const representativeDHash = members.find((m) => m.dHash !== null)?.dHash ?? null;
    const originId = representativeDHash ? `dhash:${representativeDHash}` : `url:${canonicalUrl}`;

    const uploaders: string[] = [];
    const seenUploaderKeys = new Set<string>();
    const outlets: string[] = [];
    const seenOutlets = new Set<string>();
    const memberUrls = new Set<string>();
    const memberHashes: string[] = [];

    for (const member of members) {
      const uploaderKey = normalizeUploaderKey(member.uploader);
      if (!seenUploaderKeys.has(uploaderKey)) {
        seenUploaderKeys.add(uploaderKey);
        uploaders.push(member.uploader);
      }
      const outletKey = member.outlet.toLowerCase();
      if (!seenOutlets.has(outletKey)) {
        seenOutlets.add(outletKey);
        outlets.push(member.outlet);
      }
      if (member.canonicalUrl !== null) memberUrls.add(member.canonicalUrl);
      if (member.dHash !== null) memberHashes.push(member.dHash);
    }

    const referenceMs = currentClaimAtMs ?? latest.seenAtMs;
    const cutoffMs = referenceMs - gapMs;
    let earliestHistorical: NormalizedHistoricalSighting | null = null;
    let recycledAcrossWindows = false;
    let priorSeenAtMs: number | null = null;
    let priorTitle: string | null = null;

    for (let s = 0; s < sightings.length; s++) {
      const sighting = sightings[s]!;
      const inComponent = dsu.find(bounded.length + s) === root;
      const urlMatched = sighting.canonicalUrl !== null && memberUrls.has(sighting.canonicalUrl);
      const hashMatched =
        sighting.dHash !== null &&
        memberHashes.some((h) => {
          const d = hammingDistance64(h, sighting.dHash);
          return d !== null && d <= maxHamming;
        });
      if (inComponent || urlMatched || hashMatched) {
        earliestHistorical = sighting;
        if (sighting.firstSeenAtMs <= cutoffMs) {
          recycledAcrossWindows = true;
          priorSeenAtMs = sighting.firstSeenAtMs;
          priorTitle = sighting.title;
        }
        break;
      }
    }

    if (earliest.seenAtMs <= cutoffMs) {
      if (!recycledAcrossWindows || priorSeenAtMs === null || earliest.seenAtMs < priorSeenAtMs) {
        recycledAcrossWindows = true;
        priorSeenAtMs = earliest.seenAtMs;
        priorTitle = earliest.title;
      }
    }

    const originSource =
      earliestHistorical !== null && earliestHistorical.firstSeenAtMs < earliest.seenAtMs
        ? earliestHistorical
        : null;
    const firstSeenAtMs = originSource ? originSource.firstSeenAtMs : earliest.seenAtMs;
    const firstSeenUploader = originSource
      ? (originSource.firstSeenUploader ?? originSource.outlet ?? 'unknown')
      : earliest.uploader;
    const firstSeenOutlet = originSource
      ? (originSource.outlet ?? originSource.firstSeenUploader ?? 'unknown')
      : earliest.outlet;

    origins.push({
      originId,
      canonicalUrl,
      representativeDHash,
      firstSeenAtMs,
      firstSeenAt: new Date(firstSeenAtMs).toISOString(),
      firstSeenUploader,
      firstSeenOutlet,
      itemCount: members.length,
      repostCount: members.length - 1,
      uploaders,
      outlets,
      recycledAcrossWindows,
      priorSeenAt: priorSeenAtMs !== null ? new Date(priorSeenAtMs).toISOString() : null,
      priorSeenAtMs,
      priorTitle,
    });
  }

  origins.sort((a, b) => a.firstSeenAtMs - b.firstSeenAtMs || compareStrings(a.originId, b.originId));

  let summaryRecycled = false;
  let summaryPriorSeenAtMs: number | null = null;
  let summaryPriorTitle: string | null = null;
  for (const origin of origins) {
    if (origin.recycledAcrossWindows && origin.priorSeenAtMs !== null) {
      if (summaryPriorSeenAtMs === null || origin.priorSeenAtMs < summaryPriorSeenAtMs) {
        summaryRecycled = true;
        summaryPriorSeenAtMs = origin.priorSeenAtMs;
        summaryPriorTitle = origin.priorTitle;
      }
    }
  }

  return {
    originCount: origins.length,
    totalItems: bounded.length,
    repostCount: bounded.length - origins.length,
    truncated,
    droppedItemCount,
    recycledAcrossWindows: summaryRecycled,
    priorSeenAt: summaryPriorSeenAtMs !== null ? new Date(summaryPriorSeenAtMs).toISOString() : null,
    priorTitle: summaryPriorTitle,
    origins,
  };
}

/**
 * Projects a `MediaProvenanceSummary` into the Phase 1 `MediaProvenanceInput`
 * contract, returning `null` if input truncation omitted unchecked items without
 * finding a recycled match (so Phase 1 does not treat an incomplete scan as clean).
 */
export function toMediaProvenanceInput(summary: MediaProvenanceSummary): MediaProvenanceInput | null {
  if (summary.truncated && !summary.recycledAcrossWindows) {
    return null;
  }
  return {
    originCount: summary.originCount,
    repostCount: summary.repostCount,
    recycledAcrossWindows: summary.recycledAcrossWindows,
    ...(summary.priorSeenAt ? { priorSeenAt: summary.priorSeenAt } : {}),
    ...(summary.priorTitle ? { priorTitle: summary.priorTitle } : {}),
  };
}

/**
 * Partitions evaluation samples so neither any uploader nor any shared/reposted
 * media origin appears in both reference and evaluation sets.
 */
export function buildUploaderHoldoutSplit(
  samples: readonly MediaEvalSample[],
  options: { readonly evalFraction?: number; readonly maxHammingDistance?: number } = {},
): UploaderHoldoutSplit {
  if (samples.length === 0) return { reference: [], evaluation: [] };

  const rawFraction = options.evalFraction;
  const evalFraction =
    typeof rawFraction === 'number' && Number.isFinite(rawFraction) && rawFraction > 0 && rawFraction < 1
      ? rawFraction
      : DEFAULT_HOLDOUT_EVAL_FRACTION;
  const maxHamming = resolveMaxHammingDistance(options.maxHammingDistance);

  const ordered = [...samples].sort(
    (a, b) => compareStrings(normalizeUploaderKey(a.uploader), normalizeUploaderKey(b.uploader)) || compareStrings(a.id, b.id),
  );

  const dsu = new DisjointSet(ordered.length);
  const uploaderKeys = ordered.map((s) => normalizeUploaderKey(s.uploader));
  const canonicalUrls = ordered.map((s) => canonicalizeMediaUrl(s.url));
  const hashes = ordered.map((s) => normalizeDHash64(s.dHash));
  const originIds = ordered.map((s) => normalizeLabel(s.originGroupId, '') || null);

  for (let i = 0; i < ordered.length; i++) {
    for (let j = i + 1; j < ordered.length; j++) {
      const sameUploader = uploaderKeys[i] !== '' && uploaderKeys[i] === uploaderKeys[j];
      const sameOriginId = originIds[i] !== null && originIds[i] === originIds[j];
      const sameUrl = canonicalUrls[i] !== null && canonicalUrls[i] === canonicalUrls[j];
      const dist = hammingDistance64(hashes[i], hashes[j]);
      if (sameUploader || sameOriginId || sameUrl || (dist !== null && dist <= maxHamming)) {
        dsu.union(i, j);
      }
    }
  }

  const componentMap = new Map<number, MediaEvalSample[]>();
  for (let i = 0; i < ordered.length; i++) {
    const root = dsu.find(i);
    const group = componentMap.get(root) ?? [];
    group.push(ordered[i]!);
    componentMap.set(root, group);
  }

  const components = [...componentMap.values()].sort(
    (a, b) => b.length - a.length || compareStrings(a[0]!.id, b[0]!.id),
  );

  if (components.length === 1) {
    return { reference: components[0]!, evaluation: [] };
  }

  const targetEvalCount = Math.max(1, Math.round(ordered.length * evalFraction));
  const reference: MediaEvalSample[] = [];
  const evaluation: MediaEvalSample[] = [];

  for (let i = 0; i < components.length; i++) {
    const comp = components[i]!;
    const remainingComponents = components.length - i;
    if (reference.length === 0 && remainingComponents === 1) {
      reference.push(...comp);
    } else if (evaluation.length === 0 && remainingComponents === 1) {
      evaluation.push(...comp);
    } else {
      const distWith = Math.abs(evaluation.length + comp.length - targetEvalCount);
      const distWithout = Math.abs(evaluation.length - targetEvalCount);
      if (distWith < distWithout || (distWith === distWithout && evaluation.length === 0)) {
        evaluation.push(...comp);
      } else {
        reference.push(...comp);
      }
    }
  }

  return { reference, evaluation };
}

/** Verifies zero uploader or repost-origin leakage between reference and evaluation splits. */
export function assertZeroUploaderLeakage(
  referenceSamples: readonly MediaEvalSample[],
  evalSamples: readonly MediaEvalSample[],
  options: { readonly maxHammingDistance?: number } = {},
): UploaderLeakageCheck {
  if (referenceSamples.length === 0 || evalSamples.length === 0) {
    return { valid: false, overlappingUploaders: [], overlappingOrigins: [], missingUploaderSampleIds: [] };
  }

  const missingUploaderSet = new Set<string>();
  const splitGroups: readonly [string, readonly MediaEvalSample[]][] = [
    ['reference', referenceSamples],
    ['evaluation', evalSamples],
  ];
  for (const [splitName, group] of splitGroups) {
    for (let i = 0; i < group.length; i++) {
      const sample = group[i];
      if (!normalizeUploaderKey(sample?.uploader)) {
        missingUploaderSet.add(normalizeLabel(sample?.id, `${splitName}[${i}]`));
      }
    }
  }

  const maxHamming = resolveMaxHammingDistance(options.maxHammingDistance);
  const refUploaders = new Set(referenceSamples.map((s) => normalizeUploaderKey(s.uploader)).filter(Boolean));
  const overlappingUploadersSet = new Set<string>();
  for (const sample of evalSamples) {
    const key = normalizeUploaderKey(sample.uploader);
    if (key && refUploaders.has(key)) overlappingUploadersSet.add(key);
  }

  const refOriginIds = new Set(
    referenceSamples.map((s) => normalizeLabel(s.originGroupId, '')).filter(Boolean),
  );
  const refUrls = new Set(
    referenceSamples.map((s) => canonicalizeMediaUrl(s.url)).filter((u): u is string => u !== null),
  );
  const refHashes = referenceSamples
    .map((s) => normalizeDHash64(s.dHash))
    .filter((h): h is string => h !== null);

  const overlappingOriginsSet = new Set<string>();
  for (const sample of evalSamples) {
    const originId = normalizeLabel(sample.originGroupId, '');
    if (originId && refOriginIds.has(originId)) {
      overlappingOriginsSet.add(`origin:${originId}`);
    }
    const url = canonicalizeMediaUrl(sample.url);
    if (url && refUrls.has(url)) {
      overlappingOriginsSet.add(`url:${url}`);
    }
    const hash = normalizeDHash64(sample.dHash);
    if (hash) {
      const matched = refHashes.find((refHash) => {
        const d = hammingDistance64(refHash, hash);
        return d !== null && d <= maxHamming;
      });
      if (matched) overlappingOriginsSet.add(`dhash:${hash}`);
    }
  }

  const overlappingUploaders = [...overlappingUploadersSet].sort(compareStrings);
  const overlappingOrigins = [...overlappingOriginsSet].sort(compareStrings);
  const missingUploaderSampleIds = [...missingUploaderSet].sort(compareStrings);

  return {
    valid:
      overlappingUploaders.length === 0 &&
      overlappingOrigins.length === 0 &&
      missingUploaderSampleIds.length === 0,
    overlappingUploaders,
    overlappingOrigins,
    missingUploaderSampleIds,
  };
}

/** Fail-closed confidence gate ensuring unseen-uploader locations are pinned only at or above threshold. */
export function gateLocationConfidence(
  confidence: number | null | undefined,
  threshold: number | null = MIN_UNSEEN_LOCATION_CONFIDENCE,
): LocationConfidenceGateResult {
  const validConfidence =
    typeof confidence === 'number' && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1
      ? confidence
      : null;

  const validThreshold =
    typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0 && threshold <= 1
      ? threshold
      : null;

  if (validThreshold === null) {
    return {
      allowed: false,
      abstained: true,
      confidence: validConfidence,
      threshold: null,
      reason: 'uncalibrated or invalid location confidence threshold',
    };
  }

  if (validConfidence === null) {
    return {
      allowed: false,
      abstained: true,
      confidence: null,
      threshold: validThreshold,
      reason: 'missing or invalid location confidence',
    };
  }

  if (validConfidence < validThreshold) {
    return {
      allowed: false,
      abstained: true,
      confidence: validConfidence,
      threshold: validThreshold,
      reason: `location confidence ${validConfidence} below unseen-uploader threshold ${validThreshold}`,
    };
  }

  return {
    allowed: true,
    abstained: false,
    confidence: validConfidence,
    threshold: validThreshold,
    reason: null,
  };
}

/** Measures pinned accuracy, confident-wrong rate, and abstention rate at a given confidence threshold. */
export function evaluateLocationConfidenceThreshold(
  samples: readonly MediaEvalSample[],
  threshold: number | null,
): ThresholdEvaluationMetrics {
  const effectiveThreshold =
    typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0 && threshold <= 1
      ? threshold
      : null;
  const total = samples.length;
  if (total === 0) {
    return {
      threshold: effectiveThreshold,
      total: 0,
      pinnedCount: 0,
      abstainedCount: 0,
      abstentionRate: 1,
      correctPinnedCount: 0,
      confidentWrongCount: 0,
      confidentWrongRate: 0,
      pinnedAccuracy: null,
      overallAccuracy: 0,
    };
  }

  let pinnedCount = 0;
  let abstainedCount = 0;
  let correctPinnedCount = 0;
  let confidentWrongCount = 0;

  for (const sample of samples) {
    const gated = gateLocationConfidence(sample.confidence, effectiveThreshold);
    if (gated.abstained) {
      abstainedCount += 1;
      continue;
    }
    pinnedCount += 1;
    const predicted = sample.predictedCountry.trim().toUpperCase();
    const actual = sample.actualCountry.trim().toUpperCase();
    if (predicted !== '' && predicted === actual) {
      correctPinnedCount += 1;
    } else {
      confidentWrongCount += 1;
    }
  }

  return {
    threshold: effectiveThreshold,
    total,
    pinnedCount,
    abstainedCount,
    abstentionRate: abstainedCount / total,
    correctPinnedCount,
    confidentWrongCount,
    confidentWrongRate: confidentWrongCount / total,
    pinnedAccuracy: pinnedCount > 0 ? correctPinnedCount / pinnedCount : null,
    overallAccuracy: correctPinnedCount / total,
  };
}

/**
 * Selects the lowest candidate threshold that keeps confident-wrong pins at or
 * below `maxConfidentWrongRate` on held-out uploaders, or reports `calibrated: false`
 * with `recommendedThreshold: null` so `gateLocationConfidence` abstains on all claims.
 */
export function calibrateMinLocationConfidence(
  evalSamples: readonly MediaEvalSample[],
  options: { readonly candidateThresholds?: readonly number[]; readonly maxConfidentWrongRate?: number } = {},
): ThresholdCalibrationResult {
  const maxRate =
    typeof options.maxConfidentWrongRate === 'number' &&
    Number.isFinite(options.maxConfidentWrongRate) &&
    options.maxConfidentWrongRate >= 0
      ? options.maxConfidentWrongRate
      : 0;

  const rawCandidates = options.candidateThresholds ?? DEFAULT_CONFIDENCE_CANDIDATES;
  const sortedThresholds = [
    ...new Set(
      rawCandidates.filter((t) => typeof t === 'number' && Number.isFinite(t) && t >= 0 && t <= 1),
    ),
  ].sort((a, b) => a - b);
  const candidatesList = sortedThresholds.length > 0 ? sortedThresholds : [...DEFAULT_CONFIDENCE_CANDIDATES];

  const candidateMetrics = candidatesList.map((t) => evaluateLocationConfidenceThreshold(evalSamples, t));

  if (evalSamples.length === 0) {
    const uncalibratedMetrics = evaluateLocationConfidenceThreshold(evalSamples, null);
    return {
      calibrated: false,
      recommendedThreshold: null,
      maxConfidentWrongRate: maxRate,
      candidates: candidateMetrics,
      chosenMetrics: uncalibratedMetrics,
    };
  }

  const qualifying = candidateMetrics.find(
    (m) => m.pinnedCount > 0 && m.confidentWrongRate <= maxRate,
  );
  if (qualifying) {
    return {
      calibrated: true,
      recommendedThreshold: qualifying.threshold,
      maxConfidentWrongRate: maxRate,
      candidates: candidateMetrics,
      chosenMetrics: qualifying,
    };
  }

  const atMax = evaluateLocationConfidenceThreshold(evalSamples, 1);
  if (atMax.pinnedCount > 0 && atMax.confidentWrongRate <= maxRate) {
    return {
      calibrated: true,
      recommendedThreshold: 1,
      maxConfidentWrongRate: maxRate,
      candidates: candidateMetrics,
      chosenMetrics: atMax,
    };
  }

  const failClosedMetrics = evaluateLocationConfidenceThreshold(evalSamples, null);
  return {
    calibrated: false,
    recommendedThreshold: null,
    maxConfidentWrongRate: maxRate,
    candidates: candidateMetrics,
    chosenMetrics: failClosedMetrics,
  };
}
