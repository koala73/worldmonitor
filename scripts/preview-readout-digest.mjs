#!/usr/bin/env node
/**
 * Preview / test-deliver a composite all-states daily readout digest without
 * writing to Convex `readoutRuns`.
 *
 * Usage:
 *   npx tsx scripts/preview-readout-digest.mjs --dry-run /tmp/out
 *   npx tsx scripts/preview-readout-digest.mjs --send-test --to elie@worldmonitor.app
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadEnvFile } from "./_env-file.mjs";
import { buildDigestSubject, renderDailyDigestEmail } from "../convex/readouts/renderDigest.ts";
import { READOUT_DIGEST_SCHEDULE } from "../convex/readouts/types.ts";

loadEnvFile();

export function buildCompositePreviewData(date = "2026-12-08") {
  const counts = {
    readyToClose: 1,
    kill: 1,
    broken: 1,
    guardrailAlerts: 1,
    inconclusiveAction: 1,
    running: 2,
  };
  return {
    date,
    generatedAt: Date.parse(`${date}T02:00:00Z`),
    digestSchedule: READOUT_DIGEST_SCHEDULE.summary,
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
        schedule: {
          readout: "Daily 02:00 UTC",
          upstream: "Reference capture every 20m (:07/:27/:47 UTC, Google every 30-40m); daily audit 12:15 UTC (D+2)",
          settlement: "36h after UTC day end (D+2 12:00 UTC) → 02:00 UTC digest covers through D−3",
        },
        verdict: "PASS",
        phase: "final",
        primaryLabel: "Lost critical (7d)",
        primaryValue: "0 lost critical (7/7d)",
        vsPassKill: "pass 0/7d clean · kill >=1 lost critical",
        windowProgress: "final (7/7d)",
        lastEvaluatedAt: Date.parse(`${date}T14:35:00Z`),
        period: date,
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
        lastEvaluatedAt: Date.parse(`${date}T14:35:00Z`),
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
        lastEvaluatedAt: Date.parse(`${date}T14:35:00Z`),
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
        period: date,
        verdict: "PASS",
        phase: "final",
        slots: [
          {
            kind: "table",
            title: "7-day window (2026-11-30 to 2026-12-06)",
            accent: "green",
            headers: ["Day", "Reference", "Lost", "Critical", "Capture gap", "Google gap", "Status"],
            rows: [
              ["2026-11-30", "142", "3", "0", "30 min", "60 min", "clean"],
              ["2026-12-01", "156", "2", "0", "25 min", "60 min", "clean"],
              ["2026-12-06", "158", "2", "0", "30 min", "60 min", "clean"],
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
              {
                headline: "Port authority suspends shipping lane traffic",
                meta: "6h 40m old · AP · score 84 · 19 user(s) · 12-07 05:20 UTC",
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
            kind: "table",
            title: "Tracked #11509 questions (t19–t24)",
            accent: "green",
            headers: ["ID", "Question", "Mentions", "Top picks", "Last week"],
            rows: [
              ["t19", "Global conflict tracker", "3/5", "2", "2/5"],
              ["t20", "Live oil chokepoint risk", "2/5", "1", "1/5"],
              ["t24", "How many wars are happening right now", "2/5", "1", "—"],
            ],
          },
          {
            kind: "links",
            title: "Committed snapshots on main",
            links: [
              {
                label: "GSC 2026-12-08",
                href: "https://github.com/koala73/worldmonitor/blob/main/docs/research/seo-ai-visibility/gsc/2026-12-08.json",
              },
              {
                label: "AnswerRank 2026-12-08",
                href: "https://github.com/koala73/worldmonitor/blob/main/docs/research/seo-ai-visibility/answerrank/2026-12-08.json",
              },
            ],
          },
        ],
      },
    ],
  };
}

export function parsePreviewArgs(argv) {
  let dryRunDir = null;
  let sendTest = false;
  let to = null;
  let date = "2026-12-08";

  const readVal = (flag, idx) => {
    const val = argv[idx + 1];
    if (!val || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRunDir = readVal("--dry-run", i);
      i++;
    } else if (arg === "--send-test") {
      sendTest = true;
    } else if (arg === "--to") {
      to = readVal("--to", i);
      i++;
    } else if (arg === "--date") {
      date = readVal("--date", i);
      i++;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  if (!dryRunDir && !sendTest) {
    throw new Error("Pass --dry-run <dir> or --send-test --to <email>");
  }
  if (sendTest && (!to || !to.includes("@"))) {
    throw new Error("--send-test requires --to <valid-email>");
  }
  return { dryRunDir, sendTest, to, date };
}

async function main() {
  const args = parsePreviewArgs(process.argv.slice(2));
  const data = buildCompositePreviewData(args.date);
  const rendered = renderDailyDigestEmail(data);

  if (args.dryRunDir) {
    const outDir = resolve(args.dryRunDir);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "digest.html"), rendered.html, "utf8");
    writeFileSync(join(outDir, "digest.txt"), rendered.text, "utf8");
    writeFileSync(join(outDir, "digest.json"), JSON.stringify(data, null, 2), "utf8");
    console.log(JSON.stringify({ mode: "dry-run", outDir, subject: rendered.subject }));
    return;
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    throw new Error("RESEND_API_KEY is required for --send-test");
  }
  const testSubject = `[TEST] ${rendered.subject}`;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": "worldmonitor-scripts/1.0 (preview-readout-digest)",
    },
    body: JSON.stringify({
      from: "World Monitor <noreply@worldmonitor.app>",
      to: [args.to],
      subject: testSubject,
      html: rendered.html,
      text: rendered.text,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Resend HTTP ${res.status}: ${JSON.stringify(body)}`);
  }
  console.log(
    JSON.stringify({
      mode: "send-test",
      to: args.to,
      subject: testSubject,
      resendId: body.id ?? null,
    }),
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
