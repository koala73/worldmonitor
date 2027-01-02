import { fetchLiveVideoAudit, type LiveVideoAuditSnapshot } from "../adapters/redisShadow";
import type {
  AdapterResult,
  DetailSlot,
  GuardrailResult,
  ReadoutSpecDefinition,
  SpecEvaluation,
  SpecRunContext,
} from "../types";

const HOUR_MS = 60 * 60_000;
/** The audit starts at 05:17 UTC and the digest at 02:00, so a run on schedule is about 21 hours old. */
const OVERDUE_MS = 30 * HOUR_MS;
/** One blocked run is common; three days without a result means nobody is watching the streams. */
const BLIND_MS = 72 * HOUR_MS;
const MAX_LISTED = 25;
const MAX_NAMED = 5;

const DARK = { id: "live_video_default_dark", label: "A default live video has nothing to play", severity: "red" } as const;
const BROKEN_SLOTS = { id: "live_video_broken", label: "Live videos need a new stream", severity: "amber" } as const;
const CHECK_MISSED = { id: "live_video_check_missed", label: "The last live video check did not finish", severity: "amber" } as const;

const STATUS_TEXT: Record<string, string> = {
  "needs-replacement": "nothing plays",
  degraded: "first stream failed, a backup may be playing",
  empty: "no stream configured",
};

const fmtTime = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export function evaluateLiveVideoSources(
  fetched: AdapterResult<LiveVideoAuditSnapshot>,
  opts: { period: string; now: number },
): SpecEvaluation {
  const base = {
    experimentId: "live-video-sources",
    period: opts.period,
    evaluatedAt: opts.now,
    phase: "running" as const,
    primaryLabel: "Live videos needing a new stream",
    vsPassKill: "red when a default video has nothing to play, or after 3 days without a result",
    windowProgress: "ongoing",
    immediateAlerts: [],
  };
  if (!fetched.value) {
    const cause = `Could not read the live video check: ${fetched.error?.message ?? "Redis read failed"}`;
    return {
      ...base,
      verdict: "BROKEN",
      needsAction: true,
      cause,
      nextAction: "Check the Upstash credentials in the Convex production environment",
      primaryValue: "unknown",
      primaryNumeric: null,
      guardrails: [],
      detailSlots: [{ kind: "alert_card", label: "Live video check unreadable", severity: "red", lines: [cause] }],
    };
  }

  const { result, failure } = fetched.value;
  const findings = result?.findings ?? [];
  const dark = findings.filter((f) => f.dark);
  const age = result ? opts.now - result.checkedAt : Infinity;
  const failed = failure && failure.failedAt > (result?.checkedAt ?? 0) ? failure : null;
  const missed = failed !== null || age > OVERDUE_MS;
  const blind = age > BLIND_MS;
  const lastResult = result ? fmtTime(result.checkedAt) : "none stored";

  const named = findings.slice(0, MAX_NAMED).map((f) => f.slot).join(", ");
  const more = findings.length - MAX_NAMED;
  const findingsSummary = result
    ? `${findings.length} of ${result.slots} live videos need a new stream${findings.length > 0 ? `: ${named}${more > 0 ? ` and ${more} more` : ""}` : ""}`
    : "no result";
  const missedSummary = `${failed ? `The check on ${fmtTime(failed.failedAt)} failed: ${failed.reason}` : "No check has reported on schedule"}. Last result: ${lastResult}`;

  const guardrails: GuardrailResult[] = [
    { ...DARK, triggered: dark.length > 0, summary: dark.length > 0 ? dark.map((f) => `${f.slot} (${f.surface})`).join(", ") : "none" },
    { ...BROKEN_SLOTS, triggered: findings.length > 0, summary: findingsSummary },
    { ...CHECK_MISSED, triggered: missed, summary: missed ? missedSummary : "on schedule" },
  ];
  const fixSlots = 'Follow "Fix a slot" in issue #8545';
  const fixCheck = failed?.runUrl
    ? "Open the failed run linked below"
    : "Check the Live Video Source Audit workflow on GitHub; it runs daily at 05:17 UTC";
  const runUrl = failed ? failed.runUrl : result?.runUrl;

  const detailSlots: DetailSlot[] = [
    {
      kind: "facts",
      title: "Live video check",
      accent: dark.length > 0 || blind ? "red" : findings.length > 0 || missed ? "amber" : "green",
      rows: [
        { label: "Last result", value: lastResult },
        ...(failed ? [{ label: "Last run", value: `failed ${fmtTime(failed.failedAt)}` }] : []),
        ...(result
          ? [
              { label: "Need a new stream", value: `${findings.length} of ${result.slots}` },
              { label: "Could not verify", value: String(result.unverifiable) },
            ]
          : []),
      ],
    },
  ];
  if (findings.length > 0) {
    detailSlots.push({
      kind: "list",
      title: "Need a new stream",
      accent: dark.length > 0 ? "red" : "amber",
      items: findings.slice(0, MAX_LISTED).map((f) => ({
        headline: f.slot,
        meta: `${f.surface} · ${STATUS_TEXT[f.status] ?? f.status} · ${f.why}`,
      })),
      ...(findings.length > MAX_LISTED ? { note: `and ${findings.length - MAX_LISTED} more in issue #8545` } : {}),
    });
  }
  if (runUrl) {
    detailSlots.push({ kind: "links", title: "Evidence", links: [{ label: failed ? "Failed run" : "Audit run", href: runUrl }] });
  }

  return {
    ...base,
    verdict: blind ? "BROKEN" : dark.length > 0 ? "KILL" : findings.length > 0 || missed ? "INCONCLUSIVE" : "PASS",
    needsAction: findings.length > 0 || missed,
    cause: [missed && missedSummary, findings.length > 0 && findingsSummary].filter(Boolean).join(" · ") || undefined,
    nextAction: [missed && fixCheck, findings.length > 0 && fixSlots].filter(Boolean).join(". ") || undefined,
    primaryValue: result ? `${findings.length} of ${result.slots}${missed ? ` on ${lastResult.slice(0, 10)}` : ""}` : "no result",
    primaryNumeric: result ? findings.length : null,
    guardrails,
    detailSlots,
  };
}

export const liveVideoSourcesSpec: ReadoutSpecDefinition = {
  id: "live-video-sources",
  title: "Live videos",
  linkedIssue: 8545,
  hypothesis: "A daily line in the email gets dead webcams and news streams replaced, which an open issue alone did not.",
  primaryMetric: { id: "live_video_findings", label: "Live videos needing a new stream", unit: "videos" },
  guardrails: [DARK, BROKEN_SLOTS, CHECK_MISSED],
  passLine: "Every live video plays, and the last daily check finished",
  killLine: "A default live video has nothing to play",
  window: { kind: "ongoing" },
  retireOnFinal: false,
  frozenBaseline: "2026-12-24 through 2026-12-31: 18 to 19 videos",
  minimumSample: "none",
  dataSources: ["redis-shadow"],
  cadence: { kind: "daily" },
  schedule: { upstream: "GitHub Actions checks every stream daily at 05:17 UTC" },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const fetched = await fetchLiveVideoAudit({
      redisUrl: ctx.env?.UPSTASH_REDIS_REST_URL,
      redisToken: ctx.env?.UPSTASH_REDIS_REST_TOKEN,
      fetchImpl: ctx.fetchImpl,
      budgetMs: Math.min(ctx.budgetMs, 60_000),
    });
    return evaluateLiveVideoSources(fetched, { period: ctx.period, now: ctx.now });
  },
};
