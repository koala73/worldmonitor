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

export const CHECKOUT_READOUT_START_MS = Date.parse("2026-12-05T00:00:00Z");
export const CHECKOUT_READOUT_DAYS = 14;
export const CHECKOUT_READOUT_END_MS = CHECKOUT_READOUT_START_MS + CHECKOUT_READOUT_DAYS * DAY_MS; // 2026-12-19T00:00:00Z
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

export const CHECKOUT_FUNNEL_PROPERTY_SPLITS = [
  { event: "checkout-start", propertyName: "authed" },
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
      nextAction: `Investigate failed source (${failedSources}) for #11507`,
      cause: errParts.join("; "),
      primaryLabel: "Chooser proceed rate",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: `BROKEN (${failedSources})`,
      windowProgress: preWindow ? "pre-window (starts 2026-12-05)" : `day ${elapsedDays} of ${CHECKOUT_READOUT_DAYS}`,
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

  const startsTotal = totals["checkout-start"] ?? 0;
  const authedSplit = props["checkout-start"]?.authed ?? {};
  const startsAuthed = authedSplit.true ?? 0;
  const startsSignedOut = authedSplit.false ?? 0;

  const chooserShown = totals["checkout-chooser-shown"] ?? 0;
  const choiceTotal = totals["checkout-auth-choice"] ?? 0;
  const choiceSplit = props["checkout-auth-choice"]?.choice ?? {};
  const choiceSignUp = choiceSplit["sign-up"] ?? 0;
  const choiceSignIn = choiceSplit["sign-in"] ?? 0;
  const choiceCancel = choiceSplit.cancel ?? 0;
  const choiceDismiss = choiceSplit.dismiss ?? 0;

  const authShown = totals["checkout-auth-shown"] ?? 0;
  const authDismissed = totals["checkout-auth-dismissed"] ?? 0;
  const authOpenFailed = totals["checkout-auth-open-failed"] ?? 0;
  const checkoutSuccess = totals["checkout-success"] ?? 0;
  const checkoutFailed = totals["checkout-failed"] ?? 0;

  const proceededChoices = choiceSignUp + choiceSignIn;
  const cancelledChoices = choiceCancel + choiceDismiss;
  const chooserBase = Math.max(chooserShown, choiceTotal, startsSignedOut);
  const proceedRatePct = chooserBase > 0 ? (proceededChoices / chooserBase) * 100 : null;
  const openFailRatePct = proceededChoices > 0 ? (authOpenFailed / proceededChoices) * 100 : 0;
  const openFailAlert =
    proceededChoices >= CHECKOUT_MIN_CHOICES_FOR_ALERT && openFailRatePct >= CHECKOUT_OPEN_FAIL_ALERT_PCT;
  const unaccountedChooserDrop = Math.max(0, chooserBase - proceededChoices - cancelledChoices);
  const unaccountedPostChoiceDrop = Math.max(0, proceededChoices - authShown - authOpenFailed);

  const guardrails: GuardrailResult[] = [
    {
      id: "clerk_open_failures",
      label: "Clerk form open failures",
      severity: "red",
      triggered: openFailAlert,
      immediateAlert: true,
      summary:
        proceededChoices === 0
          ? "0 chooser selections yet"
          : `${authOpenFailed}/${proceededChoices} failed to open (${fmtPct(authOpenFailed, proceededChoices)})`,
    },
    {
      id: "unaccounted_drop",
      label: "Unaccounted / lost chooser events",
      severity: "amber",
      triggered: chooserBase >= 20 && unaccountedChooserDrop / chooserBase >= 0.25,
      summary:
        chooserBase === 0
          ? "no signed-out chooser traffic yet"
          : `${unaccountedChooserDrop} pre-choice, ${unaccountedPostChoiceDrop} post-choice gap`,
    },
  ];

  const immediateAlerts: ImmediateAlertTrigger[] = [];
  if (openFailAlert) {
    immediateAlerts.push({
      eventKey: "clerk_open_failures",
      label: "/pro checkout Clerk form open failures",
      subjectDetail: `${authOpenFailed}/${proceededChoices} (${openFailRatePct.toFixed(1)}%)`,
      summary: `Clerk openSignUp/openSignIn failed on ${authOpenFailed} of ${proceededChoices} /pro checkout choices (${openFailRatePct.toFixed(1)}%).`,
    });
  }

  let verdict: ReadoutVerdict;
  let phase: ReadoutPhase = isFinal ? "final" : "running";
  let needsAction = false;
  let nextAction: string | undefined;
  let cause: string | undefined;

  if (openFailAlert) {
    verdict = "KILL";
    phase = "running";
    needsAction = true;
    cause = `Clerk form open failures hit ${openFailRatePct.toFixed(1)}% (${authOpenFailed}/${proceededChoices})`;
    nextAction = "Investigate Clerk openSignUp/openSignIn failures on /pro checkout (#11507)";
  } else if (preWindow) {
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = false;
    cause = `Black Friday offer runs through 2026-12-04; clean 14-day window starts 2026-12-05 (telemetry live: ${chooserShown} chooser-shown, ${choiceTotal} choices)`;
  } else if (isFinal) {
    verdict = proceedRatePct !== null && proceedRatePct >= 60 ? "PASS" : "INCONCLUSIVE";
    phase = "final";
    needsAction = true;
    cause =
      proceedRatePct !== null
        ? `Dec 5–18 read complete: ${proceededChoices}/${chooserBase} (${proceedRatePct.toFixed(1)}%) proceeded past chooser (sign-up=${choiceSignUp}, sign-in=${choiceSignIn}, cancel/dismiss=${cancelledChoices}, open-failed=${authOpenFailed}, new subs=${subs.newSubscriptionsTotal})`
        : "Dec 5–18 read complete with 0 signed-out chooser events";
    nextAction =
      "Post #11507 Stage 2 decision (simpler chooser vs pay-first) comparing 5–18 Dec against 2–15 Nov private baseline";
  } else {
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = false;
    cause =
      proceedRatePct !== null
        ? `Day ${elapsedDays}/${CHECKOUT_READOUT_DAYS}: ${proceededChoices}/${chooserBase} (${proceedRatePct.toFixed(1)}%) proceeded · ${cancelledChoices} cancelled · ${authOpenFailed} Clerk open failures · ${subs.newSubscriptionsTotal} new subs`
        : `Day ${elapsedDays}/${CHECKOUT_READOUT_DAYS}: awaiting signed-out /pro checkout clicks`;
  }

  const primaryValue =
    proceedRatePct !== null
      ? `${proceedRatePct.toFixed(1)}% (${proceededChoices}/${chooserBase})`
      : `0 chooser events (${subs.newSubscriptionsTotal} subs)`;

  const windowProgress = preWindow
    ? "pre-window (starts 2026-12-05)"
    : isFinal
      ? `final (${CHECKOUT_READOUT_DAYS}/${CHECKOUT_READOUT_DAYS}d)`
      : `day ${elapsedDays} of ${CHECKOUT_READOUT_DAYS}`;

  const detailSlots: DetailSlot[] = [
    {
      kind: "facts",
      title: "/pro checkout chooser & conversion split (#11507)",
      accent: verdict === "PASS" ? "green" : verdict === "KILL" ? "red" : "amber",
      rows: [
        { label: "checkout-start", value: `${startsTotal} total (signed-out=${startsSignedOut}, authed=${startsAuthed})` },
        { label: "chooser-shown", value: String(chooserShown) },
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
          value: `Convex new subs=${subs.newSubscriptionsTotal} (${subs.distinctUsers} users) · Umami success=${checkoutSuccess} / failed=${checkoutFailed}`,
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
    vsPassKill: "Dec 5–18 clean read due 2026-12-19 · Clerk open-fail < 5%",
    windowProgress,
    guardrails,
    snapshot: {
      startsTotal,
      startsSignedOut,
      startsAuthed,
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
    "Splitting signed-out /pro checkout drop-off into chooser cancels, Clerk open failures, and lost events over Dec 5–18 (post Black Friday) clarifies whether to simplify the chooser or build pay-first checkout.",
  primaryMetric: {
    id: "checkout_chooser_proceed_rate",
    label: "Chooser proceed rate",
    unit: "pct",
  },
  guardrails: [
    { id: "clerk_open_failures", label: "Clerk form open failures", severity: "red", immediateAlert: true },
    { id: "unaccounted_drop", label: "Unaccounted / lost chooser events", severity: "amber" },
  ],
  passLine: "Clean Dec 5–18 split ready on 2026-12-19 with >=60% chooser proceed rate and <5% Clerk open failures",
  killLine: "Clerk open failures >= 5% (immediate alert) or high chooser cancel rate triggering Stage 2 redesign",
  window: {
    kind: "fixed",
    startMs: CHECKOUT_READOUT_START_MS,
    endMs: CHECKOUT_READOUT_END_MS,
    graceEndMs: CHECKOUT_READOUT_GRACE_END_MS,
    days: CHECKOUT_READOUT_DAYS,
  },
  retireOnFinal: true,
  frozenBaseline: "2026-11-02 to 2026-11-15 private ops baseline (compared on 2026-12-19)",
  minimumSample: "14 clean post-Black-Friday days (2026-12-05 to 2026-12-18)",
  dataSources: ["umami", "convex-table"],
  cadence: { kind: "daily" },

  async isActive(ctx: SpecRunContext) {
    if (ctx.now > CHECKOUT_READOUT_GRACE_END_MS) {
      return { active: false, reason: "past post-final grace window (2026-12-26)" };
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
      budgetMs: Math.min(ctx.budgetMs, 90_000),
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
