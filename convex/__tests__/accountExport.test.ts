import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import {
  installCompanyMonitoringTestEnvironment,
  modules,
  schema,
} from "./companyMonitoring.helpers";
import {
  ACCOUNT_EXPORT_ROWS_PER_TABLE,
  assembleAccountExport,
  redactExportRow,
} from "../accountDeletion/erase";

installCompanyMonitoringTestEnvironment();

const USER_A = {
  subject: "user_export_a",
  tokenIdentifier: "clerk|user_export_a",
  email: "alice.export@example.com",
  emailVerified: true,
};
const USER_B = {
  subject: "user_export_b",
  tokenIdentifier: "clerk|user_export_b",
  email: "bob.other@example.com",
  emailVerified: true,
};

let clerkCalls = 0;
let resendCalls = 0;

// The export reads the verified email from the signed-in token. Every Clerk
// call answers 429, the reply a shared-key quota flood produces, so a test
// fails if the export spends a Clerk Backend API request.
function makeT() {
  process.env.CLERK_SECRET_KEY = "sk_test_account_export";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "api.clerk.com") clerkCalls += 1;
    if (url.hostname === "api.resend.com") resendCalls += 1;
    return new Response(`unexpected fetch ${url}`, { status: url.hostname === "api.clerk.com" ? 429 : 500 });
  });
  return convexTest(schema, modules);
}

afterEach(() => {
  vi.unstubAllGlobals();
  clerkCalls = 0;
  resendCalls = 0;
  delete process.env.CLERK_SECRET_KEY;
});

async function seed(t: ReturnType<typeof convexTest>, identity: { subject: string; email: string }) {
  const now = Date.now();
  await t.run(async (ctx) => {
    const userId = identity.subject;
    const email = identity.email;
    await ctx.db.insert("userPreferences", {
      userId, variant: "full", data: { theme: "dark" }, schemaVersion: 1, updatedAt: now, syncVersion: 1,
    });
    await ctx.db.insert("userApiKeys", {
      userId, name: "test-key", keyPrefix: "wm_test01", keyHash: "a".repeat(64), createdAt: now,
    });
    await ctx.db.insert("telegramPairingTokens", {
      userId, token: "pairing-secret-token", expiresAt: now + 60_000, used: false,
    });
    await ctx.db.insert("customers", {
      userId, dodoCustomerId: `cus_${userId}`, email, normalizedEmail: email, createdAt: now, updatedAt: now,
    });
    await ctx.db.insert("paymentEvents", {
      userId,
      dodoPaymentId: `pay_${userId}`,
      type: "charge",
      amount: 2900,
      currency: "USD",
      status: "succeeded",
      rawPayload: { customer: { email } },
      occurredAt: now,
    });
    await ctx.db.insert("userReferralCredits", {
      referrerUserId: userId, refereeEmail: `referee-of-${userId}@example.com`, createdAt: now,
    });
    await ctx.db.insert("registrations", { email, normalizedEmail: email, registeredAt: now });
    await ctx.db.insert("contactMessages", {
      name: "Someone", email, source: "test", receivedAt: now, normalizedEmail: email,
    });
  });
}

describe("self-serve account export", () => {
  test("returns only the caller's rows, with credentials redacted", async () => {
    const t = makeT();
    await seed(t, USER_A);
    await seed(t, USER_B);

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});

    expect(result.userId).toBe(USER_A.subject);
    expect(result.verifiedEmail).toBe(USER_A.email);
    expect(result.truncatedTables).toEqual([]);
    for (const table of [
      "userPreferences", "userApiKeys", "telegramPairingTokens", "customers",
      "paymentEvents", "registrations", "contactMessages",
    ]) {
      expect(result.tables[table], table).toHaveLength(1);
    }
    expect(result.tables.userApiKeys[0].keyHash).toBe("[redacted credential]");
    expect(result.tables.userApiKeys[0].keyPrefix).toBe("wm_test01");
    expect(result.tables.telegramPairingTokens[0].token).toBe("[redacted credential]");
    expect(result.tables.paymentEvents[0]).not.toHaveProperty("rawPayload");
    // The person who used the referral link is not the one downloading.
    expect(result.tables.userReferralCredits).toHaveLength(1);
    expect(result.tables.userReferralCredits[0]).not.toHaveProperty("refereeEmail");

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(USER_B.subject);
    expect(serialized).not.toContain(USER_B.email);
    expect(serialized).not.toContain("pairing-secret-token");
    expect(serialized).not.toContain("a".repeat(64));
    expect(serialized).not.toContain("referee-of-");
  });

  test("includes the records the deletion engine handles in its own phases", async () => {
    const t = makeT();
    const now = Date.now();
    await t.run(async (ctx) => {
      const userId = USER_A.subject;
      const email = USER_A.email;
      const subscriptionId = await ctx.db.insert("subscriptions", {
        userId, dodoSubscriptionId: "sub_a", dodoProductId: "prod", planKey: "pro_monthly", status: "active",
        currentPeriodStart: now, currentPeriodEnd: now + 1, rawPayload: { customer: { email } }, updatedAt: now,
      });
      await ctx.db.insert("proActivationPresentations", {
        userId, subscriptionId, claimNonce: "nonce", claimedAt: now,
      });
      await ctx.db.insert("dunningEmails", {
        dodoSubscriptionId: "sub_a", step: "dunning_day0", episodeAt: now, email, sentAt: now,
      });
      await ctx.db.insert("dunningEmails", {
        dodoSubscriptionId: "sub_other", step: "dunning_day0", episodeAt: now, email: USER_B.email, sentAt: now,
      });
      await ctx.db.insert("businessProGrants", {
        businessSubscriptionId: "sub_a", ownerUserId: userId, inviteeEmail: "teammate@example.com",
        domain: "example.com", status: "pending", createdAt: now, expiresAt: now + 1,
      });
      await ctx.db.insert("businessProGrants", {
        businessSubscriptionId: "sub_other", ownerUserId: USER_B.subject, inviteeEmail: email,
        domain: "example.com", status: "accepted", inviteeUserId: userId, createdAt: now, expiresAt: now + 1,
      });
      await ctx.db.insert("deletedSubscriptionCustomers", { userId, dodoCustomerId: "cus_old" });
      await ctx.db.insert("emailSuppressions", { normalizedEmail: email, reason: "unsubscribe", suppressedAt: now });
      await ctx.db.insert("companyMonitoringAccounts", {
        logicalAccountId: "cm_a", ownerUserId: userId, ownerFenceHash: "fence", lifecycle: "entitled",
        lifecycleSequence: 1, purgeGeneration: 0, purgePhase: "none", destructivePurgeStarted: false,
        pendingReactivation: false, createdAt: now, updatedAt: now,
      });
      await ctx.db.insert("companyMonitoringCompanies", {
        ownerAccountId: "cm_a", companyId: "acme", lifecycle: "active", snapshotGeneration: 1,
        purgeGeneration: 0, purgePhase: "none", createdAt: now, updatedAt: now,
      });
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});

    for (const table of [
      "proActivationPresentations", "dunningEmails", "deletedSubscriptionCustomers",
      "emailSuppressions", "companyMonitoringAccounts", "companyMonitoringCompanies",
    ]) {
      expect(result.tables[table], table).toHaveLength(1);
    }
    expect(result.tables.businessProGrants).toHaveLength(2);
    expect(JSON.stringify(result.tables.dunningEmails)).not.toContain(USER_B.email);
  });

  test("leaves out email-keyed rows when the account email is unverified", async () => {
    const t = makeT();
    await seed(t, USER_A);

    const result = await t.withIdentity({ ...USER_A, emailVerified: false })
      .action(api.accountDeletion.erase.exportOwnAccountData, {});

    expect(result.verifiedEmail).toBeNull();
    expect(result.tables.registrations).toBeUndefined();
    expect(result.tables.contactMessages).toBeUndefined();
    expect(result.tables.userApiKeys).toHaveLength(1);
    expect(result.notes.some((note) => note.includes("no verified email"))).toBe(true);
  });

  test("does not report a table that holds exactly the row cap", async () => {
    const t = makeT();
    const now = Date.now();
    await t.run(async (ctx) => {
      for (let i = 0; i < ACCOUNT_EXPORT_ROWS_PER_TABLE; i += 1) {
        await ctx.db.insert("paymentEvents", {
          userId: USER_A.subject, dodoPaymentId: `pay_${i}`, type: "charge", amount: 1, currency: "USD",
          status: "succeeded", rawPayload: { big: "x".repeat(64) }, occurredAt: now,
        });
      }
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});

    expect(result.tables.paymentEvents).toHaveLength(ACCOUNT_EXPORT_ROWS_PER_TABLE);
    expect(result.tables.paymentEvents[0]).not.toHaveProperty("rawPayload");
    expect(result.truncatedTables).toEqual([]);
  });

  test("reads a table whose documents exceed one page's byte budget across several pages", async () => {
    const t = makeT();
    const now = Date.now();
    await t.run(async (ctx) => {
      // About 6 MiB of provider payloads: more than one 4 MiB page reads.
      for (let i = 0; i < 10; i += 1) {
        await ctx.db.insert("paymentEvents", {
          userId: USER_A.subject, dodoPaymentId: `pay_big_${i}`, type: "charge", amount: 1, currency: "USD",
          status: "succeeded", rawPayload: { blob: "x".repeat(600 * 1024) }, occurredAt: now,
        });
      }
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});

    expect(result.tables.paymentEvents).toHaveLength(10);
    expect(JSON.stringify(result.tables.paymentEvents)).not.toContain("xxxx");
    expect(result.truncatedTables).toEqual([]);
  });

  test("reports a table cut at the row cap", async () => {
    const t = makeT();
    const now = Date.now();
    await t.run(async (ctx) => {
      for (let i = 0; i <= ACCOUNT_EXPORT_ROWS_PER_TABLE; i += 1) {
        await ctx.db.insert("userApiKeys", {
          userId: USER_A.subject, name: `key-${i}`, keyPrefix: `wm_${i}`, keyHash: "b".repeat(64), createdAt: now,
        });
      }
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});

    expect(clerkCalls).toBe(0);
    expect(result.tables.userApiKeys).toHaveLength(ACCOUNT_EXPORT_ROWS_PER_TABLE);
    expect(result.truncatedTables).toEqual(["userApiKeys"]);
    expect(result.notes.some((note) => note.includes("userApiKeys"))).toBe(true);
  });

  test("leaves out a Business grant another account accepted at the same address", async () => {
    const t = makeT();
    const now = Date.now();
    await t.run(async (ctx) => {
      // The address was USER_A's earlier holder's; USER_B accepted under it.
      await ctx.db.insert("businessProGrants", {
        businessSubscriptionId: "sub_previous", ownerUserId: "user_owner", inviteeEmail: USER_A.email,
        domain: "example.com", status: "accepted", inviteeUserId: USER_B.subject, createdAt: now, expiresAt: now + 1,
      });
      await ctx.db.insert("businessProGrants", {
        businessSubscriptionId: "sub_pending", ownerUserId: "user_owner", inviteeEmail: USER_A.email,
        domain: "example.com", status: "pending", createdAt: now, expiresAt: now + 1,
      });
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});

    expect(result.tables.businessProGrants).toHaveLength(1);
    expect(result.tables.businessProGrants[0].businessSubscriptionId).toBe("sub_pending");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(USER_B.subject);
    expect(serialized).not.toContain("sub_previous");
  });

  test("includes pending Enterprise invitations sent to the verified address, once each", async () => {
    const t = makeT();
    const now = Date.now();
    await t.run(async (ctx) => {
      const accountId = await ctx.db.insert("enterpriseAccounts", {
        name: "Acme", contractStart: now, contractEnd: now + 1, dailyRequestAllowance: 1, perMinuteBurst: 1,
        monthlyInputTokens: 1, monthlyOutputTokens: 1, overagePerThousandRequestsUsd: 0,
        overagePerMillionInputTokensUsd: 0, overagePerMillionOutputTokensUsd: 0, breakerMultiple: 1, seatCap: 5,
        allowedProviders: [], createdAt: now, updatedAt: now,
      });
      await ctx.db.insert("enterpriseMembers", {
        accountId, email: USER_A.email, status: "pending", role: "member", invitedAt: now, updatedAt: now,
      });
      // Accepted by this account: found by user id and by address, listed once.
      await ctx.db.insert("enterpriseMembers", {
        accountId, userId: USER_A.subject, email: USER_A.email, status: "active", role: "member", updatedAt: now,
      });
      // A seat another account holds under this address.
      await ctx.db.insert("enterpriseMembers", {
        accountId, userId: USER_B.subject, email: USER_A.email, status: "active", role: "admin", updatedAt: now,
      });
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});

    expect(result.tables.enterpriseMembers.map((row) => row.status).sort()).toEqual(["active", "pending"]);
    expect(JSON.stringify(result)).not.toContain(USER_B.subject);
  });

  test("leaves out a queued email's rendered copy and its unsubscribe link", async () => {
    const t = makeT();
    const now = Date.now();
    const unsubscribeUrl = "https://example.convex.site/email/unsubscribe?t=v1.secret.sig";
    await t.run(async (ctx) => {
      await ctx.db.insert("lifecycleEmails", {
        userId: USER_A.subject, stage: "s1", status: "held", claimedAt: now,
        payload: {
          to: USER_A.email, subject: "Welcome", html: `<a href="${unsubscribeUrl}">Unsubscribe</a>`,
          text: `Unsubscribe: ${unsubscribeUrl}`, unsubscribeUrl,
        },
      });
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});

    expect(result.tables.lifecycleEmails).toHaveLength(1);
    expect(result.tables.lifecycleEmails[0].stage).toBe("s1");
    expect(JSON.stringify(result)).not.toContain("/email/unsubscribe");
  });

  test("describes the Resend contact and the broadcast waves that put the address there, without calling Resend", async () => {
    const t = makeT();
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: USER_A.subject, email: USER_A.email, normalizedEmail: USER_A.email,
        firstSeenAt: now, lastSeenAt: now,
        blackFridayLaunchWave: "bf-launch-1", blackFridayLaunchWaveAssignedAt: now - 2_000,
        blackFridayLastDayWave: "bf-lastday-1", blackFridayLastDayWaveAssignedAt: now - 1_000,
      });
      await ctx.db.insert("registrations", {
        email: USER_A.email, normalizedEmail: USER_A.email, registeredAt: now - 9_000,
        proLaunchWave: "wave-2", proLaunchWaveAssignedAt: now - 5_000,
      });
      await ctx.db.insert("emailSuppressions", { normalizedEmail: USER_A.email, reason: "unsubscribe", suppressedAt: now });
      // Another person's stamps never appear.
      await ctx.db.insert("registrations", {
        email: USER_B.email, normalizedEmail: USER_B.email, registeredAt: now, proLaunchWave: "wave-3", proLaunchWaveAssignedAt: now,
      });
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});

    expect(result.tables.resendContacts).toEqual([{
      provider: "Resend",
      email: USER_A.email,
      firstAddedAt: new Date(now - 5_000).toISOString(),
      unsubscribed: true,
      broadcasts: [
        { campaign: "proLaunch", wave: "wave-2", addedAt: new Date(now - 5_000).toISOString() },
        { campaign: "blackFridayLaunch", wave: "bf-launch-1", addedAt: new Date(now - 2_000).toISOString() },
        { campaign: "blackFridayLastDay", wave: "bf-lastday-1", addedAt: new Date(now - 1_000).toISOString() },
      ],
    }]);
    expect(result.notes.join(" ")).toContain("Resend");
    expect(resendCalls).toBe(0);
  });

  test("does not attribute a user row's wave stamps to an address other than the verified one", async () => {
    const t = makeT();
    const now = Date.now();
    await t.run(async (ctx) => {
      // The stamps were set while the row held an older address.
      await ctx.db.insert("users", {
        userId: USER_A.subject, email: "new.address@example.com", normalizedEmail: "new.address@example.com",
        firstSeenAt: now, lastSeenAt: now,
        blackFridayLaunchWave: "bf-launch-1", blackFridayLaunchWaveAssignedAt: now - 2_000,
      });
      await ctx.db.insert("emailSuppressions", { normalizedEmail: "new.address@example.com", reason: "unsubscribe", suppressedAt: now });
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});

    expect(result.tables.resendContacts).toBeUndefined();
  });

  test("keeps unsubscribed=true in resendContacts even after a later bounce or complaint upgrades the suppression", async () => {
    const t = makeT();
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("registrations", {
        email: USER_A.email, normalizedEmail: USER_A.email, registeredAt: now - 9_000,
        proLaunchWave: "wave-2", proLaunchWaveAssignedAt: now - 5_000,
      });
    });
    await t.mutation(internal.emailSuppressions.suppress, {
      email: USER_A.email, reason: "unsubscribe", source: "resend-webhook:contact_unsubscribed",
    });
    await t.mutation(internal.emailSuppressions.suppress, {
      email: USER_A.email, reason: "bounce", source: "resend-webhook:email_bounced",
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});
    expect(result.tables.resendContacts).toEqual([{
      provider: "Resend",
      email: USER_A.email,
      firstAddedAt: new Date(now - 5_000).toISOString(),
      unsubscribed: true,
      broadcasts: [
        { campaign: "proLaunch", wave: "wave-2", addedAt: new Date(now - 5_000).toISOString() },
      ],
    }]);
  });

  test("reports unsubscribed=false when the address only bounced and never unsubscribed", async () => {
    const t = makeT();
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("registrations", {
        email: USER_A.email, normalizedEmail: USER_A.email, registeredAt: now - 9_000,
        proLaunchWave: "wave-2", proLaunchWaveAssignedAt: now - 5_000,
      });
    });
    await t.mutation(internal.emailSuppressions.suppress, {
      email: USER_A.email, reason: "bounce", source: "resend-webhook:email_bounced",
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});
    expect(result.tables.resendContacts).toEqual([{
      provider: "Resend",
      email: USER_A.email,
      firstAddedAt: new Date(now - 5_000).toISOString(),
      unsubscribed: false,
      broadcasts: [
        { campaign: "proLaunch", wave: "wave-2", addedAt: new Date(now - 5_000).toISOString() },
      ],
    }]);
  });

  test("lists no Resend contact for an address no broadcast wave reached", async () => {
    const t = makeT();
    await seed(t, USER_A);
    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});
    expect(result.tables.resendContacts).toBeUndefined();
  });

  test("omits rendered dunning email HTML and signed headers from self-serve export", async () => {
    const t = makeT();
    await seed(t, USER_A);
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("dunningEmailPayloads", {
        userId: USER_A.subject,
        dodoSubscriptionId: "sub_export_secret_1",
        step: "dunning_day0",
        episodeAt: now,
        idempotencyKey: `dunning/sub_export_secret_1/dunning_day0/${now}`,
        to: USER_A.email,
        subject: "Action required: payment failed",
        html: '<a href="https://www.worldmonitor.app/api/customer-portal?t=signed-portal-token-123">Update card</a>',
        headers: {
          "List-Unsubscribe": "<https://www.worldmonitor.app/api/unsubscribe?t=signed-unsub-token-456>",
        },
        purpose: "transactional",
        generation: 0,
        createdAt: now,
        lastAttemptAt: now,
      });
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});
    expect(result.tables.dunningEmailPayloads).toHaveLength(1);
    expect(result.tables.dunningEmailPayloads[0]).not.toHaveProperty("html");
    expect(result.tables.dunningEmailPayloads[0]).not.toHaveProperty("headers");

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("?t=");
    expect(serialized).not.toContain("signed-portal-token-123");
    expect(serialized).not.toContain("signed-unsub-token-456");
  });

  test("requires a signed-in caller", async () => {
    const t = makeT();
    await expect(t.action(api.accountDeletion.erase.exportOwnAccountData, {})).rejects.toThrow(/AUTH_REQUIRED/);
  });
});

describe("redactExportRow", () => {
  test("exports the country email schedule without its queued payload or job IDs", () => {
    expect(redactExportRow({
      country: "PT",
      weeklyEmail: {
        dueAt: 123,
        timerId: "retry-job",
        delivery: { payload: { unsubscribeUrl: "https://fixture.invalid/email/unsubscribe?t=signed-fixture" } },
      },
    }, "followedCountries")).toEqual({ country: "PT", weeklyEmail: { dueAt: 123 } });
  });

  test("redacts credential fields and drops raw provider payloads", () => {
    expect(redactExportRow({
      channelType: "webhook",
      webhookEnvelope: "enc:abc",
      webhookSecret: "whsec",
      endpoint: "https://push.example/endpoint",
      auth: "push-auth",
      rawPayload: { big: true },
      html: '<a href="https://www.worldmonitor.app/api/customer-portal?t=secret">Portal</a>',
      headers: { "List-Unsubscribe": "<https://www.worldmonitor.app/api/unsubscribe?t=secret>" },
      label: "kept",
      token: null,
    }, "dunningEmailPayloads")).toEqual({
      channelType: "webhook",
      webhookEnvelope: "[redacted credential]",
      webhookSecret: "[redacted credential]",
      endpoint: "[redacted credential]",
      auth: "[redacted credential]",
      label: "kept",
      token: null,
    });
  });
});

describe("assembleAccountExport", () => {
  test("reports a section that would pass the size limit instead of failing the export", () => {
    const small = { tables: { userPreferences: [{ _id: "p1", theme: "dark" }] }, truncatedTables: [] };
    const large = { tables: { paymentEvents: [{ _id: "e1", note: "x".repeat(200) }] }, truncatedTables: ["paymentEvents"] };
    const result = assembleAccountExport([small, large], 150);
    expect(Object.keys(result.tables)).toEqual(["userPreferences"]);
    expect(result.oversizeTables).toEqual(["paymentEvents"]);
    expect(result.truncatedTables).toEqual([]);
  });

  test("applies the row cap to a table merged from two sections", () => {
    const rows = (prefix: string) => Array.from({ length: 3 }, (_, i) => ({ _id: `${prefix}${i}` }));
    const result = assembleAccountExport([
      { tables: { enterpriseMembers: rows("u") }, truncatedTables: [] },
      { tables: { enterpriseMembers: rows("e") }, truncatedTables: [] },
    ], undefined, 4);
    expect(result.tables.enterpriseMembers).toHaveLength(4);
    expect(result.truncatedTables).toEqual(["enterpriseMembers"]);
  });

  test("keeps a row found by two sections once", () => {
    const byUser = { tables: { enterpriseMembers: [{ _id: "m1" }] }, truncatedTables: [] };
    const byEmail = { tables: { enterpriseMembers: [{ _id: "m1" }, { _id: "m2" }] }, truncatedTables: [] };
    expect(assembleAccountExport([byUser, byEmail]).tables.enterpriseMembers.map((row) => row._id)).toEqual(["m1", "m2"]);
  });
});
