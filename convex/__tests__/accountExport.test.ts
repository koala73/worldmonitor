import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import {
  installCompanyMonitoringTestEnvironment,
  modules,
  schema,
} from "./companyMonitoring.helpers";
import {
  ACCOUNT_EXPORT_ROWS_PER_TABLE,
  redactExportRow,
} from "../accountDeletion/erase";

installCompanyMonitoringTestEnvironment();

const USER_A = {
  subject: "user_export_a",
  tokenIdentifier: "clerk|user_export_a",
  email: "alice.export@example.com",
};
const USER_B = {
  subject: "user_export_b",
  tokenIdentifier: "clerk|user_export_b",
  email: "bob.other@example.com",
};

let verifiedEmails = true;

function makeT() {
  process.env.CLERK_SECRET_KEY = "sk_test_account_export";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname !== "api.clerk.com") {
      return new Response(`unexpected fetch ${url}`, { status: 500 });
    }
    const userId = url.pathname.split("/").at(-1);
    const identity = [USER_A, USER_B].find((user) => user.subject === userId);
    if (!identity) return new Response("gone", { status: 404 });
    return Response.json({
      id: userId,
      primary_email_address_id: "primary",
      email_addresses: [{
        id: "primary",
        email_address: identity.email,
        verification: { status: verifiedEmails ? "verified" : "unverified" },
      }],
    });
  });
  return convexTest(schema, modules);
}

afterEach(() => {
  vi.unstubAllGlobals();
  verifiedEmails = true;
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
    verifiedEmails = false;

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});

    expect(result.verifiedEmail).toBeNull();
    expect(result.tables.registrations).toBeUndefined();
    expect(result.tables.contactMessages).toBeUndefined();
    expect(result.tables.userApiKeys).toHaveLength(1);
    expect(result.notes.some((note) => note.includes("no verified email"))).toBe(true);
  });

  test("reports a table cut at the row cap", async () => {
    const t = makeT();
    const now = Date.now();
    await t.run(async (ctx) => {
      for (let i = 0; i < ACCOUNT_EXPORT_ROWS_PER_TABLE; i += 1) {
        await ctx.db.insert("userApiKeys", {
          userId: USER_A.subject, name: `key-${i}`, keyPrefix: `wm_${i}`, keyHash: "b".repeat(64), createdAt: now,
        });
      }
    });

    const result = await t.withIdentity(USER_A).action(api.accountDeletion.erase.exportOwnAccountData, {});

    expect(result.truncatedTables).toEqual(["userApiKeys"]);
    expect(result.notes.some((note) => note.includes("userApiKeys"))).toBe(true);
  });

  test("requires a signed-in caller", async () => {
    const t = makeT();
    await expect(t.action(api.accountDeletion.erase.exportOwnAccountData, {})).rejects.toThrow(/AUTH_REQUIRED/);
  });
});

describe("redactExportRow", () => {
  test("redacts credential fields and drops raw provider payloads", () => {
    expect(redactExportRow({
      channelType: "webhook",
      webhookEnvelope: "enc:abc",
      webhookSecret: "whsec",
      endpoint: "https://push.example/endpoint",
      auth: "push-auth",
      rawPayload: { big: true },
      label: "kept",
      token: null,
    })).toEqual({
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
