import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalQuery } from "../_generated/server";
import { fetchClerkDailySignups } from "./adapters/clerk";
import { fetchSeoSnapshots, snapshotTuesdayFor } from "./adapters/gscSnapshot";
import { errorAdapterResult, okAdapterResult, toAdapterError } from "./adapters/index";
import { fetchInvestigationsShadowSnapshot } from "./adapters/investigationsShadow";
import { fetchPreclassifierWindow, fetchScoreLogWindow } from "./adapters/redisShadow";
import { fetchUmamiDailyEvents } from "./adapters/umami";
import type {
  ActivePayingSubscribersSummary,
  CheckoutSubscriptionsWindowSummary,
} from "./ledger";
import {
  CHECKOUT_AVAILABILITY_EVENTS,
  CHECKOUT_AVAILABILITY_PROPERTY_SPLITS,
  type CheckoutSessionsWindowSummary,
} from "./specs/checkoutAvailability";
import {
  LIVE_VIDEO_FAILURE_EVENTS,
  LIVE_VIDEO_FAILURE_JOINT_FILTERS,
  LIVE_VIDEO_FAILURE_PROPERTY_SPLITS,
} from "./specs/liveNewsBloombergHls";
import {
  CHECKOUT_FUNNEL_EVENTS,
  CHECKOUT_FUNNEL_PROPERTY_SPLITS,
} from "./specs/proCheckoutChooser";
import {
  READOUT_SPECS,
  REGISTERED_SPEC_IDS,
  getSpecById,
  toSpecMetadata,
} from "./specs/registry";
import { ESCAPE_EVENTS } from "./specs/signUpEscape";
import {
  ANALYST_USAGE_EVENTS,
  ANALYST_USAGE_PROPERTY_SPLITS,
} from "./specs/wmAnalystAdoption";
import { DIGEST_EXPERIMENT_ID, addUtcDays } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidCalendarIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === value;
}
export const CLOSED_METRIC_IDS = [
  "umami_daily_events",
  "clerk_daily_signups",
  "redis_score_log_window",
  "preclassifier_audit_days",
  "seo_weekly_snapshots",
  "investigations_shadow_status",
  "pro_checkout_funnel",
  "checkout_availability",
  "analyst_usage_window",
  "live_video_failures",
] as const;
export type ClosedMetricId = (typeof CLOSED_METRIC_IDS)[number];
// Leaves 5s of headroom below Edge's QUERY_METRIC_TIMEOUT_MS (20s).
export const INTERACTIVE_METRIC_BUDGET_MS = 15_000;
// Matches deployed SHADOW_LOG_TTL (7 days) in scripts/notification-relay.cjs.
export const SCORE_LOG_RETENTION_DAYS = 7;
export const PRECLASSIFIER_RETENTION_DAYS = 16;

export const listExperimentsWithLatest = internalQuery({
  args: {
    status: v.optional(v.union(v.literal("active"), v.literal("final"), v.literal("all"))),
    cadence: v.optional(v.union(v.literal("daily"), v.literal("weekly"), v.literal("all"))),
  },
  handler: async (ctx, args) => {
    const statusFilter = args.status ?? "all";
    const cadenceFilter = args.cadence ?? "all";

    const items = await Promise.all(
      READOUT_SPECS.map(async (spec) => {
        const recentRows = await ctx.db
          .query("readoutRuns")
          .withIndex("by_experiment_evaluatedAt", (q) => q.eq("experimentId", spec.id))
          .order("desc")
          .take(12);
        const latest = recentRows[0] ?? null;
        const finalDelivered = recentRows.find((r) => typeof r.finalDeliveredDate === "string") ?? null;
        const lifecycleStatus: "active" | "final" =
          spec.retireOnFinal && finalDelivered ? "final" : "active";

        return {
          spec: toSpecMetadata(spec),
          lifecycleStatus,
          finalDeliveredDate: finalDelivered?.finalDeliveredDate ?? null,
          latest: latest
            ? {
                period: latest.period,
                evaluatedAt: latest.evaluatedAt,
                verdict: latest.verdict ?? null,
                phase: latest.phase ?? null,
                needsAction: latest.needsAction ?? false,
                nextAction: latest.nextAction ?? null,
                cause: latest.cause ?? null,
              }
            : null,
        };
      }),
    );

    return items.filter((item) => {
      if (statusFilter !== "all" && item.lifecycleStatus !== statusFilter) return false;
      if (cadenceFilter !== "all" && item.spec.cadence.kind !== cadenceFilter) return false;
      return true;
    });
  },
});

export const getReadoutByPeriod = internalQuery({
  args: {
    experimentId: v.string(),
    period: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!REGISTERED_SPEC_IDS.has(args.experimentId)) {
      return { ok: false as const, error: "INVALID_EXPERIMENT_ID" as const };
    }
    const spec = getSpecById(args.experimentId)!;

    const row = args.period
      ? await ctx.db
          .query("readoutRuns")
          .withIndex("by_experiment_period", (q) =>
            q.eq("experimentId", args.experimentId).eq("period", args.period!),
          )
          .first()
      : await ctx.db
          .query("readoutRuns")
          .withIndex("by_experiment_evaluatedAt", (q) => q.eq("experimentId", args.experimentId))
          .order("desc")
          .first();

    return {
      ok: true as const,
      spec: toSpecMetadata(spec),
      readout: row
        ? {
            experimentId: row.experimentId,
            period: row.period,
            evaluatedAt: row.evaluatedAt,
            verdict: row.verdict ?? null,
            phase: row.phase ?? null,
            needsAction: row.needsAction ?? false,
            nextAction: row.nextAction ?? null,
            cause: row.cause ?? null,
            finalDeliveredDate: row.finalDeliveredDate ?? null,
            evaluation: row.evaluation ?? null,
            snapshot: row.snapshot ?? null,
          }
        : null,
    };
  },
});

export const getDigestForMcp = internalQuery({
  args: {
    date: v.optional(v.string()),
    includeHtml: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    if (args.date && !isValidCalendarIsoDate(args.date)) {
      return { ok: false as const, error: "INVALID_DATE" as const };
    }

    const row = args.date
      ? await ctx.db
          .query("readoutRuns")
          .withIndex("by_experiment_period", (q) =>
            q.eq("experimentId", DIGEST_EXPERIMENT_ID).eq("period", args.date!),
          )
          .first()
      : await ctx.db
          .query("readoutRuns")
          .withIndex("by_experiment_evaluatedAt", (q) =>
            q.eq("experimentId", DIGEST_EXPERIMENT_ID),
          )
          .order("desc")
          .filter((q) => q.eq(q.field("status"), "sent"))
          .first();

    if (!row) {
      return { ok: true as const, digest: null };
    }

    return {
      ok: true as const,
      digest: {
        date: row.period,
        status: row.status ?? null,
        evaluatedAt: row.evaluatedAt,
        sentAt: row.sentAt ?? null,
        resendId: row.resendId ?? null,
        previousResendId: row.previousResendId ?? null,
        sendCount: row.sendCount ?? 0,
        subject: row.payload?.subject ?? row.renderedData?.subject ?? null,
        text: row.payload?.text ?? null,
        ...(args.includeHtml ? { html: row.payload?.html ?? null } : {}),
        blobsPrunedAt: row.blobsPrunedAt ?? null,
        renderedData: row.renderedData ?? null,
      },
    };
  },
});

export function validateClosedMetricArgs(args: {
  metric: string;
  startDate?: string;
  endDate?: string;
  snapshotDate?: string;
}): { ok: true; days: number } | { ok: false; error: string } {
  if (!(CLOSED_METRIC_IDS as readonly string[]).includes(args.metric)) {
    return { ok: false, error: `Unsupported metric "${args.metric}"` };
  }

  if (args.metric === "seo_weekly_snapshots") {
    if (args.startDate !== undefined || args.endDate !== undefined) {
      return { ok: false, error: "startDate/endDate are not supported for seo_weekly_snapshots (use snapshotDate)" };
    }
    if (args.snapshotDate && !isValidCalendarIsoDate(args.snapshotDate)) {
      return { ok: false, error: "snapshotDate must be a valid calendar YYYY-MM-DD date" };
    }
    return { ok: true, days: 1 };
  }

  if (args.metric === "investigations_shadow_status") {
    if (args.startDate !== undefined || args.endDate !== undefined || args.snapshotDate !== undefined) {
      return {
        ok: false,
        error: "startDate, endDate, and snapshotDate are not supported for investigations_shadow_status",
      };
    }
    return { ok: true, days: 1 };
  }

  if (args.snapshotDate !== undefined) {
    return { ok: false, error: `snapshotDate is only supported for seo_weekly_snapshots, not ${args.metric}` };
  }
  if (!args.startDate || !args.endDate) {
    return { ok: false, error: "startDate and endDate (YYYY-MM-DD) are required" };
  }
  if (!isValidCalendarIsoDate(args.startDate) || !isValidCalendarIsoDate(args.endDate)) {
    return { ok: false, error: "startDate and endDate must be valid calendar YYYY-MM-DD dates" };
  }
  const startMs = Date.parse(`${args.startDate}T00:00:00Z`);
  const endMs = Date.parse(`${args.endDate}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return { ok: false, error: "endDate must be on or after startDate" };
  }
  const days = Math.floor((endMs - startMs) / DAY_MS) + 1;
  const maxDays =
    args.metric === "umami_daily_events" ||
    args.metric === "clerk_daily_signups" ||
    args.metric === "pro_checkout_funnel" ||
    args.metric === "checkout_availability" ||
    args.metric === "analyst_usage_window" ||
    args.metric === "live_video_failures"
      ? 7
      : args.metric === "redis_score_log_window"
        ? SCORE_LOG_RETENTION_DAYS
        : args.metric === "preclassifier_audit_days"
          ? PRECLASSIFIER_RETENTION_DAYS
          : 31;
  if (days > maxDays) {
    return { ok: false, error: `Date span ${days}d exceeds ${maxDays}d cap for ${args.metric}` };
  }
  return { ok: true, days };
}

function wrapMetricAdapterResult<T>(
  metric: string,
  result: {
    error: { code: string; message: string; retryable: boolean } | null;
    value: T;
    coverage: { complete: boolean; partial: boolean; truncated: boolean; notes: string[] };
    freshness: { asOfMs: number | null; ageMs: number | null; stale: boolean };
    source: string;
  },
) {
  if (result.error) {
    return {
      ok: false as const,
      kind: "adapter_error" as const,
      error: result.error.code,
      message: result.error.message,
      metric,
      result,
    };
  }
  return { ok: true as const, metric, result };
}

export const runClosedMetricQuery = internalAction({
  args: {
    metric: v.string(),
    startDate: v.optional(v.string()),
    endDate: v.optional(v.string()),
    snapshotDate: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<Record<string, unknown>> => {
    const check = validateClosedMetricArgs(args);
    if (!check.ok) {
      return { ok: false as const, kind: "invalid_args" as const, error: check.error };
    }
    const now = Date.now();
    const budgetMs = INTERACTIVE_METRIC_BUDGET_MS;

    switch (args.metric as ClosedMetricId) {
      case "umami_daily_events": {
        const startMs = Date.parse(`${args.startDate!}T00:00:00Z`);
        const endMs = Date.parse(`${args.endDate!}T00:00:00Z`) + DAY_MS;
        const result = await fetchUmamiDailyEvents({
          windowStartMs: startMs,
          windowEndMs: endMs,
          eventNames: [ESCAPE_EVENTS.shown, ESCAPE_EVENTS.clicked, ESCAPE_EVENTS.completed],
          includeSurfaceSplit: true,
          budgetMs,
          now,
        });
        return wrapMetricAdapterResult(args.metric, result);
      }

      case "clerk_daily_signups": {
        const startMs = Date.parse(`${args.startDate!}T00:00:00Z`);
        const endMs = Date.parse(`${args.endDate!}T00:00:00Z`) + DAY_MS;
        const result = await fetchClerkDailySignups({
          windowStartMs: startMs,
          windowEndMs: endMs,
          budgetMs,
          now,
        });
        return wrapMetricAdapterResult(args.metric, result);
      }

      case "redis_score_log_window": {
        const startMs = Date.parse(`${args.startDate!}T00:00:00Z`);
        const endMs = Date.parse(`${args.endDate!}T00:00:00Z`) + DAY_MS;
        const result = await fetchScoreLogWindow({
          windowStartMs: startMs,
          windowEndMs: endMs,
          budgetMs,
          now,
        });
        if (!result.error && startMs < now - SCORE_LOG_RETENTION_DAYS * DAY_MS) {
          result.coverage = {
            ...result.coverage,
            complete: false,
            partial: true,
            notes: [
              ...result.coverage.notes,
              `Window starts before the ${SCORE_LOG_RETENTION_DAYS}-day shadow:score-log:v5 retention cutoff; older days may be pruned.`,
            ],
          };
        }
        return wrapMetricAdapterResult(args.metric, result);
      }

      case "preclassifier_audit_days": {
        const days: string[] = [];
        for (let i = 0; i < check.days; i++) {
          days.push(addUtcDays(args.startDate!, i));
        }
        const result = await fetchPreclassifierWindow({
          days,
          budgetMs,
          now,
        });
        if (!result.error && result.value) {
          const missingDays = days.filter((d) => result.value!.summariesByDay[d] == null);
          if (missingDays.length > 0) {
            result.coverage = {
              ...result.coverage,
              complete: false,
              partial: true,
              notes: [
                ...result.coverage.notes,
                `Missing preclassifier summary for ${missingDays.length} requested day(s): ${missingDays.join(", ")}`,
              ],
            };
          }
        }
        return wrapMetricAdapterResult(args.metric, result);
      }

      case "seo_weekly_snapshots": {
        const result = await fetchSeoSnapshots({
          snapshotDate: args.snapshotDate ?? snapshotTuesdayFor(now),
          budgetMs,
          now,
        });
        return wrapMetricAdapterResult(args.metric, result);
      }

      case "investigations_shadow_status": {
        const result = await fetchInvestigationsShadowSnapshot({
          runQuery: (ref, queryArgs) => ctx.runQuery(ref as never, queryArgs as never),
          budgetMs,
          now,
        });
        return wrapMetricAdapterResult(args.metric, result);
      }

      case "pro_checkout_funnel": {
        const startMs = Date.parse(`${args.startDate!}T00:00:00Z`);
        const endMs = Date.parse(`${args.endDate!}T00:00:00Z`) + DAY_MS;
        const [umami, subscriptionsResult] = await Promise.all([
          fetchUmamiDailyEvents({
            windowStartMs: startMs,
            windowEndMs: endMs,
            eventNames: CHECKOUT_FUNNEL_EVENTS,
            propertySplits: CHECKOUT_FUNNEL_PROPERTY_SPLITS,
            budgetMs,
            now,
          }),
          (
            ctx.runQuery(
              internal.readouts.ledger.collectCheckoutSubscriptionsWindow as never,
              { startMs, endMs } as never,
            ) as Promise<CheckoutSubscriptionsWindowSummary>
          )
            .then((val) =>
              okAdapterResult(
                "convex-table",
                val,
                { complete: !val.truncated, partial: val.truncated, truncated: val.truncated, notes: [] },
                { asOfMs: now, ageMs: 0, stale: false },
              ),
            )
            .catch((err) =>
              errorAdapterResult<CheckoutSubscriptionsWindowSummary>(
                "convex-table",
                toAdapterError(err, "convex-table"),
              ),
            ),
        ]);
        if (umami.error || !umami.value) {
          return wrapMetricAdapterResult(args.metric, umami);
        }
        if (subscriptionsResult.error || !subscriptionsResult.value) {
          return wrapMetricAdapterResult(args.metric, subscriptionsResult);
        }
        const subscriptions = subscriptionsResult.value;
        return wrapMetricAdapterResult(args.metric, {
          ...umami,
          coverage: {
            ...umami.coverage,
            complete: umami.coverage.complete && !subscriptions.truncated,
            partial: umami.coverage.partial || subscriptions.truncated,
            truncated: umami.coverage.truncated || subscriptions.truncated,
          },
          value: { umami: umami.value, subscriptions },
        });
      }

      case "analyst_usage_window": {
        const startMs = Date.parse(`${args.startDate!}T00:00:00Z`);
        const endMs = Date.parse(`${args.endDate!}T00:00:00Z`) + DAY_MS;
        const [umami, activePayingSubscribersResult] = await Promise.all([
          fetchUmamiDailyEvents({
            windowStartMs: startMs,
            windowEndMs: endMs,
            eventNames: ANALYST_USAGE_EVENTS,
            propertySplits: ANALYST_USAGE_PROPERTY_SPLITS,
            exactPaths: ["/dashboard"],
            budgetMs,
            now,
          }),
          (
            ctx.runQuery(
              internal.readouts.ledger.collectActivePayingSubscribersCount as never,
              { now } as never,
            ) as Promise<ActivePayingSubscribersSummary>
          )
            .then((val) =>
              okAdapterResult(
                "convex-table",
                val,
                { complete: !val.truncated, partial: val.truncated, truncated: val.truncated, notes: [] },
                { asOfMs: val.asOfMs, ageMs: 0, stale: false },
              ),
            )
            .catch((err) =>
              errorAdapterResult<ActivePayingSubscribersSummary>(
                "convex-table",
                toAdapterError(err, "convex-table"),
              ),
            ),
        ]);
        if (umami.error || !umami.value) {
          return wrapMetricAdapterResult(args.metric, umami);
        }
        if (activePayingSubscribersResult.error || !activePayingSubscribersResult.value) {
          return wrapMetricAdapterResult(args.metric, activePayingSubscribersResult);
        }
        const activePayingSubscribers = activePayingSubscribersResult.value;
        return wrapMetricAdapterResult(args.metric, {
          ...umami,
          coverage: {
            ...umami.coverage,
            complete: umami.coverage.complete && !activePayingSubscribers.truncated,
            partial: umami.coverage.partial || activePayingSubscribers.truncated,
            truncated: umami.coverage.truncated || activePayingSubscribers.truncated,
          },
          value: { umami: umami.value, activePayingSubscribers },
        });
      }

      case "checkout_availability": {
        const startMs = Date.parse(`${args.startDate!}T00:00:00Z`);
        const endMs = Date.parse(`${args.endDate!}T00:00:00Z`) + DAY_MS;
        const [umami, sessionsResult] = await Promise.all([
          fetchUmamiDailyEvents({
            windowStartMs: startMs,
            windowEndMs: endMs,
            eventNames: CHECKOUT_AVAILABILITY_EVENTS,
            propertySplits: CHECKOUT_AVAILABILITY_PROPERTY_SPLITS,
            budgetMs,
            now,
          }),
          (
            ctx.runQuery(
              internal.payments.checkoutSessionLog.countCheckoutSessions as never,
              { sinceMs: startMs, untilMs: endMs } as never,
            ) as Promise<CheckoutSessionsWindowSummary>
          )
            .then((val) =>
              okAdapterResult(
                "convex-table",
                val,
                { complete: !val.truncated, partial: val.truncated, truncated: val.truncated, notes: [] },
                { asOfMs: now, ageMs: 0, stale: false },
              ),
            )
            .catch((err) =>
              errorAdapterResult<CheckoutSessionsWindowSummary>(
                "convex-table",
                toAdapterError(err, "convex-table"),
              ),
            ),
        ]);
        if (umami.error || !umami.value) {
          return wrapMetricAdapterResult(args.metric, umami);
        }
        if (sessionsResult.error || !sessionsResult.value) {
          return wrapMetricAdapterResult(args.metric, sessionsResult);
        }
        const sessions = sessionsResult.value;
        return wrapMetricAdapterResult(args.metric, {
          ...umami,
          coverage: {
            ...umami.coverage,
            complete: umami.coverage.complete && !sessions.truncated,
            partial: umami.coverage.partial || sessions.truncated,
            truncated: umami.coverage.truncated || sessions.truncated,
          },
          value: { umami: umami.value, sessions },
        });
      }

      case "live_video_failures": {
        const startMs = Date.parse(`${args.startDate!}T00:00:00Z`);
        const endMs = Date.parse(`${args.endDate!}T00:00:00Z`) + DAY_MS;
        const result = await fetchUmamiDailyEvents({
          windowStartMs: startMs,
          windowEndMs: endMs,
          eventNames: LIVE_VIDEO_FAILURE_EVENTS,
          propertySplits: LIVE_VIDEO_FAILURE_PROPERTY_SPLITS,
          jointPropertyFilters: LIVE_VIDEO_FAILURE_JOINT_FILTERS,
          exactPaths: ["/dashboard"],
          budgetMs,
          now,
        });
        return wrapMetricAdapterResult(args.metric, result);
      }
    }
  },
});
