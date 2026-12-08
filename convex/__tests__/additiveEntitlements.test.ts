// #11512: a Pro Business subscriber who also buys an API plan holds two paid
// subscriptions. The entitlement must grant what both plans include, not only
// the higher-tier one: API access from the API plan, and the desktop keys,
// priority support, tab focus and travel risk assessment from Pro Business.
// When one of the two stops granting access, its features end with it.
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { PRODUCT_CATALOG, SHARED_API_BUDGET } from "../config/productCatalog";
import { combinePlanFeatures, mergeEntitlementFeatures } from "../lib/entitlements";

const modules = import.meta.glob("../**/*.ts");

const USER = "synthetic_11512_user";
const CUSTOMER = "cus_synthetic_11512";
const at = (iso: string) => new Date(iso).getTime();

const PB_PAID_FROM = "2026-03-01T00:00:00Z";
const PB_PAID_TO = "2026-04-01T00:00:00Z";
const API_PAID_FROM = "2026-03-10T00:00:00Z";
const API_PAID_TO = "2026-04-10T00:00:00Z";

type T = ReturnType<typeof convexTest>;

function payload(over: Record<string, unknown>) {
  return {
    type: "subscription.event",
    data: {
      payload_type: "Subscription",
      status: "active",
      customer: { customer_id: CUSTOMER, email: "11512@example.com", name: "Synthetic" },
      metadata: {},
      ...over,
    },
  };
}

const proBusiness = (over: Record<string, unknown> = {}) => payload({
  subscription_id: "sub_11512_pb",
  product_id: "pdt_11512_pb",
  previous_billing_date: PB_PAID_FROM,
  next_billing_date: PB_PAID_TO,
  ...over,
});

const apiPlan = (over: Record<string, unknown> = {}) => payload({
  subscription_id: "sub_11512_api",
  product_id: "pdt_11512_api",
  previous_billing_date: API_PAID_FROM,
  next_billing_date: API_PAID_TO,
  ...over,
});

async function setup(apiPlanKey = "api_starter"): Promise<T> {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("productPlans", { dodoProductId: "pdt_11512_pb", planKey: "pro_business_monthly", displayName: "Pro Business", isActive: true });
    await ctx.db.insert("productPlans", { dodoProductId: "pdt_11512_api", planKey: apiPlanKey, displayName: "API", isActive: true });
    await ctx.db.insert("customers", { userId: USER, dodoCustomerId: CUSTOMER, email: "11512@example.com", createdAt: 0, updatedAt: 0 });
  });
  return t;
}

let webhookSeq = 0;
async function send(t: T, eventType: string, body: ReturnType<typeof payload>, eventIso: string, processedIso: string) {
  vi.setSystemTime(at(processedIso));
  webhookSeq += 1;
  await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
    webhookId: `wh_11512_${webhookSeq}`, eventType, rawPayload: body, timestamp: at(eventIso),
  });
}

/** Pro Business bought 03-01 (paid to 04-01), then the API plan on 03-10 (paid to 04-10). */
async function holdBoth(t: T) {
  await send(t, "subscription.active", proBusiness(), PB_PAID_FROM, "2026-03-01T00:00:01Z");
  await send(t, "subscription.active", apiPlan(), API_PAID_FROM, "2026-03-10T00:00:01Z");
}

async function read(t: T, readIso: string) {
  vi.setSystemTime(at(readIso));
  return t.query(internal.entitlements.getEntitlementsByUserId, { userId: USER });
}

beforeEach(() => {
  vi.useFakeTimers();
  webhookSeq = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("#11512: Pro Business plus an API plan grants both plans' features", () => {
  test("Pro Business + API Starter keeps Pro Business features alongside the API", async () => {
    const t = await setup("api_starter");
    await holdBoth(t);

    const ent = await read(t, "2026-03-15T00:00:00Z");
    expect(ent.planKey).toBe("api_starter");
    expect(ent.features).toMatchObject({
      tier: 2,
      apiAccess: true,
      apiDailyAllowance: 1000,
      historyDays: 365,
      // From Pro Business:
      desktopKeyAccess: true,
      maxDesktopKeys: 3,
      prioritySupport: true,
      tabFocus: true,
      travelRiskAssessment: true,
    });
    expect(ent.features.planLimits).toMatchObject({
      apiRequestsPerDay: 1000,
      // The API plan's MCP calls draw on its REST budget.
      mcpCallsPerDay: SHARED_API_BUDGET,
      dashboardAiCallsPerDay: 2500,
      desktopKeyRequestsPerDay: 7500,
      desktopKeyBurstPerMinute: 120,
    });
  });

  test("Pro Business + API Business keeps the desktop keys", async () => {
    const t = await setup("api_business");
    await holdBoth(t);

    const ent = await read(t, "2026-03-15T00:00:00Z");
    expect(ent.planKey).toBe("api_business");
    expect(ent.features).toMatchObject({ apiAccess: true, desktopKeyAccess: true, maxDesktopKeys: 3, apiDailyAllowance: 10000 });
    expect(ent.features.planLimits).toMatchObject({ apiRequestsPerDay: 10000, mcpCallsPerDay: SHARED_API_BUDGET, desktopKeyRequestsPerDay: 7500 });
  });

  test("Pro Business features end at its paid-through date even before any recompute runs", async () => {
    const t = await setup("api_starter");
    await holdBoth(t);
    await send(t, "subscription.updated", proBusiness({ cancel_at_next_billing_date: true }), "2026-03-20T00:00:00Z", "2026-03-20T00:00:01Z");
    await send(t, "subscription.cancelled", proBusiness({ status: "cancelled" }), "2026-03-21T00:00:00Z", "2026-03-21T00:00:01Z");

    // Still paid through 04-01: both plans.
    expect((await read(t, "2026-03-25T00:00:00Z")).features.maxDesktopKeys).toBe(3);

    // After 04-01 with no webhook and no recheck yet: API Starter only.
    const after = await read(t, "2026-04-02T00:00:00Z");
    expect(after.planKey).toBe("api_starter");
    expect(after.features).toMatchObject({ apiAccess: true, desktopKeyAccess: false, maxDesktopKeys: 0, prioritySupport: false, travelRiskAssessment: false });
    expect(after.features.planLimits?.dashboardAiCallsPerDay).toBe(1000);
  });

  test("an API plan cancelled at period end leaves Pro Business with its own features", async () => {
    const t = await setup("api_starter");
    await holdBoth(t);
    await send(t, "subscription.updated", proBusiness({ next_billing_date: "2026-05-01T00:00:00Z", previous_billing_date: "2026-04-01T00:00:00Z" }), "2026-04-01T00:00:00Z", "2026-04-01T00:00:01Z");
    await send(t, "subscription.cancelled", apiPlan({ status: "cancelled" }), "2026-04-10T00:00:05Z", "2026-04-10T00:00:06Z");

    const ent = await read(t, "2026-04-12T00:00:00Z");
    expect(ent.planKey).toBe("pro_business_monthly");
    expect(ent.features).toMatchObject({ tier: 1, apiAccess: false, maxDesktopKeys: 3, historyDays: 90 });
    expect(ent.features.planLimits).toMatchObject({ apiRequestsPerDay: 0, mcpCallsPerDay: 250 });
  });
});

describe("#11512: the stored row follows the add-on's lifecycle", () => {
  test("the row lists the add-on, and the next recompute after its end removes it", async () => {
    const t = await setup("api_starter");
    await holdBoth(t);
    const row = () => t.run((ctx) => ctx.db.query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", USER)).unique());

    expect(await row()).toMatchObject({
      planKey: "api_starter",
      validUntil: at(API_PAID_TO),
      addonPlans: [{ planKey: "pro_business_monthly", validUntil: at(PB_PAID_TO) }],
    });

    // Pro Business lapses without a webhook; any later recompute drops it.
    await t.run(async (ctx) => {
      const sub = await ctx.db.query("subscriptions")
        .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", "sub_11512_pb")).unique();
      await ctx.db.patch(sub!._id, { status: "cancelled" });
    });
    vi.setSystemTime(at("2026-04-02T00:00:00Z"));
    await t.mutation(internal.payments.subscriptionHelpers.recomputeEntitlementForUser, { userId: USER });

    const after = await row();
    expect(after?.planKey).toBe("api_starter");
    expect(after?.addonPlans).toBeUndefined();
  });
});

describe("#11512: an open dashboard learns when the add-on ends", () => {
  // A subscribed query re-runs on a row write, not when time passes, so the
  // row must be rewritten at the add-on's end.
  test("a recheck is scheduled at the add-on's end when it ends before the winner", async () => {
    const t = await setup("api_starter");
    await holdBoth(t);
    const { row, job } = await t.run(async (ctx) => {
      const row = await ctx.db.query("entitlements").withIndex("by_userId", (q) => q.eq("userId", USER)).unique();
      return { row, job: row?.coverageRecheckJobId ? await ctx.db.system.get(row.coverageRecheckJobId) : null };
    });
    expect(row!.planKey).toBe("api_starter");
    expect(row!.addonPlans).toHaveLength(1);
    expect(job?.state.kind).toBe("pending");
    expect(job?.scheduledTime).toBe(row!.addonPlans![0]!.validUntil);
  });
});

describe("combinePlanFeatures over every catalog pair", () => {
  const paid = Object.keys(PRODUCT_CATALOG).filter((planKey) => planKey !== "free");

  test("a plan with API access keeps MCP on its REST budget, and no capability is lost", () => {
    for (const a of paid) {
      for (const b of paid) {
        const base = PRODUCT_CATALOG[a]!.features;
        const addon = PRODUCT_CATALOG[b]!.features;
        const combined = combinePlanFeatures(base, addon);
        if (combined.apiAccess) expect(combined.planLimits?.mcpCallsPerDay, `${a}+${b}`).toBe(SHARED_API_BUDGET);
        for (const flag of ["desktopKeyAccess", "prioritySupport", "tabFocus", "travelRiskAssessment", "dataExport", "apiAccess"] as const) {
          if (base[flag] || addon[flag]) expect(combined[flag], `${a}+${b} ${flag}`).toBe(true);
        }
        expect(combined.maxDesktopKeys, `${a}+${b}`).toBe(Math.max(base.maxDesktopKeys ?? 0, addon.maxDesktopKeys ?? 0));
        expect(combined.tier).toBe(Math.max(base.tier, addon.tier));
      }
    }
  });

  // combinePlanFeatures names each field it merges. A field added to the
  // catalog later and left out of it would come from the winner only, which
  // is the #11512 failure for that field.
  test("every catalog feature field survives the combine, and a flag either plan grants stays granted", () => {
    for (const a of paid) {
      for (const b of paid) {
        const base = PRODUCT_CATALOG[a]!.features as Record<string, unknown>;
        const addon = PRODUCT_CATALOG[b]!.features as Record<string, unknown>;
        const combined = combinePlanFeatures(PRODUCT_CATALOG[a]!.features, PRODUCT_CATALOG[b]!.features) as Record<string, unknown>;
        for (const key of new Set([...Object.keys(base), ...Object.keys(addon)])) {
          if (base[key] === undefined && addon[key] === undefined) continue;
          expect(combined[key], `${a}+${b} ${key}`).toBeDefined();
          if (base[key] === true || addon[key] === true) expect(combined[key], `${a}+${b} ${key}`).toBe(true);
        }
      }
    }
  });

  test("an Enterprise entitlement keeps its catalog limits beside an API Business add-on", () => {
    const merged = mergeEntitlementFeatures("enterprise", PRODUCT_CATALOG.enterprise!.features, ["api_business", "pro_business_monthly"]);
    expect(merged.planLimits).toMatchObject({
      ...PRODUCT_CATALOG.enterprise!.features.planLimits,
      desktopKeyRequestsPerDay: 7500,
      desktopKeyBurstPerMinute: 120,
    });
    expect(merged.maxDashboards).toBe(-1);
    expect(merged.maxDesktopKeys).toBe(3);
  });
});

describe("#11512: the renewal-verification fallback", () => {
  test("grants what both current subscriptions include", async () => {
    const t = await setup("api_starter");
    await holdBoth(t);
    const state = await t.query(internal.payments.billing.getOnDemandRenewalFallbackState, {
      userId: USER, now: at("2026-03-15T00:00:00Z"),
    });
    expect(state.currentEntitlement?.planKey).toBe("api_starter");
    expect(state.currentEntitlement?.features).toMatchObject({ apiAccess: true, maxDesktopKeys: 3, travelRiskAssessment: true });
  });
});

describe("#11512: checkout admission", () => {
  test("an active Pro Business does not block an API checkout, since both plans' features are granted", async () => {
    const t = await setup("api_starter");
    await send(t, "subscription.active", proBusiness(), PB_PAID_FROM, "2026-03-01T00:00:01Z");
    for (const planKey of ["api_starter", "api_starter_annual", "api_business"]) {
      const blocking = await t.query(internal.payments.billing.getCheckoutBlockingSubscription, {
        userId: USER, productId: PRODUCT_CATALOG[planKey]!.dodoProductId!,
      });
      expect(blocking, planKey).toBeNull();
    }
  });
});

describe("#11512: backfill for rows written before add-ons", () => {
  test("a dry run counts the account without writing; a real run stores the add-on", async () => {
    const t = await setup("api_starter");
    await holdBoth(t);
    // A row written before this change: the winning plan only.
    await t.run(async (ctx) => {
      const row = await ctx.db.query("entitlements").withIndex("by_userId", (q) => q.eq("userId", USER)).unique();
      await ctx.db.patch(row!._id, { addonPlans: undefined });
    });
    vi.setSystemTime(at("2026-03-15T00:00:00Z"));
    expect((await read(t, "2026-03-15T00:00:00Z")).features.maxDesktopKeys).toBe(0);

    const now = at("2026-03-15T00:00:00Z");
    const dry = await t.mutation(internal.payments.subscriptionHelpers.backfillAddonPlanEntitlements, { dryRun: true, now });
    expect(dry).toMatchObject({ scanned: 1, multiPlan: 1, proBusinessWithApi: 1, recomputed: 0, isDone: true });
    expect((await read(t, "2026-03-15T00:00:00Z")).features.maxDesktopKeys).toBe(0);

    const real = await t.mutation(internal.payments.subscriptionHelpers.backfillAddonPlanEntitlements, { dryRun: false, now });
    expect(real).toMatchObject({ multiPlan: 1, recomputed: 1, isDone: true });
    expect((await read(t, "2026-03-15T00:00:00Z")).features.maxDesktopKeys).toBe(3);
  });

  test("pages with one `now` across calls and reaches every row", async () => {
    const t = await setup("api_starter");
    await holdBoth(t);
    await t.run(async (ctx) => {
      const row = await ctx.db.query("entitlements").withIndex("by_userId", (q) => q.eq("userId", USER)).unique();
      await ctx.db.patch(row!._id, { addonPlans: undefined });
      // A second, single-plan account, created after the first.
      await ctx.db.insert("entitlements", {
        userId: "synthetic_11512_single", planKey: "pro_monthly", features: PRODUCT_CATALOG.pro_monthly.features,
        validUntil: at("2026-03-20T00:00:00Z"), updatedAt: 0,
      });
    });
    const now = at("2026-03-15T00:00:00Z");
    vi.setSystemTime(now);
    const first = await t.mutation(internal.payments.subscriptionHelpers.backfillAddonPlanEntitlements, { dryRun: false, now, numItems: 1 });
    expect(first).toMatchObject({ scanned: 1, multiPlan: 1, recomputed: 1, isDone: false });
    // The clock moves between pages; the range bound must not.
    vi.setSystemTime(at("2026-03-15T01:00:00Z"));
    const second = await t.mutation(internal.payments.subscriptionHelpers.backfillAddonPlanEntitlements, {
      dryRun: false, now, numItems: 1, cursor: first.continueCursor,
    });
    expect(second).toMatchObject({ scanned: 1, multiPlan: 0, isDone: true });
    expect((await read(t, "2026-03-15T01:00:00Z")).features.maxDesktopKeys).toBe(3);
  });

  test("a row whose recompute moves its validUntil later is not visited again", async () => {
    const t = await setup("api_starter");
    // API Starter wins on tier and ends first; Pro Business outlives it.
    await send(t, "subscription.active", proBusiness({ next_billing_date: "2026-04-10T00:00:00Z" }), PB_PAID_FROM, "2026-03-01T00:00:01Z");
    await send(t, "subscription.active", apiPlan({ next_billing_date: "2026-04-01T00:00:00Z" }), API_PAID_FROM, "2026-03-10T00:00:01Z");
    await t.run(async (ctx) => {
      const row = await ctx.db.query("entitlements").withIndex("by_userId", (q) => q.eq("userId", USER)).unique();
      expect(row).toMatchObject({ planKey: "api_starter", validUntil: at("2026-04-01T00:00:00Z") });
      await ctx.db.patch(row!._id, { addonPlans: undefined });
      // Sorts between the two ends.
      await ctx.db.insert("entitlements", {
        userId: "synthetic_11512_single", planKey: "pro_monthly", features: PRODUCT_CATALOG.pro_monthly.features,
        validUntil: at("2026-04-05T00:00:00Z"), updatedAt: 0,
      });
    });
    const now = at("2026-03-31T00:00:00Z");
    // API Starter ends before the real run reaches the row, so the recompute
    // makes Pro Business the winner and moves validUntil to 04-10.
    vi.setSystemTime(at("2026-04-02T00:00:00Z"));
    let cursor: string | null = null;
    let scanned = 0;
    let recomputed = 0;
    for (let pageNo = 0; pageNo < 5; pageNo += 1) {
      const page = await t.mutation(internal.payments.subscriptionHelpers.backfillAddonPlanEntitlements, {
        dryRun: false, now, numItems: 1, cursor,
      });
      scanned += page.scanned;
      recomputed += page.recomputed;
      cursor = page.continueCursor;
      if (page.isDone) break;
    }
    expect(scanned).toBe(2);
    expect(recomputed).toBe(1);
  });

  test("an expired row on a page is skipped without ending the run", async () => {
    const t = await setup("api_starter");
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "synthetic_11512_expired", planKey: "pro_monthly", features: PRODUCT_CATALOG.pro_monthly.features,
        validUntil: at("2026-01-01T00:00:00Z"), updatedAt: 0,
      });
    });
    await holdBoth(t);
    await t.run(async (ctx) => {
      const row = await ctx.db.query("entitlements").withIndex("by_userId", (q) => q.eq("userId", USER)).unique();
      await ctx.db.patch(row!._id, { addonPlans: undefined });
    });
    const now = at("2026-03-15T00:00:00Z");
    vi.setSystemTime(now);
    const first = await t.mutation(internal.payments.subscriptionHelpers.backfillAddonPlanEntitlements, { dryRun: false, now, numItems: 1 });
    expect(first).toMatchObject({ scanned: 0, multiPlan: 0, isDone: false });
    const second = await t.mutation(internal.payments.subscriptionHelpers.backfillAddonPlanEntitlements, {
      dryRun: false, now, numItems: 1, cursor: first.continueCursor,
    });
    expect(second).toMatchObject({ scanned: 1, multiPlan: 1, recomputed: 1 });
  });

  test("counts and repairs an account whose second source is a comp, not a subscription", async () => {
    const t = await setup("api_starter");
    await send(t, "subscription.active", apiPlan(), API_PAID_FROM, "2026-03-10T00:00:01Z");
    // A row written before add-ons: API Starter plus a recorded Pro Business comp.
    await t.run(async (ctx) => {
      const row = await ctx.db.query("entitlements").withIndex("by_userId", (q) => q.eq("userId", USER)).unique();
      await ctx.db.patch(row!._id, { compPlanKey: "pro_business_monthly", compUntil: at("2026-05-01T00:00:00Z"), addonPlans: undefined });
    });
    const now = at("2026-03-15T00:00:00Z");
    vi.setSystemTime(now);
    const dry = await t.mutation(internal.payments.subscriptionHelpers.backfillAddonPlanEntitlements, { dryRun: true, now });
    expect(dry).toMatchObject({ multiPlan: 1, proBusinessWithApi: 1 });

    await t.mutation(internal.payments.subscriptionHelpers.backfillAddonPlanEntitlements, { dryRun: false, now });
    const ent = await read(t, "2026-03-15T00:00:00Z");
    expect(ent.features.apiAccess).toBe(true);
    expect(ent.features.maxDesktopKeys).toBe(3);
  });
});

describe("#11512: every edge-cache write carries the add-on's features", () => {
  beforeEach(() => vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://upstash.test"));
  afterEach(() => vi.unstubAllEnvs());

  test("ending a refunded third subscription syncs the cache with both remaining plans' features", async () => {
    const t = await setup("api_starter");
    await holdBoth(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: USER, dodoSubscriptionId: "sub_11512_refunded", dodoProductId: "pdt_11512_pro", planKey: "pro_monthly",
        status: "cancelled", currentPeriodStart: at("2026-03-01T00:00:00Z"), currentPeriodEnd: at("2026-04-01T00:00:00Z"),
        rawPayload: {}, updatedAt: 0,
      });
    });
    vi.setSystemTime(at("2026-03-15T00:00:00Z"));
    const before = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    await t.mutation(internal.payments.billing.endSubscriptionCoverageNow, { dodoSubscriptionId: "sub_11512_refunded", reason: "refund test" });
    const jobs = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()))
      .filter((job) => !before.some((old) => old._id === job._id) && job.name.endsWith(":syncEntitlementCache"));
    expect(jobs.length).toBeGreaterThan(0);
    for (const job of jobs) {
      const args = job.args[0] as { features: { apiAccess: boolean; maxDesktopKeys: number } };
      expect(args.features.apiAccess).toBe(true);
      expect(args.features.maxDesktopKeys).toBe(3);
    }
  });
});
