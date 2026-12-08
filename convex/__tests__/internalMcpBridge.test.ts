import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { MCP_AUDIT_PRUNE_BATCH_SIZE, MCP_AUDIT_RETENTION_DAYS } from "../admin/mcpReads";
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
    vi.restoreAllMocks();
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
        metric: "redis_score_log_window",
        startDate: "2026-12-01",
        endDate: "2026-12-08", // 8 days > 7d retention cap
      }).ok,
    ).toBe(false);
    expect(
      validateClosedMetricArgs({
        metric: "redis_score_log_window",
        startDate: "2026-12-01",
        endDate: "2026-12-07", // 7 days ok
      }),
    ).toEqual({ ok: true, days: 7 });
    expect(
      validateClosedMetricArgs({
        metric: "preclassifier_audit_days",
        startDate: "2026-11-15",
        endDate: "2026-12-01", // 17 days > 16d retention cap
      }).ok,
    ).toBe(false);
    expect(
      validateClosedMetricArgs({
        metric: "preclassifier_audit_days",
        startDate: "2026-11-16",
        endDate: "2026-12-01", // 16 days ok
      }),
    ).toEqual({ ok: true, days: 16 });
    expect(
      validateClosedMetricArgs({
        metric: "seo_weekly_snapshots",
        snapshotDate: "2026-12-08",
      }),
    ).toEqual({ ok: true, days: 1 });
    // Impossible calendar dates rejected
    expect(
      validateClosedMetricArgs({
        metric: "umami_daily_events",
        startDate: "2026-99-99",
        endDate: "2026-99-99",
      }).ok,
    ).toBe(false);
    expect(
      validateClosedMetricArgs({
        metric: "seo_weekly_snapshots",
        snapshotDate: "2026-02-30",
      }).ok,
    ).toBe(false);
    // Incompatible date selectors rejected
    expect(
      validateClosedMetricArgs({
        metric: "umami_daily_events",
        startDate: "2026-12-01",
        endDate: "2026-12-02",
        snapshotDate: "2026-12-01",
      }).ok,
    ).toBe(false);
    expect(
      validateClosedMetricArgs({
        metric: "seo_weekly_snapshots",
        snapshotDate: "2026-12-08",
        startDate: "2026-12-01",
      }).ok,
    ).toBe(false);
    // New closed metrics (#11556, #11507, #11508, #10455)
    expect(validateClosedMetricArgs({ metric: "investigations_shadow_status" })).toEqual({ ok: true, days: 1 });
    expect(
      validateClosedMetricArgs({
        metric: "investigations_shadow_status",
        startDate: "2026-12-01",
        endDate: "2026-12-02",
      }).ok,
    ).toBe(false);
    expect(
      validateClosedMetricArgs({
        metric: "pro_checkout_funnel",
        startDate: "2026-12-05",
        endDate: "2026-12-11",
      }),
    ).toEqual({ ok: true, days: 7 });
    expect(
      validateClosedMetricArgs({
        metric: "pro_checkout_funnel",
        startDate: "2026-12-05",
        endDate: "2026-12-12", // 8 days > 7d interactive cap
      }).ok,
    ).toBe(false);
    expect(
      validateClosedMetricArgs({
        metric: "analyst_usage_window",
        startDate: "2026-12-01",
        endDate: "2026-12-07",
      }),
    ).toEqual({ ok: true, days: 7 });
    expect(
      validateClosedMetricArgs({
        metric: "live_video_failures",
        startDate: "2026-12-01",
        endDate: "2026-12-07",
      }),
    ).toEqual({ ok: true, days: 7 });
    expect(
      validateClosedMetricArgs({
        metric: "checkout_availability",
        startDate: "2026-12-01",
        endDate: "2026-12-07",
      }),
    ).toEqual({ ok: true, days: 7 });
  });

  test("/api/internal-mcp-metric returns HTTP 502 with ok:false when an adapter fails (#6)", async () => {
    const t = convexTest(schema, modules);
    const auth = { Authorization: "Bearer internal-mcp-dedicated-secret-01" };

    // Missing Umami credentials -> adapter returns error -> bridge MUST return 502 (not 200 ok:true)
    const res = await t.fetch("/api/internal-mcp-metric", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        metric: "umami_daily_events",
        startDate: "2026-12-01",
        endDate: "2026-12-02",
      }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { ok: boolean; kind: string; error: string; result?: { error?: { code: string } } };
    expect(body.ok).toBe(false);
    expect(body.kind).toBe("adapter_error");
    expect(body.error).toBe("missing_credentials");
    expect(body.result?.error?.code).toBe("missing_credentials");
  });

  test("redis_score_log_window marks coverage partial with retention note when startDate predates 7d retention cutoff", async () => {
    const t = convexTest(schema, modules);
    const auth = { Authorization: "Bearer internal-mcp-dedicated-secret-01" };
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "rtok");
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(JSON.stringify([{ result: [] }]), { status: 200 }),
    );

    const oldStart = new Date(Date.now() - 10 * DAY_MS).toISOString().slice(0, 10);
    const oldEnd = new Date(Date.now() - 9 * DAY_MS).toISOString().slice(0, 10);

    const res = await t.fetch("/api/internal-mcp-metric", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        metric: "redis_score_log_window",
        startDate: oldStart,
        endDate: oldEnd,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      result: { coverage: { complete: boolean; partial: boolean; notes: string[] } };
    };
    expect(body.ok).toBe(true);
    expect(body.result.coverage.complete).toBe(false);
    expect(body.result.coverage.partial).toBe(true);
    expect(body.result.coverage.notes.some((n) => n.includes("7-day") && n.includes("retention"))).toBe(true);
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

  test("getAdminEntitlementsSummary includes pending email-only enterprise invites for existing users and deduplicates overlapping rows", async () => {
    const t = convexTest(schema, modules);
    const auth = { Authorization: "Bearer internal-mcp-dedicated-secret-01" };

    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user_ent_1",
        email: "Bob@Corp.io",
        normalizedEmail: "bob@corp.io",
        firstSeenAt: BASE_NOW - 10 * DAY_MS,
        lastSeenAt: BASE_NOW,
      });
      const baseAcct = {
        contractStart: BASE_NOW - 30 * DAY_MS,
        contractEnd: BASE_NOW + 300 * DAY_MS,
        dailyRequestAllowance: 10000,
        perMinuteBurst: 100,
        monthlyInputTokens: 1_000_000,
        monthlyOutputTokens: 500_000,
        overagePerThousandRequestsUsd: 1,
        overagePerMillionInputTokensUsd: 1,
        overagePerMillionOutputTokensUsd: 1,
        breakerMultiple: 2,
        seatCap: 10,
        allowedProviders: ["openai"],
        createdAt: BASE_NOW - 30 * DAY_MS,
        updatedAt: BASE_NOW - 30 * DAY_MS,
      };
      const acctActive = await ctx.db.insert("enterpriseAccounts", { ...baseAcct, name: "Active Corp" });
      const acctPending = await ctx.db.insert("enterpriseAccounts", { ...baseAcct, name: "Pending Corp" });

      // Active row has both userId and email (must be deduplicated)
      await ctx.db.insert("enterpriseMembers", {
        accountId: acctActive,
        userId: "user_ent_1",
        email: "bob@corp.io",
        status: "active",
        role: "member",
        joinedAt: BASE_NOW - 5 * DAY_MS,
        updatedAt: BASE_NOW - 5 * DAY_MS,
      });
      // Pending email-only invite created by inviteMembers (no userId yet)
      await ctx.db.insert("enterpriseMembers", {
        accountId: acctPending,
        email: "bob@corp.io",
        status: "pending",
        role: "admin",
        invitedAt: BASE_NOW - DAY_MS,
        updatedAt: BASE_NOW - DAY_MS,
      });
    });

    const res = await t.fetch("/api/internal-admin-entitlements", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ email: "bob@corp.io" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      enterpriseMemberships: Array<{ status: string; role: string }>;
    };
    expect(body.enterpriseMemberships).toHaveLength(2);
    expect(body.enterpriseMemberships.map((m) => m.status).sort()).toEqual(["active", "pending"]);
  });

  test("pruneOldMcpAuditLogs schedules continuation batches to drain >500 expired rows", async () => {
    vi.useFakeTimers();
    try {
      const t = convexTest(schema, modules);
      const oldAt = BASE_NOW - (MCP_AUDIT_RETENTION_DAYS + 10) * DAY_MS;

      await t.run(async (ctx) => {
        for (let i = 0; i < MCP_AUDIT_PRUNE_BATCH_SIZE + 5; i++) {
          await ctx.db.insert("internalMcpAuditLogs", {
            calledAt: oldAt - i,
            tool: "get_digest",
            outcome: "ok",
            durationMs: 5,
            requestId: `req_old_${i}`,
          });
        }
        await ctx.db.insert("internalMcpAuditLogs", {
          calledAt: BASE_NOW - DAY_MS,
          tool: "get_digest",
          outcome: "ok",
          durationMs: 5,
          requestId: "req_keep",
        });
      });

      const first = await t.mutation(internal.admin.mcpReads.pruneOldMcpAuditLogs, { now: BASE_NOW });
      expect(first.deleted).toBe(MCP_AUDIT_PRUNE_BATCH_SIZE);
      expect(first.hasMore).toBe(true);

      await t.finishAllScheduledFunctions(vi.runAllTimers);

      const remaining = await t.run(async (ctx) => ctx.db.query("internalMcpAuditLogs").collect());
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.requestId).toBe("req_keep");
    } finally {
      vi.useRealTimers();
    }
  });

  test("get_digest with omitted date returns null when only a pending digest exists, and preclassifier_audit_days marks missing days partial", async () => {
    const t = convexTest(schema, modules);
    const auth = { Authorization: "Bearer internal-mcp-dedicated-secret-01" };

    // Pending (unsent) digest only
    await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-09",
      kind: "digest",
      now: BASE_NOW,
      payload: {
        to: "elie@worldmonitor.app",
        subject: "[WM] Daily readout 2026-12-09",
        html: "<html>pending</html>",
        text: "pending",
      },
      renderedData: {
        date: "2026-12-09",
        subject: "[WM] Daily readout 2026-12-09",
        needsYou: [],
        activeRows: [],
        finalReadouts: [],
        detailSections: [],
      },
    });

    const latestRes = await t.fetch("/api/internal-mcp-readouts", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ action: "get_digest" }),
    });
    expect(latestRes.status).toBe(200);
    expect(((await latestRes.json()) as { digest: unknown }).digest).toBeNull();

    // Explicit date still reads diagnostic row
    const explicitRes = await t.fetch("/api/internal-mcp-readouts", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ action: "get_digest", date: "2026-12-09" }),
    });
    expect(explicitRes.status).toBe(200);
    expect(((await explicitRes.json()) as { digest: { status: string } | null }).digest?.status).toBe("pending");

    // Older sent digest is still found even when >14 newer pending/abandoned attempts exist
    await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-11-01",
      kind: "digest",
      now: BASE_NOW - 40 * DAY_MS,
      payload: {
        to: "elie@worldmonitor.app",
        subject: "[WM] Daily readout 2026-11-01",
        html: "<html>old-sent</html>",
        text: "old-sent",
      },
      renderedData: {
        date: "2026-11-01",
        subject: "[WM] Daily readout 2026-11-01",
        needsYou: [],
        activeRows: [],
        finalReadouts: [],
        detailSections: [],
      },
    });
    await t.mutation(internal.readouts.ledger.markSendDelivered, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-11-01",
      now: BASE_NOW - 40 * DAY_MS + 1000,
      resendId: "re_old_sent",
      keepPayload: true,
    });
    for (let i = 10; i <= 24; i++) {
      await t.mutation(internal.readouts.ledger.claimSendPayload, {
        experimentId: DIGEST_EXPERIMENT_ID,
        period: `2026-12-${String(i).padStart(2, "0")}`,
        kind: "digest",
        now: BASE_NOW + i * 1000,
        payload: {
          to: "elie@worldmonitor.app",
          subject: `[WM] Daily readout 2026-12-${String(i).padStart(2, "0")}`,
          html: "<html>pending</html>",
          text: "pending",
        },
        renderedData: {
          date: `2026-12-${String(i).padStart(2, "0")}`,
          subject: `[WM] Daily readout 2026-12-${String(i).padStart(2, "0")}`,
          needsYou: [],
          activeRows: [],
          finalReadouts: [],
          detailSections: [],
        },
      });
    }
    const foundOldSentRes = await t.fetch("/api/internal-mcp-readouts", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ action: "get_digest" }),
    });
    expect(foundOldSentRes.status).toBe(200);
    const foundOldSent = (await foundOldSentRes.json()) as { digest: { date: string; resendId: string } | null };
    expect(foundOldSent.digest?.date).toBe("2026-11-01");
    expect(foundOldSent.digest?.resendId).toBe("re_old_sent");

    // preclassifier_audit_days with missing days -> complete: false, partial: true
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "rtok");
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify([{ result: [null, null] }, { result: [null, null] }]),
          { status: 200 },
        ),
    );
    const auditRes = await t.fetch("/api/internal-mcp-metric", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        metric: "preclassifier_audit_days",
        startDate: "2026-12-07",
        endDate: "2026-12-08",
      }),
    });
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      ok: boolean;
      result: { coverage: { complete: boolean; partial: boolean; notes: string[] } };
    };
    expect(auditBody.ok).toBe(true);
    expect(auditBody.result.coverage.complete).toBe(false);
    expect(auditBody.result.coverage.partial).toBe(true);
    expect(auditBody.result.coverage.notes.some((n) => n.includes("Missing preclassifier summary"))).toBe(true);
  });

  test("getAdminEntitlementsSummary always includes an active subscription and flags subscriptionsTruncated when >10 rows exist", async () => {
    const t = convexTest(schema, modules);
    const auth = { Authorization: "Bearer internal-mcp-dedicated-secret-01" };

    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user_many_subs",
        email: "many@example.org",
        normalizedEmail: "many@example.org",
        firstSeenAt: BASE_NOW - 100 * DAY_MS,
        lastSeenAt: BASE_NOW,
      });
      // Insert 1 oldest active subscription + 12 newer cancelled subscriptions
      await ctx.db.insert("subscriptions", {
        userId: "user_many_subs",
        dodoSubscriptionId: "sub_active_oldest",
        dodoProductId: "prod_pro",
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: BASE_NOW - 90 * DAY_MS,
        currentPeriodEnd: BASE_NOW + 30 * DAY_MS,
        rawPayload: {},
        updatedAt: BASE_NOW - 90 * DAY_MS,
      });
      for (let i = 0; i < 12; i++) {
        await ctx.db.insert("subscriptions", {
          userId: "user_many_subs",
          dodoSubscriptionId: `sub_cancelled_${i}`,
          dodoProductId: "prod_pro",
          planKey: "pro_monthly",
          status: "cancelled",
          currentPeriodStart: BASE_NOW - (20 - i) * DAY_MS,
          currentPeriodEnd: BASE_NOW - (10 - i) * DAY_MS,
          rawPayload: {},
          updatedAt: BASE_NOW - (15 - i) * DAY_MS,
        });
      }
    });

    const res = await t.fetch("/api/internal-admin-entitlements", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ userId: "user_many_subs" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      subscriptions: Array<{ dodoSubscriptionId: string; status: string }>;
      subscriptionsTruncated: boolean;
    };
    expect(body.subscriptions).toHaveLength(10);
    expect(body.subscriptionsTruncated).toBe(true);
    expect(body.subscriptions.some((s) => s.dodoSubscriptionId === "sub_active_oldest" && s.status === "active")).toBe(true);
  });

  test("/api/internal-mcp-metric serves investigations_shadow_status live from Convex shadow tables + Redis index", async () => {
    const t = convexTest(schema, modules);
    const auth = { Authorization: "Bearer internal-mcp-dedicated-secret-01" };
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "rtok");
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify([
            {
              result: [
                JSON.stringify({ shadowMode: true, blindSpotCount: 3, noScoredWithinSla: false, fetchedAt: BASE_NOW, sensors: [] }),
                JSON.stringify({ fetchedAt: BASE_NOW, recordCount: 0, status: "ok", noScoredWithinSla: false }),
              ],
            },
          ]),
          { status: 200 },
        ),
    );

    const res = await t.fetch("/api/internal-mcp-metric", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ metric: "investigations_shadow_status" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      metric: string;
      result: { value: { convex: { investigations: { total: number } }; redis: { shadowMode: boolean; blindSpotCount: number } } };
    };
    expect(body.ok).toBe(true);
    expect(body.metric).toBe("investigations_shadow_status");
    expect(body.result.value.convex.investigations.total).toBe(0);
    expect(body.result.value.redis.shadowMode).toBe(true);
    expect(body.result.value.redis.blindSpotCount).toBe(3);
  });
});
