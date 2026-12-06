import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { api, internal } from "../_generated/api";
import { isLikelyBillingEmailTypo } from "../lib/billingEmailTypo";
import { PRODUCT_CATALOG } from "../config/productCatalog";

const { dodoCustomerUpdateMock, dodoCustomerRetrieveMock, dodoClientOptions } = vi.hoisted(() => ({
  dodoCustomerUpdateMock: vi.fn(),
  dodoCustomerRetrieveMock: vi.fn(),
  dodoClientOptions: [] as Array<{ timeout?: number; maxRetries?: number }>,
}));
vi.mock("dodopayments", () => ({
  DodoPayments: class {
    customers = { update: dodoCustomerUpdateMock, retrieve: dodoCustomerRetrieveMock };
    constructor(options: { timeout?: number; maxRetries?: number }) {
      dodoClientOptions.push(options);
    }
  },
}));

const modules = import.meta.glob("../**/*.ts");

const USER_ID = "user_typo_001";
const SUB_ID = "sub_typo_001";
const CUSTOMER_ID = "cus_typo_001";
const TYPO = "rbek4013@gmai.com";
const LOGIN = "rbek4013@gmail.com";
const DAY_MS = 24 * 60 * 60 * 1000;

afterEach(() => {
  dodoCustomerUpdateMock.mockReset();
  dodoCustomerRetrieveMock.mockReset();
  dodoClientOptions.length = 0;
  delete process.env.DODO_API_KEY;
  delete process.env.CLERK_SECRET_KEY;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("isLikelyBillingEmailTypo", () => {
  // Shapes of the six production cases found on 2026-12-06, anonymized.
  test.each([
    ["dropped letter in the domain", "jdoe4013@gmai.com", "jdoe4013@gmail.com"],
    ["transposed provider letters", "poulsen.biz@gamil.com", "poulsen.biz@gmail.com"],
    ["extra letter in the local part plus a domain typo", "atttaname@gmai.com", "attaname@gmail.com"],
    ["dropped letter in a company domain", "chris@colletivelabs.co", "chris@collectivelabs.co"],
    ["dropped letter in the local part", "seamudon@protonmail.com", "seamusdon@protonmail.com"],
    ["dropped digit in the local part", "naveenkumar59@gmail.com", "naveenkumar599@gmail.com"],
    ["case and whitespace do not hide a typo", "  JDoe4013@GMAI.com ", "jdoe4013@gmail.com"],
  ])("flags %s", (_name, billing, login) => {
    expect(isLikelyBillingEmailTypo(billing, login)).toBe(true);
  });

  test.each([
    ["the same address", "jdoe@gmail.com", "jdoe@gmail.com"],
    ["the same address in another case", "JDoe@Gmail.com", "jdoe@gmail.com"],
    ["Gmail dot variants (one mailbox)", "j.doe.4013@gmail.com", "jdoe4013@gmail.com"],
    ["googlemail and gmail (one mailbox)", "jdoe4013@googlemail.com", "jdoe4013@gmail.com"],
    ["a plus tag (one mailbox)", "jdoe+billing@acme.io", "jdoe@acme.io"],
    ["a finance inbox at the same company", "finance@acme.io", "jdoe@acme.io"],
    ["a work address against a personal one", "jdoe@acme.io", "jdoe@gmail.com"],
    ["short local parts one letter apart", "jon@acme.io", "joe@acme.io"],
    ["two real providers one letter apart", "jdoe@mail.com", "jdoe@gmail.com"],
    ["two real provider domains", "jdoe@gmx.de", "jdoe@gmx.net"],
    ["local part two edits apart", "jdoe4013@gmail.com", "jdoe4031x@gmail.com"],
    ["three edits apart overall", "jdoe401@gmai.co", "jdoe4013@gmail.com"],
    ["another ending of a company domain", "jdoe@acme.ai", "jdoe@acme.io"],
    [".co against .com", "jdoe@acme.co", "jdoe@acme.com"],
    ["country domains of one company", "jan@firma.at", "jan@firma.de"],
    ["country versions of one provider", "jdoe@yahoo.ca", "jdoe@yahoo.com"],
    ["provider country domains not on the list", "jdoe@gmx.at", "jdoe@gmx.de"],
    ["email.com against gmail.com", "jdoe@email.com", "jdoe@gmail.com"],
    ["a colleague with another initial", "asmith@acme.com", "jsmith@acme.com"],
    ["numbered role accounts", "sales2@acme.com", "sales1@acme.com"],
    ["another person's initial after a dot", "maria.b@acme.com", "maria.k@acme.com"],
    ["an empty billing email", "", "jdoe@gmail.com"],
    ["a value that is not an address", "not-an-address", "jdoe@gmail.com"],
  ])("leaves %s alone", (_name, billing, login) => {
    expect(isLikelyBillingEmailTypo(billing, login)).toBe(false);
  });
});

async function seedSubscription(
  t: ReturnType<typeof convexTest>,
  opts: {
    billing?: string;
    login?: string | null;
    status?: "active" | "on_hold" | "cancelled";
    otherUserOwnsCustomer?: boolean;
    userSetInSettings?: boolean;
    /** A Settings choice recorded before the subscription's latest snapshot. */
    olderOverride?: string;
    subId?: string;
    customerId?: string;
    userId?: string;
  } = {},
): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("subscriptions", {
      userId: opts.userId ?? USER_ID,
      dodoSubscriptionId: opts.subId ?? SUB_ID,
      dodoProductId: PRODUCT_CATALOG.pro_monthly.dodoProductId!,
      planKey: "pro_monthly",
      status: opts.status ?? "on_hold",
      currentPeriodStart: Date.now() - DAY_MS,
      currentPeriodEnd: Date.now() + 29 * DAY_MS,
      dodoCustomerId: opts.customerId ?? CUSTOMER_ID,
      rawPayload: {
        subscription_id: opts.subId ?? SUB_ID,
        customer: { customer_id: opts.customerId ?? CUSTOMER_ID, email: opts.billing ?? TYPO },
      },
      updatedAt: Date.now() - DAY_MS,
      ...(opts.userSetInSettings
        ? { billingEmailOverride: { email: opts.billing ?? TYPO, observedAt: Date.now() - 2 * DAY_MS } }
        : {}),
      ...(opts.olderOverride
        ? { billingEmailOverride: { email: opts.olderOverride, observedAt: Date.now() - 2 * DAY_MS } }
        : {}),
    });
    if (opts.subId) return;
    await ctx.db.insert("customers", {
      userId: USER_ID,
      dodoCustomerId: CUSTOMER_ID,
      email: opts.billing ?? TYPO,
      normalizedEmail: (opts.billing ?? TYPO).toLowerCase(),
      createdAt: Date.now() - DAY_MS,
      updatedAt: Date.now() - DAY_MS,
    });
    if (opts.otherUserOwnsCustomer) {
      await ctx.db.insert("customers", {
        userId: "user_someone_else",
        dodoCustomerId: CUSTOMER_ID,
        email: "someone@example.com",
        createdAt: Date.now() - DAY_MS,
        updatedAt: Date.now() - DAY_MS,
      });
    }
    if (opts.login !== null) {
      const login = opts.login ?? LOGIN;
      await ctx.db.insert("users", {
        userId: USER_ID,
        email: login,
        normalizedEmail: login,
        firstSeenAt: Date.now() - 30 * DAY_MS,
        lastSeenAt: Date.now() - DAY_MS,
      });
    }
  });
}

function mockClerk(email: string, verified = true) {
  process.env.CLERK_SECRET_KEY = "sk_test_clerk";
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const match = /api\.clerk\.com\/v1\/users\/([^/?]+)/.exec(String(url));
    if (match) {
      return new Response(
        JSON.stringify({
          id: decodeURIComponent(match[1]!),
          primary_email_address_id: "idn_primary",
          email_addresses: [
            { id: "idn_primary", email_address: email, verification: { status: verified ? "verified" : "unverified" } },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 200 });
  });
}

/** Each Dodo customer holds `initial` until an update replaces its address. */
function mockDodo(initial: string) {
  process.env.DODO_API_KEY = "test_dodo_key";
  const held = new Map<string, string>();
  dodoCustomerRetrieveMock.mockImplementation(async (customerId: string) => ({
    customer_id: customerId,
    email: held.get(customerId) ?? initial,
  }));
  dodoCustomerUpdateMock.mockImplementation(async (customerId: string, body: { email: string }) => {
    held.set(customerId, body.email);
    return { customer_id: customerId, email: body.email };
  });
}

async function billingState(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => {
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", SUB_ID))
      .unique();
    const customer = await ctx.db
      .query("customers")
      .withIndex("by_userId", (q) => q.eq("userId", USER_ID))
      .first();
    return {
      rawEmail: (sub?.rawPayload as { customer?: { email?: string } }).customer?.email,
      override: sub?.billingEmailOverride?.email,
      customerEmail: customer?.email,
    };
  });
}

describe("repairTypoBillingEmail", () => {
  test("replaces a typo with the verified sign-in email at Dodo and in the local mirror", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: true });
    expect(dodoCustomerUpdateMock).toHaveBeenCalledWith(CUSTOMER_ID, { email: LOGIN });
    expect(await billingState(t)).toEqual({ rawEmail: LOGIN, override: LOGIN, customerEmail: LOGIN });
  });

  test("leaves a deliberate billing address alone", async () => {
    mockClerk(LOGIN);
    mockDodo("finance@acme.io");
    const t = convexTest(schema, modules);
    await seedSubscription(t, { billing: "finance@acme.io" });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "not_typo" });
    expect(dodoCustomerRetrieveMock).not.toHaveBeenCalled();
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("never writes an unverified sign-in email", async () => {
    mockClerk(LOGIN, false);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "no_verified_login" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("skips when Dodo already holds a different address than the stale local copy", async () => {
    mockClerk(LOGIN);
    mockDodo("finance@acme.io");
    const t = convexTest(schema, modules);
    await seedSubscription(t);

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "dodo_changed" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("never rewrites a Dodo customer another account is linked to", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t, { otherUserOwnsCustomer: true });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "no_target" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });
});

describe("repairTypoBillingEmail guards", () => {
  test("never reverts an address the user chose in Settings", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t, { userSetInSettings: true });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "user_set" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("waits while the user is changing the billing email in Settings", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    await t.run((ctx) => ctx.db.insert("billingEmailUpdateAttempts", { userId: USER_ID, attemptedAt: Date.now() }));

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "user_editing" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("a Settings save that starts after the repair claimed the update cannot be overwritten by it", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    // A Settings save after Dodo's live read and before the repair's write is
    // the race: without a shared claim the repair's write lands last and the
    // user's choice is lost. The repair holds the claim, so Settings is refused.
    let settingsError: unknown = null;
    const write = dodoCustomerUpdateMock.getMockImplementation()!;
    let interleaved = false;
    dodoCustomerUpdateMock.mockImplementation(async (customerId: string, body: { email: string }) => {
      if (!interleaved) {
        interleaved = true;
        try {
          await t
            .withIdentity({ subject: USER_ID, tokenIdentifier: `clerk|${USER_ID}` })
            .action(api.payments.billing.updateBillingEmail, { email: "finance@acme.io" });
        } catch (err) {
          settingsError = err;
        }
      }
      return write(customerId, body);
    });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: true });
    expect(settingsError instanceof Error ? settingsError.message : String(settingsError)).toContain(
      "BILLING_EMAIL_RATE_LIMITED",
    );
    expect(dodoCustomerUpdateMock).toHaveBeenCalledTimes(1);
    expect(dodoCustomerUpdateMock).toHaveBeenCalledWith(CUSTOMER_ID, { email: LOGIN });
    expect(await billingState(t)).toMatchObject({ customerEmail: LOGIN });
  });

  test("reconciles the local mirror when Dodo already holds the verified email", async () => {
    // An earlier repair's Dodo write succeeded but its mirror step never ran.
    mockClerk(LOGIN);
    mockDodo(LOGIN);
    const t = convexTest(schema, modules);
    await seedSubscription(t);

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: true });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
    expect(await billingState(t)).toEqual({ rawEmail: LOGIN, override: LOGIN, customerEmail: LOGIN });
  });

  test("every Dodo call fits inside the Settings claim: short timeout, no retries", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);

    await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(dodoClientOptions.length).toBeGreaterThan(0);
    for (const options of dodoClientOptions) {
      expect(options.maxRetries).toBe(0);
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.timeout!).toBeLessThanOrEqual(5_000);
    }
  });

  test("the repair does not mirror once its claim stamp has been replaced", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    // Simulates a slow Dodo write: the claim lapses and a Settings save takes
    // a new claim and records its own address before the repair finishes.
    const write = dodoCustomerUpdateMock.getMockImplementation()!;
    dodoCustomerUpdateMock.mockImplementation(async (customerId: string, body: { email: string }) => {
      const response = await write(customerId, body);
      await t.run(async (ctx) => {
        const later = Date.now() + 60_000;
        const attempt = await ctx.db
          .query("billingEmailUpdateAttempts")
          .withIndex("by_userId", (q) => q.eq("userId", USER_ID))
          .first();
        await ctx.db.patch(attempt!._id, { attemptedAt: later });
        const sub = await ctx.db
          .query("subscriptions")
          .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", SUB_ID))
          .unique();
        await ctx.db.patch(sub!._id, { billingEmailOverride: { email: "finance@acme.io", observedAt: later } });
      });
      return response;
    });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "superseded" });
    expect(await billingState(t)).toMatchObject({ override: "finance@acme.io" });
  });

  test("never reverts a Settings choice recorded on another subscription of the same customer", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    await seedSubscription(t, { subId: "sub_typo_002", userSetInSettings: true });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "user_set" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("never overwrites any Settings choice on another subscription of the same customer", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    await seedSubscription(t, { subId: "sub_typo_002", billing: "finance@acme.io", userSetInSettings: true });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "user_set" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("waits for a Settings save still in flight after the cooldown has passed", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    await t.run((ctx) =>
      ctx.db.insert("billingEmailUpdateAttempts", {
        userId: USER_ID,
        attemptedAt: Date.now() - 60_000,
        settingsSaveUntil: Date.now() + 60_000,
      }),
    );

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "user_editing" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("a second Settings save is refused while the first is still in flight", async () => {
    // Otherwise the second save replaces the first's mark, and if it fails it
    // clears the mark while the first is still writing to Dodo.
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    await t.run((ctx) =>
      ctx.db.insert("billingEmailUpdateAttempts", {
        userId: USER_ID,
        attemptedAt: Date.now() - 60_000,
        settingsSaveUntil: Date.now() + 60_000,
      }),
    );

    await expect(
      t
        .withIdentity({ subject: USER_ID, tokenIdentifier: `clerk|${USER_ID}` })
        .action(api.payments.billing.updateBillingEmail, { email: "finance@acme.io" }),
    ).rejects.toThrow("BILLING_EMAIL_RATE_LIMITED");
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("a Settings save marks itself in flight and clears the mark when it ends, even on failure", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    const settings = t.withIdentity({ subject: USER_ID, tokenIdentifier: `clerk|${USER_ID}` });
    const marks: Array<number | null> = [];
    const readMark = () =>
      t.run(async (ctx) => {
        const row = await ctx.db
          .query("billingEmailUpdateAttempts")
          .withIndex("by_userId", (q) => q.eq("userId", USER_ID))
          .first();
        return row?.settingsSaveUntil ?? null;
      });
    const write = dodoCustomerUpdateMock.getMockImplementation()!;
    dodoCustomerUpdateMock.mockImplementation(async (customerId: string, body: { email: string }) => {
      marks.push(await readMark());
      if (body.email === "broken@acme.io") throw new Error("dodo unavailable");
      return write(customerId, body);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await settings.action(api.payments.billing.updateBillingEmail, { email: "finance@acme.io" });
    expect(marks[0]).toBeGreaterThan(Date.now());
    expect(await readMark()).toBeNull();

    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("billingEmailUpdateAttempts")
        .withIndex("by_userId", (q) => q.eq("userId", USER_ID))
        .first();
      await ctx.db.patch(row!._id, { attemptedAt: Date.now() - 60_000 });
    });
    await expect(settings.action(api.payments.billing.updateBillingEmail, { email: "broken@acme.io" })).rejects.toThrow();
    expect(marks[1]).toBeGreaterThan(Date.now());
    expect(await readMark()).toBeNull();
  });

  test("never replaces the target's own Settings choice that Dodo still holds", async () => {
    // A newer snapshot carries a different slip, so the recorded choice is no
    // longer the resolved recipient; Dodo still holds what the user chose.
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t, { billing: "rbek4013@gamil.com", olderOverride: TYPO });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "user_set" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("a stale snapshot that brings the typo back after a repair is reconciled from Dodo", async () => {
    // The earlier repair recorded the verified email; a delayed webhook then
    // wrote the old typo into the snapshot. Dodo still holds the fix.
    mockClerk(LOGIN);
    mockDodo(LOGIN);
    const t = convexTest(schema, modules);
    await seedSubscription(t, { olderOverride: LOGIN });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: true });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
    expect(await billingState(t)).toMatchObject({ rawEmail: LOGIN, override: LOGIN });
  });

  test("stops before the Dodo write when account deletion starts mid-repair", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    const read = dodoCustomerRetrieveMock.getMockImplementation()!;
    dodoCustomerRetrieveMock.mockImplementationOnce(async (customerId: string) => {
      await t.run((ctx) =>
        ctx.db.insert("accountDeletions", {
          userId: USER_ID,
          userIdHash: "d".repeat(64),
          source: "self",
          status: "pending",
          step: "personal",
          startedAt: 1,
          updatedAt: 1,
        }),
      );
      return read(customerId);
    });

    await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("stops before the Dodo write when another account links the customer mid-repair", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    const read = dodoCustomerRetrieveMock.getMockImplementation()!;
    dodoCustomerRetrieveMock.mockImplementationOnce(async (customerId: string) => {
      await t.run((ctx) =>
        ctx.db.insert("customers", {
          userId: "user_someone_else",
          dodoCustomerId: CUSTOMER_ID,
          email: "someone@example.com",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
      );
      return read(customerId);
    });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "superseded" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("mirrors the target subscription even past the first 50 of the user's", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      for (let i = 0; i < 50; i++) {
        await ctx.db.insert("subscriptions", {
          userId: USER_ID,
          dodoSubscriptionId: `sub_old_${i}`,
          dodoProductId: PRODUCT_CATALOG.pro_monthly.dodoProductId!,
          planKey: "pro_monthly",
          status: "cancelled",
          currentPeriodStart: Date.now() - 400 * DAY_MS,
          currentPeriodEnd: Date.now() - 370 * DAY_MS,
          dodoCustomerId: `cus_old_${i}`,
          rawPayload: {},
          updatedAt: Date.now() - 370 * DAY_MS,
        });
      }
    });
    await seedSubscription(t);

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: true });
    expect(await billingState(t)).toMatchObject({ rawEmail: LOGIN, override: LOGIN });
  });

  test("a repair marks itself in flight while it writes and clears the mark after", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    const readMark = () =>
      t.run(async (ctx) => {
        const row = await ctx.db
          .query("billingEmailUpdateAttempts")
          .withIndex("by_userId", (q) => q.eq("userId", USER_ID))
          .first();
        return row?.typoRepairUntil ?? null;
      });
    const write = dodoCustomerUpdateMock.getMockImplementation()!;
    let markDuringWrite: number | null = null;
    dodoCustomerUpdateMock.mockImplementationOnce(async (customerId: string, body: { email: string }) => {
      markDuringWrite = await readMark();
      return write(customerId, body);
    });

    expect(await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID })).toEqual({
      repaired: true,
    });
    expect(markDuringWrite).toBeGreaterThan(Date.now());
    expect(await readMark()).toBeNull();
  });

  test("a Dodo write that fails or times out keeps the in-flight mark until it expires", async () => {
    // A timed-out request can still land at Dodo, so Settings stays refused.
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    dodoCustomerUpdateMock.mockRejectedValueOnce(new Error("Request timed out."));

    await expect(
      t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID }),
    ).rejects.toThrow("Request timed out.");

    const mark = await t.run(async (ctx) => {
      const row = await ctx.db
        .query("billingEmailUpdateAttempts")
        .withIndex("by_userId", (q) => q.eq("userId", USER_ID))
        .first();
      return row?.typoRepairUntil ?? null;
    });
    expect(mark).toBeGreaterThan(Date.now());
  });

  test("a second repair waits while an earlier repair's Dodo write is unsettled", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    // Past the cooldown; only the earlier repair's mark is still in force.
    await t.run((ctx) =>
      ctx.db.insert("billingEmailUpdateAttempts", {
        userId: USER_ID,
        attemptedAt: Date.now() - 60_000,
        typoRepairUntil: Date.now() + 60_000,
      }),
    );

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "user_editing" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("the backfill does not pass its own unsettled write for the same user", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    await seedSubscription(t, { subId: "sub_typo_002", customerId: "cus_typo_002" });
    dodoCustomerUpdateMock.mockRejectedValueOnce(new Error("Request timed out."));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await t.action(internal.payments.billing.backfillTypoBillingEmails, { dryRun: false });

    const results = (result as { results: Array<{ dodoSubscriptionId: string; repaired: boolean; reason?: string }> }).results;
    expect(results).toHaveLength(2);
    expect(results.filter((r) => r.reason === "error")).toHaveLength(1);
    expect(results.filter((r) => r.reason === "user_editing")).toHaveLength(1);
    expect(dodoCustomerUpdateMock).toHaveBeenCalledTimes(1);
  });

  test("a Settings save is refused while a repair is writing, even one that changes nothing", async () => {
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    // Past the cooldown, so only the repair's in-flight mark can refuse.
    await t.run((ctx) =>
      ctx.db.insert("billingEmailUpdateAttempts", {
        userId: USER_ID,
        attemptedAt: Date.now() - 60_000,
        typoRepairUntil: Date.now() + 60_000,
      }),
    );

    // The address the local rows still show: the unchanged path.
    await expect(
      t
        .withIdentity({ subject: USER_ID, tokenIdentifier: `clerk|${USER_ID}` })
        .action(api.payments.billing.updateBillingEmail, { email: TYPO }),
    ).rejects.toThrow("BILLING_EMAIL_RATE_LIMITED");
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("a Settings save of the address already on file records it as the user's choice", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);

    await t
      .withIdentity({ subject: USER_ID, tokenIdentifier: `clerk|${USER_ID}` })
      .action(api.payments.billing.updateBillingEmail, { email: TYPO });
    await t.run(async (ctx) => {
      // Past the cooldown, so only the recorded choice can stop the repair.
      const row = await ctx.db
        .query("billingEmailUpdateAttempts")
        .withIndex("by_userId", (q) => q.eq("userId", USER_ID))
        .first();
      if (row) await ctx.db.patch(row._id, { attemptedAt: Date.now() - 60_000 });
    });
    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "user_set" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("an address an earlier repair recorded on a sibling does not block a later repair", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    await seedSubscription(t, { subId: "sub_typo_002" });
    await t.run(async (ctx) => {
      const sibling = await ctx.db
        .query("subscriptions")
        .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", "sub_typo_002"))
        .unique();
      await ctx.db.patch(sibling!._id, {
        billingEmailOverride: { email: LOGIN, observedAt: Date.now() - 2 * DAY_MS, source: "repair" },
      });
    });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: true });
  });

  test("never claims a subscription whose owner changed during the sign-in lookup", async () => {
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    process.env.CLERK_SECRET_KEY = "sk_test_clerk";
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await t.run(async (ctx) => {
        const sub = await ctx.db
          .query("subscriptions")
          .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", SUB_ID))
          .unique();
        await ctx.db.patch(sub!._id, { userId: "deleted_tombstone" });
        // Deletion can tombstone the customer first, so exclusivity alone
        // would pass for the tombstone; only the owner check stops it.
        const customer = await ctx.db
          .query("customers")
          .withIndex("by_userId", (q) => q.eq("userId", USER_ID))
          .first();
        if (customer) await ctx.db.patch(customer._id, { userId: "deleted_tombstone" });
      });
      return new Response(
        JSON.stringify({
          id: USER_ID,
          primary_email_address_id: "idn_primary",
          email_addresses: [{ id: "idn_primary", email_address: LOGIN, verification: { status: "verified" } }],
        }),
        { status: 200 },
      );
    });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "no_target" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
    const claims = await t.run((ctx) => ctx.db.query("billingEmailUpdateAttempts").collect());
    expect(claims).toHaveLength(0);
  });

  test("reports no repair when the target was relinked to another customer mid-repair", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    const write = dodoCustomerUpdateMock.getMockImplementation()!;
    dodoCustomerUpdateMock.mockImplementationOnce(async (customerId: string, body: { email: string }) => {
      await t.run(async (ctx) => {
        const sub = await ctx.db
          .query("subscriptions")
          .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", SUB_ID))
          .unique();
        await ctx.db.patch(sub!._id, { dodoCustomerId: "cus_other_b" });
      });
      return write(customerId, body);
    });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "superseded" });
  });

  test("reports no repair when Dodo reads back a different address than the verified one", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    dodoCustomerUpdateMock.mockImplementationOnce(async (customerId: string) => ({ customer_id: customerId }));
    dodoCustomerRetrieveMock
      .mockResolvedValueOnce({ customer_id: CUSTOMER_ID, email: TYPO })
      .mockResolvedValueOnce({ customer_id: CUSTOMER_ID, email: "finance@acme.io" });

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "dodo_changed" });
    expect(await billingState(t)).toMatchObject({ customerEmail: "finance@acme.io" });
  });

  test("leaves an account that is being deleted alone", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    await t.run((ctx) =>
      ctx.db.insert("accountDeletions", {
        userId: USER_ID,
        userIdHash: "d".repeat(64),
        source: "self",
        status: "pending",
        step: "personal",
        startedAt: 1,
        updatedAt: 1,
      }),
    );

    const result = await t.action(internal.payments.billing.repairTypoBillingEmail, { dodoSubscriptionId: SUB_ID });

    expect(result).toEqual({ repaired: false, reason: "no_target" });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });
});

describe("webhook dispatch", () => {
  async function scheduledRepairs(t: ReturnType<typeof convexTest>) {
    const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    return jobs.filter((job) => job.name.includes("repairTypoBillingEmail"));
  }

  // Fake timers hold the scheduled repair so it does not run after the test.
  async function deliverUpdate(t: ReturnType<typeof convexTest>, billing: string) {
    vi.useFakeTimers();
    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: `wh_typo_${billing}`,
      eventType: "subscription.updated",
      timestamp: Date.now(),
      rawPayload: {
        type: "subscription.updated",
        business_id: "biz_test",
        timestamp: new Date().toISOString(),
        data: {
          payload_type: "Subscription",
          subscription_id: SUB_ID,
          product_id: PRODUCT_CATALOG.pro_monthly.dodoProductId!,
          status: "on_hold",
          customer: { customer_id: CUSTOMER_ID, email: billing },
          metadata: { wm_user_id: USER_ID },
          previous_billing_date: new Date(Date.now() - DAY_MS).toISOString(),
          next_billing_date: new Date(Date.now() + 29 * DAY_MS).toISOString(),
        },
      },
    });
  }

  test("schedules a repair when a subscription event carries a typo of the sign-in email", async () => {
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    await deliverUpdate(t, TYPO);
    const jobs = await scheduledRepairs(t);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.args).toEqual([{ dodoSubscriptionId: SUB_ID }]);
  });

  test("retries once an earlier repair's in-flight mark expires instead of dropping the repair", async () => {
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    const until = Date.now() + 60_000;
    await t.run((ctx) =>
      ctx.db.insert("billingEmailUpdateAttempts", { userId: USER_ID, attemptedAt: Date.now() - 60_000, typoRepairUntil: until }),
    );
    await deliverUpdate(t, TYPO);
    const jobs = await scheduledRepairs(t);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.scheduledTime).toBeGreaterThanOrEqual(until);
  });

  test("retries after the cooldown when a webhook lands just after a repair released its mark", async () => {
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    const attemptedAt = Date.now();
    await t.run((ctx) => ctx.db.insert("billingEmailUpdateAttempts", { userId: USER_ID, attemptedAt }));
    await deliverUpdate(t, TYPO);
    const jobs = await scheduledRepairs(t);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.scheduledTime).toBeGreaterThanOrEqual(attemptedAt + 10_000);
  });

  test("schedules nothing for a deliberate billing address", async () => {
    const t = convexTest(schema, modules);
    await seedSubscription(t, { billing: "finance@acme.io" });
    await deliverUpdate(t, "finance@acme.io");
    expect(await scheduledRepairs(t)).toHaveLength(0);
  });

  test("schedules nothing for an address the user chose in Settings", async () => {
    const t = convexTest(schema, modules);
    await seedSubscription(t, { userSetInSettings: true });
    await deliverUpdate(t, TYPO);
    expect(await scheduledRepairs(t)).toHaveLength(0);
  });

  test("schedules nothing when the account has no sign-in email on file", async () => {
    const t = convexTest(schema, modules);
    await seedSubscription(t, { login: null });
    await deliverUpdate(t, TYPO);
    expect(await scheduledRepairs(t)).toHaveLength(0);
  });
});

describe("backfillTypoBillingEmails", () => {
  test("a dry run lists live subscriptions with a typo and changes nothing", async () => {
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);

    const result = await t.action(internal.payments.billing.backfillTypoBillingEmails, {});

    expect(result).toEqual({ dryRun: true, candidates: [SUB_ID] });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("leaves ended subscriptions out", async () => {
    const t = convexTest(schema, modules);
    await seedSubscription(t, { status: "cancelled" });

    expect(await t.action(internal.payments.billing.backfillTypoBillingEmails, {})).toEqual({
      dryRun: true,
      candidates: [],
    });
  });

  test("one failed repair does not stop the rest", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    // Active subscriptions are listed before on_hold ones, so the failing one
    // runs first and the repair after it proves the sweep kept going.
    await seedSubscription(t, {
      subId: "sub_typo_002",
      customerId: "cus_typo_002",
      userId: "user_typo_002",
      login: null,
      status: "active",
    });
    await t.run((ctx) =>
      ctx.db.insert("users", {
        userId: "user_typo_002",
        email: LOGIN,
        normalizedEmail: LOGIN,
        firstSeenAt: Date.now() - 30 * DAY_MS,
        lastSeenAt: Date.now() - DAY_MS,
      }),
    );
    const read = dodoCustomerRetrieveMock.getMockImplementation()!;
    dodoCustomerRetrieveMock.mockImplementation(async (customerId: string) => {
      if (customerId === "cus_typo_002") throw new Error("dodo unavailable");
      return read(customerId);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await t.action(internal.payments.billing.backfillTypoBillingEmails, { dryRun: false });

    expect(result.dryRun).toBe(false);
    const results = (result as { results: Array<{ dodoSubscriptionId: string; repaired: boolean; reason?: string }> }).results;
    expect(results).toEqual([
      { dodoSubscriptionId: "sub_typo_002", repaired: false, reason: "error" },
      { dodoSubscriptionId: SUB_ID, repaired: true },
    ]);
    // The failure is Dodo's, not an earlier lookup's.
    expect(dodoCustomerRetrieveMock).toHaveBeenCalledWith("cus_typo_002");
  });

  test("repairs every subscription of one user, not only the first", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    await seedSubscription(t, { subId: "sub_typo_002", customerId: "cus_typo_002" });

    const result = await t.action(internal.payments.billing.backfillTypoBillingEmails, { dryRun: false });

    const results = (result as { results: Array<{ dodoSubscriptionId: string; repaired: boolean; reason?: string }> }).results;
    expect(results).toHaveLength(2);
    expect(results).toContainEqual({ dodoSubscriptionId: SUB_ID, repaired: true });
    expect(results).toContainEqual({ dodoSubscriptionId: "sub_typo_002", repaired: true });
    expect(dodoCustomerUpdateMock).toHaveBeenCalledWith(CUSTOMER_ID, { email: LOGIN });
    expect(dodoCustomerUpdateMock).toHaveBeenCalledWith("cus_typo_002", { email: LOGIN });
  });

  test("still waits for a Settings save in flight before the run started", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);
    await t.run((ctx) => ctx.db.insert("billingEmailUpdateAttempts", { userId: USER_ID, attemptedAt: Date.now() }));

    const result = await t.action(internal.payments.billing.backfillTypoBillingEmails, { dryRun: false });

    expect(result).toEqual({ dryRun: false, results: [] });
    expect(dodoCustomerUpdateMock).not.toHaveBeenCalled();
  });

  test("a real run repairs each candidate", async () => {
    mockClerk(LOGIN);
    mockDodo(TYPO);
    const t = convexTest(schema, modules);
    await seedSubscription(t);

    const result = await t.action(internal.payments.billing.backfillTypoBillingEmails, { dryRun: false });

    expect(result).toEqual({ dryRun: false, results: [{ dodoSubscriptionId: SUB_ID, repaired: true }] });
    expect(await billingState(t)).toMatchObject({ override: LOGIN, customerEmail: LOGIN });
  });
});
