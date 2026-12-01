/**
 * Shared summary contract and Redis keys for the daily #11492 pre-classifier
 * loss audit. Written by scripts/store-alert-preclassifier-summary.mjs from
 * alert-preclassifier-audit.yml and read by the unified Convex readout engine.
 */

export const MAX_CAPTURE_GAP_MS = 60 * 60_000;
export const MAX_GOOGLE_GAP_MS = 90 * 60_000;
export const SUMMARY_TTL_SECONDS = 30 * 24 * 60 * 60;

export const summaryKey = (day: string): string => `shadow:alert-preclassifier-audit:v1:${day}`;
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
  classifier: { llm: boolean; ready: boolean; verdicts: number; wanted: number; fallbacks: number };
  /** False when run with --unsettled before the day's late copies arrived. */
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
    classifier: { ...classifier },
    settled,
    coverage: {
      runs: coverage.runs,
      largestGapMs: coverage.largestGapMs,
      partial: coverage.partial,
      googleRuns: coverage.googleRuns,
      googleLargestGapMs: coverage.googleLargestGapMs,
      feedFailures: coverage.feedFailures.length,
    },
    capNeed: audit.capNeed.map((n) => ({ ...n })),
  };
}

export function validateSummaryForDay(raw: unknown, day: string): ReadoutSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<ReadoutSummary>;
  if (candidate.v !== 1 || candidate.day !== day) return null;
  if (typeof candidate.generatedAt !== 'number' || !Number.isFinite(candidate.generatedAt)) return null;
  if (!candidate.referenceStories || !candidate.lost || !candidate.coverage || !candidate.classifier) return null;
  if (!Array.isArray(candidate.lostCritical) || !Array.isArray(candidate.capNeed)) return null;
  return candidate as ReadoutSummary;
}
