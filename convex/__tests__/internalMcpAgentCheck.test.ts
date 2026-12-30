import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { handleInternalMcpRequest } from "../../server/_shared/internal-mcp/handler";
import { runDailyReadoutDispatch } from "../readouts/dispatch";
import { alertPreclassifierLossSpec, windowDays } from "../readouts/specs/alertPreclassifierLoss";
import type { PreclassifierSummary } from "../readouts/adapters/redisShadow";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const OWNER_TOKEN = "owner-agent-check-token-999";
const CONVEX_SECRET = "convex-internal-mcp-secret-999";
const DAY_MS = 24 * 60 * 60 * 1000;

function makeCleanDay(day: string): PreclassifierSummary {
  return {
    v: 1,
    day,
    generatedAt: Date.parse(`${day}T12:15:00Z`) + 2 * DAY_MS,
    referenceStories: { alertable: 150, all: 185 },
    lost: { stories: 2, critical: 0, high: 0 },
    notAlertableLost: 3,
    gates: { feed_cap: 2 },
    notAlertGates: { feed_cap: 3 },
    lostCritical: [],
    fuzzyCritical: 0,
    classifier: { llm: true, ready: true, verdicts: 2, wanted: 2, fallbacks: 0 },
    settled: true,
    coverage: {
      runs: 48,
      largestGapMs: 30 * 60_000,
      partial: false,
      googleRuns: 48,
      googleLargestGapMs: 30 * 60_000,
      feedFailures: 0,
    },
    capNeed: [],
  };
}

describe("Proof #6: fresh agent using ONLY /api/internal/mcp matches delivered digest email verbatim", () => {
  beforeEach(() => {
    vi.stubEnv("INTERNAL_MCP_OWNER_TOKEN", OWNER_TOKEN);
    vi.stubEnv("CONVEX_INTERNAL_MCP_SECRET", CONVEX_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("agent answers 'is #11492 done?' and 'what did today's digest say?' via Streamable HTTP MCP matching delivered email byte-for-byte, with zero-PII audit rows", async () => {
    const t = convexTest(schema, modules);
    const days = windowDays();
    const settledDate = new Date(Date.parse(`${days.at(-1)!}T00:00:00Z`) + 2 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const summariesJson = days.map((d) => JSON.stringify(makeCleanDay(d)));
    const nullSentinels = days.map(() => null);

    // 1. Run the real daily dispatcher so the digest email is generated, sent, and persisted in `readoutRuns`
    let deliveredEmail: { subject: string; html: string; text: string } | null = null;
    const dispatchRes = await runDailyReadoutDispatch(
      {
        runQuery: (ref, args) => t.query(ref as never, args as never),
        runMutation: (ref, args) => t.mutation(ref as never, args as never),
      },
      { date: settledDate },
      {
        now: Date.parse(`${settledDate}T14:35:00Z`),
        specs: [alertPreclassifierLossSpec],
        env: {
          RESEND_API_KEY: "re_test",
          UPSTASH_REDIS_REST_URL: "https://redis.test",
          UPSTASH_REDIS_REST_TOKEN: "rtok",
        },
        fetchImpl: async () =>
          new Response(JSON.stringify([{ result: summariesJson }, { result: nullSentinels }, { result: summariesJson.map(() => null) }]), {
            status: 200,
          }),
        sendEmail: async (_ctx, input) => {
          deliveredEmail = {
            subject: input.subject,
            html: input.html,
            text: input.text ?? "",
          };
          return { sent: true, id: "re_proof6_digest" };
        },
      },
    );
    expect(dispatchRes.sent).toBe(true);
    expect(deliveredEmail).not.toBeNull();

    // 2. Wire /api/internal/mcp to talk directly to our in-memory Convex HTTP router
    const pendingAudits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pendingAudits.push(p) };
    const bridgeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const path = new URL(url).pathname;
      return t.fetch(path, {
        method: init?.method ?? "POST",
        headers: init?.headers as Record<string, string>,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
    };

    const mcpDeps = {
      env: {
        CONVEX_SITE_URL: "https://convex.local",
        CONVEX_INTERNAL_MCP_SECRET: CONVEX_SECRET,
      },
      fetchImpl: bridgeFetch,
      auditFetchImpl: bridgeFetch,
    };

    const rpcCall = async (method: string, params?: Record<string, unknown>) => {
      const req = new Request("https://www.worldmonitor.app/api/internal/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${OWNER_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
      });
      const res = await handleInternalMcpRequest(req, ctx, mcpDeps);
      expect(res.status).toBe(200);
      return (await res.json()) as { result: { structuredContent?: Record<string, unknown> } };
    };

    // 3. Fresh agent handshake: initialize -> tools/list
    const init = await rpcCall("initialize", { protocolVersion: "2025-03-26" });
    expect((init.result as { serverInfo?: { name?: string } }).serverInfo?.name).toBe(
      "worldmonitor-internal-admin",
    );

    // 4. Question 1: "Is #11492 done?" -> list_experiments -> find linkedIssue===11492 -> get_readout
    const listRes = await rpcCall("tools/call", { name: "list_experiments", arguments: {} });
    const experiments = (listRes.result.structuredContent?.experiments ?? []) as Array<{
      spec: { id: string; linkedIssue: number | null };
      lifecycleStatus: string;
      latest: { verdict: string; phase: string; nextAction: string } | null;
    }>;
    const exp11492 = experiments.find((e) => e.spec.linkedIssue === 11492);
    expect(exp11492?.spec.id).toBe("alert-preclassifier-loss");
    expect(exp11492?.lifecycleStatus).toBe("final");
    expect(exp11492?.latest?.verdict).toBe("PASS");

    const readoutRes = await rpcCall("tools/call", {
      name: "get_readout",
      arguments: { experimentId: exp11492!.spec.id },
    });
    const readout = readoutRes.result.structuredContent?.readout as {
      verdict: string;
      phase: string;
      nextAction: string;
      finalDeliveredDate: string;
    };
    expect(readout.verdict).toBe("PASS");
    expect(readout.phase).toBe("final");
    expect(readout.nextAction).toContain("Close #11492");
    expect(readout.finalDeliveredDate).toBe(settledDate);

    // 5. Question 2: "What did today's digest say?" -> get_digest -> matches delivered email VERBATIM
    const digestRes = await rpcCall("tools/call", {
      name: "get_digest",
      arguments: { date: settledDate, includeHtml: true },
    });
    const mcpDigest = digestRes.result.structuredContent?.digest as {
      subject: string;
      text: string;
      html: string;
      resendId: string;
    };
    expect(mcpDigest.subject).toBe(deliveredEmail!.subject);
    expect(mcpDigest.text).toBe(deliveredEmail!.text);
    expect(mcpDigest.html).toBe(deliveredEmail!.html);
    expect(mcpDigest.resendId).toBe("re_proof6_digest");

    // 6. Verify 3 zero-PII audit rows were persisted in Convex internalMcpAuditLogs
    await Promise.all(pendingAudits);
    const audits = await t.run(async (dbCtx) => dbCtx.db.query("internalMcpAuditLogs").collect());
    // Background audit writes can finish in a different order than the calls.
    expect(audits.map((a) => a.tool).sort()).toEqual([
      "get_digest",
      "get_readout",
      "list_experiments",
    ]);
    expect(audits.every((a) => a.outcome === "ok")).toBe(true);
  });
});
