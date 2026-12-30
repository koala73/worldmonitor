import { internal } from "../../_generated/api";
import { errorAdapterResult, okAdapterResult, toAdapterError } from "../adapters/index";
import { type UmamiEventsSnapshot, fetchUmamiDailyEvents } from "../adapters/umami";
import type { CheckoutSubscriptionsWindowSummary } from "../ledger";
import type {
  AdapterResult,
  DetailSlot,
  GuardrailResult,
  ImmediateAlertTrigger,
  ReadoutPhase,
  ReadoutSpecDefinition,
  ReadoutVerdict,
  SpecEvaluation,
  SpecRunContext,
} from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;

export const CHECKOUT_READOUT_START_MS = Date.parse("2026-12-07T00:00:00Z");
export const CHECKOUT_READOUT_DAYS = 14;
export const CHECKOUT_READOUT_END_MS = CHECKOUT_READOUT_START_MS + CHECKOUT_READOUT_DAYS * DAY_MS; // 2026-12-21T00:00:00Z
export const CHECKOUT_READOUT_GRACE_END_MS = CHECKOUT_READOUT_END_MS + 7 * DAY_MS;

export const CHECKOUT_FUNNEL_EVENTS = [
  "checkout-start",
  "checkout-chooser-shown",
  "checkout-auth-choice",
  "checkout-auth-shown",
  "checkout-auth-dismissed",
  "checkout-auth-open-failed",
  "checkout-success",
  "checkout-failed",
] as const;

// Only `checkout-start` needs a `surface` split (`pro-page` vs `dashboard` vs
// `pro-resume`): the 5 chooser/auth events emit exclusively from `/pro`, and
// `checkout-success`/`checkout-failed` fire on return-URL reconciliation without
// `surface: "pro-page"`. Avoiding `includeSurfaceSplit: true` halves per-day
// Umami queries so multi-day MCP reads stay well inside the interactive budget.
export const CHECKOUT_FUNNEL_PROPERTY_SPLITS = [
  { event: "checkout-start", propertyName: "surface" },
  { event: "checkout-auth-choice", propertyName: "choice" },
  { event: "checkout-auth-open-failed", propertyName: "form" },
] as const;

export const CHECKOUT_OPEN_FAIL_ALERT_PCT = 5;
export const CHECKOUT_MIN_CHOICES_FOR_ALERT = 10;

function fmtPct(num: number, denom: number): string {
  if (denom <= 0) return "n/a";
  return `${((num / denom) * 100).toFixed(1)}%`;
}

export function evaluateProCheckoutChooser(
  umamiResult: AdapterResult<UmamiEventsSnapshot>,
  subsResult: AdapterResult<CheckoutSubscriptionsWindowSummary>,
  opts: { period: string; now: number },
): SpecEvaluation {
  const preWindow = opts.now < CHECKOUT_READOUT_START_MS;
  const isFinal = opts.now >= CHECKOUT_READOUT_END_MS;
  const elapsedDays = preWindow
    ? 0
    : Math.min(
        CHECKOUT_READOUT_DAYS,
        Math.max(1, Math.ceil((Math.min(opts.now, CHECKOUT_READOUT_END_MS) - CHECKOUT_READOUT_START_MS) / DAY_MS)),
      );

  const umamiOk = umamiResult.error === null && umamiResult.value !== null;
  const subsOk = subsResult.error === null && subsResult.value !== null;

  // Evaluate Clerk open-failure digest guardrail independently whenever Umami is available,
  // even if the Convex subscriptions source fails.
  const umamiForGuardrail = umamiOk ? umamiResult.value! : null;
  const guardrailProps = umamiForGuardrail?.totalsByProperty ?? {};
  const guardrailChoiceSplit = guardrailProps["checkout-auth-choice"]?.choice ?? {};
  const guardrailProceeded =
    (guardrailChoiceSplit["sign-up"] ?? 0) + (guardrailChoiceSplit["sign-in"] ?? 0);
  const guardrailOpenFailed = umamiForGuardrail
    ? (umamiForGuardrail.totals["checkout-auth-open-failed"] ?? 0)
    : 0;
  const guardrailOpenFailRatePct =
    guardrailProceeded > 0 ? (guardrailOpenFailed / guardrailProceeded) * 100 : 0;
  const openFailElevated =
    umamiOk &&
    guardrailProceeded >= CHECKOUT_MIN_CHOICES_FOR_ALERT &&
    guardrailOpenFailRatePct >= CHECKOUT_OPEN_FAIL_ALERT_PCT;

  const clerkOpenGuardrail: GuardrailResult = {
    id: "clerk_open_failures",
    label: "Clerk form open failures (digest guardrail)",
    severity: "amber",
    triggered: openFailElevated,
    summary: !umamiOk
      ? "unavailable (umami failed)"
      : guardrailProceeded === 0
        ? "0 chooser selections yet"
        : `${guardrailOpenFailed}/${guardrailProceeded} failed to open (${fmtPct(guardrailOpenFailed, guardrailProceeded)}) — corroborate in Sentry/Convex`,
  };

  if (!umamiOk || !subsOk) {
    const failedSources = [!umamiOk ? "umami" : null, !subsOk ? "convex-table" : null].filter(Boolean).join(", ");
    const errParts = [
      !umamiOk ? (umamiResult.error?.message ?? "umami failed") : null,
      !subsOk ? (subsResult.error?.message ?? "subscriptions query failed") : null,
    ].filter(Boolean);
    return {
      experimentId: "pro-checkout-chooser",
      period: opts.period,
      evaluatedAt: opts.now,
      verdict: "BROKEN",
      phase: "running",
      needsAction: true,
      nextAction: openFailElevated
        ? `Investigate failed source (${failedSources}) and corroborate elevated Clerk open failures (${guardrailOpenFailed}/${guardrailProceeded}) for #11507`
        : `Investigate failed source (${failedSources}) for #11507`,
      cause: errParts.join("; "),
      primaryLabel: "Chooser proceed rate",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: `BROKEN (${failedSources})`,
      windowProgress: preWindow ? "pre-window (starts 2026-12-07)" : `day ${elapsedDays} of ${CHECKOUT_READOUT_DAYS}`,
      guardrails: [
        {
          id: "umami_source",
          label: "Umami checkout funnel read",
          severity: "red",
          triggered: !umamiOk,
          summary: umamiOk ? "ok" : (umamiResult.error?.message ?? "umami failed"),
        },
        {
          id: "convex_subs",
          label: "Convex subscriptions read",
          severity: "red",
          triggered: !subsOk,
          summary: subsOk ? "ok" : (subsResult.error?.message ?? "subscriptions query failed"),
        },
        ...(umamiOk ? [clerkOpenGuardrail] : []),
      ],
      detailSlots: [
        {
          kind: "alert_card",
          label: "Checkout chooser readout source failed",
          severity: "red",
          lines: errParts as string[],
        },
      ],
      immediateAlerts: [],
    };
  }

  const umami = umamiResult.value!;
  const subs = subsResult.value!;
  const totals = umami.totals;
  const props = umami.totalsByProperty ?? {};

  // Scope `checkout-start` to `surface: "pro-page"` via its targeted property split
  // (dashboard clicks and `pro-resume` are reported separately and excluded from the
  // chooser denominator). The 5 chooser/auth events emit exclusively from `/pro`,
  // while `checkout-success` / `checkout-failed` emit on return-URL reconciliation
  // without a `pro-page` surface property.
  const startSurface = props["checkout-start"]?.surface ?? {};
  const startsProPage = startSurface["pro-page"] ?? umami.totalsBySurface["checkout-start"]?.proPage ?? 0;
  const startsProResume = startSurface["pro-resume"] ?? 0;
  const startsDashboard = startSurface.dashboard ?? umami.totalsBySurface["checkout-start"]?.dashboard ?? 0;
  const startsDashboardResume = startSurface["dashboard-resume"] ?? 0;
  const chooserShown = totals["checkout-chooser-shown"] ?? 0;
  const choiceSplit = props["checkout-auth-choice"]?.choice ?? {};
  const choiceSignUp = choiceSplit["sign-up"] ?? 0;
  const choiceSignIn = choiceSplit["sign-in"] ?? 0;
  const choiceCancel = choiceSplit.cancel ?? 0;
  const choiceDismiss = choiceSplit.dismiss ?? 0;
  const choiceTotal = Math.max(
    totals["checkout-auth-choice"] ?? 0,
    choiceSignUp + choiceSignIn + choiceCancel + choiceDismiss,
  );

  const authShown = totals["checkout-auth-shown"] ?? 0;
  const authDismissed = totals["checkout-auth-dismissed"] ?? 0;
  const authOpenFailed = totals["checkout-auth-open-failed"] ?? 0;
  const checkoutSuccess = totals["checkout-success"] ?? 0;
  const checkoutFailed = totals["checkout-failed"] ?? 0;

  const proceededChoices = choiceSignUp + choiceSignIn;
  const cancelledChoices = choiceCancel + choiceDismiss;
  const chooserBase = Math.max(chooserShown, choiceTotal);
  const proceedRatePct = chooserBase > 0 ? (proceededChoices / chooserBase) * 100 : null;
  const openFailRatePct = proceededChoices > 0 ? (authOpenFailed / proceededChoices) * 100 : 0;
  const unaccountedChooserDrop = Math.max(0, chooserBase - proceededChoices - cancelledChoices);
  const unaccountedPostChoiceDrop = Math.max(0, proceededChoices - authShown - authOpenFailed);

  const guardrails: GuardrailResult[] = [
    clerkOpenGuardrail,
    {
      id: "unaccounted_drop",
      label: "Unaccounted / lost chooser events",
      severity: "amber",
      triggered: chooserBase >= 20 && unaccountedChooserDrop / chooserBase >= 0.25,
      summary:
        chooserBase === 0
          ? "no signed-out /pro chooser traffic yet"
          : `${unaccountedChooserDrop} pre-choice, ${unaccountedPostChoiceDrop} post-choice gap`,
    },
  ];

  // Never send out-of-band immediate owner emails or short-circuit to KILL from
  // unauthenticated client-reported Umami counters alone; surface elevated Clerk
  // open failures in the daily digest alongside server-side Convex subscriptions.
  const immediateAlerts: ImmediateAlertTrigger[] = [];

  let verdict: ReadoutVerdict;
  const phase: ReadoutPhase = isFinal ? "final" : "running";
  let needsAction = false;
  let nextAction: string | undefined;
  let cause: string | undefined;

  if (preWindow) {
    verdict = "INCONCLUSIVE";
    needsAction = openFailElevated;
    cause = openFailElevated
      ? `Pre-window (starts 2026-12-07): Clerk open-failed reported ${openFailRatePct.toFixed(1)}% (${authOpenFailed}/${proceededChoices}, Convex subs=${subs.newSubscriptionsTotal}) — corroborate in Sentry before acting`
      : `Black Friday offer runs through 2026-12-06; clean 14-day window starts 2026-12-07 (telemetry live: ${chooserShown} chooser-shown, ${choiceTotal} choices)`;
    if (openFailElevated) {
      nextAction = "Corroborate /pro Clerk open failures in Sentry (surface=pro-marketing) and Convex subscriptions (#11507)";
    }
  } else if (isFinal) {
    const openFailWithinPassLine = openFailRatePct < CHECKOUT_OPEN_FAIL_ALERT_PCT;
    verdict = proceedRatePct !== null && proceedRatePct >= 60 && openFailWithinPassLine ? "PASS" : "INCONCLUSIVE";
    needsAction = true;
    cause =
      proceedRatePct !== null
        ? `Dec 7–20 read complete: ${proceededChoices}/${chooserBase} (${proceedRatePct.toFixed(1)}%) proceeded past chooser (sign-up=${choiceSignUp}, sign-in=${choiceSignIn}, cancel/dismiss=${cancelledChoices}, open-failed=${authOpenFailed}, new subs=${subs.newSubscriptionsTotal})`
        : "Dec 7–20 read complete with 0 signed-out chooser events";
    nextAction = openFailElevated
      ? "Corroborate /pro Clerk open failures in Sentry and post #11507 Stage 2 decision comparing 7–20 Dec against 2–15 Nov baseline"
      : "Post #11507 Stage 2 decision (simpler chooser vs pay-first) comparing 7–20 Dec against 2–15 Nov private baseline";
  } else {
    verdict = "INCONCLUSIVE";
    needsAction = openFailElevated;
    cause = openFailElevated
      ? `Day ${elapsedDays}/${CHECKOUT_READOUT_DAYS}: elevated Clerk open failures ${openFailRatePct.toFixed(1)}% (${authOpenFailed}/${proceededChoices}) · ${subs.newSubscriptionsTotal} new Convex subs`
      : proceedRatePct !== null
        ? `Day ${elapsedDays}/${CHECKOUT_READOUT_DAYS}: ${proceededChoices}/${chooserBase} (${proceedRatePct.toFixed(1)}%) proceeded · ${cancelledChoices} cancelled · ${authOpenFailed} Clerk open failures · ${subs.newSubscriptionsTotal} new subs`
        : `Day ${elapsedDays}/${CHECKOUT_READOUT_DAYS}: awaiting signed-out /pro checkout clicks`;
    if (openFailElevated) {
      nextAction = "Corroborate /pro Clerk open failures in Sentry (surface=pro-marketing) and Convex subscriptions (#11507)";
    }
  }

  const primaryValue =
    proceedRatePct !== null
      ? `${proceedRatePct.toFixed(1)}% (${proceededChoices}/${chooserBase})`
      : `0 chooser events (${subs.newSubscriptionsTotal} subs)`;

  const windowProgress = preWindow
    ? "pre-window (starts 2026-12-07)"
    : isFinal
      ? `final (${CHECKOUT_READOUT_DAYS}/${CHECKOUT_READOUT_DAYS}d)`
      : `day ${elapsedDays} of ${CHECKOUT_READOUT_DAYS}`;

  const detailSlots: DetailSlot[] = [
    {
      kind: "facts",
      title: "/pro checkout chooser & conversion split (#11507)",
      accent: verdict === "PASS" ? "green" : openFailElevated ? "red" : "amber",
      rows: [
        {
          label: "checkout-start",
          value:
            `pro-page=${startsProPage} · pro-resume=${startsProResume} · dashboard=${startsDashboard}` +
            (startsDashboardResume > 0 ? ` · dashboard-resume=${startsDashboardResume}` : ""),
        },
        { label: "chooser-shown (pro-page)", value: String(chooserShown) },
        {
          label: "chooser choices",
          value: `sign-up=${choiceSignUp} · sign-in=${choiceSignIn} · cancel=${choiceCancel} · dismiss=${choiceDismiss}`,
        },
        {
          label: "Clerk form step",
          value: `shown=${authShown} · dismissed=${authDismissed} · open-failed=${authOpenFailed} (${fmtPct(authOpenFailed, proceededChoices)})`,
        },
        {
          label: "Unaccounted gap",
          value: `pre-choice=${unaccountedChooserDrop} · post-choice=${unaccountedPostChoiceDrop}`,
        },
        {
          label: "Paid conversions",
          value: `Convex new subs=${subs.newSubscriptionsTotal} (${subs.distinctUsers} users) · Umami return-URL success=${checkoutSuccess} / failed=${checkoutFailed}`,
        },
      ],
      note: subs.truncated ? "Subscriptions query hit bounded cap." : undefined,
    },
  ];

  return {
    experimentId: "pro-checkout-chooser",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase,
    needsAction,
    nextAction,
    cause,
    primaryLabel: "Chooser proceed rate",
    primaryValue,
    primaryNumeric: proceedRatePct,
    vsPassKill: "Dec 7–20 clean read due 2026-12-21 · Clerk open-fail guardrail < 5%",
    windowProgress,
    guardrails,
    snapshot: {
      startsProPage,
      chooserShown,
      proceededChoices,
      cancelledChoices,
      authShown,
      authDismissed,
      authOpenFailed,
      newSubscriptionsTotal: subs.newSubscriptionsTotal,
    },
    detailSlots,
    immediateAlerts,
  };
}

export const proCheckoutChooserSpec: ReadoutSpecDefinition = {
  id: "pro-checkout-chooser",
  title: "/pro checkout chooser funnel (#11507)",
  linkedIssue: 11507,
  hypothesis:
    "Splitting signed-out /pro checkout drop-off into chooser cancels, Clerk open failures, and lost events over Dec 7–20 (post Black Friday) clarifies whether to simplify the chooser or build pay-first checkout.",
  primaryMetric: {
    id: "checkout_chooser_proceed_rate",
    label: "Chooser proceed rate",
    unit: "pct",
  },
  guardrails: [
    { id: "clerk_open_failures", label: "Clerk form open failures (digest guardrail)", severity: "amber" },
    { id: "unaccounted_drop", label: "Unaccounted / lost chooser events", severity: "amber" },
  ],
  passLine: "Clean Dec 7–20 split ready on 2026-12-21 with >=60% chooser proceed rate and <5% Clerk open failures",
  killLine: "High chooser cancel rate or corroborated Clerk open failures (>=5% digest guardrail) triggering Stage 2 redesign",
  window: {
    kind: "fixed",
    startMs: CHECKOUT_READOUT_START_MS,
    endMs: CHECKOUT_READOUT_END_MS,
    graceEndMs: CHECKOUT_READOUT_GRACE_END_MS,
    days: CHECKOUT_READOUT_DAYS,
  },
  retireOnFinal: true,
  frozenBaseline: "2026-11-02 to 2026-11-15 private ops baseline (compared on 2026-12-21)",
  minimumSample: "14 clean post-Black-Friday days (2026-12-07 to 2026-12-20)",
  dataSources: ["umami", "convex-table"],
  cadence: { kind: "daily" },
  schedule: {
    upstream: "Live Umami chooser events + Convex subscriptions (fixed Dec 7–20 window)",
    settlement: "Final readout 2026-12-21 02:00 UTC",
  },

  async isActive(ctx: SpecRunContext) {
    if (ctx.now > CHECKOUT_READOUT_GRACE_END_MS) {
      return { active: false, reason: "past post-final grace window (2026-12-28)" };
    }
    return { active: true };
  },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const preWindow = ctx.now < CHECKOUT_READOUT_START_MS;
    const windowStartMs = preWindow ? ctx.now - DAY_MS : CHECKOUT_READOUT_START_MS;
    const windowEndMs = preWindow ? ctx.now : Math.min(ctx.now, CHECKOUT_READOUT_END_MS);

    const umamiPromise = fetchUmamiDailyEvents({
      windowStartMs,
      windowEndMs,
      eventNames: CHECKOUT_FUNNEL_EVENTS,
      propertySplits: CHECKOUT_FUNNEL_PROPERTY_SPLITS,
      username: ctx.env?.UMAMI_API_USERNAME,
      password: ctx.env?.UMAMI_API_PASSWORD,
      fetchImpl: ctx.fetchImpl,
      coordinator: ctx.umamiCoordinator,
      budgetMs: Math.min(ctx.budgetMs, 180_000),
      now: ctx.now,
    });

    const subsPromise: Promise<AdapterResult<CheckoutSubscriptionsWindowSummary>> = ctx.runQuery
      ? (ctx.runQuery(internal.readouts.ledger.collectCheckoutSubscriptionsWindow, {
          startMs: windowStartMs,
          endMs: windowEndMs,
        }) as Promise<CheckoutSubscriptionsWindowSummary>)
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

    const [umamiResult, subsResult] = await Promise.all([umamiPromise, subsPromise]);
    return evaluateProCheckoutChooser(umamiResult, subsResult, { period: ctx.period, now: ctx.now });
  },
};
