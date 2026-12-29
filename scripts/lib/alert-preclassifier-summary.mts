/**
 * Shared summary contract and Redis keys for the daily #11492 pre-classifier
 * loss audit. Written by scripts/store-alert-preclassifier-summary.mjs from
 * alert-preclassifier-audit.yml and read by the unified Convex readout engine.
 */

export const MAX_CAPTURE_GAP_MS = 60 * 60_000;
export const MAX_GOOGLE_GAP_MS = 90 * 60_000;
export const SUMMARY_TTL_SECONDS = 30 * 24 * 60 * 60;

export const summaryKey = (day: string): string => `shadow:alert-preclassifier-audit:v2:${day}`;
export const legacySummaryKey = (day: string): string => `shadow:alert-preclassifier-audit:v1:${day}`;
export const failureStatusKey = (day: string): string => `shadow:alert-preclassifier-audit-status:v1:${day}`;

export interface ReadoutSummary {
  v: 1;
  day: string;
  generatedAt: number;
  referenceStories: { alertable: number; all: number };
  lost: { stories: number; critical: number; high: number };
  notAlertableLost: number;
  gates: Record<string, number>;
  notAlertGates: Record<string, number>;
  lostCritical: Array<{ title: string; gate: string; feeds: string[]; rank: number | null; firstSeenAt: number }>;
  fuzzyCritical: number;
  excludedRetrospectives?: number;
  pendingRetrospectives?: number;
  classifier: { llm: boolean; ready: boolean; verdicts: number; wanted: number; fallbacks: number };
  galleryChecksV1?: Record<string, boolean>;
  galleryCursor?: string;
  /** Legacy readers also require settled=false while verification is pending. */
  settled: boolean;
  coverage: {
    runs: number;
    largestGapMs: number;
    partial: boolean;
    googleRuns: number;
    googleLargestGapMs: number;
    feedFailures: number;
  };
  capNeed: Array<{ feed: string; cap: number | null; stories: number; unranked: number }>;
}

export interface FailureSentinel {
  v: 1;
  day: string;
  status: 'failed';
  reason: string;
  runUrl: string | null;
  failedAt: number;
}

export interface AuditResultLike {
  referenceStories: { alertable: number; all: number };
  counts: { alertable: { lost: number; lostCritical: number; lostHigh: number }; notAlertable: { lost: number } };
  gates: Record<string, number>;
  notAlertGates: Record<string, number>;
  lostCritical: Array<{ title: string; gate: string; feeds: string[]; rank: number | null; firstSeenAt: number }>;
  fuzzyCritical: unknown[];
  retrospectives?: string[];
  galleryChecksV1?: Record<string, boolean>;
  galleryCursor?: string;
  pendingRetrospectives?: number;
  coverage: {
    runs: number;
    largestGapMs: number;
    partial: boolean;
    googleRuns: number;
    googleLargestGapMs: number;
    feedFailures: unknown[];
  };
  capNeed: ReadoutSummary['capNeed'];
}

export function auditSummary(
  day: string,
  audit: AuditResultLike,
  classifier: ReadoutSummary['classifier'],
  settled: boolean,
  generatedAt = Date.now(),
): ReadoutSummary {
  const { counts, coverage } = audit;
  return {
    v: 1,
    day,
    generatedAt,
    referenceStories: { ...audit.referenceStories },
    lost: { stories: counts.alertable.lost, critical: counts.alertable.lostCritical, high: counts.alertable.lostHigh },
    notAlertableLost: counts.notAlertable.lost,
    gates: { ...audit.gates },
    notAlertGates: { ...audit.notAlertGates },
    lostCritical: audit.lostCritical.map(({ title, gate, feeds, rank, firstSeenAt }) => ({
      title,
      gate,
      feeds: [...feeds],
      rank,
      firstSeenAt,
    })),
    fuzzyCritical: audit.fuzzyCritical.length,
    excludedRetrospectives: audit.retrospectives?.length ?? 0,
    pendingRetrospectives: audit.pendingRetrospectives ?? 0,
    classifier: { ...classifier },
    galleryChecksV1: audit.galleryChecksV1 ?? {},
    ...(audit.galleryCursor ? { galleryCursor: audit.galleryCursor } : {}),
    settled: settled && !audit.pendingRetrospectives,
    coverage: {
      runs: coverage.runs,
      largestGapMs: coverage.largestGapMs,
      partial: coverage.partial,
      googleRuns: coverage.googleRuns,
      googleLargestGapMs: coverage.googleLargestGapMs,
      feedFailures: coverage.feedFailures.length,
    },
    capNeed: audit.pendingRetrospectives ? [] : audit.capNeed.map((n) => ({ ...n })),
  };
}

const isPlainObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isCountMap = (v: unknown): v is Record<string, number> =>
  isPlainObj(v) && Object.values(v).every((n) => isFiniteNum(n));

export function validateSummaryForDay(raw: unknown, day: string): ReadoutSummary | null {
  if (!isPlainObj(raw)) return null;
  if (raw.v !== 1 || raw.day !== day) return null;
  if (!isFiniteNum(raw.generatedAt)) return null;
  if (typeof raw.settled !== 'boolean') return null;
  if (raw.galleryCursor !== undefined && (typeof raw.galleryCursor !== 'string' || !/^[a-f0-9]{64}$/.test(raw.galleryCursor))) return null;
  if (raw.galleryChecksV1 !== undefined && (!isPlainObj(raw.galleryChecksV1)
    || !Object.entries(raw.galleryChecksV1).every(([key, value]) => /^[a-f0-9]{64}$/.test(key) && typeof value === 'boolean'))) return null;
  if (!isFiniteNum(raw.notAlertableLost) || !isFiniteNum(raw.fuzzyCritical)) return null;
  if (raw.pendingRetrospectives !== undefined && (!isFiniteNum(raw.pendingRetrospectives) || !Number.isSafeInteger(raw.pendingRetrospectives) || raw.pendingRetrospectives < 0)) return null;
  if (raw.excludedRetrospectives !== undefined && (!isFiniteNum(raw.excludedRetrospectives) || !Number.isSafeInteger(raw.excludedRetrospectives) || raw.excludedRetrospectives < 0)) return null;
  if (!isCountMap(raw.gates) || !isCountMap(raw.notAlertGates)) return null;

  if (!isPlainObj(raw.referenceStories)) return null;
  if (!isFiniteNum(raw.referenceStories.alertable) || !isFiniteNum(raw.referenceStories.all)) return null;

  if (!isPlainObj(raw.lost)) return null;
  if (!isFiniteNum(raw.lost.stories) || !isFiniteNum(raw.lost.critical) || !isFiniteNum(raw.lost.high)) return null;

  if (!isPlainObj(raw.classifier)) return null;
  if (
    typeof raw.classifier.llm !== 'boolean' ||
    typeof raw.classifier.ready !== 'boolean' ||
    !isFiniteNum(raw.classifier.verdicts) ||
    !isFiniteNum(raw.classifier.wanted) ||
    !isFiniteNum(raw.classifier.fallbacks)
  ) {
    return null;
  }

  if (!isPlainObj(raw.coverage)) return null;
  if (
    !isFiniteNum(raw.coverage.runs) ||
    !isFiniteNum(raw.coverage.largestGapMs) ||
    typeof raw.coverage.partial !== 'boolean' ||
    !isFiniteNum(raw.coverage.googleRuns) ||
    !isFiniteNum(raw.coverage.googleLargestGapMs) ||
    !isFiniteNum(raw.coverage.feedFailures)
  ) {
    return null;
  }

  if (!Array.isArray(raw.lostCritical)) return null;
  for (const item of raw.lostCritical) {
    if (!isPlainObj(item)) return null;
    if (
      typeof item.title !== 'string' ||
      typeof item.gate !== 'string' ||
      !Array.isArray(item.feeds) ||
      !item.feeds.every((f) => typeof f === 'string') ||
      (item.rank !== null && !isFiniteNum(item.rank)) ||
      !isFiniteNum(item.firstSeenAt)
    ) {
      return null;
    }
  }

  if (!Array.isArray(raw.capNeed)) return null;
  for (const entry of raw.capNeed) {
    if (!isPlainObj(entry)) return null;
    if (
      typeof entry.feed !== 'string' ||
      (entry.cap !== null && !isFiniteNum(entry.cap)) ||
      !isFiniteNum(entry.stories) ||
      !isFiniteNum(entry.unranked)
    ) {
      return null;
    }
  }

  return raw as unknown as ReadoutSummary;
}
