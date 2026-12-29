import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as entitlements from "../lib/entitlements";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const now = 1_800_000_000_000;
const free = {
  tier: 0,
  planKey: "free",
  webhookSubscriptionsMax: 0,
  webhookDeliveriesPerDay: 0,
  digestTrialStartedAt: null,
  digestTrialEndsAt: null,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv("CONVEX_NOTIFICATION_RELAY_SECRET", "delivery-secret");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function delivery(t: ReturnType<typeof convexTest>, userId: string) {
  const response = await t.fetch("/relay/entitlement", {
    method: "POST",
    headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
    body: JSON.stringify({ userId }),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("application/json");
  return response.json();
}

test("delivery defaults to free and retains the first trial's dates even after expiry", async () => {
  const t = convexTest(schema, modules);
  expect(await delivery(t, "missing")).toEqual(free);
  await t.run(async ({ db }) => {
    await db.insert("entitlements", {
      userId: "expired", planKey: "pro_monthly", features: entitlements.getFeaturesForPlan("pro_monthly"),
      validUntil: now - 1, updatedAt: now - 2,
    });
    await db.insert("digestTrials", { userId: "expired", source: "d0", startedAt: 0, endsAt: now - 1 });
    await db.insert("digestTrials", { userId: "expired", source: "s0", startedAt: now, endsAt: now + 1 });
  });
  expect(await delivery(t, "expired")).toEqual({ ...free, digestTrialStartedAt: 0, digestTrialEndsAt: now - 1 });
});

test("delivery includes both paid webhook limits and trial dates", async () => {
  const t = convexTest(schema, modules);
  await t.run(async ({ db }) => {
    await db.insert("entitlements", {
      userId: "paid", planKey: "api_starter", features: entitlements.getFeaturesForPlan("api_starter"),
      validUntil: now + 1, updatedAt: now,
    });
    await db.insert("digestTrials", { userId: "paid", source: "settings", startedAt: now, endsAt: now + 1 });
  });
  expect(await delivery(t, "paid")).toEqual({
    tier: 2, planKey: "api_starter", webhookSubscriptionsMax: 5, webhookDeliveriesPerDay: 500,
    digestTrialStartedAt: now, digestTrialEndsAt: now + 1,
  });
});

test("Enterprise delivery skips account reads and preserves an explicit unlimited quota", async () => {
  // Only entitlements.by_userId and digestTrials.by_userId fit this budget.
  const t = convexTest({ schema, modules, transactionLimits: { databaseQueries: 2 } });
  const features = entitlements.getFeaturesForPlan("enterprise");
  await t.run(async ({ db }) => {
    const accountId = await db.insert("enterpriseAccounts", {
      name: "Example", contractStart: now - 1, contractEnd: now + 1, seatCap: 1,
      dailyRequestAllowance: 1000, perMinuteBurst: 10, breakerMultiple: 5,
      monthlyInputTokens: 1000, monthlyOutputTokens: 1000, allowedProviders: ["anthropic"],
      overagePerThousandRequestsUsd: 1, overagePerMillionInputTokensUsd: 1,
      overagePerMillionOutputTokensUsd: 1, createdAt: now, updatedAt: now,
    });
    await db.insert("enterpriseMembers", { accountId, userId: "member", status: "active", role: "member", updatedAt: now });
    await db.insert("entitlements", { userId: "member", planKey: "enterprise", features, validUntil: now + 1, updatedAt: now });
  });
  const expected = { ...free, tier: 3, planKey: "enterprise", webhookSubscriptionsMax: 25, webhookDeliveriesPerDay: 5000 };
  expect(await delivery(t, "member")).toEqual(expected);
  // The current catalog only has finite quotas. Simulate a resolved unlimited contract.
  vi.spyOn(entitlements, "rowFeatures").mockReturnValueOnce({
    ...features, planLimits: { ...features.planLimits!, webhookDeliveriesPerDay: null },
  });
  expect(await delivery(t, "member")).toEqual({ ...expected, webhookDeliveriesPerDay: null });
});
