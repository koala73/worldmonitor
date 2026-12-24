import type { AdapterResult } from "../types";
import {
  AdapterFetchError,
  type FetchLike,
  errorAdapterResult,
  fetchJsonWithPolicy,
  normalizeFeedText,
  okAdapterResult,
  toAdapterError,
} from "./index";

export const SCORE_LOG_KEY = "shadow:score-log:v5";
export const PRECLASSIFIER_SUMMARY_PREFIX = "shadow:alert-preclassifier-audit:v2:";
const LEGACY_SUMMARY_PREFIX = "shadow:alert-preclassifier-audit:v1:";
export const PRECLASSIFIER_STATUS_PREFIX = "shadow:alert-preclassifier-audit-status:v1:";
export const DEFAULT_MAX_ROWS_PER_DAY = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;
const REDIS_UA = "worldmonitor-convex/1.0 (readout-redis-shadow)";

export interface ScoreLogRow {
  ts: number;
  publishedAt: number | null;
  title: string;
  source: string;
  variant: string;
  importanceScore: number;
  severity: string;
  stopped: string | null;
  sent: number;
  sendFailed: number;
  channelsFailed: number;
  holdFailed: number;
  repeat: number;
  quietHours: number;
  dedup: number;
  held: number;
  noChannelListed: number;
  noChannelVerified: number;
  freeSeverity: number;
  freeEventType: number;
  freeScope: number;
  eventType: string;
}

export interface ScoreLogWindowSnapshot {
  windowStartMs: number;
  windowEndMs: number;
  rows: ScoreLogRow[];
  truncated: boolean;
  malformedRows: number;
}

export interface PreclassifierSummary {
  v: 1;
  day: string;
  generatedAt: number;
  referenceStories: { alertable: number; all: number };
  lost: { stories: number; critical: number; high: number };
  notAlertableLost: number;
  gates: Record<string, number>;
  notAlertGates: Record<string, number>;
  lostCritical: Array<{
    title: string;
    gate: string;
    feeds: string[];
    rank: number | null;
    firstSeenAt: number;
  }>;
  fuzzyCritical: number;
  excludedRetrospectives?: number;
  pendingRetrospectives?: number;
  classifier: {
    llm: boolean;
    ready: boolean;
    verdicts: number;
    wanted: number;
    fallbacks: number;
  };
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

export interface PreclassifierFailureSentinel {
  v: 1;
  day: string;
  status: "failed";
  reason: string;
  runUrl: string | null;
  failedAt: number;
}

export interface PreclassifierWindowSnapshot {
  days: string[];
  summariesByDay: Record<string, PreclassifierSummary | null>;
  failureSentinelsByDay: Record<string, PreclassifierFailureSentinel | null>;
}

interface UpstashPipelineEntry {
  result?: unknown;
  error?: string;
}

const numOrZero = (val: unknown): number =>
  typeof val === "number" && Number.isFinite(val) ? val : 0;

export function parseScoreLogMember(raw: unknown): ScoreLogRow | null {
  if (typeof raw !== "string") return null;
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  if (typeof obj.ts !== "number" || !Number.isFinite(obj.ts)) return null;
  const publishedAt =
    typeof obj.publishedAt === "number" && Number.isFinite(obj.publishedAt) && obj.publishedAt > 0
      ? obj.publishedAt
      : null;

  const outcome =
    obj.outcome && typeof obj.outcome === "object" && !Array.isArray(obj.outcome)
      ? (obj.outcome as Record<string, unknown>)
      : obj;

  return {
    ts: obj.ts,
    publishedAt,
    title: normalizeFeedText(obj.title),
    source: normalizeFeedText(obj.source),
    variant: typeof obj.variant === "string" ? obj.variant : "",
    importanceScore:
      typeof obj.importanceScore === "number" && Number.isFinite(obj.importanceScore)
        ? obj.importanceScore
        : numOrZero(obj.score),
    severity: typeof obj.severity === "string" ? obj.severity : "high",
    stopped: typeof outcome.stopped === "string" ? outcome.stopped : null,
    sent: numOrZero(outcome.sent),
    sendFailed: numOrZero(outcome.sendFailed),
    channelsFailed: numOrZero(outcome.channelsFailed),
    holdFailed: numOrZero(outcome.holdFailed),
    repeat: numOrZero(outcome.repeat),
    quietHours: numOrZero(outcome.quietHours),
    dedup: numOrZero(outcome.dedup),
    held: numOrZero(outcome.held),
    noChannelListed: numOrZero(outcome.noChannelListed),
    noChannelVerified: numOrZero(outcome.noChannelVerified),
    freeSeverity: numOrZero(outcome.freeSeverity),
    freeEventType: numOrZero(outcome.freeEventType),
    freeScope: numOrZero(outcome.freeScope),
    eventType: typeof obj.eventType === "string" ? obj.eventType : "rss_alert",
  };
}

async function runRedisPipeline(opts: {
  commands: string[][];
  label: string;
  redisUrl: string;
  redisToken: string;
  fetchImpl?: FetchLike;
  deadlineMs: number;
  perRequestTimeoutMs?: number;
}): Promise<unknown[]> {
  const rows = await fetchJsonWithPolicy<UpstashPipelineEntry[]>({
    url: `${opts.redisUrl.replace(/\/+$/, "")}/pipeline`,
    method: "POST",
    headers: {
      Authorization: `Bearer ${opts.redisToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(opts.commands),
    label: opts.label,
    fetchImpl: opts.fetchImpl,
    deadlineMs: opts.deadlineMs,
    perRequestTimeoutMs: opts.perRequestTimeoutMs ?? 30_000,
    userAgent: REDIS_UA,
  });

  if (!Array.isArray(rows) || rows.length !== opts.commands.length) {
    throw new AdapterFetchError("unexpected_shape", `${opts.label} returned unexpected pipeline shape`, false);
  }
  return rows.map((row) => {
    if (row?.error) {
      throw new AdapterFetchError("redis_command_error", `${opts.label}: ${row.error}`, false);
    }
    return row?.result;
  });
}

/**
 * Reads `shadow:score-log:v5` in bounded 24-hour slices using exclusive upper
 * bounds `(<to>` so boundary rows are read exactly once, capping each slice at
 * `maxRowsPerDay` (requesting `LIMIT 0 maxRowsPerDay+1` to detect truncation).
 */
export async function fetchScoreLogWindow(params: {
  windowStartMs: number;
  windowEndMs: number;
  maxRowsPerDay?: number;
  key?: string;
  redisUrl?: string;
  redisToken?: string;
  fetchImpl?: FetchLike;
  budgetMs?: number;
  perRequestTimeoutMs?: number;
  now?: number;
}): Promise<AdapterResult<ScoreLogWindowSnapshot>> {
  const now = params.now ?? Date.now();
  const redisUrl = params.redisUrl ?? process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = params.redisToken ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!redisUrl || !redisToken) {
    return errorAdapterResult("redis-shadow", {
      code: "missing_credentials",
      message: "redis credentials missing (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)",
      retryable: false,
    });
  }

  const key = params.key ?? SCORE_LOG_KEY;
  const maxRowsPerDay = params.maxRowsPerDay ?? DEFAULT_MAX_ROWS_PER_DAY;
  const deadlineMs = Date.now() + (params.budgetMs ?? 90_000);
  const slices: Array<{ from: number; to: number }> = [];
  for (let from = params.windowStartMs; from < params.windowEndMs; from += DAY_MS) {
    slices.push({ from, to: Math.min(from + DAY_MS, params.windowEndMs) });
  }

  try {
    const rows: ScoreLogRow[] = [];
    let truncated = false;
    let malformedRows = 0;

    for (let i = 0; i < slices.length; i++) {
      const slice = slices[i]!;
      const [members] = await runRedisPipeline({
        commands: [
          [
            "ZRANGEBYSCORE",
            key,
            String(slice.from),
            `(${slice.to}`,
            "LIMIT",
            "0",
            String(maxRowsPerDay + 1),
          ],
        ],
        label: `redis score-log slice ${i + 1}/${slices.length}`,
        redisUrl,
        redisToken,
        fetchImpl: params.fetchImpl,
        deadlineMs,
        perRequestTimeoutMs: params.perRequestTimeoutMs ?? 30_000,
      });

      if (!Array.isArray(members)) {
        throw new AdapterFetchError("unexpected_shape", "redis ZRANGEBYSCORE did not return array", false);
      }

      if (members.length > maxRowsPerDay) {
        truncated = true;
      }

      const bounded = members.slice(0, maxRowsPerDay);
      for (const member of bounded) {
        const parsed = parseScoreLogMember(member);
        if (!parsed) {
          malformedRows++;
          continue;
        }
        if (parsed.ts < params.windowStartMs || parsed.ts >= params.windowEndMs) {
          continue;
        }
        rows.push(parsed);
      }
    }

    const notes: string[] = [];
    if (truncated) notes.push(`hit ${maxRowsPerDay} rows/day slice cap`);
    if (malformedRows > 0) notes.push(`${malformedRows} malformed score-log rows skipped`);

    return okAdapterResult(
      "redis-shadow",
      {
        windowStartMs: params.windowStartMs,
        windowEndMs: params.windowEndMs,
        rows,
        truncated,
        malformedRows,
      },
      {
        complete: !truncated && malformedRows === 0,
        partial: truncated || malformedRows > 0,
        truncated,
        slicesRead: slices.length,
        slicesTotal: slices.length,
        malformedRows,
        notes,
      },
      { asOfMs: params.windowEndMs, ageMs: Math.max(0, now - params.windowEndMs), stale: false },
    );
  } catch (err) {
    return errorAdapterResult("redis-shadow", toAdapterError(err, "redis-shadow"), {
      slicesTotal: slices.length,
    });
  }
}

const isPlainObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isCountMap = (v: unknown): v is Record<string, number> =>
  isPlainObj(v) && Object.values(v).every((n) => isFiniteNum(n));

export function validatePreclassifierSummary(
  raw: unknown,
  day: string,
): PreclassifierSummary | null {
  if (!isPlainObj(raw)) return null;
  if (raw.v !== 1 || raw.day !== day) return null;
  if (!isFiniteNum(raw.generatedAt) || typeof raw.settled !== "boolean") return null;
  if (!isFiniteNum(raw.notAlertableLost) || !isFiniteNum(raw.fuzzyCritical)) return null;
  if (raw.pendingRetrospectives !== undefined && (!isFiniteNum(raw.pendingRetrospectives) || !Number.isSafeInteger(raw.pendingRetrospectives) || raw.pendingRetrospectives < 0)) return null;
  if (raw.excludedRetrospectives !== undefined && (!isFiniteNum(raw.excludedRetrospectives) || !Number.isSafeInteger(raw.excludedRetrospectives) || raw.excludedRetrospectives < 0)) return null;
  if (!isCountMap(raw.gates) || !isCountMap(raw.notAlertGates)) return null;

  if (!isPlainObj(raw.referenceStories)) return null;
  if (!isFiniteNum(raw.referenceStories.alertable) || !isFiniteNum(raw.referenceStories.all)) {
    return null;
  }

  if (!isPlainObj(raw.lost)) return null;
  if (
    !isFiniteNum(raw.lost.stories) ||
    !isFiniteNum(raw.lost.critical) ||
    !isFiniteNum(raw.lost.high)
  ) {
    return null;
  }

  if (!isPlainObj(raw.classifier)) return null;
  if (
    typeof raw.classifier.llm !== "boolean" ||
    typeof raw.classifier.ready !== "boolean" ||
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
    typeof raw.coverage.partial !== "boolean" ||
    !isFiniteNum(raw.coverage.googleRuns) ||
    !isFiniteNum(raw.coverage.googleLargestGapMs) ||
    !isFiniteNum(raw.coverage.feedFailures)
  ) {
    return null;
  }

  if (!Array.isArray(raw.lostCritical) || !Array.isArray(raw.capNeed)) return null;
  for (const item of raw.lostCritical) {
    if (!isPlainObj(item)) return null;
    if (
      typeof item.title !== "string" ||
      typeof item.gate !== "string" ||
      !Array.isArray(item.feeds) ||
      !item.feeds.every((f) => typeof f === "string") ||
      (item.rank !== null && !isFiniteNum(item.rank)) ||
      !isFiniteNum(item.firstSeenAt)
    ) {
      return null;
    }
  }
  for (const entry of raw.capNeed) {
    if (!isPlainObj(entry)) return null;
    if (
      typeof entry.feed !== "string" ||
      (entry.cap !== null && !isFiniteNum(entry.cap)) ||
      !isFiniteNum(entry.stories) ||
      !isFiniteNum(entry.unranked)
    ) {
      return null;
    }
  }

  const valid = raw as unknown as PreclassifierSummary;
  return {
    ...valid,
    lostCritical: valid.lostCritical.map((item) => ({
      ...item,
      title: normalizeFeedText(item.title),
      feeds: item.feeds.map(normalizeFeedText),
    })),
  };
}

/**
 * Fetches the 7-day `#11492` pre-classifier audit summaries AND crash
 * sentinels from Redis in a single `/pipeline` MGET call.
 */
export async function fetchPreclassifierWindow(params: {
  days: string[];
  redisUrl?: string;
  redisToken?: string;
  fetchImpl?: FetchLike;
  budgetMs?: number;
  now?: number;
}): Promise<AdapterResult<PreclassifierWindowSnapshot>> {
  const now = params.now ?? Date.now();
  const redisUrl = params.redisUrl ?? process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = params.redisToken ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!redisUrl || !redisToken) {
    return errorAdapterResult("redis-shadow", {
      code: "missing_credentials",
      message: "redis credentials missing (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)",
      retryable: false,
    });
  }

  const deadlineMs = Date.now() + (params.budgetMs ?? 20_000);
  const summaryKeys = params.days.map((d) => `${PRECLASSIFIER_SUMMARY_PREFIX}${d}`);
  const statusKeys = params.days.map((d) => `${PRECLASSIFIER_STATUS_PREFIX}${d}`);

  try {
    const [rawSummaries, rawSentinels, legacySummaries] = await runRedisPipeline({
      commands: [
        ["MGET", ...summaryKeys],
        ["MGET", ...statusKeys],
        ["MGET", ...params.days.map((d) => LEGACY_SUMMARY_PREFIX + d)],
      ],
      label: "redis preclassifier window",
      redisUrl,
      redisToken,
      fetchImpl: params.fetchImpl,
      deadlineMs,
      perRequestTimeoutMs: 15_000,
    });

    const summaryList = Array.isArray(rawSummaries) ? rawSummaries : [];
    const sentinelList = Array.isArray(rawSentinels) ? rawSentinels : [];
    const summariesByDay: Record<string, PreclassifierSummary | null> = {};
    const failureSentinelsByDay: Record<string, PreclassifierFailureSentinel | null> = {};
    let malformedRows = 0;

    for (let i = 0; i < params.days.length; i++) {
      const day = params.days[i]!;
      summariesByDay[day] = null;
      failureSentinelsByDay[day] = null;

      // A rolled-back writer can replace v1 but cannot supersede a v2 day.
      const rawSummary = summaryList[i] ?? (Array.isArray(legacySummaries) ? legacySummaries[i] : null);
      if (typeof rawSummary === "string") {
        try {
          const parsed = validatePreclassifierSummary(JSON.parse(rawSummary), day);
          if (parsed) {
            summariesByDay[day] = parsed;
          } else {
            malformedRows++;
          }
        } catch {
          malformedRows++;
        }
      }

      const rawSentinel = sentinelList[i];
      if (typeof rawSentinel === "string") {
        try {
          const parsed = JSON.parse(rawSentinel) as Partial<PreclassifierFailureSentinel>;
          if (parsed?.v === 1 && parsed.day === day && parsed.status === "failed") {
            failureSentinelsByDay[day] = parsed as PreclassifierFailureSentinel;
          }
        } catch {
          // ignore malformed sentinel
        }
      }
    }

    return okAdapterResult(
      "redis-shadow",
      {
        days: [...params.days],
        summariesByDay,
        failureSentinelsByDay,
      },
      {
        complete: malformedRows === 0,
        partial: malformedRows > 0,
        truncated: false,
        slicesRead: params.days.length,
        slicesTotal: params.days.length,
        malformedRows,
        notes: malformedRows > 0 ? [`${malformedRows} malformed summary row(s) ignored`] : [],
      },
      { asOfMs: now, ageMs: 0, stale: false },
    );
  } catch (err) {
    return errorAdapterResult("redis-shadow", toAdapterError(err, "redis-shadow"), {
      slicesTotal: params.days.length,
    });
  }
}
