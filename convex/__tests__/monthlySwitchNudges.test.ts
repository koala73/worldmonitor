/**
 * Pro Monthly → Pro Yearly switch nudges (#12150): eligibility, timing
 * windows, idempotency, exclusions, and the rendered copy.
 *
 * The scan walks active subscriptions and claims each stage in the
 * transaction that schedules it; the send action re-checks live state and
 * posts through the shared Resend helper. Prices always come from
 * PRODUCT_CATALOG, so #12146's repricing needs no change here.
 */
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import {
  CLAIM_LEASE_MS,
  CLAIM_RETRY_MAX_AGE_MS,
  DAY14_MIN_AGE_MS,
  DAY25_MIN_AGE_MS,
  MONTHLY_SWITCH_NUDGE_ENABLED_ENV,
  NUDGE_MAX_AGE_MS,
  monthlySwitchNudgeUrl,
  stageForAge,
} from "../payments/monthlySwitchNudges";
import {
  buildMonthlySwitchNudgeEmail,
  formatUsd,
  switchNudgeFigures,
} from "../payments/monthlySwitchNudgeCopy";

const modules = import.meta.glob("../**/*.ts");

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
// After the Black Friday offer window, so list prices apply.
const T0 = Date.UTC(2027, 0, 12, 10, 0, 0);

const USER_ID = "user_switch_nudge_1";
const EMAIL = "monthly-buyer@example.com";
const SUB_ID = "sub_switch_nudge_1";
const PRO_MONTHLY = PRODUCT_CATALOG.pro_monthly!.dodoProductId!;
const PRO_ANNUAL = PRODUCT_CATALOG.pro_annual!.dodoProductId!;

type T = ReturnType<typeof convexTest>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("EMAIL_UNSUBSCRIBE_SECRET", "unsubscribe-secret-for-tests-0123456789");
  vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
  vi.stubEnv(MONTHLY_SWITCH_NUDGE_ENABLED_ENV, "true");
  // A test that forgets its Resend mock must not reach the network.
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unmocked fetch in test"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function mockResend() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(JSON.stringify({ id: "email_1" }), { status: 200 }));
}

type Send = {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text?: string;
  headers?: Record<string, string>;
  tags?: Array<{ name: string; value: string }>;
  idempotencyKey: string | undefined;
  rawBody: string;
};

function resendSends(fetchMock: ReturnType<typeof mockResend>): Send[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).includes("api.resend.com"))
    .map(([, init]) => ({
      ...(JSON.parse(String((init as RequestInit).body)) as Omit<Send, "idempotencyKey" | "rawBody">),
      idempotencyKey: ((init as RequestInit).headers as Record<string, string>)["Idempotency-Key"],
      rawBody: String((init as RequestInit).body),
    }));
}

async function seedUser(
  t: T,
  overrides: Partial<{ userId: string; email: string | null }> = {},
): Promise<void> {
  const email = overrides.email === undefined ? EMAIL : overrides.email;
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: overrides.userId ?? USER_ID,
      ...(email ? { email, normalizedEmail: email.toLowerCase() } : {}),
      firstSeenAt: Date.now() - 30 * DAY_MS,
      lastSeenAt: Date.now(),
    });
  });
}

type SubOverrides = Partial<{
  userId: string;
  dodoSubscriptionId: string;
  planKey: string;
  dodoProductId: string;
  status: string;
  currentPeriodStart: number;
  currentPeriodEnd: number;
  cancelScheduledAt: number;
  rawPayload: Record<string, unknown>;
}>;

async function seedSubscription(t: T, overrides: SubOverrides = {}): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("subscriptions", {
      userId: overrides.userId ?? USER_ID,
      dodoSubscriptionId: overrides.dodoSubscriptionId ?? SUB_ID,
      dodoProductId: overrides.dodoProductId ?? PRO_MONTHLY,
      planKey: overrides.planKey ?? "pro_monthly",
      status: (overrides.status ?? "active") as "active",
      currentPeriodStart: overrides.currentPeriodStart ?? Date.now() - 14 * DAY_MS,
      currentPeriodEnd: overrides.currentPeriodEnd ?? Date.now() + 16 * DAY_MS,
      ...(overrides.cancelScheduledAt !== undefined ? { cancelScheduledAt: overrides.cancelScheduledAt } : {}),
      rawPayload: overrides.rawPayload ?? {},
      updatedAt: Date.now(),
    });
  });
}

type PaymentOverrides = Partial<{
  userId: string;
  dodoSubscriptionId: string;
  dodoPaymentId: string;
  status: string;
  amount: number;
  occurredAt: number;
}>;

async function seedPayment(t: T, overrides: PaymentOverrides = {}): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("paymentEvents", {
      userId: overrides.userId ?? USER_ID,
      dodoPaymentId: overrides.dodoPaymentId ?? "pay_switch_1",
      type: "charge",
      amount: overrides.amount ?? PRODUCT_CATALOG.pro_monthly!.priceCents!,
      currency: "USD",
      status: (overrides.status ?? "succeeded") as "succeeded",
      dodoSubscriptionId: overrides.dodoSubscriptionId ?? SUB_ID,
      rawPayload: {},
      occurredAt: overrides.occurredAt ?? Date.now() - 14 * DAY_MS,
    });
  });
}

/** An eligible subscriber whose first paid charge was `chargeAgeMs` ago. */
async function seedMonthlySubscriber(t: T, chargeAgeMs = DAY14_MIN_AGE_MS): Promise<void> {
  await seedUser(t);
  await seedSubscription(t, {
    currentPeriodStart: Date.now() - chargeAgeMs,
    currentPeriodEnd: Date.now() - chargeAgeMs + 30 * DAY_MS,
  });
  await seedPayment(t, { occurredAt: Date.now() - chargeAgeMs });
}

async function runScan(t: T) {
  const result = await t.action(internal.payments.monthlySwitchNudges.runMonthlySwitchNudgeScan, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  return result;
}

function ledgerRows(t: T) {
  return t.run(async (ctx) => ctx.db.query("monthlySwitchNudgeEmails").collect());
}

describe("the timing windows", () => {
  test("stageForAge opens day14 at 14 days, moves to day25 at 25, and closes at 35", () => {
    expect(stageForAge(DAY14_MIN_AGE_MS - 1)).toBeNull();
    expect(stageForAge(DAY14_MIN_AGE_MS)).toBe("day14");
    expect(stageForAge(DAY25_MIN_AGE_MS - 1)).toBe("day14");
    expect(stageForAge(DAY25_MIN_AGE_MS)).toBe("day25");
    expect(stageForAge(NUDGE_MAX_AGE_MS - 1)).toBe("day25");
    expect(stageForAge(NUDGE_MAX_AGE_MS)).toBeNull();
  });

  test("no email before day 14; the day-14 email at 14 days", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t, DAY14_MIN_AGE_MS - DAY_MS);

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);

    vi.setSystemTime(Date.now() + DAY_MS);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect((await ledgerRows(t))[0]).toMatchObject({ stage: "day14", status: "sent" });
  });

  test("at 25 days only the day-25 email goes, and nothing after 35", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t, DAY25_MIN_AGE_MS);

    await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.html).toContain("utm_content=day25");
    expect((await ledgerRows(t)).map((row) => row.stage)).toEqual(["day25"]);

    vi.setSystemTime(Date.now() + (NUDGE_MAX_AGE_MS - DAY25_MIN_AGE_MS) + HOUR_MS);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("the first SUCCEEDED charge of THIS subscription starts the clock", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    await seedSubscription(t);
    // An older subscription's charge, and this one's failed attempt, are not it.
    await seedPayment(t, {
      dodoSubscriptionId: "sub_older",
      dodoPaymentId: "pay_older",
      occurredAt: Date.now() - 60 * DAY_MS,
    });
    await seedPayment(t, {
      dodoPaymentId: "pay_failed",
      status: "failed",
      occurredAt: Date.now() - 20 * DAY_MS,
    });
    await seedPayment(t, { occurredAt: Date.now() - DAY14_MIN_AGE_MS });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });
});

describe("idempotency", () => {
  test("each stage is sent at most once per subscription", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t);

    await runScan(t);
    await runScan(t);
    vi.setSystemTime(Date.now() + HOUR_MS);
    await runScan(t);

    expect(resendSends(fetchMock)).toHaveLength(1);
    const rows = await ledgerRows(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ dodoSubscriptionId: SUB_ID, stage: "day14", status: "sent" });
  });

  test("day-14 and day-25 are separate stages, each once", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t);

    await runScan(t);
    vi.setSystemTime(Date.now() + (DAY25_MIN_AGE_MS - DAY14_MIN_AGE_MS) + HOUR_MS);
    await runScan(t);
    await runScan(t);

    expect(resendSends(fetchMock)).toHaveLength(2);
    expect((await ledgerRows(t)).map((row) => row.stage).sort()).toEqual(["day14", "day25"]);
  });

  test("the feature flag off sends nothing and writes nothing", async () => {
    vi.stubEnv(MONTHLY_SWITCH_NUDGE_ENABLED_ENV, undefined);
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t);

    expect(await runScan(t)).toMatchObject({ enabled: false });
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test("an unsettled claim is retried after the lease, with the same idempotency key", async () => {
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t);
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => new Response("boom", { status: 500 }))
      .mockImplementation(async () => new Response(JSON.stringify({ id: "email_2" }), { status: 200 }));
    // convex-test logs a failed scheduled function instead of rethrowing it.
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runScan(t);
    expect(await ledgerRows(t)).toMatchObject([{ stage: "day14", status: "claimed" }]);
    // The failed attempt still reached Resend (and was rejected).
    const attemptsAfterFailure = resendSends(fetchMock as ReturnType<typeof mockResend>).length;

    // Inside the lease: nothing is re-sent.
    vi.setSystemTime(Date.now() + 15 * MINUTE_MS);
    await runScan(t);
    expect(resendSends(fetchMock as ReturnType<typeof mockResend>)).toHaveLength(attemptsAfterFailure);

    vi.setSystemTime(Date.now() + CLAIM_LEASE_MS);
    await runScan(t);
    const sends = resendSends(fetchMock as ReturnType<typeof mockResend>);
    expect(sends).toHaveLength(attemptsAfterFailure + 1);
    expect(sends[1]!.idempotencyKey).toBe(sends[0]!.idempotencyKey);
    expect(await ledgerRows(t)).toMatchObject([{ stage: "day14", status: "sent" }]);
  });

  test("a claim past its retry window is abandoned and never sent", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("monthlySwitchNudgeEmails", {
        dodoSubscriptionId: SUB_ID,
        userId: USER_ID,
        stage: "day14",
        status: "claimed",
        claimedAt: Date.now() - CLAIM_RETRY_MAX_AGE_MS - MINUTE_MS,
        attemptAt: Date.now() - CLAIM_RETRY_MAX_AGE_MS - MINUTE_MS,
        email: EMAIL,
      });
    });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toMatchObject([{ stage: "day14", status: "abandoned" }]);
  });
});

describe("who is excluded", () => {
  test("a $0 comped subscription", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    await seedSubscription(t);
    await seedPayment(t, { amount: 0 });

    expect(await runScan(t)).toMatchObject({ skipped: { comped: 1 } });
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test("a comp floor on the entitlement", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: USER_ID,
        planKey: "free",
        features: PRODUCT_CATALOG.free!.features,
        validUntil: 0,
        compUntil: Date.now() + 5 * DAY_MS,
        updatedAt: Date.now(),
      });
    });

    expect(await runScan(t)).toMatchObject({ skipped: { comped: 1 } });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("the MCP-only $14.99 Pro is not nudged", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    await seedSubscription(t, {
      planKey: "pro_monthly_mcp",
      dodoProductId: PRODUCT_CATALOG.pro_monthly_mcp!.dodoProductId!,
    });
    await seedPayment(t, { occurredAt: Date.now() - DAY14_MIN_AGE_MS });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test("a scheduled cancellation, in the payload or only as the stamp", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    for (const [index, extra] of [
      { rawPayload: { cancel_at_next_billing_date: true } },
      { cancelScheduledAt: Date.now() - HOUR_MS },
    ].entries()) {
      const userId = `${USER_ID}_${index}`;
      await seedUser(t, { userId, email: `c${index}@example.com` });
      await seedSubscription(t, { userId, dodoSubscriptionId: `${SUB_ID}_${index}`, ...extra });
      await seedPayment(t, {
        userId,
        dodoSubscriptionId: `${SUB_ID}_${index}`,
        occurredAt: Date.now() - DAY14_MIN_AGE_MS,
      });
    }

    expect(await runScan(t)).toMatchObject({ skipped: { cancel_scheduled: 2 } });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("an on-hold sibling subscription", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t);
    await seedSubscription(t, {
      dodoSubscriptionId: "sub_other_hold",
      status: "on_hold",
      currentPeriodEnd: Date.now() - DAY_MS,
    });

    expect(await runScan(t)).toMatchObject({ skipped: { on_hold: 1 } });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("an account already holding Pro Yearly", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t);
    await seedSubscription(t, {
      dodoSubscriptionId: "sub_annual",
      planKey: "pro_annual",
      dodoProductId: PRO_ANNUAL,
      currentPeriodEnd: Date.now() + 300 * DAY_MS,
    });

    expect(await runScan(t)).toMatchObject({ skipped: { already_switched: 1 } });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("a suppressed address", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: EMAIL,
        reason: "unsubscribe",
        suppressedAt: Date.now(),
      });
    });

    expect(await runScan(t)).toMatchObject({ skipped: { suppressed: 1 } });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("an account being deleted", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("accountDeletions", {
        userId: USER_ID,
        userIdHash: "hash",
        source: "self",
        status: "pending",
        step: "personal",
        startedAt: Date.now(),
        updatedAt: Date.now(),
      });
    });

    expect(await runScan(t)).toMatchObject({ skipped: { account_deleting: 1 } });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("a subscription with no succeeded charge", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    await seedSubscription(t);

    expect(await runScan(t)).toMatchObject({ skipped: { no_first_charge: 1 } });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("an address suppressed after the claim still gets nothing", async () => {
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t);
    const fetchMock = mockResend();

    await t.action(internal.payments.monthlySwitchNudges.runMonthlySwitchNudgeScan, {});
    await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: EMAIL,
        reason: "complaint",
        suppressedAt: Date.now(),
      });
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toMatchObject([{ status: "claimed" }]);
  });
});

describe("the email", () => {
  const build = (stage: "day14" | "day25", monthly: number, annual: number) =>
    buildMonthlySwitchNudgeEmail({
      stage,
      monthlyPriceCents: monthly,
      annualPriceCents: annual,
      ctaUrl: monthlySwitchNudgeUrl(stage),
      unsubscribeUrl: "https://example.convex.site/email/unsubscribe?t=token",
    });

  test("shows the exact math from the prices it is given, never a stale literal", () => {
    const repriced = build("day14", 3_999, 23_900);
    expect(repriced.html).toContain("$39.99/mo");
    expect(repriced.html).toContain("$239.00/yr");
    expect(repriced.html).toContain("about $19.92/mo");
    expect(repriced.html).toContain("save 50%");
    expect(repriced.html).not.toContain("$359.99");
    expect(repriced.subject).toContain("50%");
    expect(repriced.text).toContain("$239.00/yr");

    const current = build("day14", 3_999, 35_999);
    expect(current.html).toContain("$359.99/yr");
    expect(current.html).toContain("save 25%");
    expect(current.html).not.toContain("save 50%");
  });

  test("the two stages read differently, and the CTA is the Settings deep link", () => {
    const day14 = build("day14", 3_999, 23_900);
    const day25 = build("day25", 3_999, 23_900);
    expect(day14.subject).not.toBe(day25.subject);
    const href = new URL(monthlySwitchNudgeUrl("day25"));
    expect(href.pathname).toBe("/dashboard");
    expect(href.searchParams.get("settings")).toBe("account");
    expect(href.searchParams.get("utm_source")).toBe("email");
    expect(href.searchParams.get("utm_medium")).toBe("lifecycle");
    expect(href.searchParams.get("utm_campaign")).toBe("monthly-to-annual-switch");
    expect(href.searchParams.get("utm_content")).toBe("day25");
    expect(day25.html).toContain("utm_content=day25");
  });

  test("figures clamp at zero when yearly is not cheaper", () => {
    expect(switchNudgeFigures(3_999, 47_988)).toEqual({
      monthlyYearCents: 47_988,
      annualPerMonthCents: 3_999,
      savingCents: 0,
      savingPercent: 0,
    });
    expect(formatUsd(23_900)).toBe("$239.00");
  });

  test("a send quotes the live catalog and carries the one-click unsubscribe", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedMonthlySubscriber(t);

    await runScan(t);
    const send = resendSends(fetchMock)[0]!;
    expect(send.from).toContain("news@worldmonitor.app");
    expect(send.to).toEqual([EMAIL]);
    expect(send.html).toContain(`${formatUsd(PRODUCT_CATALOG.pro_annual!.priceCents!)}/yr`);
    expect(send.html).toContain(`${formatUsd(PRODUCT_CATALOG.pro_monthly!.priceCents!)}/mo`);
    expect(send.headers?.["List-Unsubscribe"]).toMatch(/^<https:\/\/example\.convex\.site\/email\/unsubscribe\?t=/);
    expect(send.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(send.tags).toEqual([
      { name: "wm_uid", value: USER_ID },
      { name: "wm_kind", value: "lifecycle" },
      { name: "wm_step", value: "day14" },
    ]);
    expect(send.idempotencyKey).toBe(`monthly-switch-nudge/${SUB_ID}/day14`);
  });
});
