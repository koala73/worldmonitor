import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const originalFetch = globalThis.fetch;
const originalEnv = {
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  TELEGRAM_WEBHOOK_SECRET: process.env.TELEGRAM_WEBHOOK_SECRET,
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  DODO_IDENTITY_SIGNING_SECRET: process.env.DODO_IDENTITY_SIGNING_SECRET,
};

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [key, val] of Object.entries(originalEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  vi.restoreAllMocks();
});

/**
 * Simulates Resend's `POST /emails` endpoint with strict `Idempotency-Key`
 * semantics: requests sharing a non-empty `Idempotency-Key` and identical
 * serialized body deliver once and replay the cached response; reusing a key
 * with a changed body returns HTTP 409 (matching real Resend).
 */
function installIdempotentResendFetch() {
  const delivered: Array<{
    to: string[];
    subject: string;
    idempotencyKey: string | null;
  }> = [];
  const byKey = new Map<string, { id: string; rawBody: string }>();
  let totalHttpCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.includes("api.resend.com/emails")) {
      throw new Error(`Unexpected fetch in idempotency test: ${url}`);
    }
    totalHttpCalls += 1;
    const headers = new Headers(init?.headers);
    const idempotencyKey = headers.get("Idempotency-Key");
    const rawBody = String(init?.body ?? "{}");
    const body = JSON.parse(rawBody) as {
      to?: string[];
      subject?: string;
    };

    if (idempotencyKey && byKey.has(idempotencyKey)) {
      const prior = byKey.get(idempotencyKey)!;
      if (prior.rawBody !== rawBody) {
        return new Response(
          JSON.stringify({ name: "invalid_idempotency_key", message: "Idempotency key reused with different payload" }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ id: prior.id }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const emailId = `re_test_${delivered.length + 1}`;
    if (idempotencyKey) byKey.set(idempotencyKey, { id: emailId, rawBody });
    delivered.push({
      to: body.to ?? [],
      subject: body.subject ?? "",
      idempotencyKey,
    });
    return new Response(JSON.stringify({ id: emailId }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  return {
    delivered,
    getTotalHttpCalls: () => totalHttpCalls,
  };
}

describe("idempotency audit: sending the same event twice matches sending it once", () => {
  test("checkoutSessionLog: recording the same sessionId twice writes one row", async () => {
    const t = convexTest(schema, modules);
    const event = {
      userId: "user_idem_checkout",
      productId: "pdt_pro_monthly",
      sessionId: "cks_duplicate_123",
      anonymous: false,
      occurredAt: 1_800_000_000_000,
    };

    await t.mutation(internal.payments.checkoutSessionLog.recordCheckoutSessionCreated, event);
    const afterOnce = await t.run((ctx) => ctx.db.query("checkoutSessionEvents").collect());

    await t.mutation(internal.payments.checkoutSessionLog.recordCheckoutSessionCreated, event);
    const afterTwice = await t.run((ctx) => ctx.db.query("checkoutSessionEvents").collect());

    expect(afterOnce).toHaveLength(1);
    expect(afterTwice).toEqual(afterOnce);
  });

  test("telegram-pair-callback: delivering the same /start update twice sends one confirmation message", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    const token = "a".repeat(44);
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "user_tg_idem",
        planKey: "pro_monthly",
        features: {
          tier: 1,
          maxDashboards: 10,
          apiAccess: true,
          apiRateLimit: 1000,
          prioritySupport: true,
          exportFormats: ["json", "csv"],
        },
        validUntil: now + 30 * 86_400_000,
        updatedAt: now,
      });
      await ctx.db.insert("telegramPairingTokens", {
        token,
        userId: "user_tg_idem",
        expiresAt: now + 600_000,
        used: false,
      });
    });

    process.env.TELEGRAM_WEBHOOK_SECRET = "tg-secret-idem";
    process.env.TELEGRAM_BOT_TOKEN = "12345:bot-token";
    const tgCalls: Array<{ url: string; body: Record<string, unknown>; status: number }> = [];
    let failFirstSend = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const status = failFirstSend ? 500 : 200;
      failFirstSend = false;
      tgCalls.push({ url, body: JSON.parse(String(init?.body ?? "{}")), status });
      return new Response(JSON.stringify({ ok: status === 200 }), { status });
    }) as typeof fetch;

    const makeReq = () =>
      new Request("https://example.convex.site/api/telegram-pair-callback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "tg-secret-idem",
        },
        body: JSON.stringify({
          update_id: 99001,
          message: {
            chat: { type: "private", id: 555123 },
            text: `/start ${token}`,
            date: Math.floor(now / 1000),
          },
        }),
      });

    // First attempt: Telegram API returns 500, so promptSentChatId is NOT recorded.
    const failedFirst = await t.fetch("/api/telegram-pair-callback", makeReq());
    expect(failedFirst.status).toBe(200);
    expect(tgCalls).toHaveLength(1);
    expect(tgCalls[0]?.status).toBe(500);

    // Overlapping deliveries after failure release: only one wins the in-flight claim.
    const [overlapA, overlapB] = await Promise.all([
      t.fetch("/api/telegram-pair-callback", makeReq()),
      t.fetch("/api/telegram-pair-callback", makeReq()),
    ]);
    expect(overlapA.status).toBe(200);
    expect(overlapB.status).toBe(200);
    const stateAfterSuccess = await t.run((ctx) => ctx.db.query("telegramPairingTokens").collect());
    expect(tgCalls).toHaveLength(2);
    expect(tgCalls[1]?.status).toBe(200);

    // Duplicate delivery after success: skips sending a second prompt.
    const duplicateAfterSuccess = await t.fetch("/api/telegram-pair-callback", makeReq());
    expect(duplicateAfterSuccess.status).toBe(200);
    const stateAfterDuplicate = await t.run((ctx) => ctx.db.query("telegramPairingTokens").collect());

    expect(tgCalls).toHaveLength(2);
    expect(stateAfterDuplicate).toEqual(stateAfterSuccess);
  });

  test("sendDuePlanLimitEmails: running twice for the same notice delivers one email", async () => {
    const t = convexTest(schema, modules);
    const now = 1_800_000_000_000;
    await t.run(async (ctx) => {
      await ctx.db.insert("customers", {
        userId: "user_limit_idem",
        email: "limit@example.com",
        normalizedEmail: "limit@example.com",
        createdAt: now,
        updatedAt: now,
      });
    });
    const evalResult = await t.mutation((internal as any).apiPlanLimitNotices.recordUsageEvaluation, {
      rollup: {
        userId: "user_limit_idem",
        planKey: "api_starter",
        dimension: "api_daily_requests",
        windowKey: "2026-12-10",
        windowStart: now,
        windowEnd: now + 86_400_000,
        limit: 1_000,
        usage: 1_200,
        source: "test",
        sourceFreshAt: now,
        computedAt: now,
      },
      notice: {
        state: "over_limit",
        upgradeTargetPlanKey: "api_business",
        ctaKind: "contact_support",
        blockedReason: "api_business_not_self_serve",
      },
    });

    process.env.RESEND_API_KEY = "resend-test";
    const resend = installIdempotentResendFetch();

    // First run sends and marks sent
    await t.action((internal as any).apiPlanLimitEmails.sendDuePlanLimitEmails, { now, live: true });
    expect(resend.delivered).toHaveLength(1);
    expect(resend.delivered[0]?.idempotencyKey).toMatch(
      new RegExp(`^api-plan-limit/${String(evalResult.noticeId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/0/[0-9a-f]{24}$`),
    );

    // Simulate a crash between send and markEmailStatus (notice still pending, lastEmailedAt unset) and run again
    await t.run(async (ctx) => {
      await ctx.db.patch(evalResult.noticeId, { emailStatus: "pending", lastEmailedAt: undefined });
    });
    await t.action((internal as any).apiPlanLimitEmails.sendDuePlanLimitEmails, { now, live: true });

    // Resend deduplicated the retry via Idempotency-Key: still 1 email delivered
    expect(resend.delivered).toHaveLength(1);
  });

  test("sendDunningEmail: running twice across UTC midnight replays stored payload under one key", async () => {
    const t = convexTest(schema, modules);
    // Start 30s before UTC midnight so retry crosses into the next UTC day.
    const baseNow = Date.UTC(2026, 11, 10, 23, 59, 30);
    let fakeNow = baseNow;
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const episodeAt = baseNow - 3 * 86_400_000;
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: "user_dunning_idem",
        dodoSubscriptionId: "sub_dunning_idem",
        dodoCustomerId: "cus_dunning_idem",
        dodoProductId: "pdt_pro_monthly",
        planKey: "pro_monthly",
        status: "on_hold",
        currentPeriodStart: episodeAt - 30 * 86_400_000,
        currentPeriodEnd: baseNow + 86_400_000,
        onHoldAt: episodeAt,
        rawPayload: {},
        updatedAt: episodeAt,
      });
      await ctx.db.insert("customers", {
        userId: "user_dunning_idem",
        dodoCustomerId: "cus_dunning_idem",
        email: "dunning@example.com",
        normalizedEmail: "dunning@example.com",
        createdAt: episodeAt - 30 * 86_400_000,
        updatedAt: episodeAt,
      });
    });

    process.env.RESEND_API_KEY = "resend-test";
    process.env.DODO_IDENTITY_SIGNING_SECRET = "dunning-portal-test-secret";

    // Strict Resend mock that preserves provider history across attempts AND
    // simulates a lost response after Resend accepted attempt 1.
    const seenBodies: string[] = [];
    const delivered: Array<{ idempotencyKey: string | null }> = [];
    const byKey = new Map<string, { id: string; rawBody: string }>();
    let dropFirstResponse = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("api.resend.com/emails")) {
        throw new Error(`Unexpected fetch in dunning replay test: ${url}`);
      }
      const key = new Headers(init?.headers).get("Idempotency-Key");
      const rawBody = String(init?.body ?? "{}");
      seenBodies.push(rawBody);
      if (key && byKey.has(key)) {
        const prior = byKey.get(key)!;
        if (prior.rawBody !== rawBody) {
          return new Response(
            JSON.stringify({ name: "invalid_idempotency_key", message: "Idempotency key reused with different payload" }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ id: prior.id }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const id = `re_dunning_${delivered.length + 1}`;
      if (key) byKey.set(key, { id, rawBody });
      delivered.push({ idempotencyKey: key });
      if (dropFirstResponse) {
        dropFirstResponse = false;
        throw new Error("Simulated network drop after Resend accepted");
      }
      return new Response(JSON.stringify({ id }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const args = {
      dodoSubscriptionId: "sub_dunning_idem",
      step: "dunning_day0" as const,
      episodeAt,
    };
    const expectedKey = `dunning/sub_dunning_idem/dunning_day0/${episodeAt}`;

    // Attempt 1 at 23:59:30 UTC: Resend accepts and delivers, then response drops
    // before recordDunningStepSent commits, leaving dunningEmailPayloads populated.
    await expect(
      t.action(internal.payments.subscriptionEmails.sendDunningEmail, args),
    ).rejects.toThrow(/Simulated network drop/);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.idempotencyKey).toBe(expectedKey);
    expect(await t.run((ctx) => ctx.db.query("dunningEmails").collect())).toHaveLength(0);
    expect(await t.run((ctx) => ctx.db.query("dunningEmailPayloads").collect())).toHaveLength(1);

    // Retry after UTC midnight (00:05:00 UTC next day): must replay the exact
    // stored payload against the SAME provider history -> 200 OK (no 409) and 1 delivery.
    fakeNow = Date.UTC(2026, 11, 11, 0, 5, 0);
    const second = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, args);
    expect(second).toEqual({ sent: true });
    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[1]).toBe(seenBodies[0]);
    expect(delivered).toHaveLength(1);
    expect(await t.run((ctx) => ctx.db.query("dunningEmails").collect())).toHaveLength(1);
    expect(await t.run((ctx) => ctx.db.query("dunningEmailPayloads").collect())).toHaveLength(0);

    // Calling recordDunningStepSent twice for the same (sub, step, episode) writes one row
    await t.mutation(internal.payments.subscriptionEmails.recordDunningStepSent, {
      ...args,
      email: "dunning@example.com",
    });
    expect(await t.run((ctx) => ctx.db.query("dunningEmails").collect())).toHaveLength(1);
  });

  test("sendSubscriptionEmails & sendPlanUpgradeAdminEmail & sendReactivationEmail: running twice delivers once each", async () => {
    const t = convexTest(schema, modules);
    process.env.RESEND_API_KEY = "resend-test";
    const resend = installIdempotentResendFetch();

    const subArgs = {
      userId: "user_sub_idem",
      userEmail: "login@example.com",
      checkoutEmail: "billing@example.com",
      planKey: "pro_monthly",
      subscriptionId: "sub_welcome_idem",
      eventAt: 1_800_000_000_000,
      charge: { amount: 2900, currency: "USD" },
    };

    await t.action(internal.payments.subscriptionEmails.sendSubscriptionEmails, subArgs);
    const deliveredAfterOnce = [...resend.delivered];
    expect(deliveredAfterOnce).toHaveLength(3); // welcome + sign-in pointer + admin alert
    expect(deliveredAfterOnce.every((m) => Boolean(m.idempotencyKey))).toBe(true);

    await t.action(internal.payments.subscriptionEmails.sendSubscriptionEmails, subArgs);
    expect(resend.delivered).toEqual(deliveredAfterOnce);

    // Plan upgrade admin alert (initial + retry)
    const upgradeArgs = {
      userId: "user_sub_idem",
      userEmail: "login@example.com",
      fromPlanKey: "pro_monthly",
      toPlanKey: "pro_business_monthly",
      subscriptionId: "sub_welcome_idem",
      eventAt: 1_800_000_100_000,
      charge: { amount: 5000, currency: "USD" },
    };
    const countBeforeUpgrade = resend.delivered.length;
    await t.action(internal.payments.subscriptionEmails.sendPlanUpgradeAdminEmail, upgradeArgs);
    await t.action(internal.payments.subscriptionEmails.sendPlanUpgradeAdminEmail, {
      ...upgradeArgs,
      chargeRetried: true,
    });
    expect(resend.delivered).toHaveLength(countBeforeUpgrade + 1);

    // Reactivation email
    const reactivateArgs = {
      userId: "user_sub_idem",
      userEmail: "login@example.com",
      checkoutEmail: "billing@example.com",
      planKey: "pro_monthly",
      subscriptionId: "sub_welcome_idem",
      eventAt: 1_800_000_200_000,
    };
    const countBeforeReactivate = resend.delivered.length;
    await t.action(internal.payments.subscriptionEmails.sendReactivationEmail, reactivateArgs);
    await t.action(internal.payments.subscriptionEmails.sendReactivationEmail, reactivateArgs);
    expect(resend.delivered).toHaveLength(countBeforeReactivate + 2); // reactivation + sign-in pointer
  });

  test("notifyUnattributedPayment: running twice for the same row delivers one alert", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    const rowId = await t.run((ctx) =>
      ctx.db.insert("unattributedPaymentEvents", {
        webhookId: "wh_unattr_idem",
        eventType: "payment.succeeded",
        charged: true,
        dodoCustomerId: "cus_unattr",
        dodoPaymentId: "pay_unattr",
        customerEmail: "buyer@example.com",
        amount: 2900,
        currency: "USD",
        rawPayload: {},
        eventTimestamp: now,
        receivedAt: now,
        lastSeenAt: now,
        occurrences: 1,
        resolved: false,
      }),
    );

    process.env.RESEND_API_KEY = "resend-test";
    const resend = installIdempotentResendFetch();

    await t.action(internal.payments.unattributedPayments.notifyUnattributedPayment, { rowId });
    await t.action(internal.payments.unattributedPayments.notifyUnattributedPayment, { rowId });

    expect(resend.delivered).toHaveLength(1);
    expect(resend.delivered[0]?.idempotencyKey).toBe(`unattributed-payment/${rowId}`);
  });

  test("businessSeats & enterpriseSeats: running invite and revocation emails twice delivers once", async () => {
    const t = convexTest(schema, modules);
    process.env.RESEND_API_KEY = "resend-test";
    const resend = installIdempotentResendFetch();

    const bizInvite = {
      inviteeEmail: "teammate@acme.com",
      ownerEmail: "owner@acme.com",
      grantId: "grant_idem_1",
      token: "tok_idem_1",
    };
    await t.action(internal.payments.businessSeats.sendBusinessInviteEmail, bizInvite);
    await t.action(internal.payments.businessSeats.sendBusinessInviteEmail, bizInvite);
    expect(resend.delivered).toHaveLength(1);
    expect(resend.delivered[0]?.idempotencyKey).toBe("business-seat-invite/grant_idem_1/initial");

    const bizRevoke = { inviteeEmail: "teammate@acme.com", grantId: "grant_idem_1" };
    await t.action(internal.payments.businessSeats.sendTeamAccessEndedEmail, bizRevoke);
    await t.action(internal.payments.businessSeats.sendTeamAccessEndedEmail, bizRevoke);
    expect(resend.delivered).toHaveLength(2);
    expect(resend.delivered[1]?.idempotencyKey).toBe("business-seat-revoked/grant_idem_1");

    // Legacy fallback without grantId hashes email instead of putting raw PII in header
    const legacyRevoke = { inviteeEmail: "legacy@acme.com" };
    await t.action(internal.payments.businessSeats.sendTeamAccessEndedEmail, legacyRevoke);
    await t.action(internal.payments.businessSeats.sendTeamAccessEndedEmail, legacyRevoke);
    expect(resend.delivered).toHaveLength(3);
    expect(resend.delivered[2]?.idempotencyKey).toMatch(/^business-seat-revoked\/[0-9a-f]{24}$/);
    expect(resend.delivered[2]?.idempotencyKey).not.toContain("@");

    const entInvite = {
      inviteeEmail: "exec@corp.com",
      adminEmail: "admin@corp.com",
      accountName: "Corp",
      memberId: "mem_idem_1",
      token: "ent_tok_1",
    };
    await t.action(internal.enterpriseSeats.sendEnterpriseInviteEmail, entInvite);
    await t.action(internal.enterpriseSeats.sendEnterpriseInviteEmail, entInvite);
    expect(resend.delivered).toHaveLength(4);
    expect(resend.delivered[3]?.idempotencyKey).toBe("enterprise-seat-invite/mem_idem_1");
  });

  test("sendEnterpriseInviteEmail: recovers from 409 concurrent_idempotent_requests without marking failed", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    const accountId = await t.run((ctx) =>
      ctx.db.insert("enterpriseAccounts", {
        name: "Corp",
        contractStart: now - 86_400_000,
        contractEnd: now + 365 * 86_400_000,
        dailyRequestAllowance: 100_000,
        perMinuteBurst: 1_000,
        monthlyInputTokens: 10_000_000,
        monthlyOutputTokens: 2_000_000,
        overagePerThousandRequestsUsd: 1,
        overagePerMillionInputTokensUsd: 1,
        overagePerMillionOutputTokensUsd: 1,
        breakerMultiple: 3,
        seatCap: 10,
        allowedProviders: ["openrouter"],
        createdAt: now,
        updatedAt: now,
      }),
    );
    const memberId = await t.run((ctx) =>
      ctx.db.insert("enterpriseMembers", {
        accountId,
        email: "exec2@corp.com",
        role: "member",
        status: "pending",
        invitedAt: now,
        inviteExpiresAt: now + 14 * 86_400_000,
        updatedAt: now,
      }),
    );

    process.env.RESEND_API_KEY = "resend-test";
    let attempts = 0;
    const seenKeys: Array<string | null> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      attempts += 1;
      const headers = new Headers(init?.headers);
      seenKeys.push(headers.get("Idempotency-Key"));
      if (attempts === 1) {
        return new Response(
          JSON.stringify({ name: "concurrent_idempotent_requests", message: "Request in progress" }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ id: "re_recovered_1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    await t.action(internal.enterpriseSeats.sendEnterpriseInviteEmail, {
      inviteeEmail: "exec2@corp.com",
      adminEmail: "admin@corp.com",
      accountName: "Corp",
      memberId: String(memberId),
      token: "ent_tok_2",
    });

    expect(attempts).toBe(2);
    expect(seenKeys).toEqual([
      `enterprise-seat-invite/${String(memberId)}`,
      `enterprise-seat-invite/${String(memberId)}`,
    ]);
    const member = await t.run((ctx) => ctx.db.get(memberId));
    expect(member?.inviteEmailFailedAt).toBeUndefined();
  });

  test("agentFeedback: notifySecurityReport and sendSecurityDigest deliver once when re-run", async () => {
    const t = convexTest(schema, modules);
    const now = 1_800_000_000_000;
    const reportId = await t.run((ctx) =>
      ctx.db.insert("agentFeedback", {
        kind: "security",
        status: "private",
        surfaceType: "rpc",
        surfaceName: "/api/test",
        summary: "Test security report",
        redacted: false,
        fingerprint: "fp_idem",
        retryKey: "retry_idem",
        authKind: "keyed",
        ipHash: "ip_1",
        uaHash: "ua_1",
        reporterKey: "rep_1",
        receivedAt: now,
        updatedAt: now,
      }),
    );

    process.env.RESEND_API_KEY = "resend-test";
    const resend = installIdempotentResendFetch();

    await t.action(internal.agentFeedback.notifySecurityReport, { reportId });
    expect(resend.delivered).toHaveLength(1);
    expect(resend.delivered[0]?.idempotencyKey).toBe(`agent-feedback-security/${reportId}`);

    // Simulate crash before markNotified committed and re-run
    await t.run(async (ctx) => {
      await ctx.db.patch(reportId, { notifiedAt: undefined });
    });
    await t.action(internal.agentFeedback.notifySecurityReport, { reportId });
    expect(resend.delivered).toHaveLength(1);

    // Now test sendSecurityDigest replay
    await t.run(async (ctx) => {
      await ctx.db.patch(reportId, { notifiedAt: undefined });
    });
    await t.action(internal.agentFeedback.sendSecurityDigest, { now });
    expect(resend.delivered).toHaveLength(2);
    await t.run(async (ctx) => {
      await ctx.db.patch(reportId, { notifiedAt: undefined });
    });
    await t.action(internal.agentFeedback.sendSecurityDigest, { now });
    expect(resend.delivered).toHaveLength(2);
  });
});
