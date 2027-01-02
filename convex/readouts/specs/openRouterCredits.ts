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
/** Readings older than this before the current one are dropped before burn is computed. */
const KEPT_SAMPLE_SPAN_MS = KEPT_SAMPLE_DAYS * DAY_MS;
/** A flat (zero-spend) window needs at least a day; a same-day recompute is not a measurement. */
const MIN_FLAT_SPAN_DAYS = 1;
/** The recent rate uses the latest sample at least this old, so same-day recomputes add no noise. */
const MIN_SHORT_RATE_SPAN_DAYS = 1;
/** A balance under this is effectively empty, even when HTTP 402 has stopped all spend. */
const NEARLY_EMPTY_ACCOUNT_USD = 1;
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

/** One timestamped reading of the account's all-time `total_usage`, taken once each UTC day. */
interface UsageSample {
  day: string;
  /** Epoch ms when the reading was taken; spend spans use this, not the calendar day. */
  at: number;
  usage: number;
  /** Credits bought on the account at the same reading; a top-up can clear a stalled low balance. */
  credits?: number;
}

/**
 * The open low-credit alert episode. `creditsAtOpen` is the latest credits
 * level recorded while the episode is low, so a top-up seen on a same-day
 * recompute is still recognised after the pre-top-up sample is replaced, while
 * a top-up that left the account low still counts as spent once it is.
 */
interface OpenRouterCreditsEpisode {
  eventKey: string;
  seenAt: number;
  creditsAtOpen?: number;
}

/**
 * Carried between daily runs: the open alert episode, so a continuing low
 * balance sends one email, and the timestamped usage samples behind the burn
 * rate. Samples come from the account-wide `total_usage` on `/api/v1/credits`,
 * so spend by any key on the account counts; `usage_weekly` restarts every
 * Monday and is only a first-run fallback.
 */
interface OpenRouterCreditsReadoutSnapshot {
  episode: OpenRouterCreditsEpisode | null;
  samples: UsageSample[];
}

const fmtUsd = (value: number): string => `$${value.toFixed(2)}`;
const fmtSpan = (days: number): string => {
  if (days < 1) {
    const hours = Math.max(1, Math.round(days * 24));
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return Number.isInteger(days) ? `${days} ${days === 1 ? "day" : "days"}` : `${days.toFixed(1)} days`;
};

function snapshotSamples(source: unknown): UsageSample[] {
  const raw = (source as Partial<OpenRouterCreditsReadoutSnapshot> | undefined)?.samples;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (s): s is UsageSample =>
      typeof s === "object" &&
      s !== null &&
      typeof s.day === "string" &&
      typeof s.at === "number" &&
      Number.isFinite(s.at) &&
      typeof s.usage === "number" &&
      Number.isFinite(s.usage) &&
      (s.credits === undefined || (typeof s.credits === "number" && Number.isFinite(s.credits))),
  );
}

function snapshotEpisode(source: unknown): OpenRouterCreditsEpisode | null {
  const episode = (source as Partial<OpenRouterCreditsReadoutSnapshot> | undefined)?.episode;
  if (!episode || typeof episode.eventKey !== "string" || typeof episode.seenAt !== "number") return null;
  return {
    eventKey: episode.eventKey,
    seenAt: episode.seenAt,
    ...(typeof episode.creditsAtOpen === "number" && Number.isFinite(episode.creditsAtOpen)
      ? { creditsAtOpen: episode.creditsAtOpen }
      : {}),
  };
}

/**
 * One sample per UTC day, oldest first, capped at {@link KEPT_SAMPLE_DAYS}
 * readings and {@link KEPT_SAMPLE_DAYS} days old.
 * `total_usage` is all-time account spend and only rises, so a reading lower
 * than an older one is a reset or a bad payload and is dropped rather than read
 * as negative spend.
 */
function appendSample(samples: UsageSample[], current: UsageSample): UsageSample[] {
  const byDay = new Map(samples.map((s) => [s.day, s]));
  byDay.set(current.day, current);
  return [...byDay.values()]
    .filter((s) => s.usage <= current.usage && s.at <= current.at)
    .filter((s) => s.at >= current.at - KEPT_SAMPLE_SPAN_MS)
    .sort((a, b) => a.at - b.at)
    .slice(-KEPT_SAMPLE_DAYS);
}

function mergeSamples(...sources: unknown[]): UsageSample[] {
  const byDay = new Map<string, UsageSample>();
  for (const source of sources) {
    for (const sample of snapshotSamples(source)) byDay.set(sample.day, sample);
  }
  return [...byDay.values()].sort((a, b) => a.at - b.at).slice(-KEPT_SAMPLE_DAYS);
}

/** Drops readings older than {@link KEPT_SAMPLE_DAYS} before `now`. */
function recentSamples(samples: UsageSample[], now: number): UsageSample[] {
  const cutoff = now - KEPT_SAMPLE_SPAN_MS;
  return samples.filter((s) => s.at >= cutoff && s.at < now);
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

  const { totalCredits, totalUsage, usageWeekly, limitRemaining, limit } = result.value;
  const remaining = Math.max(0, totalCredits - totalUsage);
  const today = new Date(opts.now).toISOString().slice(0, 10);
  // Select the baselines from the retained history BEFORE today's sample replaces
  // its own day: on the first sampling day, a same-day recompute must still see
  // the earlier reading instead of falling back to the relay key's usage_weekly.
  const prior = recentSamples(history, opts.now);
  // Account-wide spend: every key billing this account reduces the same balance.
  const samples = appendSample(history, { day: today, at: opts.now, usage: totalUsage, credits: totalCredits });

  const rateSince = (baseline: UsageSample | undefined): { burn: number; spanDays: number } | null => {
    if (!baseline) return null;
    const spanDays = (opts.now - baseline.at) / DAY_MS;
    if (spanDays <= 0) return null;
    const spent = totalUsage - baseline.usage;
    if (spent < 0) return null;
    // A zero-spend reading counts as a measurement only after a full day, so a
    // recompute minutes later cannot read zero spend and clear an open episode.
    if (spent === 0 && spanDays < MIN_FLAT_SPAN_DAYS) return null;
    return { burn: spent / spanDays, spanDays };
  };
  // Window average from the oldest kept reading, plus the rate since the most
  // recent earlier-day sample so a spend spike after a quiet week is not diluted.
  // Use the higher of the two rates for the runway.
  const earlierDaySample = [...prior]
    .reverse()
    .find((s) => (opts.now - s.at) / DAY_MS >= MIN_SHORT_RATE_SPAN_DAYS);
  const sampledRates = [rateSince(prior[0]), rateSince(earlierDaySample)]
    .filter((r): r is { burn: number; spanDays: number } => r !== null);
  const bestRate = sampledRates.reduce<{ burn: number; spanDays: number } | null>(
    (best, r) => (best === null || r.burn > best.burn ? r : best),
    null,
  );
  const sampledSpan = bestRate ? { ...bestRate, source: "samples" as const } : null;
  // On the first run, or before an earlier sample is available, the relay key's
  // `usage_weekly` divided by the time elapsed since Monday is the only measured
  // span. It is never divided by seven: early in the week that would overstate
  // runway. It leaves out any other key billing this account, so it is a
  // fallback only: it is labelled relay-key-only and never produces a PASS.
  const weekSpanDays = utcWeekElapsedDays(opts.now);
  const weekSpan = sampledSpan === null && weekSpanDays > 0
    ? { burn: usageWeekly / weekSpanDays, spanDays: weekSpanDays, source: "week" as const }
    : null;
  const span = sampledSpan ?? weekSpan;
  const measured = span !== null;
  const dailyBurn = span && span.burn > 0 ? span.burn : null;
  const runwayDays = dailyBurn !== null ? remaining / dailyBurn : null;
  const measuredFromSamples = sampledSpan !== null;
  // A nearly empty balance can stall at zero spend once OpenRouter returns HTTP
  // 402 on every call: treat it as low instead of passing on no measured burn.
  const nearlyEmpty = remaining > 0 && remaining < NEARLY_EMPTY_ACCOUNT_USD;
  // A top-up can clear a balance whose spend has stopped; without one, a flat
  // sample window keeps an open episode and keeps reporting it as low.
  const priorCredits = prior
    .map((s) => s.credits)
    .filter((c): c is number => typeof c === "number");
  const creditsRose = (priorCredits.length > 0 && totalCredits > Math.max(...priorCredits))
    // A same-day recompute replaces the pre-top-up sample, so remember the
    // credits level the open episode started from.
    || (previousEpisode?.creditsAtOpen !== undefined && totalCredits > previousEpisode.creditsAtOpen);
  const stalledWithoutTopUp = previousEpisode !== null && measuredFromSamples && dailyBurn === null && !creditsRose;
  const low = remaining <= 0 || nearlyEmpty || stalledWithoutTopUp || (runwayDays !== null && runwayDays < OPENROUTER_LOW_RUNWAY_DAYS);
  const watch = !low && runwayDays !== null && runwayDays < OPENROUTER_WATCH_RUNWAY_DAYS;
  // Clear an open episode only on a real account-wide sample measurement, and
  // never on a flat zero-spend window unless a top-up raised total_credits.
  const clearable = measuredFromSamples && (dailyBurn !== null || creditsRose);
  const episode: OpenRouterCreditsEpisode | null = low
    ? {
        // Unique per episode: a same-day top-up can clear an episode and a later
        // recompute can open a new one, which must not reuse the sent key.
        eventKey: previousEpisode?.eventKey ?? `openrouter_credit_low_${opts.period}_${opts.now}`,
        seenAt: opts.now,
        creditsAtOpen: totalCredits,
      }
    : previousEpisode && !clearable
      ? { ...previousEpisode, seenAt: opts.now }
      : null;

  const spanLabel = span?.source === "week"
    ? `the ${fmtSpan(span.spanDays)} since Monday (relay key only)`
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
      : nearlyEmpty
        ? "account is nearly empty"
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
    // Without a measured span the runway is unknown, not passed. The relay-key
    // week-to-date fallback alone is never a PASS either.
    verdict: low ? "KILL" : watch ? "INCONCLUSIVE" : !measured || span?.source === "week" ? "INCONCLUSIVE" : "PASS",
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
        note: `Days left divides the account balance by measured daily spend: the rise in the account's all-time total_usage between daily samples, over the actual elapsed time, using the higher of the window average and the rate since the latest earlier-day sample. Up to ${KEPT_SAMPLE_DAYS} days of samples are kept and older ones are dropped before burn is computed. Before an earlier account-wide sample exists, the estimate falls back to the relay key's own usage since Monday (relay key only) and cannot clear a low-balance episode. The key's own limit can still show budget left when the account is empty.`,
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
