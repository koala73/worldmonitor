import { type AxiomRow, fetchAxiomTabular, resolveAxiomQueryToken } from "../adapters/axiom";
import { addUtcDays, type ReadoutSpecDefinition, type SpecEvaluation, type SpecRunContext } from "../types";

// Production wm_api_usage, [2026-12-22, 2026-12-26) UTC. Weight by commands across
// the entire window. Mixed pipelines apportion response bytes by command count.
const BASE = {
  gbPerDay: 738_217_086_427 / 4e9,
  get: 135_482_841_050 / 18_153_461,
  set: 10_426_939_091 / 579_755,
};
const ROUTES = [
  { name: "list-country-headlines", p95: 2110.74 },
  { name: "search-claim-headlines", p95: 2240.35 },
  // Excludes internal warmer pings (api-key/anon with the truncated warmer UA and Accept-Language: *)
  // while keeping real wms_ session-token readers in ok and p95_ms.
  { name: "list-feed-digest", p95: 865.90 },
  { name: "list-media-perspective", p95: null }, // Only 46 HTTP 200s in the baseline.
];
const MIN_OK = 100;
const PREVIOUS_GB = 5120;

// Keep the all-plane totals outside the Vercel country filter.
const REDIS_QUERY = `['wm_api_usage']
| where event_type == "redis_bytes" and deployment_env == "production"
| extend country = execution_plane == "vercel" and key_family == "rss:feed-country:v1:full:*"
| summarize sent = sum(redis_req_bytes), received = sum(redis_res_bytes),
    get_bytes = sumif(redis_res_bytes, country and redis_command == "GET"),
    gets = sumif(commands, country and redis_command == "GET"),
    set_bytes = sumif(redis_req_bytes, country and redis_command == "SET"),
    sets = sumif(commands, country and redis_command == "SET")`;

const ROUTE_QUERY = `['wm_api_usage']
| where event_type == "request" and execution_plane == "vercel-edge"
| where host in ("api.worldmonitor.app", "www.worldmonitor.app")
| where route in (${ROUTES.map(({ name }) => `"/api/news/v1/${name}"`).join(", ")})
| extend digest_warmer = route == "/api/news/v1/list-feed-digest" and origin_kind == "api-key" and auth_kind == "anon" and accept_language == "*" and user_agent == "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
| summarize requests = count(), ok = countif(status == 200 and not(digest_warmer)), failed = countif(status >= 500 and status < 600),
    p95_ms = percentileif(duration_ms, 95, status == 200 and not(digest_warmer)) by route`;

const LATENCY = { id: "p95", label: "Route p95 above +10%", severity: "red" } as const;
const ERRORS = { id: "5xx", label: "News route 5xx", severity: "amber" } as const;
const VOLUME = { id: "volume", label: "Above previous 30-day threshold", severity: "amber" } as const;

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function bytesPerCommand(bytes: unknown, commands: unknown): number | null {
  const total = count(bytes);
  const n = count(commands);
  return total && n ? total / n : null;
}

function comparison(value: number | null, baseline: number, digits = 0): string {
  if (value === null) return "missing";
  const change = Math.round((value / baseline - 1) * 1000) / 10;
  return `${value.toFixed(digits)} vs ${baseline.toFixed(digits)} (${change > 0 ? "+" : ""}${change.toFixed(1)}%)`;
}

function routeMetrics(rows: AxiomRow[]) {
  const slow: string[] = [];
  const errors: string[] = [];
  const gaps: string[] = [];
  const table = ROUTES.map(({ name, p95 }) => {
    const row = rows.find((r) => r.route === `/api/news/v1/${name}`);
    const total = count(row?.requests);
    const ok = count(row?.ok);
    const failed = count(row?.failed);
    if (!total || ok === null || failed === null || ok + failed > total) {
      gaps.push(`${name} missing`);
      return [name, "missing", "—", "—"];
    }
    if (failed > 0) errors.push(`${name} ${failed}/${total} 5xx`);
    const ms = row?.p95_ms;
    let latency: string;
    if (ok < MIN_OK) {
      latency = "low sample";
      if (p95 !== null) gaps.push(`${name} only ${ok} HTTP 200s`);
    } else if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
      latency = "missing p95";
      if (p95 !== null) gaps.push(`${name} missing p95`);
    } else if (p95 === null) {
      latency = `${ms.toFixed(0)} (no baseline)`;
    } else {
      latency = comparison(ms, p95);
      if (ms > p95 * 1.1) {
        slow.push(`${name} p95 ${ms.toFixed(1)} ms exceeds ${(p95 * 1.1).toFixed(1)} ms`);
        latency += " ABOVE";
      }
    }
    return [name, String(ok), latency, `${failed}/${total}`];
  });
  return { table, slow, errors, gaps };
}

async function evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
  const day = addUtcDays(ctx.date, -1);
  const common = {
    windowStartMs: Date.parse(day),
    windowEndMs: Date.parse(ctx.date),
    token: resolveAxiomQueryToken(ctx.env),
    fetchImpl: ctx.fetchImpl,
    budgetMs: Math.min(ctx.budgetMs, 60_000),
    now: ctx.now,
  };
  const [redis, requests] = await Promise.all([
    fetchAxiomTabular({ ...common, apl: REDIS_QUERY }),
    fetchAxiomTabular({ ...common, apl: ROUTE_QUERY }),
  ]);
  const row = redis.value?.rows[0];
  const sent = count(row?.sent);
  const received = count(row?.received);
  const gb = sent && received ? (sent + received) / 1e9 : null;
  const projected = gb === null ? null : gb * 30;
  const over = projected !== null && projected > PREVIOUS_GB;
  const projection = projected === null
    ? "30d projection missing"
    : `${projected.toFixed(1)} GB/30d ${over ? "above" : "within"} previous ${PREVIOUS_GB} GB`;
  const get = bytesPerCommand(row?.get_bytes, row?.gets);
  const set = bytesPerCommand(row?.set_bytes, row?.sets);
  const { table, slow, errors, gaps } = routeMetrics(requests.value?.rows ?? []);
  const redisGaps: string[] = [];
  if (gb === null) redisGaps.push("Redis total missing");
  if (get === null) redisGaps.push("GET missing");
  if (set === null) redisGaps.push("SET missing");

  const guardrails = [
    { ...LATENCY, triggered: slow.length > 0, summary: slow.join(", ") },
    { ...ERRORS, triggered: errors.length > 0, summary: errors.join(", ") },
    { ...VOLUME, triggered: over, summary: projection },
  ];
  const causes = guardrails.filter((g) => g.triggered).map((g) => g.summary);
  if (redis.error) causes.push(`Redis Axiom query failed (${redis.error.code})`);
  else causes.push(...redisGaps);
  if (requests.error) causes.push(`Route Axiom query failed (${requests.error.code})`);
  else causes.push(...gaps);
  const verdict = redis.error || requests.error ? "BROKEN"
    : slow.length ? "KILL"
    : causes.length ? "INCONCLUSIVE" : "PASS";
  let nextAction: string | undefined;
  if (slow.length || errors.length) nextAction = "Inspect affected news routes and recent changes";
  else if (redisGaps.length || gaps.length) nextAction = "Check wm_api_usage coverage";
  else if (over) nextAction = "Review Redis traffic by key family";
  return {
    experimentId: rssCountryCompressionSpec.id,
    period: ctx.period,
    evaluatedAt: ctx.now,
    phase: "running",
    verdict,
    needsAction: causes.length > 0,
    cause: causes.join(" · ") || undefined,
    nextAction,
    primaryLabel: rssCountryCompressionSpec.primaryMetric.label,
    primaryNumeric: gb,
    primaryValue: gb === null ? "missing" : `${gb.toFixed(2)} GB/day`,
    vsPassKill: projection,
    windowProgress: `${day} UTC`,
    guardrails,
    immediateAlerts: [],
    detailSlots: [
      {
        kind: "facts",
        accent: over || redisGaps.length ? "amber" : "green",
        title: `Production Redis · ${day} UTC vs Dec 22–25, 2026`,
        rows: [
          { label: "Metered GB/day · all planes", value: comparison(gb, BASE.gbPerDay, 2) },
          { label: "Projected at this rate", value: projection },
          { label: "Country GET response B/command", value: comparison(get, BASE.get) },
          { label: "Country SET request B/command", value: comparison(set, BASE.set) },
        ],
        note: "Vercel country bytes are proxies. Mixed pipeline responses are split by command count.",
      },
      {
        kind: "table",
        accent: slow.length ? "red" : errors.length || gaps.length ? "amber" : "green",
        title: "News routes · HTTP 200 p95 vs baseline (+10% limit)",
        headers: ["Route", "200s", "p95 ms", "5xx/all"],
        rows: table,
        note: `At least ${MIN_OK} HTTP 200s per route. Digest p95 excludes internal warmer rebuilds; media perspective had only 46 at baseline.`,
      },
    ],
  };
}

export const rssCountryCompressionSpec: ReadoutSpecDefinition = {
  id: "rss-country-compression",
  title: "RSS country compression",
  linkedIssue: null,
  hypothesis: "Country bytes per command fall without slowing the main news routes.",
  primaryMetric: { id: "redis_gb_day", label: "Production metered Redis", unit: "GB/day" },
  guardrails: [LATENCY, ERRORS, VOLUME],
  passLine: "Within the previous 5120 GB/30d threshold, no 5xx and main route p95 within +10%",
  killLine: "Any adequately sampled main route p95 above +10%",
  window: { kind: "ongoing" },
  retireOnFinal: false,
  frozenBaseline: "2026-12-22 through 2026-12-25 UTC, before country compression rollout",
  minimumSample: `${MIN_OK} HTTP 200s per main route per day`,
  dataSources: ["axiom"],
  cadence: { kind: "daily" },
  schedule: { upstream: "Axiom wm_api_usage, previous UTC day" },
  evaluate,
};
