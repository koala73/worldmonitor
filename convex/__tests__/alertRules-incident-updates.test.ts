/**
 * alertRules: the opt-in incident_update webhook event (#12540) is Pro-only on
 * both rule writers. The gate runs at write time; the relay and dispatcher
 * re-apply it at delivery time.
 */

import { readFileSync } from "node:fs";
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { INCIDENT_UPDATE_EVENT_TYPE } from "../../shared/alert-rule-shape";

const modules = import.meta.glob("../**/*.ts");

const ALICE = "user-incidents-alice";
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
  eventTypes: [INCIDENT_UPDATE_EVENT_TYPE],
  sensitivity: "critical" as const,
  channels: [] as never[],
};

const WRITERS = [
  ["setAlertRulesForUser", internal.alertRules.setAlertRulesForUser],
  ["setNotificationConfigForUser", internal.alertRules.setNotificationConfigForUser],
] as const;

describe("alertRules: incident updates", () => {
  test("the rule gate, the relay and the webhook module name the same event type", () => {
    const relay = readFileSync(new URL("../../scripts/notification-relay.cjs", import.meta.url), "utf8");
    const webhooks = readFileSync(new URL("../../server/worldmonitor/incidents/v1/webhooks.ts", import.meta.url), "utf8");
    expect(relay).toContain(`const INCIDENT_UPDATE_EVENT_TYPE = '${INCIDENT_UPDATE_EVENT_TYPE}';`);
    expect(webhooks).toContain(`export const INCIDENT_UPDATE_EVENT_TYPE = '${INCIDENT_UPDATE_EVENT_TYPE}';`);
  });

  for (const [name, mutation] of WRITERS) {
    test(`${name}: a free account cannot opt in`, async () => {
      const t = convexTest(schema, modules);
      await expect(t.mutation(mutation, { userId: ALICE, ...base, countries: ["FR"] })).rejects.toThrow(/PRO_REQUIRED/);
      expect(await readRow(t, ALICE)).toBeNull();
    });

    test(`${name}: a Pro account opts in`, async () => {
      const t = convexTest(schema, modules);
      await seedPro(t, ALICE);
      await t.mutation(mutation, { userId: ALICE, ...base });
      expect((await readRow(t, ALICE))?.eventTypes).toEqual([INCIDENT_UPDATE_EVENT_TYPE]);
    });

    test(`${name}: a free account can still save a rule without it`, async () => {
      const t = convexTest(schema, modules);
      await t.mutation(mutation, { userId: ALICE, ...base, eventTypes: [], countries: ["FR"] });
      expect((await readRow(t, ALICE))?.eventTypes).toEqual([]);
    });
  }
});
