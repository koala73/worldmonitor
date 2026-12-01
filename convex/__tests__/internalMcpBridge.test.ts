import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { MCP_AUDIT_RETENTION_DAYS } from "../admin/mcpReads";
import { getEntitlementFeatures } from "../config/productCatalog";
import { validateClosedMetricArgs } from "../readouts/mcpQueries";
import { DIGEST_EXPERIMENT_ID } from "../readouts/types";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_NOW = Date.parse("2026-12-08T15:00:00Z");

describe("internal MCP Convex HTTP bridges, admin reads, and zero-PII audit log", () => {
  beforeEach(() => {
    vi.stubEnv("CONVEX_INTERNAL_MCP_SECRET", "internal-mcp-dedicated-secret-01");
    vi.stubEnv("CONVEX_SERVER_SHARED_SECRET", "general-server-secret-02");
    vi.stubEnv("RELAY_SHARED_SECRET", "relay-secret-03");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("rejects missing secret, wrong secret, CONVEX_SERVER_SHARED_SECRET, and shared secret reuse with 401", async () => {
    const t = convexTest(schema, modules);
    const routes = [
      "/api/internal-mcp-readouts",
      "/api/internal-mcp-metric",
      "/api/internal-admin-entitlements",
      "/api/internal-mcp-audit",
    ];

    for (const path of routes) {
      // Missing auth
      const r1 = await t.fetch(path, { method: "POST", body: JSON.stringify({}) });
      expect(r1.status).toBe(401);
      expect(r1.headers.get("Cache-Control")).toBe("no-store, no-transform");

      // General server secret must NOT work
      const r2 = await t.fetch(path, {
        method: "POST",
        headers: { Authorization: "Bearer general-server-secret-02" },
        body: JSON.stringify({}),
      });
      expect(r2.status).toBe(401);

      // Relay secret must NOT work
      const r3 = await t.fetch(path, {
        method: "POST",
        headers: { Authorization: "Bearer relay-secret-03" },
        body: JSON.stringify({}),
      });
      expect(r3.status).toBe(401);
    }

    // Secret collision with CONVEX_SERVER_SHARED_SECRET fails closed even when caller presents it
    vi.stubEnv("CONVEX_INTERNAL_MCP_SECRET", "general-server-secret-02");
    const rReuse = await t.fetch("/api/internal-mcp-readouts", {
      method: "POST",
      headers: { Authorization: "Bearer general-server-secret-02" },
      body: JSON.stringify({ action: "list_experiments" }),
    });
    expect(rReuse.status).toBe(401);
  });

  test("readout HTTP bridge lists specs, rejects __digest__ in get_readout, and returns exact stored digest", async () => {
    const t = convexTest(schema, modules);
    const auth = { Authorization: "Bearer internal-mcp-dedicated-secret-01" };

    await t.mutation(internal.readouts.ledger.recordEvaluation, {
      experimentId: "alert-preclassifier-loss",
      period: "2026-12-08",
      evaluatedAt: BASE_NOW,
      verdict: "PASS",
      phase: "final",
      needsAction: true,
      nextAction: "Close #11492",
      cause: "7/7 days clean",
      evaluation: { experimentId: "alert-preclassifier-loss", verdict: "PASS", phase: "final" },
    });

    await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-08",
      kind: "digest",
      now: BASE_NOW,
      payload: {
        to: "elie@worldmonitor.app",
        subject: "[WM] Daily readout 2026-12-08: 1 ready to close",
        html: "<html><body>exact-html</body></html>",
        text: "exact-plain-text\n",
      },
      renderedData: {
        date: "2026-12-08",
        subject: "[WM] Daily readout 2026-12-08: 1 ready to close",
        needsYou: [],
        activeRows: [],
        finalReadouts: [],
        detailSections: [],
      },
    });
    await t.mutation(internal.readouts.ledger.markSendDelivered, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-08",
      now: BASE_NOW + 1000,
      resendId: "re_exact_digest",
      keepPayload: true,
    });

    // list_experiments
    const listRes = await t.fetch("/api/internal-mcp-readouts", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ action: "list_experiments" }),
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { ok: boolean; experiments: Array<{ spec: { id: string } }> };
    expect(listBody.ok).toBe(true);
    expect(listBody.experiments.map((e) => e.spec.id)).toContain("alert-preclassifier-loss");

    // get_readout rejects reserved __digest__
    const badRes = await t.fetch("/api/internal-mcp-readouts", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ action: "get_readout", experimentId: "__digest__" }),
    });
    expect(badRes.status).toBe(400);

    // get_readout returns evaluation for valid spec
    const okRes = await t.fetch("/api/internal-mcp-readouts", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ action: "get_readout", experimentId: "alert-preclassifier-loss" }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { readout: { verdict: string; nextAction: string } };
    expect(okBody.readout.verdict).toBe("PASS");
    expect(okBody.readout.nextAction).toBe("Close #11492");

    // get_digest omits html by default and returns html when includeHtml: true
    const digNoHtml = await t.fetch("/api/internal-mcp-readouts", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ action: "get_digest", date: "2026-12-08" }),
    });
    const d1 = (await digNoHtml.json()) as { digest: { text: string; html?: string; resendId: string } };
    expect(d1.digest.text).toBe("exact-plain-text\n");
    expect(d1.digest.html).toBeUndefined();
    expect(d1.digest.resendId).toBe("re_exact_digest");

    const digWithHtml = await t.fetch("/api/internal-mcp-readouts", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ action: "get_digest", date: "2026-12-08", includeHtml: true }),
    });
    const d2 = (await digWithHtml.json()) as { digest: { html?: string } };
    expect(d2.digest.html).toBe("<html><body>exact-html</body></html>");
  });

  test("validateClosedMetricArgs enforces closed enum, valid YYYY-MM-DD ordering, and 7d/31d caps", () => {
    expect(validateClosedMetricArgs({ metric: "arbitrary_sql" }).ok).toBe(false);
    expect(
      validateClosedMetricArgs({
        metric: "umami_daily_events",
        startDate: "2026-12-08",
        endDate: "2026-12-01",
      }).ok,
    ).toBe(false);
    expect(
      validateClosedMetricArgs({
        metric: "umami_daily_events",
        startDate: "2026-12-01",
        endDate: "2026-12-08", // 8 days > 7d cap
      }).ok,
    ).toBe(false);
    expect(
      validateClosedMetricArgs({
        metric: "umami_daily_events",
        startDate: "2026-12-01",
        endDate: "2026-12-07", // 7 days ok
      }),
    ).toEqual({ ok: true, days: 7 });
    expect(
      validateClosedMetricArgs({
        metric: "preclassifier_audit_days",
        startDate: "2026-11-01",
        endDate: "2026-12-02", // 32 days > 31d cap
      }).ok,
    ).toBe(false);
    expect(
      validateClosedMetricArgs({
        metric: "seo_weekly_snapshots",
        snapshotDate: "2026-12-08",
      }),
    ).toEqual({ ok: true, days: 1 });
  });

  test("getAdminEntitlementsSummary resolves by email/userId, strips subscriptions.rawPayload, and reports emailSuppressed", async () => {
    const t = convexTest(schema, modules);
    const auth = { Authorization: "Bearer internal-mcp-dedicated-secret-01" };

    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user_admin_1",
        email: "Alice@Example.org",
        normalizedEmail: "alice@example.org",
        firstSeenAt: BASE_NOW - 10 * DAY_MS,
        lastSeenAt: BASE_NOW,
      });
      await ctx.db.insert("entitlements", {
        userId: "user_admin_1",
        planKey: "pro_monthly",
        features: getEntitlementFeatures("pro_monthly"),
        validUntil: BASE_NOW + 20 * DAY_MS,
        updatedAt: BASE_NOW,
      });
      await ctx.db.insert("subscriptions", {
        userId: "user_admin_1",
        dodoSubscriptionId: "sub_123",
        dodoProductId: "prod_123",
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: BASE_NOW - 10 * DAY_MS,
        currentPeriodEnd: BASE_NOW + 20 * DAY_MS,
        rawPayload: { secret_card_token: "tok_DO_NOT_LEAK", customer: { email: "alice@example.org" } },
        updatedAt: BASE_NOW,
      });
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: "alice@example.org",
        reason: "bounce",
        suppressedAt: BASE_NOW - DAY_MS,
      });
    });

    const res = await t.fetch("/api/internal-admin-entitlements", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ email: "ALICE@EXAMPLE.ORG" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      found: boolean;
      entitlement: { planKey: string };
      subscriptions: Array<Record<string, unknown>>;
      emailSuppressed: boolean;
      suppressionReasons: string[];
    };
    expect(body.found).toBe(true);
    expect(body.entitlement.planKey).toBe("pro_monthly");
    expect(body.subscriptions).toHaveLength(1);
    expect(body.subscriptions[0]).not.toHaveProperty("rawPayload");
    expect(JSON.stringify(body)).not.toContain("tok_DO_NOT_LEAK");
    expect(body.emailSuppressed).toBe(true);
    expect(body.suppressionReasons).toEqual(["bounce"]);
  });

  test("audit bridge appends zero-PII audit rows and pruneOldMcpAuditLogs deletes only >90d rows", async () => {
    const t = convexTest(schema, modules);
    const auth = { Authorization: "Bearer internal-mcp-dedicated-secret-01" };

    const oldAt = BASE_NOW - (MCP_AUDIT_RETENTION_DAYS + 5) * DAY_MS;
    const resOld = await t.fetch("/api/internal-mcp-audit", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        calledAt: oldAt,
        tool: "get_entitlements",
        outcome: "ok",
        durationMs: 42,
        requestId: "req_old",
        safeArgs: { emailHash: "sha256:abcd1234" },
      }),
    });
    expect(resOld.status).toBe(200);

    const resRecent = await t.fetch("/api/internal-mcp-audit", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        calledAt: BASE_NOW - DAY_MS,
        tool: "get_digest",
        outcome: "ok",
        durationMs: 18,
        requestId: "req_new",
        safeArgs: { date: "2026-12-08" },
      }),
    });
    expect(resRecent.status).toBe(200);

    const pruned = await t.mutation(internal.admin.mcpReads.pruneOldMcpAuditLogs, { now: BASE_NOW });
    expect(pruned.deleted).toBe(1);

    const remaining = await t.run(async (ctx) => ctx.db.query("internalMcpAuditLogs").collect());
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.requestId).toBe("req_new");
  });
});
