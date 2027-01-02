import {
  fetchOpenRouterCreditSnapshot,
  type OpenRouterCreditSnapshot,
} from "../adapters/openrouter";
import type {
  AdapterResult,
  GuardrailResult,
  ImmediateAlertTrigger,
  ReadoutSpecDefinition,
  SpecEvaluation,
  SpecRunContext,
} from "../types";

const DAYS_PER_WEEK = 7;
/** Under three days of runway is one or two quiet days from HTTP 402 on every LLM call. */
export const OPENROUTER_LOW_RUNWAY_DAYS = 3;
/** A week gives the owner time to top up before the account is nearly empty. */
export const OPENROUTER_WATCH_RUNWAY_DAYS = 7;

const LOW = {
  id: "openrouter_credit_low",
  label: `OpenRouter credit under ${OPENROUTER_LOW_RUNWAY_DAYS} days`,
  severity: "red",
  immediateAlert: true,
} as const;
const WATCH = {
  id: "openrouter_credit_watch",
  label: `OpenRouter credit under ${OPENROUTER_WATCH_RUNWAY_DAYS} days`,
  severity: "amber",
} as const;

const TOP_UP = "Top up the OpenRouter account at https://openrouter.ai/settings/credits; the check clears by itself";
const CHECK_KEYS =
  "Check OPENROUTER_API_KEY (and OPENROUTER_MANAGEMENT_API_KEY if /api/v1/credits needs a management key) in the Convex environment";

/** Carried between daily runs so one low-balance episode sends one alert email. */
interface OpenRouterCreditsReadoutSnapshot {
  episode: { eventKey: string; seenAt: number } | null;
}

const fmtUsd = (value: number): string => `$${value.toFixed(2)}`;

export function evaluateOpenRouterCredits(
  result: AdapterResult<OpenRouterCreditSnapshot>,
  opts: { period: string; now: number; previousSnapshot?: unknown },
): SpecEvaluation {
  const base = {
    experimentId: "openrouter-credits",
    period: opts.period,
    evaluatedAt: opts.now,
    phase: "running" as const,
    primaryLabel: "OpenRouter days of credit left",
    vsPassKill: `red under ${OPENROUTER_LOW_RUNWAY_DAYS} days, amber under ${OPENROUTER_WATCH_RUNWAY_DAYS}`,
    windowProgress: "ongoing",
  };
  const previousEpisode =
    (opts.previousSnapshot as OpenRouterCreditsReadoutSnapshot | undefined)?.episode ?? null;
  if (!result.value) {
    const cause = `Could not check OpenRouter credit: ${result.error?.message ?? "request failed"}`;
    return {
      ...base,
      verdict: "BROKEN",
      needsAction: true,
      cause,
      nextAction: CHECK_KEYS,
      primaryValue: "unknown",
      primaryNumeric: null,
      guardrails: [],
      detailSlots: [{ kind: "alert_card", label: "OpenRouter credit check failed", severity: "red", lines: [cause] }],
      immediateAlerts: [],
      snapshot: { episode: previousEpisode } satisfies OpenRouterCreditsReadoutSnapshot,
    };
  }

  const { totalCredits, totalUsage, usageWeekly, limitRemaining, limit } = result.value;
  const remaining = Math.max(0, totalCredits - totalUsage);
  const dailyBurn = usageWeekly / DAYS_PER_WEEK;
  const runwayDays = dailyBurn > 0 ? remaining / dailyBurn : null;
  const low = remaining <= 0 || (runwayDays !== null && runwayDays < OPENROUTER_LOW_RUNWAY_DAYS);
  const watch = !low && runwayDays !== null && runwayDays < OPENROUTER_WATCH_RUNWAY_DAYS;

  const runwayText = runwayDays === null ? "no spend in the last 7 days" : `${runwayDays.toFixed(1)} days left`;
  const balanceText = `${fmtUsd(remaining)} left (${fmtUsd(totalCredits)} bought, ${fmtUsd(totalUsage)} used)`;
  const burnText = `${fmtUsd(dailyBurn)} a day (${fmtUsd(usageWeekly)} this week)`;
  const creditSummary = runwayDays === null ? balanceText : `${runwayText}: ${balanceText} at ${burnText}`;
  const keyLimitText =
    limitRemaining === null
      ? "no key limit"
      : `${fmtUsd(limitRemaining)}${limit === null ? "" : ` of ${fmtUsd(limit)}`}`;

  const guardrails: GuardrailResult[] = [
    { ...LOW, triggered: low, summary: creditSummary },
    { ...WATCH, triggered: watch, summary: creditSummary },
  ];
  const triggered = guardrails.filter((g) => g.triggered);

  const episode = low
    ? { eventKey: previousEpisode?.eventKey ?? `openrouter_credit_low_${opts.period}`, seenAt: opts.now }
    : null;
  const immediateAlerts: ImmediateAlertTrigger[] = episode
    ? [{
        eventKey: episode.eventKey,
        dedupeScope: "event",
        label: LOW.label,
        subjectDetail: `${LOW.label}: ${runwayText} (${fmtUsd(remaining)})`,
        summary: `${creditSummary}. Next: ${TOP_UP}.`,
      }]
    : [];

  return {
    ...base,
    verdict: low ? "KILL" : watch ? "INCONCLUSIVE" : "PASS",
    needsAction: triggered.length > 0,
    cause: triggered.length > 0 ? creditSummary : undefined,
    nextAction: triggered.length > 0 ? TOP_UP : undefined,
    primaryValue: runwayDays !== null ? `${runwayDays.toFixed(1)} days (${fmtUsd(remaining)} left)` : `${fmtUsd(remaining)} left, no spend in the last 7 days`,
    primaryNumeric: runwayDays,
    guardrails,
    detailSlots: [
      {
        kind: "facts",
        title: "OpenRouter account credit",
        accent: low ? "red" : watch ? "amber" : "green",
        rows: [
          { label: "Account balance", value: balanceText },
          { label: "Daily spend (7d average)", value: burnText },
          { label: "Days of credit left", value: runwayDays === null ? "no spend in the last 7 days" : runwayDays.toFixed(1) },
          { label: "Relay key limit remaining", value: keyLimitText },
        ],
        note: "Days left divides the account balance by the relay key's average daily spend over the last 7 days. The key's own limit can still show budget left when the account is empty.",
      },
    ],
    immediateAlerts,
    snapshot: { episode } satisfies OpenRouterCreditsReadoutSnapshot,
  };
}

export const openRouterCreditsSpec: ReadoutSpecDefinition = {
  id: "openrouter-credits",
  title: "OpenRouter account credit",
  linkedIssue: 13306,
  hypothesis:
    "A daily check of the OpenRouter account balance reports days of credit left before the account runs out and every LLM call returns HTTP 402, which the key's own limit does not show.",
  primaryMetric: { id: "openrouter_credit_days_left", label: "OpenRouter days of credit left", unit: "days" },
  guardrails: [LOW, WATCH],
  passLine: `At least ${OPENROUTER_WATCH_RUNWAY_DAYS} days of credit left at the last 7 days' spend`,
  killLine: `Under ${OPENROUTER_LOW_RUNWAY_DAYS} days of credit left, or the account balance is empty`,
  window: { kind: "ongoing" },
  retireOnFinal: false,
  frozenBaseline: "2027-01-02 08:50 UTC: $16.74 left, $7.40 a day, 2.3 days",
  minimumSample: "none",
  dataSources: ["openrouter"],
  cadence: { kind: "daily" },
  schedule: { upstream: "GET https://openrouter.ai/api/v1/credits and /api/v1/key read at daily dispatch" },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const result = await fetchOpenRouterCreditSnapshot({
      env: ctx.env,
      fetchImpl: ctx.fetchImpl,
      budgetMs: Math.min(ctx.budgetMs, 60_000),
    });
    return evaluateOpenRouterCredits(result, {
      period: ctx.period,
      now: ctx.now,
      previousSnapshot: ctx.previousSnapshot,
    });
  },
};
