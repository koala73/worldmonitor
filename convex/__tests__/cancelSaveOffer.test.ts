/**
 * Cancel save offer (payments/cancelSaveOffer.ts and the "pro_annual_save"
 * plan change in payments/billing.ts): who is offered, the one email, and the
 * two-step accept (change the plan, then withdraw the cancellation) with its
 * failure paths.
 *
 * The clock is pinned to a fixed date after the Black Friday promotion, so the
 * "no offer while a public promotion runs" gate is open and the suite keeps
 * working once ACTIVE_PROMO is retired. One case moves it inside the promotion
 * while one is configured.
 */
import { convexTest } from "convex-test";
import { APIError } from "dodopayments";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import { CANCEL_SAVE_OFFER_CODE_ENV, CANCEL_SAVE_OFFER_DISABLED_ENV, CANCEL_SAVE_OFFER_PRICE_CENTS } from "../lib/cancelSaveOfferConfig";
import {
  CANCEL_SAVE_OFFER_CLAIM_MAX_AGE_MS,
  CANCEL_SAVE_OFFER_UNCANCEL_GIVE_UP_MS,
  CANCEL_SAVE_OFFER_UNCANCEL_STUCK_MS,
  SAVE_OFFER_UNCANCEL_FAST_WINDOW_MS,
  SAVE_OFFER_UNCANCEL_FOLLOW_UP_MS,
} from "../payments/cancelSaveOffer";
import { selectPlanChangeCandidate } from "../payments/billing";
import { readEngagementTags } from "../emailEngagement";
import { setResendRetrySleepForTests } from "../lib/resendEmail";
import schema from "../schema";
import { ACTIVE_PROMO } from "../../shared/promo-campaign";

const { previewChangePlan, changePlan, retrieve, update } = vi.hoisted(() => ({
  previewChangePlan: vi.fn(),
  changePlan: vi.fn(),
  retrieve: vi.fn(),
  update: vi.fn(),
}));
vi.mock("dodopayments", async (importOriginal) => ({
  ...await importOriginal<typeof import("dodopayments")>(),
  DodoPayments: class {
    subscriptions = { previewChangePlan, changePlan, retrieve, update };
  },
}));

const modules = import.meta.glob("../**/*.ts");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
// 2026-12-10 12:00 UTC: after the Black Friday promotion (ends 2026-12-04).
const T0 = Date.UTC(2026, 11, 10, 12);
const USER_ID = "user_save_offer";
const IDENTITY = { subject: USER_ID, tokenIdentifier: `clerk|${USER_ID}` };
const EMAIL = "saver@example.com";
const SUB = "sub_save_1";
const CODE = "SAVE199TEST";
const PRO_MONTHLY = PRODUCT_CATALOG.pro_monthly!.dodoProductId!;
const PRO_ANNUAL = PRODUCT_CATALOG.pro_annual!.dodoProductId!;
const LIST_CENTS = PRODUCT_CATALOG.pro_annual!.priceCents!;
const PERIOD_END = T0 + 20 * DAY_MS;

type T = ReturnType<typeof convexTest>;

beforeEach(() => {
  // Every timer, so functions the code schedules never run after a test ends.
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubEnv("DODO_API_KEY", "test-key");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("EMAIL_UNSUBSCRIBE_SECRET", "unsubscribe-secret-for-tests-0123456789");
  vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
  vi.stubEnv(CANCEL_SAVE_OFFER_CODE_ENV, CODE);
  vi.stubEnv(CANCEL_SAVE_OFFER_DISABLED_ENV, undefined);
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unmocked fetch in test"));
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  for (const fn of [previewChangePlan, changePlan, retrieve, update]) fn.mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function mockResend() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(JSON.stringify({ id: "email_1" }), { status: 200 }));
}

function resendSends(fetchMock: ReturnType<typeof mockResend>) {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).includes("api.resend.com"))
    .map(([, init]) => ({
      ...(JSON.parse(String((init as RequestInit).body)) as { to: string[]; subject: string; html: string; text: string; tags?: Array<{ name: string; value: string }> }),
      idempotencyKey: ((init as RequestInit).headers as Record<string, string>)["Idempotency-Key"],
    }));
}

type SubOverrides = Partial<{
  userId: string;
  dodoSubscriptionId: string;
  planKey: string;
  dodoProductId: string;
  status: "active" | "on_hold" | "cancelled" | "expired";
  currentPeriodEnd: number;
  cancelScheduledAt: number | undefined;
  cancelFlag: boolean;
}>;

async function seed(t: T, overrides: SubOverrides = {}, email: string | null = EMAIL) {
  const userId = overrides.userId ?? USER_ID;
  const cancelFlag = overrides.cancelFlag ?? true;
  await t.run(async (ctx) => {
    const existing = await ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", userId)).first();
    if (!existing) {
      await ctx.db.insert("users", {
        userId,
        ...(email ? { email, normalizedEmail: email.toLowerCase() } : {}),
        firstSeenAt: T0 - 90 * DAY_MS,
        lastSeenAt: T0,
      });
    }
    await ctx.db.insert("subscriptions", {
      userId,
      dodoSubscriptionId: overrides.dodoSubscriptionId ?? SUB,
      dodoProductId: overrides.dodoProductId ?? PRO_MONTHLY,
      planKey: overrides.planKey ?? "pro_monthly",
      status: overrides.status ?? "active",
      currentPeriodStart: T0 - 10 * DAY_MS,
      currentPeriodEnd: overrides.currentPeriodEnd ?? PERIOD_END,
      ...("cancelScheduledAt" in overrides
        ? overrides.cancelScheduledAt === undefined ? {} : { cancelScheduledAt: overrides.cancelScheduledAt }
        : { cancelScheduledAt: T0 - 2 * HOUR_MS }),
      rawPayload: { cancel_at_next_billing_date: cancelFlag },
      updatedAt: T0,
    });
  });
}

function remote(overrides: Record<string, unknown> = {}) {
  return {
    status: "active",
    product_id: PRO_MONTHLY,
    cancel_at_next_billing_date: true,
    next_billing_date: new Date(PERIOD_END).toISOString(),
    cancellation_feedback: "too_expensive",
    ...overrides,
  };
}

const ledger = (t: T) => t.run((ctx) => ctx.db.query("cancelSaveOffers").collect());
const scan = (t: T) => t.mutation(internal.payments.cancelSaveOffer.runCancelSaveOfferScan, {});
const send = (t: T, userId = USER_ID, dodoSubscriptionId = SUB) =>
  t.action(internal.payments.cancelSaveOffer.sendCancelSaveOffer, { userId, dodoSubscriptionId });

/** Scan, then send the claim it made: the state an offered subscriber is in. */
async function offered(t: T) {
  await seed(t);
  await scan(t);
  mockResend();
  retrieve.mockResolvedValueOnce(remote());
  expect(await send(t)).toEqual({ sent: true });
  retrieve.mockReset();
}

describe("scan", () => {
  test("claims a Pro Monthly that cancelled over an hour ago with more than 48 hours left", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    const result = await scan(t);
    expect(result).toMatchObject({ sending: true, considered: 1, scheduled: 1 });
    expect(await ledger(t)).toMatchObject([{ userId: USER_ID, dodoSubscriptionId: SUB, status: "claimed" }]);
    // A second tick does not claim the same subscription again.
    expect(await scan(t)).toMatchObject({ considered: 0, scheduled: 0 });
  });

  test("waits an hour after the cancellation so Dodo's reason is there to read", async () => {
    const t = convexTest(schema, modules);
    await seed(t, { cancelScheduledAt: T0 - 10 * 60_000 });
    expect(await scan(t)).toMatchObject({ considered: 0, scheduled: 0 });
  });

  test("records a subscription with under 48 hours left as declined and never reads it again", async () => {
    const t = convexTest(schema, modules);
    await seed(t, { currentPeriodEnd: T0 + 30 * HOUR_MS });
    expect(await scan(t)).toMatchObject({ scheduled: 0, declined: { too_late: 1 } });
    expect(await ledger(t)).toMatchObject([{ status: "declined", reason: "too_late" }]);
    expect(await scan(t)).toMatchObject({ considered: 0 });
  });

  test("skips Pro Yearly, MCP-only Pro and a monthly with no cancellation scheduled", async () => {
    const t = convexTest(schema, modules);
    await seed(t, { dodoSubscriptionId: "sub_a", planKey: "pro_annual", dodoProductId: PRO_ANNUAL });
    await seed(t, { dodoSubscriptionId: "sub_b", userId: "u_mcp", planKey: "pro_monthly_mcp" });
    await seed(t, { dodoSubscriptionId: "sub_c", userId: "u_live", cancelFlag: false });
    const result = await scan(t);
    expect(result.scheduled).toBe(0);
    expect((await ledger(t)).filter((row) => row.status === "claimed")).toHaveLength(0);
  });

  test("offers once per user: a second cancelled subscription is not offered again", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    await seed(t, { dodoSubscriptionId: "sub_save_2", cancelScheduledAt: T0 - 2 * HOUR_MS });
    expect(await scan(t)).toMatchObject({ scheduled: 0, declined: { already_offered: 1 } });
  });

  test("a later subscription waits while an earlier claim is being sent, and is offered if that claim ends without an email", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    expect(await scan(t)).toMatchObject({ scheduled: 1 });
    // The first subscription ends before its claim settles; a new one cancels.
    await t.run(async (ctx) => {
      const first = (await ctx.db.query("subscriptions").collect())[0]!;
      await ctx.db.patch(first._id, { status: "expired", currentPeriodEnd: T0 - HOUR_MS });
    });
    await seed(t, { dodoSubscriptionId: "sub_save_2" });
    expect(await scan(t)).toMatchObject({ scheduled: 0, declined: { offer_in_flight: 1 } });
    // Not written down: the second subscription is read again next time.
    expect((await ledger(t)).map((row) => row.dodoSubscriptionId)).toEqual([SUB]);
    retrieve.mockResolvedValueOnce(remote({ status: "expired" }));
    expect(await send(t)).toMatchObject({ sent: false });
    expect(await scan(t)).toMatchObject({ scheduled: 1 });
    expect(await ledger(t)).toMatchObject([
      { dodoSubscriptionId: SUB, status: "declined" },
      { dodoSubscriptionId: "sub_save_2", status: "claimed" },
    ]);
  });

  test("another covering plan on the account means no offer", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await seed(t, { dodoSubscriptionId: "sub_biz", planKey: "pro_business_monthly", cancelFlag: false, cancelScheduledAt: undefined });
    expect(await scan(t)).toMatchObject({ scheduled: 0, declined: { other_plan: 1 } });
  });

  test("claims nothing without a configured code, when switched off, or while a public promotion runs", async () => {
    for (const setup of [
      () => vi.stubEnv(CANCEL_SAVE_OFFER_CODE_ENV, undefined),
      () => vi.stubEnv(CANCEL_SAVE_OFFER_DISABLED_ENV, "true"),
      ...(ACTIVE_PROMO ? [() => vi.setSystemTime(ACTIVE_PROMO!.endsAtMs - HOUR_MS)] : []),
    ]) {
      vi.stubEnv(CANCEL_SAVE_OFFER_CODE_ENV, CODE);
      vi.stubEnv(CANCEL_SAVE_OFFER_DISABLED_ENV, undefined);
      vi.setSystemTime(T0);
      setup();
      const t = convexTest(schema, modules);
      await seed(t, { cancelScheduledAt: Date.now() - 2 * HOUR_MS, currentPeriodEnd: Date.now() + 20 * DAY_MS });
      expect(await scan(t)).toMatchObject({ sending: false, scheduled: 0 });
      expect(await ledger(t)).toHaveLength(0);
    }
  });
});

describe("send", () => {
  test("sends one email when Dodo's reason is too_expensive, and opens the offer until the paid month ends", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await scan(t);
    const fetchMock = mockResend();
    retrieve.mockResolvedValue(remote());
    expect(await send(t)).toEqual({ sent: true });
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({
      to: [EMAIL],
      subject: "Keep Pro for $199.00 for your first year",
      idempotencyKey: `cancel-save-offer/${USER_ID}/${SUB}`,
    });
    expect(sends[0]!.tags).toContainEqual({ name: "wm_kind", value: "cancel_save_offer" });
    // Resend's open and click webhooks map back to this campaign.
    expect(readEngagementTags(sends[0]!.tags)).toEqual({ userId: USER_ID, kind: "cancel_save_offer" });
    // The button opens Settings → Account; the code is never in the email.
    expect(sends[0]!.html).toContain("https://www.worldmonitor.app/dashboard?settings=account&amp;utm_source=email");
    expect(sends[0]!.html).not.toContain(CODE);
    // The close is given to the minute in UTC, not as a bare day.
    expect(sends[0]!.text).toMatch(/Offer open until\W+\d{1,2} [A-Z][a-z]+ \d{4}, \d{2}:\d{2} UTC/);
    expect(sends[0]!.text).not.toContain(CODE);
    const [row] = await ledger(t);
    expect(row).toMatchObject({ status: "sent", sentAt: T0, offerEndsAt: PERIOD_END });
    expect(row!.payload).toBeUndefined();
    // A repeat send of a settled claim does nothing.
    expect(await send(t)).toEqual({ sent: false, reason: "no_claim" });
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("any other cancellation reason is declined without an email", async () => {
    for (const feedback of ["missing_features", "switched_service", null, undefined]) {
      const t = convexTest(schema, modules);
      await seed(t);
      await scan(t);
      const fetchMock = mockResend();
      retrieve.mockReset().mockResolvedValue(remote({ cancellation_feedback: feedback }));
      expect(await send(t)).toEqual({ sent: false, reason: "reason_not_price" });
      expect(resendSends(fetchMock)).toHaveLength(0);
      expect(await ledger(t)).toMatchObject([{ status: "declined", reason: "reason_not_price" }]);
    }
  });

  test("a subscription Dodo no longer shows as a cancelling Pro Monthly is declined", async () => {
    for (const live of [
      remote({ cancel_at_next_billing_date: false }),
      remote({ product_id: PRO_ANNUAL }),
      remote({ status: "on_hold" }),
    ]) {
      const t = convexTest(schema, modules);
      await seed(t);
      await scan(t);
      const fetchMock = mockResend();
      retrieve.mockReset().mockResolvedValue(live);
      expect(await send(t)).toEqual({ sent: false, reason: "dodo_mismatch" });
      expect(resendSends(fetchMock)).toHaveLength(0);
    }
  });

  test("a Dodo read failure leaves the claim for the scan to retry", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await scan(t);
    retrieve.mockRejectedValue(new Error("socket hang up"));
    await expect(send(t)).rejects.toThrow(/Dodo retrieve failed/);
    expect(await ledger(t)).toMatchObject([{ status: "claimed" }]);
  });

  test("a claim that keeps failing is abandoned six hours after it was first claimed", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await scan(t);
    let retried = 0;
    // The 30-minute scan keeps retrying; each retry moves the lease, not the age.
    for (let elapsed = 30 * 60_000; elapsed <= CANCEL_SAVE_OFFER_CLAIM_MAX_AGE_MS + 30 * 60_000; elapsed += 30 * 60_000) {
      vi.setSystemTime(T0 + elapsed);
      const result = await scan(t);
      retried += result.retried;
      if (result.abandoned) break;
    }
    expect(retried).toBeGreaterThan(0);
    expect(await ledger(t)).toMatchObject([{ status: "abandoned" }]);
  });

  test("an address changed during a rate-limit wait is not sent the stored email", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await scan(t);
    retrieve.mockResolvedValue(remote());
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => new Response("slow down", { status: 429 }))
      .mockImplementation(async () => new Response(JSON.stringify({ id: "email_2" }), { status: 200 }));
    const restoreSleep = setResendRetrySleepForTests(async () => {
      await t.run(async (ctx) => {
        const user = (await ctx.db.query("users").collect())[0]!;
        await ctx.db.patch(user._id, { email: "new@example.com", normalizedEmail: "new@example.com" });
      });
    });
    try {
      expect(await send(t)).toMatchObject({ sent: false });
    } finally {
      restoreSleep();
    }
    expect(resendSends(fetchMock as ReturnType<typeof mockResend>).map((sent) => sent.to)).toEqual([[EMAIL]]);
    expect((await ledger(t))[0]!.status).not.toBe("sent");
  });

  test("a suppressed address is declined", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await scan(t);
    await t.run((ctx) => ctx.db.insert("emailSuppressions", {
      normalizedEmail: EMAIL,
      reason: "complaint",
      suppressedAt: T0,
      source: "test",
    } as never));
    const fetchMock = mockResend();
    retrieve.mockResolvedValue(remote());
    expect(await send(t)).toEqual({ sent: false, reason: "suppressed" });
    expect(resendSends(fetchMock)).toHaveLength(0);
  });
});

describe("taking the offer", () => {
  const preview = () => ({
    immediate_charge: { summary: { total_amount: 17012, currency: "USD" } },
    new_plan: { recurring_pre_tax_amount: CANCEL_SAVE_OFFER_PRICE_CENTS, currency: "USD", next_billing_date: "2027-12-04T10:00:00Z" },
  });
  const run = (t: T, args: { confirm: boolean; acceptedChargeAmount?: number; acceptedChargeCurrency?: string }) =>
    t.withIdentity(IDENTITY).action(api.payments.billing.switchToProAnnualSaveOffer, args);
  const confirm = (t: T) => run(t, { confirm: true, acceptedChargeAmount: 17012, acceptedChargeCurrency: "USD" });

  test("without an open offer the switch is refused before any Dodo call", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await expect(run(t, { confirm: false })).rejects.toThrow(/SAVE_OFFER_UNAVAILABLE/);
    expect(previewChangePlan).not.toHaveBeenCalled();
  });

  test("the quote sends the server-side code and names the list price as the renewal", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    previewChangePlan.mockResolvedValue(preview());
    expect(await run(t, { confirm: false })).toEqual({
      kind: "preview",
      fromPlanKey: "pro_monthly",
      toPlanKey: "pro_annual",
      chargeAmount: 17012,
      currency: "USD",
      renewalAmount: LIST_CENTS,
      renewalCurrency: "USD",
      renewalDate: "2027-12-04T10:00:00Z",
      billingPeriod: "annual",
      discounted: true,
      percentOff: null,
      acceptsQuoteGuards: true,
    });
    expect(previewChangePlan).toHaveBeenCalledWith(SUB, expect.objectContaining({
      product_id: PRO_ANNUAL,
      discount_code: CODE,
      on_payment_failure: "prevent_change",
    }), expect.anything());
  });

  test("a code Dodo refuses on the quote means the offer is unavailable, never a list-price quote", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    vi.spyOn(console, "error").mockImplementation(() => {});
    previewChangePlan.mockRejectedValue(APIError.generate(404, { code: "NOT_FOUND", message: "Discount code doesn't exist" }, undefined, new Headers()));
    await expect(run(t, { confirm: false })).rejects.toThrow(/SAVE_OFFER_UNAVAILABLE/);
    expect(previewChangePlan).toHaveBeenCalledTimes(1);
  });

  test("a confirm must name the charge it accepted", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    await expect(run(t, { confirm: true })).rejects.toThrow(/PLAN_CHANGE_QUOTE_REQUIRED/);
    expect(changePlan).not.toHaveBeenCalled();
  });

  test("a confirm changes the plan with the code on the cancelling subscription, recorded as accepted first", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    retrieve.mockResolvedValue(remote());
    previewChangePlan.mockResolvedValue(preview());
    let statusWhenSent: string | undefined;
    changePlan.mockImplementation(async () => {
      statusWhenSent = (await ledger(t))[0]!.status;
      return {};
    });
    expect(await confirm(t)).toEqual({ kind: "upgraded", fromPlanKey: "pro_monthly", toPlanKey: "pro_annual" });
    expect(changePlan).toHaveBeenCalledWith(SUB, expect.objectContaining({ product_id: PRO_ANNUAL, discount_code: CODE }));
    // Accepted before the change went out, so a crash after it is still repaired.
    expect(statusWhenSent).toBe("accepted");
    expect(await ledger(t)).toMatchObject([{ status: "accepted", acceptedAt: T0, uncancelPendingSince: T0 }]);
    // Dodo still shows Pro Monthly (the change waits on its payment), so the
    // cancellation is not touched in the same call.
    expect(update).not.toHaveBeenCalled();
  });

  test("a confirm withdraws the cancellation at once when Dodo already shows Pro Yearly", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    retrieve.mockImplementation(async () => remote(changePlan.mock.calls.length ? { product_id: PRO_ANNUAL } : {}));
    previewChangePlan.mockResolvedValue(preview());
    changePlan.mockResolvedValue({});
    expect(await confirm(t)).toEqual({ kind: "upgraded", fromPlanKey: "pro_monthly", toPlanKey: "pro_annual" });
    expect(update).toHaveBeenCalledWith(SUB, { cancel_at_next_billing_date: false });
    expect(await ledger(t)).toMatchObject([{ status: "accepted", uncancelOutcome: "withdrawn" }]);
    expect((await ledger(t))[0]!.uncancelPendingSince).toBeUndefined();
  });

  test("a failed withdrawal in the confirm still reports the switch and leaves it pending", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    vi.spyOn(console, "error").mockImplementation(() => {});
    retrieve.mockImplementation(async () => remote(changePlan.mock.calls.length ? { product_id: PRO_ANNUAL } : {}));
    previewChangePlan.mockResolvedValue(preview());
    changePlan.mockResolvedValue({});
    update.mockRejectedValue(new Error("Dodo 503"));
    expect(await confirm(t)).toEqual({ kind: "upgraded", fromPlanKey: "pro_monthly", toPlanKey: "pro_annual" });
    expect(await ledger(t)).toMatchObject([{ status: "accepted", uncancelPendingSince: T0 }]);
  });

  test("a change Dodo refuses reopens the offer", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    vi.spyOn(console, "error").mockImplementation(() => {});
    retrieve.mockResolvedValue(remote());
    previewChangePlan.mockResolvedValue(preview());
    changePlan.mockRejectedValue(APIError.generate(422, { code: "PAYMENT_FAILED", message: "card declined" }, undefined, new Headers()));
    await expect(confirm(t)).rejects.toThrow(/DODO_PLAN_CHANGE_ERROR/);
    expect(await ledger(t)).toMatchObject([{ status: "sent" }]);
    expect((await ledger(t))[0]!.uncancelPendingSince).toBeUndefined();
  });

  test("a code Dodo refuses at confirm reopens the offer and reports it unavailable", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    vi.spyOn(console, "error").mockImplementation(() => {});
    retrieve.mockResolvedValue(remote());
    previewChangePlan.mockResolvedValue(preview());
    changePlan.mockRejectedValue(APIError.generate(404, { code: "NOT_FOUND", message: "Discount code doesn't exist" }, undefined, new Headers()));
    await expect(confirm(t)).rejects.toThrow(/SAVE_OFFER_UNAVAILABLE/);
    expect(await ledger(t)).toMatchObject([{ status: "sent" }]);
    expect((await ledger(t))[0]!.uncancelPendingSince).toBeUndefined();
  });

  test("the discount code never reaches the client", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    retrieve.mockResolvedValue(remote());
    previewChangePlan.mockResolvedValue(preview());
    changePlan.mockResolvedValue({});
    const quote = await run(t, { confirm: false });
    const applied = await confirm(t);
    expect(JSON.stringify([quote, applied])).not.toContain(CODE);
    const mine = await t.withIdentity(IDENTITY).query(api.payments.cancelSaveOffer.getMySaveOffer, {});
    expect(JSON.stringify(mine)).not.toContain(CODE);
  });

  test("a change whose outcome is unknown stays accepted so the scan finishes it", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    vi.spyOn(console, "error").mockImplementation(() => {});
    retrieve.mockResolvedValue(remote());
    previewChangePlan.mockResolvedValue(preview());
    changePlan.mockRejectedValue(new Error("socket hang up"));
    await expect(confirm(t)).rejects.toThrow(/DODO_PLAN_CHANGE_ERROR/);
    expect(await ledger(t)).toMatchObject([{ status: "accepted", uncancelPendingSince: T0 }]);
    expect(await scan(t)).toMatchObject({ uncancelRetried: 1 });
  });

  test("a code that does not price the first year at the offer is never quoted", async () => {
    for (const plan of [
      { recurring_pre_tax_amount: 21000, currency: "USD" },
      { recurring_pre_tax_amount: CANCEL_SAVE_OFFER_PRICE_CENTS, currency: "EUR" },
      { recurring_pre_tax_amount: LIST_CENTS, currency: "USD" },
    ]) {
      const t = convexTest(schema, modules);
      await offered(t);
      vi.spyOn(console, "error").mockImplementation(() => {});
      previewChangePlan.mockReset().mockResolvedValue({ ...preview(), new_plan: { ...preview().new_plan, ...plan } });
      await expect(run(t, { confirm: false })).rejects.toThrow(/SAVE_OFFER_UNAVAILABLE/);
    }
  });

  test("a confirm whose re-checked first year is not the offer price sends nothing", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    retrieve.mockResolvedValue(remote());
    previewChangePlan.mockResolvedValue({ ...preview(), new_plan: { ...preview().new_plan, recurring_pre_tax_amount: 21000 } });
    await expect(confirm(t)).rejects.toThrow(/SAVE_OFFER_UNAVAILABLE/);
    expect(changePlan).not.toHaveBeenCalled();
    expect(await ledger(t)).toMatchObject([{ status: "sent" }]);
  });

  test("a second confirm that fails cannot erase the first confirm's pending withdrawal", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    // Confirm 1 went out and its payment is still settling.
    expect(await t.mutation(internal.payments.cancelSaveOffer.markSaveOfferAccepted, { userId: USER_ID, dodoSubscriptionId: SUB })).toBe(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Confirm 2 after the claim TTL: Dodo still shows Pro Monthly, and the charge grew.
    vi.setSystemTime(T0 + 5 * 60_000);
    retrieve.mockResolvedValue(remote());
    previewChangePlan.mockResolvedValue({ ...preview(), immediate_charge: { summary: { total_amount: 17500, currency: "USD" } } });
    await expect(confirm(t)).rejects.toThrow(/CHARGE_CHANGED/);
    // Confirm 2 again, now refused by Dodo after sending.
    previewChangePlan.mockResolvedValue(preview());
    changePlan.mockRejectedValue(APIError.generate(409, { code: "CONFLICT", message: "plan change pending" }, undefined, new Headers()));
    vi.setSystemTime(T0 + 10 * 60_000);
    await expect(confirm(t)).rejects.toThrow(/DODO_PLAN_CHANGE_ERROR/);
    expect(await ledger(t)).toMatchObject([{ status: "accepted", uncancelPendingSince: T0 }]);
  });

  test("Settings keeps showing an offer whose accepted change may not have applied", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    await t.mutation(internal.payments.cancelSaveOffer.markSaveOfferAccepted, { userId: USER_ID, dodoSubscriptionId: SUB });
    expect(await t.withIdentity(IDENTITY).query(api.payments.cancelSaveOffer.getMySaveOffer, {})).toMatchObject({ offerEndsAt: PERIOD_END });
  });

  test("the regular Pro Yearly switch still refuses a cancelling Pro Monthly", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    await expect(
      t.withIdentity(IDENTITY).action(api.payments.billing.switchToProAnnual, { confirm: false }),
    ).rejects.toThrow(/PRO_CANCEL_SCHEDULED/);
  });

  test("Settings sees the open offer, and not once the cancellation is withdrawn", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    const mine = () => t.withIdentity(IDENTITY).query(api.payments.cancelSaveOffer.getMySaveOffer, {});
    expect(await mine()).toEqual({ priceCents: CANCEL_SAVE_OFFER_PRICE_CENTS, listCents: LIST_CENTS, offerEndsAt: PERIOD_END });
    await t.run(async (ctx) => {
      const sub = (await ctx.db.query("subscriptions").collect())[0]!;
      await ctx.db.patch(sub._id, { rawPayload: { cancel_at_next_billing_date: false } });
    });
    expect(await mine()).toBeNull();
  });
});

describe("selectPlanChangeCandidate for pro_annual_save", () => {
  type Row = Parameters<typeof selectPlanChangeCandidate>[1][number];
  const row = (overrides: Partial<Row> = {}): Row => ({
    planKey: "pro_monthly",
    status: "active",
    currentPeriodEnd: PERIOD_END,
    dodoSubscriptionId: SUB,
    dodoProductId: PRO_MONTHLY,
    rawPayload: { cancel_at_next_billing_date: true },
    ...overrides,
  });

  test.each([
    ["a cancelling Pro Monthly moves to Pro Yearly", [row()], {
      ok: true, dodoSubscriptionId: SUB, fromPlanKey: "pro_monthly", toPlanKey: "pro_annual", fromProductId: PRO_MONTHLY, toProductId: PRO_ANNUAL,
    }],
    ["an account already on Pro Yearly", [row(), row({ dodoSubscriptionId: "sub_y", planKey: "pro_annual", dodoProductId: PRO_ANNUAL, rawPayload: {} })],
      { ok: false, reason: "ALREADY_PRO_ANNUAL" }],
    ["a covering Pro Business beside it", [row(), row({ dodoSubscriptionId: "sub_b", planKey: "pro_business_monthly", rawPayload: {} })],
      { ok: false, reason: "SAVE_OFFER_UNAVAILABLE" }],
    ["a Pro Monthly that is not cancelling", [row({ rawPayload: {} })], { ok: false, reason: "SAVE_OFFER_UNAVAILABLE" }],
    ["a Pro Monthly on hold", [row({ status: "on_hold" })], { ok: false, reason: "SAVE_OFFER_UNAVAILABLE" }],
  ])("%s", (_name, subs, expected) => {
    expect(selectPlanChangeCandidate("pro_annual_save", subs, T0)).toEqual(expected);
  });

  test("a Pro Business bought after the offer was sent stops the quote before Dodo is asked", async () => {
    const t = convexTest(schema, modules);
    await offered(t);
    await seed(t, { dodoSubscriptionId: "sub_biz", planKey: "pro_business_monthly", cancelFlag: false, cancelScheduledAt: undefined });
    await expect(
      t.withIdentity(IDENTITY).action(api.payments.billing.switchToProAnnualSaveOffer, { confirm: false }),
    ).rejects.toThrow(/SAVE_OFFER_UNAVAILABLE/);
    expect(previewChangePlan).not.toHaveBeenCalled();
  });
});

describe("withdrawing the cancellation", () => {
  const complete = (t: T) =>
    t.action(internal.payments.cancelSaveOffer.completeSaveOfferUncancel, { userId: USER_ID, dodoSubscriptionId: SUB });

  async function accepted(t: T) {
    await offered(t);
    await t.mutation(internal.payments.cancelSaveOffer.markSaveOfferAccepted, { userId: USER_ID, dodoSubscriptionId: SUB });
  }

  /** The plan-change webhook has moved the stored subscription to Pro Yearly. */
  const synced = (t: T, patch: Record<string, unknown> = {}) =>
    t.run(async (ctx) => {
      const sub = (await ctx.db.query("subscriptions").collect())[0]!;
      await ctx.db.patch(sub._id, { planKey: "pro_annual", dodoProductId: PRO_ANNUAL, ...patch });
    });

  test("a later attempt waits for the plan-change webhook before withdrawing", async () => {
    const t = convexTest(schema, modules);
    await accepted(t);
    retrieve.mockResolvedValue(remote({ product_id: PRO_ANNUAL }));
    expect(await complete(t)).toEqual({ outcome: "waiting_for_sync" });
    expect(update).not.toHaveBeenCalled();
    expect(await ledger(t)).toMatchObject([{ uncancelPendingSince: T0 }]);
  });

  test("withdraws it once Dodo shows Pro Yearly", async () => {
    const t = convexTest(schema, modules);
    await accepted(t);
    await synced(t);
    retrieve.mockResolvedValue(remote({ product_id: PRO_ANNUAL }));
    expect(await complete(t)).toEqual({ outcome: "withdrawn" });
    expect(update).toHaveBeenCalledWith(SUB, { cancel_at_next_billing_date: false });
    expect(await ledger(t)).toMatchObject([{ status: "accepted", uncancelOutcome: "withdrawn" }]);
    expect((await ledger(t))[0]!.uncancelPendingSince).toBeUndefined();
    expect(await complete(t)).toEqual({ outcome: "nothing_pending" });
    expect(update).toHaveBeenCalledTimes(1);
  });

  test("never withdraws a cancellation on a plan Dodo still shows as Pro Monthly", async () => {
    const t = convexTest(schema, modules);
    await accepted(t);
    retrieve.mockResolvedValue(remote());
    expect(await complete(t)).toEqual({ outcome: "waiting_for_switch" });
    expect(update).not.toHaveBeenCalled();
    expect(await ledger(t)).toMatchObject([{ uncancelPendingSince: T0 }]);
  });

  const followUps = (t: T) =>
    t.run(async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").collect())
        .filter((job) => job.name.includes("completeSaveOfferUncancel") && job.state.kind === "pending")
        .map((job) => job.scheduledTime),
    );

  test("a wait shortly after the switch tries again a minute later, not at the next scan", async () => {
    const t = convexTest(schema, modules);
    await accepted(t);
    retrieve.mockResolvedValue(remote());
    vi.setSystemTime(T0 + 20_000);
    expect(await complete(t)).toEqual({ outcome: "waiting_for_switch" });
    expect(await followUps(t)).toEqual([T0 + 20_000 + SAVE_OFFER_UNCANCEL_FOLLOW_UP_MS]);
  });

  test("after the quick window, and for the inline call, waiting leaves the retry to the scan", async () => {
    const t = convexTest(schema, modules);
    await accepted(t);
    retrieve.mockResolvedValue(remote({ product_id: PRO_ANNUAL }));
    vi.setSystemTime(T0 + SAVE_OFFER_UNCANCEL_FAST_WINDOW_MS + 1);
    expect(await complete(t)).toEqual({ outcome: "waiting_for_sync" });
    vi.setSystemTime(T0 + 30_000);
    retrieve.mockResolvedValue(remote());
    expect(
      await t.action(internal.payments.cancelSaveOffer.completeSaveOfferUncancel, { userId: USER_ID, dodoSubscriptionId: SUB, inline: true }),
    ).toEqual({ outcome: "waiting_for_switch" });
    expect(await followUps(t)).toEqual([]);
  });

  test("a monthly plan that is no longer cancelling is settled and reported, never left to bill quietly", async () => {
    const t = convexTest(schema, modules);
    await accepted(t);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    retrieve.mockResolvedValue(remote({ cancel_at_next_billing_date: false }));
    expect(await complete(t)).toEqual({ outcome: "monthly_cancel_lost" });
    expect(update).not.toHaveBeenCalled();
    expect(await ledger(t)).toMatchObject([{ status: "accepted", uncancelOutcome: "monthly_cancel_lost" }]);
    expect((await ledger(t))[0]!.uncancelPendingSince).toBeUndefined();
    expect(error.mock.calls.map(([line]) => String(line)).join("\n")).toContain("cancel_save_offer_uncancel_needs_attention");
  });

  test("a webhook that never moves the stored plan is settled and reported after a day", async () => {
    const t = convexTest(schema, modules);
    await accepted(t);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    retrieve.mockResolvedValue(remote({ product_id: PRO_ANNUAL }));
    vi.setSystemTime(T0 + CANCEL_SAVE_OFFER_UNCANCEL_STUCK_MS + 1);
    expect(await complete(t)).toEqual({ outcome: "sync_never_arrived" });
    expect(update).not.toHaveBeenCalled();
    expect((await ledger(t))[0]!.uncancelPendingSince).toBeUndefined();
    expect(error).toHaveBeenCalled();
  });

  test("Dodo unreadable: thrown for a retry at first, settled and reported after a day", async () => {
    const t = convexTest(schema, modules);
    await accepted(t);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    retrieve.mockRejectedValue(new Error("Dodo 503"));
    await expect(complete(t)).rejects.toThrow(/Dodo retrieve failed: Dodo 503/);
    expect(await ledger(t)).toMatchObject([{ uncancelPendingSince: T0 }]);
    vi.setSystemTime(T0 + CANCEL_SAVE_OFFER_UNCANCEL_STUCK_MS + 1);
    expect(await complete(t)).toEqual({ outcome: "dodo_unreadable" });
    expect((await ledger(t))[0]!.uncancelPendingSince).toBeUndefined();
    expect(error).toHaveBeenCalled();
  });

  test("after the paid month a switch that never applied is closed and the cancellation stands", async () => {
    const t = convexTest(schema, modules);
    await accepted(t);
    vi.setSystemTime(PERIOD_END + CANCEL_SAVE_OFFER_UNCANCEL_GIVE_UP_MS + 1);
    retrieve.mockResolvedValue(remote({ status: "cancelled" }));
    expect(await complete(t)).toEqual({ outcome: "switch_never_applied" });
    expect(update).not.toHaveBeenCalled();
  });

  test("a cancellation scheduled after the switch is the subscriber's own and stands", async () => {
    const t = convexTest(schema, modules);
    await accepted(t);
    await synced(t, { cancelScheduledAt: T0 + 60_000 });
    retrieve.mockResolvedValue(remote({ product_id: PRO_ANNUAL }));
    expect(await complete(t)).toEqual({ outcome: "cancelled_again" });
    expect(update).not.toHaveBeenCalled();
  });

  test("Pro Yearly with no cancellation left needs nothing", async () => {
    const t = convexTest(schema, modules);
    await accepted(t);
    retrieve.mockResolvedValue(remote({ product_id: PRO_ANNUAL, cancel_at_next_billing_date: false }));
    expect(await complete(t)).toEqual({ outcome: "already_clear" });
    expect(update).not.toHaveBeenCalled();
  });

  test("a failed withdrawal keeps it pending for the next scan", async () => {
    const t = convexTest(schema, modules);
    await accepted(t);
    await synced(t);
    retrieve.mockResolvedValue(remote({ product_id: PRO_ANNUAL }));
    update.mockRejectedValue(new Error("Dodo 503"));
    await expect(complete(t)).rejects.toThrow(/503/);
    expect(await ledger(t)).toMatchObject([{ status: "accepted", uncancelPendingSince: T0 }]);
    // Sending switched off does not stop it: this subscriber already paid.
    vi.stubEnv(CANCEL_SAVE_OFFER_DISABLED_ENV, "true");
    expect(await scan(t)).toMatchObject({ sending: false, uncancelRetried: 1 });
  });
});

describe("operator preview", () => {
  const preview = (t: T) => t.query(internal.payments.cancelSaveOffer.previewCancelSaveOffer, {});

  test("counts only what the scan would consider", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    await seed(t, { userId: "user_quiet", dodoSubscriptionId: "sub_quiet", cancelScheduledAt: T0 - 10 * 60_000 }, "quiet@example.com");
    await seed(t, { userId: "user_seen", dodoSubscriptionId: "sub_seen" }, "seen@example.com");
    await t.run((ctx) => ctx.db.insert("cancelSaveOffers", {
      userId: "user_seen",
      dodoSubscriptionId: "sub_seen",
      status: "abandoned",
      claimedAt: T0 - DAY_MS,
    }));
    expect(await preview(t)).toMatchObject({ sending: true, tally: { would_check_reason: 1 } });
  });

  test("reports sending off without a Resend key, as the scan does", async () => {
    const t = convexTest(schema, modules);
    vi.stubEnv("RESEND_API_KEY", undefined);
    expect(await preview(t)).toMatchObject({ sending: false });
    expect(await scan(t)).toMatchObject({ sending: false });
  });
});
