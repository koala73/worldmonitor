import {
  AUTH_FORM_DELAYED_EVENT,
  AUTH_FORM_PERSISTENT_EVENT,
  AUTH_FORM_RECOVERED_EVENT,
  AUTH_UNAVAILABLE_EVENT,
  AUTH_UNAVAILABLE_REASONS,
  CHECKOUT_ENTITLEMENT_TIMEOUT_EVENT,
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
/** Red guardrail for interactive Clerk sign-in/sign-up failures across /pro and dashboard. */
export const AUTH_UNAVAILABLE_RED_COUNT = 5;
/** Red guardrail when paid buyers return from Dodo and fail to unlock within 30s. */
export const CHECKOUT_ENTITLEMENT_TIMEOUT_RED_COUNT = 3;
/** Amber spike guardrail for Dodo payment declines/failures returned to the dashboard. */
export const CHECKOUT_FAILED_SPIKE_MIN_COUNT = 10;
export const CHECKOUT_FAILED_SPIKE_RATE_PCT = 40;
export const CHECKOUT_FAILED_SPIKE_MIN_SESSIONS = 10;

export const CHECKOUT_AVAILABILITY_EVENTS = [
  "checkout-start",
  "checkout-handoff",
  "checkout-hosted-return",
  "checkout-cancel-return",
  "checkout-active-subscription",
  "checkout-payment-pending",
  CHECKOUT_UNAVAILABLE_EVENT,
  AUTH_UNAVAILABLE_EVENT,
  AUTH_FORM_DELAYED_EVENT,
  AUTH_FORM_RECOVERED_EVENT,
  AUTH_FORM_PERSISTENT_EVENT,
  "checkout-failed",
  CHECKOUT_ENTITLEMENT_TIMEOUT_EVENT,
] as const;

export const CHECKOUT_AVAILABILITY_PROPERTY_SPLITS = [
  { event: "checkout-start", propertyName: "surface" },
  { event: CHECKOUT_UNAVAILABLE_EVENT, propertyName: "surface" },
  { event: CHECKOUT_UNAVAILABLE_EVENT, propertyName: "reason" },
  { event: AUTH_UNAVAILABLE_EVENT, propertyName: "surface" },
  { event: AUTH_UNAVAILABLE_EVENT, propertyName: "reason" },
  { event: "checkout-failed", propertyName: "status" },
] as const;

interface PlanCounts {
  accounts: number;
  attempted: number;
  paid: number;
}

function formatPlanCounts({ accounts, attempted, paid }: PlanCounts): string {
  return `${accounts} / ${attempted} / ${paid}`;
}

export interface CheckoutSessionsWindowSummary {
  sessions: number;
  accounts: number;
  signedInSessions: number;
  signedInAccounts: number;
  proMonthly: PlanCounts;
  proAnnual: PlanCounts;
  apiStarterMonthly: PlanCounts;
  attemptedSessions: number;
  attemptedAccounts: number;
  succeededSessions: number;
  succeededAccounts: number;
  truncated: boolean;
}

function fmtPct(num: number, denom: number): string {
  if (denom <= 0) return "n/a";
  return `${((num / denom) * 100).toFixed(1)}%`;
}

function formatBreakdown(
  counts: Record<string, number>,
  knownOrder: readonly string[],
): string {
  const ordered: Array<[string, number]> = [];
  const seen = new Set<string>();
  for (const key of knownOrder) {
    const count = counts[key] ?? 0;
    if (count > 0) {
      ordered.push([key, count]);
      seen.add(key);
    }
  }
  for (const [key, count] of Object.entries(counts)) {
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
  const activeSubscriptionBlocks = totals["checkout-active-subscription"] ?? 0;
  const pendingPaymentBlocks = totals["checkout-payment-pending"] ?? 0;
  const unavailSurface = props[CHECKOUT_UNAVAILABLE_EVENT]?.surface ?? {};
  const unavailProPage = unavailSurface["pro-page"] ?? umami.totalsBySurface[CHECKOUT_UNAVAILABLE_EVENT]?.proPage ?? 0;
  const unavailDashboard = unavailSurface.dashboard ?? umami.totalsBySurface[CHECKOUT_UNAVAILABLE_EVENT]?.dashboard ?? 0;
  const unavailOtherSurface = Math.max(0, unavailableTotal - unavailProPage - unavailDashboard);
  const unavailReasons = props[CHECKOUT_UNAVAILABLE_EVENT]?.reason ?? {};
  const reasonBreakdown = formatBreakdown(unavailReasons, CHECKOUT_UNAVAILABLE_REASONS);

  const authUnavailableTotal = totals[AUTH_UNAVAILABLE_EVENT] ?? 0;
  // Checks can end early or cross the window boundary. Count each event independently.
  // Persistent failures already emit auth-unavailable for the alert thresholds.
  const authFormDelayed = totals[AUTH_FORM_DELAYED_EVENT] ?? 0;
  const authFormRecovered = totals[AUTH_FORM_RECOVERED_EVENT] ?? 0;
  const authFormPersistent = totals[AUTH_FORM_PERSISTENT_EVENT] ?? 0;
  const authSurface = props[AUTH_UNAVAILABLE_EVENT]?.surface ?? {};
  const authProPage = authSurface["pro-page"] ?? 0;
  const authProNav = authSurface["pro-nav"] ?? 0;
  const authDashboard = authSurface.dashboard ?? 0;
  const authReasons = props[AUTH_UNAVAILABLE_EVENT]?.reason ?? {};
  const authSiteDataBlocked = authReasons.site_data_blocked ?? 0;
  // User-browser cookie/storage blocks (`site_data_blocked`) are environmental
  // browser settings rather than a Clerk/site outage — keep them visible in the
  // facts row and snapshot without tripping the amber/red auth-outage guardrails.
  const actionableAuthUnavailable = Math.max(0, authUnavailableTotal - authSiteDataBlocked);
  const authReasonBreakdown = formatBreakdown(authReasons, AUTH_UNAVAILABLE_REASONS);

  const checkoutFailedTotal = totals["checkout-failed"] ?? 0;
  const checkoutFailedStatuses = props["checkout-failed"]?.status ?? {};
  const checkoutDeclinedTotal =
    (checkoutFailedStatuses.failed ?? 0) + (checkoutFailedStatuses.declined ?? 0);
  const checkoutCancelledTotal =
    (checkoutFailedStatuses.cancelled ?? 0) + (checkoutFailedStatuses.canceled ?? 0);
  const checkoutFailedBreakdown = formatBreakdown(checkoutFailedStatuses, [
    "failed",
    "declined",
    "cancelled",
    "canceled",
    "other",
  ]);
  const entitlementTimeoutTotal = totals[CHECKOUT_ENTITLEMENT_TIMEOUT_EVENT] ?? 0;

  const unavailableRatePct = totalStarts > 0 ? (unavailableTotal / totalStarts) * 100 : null;
  const anyUnavailable = unavailableTotal > 0;
  const elevatedUnavailable =
    unavailableTotal >= CHECKOUT_UNAVAILABLE_RED_COUNT ||
    (totalStarts >= CHECKOUT_UNAVAILABLE_MIN_STARTS_FOR_RATE &&
      unavailableRatePct !== null &&
      unavailableRatePct >= CHECKOUT_UNAVAILABLE_RED_RATE_PCT);
  // Aggregate blocks can explain starts, but cannot prove which ones they match.
  const expectedBlocks = activeSubscriptionBlocks + pendingPaymentBlocks;
  const noSessions = totalStarts >= CHECKOUT_ZERO_SESSIONS_MIN_STARTS && sessions.sessions === 0;
  const zeroSessionsWithStarts = noSessions && totalStarts - expectedBlocks >= CHECKOUT_ZERO_SESSIONS_MIN_STARTS;
  const anyAuthUnavailable = actionableAuthUnavailable > 0;
  const elevatedAuthUnavailable = actionableAuthUnavailable >= AUTH_UNAVAILABLE_RED_COUNT;
  const anyEntitlementTimeout = entitlementTimeoutTotal > 0;
  const elevatedEntitlementTimeout =
    entitlementTimeoutTotal >= CHECKOUT_ENTITLEMENT_TIMEOUT_RED_COUNT;
  // Exclude voluntary buyer cancellations (`cancelled` / `canceled`) from the
  // payment-decline spike guardrail so cancellations never page as issuer/fraud failures.
  // Also treat the rate as incomplete when the session scan hit its bounded cap
  // (`sessions.truncated`), since a truncated denominator would overstate the rate.
  const checkoutDeclinedRatePct =
    !sessions.truncated && sessions.sessions > 0
      ? (checkoutDeclinedTotal / sessions.sessions) * 100
      : null;
  const elevatedCheckoutFailed =
    checkoutDeclinedTotal >= CHECKOUT_FAILED_SPIKE_MIN_COUNT &&
    sessions.sessions >= CHECKOUT_FAILED_SPIKE_MIN_SESSIONS &&
    checkoutDeclinedRatePct !== null &&
    checkoutDeclinedRatePct >= CHECKOUT_FAILED_SPIKE_RATE_PCT;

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
      summary: `${sessions.sessions} Dodo sessions (${sessions.accounts} accounts) vs ${totalStarts} checkout-start events (${expectedBlocks} expected blocks)`,
    },
    {
      id: "zero_sessions_with_expected_blocks",
      label: "Checkout starts without server Dodo sessions (expected blocks present)",
      severity: "amber",
      triggered: noSessions && !zeroSessionsWithStarts,
      summary: `${sessions.sessions} Dodo sessions (${sessions.accounts} accounts) vs ${totalStarts} checkout-start events (${expectedBlocks} expected blocks — cannot match per attempt)`,
    },
    {
      id: "auth_unavailable_elevated",
      label: "Elevated sign-in / sign-up failures (24h)",
      severity: "red",
      triggered: elevatedAuthUnavailable,
      summary:
        actionableAuthUnavailable === 0
          ? authSiteDataBlocked > 0
            ? `0 actionable auth failures (${authSiteDataBlocked} site_data_blocked)`
            : "0 auth-unavailable failures in last 24h"
          : `${actionableAuthUnavailable} actionable auth failures (pro-page=${authProPage}, pro-nav=${authProNav}, dashboard=${authDashboard} · ${authReasonBreakdown})`,
    },
    {
      id: "auth_unavailable_any",
      label: "Any sign-in / sign-up failure (24h)",
      severity: "amber",
      triggered: anyAuthUnavailable && !elevatedAuthUnavailable,
      summary:
        actionableAuthUnavailable === 0
          ? authSiteDataBlocked > 0
            ? `0 actionable auth failures (${authSiteDataBlocked} site_data_blocked)`
            : "0 auth-unavailable failures in last 24h"
          : `${actionableAuthUnavailable} actionable auth failure${actionableAuthUnavailable === 1 ? "" : "s"} (${authReasonBreakdown}) — check Sentry kind=auth_surface_failed`,
    },
    {
      id: "entitlement_timeout_elevated",
      label: "Elevated post-checkout Pro activation timeouts (24h)",
      severity: "red",
      triggered: elevatedEntitlementTimeout,
      summary:
        entitlementTimeoutTotal === 0
          ? "0 entitlement-activation timeouts in last 24h"
          : `${entitlementTimeoutTotal} paid returns timed out waiting for Pro unlock (>30s)`,
    },
    {
      id: "entitlement_timeout_any",
      label: "Any post-checkout Pro activation timeout (24h)",
      severity: "amber",
      triggered: anyEntitlementTimeout && !elevatedEntitlementTimeout,
      summary:
        entitlementTimeoutTotal === 0
          ? "0 entitlement-activation timeouts in last 24h"
          : `${entitlementTimeoutTotal} paid return${entitlementTimeoutTotal === 1 ? "" : "s"} timed out waiting for Pro unlock`,
    },
    {
      id: "checkout_failed_elevated",
      label: "Elevated Dodo payment declines/failures (24h)",
      severity: "amber",
      triggered: elevatedCheckoutFailed,
      summary:
        checkoutDeclinedTotal === 0
          ? checkoutCancelledTotal > 0
            ? `0 payment declines/failures (${checkoutCancelledTotal} cancelled)`
            : "0 Dodo payment declines/failures returned in last 24h"
          : sessions.truncated
            ? `${checkoutDeclinedTotal} payment declines/failures (rate incomplete: session scan truncated at ${sessions.sessions} · ${checkoutFailedBreakdown})`
            : `${checkoutDeclinedTotal} payment declines/failures (${fmtPct(checkoutDeclinedTotal, sessions.sessions)} of ${sessions.sessions} sessions · ${checkoutFailedBreakdown})`,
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
  } else if (elevatedAuthUnavailable) {
    verdict = "KILL";
    needsAction = true;
    cause = `${actionableAuthUnavailable} actionable sign-in/sign-up failures in 24h (pro-page=${authProPage}, pro-nav=${authProNav}, dashboard=${authDashboard} · ${authReasonBreakdown})`;
    nextAction =
      "Check clerk.worldmonitor.app UMD reachability and Sentry (kind=auth_surface_failed) immediately";
  } else if (elevatedEntitlementTimeout) {
    verdict = "KILL";
    needsAction = true;
    cause = `${entitlementTimeoutTotal} paid buyers timed out waiting for Pro unlock in 24h (${sessions.sessions} Dodo sessions)`;
    nextAction =
      "Inspect Dodo webhook delivery, Convex payments/webhooks logs, and Sentry (action=entitlement-timeout) immediately";
  } else if (anyUnavailable) {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = `${unavailableTotal} checkout-unavailable error${unavailableTotal === 1 ? "" : "s"} in 24h (pro=${unavailProPage}, dashboard=${unavailDashboard} · ${reasonBreakdown}) · ${sessions.sessions} Dodo sessions`;
    nextAction =
      "Corroborate checkout-unavailable error in Sentry (kind=checkout_request_failed) and Umami session details";
  } else if (anyAuthUnavailable) {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = `${actionableAuthUnavailable} actionable sign-in/sign-up failure${actionableAuthUnavailable === 1 ? "" : "s"} in 24h (${authReasonBreakdown})`;
    nextAction =
      "Corroborate auth-unavailable event in Sentry (kind=auth_surface_failed) and Clerk status";
  } else if (anyEntitlementTimeout) {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = `${entitlementTimeoutTotal} paid return${entitlementTimeoutTotal === 1 ? "" : "s"} timed out waiting for Pro unlock in 24h`;
    nextAction =
      "Check Dodo webhook latency and affected subscription activation in Convex";
  } else if (elevatedCheckoutFailed) {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = `${checkoutDeclinedTotal} Dodo payment declines/failures in 24h (${fmtPct(checkoutDeclinedTotal, sessions.sessions)} of ${sessions.sessions} sessions · ${checkoutFailedBreakdown})`;
    nextAction =
      "Inspect Dodo payment decline codes (3DS, issuer, fraud filter) in Dodo dashboard";
  } else if (noSessions) {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = `${totalStarts} checkout starts, ${expectedBlocks} expected blocks and no Dodo sessions. The counts cannot be matched per attempt.`;
    nextAction = "Check checkout responses for starts without a subscription or pending payment block.";
  } else {
    verdict = "PASS";
    needsAction = false;
    const siteDataNote = authSiteDataBlocked > 0 ? `; ${authSiteDataBlocked} site_data_blocked` : "";
    cause = `0 checkout-unavailable, 0 actionable auth-unavailable, and 0 entitlement-timeout errors in last 24h (${totalStarts} starts, ${sessions.sessions} server Dodo sessions across ${sessions.accounts} accounts${siteDataNote})`;
  }

  const primaryValue = `${unavailableTotal} error${unavailableTotal === 1 ? "" : "s"} (${sessions.sessions} sessions)`;

  const surfaceSummary =
    `pro-page=${unavailProPage} · dashboard=${unavailDashboard}` +
    (unavailOtherSurface > 0 ? ` · other=${unavailOtherSurface}` : "");

  const detailSlots: DetailSlot[] = [
    {
      kind: "facts",
      title: "Login, checkout & activation availability (last 24h)",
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
          label: "Expected checkout blocks",
          value: `Active subscription=${activeSubscriptionBlocks} · payment pending=${pendingPaymentBlocks}`,
        },
        {
          label: "auth-unavailable",
          value:
            authUnavailableTotal === 0
              ? "0"
              : `${authUnavailableTotal} (pro-page=${authProPage} · pro-nav=${authProNav} · dashboard=${authDashboard} · ${authReasonBreakdown})`,
        },
        {
          label: "Dashboard sign-in and signup forms",
          value: `Delayed=${authFormDelayed} · recovered=${authFormRecovered} · still unavailable=${authFormPersistent} (independent event counts)`,
        },
        {
          label: "checkout-failed (Dodo)",
          value:
            checkoutFailedTotal === 0
              ? "0"
              : sessions.truncated
                ? `declined/failed=${checkoutDeclinedTotal} (rate incomplete: session scan truncated) · cancelled=${checkoutCancelledTotal} · ${checkoutFailedBreakdown}`
                : `declined/failed=${checkoutDeclinedTotal} (${fmtPct(checkoutDeclinedTotal, sessions.sessions)} of sessions) · cancelled=${checkoutCancelledTotal} · ${checkoutFailedBreakdown}`,
        },
        {
          label: "entitlement-timeout",
          value: `${entitlementTimeoutTotal}`,
        },
        {
          label: "checkout-start",
          value:
            `total=${totalStarts} (pro-page=${startsProPage} · pro-resume=${startsProResume} · dashboard=${startsDashboard}` +
            (startsDashboardResume > 0 ? ` · dashboard-resume=${startsDashboardResume}` : "") +
            ")",
        },
        {
          label: "Browser events (form loads unknown)",
          value: `handoff=${totals["checkout-handoff"] ?? 0} · return=${totals["checkout-hosted-return"] ?? 0} · cancel return=${totals["checkout-cancel-return"] ?? 0}`,
        },
        {
          label: "Matched payment webhooks for sessions created in window",
          value: `attempted=${sessions.attemptedSessions} (${sessions.attemptedAccounts} accounts) · succeeded=${sessions.succeededSessions} (${sessions.succeededAccounts} accounts)`,
        },
        {
          label: "First plan (accounts / matched attempt / paid)",
          value: [
            `Pro monthly ${formatPlanCounts(sessions.proMonthly)}`,
            `Pro annual ${formatPlanCounts(sessions.proAnnual)}`,
            `API Starter monthly ${formatPlanCounts(sessions.apiStarterMonthly)}`,
          ].join(" · "),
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
      activeSubscriptionBlocks,
      pendingPaymentBlocks,
      unavailProPage,
      unavailDashboard,
      unavailReasons,
      authUnavailableTotal,
      authFormDelayed,
      authFormRecovered,
      authFormPersistent,
      actionableAuthUnavailable,
      authSiteDataBlocked,
      authReasons,
      checkoutFailedTotal,
      checkoutDeclinedTotal,
      checkoutCancelledTotal,
      entitlementTimeoutTotal,
      totalStarts,
      handoffs: totals["checkout-handoff"] ?? 0,
      hostedReturns: totals["checkout-hosted-return"] ?? 0,
      cancelReturns: totals["checkout-cancel-return"] ?? 0,
      proMonthly: sessions.proMonthly,
      proAnnual: sessions.proAnnual,
      apiStarterMonthly: sessions.apiStarterMonthly,
      attemptedSessions: sessions.attemptedSessions,
      attemptedAccounts: sessions.attemptedAccounts,
      succeededSessions: sessions.succeededSessions,
      succeededAccounts: sessions.succeededAccounts,
      sessions: sessions.sessions,
      accounts: sessions.accounts,
    },
    detailSlots,
    immediateAlerts,
  };
}

export const checkoutAvailabilitySpec: ReadoutSpecDefinition = {
  id: "checkout-availability",
  title: "Login, checkout & activation availability",
  linkedIssue: null,
  hypothesis:
    "Every login failure, checkout-unavailable error, Dodo payment failure spike, and post-payment activation timeout across /pro and the dashboard is tracked and surfaced daily alongside server-side Dodo session creation so broken conversion paths never go unnoticed.",
  primaryMetric: {
    id: "checkout_unavailable_24h",
    label: "Checkout unavailable errors (24h)",
    unit: "count",
  },
  guardrails: [
    { id: "checkout_unavailable_elevated", label: "Elevated checkout-unavailable errors (24h)", severity: "red" },
    { id: "checkout_unavailable_any", label: "Any buyer shown checkout-unavailable error (24h)", severity: "amber" },
    { id: "zero_sessions_with_starts", label: "Checkout starts without server Dodo sessions", severity: "red" },
    { id: "zero_sessions_with_expected_blocks", label: "Checkout starts without server Dodo sessions (expected blocks present)", severity: "amber" },
    { id: "auth_unavailable_elevated", label: "Elevated sign-in / sign-up failures (24h)", severity: "red" },
    { id: "auth_unavailable_any", label: "Any sign-in / sign-up failure (24h)", severity: "amber" },
    { id: "entitlement_timeout_elevated", label: "Elevated post-checkout Pro activation timeouts (24h)", severity: "red" },
    { id: "entitlement_timeout_any", label: "Any post-checkout Pro activation timeout (24h)", severity: "amber" },
    { id: "checkout_failed_elevated", label: "Elevated Dodo payment declines/failures (24h)", severity: "amber" },
  ],
  passLine: "0 checkout-unavailable, 0 auth-unavailable, and 0 entitlement-timeout errors in 24h with healthy server Dodo sessions",
  killLine: ">=5 checkout/auth errors, >=10% checkout failure rate (n>=10), >=3 activation timeouts, or 0 Dodo sessions with >=10 unexplained starts (starts minus expected blocks)",
  window: { kind: "rolling", days: CHECKOUT_AVAILABILITY_WINDOW_DAYS },
  retireOnFinal: false,
  frozenBaseline: "Day-over-day ledger snapshot",
  minimumSample: "24h rolling window (continuous)",
  dataSources: ["umami", "convex-table"],
  cadence: { kind: "daily" },
  schedule: {
    upstream: "Live Umami events + Convex checkoutSessionEvents (rolling 24h)",
  },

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
      coordinator: ctx.umamiCoordinator,
      budgetMs: Math.min(ctx.budgetMs, 180_000),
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
