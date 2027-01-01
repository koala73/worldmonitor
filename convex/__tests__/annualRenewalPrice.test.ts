import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import { setResendRetrySleepForTests } from "../lib/resendEmail";
import {
  buildAnnualRenewalPriceDropEmail,
  decideRenewalMove,
  RUN_BUDGET_MS,
  type RenewalPreview,
  type RenewalSubscription,
  skipReason,
} from "../payments/annualRenewalPrice";
import schema from "../schema";

const dodo = vi.hoisted(() => ({
  list: vi.fn(), retrieve: vi.fn(), previewChangePlan: vi.fn(), changePlan: vi.fn(),
}));
vi.mock("dodopayments", async (importOriginal) => ({
  ...await importOriginal<typeof import("dodopayments")>(),
  DodoPayments: class {
    subscriptions = dodo;
  },
}));

const modules = import.meta.glob("../**/*.ts");
const reprice = internal.payments.annualRenewalPrice.repriceAnnualRenewals;
const DAY_MS = 86_400_000;
const NOW = Date.parse("2027-04-10T09:10:00Z");
const PRODUCT = PRODUCT_CATALOG.pro_annual!.dodoProductId!;
const LIST = PRODUCT_CATALOG.pro_annual!.priceCents!;

function sub(id: string, overrides: Partial<RenewalSubscription> = {}): RenewalSubscription {
  return {
    subscription_id: id,
    product_id: PRODUCT,
    status: "active",
    quantity: 1,
    currency: "USD",
    recurring_pre_tax_amount: 39999,
    tax_inclusive: false,
    created_at: "2026-04-27T06:00:00Z",
    previous_billing_date: "2026-04-27T06:00:00Z",
    next_billing_date: new Date(NOW + 20 * DAY_MS).toISOString(),
    cancel_at_next_billing_date: false,
    addons: [],
    scheduled_change: null,
    ...overrides,
  };
}

function quote(of: RenewalSubscription, overrides: {
  charge?: number; credits?: number; price?: number; currency?: string; date?: string; next?: { amount: number; tax: number | null } | null;
} = {}): RenewalPreview {
  const price = overrides.price ?? LIST;
  return {
    immediate_charge: { summary: { total_amount: overrides.charge ?? 0, customer_credits: overrides.credits ?? 0 } },
    new_plan: {
      recurring_pre_tax_amount: price,
      currency: overrides.currency ?? of.currency,
      next_billing_date: overrides.date ?? of.next_billing_date,
    },
    future_payments: overrides.next === null ? [] : [overrides.next ?? { amount: price, tax: 0 }],
  };
}

describe("which subscriptions are due", () => {
  test.each([
    ["renews inside 30 days", {}, null],
    ["renews later", { next_billing_date: new Date(NOW + 31 * DAY_MS).toISOString() }, "not_due"],
    ["is set to cancel", { cancel_at_next_billing_date: true }, "cancelling"],
    ["was sold after the price change", { created_at: "2027-01-01T10:39:21Z" }, "sold_at_current_price"],
    ["was sold minutes before the price change", { created_at: "2027-01-01T10:10:04Z" }, null],
    // Left alone once for a cheaper discount; the old list price returns when that ends.
    ["already renewed once since the price change", { previous_billing_date: "2028-04-27T06:00:00Z" }, null],
    ["is another product", { product_id: "pdt_other" }, "other_product"],
    ["is on hold", { status: "on_hold" }, "not_active"],
    ["has add-ons", { addons: [{}] }, "has_addons"],
    ["has a change scheduled", { scheduled_change: {} }, "has_scheduled_change"],
  ])("%s", (_name, overrides, expected) => {
    expect(skipReason(sub("sub_1", overrides), NOW, false)).toBe(expected);
  });

  test("a named subscription may renew later, and every other check still holds", () => {
    const later = { next_billing_date: new Date(NOW + 200 * DAY_MS).toISOString() };
    expect(skipReason(sub("sub_1", later), NOW, true)).toBeNull();
    expect(skipReason(sub("sub_1", { ...later, cancel_at_next_billing_date: true }), NOW, true)).toBe("cancelling");
  });
});

describe("whether to move one", () => {
  const usd = sub("sub_1");
  test("moves a customer who will pay less", () => {
    expect(decideRenewalMove(usd, quote(usd))).toEqual({ action: "move", newAmount: LIST });
  });

  // Live amounts from 2027-01-01: an older price that includes tax.
  test("keeps a tax-inclusive price that is already lower than the new price plus tax", () => {
    const eur = sub("sub_eur", { currency: "EUR", recurring_pre_tax_amount: 23755, tax_inclusive: true });
    expect(decideRenewalMove(eur, quote(eur, { price: 22670, next: { amount: 26978, tax: 4307 } }))).toEqual({ action: "keep" });
  });

  // Live: a listed cycle is one not used yet, so the stored price is the next bill.
  test("keeps a discounted renewal that is cheaper than the new price", () => {
    const discounted = sub("sub_1", { recurring_pre_tax_amount: 20000 });
    expect(decideRenewalMove(discounted, quote(discounted))).toEqual({ action: "keep" });
  });

  test("moves a tax-inclusive price that falls even with tax added", () => {
    const gbp = sub("sub_gbp", { currency: "GBP", recurring_pre_tax_amount: 29554, tax_inclusive: true });
    expect(decideRenewalMove(gbp, quote(gbp, { price: 18854, next: { amount: 22625, tax: 3771 } }))).toMatchObject({ action: "move" });
  });

  test("reads the tax rate, not the amount, when the next payment is in another currency", () => {
    const inclusive = sub("sub_chf", { tax_inclusive: true });
    expect(decideRenewalMove(inclusive, quote(inclusive, { next: { amount: 23512, tax: 1762 } }))).toMatchObject({ action: "move" });
    const cheap = sub("sub_chf", { tax_inclusive: true, recurring_pre_tax_amount: 25000 });
    expect(decideRenewalMove(cheap, quote(cheap, { next: { amount: 23512, tax: 1762 } }))).toEqual({ action: "keep" });
  });

  test("refuses a tax-inclusive price when the tax on the next payment is not quoted", () => {
    const inclusive = sub("sub_eur", { currency: "EUR", recurring_pre_tax_amount: 26000, tax_inclusive: true });
    expect(decideRenewalMove(inclusive, quote(inclusive, { price: 22670, next: { amount: 22670, tax: null } })))
      .toMatchObject({ action: "refuse" });
  });

  test("a moved subscription is not moved again when the exchange rate shifts", () => {
    const moved = sub("sub_eur", { currency: "EUR", recurring_pre_tax_amount: 22670 });
    expect(decideRenewalMove(moved, quote(moved, { price: 22100 }))).toEqual({ action: "keep" });
  });

  test("moves a 20% retention-offer customer ($287.99 -> $239) when the discount is dropped, and refuses if the quote keeps a discount or mismatches next payment", () => {
    const retention = sub("sub_ret", { recurring_pre_tax_amount: 28799, discount_id: "dsc_ret", discounts: [{ cycles_remaining: 1 }] });
    expect(decideRenewalMove(retention, quote(retention))).toEqual({ action: "move", newAmount: LIST });
    const keptDiscount: RenewalPreview = {
      ...quote(retention),
      new_plan: { ...quote(retention).new_plan, discount_id: "dsc_ret", discounts: [{ cycles_remaining: 1 }] },
    };
    expect(decideRenewalMove(retention, keptDiscount)).toMatchObject({ action: "refuse" });
    const mismatchedNext: RenewalPreview = {
      ...quote(retention),
      future_payments: [{ amount: 19120, tax: 0, currency: "USD" }],
    };
    expect(decideRenewalMove(retention, mismatchedNext)).toMatchObject({ action: "refuse" });
  });

  test("refuses degenerate next-payment tax/amount quotes instead of collapsing taxRate to zero", () => {
    const inclusive = sub("sub_eur", { currency: "EUR", recurring_pre_tax_amount: 26000, tax_inclusive: true });
    expect(decideRenewalMove(inclusive, quote(inclusive, { price: 22670, next: { amount: 0, tax: 0 } }))).toMatchObject({ action: "refuse" });
    expect(decideRenewalMove(inclusive, quote(inclusive, { price: 22670, next: { amount: 4000, tax: 4000 } }))).toMatchObject({ action: "refuse" });
    expect(decideRenewalMove(inclusive, quote(inclusive, { price: 22670, next: { amount: 22670, tax: -10 } }))).toMatchObject({ action: "refuse" });
  });

  test.each([
    ["a charge", { charge: 1 }],
    ["a credit", { credits: 500 }],
    ["a moved renewal date", { date: "2028-04-10T00:00:00Z" }],
    ["another currency", { currency: "EUR" }],
    ["a price that is not the catalog's", { price: LIST - 100 }],
    ["no quoted next payment", { next: null }],
  ])("refuses a quote with %s", (_name, overrides) => {
    expect(decideRenewalMove(usd, quote(usd, overrides))).toMatchObject({ action: "refuse" });
  });
});

describe("repriceAnnualRenewals", () => {
  let store: Map<string, RenewalSubscription>;
  let errors: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubEnv("DODO_API_KEY", "test-key");
    vi.stubEnv("ANNUAL_RENEWAL_REPRICING_ENABLED", "");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    store = new Map();
    dodo.list.mockImplementation(async function* () { yield* [...store.values()].map((s) => ({ ...s })); });
    dodo.retrieve.mockImplementation(async (id: string) => ({ ...store.get(id)! }));
    dodo.previewChangePlan.mockImplementation(async (id: string) => quote(store.get(id)!));
    dodo.changePlan.mockImplementation(async (id: string) => {
      store.set(id, {
        ...store.get(id)!,
        recurring_pre_tax_amount: LIST,
        previous_billing_date: new Date(Date.now()).toISOString(),
      });
    });
  });
  afterEach(() => {
    for (const mock of Object.values(dodo)) mock.mockReset();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const add = (...subs: RenewalSubscription[]) => { for (const s of subs) store.set(s.subscription_id, s); };
  /** As Dodo shows a subscription after the move. */
  const movedSub = (id: string, email: string, overrides: Partial<RenewalSubscription> = {}) =>
    sub(id, { recurring_pre_tax_amount: LIST, customer: { email }, ...overrides });
  const insertRow = (
    t: ReturnType<typeof convexTest>,
    id: string,
    payloadEmail: string | null,
    fields: { updatedAt?: number; billingEmailOverride?: { email: string; observedAt: number }; userId?: string } = {},
  ) => t.run((ctx) => ctx.db.insert("subscriptions", {
    userId: `user_${id}`,
    dodoSubscriptionId: id,
    dodoProductId: PRODUCT,
    planKey: "pro_annual",
    status: "active",
    currentPeriodStart: NOW - 300 * DAY_MS,
    currentPeriodEnd: NOW + 20 * DAY_MS,
    rawPayload: payloadEmail === null ? {} : { customer: { email: payloadEmail } },
    updatedAt: NOW - 1000,
    ...fields,
  }));
  const send = internal.payments.annualRenewalPrice.sendAnnualRenewalPriceDropEmail;
  const notice = (id: string) => ({
    dodoSubscriptionId: id, newAmountMinor: LIST, currency: "USD",
    nextBillingDateIso: new Date(NOW + 20 * DAY_MS).toISOString(),
  });
  const mockResend = (respond: () => Response | Promise<Response>) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubEnv("RESEND_API_KEY", "re_test");
    return vi.spyOn(globalThis, "fetch").mockImplementation(async () => respond());
  };
  const ok = () => new Response(JSON.stringify({ id: "em_ok" }), { status: 200 });
  const posted = (mock: { mock: { calls: unknown[][] } }, call = 0) =>
    JSON.parse(String((mock.mock.calls[call]![1] as RequestInit).body)) as { to: string[]; html: string };
  const claims = (t: ReturnType<typeof convexTest>) => t.run((ctx) => ctx.db.query("proBusinessUpgradeClaims").collect());

  test("only reports while the switch is off", async () => {
    add(sub("sub_1"));
    const result = await convexTest(schema, modules).action(reprice, {});
    expect(result).toMatchObject({ applied: false, due: 1, wouldMove: ["sub_1"], moved: [] });
    expect(dodo.changePlan).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  test("reports an error when the switch is still off and an old-price renewal is close", async () => {
    add(sub("sub_1", { next_billing_date: new Date(NOW + 13 * DAY_MS).toISOString() }));
    await convexTest(schema, modules).action(reprice, {});
    expect(errors.mock.calls.flat().join(" ")).toMatch(/is off and 1 subscription/);
  });

  test("moves the due ones for free, leaves the rest, and a second run does nothing", async () => {
    vi.stubEnv("ANNUAL_RENEWAL_REPRICING_ENABLED", "true");
    add(
      sub("sub_due"),
      sub("sub_later", { next_billing_date: new Date(NOW + 90 * DAY_MS).toISOString() }),
      sub("sub_cancelling", { cancel_at_next_billing_date: true }),
    );
    const t = convexTest(schema, modules);
    expect(await t.action(reprice, {})).toMatchObject({ applied: true, due: 1, moved: ["sub_due"], failed: [] });
    expect(dodo.changePlan.mock.calls).toEqual([["sub_due", {
      product_id: PRODUCT, quantity: 1, proration_billing_mode: "do_not_bill", effective_at: "immediately",
    }]]);
    expect(await claims(t)).toEqual([]);
    expect(await t.action(reprice, {})).toMatchObject({ moved: [], kept: ["sub_due"] });
    expect(dodo.changePlan).toHaveBeenCalledTimes(1);
  });

  test("one failure is reported, releases its claim, and does not stop the others", async () => {
    add(sub("sub_bad", { next_billing_date: new Date(NOW + 5 * DAY_MS).toISOString() }), sub("sub_good"));
    const change = dodo.changePlan.getMockImplementation()!;
    dodo.changePlan.mockImplementation(async (id: string) => {
      if (id === "sub_bad") throw Object.assign(new Error("422 refused"), { status: 422 });
      return change(id);
    });
    const t = convexTest(schema, modules);
    expect(await t.action(reprice, { apply: true })).toMatchObject({
      moved: ["sub_good"], failed: [{ subscriptionId: "sub_bad", reason: "422 refused" }],
    });
    expect(errors.mock.calls.flat().join(" ")).toContain("sub_bad");
    expect(await claims(t)).toEqual([]);
  });

  test.each([
    ["Dodo accepts but does not show", () => dodo.changePlan.mockResolvedValue(undefined)],
    ["Dodo answers with a 408", () => dodo.changePlan.mockRejectedValue(Object.assign(new Error("408"), { status: 408 }))],
    ["Dodo answers with a 409", () => dodo.changePlan.mockRejectedValue(Object.assign(new Error("409"), { status: 409 }))],
    ["Dodo answers with a 429", () => dodo.changePlan.mockRejectedValue(Object.assign(new Error("429"), { status: 429 }))],
    ["Dodo answers with a 503", () => dodo.changePlan.mockRejectedValue(Object.assign(new Error("503"), { status: 503 }))],
    ["times out", () => dodo.changePlan.mockRejectedValue(new Error("timed out"))],
  ])("a change that %s is a failure and keeps the claim, since it may still apply", async (_name, arrange) => {
    add(sub("sub_1"));
    arrange();
    const t = convexTest(schema, modules);
    expect(await t.action(reprice, { apply: true })).toMatchObject({ moved: [], failed: [{ subscriptionId: "sub_1" }] });
    expect(await claims(t)).toHaveLength(1);
  });

  test("a read-back that still carries an active discount or wrong product is a failure and keeps the claim", async () => {
    add(sub("sub_1", { recurring_pre_tax_amount: 28799, discount_id: "dsc_ret", discounts: [{ cycles_remaining: 1 }] }));
    dodo.changePlan.mockImplementation(async (id: string) => {
      store.set(id, { ...store.get(id)!, recurring_pre_tax_amount: LIST, discount_id: "dsc_ret", discounts: [{ cycles_remaining: 1 }] });
    });
    const t = convexTest(schema, modules);
    expect(await t.action(reprice, { apply: true })).toMatchObject({ moved: [], failed: [{ subscriptionId: "sub_1" }] });
    expect(await claims(t)).toHaveLength(1);
  });

  test("a transient subscriptions.list blip is retried once and succeeds", async () => {
    add(sub("sub_1"));
    let calls = 0;
    dodo.list.mockImplementation(async function* () {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("503 transient"), { status: 503 });
      yield* [...store.values()].map((s) => ({ ...s }));
    });
    expect(await convexTest(schema, modules).action(reprice, { apply: true })).toMatchObject({ moved: ["sub_1"], failed: [] });
    expect(calls).toBe(2);
  });

  test("remaining due subscriptions are recorded as out of time once RUN_BUDGET_MS elapses", async () => {
    add(sub("sub_1"), sub("sub_2"));
    dodo.changePlan.mockImplementation(async (id: string) => {
      store.set(id, { ...store.get(id)!, recurring_pre_tax_amount: LIST });
      vi.setSystemTime(NOW + RUN_BUDGET_MS + 1);
    });
    expect(await convexTest(schema, modules).action(reprice, { apply: true })).toMatchObject({
      moved: ["sub_1"],
      failed: [{ subscriptionId: "sub_2", reason: "run out of time" }],
    });
  });

  test("a run that only reports sees add-ons the listing leaves out", async () => {
    add(sub("sub_1", { addons: [{}] }));
    dodo.list.mockImplementation(async function* () { yield { ...store.get("sub_1")!, addons: undefined }; });
    expect(await convexTest(schema, modules).action(reprice, {})).toMatchObject({ applied: false, wouldMove: [] });
  });

  test("naming a subscription only reports, even with the switch on", async () => {
    vi.stubEnv("ANNUAL_RENEWAL_REPRICING_ENABLED", "true");
    add(sub("sub_1", { next_billing_date: new Date(NOW + 5 * DAY_MS).toISOString() }));
    expect(await convexTest(schema, modules).action(reprice, { subscriptionId: "sub_1" })).toMatchObject({
      applied: false, wouldMove: ["sub_1"], moved: [],
    });
    expect(dodo.changePlan).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled(); // the switch is on
  });

  test("succeeds and releases the claim when Dodo resets previous_billing_date to now while keeping next_billing_date", async () => {
    add(sub("sub_1"));
    dodo.changePlan.mockImplementation(async (id: string) => {
      store.set(id, {
        ...store.get(id)!,
        recurring_pre_tax_amount: LIST,
        tax_inclusive: false,
        previous_billing_date: new Date(NOW).toISOString(),
      });
    });
    const t = convexTest(schema, modules);
    expect(await t.action(reprice, { apply: true })).toMatchObject({
      moved: ["sub_1"], failed: [],
    });
    expect(await claims(t)).toEqual([]);
  });

  test("a move that shifts next_billing_date is a failure and keeps the claim", async () => {
    add(sub("sub_1"));
    dodo.changePlan.mockImplementation(async (id: string) => {
      store.set(id, {
        ...store.get(id)!,
        recurring_pre_tax_amount: LIST,
        previous_billing_date: new Date(NOW).toISOString(),
        next_billing_date: new Date(NOW + 365 * DAY_MS).toISOString(),
      });
    });
    const t = convexTest(schema, modules);
    expect(await t.action(reprice, { apply: true })).toMatchObject({
      moved: [], failed: [{ subscriptionId: "sub_1" }],
    });
    expect(await claims(t)).toHaveLength(1);
  });

  test("leaves a subscription alone while the customer's own change is running", async () => {
    add(sub("sub_1"));
    const t = convexTest(schema, modules);
    await t.run((ctx) => ctx.db.insert("proBusinessUpgradeClaims", { dodoSubscriptionId: "sub_1", claimedAt: NOW - 1000 }));
    expect(await t.action(reprice, { apply: true })).toMatchObject({ busy: ["sub_1"], moved: [] });
    expect(dodo.changePlan).not.toHaveBeenCalled();
    expect(await claims(t)).toHaveLength(1);
  });

  test("sees a cancellation made after the listing", async () => {
    add(sub("sub_1"));
    dodo.retrieve.mockResolvedValue(sub("sub_1", { cancel_at_next_billing_date: true }));
    expect(await convexTest(schema, modules).action(reprice, { apply: true })).toMatchObject({ moved: [], failed: [] });
    expect(dodo.changePlan).not.toHaveBeenCalled();
  });

  test("a named subscription moves alone, before its window", async () => {
    add(sub("sub_1", { next_billing_date: new Date(NOW + 200 * DAY_MS).toISOString() }), sub("sub_2"));
    const t = convexTest(schema, modules);
    expect(await t.action(reprice, { subscriptionId: "sub_1", apply: true })).toMatchObject({ due: 1, moved: ["sub_1"] });
    expect(dodo.list).not.toHaveBeenCalled();
    add(sub("sub_3", { cancel_at_next_billing_date: true }));
    await expect(t.action(reprice, { subscriptionId: "sub_3", apply: true })).rejects.toThrow(/cancelling/);
  });

  test("an empty or whitespace-only subscriptionId is rejected instead of entering bulk mode", async () => {
    add(
      sub("sub_1", { next_billing_date: new Date(NOW + 200 * DAY_MS).toISOString() }),
      sub("sub_2", { next_billing_date: new Date(NOW + 220 * DAY_MS).toISOString() }),
    );
    const t = convexTest(schema, modules);
    for (const subscriptionId of ["", "   "]) {
      await expect(t.action(reprice, { subscriptionId, apply: true })).rejects.toThrow(/empty_subscription_id/);
    }
    expect(dodo.list).not.toHaveBeenCalled();
    expect(dodo.changePlan).not.toHaveBeenCalled();
  });

  test("final claim release does not delete a newer customer claim that replaced the job's claim", async () => {
    add(sub("sub_race"));
    const t = convexTest(schema, modules);
    const customerClaimedAt = NOW + 500;
    dodo.changePlan.mockImplementation(async (id: string) => {
      store.set(id, { ...store.get(id)!, recurring_pre_tax_amount: LIST });
      // Simulate the job's claim being replaced by a newer customer claim before
      // read-back finishes (e.g. reclaimed after TTL expiry during a slow call).
      await t.run(async (ctx) => {
        const existing = await ctx.db
          .query("proBusinessUpgradeClaims")
          .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", id))
          .first();
        if (existing) await ctx.db.delete(existing._id);
        await ctx.db.insert("proBusinessUpgradeClaims", {
          dodoSubscriptionId: id,
          claimedAt: customerClaimedAt,
        });
      });
    });
    expect(await t.action(reprice, { apply: true })).toMatchObject({ moved: ["sub_race"], failed: [] });
    expect(await claims(t)).toMatchObject([{ dodoSubscriptionId: "sub_race", claimedAt: customerClaimedAt }]);
  });

  test("buildAnnualRenewalPriceDropEmail formats UTC date, currency, and explains Dodo's $0 receipt", () => {
    const usdEmail = buildAnnualRenewalPriceDropEmail({
      newAmountMinor: 23900,
      currency: "USD",
      nextBillingDateIso: "2027-04-28T08:32:47Z",
    });
    expect(usdEmail.subject).toMatch(/lowered/i);
    expect(usdEmail.html).toContain("$239.00 USD");
    expect(usdEmail.html).toContain("28 April 2027");
    expect(usdEmail.html).toContain("You were not charged for this change.");
    expect(usdEmail.html).toContain("$0 receipt");
    expect(usdEmail.html).toContain("https://www.worldmonitor.app");

    const gbpEmail = buildAnnualRenewalPriceDropEmail({
      newAmountMinor: 18854,
      currency: "GBP",
      nextBillingDateIso: "2027-04-27T06:18:26Z",
    });
    // The heading says the price is before tax: a customer who used to have tax
    // included pays more than this figure.
    expect(gbpEmail.html).toContain("Your Pro Yearly renewal is now £188.54 GBP before tax.");
    // No list price: it would go stale with the catalog and is in dollars.
    expect(gbpEmail.html.replace("$0 receipt", "")).not.toContain("$");
    expect(gbpEmail.html).toContain("27 April 2027");
  });

  test("schedules one transactional price-drop email after releasing the claim and sends none on report-only or kept runs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ id: "em_1" }), { status: 200 }));
    add(sub("sub_mail", { customer: { email: "buyer@example.com" } }));
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: "user_mail",
        dodoSubscriptionId: "sub_mail",
        dodoProductId: PRODUCT,
        planKey: "pro_annual",
        status: "active",
        currentPeriodStart: NOW - 300 * DAY_MS,
        currentPeriodEnd: NOW + 20 * DAY_MS,
        rawPayload: { customer: { email: "buyer@example.com" } },
        updatedAt: NOW - 1000,
      });
    });

    // Report-only schedules and sends no email.
    expect(await t.action(reprice, {})).toMatchObject({ applied: false, wouldMove: ["sub_mail"], emailsScheduled: [] });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).not.toHaveBeenCalled();

    // Apply moves, releases the claim BEFORE the scheduled email runs, and schedules the notice.
    expect(await t.action(reprice, { apply: true })).toMatchObject({
      moved: ["sub_mail"], emailsScheduled: ["sub_mail"], failed: [],
    });
    expect(await claims(t)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://api.resend.com/emails");
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBe("annual-renewal-reprice-sub_mail-2027-04-30");
    const body = JSON.parse(String((init as RequestInit).body));
    expect(body.to).toEqual(["buyer@example.com"]);
    expect(body.reply_to).toBe("support@worldmonitor.app");
    expect(body.html).toContain("$239.00 USD");

    // Second run returns kept and schedules nothing.
    expect(await t.action(reprice, { apply: true })).toMatchObject({ moved: [], kept: ["sub_mail"], emailsScheduled: [] });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("prefers billingEmailOverride, and skips a missing row, a deleting account or a hard-bounced address", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ id: "em_2" }), { status: 200 }));
    add(
      sub("sub_override", { customer: { email: "old@example.com" } }),
      sub("sub_deleting", { customer: { email: "deleting@example.com" } }),
      sub("sub_bounced", { customer: { email: "bounced@example.com" } }),
      sub("sub_no_row", { customer: { email: "no-row@example.com" } }),
    );
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: "user_override",
        dodoSubscriptionId: "sub_override",
        dodoProductId: PRODUCT,
        planKey: "pro_annual",
        status: "active",
        currentPeriodStart: NOW - 300 * DAY_MS,
        currentPeriodEnd: NOW + 20 * DAY_MS,
        rawPayload: { customer: { email: "old@example.com" } },
        billingEmailOverride: { email: "repaired@example.com", observedAt: NOW + 1000 },
        updatedAt: NOW - 1000,
      });
      await ctx.db.insert("subscriptions", {
        userId: "user_deleting",
        dodoSubscriptionId: "sub_deleting",
        dodoProductId: PRODUCT,
        planKey: "pro_annual",
        status: "active",
        currentPeriodStart: NOW - 300 * DAY_MS,
        currentPeriodEnd: NOW + 20 * DAY_MS,
        rawPayload: { customer: { email: "deleting@example.com" } },
        updatedAt: NOW - 1000,
      });
      await ctx.db.insert("subscriptions", {
        userId: "user_bounced",
        dodoSubscriptionId: "sub_bounced",
        dodoProductId: PRODUCT,
        planKey: "pro_annual",
        status: "active",
        currentPeriodStart: NOW - 300 * DAY_MS,
        currentPeriodEnd: NOW + 20 * DAY_MS,
        rawPayload: { customer: { email: "bounced@example.com" } },
        updatedAt: NOW - 1000,
      });
      await ctx.db.insert("accountDeletions", {
        userId: "user_deleting",
        userIdHash: "hash_deleting",
        source: "self",
        status: "pending",
        step: "external",
        startedAt: NOW - 500,
        updatedAt: NOW - 500,
        externalAttempts: 0,
      });
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: "bounced@example.com",
        reason: "bounce",
        source: "resend_webhook",
        suppressedAt: NOW - 1000,
      });
    });

    const result = await t.action(reprice, { apply: true });
    expect(result.moved.sort()).toEqual(["sub_bounced", "sub_deleting", "sub_no_row", "sub_override"]);
    expect(result.failed).toEqual([]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
    expect(body.to).toEqual(["repaired@example.com"]);
  });

  test("aborts a Resend 429 retry when account deletion begins during the backoff wait", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    add(movedSub("sub_retry_del", "retry-del@example.com"));
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: "user_retry_del",
        dodoSubscriptionId: "sub_retry_del",
        dodoProductId: PRODUCT,
        planKey: "pro_annual",
        status: "active",
        currentPeriodStart: NOW - 300 * DAY_MS,
        currentPeriodEnd: NOW + 20 * DAY_MS,
        rawPayload: { customer: { email: "retry-del@example.com" } },
        updatedAt: NOW - 1000,
      });
    });
    const restoreSleep = setResendRetrySleepForTests(async () => {
      await t.run(async (ctx) => {
        await ctx.db.insert("accountDeletions", {
          userId: "user_retry_del",
          userIdHash: "hash_retry_del",
          source: "self",
          status: "pending",
          step: "external",
          startedAt: NOW,
          updatedAt: NOW,
          externalAttempts: 0,
        });
      });
    });
    try {
      const fetchMock = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: "should_not_send" }), { status: 200 }));
      const out = await t.action(internal.payments.annualRenewalPrice.sendAnnualRenewalPriceDropEmail, {
        dodoSubscriptionId: "sub_retry_del",
        newAmountMinor: LIST,
        currency: "USD",
        nextBillingDateIso: new Date(NOW + 20 * DAY_MS).toISOString(),
      });
      expect(out).toEqual({ sent: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      restoreSleep();
    }
  });

  test("re-enqueues to the repaired email if billingEmailOverride changes during a 429 backoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubEnv("RESEND_API_KEY", "re_test");
    add(movedSub("sub_retry_repair", "old-repair@example.com"));
    const t = convexTest(schema, modules);
    let subDocId!: string;
    await t.run(async (ctx) => {
      subDocId = await ctx.db.insert("subscriptions", {
        userId: "user_retry_repair",
        dodoSubscriptionId: "sub_retry_repair",
        dodoProductId: PRODUCT,
        planKey: "pro_annual",
        status: "active",
        currentPeriodStart: NOW - 300 * DAY_MS,
        currentPeriodEnd: NOW + 20 * DAY_MS,
        rawPayload: { customer: { email: "old-repair@example.com" } },
        updatedAt: NOW - 1000,
      });
    });
    const restoreSleep = setResendRetrySleepForTests(async () => {
      await t.run(async (ctx) => {
        await ctx.db.patch(subDocId as never, {
          billingEmailOverride: { email: "new-repair@example.com", observedAt: NOW + 1000 },
        });
      });
    });
    try {
      const fetchMock = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: "em_repaired" }), { status: 200 }));
      const out = await t.action(internal.payments.annualRenewalPrice.sendAnnualRenewalPriceDropEmail, {
        dodoSubscriptionId: "sub_retry_repair",
        newAmountMinor: LIST,
        currency: "USD",
        nextBillingDateIso: new Date(NOW + 20 * DAY_MS).toISOString(),
      });
      expect(out).toEqual({ sent: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const retryBody = JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body));
      expect(retryBody.to).toEqual(["new-repair@example.com"]);
      const firstHeaders = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
      const retryHeaders = (fetchMock.mock.calls[1]![1] as RequestInit).headers as Record<string, string>;
      expect(retryHeaders["Idempotency-Key"]).toBe(firstHeaders["Idempotency-Key"]);
    } finally {
      restoreSleep();
    }
  });

  test("retries transient Resend 5xx failures under the same idempotency key without failing the move or blocking later subscriptions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("upstream error", { status: 500 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "em_second" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "em_first_retry" }), { status: 200 }));
    add(
      sub("sub_first", { next_billing_date: new Date(NOW + 5 * DAY_MS).toISOString(), customer: { email: "first@example.com" } }),
      sub("sub_second", { next_billing_date: new Date(NOW + 10 * DAY_MS).toISOString(), customer: { email: "second@example.com" } }),
    );
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      for (const [id, email, userId] of [
        ["sub_first", "first@example.com", "u1"],
        ["sub_second", "second@example.com", "u2"],
      ] as const) {
        await ctx.db.insert("subscriptions", {
          userId,
          dodoSubscriptionId: id,
          dodoProductId: PRODUCT,
          planKey: "pro_annual",
          status: "active",
          currentPeriodStart: NOW - 300 * DAY_MS,
          currentPeriodEnd: NOW + 10 * DAY_MS,
          rawPayload: { customer: { email } },
          updatedAt: NOW - 1000,
        });
      }
    });
    expect(await t.action(reprice, { apply: true })).toMatchObject({
      moved: ["sub_first", "sub_second"],
      emailsScheduled: ["sub_first", "sub_second"],
      failed: [],
    });
    expect(await claims(t)).toEqual([]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(errors.mock.calls.flat().join(" ")).toContain("sub_first");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const firstHeaders = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    const retryHeaders = (fetchMock.mock.calls[2]![1] as RequestInit).headers as Record<string, string>;
    expect(retryHeaders["Idempotency-Key"]).toBe(firstHeaders["Idempotency-Key"]);
  });

  test("a missing row stops the notice even if a customers row has the address", async () => {
    const t = convexTest(schema, modules);
    await t.run((ctx) => ctx.db.insert("customers", {
      userId: "user_reused_cust", dodoCustomerId: "cus_reused", email: "live-account@example.com",
      createdAt: NOW - 300 * DAY_MS, updatedAt: NOW - 300 * DAY_MS,
    }));
    expect(await t.query(internal.payments.annualRenewalPrice.resolveRenewalEmailRecipient, {
      dodoSubscriptionId: "sub_missing_row", dodoEmail: "live-account@example.com",
    })).toEqual({ email: null, reason: "no_subscription_row" });
  });

  const failed = (status: number, body = "error") => () => new Response(body, { status });
  test.each([
    ["a rejected address", failed(422), 1],
    ["a reused key with other content", failed(409, '{"name":"invalid_idempotent_request"}'), 1],
    ["an earlier attempt still in flight", failed(409, '{"name":"concurrent_idempotent_requests"}'), 5],
    ["a server error", failed(500), 5],
    ["a network error", () => Promise.reject(new TypeError("fetch failed")), 5],
    // The shared sender already posts 4 times for each rate-limited attempt.
    ["a rate limit", failed(429), 20],
  ])("stops after a bounded number of posts on %s", async (_name, respond, posts) => {
    const fetchMock = mockResend(respond);
    const restoreSleep = setResendRetrySleepForTests(async () => {});
    add(movedSub("sub_fail", "buyer@example.com"));
    const t = convexTest(schema, modules);
    await insertRow(t, "sub_fail", "buyer@example.com");
    try {
      await t.action(send, notice("sub_fail"));
      await t.finishAllScheduledFunctions(vi.runAllTimers, 20);
    } finally {
      restoreSleep();
    }
    expect(fetchMock).toHaveBeenCalledTimes(posts);
    const keys = fetchMock.mock.calls.map((c) => ((c[1] as RequestInit).headers as Record<string, string>)["Idempotency-Key"]);
    expect(new Set(keys).size).toBe(1);
    expect(errors.mock.calls.flat().join(" ")).toContain("sub_fail");
  });

  test.each([
    ["Dodo applies the change and then answers 503", () => {
      const change = dodo.changePlan.getMockImplementation()!;
      dodo.changePlan.mockImplementation(async (id: string) => {
        await change(id);
        throw Object.assign(new Error("503"), { status: 503 });
      });
    }],
    ["the read-back fails once", () => {
      const change = dodo.changePlan.getMockImplementation()!;
      dodo.changePlan.mockImplementation(async (id: string) => {
        await change(id);
        dodo.retrieve.mockRejectedValueOnce(new Error("read-back timed out"));
      });
    }],
  ])("still sends exactly one notice when %s", async (_name, arrange) => {
    const fetchMock = mockResend(ok);
    add(sub("sub_unsure", { customer: { email: "buyer@example.com" } }));
    arrange();
    const t = convexTest(schema, modules);
    await insertRow(t, "sub_unsure", "buyer@example.com");
    expect(await t.action(reprice, { apply: true })).toMatchObject({
      moved: [], failed: [{ subscriptionId: "sub_unsure" }], emailsScheduled: ["sub_unsure"],
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(posted(fetchMock).to).toEqual(["buyer@example.com"]);

    vi.setSystemTime(NOW + DAY_MS);
    expect(await t.action(reprice, { apply: true })).toMatchObject({ kept: ["sub_unsure"], emailsScheduled: [] });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("sends nothing for a change that never applied, and drops the notice at once when Dodo refuses", async () => {
    const fetchMock = mockResend(ok);
    add(
      sub("sub_lost", { customer: { email: "lost@example.com" } }),
      sub("sub_refused", { customer: { email: "refused@example.com" } }),
    );
    dodo.changePlan.mockImplementation(async (id: string) => {
      throw Object.assign(new Error("no"), { status: id === "sub_refused" ? 422 : 503 });
    });
    const t = convexTest(schema, modules);
    await insertRow(t, "sub_lost", "lost@example.com");
    await insertRow(t, "sub_refused", "refused@example.com");
    expect(await t.action(reprice, { apply: true })).toMatchObject({ moved: [], emailsScheduled: ["sub_lost"] });
    const queued = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(queued.map((f) => [(f.args[0] as { dodoSubscriptionId: string }).dodoSubscriptionId, f.state.kind]).sort())
      .toEqual([["sub_lost", "pending"], ["sub_refused", "canceled"]]);
    await t.finishAllScheduledFunctions(vi.runAllTimers, 20);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("does not promise a renewal to a customer who cancelled before the notice went out", async () => {
    const fetchMock = mockResend(ok);
    add(movedSub("sub_left", "left@example.com", { cancel_at_next_billing_date: true }));
    const t = convexTest(schema, modules);
    await insertRow(t, "sub_left", "left@example.com");
    await t.action(send, notice("sub_left"));
    await t.finishAllScheduledFunctions(vi.runAllTimers, 20);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("an attempt that dies leaves its successor queued", async () => {
    const fetchMock = mockResend(ok);
    add(movedSub("sub_killed", "buyer@example.com"));
    const t = convexTest(schema, modules);
    await insertRow(t, "sub_killed", "buyer@example.com");
    let queuedDuringSend = 0;
    fetchMock.mockImplementationOnce(async () => {
      queuedDuringSend = await t.run(async (ctx) =>
        (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.state.kind === "pending").length);
      return ok();
    });
    expect(await t.action(send, notice("sub_killed"))).toEqual({ sent: true });
    expect(queuedDuringSend).toBe(1);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // The move's own webhooks rewrite the row within seconds, so by send time an
  // address the customer corrected is older than the row.
  test("uses the address Dodo holds now, not the one in the row's last webhook", async () => {
    const fetchMock = mockResend(ok);
    add(movedSub("sub_fixed", "corrected@example.com"));
    const t = convexTest(schema, modules);
    await insertRow(t, "sub_fixed", "old@example.com", {
      updatedAt: NOW,
      billingEmailOverride: { email: "corrected@example.com", observedAt: NOW - 1000 },
    });
    await t.action(send, notice("sub_fixed"));
    expect(posted(fetchMock).to).toEqual(["corrected@example.com"]);
  });

  test("keeps the retry for a customer whose bounced address is corrected during a rate-limit wait", async () => {
    const fetchMock = mockResend(ok);
    fetchMock.mockImplementationOnce(async () => new Response("slow down", { status: 429 }));
    add(movedSub("sub_bounce_fix", "bounced@example.com"));
    const t = convexTest(schema, modules);
    const rowId = await insertRow(t, "sub_bounce_fix", "bounced@example.com");
    const restoreSleep = setResendRetrySleepForTests(async () => {
      await t.run(async (ctx) => {
        await ctx.db.insert("emailSuppressions", {
          normalizedEmail: "bounced@example.com", reason: "bounce", source: "resend_webhook", suppressedAt: NOW,
        });
        await ctx.db.patch(rowId, { billingEmailOverride: { email: "working@example.com", observedAt: NOW + 1000 } });
      });
    });
    try {
      expect(await t.action(send, notice("sub_bounce_fix"))).toEqual({ sent: false });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    } finally {
      restoreSleep();
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(posted(fetchMock, 1).to).toEqual(["working@example.com"]);
  });

  // The correction reaches Dodo first, and a webhook after it makes the row newer
  // than the correction, so only a fresh read shows the working address.
  test("reads the address from Dodo again after a rate-limit wait", async () => {
    const fetchMock = mockResend(ok);
    fetchMock.mockImplementationOnce(async () => new Response("slow down", { status: 429 }));
    add(movedSub("sub_wait_fix", "old@example.com"));
    const t = convexTest(schema, modules);
    const rowId = await insertRow(t, "sub_wait_fix", "old@example.com");
    const restoreSleep = setResendRetrySleepForTests(async () => {
      add(movedSub("sub_wait_fix", "corrected@example.com"));
      await t.run((ctx) => ctx.db.patch(rowId, {
        billingEmailOverride: { email: "corrected@example.com", observedAt: NOW + 1000 },
        rawPayload: { customer: { email: "corrected@example.com" } },
        updatedAt: NOW + 2000,
      }));
    });
    try {
      expect(await t.action(send, notice("sub_wait_fix"))).toEqual({ sent: false });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    } finally {
      restoreSleep();
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(posted(fetchMock, 1).to).toEqual(["corrected@example.com"]);
  });

  test.each([
    ["cancels", { cancel_at_next_billing_date: true }],
    ["moves to another product", { product_id: "pdt_other" }],
  ])("sends nothing more to a customer who %s during a rate-limit wait, until the renewal is back", async (_what, change) => {
    const fetchMock = mockResend(ok);
    fetchMock.mockImplementationOnce(async () => new Response("slow down", { status: 429 }));
    const renewing = movedSub("sub_wait_change", "buyer@example.com");
    add(renewing);
    const t = convexTest(schema, modules);
    await insertRow(t, "sub_wait_change", "buyer@example.com");
    const restoreSleep = setResendRetrySleepForTests(async () => {
      add({ ...renewing, ...change });
    });
    try {
      expect(await t.action(send, notice("sub_wait_change"))).toEqual({ sent: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      add(renewing);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    } finally {
      restoreSleep();
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("keeps the retry when a cancellation is withdrawn right after the recheck saw it", async () => {
    const fetchMock = mockResend(ok);
    fetchMock.mockImplementationOnce(async () => new Response("slow down", { status: 429 }));
    const renewing = movedSub("sub_flip", "buyer@example.com");
    add(renewing);
    const t = convexTest(schema, modules);
    await insertRow(t, "sub_flip", "buyer@example.com");
    const restoreSleep = setResendRetrySleepForTests(async () => {
      dodo.retrieve.mockImplementationOnce(async () => ({ ...renewing, cancel_at_next_billing_date: true }));
    });
    try {
      expect(await t.action(send, notice("sub_flip"))).toEqual({ sent: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    } finally {
      restoreSleep();
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("a customer billed in pounds sees pounds", async () => {
    const fetchMock = mockResend(ok);
    add(sub("sub_gbp", {
      currency: "GBP", recurring_pre_tax_amount: 29554, tax_inclusive: true, customer: { email: "uk@example.com" },
    }));
    dodo.previewChangePlan.mockImplementation(async (id: string) =>
      quote(store.get(id)!, { price: 18854, next: { amount: 22625, tax: 3771 } }));
    dodo.changePlan.mockImplementation(async (id: string) => {
      store.set(id, { ...store.get(id)!, recurring_pre_tax_amount: 18854, tax_inclusive: false });
    });
    const t = convexTest(schema, modules);
    await insertRow(t, "sub_gbp", "uk@example.com");
    expect(await t.action(reprice, { apply: true })).toMatchObject({ moved: ["sub_gbp"] });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(posted(fetchMock).html).toContain("£188.54 GBP");
  });

  test("a broadcast unsubscribe does not stop this billing notice", async () => {
    const fetchMock = mockResend(ok);
    add(movedSub("sub_unsub", "unsub@example.com"));
    const t = convexTest(schema, modules);
    await insertRow(t, "sub_unsub", "unsub@example.com");
    await t.run((ctx) => ctx.db.insert("emailSuppressions", {
      normalizedEmail: "unsub@example.com", reason: "unsubscribe", source: "resend_webhook", suppressedAt: NOW,
    }));
    expect(await t.action(send, notice("sub_unsub"))).toEqual({ sent: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("every skipped notice is logged with its reason and without the address", async () => {
    const fetchMock = mockResend(ok);
    const logs = vi.mocked(console.log);
    add(
      movedSub("sub_no_row", "secret-a@example.com"),
      movedSub("sub_erased", "secret-b@example.com"),
      movedSub("sub_no_address", "", { customer: null }),
      movedSub("sub_suppressed", "secret-c@example.com"),
      movedSub("sub_no_key", "secret-d@example.com"),
    );
    const t = convexTest(schema, modules);
    await insertRow(t, "sub_erased", null, { userId: "deleted:hash_erased" });
    await insertRow(t, "sub_no_address", null);
    await insertRow(t, "sub_suppressed", "secret-c@example.com");
    await insertRow(t, "sub_no_key", "secret-d@example.com");
    await t.run(async (ctx) => {
      await ctx.db.insert("accountDeletions", {
        userId: "deleted:hash_erased", userIdHash: "hash_erased", source: "self", status: "complete",
        step: "complete", startedAt: NOW - 500, updatedAt: NOW - 500, externalAttempts: 0,
      });
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: "secret-c@example.com", reason: "bounce", source: "resend_webhook", suppressedAt: NOW,
      });
    });
    for (const id of ["sub_no_row", "sub_erased", "sub_no_address", "sub_suppressed"]) {
      expect(await t.action(send, notice(id))).toEqual({ sent: false });
    }
    vi.stubEnv("RESEND_API_KEY", "");
    expect(await t.action(send, notice("sub_no_key"))).toEqual({ sent: false });
    expect(fetchMock).not.toHaveBeenCalled();

    const errorText = errors.mock.calls.flat().join("\n");
    const logText = logs.mock.calls.flat().join("\n");
    expect(errorText).toMatch(/sub_no_row.*no_subscription_row/);
    expect(errorText).toMatch(/sub_no_address.*no_address/);
    expect(errorText).toMatch(/sub_no_key.*RESEND_API_KEY/);
    expect(logText).toMatch(/sub_erased.*account_deleting/);
    expect(logText).toMatch(/sub_suppressed.*suppressed/);
    expect(errorText + logText).not.toContain("secret-");

    // The key may be restored: that notice alone is still queued, and then goes out.
    vi.stubEnv("RESEND_API_KEY", "re_test");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(posted(fetchMock).to).toEqual(["secret-d@example.com"]);
  });
});
