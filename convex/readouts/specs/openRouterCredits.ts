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

const DAY_MS = 24 * 60 * 60 * 1000;
/** Daily samples kept so a BROKEN run or a missed day still leaves a full week. */
const KEPT_SAMPLE_DAYS = 8;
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

/** One dated reading of the relay key's all-time `usage`, taken each UTC day. */
interface KeyUsageSample {
  day: string;
  usage: number;
}

/**
 * Carried between daily runs: the open alert episode, so a continuing low
 * balance sends one email, and the dated usage samples behind the burn rate.
 * OpenRouter's `usage_weekly` restarts every Monday, so it is not a rolling
 * seven-day total and is not divided by seven.
 */
interface OpenRouterCreditsReadoutSnapshot {
  episode: { eventKey: string; seenAt: number } | null;
  samples: KeyUsageSample[];
}

const fmtUsd = (value: number): string => `$${value.toFixed(2)}`;
const fmtSpan = (days: number): string => {
  if (days < 1) {
    const hours = Math.max(1, Math.round(days * 24));
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return Number.isInteger(days) ? `${days} ${days === 1 ? "day" : "days"}` : `${days.toFixed(1)} days`;
};

function snapshotSamples(source: unknown): KeyUsageSample[] {
  const raw = (source as Partial<OpenRouterCreditsReadoutSnapshot> | undefined)?.samples;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (s): s is KeyUsageSample =>
      typeof s === "object" && s !== null && typeof s.day === "string" && typeof s.usage === "number",
  );
}

function snapshotEpisode(source: unknown): { eventKey: string; seenAt: number } | null {
  const episode = (source as Partial<OpenRouterCreditsReadoutSnapshot> | undefined)?.episode;
  return episode && typeof episode.eventKey === "string" && typeof episode.seenAt === "number"
    ? episode
    : null;
}

/**
 * One sample per day, oldest first, capped at {@link KEPT_SAMPLE_DAYS}. A key
 * replaced with a fresh one reads lower than the old samples, so those are
 * dropped instead of read as negative spend.
 */
function appendSample(samples: KeyUsageSample[], current: KeyUsageSample): KeyUsageSample[] {
  const byDay = new Map(samples.map((s) => [s.day, s]));
  byDay.set(current.day, current);
  return [...byDay.values()]
    .filter((s) => s.usage <= current.usage)
    .sort((a, b) => a.day.localeCompare(b.day))
    .slice(-KEPT_SAMPLE_DAYS);
}

function mergeSamples(...sources: unknown[]): KeyUsageSample[] {
  const byDay = new Map<string, KeyUsageSample>();
  for (const source of sources) {
    for (const sample of snapshotSamples(source)) byDay.set(sample.day, sample);
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-KEPT_SAMPLE_DAYS);
}

/**
 * Days elapsed since the start of the current UTC week (Monday 00:00 UTC),
 * which is the span `usage_weekly` actually covers.
 */
function utcWeekElapsedDays(now: number): number {
  const date = new Date(now);
  // getUTCDay() is 0 for Sunday; shift so Monday is 0.
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  const mondayStartMs = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() - daysSinceMonday,
  );
  return (now - mondayStartMs) / DAY_MS;
}

export function evaluateOpenRouterCredits(
  result: AdapterResult<OpenRouterCreditSnapshot>,
  opts: { period: string; now: number; previousSnapshot?: unknown; currentSnapshot?: unknown },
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
  // `currentSnapshot` is this period's already-stored evaluation before a
  // same-day recompute. It is today's episode, so it wins over yesterday's and
  // survives a failed recompute; earlier-period input still comes from
  // `previousSnapshot` alone.
  const previousEpisode =
    opts.currentSnapshot !== undefined
      ? snapshotEpisode(opts.currentSnapshot)
      : snapshotEpisode(opts.previousSnapshot);
  const history = mergeSamples(opts.previousSnapshot, opts.currentSnapshot);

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
      // Keep the open episode and the spend samples across a failed read.
      snapshot: { episode: previousEpisode, samples: history } satisfies OpenRouterCreditsReadoutSnapshot,
    };
  }

  const { totalCredits, totalUsage, keyUsage, usageWeekly, limitRemaining, limit } = result.value;
  const remaining = Math.max(0, totalCredits - totalUsage);
  const today = new Date(opts.now).toISOString().slice(0, 10);
  const samples = appendSample(history, { day: today, usage: keyUsage });

  const baseline = samples.find((s) => s.day < today) ?? null;
  const sampleSpanDays = baseline
    ? (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${baseline.day}T00:00:00Z`)) / DAY_MS
    : 0;
  // Dated samples of all-time `usage` give spend over the actual elapsed window.
  const sampledSpan = baseline !== null && sampleSpanDays > 0 && keyUsage >= baseline.usage
    ? { burn: (keyUsage - baseline.usage) / sampleSpanDays, spanDays: sampleSpanDays, source: "samples" as const }
    : null;
  // On the first run, or before an earlier sample is available, `usage_weekly`
  // divided by the time elapsed since Monday is the only measured span. It is
  // never divided by seven: early in the week that would overstate runway.
  const weekSpanDays = utcWeekElapsedDays(opts.now);
  const weekSpan = sampledSpan === null && weekSpanDays > 0
    ? { burn: usageWeekly / weekSpanDays, spanDays: weekSpanDays, source: "week" as const }
    : null;
  const span = sampledSpan ?? weekSpan;
  const measured = span !== null;
  const dailyBurn = span && span.burn > 0 ? span.burn : null;
  const runwayDays = dailyBurn !== null ? remaining / dailyBurn : null;
  const low = remaining <= 0 || (runwayDays !== null && runwayDays < OPENROUTER_LOW_RUNWAY_DAYS);
  const watch = !low && runwayDays !== null && runwayDays < OPENROUTER_WATCH_RUNWAY_DAYS;
  // Clear an open episode only on a real day-over-day measurement. When the
  // span is unknown, or the first-run week-to-date fallback is all there is,
  // the estimate is too short to say the balance recovered.
  const measuredFromSamples = sampledSpan !== null;
  const episode = low
    ? { eventKey: previousEpisode?.eventKey ?? `openrouter_credit_low_${opts.period}`, seenAt: opts.now }
    : previousEpisode && !measuredFromSamples
      ? { eventKey: previousEpisode.eventKey, seenAt: opts.now }
      : null;

  const spanLabel = span?.source === "week"
    ? `the ${fmtSpan(span.spanDays)} since Monday`
    : span
      ? `the last ${fmtSpan(span.spanDays)}`
      : null;
  const burnText = !measured || !spanLabel
    ? "spend unknown until a second daily sample is kept"
    : dailyBurn === null
      ? `no spend in ${spanLabel}`
      : `${fmtUsd(dailyBurn)} a day over ${spanLabel}`;
  const runwayText = runwayDays !== null
    ? `${runwayDays.toFixed(1)} days left`
    : remaining <= 0
      ? "account is empty"
      : burnText;
  const balanceText = `${fmtUsd(remaining)} left (${fmtUsd(totalCredits)} bought, ${fmtUsd(totalUsage)} used)`;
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
  const immediateAlerts: ImmediateAlertTrigger[] = low && episode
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
    // Without a measured span the runway is unknown, not passed.
    verdict: low ? "KILL" : watch ? "INCONCLUSIVE" : !measured ? "INCONCLUSIVE" : "PASS",
    needsAction: triggered.length > 0,
    cause: triggered.length > 0 ? creditSummary : undefined,
    nextAction: triggered.length > 0 ? TOP_UP : undefined,
    primaryValue: runwayDays !== null
      ? `${runwayDays.toFixed(1)} days (${fmtUsd(remaining)} left)`
      : `${fmtUsd(remaining)} left, ${burnText}`,
    primaryNumeric: runwayDays,
    guardrails,
    detailSlots: [
      {
        kind: "facts",
        title: "OpenRouter account credit",
        accent: low ? "red" : watch ? "amber" : "green",
        rows: [
          { label: "Account balance", value: balanceText },
          { label: "Daily spend (measured)", value: burnText },
          { label: "Days of credit left", value: runwayDays === null ? burnText : runwayDays.toFixed(1) },
          { label: "Relay key limit remaining", value: keyLimitText },
        ],
        note: `Days left divides the account balance by measured daily spend: the rise in the key's all-time usage between daily samples, over the actual elapsed span. Up to ${KEPT_SAMPLE_DAYS} days of samples are kept. The key's own limit can still show budget left when the account is empty.`,
      },
    ],
    immediateAlerts,
    snapshot: { episode, samples } satisfies OpenRouterCreditsReadoutSnapshot,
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
  passLine: `At least ${OPENROUTER_WATCH_RUNWAY_DAYS} days of credit left at the measured daily spend`,
  killLine: `Under ${OPENROUTER_LOW_RUNWAY_DAYS} days of credit left, or the account balance is empty`,
  window: { kind: "ongoing" },
  retireOnFinal: false,
  frozenBaseline: "2027-01-02 08:50 UTC: $16.74 left, $52.03 spent since Monday ($9.70 a day over 5.4 days), 1.7 days",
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
      currentSnapshot: ctx.currentSnapshot,
    });
  },
};
