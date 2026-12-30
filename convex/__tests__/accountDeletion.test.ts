import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import {
  company,
  grantProvisioned,
  installCompanyMonitoringTestEnvironment,
  modules,
  schema,
} from "./companyMonitoring.helpers";
import {
  ACCOUNT_DELETION_REGISTRY,
  sha256Hex,
  tombstoneUserId,
} from "../accountDeletion/registry";
import { PERSONAL_DELETE_TABLES } from "../accountDeletion/batches";
import { getFeaturesForPlan } from "../lib/entitlements";

const { dodoUpdateMock } = vi.hoisted(() => ({
  dodoUpdateMock: vi.fn(async () => ({ status: "cancelled" })),
}));

vi.mock("dodopayments", () => {
  class NotFoundError extends Error {
    status = 404;
  }
  class APIConnectionTimeoutError extends Error {
    constructor(message = "timeout") {
      super(message);
      this.name = "APIConnectionTimeoutError";
    }
  }
  return {
    DodoPayments: class {
      subscriptions = { update: dodoUpdateMock };
    },
    APIConnectionError: class extends Error {},
    NotFoundError,
    APIConnectionTimeoutError,
  };
});

installCompanyMonitoringTestEnvironment();

const USER_A = {
  subject: "user_deletion_a",
  tokenIdentifier: "clerk|user_deletion_a",
  email: "alice.delete@example.com",
};
const USER_B = {
  subject: "user_deletion_b",
  tokenIdentifier: "clerk|user_deletion_b",
  email: "bob.keep@example.com",
};
const OWNER = {
  subject: "user_deletion_owner",
  tokenIdentifier: "clerk|user_deletion_owner",
  email: "owner@acme.test",
};
const INVITEE = {
  subject: "user_deletion_invitee",
  tokenIdentifier: "clerk|user_deletion_invitee",
  email: "invitee@acme.test",
};

const fetchCalls: string[] = [];
// When set, a pipeline that deletes a brief envelope answers that DEL with an error.
let failBriefEnvelopeDelete = false;
// Resend contacts by address. DELETE answers 200 for a held address, 404 otherwise.
const resendContacts = new Set<string>();
// Statuses the next Resend contact DELETEs answer with, in order, before the store applies.
const resendDeleteFailures: number[] = [];

function hostnameOf(urlLike: string): string | null {
  try {
    return new URL(urlLike).hostname;
  } catch {
    return null;
  }
}

function isClerkApiUrl(urlLike: string): boolean {
  return hostnameOf(urlLike) === "api.clerk.com";
}

function fetchCallTargetsClerkApi(call: string): boolean {
  const match = /\s(https?:\/\/\S+)/.exec(call);
  return match != null && isClerkApiUrl(match[1]!);
}

async function makeT() {
  fetchCalls.length = 0;
  dodoUpdateMock.mockReset();
  dodoUpdateMock.mockResolvedValue({ status: "cancelled" });
  process.env.CLERK_SECRET_KEY = "sk_test_account_deletion";
  process.env.DODO_API_KEY = "ddp_test_account_deletion";
  process.env.UPSTASH_REDIS_REST_URL = "https://upstash.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "upstash-token";
  process.env.RESEND_API_KEY = "re_test_account_deletion";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = decodeURIComponent(String(input));
    const body = typeof init?.body === "string" ? init.body : "";
    fetchCalls.push(`${init?.method ?? "POST"} ${url} ${body}`.trim());
    if (isClerkApiUrl(url)) {
      if (init?.method !== "DELETE") {
        const userId = new URL(url).pathname.split("/").at(-1);
        const identity = [USER_A, USER_B, OWNER, INVITEE].find(user => user.subject === userId);
        if (identity) return Response.json({ id: userId, primary_email_address_id: "primary", email_addresses: [
          { id: "primary", email_address: identity.email, verification: { status: "verified" } },
        ] });
      }
      return new Response("gone", { status: 404 });
    }
    if (hostnameOf(url) === "api.resend.com" && url.includes("/contacts/") && init?.method === "DELETE") {
      const failure = resendDeleteFailures.shift();
      if (failure !== undefined) return new Response("resend unavailable", { status: failure });
      const email = url.split("/contacts/")[1]!;
      if (!resendContacts.delete(email)) return Response.json({ name: "not_found" }, { status: 404 });
      return Response.json({ object: "contact", contact: email, deleted: true });
    }
    if (url.includes("upstash.test")) {
      if (body.startsWith('["SCAN",')) return Response.json({ result: ["0", []] });
      if (url.includes("/get/")) {
        return Response.json({
          result: JSON.stringify({ issueSlot: "2026-09-21-1200" }),
        });
      }
      if (url.includes("/zrange/")) {
        return Response.json({ result: ["2026-09-14-1200", "2026-09-21-1200"] });
      }
      if (url.includes("/pipeline")) {
        const commands = JSON.parse(body || "[]") as string[][];
        return Response.json(commands.map((cmd) =>
          failBriefEnvelopeDelete && cmd[0] === "DEL" && /^brief:user_deletion_a:/.test(String(cmd[1]))
            ? { error: "ERR simulated" }
            : { result: 1 }));
      }
      return Response.json({ result: "OK" });
    }
    return new Response(`unexpected fetch ${url}`, { status: 500 });
  });
  const t = convexTest(schema, modules);
  await t.mutation(internal.followedCountries._seedShards, {});
  await t.mutation(internal.followedCountries._seedCountryLocks, {});
  return t;
}

afterEach(() => {
  dodoUpdateMock.mockReset();
  vi.unstubAllGlobals();
  fetchCalls.length = 0;
  failBriefEnvelopeDelete = false;
  resendContacts.clear();
  resendDeleteFailures.length = 0;
  delete process.env.RESEND_API_KEY;
  delete process.env.CLERK_SECRET_KEY;
  delete process.env.DODO_API_KEY;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
});

async function drainErase(t: ReturnType<typeof convexTest>) {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}

async function seedUser(
  t: ReturnType<typeof convexTest>,
  identity: { subject: string; email: string },
) {
  const now = Date.now();
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: identity.subject,
      email: identity.email,
      normalizedEmail: identity.email.toLowerCase(),
      localeTag: "en-US",
      localePrimary: "en",
      firstSeenAt: now,
      lastSeenAt: now,
      // About-you answers and their free text live on this row, so deleting
      // it is what erases them (KTD1).
      aboutYou: {
        version: 1,
        primaryUse: "markets",
        usageContext: "work",
        alternative: "a terminal my employer pays for",
        firstAnsweredAt: now,
        updatedAt: now,
        answerSurface: "dashboard",
      },
    });
  });
}

async function seedPersonalRow(
  t: ReturnType<typeof convexTest>,
  userId: string,
  email: string,
) {
  const now = Date.now();
  await t.run(async (ctx) => {
    await ctx.db.insert("userPreferences", {
      userId,
      variant: "full",
      data: { theme: "dark" },
      schemaVersion: 1,
      updatedAt: now,
      syncVersion: 1,
    });
    await ctx.db.insert("userDashboardTabs", {
      userId,
      variant: "full",
      tabId: "tab-abc-def",
      version: 1,
      deleted: false,
      record: { name: "Markets", panels: [{ key: "markets", on: true }] },
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("userDashboardTabVersionFloors", { userId, variant: "full", version: 3, updatedAt: now });
    await ctx.db.insert("notificationChannels", {
      userId,
      channelType: "email",
      email,
      verified: true,
      linkedAt: now,
    });
    await ctx.db.insert("userApiKeys", {
      userId,
      name: "test-key",
      keyPrefix: "wm_test01",
      keyHash: "a".repeat(64),
      createdAt: now,
    });
    await ctx.db.insert("customers", {
      userId,
      dodoCustomerId: `cus_${userId}`,
      email,
      normalizedEmail: email.toLowerCase(),
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("paymentEvents", {
      userId,
      dodoPaymentId: `pay_${userId}`,
      type: "charge",
      amount: 2900,
      currency: "USD",
      status: "succeeded",
      rawPayload: {
        customer: { customer_id: `cus_${userId}`, email, name: "Alice Example" },
        email,
      },
      occurredAt: now,
    });
    await ctx.db.insert("registrations", {
      email,
      normalizedEmail: email.toLowerCase(),
      registeredAt: now,
    });
    await ctx.db.insert("contactMessages", {
      name: "Alice",
      email,
      source: "test",
      receivedAt: now,
      normalizedEmail: email.toLowerCase(),
    });
    await ctx.db.insert("emailSuppressions", {
      normalizedEmail: email.toLowerCase(),
      reason: "bounce",
      suppressedAt: now,
    });
    await ctx.db.insert("agentFeedback", {
      kind: "bug",
      surfaceType: "mcp_tool",
      surfaceName: "get_market_data",
      summary: "Quotes are empty",
      redacted: false,
      fingerprint: "f".repeat(64),
      retryKey: "e".repeat(64),
      reporterKey: `principal:${userId}`,
      authKind: "keyed",
      principalId: userId,
      status: "received",
      receivedAt: now,
      updatedAt: now,
    });
  });
}

async function followCountry(
  t: ReturnType<typeof convexTest>,
  identity: { subject: string; tokenIdentifier: string },
  country: string,
) {
  await t.withIdentity(identity).mutation(api.followedCountries.followCountry, {
    country,
  });
}

async function rawCountryCount(
  t: ReturnType<typeof convexTest>,
  country: string,
): Promise<number> {
  return t.run(async (ctx) => {
    const rows = await ctx.db
      .query("followedCountriesCounts")
      .withIndex("by_country", (q) => q.eq("country", country))
      .collect();
    return rows.reduce((sum, row) => sum + row.count, 0);
  });
}

async function deletionRow(
  t: ReturnType<typeof convexTest>,
  userId: string,
) {
  return t.run(async (ctx) =>
    ctx.db
      .query("accountDeletions")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique(),
  );
}

async function rowsForUser(
  t: ReturnType<typeof convexTest>,
  table:
    | "users"
    | "userPreferences"
    | "userDashboardTabs"
    | "userDashboardTabVersionFloors"
    | "notificationChannels"
    | "userApiKeys"
    | "entitlements"
    | "followedCountries"
    | "customers"
    | "paymentEvents"
    | "subscriptions"
    | "businessProGrants",
  userId: string,
) {
  return t.run(async (ctx) => {
    switch (table) {
      case "users":
        return ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", userId)).collect();
      case "userPreferences":
        return ctx.db
          .query("userPreferences")
          .withIndex("by_user_variant", (q) => q.eq("userId", userId))
          .collect();
      case "userDashboardTabs":
        return ctx.db
          .query("userDashboardTabs")
          .withIndex("by_user_variant", (q) => q.eq("userId", userId))
          .collect();
      case "userDashboardTabVersionFloors":
        return ctx.db
          .query("userDashboardTabVersionFloors")
          .withIndex("by_user_variant", (q) => q.eq("userId", userId))
          .collect();
      case "notificationChannels":
        return ctx.db
          .query("notificationChannels")
          .withIndex("by_user", (q) => q.eq("userId", userId))
          .collect();
      case "userApiKeys":
        return ctx.db
          .query("userApiKeys")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .collect();
      case "entitlements":
        return ctx.db
          .query("entitlements")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .collect();
      case "followedCountries":
        return ctx.db
          .query("followedCountries")
          .withIndex("by_user", (q) => q.eq("userId", userId))
          .collect();
      case "customers":
        return ctx.db
          .query("customers")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .collect();
      case "paymentEvents":
        return ctx.db
          .query("paymentEvents")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .collect();
      case "subscriptions":
        return ctx.db
          .query("subscriptions")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .collect();
      case "businessProGrants":
        return ctx.db
          .query("businessProGrants")
          .withIndex("by_inviteeUserId", (q) => q.eq("inviteeUserId", userId))
          .collect();
      default: {
        const exhaustive: never = table;
        throw new Error(exhaustive);
      }
    }
  });
}

describe("account deletion — requestAccountDeletion auth", () => {
  test("unauthenticated request throws AUTH_REQUIRED", async () => {
    const t = await makeT();
    await expect(
      t.action(api.accountDeletion.erase.requestAccountDeletion, {}),
    ).rejects.toThrow("AUTH_REQUIRED");
  });
});

describe("account deletion — eraseConfirmedUser identity", () => {
  test("support rejects a missing userId", async () => {
    const t = await makeT();
    await expect(
      t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
        userId: "",
        source: "support",
      }),
    ).rejects.toThrow("USER_ID_REQUIRED");
  });

  test("email is not an accepted argument", async () => {
    const t = await makeT();
    await expect(
      t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
        userId: USER_A.subject,
        source: "support",
        email: USER_A.email,
      } as never),
    ).rejects.toThrow(/Unexpected field `email`/);
  });
});

// Every table in PERSONAL_DELETE_TABLES must actually lose the caller's rows.
// The registry-parity test below proves a table is LISTED; it cannot prove the
// walk reaches it. Thirteen of the listed tables had no behavioural coverage
// at all, and the list grows (agentFeedback, enterpriseMembers,
// proBusinessUpgradeAdmissions and alertScopeNotices were all appended after
// the erasure tests were written), so this enumerates the constant instead of
// naming tables: a table added without a seeder here fails immediately.
const PERSONAL_ROW_SEEDERS: Record<
  Exclude<(typeof PERSONAL_DELETE_TABLES)[number], "users">,
  (ctx: MutationCtx, userId: string, email: string, now: number) => Promise<unknown>
> = {
  userPreferences: (ctx, userId, _email, now) => ctx.db.insert("userPreferences", {
    userId, variant: "coverage", data: { theme: "dark" }, schemaVersion: 1, syncVersion: 1, updatedAt: now,
  }),
  userPreferenceWriteRateLimits: (ctx, userId, _email, now) => ctx.db.insert("userPreferenceWriteRateLimits", {
    userId, windowStart: now, count: 1, updatedAt: now,
  }),
  userDashboardTabs: (ctx, userId, _email, now) => ctx.db.insert("userDashboardTabs", {
    userId, variant: "coverage", tabId: "tab-cov-erage", version: 1, deleted: false,
    record: { name: "Coverage", panels: [{ key: "markets", on: true }] }, createdAt: now, updatedAt: now,
  }),
  userDashboardTabVersionFloors: (ctx, userId, _email, now) => ctx.db.insert("userDashboardTabVersionFloors", {
    userId, variant: "coverage", version: 1, updatedAt: now,
  }),
  emailEngagementEvents: (ctx, userId, _email, now) => ctx.db.insert("emailEngagementEvents", {
    webhookEventId: `msg-${userId}`, userId, kind: "brief", eventType: "email.clicked", occurredAt: now,
  }),
  billingEmailUpdateAttempts: (ctx, userId, _email, now) => ctx.db.insert("billingEmailUpdateAttempts", {
    userId, attemptedAt: now,
  }),
  passReminderSends: (ctx, userId, _email, now) => ctx.db.insert("passReminderSends", {
    userId, accessUntil: now, sentAt: now,
  }),
  notificationChannels: (ctx, userId, email, now) => ctx.db.insert("notificationChannels", {
    userId, channelType: "email", email, verified: true, linkedAt: now,
  }),
  alertRules: (ctx, userId, _email, now) => ctx.db.insert("alertRules", {
    userId, variant: "full", enabled: true, eventTypes: ["conflict"],
    sensitivity: "high", channels: ["email"], updatedAt: now,
  }),
  telegramPairingTokens: (ctx, userId, _email, now) => ctx.db.insert("telegramPairingTokens", {
    userId, token: `tok-${userId}`, expiresAt: now + 600_000, used: false,
  }),
  userApiKeys: (ctx, userId, _email, now) => ctx.db.insert("userApiKeys", {
    userId, name: "coverage-key", keyPrefix: "wm_cover1", keyHash: "c".repeat(64), createdAt: now,
  }),
  embedKeys: (ctx, userId, _email, now) => ctx.db.insert("embedKeys", {
    userId, name: "coverage-embed", keyPrefix: "wme_cover", keyHash: "d".repeat(64), createdAt: now,
  }),
  mcpProTokens: (ctx, userId, _email, now) => ctx.db.insert("mcpProTokens", {
    userId, clientId: "client_coverage", name: "coverage-token", createdAt: now,
  }),
  userReferralCodes: (ctx, userId, _email, now) => ctx.db.insert("userReferralCodes", {
    userId, code: `ref-${userId}`, createdAt: now,
  }),
  userReferralCredits: (ctx, userId, email, now) => ctx.db.insert("userReferralCredits", {
    referrerUserId: userId, refereeEmail: `referee-${email}`, createdAt: now,
  }),
  entitlements: (ctx, userId, _email, now) => ctx.db.insert("entitlements", {
    userId, planKey: "free", features: getFeaturesForPlan("free"), validUntil: now + 86_400_000, updatedAt: now,
  }),
  aiRoutingPolicies: (ctx, userId, _email, now) => ctx.db.insert("aiRoutingPolicies", {
    userId, allowedProviders: ["openrouter"], reason: "coverage", updatedAt: now,
  }),
  apiUsageRollups: (ctx, userId, _email, now) => ctx.db.insert("apiUsageRollups", {
    userId, planKey: "api_starter", dimension: "api_daily_requests", windowKey: "2026-01-01",
    windowStart: now, windowEnd: now + 86_400_000, limit: 1000, usage: 1, usageRatio: 0.001,
    source: "coverage", sourceFreshAt: now, computedAt: now,
  }),
  apiPlanLimitNotices: (ctx, userId, _email, now) => ctx.db.insert("apiPlanLimitNotices", {
    userId, planKey: "api_starter", dimension: "api_daily_requests", state: "warning",
    windowKey: "2026-01-01", usage: 900, limit: 1000, usageRatio: 0.9, current: true,
    firstSeenAt: now, lastSeenAt: now, emailStatus: "pending", ctaKind: "checkout",
  }),
  checkoutAdmissions: (ctx, userId, _email, now) => ctx.db.insert("checkoutAdmissions", {
    userId, windowStart: now, count: 1,
  }),
  checkoutSessionEvents: (ctx, userId, _email, now) => ctx.db.insert("checkoutSessionEvents", {
    userId, productId: "pdt_coverage", anonymous: false, occurredAt: now,
  }),
  checkoutRecoveryEmails: (ctx, userId, _email, now) => ctx.db.insert("checkoutRecoveryEmails", {
    userId, step: "d1", episodeAt: now, productId: "pdt_coverage", status: "sent", claimedAt: now, sentAt: now,
  }),
  followedCountriesUserMeta: (ctx, userId, _email, now) => ctx.db.insert("followedCountriesUserMeta", {
    userId, count: 1, updatedAt: now,
  }),
  agentFeedback: (ctx, userId, _email, now) => ctx.db.insert("agentFeedback", {
    kind: "bug", surfaceType: "mcp_tool", surfaceName: "get_coverage", summary: "coverage row",
    redacted: false, fingerprint: "f".repeat(64), retryKey: "a".repeat(64),
    reporterKey: `principal:${userId}`, authKind: "keyed", principalId: userId,
    status: "received", receivedAt: now, updatedAt: now,
  }),
  // Use a former invite address so the current email cleanup cannot erase this seat.
  enterpriseMembers: async (ctx, userId, email, now) => {
    const accountId = await ctx.db.insert("enterpriseAccounts", {
      name: "Coverage Corp", contractStart: now, contractEnd: now + 86_400_000,
      dailyRequestAllowance: 1000, perMinuteBurst: 60,
      monthlyInputTokens: 1_000_000, monthlyOutputTokens: 1_000_000,
      overagePerThousandRequestsUsd: 1, overagePerMillionInputTokensUsd: 1,
      overagePerMillionOutputTokensUsd: 1, breakerMultiple: 2, seatCap: 5,
      allowedProviders: ["openrouter"], createdAt: now, updatedAt: now,
    });
    return ctx.db.insert("enterpriseMembers", {
      accountId, userId, email: `invite-${email}`, status: "active", role: "member", updatedAt: now,
    });
  },
  proBusinessUpgradeAdmissions: (ctx, userId, _email, now) => ctx.db.insert("proBusinessUpgradeAdmissions", {
    userId, windowStart: now, count: 1,
  }),
  alertScopeNotices: async (ctx, userId, _email, now) => {
    const ruleId = await ctx.db.insert("alertRules", {
      userId, variant: "scope", enabled: true, eventTypes: ["conflict"],
      sensitivity: "high", channels: ["email"], updatedAt: now,
    });
    return ctx.db.insert("alertScopeNotices", {
      userId, ruleId, variant: "scope", outcome: "scoped", countries: ["US"], createdAt: now,
      emailStatus: "pending",
    });
  },
  investigationVotes: (ctx, userId, _email, now) => ctx.db.insert("investigationVotes", {
    investigationId: "inv_deletion_test",
    userId,
    principalKey: `human:${userId}`,
    voterKind: "human",
    verdict: "signal",
    clientRequestId: `req_del_${userId}`,
    createdAt: now,
    updatedAt: now,
  }),
  investigationSubscriptions: (ctx, userId, _email, now) => ctx.db.insert("investigationSubscriptions", {
    investigationId: "inv_deletion_test",
    userId,
    createdAt: now,
    updatedAt: now,
  }),
  digestTrials: (ctx, userId, _email, now) => ctx.db.insert("digestTrials", {
    userId,
    startedAt: now,
    endsAt: now + 7 * 24 * 60 * 60 * 1000,
    source: "d0",
  }),
  lifecycleEnrollments: (ctx, userId, _email, now) => ctx.db.insert("lifecycleEnrollments", {
    userId,
    cohort: "treatment",
    enrolledAt: now,
    emailVerifiedAt: now,
  }),
  lifecycleEmails: (ctx, userId, email, now) => ctx.db.insert("lifecycleEmails", {
    userId,
    stage: "s0",
    status: "claimed",
    claimedAt: now,
    payload: {
      to: email,
      subject: "Welcome to WorldMonitor",
      html: "<p>Welcome</p>",
      text: "Welcome",
      unsubscribeUrl: null,
    },
  }),
  followedBeats: (ctx, userId, _email, now) => ctx.db.insert("followedBeats", {
    userId,
    beats: ["energy"],
    updatedAt: now,
  }),
  dunningEmailPayloads: (ctx, userId, email, now) => ctx.db.insert("dunningEmailPayloads", {
    userId,
    dodoSubscriptionId: `sub_dunning_${userId}`,
    step: "dunning_day0",
    episodeAt: now,
    idempotencyKey: `dunning/sub_dunning_${userId}/dunning_day0/${now}`,
    to: email,
    subject: "Payment failed",
    html: "<p>Update your payment method</p>",
    purpose: "transactional",
    generation: 0,
    createdAt: now,
    lastAttemptAt: now,
  }),
};

const SEEDED_PERSONAL_TABLES = PERSONAL_DELETE_TABLES.filter((table) => table !== "users");

type AccountDeletionTest = Awaited<ReturnType<typeof makeT>>;

async function personalRows(t: AccountDeletionTest, userId: string) {
  return t.run(async (ctx) => {
    const tables = [];
    for (const table of PERSONAL_DELETE_TABLES) {
      const rows = await ctx.db.query(table).collect();
      tables.push({
        table,
        rows: rows.filter((row) => {
          if ("referrerUserId" in row) return row.referrerUserId === userId;
          if ("principalId" in row) return row.principalId === userId;
          return "userId" in row && row.userId === userId;
        }),
      });
    }
    return tables;
  });
}

async function seedEveryPersonalTable(
  t: AccountDeletionTest,
  userId: string,
  email: string,
) {
  const now = Date.now();
  await t.run(async (ctx) => {
    for (const table of SEEDED_PERSONAL_TABLES) {
      await PERSONAL_ROW_SEEDERS[table](ctx, userId, email, now);
    }
  });
}

describe("account deletion erases every personal table", () => {
  test("the seeder map covers PERSONAL_DELETE_TABLES exactly", () => {
    // The point of the suite: a table appended to the walk without a row here
    // would otherwise be "covered" by a test that never stores anything in it.
    expect(Object.keys(PERSONAL_ROW_SEEDERS).sort()).toEqual([...SEEDED_PERSONAL_TABLES].sort());
  });

  test("self-delete empties every personal table for the caller and no one else", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    await seedUser(t, USER_B);
    await seedEveryPersonalTable(t, USER_A.subject, USER_A.email);
    await seedEveryPersonalTable(t, USER_B.subject, USER_B.email);

    const caller = await personalRows(t, USER_A.subject);
    const other = await personalRows(t, USER_B.subject);
    for (const account of [caller, other]) {
      expect(account.filter(({ rows }) => rows.length === 0).map(({ table }) => table)).toEqual([]);
    }

    await t.withIdentity(USER_A).action(api.accountDeletion.erase.requestAccountDeletion, {});
    await drainErase(t);

    await t.run(async (ctx) => {
      for (const { table, rows } of caller) {
        for (const row of rows) {
          expect(await ctx.db.get(row._id), table).toBeNull();
        }
      }
      for (const { table, rows } of other) {
        for (const row of rows) {
          expect(await ctx.db.get(row._id), table).toEqual(row);
        }
      }
    });
  });
});

describe("account deletion — Convex cascade", () => {
  test("self-delete erases the caller only and retains billing evidence", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    await seedUser(t, USER_B);
    await seedPersonalRow(t, USER_A.subject, USER_A.email);
    await seedPersonalRow(t, USER_B.subject, USER_B.email);
    await followCountry(t, USER_A, "US");
    await followCountry(t, USER_B, "US");
    expect(await rawCountryCount(t, "US")).toBe(2);

    await grantProvisioned(t, USER_A.subject);
    await t.mutation(internal.companyMonitoring.companies.createCompanyForOwner, {
      ownerUserId: USER_A.subject,
      clientRequestId: "delete-self-cm",
      company: company("Delete Self Co", "delete-self-co"),
    });

    const result = await t
      .withIdentity(USER_A)
      .action(api.accountDeletion.erase.requestAccountDeletion, {});
    await drainErase(t);

    expect(result.status === "pending" || result.status === "complete").toBe(true);
    const hash = await sha256Hex(USER_A.subject);
    expect(result.userIdHash).toBe(hash);
    const tombstone = tombstoneUserId(hash);

    const row = await deletionRow(t, USER_A.subject);
    expect(row?.status).toBe("complete");
    expect(row?.verifiedEmail).toBeUndefined();
    expect(row?.source).toBe("self");

    expect(await rowsForUser(t, "users", USER_A.subject)).toHaveLength(0);
    expect(await rowsForUser(t, "userPreferences", USER_A.subject)).toHaveLength(0);
    expect(await rowsForUser(t, "userDashboardTabs", USER_A.subject)).toHaveLength(0);
    expect(await rowsForUser(t, "userDashboardTabVersionFloors", USER_A.subject)).toHaveLength(0);
    expect(await rowsForUser(t, "notificationChannels", USER_A.subject)).toHaveLength(0);
    expect(await rowsForUser(t, "userApiKeys", USER_A.subject)).toHaveLength(0);
    expect(await rowsForUser(t, "entitlements", USER_A.subject)).toHaveLength(0);
    expect(await rowsForUser(t, "followedCountries", USER_A.subject)).toHaveLength(0);
    expect(await rowsForUser(t, "customers", USER_A.subject)).toHaveLength(0);
    const feedbackPrincipals = await t.run(async (ctx) =>
      (await ctx.db.query("agentFeedback").collect()).map((r) => r.principalId));
    expect(feedbackPrincipals).toEqual([USER_B.subject]);

    expect(await rowsForUser(t, "users", USER_B.subject)).toHaveLength(1);
    expect(await rowsForUser(t, "userPreferences", USER_B.subject)).toHaveLength(1);
    expect(await rowsForUser(t, "userDashboardTabs", USER_B.subject)).toHaveLength(1);
    expect(await rowsForUser(t, "userDashboardTabVersionFloors", USER_B.subject)).toHaveLength(1);
    expect(await rowsForUser(t, "followedCountries", USER_B.subject)).toHaveLength(1);
    expect(await rawCountryCount(t, "US")).toBe(1);

    const payments = await t.run(async (ctx) => ctx.db.query("paymentEvents").collect());
    const retained = payments.find((event) => event.dodoPaymentId === `pay_${USER_A.subject}`);
    expect(retained).toBeTruthy();
    expect(retained?.userId).toBe(tombstone);
    expect(retained?.amount).toBe(2900);
    const payload = retained?.rawPayload as {
      customer?: { email?: string; name?: string; customer_id?: string };
      metadata?: Record<string, unknown>;
    };
    expect(payload.customer?.email).toBe(USER_A.email);
    expect(payload.customer?.name).toBe("Alice Example");
    expect(payload.metadata).toBeUndefined();
    expect(payload.customer?.customer_id).toBe(`cus_${USER_A.subject}`);

    const customers = await t.run(async (ctx) => ctx.db.query("customers").collect());
    const anonymized = customers.find((item) => item.dodoCustomerId === `cus_${USER_A.subject}`);
    expect(anonymized?.userId).toBe(tombstone);
    expect(anonymized?.email).toBe(USER_A.email);
    expect(anonymized?.normalizedEmail).toBe(USER_A.email.toLowerCase());

    const registrations = await t.run(async (ctx) =>
      ctx.db
        .query("registrations")
        .withIndex("by_normalized_email", (q) =>
          q.eq("normalizedEmail", USER_A.email.toLowerCase()),
        )
        .collect(),
    );
    expect(registrations).toHaveLength(0);
    const contacts = await t.run(async (ctx) =>
      ctx.db
        .query("contactMessages")
        .withIndex("by_normalized_email_received", (q) =>
          q.eq("normalizedEmail", USER_A.email.toLowerCase()),
        )
        .collect(),
    );
    expect(contacts).toHaveLength(0);
    const suppressions = await t.run(async (ctx) =>
      ctx.db
        .query("emailSuppressions")
        .withIndex("by_normalized_email", (q) =>
          q.eq("normalizedEmail", USER_A.email.toLowerCase()),
        )
        .collect(),
    );
    expect(suppressions).toHaveLength(1);

    const cmAccounts = await t.run(async (ctx) =>
      ctx.db.query("companyMonitoringAccounts").collect(),
    );
    expect(cmAccounts.some((account) => account.terminalReason === "owner_deleted")).toBe(true);
    expect(cmAccounts.every((account) => account.ownerUserId !== USER_A.subject)).toBe(true);
  });

  test("second erase is already-deleted", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    const first = await t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
      userId: USER_A.subject,
      source: "support",
    });
    await drainErase(t);
    expect((await deletionRow(t, USER_A.subject))?.status).toBe("complete");

    const second = await t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
      userId: USER_A.subject,
      source: "support",
    });
    expect(second).toEqual({
      status: "already_deleted",
      userIdHash: first.userIdHash,
    });
    const rows = await t.run(async (ctx) => ctx.db.query("accountDeletions").collect());
    expect(rows).toHaveLength(1);
  });

  test("every erase creates a Company Monitoring denied fence even without a prior account", async () => {
    const t = await makeT();
    await t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
      userId: "user_never_used_cm",
      source: "support",
    });
    await drainErase(t);
    const accounts = await t.run(async (ctx) =>
      ctx.db.query("companyMonitoringAccounts").collect(),
    );
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      lifecycle: "denied",
      terminalReason: "owner_deleted",
    });
    expect(accounts[0]?.ownerUserId).toBeUndefined();
  });
});

describe("account deletion — business seats", () => {
  test("invitee delete removes their grant and leaves the owner subscription", async () => {
    const t = await makeT();
    await seedUser(t, OWNER);
    await seedUser(t, INVITEE);
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: OWNER.subject,
        dodoSubscriptionId: "sub_owner_keep",
        dodoProductId: "pdt_business",
        planKey: "api_business",
        status: "active",
        currentPeriodStart: now,
        currentPeriodEnd: now + 30 * 24 * 60 * 60 * 1000,
        rawPayload: { customer: { email: OWNER.email } },
        updatedAt: now,
      });
      await ctx.db.insert("businessProGrants", {
        businessSubscriptionId: "sub_owner_keep",
        ownerUserId: OWNER.subject,
        inviteeEmail: INVITEE.email.toLowerCase(),
        domain: "acme.test",
        status: "accepted",
        inviteeUserId: INVITEE.subject,
        createdAt: now,
        acceptedAt: now,
        expiresAt: now + 14 * 24 * 60 * 60 * 1000,
      });
      await ctx.db.insert("teamDashboards", {
        teamKey: "business:sub_owner_keep",
        variant: "full",
        name: "Ops wall",
        layout: { panels: [{ key: "live-news", on: true }] },
        version: 1,
        createdAt: now,
        updatedAt: now,
      });
    });

    await t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
      userId: INVITEE.subject,
      source: "support",
    });
    await drainErase(t);

    const grants = await t.run(async (ctx) => ctx.db.query("businessProGrants").collect());
    expect(grants).toHaveLength(0);
    const ownerSubs = await rowsForUser(t, "subscriptions", OWNER.subject);
    expect(ownerSubs).toHaveLength(1);
    expect(ownerSubs[0]).toMatchObject({
      userId: OWNER.subject,
      dodoSubscriptionId: "sub_owner_keep",
      status: "active",
    });
    expect(await rowsForUser(t, "users", OWNER.subject)).toHaveLength(1);
    // A seat holder leaving does not take the team's dashboards with them.
    expect(await t.run(async (ctx) => ctx.db.query("teamDashboards").collect())).toHaveLength(1);
  });

  test("owner delete removes grants and retains the owner subscription evidence", async () => {
    const t = await makeT();
    await seedUser(t, OWNER);
    await seedUser(t, INVITEE);
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: OWNER.subject,
        dodoSubscriptionId: "sub_owner_erase",
        dodoProductId: "pdt_business",
        planKey: "api_business",
        status: "active",
        currentPeriodStart: now,
        currentPeriodEnd: now + 30 * 24 * 60 * 60 * 1000,
        rawPayload: { customer: { email: OWNER.email, customer_id: "cus_owner" } },
        updatedAt: now,
      });
      await ctx.db.insert("businessProGrants", {
        businessSubscriptionId: "sub_owner_erase",
        ownerUserId: OWNER.subject,
        inviteeEmail: INVITEE.email.toLowerCase(),
        domain: "acme.test",
        status: "pending",
        createdAt: now,
        expiresAt: now + 14 * 24 * 60 * 60 * 1000,
      });
      for (const teamKey of ["business:sub_owner_erase", "business:sub_someone_else"]) {
        await ctx.db.insert("teamDashboards", {
          teamKey,
          variant: "full",
          name: "Ops wall",
          layout: { panels: [{ key: "live-news", on: true }] },
          version: 1,
          createdAt: now,
          updatedAt: now,
        });
      }
      await ctx.db.insert("dunningEmails", {
        dodoSubscriptionId: "sub_owner_erase",
        step: "dunning_day0",
        episodeAt: now,
        email: OWNER.email,
        sentAt: now,
      });
    });

    await t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
      userId: OWNER.subject,
      source: "support",
    });
    await drainErase(t);

    const hash = await sha256Hex(OWNER.subject);
    const tombstone = tombstoneUserId(hash);
    const grants = await t.run(async (ctx) => ctx.db.query("businessProGrants").collect());
    expect(grants).toHaveLength(0);
    expect(await rowsForUser(t, "subscriptions", OWNER.subject)).toHaveLength(0);
    const subs = await t.run(async (ctx) => ctx.db.query("subscriptions").collect());
    expect(subs).toHaveLength(1);
    expect(subs[0]?.userId).toBe(tombstone);
    expect(subs[0]?.dodoSubscriptionId).toBe("sub_owner_erase");
    const raw = subs[0]?.rawPayload as { customer?: { email?: string; customer_id?: string } };
    expect(raw.customer?.email).toBe(OWNER.email);
    expect(raw.customer?.customer_id).toBe("cus_owner");
    const dunning = await t.run(async (ctx) => ctx.db.query("dunningEmails").collect());
    expect(dunning[0]?.email).toBe(OWNER.email);
    expect(await rowsForUser(t, "users", INVITEE.subject)).toHaveLength(1);
    // The team ends with the owner's account, so its shared dashboards go too;
    // another team's are untouched.
    const dashboards = await t.run(async (ctx) => ctx.db.query("teamDashboards").collect());
    expect(dashboards.map((d) => d.teamKey)).toEqual(["business:sub_someone_else"]);
  });
});

describe("account deletion — enterprise accounts", () => {
  test("deleting a member removes their member row and leaves the account and other members", async () => {
    const t = await makeT();
    await seedUser(t, INVITEE);
    await seedUser(t, OWNER);
    const now = Date.now();
    const { accountId } = await t.mutation(internal.enterpriseAccounts.createAccount, {
      name: "Hexion",
      contractStart: now - 24 * 60 * 60 * 1000,
      contractEnd: now + 365 * 24 * 60 * 60 * 1000,
      dailyRequestAllowance: 50_000,
      perMinuteBurst: 300,
      monthlyInputTokens: 50_000_000,
      monthlyOutputTokens: 5_000_000,
      overagePerThousandRequestsUsd: 2,
      overagePerMillionInputTokensUsd: 4,
      overagePerMillionOutputTokensUsd: 20,
      seatCap: 5,
      allowedProviders: ["anthropic"],
    });
    await t.mutation(internal.enterpriseAccounts.addMemberByUserId, { accountId, userId: INVITEE.subject });
    await t.mutation(internal.enterpriseAccounts.addMemberByUserId, { accountId, userId: OWNER.subject });

    await t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
      userId: INVITEE.subject,
      source: "support",
    });
    await drainErase(t);

    const members = await t.run(async (ctx) => ctx.db.query("enterpriseMembers").collect());
    expect(members.map((m) => m.userId)).toEqual([OWNER.subject]);
    const accounts = await t.run(async (ctx) => ctx.db.query("enterpriseAccounts").collect());
    expect(accounts.map((a) => a._id)).toEqual([accountId]);
  });
});

describe("account deletion — enterprise invites", () => {
  test("self-delete erases Enterprise invites addressed to the caller's verified email", async () => {
    const t = await makeT();
    await seedUser(t, INVITEE);
    const now = Date.now();
    const { accountId } = await t.mutation(internal.enterpriseAccounts.createAccount, {
      name: "Hexion",
      contractStart: now - 24 * 60 * 60 * 1000,
      contractEnd: now + 365 * 24 * 60 * 60 * 1000,
      dailyRequestAllowance: 10_000,
      perMinuteBurst: 300,
      monthlyInputTokens: 15_000_000,
      monthlyOutputTokens: 3_000_000,
      overagePerThousandRequestsUsd: 3,
      overagePerMillionInputTokensUsd: 4,
      overagePerMillionOutputTokensUsd: 20,
      seatCap: 5,
      allowedProviders: ["anthropic"],
    });
    await t.run(async (ctx) => {
      for (const email of [INVITEE.email.toLowerCase(), "someone.else@acme.test"]) {
        await ctx.db.insert("enterpriseMembers", {
          accountId,
          email,
          status: "pending",
          role: "member",
          invitedAt: now,
          inviteExpiresAt: now + 14 * 24 * 60 * 60 * 1000,
          updatedAt: now,
        });
      }
    });

    await t.withIdentity(INVITEE).action(api.accountDeletion.erase.requestAccountDeletion, {});
    await drainErase(t);

    const left = await t.run(async (ctx) => ctx.db.query("enterpriseMembers").collect());
    expect(left.map((m) => m.email)).toEqual(["someone.else@acme.test"]);
  });

  test("an address match alone never erases a seat another user holds", async () => {
    const t = await makeT();
    await seedUser(t, INVITEE);
    const now = Date.now();
    const { accountId } = await t.mutation(internal.enterpriseAccounts.createAccount, {
      name: "Acme",
      contractStart: now - 24 * 60 * 60 * 1000,
      contractEnd: now + 365 * 24 * 60 * 60 * 1000,
      dailyRequestAllowance: 10_000,
      perMinuteBurst: 300,
      monthlyInputTokens: 15_000_000,
      monthlyOutputTokens: 3_000_000,
      overagePerThousandRequestsUsd: 3,
      overagePerMillionInputTokensUsd: 4,
      overagePerMillionOutputTokensUsd: 20,
      seatCap: 5,
      allowedProviders: ["anthropic"],
    });
    await t.run(async (ctx) => {
      // Accepted by an earlier holder of the address, who still holds the seat.
      await ctx.db.insert("enterpriseMembers", {
        accountId,
        email: INVITEE.email.toLowerCase(),
        userId: "user_previous_holder",
        status: "active",
        role: "member",
        invitedAt: now,
        joinedAt: now,
        updatedAt: now,
      });
    });

    await t.withIdentity(INVITEE).action(api.accountDeletion.erase.requestAccountDeletion, {});
    await drainErase(t);

    const left = await t.run(async (ctx) => ctx.db.query("enterpriseMembers").collect());
    expect(left.map((m) => m.userId)).toEqual(["user_previous_holder"]);
  });
});

describe("account deletion — external side effects", () => {
  test("Dodo cancel then Clerk 404 still completes and captures key hashes", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    const now = Date.now();
    const tokenId = await t.run(async (ctx) => {
      await ctx.db.insert("userApiKeys", {
        userId: USER_A.subject,
        name: "erase-key",
        keyPrefix: "wm_erase1",
        keyHash: "b".repeat(64),
        createdAt: now,
      });
      await ctx.db.insert("embedKeys", {
        userId: USER_A.subject,
        name: "erase-embed",
        keyPrefix: "wme_erase",
        keyHash: "c".repeat(64),
        createdAt: now,
      });
      await ctx.db.insert("subscriptions", {
        userId: USER_A.subject,
        dodoSubscriptionId: "sub_erase_dodo",
        dodoProductId: "pdt_pro",
        planKey: "pro",
        status: "active",
        currentPeriodStart: now,
        currentPeriodEnd: now + 30 * 24 * 60 * 60 * 1000,
        rawPayload: {},
        updatedAt: now,
      });
      return ctx.db.insert("mcpProTokens", {
        userId: USER_A.subject,
        createdAt: now,
      });
    });

    await t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
      userId: USER_A.subject,
      source: "support",
    });
    await drainErase(t);

    const row = await deletionRow(t, USER_A.subject);
    expect(row?.status).toBe("complete");
    expect(row?.keyHashes).toContain("b".repeat(64));
    expect(row?.embedKeyHashes).toContain("c".repeat(64));
    expect(row?.mcpTokenIds).toContain(String(tokenId));
    expect(row?.cancelledDodoSubscriptionIds).toContain("sub_erase_dodo");
    expect(dodoUpdateMock).toHaveBeenCalledWith("sub_erase_dodo", { status: "cancelled" });
    expect(fetchCalls.some((call) => call.includes("api.clerk.com/v1/users/user_deletion_a"))).toBe(true);
    expect(fetchCalls.some((call) => call.includes("entitlements:test:user_deletion_a"))).toBe(true);
    expect(fetchCalls.some((call) => call.includes("mcp:eligible-user:user_deletion_a"))).toBe(true);
    expect(fetchCalls.some((call) => call.includes(`pro-mcp-token-neg:${String(tokenId)}`))).toBe(true);
    expect(fetchCalls.some((call) => call.includes("brief:latest:user_deletion_a"))).toBe(true);
    expect(fetchCalls.some((call) => call.includes("wm:notif:sent:v1:user_deletion_a"))).toBe(true);
    expect(fetchCalls.some((call) => call.includes("brief:user_deletion_a:2026-09-21-1200"))).toBe(true);
    const pipeline = fetchCalls.find((call) => call.includes("brief:l10n:user_deletion_a:2026-09-21-1200"));
    const commands = JSON.parse(pipeline?.slice(pipeline.indexOf("[")) ?? "[]") as string[][];
    const delIndex = (key: string) => commands.findIndex((cmd) => cmd[0] === "DEL" && cmd[1] === key);
    expect(delIndex("mcp:eligible-user:user_deletion_a")).toBeGreaterThanOrEqual(0);
    expect(delIndex("brief:l10n:user_deletion_a:2026-09-21-1200")).toBeGreaterThanOrEqual(0);
    expect(delIndex("brief:user_deletion_a:2026-09-21-1200")).toBeGreaterThanOrEqual(0);
    // Every slot in the per-user index is deleted, not only the latest one.
    expect(fetchCalls.some((call) => call.includes("/zrange/brief:slots:user_deletion_a/0/"))).toBe(true);
    expect(delIndex("brief:user_deletion_a:2026-09-14-1200")).toBeGreaterThanOrEqual(0);
    expect(delIndex("brief:l10n:user_deletion_a:2026-09-14-1200")).toBeGreaterThanOrEqual(0);
    // The index and the pointer go in a later request, once every slot delete
    // succeeded, so a failed slot delete leaves a retry able to find the slot.
    expect(delIndex("brief:latest:user_deletion_a")).toBe(-1);
    expect(delIndex("brief:slots:user_deletion_a")).toBe(-1);
    const later = fetchCalls.slice(fetchCalls.indexOf(pipeline!) + 1);
    expect(later.some((call) => call.includes('"DEL","brief:slots:user_deletion_a"'))).toBe(true);
    expect(later.some((call) => call.includes('"DEL","brief:latest:user_deletion_a"'))).toBe(true);
    expect(await t.query(internal.mcpProTokens.validateProMcpToken, { tokenId })).toBeNull();
  });

  test("erase marks the account erased before it reads the brief slot index", async () => {
    // A digest compose re-reads this marker after its envelope write: either it
    // sees the marker and removes what it wrote, or this index read sees its slot.
    const t = await makeT();
    await seedUser(t, USER_A);
    await t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
      userId: USER_A.subject,
      source: "support",
    });
    await drainErase(t);
    const marker = fetchCalls.findIndex((call) => call.includes('"SET","brief:erased:user_deletion_a","1","EX","86400"'));
    const indexRead = fetchCalls.findIndex((call) => call.includes("/zrange/brief:slots:user_deletion_a/0/"));
    const pointerRead = fetchCalls.findIndex((call) => call.includes("/get/brief:latest:user_deletion_a"));
    expect(marker).toBeGreaterThanOrEqual(0);
    expect(marker).toBeLessThan(indexRead);
    expect(marker).toBeLessThan(pointerRead);
  });

  test("a failed brief delete keeps the slot index and pointer so a retry finds the brief", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    failBriefEnvelopeDelete = true;
    await t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
      userId: USER_A.subject,
      source: "support",
    }).catch(() => {});
    await drainErase(t);
    expect(fetchCalls.some((call) => call.includes('"DEL","brief:user_deletion_a:2026-09-21-1200"'))).toBe(true);
    expect(fetchCalls.some((call) => call.includes('"DEL","brief:slots:user_deletion_a"'))).toBe(false);
    expect(fetchCalls.some((call) => call.includes('"DEL","brief:latest:user_deletion_a"'))).toBe(false);
    expect((await deletionRow(t, USER_A.subject))?.status).not.toBe("complete");
  });

  test("Dodo timeout records last error and retries without double-cancel", async () => {
    const t = await makeT();
    const { APIConnectionTimeoutError } = await import("dodopayments");
    dodoUpdateMock
      .mockRejectedValueOnce(new APIConnectionTimeoutError("provider timeout"))
      .mockResolvedValue({ status: "cancelled" });
    await seedUser(t, USER_A);
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: USER_A.subject,
        dodoSubscriptionId: "sub_timeout_once",
        dodoProductId: "pdt_pro",
        planKey: "pro",
        status: "active",
        currentPeriodStart: now,
        currentPeriodEnd: now + 30 * 24 * 60 * 60 * 1000,
        rawPayload: {},
        updatedAt: now,
      });
    });

    await t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
      userId: USER_A.subject,
      source: "support",
    });
    await drainErase(t);

    expect(dodoUpdateMock).toHaveBeenCalledTimes(2);
    expect(dodoUpdateMock.mock.calls.every((call) => call[0] === "sub_timeout_once")).toBe(true);
    const row = await deletionRow(t, USER_A.subject);
    expect(row?.status).toBe("complete");
    expect(row?.cancelledDodoSubscriptionIds).toEqual(["sub_timeout_once"]);
  });

  test("Redis delete is attempted even when Clerk delete fails, then Clerk is retried", async () => {
    const t = await makeT();
    let clerkCalls = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = decodeURIComponent(String(input));
      const body = typeof init?.body === "string" ? init.body : "";
      fetchCalls.push(`${init?.method ?? "POST"} ${url} ${body}`.trim());
      if (isClerkApiUrl(url)) {
        if (init?.method !== "DELETE") return Response.json({
          id: USER_A.subject, primary_email_address_id: "primary", email_addresses: [
            { id: "primary", email_address: USER_A.email, verification: { status: "verified" } },
          ],
        });
        clerkCalls += 1;
        if (clerkCalls === 1) return new Response("busy", { status: 500 });
        return new Response("gone", { status: 404 });
      }
      if (url.includes("upstash.test")) {
        if (url.includes("/get/")) {
          return Response.json({ result: JSON.stringify({ issueSlot: "2026-09-21-1200" }) });
        }
        return Response.json(url.includes("/pipeline") ? Array.from({ length: 5 }, () => ({ result: 1 })) : { result: "OK" });
      }
      if (hostnameOf(url) === "api.resend.com") return new Response("not found", { status: 404 });
      return new Response("unexpected", { status: 500 });
    });
    await seedUser(t, USER_A);
    await t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
      userId: USER_A.subject,
      source: "support",
    });
    await drainErase(t);

    expect(clerkCalls).toBeGreaterThanOrEqual(2);
    const firstRedis = fetchCalls.findIndex((call) => call.includes("upstash.test"));
    const firstClerk = fetchCalls.findIndex((call) => call.startsWith("DELETE ") && fetchCallTargetsClerkApi(call));
    expect(firstRedis).toBeGreaterThanOrEqual(0);
    expect(firstClerk).toBeGreaterThan(firstRedis);
    expect((await deletionRow(t, USER_A.subject))?.status).toBe("complete");
  });
});


describe("account deletion — verified email ownership", () => {
  async function seedEmailRows(t: Awaited<ReturnType<typeof makeT>>, email: string) {
    return t.run(async ctx => ctx.db.insert("contactMessages", {
      name: "Other person", email, normalizedEmail: email,
      source: "contact", receivedAt: Date.now(),
    }));
  }

  function mockCurrentEmail(email: string, verified: boolean) {
    const defaultFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (isClerkApiUrl(String(input)) && init?.method !== "DELETE") {
        return Promise.resolve(Response.json({ id: USER_A.subject,
          primary_email_address_id: "primary", email_addresses: [{ id: "primary",
            email_address: email, verification: { status: verified ? "verified" : "unverified" },
          }],
        }));
      }
      return defaultFetch(input, init);
    });
  }

  test("unverified Clerk email cannot erase email-only records even with cached profile and JWT email", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    const victim = await seedEmailRows(t, USER_A.email);
    mockCurrentEmail(USER_A.email, false);
    await t.withIdentity({ ...USER_A, emailVerified: true })
      .action(api.accountDeletion.erase.requestAccountDeletion, {});
    await drainErase(t);
    expect(await t.run(ctx => ctx.db.get(victim))).not.toBeNull();
    expect((await deletionRow(t, USER_A.subject))?.status).toBe("complete");
  });

  test.each(["self", "support"] as const)("%s uses current verified Clerk email instead of stale cached or token email", async source => {
    const t = await makeT();
    await seedUser(t, USER_A);
    const stale = await seedEmailRows(t, USER_A.email);
    const current = await seedEmailRows(t, "current@example.com");
    mockCurrentEmail("current@example.com", true);
    if (source === "self") await t.withIdentity(USER_A).action(api.accountDeletion.erase.requestAccountDeletion, {});
    else await t.action(internal.accountDeletion.erase.eraseConfirmedUser, { userId: USER_A.subject, source });
    await drainErase(t);
    expect(await t.run(ctx => ctx.db.get(stale))).not.toBeNull();
    expect(await t.run(ctx => ctx.db.get(current))).toBeNull();
  });

  test("webhook-only deletion never treats a cached profile email as ownership proof", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    const victim = await seedEmailRows(t, USER_A.email);
    await t.mutation(internal.accountDeletion.erase.ingestClerkUserDeleted, {
      userId: USER_A.subject, webhookId: "verified-proof-webhook",
    });
    await drainErase(t);
    expect(await t.run(ctx => ctx.db.get(victim))).not.toBeNull();
    const event = await t.run(ctx => ctx.db.query("webhookEvents").first());
    expect(JSON.stringify(event?.rawPayload)).not.toContain(USER_A.subject);
  });

  test("failed Clerk ownership lookup stops before any deletion", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status: 503 })));
    await expect(t.withIdentity(USER_A).action(api.accountDeletion.erase.requestAccountDeletion, {}))
      .rejects.toThrow("EMAIL_VERIFICATION_UNAVAILABLE");
    expect(await deletionRow(t, USER_A.subject)).toBeNull();
    expect(await rowsForUser(t, "users", USER_A.subject)).toHaveLength(1);
  });
});

describe("account deletion — continuation ownership", () => {
  test("repeated pending requests do not start duplicate workers; failed requests can resume", async () => {
    const t = await makeT();
    const deletionId = await t.run(ctx => ctx.db.insert("accountDeletions", {
      userId: USER_A.subject, userIdHash: "hash-a", source: "self", status: "pending",
      step: "external", externalAttempts: 3, startedAt: Date.now(), updatedAt: Date.now(),
    }));
    const before = await t.run(ctx => ctx.db.system.query("_scheduled_functions").collect());
    await t.withIdentity(USER_A).action(api.accountDeletion.erase.requestAccountDeletion, {});
    const after = await t.run(ctx => ctx.db.system.query("_scheduled_functions").collect());
    expect(after.length).toBe(before.length);
    expect((await t.run(ctx => ctx.db.get(deletionId)))?.externalAttempts).toBe(3);
    await t.run(ctx => ctx.db.patch(deletionId, { status: "failed", externalAttempts: 5 }));
    await t.withIdentity(USER_A).action(api.accountDeletion.erase.requestAccountDeletion, {});
    expect((await t.run(ctx => ctx.db.get(deletionId)))?.externalAttempts).toBe(0);
    await drainErase(t);
    expect((await t.run(ctx => ctx.db.get(deletionId)))?.status).toBe("complete");
  });

  test("an external action cannot complete before a newly discovered subscription is cancelled", async () => {
    const t = await makeT();
    const deletionId = await t.run(ctx => ctx.db.insert("accountDeletions", {
      userId: USER_A.subject, userIdHash: "hash-a", source: "self", status: "pending",
      step: "external", dodoSubscriptionIds: ["sub-first", "sub-late"],
      cancelledDodoSubscriptionIds: ["sub-first"], startedAt: Date.now(), updatedAt: Date.now(),
    }));
    expect(await t.mutation(internal.accountDeletion.erase.markExternalComplete, { deletionId }))
      .toMatchObject({ status: "pending" });
    await drainErase(t);
    expect(dodoUpdateMock).toHaveBeenCalledWith("sub-late", { status: "cancelled" });
    expect(dodoUpdateMock).not.toHaveBeenCalledWith("sub-first", expect.anything());
    expect((await t.run(ctx => ctx.db.get(deletionId)))?.status).toBe("complete");
  });
});

describe("webhook deletions record and can repair the email-keyed gap", () => {
  // A user.deleted webhook arrives after Clerk destroyed the subject, so there
  // is no verified address to attribute waitlist/contact rows with. Matching on
  // a cached address could delete a third party's records, so the engine skips
  // -- but skipping silently made the gap permanent and invisible.
  async function seedEmailKeyedRows(t: ReturnType<typeof convexTest>) {
    await t.run(async (ctx) => {
      await ctx.db.insert("registrations", {
        email: USER_A.email,
        normalizedEmail: USER_A.email,
        registeredAt: Date.now(),
      });
      await ctx.db.insert("contactMessages", {
        name: "Alice", email: USER_A.email, source: "test",
        receivedAt: Date.now(), normalizedEmail: USER_A.email,
      });
    });
  }

  test("a webhook deletion records the skip instead of completing silently", async () => {
    const t = await makeT();
    await seedEmailKeyedRows(t);
    await t.mutation(internal.accountDeletion.erase.ingestClerkUserDeleted, {
      webhookId: "clerk:evt_gap", userId: USER_A.subject,
    });
    await drainErase(t);

    const row = await t.query(
      internal.accountDeletion.erase.getDeletionStatusForOperator,
      { userId: USER_A.subject },
    );
    expect(row?.emailKeyedSkipped).toBe(true);
    // The rows really are still there -- that is what the flag reports.
    expect(await t.run((ctx) => ctx.db.query("registrations").collect())).toHaveLength(1);
    expect(await t.run((ctx) => ctx.db.query("contactMessages").collect())).toHaveLength(1);
  });

  test("the repair command finishes the cleanup and clears the flag", async () => {
    const t = await makeT();
    await seedEmailKeyedRows(t);
    await t.mutation(internal.accountDeletion.erase.ingestClerkUserDeleted, {
      webhookId: "clerk:evt_gap", userId: USER_A.subject,
    });
    await drainErase(t);

    await t.mutation(internal.accountDeletion.batches.completeEmailKeyedErasure, {
      userId: USER_A.subject, verifiedEmail: USER_A.email.toUpperCase(),
    });
    await drainErase(t);

    expect(await t.run((ctx) => ctx.db.query("registrations").collect())).toHaveLength(0);
    expect(await t.run((ctx) => ctx.db.query("contactMessages").collect())).toHaveLength(0);
    const row = await t.query(
      internal.accountDeletion.erase.getDeletionStatusForOperator,
      { userId: USER_A.subject },
    );
    expect(row?.emailKeyedSkipped).toBeUndefined();
    // The operator-supplied address is proof for the sweep, not data to keep:
    // markExternalComplete already ran, so nothing else will clear it.
    const stored = await t.run((ctx) => ctx.db.query("accountDeletions")
      .withIndex("by_userId", (q) => q.eq("userId", USER_A.subject)).unique());
    expect(stored?.status).toBe("complete");
    expect(stored?.verifiedEmail).toBeUndefined();
  });

  test("the repair command refuses an empty email and reports an unknown subject", async () => {
    const t = await makeT();
    await expect(
      t.mutation(internal.accountDeletion.batches.completeEmailKeyedErasure, {
        userId: USER_A.subject, verifiedEmail: "   ",
      }),
    ).rejects.toThrow(/VERIFIED_EMAIL_REQUIRED/);
    expect(await t.mutation(internal.accountDeletion.batches.completeEmailKeyedErasure, {
      userId: "user_never_deleted", verifiedEmail: USER_A.email,
    })).toMatchObject({ status: "missing" });
  });
});

describe("account deletion — Resend contact (#12311)", () => {
  const resendDeletes = () => fetchCalls.filter((call) => call.startsWith("DELETE https://api.resend.com/contacts/"));

  test("a completed erasure leaves no Resend contact for the verified address", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    resendContacts.add(USER_A.email);
    resendContacts.add(USER_B.email);
    await t.withIdentity(USER_A).action(api.accountDeletion.erase.requestAccountDeletion, {});
    await drainErase(t);
    expect(resendContacts.has(USER_A.email)).toBe(false);
    expect(resendContacts.has(USER_B.email)).toBe(true);
    const row = await t.query(internal.accountDeletion.erase.getDeletionStatusForOperator, { userId: USER_A.subject });
    expect(row?.status).toBe("complete");
    expect(row?.resendContactDeletedAt).toEqual(expect.any(Number));
    // Runs after the Clerk delete, so a Resend fault never leaves a live login.
    const clerkDelete = fetchCalls.findIndex((call) => call.startsWith("DELETE https://api.clerk.com/"));
    const resendDelete = fetchCalls.findIndex((call) => call.startsWith("DELETE https://api.resend.com/"));
    expect(clerkDelete).toBeGreaterThanOrEqual(0);
    expect(resendDelete).toBeGreaterThan(clerkDelete);
  });

  test("a contact Resend does not hold (404) counts as done", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    await t.action(internal.accountDeletion.erase.eraseConfirmedUser, { userId: USER_A.subject, source: "support" });
    await drainErase(t);
    expect(resendDeletes()).toHaveLength(1);
    expect((await deletionRow(t, USER_A.subject))?.status).toBe("complete");
  });

  test("a Resend 5xx is retried with backoff without replaying Redis or Clerk deletes", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    resendContacts.add(USER_A.email);
    resendDeleteFailures.push(503);
    await t.withIdentity(USER_A).action(api.accountDeletion.erase.requestAccountDeletion, {});
    await drainErase(t);
    expect(resendDeletes()).toHaveLength(2);
    expect(fetchCalls.filter((call) => call.startsWith("DELETE https://api.clerk.com/"))).toHaveLength(1);
    expect(fetchCalls.filter((call) => call.includes("upstash.test/pipeline"))).toHaveLength(3);
    expect(resendContacts.has(USER_A.email)).toBe(false);
    const row = await deletionRow(t, USER_A.subject);
    expect(row?.status).toBe("complete");
    expect(row?.verifiedEmail).toBeUndefined();
  });

  test("a permanent Resend refusal fails the deletion with RESEND_CONTACT_DELETE", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    resendDeleteFailures.push(401);
    await t.withIdentity(USER_A).action(api.accountDeletion.erase.requestAccountDeletion, {});
    await drainErase(t);
    const row = await t.query(internal.accountDeletion.erase.getDeletionStatusForOperator, { userId: USER_A.subject });
    expect(row?.status).toBe("failed");
    expect(row?.lastError).toMatch(/^RESEND_CONTACT_DELETE:/);
  });

  test("a missing Resend key fails the deletion instead of skipping the contact", async () => {
    const t = await makeT();
    delete process.env.RESEND_API_KEY;
    await seedUser(t, USER_A);
    await t.withIdentity(USER_A).action(api.accountDeletion.erase.requestAccountDeletion, {});
    await drainErase(t);
    const row = await t.query(internal.accountDeletion.erase.getDeletionStatusForOperator, { userId: USER_A.subject });
    expect(row?.status).toBe("failed");
    expect(row?.lastError).toBe("RESEND_CONTACT_DELETE:RESEND_API_KEY_MISSING");
  });

  test("a webhook deletion with no verified address makes no Resend call", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    resendContacts.add(USER_A.email);
    await t.mutation(internal.accountDeletion.erase.ingestClerkUserDeleted, {
      userId: USER_A.subject, webhookId: "resend-no-proof",
    });
    await drainErase(t);
    expect(resendDeletes()).toHaveLength(0);
    expect(resendContacts.has(USER_A.email)).toBe(true);
  });

  test("the email-keyed repair command deletes the Resend contact, records the receipt without plaintext scheduler args, and skips duplicates on re-run", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    resendContacts.add(USER_A.email);
    await t.mutation(internal.accountDeletion.erase.ingestClerkUserDeleted, {
      userId: USER_A.subject, webhookId: "resend-repair",
    });
    await drainErase(t);
    resendDeleteFailures.push(500);
    await t.mutation(internal.accountDeletion.batches.completeEmailKeyedErasure, {
      userId: USER_A.subject, verifiedEmail: ` ${USER_A.email.toUpperCase()} `,
    });
    await drainErase(t);
    expect(resendDeletes()).toHaveLength(2);
    expect(resendContacts.has(USER_A.email)).toBe(false);

    const stored = await deletionRow(t, USER_A.subject);
    expect(stored?.status).toBe("complete");
    expect(stored?.verifiedEmail).toBeUndefined();
    expect(stored?.resendContactDeletedAt).toEqual(expect.any(Number));

    const scheduledJobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const resendJobs = scheduledJobs.filter((job) => job.name.includes("deleteResendContactForErasure"));
    expect(resendJobs.length).toBeGreaterThan(0);
    expect(JSON.stringify(resendJobs)).not.toContain(USER_A.email);

    // Re-running repair once the receipt is stored must not call Resend again.
    await t.mutation(internal.accountDeletion.batches.completeEmailKeyedErasure, {
      userId: USER_A.subject, verifiedEmail: USER_A.email,
    });
    await drainErase(t);
    expect(resendDeletes()).toHaveLength(2);
  });

  test("the repair command deletes the Resend contact when an external step already running finishes without the proof", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    resendContacts.add(USER_A.email);
    await t.mutation(internal.accountDeletion.erase.ingestClerkUserDeleted, {
      userId: USER_A.subject, webhookId: "resend-repair-race",
    });
    const deletionId = await t.run(async (ctx) => (await ctx.db.query("accountDeletions")
      .withIndex("by_userId", (q) => q.eq("userId", USER_A.subject)).unique())!._id);
    // The operator stores the proof while the row is still in progress...
    await t.mutation(internal.accountDeletion.batches.completeEmailKeyedErasure, {
      userId: USER_A.subject, verifiedEmail: USER_A.email,
    });
    // ...and an external action that read its snapshot before the proof
    // existed tries to complete the row without a Resend receipt.
    expect(await t.mutation(internal.accountDeletion.erase.markExternalComplete, { deletionId }))
      .toMatchObject({ status: "pending" });
    await drainErase(t);
    expect(resendContacts.has(USER_A.email)).toBe(false);
    const stored = await deletionRow(t, USER_A.subject);
    expect(stored?.status).toBe("complete");
    expect(stored?.verifiedEmail).toBeUndefined();
    expect(stored?.resendContactDeletedAt).toEqual(expect.any(Number));
  });

  test("waitlist-only erasure removes pending Business invitations to the address, not seats another account accepted", async () => {
    const t = await makeT();
    const email = "invited.only@example.com";
    const now = Date.now();
    const grant = (status: "pending" | "accepted", inviteeUserId?: string) => ({
      businessSubscriptionId: "sub_inviter", ownerUserId: "user_inviter", inviteeEmail: email,
      domain: "example.com", status, ...(inviteeUserId ? { inviteeUserId, acceptedAt: now } : {}),
      createdAt: now, expiresAt: now + 86_400_000,
    });
    await t.run(async (ctx) => {
      await ctx.db.insert("businessProGrants", grant("pending"));
      await ctx.db.insert("businessProGrants", grant("accepted", "user_other_holder"));
    });
    expect(await t.mutation(internal.accountDeletion.batches.eraseWaitlistEmail, { verifiedEmail: email }))
      .toMatchObject({ status: "done" });
    await drainErase(t);
    const left = await t.run((ctx) => ctx.db.query("businessProGrants").collect());
    expect(left.map((row) => row.inviteeUserId)).toEqual(["user_other_holder"]);
  });

  test("a broadcast push that lands after the address was erased deletes the contact it created", async () => {
    const t = await makeT();
    const email = "erased.midwave@example.com";
    const now = Date.now();
    const contactId = await t.run(async (ctx) => {
      await ctx.db.insert("waveRuns", {
        runId: "run-midwave", waveLabel: "wave-mid", segmentId: "seg_1", status: "pushing",
        requestedCount: 1, totalCount: 1, underfilled: false, pushedCount: 0, failedCount: 0,
        suppressedCount: 0, batchSize: 10, createdAt: now, updatedAt: now,
      });
      // Picked while the registration existed; erased before the push was recorded.
      return await ctx.db.insert("wavePickedContacts", { runId: "run-midwave", normalizedEmail: email, status: "pending" });
    });
    resendContacts.add(email);
    await t.mutation(internal.broadcast.waveRuns._markContactPushed, {
      contactId, runId: "run-midwave", normalizedEmail: email, waveLabel: "wave-mid",
    });
    await drainErase(t);
    expect(resendContacts.has(email)).toBe(false);
  });

  test("an overlapping worker whose push lost the mark race still deletes the contact of an erased address", async () => {
    const t = await makeT();
    const email = "erased.overlap@example.com";
    const now = Date.now();
    const contactId = await t.run(async (ctx) => {
      await ctx.db.insert("waveRuns", {
        runId: "run-overlap", waveLabel: "wave-overlap", segmentId: "seg_1", status: "pushing",
        requestedCount: 1, totalCount: 1, underfilled: false, pushedCount: 1, failedCount: 0,
        suppressedCount: 0, batchSize: 10, createdAt: now, updatedAt: now,
      });
      // Worker A marked it before the erasure; worker B's push re-created the contact after.
      return await ctx.db.insert("wavePickedContacts", {
        runId: "run-overlap", normalizedEmail: email, status: "pushed", pushedAt: now,
      });
    });
    resendContacts.add(email);
    expect(await t.mutation(internal.broadcast.waveRuns._markContactPushed, {
      contactId, runId: "run-overlap", normalizedEmail: email, waveLabel: "wave-overlap",
    })).toMatchObject({ ok: false, reason: "not-pending" });
    await drainErase(t);
    expect(resendContacts.has(email)).toBe(false);
  });

  test("a broadcast push for an address still on file keeps its contact", async () => {
    const t = await makeT();
    const email = "still.here@example.com";
    const now = Date.now();
    const contactId = await t.run(async (ctx) => {
      await ctx.db.insert("registrations", { email, normalizedEmail: email, registeredAt: now });
      await ctx.db.insert("waveRuns", {
        runId: "run-kept", waveLabel: "wave-kept", segmentId: "seg_1", status: "pushing",
        requestedCount: 1, totalCount: 1, underfilled: false, pushedCount: 0, failedCount: 0,
        suppressedCount: 0, batchSize: 10, createdAt: now, updatedAt: now,
      });
      return await ctx.db.insert("wavePickedContacts", { runId: "run-kept", normalizedEmail: email, status: "pending" });
    });
    resendContacts.add(email);
    await t.mutation(internal.broadcast.waveRuns._markContactPushed, {
      contactId, runId: "run-kept", normalizedEmail: email, waveLabel: "wave-kept",
    });
    await drainErase(t);
    expect(resendContacts.has(email)).toBe(true);
    expect(resendDeletes()).toHaveLength(0);
  });

  test("a campaign broadcast push deletes an erased address but keeps a contact still present in the other table", async () => {
    const t = await makeT();
    const now = Date.now();
    const erasedEmail = "campaign.erased@example.com";
    const stillWaitlisted = "changed.account.email@example.com";
    const stillAccount = "removed.waitlist@example.com";

    const ids = await t.run(async (ctx) => {
      // User changed email away from `stillWaitlisted`, but their waitlist row still holds it.
      await ctx.db.insert("registrations", {
        email: stillWaitlisted, normalizedEmail: stillWaitlisted, registeredAt: now,
      });
      // Waitlist row is gone, but an active user account still holds `stillAccount`.
      await ctx.db.insert("users", {
        userId: "user_still_active", email: stillAccount, normalizedEmail: stillAccount,
        firstSeenAt: now, lastSeenAt: now,
      });
      await ctx.db.insert("waveRuns", {
        runId: "run-campaign-users", waveLabel: "bf-launch-1", segmentId: "seg_bf", status: "pushing",
        requestedCount: 2, totalCount: 2, underfilled: false, pushedCount: 0, failedCount: 0,
        suppressedCount: 0, batchSize: 10, createdAt: now, updatedAt: now,
        campaign: { id: "black-friday-2026", send: "launch", version: "v1", locale: "en", recipient: "account", holdBeforeSend: false },
      });
      await ctx.db.insert("waveRuns", {
        runId: "run-campaign-waitlist", waveLabel: "bf-launch-w1", segmentId: "seg_bfw", status: "pushing",
        requestedCount: 1, totalCount: 1, underfilled: false, pushedCount: 0, failedCount: 0,
        suppressedCount: 0, batchSize: 10, createdAt: now, updatedAt: now,
        campaign: { id: "black-friday-2026", send: "launch", version: "v1", locale: "en", recipient: "waitlist", holdBeforeSend: false },
      });
      return {
        erasedContact: await ctx.db.insert("wavePickedContacts", {
          runId: "run-campaign-users", normalizedEmail: erasedEmail, status: "pending",
        }),
        stillWaitlistedContact: await ctx.db.insert("wavePickedContacts", {
          runId: "run-campaign-users", normalizedEmail: stillWaitlisted, status: "pending",
        }),
        stillAccountContact: await ctx.db.insert("wavePickedContacts", {
          runId: "run-campaign-waitlist", normalizedEmail: stillAccount, status: "pending",
        }),
      };
    });

    resendContacts.add(erasedEmail);
    resendContacts.add(stillWaitlisted);
    resendContacts.add(stillAccount);

    await t.mutation(internal.broadcast.waveRuns._markContactPushed, {
      contactId: ids.erasedContact, runId: "run-campaign-users", normalizedEmail: erasedEmail, waveLabel: "bf-launch-1",
    });
    await t.mutation(internal.broadcast.waveRuns._markContactPushed, {
      contactId: ids.stillWaitlistedContact, runId: "run-campaign-users", normalizedEmail: stillWaitlisted, waveLabel: "bf-launch-1",
    });
    await t.mutation(internal.broadcast.waveRuns._markContactPushed, {
      contactId: ids.stillAccountContact, runId: "run-campaign-waitlist", normalizedEmail: stillAccount, waveLabel: "bf-launch-w1",
    });
    await drainErase(t);

    expect(resendContacts.has(erasedEmail)).toBe(false);
    expect(resendContacts.has(stillWaitlisted)).toBe(true);
    expect(resendContacts.has(stillAccount)).toBe(true);
    expect(resendDeletes()).toHaveLength(1);
  });

  test("a non-campaign broadcast push whose registration is gone still keeps the contact when an active user holds the address", async () => {
    const t = await makeT();
    const email = "active.user.only@example.com";
    const now = Date.now();
    const contactId = await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user_active_non_campaign", email, normalizedEmail: email, firstSeenAt: now, lastSeenAt: now,
      });
      await ctx.db.insert("waveRuns", {
        runId: "run-non-campaign-user", waveLabel: "wave-user-kept", segmentId: "seg_1", status: "pushing",
        requestedCount: 1, totalCount: 1, underfilled: false, pushedCount: 0, failedCount: 0,
        suppressedCount: 0, batchSize: 10, createdAt: now, updatedAt: now,
      });
      return await ctx.db.insert("wavePickedContacts", {
        runId: "run-non-campaign-user", normalizedEmail: email, status: "pending",
      });
    });
    resendContacts.add(email);
    await t.mutation(internal.broadcast.waveRuns._markContactPushed, {
      contactId, runId: "run-non-campaign-user", normalizedEmail: email, waveLabel: "wave-user-kept",
    });
    await drainErase(t);
    expect(resendContacts.has(email)).toBe(true);
    expect(resendDeletes()).toHaveLength(0);
  });

  test("rejected broadcast marks (run-not-pushing and not-pending) delete only erased addresses and keep active ones", async () => {
    const t = await makeT();
    const now = Date.now();
    const erasedPaused = "erased.paused@example.com";
    const activePaused = "active.paused@example.com";
    const activeOverlap = "active.overlap@example.com";

    const ids = await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user_paused", email: activePaused, normalizedEmail: activePaused, firstSeenAt: now, lastSeenAt: now,
      });
      await ctx.db.insert("registrations", {
        email: activeOverlap, normalizedEmail: activeOverlap, registeredAt: now,
      });
      await ctx.db.insert("waveRuns", {
        runId: "run-paused", waveLabel: "wave-paused", segmentId: "seg_p", status: "failed",
        requestedCount: 2, totalCount: 2, underfilled: false, pushedCount: 0, failedCount: 0,
        suppressedCount: 0, batchSize: 10, createdAt: now, updatedAt: now,
      });
      await ctx.db.insert("waveRuns", {
        runId: "run-active-overlap", waveLabel: "wave-ao", segmentId: "seg_ao", status: "pushing",
        requestedCount: 1, totalCount: 1, underfilled: false, pushedCount: 1, failedCount: 0,
        suppressedCount: 0, batchSize: 10, createdAt: now, updatedAt: now,
      });
      return {
        erasedPausedId: await ctx.db.insert("wavePickedContacts", {
          runId: "run-paused", normalizedEmail: erasedPaused, status: "pending",
        }),
        activePausedId: await ctx.db.insert("wavePickedContacts", {
          runId: "run-paused", normalizedEmail: activePaused, status: "pending",
        }),
        activeOverlapId: await ctx.db.insert("wavePickedContacts", {
          runId: "run-active-overlap", normalizedEmail: activeOverlap, status: "pushed", pushedAt: now,
        }),
      };
    });

    resendContacts.add(erasedPaused);
    resendContacts.add(activePaused);
    resendContacts.add(activeOverlap);

    expect(await t.mutation(internal.broadcast.waveRuns._markContactPushed, {
      contactId: ids.erasedPausedId, runId: "run-paused", normalizedEmail: erasedPaused, waveLabel: "wave-paused",
    })).toMatchObject({ ok: false, reason: "run-not-pushing" });
    expect(await t.mutation(internal.broadcast.waveRuns._markContactPushed, {
      contactId: ids.activePausedId, runId: "run-paused", normalizedEmail: activePaused, waveLabel: "wave-paused",
    })).toMatchObject({ ok: false, reason: "run-not-pushing" });
    expect(await t.mutation(internal.broadcast.waveRuns._markContactPushed, {
      contactId: ids.activeOverlapId, runId: "run-active-overlap", normalizedEmail: activeOverlap, waveLabel: "wave-ao",
    })).toMatchObject({ ok: false, reason: "not-pending" });

    await drainErase(t);
    expect(resendContacts.has(erasedPaused)).toBe(false);
    expect(resendContacts.has(activePaused)).toBe(true);
    expect(resendContacts.has(activeOverlap)).toBe(true);
    expect(resendDeletes()).toHaveLength(1);
  });

  test("legacy audienceWaveExport deletes an erased address's Resend contact when its source rows are gone", async () => {
    const t = await makeT();
    const erasedEmail = "legacy.wave.erased@example.com";
    const activeUserEmail = "legacy.wave.user@example.com";
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user_legacy_wave", email: activeUserEmail, normalizedEmail: activeUserEmail,
        firstSeenAt: now, lastSeenAt: now,
      });
    });
    resendContacts.add(erasedEmail);
    resendContacts.add(activeUserEmail);

    expect(await t.mutation(internal.broadcast.audienceWaveExport._stampWaveByNormalizedEmail, {
      normalizedEmail: erasedEmail, waveLabel: "legacy-w1", assignedAt: now,
    })).toEqual({ result: "notFound" });
    expect(await t.mutation(internal.broadcast.audienceWaveExport._stampWaveByNormalizedEmail, {
      normalizedEmail: activeUserEmail, waveLabel: "legacy-w1", assignedAt: now,
    })).toEqual({ result: "notFound" });

    await drainErase(t);
    expect(resendContacts.has(erasedEmail)).toBe(false);
    expect(resendContacts.has(activeUserEmail)).toBe(true);
    expect(resendDeletes()).toHaveLength(1);
  });

  test("waitlist-only erasure removes the address's rows, uses a random referral tombstone, and clears its Resend contact without plaintext scheduler args", async () => {
    const t = await makeT();
    const email = "waitlist.only@example.com";
    await t.run(async (ctx) => {
      await ctx.db.insert("registrations", { email: "Waitlist.Only@example.com", normalizedEmail: email, registeredAt: Date.now() });
      await ctx.db.insert("contactMessages", { name: "W", email, normalizedEmail: email, source: "contact", receivedAt: Date.now() });
      await ctx.db.insert("userReferralCredits", { referrerUserId: USER_B.subject, refereeEmail: email, createdAt: Date.now() });
      await ctx.db.insert("registrations", { email: USER_B.email, normalizedEmail: USER_B.email, registeredAt: Date.now() });
    });
    resendContacts.add(email);
    expect(await t.mutation(internal.accountDeletion.batches.eraseWaitlistEmail, { verifiedEmail: "WAITLIST.ONLY@example.com" }))
      .toMatchObject({ status: "done" });
    await drainErase(t);
    const registrations = await t.run((ctx) => ctx.db.query("registrations").collect());
    expect(registrations.map((row) => row.normalizedEmail)).toEqual([USER_B.email]);
    expect(await t.run((ctx) => ctx.db.query("contactMessages").collect())).toHaveLength(0);
    expect(resendContacts.has(email)).toBe(false);

    // Referral credit must carry a non-identifying random tombstone, not unsalted sha256(email).
    const credits = await t.run((ctx) => ctx.db.query("userReferralCredits").collect());
    expect(credits).toHaveLength(1);
    expect(credits[0]?.refereeEmail).toMatch(/^deleted:[0-9a-f]{64}$/);
    expect(credits[0]?.refereeEmail).not.toBe(tombstoneUserId(await sha256Hex(email)));

    // No plaintext email in _scheduled_functions args for deleteResendContactForErasure,
    // and the ephemeral queue row is removed once Resend accepts the delete.
    const scheduledJobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const resendJobs = scheduledJobs.filter((job) => job.name.includes("deleteResendContactForErasure"));
    expect(resendJobs.length).toBeGreaterThan(0);
    expect(JSON.stringify(resendJobs)).not.toContain(email);
    expect(await t.run((ctx) => ctx.db.query("pendingResendContactDeletes").collect())).toHaveLength(0);
  });

  test("waitlist-only erasure refuses an address that belongs to an account", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    await t.run((ctx) => ctx.db.insert("registrations", { email: USER_A.email, normalizedEmail: USER_A.email, registeredAt: Date.now() }));
    resendContacts.add(USER_A.email);
    expect(await t.mutation(internal.accountDeletion.batches.eraseWaitlistEmail, { verifiedEmail: USER_A.email }))
      .toMatchObject({ status: "has_account" });
    await drainErase(t);
    expect(await t.run((ctx) => ctx.db.query("registrations").collect())).toHaveLength(1);
    expect(resendContacts.has(USER_A.email)).toBe(true);
  });
});

describe("operator visibility into a failed deletion", () => {
  // The runbook tells support to "inspect lastError, then re-run". That step
  // had no command behind it: eraseConfirmedUser can only answer
  // pending/complete/already_deleted, and getOwnDeletionStatus authenticates
  // as the subject, who by then may not exist.
  test("the operator query reports a failed deletion and its error", async () => {
    const t = await makeT();
    await t.run((ctx) => ctx.db.insert("accountDeletions", {
      userId: USER_A.subject, userIdHash: "hash-a", source: "support",
      status: "failed", step: "external",
      lastError: "DODO_CANCEL:upstream refused",
      externalAttempts: 5, batchAttempts: 2,
      startedAt: Date.now() - 10, updatedAt: Date.now(),
    }));

    const row = await t.query(
      internal.accountDeletion.erase.getDeletionStatusForOperator,
      { userId: USER_A.subject },
    );
    expect(row).toMatchObject({
      status: "failed",
      step: "external",
      // The full provider text, not the reduced code the public query returns.
      lastError: "DODO_CANCEL:upstream refused",
      externalAttempts: 5,
      batchAttempts: 2,
    });
  });

  test("the operator query is null for a subject with no deletion", async () => {
    const t = await makeT();
    expect(await t.query(
      internal.accountDeletion.erase.getDeletionStatusForOperator,
      { userId: "user_never_requested" },
    )).toBeNull();
  });
});

/**
 * The registry's header comment claims a closed world: "Every user-scoped
 * Convex table must appear here ... adding a table means updating both files."
 * Nothing enforced that — ACCOUNT_DELETION_REGISTRY was declared once and
 * imported nowhere, while batches.ts erased from its own PERSONAL_DELETE_TABLES
 * — so the two could drift silently and a new user-scoped table could ship with
 * no erasure decision at all. These tests are what make the claim true.
 */
describe("account deletion registry is enforced, not documentation", () => {
  // Registry targets that name an external system rather than a Convex table.
  const EXTERNAL_TARGET_PREFIXES = ["redis:", "clerk.", "dodo.", "workos.", "resend."];

  // `delete` targets erased by a dedicated stepper instead of the generic
  // personal-table walk. Adding one here is a deliberate, reviewable act.
  const DEDICATED_DELETE_STEPS = new Set([
    "followedCountries",          // eraseFollows: also decrements country aggregates
    "businessProGrants",          // eraseGrants: owner vs invitee, recomputes seats
    "teamDashboards",             // eraseOwnedTeamDashboards: the owner's business teams only
    "proActivationPresentations", // anonymizeBilling: swept alongside billing rows
    "registrations",              // eraseEmailKeyed: verified-email keyed
    "contactMessages",            // eraseEmailKeyed: verified-email keyed
    "batchBroadcastStamps",       // eraseEmailKeyed: verified-email keyed
  ]);

  const isExternal = (target: string): boolean =>
    EXTERNAL_TARGET_PREFIXES.some((prefix) => target.startsWith(prefix));

  const registryTables = new Set(
    ACCOUNT_DELETION_REGISTRY.filter((e) => !isExternal(e.target)).map((e) => e.target),
  );
  const schemaTables = Object.keys(schema.tables);

  test("every Convex table has an erasure decision in the registry", () => {
    // Guard the enumerator itself: if schema.tables ever came back empty, every
    // completeness assertion in this block would pass vacuously and the gate
    // would silently stop gating (docs/solutions/design-patterns/
    // closed-world-classification-gate-for-config-completeness.md).
    expect(schemaTables.length).toBeGreaterThan(20);
    const undecided = schemaTables.filter((name) => !registryTables.has(name));
    expect(
      undecided,
      `These tables are in convex/schema.ts but have no ACCOUNT_DELETION_REGISTRY entry. `
      + `Add one with action delete, anonymize, retain, delegate, or skip — and if it is `
      + `delete, wire it into batches.ts too: ${undecided.join(", ")}`,
    ).toEqual([]);
  });

  test("every registry target names a real table or external system", () => {
    const known = new Set(schemaTables);
    const unknown = [...registryTables].filter((target) => !known.has(target));
    expect(
      unknown,
      `These ACCOUNT_DELETION_REGISTRY targets match no table in convex/schema.ts. `
      + `A renamed or dropped table leaves the registry asserting coverage it does not `
      + `have: ${unknown.join(", ")}`,
    ).toEqual([]);
  });

  test("every registry delete target is actually erased by a stepper", () => {
    const stepperTables = new Set<string>(PERSONAL_DELETE_TABLES);
    const orphaned = ACCOUNT_DELETION_REGISTRY
      .filter((e) => e.action === "delete" && !isExternal(e.target))
      .map((e) => e.target)
      .filter((target) => !stepperTables.has(target) && !DEDICATED_DELETE_STEPS.has(target));
    expect(
      orphaned,
      `The registry promises these tables are deleted, but no stepper erases them. `
      + `Add each to PERSONAL_DELETE_TABLES in batches.ts, or to DEDICATED_DELETE_STEPS `
      + `in this test if a dedicated step owns it: ${orphaned.join(", ")}`,
    ).toEqual([]);
  });

  test("the generic stepper only erases tables the registry marks delete", () => {
    const byTarget = new Map(ACCOUNT_DELETION_REGISTRY.map((e) => [e.target, e.action]));
    const mismatched = PERSONAL_DELETE_TABLES
      .filter((table) => byTarget.get(table) !== "delete");
    expect(
      mismatched,
      `batches.ts erases these tables but the registry does not mark them delete. `
      + `One of the two is wrong: ${mismatched.join(", ")}`,
    ).toEqual([]);
  });

  test("every dedicated-step exemption is backed by real stepper code", () => {
    // DEDICATED_DELETE_STEPS is the one hand-maintained escape hatch in this
    // gate: listing a table there exempts it from the PERSONAL_DELETE_TABLES
    // cross-check. Untested, it would let a table be exempted with nothing
    // actually erasing it. Read the stepper source and require the table name
    // to appear in it, so the exemption has to be earned.
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(
      resolve(here, "../accountDeletion/batches.ts"),
      "utf8",
    );
    const unbacked = [...DEDICATED_DELETE_STEPS].filter(
      (table) => !source.includes(`"${table}"`),
    );
    expect(
      unbacked,
      `These tables are exempted from the stepper cross-check as "handled by a `
      + `dedicated step", but convex/accountDeletion/batches.ts never names them. `
      + `Either the exemption is stale or the erasure was never written: `
      + `${unbacked.join(", ")}`,
    ).toEqual([]);
  });

  test("webhookEvents carries the retention decision the docs now state", () => {
    const entry = ACCOUNT_DELETION_REGISTRY.find((e) => e.target === "webhookEvents");
    expect(entry?.action).toBe("retain");
    expect(entry?.notes).toMatch(/before the request/i);
  });
});

describe("account deletion — batch broadcast erasure", () => {
  test("self-serve deletion erases batchBroadcastStamps and scrubs pending/failed batchBroadcastChunks with dispatched marker", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    await seedUser(t, USER_B);
    const now = Date.now();

    const { stampA, stampB, undispatchedChunk, dispatchedPendingChunk, failedChunk } = await t.run(
      async (ctx) => {
        const stampA = await ctx.db.insert("batchBroadcastStamps", {
          campaignId: "camp_gdpr",
          normalizedEmail: USER_A.email,
          userId: USER_A.subject,
          waveId: "wave_1",
          runId: "run_1",
          sentAt: now,
        });
        const stampB = await ctx.db.insert("batchBroadcastStamps", {
          campaignId: "camp_gdpr",
          normalizedEmail: USER_B.email,
          userId: USER_B.subject,
          waveId: "wave_1",
          runId: "run_1",
          sentAt: now,
        });
        const undispatchedChunk = await ctx.db.insert("batchBroadcastChunks", {
          runId: "run_undispatched",
          chunkIndex: 0,
          idempotencyKey: "wm-batch:run_undispatched:0",
          status: "pending",
          recipients: [
            { normalizedEmail: USER_A.email, targetType: "registration", targetId: "reg_a" },
            { normalizedEmail: USER_B.email, targetType: "registration", targetId: "reg_b" },
          ],
          sentCount: 0,
          rejectedCount: 0,
          createdAt: now,
        });
        const dispatchedPendingChunk = await ctx.db.insert("batchBroadcastChunks", {
          runId: "run_dispatched",
          chunkIndex: 0,
          idempotencyKey: "wm-batch:run_dispatched:0",
          status: "pending",
          dispatchedAt: now,
          recipients: [
            { normalizedEmail: USER_A.email, targetType: "user", targetId: USER_A.subject },
            { normalizedEmail: USER_B.email, targetType: "user", targetId: USER_B.subject },
          ],
          sentCount: 0,
          rejectedCount: 0,
          createdAt: now,
        });
        const failedChunk = await ctx.db.insert("batchBroadcastChunks", {
          runId: "run_failed",
          chunkIndex: 0,
          idempotencyKey: "wm-batch:run_failed:0",
          status: "failed",
          dispatchedAt: now,
          recipients: [
            { normalizedEmail: USER_A.email, targetType: "registration", targetId: "reg_a2" },
            { normalizedEmail: USER_B.email, targetType: "registration", targetId: "reg_b2" },
          ],
          sentCount: 0,
          rejectedCount: 0,
          createdAt: now,
        });
        return { stampA, stampB, undispatchedChunk, dispatchedPendingChunk, failedChunk };
      },
    );

    await t
      .withIdentity(USER_A)
      .action(api.accountDeletion.erase.requestAccountDeletion, {});
    await drainErase(t);

    expect((await deletionRow(t, USER_A.subject))?.status).toBe("complete");
    await t.run(async (ctx) => {
      expect(await ctx.db.get(stampA)).toBeNull();
      expect(await ctx.db.get(stampB)).not.toBeNull();

      const c1 = await ctx.db.get(undispatchedChunk);
      expect(c1?.recipients.map((r) => r.normalizedEmail)).toEqual([USER_B.email]);
      expect(c1?.scrubbedAfterDispatch).toBeUndefined();

      const c2 = await ctx.db.get(dispatchedPendingChunk);
      expect(c2?.recipients.map((r) => r.normalizedEmail)).toEqual([USER_B.email]);
      expect(c2?.scrubbedAfterDispatch).toBe(true);

      const c3 = await ctx.db.get(failedChunk);
      expect(c3?.recipients.map((r) => r.normalizedEmail)).toEqual([USER_B.email]);
      expect(c3?.scrubbedAfterDispatch).toBe(true);
    });
  });

  test("clerk_webhook deletion without verifiedEmail still erases userId-keyed batchBroadcastStamps and batchBroadcastChunks", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    const now = Date.now();

    const { userStamp, otherStamp, userChunk } = await t.run(async (ctx) => {
      const userStamp = await ctx.db.insert("batchBroadcastStamps", {
        campaignId: "camp_webhook",
        normalizedEmail: USER_A.email,
        userId: USER_A.subject,
        waveId: "wave_webhook",
        runId: "run_webhook",
        sentAt: now,
      });
      const otherStamp = await ctx.db.insert("batchBroadcastStamps", {
        campaignId: "camp_webhook",
        normalizedEmail: USER_B.email,
        userId: USER_B.subject,
        waveId: "wave_webhook",
        runId: "run_webhook",
        sentAt: now,
      });
      const userChunk = await ctx.db.insert("batchBroadcastChunks", {
        runId: "run_webhook_chunk",
        chunkIndex: 0,
        idempotencyKey: "wm-batch:run_webhook_chunk:0",
        status: "pending",
        dispatchedAt: now,
        recipients: [
          { normalizedEmail: USER_A.email, targetType: "user", targetId: USER_A.subject },
          { normalizedEmail: USER_B.email, targetType: "user", targetId: USER_B.subject },
        ],
        sentCount: 0,
        rejectedCount: 0,
        createdAt: now,
      });
      return { userStamp, otherStamp, userChunk };
    });

    await t.action(internal.accountDeletion.erase.eraseConfirmedUser, {
      userId: USER_A.subject,
      source: "clerk_webhook",
    });
    await drainErase(t);

    expect((await deletionRow(t, USER_A.subject))?.status).toBe("complete");
    await t.run(async (ctx) => {
      expect(await ctx.db.get(userStamp)).toBeNull();
      expect(await ctx.db.get(otherStamp)).not.toBeNull();
      const chunk = await ctx.db.get(userChunk);
      expect(chunk?.recipients.map((r) => r.targetId)).toEqual([USER_B.subject]);
      expect(chunk?.scrubbedAfterDispatch).toBe(true);
    });
  });

  test("paginates across >200 failed batchBroadcastChunks and scrubs recipients beyond the first page", async () => {
    const t = await makeT();
    await seedUser(t, USER_A);
    const now = Date.now();

    const lateChunkId = await t.run(async (ctx) => {
      for (let i = 0; i < 205; i++) {
        await ctx.db.insert("batchBroadcastChunks", {
          runId: `run_old_failed_${i}`,
          chunkIndex: 0,
          idempotencyKey: `wm-batch:run_old_failed_${i}:0`,
          status: "failed",
          recipients: [
            { normalizedEmail: `other-${i}@example.com`, targetType: "registration", targetId: `reg_${i}` },
          ],
          sentCount: 0,
          rejectedCount: 0,
          createdAt: now + i,
        });
      }
      return await ctx.db.insert("batchBroadcastChunks", {
        runId: "run_late_failed",
        chunkIndex: 0,
        idempotencyKey: "wm-batch:run_late_failed:0",
        status: "failed",
        dispatchedAt: now + 300,
        recipients: [
          { normalizedEmail: USER_A.email, targetType: "registration", targetId: "reg_late_a" },
          { normalizedEmail: USER_B.email, targetType: "registration", targetId: "reg_late_b" },
        ],
        sentCount: 0,
        rejectedCount: 0,
        createdAt: now + 300,
      });
    });

    await t
      .withIdentity(USER_A)
      .action(api.accountDeletion.erase.requestAccountDeletion, {});
    await drainErase(t);

    expect((await deletionRow(t, USER_A.subject))?.status).toBe("complete");
    const lateChunk = await t.run(async (ctx) => ctx.db.get(lateChunkId));
    expect(lateChunk?.recipients.map((r) => r.normalizedEmail)).toEqual([USER_B.email]);
    expect(lateChunk?.scrubbedAfterDispatch).toBe(true);
  });

  test("waitlist-only erasure strips the address from pending/failed batchBroadcastChunks before reporting done", async () => {
    const t = await makeT();
    const email = "waitlist.chunk@example.com";
    const other = "someone.else@example.com";
    const now = Date.now();
    const { pendingChunk, failedChunk, sentChunk } = await t.run(async (ctx) => {
      const regId = await ctx.db.insert("registrations", { email, normalizedEmail: email, registeredAt: now });
      const chunk = (runId: string, status: "pending" | "failed" | "sent", dispatchedAt?: number) =>
        ctx.db.insert("batchBroadcastChunks", {
          runId,
          chunkIndex: 0,
          idempotencyKey: `wm-batch:${runId}:0`,
          status,
          ...(dispatchedAt !== undefined ? { dispatchedAt } : {}),
          recipients: status === "sent" ? [] : [
            { normalizedEmail: email, targetType: "registration", targetId: regId },
            { normalizedEmail: other, targetType: "registration", targetId: "reg_other" },
          ],
          sentCount: 0,
          rejectedCount: 0,
          createdAt: now,
        });
      return {
        pendingChunk: await chunk("run_wl_pending", "pending"),
        failedChunk: await chunk("run_wl_failed", "failed", now),
        sentChunk: await chunk("run_wl_sent", "sent", now),
      };
    });

    expect(await t.mutation(internal.accountDeletion.batches.eraseWaitlistEmail, { verifiedEmail: email }))
      .toMatchObject({ status: "done" });
    await drainErase(t);

    await t.run(async (ctx) => {
      const pending = await ctx.db.get(pendingChunk);
      expect(pending?.recipients.map((r) => r.normalizedEmail)).toEqual([other]);
      expect(pending?.scrubbedAfterDispatch).toBeUndefined();
      const failed = await ctx.db.get(failedChunk);
      expect(failed?.recipients.map((r) => r.normalizedEmail)).toEqual([other]);
      expect(failed?.scrubbedAfterDispatch).toBe(true);
      expect((await ctx.db.get(sentChunk))?.recipients).toEqual([]);
    });
  });

  test("waitlist-only erasure pages across >200 failed chunks with an address-free chunkScrub continuation state", async () => {
    const t = await makeT();
    const email = "waitlist.late@example.com";
    const now = Date.now();
    const lateChunkId = await t.run(async (ctx) => {
      for (let i = 0; i < 205; i++) {
        await ctx.db.insert("batchBroadcastChunks", {
          runId: `run_wl_old_${i}`,
          chunkIndex: 0,
          idempotencyKey: `wm-batch:run_wl_old_${i}:0`,
          status: "failed",
          recipients: [{ normalizedEmail: `other-${i}@example.com`, targetType: "registration", targetId: `reg_${i}` }],
          sentCount: 0,
          rejectedCount: 0,
          createdAt: now + i,
        });
      }
      return await ctx.db.insert("batchBroadcastChunks", {
        runId: "run_wl_late",
        chunkIndex: 0,
        idempotencyKey: "wm-batch:run_wl_late:0",
        status: "failed",
        dispatchedAt: now + 300,
        recipients: [
          { normalizedEmail: email, targetType: "registration", targetId: "reg_late" },
          { normalizedEmail: USER_B.email, targetType: "registration", targetId: "reg_late_b" },
        ],
        sentCount: 0,
        rejectedCount: 0,
        createdAt: now + 300,
      });
    });

    const first = await t.mutation(internal.accountDeletion.batches.eraseWaitlistEmail, { verifiedEmail: email });
    expect(first.status).toBe("continuing");
    const continuations = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()))
      .filter((job) => job.name.includes("eraseWaitlistEmail"));
    expect(continuations.length).toBeGreaterThan(0);
    expect(JSON.stringify(continuations.map((job) => job.args[0]?.chunkScrub))).not.toContain(email);
    await drainErase(t);

    const lateChunk = await t.run((ctx) => ctx.db.get(lateChunkId));
    expect(lateChunk?.recipients.map((r) => r.normalizedEmail)).toEqual([USER_B.email]);
    expect(lateChunk?.scrubbedAfterDispatch).toBe(true);
  });
});
