/**
 * Weekly signup lifecycle experiment readout (#11549).
 *
 * Paginates `lifecycleEnrollments` by cohort (`treatment` vs `holdout`) in
 * bounded read-only pages, joins each account's return, trial, follow, paid,
 * email-ledger, click, and suppression state, and emails an aggregate
 * scorecard to the owner inbox every Monday at 14:00 UTC (plus on-demand via
 * `getLifecycleExperimentReadout` / `sendWeeklyLifecycleReadout`).
 *
 * Contains aggregate counts and rates only — never per-user PII.
 */

import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalQuery } from "../_generated/server";
import { isReservedTestEmailDomain } from "../broadcast/_reservedTestEmail";
import { ResendSendError, sendResendEmail } from "../lib/resendEmail";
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

const DAY_MS = 24 * 60 * 60 * 1000;
export const DAY2_MATURE_MS = 2 * DAY_MS;
export const DAY2_RETURN_OFFSET_MS = 1 * DAY_MS;
export const DAY8_MATURE_MS = 8 * DAY_MS;
export const DAY8_RETURN_OFFSET_MS = 7 * DAY_MS;
export const MIN_ZTEST_PER_COHORT = 20;

export const READOUT_PAGE_SIZE = 50;
export const READOUT_MAX_PAGES_PER_COHORT = 400;
const ENGAGEMENT_EVENTS_PER_USER_LIMIT = 50;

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
  treatment: CohortMetrics;
  holdout: CohortMetrics;
  stages: Record<LifecycleStage, StageMetrics>;
  topSkipReasons: Array<{ reason: string; count: number }>;
  day8ReturnComparison: ReturnLiftStats;
  day2ReturnComparison: ReturnLiftStats;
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
      pValue = erfcApprox(Math.abs(zScore) / Math.SQRT2);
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

  const tD8Pct = formatPct(d8.treatmentReturned, d8.treatmentMature);
  const hD8Pct = formatPct(d8.holdoutReturned, d8.holdoutMature);
  const d8Lift = formatDiffPp(d8.diffPp);
  const d8Rel =
    d8.relativeLiftPct !== null
      ? ` (${d8.relativeLiftPct >= 0 ? "+" : ""}${d8.relativeLiftPct.toFixed(0)}% rel)`
      : "";

  const subject = hasLeak
    ? `[WM] [ALERT] Lifecycle readout: HOLDOUT LEAK (${h.holdoutLeakSent}) — ${total} enrolled`
    : d8.treatmentMature > 0 && d8.holdoutMature > 0
      ? `[WM] Lifecycle readout: Day 8+ return ${tD8Pct} vs ${hD8Pct} (${d8Lift}, n=${total})`
      : `[WM] Lifecycle readout: ${total} enrolled (${formatPct(t.trialStarted, t.enrolled)} trial, ${formatPct(t.followedCountry, t.enrolled)} follow)`;

  const accent = hasLeak
    ? EMAIL_RED
    : readout.truncated || d8.treatmentMature === 0
      ? EMAIL_AMBER
      : EMAIL_ACCENT;

  const title = hasLeak
    ? `Holdout leak detected: ${h.holdoutLeakSent} email(s) sent to holdout`
    : `Signup lifecycle experiment readout (${total} enrolled)`;

  const intro = `Snapshot at ${formatUtcTimestamp(readout.generatedAt)} · Cutoff ${formatUtcTimestamp(readout.cutoffMs)} · Sending ${readout.enabled ? "ON" : "OFF"} · Split ${formatPct(t.enrolled, total)} / ${formatPct(h.enrolled, total)}`;

  const warnings: string[] = [];
  if (hasLeak) {
    warnings.push(
      emailCard(
        `<div style="font-size: 13px; color: #fca5a5; line-height: 1.5;">Holdout integrity alert: <strong>${h.holdoutLeakSent}</strong> lifecycle email(s) have <code>status="sent"</code> for holdout accounts. Investigate immediately before trusting lift numbers.</div>`,
        { label: "Guardrail Alert", color: EMAIL_RED },
      ),
    );
  }
  if (readout.truncated) {
    warnings.push(
      emailCard(
        `<div style="font-size: 13px; color: #fde68a; line-height: 1.5;">Readout hit the per-cohort pagination cap (${READOUT_MAX_PAGES_PER_COHORT * READOUT_PAGE_SIZE} accounts/arm). Counts below are a prefix sample.</div>`,
        { label: "Sample Cap Reached", color: EMAIL_AMBER },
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

  const funnelTable = `<table cellpadding="0" cellspacing="0" border="0" width="100%" role="presentation">
    <tr>
      <th style="padding: 0 10px 8px 0; text-align: left; font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Metric</th>
      <th style="padding: 0 10px 8px; text-align: right; font-size: 10px; color: #4ade80; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Treatment (80%)</th>
      <th style="padding: 0 0 8px 10px; text-align: right; font-size: 10px; color: #888; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;">Holdout (20%)</th>
    </tr>
    ${renderComparisonTableRow("Enrolled", String(t.enrolled), String(h.enrolled))}
    ${renderComparisonTableRow("Email verified", formatCountWithPct(t.verified, t.enrolled), formatCountWithPct(h.verified, h.enrolled))}
    ${renderComparisonTableRow("Followed >= 1 country", formatCountWithPct(t.followedCountry, t.enrolled), formatCountWithPct(h.followedCountry, h.enrolled))}
    ${renderComparisonTableRow("Started 7-day trial", formatCountWithPct(t.trialStarted, t.enrolled), formatCountWithPct(h.trialStarted, h.enrolled))}
    ${renderComparisonTableRow("Paid / Pro", formatCountWithPct(t.paid, t.enrolled), formatCountWithPct(h.paid, h.enrolled))}
    ${renderComparisonTableRow("Unsubscribed", formatCountWithPct(t.unsubscribed, t.enrolled), formatCountWithPct(h.unsubscribed, h.enrolled))}
    ${renderComparisonTableRow("Bounce / complaint", formatCountWithPct(t.bouncedOrComplained, t.enrolled), formatCountWithPct(h.bouncedOrComplained, h.enrolled))}
    ${renderComparisonTableRow("Holdout emails sent", "—", String(h.holdoutLeakSent))}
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

  const html = emailFrame({
    preheader: `${total} enrolled · Day 8+ return ${tD8Pct} vs ${hD8Pct} (${d8Lift})`,
    kicker: "Experiment readout",
    accent,
    bodyHtml: `${emailHeading(title, escapeEmailHtml(intro))}
      ${warnings.join("\n")}
      ${emailCard(returnFacts, { label: "Primary Metric — Return Rate (Mature Accounts)", color: accent })}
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
    ...(readout.truncated
      ? [`[WARNING] Truncated at ${READOUT_MAX_PAGES_PER_COHORT * READOUT_PAGE_SIZE} accounts/arm`, ""]
      : []),
    "PRIMARY METRIC — RETURN RATE (MATURE ACCOUNTS)",
    `  Day 8+ return: treatment ${formatCountWithPct(d8.treatmentReturned, d8.treatmentMature)} vs holdout ${formatCountWithPct(d8.holdoutReturned, d8.holdoutMature)} (${d8Lift}${d8Rel}, ${formatPValue(d8)})`,
    `  Day 2+ return: treatment ${formatCountWithPct(d2.treatmentReturned, d2.treatmentMature)} vs holdout ${formatCountWithPct(d2.holdoutReturned, d2.holdoutMature)} (${formatDiffPp(d2.diffPp)}, ${formatPValue(d2)})`,
    "",
    "COHORT FUNNEL (TREATMENT vs HOLDOUT)",
    `  Enrolled:           ${t.enrolled} vs ${h.enrolled}`,
    `  Email verified:     ${formatCountWithPct(t.verified, t.enrolled)} vs ${formatCountWithPct(h.verified, h.enrolled)}`,
    `  Followed country:   ${formatCountWithPct(t.followedCountry, t.enrolled)} vs ${formatCountWithPct(h.followedCountry, h.enrolled)}`,
    `  Started trial:      ${formatCountWithPct(t.trialStarted, t.enrolled)} vs ${formatCountWithPct(h.trialStarted, h.enrolled)}`,
    `  Paid / Pro:         ${formatCountWithPct(t.paid, t.enrolled)} vs ${formatCountWithPct(h.paid, h.enrolled)}`,
    `  Unsubscribed:       ${formatCountWithPct(t.unsubscribed, t.enrolled)} vs ${formatCountWithPct(h.unsubscribed, h.enrolled)}`,
    `  Bounce / complaint: ${formatCountWithPct(t.bouncedOrComplained, t.enrolled)} vs ${formatCountWithPct(h.bouncedOrComplained, h.enrolled)}`,
    `  Holdout leak sent:  ${h.holdoutLeakSent}`,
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

      const [user, trial, followed, entitlement, subscription, emails, engagements] =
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
            .first(),
          ctx.db
            .query("lifecycleEmails")
            .withIndex("by_userId_stage", (q) => q.eq("userId", enrollment.userId))
            .take(10),
          ctx.db
            .query("emailEngagementEvents")
            .withIndex("by_userId", (q) =>
              q
                .eq("userId", enrollment.userId)
                .gte("occurredAt", enrollment.enrolledAt)
                .lte("occurredAt", args.now),
            )
            .take(ENGAGEMENT_EVENTS_PER_USER_LIMIT),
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
        entitlement.validUntil > enrollment.enrolledAt;
      if (hasPaidEntitlement || subscription !== null) {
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

      const clickedLifecycle = engagements.some(
        (ev) => ev.kind === "lifecycle" && ev.eventType === "email.clicked",
      );
      if (clickedLifecycle) metrics.uniqueUsersClicked += 1;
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
): Promise<LifecycleExperimentReadout> {
  const treatment = emptyCohortMetrics();
  const holdout = emptyCohortMetrics();
  const stages = emptyStages();
  const skipReasons: Record<string, number> = {};
  let truncated = false;

  const scanCohort = async (cohort: LifecycleCohort, target: CohortMetrics) => {
    let cursor: string | null = null;
    for (let pageIdx = 0; pageIdx < READOUT_MAX_PAGES_PER_COHORT; pageIdx += 1) {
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
      if (res.isDone) return;
      cursor = res.continueCursor;
    }
    truncated = true;
  };

  await scanCohort("treatment", treatment);
  await scanCohort("holdout", holdout);

  const topSkipReasons = Object.entries(skipReasons)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([reason, count]) => ({ reason, count }));

  return {
    generatedAt: now,
    cutoffMs: getEffectiveLifecycleCutoffMs(),
    enabled: isLifecycleSendingEnabled(now),
    truncated,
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
 * On-demand CLI readout:
 *   `npx convex run lifecycle/readout:getLifecycleExperimentReadout '{}'`
 */
export const getLifecycleExperimentReadout = internalAction({
  args: {
    now: v.optional(v.number()),
    pageSize: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<LifecycleExperimentReadout> => {
    const now = args.now ?? Date.now();
    return collectLifecycleReadout(ctx, now, args.pageSize);
  },
});

/**
 * Weekly cron (Mondays 14:00 UTC) and on-demand owner readout email.
 * Skips silently before launch or while zero accounts are enrolled unless
 * `force: true` is passed explicitly.
 */
export const sendWeeklyLifecycleReadout = internalAction({
  args: {
    to: v.optional(v.string()),
    force: v.optional(v.boolean()),
    now: v.optional(v.number()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    sent: boolean;
    reason?: "disabled" | "no_enrollments" | "no_api_key" | "suppressed";
    resendId?: string | null;
    subject?: string;
    readout: LifecycleExperimentReadout;
  }> => {
    const now = args.now ?? Date.now();
    const readout = await collectLifecycleReadout(ctx, now);
    const totalEnrolled = readout.treatment.enrolled + readout.holdout.enrolled;

    if (!args.force) {
      if (!readout.enabled) {
        console.log(
          JSON.stringify({
            event: "lifecycle_readout_skipped",
            reason: "disabled",
            at: now,
          }),
        );
        return { sent: false, reason: "disabled", readout };
      }
      if (totalEnrolled === 0) {
        console.log(
          JSON.stringify({
            event: "lifecycle_readout_skipped",
            reason: "no_enrollments",
            at: now,
          }),
        );
        return { sent: false, reason: "no_enrollments", readout };
      }
    }

    const to = (args.to ?? ADMIN_EMAIL).trim();
    if (!to.includes("@")) {
      throw new Error("A valid recipient email address is required for lifecycle readout");
    }
    if (isReservedTestEmailDomain(to)) {
      throw new Error("Refusing to send lifecycle readout to a reserved RFC 2606/6761 domain");
    }

    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[lifecycle/readout] RESEND_API_KEY not set; readout email not sent");
      return { sent: false, reason: "no_api_key", readout };
    }

    const email = buildLifecycleReadoutEmail(readout);
    let result: Awaited<ReturnType<typeof sendResendEmail>>;
    try {
      result = await sendResendEmail(ctx, {
        apiKey,
        from: READOUT_FROM,
        to,
        subject: email.subject,
        html: email.html,
        text: email.text,
        replyTo: null,
        purpose: "transactional",
        idempotencyKey: args.force ? undefined : `lifecycle-readout/${isoWeekKey(now)}`,
      });
    } catch (err) {
      const status = err instanceof ResendSendError ? err.status : "request error";
      throw new Error(`[lifecycle/readout] Resend failed (${status})`);
    }

    if (!result.sent) {
      console.warn(`[lifecycle/readout] readout skipped: ${to} is suppressed`);
      return { sent: false, reason: "suppressed", readout };
    }

    console.log(
      JSON.stringify({
        event: "lifecycle_readout_sent",
        to,
        resendId: result.id,
        totalEnrolled,
        treatmentEnrolled: readout.treatment.enrolled,
        holdoutEnrolled: readout.holdout.enrolled,
        holdoutLeakSent: readout.holdout.holdoutLeakSent,
      }),
    );

    return {
      sent: true,
      resendId: result.id,
      subject: email.subject,
      readout,
    };
  },
});
