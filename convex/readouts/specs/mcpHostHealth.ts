import {
  type AxiomRow,
  type AxiomTabularResult,
  fetchAxiomTabular,
  resolveAxiomQueryToken,
} from "../adapters/axiom";
import type {
  AdapterResult,
  DetailSlot,
  GuardrailResult,
  ReadoutSpecDefinition,
  ReadoutVerdict,
  SpecEvaluation,
  SpecRunContext,
} from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;

export const MCP_HOST_HEALTH_WINDOW_DAYS = 7;
/** A host needs this many signed-in tool calls in the window before its failure share can trigger. */
export const MCP_HOST_MIN_CALLS = 100;
/** Failed = HTTP 5xx or a tool result marked server_error. Baseline 2026-12: under 0.2% on every host. */
export const MCP_HOST_FAILED_RED_PCT = 2;
export const MCP_HOST_FAILED_AMBER_PCT = 0.5;
/** p95 of successful calls. Baseline 2026-12: 0.6 s (Cursor) to 2.7 s (direct API callers). */
export const MCP_HOST_P95_AMBER_MS = 5_000;
/** Tools need this many successful calls before their p95 is listed. */
export const MCP_TOOL_MIN_OK_CALLS = 20;
export const MCP_TOOL_LIST_LIMIT = 5;

/**
 * Hosts in display order. "claude-directory" is the /mcp/claude route the Claude
 * Directory connector uses (logged since 2026-12-12); "claude" is every other
 * Claude client, including the plugin on /mcp. The other
 * hosts are told apart by user agent, because tool-call rows rarely carry the
 * client name the host sent at initialize.
 */
export const MCP_HOSTS = [
  { id: "claude", label: "Claude" },
  { id: "claude-directory", label: "Claude (/mcp/claude)" },
  { id: "chatgpt", label: "ChatGPT" },
  { id: "codex", label: "Codex" },
  { id: "cursor", label: "Cursor" },
  { id: "other", label: "Other / direct API" },
] as const;
export type McpHostId = (typeof MCP_HOSTS)[number]["id"];

/** Hosts with steady daily traffic: no tool call from them in 24h means something broke. */
export const MCP_ALWAYS_ON_HOSTS: readonly McpHostId[] = ["claude", "chatgpt"];

/** Our own monitors. Their calls are not user traffic. */
export const MCP_INTERNAL_USER_AGENT_PREFIXES = [
  "WorldMonitor-MCP-Smoke",
  "worldmonitor-mcp-tool-canary",
  "WorldMonitor-Live-Cache-Auth-Sweep",
] as const;

const TOOL_CALLS_FILTER = [
  // domain, not route: /mcp, /mcp/claude, /api/mcp and /.well-known/mcp all reach the MCP handler.
  `| where event_type == "request" and domain == "mcp" and rpc_method == "tools/call"`,
  `| where not(${MCP_INTERNAL_USER_AGENT_PREFIXES.map((p) => `user_agent startswith "${p}"`).join(" or ")})`,
].join("\n");

const OK_PREDICATE = `status == 200 and reason == "ok" and isempty(tool_error_kind)`;
const FAILED_PREDICATE = `status >= 500 or tool_error_kind == "server_error"`;
/**
 * A call that authenticated. Anonymous calls carry auth_kind "anon" whatever
 * their status (served, 401, 410), and their user agent is the caller's to
 * choose, so only signed-in calls can show a host is alive or failing.
 */
const SIGNED_IN_PREDICATE = `isnotempty(auth_kind) and auth_kind != "anon"`;

// Mirrors isCodexClient and isChatGptHost in api/mcp/host-policy.ts: a
// developer's tool on OpenAI's Responses API is direct API traffic, not ChatGPT.
const HOST_CASE = `case(route == "/mcp/claude", "claude-directory", user_agent startswith "Claude-User" or user_agent startswith "claude-code/", "claude", user_agent startswith "codex-mcp-client/" or (user_agent startswith "openai-mcp" and user_agent contains "(Codex)"), "codex", user_agent startswith "openai-mcp" and user_agent contains "(Responses API)", "other", user_agent startswith "openai-mcp", "chatgpt", user_agent startswith "Cursor/", "cursor", "other")`;

export function buildHostQuery(last24hStartMs: number): string {
  const cutoff = new Date(last24hStartMs).toISOString();
  return [
    `['wm_api_usage']`,
    TOOL_CALLS_FILTER,
    `| extend host = ${HOST_CASE}`,
    `| summarize calls = count(), signed_in = countif(${SIGNED_IN_PREDICATE}), calls_24h = countif(_time >= datetime("${cutoff}") and ${SIGNED_IN_PREDICATE}), accounts = dcountif(customer_id, isnotempty(customer_id)), ok = countif(${OK_PREDICATE}), refused_plan = countif(reason in ("mcp_refusal_upgrade_required", "mcp_refusal_payment_failed", "mcp_refusal_lapsed_subscription", "tier_403")), refused_allowance = countif(reason in ("mcp_refusal_allowance_exhausted", "mcp_refusal_quota_exceeded") or status == 429), auth_401 = countif(status == 401), failed = countif((${FAILED_PREDICATE}) and ${SIGNED_IN_PREDICATE}), p95_ms = percentileif(duration_ms, 95, ${OK_PREDICATE}) by host`,
  ].join("\n");
}

export function buildToolQuery(): string {
  return [
    `['wm_api_usage']`,
    TOOL_CALLS_FILTER,
    `| where isnotempty(tool_name)`,
    `| summarize calls = count(), ok = countif(${OK_PREDICATE}), failed = countif(${FAILED_PREDICATE}), p95_ms = percentileif(duration_ms, 95, ${OK_PREDICATE}) by tool_name`,
  ].join("\n");
}

export interface McpHostStats {
  host: McpHostId;
  calls: number;
  /** Calls that authenticated (auth_kind set and not "anon"). */
  signedIn: number;
  calls24h: number;
  accounts: number;
  ok: number;
  refusedPlan: number;
  refusedAllowance: number;
  auth401: number;
  failed: number;
  p95Ms: number | null;
}

export interface McpToolStats {
  tool: string;
  calls: number;
  ok: number;
  failed: number;
  p95Ms: number | null;
}

const COUNT_FIELDS = ["calls", "signed_in", "calls_24h", "accounts", "ok", "refused_plan", "refused_allowance", "auth_401", "failed"] as const;

function count(row: AxiomRow, field: string): number | null {
  const v = row[field];
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

function latency(row: AxiomRow, field: string): number | null | undefined {
  const v = row[field];
  if (v === null || v === undefined) return null;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

const HOST_IDS = new Set<string>(MCP_HOSTS.map((h) => h.id));

/** Null when any row is malformed: a health readout must not guess at counts. */
export function parseHostRows(rows: AxiomRow[]): McpHostStats[] | null {
  const out: McpHostStats[] = [];
  for (const row of rows) {
    const host = row.host;
    if (typeof host !== "string" || !HOST_IDS.has(host)) return null;
    const counts: Record<string, number> = {};
    for (const field of COUNT_FIELDS) {
      const n = count(row, field);
      if (n === null) return null;
      counts[field] = n;
    }
    const p95 = latency(row, "p95_ms");
    if (p95 === undefined) return null;
    out.push({
      host: host as McpHostId,
      calls: counts.calls!,
      signedIn: counts.signed_in!,
      calls24h: counts.calls_24h!,
      accounts: counts.accounts!,
      ok: counts.ok!,
      refusedPlan: counts.refused_plan!,
      refusedAllowance: counts.refused_allowance!,
      auth401: counts.auth_401!,
      failed: counts.failed!,
      p95Ms: p95,
    });
  }
  return out;
}

export function parseToolRows(rows: AxiomRow[]): McpToolStats[] | null {
  const out: McpToolStats[] = [];
  for (const row of rows) {
    const tool = row.tool_name;
    if (typeof tool !== "string" || tool === "") return null;
    const calls = count(row, "calls");
    const ok = count(row, "ok");
    const failed = count(row, "failed");
    const p95 = latency(row, "p95_ms");
    if (calls === null || ok === null || failed === null || p95 === undefined) return null;
    out.push({ tool, calls, ok, failed, p95Ms: p95 });
  }
  return out;
}

function fmtInt(n: number): string {
  return n.toLocaleString("en-US");
}

function pct(num: number, denom: number): number | null {
  return denom > 0 ? (num / denom) * 100 : null;
}

function fmtPct(num: number, denom: number, digits = 1): string {
  const p = pct(num, denom);
  return p === null ? "n/a" : `${p.toFixed(digits)}%`;
}

function fmtCountPct(num: number, denom: number, digits = 1): string {
  return num === 0 ? "0" : `${fmtInt(num)} (${fmtPct(num, denom, digits)})`;
}

function fmtMs(ms: number | null): string {
  if (ms === null) return "n/a";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

function hostLabel(id: McpHostId): string {
  return MCP_HOSTS.find((h) => h.id === id)!.label;
}

function nextActionForSourceError(code: string): string {
  if (code === "missing_axiom_query_token") {
    return "Set AXIOM_QUERY_TOKEN (query access to wm_api_usage) in the Convex production environment";
  }
  if (code === "http_401" || code === "http_403") {
    return "Give the Convex AXIOM_QUERY_TOKEN query access to the wm_api_usage dataset";
  }
  return "Check the Axiom query for the MCP host health readout";
}

function brokenEvaluation(opts: { period: string; now: number }, code: string, detail: string): SpecEvaluation {
  const message = `${code}: ${detail}`;
  return {
    experimentId: "mcp-host-health",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict: "BROKEN",
    phase: "running",
    needsAction: true,
    nextAction: nextActionForSourceError(code),
    cause: message,
    primaryLabel: "MCP failed calls (7d)",
    primaryValue: "n/a",
    primaryNumeric: null,
    vsPassKill: "BROKEN (axiom)",
    windowProgress: `rolling ${MCP_HOST_HEALTH_WINDOW_DAYS}d (ongoing)`,
    guardrails: [
      { id: "axiom_source", label: "Axiom wm_api_usage query", severity: "red", triggered: true, summary: message },
    ],
    detailSlots: [{ kind: "alert_card", label: "MCP host health source failed", severity: "red", lines: [message] }],
    immediateAlerts: [],
  };
}

export function evaluateMcpHostHealth(
  hostResult: AdapterResult<AxiomTabularResult>,
  toolResult: AdapterResult<AxiomTabularResult>,
  opts: { period: string; now: number },
): SpecEvaluation {
  if (hostResult.error !== null || hostResult.value === null) {
    return brokenEvaluation(opts, hostResult.error?.code ?? "axiom_error", hostResult.error?.message ?? "host query failed");
  }
  if (toolResult.error !== null || toolResult.value === null) {
    return brokenEvaluation(opts, toolResult.error?.code ?? "axiom_error", toolResult.error?.message ?? "tool query failed");
  }
  const parsedHosts = parseHostRows(hostResult.value.rows);
  const parsedTools = parseToolRows(toolResult.value.rows);
  if (parsedHosts === null || parsedTools === null) {
    return brokenEvaluation(opts, "axiom_unexpected_body", "a result row was missing a field or held a non-count value");
  }

  // Every matched event lands in exactly one group, so the group counts must add
  // up to what Axiom matched. A shortfall means groups were dropped.
  const hostCallSum = parsedHosts.reduce((s, h) => s + h.calls, 0);
  const toolCallSum = parsedTools.reduce((s, t) => s + t.calls, 0);
  const reconcileNotes: string[] = [];
  if (hostResult.value.rowsMatched !== null && hostResult.value.rowsMatched !== hostCallSum) {
    reconcileNotes.push(`host groups sum to ${fmtInt(hostCallSum)} of ${fmtInt(hostResult.value.rowsMatched)} matched calls`);
  }
  if (toolResult.value.rowsMatched !== null && toolResult.value.rowsMatched !== toolCallSum) {
    reconcileNotes.push(`tool groups sum to ${fmtInt(toolCallSum)} of ${fmtInt(toolResult.value.rowsMatched)} matched calls`);
  }

  const byHost = new Map(parsedHosts.map((h) => [h.host, h]));
  const empty = (host: McpHostId): McpHostStats => ({
    host, calls: 0, signedIn: 0, calls24h: 0, accounts: 0, ok: 0, refusedPlan: 0, refusedAllowance: 0, auth401: 0, failed: 0, p95Ms: null,
  });
  const hosts = MCP_HOSTS.map((h) => byHost.get(h.id) ?? empty(h.id)).filter(
    (h) => h.calls > 0 || MCP_ALWAYS_ON_HOSTS.includes(h.host),
  );

  const totalCalls = hostCallSum;
  const totalFailed = parsedHosts.reduce((s, h) => s + h.failed, 0);
  const totalSignedIn = parsedHosts.reduce((s, h) => s + h.signedIn, 0);
  // Any caller can send a forged user agent without credentials, so failure
  // share and the silence check count signed-in calls only.
  const signedIn = (h: McpHostStats) => h.signedIn;
  const sampled = hosts.filter((h) => signedIn(h) >= MCP_HOST_MIN_CALLS);
  const failedRed = sampled.filter((h) => pct(h.failed, signedIn(h))! >= MCP_HOST_FAILED_RED_PCT);
  const failedAmber = sampled.filter((h) => pct(h.failed, signedIn(h))! >= MCP_HOST_FAILED_AMBER_PCT && !failedRed.includes(h));
  const silent = hosts.filter((h) => MCP_ALWAYS_ON_HOSTS.includes(h.host) && h.calls24h === 0);
  const slow = hosts.filter((h) => h.ok >= MCP_HOST_MIN_CALLS && h.p95Ms !== null && h.p95Ms > MCP_HOST_P95_AMBER_MS);

  const describe = (list: McpHostStats[], fmt: (h: McpHostStats) => string) =>
    list.length === 0 ? "none" : list.map((h) => `${hostLabel(h.host)} ${fmt(h)}`).join(" · ");
  const failedFmt = (h: McpHostStats) => `${fmtPct(h.failed, signedIn(h), 2)} (${h.failed}/${fmtInt(signedIn(h))})`;

  const guardrails: GuardrailResult[] = [
    {
      id: "host_failed_red",
      label: `Host failure share >= ${MCP_HOST_FAILED_RED_PCT}% (min ${MCP_HOST_MIN_CALLS} signed-in calls)`,
      severity: "red",
      triggered: failedRed.length > 0,
      summary: describe(failedRed, failedFmt),
    },
    {
      id: "host_silent",
      label: `${MCP_ALWAYS_ON_HOSTS.map(hostLabel).join(" or ")} made no signed-in tool call in 24h`,
      severity: "red",
      triggered: silent.length > 0,
      summary: describe(silent, () => "0 calls in 24h"),
    },
    {
      id: "host_failed_amber",
      label: `Host failure share >= ${MCP_HOST_FAILED_AMBER_PCT}% (min ${MCP_HOST_MIN_CALLS} signed-in calls)`,
      severity: "amber",
      triggered: failedAmber.length > 0,
      summary: describe(failedAmber, failedFmt),
    },
    {
      id: "host_slow",
      label: `Host p95 latency > ${MCP_HOST_P95_AMBER_MS / 1000} s (min ${MCP_HOST_MIN_CALLS} successful calls)`,
      severity: "amber",
      triggered: slow.length > 0,
      summary: describe(slow, (h) => fmtMs(h.p95Ms)),
    },
    {
      id: "counts_reconcile",
      label: "Group counts add up to matched calls",
      severity: "amber",
      triggered: reconcileNotes.length > 0,
      summary: reconcileNotes.length > 0 ? reconcileNotes.join("; ") : "ok",
    },
  ];

  const red = guardrails.filter((g) => g.triggered && g.severity === "red");
  const amber = guardrails.filter((g) => g.triggered && g.severity === "amber");
  let verdict: ReadoutVerdict;
  let nextAction: string | undefined;
  let cause: string;
  if (red.length > 0) {
    verdict = "KILL";
    cause = red.map((g) => `${g.label}: ${g.summary}`).join("; ");
    nextAction = silent.length > 0
      ? "Check the host's app or connector listing and the /mcp error logs for that user agent"
      : "Inspect /mcp 5xx and server_error calls in Axiom wm_api_usage for the named host";
  } else if (amber.length > 0) {
    verdict = "INCONCLUSIVE";
    cause = amber.map((g) => `${g.label}: ${g.summary}`).join("; ");
    nextAction = "Review the flagged host or tools in Axiom wm_api_usage";
  } else {
    verdict = "PASS";
    cause = `${fmtInt(totalCalls)} tool calls in ${MCP_HOST_HEALTH_WINDOW_DAYS}d across ${hosts.filter((h) => h.calls > 0).length} hosts, ${fmtInt(totalFailed)} failed`;
  }

  const accent = verdict === "PASS" ? "green" : verdict === "KILL" ? "red" : "amber";
  const hostTable: DetailSlot = {
    kind: "table",
    title: `MCP tool calls by host (last ${MCP_HOST_HEALTH_WINDOW_DAYS} days)`,
    accent,
    headers: ["Host", "Calls (24h)", "Users", "Failed", "p95"],
    rows: hosts.map((h) => [
      hostLabel(h.host),
      `${fmtInt(h.calls)} (${fmtInt(h.calls24h)})`,
      fmtInt(h.accounts),
      fmtCountPct(h.failed, signedIn(h), 2),
      fmtMs(h.p95Ms),
    ]),
    note:
      "Excludes our smoke, canary and cache-sweep monitors. The 24h count and Failed share cover signed-in calls only; Users are distinct accounts. Failed counts 5xx and server errors only. Claude (/mcp/claude) is the Claude Directory connector URL; Claude counts every other Claude client.",
  };
  const refusalTable: DetailSlot = {
    kind: "table",
    title: "Calls refused by plan, limit or sign-in",
    headers: ["Host", "Plan / billing", "Allowance / rate", "Sign-in"],
    rows: hosts.map((h) => [
      hostLabel(h.host),
      fmtCountPct(h.refusedPlan, h.calls),
      fmtCountPct(h.refusedAllowance, h.calls),
      fmtCountPct(h.auth401, h.calls),
    ]),
    note: "These are the plan working as designed, not failures.",
  };

  const slowestTools = parsedTools
    .filter((t) => t.ok >= MCP_TOOL_MIN_OK_CALLS && t.p95Ms !== null)
    .sort((a, b) => b.p95Ms! - a.p95Ms! || a.tool.localeCompare(b.tool))
    .slice(0, MCP_TOOL_LIST_LIMIT);
  const failingTools = parsedTools
    .filter((t) => t.failed > 0)
    .sort((a, b) => b.failed - a.failed || a.tool.localeCompare(b.tool))
    .slice(0, MCP_TOOL_LIST_LIMIT);

  const detailSlots: DetailSlot[] = [hostTable, refusalTable];
  if (slowestTools.length > 0) {
    detailSlots.push({
      kind: "table",
      title: `Slowest tools (p95 of successful calls, min ${MCP_TOOL_MIN_OK_CALLS})`,
      headers: ["Tool", "Calls", "p95"],
      rows: slowestTools.map((t) => [t.tool, fmtInt(t.calls), fmtMs(t.p95Ms)]),
    });
  }
  if (failingTools.length > 0) {
    detailSlots.push({
      kind: "table",
      title: "Tools with failed calls",
      accent: "amber",
      headers: ["Tool", "Failed", "Calls"],
      rows: failingTools.map((t) => [t.tool, fmtInt(t.failed), fmtInt(t.calls)]),
    });
  }

  const failedSharePct = pct(totalFailed, totalSignedIn);
  return {
    experimentId: "mcp-host-health",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase: "running",
    needsAction: verdict !== "PASS",
    nextAction,
    cause,
    primaryLabel: "MCP failed calls (7d)",
    primaryValue: `${fmtPct(totalFailed, totalSignedIn, 2)} (${fmtInt(totalFailed)} of ${fmtInt(totalSignedIn)} signed-in)`,
    primaryNumeric: failedSharePct,
    vsPassKill: `amber >= ${MCP_HOST_FAILED_AMBER_PCT}% · red >= ${MCP_HOST_FAILED_RED_PCT}% per host, or Claude/ChatGPT silent 24h`,
    windowProgress: `rolling ${MCP_HOST_HEALTH_WINDOW_DAYS}d (ongoing)`,
    guardrails,
    snapshot: {
      totalCalls,
      totalFailed,
      hosts: Object.fromEntries(
        hosts.map((h) => [h.host, { calls: h.calls, signedIn: h.signedIn, calls24h: h.calls24h, ok: h.ok, failed: h.failed, p95Ms: h.p95Ms }]),
      ),
    },
    detailSlots,
    immediateAlerts: [],
  };
}

export const mcpHostHealthSpec: ReadoutSpecDefinition = {
  id: "mcp-host-health",
  title: "MCP health by host (Claude, ChatGPT, Codex, Cursor)",
  linkedIssue: null,
  hypothesis:
    "Neither Claude nor ChatGPT shows per-tool errors for our server, so a daily per-host rollup of /mcp tool calls from Axiom catches a host that breaks, goes silent or slows down before users report it.",
  primaryMetric: { id: "mcp_failed_share_7d", label: "MCP failed calls (7d)", unit: "pct" },
  guardrails: [
    { id: "host_failed_red", label: `Host failure share >= ${MCP_HOST_FAILED_RED_PCT}%`, severity: "red" },
    { id: "host_silent", label: "Claude or ChatGPT made no signed-in tool call in 24h", severity: "red" },
    { id: "host_failed_amber", label: `Host failure share >= ${MCP_HOST_FAILED_AMBER_PCT}%`, severity: "amber" },
    { id: "host_slow", label: `Host p95 latency > ${MCP_HOST_P95_AMBER_MS / 1000} s`, severity: "amber" },
    { id: "counts_reconcile", label: "Group counts add up to matched calls", severity: "amber" },
  ],
  passLine: `Every host with >= ${MCP_HOST_MIN_CALLS} calls under ${MCP_HOST_FAILED_AMBER_PCT}% failed and p95 <= ${MCP_HOST_P95_AMBER_MS / 1000} s; Claude and ChatGPT active in the last 24h`,
  killLine: `A host with >= ${MCP_HOST_MIN_CALLS} calls at >= ${MCP_HOST_FAILED_RED_PCT}% failed, or Claude or ChatGPT silent for 24h`,
  window: { kind: "rolling", days: MCP_HOST_HEALTH_WINDOW_DAYS },
  retireOnFinal: false,
  frozenBaseline: "2026-12 week: under 0.2% failed on every host; p95 0.6-2.7 s",
  minimumSample: `${MCP_HOST_MIN_CALLS} tool calls per host (rolling ${MCP_HOST_HEALTH_WINDOW_DAYS}d)`,
  dataSources: ["axiom"],
  cadence: { kind: "daily" },
  schedule: {
    upstream: "Axiom wm_api_usage /mcp tools/call events (rolling 7d, last-24h split)",
  },
  specVersion: 1,

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const windowEndMs = ctx.now;
    const windowStartMs = windowEndMs - MCP_HOST_HEALTH_WINDOW_DAYS * DAY_MS;
    const token = resolveAxiomQueryToken(ctx.env);
    const budgetMs = Math.min(ctx.budgetMs, 60_000);
    const common = { windowStartMs, windowEndMs, token, fetchImpl: ctx.fetchImpl, budgetMs, now: ctx.now };
    const [hostResult, toolResult] = await Promise.all([
      fetchAxiomTabular({ ...common, apl: buildHostQuery(windowEndMs - DAY_MS) }),
      fetchAxiomTabular({ ...common, apl: buildToolQuery() }),
    ]);
    return evaluateMcpHostHealth(hostResult, toolResult, { period: ctx.period, now: ctx.now });
  },
};
