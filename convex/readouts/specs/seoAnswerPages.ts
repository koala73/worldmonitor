import {
  type RepoFileResult,
  type SeoSnapshotsBundle,
  fetchSeoSnapshots,
  snapshotTuesdayFor,
} from "../adapters/gscSnapshot";
import type {
  AdapterResult,
  DetailSlot,
  GuardrailResult,
  ImmediateAlertTrigger,
  ReadoutSpecDefinition,
  ReadoutVerdict,
  SpecEvaluation,
  SpecRunContext,
} from "../types";

const REPO_BLOB_BASE = "https://github.com/koala73/worldmonitor/blob/main";
const SEO_DIR = "docs/research/seo-ai-visibility";

/** The six #11509 prompts renumbered to t19..t24 after #11632 claimed t14..t18. */
export const ANSWER_PAGE_QUESTION_IDS = ["t19", "t20", "t21", "t22", "t23", "t24"] as const;
/** The 5 original tracked prompts used for #11509's 6-week pass/kill gate. */
export const ORIGINAL_FIVE_QUESTION_IDS = ["t19", "t20", "t21", "t22", "t23"] as const;

export interface WatchedPageRow {
  label: string;
  path: string;
  coverageState: string | null;
  indexed: boolean;
  lastCrawlTime: string | null;
  impressions28d: number | null;
  clicks28d: number | null;
  reason: string | null;
}

export interface QuestionRow {
  id: string;
  query: string;
  answers: number;
  mentions: number;
  topPicks: number;
  previousMentions: number | null;
  previousAnswers: number | null;
}

export interface ReferralCount {
  visitorDays: number | null;
  partial: boolean;
}

export interface ParsedSeoReadout {
  snapshotDate: string;
  freezeDate: string;
  freezeLanded: boolean | null;
  gsc: {
    state: "ok" | "missing" | "unavailable";
    reason: string | null;
    htmlIndexed: number | null;
    htmlInspected: number | null;
    crawledNotIndexed: number | null;
    clicks28d: number | null;
    impressions28d: number | null;
    nonBrandClicks28d: number | null;
    nonBrandImpressions28d: number | null;
    watched: WatchedPageRow[] | null;
  };
  answers: {
    state: "ok" | "missing" | "unavailable";
    reason: string | null;
    status: string | null;
    mentions: number | null;
    answers: number | null;
    citations: number | null;
    webAnswers: number | null;
    verdict: string | null;
    previousDate: string | null;
    comparisonReason: string | null;
    questions: QuestionRow[] | null;
    previousSnapshotDate: string | null;
  };
  referrals: {
    state: "ok" | "missing" | "unavailable";
    reason: string | null;
    chatgpt: ReferralCount;
    perplexity: ReferralCount;
    claude: ReferralCount;
    otherAi: ReferralCount;
  };
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const at = (v: unknown, ...path: string[]): unknown => {
  let cur: unknown = v;
  for (const key of path) {
    if (!isObj(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
};

function readGsc(file: RepoFileResult): ParsedSeoReadout["gsc"] {
  const empty = {
    htmlIndexed: null,
    htmlInspected: null,
    crawledNotIndexed: null,
    clicks28d: null,
    impressions28d: null,
    nonBrandClicks28d: null,
    nonBrandImpressions28d: null,
    watched: null,
  };
  if (file.state !== "ok") return { state: file.state, reason: file.reason, ...empty };
  const json = file.data;
  const windows = at(json, "performance", "windows");
  const w28 = Array.isArray(windows) ? windows.find((w) => at(w, "label") === "28d") : undefined;
  const site = at(w28, "siteTotals");
  const siteRead = at(site, "status") === "unavailable" ? undefined : site;
  const watchedRaw = at(json, "watchedPages");
  const watched = Array.isArray(watchedRaw)
    ? watchedRaw.filter(isObj).map((page): WatchedPageRow => {
        const pageWindows = at(page, "windows");
        const p28 = Array.isArray(pageWindows)
          ? pageWindows.find((w) => at(w, "label") === "28d")
          : undefined;
        return {
          label: str(page.label) ?? str(page.path) ?? "page",
          path: str(page.path) ?? "",
          coverageState: str(page.coverageState),
          indexed: page.verdict === "PASS",
          lastCrawlTime: str(page.lastCrawlTime),
          impressions28d: num(at(p28, "impressions")),
          clicks28d: num(at(p28, "clicks")),
          reason: str(page.reason),
        };
      })
    : null;
  return {
    state: "ok",
    reason: null,
    htmlIndexed: num(at(json, "indexation", "htmlPages", "indexed")),
    htmlInspected: num(at(json, "indexation", "htmlPages", "withIndexStatus")),
    crawledNotIndexed: num(at(json, "indexation", "htmlPages", "crawledNotIndexed")),
    clicks28d: num(at(siteRead, "all", "clicks")),
    impressions28d: num(at(siteRead, "all", "impressions")),
    nonBrandClicks28d: num(at(siteRead, "nonBrand", "clicks")),
    nonBrandImpressions28d: num(at(siteRead, "nonBrand", "impressions")),
    watched,
  };
}

function questionCounts(
  json: Json | null,
): Map<string, { query: string; answers: number; mentions: number; topPicks: number }> {
  const out = new Map<string, { query: string; answers: number; mentions: number; topPicks: number }>();
  const rows = json ? json.byQuestion : undefined;
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    const id = str(at(row, "id"));
    const answers = num(at(row, "answers"));
    const mentions = num(at(row, "mentions"));
    if (!id || answers === null || mentions === null) continue;
    out.set(id, {
      query: str(at(row, "query")) ?? id,
      answers,
      mentions,
      topPicks: num(at(row, "topPicks")) ?? 0,
    });
  }
  return out;
}

function readAnswers(
  file: RepoFileResult,
  previous: RepoFileResult,
  previousDate: string,
): ParsedSeoReadout["answers"] {
  const empty = {
    status: null,
    mentions: null,
    answers: null,
    citations: null,
    webAnswers: null,
    verdict: null,
    previousDate: null,
    comparisonReason: null,
    questions: null,
    previousSnapshotDate: null,
  };
  if (file.state !== "ok") return { state: file.state, reason: file.reason, ...empty };
  const json = file.data;
  const prevJson = previous.state === "ok" ? previous.data : null;
  const sameSeries =
    prevJson !== null &&
    json.status === "available" &&
    prevJson.status === "available" &&
    str(prevJson.inputsDigest) !== null &&
    str(prevJson.inputsDigest) === str(json.inputsDigest);
  const current = questionCounts(json);
  const prior = sameSeries ? questionCounts(prevJson) : new Map();
  const questions =
    current.size === 0
      ? null
      : ANSWER_PAGE_QUESTION_IDS.flatMap((id): QuestionRow[] => {
          const row = current.get(id);
          if (!row) return [];
          const before = prior.get(id);
          return [
            {
              id,
              ...row,
              previousMentions: before?.mentions ?? null,
              previousAnswers: before?.answers ?? null,
            },
          ];
        });
  return {
    state: "ok",
    reason: null,
    status: str(json.status),
    mentions: num(at(json, "overall", "mentions")),
    answers: num(at(json, "overall", "answers")),
    citations: num(at(json, "overall", "citations")),
    webAnswers: num(at(json, "overall", "webAnswers")),
    verdict: str(at(json, "comparison", "verdict")),
    previousDate: str(at(json, "comparison", "previousDate")),
    comparisonReason: str(at(json, "comparison", "reason")),
    questions,
    previousSnapshotDate: sameSeries ? previousDate : null,
  };
}

function readReferrals(file: RepoFileResult): ParsedSeoReadout["referrals"] {
  if (file.state !== "ok") {
    const none = { visitorDays: null, partial: false };
    return {
      state: file.state,
      reason: file.reason,
      chatgpt: none,
      perplexity: none,
      claude: none,
      otherAi: none,
    };
  }
  const family = (name: string): ReferralCount => {
    const row = at(file.data, "referrers", "referrerFamilies", name);
    const availability = at(row, "availability");
    return {
      visitorDays: availability === "unavailable" ? null : num(at(row, "visitorDays")),
      partial: availability !== "available",
    };
  };
  return {
    state: "ok",
    reason: null,
    chatgpt: family("chatgpt"),
    perplexity: family("perplexity"),
    claude: family("claude"),
    otherAi: family("other_ai_search"),
  };
}

export function parseSeoBundle(bundle: SeoSnapshotsBundle): ParsedSeoReadout {
  return {
    snapshotDate: bundle.snapshotDate,
    freezeDate: bundle.freezeDate,
    freezeLanded:
      bundle.freeze.state === "ok" ? true : bundle.freeze.state === "missing" ? false : null,
    gsc: readGsc(bundle.gsc),
    answers: readAnswers(bundle.answerrank, bundle.answerrankPrevious, bundle.previousDate),
    referrals: readReferrals(bundle.umami),
  };
}

const fmt = (v: number | null): string => (v === null ? "n/a" : v.toLocaleString("en-US"));
const pct = (c: number | null, of: number | null): string =>
  c === null || of === null || of <= 0 ? "n/a" : `${((c / of) * 100).toFixed(1)}%`;
const referralStr = (c: ReferralCount): string =>
  c.partial && c.visitorDays !== null ? `${fmt(c.visitorDays)} (partial)` : fmt(c.visitorDays);

const REFERRAL_FAMILIES = [
  ["ChatGPT", "chatgpt"],
  ["Perplexity", "perplexity"],
  ["Claude", "claude"],
  ["other AI", "otherAi"],
] as const;

export function evaluateSeoAnswerPages(
  result: AdapterResult<SeoSnapshotsBundle>,
  opts: { period: string; now: number },
): SpecEvaluation {
  if (result.error || !result.value) {
    const errMsg = result.error?.message ?? "gsc-snapshot adapter failed";
    return {
      experimentId: "seo-answer-pages",
      period: opts.period,
      evaluatedAt: opts.now,
      verdict: "BROKEN",
      phase: "running",
      needsAction: true,
      nextAction: "Inspect GitHub raw SEO snapshot availability (#11509)",
      cause: errMsg,
      primaryLabel: "AI answer mentions (#11509)",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: "source error (gsc-snapshot)",
      windowProgress: "weekly Tue",
      guardrails: [
        {
          id: "source_error",
          label: "Snapshot fetch failed",
          severity: "red",
          triggered: true,
          summary: errMsg,
        },
      ],
      detailSlots: [
        { kind: "alert_card", label: "Snapshot fetch failed", severity: "red", lines: [errMsg] },
      ],
      immediateAlerts: [],
    };
  }

  const r = parseSeoBundle(result.value);
  const { gsc, answers, referrals } = r;
  const watched = gsc.watched ?? [];
  const indexedWatched = watched.filter((p) => p.indexed).length;
  const questions = answers.questions ?? [];
  const namedQuestions = questions.filter((q) => q.mentions > 0).length;
  const questionMentions = questions.reduce((sum, q) => sum + q.mentions, 0);
  const questionAnswers = questions.reduce((sum, q) => sum + q.answers, 0);

  const originalFive = questions.filter((q) =>
    (ORIGINAL_FIVE_QUESTION_IDS as readonly string[]).includes(q.id),
  );
  const qualifyingPrompts = originalFive.filter(
    (q) => q.answers > 0 && q.mentions >= 2 && q.mentions / q.answers >= 0.4,
  ).length;

  const gscMissing = gsc.state !== "ok";
  const freezeMissing = r.freezeLanded === false;
  const answersDeclined = answers.verdict === "declined";

  const warnings: string[] = [];
  if (answers.state !== "ok") warnings.push(`AI-answer snapshot is ${answers.state} (${answers.reason})`);
  else if (answers.status !== "available") {
    warnings.push("AI-answer snapshot is partial, so it was not compared");
  } else if (answers.questions === null) {
    warnings.push("Per-question AnswerRank counts (byQuestion) are absent from this snapshot");
  }
  if (r.freezeLanded === null) warnings.push("Could not check the weekly freeze file");
  if (referrals.state !== "ok") warnings.push(`Referral snapshot is ${referrals.state} (${referrals.reason})`);
  const partialFamilies =
    referrals.state === "ok"
      ? REFERRAL_FAMILIES.filter(([, key]) => referrals[key].partial).map(([label]) => label)
      : [];
  if (partialFamilies.length > 0) {
    warnings.push(`AI referral counts for ${partialFamilies.join(", ")} are partial or unavailable`);
  }

  const guardrails: GuardrailResult[] = [
    {
      id: "gsc_missing",
      label: "GSC snapshot",
      severity: "red",
      triggered: gscMissing,
      immediateAlert: true,
      summary: gscMissing
        ? `Search Console snapshot for ${r.snapshotDate} is ${gsc.state} (${gsc.reason})`
        : `GSC ${r.snapshotDate} ok`,
    },
    {
      id: "freeze_missing",
      label: "Weekly live-pulse freeze",
      severity: "red",
      triggered: freezeMissing,
      immediateAlert: true,
      summary: freezeMissing
        ? `Weekly live-pulse freeze for ${r.freezeDate} did not reach main`
        : r.freezeLanded === true
          ? `Freeze ${r.freezeDate} on main`
          : "Freeze check unavailable",
    },
    {
      id: "answers_declined",
      label: "AI-answer visibility",
      severity: "red",
      triggered: answersDeclined,
      immediateAlert: true,
      summary: answersDeclined
        ? `AI-answer visibility declined since ${answers.previousDate ?? "last week"}`
        : `Verdict: ${answers.verdict ?? "n/a"}`,
    },
    {
      id: "partial_snapshots",
      label: "Partial snapshots",
      severity: "amber",
      triggered: warnings.length > 0,
      summary: warnings.length > 0 ? warnings.join("; ") : "All weekly snapshots complete",
    },
  ];

  const immediateAlerts: ImmediateAlertTrigger[] = [];
  if (gscMissing) {
    immediateAlerts.push({
      eventKey: `gsc_missing_${r.snapshotDate}`,
      dedupeScope: "event",
      label: "GSC snapshot missing",
      subjectDetail: `SEO readout ${r.snapshotDate}: GSC snapshot ${gsc.state}`,
      summary: `Search Console snapshot for ${r.snapshotDate} is ${gsc.state} (${gsc.reason}).`,
    });
  }
  if (freezeMissing) {
    immediateAlerts.push({
      eventKey: `freeze_missing_${r.freezeDate}`,
      dedupeScope: "event",
      label: "Weekly live-pulse freeze missing",
      subjectDetail: `SEO readout ${r.snapshotDate}: live-pulse freeze ${r.freezeDate} missing`,
      summary: `Weekly crawlable-live-pulse freeze for ${r.freezeDate} did not reach main.`,
    });
  }
  if (answersDeclined) {
    immediateAlerts.push({
      eventKey: `answers_declined_${r.snapshotDate}`,
      dedupeScope: "event",
      label: "AI-answer visibility declined",
      subjectDetail: `SEO readout ${r.snapshotDate}: AI-answer visibility declined`,
      summary: `AnswerRank overall visibility declined vs ${answers.previousDate ?? "last week"} (${fmt(answers.mentions)}/${fmt(answers.answers)} mentions).`,
    });
  }

  let verdict: ReadoutVerdict;
  let needsAction = false;
  let nextAction: string | undefined;
  let cause: string | undefined;

  if (gscMissing || freezeMissing) {
    verdict = "BROKEN";
    needsAction = true;
    const parts = [
      gscMissing ? `GSC ${r.snapshotDate} ${gsc.state} (${gsc.reason})` : null,
      freezeMissing ? `freeze ${r.freezeDate} missing` : null,
    ].filter(Boolean);
    cause = parts.join("; ");
    nextAction = "Inspect seo-gsc-weekly workflow and commit missing snapshot(s) to main";
  } else if (answersDeclined) {
    verdict = "KILL";
    needsAction = true;
    cause = `AI-answer visibility declined since ${answers.previousDate ?? "last week"}`;
    nextAction = "Inspect AnswerRank drop and answer-page indexation (#11509)";
  } else if (questions.length > 0 && qualifyingPrompts >= 2) {
    verdict = "PASS";
    needsAction = false;
  } else {
    verdict = "INCONCLUSIVE";
    needsAction = false;
  }

  const primaryValue =
    questions.length > 0
      ? `${questionMentions}/${questionAnswers} (${namedQuestions}/${questions.length} Qs · ${indexedWatched}/${watched.length} indexed)`
      : answers.state === "ok"
        ? `${fmt(answers.mentions)}/${fmt(answers.answers)} site mentions`
        : "n/a (answers missing)";

  const vsPassKill =
    questions.length > 0
      ? `#11509: ${qualifyingPrompts}/5 orig Qs >=2/5 (pass >=2 Qs)`
      : "#11509: per-question data unavailable (byQuestion absent)";
  const windowProgress = `snapshot ${r.snapshotDate} (ongoing)`;

  const detailSlots: DetailSlot[] = [];

  if (gscMissing || freezeMissing || answersDeclined) {
    detailSlots.push({
      kind: "alert_card",
      label: "SEO / AI-answer alert",
      severity: "red",
      lines: [
        gscMissing ? `Search Console snapshot for ${r.snapshotDate} is ${gsc.state} (${gsc.reason}).` : "",
        freezeMissing ? `Weekly live-pulse freeze for ${r.freezeDate} did not reach main.` : "",
        answersDeclined ? `AI-answer visibility declined since ${answers.previousDate ?? "last week"}.` : "",
      ].filter(Boolean),
    });
  }

  if (warnings.length > 0) {
    detailSlots.push({
      kind: "alert_card",
      label: "Incomplete snapshots",
      severity: "amber",
      lines: warnings,
    });
  }

  if (questions.length > 0) {
    detailSlots.push({
      kind: "table",
      title: `Tracked #11509 questions (${ANSWER_PAGE_QUESTION_IDS[0]}–${ANSWER_PAGE_QUESTION_IDS[ANSWER_PAGE_QUESTION_IDS.length - 1]})`,
      accent: answersDeclined ? "red" : "green",
      headers: ["ID", "Question", "Mentions", "Top picks", "Last week"],
      rows: questions.map((q) => [
        q.id,
        q.query,
        `${q.mentions}/${q.answers}`,
        String(q.topPicks),
        q.previousMentions !== null && q.previousAnswers !== null
          ? `${q.previousMentions}/${q.previousAnswers}`
          : "—",
      ]),
      note: answers.previousSnapshotDate
        ? `Compared with ${answers.previousSnapshotDate} (matching inputsDigest)`
        : "Per-question WoW suppressed (missing prior snapshot or inputsDigest changed)",
    });
  }

  if (watched.length > 0) {
    detailSlots.push({
      kind: "table",
      title: "Watched answer pages in Google",
      headers: ["Page", "Indexed", "Impressions (28d)", "Clicks (28d)", "Status"],
      rows: watched.map((p) => [
        p.label,
        p.indexed ? "yes" : "no",
        fmt(p.impressions28d),
        fmt(p.clicks28d),
        p.reason ?? p.coverageState ?? (p.lastCrawlTime ? `crawled ${p.lastCrawlTime.slice(0, 10)}` : "—"),
      ]),
    });
  }

  detailSlots.push({
    kind: "facts",
    title: "Site-wide Search Console & AI referrals",
    rows: [
      {
        label: "HTML indexed",
        value: `${fmt(gsc.htmlIndexed)} of ${fmt(gsc.htmlInspected)} (${pct(gsc.htmlIndexed, gsc.htmlInspected)}) · crawled not indexed: ${fmt(gsc.crawledNotIndexed)}`,
      },
      {
        label: "Search 28d (all)",
        value: `${fmt(gsc.clicks28d)} clicks · ${fmt(gsc.impressions28d)} impressions`,
      },
      {
        label: "Search 28d (non-brand)",
        value: `${fmt(gsc.nonBrandClicks28d)} clicks · ${fmt(gsc.nonBrandImpressions28d)} impressions`,
      },
      {
        label: "AnswerRank overall",
        value: `${fmt(answers.mentions)} of ${fmt(answers.answers)} (${pct(answers.mentions, answers.answers)}) · ${fmt(answers.citations)} citations · verdict ${answers.verdict ?? "n/a"}`,
      },
      {
        label: "AI referrals (visitor-days)",
        value: REFERRAL_FAMILIES.map(([label, key]) => `${label} ${referralStr(referrals[key])}`).join(" · "),
      },
    ],
  });

  detailSlots.push({
    kind: "links",
    title: "Committed snapshots on main",
    links: [
      { label: `GSC ${r.snapshotDate}`, href: `${REPO_BLOB_BASE}/${SEO_DIR}/gsc/${r.snapshotDate}.json` },
      { label: `AnswerRank ${r.snapshotDate}`, href: `${REPO_BLOB_BASE}/${SEO_DIR}/answerrank/${r.snapshotDate}.json` },
      { label: `Umami ${r.snapshotDate}`, href: `${REPO_BLOB_BASE}/${SEO_DIR}/umami/${r.snapshotDate}.json` },
      { label: `Live-pulse freeze ${r.freezeDate}`, href: `${REPO_BLOB_BASE}/docs/snapshots/crawlable-live-pulse-${r.freezeDate}.json` },
    ],
  });

  return {
    experimentId: "seo-answer-pages",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase: "running",
    needsAction,
    nextAction,
    cause,
    primaryLabel: "AI answer mentions (#11509)",
    primaryValue,
    primaryNumeric: questionMentions,
    vsPassKill,
    windowProgress,
    guardrails,
    snapshot: {
      snapshotDate: r.snapshotDate,
      questionMentions,
      questionAnswers,
      qualifyingPrompts,
      indexedWatched,
      overallVerdict: answers.verdict,
    },
    detailSlots,
    immediateAlerts,
  };
}

export const seoAnswerPagesSpec: ReadoutSpecDefinition = {
  id: "seo-answer-pages",
  title: "SEO & AI-answer visibility",
  linkedIssue: 11509,
  hypothesis:
    "Crawlable live-pulse answer pages lift AI-engine mentions to >=2/5 engines on >=2 of the 5 original tracked prompts within 6 weeks.",
  primaryMetric: { id: "answer_mentions_11509", label: "AI answer mentions (#11509)", unit: "mentions" },
  guardrails: [
    { id: "gsc_missing", label: "GSC snapshot", severity: "red", immediateAlert: true },
    { id: "freeze_missing", label: "Weekly live-pulse freeze", severity: "red", immediateAlert: true },
    { id: "answers_declined", label: "AI-answer visibility", severity: "red", immediateAlert: true },
    { id: "partial_snapshots", label: "Partial snapshots", severity: "amber" },
  ],
  passLine: ">=2/5 engines on >=2 of 5 original tracked prompts (t19–t23) without overall decline",
  killLine: "Overall AnswerRank visibility declined week-over-week (missing GSC/freeze = BROKEN)",
  window: { kind: "ongoing" },
  retireOnFinal: false,
  frozenBaseline: "Weekly Tuesday snapshots on main (inputsDigest-gated)",
  minimumSample: "6-week AnswerRank cadence (24 queries / 360 answers)",
  dataSources: ["gsc-snapshot"],
  // Runs Wednesday 02:00 UTC (06:00 GST) so Tuesday's 05:17 UTC seo-gsc-weekly
  // workflow has collected and merged Tuesday's snapshot before evaluation.
  cadence: { kind: "weekly", dayOfWeek: "wednesday" },
  schedule: {
    upstream: "crawlable-pulse-refresh Mon 04:41 UTC; seo-gsc-weekly Tue 05:17 UTC",
    settlement: "Tuesday snapshot merged on main before Wednesday 02:00 UTC readout",
  },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const result = await fetchSeoSnapshots({
      snapshotDate: snapshotTuesdayFor(ctx.now),
      fetchImpl: ctx.fetchImpl,
      budgetMs: Math.min(ctx.budgetMs, 45_000),
      now: ctx.now,
    });
    return evaluateSeoAnswerPages(result, { period: ctx.period, now: ctx.now });
  },
};
