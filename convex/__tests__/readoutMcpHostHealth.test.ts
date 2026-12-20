import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AXIOM_TABULAR_QUERY_URL,
  type AxiomTabularResult,
  fetchAxiomTabular,
  parseAxiomTabular,
} from "../readouts/adapters/axiom";
import { errorAdapterResult, okAdapterResult } from "../readouts/adapters/index";
import {
  MCP_INTERNAL_USER_AGENT_PREFIXES,
  buildHostQuery,
  buildToolQuery,
  evaluateMcpHostHealth,
  mcpHostHealthSpec,
} from "../readouts/specs/mcpHostHealth";
import type { AdapterResult } from "../readouts/types";

const NOW = Date.parse("2026-12-14T02:00:00Z");
const OPTS = { period: "2026-12-14", now: NOW };

// Synthetic counts in the shape Axiom returns for `format=tabular`.
const HOST_FIELDS = [
  "host", "calls", "signed_in", "calls_24h", "accounts", "ok", "refused_plan", "refused_allowance", "auth_401", "failed", "p95_ms",
];
function hostColumns(): unknown[][] {
  return [
    ["other", "codex", "claude", "chatgpt", "cursor", "claude-directory"],
    [2400, 1200, 500, 300, 250, 4],
    [2200, 1200, 498, 300, 250, 4],
    [2200, 1200, 498, 300, 250, 4],
    [70, 10, 30, 15, 12, 1],
    [1500, 1150, 480, 285, 240, 4],
    [500, 40, 15, 6, 6, 0],
    [200, 5, 3, 9, 4, 0],
    [200, 0, 2, 0, 0, 0],
    [0, 1, 0, 0, 0, 0],
    [3200.5, 1400.25, 1100, 1800, 500, 130],
  ];
}

function tabularBody(fields: string[], columns: unknown[][], status: Record<string, unknown> = {}) {
  const callsColumn = columns[fields.indexOf("calls")] as number[] | undefined;
  const sumCalls = callsColumn ? callsColumn.reduce((a, b) => a + b, 0) : 0;
  return {
    format: "tabular",
    status: { rowsMatched: sumCalls, numGroups: columns[0]?.length ?? 0, isPartial: false, ...status },
    tables: [{ name: "0", fields: fields.map((name) => ({ name, type: "integer" })), columns }],
    datasetNames: ["wm_api_usage"],
  };
}

const TOOL_FIELDS = ["tool_name", "calls", "ok", "failed", "p95_ms"];
function toolColumns(): unknown[][] {
  return [
    ["get_news_intelligence", "get_world_brief", "verify_claim", "get_intel_timeline", "get_market_data"],
    [2000, 900, 250, 25, 1900],
    [1950, 880, 240, 25, 1890],
    [3, 0, 0, 0, 0],
    [3100, 4800, 5100, 8000, 800],
  ];
}

function ok(body: unknown): AdapterResult<AxiomTabularResult> {
  const parsed = parseAxiomTabular(body);
  if (parsed === null) throw new Error("fixture did not parse");
  return okAdapterResult("axiom", parsed);
}

function withHost(host: string, patch: Partial<Record<string, number>>): unknown[][] {
  const cols = hostColumns();
  const row = (cols[0] as string[]).indexOf(host);
  for (const [field, value] of Object.entries(patch)) {
    (cols[HOST_FIELDS.indexOf(field)] as number[])[row] = value!;
  }
  return cols;
}

describe("parseAxiomTabular", () => {
  test("zips column-major tables into rows and keeps rowsMatched", () => {
    const parsed = parseAxiomTabular(tabularBody(HOST_FIELDS, hostColumns()));
    expect(parsed?.rows).toHaveLength(6);
    expect(parsed?.rows[1]).toMatchObject({ host: "codex", calls: 1200, failed: 1 });
    expect(parsed?.rowsMatched).toBe(4654);
  });

  test("accepts an empty group-by result", () => {
    expect(parseAxiomTabular(tabularBody(HOST_FIELDS, [], { rowsMatched: 0 }))).toEqual({ rows: [], rowsMatched: 0 });
  });

  test.each([
    ["partial result", tabularBody(HOST_FIELDS, hostColumns(), { isPartial: true })],
    ["missing isPartial", { status: {}, tables: [{ fields: [], columns: [] }] }],
    ["error message", tabularBody(HOST_FIELDS, hostColumns(), { messages: [{ priority: "error", msg: "x" }] })],
    ["ragged columns", tabularBody(HOST_FIELDS, hostColumns().map((c, i) => (i === 3 ? c.slice(1) : c)))],
    ["field/column count mismatch", tabularBody(HOST_FIELDS.slice(1), hostColumns())],
    ["no tables", { status: { isPartial: false }, tables: [] }],
    ["object cell", tabularBody(["host"], [[{ nested: true }]])],
    ["non-object", "nope"],
    ["empty columns with matched rows", tabularBody(HOST_FIELDS, [], { rowsMatched: 12 })],
    ["no fields with matched rows", tabularBody([], [], { rowsMatched: 12 })],
    ["empty groups with matched rows", tabularBody(HOST_FIELDS, HOST_FIELDS.map(() => []), { rowsMatched: 12 })],
    ["no columns and a negative match count", tabularBody(HOST_FIELDS, [], { rowsMatched: -1 })],
    ["no columns and a string match count", tabularBody(HOST_FIELDS, [], { rowsMatched: "12" })],
  ])("rejects %s", (_name, body) => {
    expect(parseAxiomTabular(body)).toBeNull();
  });
});

describe("fetchAxiomTabular", () => {
  const base = { apl: "['wm_api_usage'] | count", windowStartMs: NOW - 86_400_000, windowEndMs: NOW, budgetMs: 5_000, now: NOW };

  test("missing token fails without a request", async () => {
    const fetchImpl = vi.fn();
    const result = await fetchAxiomTabular({ ...base, token: undefined, fetchImpl });
    expect(result.error?.code).toBe("missing_axiom_query_token");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("posts the APL and window to the tabular endpoint with the bearer token", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(tabularBody(HOST_FIELDS, hostColumns()))));
    const result = await fetchAxiomTabular({ ...base, token: "tok", fetchImpl });
    expect(result.error).toBeNull();
    expect(result.value?.rows).toHaveLength(6);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(AXIOM_TABULAR_QUERY_URL);
    expect(url).toBe("https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=tabular");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(JSON.parse(String(init.body))).toEqual({
      apl: base.apl,
      startTime: "2026-12-13T02:00:00.000Z",
      endTime: "2026-12-14T02:00:00.000Z",
    });
  });

  test("a 403 is reported by status and never echoes the body", async () => {
    const fetchImpl = vi.fn(async () => new Response("token xaat-secret lacks scope", { status: 403 }));
    const result = await fetchAxiomTabular({ ...base, token: "tok", fetchImpl });
    expect(result.error?.code).toBe("http_403");
    expect(JSON.stringify(result.error)).not.toContain("xaat-secret");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("an unreadable body is an error, not zero traffic", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ status: { isPartial: false }, matches: [] })));
    const result = await fetchAxiomTabular({ ...base, token: "tok", fetchImpl });
    expect(result.error?.code).toBe("axiom_unexpected_body");
  });
});

describe("evaluateMcpHostHealth", () => {
  test("PASS on a healthy week, one row per host in display order", () => {
    const evaln = evaluateMcpHostHealth(
      ok(tabularBody(HOST_FIELDS, hostColumns())),
      ok(tabularBody(TOOL_FIELDS, toolColumns())),
      OPTS,
    );
    expect(evaln.verdict).toBe("PASS");
    expect(evaln.needsAction).toBe(false);
    expect(evaln.primaryValue).toBe("0.02% (1 of 4,452 signed-in)");
    const hostTable = evaln.detailSlots[0];
    expect(hostTable?.kind).toBe("table");
    if (hostTable?.kind !== "table") return;
    expect(hostTable.rows.map((r) => r[0])).toEqual([
      "Claude",
      "Claude (/mcp/claude)",
      "ChatGPT",
      "Codex",
      "Cursor",
      "Other / direct API",
    ]);
    const chatgpt = hostTable.rows[2]!;
    expect(chatgpt).toEqual(["ChatGPT", "300 (300)", "15", "0", "1.8 s"]);
    const refusals = evaln.detailSlots[1];
    expect(refusals?.kind === "table" && refusals.rows[2]).toEqual(["ChatGPT", "6 (2.0%)", "9 (3.0%)", "0"]);
    const slowest = evaln.detailSlots[2];
    expect(slowest?.kind === "table" && slowest.rows.map((r) => r[0])).toEqual([
      "get_intel_timeline",
      "verify_claim",
      "get_world_brief",
      "get_news_intelligence",
      "get_market_data",
    ]);
    const failing = evaln.detailSlots[3];
    expect(failing?.kind === "table" && failing.rows).toEqual([["get_news_intelligence", "3", "2,000"]]);
  });

  test("KILL when a host with enough calls fails >= 2%", () => {
    const evaln = evaluateMcpHostHealth(
      ok(tabularBody(HOST_FIELDS, withHost("codex", { failed: 30 }))),
      ok(tabularBody(TOOL_FIELDS, toolColumns())),
      OPTS,
    );
    expect(evaln.verdict).toBe("KILL");
    expect(evaln.cause).toContain("Codex 2.50% (30/1,200)");
    expect(evaln.guardrails.find((g) => g.id === "host_failed_red")?.triggered).toBe(true);
  });

  test("failure share is measured on signed-in calls, not anonymous ones", () => {
    // 1,000 calls, 900 of them anonymous and served (no 401): 3 failures are 3% of the 100 signed-in calls.
    const evaln = evaluateMcpHostHealth(
      ok(tabularBody(HOST_FIELDS, withHost("other", { calls: 1000, signed_in: 100, calls_24h: 100, auth_401: 0, failed: 3, ok: 997, refused_plan: 0, refused_allowance: 0 }))),
      ok(tabularBody(TOOL_FIELDS, toolColumns())),
      OPTS,
    );
    expect(evaln.verdict).toBe("KILL");
    expect(evaln.cause).toContain("Other / direct API 3.00% (3/100)");
  });

  test("a host under the minimum sample cannot trigger on failure share", () => {
    const evaln = evaluateMcpHostHealth(
      ok(tabularBody(HOST_FIELDS, withHost("claude-directory", { failed: 2 }))),
      ok(tabularBody(TOOL_FIELDS, toolColumns())),
      OPTS,
    );
    expect(evaln.verdict).toBe("PASS");
  });

  test("KILL when ChatGPT made no tool call in the last 24h", () => {
    const evaln = evaluateMcpHostHealth(
      ok(tabularBody(HOST_FIELDS, withHost("chatgpt", { calls_24h: 0 }))),
      ok(tabularBody(TOOL_FIELDS, toolColumns())),
      OPTS,
    );
    expect(evaln.verdict).toBe("KILL");
    expect(evaln.guardrails.find((g) => g.id === "host_silent")?.summary).toBe("ChatGPT 0 calls in 24h");
  });

  test("an always-on host with no rows at all is shown and flagged", () => {
    const cols = hostColumns().map((c) => c.filter((_, i) => i !== 2)); // drop claude
    const evaln = evaluateMcpHostHealth(
      ok(tabularBody(HOST_FIELDS, cols)),
      ok(tabularBody(TOOL_FIELDS, toolColumns())),
      OPTS,
    );
    expect(evaln.verdict).toBe("KILL");
    const hostTable = evaln.detailSlots[0];
    expect(hostTable?.kind === "table" && hostTable.rows[0]).toEqual(["Claude", "0 (0)", "0", "0", "n/a"]);
  });

  test("INCONCLUSIVE when a host fails between 0.5% and 2%", () => {
    const evaln = evaluateMcpHostHealth(
      ok(tabularBody(HOST_FIELDS, withHost("cursor", { failed: 3 }))),
      ok(tabularBody(TOOL_FIELDS, toolColumns())),
      OPTS,
    );
    expect(evaln.verdict).toBe("INCONCLUSIVE");
    expect(evaln.needsAction).toBe(true);
    expect(evaln.guardrails.find((g) => g.id === "host_failed_amber")?.triggered).toBe(true);
  });

  test("INCONCLUSIVE when a host's p95 exceeds 5 s", () => {
    const evaln = evaluateMcpHostHealth(
      ok(tabularBody(HOST_FIELDS, withHost("claude", { p95_ms: 7_800 }))),
      ok(tabularBody(TOOL_FIELDS, toolColumns())),
      OPTS,
    );
    expect(evaln.verdict).toBe("INCONCLUSIVE");
    expect(evaln.guardrails.find((g) => g.id === "host_slow")?.summary).toBe("Claude 7.8 s");
  });

  test("INCONCLUSIVE when group counts do not add up to matched calls", () => {
    const evaln = evaluateMcpHostHealth(
      ok(tabularBody(HOST_FIELDS, hostColumns(), { rowsMatched: 6000 })),
      ok(tabularBody(TOOL_FIELDS, toolColumns())),
      OPTS,
    );
    expect(evaln.verdict).toBe("INCONCLUSIVE");
    expect(evaln.guardrails.find((g) => g.id === "counts_reconcile")?.summary).toContain("4,654 of 6,000");
  });

  test("BROKEN with a setup action when the Convex token is missing", () => {
    const evaln = evaluateMcpHostHealth(
      errorAdapterResult("axiom", { code: "missing_axiom_query_token", message: "not set", retryable: false }),
      ok(tabularBody(TOOL_FIELDS, toolColumns())),
      OPTS,
    );
    expect(evaln.verdict).toBe("BROKEN");
    expect(evaln.nextAction).toContain("AXIOM_QUERY_TOKEN");
  });

  test("BROKEN with a scope action on 403", () => {
    const evaln = evaluateMcpHostHealth(
      ok(tabularBody(HOST_FIELDS, hostColumns())),
      errorAdapterResult("axiom", { code: "http_403", message: "axiom query returned HTTP 403", retryable: false }),
      OPTS,
    );
    expect(evaln.verdict).toBe("BROKEN");
    expect(evaln.nextAction).toContain("query access");
  });

  test.each([
    ["an unknown host", withHost("codex", {}).map((c, i) => (i === 0 ? ["codex", "bogus", ...c.slice(2)] : c))],
    ["a fractional count", withHost("codex", { calls: 1.5 })],
    ["a null count", hostColumns().map((c, i) => (i === 1 ? [null, ...c.slice(1)] : c))],
  ])("BROKEN on %s rather than guessing", (_name, cols) => {
    const evaln = evaluateMcpHostHealth(
      ok(tabularBody(HOST_FIELDS, cols as unknown[][], { rowsMatched: 4654 })),
      ok(tabularBody(TOOL_FIELDS, toolColumns())),
      OPTS,
    );
    expect(evaln.verdict).toBe("BROKEN");
  });
});

describe("mcp-host-health spec", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("queries tool calls only, excludes internal monitors, and classifies hosts by route and user agent", () => {
    const host = buildHostQuery(Date.parse("2026-12-13T02:00:00Z"));
    const tool = buildToolQuery();
    for (const apl of [host, tool]) {
      expect(apl).toContain(`rpc_method == "tools/call"`);
      const exclusion = MCP_INTERNAL_USER_AGENT_PREFIXES.map((p) => `user_agent startswith "${p}"`).join(" or ");
      expect(apl.split("\n")).toContain(`| where not(${exclusion})`);
      expect(apl).not.toContain("ago(");
    }
    expect(host).toContain(`route == "/mcp/claude", "claude-directory"`);
    for (const apl of [host, tool]) {
      // domain covers /mcp, /mcp/claude, /api/mcp and /.well-known/mcp, which all reach the handler.
      expect(apl).toContain(`where event_type == "request" and domain == "mcp" and rpc_method == "tools/call"`);
      expect(apl).not.toContain(`route startswith`);
    }
    expect(host).toContain(`user_agent startswith "codex-mcp-client/" or (user_agent startswith "openai-mcp" and user_agent contains "(Codex)"), "codex"`);
    // A developer's tool on OpenAI's Responses API is not ChatGPT and must not keep ChatGPT "active".
    expect(host.indexOf(`user_agent contains "(Responses API)", "other"`)).toBeGreaterThan(-1);
    expect(host.indexOf(`user_agent contains "(Responses API)", "other"`)).toBeLessThan(host.indexOf(`"chatgpt"`));
    expect(host).toContain(`refused_plan = countif(reason in ("mcp_refusal_upgrade_required", "mcp_refusal_payment_failed", "mcp_refusal_lapsed_subscription", "tier_403"))`);
    // Any caller can send a forged user agent without credentials; only calls that
    // authenticated prove a host is alive. Anonymous calls can also be served (200) or 410.
    const signedIn = `isnotempty(auth_kind) and auth_kind != "anon"`;
    expect(host).toContain(`signed_in = countif(${signedIn})`);
    expect(host).toContain(`calls_24h = countif(_time >= datetime("2026-12-13T02:00:00.000Z") and ${signedIn})`);
    expect(host).toContain(`failed = countif((status >= 500 or tool_error_kind == "server_error") and ${signedIn})`);
    expect(host).not.toContain(`status != 401`);
    expect(host).toContain(`datetime("2026-12-13T02:00:00.000Z")`);
    expect(host).not.toMatch(/by [^\n]*user_agent/);
  });

  test("evaluate runs both queries over the rolling 7-day window with the env token", async () => {
    vi.stubEnv("AXIOM_QUERY_TOKEN", "");
    vi.stubEnv("AXIOM_API_TOKEN", "");
    const bodies: Array<{ apl: string; startTime: string; endTime: string }> = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer env-token");
      return new Response(
        JSON.stringify(
          body.apl.includes("by host")
            ? tabularBody(HOST_FIELDS, hostColumns())
            : tabularBody(TOOL_FIELDS, toolColumns()),
        ),
      );
    });
    const evaln = await mcpHostHealthSpec.evaluate({
      now: NOW,
      date: "2026-12-14",
      period: "2026-12-14",
      budgetMs: 30_000,
      fetchImpl,
      env: { AXIOM_QUERY_TOKEN: "env-token" },
    });
    expect(evaln.verdict).toBe("PASS");
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body.startTime).toBe("2026-12-07T02:00:00.000Z");
      expect(body.endTime).toBe("2026-12-14T02:00:00.000Z");
    }
  });

  test("evaluate is BROKEN, without a request, when no token is configured", async () => {
    vi.stubEnv("AXIOM_QUERY_TOKEN", "");
    vi.stubEnv("AXIOM_API_TOKEN", "");
    const fetchImpl = vi.fn();
    const evaln = await mcpHostHealthSpec.evaluate({
      now: NOW,
      date: "2026-12-14",
      period: "2026-12-14",
      budgetMs: 30_000,
      fetchImpl,
      env: {},
    });
    expect(evaln.verdict).toBe("BROKEN");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
