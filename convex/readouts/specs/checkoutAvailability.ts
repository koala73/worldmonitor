import {
  CHECKOUT_UNAVAILABLE_EVENT,
  CHECKOUT_UNAVAILABLE_REASONS,
} from "../../../shared/checkout-unavailable-telemetry";
import { internal } from "../../_generated/api";
import { errorAdapterResult, okAdapterResult, toAdapterError } from "../adapters/index";
import { type UmamiEventsSnapshot, fetchUmamiDailyEvents } from "../adapters/umami";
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

const DAY_MS = 24 * 60 * 60 * 1000;

export const CHECKOUT_AVAILABILITY_WINDOW_DAYS = 1;

/** Red guardrail triggers at >=5 client-observed unavailable errors in 24h OR >=10% of starts (min 10 starts). */
export const CHECKOUT_UNAVAILABLE_RED_COUNT = 5;
export const CHECKOUT_UNAVAILABLE_RED_RATE_PCT = 10;
export const CHECKOUT_UNAVAILABLE_MIN_STARTS_FOR_RATE = 10;
/** Red guardrail also fires if >=10 starts occurred in 24h with 0 server-side Dodo sessions created. */
export const CHECKOUT_ZERO_SESSIONS_MIN_STARTS = 10;

export const CHECKOUT_AVAILABILITY_EVENTS = [
  "checkout-start",
  CHECKOUT_UNAVAILABLE_EVENT,
] as const;

export const CHECKOUT_AVAILABILITY_PROPERTY_SPLITS = [
  { event: "checkout-start", propertyName: "surface" },
  { event: CHECKOUT_UNAVAILABLE_EVENT, propertyName: "surface" },
  { event: CHECKOUT_UNAVAILABLE_EVENT, propertyName: "reason" },
] as const;

export interface CheckoutSessionsWindowSummary {
  sessions: number;
  accounts: number;
  signedInSessions: number;
  signedInAccounts: number;
  truncated: boolean;
}

function fmtPct(num: number, denom: number): string {
  if (denom <= 0) return "n/a";
  return `${((num / denom) * 100).toFixed(1)}%`;
}

function formatReasonBreakdown(reasonCounts: Record<string, number>): string {
  const ordered: Array<[string, number]> = [];
  const seen = new Set<string>();
  for (const reason of CHECKOUT_UNAVAILABLE_REASONS) {
    const count = reasonCounts[reason] ?? 0;
    if (count > 0) {
      ordered.push([reason, count]);
      seen.add(reason);
    }
  }
  for (const [key, count] of Object.entries(reasonCounts)) {
    if (!seen.has(key) && count > 0) {
      ordered.push([key, count]);
    }
  }
  ordered.sort((a, b) => b[1] - a[1]);
  if (ordered.length === 0) return "none";
  return ordered.map(([k, v]) => `${k}=${v}`).join(" · ");
}

export function evaluateCheckoutAvailability(
  umamiResult: AdapterResult<UmamiEventsSnapshot>,
  sessionsResult: AdapterResult<CheckoutSessionsWindowSummary>,
  opts: { period: string; now: number },
): SpecEvaluation {
  const umamiOk = umamiResult.error === null && umamiResult.value !== null;
  const sessionsOk = sessionsResult.error === null && sessionsResult.value !== null;

  if (!umamiOk || !sessionsOk) {
    const failedSources = [!umamiOk ? "umami" : null, !sessionsOk ? "convex-table" : null]
      .filter(Boolean)
      .join(", ");
    const errParts = [
      !umamiOk ? (umamiResult.error?.message ?? "umami failed") : null,
      !sessionsOk ? (sessionsResult.error?.message ?? "checkout sessions query failed") : null,
    ].filter(Boolean);
    return {
      experimentId: "checkout-availability",
      period: opts.period,
      evaluatedAt: opts.now,
      verdict: "BROKEN",
      phase: "running",
      needsAction: true,
      nextAction: `Investigate failed checkout availability readout source (${failedSources})`,
      cause: errParts.join("; "),
      primaryLabel: "Checkout unavailable errors (24h)",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: `BROKEN (${failedSources})`,
      windowProgress: "rolling 24h (ongoing)",
      guardrails: [
        {
          id: "umami_source",
          label: "Umami checkout-unavailable read",
          severity: "red",
          triggered: !umamiOk,
          summary: umamiOk ? "ok" : (umamiResult.error?.message ?? "umami failed"),
        },
        {
          id: "convex_sessions",
          label: "Convex checkoutSessionEvents read",
          severity: "red",
          triggered: !sessionsOk,
          summary: sessionsOk ? "ok" : (sessionsResult.error?.message ?? "checkout sessions query failed"),
        },
      ],
      detailSlots: [
        {
          kind: "alert_card",
          label: "Checkout availability readout source failed",
          severity: "red",
          lines: errParts as string[],
        },
      ],
      immediateAlerts: [],
    };
  }

  const umami = umamiResult.value!;
  const sessions = sessionsResult.value!;
  const totals = umami.totals;
  const props = umami.totalsByProperty ?? {};

  const totalStarts = totals["checkout-start"] ?? 0;
  const startSurface = props["checkout-start"]?.surface ?? {};
  const startsProPage = startSurface["pro-page"] ?? umami.totalsBySurface["checkout-start"]?.proPage ?? 0;
  const startsProResume = startSurface["pro-resume"] ?? 0;
  const startsDashboard = startSurface.dashboard ?? umami.totalsBySurface["checkout-start"]?.dashboard ?? 0;
  const startsDashboardResume = startSurface["dashboard-resume"] ?? 0;

  const unavailableTotal = totals[CHECKOUT_UNAVAILABLE_EVENT] ?? 0;
  const unavailSurface = props[CHECKOUT_UNAVAILABLE_EVENT]?.surface ?? {};
  const unavailProPage = unavailSurface["pro-page"] ?? umami.totalsBySurface[CHECKOUT_UNAVAILABLE_EVENT]?.proPage ?? 0;
  const unavailDashboard = unavailSurface.dashboard ?? umami.totalsBySurface[CHECKOUT_UNAVAILABLE_EVENT]?.dashboard ?? 0;
  const unavailOtherSurface = Math.max(0, unavailableTotal - unavailProPage - unavailDashboard);
  const unavailReasons = props[CHECKOUT_UNAVAILABLE_EVENT]?.reason ?? {};
  const reasonBreakdown = formatReasonBreakdown(unavailReasons);

  const unavailableRatePct = totalStarts > 0 ? (unavailableTotal / totalStarts) * 100 : null;
  const anyUnavailable = unavailableTotal > 0;
  const elevatedUnavailable =
    unavailableTotal >= CHECKOUT_UNAVAILABLE_RED_COUNT ||
    (totalStarts >= CHECKOUT_UNAVAILABLE_MIN_STARTS_FOR_RATE &&
      unavailableRatePct !== null &&
      unavailableRatePct >= CHECKOUT_UNAVAILABLE_RED_RATE_PCT);
  const zeroSessionsWithStarts =
    totalStarts >= CHECKOUT_ZERO_SESSIONS_MIN_STARTS && sessions.sessions === 0;

  const guardrails: GuardrailResult[] = [
    {
      id: "checkout_unavailable_elevated",
      label: "Elevated checkout-unavailable errors (24h)",
      severity: "red",
      triggered: elevatedUnavailable,
      summary:
        unavailableTotal === 0
          ? "0 checkout-unavailable errors in last 24h"
          : `${unavailableTotal} errors (${fmtPct(unavailableTotal, totalStarts)} of ${totalStarts} starts) · pro=${unavailProPage}, dashboard=${unavailDashboard} · ${reasonBreakdown}`,
    },
    {
      id: "checkout_unavailable_any",
      label: "Any buyer shown checkout-unavailable error (24h)",
      severity: "amber",
      triggered: anyUnavailable && !elevatedUnavailable,
      summary:
        unavailableTotal === 0
          ? "0 buyers hit checkout-unavailable in last 24h"
          : `${unavailableTotal} error${unavailableTotal === 1 ? "" : "s"} (${reasonBreakdown}) — check Sentry kind=checkout_request_failed`,
    },
    {
      id: "zero_sessions_with_starts",
      label: "Checkout starts without server Dodo sessions",
      severity: "red",
      triggered: zeroSessionsWithStarts,
      summary: `${sessions.sessions} Dodo sessions (${sessions.accounts} accounts) vs ${totalStarts} checkout-start events`,
    },
  ];

  // Never send out-of-band immediate owner emails from unauthenticated
  // client-reported Umami counters alone; surface all checkout-unavailable
  // errors prominently in the daily readout digest's Needs You section.
  const immediateAlerts: ImmediateAlertTrigger[] = [];

  let verdict: ReadoutVerdict;
  let needsAction = false;
  let nextAction: string | undefined;
  let cause: string;

  if (zeroSessionsWithStarts) {
    verdict = "KILL";
    needsAction = true;
    cause = `${totalStarts} checkout-start events in 24h produced 0 server Dodo sessions (${unavailableTotal} client unavailable errors: ${reasonBreakdown})`;
    nextAction =
      "Check /api/create-checkout on www & api hosts, Sentry (kind=checkout_request_failed), and Convex /relay/create-checkout immediately";
  } else if (elevatedUnavailable) {
    verdict = "KILL";
    needsAction = true;
    cause = `${unavailableTotal} checkout-unavailable errors in 24h (${fmtPct(unavailableTotal, totalStarts)} of ${totalStarts} starts · pro=${unavailProPage}, dashboard=${unavailDashboard} · ${reasonBreakdown}) · ${sessions.sessions} Dodo sessions`;
    nextAction =
      "Inspect Sentry (kind=checkout_request_failed, cfRay/responseHost) and Vercel edge logs for /api/create-checkout";
  } else if (anyUnavailable) {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = `${unavailableTotal} checkout-unavailable error${unavailableTotal === 1 ? "" : "s"} in 24h (pro=${unavailProPage}, dashboard=${unavailDashboard} · ${reasonBreakdown}) · ${sessions.sessions} Dodo sessions`;
    nextAction =
      "Corroborate checkout-unavailable error in Sentry (kind=checkout_request_failed) and Umami session details";
  } else {
    verdict = "PASS";
    needsAction = false;
    cause = `0 checkout-unavailable errors in last 24h (${totalStarts} starts, ${sessions.sessions} server Dodo sessions across ${sessions.accounts} accounts)`;
  }

  const primaryValue = `${unavailableTotal} error${unavailableTotal === 1 ? "" : "s"} (${sessions.sessions} sessions)`;

  const surfaceSummary =
    `pro-page=${unavailProPage} · dashboard=${unavailDashboard}` +
    (unavailOtherSurface > 0 ? ` · other=${unavailOtherSurface}` : "");

  const detailSlots: DetailSlot[] = [
    {
      kind: "facts",
      title: "Checkout availability & client errors (last 24h)",
      accent: verdict === "PASS" ? "green" : verdict === "KILL" ? "red" : "amber",
      rows: [
        {
          label: "checkout-unavailable",
          value: `${unavailableTotal} (${fmtPct(unavailableTotal, totalStarts)} of starts)`,
        },
        {
          label: "By surface",
          value: surfaceSummary,
        },
        {
          label: "By reason",
          value: reasonBreakdown,
        },
        {
          label: "checkout-start",
          value:
            `total=${totalStarts} (pro-page=${startsProPage} · pro-resume=${startsProResume} · dashboard=${startsDashboard}` +
            (startsDashboardResume > 0 ? ` · dashboard-resume=${startsDashboardResume}` : "") +
            ")",
        },
        {
          label: "Server Dodo sessions",
          value: `${sessions.sessions} sessions (${sessions.accounts} accounts · signed-in=${sessions.signedInSessions})`,
        },
      ],
      note: sessions.truncated ? "checkoutSessionEvents scan hit bounded cap." : undefined,
    },
  ];

  return {
    experimentId: "checkout-availability",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase: "running",
    needsAction,
    nextAction,
    cause,
    primaryLabel: "Checkout unavailable errors (24h)",
    primaryValue,
    primaryNumeric: unavailableTotal,
    vsPassKill: `0 errors (24h) · red >=${CHECKOUT_UNAVAILABLE_RED_COUNT} or >=${CHECKOUT_UNAVAILABLE_RED_RATE_PCT}%`,
    windowProgress: "rolling 24h (ongoing)",
    guardrails,
    snapshot: {
      unavailableTotal,
      unavailProPage,
      unavailDashboard,
      unavailReasons,
      totalStarts,
      sessions: sessions.sessions,
      accounts: sessions.accounts,
    },
    detailSlots,
    immediateAlerts,
  };
}

export const checkoutAvailabilitySpec: ReadoutSpecDefinition = {
  id: "checkout-availability",
  title: "Checkout availability & unavailable errors",
  linkedIssue: null,
  hypothesis:
    "Every checkout-unavailable error shown to a buyer on /pro or the dashboard is tracked and surfaced daily alongside server-side Dodo session creation so broken checkout paths never go unnoticed.",
  primaryMetric: {
    id: "checkout_unavailable_24h",
    label: "Checkout unavailable errors (24h)",
    unit: "count",
  },
  guardrails: [
    { id: "checkout_unavailable_elevated", label: "Elevated checkout-unavailable errors (24h)", severity: "red" },
    { id: "checkout_unavailable_any", label: "Any buyer shown checkout-unavailable error (24h)", severity: "amber" },
    { id: "zero_sessions_with_starts", label: "Checkout starts without server Dodo sessions", severity: "red" },
  ],
  passLine: "0 checkout-unavailable errors in 24h with healthy server Dodo session creation",
  killLine: ">=5 checkout-unavailable errors, >=10% failure rate (n>=10 starts), or 0 Dodo sessions on >=10 starts",
  window: { kind: "rolling", days: CHECKOUT_AVAILABILITY_WINDOW_DAYS },
  retireOnFinal: false,
  frozenBaseline: "Day-over-day ledger snapshot",
  minimumSample: "24h rolling window (continuous)",
  dataSources: ["umami", "convex-table"],
  cadence: { kind: "daily" },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const windowEndMs = ctx.now;
    const windowStartMs = windowEndMs - CHECKOUT_AVAILABILITY_WINDOW_DAYS * DAY_MS;

    const umamiPromise = fetchUmamiDailyEvents({
      windowStartMs,
      windowEndMs,
      eventNames: CHECKOUT_AVAILABILITY_EVENTS,
      propertySplits: CHECKOUT_AVAILABILITY_PROPERTY_SPLITS,
      username: ctx.env?.UMAMI_API_USERNAME,
      password: ctx.env?.UMAMI_API_PASSWORD,
      fetchImpl: ctx.fetchImpl,
      budgetMs: Math.min(ctx.budgetMs, 90_000),
      now: ctx.now,
    });

    const sessionsPromise: Promise<AdapterResult<CheckoutSessionsWindowSummary>> = ctx.runQuery
      ? (ctx.runQuery(internal.payments.checkoutSessionLog.countCheckoutSessions, {
          sinceMs: windowStartMs,
          untilMs: windowEndMs,
        }) as Promise<CheckoutSessionsWindowSummary>)
          .then((val) =>
            okAdapterResult(
              "convex-table",
              val,
              { complete: !val.truncated, partial: val.truncated, truncated: val.truncated, notes: [] },
              { asOfMs: ctx.now, ageMs: 0, stale: false },
            ),
          )
          .catch((err) => errorAdapterResult("convex-table", toAdapterError(err, "convex-table")))
      : Promise.resolve(
          errorAdapterResult("convex-table", {
            code: "missing_query_runner",
            message: "runQuery not provided",
            retryable: false,
          }),
        );

    const [umamiResult, sessionsResult] = await Promise.all([umamiPromise, sessionsPromise]);
    return evaluateCheckoutAvailability(umamiResult, sessionsResult, { period: ctx.period, now: ctx.now });
  },
};
