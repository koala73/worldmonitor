import { type ClerkSignupsSnapshot, fetchClerkDailySignups } from "../adapters/clerk";
import { type UmamiEventsSnapshot, fetchUmamiDailyEvents } from "../adapters/umami";
import type {
  AdapterResult,
  DetailSlot,
  GuardrailResult,
  ReadoutPhase,
  ReadoutSpecDefinition,
  ReadoutVerdict,
  SpecEvaluation,
  SpecRunContext,
} from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;

export const ESCAPE_EXPERIMENT_START_MS = Date.parse("2026-11-30T04:21:00Z");
export const ESCAPE_EXPERIMENT_DAYS = 14;
export const ESCAPE_EXPERIMENT_END_MS = ESCAPE_EXPERIMENT_START_MS + ESCAPE_EXPERIMENT_DAYS * DAY_MS;
export const ESCAPE_READOUT_LAST_SEND_MS = ESCAPE_EXPERIMENT_END_MS + 7 * DAY_MS;

export const ESCAPE_BASELINE = {
  label: "2026-11-15 to 2026-11-28",
  accounts: 1438,
  days: 14,
  minDay: 57,
  maxDay: 204,
} as const;

export const ESCAPE_PASS_RISE_PCT = 15;
export const ESCAPE_KILL_RISE_PCT = 5;

export const ESCAPE_EVENTS = {
  shown: "sign-up-escape-shown",
  clicked: "sign-up-escape-clicked",
  completed: "sign-up-escape-completed",
} as const;

export interface AccountRise {
  perDay: number;
  baselinePerDay: number;
  risePct: number;
  band: "at_or_above_pass" | "between" | "below_kill";
}

export function computeAccountRise(newAccounts: number, windowMs: number): AccountRise | null {
  if (windowMs < DAY_MS) return null;
  const perDay = newAccounts / (windowMs / DAY_MS);
  const baselinePerDay = ESCAPE_BASELINE.accounts / ESCAPE_BASELINE.days;
  const risePct = ((perDay - baselinePerDay) / baselinePerDay) * 100;
  const band: AccountRise["band"] =
    risePct >= ESCAPE_PASS_RISE_PCT
      ? "at_or_above_pass"
      : risePct < ESCAPE_KILL_RISE_PCT
        ? "below_kill"
        : "between";
  return { perDay, baselinePerDay, risePct, band };
}

function fmtPct(num: number, denom: number): string {
  if (denom <= 0) return "n/a";
  return `${((num / denom) * 100).toFixed(1)}%`;
}

function fmtSignedPct(val: number): string {
  return `${val >= 0 ? "+" : ""}${val.toFixed(1)}%`;
}

export function evaluateSignUpEscape(
  umamiResult: AdapterResult<UmamiEventsSnapshot>,
  clerkResult: AdapterResult<ClerkSignupsSnapshot>,
  opts: { period: string; now: number },
): SpecEvaluation {
  const windowEndMs = Math.max(
    ESCAPE_EXPERIMENT_START_MS,
    Math.min(opts.now, ESCAPE_EXPERIMENT_END_MS),
  );
  const isFinal = opts.now >= ESCAPE_EXPERIMENT_END_MS;
  const elapsedDays = Math.min(
    ESCAPE_EXPERIMENT_DAYS,
    Math.max(1, Math.ceil((windowEndMs - ESCAPE_EXPERIMENT_START_MS) / DAY_MS)),
  );

  const umamiOk = umamiResult.error === null && umamiResult.value !== null;
  const clerkOk = clerkResult.error === null && clerkResult.value !== null;

  const umami = umamiOk ? umamiResult.value! : null;
  const clerk = clerkOk ? clerkResult.value! : null;

  const shown = umami ? (umami.totals[ESCAPE_EVENTS.shown] ?? 0) : null;
  const clicked = umami ? (umami.totals[ESCAPE_EVENTS.clicked] ?? 0) : null;
  const completed = umami ? (umami.totals[ESCAPE_EVENTS.completed] ?? 0) : null;

  const rise =
    clerk && clerk.fullDaysCount >= 1
      ? computeAccountRise(clerk.fullDaysAccounts, clerk.fullDaysCount * DAY_MS)
      : null;

  const guardrails: GuardrailResult[] = [
    {
      id: "umami_source",
      label: "Umami read",
      severity: "red",
      triggered: !umamiOk,
      summary: umamiOk
        ? `${umami!.days.length} UTC day slices read`
        : (umamiResult.error?.message ?? "umami source failed"),
    },
    {
      id: "clerk_source",
      label: "Clerk read",
      severity: "red",
      triggered: !clerkOk,
      summary: clerkOk
        ? `${clerk!.days.length} UTC day slices read`
        : (clerkResult.error?.message ?? "clerk source failed"),
    },
  ];

  let verdict: ReadoutVerdict;
  let phase: ReadoutPhase = isFinal ? "final" : "running";
  let needsAction = false;
  let nextAction: string | undefined;
  let cause: string | undefined;

  if (!umamiOk || !clerkOk) {
    verdict = "BROKEN";
    phase = "running"; // Never retire on a broken read so next run can retry
    needsAction = true;
    const failedParts: string[] = [];
    if (!umamiOk) failedParts.push(umamiResult.error?.message ?? "umami failed");
    if (!clerkOk) failedParts.push(clerkResult.error?.message ?? "clerk failed");
    cause = failedParts.join("; ");
    nextAction = `Investigate failed source (${[!umamiOk ? "umami" : null, !clerkOk ? "clerk" : null].filter(Boolean).join(", ")}) for #11510`;
  } else if (rise === null) {
    verdict = "INCONCLUSIVE";
    needsAction = isFinal;
    cause = "Fewer than 1 full UTC day in window";
    if (isFinal) nextAction = "Review #11510 (insufficient full-day Clerk data)";
  } else if (!isFinal) {
    verdict = "INCONCLUSIVE";
    needsAction = false;
    cause = `Day ${elapsedDays}/${ESCAPE_EXPERIMENT_DAYS}: new accounts ${fmtSignedPct(rise.risePct)} vs frozen baseline (${rise.perDay.toFixed(1)}/d vs ${rise.baselinePerDay.toFixed(1)}/d over ${clerk!.fullDaysCount} full day(s))`;
  } else if (rise.band === "at_or_above_pass") {
    verdict = "PASS";
    needsAction = true;
    cause = `New accounts ${fmtSignedPct(rise.risePct)} vs frozen baseline (${rise.perDay.toFixed(1)}/d vs ${rise.baselinePerDay.toFixed(1)}/d)`;
    nextAction = "Close #11510 and keep sign-up escape link";
  } else if (rise.band === "below_kill") {
    verdict = "KILL";
    needsAction = true;
    cause = `New accounts ${fmtSignedPct(rise.risePct)} vs frozen baseline (below +${ESCAPE_KILL_RISE_PCT}% kill line)`;
    nextAction = "Close #11510 and consider removing or reworking sign-up escape link";
  } else {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = `New accounts ${fmtSignedPct(rise.risePct)} (between +${ESCAPE_KILL_RISE_PCT}% kill and +${ESCAPE_PASS_RISE_PCT}% pass)`;
    nextAction = "Review #11510 inconclusive lift and decide keep vs iterate";
  }

  const primaryValue = rise
    ? `${fmtSignedPct(rise.risePct)} (${rise.perDay.toFixed(1)}/d)`
    : !clerkOk
      ? "n/a (clerk error)"
      : "n/a (<1 full day)";

  const vsPassKill = !umamiOk || !clerkOk
    ? `BROKEN (${[!umamiOk ? "umami" : null, !clerkOk ? "clerk" : null].filter(Boolean).join("+")})`
    : `pass >= +${ESCAPE_PASS_RISE_PCT}% · kill < +${ESCAPE_KILL_RISE_PCT}%`;

  const windowProgress = isFinal
    ? `final (${ESCAPE_EXPERIMENT_DAYS}/${ESCAPE_EXPERIMENT_DAYS}d)`
    : `day ${elapsedDays} of ${ESCAPE_EXPERIMENT_DAYS}`;

  const detailSlots: DetailSlot[] = [];

  if (!umamiOk) {
    detailSlots.push({
      kind: "alert_card",
      label: "Umami read failed",
      severity: "red",
      lines: [
        umamiResult.error?.message ?? "Umami read failed",
        "Escape funnel counts are hidden as n/a until a clean full-window read succeeds.",
      ],
    });
  }
  if (!clerkOk) {
    detailSlots.push({
      kind: "alert_card",
      label: "Clerk read failed",
      severity: "red",
      lines: [
        clerkResult.error?.message ?? "Clerk read failed",
        "New-account totals and lift are hidden as n/a until a clean full-window read succeeds.",
      ],
    });
  }

  const completedShare =
    completed !== null && clerk !== null && clerk.totalAccounts > 0
      ? fmtPct(completed, clerk.totalAccounts)
      : "n/a";

  detailSlots.push({
    kind: "facts",
    title: "New accounts vs frozen baseline",
    accent: !umamiOk || !clerkOk ? "red" : verdict === "PASS" ? "green" : "amber",
    rows: [
      {
        label: "Frozen baseline",
        value: `${ESCAPE_BASELINE.accounts.toLocaleString("en-US")} / ${ESCAPE_BASELINE.days}d (${(ESCAPE_BASELINE.accounts / ESCAPE_BASELINE.days).toFixed(1)}/d, range ${ESCAPE_BASELINE.minDay}–${ESCAPE_BASELINE.maxDay}/d, ${ESCAPE_BASELINE.label})`,
      },
      {
        label: "New accounts (all slices)",
        value: clerk ? clerk.totalAccounts.toLocaleString("en-US") : "n/a",
      },
      {
        label: "Full UTC days rate",
        value:
          clerk && rise
            ? `${clerk.fullDaysAccounts.toLocaleString("en-US")} / ${clerk.fullDaysCount}d (${rise.perDay.toFixed(1)}/d, ${fmtSignedPct(rise.risePct)})`
            : "n/a",
      },
      {
        label: "Escape completions",
        value:
          completed !== null
            ? `${completed.toLocaleString("en-US")} (${completedShare} of new accounts)`
            : "n/a",
      },
    ],
  });

  if (umami) {
    const dashShown = umami.totalsBySurface[ESCAPE_EVENTS.shown]?.dashboard ?? 0;
    const dashClicked = umami.totalsBySurface[ESCAPE_EVENTS.clicked]?.dashboard ?? 0;
    const dashCompleted = umami.totalsBySurface[ESCAPE_EVENTS.completed]?.dashboard ?? 0;
    const proShown = umami.totalsBySurface[ESCAPE_EVENTS.shown]?.proPage ?? 0;
    const proClicked = umami.totalsBySurface[ESCAPE_EVENTS.clicked]?.proPage ?? 0;
    const proCompleted = umami.totalsBySurface[ESCAPE_EVENTS.completed]?.proPage ?? 0;

    detailSlots.push({
      kind: "table",
      title: "Escape funnel by surface",
      headers: ["Surface", "Shown", "Clicked", "Completed", "CTR", "Done / Click"],
      rows: [
        [
          "dashboard",
          String(dashShown),
          String(dashClicked),
          String(dashCompleted),
          fmtPct(dashClicked, dashShown),
          fmtPct(dashCompleted, dashClicked),
        ],
        [
          "/pro",
          String(proShown),
          String(proClicked),
          String(proCompleted),
          fmtPct(proClicked, proShown),
          fmtPct(proCompleted, proClicked),
        ],
        [
          "Total",
          String(shown ?? 0),
          String(clicked ?? 0),
          String(completed ?? 0),
          fmtPct(clicked ?? 0, shown ?? 0),
          fmtPct(completed ?? 0, clicked ?? 0),
        ],
      ],
    });
  }

  const allDays = new Set<string>();
  for (const d of umami?.days ?? []) allDays.add(d.day);
  for (const d of clerk?.days ?? []) allDays.add(d.day);
  const sortedDays = [...allDays].sort();
  if (sortedDays.length > 0) {
    const uMap = new Map((umami?.days ?? []).map((d) => [d.day, d]));
    const cMap = new Map((clerk?.days ?? []).map((d) => [d.day, d]));
    detailSlots.push({
      kind: "table",
      title: "Per-day breakdown (UTC)",
      headers: ["Day", "Shown", "Clicked", "Completed", "New accounts", "Full day"],
      rows: sortedDays.map((day) => {
        const u = uMap.get(day);
        const c = cMap.get(day);
        const full = (u ?? c)?.isFullDay ? "yes" : "partial";
        return [
          day,
          u ? String(u.counts[ESCAPE_EVENTS.shown] ?? 0) : "n/a",
          u ? String(u.counts[ESCAPE_EVENTS.clicked] ?? 0) : "n/a",
          u ? String(u.counts[ESCAPE_EVENTS.completed] ?? 0) : "n/a",
          c ? String(c.newAccounts) : "n/a",
          full,
        ];
      }),
    });
  }

  detailSlots.push({
    kind: "note",
    title: "Caveats",
    lines: [
      "Baseline (1,438/14d) was frozen on 2026-11-30 because live Clerk counts fall as accounts are deleted.",
      "The rate uses whole UTC days only; partial edge days are excluded from the lift calculation.",
      "Umami event counts are lower bounds (ad blockers); Clerk new-account counts are ground truth.",
      "Baseline daily sign-ups ranged from 57 to 204/day, so small shifts can be noise.",
    ],
  });

  return {
    experimentId: "sign-up-escape",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase,
    needsAction,
    nextAction,
    cause,
    primaryLabel: "New accounts vs baseline",
    primaryValue,
    primaryNumeric: rise?.risePct ?? null,
    vsPassKill,
    windowProgress,
    guardrails,
    snapshot: {
      fullDays: clerk?.fullDaysCount ?? null,
      fullDayAccounts: clerk?.fullDaysAccounts ?? null,
      risePct: rise?.risePct ?? null,
      escapeCompleted: completed,
    },
    detailSlots,
    immediateAlerts: [],
  };
}

export const signUpEscapeSpec: ReadoutSpecDefinition = {
  id: "sign-up-escape",
  title: 'Sign-in "Create an account" escape',
  linkedIssue: 11510,
  hypothesis:
    'Adding a "Create an account" escape link on the sign-in code card raises new accounts >= +15% over the frozen 14-day baseline.',
  primaryMetric: { id: "new_accounts_rise_pct", label: "New accounts vs baseline", unit: "%" },
  guardrails: [
    { id: "umami_source", label: "Umami read", severity: "red" },
    { id: "clerk_source", label: "Clerk read", severity: "red" },
  ],
  passLine: ">= +15% new accounts/day vs frozen baseline (102.7/d)",
  killLine: "< +5% new accounts/day vs frozen baseline",
  window: {
    kind: "fixed",
    startMs: ESCAPE_EXPERIMENT_START_MS,
    endMs: ESCAPE_EXPERIMENT_END_MS,
    graceEndMs: ESCAPE_READOUT_LAST_SEND_MS,
    days: ESCAPE_EXPERIMENT_DAYS,
  },
  retireOnFinal: true,
  frozenBaseline: "1,438 new accounts / 14 full UTC days (2026-11-15..2026-11-28, range 57–204/d)",
  minimumSample: "14-day window (whole UTC days >= 1 for interim rate)",
  dataSources: ["umami", "clerk"],
  // Daily, not weekly: a weekly Monday 02:00 run caches one snapshot that every
  // digest until Sunday repeats, and Monday 2026-12-14 02:00 falls before the
  // window ends at 04:21, which pushed the final verdict to 2026-12-21.
  cadence: { kind: "daily" },
  schedule: {
    upstream: "Live Umami escape events + Clerk daily signups (fixed 14d window)",
  },
  specVersion: 2,

  async isActive(ctx: SpecRunContext) {
    if (ctx.now < ESCAPE_EXPERIMENT_START_MS) {
      return { active: false, reason: "before_window_start" };
    }
    if (ctx.now >= ESCAPE_READOUT_LAST_SEND_MS) {
      return { active: false, reason: "window_grace_elapsed" };
    }
    return { active: true };
  },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const windowEndMs = Math.max(
      ESCAPE_EXPERIMENT_START_MS,
      Math.min(ctx.now, ESCAPE_EXPERIMENT_END_MS),
    );
    const perSourceBudget = Math.min(ctx.budgetMs, 180_000);
    const [umamiResult, clerkResult] = await Promise.all([
      fetchUmamiDailyEvents({
        windowStartMs: ESCAPE_EXPERIMENT_START_MS,
        windowEndMs,
        eventNames: [ESCAPE_EVENTS.shown, ESCAPE_EVENTS.clicked, ESCAPE_EVENTS.completed],
        includeSurfaceSplit: true,
        username: ctx.env?.UMAMI_API_USERNAME,
        password: ctx.env?.UMAMI_API_PASSWORD,
        fetchImpl: ctx.fetchImpl,
        coordinator: ctx.umamiCoordinator,
        budgetMs: perSourceBudget,
        now: ctx.now,
      }),
      fetchClerkDailySignups({
        windowStartMs: ESCAPE_EXPERIMENT_START_MS,
        windowEndMs,
        secretKey: ctx.env?.CLERK_SECRET_KEY,
        fetchImpl: ctx.fetchImpl,
        budgetMs: perSourceBudget,
        now: ctx.now,
      }),
    ]);

    return evaluateSignUpEscape(umamiResult, clerkResult, { period: ctx.period, now: ctx.now });
  },
};
