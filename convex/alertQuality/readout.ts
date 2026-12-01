/**
 * Weekly realtime-alert quality readout.
 *
 * Reads the last 7 days of `shadow:score-log:v5` (one row per rss_alert the
 * notification relay dequeued, with the delivery outcome it recorded; see
 * scripts/notification-relay.cjs `startShadowLog`), aggregates what reached
 * subscribers and how old it was when it did, and emails a scorecard to the
 * owner inbox every Monday at 14:15 UTC (plus on-demand via
 * `getAlertQualityReadout` / `sendWeeklyAlertQualityReadout`).
 *
 * Mirrors convex/lifecycle/readout.ts: same email frame, same per-ISO-week
 * ledger and Resend idempotency key, same `force` override. There is no
 * holdout here, so the comparison column is last week's snapshot, stored on
 * that week's ledger row (the score log itself keeps only 7 days).
 *
 * Rows carry public headlines and aggregate counts only — no user data.
 */

import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { isReservedTestEmailDomain } from "../broadcast/_reservedTestEmail";
import { ResendSendError, sendResendEmail } from "../lib/resendEmail";
import {
  EMAIL_ACCENT,
  EMAIL_AMBER,
  EMAIL_RED,
  emailCard,
  emailFactRow,
  emailFacts,
  emailFrame,
  emailHeading,
  emailNote,
  escapeEmailHtml,
} from "../../shared/email-frame";
import { ADMIN_EMAIL, isoWeekKey } from "../lifecycle/readout";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const SCORE_LOG_KEY = "shadow:score-log:v5";
export const READOUT_WINDOW_DAYS = 7;
/** Rows queued this recently may still be on their way (scripts/audit-alert-misses.mjs). */
export const SETTLE_MS = 15 * MINUTE_MS;
/** Per-day read cap. Production runs ~1.1k rows/day; the cap bounds a runaway log. */
export const MAX_ROWS_PER_DAY = 5000;
/** A delivered alert published this long before the relay dequeued it was not breaking news. */
export const STALE_DELIVERY_MS = 6 * HOUR_MS;
/** Old enough to note, not to alarm. Week of 2026-11-24: 9 of 160 delivered alerts were 2-6h old. */
export const LATE_DELIVERY_MS = 2 * HOUR_MS;
export const SLOWEST_LIMIT = 10;
/** publishedAt this far past dequeue is a bad feed clock, not a fast alert. */
export const FUTURE_SKEW_MS = HOUR_MS;
export const HEADLINE_LIMIT = 30;
/** Bound retries inside Resend's 24h idempotency-key retention window. */
export const WEEKLY_READOUT_RETRY_MAX_AGE_MS = 20 * HOUR_MS;
/** A failed send retries itself this many times in all, this far apart, inside the window above. */
export const MAX_SEND_ATTEMPTS = 4;
export const SEND_RETRY_DELAY_MS = 30 * MINUTE_MS;

const READOUT_FROM = "World Monitor <noreply@worldmonitor.app>";
// Stops that lost the event (scripts/lib/alert-miss-audit.mjs FAILED_STOPS).
// `pending` past the settle window means the relay never recorded an outcome.
const FAILED_STOPS = new Set(["error", "rules_unavailable"]);

export interface ScoreLogRow {
  ts: number;
  importanceScore: number;
  severity: string;
  title: string;
  source: string;
  publishedAt: number | null;
  variant: string;
  outcome: Record<string, unknown>;
}

export interface DeliveredAlert {
  ts: number;
  title: string;
  source: string;
  score: number;
  variant: string;
  users: number;
  ageMs: number | null;
}

/** The numbers kept on the ledger row so next week can compare against them. */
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
  /** The week hit a read cap or had unparseable rows, so its counts are lower bounds. */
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

export interface AlertQualityReadout {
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
  previous: { weekKey: string; snapshot: AlertQualitySnapshot } | null;
}

export interface ReadoutEmailPayload {
  to: string;
  subject: string;
  html: string;
  text: string;
}

/**
 * Headlines and sources reach the score log as the publisher wrote them.
 * Same rules as the notification sinks (scripts/shared/notify-fields.cjs):
 * NFKC, format and control characters (incl. U+2028/9) to spaces, collapsed
 * whitespace, so feed text cannot start its own line in the text email.
 * Inlined because convex/ must not import server/_shared.
 */
export function normalizeFeedText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\p{Cf}+/gu, " ")
    .replace(/[\u0000-\u001F\u007F\u0080-\u009F\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** Parses one score-log member; null when it is not a usable row. */
export function parseScoreLogMember(member: string): ScoreLogRow | null {
  let raw: unknown;
  try {
    raw = JSON.parse(member);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.ts !== "number" || !Number.isFinite(r.ts)) return null;
  const publishedAt = typeof r.publishedAt === "number" && r.publishedAt > 0 ? r.publishedAt : null;
  return {
    ts: r.ts,
    importanceScore: num(r.importanceScore),
    severity: typeof r.severity === "string" ? r.severity : "high",
    title: typeof r.title === "string" ? normalizeFeedText(r.title) : "",
    source: typeof r.source === "string" ? normalizeFeedText(r.source) : "",
    publishedAt,
    variant: typeof r.variant === "string" ? r.variant : "",
    outcome: r.outcome && typeof r.outcome === "object" ? (r.outcome as Record<string, unknown>) : {},
  };
}

/** Nearest-rank percentile of an ascending array. */
function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? null;
}

export function summarizeAlertQuality(
  rows: ScoreLogRow[],
  opts: { generatedAt: number; windowStart: number; windowEnd: number; truncated: boolean; malformedRows: number },
): Omit<AlertQualityReadout, "previous"> {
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

    const o = row.outcome;
    const stopped = typeof o.stopped === "string" ? o.stopped : null;
    if (stopped === "score_gate") stats.scoreGated += 1;
    else if (stopped === "link_suppressed") stats.linkSuppressed += 1;
    else if (stopped === "pending") stats.interrupted += 1;
    else if (stopped !== null && FAILED_STOPS.has(stopped)) stats.failedStops += 1;

    stats.sendFailed += num(o.sendFailed) + num(o.channelsFailed) + num(o.holdFailed);
    stats.repeat += num(o.repeat);
    stats.quietHours += num(o.quietHours);
    stats.dedup += num(o.dedup);
    stats.held += num(o.held);
    stats.noChannel += num(o.noChannelListed) + num(o.noChannelVerified);
    stats.freeClamped += num(o.freeSeverity) + num(o.freeEventType) + num(o.freeScope);

    const users = num(o.sent);
    if (users <= 0) continue;
    stats.deliveredAlerts += 1;
    stats.deliveries += users;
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
      users,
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

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * Reads the window one UTC-agnostic 24h slice at a time so no single
 * response carries the whole week, each slice capped at MAX_ROWS_PER_DAY.
 */
export async function readScoreLogWindow(
  fetchImpl: FetchLike,
  creds: { url: string; token: string },
  windowStart: number,
  windowEnd: number,
  maxRowsPerDay = MAX_ROWS_PER_DAY,
): Promise<{ rows: ScoreLogRow[]; truncated: boolean; malformedRows: number }> {
  const rows: ScoreLogRow[] = [];
  let truncated = false;
  let malformedRows = 0;
  for (let from = windowStart; from < windowEnd; from += DAY_MS) {
    const to = Math.min(from + DAY_MS, windowEnd);
    // `(` makes the upper bound exclusive so adjacent slices never share a row.
    const command = ["ZRANGEBYSCORE", SCORE_LOG_KEY, String(from), `(${to}`, "LIMIT", "0", String(maxRowsPerDay + 1)];
    const res = await fetchImpl(`${creds.url.replace(/\/$/, "")}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${creds.token}`,
        "Content-Type": "application/json",
        "User-Agent": "worldmonitor-alert-quality-readout/1.0",
      },
      body: JSON.stringify([command]),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`[alertQuality/readout] score-log read HTTP ${res.status}`);
    const body = (await res.json()) as Array<{ result?: unknown; error?: string }>;
    const first = Array.isArray(body) ? body[0] : undefined;
    if (!first || first.error) throw new Error(`[alertQuality/readout] score-log read failed: ${first?.error ?? "empty response"}`);
    const members = Array.isArray(first.result) ? (first.result as unknown[]) : [];
    if (members.length > maxRowsPerDay) truncated = true;
    for (const member of members.slice(0, maxRowsPerDay)) {
      const row = typeof member === "string" ? parseScoreLogMember(member) : null;
      if (row) rows.push(row);
      else malformedRows += 1;
    }
  }
  return { rows, truncated, malformedRows };
}

// ---------------------------------------------------------------------------
// Email

function formatAge(ms: number | null): string {
  if (ms === null) return "n/a";
  if (ms < HOUR_MS) return `${Math.round(ms / MINUTE_MS)}m`;
  if (ms < 2 * DAY_MS) return `${(ms / HOUR_MS).toFixed(1)}h`;
  return `${(ms / DAY_MS).toFixed(1)}d`;
}

function formatDelta(current: number, previous: number | undefined): string {
  if (previous === undefined) return "";
  const d = current - previous;
  if (d === 0) return " (=)";
  return ` (${d > 0 ? "+" : ""}${d})`;
}

function formatUtcTimestamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

function renderComparisonTableRow(label: string, currentCell: string, previousCell: string, alarm = false): string {
  return `<tr>
    <td style="padding: 6px 10px 6px 0; font-size: 12px; color: #999; border-bottom: 1px solid #1a1a1a;">${escapeEmailHtml(label)}</td>
    <td style="padding: 6px 10px; font-size: 13px; color: ${alarm ? EMAIL_RED : "#e5e5e5"}; text-align: right; border-bottom: 1px solid #1a1a1a; font-variant-numeric: tabular-nums;">${escapeEmailHtml(currentCell)}</td>
    <td style="padding: 6px 0 6px 10px; font-size: 13px; color: #888; text-align: right; border-bottom: 1px solid #1a1a1a; font-variant-numeric: tabular-nums;">${escapeEmailHtml(previousCell)}</td>
  </tr>`;
}

function renderHeadlineRow(d: DeliveredAlert): string {
  const stale = d.ageMs !== null && d.ageMs > STALE_DELIVERY_MS;
  return `<tr>
    <td style="padding: 6px 8px 6px 0; font-size: 12px; color: #666; white-space: nowrap; border-bottom: 1px solid #1a1a1a; font-variant-numeric: tabular-nums;">${escapeEmailHtml(new Date(d.ts).toISOString().slice(5, 16).replace("T", " "))}</td>
    <td style="padding: 6px 8px; font-size: 13px; color: #e5e5e5; line-height: 1.4; border-bottom: 1px solid #1a1a1a;">${escapeEmailHtml(d.title || "(untitled)")}<div style="font-size: 11px; color: #777; margin-top: 2px;">${escapeEmailHtml(`${d.source} · ${d.variant} · score ${d.score} · ${d.users} user${d.users === 1 ? "" : "s"}`)}</div></td>
    <td style="padding: 6px 0 6px 8px; font-size: 12px; color: ${stale ? EMAIL_RED : "#999"}; text-align: right; white-space: nowrap; border-bottom: 1px solid #1a1a1a; font-variant-numeric: tabular-nums;">${escapeEmailHtml(formatAge(d.ageMs))}</td>
  </tr>`;
}

function headlineTable(rows: DeliveredAlert[]): string {
  return `<table cellpadding="0" cellspacing="0" border="0" width="100%" role="presentation">
    <tr>
      <th style="padding: 0 8px 8px 0; text-align: left; font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Sent (UTC)</th>
      <th style="padding: 0 8px 8px; text-align: left; font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Headline</th>
      <th style="padding: 0 0 8px 8px; text-align: right; font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Age</th>
    </tr>
    ${rows.map(renderHeadlineRow).join("\n")}
  </table>`;
}

export function buildAlertQualityReadoutEmail(readout: AlertQualityReadout): {
  subject: string;
  html: string;
  text: string;
} {
  const s = readout.stats;
  const p = readout.previous?.snapshot;
  const empty = s.dequeued === 0;
  const hasStale = s.staleDelivered > 0;
  const hasAlert = empty || hasStale;
  const plus = readout.truncated ? "+" : "";
  // An exact delta against a lower bound can carry the wrong sign, so a
  // partial sample on either side shows last week's figure instead.
  const currentPartial = readout.truncated || readout.malformedRows > 0;
  const previousPartial = p?.partial === true;
  const prevPlus = previousPartial ? "+" : "";
  const delta = (current: number, previous: number | undefined): string => {
    if (previous === undefined) return "";
    if (currentPartial || previousPartial) return ` (vs ${previous}${prevPlus}, partial)`;
    return formatDelta(current, previous);
  };

  const subject = empty
    ? "[WM] [ALERT] Alert readout: score log empty for 7 days — relay may be down"
    : hasStale
      ? `[WM] [ALERT] Alert readout: ${s.staleDelivered} stale alert(s) delivered — ${s.deliveredAlerts}${plus} delivered`
      : readout.truncated
        ? `[WM] Alert readout (partial sample): ${s.deliveredAlerts}+ alerts delivered`
        : `[WM] Alert readout: ${s.deliveredAlerts} alerts delivered, median age ${formatAge(s.ageP50Ms)}, ${s.lostEvents} lost`;

  const preheader = empty
    ? "ALERT: no rss_alert rows in shadow:score-log:v5 for the whole window"
    : hasStale
      ? `ALERT: ${s.staleDelivered} delivered alert(s) were published more than ${formatAge(STALE_DELIVERY_MS)} before sending`
      : `${s.deliveredAlerts} delivered · ${s.deliveries} sends · p90 age ${formatAge(s.ageP90Ms)} · ${s.lostEvents} lost`;

  const accent = hasAlert
    ? EMAIL_RED
    : readout.truncated || s.lostEvents > 0 || s.sendFailed > 0
      ? EMAIL_AMBER
      : EMAIL_ACCENT;

  const title = empty
    ? "No realtime alerts were queued this week"
    : hasStale
      ? `Stale alerts delivered: ${s.staleDelivered} older than ${formatAge(STALE_DELIVERY_MS)}`
      : `Realtime alert quality readout (${s.deliveredAlerts}${plus} delivered)`;

  const intro = `Window ${formatUtcTimestamp(readout.windowStart)} → ${formatUtcTimestamp(readout.windowEnd)} · Scan at ${formatUtcTimestamp(readout.generatedAt)} · Compared with ${readout.previous ? readout.previous.weekKey : "no earlier week (first readout)"}`;

  const warnings: string[] = [];
  if (empty) {
    warnings.push(
      emailCard(
        `<div style="font-size: 13px; color: #fca5a5; line-height: 1.5;">The notification relay logged no dequeued <code>rss_alert</code> rows in <code>${SCORE_LOG_KEY}</code> for the whole window. Either nothing scored, or the relay or its score-log writes are down. Check the relay before trusting silence.</div>`,
        { label: "Guardrail Alert", color: EMAIL_RED },
      ),
    );
  }
  if (hasStale) {
    warnings.push(
      emailCard(
        `<div style="font-size: 13px; color: #fca5a5; line-height: 1.5;">Freshness guardrail: <strong>${s.staleDelivered}</strong> delivered alert(s) were published more than ${formatAge(STALE_DELIVERY_MS)} before the relay sent them (oldest ${escapeEmailHtml(formatAge(s.ageMaxMs))}). Old stories should never reach realtime channels.</div>${headlineTable(readout.staleDelivered.slice(0, 20))}`,
        { label: "Guardrail Alert", color: EMAIL_RED },
      ),
    );
  }
  if (s.missingPublishedAt > 0 || s.futureDated > 0) {
    warnings.push(
      emailCard(
        `<div style="font-size: 13px; color: #fde68a; line-height: 1.5;">Freshness unverified for ${s.missingPublishedAt + s.futureDated} delivered alert(s): ${s.missingPublishedAt} had no publisher timestamp and ${s.futureDated} were dated more than ${formatAge(FUTURE_SKEW_MS)} in the future. They are not counted as fresh.</div>`,
        { label: "Freshness Unverified", color: EMAIL_AMBER },
      ),
    );
  }
  if (s.lostEvents > 0) {
    warnings.push(
      emailCard(
        `<div style="font-size: 13px; color: #fde68a; line-height: 1.5;">${s.lostEvents} alert(s) never finished delivery: ${s.failedStops} stopped on a relay error or unavailable rules, ${s.interrupted} still pending past the ${formatAge(SETTLE_MS)} settle window. Run <code>node scripts/audit-alert-misses.mjs --date YYYY-MM-DD</code> for the stories.</div>`,
        { label: "Lost Events", color: EMAIL_AMBER },
      ),
    );
  }
  if (readout.truncated || readout.malformedRows > 0) {
    warnings.push(
      emailCard(
        `<div style="font-size: 13px; color: #fde68a; line-height: 1.5;">${readout.truncated ? `At least one day hit the ${MAX_ROWS_PER_DAY}-row read cap; counts are a lower bound. ` : ""}${readout.malformedRows > 0 ? `${readout.malformedRows} score-log row(s) could not be parsed.` : ""}</div>`,
        { label: "Partial Sample", color: EMAIL_AMBER },
      ),
    );
  }

  const freshnessFacts = emailFacts(
    emailFactRow(
      "Publish → send age",
      `p50 <strong>${escapeEmailHtml(formatAge(s.ageP50Ms))}</strong> · p90 <strong>${escapeEmailHtml(formatAge(s.ageP90Ms))}</strong> · max ${escapeEmailHtml(formatAge(s.ageMaxMs))}`,
    ) +
      emailFactRow(
        `Older than ${formatAge(STALE_DELIVERY_MS)}`,
        `<strong style="color: ${hasStale ? EMAIL_RED : EMAIL_ACCENT};">${s.staleDelivered}</strong> of ${s.ageMeasured} measured`,
      ) +
      emailFactRow(
        `Late (${formatAge(LATE_DELIVERY_MS)}–${formatAge(STALE_DELIVERY_MS)})`,
        `<strong style="color: ${s.lateDelivered > 0 ? EMAIL_AMBER : EMAIL_ACCENT};">${s.lateDelivered}</strong> of ${s.ageMeasured} measured`,
      ) +
      emailFactRow("Unmeasured", escapeEmailHtml(`${s.missingPublishedAt} no timestamp · ${s.futureDated} future-dated`)),
  );

  const prevCell = (value: number | null | undefined, fmt: (n: number | null) => string = (n) => String(n)) =>
    p === undefined ? "—" : `${fmt(value ?? null)}${prevPlus}`;
  const comparisonTable = `<table cellpadding="0" cellspacing="0" border="0" width="100%" role="presentation">
    <tr>
      <th style="padding: 0 10px 8px 0; text-align: left; font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Metric</th>
      <th style="padding: 0 10px 8px; text-align: right; font-size: 10px; color: #4ade80; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">This week</th>
      <th style="padding: 0 0 8px 10px; text-align: right; font-size: 10px; color: #888; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">${escapeEmailHtml(readout.previous?.weekKey ?? "Last week")}</th>
    </tr>
    ${renderComparisonTableRow("Alerts queued", `${s.dequeued}${plus}${delta(s.dequeued, p?.dequeued)}`, prevCell(p?.dequeued))}
    ${renderComparisonTableRow("Critical", `${s.critical}${plus}${delta(s.critical, p?.critical)}`, prevCell(p?.critical))}
    ${renderComparisonTableRow("Alerts delivered", `${s.deliveredAlerts}${plus}${delta(s.deliveredAlerts, p?.deliveredAlerts)}`, prevCell(p?.deliveredAlerts))}
    ${renderComparisonTableRow("User sends", `${s.deliveries}${plus}${delta(s.deliveries, p?.deliveries)}`, prevCell(p?.deliveries))}
    ${renderComparisonTableRow("Stale delivered", `${s.staleDelivered}${delta(s.staleDelivered, p?.staleDelivered)}`, prevCell(p?.staleDelivered), hasStale)}
    ${renderComparisonTableRow("Age p50 / p90", `${formatAge(s.ageP50Ms)} / ${formatAge(s.ageP90Ms)}`, p === undefined ? "—" : `${formatAge(p.ageP50Ms)} / ${formatAge(p.ageP90Ms)}`)}
    ${renderComparisonTableRow("Failed sends", `${s.sendFailed}${delta(s.sendFailed, p?.sendFailed)}`, prevCell(p?.sendFailed))}
    ${renderComparisonTableRow("Lost events", `${s.lostEvents}${delta(s.lostEvents, p?.lostEvents)}`, prevCell(p?.lostEvents))}
  </table>`;

  const gateFacts = emailFacts(
    emailFactRow("Below score bar", escapeEmailHtml(String(s.scoreGated))) +
      emailFactRow("Link suppressed", escapeEmailHtml(String(s.linkSuppressed))) +
      emailFactRow("Reworded repeat (per rule)", escapeEmailHtml(String(s.repeat))) +
      emailFactRow("Quiet hours / held", escapeEmailHtml(`${s.quietHours} / ${s.held}`)) +
      emailFactRow("Dedup (per rule)", escapeEmailHtml(String(s.dedup))) +
      emailFactRow("No usable channel", escapeEmailHtml(String(s.noChannel))) +
      emailFactRow("Free-plan clamp", escapeEmailHtml(String(s.freeClamped))),
  );

  const topSourcesText =
    readout.topSources.length > 0 ? readout.topSources.map((t) => `${t.source}: ${t.count}`).join(" · ") : "none";
  const shown = readout.delivered.slice(0, HEADLINE_LIMIT);
  const headlineNote =
    readout.delivered.length > shown.length
      ? `Newest ${shown.length} of ${readout.delivered.length} delivered alerts. Age is publisher timestamp to relay dequeue.`
      : "Age is publisher timestamp to relay dequeue.";

  const html = emailFrame({
    preheader,
    kicker: "Alert quality readout",
    accent,
    bodyHtml: `${emailHeading(title, escapeEmailHtml(intro))}
      ${warnings.join("\n")}
      ${emailCard(`${freshnessFacts}${readout.slowest.length > 0 ? headlineTable(readout.slowest) + emailNote(escapeEmailHtml(`Slowest ${readout.slowest.length} delivered alert(s) older than ${formatAge(LATE_DELIVERY_MS)}.`)) : ""}`, { label: "Primary Metric — Freshness of Delivered Alerts", color: accent })}
      ${emailCard(comparisonTable, { label: "Week over Week", color: EMAIL_ACCENT })}
      ${emailCard(`${gateFacts}${emailNote(escapeEmailHtml("Per-rule counts: one alert matching ten rules can add ten."))}`, { label: "Where Alerts Stopped", color: EMAIL_AMBER })}
      ${emailCard(`${shown.length > 0 ? headlineTable(shown) : `<div style="font-size: 13px; color: #999;">No alert reached a subscriber this week.</div>`}${emailNote(escapeEmailHtml(headlineNote))}${emailNote(escapeEmailHtml(`Top sources: ${topSourcesText}`))}`, { label: "Delivered Alerts", color: EMAIL_ACCENT })}
      ${emailNote("On-demand CLI: npx convex run alertQuality/readout:getAlertQualityReadout '{}'")}`,
    footerNote: "Sent weekly to the World Monitor owner inbox by the alert-quality-readout cron.",
  });

  const textLines = [
    title,
    intro,
    "",
    ...(empty ? ["[ALERT] Score log empty for the whole window: relay or score-log writes may be down.", ""] : []),
    ...(hasStale
      ? [
          `[ALERT] ${s.staleDelivered} delivered alert(s) older than ${formatAge(STALE_DELIVERY_MS)}:`,
          ...readout.staleDelivered.slice(0, 20).map((d) => `  - ${formatAge(d.ageMs)} old · ${d.source} · ${d.title}`),
          "",
        ]
      : []),
    ...(s.missingPublishedAt + s.futureDated > 0
      ? [`[WARNING] Freshness unverified: ${s.missingPublishedAt} no timestamp, ${s.futureDated} future-dated.`, ""]
      : []),
    ...(s.lostEvents > 0
      ? [`[WARNING] ${s.lostEvents} lost event(s): ${s.failedStops} failed stops, ${s.interrupted} interrupted.`, ""]
      : []),
    ...(readout.truncated ? [`[WARNING] Partial sample: a day hit the ${MAX_ROWS_PER_DAY}-row cap.`, ""] : []),
    ...(readout.malformedRows > 0 ? [`[WARNING] ${readout.malformedRows} unparseable score-log row(s).`, ""] : []),
    "PRIMARY METRIC — FRESHNESS OF DELIVERED ALERTS",
    `  Age p50 ${formatAge(s.ageP50Ms)} · p90 ${formatAge(s.ageP90Ms)} · max ${formatAge(s.ageMaxMs)}`,
    `  Older than ${formatAge(STALE_DELIVERY_MS)}: ${s.staleDelivered} of ${s.ageMeasured} measured`,
    `  Late (${formatAge(LATE_DELIVERY_MS)}-${formatAge(STALE_DELIVERY_MS)}): ${s.lateDelivered} of ${s.ageMeasured} measured`,
    ...readout.slowest.map((d) => `    ${formatAge(d.ageMs)} · ${d.source} · ${d.title}`),
    "",
    `WEEK OVER WEEK (vs ${readout.previous?.weekKey ?? "none — first readout"})`,
    `  Alerts queued:    ${s.dequeued}${plus}${delta(s.dequeued, p?.dequeued)}`,
    `  Critical:         ${s.critical}${plus}${delta(s.critical, p?.critical)}`,
    `  Alerts delivered: ${s.deliveredAlerts}${plus}${delta(s.deliveredAlerts, p?.deliveredAlerts)}`,
    `  User sends:       ${s.deliveries}${plus}${delta(s.deliveries, p?.deliveries)}`,
    `  Stale delivered:  ${s.staleDelivered}${delta(s.staleDelivered, p?.staleDelivered)}`,
    `  Failed sends:     ${s.sendFailed}${delta(s.sendFailed, p?.sendFailed)}`,
    `  Lost events:      ${s.lostEvents}${delta(s.lostEvents, p?.lostEvents)}`,
    "",
    "WHERE ALERTS STOPPED",
    `  Below score bar: ${s.scoreGated} | Link suppressed: ${s.linkSuppressed} | Repeat: ${s.repeat} | Quiet hours: ${s.quietHours} | Held: ${s.held} | Dedup: ${s.dedup} | No channel: ${s.noChannel} | Free clamp: ${s.freeClamped}`,
    "",
    "DELIVERED ALERTS",
    ...shown.map((d) => `  ${new Date(d.ts).toISOString().slice(5, 16).replace("T", " ")} · ${formatAge(d.ageMs)} · ${d.source} · ${d.title}`),
    `  ${headlineNote}`,
    `  Top sources: ${topSourcesText}`,
  ];

  return { subject, html, text: textLines.join("\n") };
}

// ---------------------------------------------------------------------------
// Ledger (one row per ISO week, as in lifecycleReadoutRuns)

const readoutPayloadValidator = v.object({
  to: v.string(),
  subject: v.string(),
  html: v.string(),
  text: v.string(),
});

const nullableNumber = v.union(v.number(), v.null());
export const alertQualitySnapshotValidator = v.object({
  dequeued: v.number(),
  critical: v.number(),
  deliveredAlerts: v.number(),
  deliveries: v.number(),
  sendFailed: v.number(),
  lostEvents: v.number(),
  staleDelivered: v.number(),
  ageP50Ms: nullableNumber,
  ageP90Ms: nullableNumber,
  partial: v.optional(v.boolean()),
});

export const getWeeklyReadoutState = internalQuery({
  args: { weekKey: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("alertQualityReadoutRuns")
      .withIndex("by_weekKey", (q) => q.eq("weekKey", args.weekKey))
      .first();
    if (!row) return null;
    return {
      status: row.status,
      claimedAt: row.claimedAt,
      sentAt: row.sentAt,
      resendId: row.resendId,
      payload: row.payload,
    };
  },
});

/** The most recent earlier week that stored a snapshot, for the comparison column. */
export const getPreviousSnapshot = internalQuery({
  args: { weekKey: v.string() },
  handler: async (ctx, args): Promise<{ weekKey: string; snapshot: AlertQualitySnapshot } | null> => {
    const rows = await ctx.db
      .query("alertQualityReadoutRuns")
      .withIndex("by_weekKey", (q) => q.lt("weekKey", args.weekKey))
      .order("desc")
      .take(8);
    const row = rows.find((r) => r.snapshot !== undefined);
    return row?.snapshot ? { weekKey: row.weekKey, snapshot: row.snapshot } : null;
  },
});

export const claimWeeklyReadoutPayload = internalMutation({
  args: {
    weekKey: v.string(),
    now: v.number(),
    payload: readoutPayloadValidator,
    snapshot: alertQualitySnapshotValidator,
  },
  handler: async (
    ctx,
    args,
  ): Promise<
    | { outcome: "send"; payload: ReadoutEmailPayload }
    | { outcome: "already_sent" }
    | { outcome: "retry_window_expired" }
  > => {
    const existing = await ctx.db
      .query("alertQualityReadoutRuns")
      .withIndex("by_weekKey", (q) => q.eq("weekKey", args.weekKey))
      .first();

    if (existing) {
      if (existing.status === "sent") return { outcome: "already_sent" };
      if (existing.status === "abandoned") return { outcome: "retry_window_expired" };
      if (args.now - existing.claimedAt > WEEKLY_READOUT_RETRY_MAX_AGE_MS || !existing.payload) {
        await ctx.db.patch(existing._id, { status: "abandoned", payload: undefined });
        return { outcome: "retry_window_expired" };
      }
      return { outcome: "send", payload: existing.payload };
    }

    await ctx.db.insert("alertQualityReadoutRuns", {
      weekKey: args.weekKey,
      status: "pending",
      claimedAt: args.now,
      payload: args.payload,
      snapshot: args.snapshot,
    });
    return { outcome: "send", payload: args.payload };
  },
});

export const abandonExpiredWeeklyReadout = internalMutation({
  args: { weekKey: v.string(), now: v.number() },
  handler: async (ctx, args): Promise<boolean> => {
    const existing = await ctx.db
      .query("alertQualityReadoutRuns")
      .withIndex("by_weekKey", (q) => q.eq("weekKey", args.weekKey))
      .first();
    if (!existing || existing.status !== "pending") return false;
    if (args.now - existing.claimedAt <= WEEKLY_READOUT_RETRY_MAX_AGE_MS && existing.payload) {
      return false;
    }
    await ctx.db.patch(existing._id, { status: "abandoned", payload: undefined });
    return true;
  },
});

export const markWeeklyReadoutSent = internalMutation({
  args: {
    weekKey: v.string(),
    now: v.number(),
    resendId: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args): Promise<boolean> => {
    const existing = await ctx.db
      .query("alertQualityReadoutRuns")
      .withIndex("by_weekKey", (q) => q.eq("weekKey", args.weekKey))
      .first();
    if (!existing || existing.status === "sent") return false;
    await ctx.db.patch(existing._id, {
      status: "sent",
      sentAt: args.now,
      ...(args.resendId ? { resendId: args.resendId } : {}),
      payload: undefined,
    });
    return true;
  },
});

// ---------------------------------------------------------------------------
// Actions

function redisCreds(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url, token } : null;
}

async function collectAlertQualityReadout(
  ctx: {
    runQuery: (
      ref: typeof internal.alertQuality.readout.getPreviousSnapshot,
      args: { weekKey: string },
    ) => Promise<{ weekKey: string; snapshot: AlertQualitySnapshot } | null>;
  },
  creds: { url: string; token: string },
  now: number,
  fetchImpl: FetchLike = (...args) => globalThis.fetch(...args),
): Promise<AlertQualityReadout> {
  const windowEnd = now - SETTLE_MS;
  const windowStart = windowEnd - READOUT_WINDOW_DAYS * DAY_MS;
  const { rows, truncated, malformedRows } = await readScoreLogWindow(fetchImpl, creds, windowStart, windowEnd);
  const summary = summarizeAlertQuality(rows, { generatedAt: now, windowStart, windowEnd, truncated, malformedRows });
  const previous = await ctx.runQuery(internal.alertQuality.readout.getPreviousSnapshot, { weekKey: isoWeekKey(now) });
  return { ...summary, previous };
}

/**
 * On-demand CLI readout (live as of `Date.now()`, read-only):
 *   `npx convex run alertQuality/readout:getAlertQualityReadout '{}'`
 */
export const getAlertQualityReadout = internalAction({
  args: {},
  handler: async (ctx): Promise<AlertQualityReadout> => {
    const creds = redisCreds();
    if (!creds) throw new Error("[alertQuality/readout] UPSTASH_REDIS_REST_URL / _TOKEN not set");
    return collectAlertQualityReadout(ctx, creds, Date.now());
  },
});

/**
 * Weekly cron (Mondays 14:15 UTC) and on-demand owner readout email.
 * Skips when already sent for the ISO week or expired past Resend's
 * idempotency window; persists the exact first payload per ISO week so
 * retries replay byte-identical requests. An empty score log still sends,
 * as an alert. Pass `force: true` to bypass weekly idempotency for ad-hoc
 * sends (a forced send writes no ledger row and no snapshot, and never
 * retries). A failed Resend send schedules up to MAX_SEND_ATTEMPTS - 1
 * retries, SEND_RETRY_DELAY_MS apart.
 */
export const sendWeeklyAlertQualityReadout = internalAction({
  args: {
    to: v.optional(v.string()),
    force: v.optional(v.boolean()),
    attempt: v.optional(v.number()),
    /** Set only by scheduled retries, so one that crosses midnight Sunday stays in its own week. */
    weekKey: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    sent: boolean;
    reason?: "already_sent" | "retry_window_expired" | "no_api_key" | "no_redis" | "suppressed";
    resendId?: string | null;
    subject?: string;
    readout?: AlertQualityReadout;
  }> => {
    const now = Date.now();
    const weekKey = args.weekKey ?? isoWeekKey(now);

    const to = (args.to ?? ADMIN_EMAIL).trim();
    if (!to.includes("@")) {
      throw new Error("A valid recipient email address is required for the alert quality readout");
    }
    if (isReservedTestEmailDomain(to)) {
      throw new Error("Refusing to send alert quality readout to a reserved RFC 2606/6761 domain");
    }

    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[alertQuality/readout] RESEND_API_KEY not set; readout email not sent");
      return { sent: false, reason: "no_api_key" };
    }

    let payloadToSend: ReadoutEmailPayload | null = null;
    let readout: AlertQualityReadout | undefined;

    if (!args.force) {
      const existing = await ctx.runQuery(internal.alertQuality.readout.getWeeklyReadoutState, { weekKey });
      if (existing) {
        if (existing.status === "sent") {
          console.log(JSON.stringify({ event: "alert_quality_readout_skipped", reason: "already_sent", weekKey, at: now }));
          return { sent: false, reason: "already_sent" };
        }
        if (existing.status === "abandoned") {
          return { sent: false, reason: "retry_window_expired" };
        }
        if (now - existing.claimedAt > WEEKLY_READOUT_RETRY_MAX_AGE_MS || !existing.payload) {
          await ctx.runMutation(internal.alertQuality.readout.abandonExpiredWeeklyReadout, { weekKey, now });
          return { sent: false, reason: "retry_window_expired" };
        }
        payloadToSend = existing.payload;
      }
    }

    if (!payloadToSend) {
      const creds = redisCreds();
      if (!creds) {
        console.error("[alertQuality/readout] UPSTASH_REDIS_REST_URL / _TOKEN not set; readout email not sent");
        return { sent: false, reason: "no_redis" };
      }
      readout = await collectAlertQualityReadout(ctx, creds, now);
      const built = buildAlertQualityReadoutEmail(readout);
      const candidatePayload: ReadoutEmailPayload = {
        to,
        subject: built.subject,
        html: built.html,
        text: built.text,
      };

      if (!args.force) {
        const claim = await ctx.runMutation(internal.alertQuality.readout.claimWeeklyReadoutPayload, {
          weekKey,
          now,
          payload: candidatePayload,
          snapshot: snapshotOf(readout.stats, readout.truncated || readout.malformedRows > 0),
        });
        if (claim.outcome !== "send") {
          return { sent: false, reason: claim.outcome, readout };
        }
        payloadToSend = claim.payload;
      } else {
        payloadToSend = candidatePayload;
      }
    }

    let result: Awaited<ReturnType<typeof sendResendEmail>>;
    try {
      result = await sendResendEmail(ctx, {
        apiKey,
        from: READOUT_FROM,
        to: payloadToSend.to,
        subject: payloadToSend.subject,
        html: payloadToSend.html,
        text: payloadToSend.text,
        replyTo: null,
        purpose: "transactional",
        idempotencyKey: args.force ? undefined : `alert-quality-readout/${weekKey}`,
      });
    } catch (err) {
      const status = err instanceof ResendSendError ? err.status : "request error";
      // The cron runs weekly and next Monday has a new weekKey, so a failed
      // send must retry itself. The retry finds the pending ledger row and
      // replays its stored payload under the same idempotency key.
      const attempt = args.attempt ?? 1;
      if (!args.force && attempt < MAX_SEND_ATTEMPTS) {
        await ctx.scheduler.runAfter(SEND_RETRY_DELAY_MS, internal.alertQuality.readout.sendWeeklyAlertQualityReadout, {
          ...(args.to ? { to: args.to } : {}),
          attempt: attempt + 1,
          weekKey,
        });
      }
      throw new Error(`[alertQuality/readout] Resend failed (${status}, attempt ${attempt}/${MAX_SEND_ATTEMPTS})`);
    }

    if (!result.sent) {
      console.warn(`[alertQuality/readout] readout skipped: ${payloadToSend.to} is suppressed`);
      return { sent: false, reason: "suppressed", readout };
    }

    if (!args.force) {
      await ctx.runMutation(internal.alertQuality.readout.markWeeklyReadoutSent, {
        weekKey,
        now: Date.now(),
        resendId: result.id,
      });
    }

    console.log(
      JSON.stringify({
        event: "alert_quality_readout_sent",
        weekKey,
        resendId: result.id,
        reusedPayload: readout === undefined,
        ...(readout
          ? {
              dequeued: readout.stats.dequeued,
              deliveredAlerts: readout.stats.deliveredAlerts,
              staleDelivered: readout.stats.staleDelivered,
              lostEvents: readout.stats.lostEvents,
            }
          : {}),
      }),
    );

    return { sent: true, resendId: result.id, subject: payloadToSend.subject, readout };
  },
});
