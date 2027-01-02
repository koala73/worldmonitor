import {
  type DecisionAuditDay,
  type DecisionAuditRow,
  type PageShadowSnapshot,
  type ScoreLogWindowSnapshot,
  fetchDecisionAuditDays,
  fetchPageShadowSnapshot,
  fetchScoreLogWindow,
} from "../adapters/redisShadow";
import {
  addUtcDays,
  type AdapterResult,
  type DetailSlot,
  type GuardrailResult,
  type ReadoutSpecDefinition,
  type SpecEvaluation,
  type SpecRunContext,
} from "../types";
import { pageDecision } from "./criticalPageShadow";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The owner reviews the three rules after this many recorded days. */
export const REVIEW_AFTER_DAYS = 14;
const KEPT_DAYS = 21;
const TABLE_DAYS = 7;
const LIST_LIMIT = 10;
const JOIN_KEY_CHARS = 150;

const NOT_RECORDING = { id: "audit_not_recording", label: "The digest recorded no decisions yesterday", severity: "red" } as const;
const NO_ROWS = { id: "audit_no_rows", label: "Digest builds were counted but no headline was recorded", severity: "red" } as const;
const TRUNCATED = { id: "audit_truncated", label: "Yesterday's record is incomplete", severity: "amber" } as const;

/**
 * One recorded UTC day, carried between runs because the rows expire after
 * three weeks. A headline is counted on the first day it was recorded, so the
 * days add up to distinct headlines.
 */
export interface HeadlineDecisionDay {
  day: string;
  builds: number;
  /** Rows read for the day, including headlines first recorded earlier. */
  rows: number;
  /** Distinct headlines the LLM labelled critical or high. */
  llmAlertLevel: number;
  cap: number;
  /** Cap cases the LLM labelled critical. */
  capCritical: number;
  /** Cap cases that reached the dashboard below the LLM's level. */
  capServed: number;
  /** Cap cases left out of their category that would have been in at the LLM's level. */
  capDropped: number;
  /** Cap cases the LLM labelled critical that both decision models judged. */
  capJudged: number;
  capJudgedPage: number;
  lock: number;
  /** Lock cases the decision models voted to page. */
  lockJudgedPage: number;
  hist: number;
  promo: number;
  keywordBadges: number;
  /** Null when the alert log could not be read. */
  sentCritical: number | null;
  sentHeld: number | null;
  freshUnlabelled: number;
  freshSeen: number;
}

interface Snapshot {
  days: HeadlineDecisionDay[];
}

interface Joins {
  /** Headlines sent as a critical alert from the full edition, by join key. */
  sent: Set<string> | null;
  /** The decision models' vote by join key. Null when the trial log could not be read. */
  votes: Map<string, boolean> | null;
}

const joinKey = (title: string) => title.toLowerCase().slice(0, JOIN_KEY_CHARS);
const belowHigh = (level: string) => level !== "critical" && level !== "high";
const fmtTime = (ms: number) => (ms > 0 ? `${new Date(ms).toISOString().slice(5, 16).replace("T", " ")} UTC` : "no time");
const share = (n: number, of: number) => (of > 0 ? `${Math.round((100 * n) / of)}%` : "n/a");

function voteText(row: DecisionAuditRow, votes: Joins["votes"]): string {
  if (!votes) return "decision models: log not read";
  const vote = votes.get(joinKey(row.title));
  return vote === undefined ? "decision models: no record" : `decision models: ${vote ? "page" : "no page"}`;
}

export function summarizeDay(audit: DecisionAuditDay, joins: Joins): HeadlineDecisionDay {
  const fresh = audit.rows.filter((row) => !row.carriedOver);
  const of = (kind: DecisionAuditRow["kind"]) => fresh.filter((row) => row.kind === kind);
  const cap = of("cap");
  const lock = of("lock");
  const capCritical = cap.filter((row) => row.llmLevel === "critical");
  const judged = capCritical.filter((row) => joins.votes?.has(joinKey(row.title)));
  const held = new Set(
    audit.rows
      .filter((row) => (row.kind === "cap" || row.kind === "hist") && belowHigh(row.shownLevel))
      .map((row) => joinKey(row.title)),
  );
  const young = [audit.fresh["5"], audit.fresh["15"]].filter((bucket) => bucket !== undefined);
  const freshUnlabelled = young.reduce((n, bucket) => n + bucket.unlabelled, 0);
  return {
    day: audit.day,
    builds: audit.builds,
    rows: audit.rows.length,
    llmAlertLevel: fresh.filter((row) => row.llmLevel === "critical" || row.llmLevel === "high").length,
    cap: cap.length,
    capCritical: capCritical.length,
    capServed: cap.filter((row) => row.served).length,
    capDropped: cap.filter((row) => !row.served && row.servedAtLlmLevel === true).length,
    capJudged: judged.length,
    capJudgedPage: judged.filter((row) => joins.votes?.get(joinKey(row.title))).length,
    lock: lock.length,
    lockJudgedPage: lock.filter((row) => joins.votes?.get(joinKey(row.title))).length,
    hist: of("hist").length,
    promo: of("promo").length,
    keywordBadges: of("kw").length,
    sentCritical: joins.sent ? joins.sent.size : null,
    sentHeld: joins.sent ? [...joins.sent].filter((key) => held.has(key)).length : null,
    freshUnlabelled,
    freshSeen: freshUnlabelled + young.reduce((n, bucket) => n + bucket.labelled, 0),
  };
}

function keptDays(previous: unknown): HeadlineDecisionDay[] {
  const days = (previous as Snapshot | undefined)?.days;
  return Array.isArray(days) ? days.filter((d) => typeof d?.day === "string" && typeof d.builds === "number") : [];
}

/** Critical first, then what reached the dashboard, then newest. */
function capOrder(a: DecisionAuditRow, b: DecisionAuditRow): number {
  const rank = (row: DecisionAuditRow) => (row.llmLevel === "critical" ? 2 : 0) + (row.served ? 1 : 0);
  return rank(b) - rank(a) || b.recordedAt - a.recordedAt;
}

function listSlot(title: string, rows: DecisionAuditRow[], meta: (row: DecisionAuditRow) => string, note?: string): DetailSlot[] {
  if (rows.length === 0) return [];
  const shown = rows.slice(0, LIST_LIMIT);
  const more = rows.length > shown.length ? `Showing ${shown.length} of ${rows.length}.` : undefined;
  return [{
    kind: "list",
    title: `${title} (${rows.length})`,
    items: shown.map((row) => ({ headline: row.title, meta: meta(row) })),
    note: [note, more].filter(Boolean).join(" ") || undefined,
  }];
}

export function evaluateHeadlineDecisions(
  input: {
    audit: AdapterResult<DecisionAuditDay[]>;
    scoreLog: AdapterResult<ScoreLogWindowSnapshot>;
    pageShadow: AdapterResult<PageShadowSnapshot>;
  },
  opts: { period: string; now: number; day: string; previousSnapshot?: unknown },
): SpecEvaluation {
  const base = {
    experimentId: "headline-decisions",
    period: opts.period,
    evaluatedAt: opts.now,
    phase: "running" as const,
    primaryLabel: "Headlines a text rule moved off the LLM's level yesterday",
    vsPassKill: `evidence for a review after ${REVIEW_AFTER_DAYS} recorded days; no pass line`,
  };
  const previousDays = keptDays(opts.previousSnapshot).filter((d) => d.day !== opts.day);
  const audit = input.audit.value?.[0];
  if (!audit) {
    const cause = `Could not read the decision audit: ${input.audit.error?.message ?? "Redis read failed"}`;
    return {
      ...base,
      verdict: "BROKEN",
      needsAction: true,
      cause,
      nextAction: "Check the Upstash credentials in the Convex production environment",
      primaryValue: "unknown",
      primaryNumeric: null,
      windowProgress: "source error",
      guardrails: [],
      detailSlots: [{ kind: "alert_card", label: "Decision audit read failed", severity: "red", lines: [cause] }],
      immediateAlerts: [],
      snapshot: { days: previousDays } satisfies Snapshot,
    };
  }

  const sent = input.scoreLog.value
    ? new Set(
        input.scoreLog.value.rows
          .filter((row) => row.eventType === "rss_alert" && row.variant === "full" && row.severity === "critical" && row.sent > 0)
          .map((row) => joinKey(row.title)),
      )
    : null;
  const votes = input.pageShadow.value
    ? new Map(
        input.pageShadow.value.rows
          .map((row) => [joinKey(row.title), pageDecision(row)] as const)
          .filter((entry): entry is readonly [string, boolean] => entry[1] !== null),
      )
    : null;
  const joins: Joins = { sent, votes };

  const today = summarizeDay(audit, joins);
  const started = previousDays.some((d) => d.builds > 0);
  const recording = today.builds > 0;
  const days = [...previousDays, ...(recording || started ? [today] : [])]
    .sort((a, b) => a.day.localeCompare(b.day))
    .slice(-KEPT_DAYS);
  const recorded = days.filter((d) => d.builds > 0);
  const sum = (pick: (d: HeadlineDecisionDay) => number) => recorded.reduce((n, d) => n + pick(d), 0);

  const incomplete = audit.truncated || audit.malformedRows > 0;
  const reviewDue = recorded.length >= REVIEW_AFTER_DAYS;
  const guardrails: GuardrailResult[] = [
    {
      ...NOT_RECORDING,
      triggered: started && !recording,
      summary: recording ? `${today.builds} digest builds recorded` : "no digest build wrote to the audit",
    },
    {
      ...NO_ROWS,
      triggered: recording && audit.rows.length === 0,
      summary: recording ? `${audit.rows.length} headlines in ${today.builds} builds` : "no builds",
    },
    {
      ...TRUNCATED,
      triggered: incomplete,
      summary: incomplete
        ? `${audit.truncated ? "the day reached its row limit" : ""}${audit.truncated && audit.malformedRows ? "; " : ""}${audit.malformedRows ? `${audit.malformedRows} unreadable rows` : ""}`
        : "complete",
    },
  ];

  if (!started && !recording) {
    return {
      ...base,
      verdict: "INCONCLUSIVE",
      needsAction: false,
      primaryValue: "not started",
      primaryNumeric: null,
      windowProgress: "waiting for the first recorded day",
      guardrails,
      detailSlots: [{
        kind: "note",
        title: "No decisions recorded yet",
        lines: [`The digest wrote nothing to news:decision-audit:v1:full:${opts.day}. Recording starts with the first accepted digest build after the deploy.`],
      }],
      immediateAlerts: [],
      snapshot: { days } satisfies Snapshot,
    };
  }

  const rows = audit.rows.filter((row) => !row.carriedOver);
  const byKind = (kind: DecisionAuditRow["kind"]) => rows.filter((row) => row.kind === kind).sort((a, b) => b.recordedAt - a.recordedAt);
  const sentNote = (row: DecisionAuditRow) => (sent?.has(joinKey(row.title)) ? " · sent as a critical alert" : "");
  const where = (row: DecisionAuditRow) =>
    row.served
      ? row.servedAtLlmLevel === false ? "on the dashboard; left out at the LLM's level" : "on the dashboard"
      : row.servedAtLlmLevel ? "left out; in at the LLM's level" : "not in the top 20 either way";

  const detailSlots: DetailSlot[] = [
    {
      kind: "facts",
      title: `Full edition, ${opts.day}`,
      accent: guardrails.some((g) => g.triggered) ? "amber" : undefined,
      rows: [
        { label: "LLM critical or high", value: String(today.llmAlertLevel) },
        {
          label: "Held by the keyword cap",
          value: `${today.cap} (${today.capCritical} LLM critical; ${today.capServed} reached the dashboard; ${today.capDropped} left out because of it)`,
        },
        { label: "Kept by the 0.9 lock", value: String(today.lock) },
        { label: "Forced to info", value: String(today.hist) },
        { label: "Raised by diplomacy", value: String(today.promo) },
        { label: "Badges with no label", value: String(today.keywordBadges) },
        {
          label: "Sent critical, shown lower",
          value: today.sentCritical === null ? "alert log not read" : `${today.sentHeld} of ${today.sentCritical}`,
        },
        {
          label: "Under 15 min, no label",
          value: `${share(today.freshUnlabelled, today.freshSeen)} of ${today.freshSeen} sightings`,
        },
        { label: "Digest builds", value: String(today.builds) },
      ],
      note: "Headlines, each counted once, on the day it was first recorded. Held by the cap: the LLM gave a higher level than the cap allowed. Badges with no label: shown critical or high more than 6 hours after publication on the keyword level alone. Sent critical, shown lower: delivered as a critical alert while the dashboard showed it below high. Under 15 min: served headlines with no LLM label yet. Counts compare deciders; they do not say which was right.",
    },
    {
      kind: "table",
      title: `For the review: ${recorded.length} of ${REVIEW_AFTER_DAYS} days recorded`,
      headers: ["Rule", "Cases so far", "Second opinion from the decision models"],
      rows: [
        [
          "Keyword cap",
          `${sum((d) => d.cap)} (${sum((d) => d.capServed)} reached the dashboard)`,
          `${sum((d) => d.capJudgedPage)} of ${sum((d) => d.capJudged)} LLM-critical cases judged: page`,
        ],
        ["Keyword 0.9 lock", String(sum((d) => d.lock)), `${sum((d) => d.lockJudgedPage)} voted to page`],
        ["Retrospective regex", String(sum((d) => d.hist)), "not compared"],
        ["Keyword badge, no label", String(sum((d) => d.keywordBadges)), "not judged: the models see a headline only when the LLM labels it"],
      ],
      note: "The decision models judge a headline only once the LLM has labelled it. A lock or retrospective case they did not vote to page has no record, so only page votes are counted there.",
    },
    ...listSlot(
      "Held by the cap",
      byKind("cap").sort(capOrder),
      (row) => `LLM ${row.llmLevel} → shown ${row.shownLevel} · keyword ${row.keywordLevel} · ${where(row)} · ${voteText(row, votes)}${sentNote(row)} · ${row.source} · ${fmtTime(row.recordedAt)}`,
    ),
    ...listSlot(
      "Kept by the 0.9 keyword lock",
      byKind("lock"),
      (row) => `keyword ${row.keywordLevel} shown · LLM ${row.llmLevel} · ${where(row)} · ${voteText(row, votes)} · ${row.source} · ${fmtTime(row.recordedAt)}`,
    ),
    ...listSlot(
      "Forced to info as a retrospective",
      byKind("hist"),
      (row) => `LLM ${row.llmLevel} → shown ${row.shownLevel} · ${voteText(row, votes)}${sentNote(row)} · ${row.source} · ${fmtTime(row.recordedAt)}`,
    ),
    ...listSlot(
      "Critical or high badge with no LLM label",
      byKind("kw"),
      (row) => `keyword ${row.keywordLevel} (${row.keywordConfidence}) · published ${fmtTime(row.publishedAt)} · ${row.source}`,
      "Served more than 6 hours after publication, which is past the window in which the relay asks the LLM.",
    ),
    {
      kind: "table",
      title: "By day",
      headers: ["Day", "LLM crit/high", "Cap", "Lock", "Retro", "Badges", "Sent crit, held"],
      rows: recorded.slice(-TABLE_DAYS).map((d) => [
        d.day.slice(5),
        String(d.llmAlertLevel),
        String(d.cap),
        String(d.lock),
        String(d.hist),
        String(d.keywordBadges),
        d.sentCritical === null ? "n/a" : `${d.sentHeld} of ${d.sentCritical}`,
      ]),
    },
  ];

  const triggered = guardrails.filter((g) => g.triggered);
  return {
    ...base,
    verdict: triggered.some((g) => g.severity === "red") ? "BROKEN" : "INCONCLUSIVE",
    needsAction: triggered.length > 0 || reviewDue,
    cause: triggered.map((g) => `${g.label}: ${g.summary}`).join(" · ") || undefined,
    nextAction: triggered.some((g) => g.severity === "red")
      ? "Check the digest function logs on Vercel for \"[redis] runRedisPipeline\" and \"decision audit write failed\""
      : triggered.length > 0
        ? "Raise DECISION_AUDIT_MAX_FIELDS in both files that pin it"
        : reviewDue
          ? "Review the cases and decide each rule: keep, or remove (#13302, #13303)"
          : undefined,
    primaryValue: recording ? `cap ${today.cap} · lock ${today.lock} · retrospective ${today.hist}` : "nothing recorded",
    primaryNumeric: recording ? today.cap + today.lock + today.hist : null,
    windowProgress: `day ${Math.min(recorded.length, REVIEW_AFTER_DAYS)} of ${REVIEW_AFTER_DAYS}`,
    guardrails,
    detailSlots: recording ? detailSlots : [{ kind: "alert_card", label: NOT_RECORDING.label, severity: "red", lines: [`No digest build wrote to news:decision-audit:v1:full:${opts.day}.`] }],
    immediateAlerts: [],
    snapshot: { days } satisfies Snapshot,
  };
}

export const headlineDecisionsSpec: ReadoutSpecDefinition = {
  id: "headline-decisions",
  title: "Headline decisions: text rules against the LLM",
  linkedIssue: 13303,
  hypothesis:
    "A daily record of every headline a keyword rule moved off the LLM's level shows, within two weeks, whether each rule can be removed.",
  primaryMetric: { id: "overridden_headlines_day", label: "Headlines a text rule moved off the LLM's level yesterday", unit: "headlines" },
  guardrails: [NOT_RECORDING, NO_ROWS, TRUNCATED],
  passLine: "None. This reports evidence for the owner's review of the cap, the 0.9 lock and the retrospective rule",
  killLine: "The digest stops recording",
  window: { kind: "rolling", days: REVIEW_AFTER_DAYS },
  retireOnFinal: false,
  frozenBaseline: "2027-01-02 08:17 UTC build: 9 of 103 LLM critical or high shown at medium; 21 of 88 critical badges with no label",
  minimumSample: `${REVIEW_AFTER_DAYS} recorded days`,
  dataSources: ["redis-shadow"],
  cadence: { kind: "daily" },
  schedule: { upstream: "Every accepted full English digest build writes news:decision-audit:v1:full:<day>" },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const day = addUtcDays(ctx.date, -1);
    const dayStart = Date.parse(`${day}T00:00:00Z`);
    const redis = {
      redisUrl: ctx.env?.UPSTASH_REDIS_REST_URL,
      redisToken: ctx.env?.UPSTASH_REDIS_REST_TOKEN,
      fetchImpl: ctx.fetchImpl,
      budgetMs: Math.min(ctx.budgetMs, 60_000),
    };
    const [audit, scoreLog, pageShadow] = await Promise.all([
      fetchDecisionAuditDays({ ...redis, days: [day] }),
      fetchScoreLogWindow({ ...redis, windowStartMs: dayStart, windowEndMs: dayStart + DAY_MS, now: ctx.now }),
      // The newest rows cover yesterday; the trial's own readout reads the whole log.
      fetchPageShadowSnapshot({ ...redis, maxPages: 3, now: ctx.now }),
    ]);
    return evaluateHeadlineDecisions(
      { audit, scoreLog, pageShadow },
      { period: ctx.period, now: ctx.now, day, previousSnapshot: ctx.previousSnapshot },
    );
  },
};
