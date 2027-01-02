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
export const PAGE_SHADOW_LOG_KEY = "classify:page-shadow:v1";
export const PAGE_SHADOW_COUNTS_KEY = "classify:page-shadow:v1:counts";
export const PAGE_SHADOW_PAGE_SIZE = 2000;
export const PAGE_SHADOW_MAX_PAGES = 10;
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

export interface PageShadowVote {
  grave: number;
  happened: number;
  followup: number;
  total: number;
}

export type PageShadowModelReply = PageShadowVote | { error: string } | null;

export interface PageShadowRow {
  at: number;
  variant: string;
  title: string;
  source: string;
  llm: string;
  guarded: boolean;
  jev: PageShadowModelReply;
  gemini: PageShadowModelReply;
  q: string;
}

export interface PageShadowDayCounts {
  day: string;
  asked: number;
  failed: number;
  skipped: number;
}

export interface PageShadowSnapshot {
  rows: PageShadowRow[];
  days: PageShadowDayCounts[];
  totalAsked: number;
  totalFailed: number;
  totalSkipped: number;
  listLength: number;
  truncated: boolean;
  malformedRows: number;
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

const isProb = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

function parsePageShadowModelReply(raw: unknown): PageShadowModelReply | undefined {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObj(raw)) return undefined;
  if (typeof raw.error === "string") return { error: raw.error };
  if (isProb(raw.grave) && isProb(raw.happened) && isProb(raw.followup) && isProb(raw.total)) {
    return {
      grave: raw.grave,
      happened: raw.happened,
      followup: raw.followup,
      total: raw.total,
    };
  }
  return undefined;
}

export function parsePageShadowRow(raw: unknown): PageShadowRow | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isPlainObj(obj)) return null;
  if (!isFiniteNum(obj.at) || typeof obj.title !== "string" || typeof obj.llm !== "string") {
    return null;
  }
  const jev = parsePageShadowModelReply(obj.jev);
  const gemini = parsePageShadowModelReply(obj.gemini);
  if (jev === undefined || gemini === undefined) return null;
  return {
    at: obj.at,
    variant: typeof obj.variant === "string" ? obj.variant : "",
    title: normalizeFeedText(obj.title),
    source: normalizeFeedText(obj.source),
    llm: obj.llm,
    guarded: Boolean(obj.guarded),
    jev,
    gemini,
    q: typeof obj.q === "string" ? obj.q : "",
  };
}

export function parsePageShadowCounts(raw: unknown): PageShadowDayCounts[] {
  const entries: Array<[string, unknown]> = [];
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      if (typeof raw[i] === "string") entries.push([raw[i] as string, raw[i + 1]]);
    }
  } else if (isPlainObj(raw)) {
    for (const [k, v] of Object.entries(raw)) entries.push([k, v]);
  }
  const byDay = new Map<string, PageShadowDayCounts>();
  for (const [field, rawVal] of entries) {
    const match = /^(\d{4}-\d{2}-\d{2}):(asked|failed|skipped)$/.exec(field);
    if (!match) continue;
    const [, day, metric] = match;
    const n = Number(rawVal);
    if (!Number.isFinite(n) || n < 0) continue;
    const rec = byDay.get(day!) ?? { day: day!, asked: 0, failed: 0, skipped: 0 };
    rec[metric as "asked" | "failed" | "skipped"] = n;
    byDay.set(day!, rec);
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * Fetches `classify:page-shadow:v1` (paginated via `LRANGE` to stay under
 * Upstash's 10 MB reply limit) and `classify:page-shadow:v1:counts` (`HGETALL`).
 */
export async function fetchPageShadowSnapshot(params: {
  logKey?: string;
  countsKey?: string;
  pageSize?: number;
  maxPages?: number;
  redisUrl?: string;
  redisToken?: string;
  fetchImpl?: FetchLike;
  budgetMs?: number;
  perRequestTimeoutMs?: number;
  now?: number;
} = {}): Promise<AdapterResult<PageShadowSnapshot>> {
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

  const logKey = params.logKey ?? PAGE_SHADOW_LOG_KEY;
  const countsKey = params.countsKey ?? PAGE_SHADOW_COUNTS_KEY;
  const pageSize = params.pageSize ?? PAGE_SHADOW_PAGE_SIZE;
  const maxPages = params.maxPages ?? PAGE_SHADOW_MAX_PAGES;
  const deadlineMs = Date.now() + (params.budgetMs ?? 60_000);
  const perRequestTimeoutMs = params.perRequestTimeoutMs ?? 20_000;

  try {
    const [rawCounts, rawLen, firstPage] = await runRedisPipeline({
      commands: [
        ["HGETALL", countsKey],
        ["LLEN", logKey],
        ["LRANGE", logKey, "0", String(pageSize - 1)],
      ],
      label: "redis page-shadow head",
      redisUrl,
      redisToken,
      fetchImpl: params.fetchImpl,
      deadlineMs,
      perRequestTimeoutMs,
    });

    const days = parsePageShadowCounts(rawCounts);
    const listLength = typeof rawLen === "number" && Number.isFinite(rawLen) && rawLen >= 0 ? rawLen : 0;
    const rawItems: unknown[] = Array.isArray(firstPage) ? [...firstPage] : [];
    let pagesRead = 1;
    let truncated = false;

    while (rawItems.length < listLength && pagesRead < maxPages) {
      if (Date.now() >= deadlineMs) {
        truncated = true;
        break;
      }
      const start = pagesRead * pageSize;
      const [page] = await runRedisPipeline({
        commands: [["LRANGE", logKey, String(start), String(start + pageSize - 1)]],
        label: `redis page-shadow page ${pagesRead + 1}`,
        redisUrl,
        redisToken,
        fetchImpl: params.fetchImpl,
        deadlineMs,
        perRequestTimeoutMs,
      });
      pagesRead++;
      if (!Array.isArray(page) || page.length === 0) break;
      rawItems.push(...page);
      if (page.length < pageSize) break;
    }

    if (rawItems.length < listLength) truncated = true;

    const rows: PageShadowRow[] = [];
    let malformedRows = 0;
    for (const item of rawItems) {
      const parsed = parsePageShadowRow(item);
      if (parsed) rows.push(parsed);
      else malformedRows++;
    }

    const totalAsked = days.reduce((sum, d) => sum + d.asked, 0);
    const totalFailed = days.reduce((sum, d) => sum + d.failed, 0);
    const totalSkipped = days.reduce((sum, d) => sum + d.skipped, 0);
    const latestAt = rows.length > 0 ? Math.max(...rows.map((r) => r.at)) : null;

    const notes: string[] = [];
    if (truncated) notes.push(`read ${rawItems.length} of ${listLength} list rows`);
    if (malformedRows > 0) notes.push(`${malformedRows} malformed page-shadow row(s) skipped`);

    return okAdapterResult(
      "redis-shadow",
      {
        rows,
        days,
        totalAsked,
        totalFailed,
        totalSkipped,
        listLength,
        truncated,
        malformedRows,
      },
      {
        complete: !truncated && malformedRows === 0,
        partial: truncated || malformedRows > 0,
        truncated,
        slicesRead: pagesRead,
        slicesTotal: Math.max(1, Math.ceil(listLength / pageSize)),
        malformedRows,
        notes,
      },
      {
        asOfMs: latestAt,
        ageMs: latestAt !== null ? Math.max(0, now - latestAt) : null,
        stale: false,
      },
    );
  } catch (err) {
    return errorAdapterResult("redis-shadow", toAdapterError(err, "redis-shadow"));
  }
}

export const X_FEED_META_KEY = "seed-meta:intelligence:x-feed:v1";
export const X_JAPAN_META_KEY = "seed-meta:military:cross-strait-activity:japan-mod";
export const X_POST_DAY_COUNT_PREFIX = "intelligence:x-post-budget:v1:day:";

export interface XSourceState {
  /** Last successful pull. Null when the source has never succeeded. */
  lastSuccessAt: number | null;
  errorCode: string | null;
  /** Mismatches found by the last conclusive daily X List check. Always 0 for Japan. */
  listMismatches: number;
}

export interface XSourceSnapshot {
  /** Null when the relay's record is missing or unreadable. */
  feed: XSourceState | null;
  japan: XSourceState | null;
  /** Posts read on the requested UTC day. Null when no count was stored. */
  postsRead: number | null;
}

function parseXSourceState(raw: unknown): XSourceState | null {
  if (typeof raw !== "string") return null;
  try {
    const meta = JSON.parse(raw) as Record<string, unknown> | null;
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
    const at = meta.fetchedAt;
    const mismatches = meta.listMismatches;
    return {
      lastSuccessAt: typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null,
      errorCode: typeof meta.errorCode === "string" && /^[A-Z0-9_]{1,64}$/.test(meta.errorCode) ? meta.errorCode : null,
      listMismatches: typeof mismatches === "number" && Number.isInteger(mismatches) && mismatches > 0 ? mismatches : 0,
    };
  } catch {
    return null;
  }
}

/** Reads the status records of both X readers and the Post count for `day`. */
export async function fetchXSourceSnapshot(params: {
  day: string;
  redisUrl?: string;
  redisToken?: string;
  fetchImpl?: FetchLike;
  budgetMs?: number;
}): Promise<AdapterResult<XSourceSnapshot>> {
  const redisUrl = params.redisUrl ?? process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = params.redisToken ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!redisUrl || !redisToken) {
    return errorAdapterResult("redis-shadow", {
      code: "missing_credentials",
      message: "redis credentials missing (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)",
      retryable: false,
    });
  }
  try {
    const [values] = await runRedisPipeline({
      commands: [["MGET", X_FEED_META_KEY, X_JAPAN_META_KEY, `${X_POST_DAY_COUNT_PREFIX}${params.day}`]],
      label: "redis x-source",
      redisUrl,
      redisToken,
      fetchImpl: params.fetchImpl,
      deadlineMs: Date.now() + (params.budgetMs ?? 60_000),
    });
    if (!Array.isArray(values) || values.length !== 3) {
      throw new AdapterFetchError("unexpected_shape", "redis x-source returned an unexpected MGET reply", false);
    }
    const posts = values[2];
    return okAdapterResult("redis-shadow", {
      feed: parseXSourceState(values[0]),
      japan: parseXSourceState(values[1]),
      postsRead: typeof posts === "string" && /^\d+$/.test(posts) ? Number(posts) : null,
    });
  } catch (err) {
    return errorAdapterResult("redis-shadow", toAdapterError(err, "redis-shadow"));
  }
}

/** Written by `scripts/store-live-video-audit.mjs` after each daily run; the failure record never replaces the result. */
export const LIVE_VIDEO_AUDIT_KEY = "shadow:live-video-audit:v1";
export const LIVE_VIDEO_AUDIT_FAILURE_KEY = "shadow:live-video-audit-failure:v1";

export interface LiveVideoFinding {
  slot: string;
  surface: string;
  status: string;
  /** Shown by default with nothing playing in its place. */
  dark: boolean;
  why: string;
}

export interface LiveVideoAuditSnapshot {
  /** The last run that could judge the streams. Null when none is stored or it is unreadable. */
  result: {
    checkedAt: number;
    slots: number;
    unverifiable: number;
    findings: LiveVideoFinding[];
    runUrl: string | null;
  } | null;
  /** The last run that could not. It may be older than `result`. */
  failure: { failedAt: number; reason: string; runUrl: string | null } | null;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const githubRunUrl = (v: unknown): string | null =>
  typeof v === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(v) ? v : null;

function parseLiveVideoResult(raw: unknown): LiveVideoAuditSnapshot["result"] {
  const r = parseJsonObject(raw);
  if (!r || !isCount(r.checkedAt) || !isCount(r.slots) || !isCount(r.unverifiable) || !Array.isArray(r.findings)) return null;
  const findings: LiveVideoFinding[] = [];
  for (const f of r.findings as Array<Record<string, unknown> | null>) {
    const [slot, surface, status, why] = [f?.slot, f?.surface, f?.status, f?.why].map(normalizeFeedText);
    // One unreadable finding voids the record: a shorter list would read as a repair.
    if (!slot || !surface || !status || !why || typeof f?.dark !== "boolean") return null;
    findings.push({ slot, surface, status, why, dark: f.dark });
  }
  return { checkedAt: r.checkedAt, slots: r.slots, unverifiable: r.unverifiable, findings, runUrl: githubRunUrl(r.runUrl) };
}

function parseLiveVideoFailure(raw: unknown): LiveVideoAuditSnapshot["failure"] {
  const r = parseJsonObject(raw);
  if (!r || !isCount(r.failedAt)) return null;
  return { failedAt: r.failedAt, reason: normalizeFeedText(r.reason) || "no reason recorded", runUrl: githubRunUrl(r.runUrl) };
}

/** Reads the last result and the last failure of the daily live video source audit. */
export async function fetchLiveVideoAudit(params: {
  redisUrl?: string;
  redisToken?: string;
  fetchImpl?: FetchLike;
  budgetMs?: number;
}): Promise<AdapterResult<LiveVideoAuditSnapshot>> {
  const redisUrl = params.redisUrl ?? process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = params.redisToken ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!redisUrl || !redisToken) {
    return errorAdapterResult("redis-shadow", {
      code: "missing_credentials",
      message: "redis credentials missing (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)",
      retryable: false,
    });
  }
  try {
    const [values] = await runRedisPipeline({
      commands: [["MGET", LIVE_VIDEO_AUDIT_KEY, LIVE_VIDEO_AUDIT_FAILURE_KEY]],
      label: "redis live-video-audit",
      redisUrl,
      redisToken,
      fetchImpl: params.fetchImpl,
      deadlineMs: Date.now() + (params.budgetMs ?? 60_000),
    });
    if (!Array.isArray(values) || values.length !== 2) {
      throw new AdapterFetchError("unexpected_shape", "redis live-video-audit returned an unexpected MGET reply", false);
    }
    return okAdapterResult("redis-shadow", {
      result: parseLiveVideoResult(values[0]),
      failure: parseLiveVideoFailure(values[1]),
    });
  } catch (err) {
    return errorAdapterResult("redis-shadow", toAdapterError(err, "redis-shadow"));
  }
}

export const DECISION_AUDIT_PREFIX = "news:decision-audit:v1:full:";
/** Pinned to DECISION_AUDIT_MAX_FIELDS in server/worldmonitor/news/v1/_decision-audit.ts. */
export const DECISION_AUDIT_MAX_FIELDS = 8_000;

export type DecisionAuditKind = "cap" | "lock" | "hist" | "promo" | "llm" | "kw";

/** One headline of one UTC day, as the digest first recorded it. */
export interface DecisionAuditRow {
  kind: DecisionAuditKind;
  title: string;
  source: string;
  publishedAt: number;
  recordedAt: number;
  keywordLevel: string;
  keywordConfidence: number;
  /** Null when the headline had no LLM label. */
  llmLevel: string | null;
  labelAt: number | null;
  shownLevel: string;
  /** Served in the build that recorded it, or in a later build that day. */
  served: boolean;
  /** The level in the first build that served it. Null when it was not served. */
  servedLevel: string | null;
  /** Whether it would be served at the LLM's level. Null when no rule changed the level. */
  servedAtLlmLevel: boolean | null;
  /** The same headline was recorded under the same kind on an earlier day that was read. */
  carriedOver: boolean;
}

/** The digest serves a headline for up to 96 hours, so it can be recorded on five UTC days. */
export const DECISION_AUDIT_CARRY_DAYS = 4;

export interface DecisionAuditDay {
  day: string;
  rows: DecisionAuditRow[];
  /** Digest builds recorded. Zero means the digest wrote nothing that day. */
  builds: number;
  /** Served headlines under an hour old, by upper age bound in minutes. */
  fresh: Record<string, { labelled: number; unlabelled: number }>;
  /** The day reached the field limit, so later headlines are missing. */
  truncated: boolean;
  malformedRows: number;
}

const DECISION_KINDS = new Set(["cap", "lock", "hist", "promo", "llm", "kw"]);
const DECISION_LEVELS = new Set(["critical", "high", "medium", "low", "info"]);

/** Upstash answers HGETALL with a flat [field, value, ...] list. */
function hashPairs(raw: unknown): Array<[string, string]> {
  if (!Array.isArray(raw)) return [];
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (typeof raw[i] === "string" && typeof raw[i + 1] === "string") pairs.push([raw[i], raw[i + 1]]);
  }
  return pairs;
}

export function parseDecisionAuditRow(raw: string): Omit<DecisionAuditRow, "carriedOver" | "servedLevel"> | null {
  try {
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const level = (x: unknown) => (typeof x === "string" && DECISION_LEVELS.has(x) ? x : null);
    const time = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : null);
    const shown = level(v.a);
    const keyword = level(v.kw);
    if (typeof v.k !== "string" || !DECISION_KINDS.has(v.k) || typeof v.t !== "string" || !shown || !keyword) return null;
    return {
      kind: v.k as DecisionAuditKind,
      title: normalizeFeedText(v.t),
      source: typeof v.s === "string" ? normalizeFeedText(v.s) : "",
      publishedAt: time(v.p) ?? 0,
      recordedAt: time(v.at) ?? 0,
      keywordLevel: keyword,
      keywordConfidence: typeof v.kc === "number" && Number.isFinite(v.kc) ? v.kc : 0,
      llmLevel: level(v.l),
      labelAt: time(v.lt),
      shownLevel: shown,
      served: v.sv === 1,
      servedAtLlmLevel: v.cf === 1 ? true : v.cf === 0 ? false : null,
    };
  } catch {
    return null;
  }
}

const dayBefore = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

/**
 * Reads the digest's decision audit for each UTC day in `days`, and the field
 * names of the days before it, to mark the headlines it had already recorded.
 */
export async function fetchDecisionAuditDays(params: {
  days: string[];
  redisUrl?: string;
  redisToken?: string;
  fetchImpl?: FetchLike;
  budgetMs?: number;
}): Promise<AdapterResult<DecisionAuditDay[]>> {
  const redisUrl = params.redisUrl ?? process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = params.redisToken ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!redisUrl || !redisToken) {
    return errorAdapterResult("redis-shadow", {
      code: "missing_credentials",
      message: "redis credentials missing (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)",
      retryable: false,
    });
  }
  try {
    const replies = await runRedisPipeline({
      commands: params.days.flatMap((day) => [
        ["HGETALL", `${DECISION_AUDIT_PREFIX}${day}`],
        ["HGETALL", `${DECISION_AUDIT_PREFIX}${day}:counts`],
        ...Array.from({ length: DECISION_AUDIT_CARRY_DAYS }, (_, n) => ["HKEYS", `${DECISION_AUDIT_PREFIX}${dayBefore(day, n + 1)}`]),
      ]),
      label: "redis decision-audit",
      redisUrl,
      redisToken,
      fetchImpl: params.fetchImpl,
      deadlineMs: Date.now() + (params.budgetMs ?? 60_000),
    });
    const perDay = 2 + DECISION_AUDIT_CARRY_DAYS;
    return okAdapterResult("redis-shadow", params.days.map((day, i) => {
      const fields = hashPairs(replies[perDay * i]);
      const earlier = new Set<string>();
      for (let n = 0; n < DECISION_AUDIT_CARRY_DAYS; n++) {
        const names = replies[perDay * i + 2 + n];
        if (Array.isArray(names)) for (const name of names) if (typeof name === "string") earlier.add(name);
      }
      // Field name without the prefix, and the level the headline had in the build that first served it.
      const servedLater = new Map(fields.filter(([f]) => f.startsWith("served:")).map(([f, level]) => [f.slice("served:".length), level]));
      const rows: DecisionAuditRow[] = [];
      let malformedRows = 0;
      for (const [field, value] of fields) {
        if (field.startsWith("served:")) continue;
        const row = parseDecisionAuditRow(value);
        if (!row) {
          malformedRows++;
          continue;
        }
        const laterLevel = servedLater.get(field);
        rows.push({
          ...row,
          served: row.served || laterLevel !== undefined,
          servedLevel: row.served
            ? row.shownLevel
            : laterLevel === undefined
              ? null
              : DECISION_LEVELS.has(laterLevel) ? laterLevel : row.shownLevel,
          carriedOver: earlier.has(field),
        });
      }
      const counts = new Map(hashPairs(replies[perDay * i + 1]));
      const count = (field: string) => {
        const n = Number(counts.get(field));
        return Number.isInteger(n) && n > 0 ? n : 0;
      };
      const fresh: DecisionAuditDay["fresh"] = {};
      for (const bucket of ["5", "15", "30", "60"]) {
        fresh[bucket] = { labelled: count(`fresh:${bucket}:labelled`), unlabelled: count(`fresh:${bucket}:unlabelled`) };
      }
      return { day, rows, builds: count("builds"), fresh, truncated: fields.length >= DECISION_AUDIT_MAX_FIELDS, malformedRows };
    }));
  } catch (err) {
    return errorAdapterResult("redis-shadow", toAdapterError(err, "redis-shadow"));
  }
}
