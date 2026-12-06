import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { internalMutation } from "../_generated/server";
import {
  DUNNING_DAY0_RETRY_MIN_AGE_MS,
  DUNNING_DAY3_AGE_MS,
  DUNNING_DAY6_AGE_MS,
  DUNNING_DAY7_AGE_MS,
  DUNNING_DAY10_AGE_MS,
  DUNNING_DAY14_AGE_MS,
  DUNNING_DAY18_AGE_MS,
  DUNNING_DAY21_AGE_MS,
  DUNNING_DAY25_AGE_MS,
  DUNNING_ENDED_PERIOD_MAX_AGE_MS,
  WINBACK_MIN_AGE_MS,
  WINBACK_MAX_AGE_MS,
  SEND_SPACING_MS,
  resendPacingWaitMs,
  isConvexOccExhaustedError,
  reserveResendSlotWithOccRetry,
  RESEND_SLOT_OCC_MAX_ATTEMPTS,
  buildDunningEmail,
  formatAccessEndDate,
  isHardDeclineErrorCode,
  extractPaymentErrorCode,
} from "../payments/subscriptionEmails";
import { DUNNING_DAY0_WEBHOOK_DELAY_MS } from "../payments/subscriptionHelpers";
import { verifyDunningPortalToken } from "../lib/identitySigning";

const modules = import.meta.glob("../**/*.ts");

const DAY_MS = 86_400_000;

/** The ?t= token in an email's CTA, decoded. */
function ctaPortalToken(html: string): string {
  const match = html.match(/\/api\/customer-portal\?t=([^"&]+)/);
  if (!match) throw new Error("no portal token CTA in email html");
  return decodeURIComponent(match[1]!);
}
const SUB_ID = "sub_dunning_test_1";
const USER_ID = "user_dunning_1";
const EMAIL = "holdout@example.com";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete process.env.RESEND_API_KEY;
  delete process.env.CLERK_SECRET_KEY;
});

function mockResend() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response("{}", { status: 200 }));
}

/** Parse the Resend payloads out of the fetch mock (filters non-Resend calls). */
function resendSends(fetchMock: ReturnType<typeof mockResend>) {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).includes("api.resend.com"))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as {
      to: string[];
      cc?: string[];
      subject: string;
      html: string;
    });
}

async function seedSub(
  t: ReturnType<typeof convexTest>,
  overrides: Partial<{
    dodoSubscriptionId: string;
    userId: string;
    status: "active" | "on_hold" | "cancelled" | "expired";
    onHoldAt: number;
    cancelledAt: number;
    currentPeriodEnd: number;
    updatedAt: number;
    email: string | null;
    planKey: string;
  }> = {},
) {
  await t.run(async (ctx) => {
    await ctx.db.insert("subscriptions", {
      userId: overrides.userId ?? USER_ID,
      dodoSubscriptionId: overrides.dodoSubscriptionId ?? SUB_ID,
      dodoProductId: "pdt_test",
      planKey: overrides.planKey ?? "pro_monthly",
      status: overrides.status ?? "on_hold",
      currentPeriodStart: Date.now() - 20 * DAY_MS,
      currentPeriodEnd: overrides.currentPeriodEnd ?? Date.now() + 10 * DAY_MS,
      ...(overrides.cancelledAt !== undefined ? { cancelledAt: overrides.cancelledAt } : {}),
      ...(overrides.onHoldAt !== undefined ? { onHoldAt: overrides.onHoldAt } : {}),
      rawPayload:
        overrides.email === null
          ? { subscription_id: overrides.dodoSubscriptionId ?? SUB_ID }
          : { subscription_id: overrides.dodoSubscriptionId ?? SUB_ID, customer: { email: overrides.email ?? EMAIL } },
      updatedAt: overrides.updatedAt ?? Date.now() - 1000,
    });
  });
}

async function ledgerRows(t: ReturnType<typeof convexTest>) {
  return t.run(async (ctx) => ctx.db.query("dunningEmails").collect());
}

describe("on_hold webhook → day-0 email", () => {
  test("transition into on_hold sets the anchor and sends day-0 once", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedSub(t, { status: "active", updatedAt: Date.now() - 5000 });

    const eventTs = Date.now();
    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: "wh_hold_1",
      eventType: "subscription.on_hold",
      rawPayload: { data: { subscription_id: SUB_ID, customer: { email: EMAIL } } },
      timestamp: eventTs,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const sub = await t.run(async (ctx) =>
      ctx.db
        .query("subscriptions")
        .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", SUB_ID))
        .unique(),
    );
    expect(sub?.status).toBe("on_hold");
    expect(sub?.onHoldAt).toBe(eventTs);

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual([EMAIL]);
    expect(sends[0]!.subject).toContain("payment failed");
    expect(await ledgerRows(t)).toHaveLength(1);

    // Replay: a second on_hold webhook while already on_hold keeps the
    // anchor and does NOT re-send day-0 (ledger + enteringHold guard).
    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: "wh_hold_2",
      eventType: "subscription.on_hold",
      rawPayload: { data: { subscription_id: SUB_ID } },
      timestamp: eventTs + 60_000,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const sub2 = await t.run(async (ctx) =>
      ctx.db
        .query("subscriptions")
        .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", SUB_ID))
        .unique(),
    );
    expect(sub2?.onHoldAt).toBe(eventTs);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("a day-0 send lost at webhook time is recovered by the next scan, once", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    // The webhook's own send fails at Resend: sendEmail throws before the
    // ledger write and internalActions are not auto-retried.
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 500 }));
    const t = convexTest(schema, modules);
    await seedSub(t, { status: "active", updatedAt: Date.now() - 5000 });

    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: "wh_hold_lost_day0",
      eventType: "subscription.on_hold",
      rawPayload: { data: { subscription_id: SUB_ID, customer: { email: EMAIL } } },
      timestamp: Date.now(),
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect(await ledgerRows(t)).toHaveLength(0);

    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));
    vi.setSystemTime(Date.now() + DUNNING_DAY0_RETRY_MIN_AGE_MS + 60_000);
    const summary = await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    expect(summary.scheduled).toBe(1);
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(2);
    expect(sends[1]!.subject).toContain("payment failed");
    const rows = await ledgerRows(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.step).toBe("dunning_day0");

    const again = await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    expect(again.scheduled).toBe(0);
  });

  test("scan leaves a hold younger than the retry grace to the webhook's own send", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedSub(t, { onHoldAt: Date.now() - DUNNING_DAY0_RETRY_MIN_AGE_MS + 60_000 });

    const summary = await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    expect(summary.scheduled).toBe(0);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)).toHaveLength(0);
  });
});

describe("sendDunningEmail guards", () => {
  test("hold that started after the period already ended still sends day-0", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const now = Date.now();
    const eventTs = now - 2 * 60 * 60 * 1000;
    await seedSub(t, {
      status: "active",
      currentPeriodEnd: now - DAY_MS,
      updatedAt: eventTs - 60_000,
    });

    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: "wh_delayed_expired_hold",
      eventType: "subscription.on_hold",
      rawPayload: { data: { subscription_id: SUB_ID, customer: { email: EMAIL } } },
      timestamp: eventTs,
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: eventTs,
    });
    expect(result).toEqual({ sent: true });

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("restore access");
    expect(sends[0]!.html).toContain("/api/customer-portal?t=");
    expect(await verifyDunningPortalToken(ctaPortalToken(sends[0]!.html), Date.now())).toBe(USER_ID);
    expect(sends[0]!.html).not.toContain("access continues");
    expect(sends[0]!.html).toContain("Paid access has already ended");
    expect(await ledgerRows(t)).toHaveLength(1);
  });

  test("second invocation for the same step+episode is a no-op", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - 4 * DAY_MS;
    await seedSub(t, { onHoldAt: anchor });

    const args = { dodoSubscriptionId: SUB_ID, step: "dunning_day3" as const, episodeAt: anchor };
    const first = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, args);
    expect(first).toEqual({ sent: true });
    const second = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, args);
    expect(second).toEqual({ sent: false, reason: "already_sent" });
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("suppressed recipient is never emailed", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - 4 * DAY_MS;
    await seedSub(t, { onHoldAt: anchor });
    await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: EMAIL,
        reason: "bounce",
        suppressedAt: Date.now(),
      });
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day3",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: false, reason: "suppressed" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("recovered subscription (active again) skips a scheduled dunning send", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const logs: unknown[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args[0]);
    });
    const t = convexTest(schema, modules);
    const anchor = Date.now() - 4 * DAY_MS;
    await seedSub(t, { status: "active", onHoldAt: anchor });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day3",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: false, reason: "recovered" });
    expect(resendSends(fetchMock)).toHaveLength(0);
    const skip = logs
      .filter((line): line is string => typeof line === "string" && line.includes("dunning_skip"))
      .map((line) => JSON.parse(line) as { event: string; reason: string; step: string });
    expect(skip).toEqual([
      expect.objectContaining({
        event: "dunning_skip",
        reason: "recovered",
        step: "dunning_day3",
        dodoSubscriptionId: SUB_ID,
        episodeAt: anchor,
      }),
    ]);
    logSpy.mockRestore();
  });

  test("a newer on_hold episode invalidates sends scheduled for the old one", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const oldAnchor = Date.now() - 40 * DAY_MS;
    const newAnchor = Date.now() - 1 * DAY_MS;
    await seedSub(t, { onHoldAt: newAnchor });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day7",
      episodeAt: oldAnchor,
    });
    expect(result).toEqual({ sent: false, reason: "stale_episode" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("falls back to the customers row when rawPayload has no email", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - 4 * DAY_MS;
    await seedSub(t, { onHoldAt: anchor, email: null });
    await t.run(async (ctx) => {
      await ctx.db.insert("customers", {
        userId: USER_ID,
        dodoCustomerId: "cus_test",
        email: "fallback@example.com",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day3",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: true });
    expect(resendSends(fetchMock)[0]!.to).toEqual(["fallback@example.com"]);
  });
});

describe("runDunningScan windows", () => {
  test("8-day-old hold gets the day-6 reminder only; scan is idempotent across ticks", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedSub(t, { onHoldAt: Date.now() - (DUNNING_DAY6_AGE_MS + 2 * DAY_MS) });

    const summary = await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    expect(summary.scheduled).toBe(1);
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("Reminder");
    expect((await ledgerRows(t)).map((row) => row.step)).toEqual(["dunning_day6"]);

    const again = await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    expect(again.scheduled).toBe(0);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("pre-existing 15-day hold (no onHoldAt) gets ONE catch-up email — the day-14 reminder", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    // Pre-deploy row shape: on_hold with no onHoldAt; updatedAt is the anchor.
    await seedSub(t, { updatedAt: Date.now() - 15 * DAY_MS });

    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("still failing");
    expect((await ledgerRows(t)).map((row) => row.step)).toEqual(["dunning_day14"]);
  });

  test("day-21 final notice fires after day-6 and day-14 were already sent", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - (DUNNING_DAY21_AGE_MS + DAY_MS);
    await seedSub(t, { onHoldAt: anchor, currentPeriodEnd: Date.now() + DAY_MS });
    await t.run(async (ctx) => {
      for (const [step, age] of [["dunning_day6", DUNNING_DAY6_AGE_MS], ["dunning_day14", DUNNING_DAY14_AGE_MS]] as const) {
        await ctx.db.insert("dunningEmails", {
          dodoSubscriptionId: SUB_ID,
          step,
          episodeAt: anchor,
          email: EMAIL,
          sentAt: anchor + age,
        });
      }
    });

    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("Final notice");
    expect(await ledgerRows(t)).toHaveLength(3);
  });

  test("the scan no longer schedules day-3 before day-6 for a new episode", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - (DUNNING_DAY3_AGE_MS + DAY_MS);
    await seedSub(t, { onHoldAt: anchor });
    await t.mutation(internal.payments.subscriptionEmails.recordDunningStepSent, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: anchor,
      email: EMAIL,
    });

    const summary = await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    expect(summary.scheduled).toBe(0);
  });

  test.each([
    ["dunning_day7", DUNNING_DAY7_AGE_MS],
    ["dunning_day25", DUNNING_DAY25_AGE_MS],
  ] as const)(
    "an episode already told 'final notice' under retired %s gets nothing more",
    async (retiredFinalStep, retiredAge) => {
      vi.useFakeTimers();
      process.env.RESEND_API_KEY = "re_test";
      const fetchMock = mockResend();
      const t = convexTest(schema, modules);
      const anchor = Date.now() - (retiredAge + DAY_MS);
      await seedSub(t, { onHoldAt: anchor, currentPeriodEnd: Date.now() + 10 * DAY_MS });
      await t.run(async (ctx) => {
        await ctx.db.insert("dunningEmails", {
          dodoSubscriptionId: SUB_ID,
          step: retiredFinalStep,
          episodeAt: anchor,
          email: EMAIL,
          sentAt: anchor + retiredAge,
        });
      });

      vi.setSystemTime(anchor + DUNNING_DAY14_AGE_MS + 60_000);
      expect((await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {})).scheduled).toBe(0);
      vi.setSystemTime(anchor + DUNNING_DAY21_AGE_MS + 60_000);
      expect((await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {})).scheduled).toBe(0);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(resendSends(fetchMock)).toHaveLength(0);
    },
  );

  test("an episode told 'final notice' on day 7 gets no day-0 retry even when day 0 never sent", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - 5 * DAY_MS;
    await seedSub(t, { onHoldAt: anchor });
    await t.run(async (ctx) => {
      await ctx.db.insert("dunningEmails", {
        dodoSubscriptionId: SUB_ID,
        step: "dunning_day7",
        episodeAt: anchor,
        email: EMAIL,
        sentAt: anchor + DUNNING_DAY7_AGE_MS,
      });
    });

    expect((await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {})).scheduled).toBe(0);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("an in-flight episode that already got retired day-10 skips day-6 and waits for day-14", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - (DUNNING_DAY10_AGE_MS + DAY_MS);
    await seedSub(t, { onHoldAt: anchor, currentPeriodEnd: anchor + 28 * DAY_MS });
    await t.run(async (ctx) => {
      await ctx.db.insert("dunningEmails", {
        dodoSubscriptionId: SUB_ID,
        step: "dunning_day10",
        episodeAt: anchor,
        email: EMAIL,
        sentAt: anchor + DUNNING_DAY10_AGE_MS,
      });
    });

    // At day 11 (between day 6 and day 14), must NOT send day-6 right after day-10.
    expect((await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {})).scheduled).toBe(0);

    // At day 14, resumes forward on the new schedule.
    vi.setSystemTime(anchor + DUNNING_DAY14_AGE_MS + 60_000);
    expect((await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {})).scheduled).toBe(1);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect((await ledgerRows(t)).map((row) => row.step).sort()).toEqual(["dunning_day10", "dunning_day14"]);
  });

  test("an in-flight episode that already got retired day-18 skips day-14 and waits for day-21", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - (DUNNING_DAY18_AGE_MS + DAY_MS);
    await seedSub(t, { onHoldAt: anchor, currentPeriodEnd: anchor + 28 * DAY_MS });
    await t.run(async (ctx) => {
      await ctx.db.insert("dunningEmails", {
        dodoSubscriptionId: SUB_ID,
        step: "dunning_day18",
        episodeAt: anchor,
        email: EMAIL,
        sentAt: anchor + DUNNING_DAY18_AGE_MS,
      });
    });

    // At day 19 (between day 14 and day 21), must NOT send day-14 right after day-18.
    expect((await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {})).scheduled).toBe(0);

    // At day 21, receives final notice ahead of Dodo's day-22.5 final retry.
    vi.setSystemTime(anchor + DUNNING_DAY21_AGE_MS + 60_000);
    expect((await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {})).scheduled).toBe(1);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect(resendSends(fetchMock)[0]!.subject).toContain("Final notice");
    expect((await ledgerRows(t)).map((row) => row.step).sort()).toEqual(["dunning_day18", "dunning_day21"]);
  });

  test("an in-flight episode that only got day-0 and day-3 moves onto the new schedule", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - (DUNNING_DAY6_AGE_MS + DAY_MS);
    await seedSub(t, { onHoldAt: anchor });
    await t.run(async (ctx) => {
      await ctx.db.insert("dunningEmails", {
        dodoSubscriptionId: SUB_ID,
        step: "dunning_day3",
        episodeAt: anchor,
        email: EMAIL,
        sentAt: anchor + DUNNING_DAY3_AGE_MS,
      });
    });

    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect((await ledgerRows(t)).map((row) => row.step).sort()).toEqual(["dunning_day3", "dunning_day6"]);
  });

  test("repeat on_hold webhook does NOT re-open a finished pre-existing episode (PR #4935 F1)", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    // Pre-#4932 row: on_hold for 20 days, no onHoldAt — updatedAt is the anchor.
    const anchor = Date.now() - 20 * DAY_MS;
    await seedSub(t, { updatedAt: anchor });

    // Catch-up scan sends the latest due step for episode `anchor`.
    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)).toHaveLength(1);

    // A Dodo payment-retry failure fires another on_hold webhook. The anchor
    // must FREEZE at the pre-patch updatedAt — falling back to the event
    // timestamp would restart the dunning clock and re-send the sequence.
    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: "wh_repeat_hold",
      eventType: "subscription.on_hold",
      rawPayload: { data: { subscription_id: SUB_ID } },
      timestamp: Date.now(),
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const sub = await t.run(async (ctx) =>
      ctx.db
        .query("subscriptions")
        .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", SUB_ID))
        .unique(),
    );
    expect(sub?.onHoldAt).toBe(anchor);

    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("fresh hold (1 day old) whose day-0 already went out is not emailed by the scan", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - DAY_MS;
    await seedSub(t, { onHoldAt: anchor });
    await t.mutation(internal.payments.subscriptionEmails.recordDunningStepSent, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: anchor,
      email: EMAIL,
    });

    const summary = await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    expect(summary.scheduled).toBe(0);
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("batch scan staggers send START times (first pacing layer, WORLDMONITOR-VH)", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const t = convexTest(schema, modules);
    // 12 distinct subs all past the day-10 window → 12 due sends in one tick.
    // Pre-fix every send was scheduled at runAfter(0), bursting concurrently and
    // tripping Resend's 10 req/s limit (the 11th+ threw a 429 out of sendEmail).
    // Start-staggering spreads the Dodo portal load and the initial Resend load;
    // the hard POST-rate guarantee is reserveResendSlot (see the pacing test).
    const anchor = Date.now() - (DUNNING_DAY10_AGE_MS + DAY_MS);
    const N = 12;
    for (let i = 0; i < N; i++) {
      await seedSub(t, {
        dodoSubscriptionId: `sub_burst_${i}`,
        userId: `user_burst_${i}`,
        email: `burst${i}@example.com`,
        onHoldAt: anchor,
      });
    }

    const summary = await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    expect(summary.scheduled).toBe(N);

    // Pending scheduled sends: their scheduledTime must be staggered by
    // SEND_SPACING_MS, not all identical (the burst bug).
    const scheduledTimes = await t.run(async (ctx) => {
      const jobs = await ctx.db.system.query("_scheduled_functions").collect();
      return jobs
        .filter((j) => j.name.endsWith("sendDunningEmail"))
        .map((j) => j.scheduledTime)
        .sort((a, b) => a - b);
    });
    expect(scheduledTimes).toHaveLength(N);
    // All distinct — pre-fix every send fired at the same instant (Set size 1).
    expect(new Set(scheduledTimes).size).toBe(N);
    // Consecutive starts are exactly SEND_SPACING_MS apart (≤4/s, under 10/s).
    for (let i = 1; i < scheduledTimes.length; i++) {
      expect(scheduledTimes[i]! - scheduledTimes[i - 1]!).toBe(SEND_SPACING_MS);
    }
  });

  test("reserveResendSlot paces actual POSTs >= SEND_SPACING_MS apart, portal-latency-independent (WORLDMONITOR-VH)", async () => {
    // Staggering only spaces send START times; the real Resend POST happens
    // after a variable-latency Dodo portal mint, so start-spacing alone can't
    // bound the POST rate. reserveResendSlot is the hard guarantee: it hands out
    // the instant each send may POST. Asserting those instants are monotonic and
    // exactly SEND_SPACING_MS apart proves the POST rate stays <= 1/SEND_SPACING_MS
    // regardless of portal jitter — no timers/portal mocking needed because the
    // reserved slot IS the POST schedule.
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    const N = 12;
    const slots: number[] = [];
    for (let i = 0; i < N; i++) {
      slots.push(await t.mutation(internal.payments.subscriptionEmails.reserveResendSlot, {}));
    }
    for (let i = 1; i < N; i++) {
      expect(slots[i]! - slots[i - 1]!).toBe(SEND_SPACING_MS);
    }
    // Idle reset: once the reserved window fully elapses, the next slot floors at
    // `now` (no wait toward a stale future cursor), not lastSlot + spacing.
    vi.advanceTimersByTime(N * SEND_SPACING_MS + 10_000);
    const afterIdle = await t.mutation(internal.payments.subscriptionEmails.reserveResendSlot, {});
    expect(afterIdle).toBe(Date.now());
  });

  test("resendPacingWaitMs never clamps a large backlog into a burst (WORLDMONITOR-VH re-review P2)", () => {
    const now = 1_000_000_000_000;
    expect(resendPacingWaitMs(now, now)).toBe(0);
    expect(resendPacingWaitMs(now + SEND_SPACING_MS, now)).toBe(SEND_SPACING_MS);
    // A backlog past ~240 reservations reserves a slot >60s out. A fixed 60s cap
    // (the earlier bug) would flatten every such tail send to a 60s wait so they
    // woke together and re-burst; the wait must equal the FULL distance to the
    // slot. 300 * 250ms = 75s, well past the removed ceiling.
    const bigBacklogMs = 300 * SEND_SPACING_MS;
    expect(bigBacklogMs).toBeGreaterThan(60_000);
    expect(resendPacingWaitMs(now + bigBacklogMs, now)).toBe(bigBacklogMs);
    // Slot already elapsed (clock moved past it): no negative/oversized wait.
    expect(resendPacingWaitMs(now - 5_000, now)).toBe(0);
  });

  test("isConvexOccExhaustedError matches Convex permanent OCC failure text (WORLDMONITOR-17R)", () => {
    const prodShape = new Error(
      'Documents read from or written to the "counters" table changed while this mutation was being run and on every subsequent retry. Another call to this mutation changed the document with ID "doc_test".',
    );
    expect(isConvexOccExhaustedError(prodShape)).toBe(true);
    expect(
      isConvexOccExhaustedError(
        new Error(`Uncaught Error: ${prodShape.message}`),
      ),
    ).toBe(true);
    expect(isConvexOccExhaustedError(new Error("write conflict"))).toBe(false);
    expect(isConvexOccExhaustedError(new Error("Resend 429"))).toBe(false);
  });

  test("reserveResendSlotWithOccRetry retries exhausted OCC then returns the slot (WORLDMONITOR-17R)", async () => {
    const occ = new Error(
      'Documents read from or written to the "counters" table changed while this mutation was being run and on every subsequent retry.',
    );
    let calls = 0;
    const sleeps: number[] = [];
    const slot = await reserveResendSlotWithOccRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw occ;
        return 1_700_000_000_000;
      },
      {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        random: () => 0.5,
      },
    );
    expect(slot).toBe(1_700_000_000_000);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([25, 50]);
  });

  test("reserveResendSlotWithOccRetry does not retry non-OCC failures", async () => {
    let calls = 0;
    await expect(
      reserveResendSlotWithOccRetry(async () => {
        calls += 1;
        throw new Error("Resend 429 rate limited");
      }),
    ).rejects.toThrow(/Resend 429/);
    expect(calls).toBe(1);
  });

  test("reserveResendSlotWithOccRetry rethrows after the attempt ladder is spent", async () => {
    const occ = new Error(
      'Documents read from or written to the "counters" table changed while this mutation was being run and on every subsequent retry.',
    );
    let calls = 0;
    await expect(
      reserveResendSlotWithOccRetry(
        async () => {
          calls += 1;
          throw occ;
        },
        {
          sleep: async () => {},
          maxAttempts: 3,
          random: () => 0,
        },
      ),
    ).rejects.toThrow(/on every subsequent retry/);
    expect(calls).toBe(3);
    expect(calls).toBeLessThanOrEqual(RESEND_SLOT_OCC_MAX_ATTEMPTS);
  });

  test("sendDunningEmail sends and records the ledger after reserveResendSlot exhausts OCC twice (WORLDMONITOR-17S)", async () => {
    // Swap reserveResendSlot in convex-test's module map for a mutation that
    // fails the first two calls with the production OCC text, then delegates
    // to the real handler. The real sendDunningEmail resolves the mutation
    // through this map, so the retry is exercised at the actual call site.
    const occMessage =
      'Documents read from or written to the "counters" table changed while this mutation was being run and on every subsequent retry. Another call to this mutation changed the document with ID "doc_test".';
    let reserveCalls = 0;
    const emailsModulePath = "../payments/subscriptionEmails.ts";
    const flakyModules = {
      ...modules,
      [emailsModulePath]: async () => {
        const actual = (await modules[emailsModulePath]()) as typeof import("../payments/subscriptionEmails");
        const realHandler = (actual.reserveResendSlot as unknown as {
          _handler: (ctx: unknown, args: Record<string, never>) => Promise<number>;
        })._handler;
        return {
          ...actual,
          reserveResendSlot: internalMutation({
            args: {},
            handler: async (ctx, args) => {
              reserveCalls += 1;
              if (reserveCalls <= 2) throw new Error(occMessage);
              return realHandler(ctx, args);
            },
          }),
        };
      },
    };

    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, flakyModules);
    const anchor = Date.now() - 4 * DAY_MS;
    await seedSub(t, { onHoldAt: anchor });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day3",
      episodeAt: anchor,
    });

    expect(result).toEqual({ sent: true });
    expect(reserveCalls).toBe(3);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect(await ledgerRows(t)).toHaveLength(1);
  });
});

describe("winback", () => {
  test("access ended 35 days ago gets exactly one winback", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedSub(t, {
      status: "cancelled",
      cancelledAt: Date.now() - 40 * DAY_MS,
      currentPeriodEnd: Date.now() - (WINBACK_MIN_AGE_MS + 5 * DAY_MS),
    });

    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("access has ended");

    const again = await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    expect(again.scheduled).toBe(0);
  });

  test("broadcast unsubscribe blocks the promotional winback", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedSub(t, {
      status: "cancelled",
      cancelledAt: Date.now() - 40 * DAY_MS,
      currentPeriodEnd: Date.now() - (WINBACK_MIN_AGE_MS + 5 * DAY_MS),
    });
    await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: EMAIL,
        reason: "unsubscribe",
        suppressedAt: Date.now(),
      });
    });

    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test("annual who cancelled months early gets the winback once access lapses (round-2 F3)", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    // Cancelled 8 months ago, but the paid annual period only lapsed 32 days
    // ago. A cancelledAt-keyed window would NEVER select this row (paid-
    // through inside it, outside it afterwards); the access-end window must.
    await seedSub(t, {
      status: "cancelled",
      cancelledAt: Date.now() - 240 * DAY_MS,
      currentPeriodEnd: Date.now() - 32 * DAY_MS,
    });

    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("access has ended");
  });

  test("pending winback for a superseded cancellation episode is dropped (round-2 F1)", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const currentEpisode = Date.now() - 40 * DAY_MS;
    const staleEpisode = Date.now() - 100 * DAY_MS;
    await seedSub(t, {
      status: "cancelled",
      cancelledAt: currentEpisode,
      currentPeriodEnd: Date.now() - 35 * DAY_MS,
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "winback_day30",
      episodeAt: staleEpisode,
    });
    expect(result).toEqual({ sent: false, reason: "stale_episode" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("cancelled-but-paid-through sibling still counts as covered (round-2 F2)", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const cancelledAt = Date.now() - 40 * DAY_MS;
    await seedSub(t, {
      status: "cancelled",
      cancelledAt,
      currentPeriodEnd: Date.now() - 35 * DAY_MS,
    });
    // Sibling annual: cancelled, but paid through for months — the user is
    // still entitled, so "your access has ended" must not go out.
    await seedSub(t, {
      dodoSubscriptionId: "sub_annual_paid_through",
      status: "cancelled",
      cancelledAt: Date.now() - 10 * DAY_MS,
      currentPeriodEnd: Date.now() + 200 * DAY_MS,
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "winback_day30",
      episodeAt: cancelledAt,
    });
    expect(result).toEqual({ sent: false, reason: "resubscribed" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("expired on_hold sibling does not suppress winback", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const cancelledAt = Date.now() - 40 * DAY_MS;
    await seedSub(t, {
      status: "cancelled",
      cancelledAt,
      currentPeriodEnd: Date.now() - 35 * DAY_MS,
    });
    await seedSub(t, {
      dodoSubscriptionId: "sub_expired_hold",
      status: "on_hold",
      currentPeriodEnd: Date.now() - DAY_MS,
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "winback_day30",
      episodeAt: cancelledAt,
    });
    expect(result).toEqual({ sent: true });
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("paid-through on_hold sibling still suppresses winback", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const cancelledAt = Date.now() - 40 * DAY_MS;
    await seedSub(t, {
      status: "cancelled",
      cancelledAt,
      currentPeriodEnd: Date.now() - 35 * DAY_MS,
    });
    await seedSub(t, {
      dodoSubscriptionId: "sub_paid_through_hold",
      status: "on_hold",
      currentPeriodEnd: Date.now() + DAY_MS,
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "winback_day30",
      episodeAt: cancelledAt,
    });
    expect(result).toEqual({ sent: false, reason: "resubscribed" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("still-entitled cancellation (annual paid through) is not winback-emailed", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedSub(t, {
      status: "cancelled",
      cancelledAt: Date.now() - (WINBACK_MIN_AGE_MS + 5 * DAY_MS),
      currentPeriodEnd: Date.now() + 200 * DAY_MS,
    });

    const summary = await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    expect(summary.scheduled).toBe(0);
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("historic cancellation outside the 60-day window is never mass-mailed", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedSub(t, {
      status: "cancelled",
      cancelledAt: Date.now() - (WINBACK_MAX_AGE_MS + 30 * DAY_MS),
      currentPeriodEnd: Date.now() - 90 * DAY_MS,
    });

    const summary = await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    expect(summary.scheduled).toBe(0);
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("repeat cancelled-flavored subscription.updated does NOT re-open the winback (round-4 F1)", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - 40 * DAY_MS;
    await seedSub(t, {
      status: "cancelled",
      cancelledAt: anchor,
      currentPeriodEnd: Date.now() - 35 * DAY_MS,
      updatedAt: anchor,
    });

    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)).toHaveLength(1);

    // Dodo re-sends a cancellation-flavored subscription.updated with NO
    // cancelled_at. The anchor must freeze — rewriting it to the event
    // timestamp re-keys the winback ledger and the one-shot fires again.
    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: "wh_repeat_cancel",
      eventType: "subscription.updated",
      rawPayload: { data: { subscription_id: SUB_ID, status: "cancelled" } },
      timestamp: Date.now(),
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const sub = await t.run(async (ctx) =>
      ctx.db
        .query("subscriptions")
        .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", SUB_ID))
        .unique(),
    );
    expect(sub?.cancelledAt).toBe(anchor);

    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("comped user (compUntil in the future) is not winback-emailed (round-4 F5)", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const cancelledAt = Date.now() - 40 * DAY_MS;
    await seedSub(t, {
      status: "cancelled",
      cancelledAt,
      currentPeriodEnd: Date.now() - 35 * DAY_MS,
    });
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: USER_ID,
        planKey: "pro_monthly",
        features: {
          tier: 1,
          maxDashboards: 10,
          apiAccess: false,
          apiRateLimit: 0,
          prioritySupport: false,
          exportFormats: ["csv", "pdf"],
          mcpAccess: true,
        },
        validUntil: Date.now() - 35 * DAY_MS,
        compUntil: Date.now() + 30 * DAY_MS,
        updatedAt: Date.now() - 35 * DAY_MS,
      });
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "winback_day30",
      episodeAt: cancelledAt,
    });
    expect(result).toEqual({ sent: false, reason: "still_entitled" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("resubscribed user (live sibling sub) is not winback-emailed", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const cancelledAt = Date.now() - (WINBACK_MIN_AGE_MS + 5 * DAY_MS);
    await seedSub(t, {
      status: "cancelled",
      cancelledAt,
      currentPeriodEnd: Date.now() - 5 * DAY_MS,
    });
    await seedSub(t, {
      dodoSubscriptionId: "sub_new_life",
      status: "active",
      currentPeriodEnd: Date.now() + 20 * DAY_MS,
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "winback_day30",
      episodeAt: cancelledAt,
    });
    expect(result).toEqual({ sent: false, reason: "resubscribed" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });
});

describe("failed-renewal hold whose period ended at hold start", () => {
  test("still receives day0, day6, day14 and the day-21 final notice", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const holdAt = Date.now();
    await seedSub(t, {
      status: "active",
      currentPeriodEnd: holdAt - 60_000,
      updatedAt: holdAt - 5_000,
    });

    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: "wh_failed_renewal",
      eventType: "subscription.on_hold",
      rawPayload: { data: { subscription_id: SUB_ID, customer: { email: EMAIL } } },
      timestamp: holdAt,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)[0]!.subject).toContain("restore access");
    expect(resendSends(fetchMock)[0]!.html).toContain("/api/customer-portal?t=");

    vi.setSystemTime(holdAt + DUNNING_DAY6_AGE_MS + 60_000);
    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock).map((s) => s.subject)).toContain(
      "Reminder: update your payment method to restore Pro (Monthly)",
    );

    vi.setSystemTime(holdAt + DUNNING_DAY14_AGE_MS + 60_000);
    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(resendSends(fetchMock)).toHaveLength(3);

    vi.setSystemTime(holdAt + DUNNING_DAY21_AGE_MS + 60_000);
    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const sends = resendSends(fetchMock);
    expect(sends.some((s) => s.subject.includes("Final notice"))).toBe(true);
    for (const send of sends) {
      expect(send.html).not.toContain("Once your paid period ends");
      expect(send.html).not.toContain("access ends with your paid period");
      expect(send.html).not.toContain("access continues");
    }
    expect((await ledgerRows(t)).map((row) => row.step)).toEqual([
      "dunning_day0",
      "dunning_day6",
      "dunning_day14",
      "dunning_day21",
    ]);
  });

  test("production shape: a 28-day unpaid period that starts at the hold still gets every email", async () => {
    // Dodo advances the period to the unpaid month before the hold, so the
    // row starts at the hold and ends one period later (28 days in February).
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const holdAt = Date.now();
    await seedSub(t, { onHoldAt: holdAt, currentPeriodEnd: holdAt + 28 * DAY_MS });
    await t.mutation(internal.payments.subscriptionEmails.recordDunningStepSent, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: holdAt,
      email: EMAIL,
    });

    for (const age of [DUNNING_DAY6_AGE_MS, DUNNING_DAY14_AGE_MS, DUNNING_DAY21_AGE_MS]) {
      // The daily cron can run up to a day after the step falls due.
      vi.setSystemTime(holdAt + age + 23 * 60 * 60 * 1000);
      await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    }
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(3);
    expect(sends[2]!.subject).toContain("Final notice");
  });

  test("comped user whose held period ended is not told access has ended", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const holdAt = Date.now() - 60_000;
    await seedSub(t, { onHoldAt: holdAt, currentPeriodEnd: holdAt - 60_000 });
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: USER_ID,
        planKey: "pro_monthly",
        features: {
          tier: 1,
          maxDashboards: 10,
          apiAccess: false,
          apiRateLimit: 0,
          prioritySupport: false,
          exportFormats: ["csv", "pdf"],
          mcpAccess: true,
        },
        validUntil: holdAt - 60_000,
        compUntil: Date.now() + 30 * DAY_MS,
        updatedAt: holdAt,
      });
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: holdAt,
    });
    expect(result).toEqual({ sent: true });
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.html).not.toContain("Paid access has already ended");
    expect(sends[0]!.html).toContain("access continues until");
  });

  test("ended-period hold skips as resubscribed when another subscription covers the user", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const holdAt = Date.now() - 4 * DAY_MS;
    await seedSub(t, { onHoldAt: holdAt, currentPeriodEnd: holdAt - 60_000 });
    await seedSub(t, {
      dodoSubscriptionId: "sub_resubscribed",
      status: "active",
      currentPeriodEnd: Date.now() + 25 * DAY_MS,
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day3",
      episodeAt: holdAt,
    });
    expect(result).toEqual({ sent: false, reason: "resubscribed" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("period that ended after hold start still skips as not_covering and is logged", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const logs: unknown[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args[0]);
    });
    const t = convexTest(schema, modules);
    const holdAt = Date.now() - 4 * DAY_MS;
    await seedSub(t, {
      onHoldAt: holdAt,
      currentPeriodEnd: Date.now() - DAY_MS,
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day3",
      episodeAt: holdAt,
    });
    expect(result).toEqual({ sent: false, reason: "not_covering" });
    expect(resendSends(fetchMock)).toHaveLength(0);
    const skip = logs
      .filter((line): line is string => typeof line === "string" && line.includes("dunning_skip"))
      .map((line) => JSON.parse(line) as { reason: string });
    expect(skip).toEqual([expect.objectContaining({ event: "dunning_skip", reason: "not_covering" })]);
    logSpy.mockRestore();
  });
});

describe("ended-period hold bounds", () => {
  test("a period ending exactly at hold start is still dunned", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const holdAt = Date.now() - 2 * 60 * 60 * 1000;
    await seedSub(t, { onHoldAt: holdAt, currentPeriodEnd: holdAt });
    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: holdAt,
    });
    expect(result).toEqual({ sent: true });
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("a period ending one ms after hold start skips as not_covering", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const t = convexTest(schema, modules);
    const holdAt = Date.now() - 2 * 60 * 60 * 1000;
    await seedSub(t, { onHoldAt: holdAt, currentPeriodEnd: holdAt + 1 });
    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: holdAt,
    });
    expect(result).toEqual({ sent: false, reason: "not_covering" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("an ended-period hold past the dunning window gets no backlog final notice", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const logs: unknown[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args[0]); });
    const t = convexTest(schema, modules);
    const holdAt = Date.now() - 90 * DAY_MS;
    await seedSub(t, { onHoldAt: holdAt, currentPeriodEnd: holdAt - DAY_MS });

    const scan = await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(scan.scheduled).toBe(0);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);

    const direct = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day7",
      episodeAt: holdAt,
    });
    expect(direct).toEqual({ sent: false, reason: "too_old" });
    const skips = logs
      .filter((line): line is string => typeof line === "string" && line.includes("dunning_skip"))
      .map((line) => JSON.parse(line) as { reason: string; step: string });
    expect(skips).toEqual([expect.objectContaining({ reason: "too_old", step: "dunning_day7" })]);
  });

  test("an ended-period hold inside the window still gets its final notice", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const holdAt = Date.now() - (DUNNING_ENDED_PERIOD_MAX_AGE_MS - DAY_MS);
    await seedSub(t, { onHoldAt: holdAt, currentPeriodEnd: holdAt - DAY_MS });
    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day7",
      episodeAt: holdAt,
    });
    expect(result).toEqual({ sent: true });
    expect(resendSends(fetchMock)[0]!.subject).toContain("Final notice");
  });

  test("a covered hold keeps its final notice regardless of the ended-period window", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const holdAt = Date.now() - 40 * DAY_MS;
    await seedSub(t, { onHoldAt: holdAt, currentPeriodEnd: Date.now() + DAY_MS });
    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day7",
      episodeAt: holdAt,
    });
    expect(result).toEqual({ sent: true });
    expect(resendSends(fetchMock)).toHaveLength(1);
  });
});

describe("portal CTA fallback", () => {
  test("a token signing failure still sends, with the tokenless portal route", async () => {
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const logs: unknown[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args[0]); });
    const savedSecret = process.env.DODO_IDENTITY_SIGNING_SECRET;
    delete process.env.DODO_IDENTITY_SIGNING_SECRET;
    try {
      const t = convexTest(schema, modules);
      const holdAt = Date.now() - 60_000;
      await seedSub(t, { onHoldAt: holdAt });
      const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
        dodoSubscriptionId: SUB_ID,
        step: "dunning_day0",
        episodeAt: holdAt,
      });
      expect(result).toEqual({ sent: true });
      const html = resendSends(fetchMock)[0]!.html;
      expect(html).toContain('href="https://www.worldmonitor.app/api/customer-portal"');
      expect(html).not.toContain("?t=");
      expect(logs.some((line) => typeof line === "string" && line.includes("portal token sign failed"))).toBe(true);
    } finally {
      process.env.DODO_IDENTITY_SIGNING_SECRET = savedSecret;
    }
  });
});

describe("day-0 copy", () => {
  test("ended access does not claim access continues", () => {
    const ended = buildDunningEmail(
      "dunning_day0",
      "Pro (Monthly)",
      "https://www.worldmonitor.app/api/customer-portal",
      Date.now() - DAY_MS,
    );
    expect(ended.subject).toContain("restore access");
    expect(ended.html).toContain("Paid access has already ended");
    expect(ended.html).not.toContain("access continues");
  });

  test("ended access day-3 and day-7 do not promise access until the period ends", () => {
    const ctaUrl = "https://www.worldmonitor.app/api/customer-portal";
    const ended = Date.now() - DAY_MS;
    const day3 = buildDunningEmail("dunning_day3", "Pro (Monthly)", ctaUrl, ended);
    const day7 = buildDunningEmail("dunning_day7", "Pro (Monthly)", ctaUrl, ended);
    expect(day3.subject).toContain("restore");
    expect(day3.html).not.toContain("Once your paid period ends");
    expect(day7.html).not.toContain("access ends with your paid period");
    const covered = Date.now() + 3 * DAY_MS;
    expect(buildDunningEmail("dunning_day3", "Pro (Monthly)", ctaUrl, covered).html)
      .toContain("Once your paid period ends");
    expect(buildDunningEmail("dunning_day7", "Pro (Monthly)", ctaUrl, covered).html)
      .toContain("access ends with your paid period");
  });

  test("day-6 and day-14 are reminders; only day-21 is the final notice", () => {
    const ctaUrl = "https://www.worldmonitor.app/api/customer-portal";
    const covered = Date.now() + 3 * DAY_MS;
    const ended = Date.now() - DAY_MS;
    for (const accessUntil of [covered, ended]) {
      const day6 = buildDunningEmail("dunning_day6", "Pro (Monthly)", ctaUrl, accessUntil);
      const day14 = buildDunningEmail("dunning_day14", "Pro (Monthly)", ctaUrl, accessUntil);
      const day21 = buildDunningEmail("dunning_day21", "Pro (Monthly)", ctaUrl, accessUntil);
      for (const reminder of [day6, day14]) {
        expect(reminder.subject).not.toContain("Final notice");
        expect(reminder.html).not.toContain("last email");
        expect(reminder.html).toContain(ctaUrl);
      }
      expect(day6.subject).not.toBe(day14.subject);
      expect(day21.subject).toContain("Final notice");
      expect(day21.html).toContain("last email");
      expect(day21.html).toContain("for three weeks");
      expect(day21.html).not.toContain("for a week");
    }
    expect(buildDunningEmail("dunning_day6", "Pro (Monthly)", ctaUrl, covered).subject)
      .toContain("access pauses soon");
    expect(buildDunningEmail("dunning_day21", "Pro (Monthly)", ctaUrl, ended).html)
      .not.toContain("access ends with your paid period");
  });

  test("retired day-10, day-18 and day-25 still render cleanly for in-flight sends", () => {
    const ctaUrl = "https://www.worldmonitor.app/api/customer-portal";
    const covered = Date.now() + 3 * DAY_MS;
    const ended = Date.now() - DAY_MS;
    for (const accessUntil of [covered, ended]) {
      const day10 = buildDunningEmail("dunning_day10", "Pro (Monthly)", ctaUrl, accessUntil);
      const day18 = buildDunningEmail("dunning_day18", "Pro (Monthly)", ctaUrl, accessUntil);
      const day25 = buildDunningEmail("dunning_day25", "Pro (Monthly)", ctaUrl, accessUntil);
      expect(day10.subject).not.toContain("Final notice");
      expect(day18.subject).not.toContain("Final notice");
      expect(day25.subject).toContain("Final notice");
      expect(day25.html).toContain("for over three weeks");
    }
  });

  test("comp-covered access after the paid period does not cite the paid period", () => {
    const ctaUrl = "https://www.worldmonitor.app/api/customer-portal";
    const accessUntil = Date.now() + 20 * DAY_MS;
    const paidUntil = Date.now() - DAY_MS;
    const day3 = buildDunningEmail("dunning_day3", "Pro (Monthly)", ctaUrl, accessUntil, paidUntil);
    const day7 = buildDunningEmail("dunning_day7", "Pro (Monthly)", ctaUrl, accessUntil, paidUntil);
    for (const email of [day3, day7]) {
      expect(email.html).not.toContain("paid period");
      expect(email.html).not.toContain("are off");
    }
    expect(day3.html).toContain("Your access continues for now");
    expect(day7.html).toContain("Your access continues for now");
  });

  test("still-covered access keeps the continues wording", () => {
    const covered = buildDunningEmail(
      "dunning_day0",
      "Pro (Monthly)",
      "https://www.worldmonitor.app/api/customer-portal",
      Date.now() + 3 * DAY_MS,
    );
    expect(covered.subject).toContain("access continues");
    expect(covered.html).toContain("access continues until");
  });
});

describe("bounced billing email → login email fallback", () => {
  const TYPO_EMAIL = "seamudon@protonmail.com";
  const LOGIN_EMAIL = "seamusdon@protonmail.com";

  async function seedUser(t: ReturnType<typeof convexTest>, normalizedEmail: string, userId = USER_ID) {
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId,
        email: normalizedEmail,
        normalizedEmail,
        firstSeenAt: Date.now() - 30 * DAY_MS,
        lastSeenAt: Date.now() - DAY_MS,
      });
    });
  }

  test("falls back to non-suppressed users.normalizedEmail when billing email bounced, and notes the bounce", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - 11 * DAY_MS;
    await seedSub(t, { onHoldAt: anchor, email: TYPO_EMAIL });
    await seedUser(t, LOGIN_EMAIL);
    await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: TYPO_EMAIL,
        reason: "bounce",
        suppressedAt: Date.now() - 10 * DAY_MS,
      });
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day10",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: true });

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual([LOGIN_EMAIL]);
    expect(sends[0]!.html).toContain(TYPO_EMAIL);
    expect(sends[0]!.html).toContain("bounced");
    expect(sends[0]!.html).toContain("update your billing email in World Monitor Settings");

    const rows = await ledgerRows(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.email).toBe(LOGIN_EMAIL);
    expect(rows[0]!.step).toBe("dunning_day10");
  });

  test("cancellation_confirm falls back to login email on bounce with a concise bounce note", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const cancelledAt = Date.now() - 60_000;
    await seedSub(t, {
      status: "cancelled",
      cancelledAt,
      currentPeriodEnd: Date.now() + 15 * DAY_MS,
      email: TYPO_EMAIL,
    });
    await seedUser(t, LOGIN_EMAIL);
    await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: TYPO_EMAIL,
        reason: "bounce",
        suppressedAt: Date.now() - DAY_MS,
      });
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "cancellation_confirm",
      episodeAt: cancelledAt,
    });
    expect(result).toEqual({ sent: true });

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual([LOGIN_EMAIL]);
    expect(sends[0]!.html).toContain(TYPO_EMAIL);
    expect(sends[0]!.html).toContain("bounced");
    expect(sends[0]!.html).not.toContain("update your billing email");
  });

  test.each(["complaint", "manual"] as const)(
    "does NOT bypass %s suppression by falling back to login email",
    async (reason) => {
      vi.useFakeTimers();
      process.env.RESEND_API_KEY = "re_test";
      const fetchMock = mockResend();
      const t = convexTest(schema, modules);
      const anchor = Date.now() - 2 * DAY_MS;
      await seedSub(t, { onHoldAt: anchor, email: TYPO_EMAIL });
      await seedUser(t, LOGIN_EMAIL);
      await t.run(async (ctx) => {
        await ctx.db.insert("emailSuppressions", {
          normalizedEmail: TYPO_EMAIL,
          reason,
          suppressedAt: Date.now() - DAY_MS,
        });
      });

      const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
        dodoSubscriptionId: SUB_ID,
        step: "dunning_day0",
        episodeAt: anchor,
      });
      expect(result).toEqual({ sent: false, reason: "suppressed" });
      expect(resendSends(fetchMock)).toHaveLength(0);
    },
  );

  test.each(["complaint", "manual"] as const)(
    "later %s block after a bounce upgrades suppression and stops login-email fallback",
    async (laterReason) => {
      vi.useFakeTimers();
      process.env.RESEND_API_KEY = "re_test";
      const fetchMock = mockResend();
      const t = convexTest(schema, modules);
      const anchor = Date.now() - 2 * DAY_MS;
      await seedSub(t, { onHoldAt: anchor, email: TYPO_EMAIL });
      await seedUser(t, LOGIN_EMAIL);

      await t.mutation(internal.emailSuppressions.suppress, {
        email: TYPO_EMAIL,
        reason: "bounce",
        source: "resend-webhook:email_bounced",
      });
      await t.mutation(internal.emailSuppressions.suppress, {
        email: TYPO_EMAIL,
        reason: laterReason,
        source: `later-${laterReason}`,
      });

      const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
        dodoSubscriptionId: SUB_ID,
        step: "dunning_day0",
        episodeAt: anchor,
      });
      expect(result).toEqual({ sent: false, reason: "suppressed" });
      expect(resendSends(fetchMock)).toHaveLength(0);
    },
  );

  test("marketing winback_day30 never falls back to login email when billing email is suppressed", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const cancelledAt = Date.now() - 35 * DAY_MS;
    await seedSub(t, {
      status: "cancelled",
      cancelledAt,
      currentPeriodEnd: Date.now() - 32 * DAY_MS,
      email: TYPO_EMAIL,
    });
    await seedUser(t, LOGIN_EMAIL);
    await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: TYPO_EMAIL,
        reason: "bounce",
        suppressedAt: Date.now() - 30 * DAY_MS,
      });
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "winback_day30",
      episodeAt: cancelledAt,
    });
    expect(result).toEqual({ sent: false, reason: "suppressed" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("skips when both billing email and login email are suppressed", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - 2 * DAY_MS;
    await seedSub(t, { onHoldAt: anchor, email: TYPO_EMAIL });
    await seedUser(t, LOGIN_EMAIL);
    await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: TYPO_EMAIL,
        reason: "bounce",
        suppressedAt: Date.now() - DAY_MS,
      });
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: LOGIN_EMAIL,
        reason: "complaint",
        suppressedAt: Date.now() - DAY_MS,
      });
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: false, reason: "suppressed" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("skips when bounced billing email matches login email (case-insensitive)", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - 2 * DAY_MS;
    await seedSub(t, { onHoldAt: anchor, email: "User@Example.com" });
    await seedUser(t, "user@example.com");
    await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: "user@example.com",
        reason: "bounce",
        suppressedAt: Date.now() - DAY_MS,
      });
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: false, reason: "suppressed" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("falls back to login email without bounce wording when billing email is absent", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const anchor = Date.now() - 2 * DAY_MS;
    await seedSub(t, { onHoldAt: anchor, email: null });
    await seedUser(t, LOGIN_EMAIL);

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: true });
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual([LOGIN_EMAIL]);
    expect(sends[0]!.html).not.toContain("bounced");
  });

  test("escapes HTML characters in the bounced billing email note", () => {
    const email = buildDunningEmail(
      "dunning_day0",
      "Pro (Monthly)",
      "https://www.worldmonitor.app/api/customer-portal",
      Date.now() + 3 * DAY_MS,
      undefined,
      undefined,
      'bad<script>"@example.com',
    );
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("bad&lt;script&gt;&quot;@example.com");
  });
});

describe("hard-decline detection and copy", () => {
  test("classifies permanent decline codes as hard declines and retryable ones as soft", () => {
    for (const code of [
      "INVALID_ACCOUNT",
      "invalid_account",
      " INCORRECT_NUMBER ",
      "EXPIRED_CARD",
      "LOST_CARD",
      "STOLEN_CARD",
      "TRANSACTION_NOT_ALLOWED",
      "SUBSCRIPTION_NOT_ACTIVE",
      "MANDATE_REQUIRED_SYSTEM",
      "PAYMENT_METHOD_UNSUPPORTED",
    ]) {
      expect(isHardDeclineErrorCode(code)).toBe(true);
    }
    for (const code of [
      "INSUFFICIENT_FUNDS",
      "CARD_DECLINED",
      "CARD_VELOCITY_EXCEEDED",
      "NETWORK_TIMEOUT",
      "NETWORK_ERROR",
      "",
      "   ",
      null,
      undefined,
    ]) {
      expect(isHardDeclineErrorCode(code)).toBe(false);
    }
    expect(extractPaymentErrorCode({ error_code: "INVALID_ACCOUNT" })).toBe("INVALID_ACCOUNT");
    expect(extractPaymentErrorCode({ failure_code: "INCORRECT_NUMBER" })).toBe("INCORRECT_NUMBER");
    expect(extractPaymentErrorCode({ error_code: "" })).toBeNull();
    expect(extractPaymentErrorCode(null)).toBeNull();
  });

  test("hard-decline copy explicitly says automatic retries won't work and asks for a new payment method", () => {
    const ctaUrl = "https://www.worldmonitor.app/api/customer-portal";
    const covered = Date.now() + 3 * DAY_MS;
    const ended = Date.now() - DAY_MS;
    for (const accessUntil of [covered, ended]) {
      for (const step of ["dunning_day0", "dunning_day6", "dunning_day14", "dunning_day21"] as const) {
        const hard = buildDunningEmail(step, "Pro (Monthly)", ctaUrl, accessUntil, undefined, undefined, undefined, true);
        const soft = buildDunningEmail(step, "Pro (Monthly)", ctaUrl, accessUntil, undefined, undefined, undefined, false);
        expect(hard.html).toContain("Add a new payment method");
        expect(hard.html).toMatch(/automatic retries won't (go through|succeed|recover it)/);
        expect(soft.html).toContain("Update payment method");
        expect(soft.html).not.toMatch(/automatic retries won't/);
      }
    }
  });

  test("payment.failed with hard decline before subscription.on_hold sends hard-decline day-0 copy", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const baseTs = Date.now();
    await seedSub(t, { status: "active", updatedAt: baseTs - 5_000 });

    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: "wh_pay_fail_hard_1",
      eventType: "payment.failed",
      rawPayload: {
        data: {
          payment_id: "pay_hard_1",
          subscription_id: SUB_ID,
          total_amount: 3999,
          currency: "USD",
          status: "failed",
          error_code: "INVALID_ACCOUNT",
        },
      },
      timestamp: baseTs - 1_000,
    });

    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: "wh_hold_hard_1",
      eventType: "subscription.on_hold",
      rawPayload: { data: { subscription_id: SUB_ID, customer: { email: EMAIL } } },
      timestamp: baseTs,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("your card was declined");
    expect(sends[0]!.html).toContain("automatic retries won't go through");
    expect(sends[0]!.html).toContain("Add a new payment method");
  });

  test("payment.failed arriving shortly AFTER subscription.on_hold still produces hard-decline day-0 copy", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const baseTs = Date.now();
    await seedSub(t, { status: "active", updatedAt: baseTs - 5_000 });

    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: "wh_hold_before_pay_fail",
      eventType: "subscription.on_hold",
      rawPayload: { data: { subscription_id: SUB_ID, customer: { email: EMAIL } } },
      timestamp: baseTs,
    });

    // Advance less than DUNNING_DAY0_WEBHOOK_DELAY_MS: day-0 hasn't fired yet.
    vi.advanceTimersByTime(Math.floor(DUNNING_DAY0_WEBHOOK_DELAY_MS / 3));

    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: "wh_pay_fail_after_hold",
      eventType: "payment.failed",
      rawPayload: {
        data: {
          payment_id: "pay_hard_2",
          subscription_id: SUB_ID,
          total_amount: 3999,
          currency: "USD",
          status: "failed",
          error_code: "INCORRECT_NUMBER",
        },
      },
      timestamp: baseTs + 2_000,
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("your card was declined");
    expect(sends[0]!.html).toContain("automatic retries won't go through");
  });

  test("soft decline (INSUFFICIENT_FUNDS) keeps standard copy; later card swap updates episode classification", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const holdAt = Date.now();
    await seedSub(t, { status: "on_hold", onHoldAt: holdAt, currentPeriodEnd: holdAt + 28 * DAY_MS });

    // Initial hard decline at hold start
    await t.run(async (ctx) => {
      await ctx.db.insert("paymentEvents", {
        userId: USER_ID,
        dodoPaymentId: "pay_ep_1",
        type: "charge",
        amount: 3999,
        currency: "USD",
        status: "failed",
        dodoSubscriptionId: SUB_ID,
        rawPayload: { error_code: "INVALID_ACCOUNT" },
        occurredAt: holdAt,
      });
    });

    const day0 = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: holdAt,
    });
    expect(day0).toEqual({ sent: true });
    expect(resendSends(fetchMock)[0]!.html).toContain("automatic retries won't go through");

    // User swaps to a new card on day 3 which hits a soft INSUFFICIENT_FUNDS decline.
    await t.run(async (ctx) => {
      await ctx.db.insert("paymentEvents", {
        userId: USER_ID,
        dodoPaymentId: "pay_ep_2",
        type: "charge",
        amount: 3999,
        currency: "USD",
        status: "failed",
        dodoSubscriptionId: SUB_ID,
        rawPayload: { error_code: "INSUFFICIENT_FUNDS" },
        occurredAt: holdAt + 3 * DAY_MS,
      });
    });

    vi.setSystemTime(holdAt + DUNNING_DAY6_AGE_MS + 60_000);
    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(2);
    expect(sends[1]!.html).toContain("Update payment method");
    expect(sends[1]!.html).not.toMatch(/automatic retries won't/);
  });

  test("prior episode or sibling subscription hard decline does not taint a new episode", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const holdAt = Date.now();
    await seedSub(t, { status: "on_hold", onHoldAt: holdAt, currentPeriodEnd: holdAt + 28 * DAY_MS });

    await t.run(async (ctx) => {
      // Old episode hard decline (35 days ago)
      await ctx.db.insert("paymentEvents", {
        userId: USER_ID,
        dodoPaymentId: "pay_old_ep",
        type: "charge",
        amount: 3999,
        currency: "USD",
        status: "failed",
        dodoSubscriptionId: SUB_ID,
        rawPayload: { error_code: "INVALID_ACCOUNT" },
        occurredAt: holdAt - 35 * DAY_MS,
      });
      // Sibling subscription hard decline (same timestamp, different sub ID)
      await ctx.db.insert("paymentEvents", {
        userId: USER_ID,
        dodoPaymentId: "pay_other_sub",
        type: "charge",
        amount: 9999,
        currency: "USD",
        status: "failed",
        dodoSubscriptionId: "sub_other_subscription",
        rawPayload: { error_code: "INCORRECT_NUMBER" },
        occurredAt: holdAt,
      });
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: holdAt,
    });
    expect(result).toEqual({ sent: true });
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("Your World Monitor payment failed");
    expect(sends[0]!.html).not.toMatch(/automatic retries won't/);
  });

  test("queued dunning_day25 keeps the legacy 28-day cutoff while dunning_day21 enforces the 24-day cutoff", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    // 26 days old: past the new 24-day cutoff, still inside the retired 28-day cutoff.
    const holdAt = Date.now() - 26 * DAY_MS;
    await seedSub(t, { onHoldAt: holdAt, currentPeriodEnd: holdAt - DAY_MS });

    const day21 = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day21",
      episodeAt: holdAt,
    });
    expect(day21).toEqual({ sent: false, reason: "too_old" });

    const day25 = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day25",
      episodeAt: holdAt,
    });
    expect(day25).toEqual({ sent: true });
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect(resendSends(fetchMock)[0]!.subject).toContain("Final notice");
  });

  test.each([
    ["dunning_day21", "dunning_day7"],
    ["dunning_day21", "dunning_day25"],
    ["dunning_day25", "dunning_day21"],
  ] as const)(
    "sendDunningEmail skips %s when final notice %s was already recorded",
    async (attemptedStep, recordedFinalStep) => {
      vi.useFakeTimers();
      process.env.RESEND_API_KEY = "re_test";
      const fetchMock = mockResend();
      const t = convexTest(schema, modules);
      const holdAt = Date.now() - 25 * DAY_MS;
      await seedSub(t, { onHoldAt: holdAt, currentPeriodEnd: Date.now() + 5 * DAY_MS });
      await t.run(async (ctx) => {
        await ctx.db.insert("dunningEmails", {
          dodoSubscriptionId: SUB_ID,
          step: recordedFinalStep,
          episodeAt: holdAt,
          email: EMAIL,
          sentAt: Date.now() - 1_000,
        });
      });

      const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
        dodoSubscriptionId: SUB_ID,
        step: attemptedStep,
        episodeAt: holdAt,
      });
      expect(result).toEqual({ sent: false, reason: "already_sent" });
      expect(resendSends(fetchMock)).toHaveLength(0);
    },
  );

  test("day-6 and hard day-0 cite the subscription deadline (paidUntil) when comp coverage extends further", () => {
    const ctaUrl = "https://www.worldmonitor.app/api/customer-portal";
    const graceEnd = Date.now() + 1 * DAY_MS;
    const compEnd = Date.now() + 45 * DAY_MS;
    const graceStr = formatAccessEndDate(graceEnd);
    const compStr = formatAccessEndDate(compEnd);

    const day6Soft = buildDunningEmail("dunning_day6", "Pro (Monthly)", ctaUrl, compEnd, graceEnd, undefined, undefined, false);
    const day6Hard = buildDunningEmail("dunning_day6", "Pro (Monthly)", ctaUrl, compEnd, graceEnd, undefined, undefined, true);
    const day0Hard = buildDunningEmail("dunning_day0", "Pro (Monthly)", ctaUrl, compEnd, graceEnd, undefined, undefined, true);

    for (const email of [day6Soft, day6Hard, day0Hard]) {
      expect(email.html).toContain(graceStr);
      expect(email.html).not.toContain(compStr);
      expect(email.html).toContain("Your access continues for now");
    }
    expect(day6Soft.subject).not.toContain("access pauses soon");
    expect(day6Hard.subject).not.toContain("access pauses soon");
  });
});

describe("dunning dual-recipient CC on billing/login email mismatch", () => {
  const BILLING_EMAIL = "finance@corp.example";
  const LOGIN_EMAIL = "analyst@personal.example";

  async function seedUser(t: ReturnType<typeof convexTest>, normalizedEmail: string, userId = USER_ID) {
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId,
        email: normalizedEmail,
        normalizedEmail,
        firstSeenAt: Date.now() - 30 * DAY_MS,
        lastSeenAt: Date.now() - DAY_MS,
      });
    });
  }

  function mockResendAndClerk(clerkUser: {
    userId?: string;
    email?: string;
    verified?: boolean;
    status?: number;
  } = {}) {
    process.env.CLERK_SECRET_KEY = "sk_test_clerk";
    const uid = clerkUser.userId ?? USER_ID;
    const email = clerkUser.email ?? LOGIN_EMAIL;
    const verified = clerkUser.verified ?? true;
    const clerkStatus = clerkUser.status ?? 200;
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).includes("api.clerk.com/v1/users/")) {
        if (clerkStatus !== 200) return new Response("error", { status: clerkStatus });
        return new Response(
          JSON.stringify({
            id: uid,
            primary_email_address_id: "idn_primary",
            email_addresses: [
              {
                id: "idn_primary",
                email_address: email,
                verification: { status: verified ? "verified" : "unverified" },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    });
  }

  test("CCs the verified Clerk login email on dunning steps when billing and login emails differ", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResendAndClerk({ email: LOGIN_EMAIL, verified: true });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const t = convexTest(schema, modules);
    const anchor = Date.now() - 7 * DAY_MS;
    await seedSub(t, { onHoldAt: anchor, email: BILLING_EMAIL });
    await seedUser(t, LOGIN_EMAIL);

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day6",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: true });

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual([BILLING_EMAIL]);
    expect(sends[0]!.cc).toEqual([LOGIN_EMAIL]);
    expect(sends[0]!.html).not.toContain("bounced");
    expect(logSpy.mock.calls.some((call) => String(call[0]).includes("cc verified login email"))).toBe(true);

    const rows = await ledgerRows(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.email).toBe(BILLING_EMAIL);
  });

  test("does NOT CC an unverified Clerk login email", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResendAndClerk({ email: LOGIN_EMAIL, verified: false });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const t = convexTest(schema, modules);
    const anchor = Date.now() - DAY_MS;
    await seedSub(t, { onHoldAt: anchor, email: BILLING_EMAIL });
    await seedUser(t, LOGIN_EMAIL);

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: true });
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual([BILLING_EMAIL]);
    expect(sends[0]!.cc).toBeUndefined();
    expect(logSpy.mock.calls.some((call) => String(call[0]).includes("cc verified login email"))).toBe(false);
  });

  test("fails closed on CC when Clerk lookup is unavailable, without blocking primary billing dunning", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResendAndClerk({ status: 503 });
    const t = convexTest(schema, modules);
    const anchor = Date.now() - DAY_MS;
    await seedSub(t, { onHoldAt: anchor, email: BILLING_EMAIL });
    await seedUser(t, LOGIN_EMAIL);

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: true });
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual([BILLING_EMAIL]);
    expect(sends[0]!.cc).toBeUndefined();
  });

  test("does not add CC when billing and verified Clerk login emails match case-insensitively", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResendAndClerk({ email: "finance@corp.example", verified: true });
    const t = convexTest(schema, modules);
    const anchor = Date.now() - DAY_MS;
    await seedSub(t, { onHoldAt: anchor, email: "Finance@Corp.Example" });
    await seedUser(t, "finance@corp.example");

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: true });

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual(["Finance@Corp.Example"]);
    expect(sends[0]!.cc).toBeUndefined();
  });

  test("still CCs the live verified Clerk login email when the stored users mirror is stale and matches billingEmail", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResendAndClerk({ email: LOGIN_EMAIL, verified: true });
    const t = convexTest(schema, modules);
    const anchor = Date.now() - DAY_MS;
    await seedSub(t, { onHoldAt: anchor, email: BILLING_EMAIL });
    // Stored mirror still holds the old billing email, while Clerk primary moved.
    await seedUser(t, BILLING_EMAIL);

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: true });

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual([BILLING_EMAIL]);
    expect(sends[0]!.cc).toEqual([LOGIN_EMAIL]);
  });

  test.each(["bounce", "complaint", "manual"] as const)(
    "omits CC and does not log CC delivery when verified login email is transactionally suppressed (%s)",
    async (reason) => {
      vi.useFakeTimers();
      process.env.RESEND_API_KEY = "re_test";
      const fetchMock = mockResendAndClerk({ email: LOGIN_EMAIL, verified: true });
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const t = convexTest(schema, modules);
      const anchor = Date.now() - DAY_MS;
      await seedSub(t, { onHoldAt: anchor, email: BILLING_EMAIL });
      await seedUser(t, LOGIN_EMAIL);
      await t.run(async (ctx) => {
        await ctx.db.insert("emailSuppressions", {
          normalizedEmail: LOGIN_EMAIL,
          reason,
          suppressedAt: Date.now() - DAY_MS,
        });
      });

      const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
        dodoSubscriptionId: SUB_ID,
        step: "dunning_day0",
        episodeAt: anchor,
      });
      expect(result).toEqual({ sent: true });
      const sends = resendSends(fetchMock);
      expect(sends).toHaveLength(1);
      expect(sends[0]!.to).toEqual([BILLING_EMAIL]);
      expect(sends[0]!.cc).toBeUndefined();
      expect(logSpy.mock.calls.some((call) => String(call[0]).includes("cc verified login email"))).toBe(false);
    },
  );

  test("still CCs verified login email when login email only has a marketing broadcast unsubscribe", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResendAndClerk({ email: LOGIN_EMAIL, verified: true });
    const t = convexTest(schema, modules);
    const anchor = Date.now() - DAY_MS;
    await seedSub(t, { onHoldAt: anchor, email: BILLING_EMAIL });
    await seedUser(t, LOGIN_EMAIL);
    await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: LOGIN_EMAIL,
        reason: "unsubscribe",
        suppressedAt: Date.now() - DAY_MS,
      });
    });

    const result = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "dunning_day0",
      episodeAt: anchor,
    });
    expect(result).toEqual({ sent: true });
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual([BILLING_EMAIL]);
    expect(sends[0]!.cc).toEqual([LOGIN_EMAIL]);
  });

  test("does NOT CC login email on winback_day30", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResendAndClerk({ email: LOGIN_EMAIL, verified: true });
    const t = convexTest(schema, modules);
    const cancelledAt = Date.now() - 35 * DAY_MS;
    await seedSub(t, {
      status: "cancelled",
      cancelledAt,
      currentPeriodEnd: Date.now() - 32 * DAY_MS,
      email: BILLING_EMAIL,
    });
    await seedUser(t, LOGIN_EMAIL);

    const winback = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "winback_day30",
      episodeAt: cancelledAt,
    });
    expect(winback).toEqual({ sent: true });
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual([BILLING_EMAIL]);
    expect(sends[0]!.cc).toBeUndefined();
  });

  test("does NOT CC login email on cancellation_confirm", async () => {
    vi.useFakeTimers();
    process.env.RESEND_API_KEY = "re_test";
    const fetchMock = mockResendAndClerk({ email: LOGIN_EMAIL, verified: true });
    const t = convexTest(schema, modules);
    const cancelledAt = Date.now() - 60_000;
    await seedSub(t, {
      status: "cancelled",
      cancelledAt,
      currentPeriodEnd: Date.now() + 15 * DAY_MS,
      email: BILLING_EMAIL,
    });
    await seedUser(t, LOGIN_EMAIL);

    const confirm = await t.action(internal.payments.subscriptionEmails.sendDunningEmail, {
      dodoSubscriptionId: SUB_ID,
      step: "cancellation_confirm",
      episodeAt: cancelledAt,
    });
    expect(confirm).toEqual({ sent: true });
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual([BILLING_EMAIL]);
    expect(sends[0]!.cc).toBeUndefined();
  });
});
