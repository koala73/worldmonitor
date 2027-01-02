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
// Trial log pages of 2,000 rows, newest first. On 2027-01-02 the trial kept 101 rows
// in its first 46 minutes, about 3,200 a day at that rate. The readout needs the day
// plus the two hours after it.
const TRIAL_LOG_PAGES = 5;
const SIDE_PARTIAL = { id: "side_logs_partial", label: "The alert log or the trial log was only partly read", severity: "amber" } as const;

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
  histJudgedPage: number;
  hist: number;
  promo: number;
  keywordBadges: number;
  /** Null when the alert log could not be read. */
  sentCritical: number | null;
  /** Sent as a critical alert and served below high. */
  sentHeld: number | null;
  /** Sent as a critical alert, held below high, and left out of its category all day. */
  sentNotShown: number | null;
  /** The alert log or the trial log was only partly read, so the joined figures undercount. */
  sidePartial: boolean;
  freshUnlabelled: number;
  freshSeen: number;
}

interface Snapshot {
  days: HeadlineDecisionDay[];
  /** Kept apart from `days`, which drops a day after KEPT_DAYS: an outage longer than that is still an outage. */
  firstRecordedDay?: string;
}

interface Joins {
  /** Headlines sent as a critical alert from the full edition, by join key. */
  sent: Set<string> | null;
  /** The decision models' vote by join key. Null when the trial log could not be read. */
  votes: Map<string, boolean> | null;
  /** Why a log that was read is incomplete for the day. Empty when both are complete. */
  partial: string[];
  votesPartial: boolean;
}

const joinKey = (title: string) => title.toLowerCase().slice(0, JOIN_KEY_CHARS);
/**
 * What a row is counted as. The diplomacy promotion runs after the rules, so it can raise a
 * headline a rule held back to the level the LLM gave. The rule then changed nothing the reader
 * saw, and the row is one more headline the promotion raised.
 */
const countedAs = (row: DecisionAuditRow): DecisionAuditRow["kind"] =>
  (row.kind === "cap" || row.kind === "lock" || row.kind === "hist") && row.shownLevel === row.llmLevel ? "promo" : row.kind;
const belowHigh = (level: string) => level !== "critical" && level !== "high";
const fmtTime = (ms: number) => (ms > 0 ? `${new Date(ms).toISOString().slice(5, 16).replace("T", " ")} UTC` : "no time");
const share = (n: number, of: number) => (of > 0 ? `${Math.round((100 * n) / of)}%` : "n/a");

function voteText(row: DecisionAuditRow, joins: Joins): string {
  if (!joins.votes) return "decision models: log not read";
  const vote = joins.votes.get(joinKey(row.title));
  if (vote !== undefined) return `decision models: ${vote ? "page" : "no page"}`;
  return joins.votesPartial ? "decision models: no record (log partly read)" : "decision models: no record";
}

export function summarizeDay(audit: DecisionAuditDay, joins: Joins): HeadlineDecisionDay {
  const fresh = audit.rows.filter((row) => !row.carriedOver);
  const of = (kind: DecisionAuditRow["kind"]) => fresh.filter((row) => countedAs(row) === kind);
  const cap = of("cap");
  const lock = of("lock");
  const capCritical = cap.filter((row) => row.llmLevel === "critical");
  const judged = capCritical.filter((row) => joins.votes?.has(joinKey(row.title)));
  // Every row of the day, so an alert sent yesterday for a headline first recorded earlier still joins.
  const held = audit.rows.filter((row) => (row.kind === "cap" || row.kind === "hist") && belowHigh(row.shownLevel));
  // The level of the first build that served it. A row is written once, so a headline recorded
  // unserved at medium and later served at high was never shown below high.
  const shownLower = new Set(held.filter((row) => row.served && belowHigh(row.servedLevel ?? row.shownLevel)).map((row) => joinKey(row.title)));
  const notShown = new Set(held.filter((row) => !row.served).map((row) => joinKey(row.title)).filter((key) => !shownLower.has(key)));
  const young = [audit.fresh["5"], audit.fresh["15"]].filter((bucket) => bucket !== undefined);
  const freshUnlabelled = young.reduce((n, bucket) => n + bucket.unlabelled, 0);
  return {
    day: audit.day,
    builds: audit.builds,
    rows: audit.rows.length,
    llmAlertLevel: fresh.filter((row) => row.llmLevel === "critical" || row.llmLevel === "high").length,
    cap: cap.length,
    capCritical: capCritical.length,
    // Not one the promotion had raised to the LLM's level by the first build that served it.
    capServed: cap.filter((row) => row.served && row.servedLevel !== row.llmLevel).length,
    capDropped: cap.filter((row) => !row.served && row.servedAtLlmLevel === true).length,
    capJudged: judged.length,
    capJudgedPage: judged.filter((row) => joins.votes?.get(joinKey(row.title))).length,
    lock: lock.length,
    lockJudgedPage: lock.filter((row) => joins.votes?.get(joinKey(row.title))).length,
    hist: of("hist").length,
    histJudgedPage: of("hist").filter((row) => joins.votes?.get(joinKey(row.title))).length,
    promo: of("promo").length,
    keywordBadges: of("kw").length,
    sentCritical: joins.sent ? joins.sent.size : null,
    sentHeld: joins.sent ? [...joins.sent].filter((key) => shownLower.has(key)).length : null,
    sentNotShown: joins.sent ? [...joins.sent].filter((key) => notShown.has(key)).length : null,
    sidePartial: joins.partial.length > 0,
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
  const previousFirst = (opts.previousSnapshot as Snapshot | undefined)?.firstRecordedDay;
  const firstBefore = typeof previousFirst === "string" ? previousFirst : previousDays.find((d) => d.builds > 0)?.day;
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
      snapshot: { days: previousDays, firstRecordedDay: firstBefore } satisfies Snapshot,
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
  // A cut-short read makes a sent alert look unsent and a vote look missing.
  const partial: string[] = [];
  const alertLog = input.scoreLog.value;
  if (alertLog && (alertLog.truncated || alertLog.malformedRows > 0)) {
    partial.push(`alert log: ${[alertLog.truncated ? "row limit reached" : "", alertLog.malformedRows ? `${alertLog.malformedRows} unreadable rows` : ""].filter(Boolean).join(", ")}`);
  }
  // A read that failed leaves the day without its alerts or votes, and the day is saved that way.
  if (!alertLog) partial.push(`alert log: not read (${input.scoreLog.error?.message ?? "read failed"})`);
  const trialLog = input.pageShadow.value;
  if (!trialLog) partial.push(`trial log: not read (${input.pageShadow.error?.message ?? "read failed"})`);
  const dayStart = Date.parse(`${opts.day}T00:00:00Z`);
  // The trial log is read newest first. It covers the day once a row older than the day has been read.
  const votesCutShort = !!trialLog && trialLog.truncated && !trialLog.rows.some((row) => row.at < dayStart);
  if (trialLog && votesCutShort) partial.push(`trial log: read ${trialLog.rows.length} of ${trialLog.listLength} rows, none older than the day`);
  if (trialLog && trialLog.malformedRows > 0) partial.push(`trial log: ${trialLog.malformedRows} unreadable rows`);
  const joins: Joins = { sent, votes, partial, votesPartial: partial.some((reason) => reason.startsWith("trial log")) };

  const today = summarizeDay(audit, joins);
  const started = firstBefore !== undefined;
  const recording = today.builds > 0;
  const firstRecordedDay = firstBefore ?? (recording ? today.day : undefined);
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
    { ...SIDE_PARTIAL, triggered: partial.length > 0, summary: partial.join("; ") || "complete" },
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
      snapshot: { days, firstRecordedDay } satisfies Snapshot,
    };
  }

  const rows = audit.rows.filter((row) => !row.carriedOver);
  const byKind = (kind: DecisionAuditRow["kind"]) => rows.filter((row) => countedAs(row) === kind).sort((a, b) => b.recordedAt - a.recordedAt);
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
          value: today.sentCritical === null
            ? "alert log not read"
            : `${today.sentHeld} shown lower, ${today.sentNotShown} not shown, of ${today.sentCritical} sent${partial.some((reason) => reason.startsWith("alert log")) ? " (alert log partly read)" : ""}`,
        },
        {
          label: "Under 15 min, no label",
          value: `${share(today.freshUnlabelled, today.freshSeen)} of ${today.freshSeen} sightings`,
        },
        { label: "Digest builds", value: String(today.builds) },
      ],
      note: "Headlines, each counted once, on the day it was first recorded. Held by the cap: the LLM gave a higher level than the cap allowed. A headline a rule held that the diplomacy rule then raised back to the LLM's level is counted under Raised by diplomacy, not under the rule. Badges with no label: shown critical or high more than 6 hours after publication on the keyword level alone. Sent critical, shown lower: delivered as a critical alert while the keyword cap or the retrospective rule held it below high on the dashboard; not shown means the rule held it below high and it was left out of its category. A headline the LLM itself lowered after the alert is not counted. Under 15 min: served headlines with no LLM label yet. Counts compare deciders; they do not say which was right.",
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
        ["Retrospective regex", String(sum((d) => d.hist)), `${sum((d) => d.histJudgedPage)} voted to page`],
        ["Keyword badge, no label", String(sum((d) => d.keywordBadges)), "not judged: the models see a headline only when the LLM labels it"],
      ],
      note: `The decision models judge a headline only once the LLM has labelled it. A lock or retrospective case they did not vote to page has no record, so only page votes are counted there.${recorded.some((d) => d.sidePartial) ? ` On ${recorded.filter((d) => d.sidePartial).length} of these days the alert log or the trial log was only partly read, so the joined figures undercount.` : ""}`,
    },
    ...listSlot(
      "Held by the cap",
      byKind("cap").sort(capOrder),
      (row) => `LLM ${row.llmLevel} → shown ${row.shownLevel} · keyword ${row.keywordLevel} · ${where(row)} · ${voteText(row, joins)}${sentNote(row)} · ${row.source} · ${fmtTime(row.recordedAt)}`,
    ),
    ...listSlot(
      "Kept by the 0.9 keyword lock",
      byKind("lock"),
      (row) => `keyword ${row.keywordLevel} shown · LLM ${row.llmLevel} · ${where(row)} · ${voteText(row, joins)} · ${row.source} · ${fmtTime(row.recordedAt)}`,
    ),
    ...listSlot(
      "Forced to info as a retrospective",
      byKind("hist"),
      (row) => `LLM ${row.llmLevel} → shown ${row.shownLevel} · ${voteText(row, joins)}${sentNote(row)} · ${row.source} · ${fmtTime(row.recordedAt)}`,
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
      headers: ["Day", "LLM crit/high", "Cap", "Lock", "Retro", "Badges", "Sent crit: lower / absent / all"],
      rows: recorded.slice(-TABLE_DAYS).map((d) => [
        d.day.slice(5),
        String(d.llmAlertLevel),
        String(d.cap),
        String(d.lock),
        String(d.hist),
        String(d.keywordBadges),
        d.sentCritical === null ? "n/a" : `${d.sentHeld} / ${d.sentNotShown ?? 0} / ${d.sentCritical}`,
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
      : incomplete
        ? [
            audit.truncated ? "Raise DECISION_AUDIT_MAX_FIELDS in both files that pin it" : "",
            audit.malformedRows > 0 ? `${audit.truncated ? "find" : "Find"} what wrote the unreadable rows in news:decision-audit:v1:full:${opts.day}` : "",
          ].filter(Boolean).join(", and ")
        : triggered.length > 0
          ? !alertLog || !trialLog
            ? "Check why the Redis read named above failed"
            : alertLog.truncated || votesCutShort
            ? "Raise the read limit that was reached: maxRowsPerDay for the alert log, TRIAL_LOG_PAGES for the trial log"
            : "Find what wrote the unreadable rows named above"
        : reviewDue
          ? "Review the cases and decide each rule: keep, or remove (#13302, #13303)"
          : undefined,
    primaryValue: recording ? `cap ${today.cap} · lock ${today.lock} · retrospective ${today.hist}` : "nothing recorded",
    primaryNumeric: recording ? today.cap + today.lock + today.hist : null,
    windowProgress: `day ${Math.min(recorded.length, REVIEW_AFTER_DAYS)} of ${REVIEW_AFTER_DAYS}`,
    guardrails,
    detailSlots: recording ? detailSlots : [{ kind: "alert_card", label: NOT_RECORDING.label, severity: "red", lines: [`No digest build wrote to news:decision-audit:v1:full:${opts.day}.`] }],
    immediateAlerts: [],
    snapshot: { days, firstRecordedDay } satisfies Snapshot,
  };
}

export const headlineDecisionsSpec: ReadoutSpecDefinition = {
  id: "headline-decisions",
  title: "Headline decisions: text rules against the LLM",
  linkedIssue: 13303,
  hypothesis:
    "A daily record of every headline a keyword rule moved off the LLM's level shows, within two weeks, whether each rule can be removed.",
  primaryMetric: { id: "overridden_headlines_day", label: "Headlines a text rule moved off the LLM's level yesterday", unit: "headlines" },
  guardrails: [NOT_RECORDING, NO_ROWS, TRUNCATED, SIDE_PARTIAL],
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
      fetchPageShadowSnapshot({ ...redis, maxPages: TRIAL_LOG_PAGES, now: ctx.now }),
    ]);
    return evaluateHeadlineDecisions(
      { audit, scoreLog, pageShadow },
      { period: ctx.period, now: ctx.now, day, previousSnapshot: ctx.previousSnapshot },
    );
  },
};
