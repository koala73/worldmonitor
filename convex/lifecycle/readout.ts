/**
 * Weekly signup lifecycle experiment readout (#11549).
 *
 * Paginates `lifecycleEnrollments` by cohort (`treatment` vs `holdout`) in
 * bounded read-only pages, joins each account's live return, trial, follow,
 * active paid, email-ledger, click, and suppression state, and emails an
 * aggregate scorecard to the owner inbox every Monday at 14:00 UTC (plus
 * on-demand via `getLifecycleExperimentReadout` / `sendWeeklyLifecycleReadout`).
 *
 * Contains aggregate counts and rates only — never per-user PII.
 */

import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { isReservedTestEmailDomain } from "../broadcast/_reservedTestEmail";
import { ResendSendError, sendResendEmail } from "../lib/resendEmail";
import { hasAccessAt } from "../payments/subscriptionHelpers";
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
import { LIFECYCLE_STAGES, type LifecycleStage } from "./copy";
import {
  getEffectiveLifecycleCutoffMs,
  isLifecycleSendingEnabled,
  type LifecycleCohort,
} from "./enrollment";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const DAY2_MATURE_MS = 2 * DAY_MS;
export const DAY2_RETURN_OFFSET_MS = 1 * DAY_MS;
export const DAY8_MATURE_MS = 8 * DAY_MS;
export const DAY8_RETURN_OFFSET_MS = 7 * DAY_MS;
export const MIN_ZTEST_PER_COHORT = 20;

export const READOUT_PAGE_SIZE = 50;
export const READOUT_MAX_PAGES_PER_COHORT = 400;
/** Bound retries inside Resend's 24h idempotency-key retention window. */
export const WEEKLY_READOUT_RETRY_MAX_AGE_MS = 20 * HOUR_MS;
/**
 * Scheduled retry backoff for transient Resend failures (total 10h15m,
 * comfortably inside `WEEKLY_READOUT_RETRY_MAX_AGE_MS`).
 */
export const WEEKLY_READOUT_RETRY_DELAYS_MS: readonly number[] = [
  15 * 60_000,
  1 * HOUR_MS,
  3 * HOUR_MS,
  6 * HOUR_MS,
];
/**
 * After lifecycle sending is switched off to wind down the experiment, keep
 * sending weekly readouts until the last enrolled account finishes a full
 * 30-day evaluation window plus one 7-day weekly cron cadence.
 */
export const WIND_DOWN_FINAL_READOUT_GRACE_MS = 37 * DAY_MS;

export const ADMIN_EMAIL = "elie@worldmonitor.app";
const READOUT_FROM = "World Monitor <noreply@worldmonitor.app>";

export interface CohortMetrics {
  enrolled: number;
  verified: number;
  d0Shown: number;
  d0TrialStarted: number;
  d0CountryFollowed: number;
  d0Dismissed: number;
  followedCountry: number;
  trialStarted: number;
  trialSourceD0: number;
  trialSourceS0: number;
  trialSourceSettings: number;
  paid: number;
  unsubscribed: number;
  bouncedOrComplained: number;
  matureDay2: number;
  returnedDay2: number;
  matureDay8: number;
  returnedDay8: number;
  uniqueUsersEmailed: number;
  uniqueUsersClicked: number;
  holdoutLeakSent: number;
}

export interface StageMetrics {
  sent: number;
  skipped: number;
  held: number;
  claimed: number;
  abandoned: number;
}

export interface ReturnLiftStats {
  treatmentMature: number;
  treatmentReturned: number;
  treatmentRate: number | null;
  holdoutMature: number;
  holdoutReturned: number;
  holdoutRate: number | null;
  diffPp: number | null;
  relativeLiftPct: number | null;
  zScore: number | null;
  pValue: number | null;
}

export interface LifecycleExperimentReadout {
  generatedAt: number;
  cutoffMs: number;
  enabled: boolean;
  truncated: boolean;
  treatmentTruncated: boolean;
  holdoutTruncated: boolean;
  treatment: CohortMetrics;
  holdout: CohortMetrics;
  stages: Record<LifecycleStage, StageMetrics>;
  topSkipReasons: Array<{ reason: string; count: number }>;
  day8ReturnComparison: ReturnLiftStats;
  day2ReturnComparison: ReturnLiftStats;
}

export interface ReadoutEmailPayload {
  to: string;
  subject: string;
  html: string;
  text: string;
}

interface ReadoutPageResult {
  metrics: CohortMetrics;
  stages: Record<LifecycleStage, StageMetrics>;
  skipReasons: Record<string, number>;
  isDone: boolean;
  continueCursor: string;
}

export function emptyCohortMetrics(): CohortMetrics {
  return {
    enrolled: 0,
    verified: 0,
    d0Shown: 0,
    d0TrialStarted: 0,
    d0CountryFollowed: 0,
    d0Dismissed: 0,
    followedCountry: 0,
    trialStarted: 0,
    trialSourceD0: 0,
    trialSourceS0: 0,
    trialSourceSettings: 0,
    paid: 0,
    unsubscribed: 0,
    bouncedOrComplained: 0,
    matureDay2: 0,
    returnedDay2: 0,
    matureDay8: 0,
    returnedDay8: 0,
    uniqueUsersEmailed: 0,
    uniqueUsersClicked: 0,
    holdoutLeakSent: 0,
  };
}

export function emptyStages(): Record<LifecycleStage, StageMetrics> {
  return {
    s0: { sent: 0, skipped: 0, held: 0, claimed: 0, abandoned: 0 },
    s1: { sent: 0, skipped: 0, held: 0, claimed: 0, abandoned: 0 },
    s2: { sent: 0, skipped: 0, held: 0, claimed: 0, abandoned: 0 },
    s3: { sent: 0, skipped: 0, held: 0, claimed: 0, abandoned: 0 },
    s4: { sent: 0, skipped: 0, held: 0, claimed: 0, abandoned: 0 },
  };
}

function mergeCohortMetrics(target: CohortMetrics, delta: CohortMetrics): void {
  target.enrolled += delta.enrolled;
  target.verified += delta.verified;
  target.d0Shown += delta.d0Shown;
  target.d0TrialStarted += delta.d0TrialStarted;
  target.d0CountryFollowed += delta.d0CountryFollowed;
  target.d0Dismissed += delta.d0Dismissed;
  target.followedCountry += delta.followedCountry;
  target.trialStarted += delta.trialStarted;
  target.trialSourceD0 += delta.trialSourceD0;
  target.trialSourceS0 += delta.trialSourceS0;
  target.trialSourceSettings += delta.trialSourceSettings;
  target.paid += delta.paid;
  target.unsubscribed += delta.unsubscribed;
  target.bouncedOrComplained += delta.bouncedOrComplained;
  target.matureDay2 += delta.matureDay2;
  target.returnedDay2 += delta.returnedDay2;
  target.matureDay8 += delta.matureDay8;
  target.returnedDay8 += delta.returnedDay8;
  target.uniqueUsersEmailed += delta.uniqueUsersEmailed;
  target.uniqueUsersClicked += delta.uniqueUsersClicked;
  target.holdoutLeakSent += delta.holdoutLeakSent;
}

function mergeStageMetrics(
  target: Record<LifecycleStage, StageMetrics>,
  delta: Record<LifecycleStage, StageMetrics>,
): void {
  for (const stage of LIFECYCLE_STAGES) {
    target[stage].sent += delta[stage].sent;
    target[stage].skipped += delta[stage].skipped;
    target[stage].held += delta[stage].held;
    target[stage].claimed += delta[stage].claimed;
    target[stage].abandoned += delta[stage].abandoned;
  }
}

/** Abramowitz & Stegun 7.1.26 erfc approximation (max error < 1.5e-7). */
function erfcApprox(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t *
                                  (1.48851587 +
                                    t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? ans : 2 - ans;
}

/** Two-proportion z-test for treatment vs holdout return rates. */
export function computeReturnLift(
  treatment: { returned: number; mature: number },
  holdout: { returned: number; mature: number },
): ReturnLiftStats {
  const treatmentRate = treatment.mature > 0 ? treatment.returned / treatment.mature : null;
  const holdoutRate = holdout.mature > 0 ? holdout.returned / holdout.mature : null;
  const diffPp =
    treatmentRate !== null && holdoutRate !== null
      ? (treatmentRate - holdoutRate) * 100
      : null;
  const relativeLiftPct =
    treatmentRate !== null && holdoutRate !== null && holdoutRate > 0
      ? ((treatmentRate - holdoutRate) / holdoutRate) * 100
      : null;

  let zScore: number | null = null;
  let pValue: number | null = null;
  if (
    treatment.mature >= MIN_ZTEST_PER_COHORT &&
    holdout.mature >= MIN_ZTEST_PER_COHORT &&
    treatmentRate !== null &&
    holdoutRate !== null
  ) {
    const pooled =
      (treatment.returned + holdout.returned) / (treatment.mature + holdout.mature);
    const se = Math.sqrt(
      pooled * (1 - pooled) * (1 / treatment.mature + 1 / holdout.mature),
    );
    if (se > 0) {
      zScore = (treatmentRate - holdoutRate) / se;
      pValue = Math.min(1, Math.max(0, erfcApprox(Math.abs(zScore) / Math.SQRT2)));
    }
  }

  return {
    treatmentMature: treatment.mature,
    treatmentReturned: treatment.returned,
    treatmentRate,
    holdoutMature: holdout.mature,
    holdoutReturned: holdout.returned,
    holdoutRate,
    diffPp,
    relativeLiftPct,
    zScore,
    pValue,
  };
}

/** ISO-8601 UTC week identifier (e.g., `2026-W50`) for weekly idempotency. */
export function isoWeekKey(ms: number): string {
  const date = new Date(ms);
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNum = Math.ceil(((utc.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNum).padStart(2, "0")}`;
}

function formatPct(num: number, denom: number): string {
  if (denom <= 0) return "n/a";
  return `${((num / denom) * 100).toFixed(1)}%`;
}

function formatCountWithPct(num: number, denom: number): string {
  if (denom <= 0) return String(num);
  return `${num} (${((num / denom) * 100).toFixed(1)}%)`;
}

function formatDiffPp(diffPp: number | null): string {
  if (diffPp === null) return "n/a";
  const sign = diffPp >= 0 ? "+" : "";
  return `${sign}${diffPp.toFixed(1)} pp`;
}

function formatPValue(stats: ReturnLiftStats): string {
  if (stats.treatmentMature < MIN_ZTEST_PER_COHORT || stats.holdoutMature < MIN_ZTEST_PER_COHORT) {
    return `early (need >=${MIN_ZTEST_PER_COHORT}/arm)`;
  }
  if (stats.pValue === null) return "n/a";
  if (stats.pValue < 0.001) return "p < 0.001";
  return `p = ${stats.pValue.toFixed(3)}`;
}

function formatUtcTimestamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

function renderComparisonTableRow(label: string, treatmentCell: string, holdoutCell: string): string {
  return `<tr>
    <td style="padding: 6px 10px 6px 0; font-size: 12px; color: #999; border-bottom: 1px solid #1a1a1a;">${escapeEmailHtml(label)}</td>
    <td style="padding: 6px 10px; font-size: 13px; color: #e5e5e5; text-align: right; border-bottom: 1px solid #1a1a1a; font-variant-numeric: tabular-nums;">${escapeEmailHtml(treatmentCell)}</td>
    <td style="padding: 6px 0 6px 10px; font-size: 13px; color: #e5e5e5; text-align: right; border-bottom: 1px solid #1a1a1a; font-variant-numeric: tabular-nums;">${escapeEmailHtml(holdoutCell)}</td>
  </tr>`;
}

function renderStageRow(stage: LifecycleStage, m: StageMetrics): string {
  return `<tr>
    <td style="padding: 6px 8px 6px 0; font-size: 12px; font-weight: 700; color: #e5e5e5; text-transform: uppercase; border-bottom: 1px solid #1a1a1a;">${escapeEmailHtml(stage)}</td>
    <td style="padding: 6px 8px; font-size: 13px; color: #4ade80; text-align: right; border-bottom: 1px solid #1a1a1a;">${m.sent}</td>
    <td style="padding: 6px 8px; font-size: 13px; color: #999; text-align: right; border-bottom: 1px solid #1a1a1a;">${m.skipped}</td>
    <td style="padding: 6px 8px; font-size: 13px; color: #f59e0b; text-align: right; border-bottom: 1px solid #1a1a1a;">${m.held}</td>
    <td style="padding: 6px 0 6px 8px; font-size: 13px; color: ${m.abandoned > 0 ? EMAIL_RED : "#666"}; text-align: right; border-bottom: 1px solid #1a1a1a;">${m.abandoned}</td>
  </tr>`;
}

export function buildLifecycleReadoutEmail(readout: LifecycleExperimentReadout): {
  subject: string;
  html: string;
  text: string;
} {
  const t = readout.treatment;
  const h = readout.holdout;
  const total = t.enrolled + h.enrolled;
  const d8 = readout.day8ReturnComparison;
  const d2 = readout.day2ReturnComparison;
  const hasLeak = h.holdoutLeakSent > 0;
  const holdoutUnverified = !hasLeak && readout.holdoutTruncated;

  const tD8Pct = formatPct(d8.treatmentReturned, d8.treatmentMature);
  const hD8Pct = formatPct(d8.holdoutReturned, d8.holdoutMature);
  const d8Lift = formatDiffPp(d8.diffPp);
  const d8Rel =
    d8.relativeLiftPct !== null
      ? ` (${d8.relativeLiftPct >= 0 ? "+" : ""}${d8.relativeLiftPct.toFixed(0)}% rel)`
      : "";
  const hasMatureComparison =
    d8.treatmentMature >= MIN_ZTEST_PER_COHORT && d8.holdoutMature >= MIN_ZTEST_PER_COHORT;
  const d8Significance = d8.pValue !== null ? formatPValue(d8) : "p = n/a";

  const subject = hasLeak
    ? `[WM] [ALERT] Lifecycle readout: HOLDOUT LEAK (${h.holdoutLeakSent}) — ${total}${readout.truncated ? "+" : ""} enrolled`
    : readout.truncated
      ? `[WM] Lifecycle readout (partial sample): ${total}+ enrolled`
      : hasMatureComparison
        ? `[WM] Lifecycle readout: Day 8+ return ${tD8Pct} vs ${hD8Pct} (${d8Lift}, ${d8Significance}, n=${total})`
        : `[WM] Lifecycle readout (early, n=${total}): ${formatPct(t.trialStarted, t.enrolled)} trial, ${formatPct(t.followedCountry, t.enrolled)} follow`;

  const preheader = hasLeak
    ? `ALERT: ${h.holdoutLeakSent} email(s) sent to holdout accounts (${total}${readout.truncated ? "+" : ""} enrolled)`
    : readout.truncated
      ? `Partial sample (pagination cap reached) · ${total}+ enrolled · open for cohort breakdown`
      : hasMatureComparison
        ? `${total} enrolled · Day 8+ return ${tD8Pct} vs ${hD8Pct} (${d8Lift}, ${d8Significance})`
        : `Early phase (${d8.treatmentMature} treatment / ${d8.holdoutMature} holdout Day 8+ mature; need >=${MIN_ZTEST_PER_COHORT}/arm) · ${total} enrolled`;

  const accent = hasLeak
    ? EMAIL_RED
    : readout.truncated || !hasMatureComparison
      ? EMAIL_AMBER
      : EMAIL_ACCENT;

  const title = hasLeak
    ? `Holdout leak detected: ${h.holdoutLeakSent} email(s) sent to holdout`
    : readout.truncated
      ? `Signup lifecycle experiment readout (partial sample: ${total}+ enrolled)`
      : `Signup lifecycle experiment readout (${total} enrolled)`;

  const sendingLabel = readout.enabled
    ? "ON"
    : total > 0
      ? "OFF (wind-down readout)"
      : "OFF";
  const intro = `Live scan at ${formatUtcTimestamp(readout.generatedAt)} · Cutoff ${formatUtcTimestamp(readout.cutoffMs)} · Sending ${sendingLabel} · Split ${formatPct(t.enrolled, total)} / ${formatPct(h.enrolled, total)}`;

  const warnings: string[] = [];
  if (hasLeak) {
    warnings.push(
      emailCard(
        `<div style="font-size: 13px; color: #fca5a5; line-height: 1.5;">Holdout integrity alert: <strong>${h.holdoutLeakSent}</strong> lifecycle email(s) have <code>status="sent"</code> for holdout accounts. Investigate immediately before trusting lift numbers.</div>`,
        { label: "Guardrail Alert", color: EMAIL_RED },
      ),
    );
  }
  if (holdoutUnverified) {
    warnings.push(
      emailCard(
        `<div style="font-size: 13px; color: #fde68a; line-height: 1.5;">Holdout guardrail incomplete: the holdout scan hit the pagination cap (${READOUT_MAX_PAGES_PER_COHORT * READOUT_PAGE_SIZE} accounts). Zero leaks were found in the scanned prefix, but accounts beyond the cap were not checked.</div>`,
        { label: "Holdout Integrity Unverified", color: EMAIL_AMBER },
      ),
    );
  }
  if (readout.truncated) {
    const arms = [
      readout.treatmentTruncated ? "treatment" : null,
      readout.holdoutTruncated ? "holdout" : null,
    ]
      .filter(Boolean)
      .join(" and ");
    warnings.push(
      emailCard(
        `<div style="font-size: 13px; color: #fde68a; line-height: 1.5;">Readout hit the per-cohort pagination cap (${READOUT_MAX_PAGES_PER_COHORT * READOUT_PAGE_SIZE} accounts/arm) on ${escapeEmailHtml(arms)}. Cross-cohort comparisons below reflect only the oldest prefix sample.</div>`,
        { label: "Partial Sample", color: EMAIL_AMBER },
      ),
    );
  }

  const returnFacts = emailFacts(
    emailFactRow(
      "Day 8+ return",
      `<strong>${escapeEmailHtml(formatCountWithPct(d8.treatmentReturned, d8.treatmentMature))}</strong> treatment vs <strong>${escapeEmailHtml(formatCountWithPct(d8.holdoutReturned, d8.holdoutMature))}</strong> holdout`,
    ) +
      emailFactRow(
        "Day 8+ lift",
        `${escapeEmailHtml(d8Lift + d8Rel)} · ${escapeEmailHtml(formatPValue(d8))}`,
      ) +
      emailFactRow(
        "Day 2+ return",
        `${escapeEmailHtml(formatCountWithPct(d2.treatmentReturned, d2.treatmentMature))} treatment vs ${escapeEmailHtml(formatCountWithPct(d2.holdoutReturned, d2.holdoutMature))} holdout (${escapeEmailHtml(formatDiffPp(d2.diffPp))}, ${escapeEmailHtml(formatPValue(d2))})`,
      ),
  );

  const holdoutLeakCell = holdoutUnverified
    ? "0 found (scan incomplete)"
    : hasLeak && readout.holdoutTruncated
      ? `${h.holdoutLeakSent}+ (scan incomplete)`
      : String(h.holdoutLeakSent);

  const funnelTable = `<table cellpadding="0" cellspacing="0" border="0" width="100%" role="presentation">
    <tr>
      <th style="padding: 0 10px 8px 0; text-align: left; font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Metric</th>
      <th style="padding: 0 10px 8px; text-align: right; font-size: 10px; color: #4ade80; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Treatment (80%)</th>
      <th style="padding: 0 0 8px 10px; text-align: right; font-size: 10px; color: #888; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Holdout (20%)</th>
    </tr>
    ${renderComparisonTableRow("Enrolled", `${t.enrolled}${readout.treatmentTruncated ? "+" : ""}`, `${h.enrolled}${readout.holdoutTruncated ? "+" : ""}`)}
    ${renderComparisonTableRow("Email verified", formatCountWithPct(t.verified, t.enrolled), formatCountWithPct(h.verified, h.enrolled))}
    ${renderComparisonTableRow("Followed >= 1 country", formatCountWithPct(t.followedCountry, t.enrolled), formatCountWithPct(h.followedCountry, h.enrolled))}
    ${renderComparisonTableRow("Started 7-day trial", formatCountWithPct(t.trialStarted, t.enrolled), formatCountWithPct(h.trialStarted, h.enrolled))}
    ${renderComparisonTableRow("Active Paid / Pro", formatCountWithPct(t.paid, t.enrolled), formatCountWithPct(h.paid, h.enrolled))}
    ${renderComparisonTableRow("Unsubscribed", formatCountWithPct(t.unsubscribed, t.enrolled), formatCountWithPct(h.unsubscribed, h.enrolled))}
    ${renderComparisonTableRow("Bounce / complaint", formatCountWithPct(t.bouncedOrComplained, t.enrolled), formatCountWithPct(h.bouncedOrComplained, h.enrolled))}
    ${renderComparisonTableRow("Holdout emails sent", "—", holdoutLeakCell)}
  </table>`;

  const d0Unacted = Math.max(
    0,
    t.d0Shown - t.d0TrialStarted - t.d0CountryFollowed - t.d0Dismissed,
  );
  const d0Facts = emailFacts(
    emailFactRow("D0 shown", escapeEmailHtml(formatCountWithPct(t.d0Shown, t.enrolled))) +
      emailFactRow("Started trial", escapeEmailHtml(formatCountWithPct(t.d0TrialStarted, t.d0Shown))) +
      emailFactRow(
        "Followed country",
        escapeEmailHtml(formatCountWithPct(t.d0CountryFollowed, t.d0Shown)),
      ) +
      emailFactRow("Dismissed", escapeEmailHtml(formatCountWithPct(t.d0Dismissed, t.d0Shown))) +
      emailFactRow("No action yet", escapeEmailHtml(String(d0Unacted))) +
      emailFactRow(
        "Trial sources",
        escapeEmailHtml(
          `D0: ${t.trialSourceD0} · S0 link: ${t.trialSourceS0} · Settings: ${t.trialSourceSettings}`,
        ),
      ),
  );

  const stageTable = `<table cellpadding="0" cellspacing="0" border="0" width="100%" role="presentation">
    <tr>
      <th style="padding: 0 8px 8px 0; text-align: left; font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Stage</th>
      <th style="padding: 0 8px 8px; text-align: right; font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Sent</th>
      <th style="padding: 0 8px 8px; text-align: right; font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Skipped</th>
      <th style="padding: 0 8px 8px; text-align: right; font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Held</th>
      <th style="padding: 0 0 8px 8px; text-align: right; font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Abandoned</th>
    </tr>
    ${LIFECYCLE_STAGES.map((stage) => renderStageRow(stage, readout.stages[stage])).join("\n")}
  </table>`;

  const topSkipsText =
    readout.topSkipReasons.length > 0
      ? readout.topSkipReasons.map((r) => `${r.reason}: ${r.count}`).join(" · ")
      : "none";

  const clickNote = `Unique lifecycle email clickers: ${formatCountWithPct(t.uniqueUsersClicked, t.uniqueUsersEmailed)} (${t.uniqueUsersClicked} of ${t.uniqueUsersEmailed} emailed treatment users). Open tracking is off on the sending domain.`;
  const returnBasisNote = "Return rates reflect live users.lastSeenAt as of the scan time.";

  const html = emailFrame({
    preheader,
    kicker: "Experiment readout",
    accent,
    bodyHtml: `${emailHeading(title, escapeEmailHtml(intro))}
      ${warnings.join("\n")}
      ${emailCard(`${returnFacts}${emailNote(escapeEmailHtml(returnBasisNote))}`, { label: "Primary Metric — Return Rate (Mature Accounts)", color: accent })}
      ${emailCard(funnelTable, { label: "Cohort Funnel (Treatment vs Holdout)", color: EMAIL_ACCENT })}
      ${emailCard(d0Facts, { label: "D0 Post-Signup Screen (Treatment)", color: EMAIL_ACCENT })}
      ${emailCard(
        `${stageTable}${emailNote(escapeEmailHtml(clickNote))}${emailNote(escapeEmailHtml(`Top skip reasons: ${topSkipsText}`))}`,
        { label: "S0–S4 Email Ledger (Treatment)", color: EMAIL_AMBER },
      )}
      ${emailNote("On-demand CLI: npx convex run lifecycle/readout:getLifecycleExperimentReadout '{}'")}`,
    footerNote: "Sent weekly to the World Monitor owner inbox by the lifecycle-experiment-readout cron (#11549).",
  });

  const textLines = [
    title,
    intro,
    "",
    ...(hasLeak ? [`[ALERT] HOLDOUT LEAK: ${h.holdoutLeakSent} email(s) sent to holdout accounts`, ""] : []),
    ...(holdoutUnverified
      ? ["[WARNING] Holdout guardrail incomplete: holdout scan reached the pagination cap; zero leaks found in scanned prefix only.", ""]
      : []),
    ...(readout.truncated
      ? [`[WARNING] Partial sample: hit ${READOUT_MAX_PAGES_PER_COHORT * READOUT_PAGE_SIZE} accounts/arm cap.`, ""]
      : []),
    "PRIMARY METRIC — RETURN RATE (MATURE ACCOUNTS)",
    `  Day 8+ return: treatment ${formatCountWithPct(d8.treatmentReturned, d8.treatmentMature)} vs holdout ${formatCountWithPct(d8.holdoutReturned, d8.holdoutMature)} (${d8Lift}${d8Rel}, ${formatPValue(d8)})`,
    `  Day 2+ return: treatment ${formatCountWithPct(d2.treatmentReturned, d2.treatmentMature)} vs holdout ${formatCountWithPct(d2.holdoutReturned, d2.holdoutMature)} (${formatDiffPp(d2.diffPp)}, ${formatPValue(d2)})`,
    `  ${returnBasisNote}`,
    "",
    "COHORT FUNNEL (TREATMENT vs HOLDOUT)",
    `  Enrolled:           ${t.enrolled}${readout.treatmentTruncated ? "+" : ""} vs ${h.enrolled}${readout.holdoutTruncated ? "+" : ""}`,
    `  Email verified:     ${formatCountWithPct(t.verified, t.enrolled)} vs ${formatCountWithPct(h.verified, h.enrolled)}`,
    `  Followed country:   ${formatCountWithPct(t.followedCountry, t.enrolled)} vs ${formatCountWithPct(h.followedCountry, h.enrolled)}`,
    `  Started trial:      ${formatCountWithPct(t.trialStarted, t.enrolled)} vs ${formatCountWithPct(h.trialStarted, h.enrolled)}`,
    `  Active Paid / Pro:  ${formatCountWithPct(t.paid, t.enrolled)} vs ${formatCountWithPct(h.paid, h.enrolled)}`,
    `  Unsubscribed:       ${formatCountWithPct(t.unsubscribed, t.enrolled)} vs ${formatCountWithPct(h.unsubscribed, h.enrolled)}`,
    `  Bounce / complaint: ${formatCountWithPct(t.bouncedOrComplained, t.enrolled)} vs ${formatCountWithPct(h.bouncedOrComplained, h.enrolled)}`,
    `  Holdout leak sent:  ${holdoutLeakCell}`,
    "",
    "D0 POST-SIGNUP SCREEN (TREATMENT)",
    `  Shown: ${formatCountWithPct(t.d0Shown, t.enrolled)} | Trial: ${formatCountWithPct(t.d0TrialStarted, t.d0Shown)} | Follow: ${formatCountWithPct(t.d0CountryFollowed, t.d0Shown)} | Dismissed: ${formatCountWithPct(t.d0Dismissed, t.d0Shown)}`,
    `  Trial sources: D0=${t.trialSourceD0}, S0=${t.trialSourceS0}, Settings=${t.trialSourceSettings}`,
    "",
    "S0-S4 EMAIL LEDGER (TREATMENT)",
    ...LIFECYCLE_STAGES.map((stage) => {
      const m = readout.stages[stage];
      return `  ${stage.toUpperCase()}: sent=${m.sent} skipped=${m.skipped} held=${m.held} abandoned=${m.abandoned}`;
    }),
    `  ${clickNote}`,
    `  Top skip reasons: ${topSkipsText}`,
  ];

  return { subject, html, text: textLines.join("\n") };
}

export const readLifecycleReadoutPage = internalQuery({
  args: {
    cohort: v.union(v.literal("treatment"), v.literal("holdout")),
    now: v.number(),
    cursor: v.union(v.string(), v.null()),
    pageSize: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<ReadoutPageResult> => {
    const numItems = Math.max(1, Math.min(args.pageSize ?? READOUT_PAGE_SIZE, READOUT_PAGE_SIZE));
    const page = await ctx.db
      .query("lifecycleEnrollments")
      .withIndex("by_cohort_enrolledAt", (q) =>
        q.eq("cohort", args.cohort).lte("enrolledAt", args.now),
      )
      .paginate({ numItems, cursor: args.cursor });

    const metrics = emptyCohortMetrics();
    const stages = emptyStages();
    const skipReasons: Record<string, number> = {};

    for (const enrollment of page.page) {
      metrics.enrolled += 1;
      if (enrollment.emailVerifiedAt !== undefined) metrics.verified += 1;
      if (enrollment.d0ShownAt !== undefined) metrics.d0Shown += 1;
      if (enrollment.d0Action === "trial_started") metrics.d0TrialStarted += 1;
      else if (enrollment.d0Action === "country_followed") metrics.d0CountryFollowed += 1;
      else if (enrollment.d0Action === "dismissed") metrics.d0Dismissed += 1;

      const [user, trial, followed, entitlement, subscriptions, emails, lifecycleClick] =
        await Promise.all([
          ctx.db
            .query("users")
            .withIndex("by_userId", (q) => q.eq("userId", enrollment.userId))
            .first(),
          ctx.db
            .query("digestTrials")
            .withIndex("by_userId", (q) => q.eq("userId", enrollment.userId))
            .first(),
          ctx.db
            .query("followedCountries")
            .withIndex("by_user", (q) => q.eq("userId", enrollment.userId))
            .first(),
          ctx.db
            .query("entitlements")
            .withIndex("by_userId", (q) => q.eq("userId", enrollment.userId))
            .first(),
          ctx.db
            .query("subscriptions")
            .withIndex("by_userId", (q) => q.eq("userId", enrollment.userId))
            .take(10),
          ctx.db
            .query("lifecycleEmails")
            .withIndex("by_userId_stage", (q) => q.eq("userId", enrollment.userId))
            .take(10),
          ctx.db
            .query("emailEngagementEvents")
            .withIndex("by_userId_kind_eventType_occurredAt", (q) =>
              q
                .eq("userId", enrollment.userId)
                .eq("kind", "lifecycle")
                .eq("eventType", "email.clicked")
                .gte("occurredAt", enrollment.enrolledAt)
                .lte("occurredAt", args.now),
            )
            .first(),
        ]);

      if (followed) metrics.followedCountry += 1;

      if (trial) {
        metrics.trialStarted += 1;
        if (trial.source === "d0") metrics.trialSourceD0 += 1;
        else if (trial.source === "s0") metrics.trialSourceS0 += 1;
        else if (trial.source === "settings") metrics.trialSourceSettings += 1;
      }

      const hasPaidEntitlement =
        entitlement !== null &&
        entitlement.planKey !== "free" &&
        entitlement.validUntil > args.now;
      const hasActiveSubscription = subscriptions.some((sub) => hasAccessAt(sub, args.now));
      if (hasPaidEntitlement || hasActiveSubscription) {
        metrics.paid += 1;
      }

      const ageMs = args.now - enrollment.enrolledAt;
      const lastSeenAt = user?.lastSeenAt ?? 0;
      if (ageMs >= DAY2_MATURE_MS) {
        metrics.matureDay2 += 1;
        if (lastSeenAt >= enrollment.enrolledAt + DAY2_RETURN_OFFSET_MS) {
          metrics.returnedDay2 += 1;
        }
      }
      if (ageMs >= DAY8_MATURE_MS) {
        metrics.matureDay8 += 1;
        if (lastSeenAt >= enrollment.enrolledAt + DAY8_RETURN_OFFSET_MS) {
          metrics.returnedDay8 += 1;
        }
      }

      const emailAddr = user?.normalizedEmail ?? enrollment.verifiedEmail;
      if (emailAddr) {
        const suppression = await ctx.db
          .query("emailSuppressions")
          .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", emailAddr))
          .first();
        if (suppression?.reason === "unsubscribe") {
          metrics.unsubscribed += 1;
        } else if (suppression?.reason === "bounce" || suppression?.reason === "complaint") {
          metrics.bouncedOrComplained += 1;
        }
      }

      let userHadSentEmail = false;
      for (const row of emails) {
        if (args.cohort === "holdout") {
          if (row.status === "sent") metrics.holdoutLeakSent += 1;
          continue;
        }
        const bucket = stages[row.stage];
        if (row.status === "sent") {
          bucket.sent += 1;
          userHadSentEmail = true;
        } else if (row.status === "skipped") {
          bucket.skipped += 1;
          if (row.skippedReason) {
            skipReasons[row.skippedReason] = (skipReasons[row.skippedReason] ?? 0) + 1;
          }
        } else if (row.status === "held") {
          bucket.held += 1;
        } else if (row.status === "claimed") {
          bucket.claimed += 1;
        } else if (row.status === "abandoned") {
          bucket.abandoned += 1;
        }
      }
      if (userHadSentEmail) metrics.uniqueUsersEmailed += 1;
      if (lifecycleClick !== null && userHadSentEmail) metrics.uniqueUsersClicked += 1;
    }

    return {
      metrics,
      stages,
      skipReasons,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

const readoutPayloadValidator = v.object({
  to: v.string(),
  subject: v.string(),
  html: v.string(),
  text: v.string(),
});

export const getLifecycleEnrollmentBounds = internalQuery({
  args: { now: v.number() },
  handler: async (
    ctx,
    args,
  ): Promise<{ hasEnrollments: boolean; latestEnrolledAt: number | null }> => {
    const [latestTreatment, latestHoldout] = await Promise.all([
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_cohort_enrolledAt", (q) =>
          q.eq("cohort", "treatment").lte("enrolledAt", args.now),
        )
        .order("desc")
        .first(),
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_cohort_enrolledAt", (q) =>
          q.eq("cohort", "holdout").lte("enrolledAt", args.now),
        )
        .order("desc")
        .first(),
    ]);
    const timestamps = [latestTreatment?.enrolledAt, latestHoldout?.enrolledAt].filter(
      (t): t is number => t !== undefined,
    );
    if (timestamps.length === 0) {
      return { hasEnrollments: false, latestEnrolledAt: null };
    }
    return {
      hasEnrollments: true,
      latestEnrolledAt: Math.max(...timestamps),
    };
  },
});

export const getWeeklyReadoutState = internalQuery({
  args: { weekKey: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("lifecycleReadoutRuns")
      .withIndex("by_weekKey", (q) => q.eq("weekKey", args.weekKey))
      .first();
    if (!row) return null;
    return {
      status: row.status,
      claimedAt: row.claimedAt,
      sentAt: row.sentAt,
      resendId: row.resendId,
      retryCount: row.retryCount,
      nextRetryAt: row.nextRetryAt,
      payload: row.payload,
    };
  },
});

export const claimWeeklyReadoutPayload = internalMutation({
  args: {
    weekKey: v.string(),
    now: v.number(),
    payload: readoutPayloadValidator,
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
      .query("lifecycleReadoutRuns")
      .withIndex("by_weekKey", (q) => q.eq("weekKey", args.weekKey))
      .first();

    if (existing) {
      if (existing.status === "sent") return { outcome: "already_sent" };
      if (existing.status === "abandoned") return { outcome: "retry_window_expired" };
      if (args.now - existing.claimedAt > WEEKLY_READOUT_RETRY_MAX_AGE_MS || !existing.payload) {
        await ctx.db.patch(existing._id, {
          status: "abandoned",
          payload: undefined,
          nextRetryAt: undefined,
        });
        return { outcome: "retry_window_expired" };
      }
      return { outcome: "send", payload: existing.payload };
    }

    await ctx.db.insert("lifecycleReadoutRuns", {
      weekKey: args.weekKey,
      status: "pending",
      claimedAt: args.now,
      payload: args.payload,
    });
    return { outcome: "send", payload: args.payload };
  },
});

export const abandonExpiredWeeklyReadout = internalMutation({
  args: {
    weekKey: v.string(),
    now: v.number(),
    force: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<boolean> => {
    const existing = await ctx.db
      .query("lifecycleReadoutRuns")
      .withIndex("by_weekKey", (q) => q.eq("weekKey", args.weekKey))
      .first();
    if (!existing || existing.status !== "pending") return false;
    if (
      !args.force &&
      args.now - existing.claimedAt <= WEEKLY_READOUT_RETRY_MAX_AGE_MS &&
      existing.payload
    ) {
      return false;
    }
    await ctx.db.patch(existing._id, {
      status: "abandoned",
      payload: undefined,
      nextRetryAt: undefined,
    });
    return true;
  },
});

export const scheduleWeeklyReadoutRetry = internalMutation({
  args: {
    weekKey: v.string(),
    now: v.number(),
    fromAttempt: v.number(),
  },
  handler: async (
    ctx,
    args,
  ): Promise<
    | { outcome: "scheduled"; attempt: number; delayMs: number; nextRetryAt: number }
    | { outcome: "already_scheduled"; nextRetryAt: number }
    | { outcome: "already_sent" }
    | { outcome: "exhausted" }
  > => {
    const existing = await ctx.db
      .query("lifecycleReadoutRuns")
      .withIndex("by_weekKey", (q) => q.eq("weekKey", args.weekKey))
      .first();
    if (!existing || existing.status === "abandoned") {
      return { outcome: "exhausted" };
    }
    if (existing.status === "sent") {
      return { outcome: "already_sent" };
    }

    const currentRetryCount = existing.retryCount ?? 0;
    if (
      currentRetryCount > args.fromAttempt &&
      existing.nextRetryAt !== undefined &&
      existing.nextRetryAt > args.now
    ) {
      return {
        outcome: "already_scheduled",
        nextRetryAt: existing.nextRetryAt,
      };
    }

    const delayMs = WEEKLY_READOUT_RETRY_DELAYS_MS[currentRetryCount];
    const nextRetryAt = delayMs !== undefined ? args.now + delayMs : undefined;
    if (
      delayMs === undefined ||
      nextRetryAt === undefined ||
      nextRetryAt - existing.claimedAt > WEEKLY_READOUT_RETRY_MAX_AGE_MS ||
      !existing.payload
    ) {
      await ctx.db.patch(existing._id, {
        status: "abandoned",
        payload: undefined,
        nextRetryAt: undefined,
      });
      return { outcome: "exhausted" };
    }

    const nextAttempt = currentRetryCount + 1;
    await ctx.db.patch(existing._id, {
      retryCount: nextAttempt,
      nextRetryAt,
    });
    await ctx.scheduler.runAfter(
      delayMs,
      internal.lifecycle.readout.sendWeeklyLifecycleReadout,
      { retryWeekKey: args.weekKey, retryAttempt: nextAttempt },
    );
    return { outcome: "scheduled", attempt: nextAttempt, delayMs, nextRetryAt };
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
      .query("lifecycleReadoutRuns")
      .withIndex("by_weekKey", (q) => q.eq("weekKey", args.weekKey))
      .first();
    if (!existing || existing.status === "sent") return false;
    await ctx.db.patch(existing._id, {
      status: "sent",
      sentAt: args.now,
      ...(args.resendId ? { resendId: args.resendId } : {}),
      payload: undefined,
      nextRetryAt: undefined,
    });
    return true;
  },
});

async function collectLifecycleReadout(
  ctx: {
    runQuery: (
      ref: typeof internal.lifecycle.readout.readLifecycleReadoutPage,
      args: {
        cohort: LifecycleCohort;
        now: number;
        cursor: string | null;
        pageSize?: number;
      },
    ) => Promise<ReadoutPageResult>;
  },
  now: number,
  pageSize = READOUT_PAGE_SIZE,
  maxPagesPerCohort = READOUT_MAX_PAGES_PER_COHORT,
): Promise<LifecycleExperimentReadout> {
  const treatment = emptyCohortMetrics();
  const holdout = emptyCohortMetrics();
  const stages = emptyStages();
  const skipReasons: Record<string, number> = {};

  const scanCohort = async (cohort: LifecycleCohort, target: CohortMetrics): Promise<boolean> => {
    let cursor: string | null = null;
    for (let pageIdx = 0; pageIdx < maxPagesPerCohort; pageIdx += 1) {
      const res = await ctx.runQuery(internal.lifecycle.readout.readLifecycleReadoutPage, {
        cohort,
        now,
        cursor,
        pageSize,
      });
      mergeCohortMetrics(target, res.metrics);
      if (cohort === "treatment") {
        mergeStageMetrics(stages, res.stages);
        for (const [reason, count] of Object.entries(res.skipReasons)) {
          skipReasons[reason] = (skipReasons[reason] ?? 0) + count;
        }
      }
      if (res.isDone) return false;
      cursor = res.continueCursor;
    }
    return true;
  };

  const treatmentTruncated = await scanCohort("treatment", treatment);
  const holdoutTruncated = await scanCohort("holdout", holdout);
  const truncated = treatmentTruncated || holdoutTruncated;

  const topSkipReasons = Object.entries(skipReasons)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([reason, count]) => ({ reason, count }));

  return {
    generatedAt: now,
    cutoffMs: getEffectiveLifecycleCutoffMs(),
    enabled: isLifecycleSendingEnabled(now),
    truncated,
    treatmentTruncated,
    holdoutTruncated,
    treatment,
    holdout,
    stages,
    topSkipReasons,
    day8ReturnComparison: computeReturnLift(
      { returned: treatment.returnedDay8, mature: treatment.matureDay8 },
      { returned: holdout.returnedDay8, mature: holdout.matureDay8 },
    ),
    day2ReturnComparison: computeReturnLift(
      { returned: treatment.returnedDay2, mature: treatment.matureDay2 },
      { returned: holdout.returnedDay2, mature: holdout.matureDay2 },
    ),
  };
}

/**
 * On-demand CLI readout (live as of `Date.now()`):
 *   `npx convex run lifecycle/readout:getLifecycleExperimentReadout '{}'`
 */
export const getLifecycleExperimentReadout = internalAction({
  args: {
    pageSize: v.optional(v.number()),
    maxPagesPerCohort: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<LifecycleExperimentReadout> => {
    const now = Date.now();
    const cap = Math.max(
      1,
      Math.min(args.maxPagesPerCohort ?? READOUT_MAX_PAGES_PER_COHORT, READOUT_MAX_PAGES_PER_COHORT),
    );
    return collectLifecycleReadout(ctx, now, args.pageSize, cap);
  },
});

function isRetryableResendError(err: unknown): boolean {
  if (!(err instanceof ResendSendError)) return true;
  if (err.status === 409) {
    return err.body.toLowerCase().includes("concurrent_idempotent_requests");
  }
  return err.status === 408 || err.status === 429 || err.status >= 500;
}

/**
 * Weekly cron (Mondays 14:00 UTC) and on-demand owner readout email.
 *
 * - Skips before scanning when already sent/expired for the ISO week, when no
 *   enrollments exist, or when sending is off and the 37-day post-enrollment
 *   wind-down window has elapsed.
 * - Keeps running during post-shutdown wind-down so the owner still receives
 *   final maturation readouts after turning `LIFECYCLE_EMAILS_ENABLED` off.
 * - Persists the exact first payload per ISO week and schedules bounded
 *   retries inside Resend's 24h idempotency window on transient Resend errors.
 * - Pass `force: true` to bypass gating and weekly idempotency for ad-hoc sends.
 */
export const sendWeeklyLifecycleReadout = internalAction({
  args: {
    to: v.optional(v.string()),
    force: v.optional(v.boolean()),
    retryWeekKey: v.optional(v.string()),
    retryAttempt: v.optional(v.number()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    sent: boolean;
    reason?:
      | "no_enrollments"
      | "experiment_ended"
      | "already_sent"
      | "retry_scheduled"
      | "retry_window_expired"
      | "no_api_key"
      | "suppressed"
      | "withdrawn";
    resendId?: string | null;
    subject?: string;
    readout?: LifecycleExperimentReadout;
  }> => {
    const now = Date.now();
    const isScheduledRetry = !args.force && args.retryWeekKey !== undefined;
    const weekKey = !args.force && args.retryWeekKey ? args.retryWeekKey : isoWeekKey(now);
    const fromAttempt = Math.max(0, Math.floor(args.retryAttempt ?? 0));

    const to = (args.to ?? ADMIN_EMAIL).trim();
    if (!to.includes("@")) {
      throw new Error("A valid recipient email address is required for lifecycle readout");
    }
    if (isReservedTestEmailDomain(to)) {
      throw new Error("Refusing to send lifecycle readout to a reserved RFC 2606/6761 domain");
    }

    let payloadToSend: ReadoutEmailPayload | null = null;
    let readout: LifecycleExperimentReadout | undefined;

    if (!args.force) {
      const existing = await ctx.runQuery(internal.lifecycle.readout.getWeeklyReadoutState, {
        weekKey,
      });
      if (existing) {
        if (existing.status === "sent") {
          console.log(
            JSON.stringify({
              event: "lifecycle_readout_skipped",
              reason: "already_sent",
              weekKey,
              at: now,
            }),
          );
          return { sent: false, reason: "already_sent" };
        }
        if (existing.status === "abandoned") {
          return { sent: false, reason: "retry_window_expired" };
        }
        if (now - existing.claimedAt > WEEKLY_READOUT_RETRY_MAX_AGE_MS || !existing.payload) {
          await ctx.runMutation(internal.lifecycle.readout.abandonExpiredWeeklyReadout, {
            weekKey,
            now,
          });
          return { sent: false, reason: "retry_window_expired" };
        }
        payloadToSend = existing.payload;
      } else if (isScheduledRetry) {
        return { sent: false, reason: "retry_window_expired" };
      }

      if (!payloadToSend && !isLifecycleSendingEnabled(now)) {
        const bounds = await ctx.runQuery(
          internal.lifecycle.readout.getLifecycleEnrollmentBounds,
          { now },
        );
        if (!bounds.hasEnrollments) {
          console.log(
            JSON.stringify({
              event: "lifecycle_readout_skipped",
              reason: "no_enrollments",
              sendingEnabled: false,
              at: now,
            }),
          );
          return { sent: false, reason: "no_enrollments" };
        }
        if (
          bounds.latestEnrolledAt !== null &&
          now > bounds.latestEnrolledAt + WIND_DOWN_FINAL_READOUT_GRACE_MS
        ) {
          console.log(
            JSON.stringify({
              event: "lifecycle_readout_skipped",
              reason: "experiment_ended",
              latestEnrolledAt: bounds.latestEnrolledAt,
              at: now,
            }),
          );
          return { sent: false, reason: "experiment_ended" };
        }
      }
    }

    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[lifecycle/readout] RESEND_API_KEY not set; readout email not sent");
      return { sent: false, reason: "no_api_key" };
    }

    if (!payloadToSend) {
      readout = await collectLifecycleReadout(ctx, now);
      const totalEnrolled = readout.treatment.enrolled + readout.holdout.enrolled;
      if (!args.force && totalEnrolled === 0) {
        console.log(
          JSON.stringify({
            event: "lifecycle_readout_skipped",
            reason: "no_enrollments",
            at: now,
          }),
        );
        return { sent: false, reason: "no_enrollments", readout };
      }

      const built = buildLifecycleReadoutEmail(readout);
      const candidatePayload: ReadoutEmailPayload = {
        to,
        subject: built.subject,
        html: built.html,
        text: built.text,
      };

      if (!args.force) {
        const claim = await ctx.runMutation(
          internal.lifecycle.readout.claimWeeklyReadoutPayload,
          { weekKey, now, payload: candidatePayload },
        );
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
        idempotencyKey: args.force ? undefined : `lifecycle-readout/${weekKey}`,
      });
    } catch (err) {
      const status = err instanceof ResendSendError ? err.status : "request error";
      if (args.force) {
        throw new Error(`[lifecycle/readout] Resend failed (${status})`);
      }
      if (!isRetryableResendError(err)) {
        await ctx.runMutation(internal.lifecycle.readout.abandonExpiredWeeklyReadout, {
          weekKey,
          now: Date.now(),
          force: true,
        });
        console.error(
          JSON.stringify({
            event: "lifecycle_readout_permanent_failure",
            weekKey,
            status,
            at: Date.now(),
          }),
        );
        throw new Error(`[lifecycle/readout] Resend failed (${status})`);
      }

      const retry = await ctx.runMutation(internal.lifecycle.readout.scheduleWeeklyReadoutRetry, {
        weekKey,
        now: Date.now(),
        fromAttempt,
      });
      if (retry.outcome === "scheduled" || retry.outcome === "already_scheduled") {
        console.warn(
          JSON.stringify({
            event: "lifecycle_readout_retry_scheduled",
            weekKey,
            status,
            outcome: retry.outcome,
            ...(retry.outcome === "scheduled"
              ? { attempt: retry.attempt, delayMs: retry.delayMs }
              : {}),
            nextRetryAt: retry.nextRetryAt,
            at: Date.now(),
          }),
        );
        return { sent: false, reason: "retry_scheduled", readout };
      }
      if (retry.outcome === "already_sent") {
        return { sent: false, reason: "already_sent", readout };
      }
      console.error(
        JSON.stringify({
          event: "lifecycle_readout_retry_exhausted",
          weekKey,
          status,
          at: Date.now(),
        }),
      );
      throw new Error(`[lifecycle/readout] Resend failed (${status}); retries exhausted`);
    }

    if (!result.sent) {
      if (!args.force) {
        await ctx.runMutation(internal.lifecycle.readout.abandonExpiredWeeklyReadout, {
          weekKey,
          now: Date.now(),
          force: true,
        });
      }
      console.warn(
        `[lifecycle/readout] readout skipped: ${payloadToSend.to} (${result.reason})`,
      );
      return { sent: false, reason: result.reason, readout };
    }

    if (!args.force) {
      await ctx.runMutation(internal.lifecycle.readout.markWeeklyReadoutSent, {
        weekKey,
        now: Date.now(),
        resendId: result.id,
      });
    }

    console.log(
      JSON.stringify({
        event: "lifecycle_readout_sent",
        weekKey,
        to: payloadToSend.to,
        resendId: result.id,
        reusedPayload: readout === undefined,
        ...(readout
          ? {
              totalEnrolled: readout.treatment.enrolled + readout.holdout.enrolled,
              treatmentEnrolled: readout.treatment.enrolled,
              holdoutEnrolled: readout.holdout.enrolled,
              holdoutLeakSent: readout.holdout.holdoutLeakSent,
            }
          : {}),
      }),
    );

    return {
      sent: true,
      resendId: result.id,
      subject: payloadToSend.subject,
      readout,
    };
  },
});
