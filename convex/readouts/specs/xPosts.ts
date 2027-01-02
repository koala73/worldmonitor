import { fetchXSourceSnapshot, type XSourceSnapshot, type XSourceState } from "../adapters/redisShadow";
import {
  addUtcDays,
  type AdapterResult,
  type GuardrailResult,
  type ImmediateAlertTrigger,
  type ReadoutSpecDefinition,
  type SpecEvaluation,
  type SpecRunContext,
} from "../types";

const MIN_MS = 60_000;
/** Mirrors `SEED_META.xFeed.maxStaleMin` in `api/health.js`: three missed 15-minute pulls. */
const FEED_DELAYED_MS = 45 * MIN_MS;
/** A rejected poll waits 30 minutes, so one or two failures must not read as an outage. */
const FEED_STOPPED_MS = 120 * MIN_MS;
/** Mirrors `SEED_META.crossStraitActivityJapanMod.maxStaleMin`: X is read once per 12 hours. */
const JAPAN_STALE_MS = 1080 * MIN_MS;
/** 96 pulls of 5 posts a day; full days in December 2026 read 472 to 500. */
const LOW_DAY_POSTS = 400;

const STOPPED = { id: "x_feed_stopped", label: "X posts have stopped", severity: "red" } as const;
const LIST_MISMATCH = { id: "x_list_mismatch", label: "X List does not match the approved accounts", severity: "red" } as const;
const DELAYED = { id: "x_feed_delayed", label: "X posts are late", severity: "amber" } as const;
const LOW_DAY = { id: "x_low_day", label: "Few X posts read yesterday", severity: "amber" } as const;
const JAPAN = { id: "x_japan_failed", label: "Japan military reports from X failed", severity: "amber" } as const;

const REPAIR_LIST = "Run scripts/verify-x-accounts.mjs and repair the List";
const CHECK_LOGS = 'Check the ais-relay logs on Railway for "X List rejected"';

interface Failure {
  what: string;
  next: string;
  /** Only the owner can clear it, so it is reported at once. */
  needsOwner: boolean;
}

function describeFailure(code: string | null): Failure {
  switch (code) {
    case "X_CREDITS_EXHAUSTED":
    case "JMOD_X_HTTP_402":
      return {
        what: "X API credits are used up",
        next: "Top up credits or fix the card at console.x.com; posts resume by themselves within about 30 minutes",
        needsOwner: true,
      };
    case "X_AUTH_FAILED":
    case "JMOD_X_AUTH_MISSING":
    case "JMOD_X_HTTP_401":
    case "JMOD_X_HTTP_403":
      return {
        what: "X rejected our API token",
        next: "Check X_BEARER_TOKEN on Railway and replace it if X revoked it",
        needsOwner: true,
      };
    case "X_MEMBERSHIP_DRIFT":
      return {
        what: "our X List no longer matches the approved accounts",
        next: REPAIR_LIST,
        needsOwner: true,
      };
    case "X_RATE_LIMITED":
      return { what: "X is rate limiting us", next: CHECK_LOGS, needsOwner: false };
    case "X_BUDGET_DEFERRED":
      return { what: "our own daily X post cap refused the pulls", next: CHECK_LOGS, needsOwner: false };
    case null:
      return {
        what: "no recent pull has succeeded and no error was recorded",
        next: "Check that ais-relay is running on Railway with X_BEARER_TOKEN and X_CURATED_LIST_ID set",
        needsOwner: false,
      };
    default:
      return { what: "pulls from X are failing", next: CHECK_LOGS, needsOwner: false };
  }
}

const withCode = (what: string, code: string | null) => (code ? `${what} (${code})` : what);

function fmtTime(ms: number | null | undefined): string {
  return ms ? `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC` : "no record";
}

function fmtAge(ms: number): string {
  const minutes = Math.floor(ms / MIN_MS);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} days`;
}

function ageOf(state: XSourceState | null, now: number): number {
  return state?.lastSuccessAt ? Math.max(0, now - state.lastSuccessAt) : Infinity;
}

/** Carried between daily runs, because the relay's record expires an hour after its last write. */
interface XPostsSnapshot {
  outage: { eventKey: string; seenAt: number } | null;
}

/** One key per outage: a pull that succeeded after the last sighting means the earlier outage ended. */
function outageKey(lastSuccessAt: number | null, period: string, previous: XPostsSnapshot["outage"]): string {
  if (previous && (lastSuccessAt === null || lastSuccessAt <= previous.seenAt)) return previous.eventKey;
  return lastSuccessAt === null ? `x_posts_no_record_${period}` : `x_posts_stopped_${lastSuccessAt}`;
}

export function evaluateXPosts(
  result: AdapterResult<XSourceSnapshot>,
  opts: { period: string; now: number; day: string; previousSnapshot?: unknown },
): SpecEvaluation {
  const base = {
    experimentId: "x-posts",
    period: opts.period,
    evaluatedAt: opts.now,
    phase: "running" as const,
    primaryLabel: "X posts read yesterday",
    vsPassKill: "red after 2 h without a pull, or at once for credits, token or List faults",
    windowProgress: "ongoing",
  };
  if (!result.value) {
    const cause = `Could not check X: ${result.error?.message ?? "Redis read failed"}`;
    return {
      ...base,
      verdict: "BROKEN",
      needsAction: true,
      cause,
      nextAction: "Check the Upstash credentials in the Convex production environment",
      primaryValue: "unknown",
      primaryNumeric: null,
      guardrails: [],
      detailSlots: [{ kind: "alert_card", label: "X check failed", severity: "red", lines: [cause] }],
      immediateAlerts: [],
    };
  }

  const { feed, japan, postsRead } = result.value;
  const feedCode = feed?.errorCode ?? null;
  const feedFailure = describeFailure(feedCode);
  const lastPull = fmtTime(feed?.lastSuccessAt);
  const feedAge = ageOf(feed, opts.now);
  const stopped = feedAge > FEED_STOPPED_MS || feedFailure.needsOwner;
  const delayed = !stopped && feedAge > FEED_DELAYED_MS;
  const feedReason = withCode(feedFailure.what, feedCode);
  const feedSummary = Number.isFinite(feedAge)
    ? `${feedReason}. Last successful pull: ${lastPull}, ${fmtAge(feedAge)} ago`
    : `${feedReason}. No successful pull on record`;

  const mismatches = feed?.listMismatches ?? 0;
  // A rejected List already reports the same fault through its error code.
  const listMismatch = mismatches > 0 && feedCode !== "X_MEMBERSHIP_DRIFT";
  const mismatchSummary = `the last daily List check found ${mismatches} ${mismatches === 1 ? "mismatch" : "mismatches"}, such as missing, extra or renamed accounts`;

  const lowDay = !stopped && (postsRead === null || postsRead < LOW_DAY_POSTS);
  const dayPosts = postsRead === null ? `no count for ${opts.day}` : `${postsRead} posts read on ${opts.day}`;

  const japanCode = japan?.errorCode ?? null;
  const japanFailed = ageOf(japan, opts.now) > JAPAN_STALE_MS
    || Boolean(japanCode?.startsWith("JMOD_X_") && !japanCode.startsWith("JMOD_X_BUDGET_"));
  const japanSummary = `Japan military reports: ${withCode("last read failed or is overdue", japanCode)}. Last success: ${fmtTime(japan?.lastSuccessAt)}; X is read once every 12 hours`;

  const guardrails: GuardrailResult[] = [
    { ...STOPPED, triggered: stopped, summary: stopped ? feedSummary : "pulling" },
    { ...LIST_MISMATCH, triggered: listMismatch, summary: listMismatch ? mismatchSummary : "matches" },
    { ...DELAYED, triggered: delayed, summary: delayed ? feedSummary : "on time" },
    { ...LOW_DAY, triggered: lowDay, summary: `${dayPosts}; a full day is about 470 to 500` },
    { ...JAPAN, triggered: japanFailed, summary: japanFailed ? japanSummary : "ok" },
  ];
  const triggered = guardrails.filter((g) => g.triggered);

  let nextAction: string | undefined;
  if (stopped) nextAction = feedFailure.next;
  else if (listMismatch) nextAction = `${REPAIR_LIST}; this clears at the next daily List check`;
  else if (delayed) nextAction = feedFailure.next;
  // The news pulls work, so a credits or token error here is usually an old read waiting for its next slot.
  else if (japanFailed) nextAction = "If it still fails tomorrow, check the cross-strait seeder logs on Railway";
  else if (lowDay) nextAction = CHECK_LOGS;

  const previousOutage = (opts.previousSnapshot as XPostsSnapshot | undefined)?.outage ?? null;
  const outage = stopped
    ? { eventKey: outageKey(feed?.lastSuccessAt ?? null, opts.period, previousOutage), seenAt: opts.now }
    : null;
  const immediateAlerts: ImmediateAlertTrigger[] = outage
    ? [{
        eventKey: outage.eventKey,
        dedupeScope: "event",
        label: STOPPED.label,
        subjectDetail: `${STOPPED.label}: ${feedFailure.what} (last pull ${lastPull})`,
        summary: `${feedSummary}. Next: ${feedFailure.next}.`,
      }]
    : [];

  return {
    ...base,
    verdict: stopped ? "KILL" : triggered.length > 0 ? "INCONCLUSIVE" : "PASS",
    needsAction: triggered.length > 0,
    cause: triggered.map((g) => g.summary).join(" · ") || undefined,
    nextAction,
    primaryValue: stopped ? `stopped, last pull ${lastPull}` : dayPosts,
    primaryNumeric: postsRead,
    guardrails,
    detailSlots: [
      {
        kind: "facts",
        title: "Posts from X",
        accent: stopped || listMismatch ? "red" : triggered.length > 0 ? "amber" : "green",
        rows: [
          { label: "News, last pull", value: lastPull },
          { label: "News error", value: feedCode ?? "none" },
          { label: "List mismatches", value: String(mismatches) },
          { label: `Posts ${opts.day}`, value: postsRead === null ? "no count" : String(postsRead) },
          { label: "Japan, last read", value: fmtTime(japan?.lastSuccessAt) },
          { label: "Japan error", value: japanCode ?? "none" },
        ],
      },
    ],
    immediateAlerts,
    snapshot: { outage } satisfies XPostsSnapshot,
  };
}

export const xPostsSpec: ReadoutSpecDefinition = {
  id: "x-posts",
  title: "X posts",
  linkedIssue: 13287,
  hypothesis: "A daily check of both X readers catches an outage the dashboard hides by showing the last saved posts.",
  primaryMetric: { id: "x_posts_read_day", label: "X posts read yesterday", unit: "posts" },
  guardrails: [STOPPED, LIST_MISMATCH, DELAYED, LOW_DAY, JAPAN],
  passLine: `News accounts pulled within 45 min, at least ${LOW_DAY_POSTS} posts yesterday, Japan reports read on schedule`,
  killLine: "No successful pull for 2 h, or a credits, token or List fault",
  window: { kind: "ongoing" },
  retireOnFinal: false,
  frozenBaseline: "2026-12-03 through 2026-12-22: 472 to 500 posts a day",
  minimumSample: "none",
  dataSources: ["redis-shadow"],
  cadence: { kind: "daily" },
  schedule: { upstream: "ais-relay pulls X every 15 min; Japan reports every 12 h" },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const day = addUtcDays(ctx.date, -1);
    const result = await fetchXSourceSnapshot({
      day,
      redisUrl: ctx.env?.UPSTASH_REDIS_REST_URL,
      redisToken: ctx.env?.UPSTASH_REDIS_REST_TOKEN,
      fetchImpl: ctx.fetchImpl,
      budgetMs: Math.min(ctx.budgetMs, 60_000),
    });
    return evaluateXPosts(result, {
      period: ctx.period,
      now: ctx.now,
      day,
      previousSnapshot: ctx.previousSnapshot,
    });
  },
};
