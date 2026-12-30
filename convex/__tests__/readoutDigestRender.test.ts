import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import {
  computeReturnLift,
  emptyCohortMetrics,
  emptyStages,
  LIFECYCLE_SIGNUP_WINDOWS,
} from "../lifecycle/readout";
import { okAdapterResult } from "../readouts/adapters/index";
import {
  buildDigestSubject,
  renderDailyDigestEmail,
  renderImmediateAlertEmail,
  sanitizeHttpsUrl,
} from "../readouts/renderDigest";
import { evaluateLifecycleReadout } from "../readouts/specs/lifecycleExperiment";
import { evaluateSignupToTrialRate } from "../readouts/specs/signupToTrialRate";
import type { DigestRenderedData } from "../readouts/types";

function buildCompositeAllStatesFixture(): DigestRenderedData {
  const counts = {
    readyToClose: 1,
    kill: 1,
    broken: 1,
    guardrailAlerts: 1,
    inconclusiveAction: 1,
    running: 2,
  };
  const date = "2026-12-08";
  return {
    date,
    generatedAt: Date.parse("2026-12-08T14:35:00Z"),
    subject: buildDigestSubject(date, counts),
    counts,
    needsYou: [
      {
        experimentId: "sign-up-escape",
        title: 'Sign-in "Create an account" escape',
        linkedIssue: 11510,
        severity: "red",
        verdict: "BROKEN",
        phase: "running",
        label: "BROKEN",
        cause: "umami metrics (2026-12-05) returned HTTP 524",
        nextAction: "Investigate failed source (umami) for #11510",
      },
      {
        experimentId: "alert-quality",
        title: "Realtime alert quality & freshness",
        linkedIssue: null,
        severity: "red",
        verdict: "KILL",
        phase: "running",
        label: "Stale deliveries (>6h)",
        cause: "2 stale alert(s) delivered >6h after publish (max 8h 15m)",
        nextAction: "Inspect stale RSS feed timestamps / freshness gate",
      },
      {
        experimentId: "lifecycle-experiment",
        title: "Signup lifecycle email A/B",
        linkedIssue: 11549,
        severity: "red",
        verdict: "BROKEN",
        phase: "running",
        label: "Holdout leak",
        cause: "1 email(s) sent to holdout cohort",
        nextAction: "Fix holdout gating in convex/lifecycle/enrollment.ts (#11549)",
      },
      {
        experimentId: "alert-preclassifier-loss",
        title: "Pre-classifier critical alert loss (#11492)",
        linkedIssue: 11492,
        severity: "amber",
        verdict: "PASS",
        phase: "final",
        label: "Final verdict",
        cause: "All 7 days clean with 0 lost critical stories",
        nextAction: "Close #11492 (7/7 days clean, 0 lost critical)",
      },
      {
        experimentId: "paywall-copy-test",
        title: "Pro paywall annual toggle copy",
        linkedIssue: 11599,
        severity: "amber",
        verdict: "INCONCLUSIVE",
        phase: "final",
        label: "Final verdict",
        cause: "Conversion +2.1% (between 0% kill and +8% pass)",
        nextAction: "Review #11599 inconclusive result and decide keep vs revert",
      },
    ],
    activeRows: [
      {
        experimentId: "alert-preclassifier-loss",
        title: "Pre-classifier critical alert loss (#11492)",
        linkedIssue: 11492,
        cadence: "daily",
        verdict: "PASS",
        phase: "final",
        primaryLabel: "Lost critical (7d)",
        primaryValue: "0 lost critical (7/7d)",
        vsPassKill: "pass 0/7d clean · kill >=1 lost critical",
        windowProgress: "final (7/7d)",
        lastEvaluatedAt: Date.parse("2026-12-08T14:35:00Z"),
        period: "2026-12-08",
        nextDueDate: null,
        changeSinceYesterday: "0 lost critical (6/7d) → 0 lost critical (7/7d)",
      },
      {
        experimentId: "sign-up-escape",
        title: 'Sign-in "Create an account" escape',
        linkedIssue: 11510,
        cadence: "weekly",
        verdict: "BROKEN",
        phase: "running",
        primaryLabel: "New accounts vs baseline",
        primaryValue: "+18.4% (121.6/d)",
        vsPassKill: "BROKEN (umami)",
        windowProgress: "day 9 of 14",
        lastEvaluatedAt: Date.parse("2026-12-08T14:35:00Z"),
        period: "2026-W50",
        nextDueDate: "2026-12-14",
        changeSinceYesterday: "PASS → BROKEN",
      },
      {
        experimentId: "alert-quality",
        title: "Realtime alert quality & freshness",
        linkedIssue: null,
        cadence: "weekly",
        verdict: "KILL",
        phase: "running",
        primaryLabel: "Freshness p90 / stale >6h",
        primaryValue: "p90 42m · 2 stale · 148 delivered",
        vsPassKill: "0 stale (>6h) · >0 dequeued",
        windowProgress: "rolling 7d (ongoing)",
        lastEvaluatedAt: Date.parse("2026-12-07T14:35:00Z"),
        period: "2026-W50",
        nextDueDate: "2026-12-14",
        changeSinceYesterday: "unchanged",
      },
      {
        experimentId: "seo-answer-pages",
        title: "SEO & AI-answer visibility (#11509)",
        linkedIssue: 11509,
        cadence: "weekly",
        verdict: "PASS",
        phase: "running",
        primaryLabel: "AI answer mentions (#11509)",
        primaryValue: "14/30 (4/6 Qs · 4/4 indexed)",
        vsPassKill: "#11509: 3/5 orig Qs >=2/5 (pass >=2 Qs)",
        windowProgress: "snapshot 2026-12-08 (ongoing)",
        lastEvaluatedAt: Date.parse("2026-12-08T14:35:00Z"),
        period: "2026-W50",
        nextDueDate: "2026-12-15",
        changeSinceYesterday: "10/30 → 14/30",
      },
      {
        experimentId: "weekly-between-runs",
        title: "Weekly signup funnel monitor",
        linkedIssue: null,
        cadence: "weekly",
        verdict: "PASS",
        phase: "running",
        primaryLabel: "Verified rate",
        primaryValue: "68.2%",
        vsPassKill: ">= 60%",
        windowProgress: "rolling 7d (ongoing)",
        lastEvaluatedAt: Date.parse("2026-12-07T14:35:00Z"),
        period: "2026-W50",
        nextDueDate: "2026-12-14",
        changeSinceYesterday: "unchanged",
      },
    ],
    finalReadouts: [
      {
        experimentId: "alert-preclassifier-loss",
        title: "Pre-classifier critical alert loss (#11492)",
        linkedIssue: 11492,
        verdict: "PASS",
        primaryValue: "0 lost critical (7/7d)",
        vsPassKill: "pass 0/7d clean · kill >=1 lost critical",
        nextAction: "Close #11492 (7/7 days clean, 0 lost critical)",
      },
      {
        experimentId: "paywall-copy-test",
        title: "Pro paywall annual toggle copy",
        linkedIssue: 11599,
        verdict: "INCONCLUSIVE",
        primaryValue: "+2.1% conversion",
        vsPassKill: "pass >= +8% · kill <= 0%",
        nextAction: "Review #11599 inconclusive result and decide keep vs revert",
      },
    ],
    detailSections: [
      {
        experimentId: "alert-preclassifier-loss",
        title: "Pre-classifier critical alert loss (#11492)",
        linkedIssue: 11492,
        period: "2026-12-08",
        verdict: "PASS",
        phase: "final",
        slots: [
          {
            kind: "table",
            title: "7-day window (2026-11-30 to 2026-12-06)",
            accent: "green",
            headers: ["Day", "Reference", "Lost", "Critical", "Coverage", "Status"],
            rows: [
              ["2026-11-30", "142", "3", "0", "48 runs, 30 min gap", "clean"],
              ["2026-12-06", "158", "2", "0", "48 runs, 30 min gap", "clean"],
            ],
          },
        ],
      },
      {
        experimentId: "alert-quality",
        title: "Realtime alert quality & freshness",
        linkedIssue: null,
        period: "2026-W50",
        verdict: "KILL",
        phase: "running",
        slots: [
          {
            kind: "alert_card",
            label: "Stale alerts delivered (>6h)",
            severity: "red",
            lines: ["2 stale alert(s) delivered >6h after publish (max 8h 15m)"],
          },
          {
            kind: "list",
            title: "Slowest delivered headlines (>2h, top 10)",
            accent: "red",
            items: [
              {
                headline: "Central bank announces emergency rate decision",
                meta: "8h 15m old · Reuters · score 88 · 42 user(s) · 12-07 09:10 UTC",
              },
            ],
          },
        ],
      },
      {
        experimentId: "seo-answer-pages",
        title: "SEO & AI-answer visibility (#11509)",
        linkedIssue: 11509,
        period: "2026-W50",
        verdict: "PASS",
        phase: "running",
        slots: [
          {
            kind: "links",
            title: "Committed snapshots on main",
            links: [
              {
                label: "GSC 2026-12-08",
                href: "https://github.com/koala73/worldmonitor/blob/main/docs/research/seo-ai-visibility/gsc/2026-12-08.json",
              },
            ],
          },
        ],
      },
    ],
  };
}

describe("generic digest & immediate-alert renderer", () => {
  test("composite all-states digest renders HTML + plain text with all required sections, red/amber cards, and weekly next-due visibility", () => {
    const fixture = buildCompositeAllStatesFixture();
    const out = renderDailyDigestEmail(fixture);

    expect(out.subject).toBe(
      "[WM] [ALERT] Daily readout 2026-12-08: 1 ready to close, 1 KILL, 1 BROKEN, 1 guardrail breach, 1 inconclusive, 2 running",
    );

    // HTML structure & dark theme invariants
    expect(out.html).toContain('<meta name="color-scheme" content="dark">');
    expect(out.html).toContain("border-left: 3px solid #ef4444");
    expect(out.html).toContain("border-left: 3px solid #f59e0b");
    expect(out.html).toContain("border-left: 3px solid #4ade80");
    expect(out.html).toContain("Needs you");
    expect(out.html).toContain("Active specs (5)");
    expect(out.html).toContain("Final readouts (2)");
    expect(out.html).toContain("next due 2026-12-14");
    expect(out.html).toContain("umami metrics (2026-12-05) returned HTTP 524");
    expect(out.html).toContain("Close #11492 (7/7 days clean, 0 lost critical)");

    // Plain-text parity
    expect(out.text).toContain("=== NEEDS YOU ===");
    expect(out.text).toContain("=== ACTIVE SPECS (5) ===");
    expect(out.text).toContain("=== FINAL READOUTS (2) ===");
    expect(out.text).toContain("next due 2026-12-14");
    expect(out.text).toContain("umami metrics (2026-12-05) returned HTTP 524");
    expect(out.text).toContain("Close #11492 (7/7 days clean, 0 lost critical)");
  });

  test("escapes XSS payloads, strips Unicode bidi/control chars, rejects non-https URLs, and keeps headlines out of subject/preheader", () => {
    expect(sanitizeHttpsUrl("https://github.com/koala73/worldmonitor")).toBe(
      "https://github.com/koala73/worldmonitor",
    );
    expect(sanitizeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeHttpsUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeHttpsUrl("http://insecure.example.com")).toBeNull();

    const data: DigestRenderedData = {
      date: "2026-12-08",
      generatedAt: Date.parse("2026-12-08T14:35:00Z"),
      subject: "[WM] Daily readout 2026-12-08: 1 running",
      counts: {
        readyToClose: 0,
        kill: 0,
        broken: 0,
        guardrailAlerts: 0,
        inconclusiveAction: 0,
        running: 1,
      },
      needsYou: [],
      activeRows: [],
      finalReadouts: [],
      detailSections: [
        {
          experimentId: "alert-quality",
          title: "Alert quality",
          linkedIssue: null,
          period: "2026-W50",
          verdict: "PASS",
          phase: "running",
          slots: [
            {
              kind: "list",
              title: "Headlines",
              items: [
                {
                  headline: '<script>alert("xss")</script>\u202EInjected\nNewline',
                  meta: "source",
                },
              ],
            },
            {
              kind: "links",
              title: "Links",
              links: [
                { label: "Bad JS", href: "javascript:alert(1)" },
                { label: "Bad Data", href: "data:text/html,hi" },
                { label: "Good", href: "https://www.worldmonitor.app/" },
              ],
            },
          ],
        },
      ],
    };

    const out = renderDailyDigestEmail(data);
    expect(out.html).not.toContain("<script>");
    expect(out.html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(out.html).not.toContain("\u202E");
    expect(out.html).not.toContain("javascript:alert");
    expect(out.html).not.toContain("data:text/html");
    expect(out.html).toContain("https://www.worldmonitor.app/");
    expect(out.subject).not.toContain("Injected");
    expect(out.text).not.toContain("javascript:alert");
  });

  test("clean day uses green accent and omits red/amber cards", () => {
    const data: DigestRenderedData = {
      date: "2026-12-08",
      generatedAt: Date.parse("2026-12-08T14:35:00Z"),
      subject: "[WM] Daily readout 2026-12-08: 2 running",
      counts: {
        readyToClose: 0,
        kill: 0,
        broken: 0,
        guardrailAlerts: 0,
        inconclusiveAction: 0,
        running: 2,
      },
      needsYou: [],
      activeRows: [],
      finalReadouts: [],
      detailSections: [],
    };
    const out = renderDailyDigestEmail(data);
    expect(out.html).toContain("background: #4ade80; height: 3px;");
    expect(out.html).not.toContain("#ef4444");
    expect(out.html).not.toContain("#f59e0b");
    expect(out.html).toContain("Nothing needs your action today");
  });

  test("immediate alert email uses red accent, [WM] [ALERT] prefix, and digest cross-reference", () => {
    const alert = renderImmediateAlertEmail({
      specTitle: "Signup lifecycle email A/B",
      linkedIssue: 11549,
      date: "2026-12-08",
      generatedAt: Date.parse("2026-12-08T14:35:00Z"),
      trigger: {
        eventKey: "holdout_leak",
        label: "Holdout leak detected",
        subjectDetail: "Lifecycle experiment: 2 holdout emails sent",
        summary: "2 lifecycle emails were sent to holdout accounts.",
      },
    });
    expect(alert.subject).toBe("[WM] [ALERT] Lifecycle experiment: 2 holdout emails sent");
    expect(alert.html).toContain("background: #ef4444; height: 3px;");
    expect(alert.html).toContain("today's daily readout digest");
    expect(alert.text).toContain("This event will also appear in today's daily readout digest.");
  });

  test("renderDigest.ts stays strictly generic with zero spec-ID branching", () => {
    const src = readFileSync(resolve(import.meta.dirname, "../readouts/renderDigest.ts"), "utf8");
    for (const specId of [
      "lifecycle-experiment",
      "sign-up-escape",
      "alert-quality",
      "alert-preclassifier-loss",
      "seo-answer-pages",
    ]) {
      expect(src).not.toContain(specId);
    }
  });

  test("detail section header says when a carried-over weekly evaluation was computed", () => {
    const data: DigestRenderedData = {
      date: "2026-12-12",
      generatedAt: Date.parse("2026-12-12T02:00:00Z"),
      subject: "[WM] Daily readout 2026-12-12: 1 running",
      counts: { readyToClose: 0, kill: 0, broken: 0, guardrailAlerts: 0, inconclusiveAction: 0, running: 1 },
      needsYou: [],
      activeRows: [],
      finalReadouts: [],
      detailSections: [
        {
          experimentId: "weekly-spec",
          title: "Weekly spec",
          linkedIssue: null,
          period: "2026-W50",
          evaluatedAt: Date.parse("2026-12-07T02:00:00Z"),
          verdict: "INCONCLUSIVE",
          phase: "running",
          slots: [],
        },
      ],
    };
    const out = renderDailyDigestEmail(data);
    expect(out.html).toContain("2026-W50 · evaluated 2026-12-07 02:00 UTC");
    expect(out.text).toContain("(2026-W50 · evaluated 2026-12-07 02:00 UTC)");
  });

  test("renders digest, active-row, detail-section, and immediate-alert schedules in both HTML and plain text with escaping", () => {
    const preclassifierSchedule = {
      readout: "Daily 02:00 UTC",
      upstream: "Reference capture every 20m (:07/:27/:47 UTC, Google hourly); daily audit 12:15 UTC (D+2)",
      settlement: "36h after UTC day end (D+2 12:00 UTC) → 02:00 UTC digest covers through D−3",
    };
    const awaitingSchedule = {
      readout: "Weekly Wednesday 02:00 UTC",
      upstream: "seo-gsc-weekly Tue 05:17 UTC <script>bad()</script>",
    };
    const data: DigestRenderedData = {
      date: "2026-12-08",
      generatedAt: Date.parse("2026-12-08T02:00:00Z"),
      digestSchedule: "Daily 02:00 UTC (watchdog 03:30 UTC)",
      subject: "[WM] Daily readout 2026-12-08: 2 running",
      counts: {
        readyToClose: 0,
        kill: 0,
        broken: 0,
        guardrailAlerts: 0,
        inconclusiveAction: 0,
        running: 2,
      },
      needsYou: [],
      activeRows: [
        {
          experimentId: "alert-preclassifier-loss",
          title: "Pre-classifier critical alert loss",
          linkedIssue: 11492,
          cadence: "daily",
          schedule: preclassifierSchedule,
          verdict: "PASS",
          phase: "running",
          primaryLabel: "Lost critical (7d)",
          primaryValue: "0 lost critical (5/7d)",
          vsPassKill: "pass 0/7d clean",
          windowProgress: "day 5 of 7 audited",
          lastEvaluatedAt: Date.parse("2026-12-08T02:00:00Z"),
          period: "2026-12-08",
          nextDueDate: null,
          changeSinceYesterday: "unchanged",
        },
        {
          experimentId: "seo-answer-pages",
          title: "SEO & AI-answer visibility",
          linkedIssue: 11509,
          cadence: "weekly",
          schedule: awaitingSchedule,
          verdict: "AWAITING",
          phase: "running",
          primaryLabel: "AI answer mentions",
          primaryValue: "awaiting first run",
          vsPassKill: ">=2/5 engines",
          windowProgress: "awaiting first run on 2026-12-09",
          lastEvaluatedAt: null,
          period: null,
          nextDueDate: "2026-12-09",
          changeSinceYesterday: "new",
        },
      ],
      finalReadouts: [],
      detailSections: [
        {
          experimentId: "alert-preclassifier-loss",
          title: "Pre-classifier critical alert loss",
          linkedIssue: 11492,
          period: "2026-12-08",
          verdict: "PASS",
          phase: "running",
          schedule: preclassifierSchedule,
          slots: [],
        },
      ],
    };

    const out = renderDailyDigestEmail(data);
    // Digest header schedule
    expect(out.html).toContain("Daily 02:00 UTC (watchdog 03:30 UTC)");
    expect(out.text).toContain("Schedule: Daily 02:00 UTC (watchdog 03:30 UTC)");
    // Active rows show full cadence schedule + upstream for AWAITING specs
    expect(out.html).toContain("Daily 02:00 UTC · evaluated 2026-12-08 02:00 UTC");
    expect(out.html).toContain("Weekly Wednesday 02:00 UTC · evaluated never · next due 2026-12-09");
    expect(out.html).toContain("upstream: seo-gsc-weekly Tue 05:17 UTC &lt;script&gt;bad()&lt;/script&gt;");
    expect(out.html).not.toContain("<script>bad()");
    expect(out.text).toContain("| Daily 02:00 UTC |");
    expect(out.text).toContain("| Weekly Wednesday 02:00 UTC |");
    expect(out.text).toContain("| upstream: seo-gsc-weekly Tue 05:17 UTC");
    // Detail section schedule line (readout + upstream + settle)
    const expectedDetailLine =
      "Readout: Daily 02:00 UTC · Upstream: Reference capture every 20m (:07/:27/:47 UTC, Google hourly); daily audit 12:15 UTC (D+2) · Settle: 36h after UTC day end (D+2 12:00 UTC) → 02:00 UTC digest covers through D−3";
    expect(out.html).toContain(expectedDetailLine);
    expect(out.text).toContain(`Schedule: ${expectedDetailLine}`);

    // Immediate alert email also includes schedule when provided
    const alert = renderImmediateAlertEmail({
      specTitle: "Pre-classifier critical alert loss",
      linkedIssue: 11492,
      date: "2026-12-08",
      generatedAt: Date.parse("2026-12-08T02:00:00Z"),
      schedule: preclassifierSchedule,
      trigger: {
        eventKey: "lost_critical_2026-12-05",
        label: "Lost critical alerts before classifier",
        subjectDetail: "Alert loss audit 2026-12-05: 1 critical lost before classifier",
        summary: "1 critical story never reached the classifier on 2026-12-05.",
      },
    });
    expect(alert.html).toContain(`Schedule: ${expectedDetailLine}`);
    expect(alert.text).toContain(`Schedule: ${expectedDetailLine}`);
    expect(alert.text).toContain("This event will also appear in today's daily readout digest.");
  });

  test("lifecycle sign-up windows and the S1 trial yield render in the HTML and text digest", () => {
    const now = Date.parse("2026-12-17T02:00:00Z");
    const fresh = { asOfMs: now, ageMs: 0, stale: false };
    const coverage = { complete: true, partial: false, truncated: false };
    const treatment = emptyCohortMetrics();
    const holdout = emptyCohortMetrics();
    LIFECYCLE_SIGNUP_WINDOWS.forEach((_, idx) => {
      treatment.signupWindows[idx]!.enrolled = 80;
      holdout.signupWindows[idx]!.enrolled = 20;
      treatment.enrolled += 80;
      holdout.enrolled += 20;
    });
    const noReturns = computeReturnLift({ returned: 0, mature: 0 }, { returned: 0, mature: 0 });
    const lifecycle = evaluateLifecycleReadout(
      okAdapterResult(
        "convex-table",
        {
          generatedAt: now,
          cutoffMs: 0,
          enabled: true,
          truncated: false,
          treatmentTruncated: false,
          holdoutTruncated: false,
          treatment,
          holdout,
          stages: emptyStages(),
          topSkipReasons: [],
          day8ReturnComparison: noReturns,
          day2ReturnComparison: noReturns,
        },
        coverage,
        fresh,
      ),
      { period: "2026-12-17", now },
    );
    const trial = evaluateSignupToTrialRate(
      okAdapterResult(
        "clerk",
        {
          windowStartMs: 0,
          windowEndMs: 0,
          days: [{ day: "2026-12-16", startMs: 0, endMs: 0, isFullDay: true, newAccounts: 176 }],
          totalAccounts: 176,
          fullDaysCount: 1,
          fullDaysAccounts: 176,
        },
        coverage,
        fresh,
      ),
      okAdapterResult(
        "convex-table",
        {
          windowStartMs: 0,
          windowEndMs: 0,
          totalTrials: 1,
          bySource: { d0: 0, s0: 0, s1: 1, soft_wall: 0, settings: 0 },
          days: [],
          truncated: false,
        },
        coverage,
        fresh,
      ),
      okAdapterResult(
        "convex-table",
        {
          sendingEnabled: true,
          acceptanceUnknown: 0,
          offersSent: 339,
          sentWithoutOffer: 0,
          eligible: 341,
          notSent: 2,
          days: [{ day: "2026-12-16", offersSent: 339, sentWithoutOffer: 0, eligible: 341, notSent: 2 }],
          truncated: false,
        },
        coverage,
        fresh,
      ),
      { period: "2026-12-17", now },
    );
    const base = buildCompositeAllStatesFixture();
    const out = renderDailyDigestEmail({
      ...base,
      needsYou: [],
      detailSections: [lifecycle, trial].map((ev) => ({
        experimentId: ev.experimentId,
        title: ev.experimentId,
        linkedIssue: null,
        period: ev.period,
        verdict: ev.verdict,
        phase: ev.phase,
        slots: ev.detailSlots,
      })),
    });
    for (const body of [out.html, out.text]) {
      for (const [idx, window] of LIFECYCLE_SIGNUP_WINDOWS.entries()) {
        expect(body).toContain(`Sign-up window ${idx + 1} (#${window.pr}): ${window.label}`);
      }
      expect(body).toContain(`This headline pools ${LIFECYCLE_SIGNUP_WINDOWS.length} different treatments.`);
      expect(body).toContain("too early (n=0 vs 0, need 20 per arm)");
      expect(body).toContain("1 trial from 339 S1 offers in 7d (0.3%).");
    }
  });
});
