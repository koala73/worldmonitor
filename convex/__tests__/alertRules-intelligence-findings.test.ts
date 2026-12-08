/**
 * alertRules: the opt-in Intelligence findings alert (#11687) is Pro-only on
 * both rule writers. The gate runs once, at write time; the relay re-applies
 * it at delivery (scripts/lib/free-tier-delivery.cjs).
 */

import { readFileSync } from "node:fs";
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { INTELLIGENCE_FINDING_EVENT_TYPE } from "../../shared/alert-rule-shape";

const modules = import.meta.glob("../**/*.ts");

const ALICE = "user-findings-alice";
const VARIANT = "full";

async function seedPro(t: ReturnType<typeof convexTest>, userId: string) {
  await t.run(async (ctx) => {
    await ctx.db.insert("entitlements", {
      userId,
      planKey: "pro_monthly",
      features: { tier: 1, maxDashboards: 10, apiAccess: false, apiRateLimit: 0, prioritySupport: false, exportFormats: ["json"] },
      validUntil: Date.now() + 30 * 24 * 60 * 60 * 1000,
      updatedAt: Date.now(),
    });
  });
}

async function readRow(t: ReturnType<typeof convexTest>, userId: string) {
  return await t.run(async (ctx) => ctx.db
    .query("alertRules")
    .withIndex("by_user_variant", (q) => q.eq("userId", userId).eq("variant", VARIANT))
    .unique());
}

const base = {
  variant: VARIANT,
  enabled: true,
  eventTypes: [INTELLIGENCE_FINDING_EVENT_TYPE],
  sensitivity: "critical" as const,
  channels: [] as never[],
};

const WRITERS = [
  ["setAlertRulesForUser", internal.alertRules.setAlertRulesForUser],
  ["setNotificationConfigForUser", internal.alertRules.setNotificationConfigForUser],
] as const;

describe("alertRules: intelligence findings", () => {
  test("the rule gate, the relay and the producer name the same event type", () => {
    const relay = readFileSync(new URL("../../scripts/notification-relay.cjs", import.meta.url), "utf8");
    const producer = readFileSync(new URL("../../scripts/seed-intelligence-findings.mjs", import.meta.url), "utf8");
    expect(relay).toContain(`const INTELLIGENCE_FINDING_EVENT_TYPE = '${INTELLIGENCE_FINDING_EVENT_TYPE}';`);
    expect(producer).toContain(`export const INTELLIGENCE_FINDING_EVENT_TYPE = '${INTELLIGENCE_FINDING_EVENT_TYPE}';`);
  });

  for (const [name, mutation] of WRITERS) {
    test(`${name}: a free account cannot opt in`, async () => {
      const t = convexTest(schema, modules);
      await expect(t.mutation(mutation, { userId: ALICE, ...base, countries: ["UA"] })).rejects.toThrow(/PRO_REQUIRED/);
      expect(await readRow(t, ALICE)).toBeNull();
    });

    test(`${name}: a Pro account opts in`, async () => {
      const t = convexTest(schema, modules);
      await seedPro(t, ALICE);
      await t.mutation(mutation, { userId: ALICE, ...base });
      expect((await readRow(t, ALICE))?.eventTypes).toEqual([INTELLIGENCE_FINDING_EVENT_TYPE]);
    });

    test(`${name}: a free account can still save a rule without it`, async () => {
      const t = convexTest(schema, modules);
      await t.mutation(mutation, { userId: ALICE, ...base, eventTypes: [], countries: ["UA"] });
      expect((await readRow(t, ALICE))?.eventTypes).toEqual([]);
    });
  }
});
