import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import {
  findPeriodPaymentId,
  paidPreTaxAmount,
  periodPriceShare,
  planChangeCreditBps,
  redactPlanChangeCreditCodes,
} from "../payments/planChangeCredit";
import schema from "../schema";

// The credit for the unused part of a period follows the price that period was
// sold at. The fake below prices changes the way Dodo does (live quotes,
// 2027-01-01): prorated_immediately credits the subscription's stored price,
// full_immediately credits nothing, and a code discounts the new plan.
const dodo = vi.hoisted(() => ({
  previewChangePlan: vi.fn(),
  changePlan: vi.fn(),
  retrieve: vi.fn(),
  listPayments: vi.fn(),
  retrievePayment: vi.fn(),
  createDiscount: vi.fn(),
  retrieveByCode: vi.fn(),
}));
vi.mock("dodopayments", async (importOriginal) => ({
  ...await importOriginal<typeof import("dodopayments")>(),
  DodoPayments: class {
    subscriptions = { previewChangePlan: dodo.previewChangePlan, changePlan: dodo.changePlan, retrieve: dodo.retrieve };
    payments = { list: dodo.listPayments, retrieve: dodo.retrievePayment };
    discounts = { create: dodo.createDiscount, retrieveByCode: dodo.retrieveByCode };
  },
}));

const modules = import.meta.glob("../**/*.ts");
const USER = { subject: "user_credit", tokenIdentifier: "clerk|user_credit" };
const DAY_MS = 86_400_000;
const NOW = Date.parse("2027-01-01T12:00:00Z");
const START = new Date(NOW - 73 * DAY_MS).toISOString();
const END = new Date(NOW + 292 * DAY_MS).toISOString();
const ANNUAL = PRODUCT_CATALOG.pro_annual!.dodoProductId!;
const BUSINESS = PRODUCT_CATALOG.pro_business_annual!;
const API_ANNUAL = PRODUCT_CATALOG.api_starter_annual!;
const STORED = 30000;

type Discount = { type: string; amount: number; code?: string; cycles_remaining?: number | null };
const percent = (amount: number, code = "OFFER"): Discount => ({ type: "percentage", amount, code });

let codes: Map<string, { amount: number; restricted_to: string[]; times_used?: number; times_reserved?: number }>;

function serve(options: { paid?: Discount[]; stored?: number; renewal?: Discount[]; payments?: unknown[] } = {}) {
  const stored = options.stored ?? STORED;
  const fraction = (Date.parse(END) - NOW) / (Date.parse(END) - Date.parse(START));
  dodo.retrieve.mockResolvedValue({
    product_id: ANNUAL,
    recurring_pre_tax_amount: stored,
    currency: "USD",
    previous_billing_date: START,
    next_billing_date: END,
    cancel_at_next_billing_date: false,
    discount_id: options.renewal ? "dsc_renewal" : null,
    discounts: options.renewal ?? null,
  });
  const period = {
    payment_id: "pay_period",
    status: "succeeded",
    charge_type: "new",
    created_at: START,
    service_periods: [{ subscription_id: "sub_credit", starts_at: START, ends_at: END }],
  };
  dodo.listPayments.mockImplementation(async (query: { created_at_gte?: string }) => ({
    items: query.created_at_gte
      ? dodo.changePlan.mock.calls.length ? [{ payment_id: "pay_change", status: "succeeded", charge_type: "plan_change" }] : []
      : options.payments ?? [period],
  }));
  dodo.retrievePayment.mockResolvedValue({
    ...period,
    discount_id: options.paid?.length ? "dsc_paid" : null,
    discounts: options.paid ?? null,
  });
  dodo.previewChangePlan.mockImplementation(async (_id: string, params: Record<string, unknown>) => {
    const target = [BUSINESS, API_ANNUAL].find((p) => p.dodoProductId === params.product_id)!;
    const code = params.discount_code ? codes.get(params.discount_code as string) : undefined;
    if (params.discount_code && !code) throw Object.assign(new Error("404 Discount code doesn't exist"), { status: 404 });
    const price = Math.round(target.priceCents! * (1 - (code?.amount ?? 0) / 10_000));
    const credit = params.proration_billing_mode === "prorated_immediately" ? Math.round(stored * fraction) : 0;
    return {
      immediate_charge: { summary: { total_amount: price - credit, currency: "USD" } },
      new_plan: { recurring_pre_tax_amount: price, currency: "USD", next_billing_date: "2028-01-01T12:00:00Z" },
    };
  });
  dodo.createDiscount.mockImplementation(async (body: { code: string; amount: number; restricted_to: string[] }) => {
    if (codes.has(body.code)) throw Object.assign(new Error("409 code already exists"), { status: 409 });
    codes.set(body.code, body);
    return body;
  });
  // Live answers, 2027-01-01: 422 for a spent code, 404 for an unknown one.
  dodo.retrieveByCode.mockImplementation(async (code: string) => {
    const found = codes.get(code);
    if (!found) throw Object.assign(new Error("404 NOT_FOUND"), { status: 404 });
    if (found.times_used) throw Object.assign(new Error("422 DISCOUNT_CODE_USAGE_LIMIT_EXCEEDED"), { status: 422 });
    return found;
  });
  dodo.changePlan.mockResolvedValue({ payment_id: "pay_change" });
}

async function setup() {
  const t = convexTest(schema, modules);
  await t.run((ctx) => ctx.db.insert("subscriptions", {
    userId: USER.subject,
    dodoSubscriptionId: "sub_credit",
    dodoProductId: ANNUAL,
    planKey: "pro_annual",
    status: "active",
    currentPeriodStart: Date.parse(START),
    currentPeriodEnd: Date.parse(END),
    rawPayload: {},
    updatedAt: NOW,
  }));
  return t.withIdentity(USER);
}

/** New plan price less the unused share of what the period was sold for. */
function fairCharge(newPrice: number, periodPrice: number): number {
  return newPrice - periodPrice * (292 / 365);
}

describe("credit for the unused period", () => {
  beforeEach(() => {
    vi.stubEnv("DODO_API_KEY", "test-key");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    codes = new Map();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    for (const mock of Object.values(dodo)) mock.mockReset();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("a discounted period is credited at the discounted price", async () => {
    serve({ paid: [percent(6000)] });
    const quote = await (await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: false });
    expect(quote).toMatchObject({ kind: "preview", discounted: false, percentOff: null, renewalAmount: BUSINESS.priceCents });
    const expected = fairCharge(BUSINESS.priceCents!, STORED * 0.4);
    // Up to a day of rounding in the customer's favour.
    expect((quote as { chargeAmount: number }).chargeAmount).toBeLessThanOrEqual(expected);
    expect((quote as { chargeAmount: number }).chargeAmount).toBeGreaterThan(expected - 40);
  });

  test("a full-price period keeps Dodo's own prorated quote, and no code is made", async () => {
    serve();
    const quote = await (await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: false });
    expect(quote).toMatchObject({ kind: "preview", chargeAmount: fairCharge(BUSINESS.priceCents!, STORED) });
    expect(dodo.previewChangePlan).toHaveBeenCalledTimes(1);
    expect(dodo.createDiscount).not.toHaveBeenCalled();
  });

  test("the confirm sends the quote's own code and terms, and makes no second code", async () => {
    serve({ paid: [percent(6000)] });
    const user = await setup();
    await user.action(api.payments.billing.upgradeToProBusiness, { confirm: false });
    const quoted = dodo.previewChangePlan.mock.calls.at(-1)![1];
    vi.setSystemTime(NOW + 20 * 60_000);
    expect(await user.action(api.payments.billing.upgradeToProBusiness, { confirm: true })).toMatchObject({ kind: "upgraded" });
    expect(dodo.changePlan).toHaveBeenCalledTimes(1);
    expect(dodo.changePlan.mock.calls[0]![1]).toEqual(quoted);
    expect(quoted).toMatchObject({
      product_id: BUSINESS.dodoProductId,
      proration_billing_mode: "full_immediately",
      on_payment_failure: "prevent_change",
      discount_code: expect.stringMatching(/^WMCR[0-9A-F]{12}$/),
    });
    expect(codes.size).toBe(1);
    expect(dodo.createDiscount.mock.calls[0]![0]).toMatchObject({
      type: "percentage",
      restricted_to: [BUSINESS.dodoProductId],
      subscription_cycles: 1,
      usage_limit: 1,
      expires_at: "2027-01-02T02:00:00.000Z",
    });
  });

  test("a full-price confirm is unchanged", async () => {
    serve();
    await (await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: true });
    expect(dodo.changePlan.mock.calls[0]![1]).toEqual({
      product_id: BUSINESS.dodoProductId,
      quantity: 1,
      proration_billing_mode: "prorated_immediately",
      effective_at: "immediately",
      on_payment_failure: "prevent_change",
    });
  });

  test("the API Starter switch credits the same way, and its accepted charge still holds", async () => {
    serve({ paid: [percent(6000)] });
    const user = await setup();
    const quote = await user.action(api.payments.billing.switchToApiStarter, { confirm: false }) as { chargeAmount: number; currency: string };
    const expected = fairCharge(API_ANNUAL.priceCents!, STORED * 0.4);
    expect(quote.chargeAmount).toBeLessThanOrEqual(expected);
    expect(quote.chargeAmount).toBeGreaterThan(expected - 40);
    expect(await user.action(api.payments.billing.switchToApiStarter, {
      confirm: true, acceptedChargeAmount: quote.chargeAmount, acceptedChargeCurrency: quote.currency,
    })).toMatchObject({ kind: "upgraded" });
  });

  // The stored price here already carries a discount meant for the renewal.
  test("a discount added for the next renewal does not change what the period was sold for", async () => {
    serve({ paid: [percent(6000)], stored: STORED * 0.8, renewal: [{ ...percent(2000, "RENEWAL"), cycles_remaining: 1 }] });
    const quote = await (await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: false }) as { chargeAmount: number };
    const expected = fairCharge(BUSINESS.priceCents!, STORED * 0.4);
    expect(quote.chargeAmount).toBeLessThanOrEqual(expected);
    expect(quote.chargeAmount).toBeGreaterThan(expected - 40);
  });

  test("a discount that covers this period and the next needs no code", async () => {
    serve({ paid: [percent(3000)], stored: STORED * 0.7, renewal: [{ ...percent(3000), cycles_remaining: 2 }] });
    await (await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: false });
    expect(dodo.createDiscount).not.toHaveBeenCalled();
  });

  test("a credit code on the period's payment is not read as a lower price", async () => {
    serve({ paid: [percent(2500, "WMCR0123456789AB")] });
    await (await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: false });
    expect(dodo.createDiscount).not.toHaveBeenCalled();
  });

  test.each([
    ["a flat discount", { paid: [{ type: "flat", amount: 5000 }] }],
    ["no payment on record", { payments: [] }],
  ])("%s is refused, for a quote and a confirm, without a change", async (_name, options) => {
    serve(options);
    const user = await setup();
    for (const confirm of [false, true]) {
      await expect(user.action(api.payments.billing.upgradeToProBusiness, { confirm })).rejects.toThrow(/DODO_PLAN_CHANGE_ERROR/);
    }
    expect(dodo.changePlan).not.toHaveBeenCalled();
  });

  test("a code Dodo will not create is refused, and the claim is released", async () => {
    serve({ paid: [percent(6000)] });
    dodo.createDiscount.mockRejectedValue(Object.assign(new Error("403 forbidden"), { status: 403 }));
    const user = await setup();
    await expect(user.action(api.payments.billing.upgradeToProBusiness, { confirm: true })).rejects.toThrow(/DODO_PLAN_CHANGE_ERROR/);
    expect(dodo.changePlan).not.toHaveBeenCalled();
    serve({ paid: [percent(6000)] });
    await user.action(api.payments.billing.upgradeToProBusiness, { confirm: true });
    expect(dodo.changePlan).toHaveBeenCalledTimes(1);
  });

  // One use per code: our checkout accepts typed codes, so none may outlive its change.
  test.each(["times_used", "times_reserved"] as const)(
    "a code spent by a declined card (%s) is replaced by another with the same credit", async (spent) => {
      serve({ paid: [percent(6000)] });
      const user = await setup();
      await user.action(api.payments.billing.upgradeToProBusiness, { confirm: false });
      const [[first, body]] = [...codes];
      codes.set(first!, { ...body!, [spent]: 1 });
      await user.action(api.payments.billing.upgradeToProBusiness, { confirm: true });
      const sent = dodo.changePlan.mock.calls[0]![1] as { discount_code: string };
      expect(sent.discount_code).not.toBe(first);
      expect(codes.get(sent.discount_code)!.amount).toBe(body!.amount);
    });

  test("a repeated confirm still reports the finished upgrade when payments cannot be read", async () => {
    serve({ paid: [percent(6000)] });
    const sub = await dodo.retrieve();
    dodo.retrieve.mockResolvedValue({ ...sub, product_id: BUSINESS.dodoProductId });
    dodo.listPayments.mockRejectedValue(new Error("503 unavailable"));
    await expect((await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: true }))
      .resolves.toMatchObject({ kind: "upgraded" });
    expect(dodo.changePlan).not.toHaveBeenCalled();
  });

  test("a repeated confirm does not wait for a payment list that uses up the read window", async () => {
    serve({ paid: [percent(6000)] });
    const sub = await dodo.retrieve();
    dodo.retrieve.mockResolvedValue({ ...sub, product_id: BUSINESS.dodoProductId });
    let slowList: Promise<never> | undefined;
    dodo.listPayments.mockImplementation((query: { created_at_gte?: string }) => {
      if (query.created_at_gte) return Promise.resolve({ items: [] });
      return slowList = new Promise((resolve) => setTimeout(resolve, 20)).then(() => {
        vi.setSystemTime(NOW + 6_001);
        throw new Error("timed out");
      });
    });
    await expect((await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: true }))
      .resolves.toMatchObject({ kind: "upgraded" });
    expect(dodo.changePlan).not.toHaveBeenCalled();
    await expect(slowList).rejects.toThrow("timed out"); // Its clock change must not reach the next test.
  });

  test("a renewal between the credit and the change stops the change", async () => {
    serve({ paid: [percent(6000)] });
    const sub = await dodo.retrieve();
    dodo.retrieve.mockResolvedValueOnce(sub).mockResolvedValue({
      ...sub, previous_billing_date: END, next_billing_date: new Date(Date.parse(END) + 365 * DAY_MS).toISOString(),
    });
    await expect((await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: true }))
      .rejects.toThrow(/DODO_PLAN_CHANGE_ERROR/);
    expect(dodo.changePlan).not.toHaveBeenCalled();
  });

  test("a quote confirmed just after midnight keeps the credit it showed", async () => {
    serve({ paid: [percent(6000)] });
    const user = await setup();
    vi.setSystemTime(Date.parse("2027-01-01T23:59:30Z"));
    await user.action(api.payments.billing.upgradeToProBusiness, { confirm: false });
    const [quotedCode] = [...codes.keys()];
    vi.setSystemTime(Date.parse("2027-01-02T00:45:00Z"));
    await user.action(api.payments.billing.upgradeToProBusiness, { confirm: true });
    expect(dodo.changePlan.mock.calls[0]![1]).toMatchObject({ discount_code: quotedCode });
    expect(Date.parse(dodo.createDiscount.mock.calls[0]![0].expires_at)).toBeGreaterThan(Date.parse("2027-01-02T01:00:00Z"));
  });

  test("a quote and confirm both taken just after midnight reuse today's code without orphaning one", async () => {
    serve({ paid: [percent(6000)] });
    const user = await setup();
    vi.setSystemTime(Date.parse("2027-01-02T00:10:00Z"));
    await user.action(api.payments.billing.upgradeToProBusiness, { confirm: false });
    const [quotedCode] = [...codes.keys()];
    vi.setSystemTime(Date.parse("2027-01-02T00:20:00Z"));
    await user.action(api.payments.billing.upgradeToProBusiness, { confirm: true });
    const sent = dodo.changePlan.mock.calls[0]![1] as { discount_code: string };
    expect(sent.discount_code).toBe(quotedCode);
    expect(codes.size).toBe(1);
    expect(dodo.createDiscount).toHaveBeenCalledTimes(1);
  });

  test("confirm after preview reuses the existing code via retrieveByCode without a duplicate create call", async () => {
    serve({ paid: [percent(6000)] });
    const user = await setup();
    await user.action(api.payments.billing.upgradeToProBusiness, { confirm: false });
    expect(dodo.createDiscount).toHaveBeenCalledTimes(1);
    dodo.createDiscount.mockClear();
    await user.action(api.payments.billing.upgradeToProBusiness, { confirm: true });
    expect(dodo.createDiscount).not.toHaveBeenCalled();
    expect(dodo.retrieveByCode).toHaveBeenCalledTimes(1);
  });

  test("mid-period repricing down to $239 keeps a Black Friday buyer's $144 credit basis instead of double-discounting", async () => {
    serve({ paid: [percent(6000)], stored: 23900 });
    const basePayment = await dodo.retrievePayment();
    dodo.retrievePayment.mockResolvedValue({ ...basePayment, total_amount: 14400, tax: 0, currency: "USD" });
    const quote = await (await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: false }) as { chargeAmount: number };
    const expected = fairCharge(BUSINESS.priceCents!, 14400);
    expect(quote.chargeAmount).toBeLessThanOrEqual(expected);
    expect(quote.chargeAmount).toBeGreaterThan(expected - 40);
  });

  test("mid-period repricing below what a 20%-off customer paid ($287.99 -> $239) uses Dodo's own proration with no code", async () => {
    serve({ paid: [percent(2000)], stored: 23900 });
    const basePayment = await dodo.retrievePayment();
    dodo.retrievePayment.mockResolvedValue({ ...basePayment, total_amount: 28799, tax: 0, currency: "USD" });
    await (await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: false });
    expect(dodo.createDiscount).not.toHaveBeenCalled();
  });

  test("a mid-period price change between credit calculation and confirm stops the change", async () => {
    serve({ paid: [percent(6000)], stored: 35999 });
    const sub = await dodo.retrieve();
    dodo.retrieve.mockResolvedValueOnce(sub).mockResolvedValue({ ...sub, recurring_pre_tax_amount: 23900 });
    await expect((await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: true }))
      .rejects.toThrow(/DODO_PLAN_CHANGE_ERROR/);
    expect(dodo.changePlan).not.toHaveBeenCalled();
  });

  test("a non-credit WMCR-prefixed promo code is not skipped as a credit code", async () => {
    serve({ paid: [percent(5000, "WMCREATOR50")] });
    await (await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: false });
    expect(dodo.createDiscount).toHaveBeenCalledTimes(1);
  });

  test("a 408 or 429 from changePlan keeps the claim held until TTL", async () => {
    for (const status of [408, 429]) {
      serve({ paid: [percent(6000)] });
      dodo.changePlan.mockRejectedValueOnce(Object.assign(new Error(`${status} transient`), { status }));
      const user = await setup();
      await expect(user.action(api.payments.billing.upgradeToProBusiness, { confirm: true }))
        .rejects.toThrow(/DODO_PLAN_CHANGE_ERROR/);
      // Retry right away is blocked by the held claim.
      await expect(user.action(api.payments.billing.upgradeToProBusiness, { confirm: true }))
        .rejects.toThrow(/UPGRADE_IN_PROGRESS/);
    }
  });

  test("error logs redact live WMCR credit codes", async () => {
    serve({ paid: [percent(6000)] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    dodo.changePlan.mockRejectedValueOnce(new Error("discount WMCR0123456789AB failed"));
    await expect((await setup()).action(api.payments.billing.upgradeToProBusiness, { confirm: true }))
      .rejects.toThrow(/DODO_PLAN_CHANGE_ERROR/);
    const logged = errors.mock.calls.flat().join(" ");
    expect(logged).toContain("WMCR<redacted>");
    expect(logged).not.toContain("WMCR0123456789AB");
  });

  test("API Starter switch works across UTC midnight both for yesterday-quoted and after-midnight quotes", async () => {
    serve({ paid: [percent(6000)] });
    const user = await setup();
    vi.setSystemTime(Date.parse("2027-01-01T23:59:30Z"));
    const quote1 = await user.action(api.payments.billing.switchToApiStarter, { confirm: false }) as { chargeAmount: number; currency: string };
    vi.setSystemTime(Date.parse("2027-01-02T00:45:00Z"));
    await expect(user.action(api.payments.billing.switchToApiStarter, {
      confirm: true, acceptedChargeAmount: quote1.chargeAmount, acceptedChargeCurrency: quote1.currency,
    })).resolves.toMatchObject({ kind: "upgraded" });

    codes.clear();
    dodo.changePlan.mockClear();
    const user2 = await setup();
    vi.setSystemTime(Date.parse("2027-01-02T00:10:00Z"));
    const quote2 = await user2.action(api.payments.billing.switchToApiStarter, { confirm: false }) as { chargeAmount: number; currency: string };
    vi.setSystemTime(Date.parse("2027-01-02T00:20:00Z"));
    await expect(user2.action(api.payments.billing.switchToApiStarter, {
      confirm: true, acceptedChargeAmount: quote2.chargeAmount, acceptedChargeCurrency: quote2.currency,
    })).resolves.toMatchObject({ kind: "upgraded" });
    expect(codes.size).toBe(1);
  });
});

describe("planChangeCredit helpers", () => {
  const payment = (id: string, startsAt: string, createdAt = startsAt) => ({
    payment_id: id, created_at: createdAt, service_periods: [{ subscription_id: "sub_credit", starts_at: startsAt }],
  });

  test("the period's payment is matched by its start, else the one closest after period start is used", () => {
    const older = payment("pay_old", "2025-10-20T12:00:00Z");
    const current = payment("pay_now", START);
    expect(findPeriodPaymentId([older, current], "sub_credit", START)).toBe("pay_now");
    expect(findPeriodPaymentId([current, older], "sub_credit", START)).toBe("pay_now");
    const late = { payment_id: "pay_late", created_at: "2026-10-22T12:00:00Z", service_periods: null };
    const laterAddon = { payment_id: "pay_mid", created_at: "2026-12-01T12:00:00Z", service_periods: null };
    expect(findPeriodPaymentId([older, laterAddon, late], "sub_credit", START)).toBe("pay_late");
    expect(findPeriodPaymentId([{ status: "succeeded" } as never], "sub_credit", START)).toBeNull();
    // A renewal between the two reads: the list still ends at the last period's payment.
    expect(findPeriodPaymentId([older], "sub_credit", START)).toBeNull();
    const justBefore = { payment_id: "pay_before", created_at: new Date(Date.parse(START) - 60_000).toISOString(), service_periods: null };
    expect(findPeriodPaymentId([justBefore], "sub_credit", START)).toBeNull();
  });

  test("paidPreTaxAmount normalizes tax-inclusive payments to pre-tax and skips WMCR-credited payments", () => {
    expect(paidPreTaxAmount({ currency: "EUR", tax_inclusive: true }, { total_amount: 18000, tax: 3000, currency: "EUR" })).toBe(15000);
    expect(paidPreTaxAmount({ currency: "EUR", tax_inclusive: true }, { total_amount: 18000, tax: null, currency: "EUR" })).toBeNull();
    expect(paidPreTaxAmount({ currency: "USD", tax_inclusive: false }, {
      total_amount: 14400, tax: 0, currency: "USD", discounts: [{ code: "WMCR0123456789AB" }],
    })).toBeNull();
    expect(redactPlanChangeCreditCodes("bad code WMCR0123456789AB and WMCREATOR50")).toBe("bad code WMCR<redacted> and WMCREATOR50");
  });

  test("a used-up discount counts for the period it paid for, not for the stored price", () => {
    const usedUp = { discounts: [{ type: "percentage", amount: 6000, cycles_remaining: 0 }] };
    expect(periodPriceShare(usedUp, usedUp)).toBeCloseTo(0.4);
  });

  // Live on 2027-01-01: a code past its expiry keeps lowering the price while cycles remain.
  test("an expired code with cycles left still lowers the stored price", () => {
    const held = { discounts: [{ type: "percentage", amount: 3000, cycles_remaining: 2, expires_at: "2026-06-29T00:00:00Z" }] };
    expect(periodPriceShare(held, held)).toBe(1);
  });

  test("the credit is the same all day and refuses numbers that make no sense", () => {
    const base = { storedPrice: 30000, share: 0.4, newPrice: 45000, periodStart: START, periodEnd: END };
    const at = (iso: string) => planChangeCreditBps({ ...base, now: Date.parse(iso) });
    expect(at("2027-01-01T00:00:00Z")).toBe(at("2027-01-01T23:59:59Z"));
    expect(at("2027-01-02T00:00:00Z")!).toBeLessThan(at("2027-01-01T23:59:59Z")!);
    expect(planChangeCreditBps({ ...base, newPrice: 5000, now: NOW })).toBeNull();
    expect(planChangeCreditBps({ ...base, periodEnd: START, now: NOW })).toBeNull();
  });
});
