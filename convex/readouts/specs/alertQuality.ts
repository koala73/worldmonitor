import { normalizeFeedText } from "../adapters/index";
import {
  type ScoreLogRow,
  type ScoreLogWindowSnapshot,
  fetchScoreLogWindow,
} from "../adapters/redisShadow";
import type {
  AdapterResult,
  DetailSlot,
  GuardrailResult,
  ImmediateAlertTrigger,
  ReadoutSpecDefinition,
  ReadoutVerdict,
  SpecEvaluation,
  SpecRunContext,
} from "../types";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const ALERT_QUALITY_WINDOW_DAYS = 7;
export const SETTLE_MS = 15 * MINUTE_MS;
export const STALE_DELIVERY_MS = 6 * HOUR_MS;
export const LATE_DELIVERY_MS = 2 * HOUR_MS;
export const FUTURE_SKEW_MS = HOUR_MS;
export const SLOWEST_LIMIT = 10;
export const HEADLINE_LIMIT = 30;
const FAILED_STOPS = new Set(["error", "rules_unavailable"]);

export interface DeliveredAlert {
  ts: number;
  title: string;
  source: string;
  score: number;
  variant: string;
  users: number;
  ageMs: number | null;
}

export interface AlertQualitySnapshot {
  dequeued: number;
  critical: number;
  deliveredAlerts: number;
  deliveries: number;
  sendFailed: number;
  lostEvents: number;
  staleDelivered: number;
  ageP50Ms: number | null;
  ageP90Ms: number | null;
  partial?: boolean;
}

export interface AlertQualityStats extends AlertQualitySnapshot {
  high: number;
  scoreGated: number;
  linkSuppressed: number;
  repeat: number;
  quietHours: number;
  dedup: number;
  held: number;
  noChannel: number;
  freeClamped: number;
  failedStops: number;
  interrupted: number;
  lateDelivered: number;
  ageMeasured: number;
  ageMaxMs: number | null;
  missingPublishedAt: number;
  futureDated: number;
}

export interface AlertQualitySummary {
  generatedAt: number;
  windowStart: number;
  windowEnd: number;
  truncated: boolean;
  malformedRows: number;
  stats: AlertQualityStats;
  delivered: DeliveredAlert[];
  staleDelivered: DeliveredAlert[];
  slowest: DeliveredAlert[];
  topSources: Array<{ source: string; count: number }>;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? null;
}

export function summarizeAlertQuality(
  rows: ScoreLogRow[],
  opts: {
    generatedAt: number;
    windowStart: number;
    windowEnd: number;
    truncated: boolean;
    malformedRows: number;
  },
): AlertQualitySummary {
  const stats: AlertQualityStats = {
    dequeued: 0,
    critical: 0,
    high: 0,
    scoreGated: 0,
    linkSuppressed: 0,
    deliveredAlerts: 0,
    deliveries: 0,
    sendFailed: 0,
    repeat: 0,
    quietHours: 0,
    dedup: 0,
    held: 0,
    noChannel: 0,
    freeClamped: 0,
    failedStops: 0,
    interrupted: 0,
    lostEvents: 0,
    staleDelivered: 0,
    lateDelivered: 0,
    ageMeasured: 0,
    ageP50Ms: null,
    ageP90Ms: null,
    ageMaxMs: null,
    missingPublishedAt: 0,
    futureDated: 0,
  };
  const delivered: DeliveredAlert[] = [];
  const ages: number[] = [];
  const sources: Record<string, number> = {};

  for (const row of rows) {
    if (row.ts < opts.windowStart || row.ts >= opts.windowEnd) continue;
    stats.dequeued += 1;
    if (row.severity === "critical") stats.critical += 1;
    else stats.high += 1;

    if (row.stopped === "score_gate") stats.scoreGated += 1;
    else if (row.stopped === "link_suppressed") stats.linkSuppressed += 1;
    else if (row.stopped === "pending") stats.interrupted += 1;
    else if (row.stopped !== null && FAILED_STOPS.has(row.stopped)) stats.failedStops += 1;

    stats.sendFailed += row.sendFailed + row.channelsFailed + row.holdFailed;
    stats.repeat += row.repeat;
    stats.quietHours += row.quietHours;
    stats.dedup += row.dedup;
    stats.held += row.held;
    stats.noChannel += row.noChannelListed + row.noChannelVerified;
    stats.freeClamped += row.freeSeverity + row.freeEventType + row.freeScope;

    if (row.sent <= 0) continue;
    stats.deliveredAlerts += 1;
    stats.deliveries += row.sent;
    const source = normalizeFeedText(row.source) || "(unknown)";
    sources[source] = (sources[source] ?? 0) + 1;

    let ageMs: number | null = null;
    if (row.publishedAt === null) {
      stats.missingPublishedAt += 1;
    } else if (row.publishedAt - row.ts > FUTURE_SKEW_MS) {
      stats.futureDated += 1;
    } else {
      ageMs = Math.max(0, row.ts - row.publishedAt);
      ages.push(ageMs);
      if (ageMs > STALE_DELIVERY_MS) stats.staleDelivered += 1;
      else if (ageMs > LATE_DELIVERY_MS) stats.lateDelivered += 1;
    }

    delivered.push({
      ts: row.ts,
      title: normalizeFeedText(row.title),
      source,
      score: row.importanceScore,
      variant: row.variant || "full",
      users: row.sent,
      ageMs,
    });
  }

  ages.sort((a, b) => a - b);
  stats.ageMeasured = ages.length;
  stats.ageP50Ms = percentile(ages, 50);
  stats.ageP90Ms = percentile(ages, 90);
  stats.ageMaxMs = ages.length > 0 ? (ages[ages.length - 1] ?? null) : null;
  stats.lostEvents = stats.failedStops + stats.interrupted;

  delivered.sort((a, b) => b.ts - a.ts);
  const staleDelivered = delivered.filter((d) => d.ageMs !== null && d.ageMs > STALE_DELIVERY_MS);
  const slowest = delivered
    .filter((d) => d.ageMs !== null && d.ageMs > LATE_DELIVERY_MS)
    .sort((a, b) => (b.ageMs ?? 0) - (a.ageMs ?? 0))
    .slice(0, SLOWEST_LIMIT);
  const topSources = Object.entries(sources)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([source, count]) => ({ source, count }));

  return {
    generatedAt: opts.generatedAt,
    windowStart: opts.windowStart,
    windowEnd: opts.windowEnd,
    truncated: opts.truncated,
    malformedRows: opts.malformedRows,
    stats,
    delivered,
    staleDelivered,
    slowest,
    topSources,
  };
}

export function snapshotOf(stats: AlertQualityStats, partial: boolean): AlertQualitySnapshot {
  return {
    dequeued: stats.dequeued,
    critical: stats.critical,
    deliveredAlerts: stats.deliveredAlerts,
    deliveries: stats.deliveries,
    sendFailed: stats.sendFailed,
    lostEvents: stats.lostEvents,
    staleDelivered: stats.staleDelivered,
    ageP50Ms: stats.ageP50Ms,
    ageP90Ms: stats.ageP90Ms,
    partial,
  };
}

export function fmtAge(ms: number | null): string {
  if (ms === null) return "n/a";
  const mins = Math.round(ms / MINUTE_MS);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hours}h` : `${hours}h ${rem}m`;
}

function fmtDelta(cur: number, prev: number | undefined, suppress: boolean): string {
  if (suppress || prev === undefined) return "—";
  const diff = cur - prev;
  if (diff === 0) return "0";
  return `${diff > 0 ? "+" : ""}${diff.toLocaleString("en-US")}`;
}

function fmtAgeDelta(cur: number | null, prev: number | null | undefined, suppress: boolean): string {
  if (suppress || cur === null || prev === null || prev === undefined) return "—";
  const diffMin = Math.round((cur - prev) / MINUTE_MS);
  if (diffMin === 0) return "0m";
  return `${diffMin > 0 ? "+" : ""}${diffMin}m`;
}

function fmtUtcShort(ms: number): string {
  return `${new Date(ms).toISOString().slice(5, 16).replace("T", " ")} UTC`;
}

export function evaluateAlertQuality(
  result: AdapterResult<ScoreLogWindowSnapshot>,
  opts: { period: string; now: number; previousSnapshot?: AlertQualitySnapshot | null },
): SpecEvaluation {
  if (result.error || !result.value) {
    const errMsg = result.error?.message ?? "redis-shadow adapter failed";
    return {
      experimentId: "alert-quality",
      period: opts.period,
      evaluatedAt: opts.now,
      verdict: "BROKEN",
      phase: "running",
      needsAction: true,
      nextAction: "Inspect Upstash Redis shadow:score-log:v5 read",
      cause: errMsg,
      primaryLabel: "Freshness p90 / stale >6h",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: "source error (redis-shadow)",
      windowProgress: "rolling 7d",
      guardrails: [
        {
          id: "source_error",
          label: "Redis read failed",
          severity: "red",
          triggered: true,
          summary: errMsg,
        },
      ],
      detailSlots: [
        {
          kind: "alert_card",
          label: "Score-log read failed",
          severity: "red",
          lines: [errMsg],
        },
      ],
      immediateAlerts: [],
    };
  }

  const data = result.value;
  const summary = summarizeAlertQuality(data.rows, {
    generatedAt: opts.now,
    windowStart: data.windowStartMs,
    windowEnd: data.windowEndMs,
    truncated: data.truncated,
    malformedRows: data.malformedRows,
  });
  const { stats } = summary;
  const partial = summary.truncated || summary.malformedRows > 0;
  const snap = snapshotOf(stats, partial);
  const prev = opts.previousSnapshot ?? null;
  const suppressDelta = !prev || partial || Boolean(prev.partial);

  const emptyLog = stats.dequeued === 0;
  const hasStale = stats.staleDelivered > 0;

  const guardrails: GuardrailResult[] = [
    {
      id: "empty_score_log",
      label: "Empty score log",
      severity: "red",
      triggered: emptyLog,
      immediateAlert: true,
      summary: emptyLog ? "0 rows in shadow:score-log:v5 over last 7 days" : `${stats.dequeued} rows dequeued`,
    },
    {
      id: "stale_deliveries",
      label: "Stale deliveries (>6h)",
      severity: "red",
      triggered: hasStale,
      immediateAlert: true,
      summary: hasStale
        ? `${stats.staleDelivered} delivered alert(s) were >6h old at dequeue`
        : "0 stale deliveries (>6h)",
    },
    {
      id: "lost_events",
      label: "Lost events",
      severity: "amber",
      triggered: stats.lostEvents > 0,
      summary: `${stats.lostEvents} lost (${stats.failedStops} failed stops, ${stats.interrupted} interrupted)`,
    },
    {
      id: "send_failures",
      label: "Send failures",
      severity: "amber",
      triggered: stats.sendFailed > 0,
      summary: `${stats.sendFailed} failed channel delivery attempts`,
    },
    {
      id: "late_deliveries",
      label: "Late deliveries (2–6h)",
      severity: "amber",
      triggered: stats.lateDelivered > 0,
      summary: `${stats.lateDelivered} alert(s) delivered 2–6h after publication`,
    },
    {
      id: "partial_read",
      label: "Partial score-log read",
      severity: "amber",
      triggered: partial,
      summary: partial
        ? `truncated=${summary.truncated}, malformed=${summary.malformedRows}`
        : "Full 7-day read complete",
    },
  ];

  const immediateAlerts: ImmediateAlertTrigger[] = [];
  if (emptyLog) {
    immediateAlerts.push({
      eventKey: "empty_score_log",
      label: "Alert score log empty",
      subjectDetail: "Alert quality: 0 rows in shadow:score-log:v5 (7d)",
      summary: "No rss_alert rows were logged in shadow:score-log:v5 during the last 7 days.",
    });
  }
  if (hasStale) {
    immediateAlerts.push({
      eventKey: "stale_deliveries",
      label: "Stale alerts delivered (>6h)",
      subjectDetail: `Alert quality: ${stats.staleDelivered} stale alert(s) >6h old`,
      summary: `${stats.staleDelivered} delivered alert(s) were published more than 6 hours before relay dequeue (max age ${fmtAge(stats.ageMaxMs)}).`,
      detailSlots: [
        {
          kind: "list",
          title: "Stale delivered headlines (>6h)",
          accent: "red",
          items: summary.staleDelivered.slice(0, SLOWEST_LIMIT).map((d) => ({
            headline: d.title || "(untitled)",
            meta: `${fmtAge(d.ageMs)} old · ${d.source} · score ${d.score} · ${d.users} user(s) · ${fmtUtcShort(d.ts)}`,
          })),
        },
      ],
    });
  }

  let verdict: ReadoutVerdict;
  let needsAction = false;
  let nextAction: string | undefined;
  let cause: string | undefined;

  if (emptyLog) {
    verdict = "BROKEN";
    needsAction = true;
    cause = "0 rows in shadow:score-log:v5 over the last 7 days";
    nextAction = "Inspect Railway notification-relay shadow logger";
  } else if (hasStale) {
    verdict = "KILL";
    needsAction = true;
    cause = `${stats.staleDelivered} stale alert(s) delivered >6h after publish (max ${fmtAge(stats.ageMaxMs)})`;
    nextAction = "Inspect stale RSS feed timestamps / freshness gate";
  } else {
    verdict = "PASS";
    needsAction = false;
    cause = undefined;
  }

  const primaryValue = emptyLog
    ? "0 rows"
    : `p90 ${fmtAge(stats.ageP90Ms)} · ${stats.staleDelivered} stale · ${stats.deliveredAlerts} delivered`;

  const detailSlots: DetailSlot[] = [];
  if (emptyLog || hasStale) {
    detailSlots.push({
      kind: "alert_card",
      label: emptyLog ? "Empty score log" : "Stale alerts delivered (>6h)",
      severity: "red",
      lines: [cause!],
    });
  }
  if (partial || stats.lostEvents > 0 || stats.sendFailed > 0 || stats.lateDelivered > 0) {
    const amberLines: string[] = [];
    if (partial) {
      amberLines.push(
        `Read was partial (truncated=${summary.truncated}, malformed=${summary.malformedRows}); WoW deltas suppressed.`,
      );
    }
    if (stats.lostEvents > 0) {
      amberLines.push(
        `${stats.lostEvents} lost event(s) (${stats.failedStops} failed stops, ${stats.interrupted} interrupted past 15m settle).`,
      );
    }
    if (stats.sendFailed > 0) amberLines.push(`${stats.sendFailed} channel send failure(s).`);
    if (stats.lateDelivered > 0) amberLines.push(`${stats.lateDelivered} alert(s) delivered 2–6h late.`);
    detailSlots.push({
      kind: "alert_card",
      label: "Quality notes",
      severity: "amber",
      lines: amberLines,
    });
  }

  detailSlots.push({
    kind: "table",
    title: "7-day alert quality (WoW)",
    accent: emptyLog || hasStale ? "red" : "green",
    headers: ["Metric", "This week", "Last week", "Delta"],
    rows: [
      [
        "Dequeued",
        stats.dequeued.toLocaleString("en-US"),
        prev ? prev.dequeued.toLocaleString("en-US") : "—",
        fmtDelta(stats.dequeued, prev?.dequeued, suppressDelta),
      ],
      [
        "Critical",
        stats.critical.toLocaleString("en-US"),
        prev ? prev.critical.toLocaleString("en-US") : "—",
        fmtDelta(stats.critical, prev?.critical, suppressDelta),
      ],
      [
        "Delivered alerts",
        stats.deliveredAlerts.toLocaleString("en-US"),
        prev ? prev.deliveredAlerts.toLocaleString("en-US") : "—",
        fmtDelta(stats.deliveredAlerts, prev?.deliveredAlerts, suppressDelta),
      ],
      [
        "User deliveries",
        stats.deliveries.toLocaleString("en-US"),
        prev ? prev.deliveries.toLocaleString("en-US") : "—",
        fmtDelta(stats.deliveries, prev?.deliveries, suppressDelta),
      ],
      [
        "Send failures",
        stats.sendFailed.toLocaleString("en-US"),
        prev ? prev.sendFailed.toLocaleString("en-US") : "—",
        fmtDelta(stats.sendFailed, prev?.sendFailed, suppressDelta),
      ],
      [
        "Lost events",
        stats.lostEvents.toLocaleString("en-US"),
        prev ? prev.lostEvents.toLocaleString("en-US") : "—",
        fmtDelta(stats.lostEvents, prev?.lostEvents, suppressDelta),
      ],
      [
        "Stale (>6h)",
        stats.staleDelivered.toLocaleString("en-US"),
        prev ? prev.staleDelivered.toLocaleString("en-US") : "—",
        fmtDelta(stats.staleDelivered, prev?.staleDelivered, suppressDelta),
      ],
      [
        "Freshness p50 / p90",
        `${fmtAge(stats.ageP50Ms)} / ${fmtAge(stats.ageP90Ms)}`,
        prev ? `${fmtAge(prev.ageP50Ms)} / ${fmtAge(prev.ageP90Ms)}` : "—",
        `${fmtAgeDelta(stats.ageP50Ms, prev?.ageP50Ms, suppressDelta)} / ${fmtAgeDelta(stats.ageP90Ms, prev?.ageP90Ms, suppressDelta)}`,
      ],
    ],
    note: `Measured ${stats.ageMeasured} · max ${fmtAge(stats.ageMaxMs)} · missing publishedAt ${stats.missingPublishedAt} · future-dated ${stats.futureDated}`,
  });

  detailSlots.push({
    kind: "facts",
    title: "Where alerts stopped",
    rows: [
      { label: "Score gated", value: stats.scoreGated.toLocaleString("en-US") },
      { label: "Link suppressed", value: stats.linkSuppressed.toLocaleString("en-US") },
      { label: "Repeat / dedup", value: `${stats.repeat} repeat · ${stats.dedup} dedup` },
      { label: "Quiet hours / held", value: `${stats.quietHours} quiet · ${stats.held} held` },
      { label: "No channel", value: stats.noChannel.toLocaleString("en-US") },
      { label: "Free tier clamped", value: stats.freeClamped.toLocaleString("en-US") },
      { label: "Failed / interrupted", value: `${stats.failedStops} failed · ${stats.interrupted} interrupted` },
    ],
  });

  if (summary.slowest.length > 0) {
    detailSlots.push({
      kind: "list",
      title: `Slowest delivered headlines (>${Math.round(LATE_DELIVERY_MS / HOUR_MS)}h, top ${SLOWEST_LIMIT})`,
      accent: hasStale ? "red" : "amber",
      items: summary.slowest.map((d) => ({
        headline: d.title || "(untitled)",
        meta: `${fmtAge(d.ageMs)} old · ${d.source} · score ${d.score} · ${d.users} user(s) · ${fmtUtcShort(d.ts)}`,
      })),
    });
  }

  if (summary.delivered.length > 0) {
    detailSlots.push({
      kind: "list",
      title: `Newest delivered headlines (up to ${HEADLINE_LIMIT})`,
      items: summary.delivered.slice(0, HEADLINE_LIMIT).map((d) => ({
        headline: d.title || "(untitled)",
        meta: `${fmtAge(d.ageMs)} old · ${d.source} · score ${d.score} · ${d.users} user(s) · ${fmtUtcShort(d.ts)}`,
      })),
    });
  }

  if (summary.topSources.length > 0) {
    detailSlots.push({
      kind: "facts",
      title: "Top delivered sources",
      rows: summary.topSources.map((s) => ({
        label: s.source,
        value: `${s.count} alert${s.count === 1 ? "" : "s"}`,
      })),
    });
  }

  return {
    experimentId: "alert-quality",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase: "running",
    needsAction,
    nextAction,
    cause,
    primaryLabel: "Freshness p90 / stale >6h",
    primaryValue,
    primaryNumeric: stats.staleDelivered,
    vsPassKill: "0 stale (>6h) · >0 dequeued",
    windowProgress: "rolling 7d (ongoing)",
    guardrails,
    snapshot: snap,
    detailSlots,
    immediateAlerts,
  };
}

export const alertQualitySpec: ReadoutSpecDefinition = {
  id: "alert-quality",
  title: "Realtime alert quality & freshness",
  linkedIssue: null,
  hypothesis: "Realtime rss_alert deliveries stay fresh (<6h), complete, and non-empty every week.",
  primaryMetric: { id: "stale_deliveries_7d", label: "Freshness p90 / stale >6h", unit: "count" },
  guardrails: [
    { id: "empty_score_log", label: "Empty score log", severity: "red", immediateAlert: true },
    { id: "stale_deliveries", label: "Stale deliveries (>6h)", severity: "red", immediateAlert: true },
    { id: "lost_events", label: "Lost events", severity: "amber" },
    { id: "send_failures", label: "Send failures", severity: "amber" },
    { id: "late_deliveries", label: "Late deliveries (2–6h)", severity: "amber" },
  ],
  passLine: "0 stale deliveries (>6h) and >0 dequeued rows",
  killLine: ">=1 stale delivery (>6h) or empty score log",
  window: { kind: "rolling", days: ALERT_QUALITY_WINDOW_DAYS },
  retireOnFinal: false,
  frozenBaseline: "Week-over-week ledger snapshot",
  minimumSample: "7-day rolling window (15m settle)",
  dataSources: ["redis-shadow"],
  cadence: { kind: "weekly", dayOfWeek: "monday" },
  schedule: {
    upstream: "Continuous notification-relay score log (shadow:score-log:v5, 7d rolling)",
    settlement: "15m delivery settle lag",
  },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const windowEndMs = ctx.now - SETTLE_MS;
    const windowStartMs = windowEndMs - ALERT_QUALITY_WINDOW_DAYS * DAY_MS;
    const result = await fetchScoreLogWindow({
      windowStartMs,
      windowEndMs,
      redisUrl: ctx.env?.UPSTASH_REDIS_REST_URL,
      redisToken: ctx.env?.UPSTASH_REDIS_REST_TOKEN,
      fetchImpl: ctx.fetchImpl,
      budgetMs: Math.min(ctx.budgetMs, 90_000),
      now: ctx.now,
    });

    return evaluateAlertQuality(result, {
      period: ctx.period,
      now: ctx.now,
      previousSnapshot: (ctx.previousSnapshot as AlertQualitySnapshot | undefined) ?? null,
    });
  },
};
