import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { createDodoCheckoutSession } from "../lib/dodo";
import {
  CHECKOUT_SESSION_EVENT_RETENTION_MS,
  firstPaymentOutcome,
  PaymentHistoryLimitError,
  recordCreatedCheckoutSession,
  recordCheckoutSessionCreated,
} from "../payments/checkoutSessionLog";
import schema from "../schema";

vi.mock("../lib/dodo", () => ({
  CHECKOUT_PROVIDER_ATTEMPT_TIMEOUT_MS: 3_500,
  createDodoCheckoutSession: vi.fn(),
}));

const modules = import.meta.glob("../**/*.ts");
const PRODUCT_ID = PRODUCT_CATALOG.pro_monthly.dodoProductId!;
const USER_ID = "user_checkout_session_log";
const ANON_ID = "46e76f56-a3d1-41ee-aab2-589eef3565bf";
const SESSION = {
  checkout_url: "https://checkout.dodopayments.com/cks_funnel",
  session_id: "cks_funnel",
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(createDodoCheckoutSession).mockReset();
  delete process.env.DODO_IDENTITY_SIGNING_SECRET;
});

function setup() {
  process.env.DODO_IDENTITY_SIGNING_SECRET = "checkout-session-log-test-secret";
  return convexTest(schema, modules);
}

const rows = (t: ReturnType<typeof convexTest>) =>
  t.run((ctx) => ctx.db.query("checkoutSessionEvents").collect());

describe("checkout session log", () => {
  test("desktop handoffs never get a pricing retry that loses the account check", async () => {
    vi.mocked(createDodoCheckoutSession).mockResolvedValue(SESSION);
    const returnUrl = "https://www.worldmonitor.app/dashboard?wm_checkout=return&wm_src=desktop";
    await setup().action(internal.payments.checkout.internalCreateCheckout, {
      userId: USER_ID, productId: PRODUCT_ID, returnUrl,
    });
    const [payload] = vi.mocked(createDodoCheckoutSession).mock.calls[0];
    expect(payload.return_url).toBe(returnUrl);
    expect(payload.cancel_url).toBeUndefined();
  });

  test("returns cancelled annual buyers to pricing without an auto-resume intent", async () => {
    vi.mocked(createDodoCheckoutSession).mockResolvedValue(SESSION);
    const productId = PRODUCT_CATALOG.pro_annual.dodoProductId!;
    await setup().action(internal.payments.checkout.internalCreateCheckout, {
      userId: USER_ID, productId, returnUrl: "https://www.worldmonitor.app/dashboard?wm_checkout=return",
    });
    expect(createDodoCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
      cancel_url: `https://www.worldmonitor.app/pro?wm_checkout_cancel=${productId}`,
      feature_flags: expect.objectContaining({ single_page: true, allow_phone_number_collection: false }),
    }));
  });

  test("records the created session and keeps session_id out of the buyer response", async () => {
    vi.mocked(createDodoCheckoutSession).mockResolvedValue(SESSION);
    const t = setup();
    const result = await t.action(internal.payments.checkout.internalCreateCheckout, {
      userId: USER_ID,
      productId: PRODUCT_ID,
    });
    expect(result).toEqual({ checkout_url: SESSION.checkout_url });
    expect(await rows(t)).toEqual([
      expect.objectContaining({
        userId: USER_ID,
        productId: PRODUCT_ID,
        sessionId: "cks_funnel",
        anonymous: false,
      }),
    ]);
    const [recorded] = await rows(t);
    expect(recorded?.checkoutChannel).toBeUndefined();
    expect(recorded?.attributionSource).toBeUndefined();
  });

  test("records checkoutChannel and attributionSource on MCP checkout sessions", async () => {
    vi.mocked(createDodoCheckoutSession).mockResolvedValue(SESSION);
    const t = setup();
    const mcpProductId = PRODUCT_CATALOG.pro_monthly_mcp!.dodoProductId!;
    const result = await t.action(internal.payments.checkout.internalCreateCheckout, {
      userId: USER_ID,
      productId: mcpProductId,
      checkoutChannel: "mcp",
      attributionSource: "mcp-upgrade-web",
    });
    expect(result).toEqual({ checkout_url: SESSION.checkout_url });
    expect(await rows(t)).toEqual([
      expect.objectContaining({
        userId: USER_ID,
        productId: mcpProductId,
        sessionId: "cks_funnel",
        anonymous: false,
        checkoutChannel: "mcp",
        attributionSource: "mcp-upgrade-web",
      }),
    ]);
  });

  test("marks an anonymous buyer's session", async () => {
    vi.mocked(createDodoCheckoutSession).mockResolvedValue(SESSION);
    const t = setup();
    const result = await t.action(internal.payments.checkout.internalCreateCheckout, {
      userId: ANON_ID,
      productId: PRODUCT_ID,
    });
    expect(result).not.toHaveProperty("session_id");
    expect(result).toHaveProperty("anonymous_claim_token");
    expect(await rows(t)).toEqual([
      expect.objectContaining({ userId: ANON_ID, anonymous: true }),
    ]);
  });

  test("records nothing when Dodo creates no session", async () => {
    vi.mocked(createDodoCheckoutSession).mockRejectedValue(
      Object.assign(new Error("Server failure"), { status: 500 }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = setup();
    await expect(t.action(internal.payments.checkout.internalCreateCheckout, {
      userId: USER_ID,
      productId: PRODUCT_ID,
    })).rejects.toThrow();
    expect(await rows(t)).toEqual([]);
  });

  test("a failed log write never fails the checkout", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const ctx = { runMutation: vi.fn().mockRejectedValue(new Error("db down")) } as unknown as ActionCtx;
    await expect(recordCreatedCheckoutSession(ctx, {
      userId: USER_ID, productId: PRODUCT_ID, sessionId: "cks_x", anonymous: false,
    })).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("[checkout-session-log]"));
  });

  test("skips an account whose deletion has started", async () => {
    const t = setup();
    await t.run((ctx) => ctx.db.insert("accountDeletions", {
      userId: USER_ID, userIdHash: "hash", source: "self", status: "pending", step: "personal",
      dodoSubscriptionIds: [], cancelledDodoSubscriptionIds: [], startedAt: 1, updatedAt: 1,
    }));
    await t.mutation(internal.payments.checkoutSessionLog.recordCheckoutSessionCreated, {
      userId: USER_ID, productId: PRODUCT_ID, anonymous: false, occurredAt: Date.now(),
    });
    expect(await rows(t)).toEqual([]);
  });

  test("credits a later successful switch to the first selected plan in the window", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("checkoutSessionEvents", {
        userId: USER_ID, anonymous: false, productId: PRODUCT_CATALOG.api_starter.dodoProductId!, occurredAt: 100,
      });
      await ctx.db.insert("checkoutSessionEvents", {
        userId: USER_ID, anonymous: false, productId: PRODUCT_ID, occurredAt: 200, paymentObserved: "succeeded",
      });
      await ctx.db.insert("checkoutSessionEvents", {
        userId: "annual", anonymous: false, productId: PRODUCT_CATALOG.pro_annual.dodoProductId!,
        occurredAt: 210, paymentObserved: "attempt",
      });
    });
    expect(await t.query(internal.payments.checkoutSessionLog.countCheckoutSessions, {
      sinceMs: 100, untilMs: 300,
    })).toMatchObject({
      accounts: 2, sessions: 3,
      proAnnual: { accounts: 1, attempted: 1, paid: 0 },
      apiStarterMonthly: { accounts: 1, attempted: 1, paid: 1 },
      proMonthly: { accounts: 0, attempted: 0, paid: 0 },
    });
  });

  test("prunes rows past retention and counts a window", async () => {
    const t = setup();
    const now = 1_786_000_000_000;
    const record = (userId: string, occurredAt: number, anonymous = false) =>
      t.mutation(internal.payments.checkoutSessionLog.recordCheckoutSessionCreated, {
        userId, productId: PRODUCT_ID, anonymous, occurredAt,
      });
    await record("old", now - CHECKOUT_SESSION_EVENT_RETENTION_MS - 10_000);
    await record("a", now - 3_000);
    await record("a", now - 2_000);
    await record(ANON_ID, now - 1_000, true);
    expect((await rows(t)).map((r) => r.userId)).toEqual(["a", "a", ANON_ID]);
    expect(await t.query(internal.payments.checkoutSessionLog.countCheckoutSessions, {
      sinceMs: now - 10_000, untilMs: now,
    })).toEqual({
      proMonthly: { accounts: 2, attempted: 0, paid: 0 },
      proAnnual: { accounts: 0, attempted: 0, paid: 0 },
      apiStarterMonthly: { accounts: 0, attempted: 0, paid: 0 },
      attemptedSessions: 0, attemptedAccounts: 0, succeededSessions: 0, succeededAccounts: 0,
      sessions: 3, accounts: 2, signedInSessions: 2, signedInAccounts: 1, truncated: false,
    });
  });
});

describe("welcome experiment", () => {
  const day = 86_400_000;
  const start = Date.now() - 8 * day;
  const assignment = { arm: "value", channel: "search", vw: "phone", assignedAt: start } as const;
  const range = { sinceMs: start, untilMs: start + 2 * day, asOfMs: start + 8 * day, cursor: null };
  const report = internal.payments.checkoutSessionLog.welcomeExperimentFunnel;
  const authExperiment = { arm: "signup", vw: "phone", assignedAt: start } as const;

  test("auth attribution is independent of welcome, counts the first buyer once and nets partial refunds", async () => {
    const t = setup();
    await t.run(async ctx => {
      const session = { userId: USER_ID, productId: PRODUCT_ID, anonymous: false, occurredAt: start };
      await ctx.db.insert("checkoutSessionEvents", { ...session, welcomeExperiment: assignment });
      await ctx.db.insert("checkoutSessionEvents", { ...session, authExperiment });
      await ctx.db.insert("checkoutSessionEvents", { ...session, authExperiment: { ...authExperiment, arm: "chooser" } });
      const payment = { userId: USER_ID, type: "charge", status: "succeeded", occurredAt: start + 1,
        currency: "USD", amount: 4000, dodoPaymentId: "first", rawPayload: { currency: "USD" } } as const;
      await ctx.db.insert("paymentEvents", payment);
      await ctx.db.insert("paymentEvents", { ...payment, dodoPaymentId: "repeat", occurredAt: start + 2 });
      for (const offset of [3, 4]) {
        await ctx.db.insert("paymentEvents", { ...payment, type: "refund", amount: 500,
          rawPayload: { refund_id: "refund", currency: "USD" }, occurredAt: start + offset });
      }
    });
    const query = internal.payments.checkoutSessionLog.checkoutAuthFunnel;
    const page = await t.query(query, { ...range, days: 7 });
    expect(page.signup).toEqual({ hostedCheckout: 1, firstPaid: 1, paidTimingUnknown: 0, netFirstChargeMinor: { USD: 3500 }, netUnknown: 0 });
    expect(page.chooser.hostedCheckout).toBe(0);
    expect((await t.query(query, { ...range, days: 14 })).signup.hostedCheckout).toBe(0);
    expect((await t.query(report, range)).value.firstPaid).toBe(1);
  });

  test.each(["charge", "refund", "dispute"] as const)("does not infer USD from missing %s currency", async (missing) => {
    const t = setup();
    await t.run(async ctx => {
      await ctx.db.insert("checkoutSessionEvents", { userId: USER_ID, productId: PRODUCT_ID, anonymous: false, occurredAt: start, authExperiment });
      const currency = missing === "dispute" ? "EUR" : "USD";
      const payment = { userId: USER_ID, dodoPaymentId: "first", currency, amount: 4000, occurredAt: start + 1 };
      await ctx.db.insert("paymentEvents", { ...payment, type: "charge", status: "succeeded",
        rawPayload: missing === "charge" ? {} : { currency } });
      if (missing !== "charge") {
        await ctx.db.insert("paymentEvents", { ...payment, currency: "USD", rawPayload: {}, occurredAt: start + 2,
          ...(missing === "dispute" ? { type: "charge", status: "dispute_lost" } as const
            : { type: "refund", status: "succeeded", amount: 500 } as const) });
      }
    });
    const { signup } = await t.query(internal.payments.checkoutSessionLog.checkoutAuthFunnel, { ...range, days: 7 });
    expect(signup.netUnknown).toBe(missing === "dispute" ? 0 : 1);
    expect(signup.netFirstChargeMinor).toEqual(missing === "dispute" ? { EUR: 0 } : {});
  });

  test.each([true, undefined, false])("reports a zero-amount refund with is_partial=%s", async (partial) => {
    const t = setup();
    await t.run(async ctx => {
      await ctx.db.insert("checkoutSessionEvents", { userId: USER_ID, productId: PRODUCT_ID, anonymous: false, occurredAt: start, authExperiment });
      const payment = { userId: USER_ID, status: "succeeded", currency: "USD", dodoPaymentId: "first" } as const;
      await ctx.db.insert("paymentEvents", { ...payment, type: "charge", amount: 4000, occurredAt: start + 1, rawPayload: { currency: "USD" } });
      await ctx.db.insert("paymentEvents", { ...payment, type: "refund", amount: 0, occurredAt: start + 2,
        rawPayload: partial === undefined ? { currency: "USD" } : { currency: "USD", is_partial: partial } });
    });
    const { signup } = await t.query(internal.payments.checkoutSessionLog.checkoutAuthFunnel, { ...range, days: 7 });
    expect(signup.firstPaid).toBe(1);
    expect(signup.netUnknown).toBe(partial === false ? 0 : 1);
    expect(signup.netFirstChargeMinor).toEqual(partial === false ? { USD: 0 } : {});
  });

  test("isolates long untagged histories and continues the auth report", async () => {
    const t = setup();
    await t.run(async ctx => {
      const session = { userId: USER_ID, productId: PRODUCT_ID, anonymous: false, occurredAt: start };
      for (let i = 0; i < 100; i++) {
        await ctx.db.insert("checkoutSessionEvents", { ...session, occurredAt: start - 1 });
      }
      await ctx.db.insert("checkoutSessionEvents", { ...session, authExperiment });
      for (let i = 1; i <= 25; i++) {
        await ctx.db.insert("checkoutSessionEvents", { ...session, userId: `other-${i}`, occurredAt: start + i, authExperiment });
      }
    });
    const query = internal.payments.checkoutSessionLog.checkoutAuthFunnel;
    const page = await t.query(query, { ...range, days: 7 });
    expect(page.skippedHistorySessions).toBe(1);
    expect(page.signup.hostedCheckout).toBe(24);
    expect(page.isDone).toBe(false);
    const next = await t.query(query, { ...range, days: 7, cursor: page.continueCursor });
    expect(next.skippedHistorySessions).toBe(0);
    expect(next.signup.hostedCheckout).toBe(1);
    expect(next.isDone).toBe(true);
  });

  test.each(["1", "0"])("honors the buyer's saved analytics choice %s before storing attribution", async (choice) => {
    const t = setup();
    await t.run(async (ctx) => {
      for (const [userId, variant, flag] of [
        [USER_ID, "finance", choice],
        ["another-buyer", "full", "1"],
      ] as const) {
        await ctx.db.insert("userPreferences", {
          userId, variant, data: { "wm-analytics-opt-out": flag },
          schemaVersion: 1, syncVersion: 1, updatedAt: Date.now(),
        });
      }
    });
    vi.mocked(createDodoCheckoutSession).mockResolvedValue(SESSION);
    const result = await t.action(internal.payments.checkout.internalCreateCheckout, {
      userId: USER_ID, productId: PRODUCT_ID, welcomeExperiment: assignment, authExperiment,
    });
    expect(result).toEqual({ checkout_url: SESSION.checkout_url });
    const logged = await rows(t);
    expect(logged).toHaveLength(1);
    expect(logged[0]?.welcomeExperiment).toEqual(choice === "1" ? undefined : assignment);
    expect(logged[0]?.authExperiment).toEqual(choice === "1" ? undefined : authExperiment);
  });

  test.each([assignment, { ...assignment, extra: "private" }])(
    "relay logs only a valid assignment and keeps it out of Dodo", async (welcomeExperiment) => {
      vi.stubEnv("CONVEX_TENANT_RELAY_SECRET", "test-relay");
      try {
        vi.mocked(createDodoCheckoutSession).mockResolvedValue(SESSION);
        const t = setup();
        const response = await t.fetch("/relay/create-checkout", {
          method: "POST",
          headers: { Authorization: "Bearer test-relay", "Content-Type": "application/json" },
          body: JSON.stringify({ userId: USER_ID, productId: PRODUCT_ID, welcomeExperiment, authExperiment }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ checkout_url: SESSION.checkout_url });
        expect((await rows(t))[0]?.welcomeExperiment).toEqual("extra" in welcomeExperiment ? undefined : assignment);
        expect((await rows(t))[0]?.authExperiment).toEqual(authExperiment);
        expect(JSON.stringify(vi.mocked(createDodoCheckoutSession).mock.calls)).not.toMatch(/authExperiment|welcomeExperiment|assignedAt|search/);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  test("deduplicates across tied pages and segments and excludes immature and late sessions", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      const session = { userId: "buyer", productId: PRODUCT_ID, anonymous: false, occurredAt: start, welcomeExperiment: assignment };
      await ctx.db.insert("checkoutSessionEvents", session);
      for (let i = 0; i < 25; i++) {
        await ctx.db.insert("checkoutSessionEvents", {
          ...session, welcomeExperiment: { ...assignment, arm: "control", vw: "wide", channel: "direct" },
        });
      }
      await ctx.db.insert("checkoutSessionEvents", { ...session, userId: "late", occurredAt: start + 7 * day });
      await ctx.db.insert("checkoutSessionEvents", {
        ...session, userId: "young", occurredAt: start + 2 * day,
        welcomeExperiment: { ...assignment, assignedAt: start + day + 1 },
      });
      for (const userId of ["renewal", "boundary"]) {
        await ctx.db.insert("checkoutSessionEvents", { ...session, userId, welcomeExperiment: { ...assignment, arm: "control" } });
      }
      for (const [userId, offset, amount] of [
        ["buyer", -1, 0], ["buyer", 0, 100], ["buyer", 1, 100],
        ["renewal", -1, 100], ["renewal", 1, 100], ["boundary", 7 * day, 100],
      ] as const) {
        await ctx.db.insert("paymentEvents", {
          userId, type: "charge", amount, status: "succeeded", occurredAt: start + offset,
          currency: "USD", dodoPaymentId: userId + offset, rawPayload: {},
        });
      }
    });
    const first = await t.query(report, range);
    expect(first.isDone).toBe(false);
    expect(first.value).toEqual({ hostedCheckout: 1, firstPaid: 1, paidTimingUnknown: 0 });
    expect(first.control.hostedCheckout).toBe(0);
    const last = await t.query(report, { ...range, cursor: first.continueCursor });
    expect(last.isDone).toBe(true);
    expect(last.value.hostedCheckout).toBe(0);
    expect(last.control).toEqual({ hostedCheckout: 2, firstPaid: 0, paidTimingUnknown: 0 });
    const filtered = await t.query(report, { ...range, channel: "direct", vw: "wide" });
    expect(filtered.control.hostedCheckout).toBe(0);
    await expect(t.query(report, { ...range, sinceMs: start - 90 * day })).rejects.toThrow(/retention/);
  });

  test("a failed preference read drops only attribution in the same transaction", async () => {
    const t = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const session = { userId: USER_ID, productId: PRODUCT_ID, anonymous: false, sessionId: "fallback", occurredAt: start };
    const handler = (recordCheckoutSessionCreated as unknown as {
      _handler: (ctx: unknown, args: typeof session & { welcomeExperiment: typeof assignment }) => Promise<void>;
    })._handler;
    await t.run(async ctx => {
      const query = ctx.db.query.bind(ctx.db);
      vi.spyOn(ctx.db, "query").mockImplementation(table => {
        if (table === "userPreferences") throw new Error("preferences unavailable");
        return query(table);
      });
      await handler(ctx, { ...session, welcomeExperiment: assignment });
    });
    const logged = await rows(t);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject(session);
    expect(logged[0].welcomeExperiment).toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[checkout-session-log] attribution skipped: preference read failed");
  });

  test.each(["none", "attempt", "succeeded"] as const)("a queued operational retry recovers matching payment evidence: %s", async (evidence) => {
    const t = setup();
    const session = { userId: USER_ID, productId: PRODUCT_ID, anonymous: false, sessionId: "commit-conflict" };
    const runMutation = vi.fn().mockRejectedValue(new Error("transaction conflict"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const occurredAt = Date.now();
      await t.run(ctx => recordCreatedCheckoutSession(
        { runMutation, scheduler: ctx.scheduler } as unknown as ActionCtx,
        { ...session, authExperiment },
      ));
      expect(runMutation).toHaveBeenCalledTimes(1);
      await t.run(async ctx => {
        const payment = { userId: USER_ID, type: "charge", status: "succeeded", amount: 4000, currency: "USD",
          dodoPaymentId: "first", occurredAt, rawPayload: { checkout_session_id: session.sessionId } } as const;
        await ctx.db.insert("paymentEvents", { ...payment, userId: "other" });
        await ctx.db.insert("paymentEvents", { ...payment, rawPayload: { checkout_session_id: "other" } });
        await ctx.db.insert("paymentEvents", { ...payment, status: "dispute_lost" });
        if (evidence === "succeeded") await ctx.db.insert("paymentEvents", payment);
        if (evidence !== "none") await ctx.db.insert("paymentEvents", { ...payment, status: "failed" });
      });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const logged = await rows(t);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({ ...session, occurredAt });
      expect(logged[0].paymentObserved).toBe(evidence === "none" ? undefined : evidence);
      expect(logged[0].authExperiment).toBeUndefined();
      expect(logged[0].welcomeExperiment).toBeUndefined();
      expect(warn).toHaveBeenCalledWith("[checkout-session-log] attribution skipped: operational retry queued");
    } finally {
      vi.useRealTimers();
    }
  });

  test("a slow checkout skips attribution and still delivers the link", async () => {
    const t = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = Date.now();
    vi.mocked(createDodoCheckoutSession).mockImplementationOnce(async () => {
      vi.spyOn(Date, "now").mockReturnValue(now + 9_000);
      return SESSION;
    });
    const result = await t.action(internal.payments.checkout.internalCreateCheckout, {
      userId: USER_ID, productId: PRODUCT_ID, welcomeExperiment: assignment,
    });
    expect(result).toEqual({ checkout_url: SESSION.checkout_url });
    const logged = await rows(t);
    expect(logged).toHaveLength(1);
    expect(logged[0].welcomeExperiment).toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[checkout-session-log] attribution skipped: checkout budget elapsed");
  });

  test("a delayed webhook resolves only its own payment's uncertain start", async () => {
    const t = setup();
    await t.run(ctx => ctx.db.insert("checkoutSessionEvents", {
      userId: USER_ID, productId: PRODUCT_ID, anonymous: false, occurredAt: start, welcomeExperiment: assignment,
    }));
    const reconcile = (dodoPaymentId: string) => t.mutation(internal.payments.billing.claimStuckPaymentReconciliation, {
      userId: USER_ID, dodoPaymentId, amount: 100, currency: "USD",
      pendingOccurredAt: start - day, observedStatus: "succeeded", rawPayload: {},
    });
    const counts = async () => (await t.query(report, { ...range, asOfMs: Date.now() })).value;
    await reconcile("pay_original");
    expect((await counts()).paidTimingUnknown).toBe(1);
    await t.run(ctx => ctx.db.insert("paymentEvents", {
      userId: USER_ID, type: "charge", amount: 100, status: "succeeded", occurredAt: start + day,
      currency: "USD", dodoPaymentId: "pay_original", rawPayload: {},
    }));
    expect(await counts()).toEqual({ hostedCheckout: 1, firstPaid: 1, paidTimingUnknown: 0 });
    await reconcile("pay_other");
    expect((await counts()).paidTimingUnknown).toBe(1);
  });

  test("irrelevant markers preserve first payment and excessive candidates leave the page readable", async () => {
    const t = setup();
    await t.run(async ctx => {
      await ctx.db.insert("checkoutSessionEvents", {
        userId: USER_ID, productId: PRODUCT_ID, anonymous: false, occurredAt: start, welcomeExperiment: assignment,
      });
      await ctx.db.insert("paymentEvents", {
        userId: USER_ID, dodoPaymentId: "known", type: "charge", amount: 100,
        status: "succeeded", currency: "USD", occurredAt: start + day, rawPayload: {},
      });
    });
    const addMarkers = (relevant: boolean) => t.run(async ctx => {
      for (let i = 0; i < 101; i++) {
        await ctx.db.insert("paymentReconciliationAttempts", {
          userId: USER_ID, dodoPaymentId: `marker_${relevant}_${i}`,
          action: "terminal_reconciled", observedStatus: "succeeded",
          pendingOccurredAt: start - day,
          reconciledAt: relevant ? start + day : range.asOfMs + day,
        });
      }
    });
    await addMarkers(false);
    expect((await t.query(report, range)).value).toMatchObject({ firstPaid: 1, paidTimingUnknown: 0 });
    await addMarkers(true);
    await expect(t.run(ctx => firstPaymentOutcome(ctx, USER_ID, start, start + 7 * day, range.asOfMs)))
      .rejects.toThrow(PaymentHistoryLimitError);
    expect(await t.query(report, range)).toMatchObject({
      isDone: true, value: { hostedCheckout: 1, firstPaid: 0, paidTimingUnknown: 1 },
    });
  });

  test("a webhook tied with reconciliation confirms the first payment only once", async () => {
    const t = setup();
    const assignedAt = start;
    const reconciledAt = assignedAt + day;
    await t.run(async ctx => {
      await ctx.db.insert("checkoutSessionEvents", {
        userId: USER_ID, productId: PRODUCT_ID, anonymous: false, occurredAt: assignedAt,
        welcomeExperiment: { ...assignment, assignedAt },
      });
      await ctx.db.insert("paymentReconciliationAttempts", {
        userId: USER_ID, dodoPaymentId: "pay_tied", action: "terminal_reconciled",
        observedStatus: "succeeded", pendingOccurredAt: assignedAt - day, reconciledAt,
      });
    });
    const insertCharge = () => t.run(ctx => ctx.db.insert("paymentEvents", {
      userId: USER_ID, dodoPaymentId: "pay_tied", type: "charge", amount: 100, status: "succeeded",
      currency: "USD", occurredAt: reconciledAt, rawPayload: {},
    }));
    const counts = async () => (await t.query(report, range)).value;
    await insertCharge();
    expect(await counts()).toEqual({ hostedCheckout: 1, firstPaid: 0, paidTimingUnknown: 1 });
    await insertCharge();
    expect(await counts()).toEqual({ hostedCheckout: 1, firstPaid: 1, paidTimingUnknown: 0 });
  });

  test("separates late reconciliations from known first payments at a fixed as-of time", async () => {
    const t = setup();
    await t.run((ctx) => ctx.db.insert("checkoutSessionEvents", {
      userId: USER_ID, productId: PRODUCT_ID, anonymous: false, occurredAt: start, welcomeExperiment: assignment,
    }));
    await t.mutation(internal.payments.billing.claimStuckPaymentReconciliation, {
      userId: USER_ID, dodoPaymentId: "pay_late", amount: 100, currency: "USD",
      pendingOccurredAt: start + day, observedStatus: "succeeded", rawPayload: {},
    });
    const before = await t.query(report, { ...range, asOfMs: start + 7 * day });
    expect(before.value.paidTimingUnknown).toBe(0);
    const after = await t.query(report, { ...range, asOfMs: Date.now() });
    expect(after.value).toEqual({ hostedCheckout: 1, firstPaid: 0, paidTimingUnknown: 1 });
  });
});
