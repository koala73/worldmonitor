import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";

const modules = import.meta.glob("../**/*.ts");
const NOW = Date.UTC(2026, 10, 30, 14, 0, 0);

function validActiveInvestigation(id: string, status = "active") {
  return {
    investigationId: id,
    domain: "maritime",
    title: `Corridor divergence ${id}`,
    countryIso2: "EG",
    thesisSummary: "AIS queue dwell dropped 42% without mainstream pickup.",
    nullHypothesisSummary: "Routine 48h pilotage rotation window.",
    status: status as "active",
    shadowOnly: false,
    gateVerdicts: {
      gate1Status: "verified" as const,
      gate2Status: "passed" as const,
      gate3NoveltyDistance: 0.42,
      gate4TripwireReady: true,
    },
    evidenceItems: [
      {
        evidenceId: "ev_1",
        kind: "correlation",
        publisherFamily: "label:port-authority-eg",
        value: "42",
        unit: "percent",
        factText: "Northbound tanker dwell fell 42 percent on Nov 30, 2026.",
        sourceUrl: "https://example.org/port/berth.json",
        observedAt: NOW - 60_000,
        verdict: "verified" as const,
      },
    ],
    forecastProbability: 0.65,
    baseRateBaseline: 0.2,
    tripwireDeadline: NOW + 24 * 60 * 60 * 1000,
    tripwireCondition: "Dwell remains below 60% of 30d baseline by deadline.",
    createdAt: NOW,
    updatedAt: NOW,
  };
}

async function seedProUser(t: ReturnType<typeof convexTest>, userId: string, tier = 1, validUntil = NOW + 86_400_000) {
  await t.run(async (ctx) => {
    await ctx.db.insert("entitlements", {
      userId,
      planKey: tier >= 1 ? "pro_monthly" : "free",
      features: {
        tier,
        apiAccess: tier >= 1,
        apiRateLimit: tier >= 1 ? 100 : 0,
        maxDashboards: tier >= 1 ? 10 : 3,
        prioritySupport: false,
        exportFormats: ["csv"],
        mcpAccess: tier >= 1,
        embedAccess: false,
      },
      validUntil,
      updatedAt: NOW,
    });
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("investigation user actions (subscribe, vote, pin)", () => {
  test("entitled Pro user follows a tripwire, pins the investigation, and votes signal/slop with separated human vs agent tallies", async () => {
    const t = convexTest(schema, modules);
    await seedProUser(t, "user_pro_1", 1);
    await t.mutation(internal.investigations.upsertCandidate, validActiveInvestigation("inv-suez-01"));

    const sub = await t.mutation(internal.investigations.subscribeTripwire, {
      userId: "user_pro_1",
      investigationId: "inv-suez-01",
      clientRequestId: "req-sub-1",
    });
    expect(sub.subscribed).toBe(true);
    expect(sub.activeSubscriptionCount).toBe(1);
    expect(sub.maxSubscriptions).toBe(25);
    expect(sub.idempotent).toBe(false);

    // Re-subscribing is idempotent.
    const subAgain = await t.mutation(internal.investigations.subscribeTripwire, {
      userId: "user_pro_1",
      investigationId: "inv-suez-01",
      clientRequestId: "req-sub-1",
    });
    expect(subAgain.subscribed).toBe(true);
    expect(subAgain.idempotent).toBe(true);
    expect(subAgain.activeSubscriptionCount).toBe(1);

    const pinRes = await t.mutation(internal.userPreferences.setPinnedInvestigation, {
      userId: "user_pro_1",
      variant: "full",
      investigationId: "inv-suez-01",
      pinned: true,
    });
    expect(pinRes.pinned).toBe(true);
    expect(pinRes.pinnedInvestigationIds).toEqual(["inv-suez-01"]);

    const humanVote = await t.mutation(internal.investigations.voteInvestigation, {
      userId: "user_pro_1",
      investigationId: "inv-suez-01",
      voterKind: "human",
      verdict: "signal",
      clientRequestId: "vote-h-1",
    });
    expect(humanVote.verdict).toBe("signal");
    expect(humanVote.voterKind).toBe("human");
    expect(humanVote.idempotent).toBe(false);
    expect(humanVote.tallies).toEqual({
      humanSignal: 1,
      humanSlop: 0,
      agentSignal: 0,
      agentSlop: 0,
      revision: 1,
    });

    // Same clientRequestId returns idempotent result without changing verdict.
    const dupVote = await t.mutation(internal.investigations.voteInvestigation, {
      userId: "user_pro_1",
      investigationId: "inv-suez-01",
      voterKind: "human",
      verdict: "slop",
      clientRequestId: "vote-h-1",
    });
    expect(dupVote.idempotent).toBe(true);
    expect(dupVote.verdict).toBe("signal");

    // Toggling human vote with new clientRequestId updates the single record.
    const toggledVote = await t.mutation(internal.investigations.voteInvestigation, {
      userId: "user_pro_1",
      investigationId: "inv-suez-01",
      voterKind: "human",
      verdict: "slop",
      reasonCode: "routine_maintenance",
      clientRequestId: "vote-h-2",
    });
    expect(toggledVote.idempotent).toBe(false);
    expect(toggledVote.verdict).toBe("slop");
    expect(toggledVote.tallies).toEqual({
      humanSignal: 0,
      humanSlop: 1,
      agentSignal: 0,
      agentSlop: 0,
      revision: 2,
    });

    // Agent vote for the same user is tallied independently from human votes.
    const agentVote = await t.mutation(internal.investigations.voteInvestigation, {
      userId: "user_pro_1",
      investigationId: "inv-suez-01",
      voterKind: "agent",
      verdict: "signal",
      clientRequestId: "vote-a-1",
    });
    expect(agentVote.tallies).toEqual({
      humanSignal: 0,
      humanSlop: 1,
      agentSignal: 1,
      agentSlop: 0,
      revision: 3,
    });

    const userState = await t.query(internal.investigations.getUserInvestigationState, {
      userId: "user_pro_1",
      variant: "full",
    });
    expect(userState.pinnedInvestigationIds).toEqual(["inv-suez-01"]);
    expect(userState.subscribedInvestigationIds).toEqual(["inv-suez-01"]);
    expect(userState.maxSubscriptions).toBe(25);
    expect(userState.votes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ investigationId: "inv-suez-01", verdict: "slop", voterKind: "human" }),
      ]),
    );

    const unsub = await t.mutation(internal.investigations.unsubscribeTripwire, {
      userId: "user_pro_1",
      investigationId: "inv-suez-01",
    });
    expect(unsub.subscribed).toBe(false);
    expect(unsub.activeSubscriptionCount).toBe(0);

    const unpin = await t.mutation(internal.userPreferences.setPinnedInvestigation, {
      userId: "user_pro_1",
      variant: "full",
      investigationId: "inv-suez-01",
      pinned: false,
    });
    expect(unpin.pinned).toBe(false);
    expect(unpin.pinnedInvestigationIds).toEqual([]);
  });

  test("rejects free-tier and expired users before any write", async () => {
    const t = convexTest(schema, modules);
    await seedProUser(t, "user_free", 0);
    await seedProUser(t, "user_expired", 1, NOW - 1000);
    await t.mutation(internal.investigations.upsertCandidate, validActiveInvestigation("inv-suez-02"));

    for (const userId of ["user_free", "user_expired", "user_no_row"]) {
      await expect(
        t.mutation(internal.investigations.subscribeTripwire, {
          userId,
          investigationId: "inv-suez-02",
        }),
      ).rejects.toThrow(/ENTITLEMENT_REQUIRED/);

      await expect(
        t.mutation(internal.investigations.voteInvestigation, {
          userId,
          investigationId: "inv-suez-02",
          voterKind: "human",
          verdict: "signal",
          clientRequestId: `vote-${userId}`,
        }),
      ).rejects.toThrow(/ENTITLEMENT_REQUIRED/);

      await expect(
        t.mutation(internal.userPreferences.setPinnedInvestigation, {
          userId,
          variant: "full",
          investigationId: "inv-suez-02",
          pinned: true,
        }),
      ).rejects.toThrow(/ENTITLEMENT_REQUIRED/);
    }
  });

  test("rejects subscribing to retracted, expired, shadow, or missing investigations and enforces 25-tripwire cap", async () => {
    const t = convexTest(schema, modules);
    await seedProUser(t, "user_cap", 1);

    await t.mutation(internal.investigations.upsertCandidate, validActiveInvestigation("inv-shadow-01", "shadow_only"));
    await t.mutation(internal.investigations.upsertCandidate, validActiveInvestigation("inv-retract-01", "active"));
    await t.mutation(internal.investigations.retractInvestigation, {
      investigationId: "inv-retract-01",
      reason: "data_integrity_fault",
      updatedAt: NOW + 1000,
    });
    await t.mutation(internal.investigations.upsertCandidate, validActiveInvestigation("inv-expired-01", "active"));
    await t.mutation(internal.investigations.transitionInvestigationStatus, {
      investigationId: "inv-expired-01",
      nextStatus: "tripwire_expired",
      updatedAt: NOW + 1000,
    });

    for (const id of ["inv-shadow-01", "inv-retract-01", "inv-expired-01", "inv-missing-99"]) {
      await expect(
        t.mutation(internal.investigations.subscribeTripwire, {
          userId: "user_cap",
          investigationId: id,
        }),
      ).rejects.toThrow(/INVESTIGATION_NOT_SUBSCRIBABLE/);
    }

    await expect(
      t.mutation(internal.investigations.voteInvestigation, {
        userId: "user_cap",
        investigationId: "inv-retract-01",
        voterKind: "human",
        verdict: "slop",
        clientRequestId: "vote-retracted",
      }),
    ).rejects.toThrow(/INVESTIGATION_NOT_VOTABLE/);

    for (let i = 1; i <= 25; i++) {
      const id = `inv-cap-${String(i).padStart(2, "0")}`;
      await t.mutation(internal.investigations.upsertCandidate, validActiveInvestigation(id));
      const res = await t.mutation(internal.investigations.subscribeTripwire, {
        userId: "user_cap",
        investigationId: id,
      });
      expect(res.activeSubscriptionCount).toBe(i);
    }

    await t.mutation(internal.investigations.upsertCandidate, validActiveInvestigation("inv-cap-26"));
    await expect(
      t.mutation(internal.investigations.subscribeTripwire, {
        userId: "user_cap",
        investigationId: "inv-cap-26",
      }),
    ).rejects.toThrow(/SUBSCRIPTION_LIMIT_REACHED/);
  });

  test("rejects writes for accounts with deletion in progress", async () => {
    const t = convexTest(schema, modules);
    await seedProUser(t, "user_deleting", 1);
    await t.mutation(internal.investigations.upsertCandidate, validActiveInvestigation("inv-del-01"));
    await t.run(async (ctx) => {
      await ctx.db.insert("accountDeletions", {
        userId: "user_deleting",
        userIdHash: "hash_user_deleting",
        source: "self",
        status: "pending",
        step: "follows",
        startedAt: NOW,
        updatedAt: NOW,
      });
    });

    await expect(
      t.mutation(internal.investigations.subscribeTripwire, {
        userId: "user_deleting",
        investigationId: "inv-del-01",
      }),
    ).rejects.toThrow(/ACCOUNT_DELETION_IN_PROGRESS/);
  });

  test("HTTP /relay/investigations/action requires CONVEX_TENANT_RELAY_SECRET and rejects ingestion secrets", async () => {
    vi.stubEnv("CONVEX_TENANT_RELAY_SECRET", "tenant-secret-123");
    vi.stubEnv("RELAY_SHARED_SECRET", "ingestion-secret-456");

    const t = convexTest(schema, modules);
    await seedProUser(t, "user_http_1", 1);
    await t.mutation(internal.investigations.upsertCandidate, validActiveInvestigation("inv-http-01"));

    const wrongAuth = await t.fetch("/relay/investigations/action", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer ingestion-secret-456",
      },
      body: JSON.stringify({
        action: "subscribe_tripwire",
        userId: "user_http_1",
        investigationId: "inv-http-01",
      }),
    });
    expect(wrongAuth.status).toBe(401);

    const okRes = await t.fetch("/relay/investigations/action", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tenant-secret-123",
      },
      body: JSON.stringify({
        action: "subscribe_tripwire",
        userId: "user_http_1",
        investigationId: "inv-http-01",
      }),
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { subscribed: boolean; activeSubscriptionCount: number };
    expect(body.subscribed).toBe(true);
    expect(body.activeSubscriptionCount).toBe(1);
  });
});
