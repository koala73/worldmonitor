/**
 * Enterprise Managed Auth (convex/enterpriseSeats.ts): the admin's Settings
 * controls, express setup, workspace resolution and the member exchange
 * behind the jwt-bearer grant.
 */

import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";

const modules = import.meta.glob("../**/*.ts");

const NOW = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ADMIN = "user_ema_admin";
const MEMBER = "user_ema_member";
const OUTSIDER = "user_ema_outsider";
const ISSUER = "https://identity.anthropic.com/issuers/acme";
const OTHER_ISSUER = "https://identity.anthropic.com/issuers/other";
const CLAUDE_CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";

const identity = (userId: string, email: string) => ({
  subject: userId,
  tokenIdentifier: `clerk|${userId}`,
  email,
  emailVerified: true,
});
const ADMIN_ID = identity(ADMIN, "admin@acme.com");
const MEMBER_ID = identity(MEMBER, "member@acme.com");

const BASE_ACCOUNT = {
  name: "Acme",
  contractStart: NOW - DAY_MS,
  contractEnd: NOW + 365 * DAY_MS,
  dailyRequestAllowance: 10_000,
  perMinuteBurst: 300,
  monthlyInputTokens: 15_000_000,
  monthlyOutputTokens: 3_000_000,
  overagePerThousandRequestsUsd: 3,
  overagePerMillionInputTokensUsd: 4,
  overagePerMillionOutputTokensUsd: 20,
  seatCap: 5,
  allowedProviders: ["anthropic"],
};

type T = ReturnType<typeof convexTest>;

async function addUser(t: T, userId: string, email: string) {
  await t.run((ctx) => ctx.db.insert("users", {
    userId,
    email,
    normalizedEmail: email.toLowerCase(),
    firstSeenAt: NOW,
    lastSeenAt: NOW,
  }));
}

async function setup(overrides: Partial<typeof BASE_ACCOUNT> = {}) {
  const t = convexTest(schema, modules);
  const { accountId } = await t.mutation(internal.enterpriseAccounts.createAccount, { ...BASE_ACCOUNT, ...overrides });
  await t.mutation(internal.enterpriseAccounts.addMemberByUserId, { accountId, userId: ADMIN, role: "admin" });
  await t.mutation(internal.enterpriseAccounts.addMemberByUserId, { accountId, userId: MEMBER });
  await addUser(t, ADMIN, "admin@acme.com");
  await addUser(t, MEMBER, "member@acme.com");
  return { t, accountId: accountId as Id<"enterpriseAccounts"> };
}

async function secondAccount(t: T) {
  const { accountId } = await t.mutation(internal.enterpriseAccounts.createAccount, { ...BASE_ACCOUNT, name: "Other" });
  await t.mutation(internal.enterpriseAccounts.addMemberByUserId, { accountId, userId: OUTSIDER, role: "admin" });
  return accountId as Id<"enterpriseAccounts">;
}

async function enableWithIssuer(t: T, issuer = ISSUER) {
  await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.setEmaEnabled, { enabled: true });
  await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.addEmaIssuer, { issuer });
}

/** Clerk's user record for `userId` with one primary email. */
function clerkUser(userId: string, email: string, status = "verified") {
  return {
    id: userId,
    primary_email_address_id: "em_1",
    email_addresses: [{ id: "em_1", email_address: email, verification: { status } }],
  };
}

let clerk: Record<string, unknown>;
let clerkDown = false;

beforeEach(() => {
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
  vi.stubEnv("CLERK_SECRET_KEY", "sk_test");
  clerk = {
    [ADMIN]: clerkUser(ADMIN, "admin@acme.com"),
    [MEMBER]: clerkUser(MEMBER, "Member@Acme.com"),
  };
  clerkDown = false;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("https://api.clerk.com/v1/users?")) {
      if (clerkDown) return new Response("down", { status: 503 });
      const email = new URL(url).searchParams.get("email_address");
      const users = Object.values(clerk) as ReturnType<typeof clerkUser>[];
      return Response.json(users.filter((user) => user.email_addresses.some((a) => a.email_address.toLowerCase() === email)));
    }
    const match = /^https:\/\/api\.clerk\.com\/v1\/users\/(.+)$/.exec(url);
    if (!match) return new Response("{}", { status: 200 });
    if (clerkDown) return new Response("down", { status: 503 });
    const user = clerk[decodeURIComponent(match[1]!)];
    return user ? Response.json(user) : new Response("not found", { status: 404 });
  }));
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Settings controls", () => {
  test("the admin sees the tenant ID and manages issuers; members and outsiders see nothing", async () => {
    const { t, accountId } = await setup();
    expect(await t.withIdentity(ADMIN_ID).query(api.enterpriseSeats.getMyEmaSettings, {}))
      .toEqual({ tenantId: accountId, enabled: false, issuers: [] });
    expect(await t.withIdentity(MEMBER_ID).query(api.enterpriseSeats.getMyEmaSettings, {})).toBeNull();

    await enableWithIssuer(t);
    expect(await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.addEmaIssuer, { issuer: ` ${ISSUER} ` }))
      .toEqual({ status: "already_added" });
    const view = await t.withIdentity(ADMIN_ID).query(api.enterpriseSeats.getMyEmaSettings, {});
    expect(view).toEqual({ tenantId: accountId, enabled: true, issuers: [{ issuer: ISSUER, createdAt: NOW }] });

    await expect(t.withIdentity(MEMBER_ID).mutation(api.enterpriseSeats.addEmaIssuer, { issuer: OTHER_ISSUER }))
      .rejects.toThrow(/NOT_ACCOUNT_ADMIN/);
    await expect(t.withIdentity(MEMBER_ID).mutation(api.enterpriseSeats.setEmaEnabled, { enabled: false }))
      .rejects.toThrow(/NOT_ACCOUNT_ADMIN/);

    expect(await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.removeEmaIssuer, { issuer: ISSUER }))
      .toEqual({ removed: true });
    await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.setEmaEnabled, { enabled: false });
    expect(await t.withIdentity(ADMIN_ID).query(api.enterpriseSeats.getMyEmaSettings, {}))
      .toEqual({ tenantId: accountId, enabled: false, issuers: [] });
  });

  test("addEmaIssuer accepts only exact Claude issuer URLs, ten per account", async () => {
    const { t } = await setup();
    for (const issuer of [
      "https://identity.anthropic.com/issuers/acme/",
      "https://identity.anthropic.com.evil.test/issuers/acme",
      "http://identity.anthropic.com/issuers/acme",
      "https://okta.example.com/oauth2/default",
    ]) {
      await expect(t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.addEmaIssuer, { issuer }))
        .rejects.toThrow(/EMA_ISSUER_INVALID/);
    }

    await secondAccount(t);
    await t.withIdentity(identity(OUTSIDER, "o@other.com")).mutation(api.enterpriseSeats.addEmaIssuer, { issuer: OTHER_ISSUER });
    expect(await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.addEmaIssuer, { issuer: OTHER_ISSUER }))
      .toEqual({ status: "added" });
    await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.removeEmaIssuer, { issuer: OTHER_ISSUER });

    for (let i = 0; i < 10; i++) {
      await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.addEmaIssuer, { issuer: `${ISSUER}${i}` });
    }
    await expect(t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.addEmaIssuer, { issuer: `${ISSUER}x` }))
      .rejects.toThrow(/EMA_ISSUER_LIMIT/);
  });

  test("an admin of an ended contract cannot configure EMA", async () => {
    const { t } = await setup({ contractEnd: NOW - 1 });
    expect(await t.withIdentity(ADMIN_ID).query(api.enterpriseSeats.getMyEmaSettings, {})).toBeNull();
    await expect(t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.setEmaEnabled, { enabled: true }))
      .rejects.toThrow(/NOT_ACCOUNT_ADMIN/);
  });
});

describe("express setup", () => {
  test("emaSetupContext names the account only for its admin", async () => {
    const { t, accountId } = await setup();
    expect(await t.query(internal.enterpriseSeats.emaSetupContext, { userId: ADMIN }))
      .toEqual({ accountId, accountName: "Acme" });
    expect(await t.query(internal.enterpriseSeats.emaSetupContext, { userId: MEMBER })).toBeNull();
    expect(await t.query(internal.enterpriseSeats.emaSetupContext, { userId: OUTSIDER })).toBeNull();
  });

  test("applyEmaSetup replaces the trusted issuers, turns EMA on and returns the tenant ID", async () => {
    const { t, accountId } = await setup();
    await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.addEmaIssuer, { issuer: OTHER_ISSUER });
    const result = await t.mutation(internal.enterpriseSeats.applyEmaSetup, { userId: ADMIN, accountId, issuer: ISSUER });
    expect(result).toEqual({ ok: true, audTenant: accountId });
    expect(await t.withIdentity(ADMIN_ID).query(api.enterpriseSeats.getMyEmaSettings, {}))
      .toEqual({ tenantId: accountId, enabled: true, issuers: [{ issuer: ISSUER, createdAt: NOW }] });
  });

  test("applyEmaSetup refuses a non-admin, another account and a foreign issuer", async () => {
    const { t, accountId } = await setup();
    const other = await secondAccount(t);
    await t.mutation(internal.enterpriseSeats.applyEmaSetup, { userId: OUTSIDER, accountId: other, issuer: OTHER_ISSUER });

    const cases: Array<[{ userId: string; accountId: Id<"enterpriseAccounts">; issuer: string }, string]> = [
      [{ userId: MEMBER, accountId, issuer: ISSUER }, "access_denied"],
      [{ userId: ADMIN, accountId: other, issuer: ISSUER }, "access_denied"],
      [{ userId: ADMIN, accountId, issuer: "https://okta.example.com/oauth2/default" }, "invalid_issuer"],
    ];
    for (const [args, error] of cases) {
      expect(await t.mutation(internal.enterpriseSeats.applyEmaSetup, args)).toEqual({ ok: false, error });
    }
    expect(await t.withIdentity(ADMIN_ID).query(api.enterpriseSeats.getMyEmaSettings, {}))
      .toMatchObject({ enabled: false, issuers: [] });
  });
});

describe("shared issuers", () => {
  // An issuer URL proves nothing about who owns it, so a first registration
  // must not lock the issuer away from its real owner; aud_tenant picks the account.
  test("another account registering an issuer first does not block its owner", async () => {
    const { t, accountId } = await setup();
    const squatter = await secondAccount(t);
    const outsider = t.withIdentity(identity(OUTSIDER, "o@other.com"));
    await outsider.mutation(api.enterpriseSeats.setEmaEnabled, { enabled: true });
    await outsider.mutation(api.enterpriseSeats.addEmaIssuer, { issuer: ISSUER });

    expect(await t.mutation(internal.enterpriseSeats.applyEmaSetup, { userId: ADMIN, accountId, issuer: ISSUER }))
      .toEqual({ ok: true, audTenant: accountId });

    const resolve = (audTenant?: string) =>
      t.query(internal.enterpriseSeats.resolveEmaWorkspace, { issuer: ISSUER, ...(audTenant !== undefined ? { audTenant } : {}) });
    expect(await resolve(accountId)).toEqual({ accountId });
    expect(await resolve(squatter)).toEqual({ accountId: squatter });
    expect(await resolve()).toEqual({ memberMatchRequired: true });
  });

  test("the Settings add also accepts an issuer another account registered first", async () => {
    const { t, accountId } = await setup();
    await secondAccount(t);
    await t.withIdentity(identity(OUTSIDER, "o@other.com")).mutation(api.enterpriseSeats.addEmaIssuer, { issuer: ISSUER });
    await enableWithIssuer(t);
    expect(await t.query(internal.enterpriseSeats.resolveEmaWorkspace, { issuer: ISSUER, audTenant: accountId }))
      .toEqual({ accountId });
  });
});

describe("workspace resolution", () => {
  test("resolves by aud_tenant, or by issuer alone when exactly one account registered it", async () => {
    const { t, accountId } = await setup();
    await enableWithIssuer(t);
    const resolve = (audTenant?: string, issuer = ISSUER) =>
      t.query(internal.enterpriseSeats.resolveEmaWorkspace, { issuer, ...(audTenant !== undefined ? { audTenant } : {}) });

    expect(await resolve(accountId)).toEqual({ accountId });
    expect(await resolve()).toEqual({ accountId });
    expect(await resolve("not-an-id")).toBeNull();
    expect(await resolve(await secondAccount(t))).toBeNull();
    expect(await resolve(undefined, OTHER_ISSUER)).toBeNull();
    expect(await resolve(undefined, `${ISSUER}/`)).toBeNull();
  });

  test("refuses when EMA is off or the contract ended", async () => {
    const { t, accountId } = await setup();
    await enableWithIssuer(t);
    await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.setEmaEnabled, { enabled: false });
    expect(await t.query(internal.enterpriseSeats.resolveEmaWorkspace, { issuer: ISSUER, audTenant: accountId })).toBeNull();

    await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.setEmaEnabled, { enabled: true });
    await t.run((ctx) => ctx.db.patch(accountId, { contractEnd: NOW - 1 }));
    expect(await t.query(internal.enterpriseSeats.resolveEmaWorkspace, { issuer: ISSUER, audTenant: accountId })).toBeNull();
  });
});

describe("member exchange", () => {
  const exchange = (t: T, args: { email: string; audTenant?: string; issuer?: string }) =>
    t.action(internal.enterpriseSeats.exchangeEmaAssertion, {
      issuer: args.issuer ?? ISSUER,
      email: args.email,
      clientId: CLAUDE_CLIENT,
      name: "Claude",
      ...(args.audTenant !== undefined ? { audTenant: args.audTenant } : {}),
    });

  test("issues one MCP grant per member and client, then reuses it", async () => {
    const { t, accountId } = await setup();
    await enableWithIssuer(t);
    const first = await exchange(t, { email: "MEMBER@acme.com", audTenant: accountId });
    expect(first).toMatchObject({ ok: true, userId: MEMBER });
    const second = await exchange(t, { email: "member@acme.com" });
    expect(second).toEqual(first);

    const rows = await t.run((ctx) => ctx.db.query("mcpProTokens").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: MEMBER, clientId: CLAUDE_CLIENT, emaAccountId: accountId });
  });

  test("the first tenant-less exchange requires a verified member of exactly one eligible workspace", async () => {
    const { t, accountId } = await setup();
    const other = await secondAccount(t);
    await t.mutation(internal.enterpriseSeats.applyEmaSetup, { userId: OUTSIDER, accountId: other, issuer: ISSUER });
    await enableWithIssuer(t);

    const signIn = () => exchange(t, { email: "member@acme.com" });
    clerkDown = true;
    expect(await signIn()).toEqual({ ok: false, reason: "transient" });
    clerkDown = false;
    clerk[MEMBER] = clerkUser(MEMBER, "member@acme.com", "unverified");
    expect(await signIn()).toEqual({ ok: false, reason: "no_member" });
    clerk[MEMBER] = clerkUser(MEMBER, "member@acme.com");
    const extraSeat = await t.run(async (ctx) => {
      const seat = await ctx.db.query("enterpriseMembers").withIndex("by_userId", (q) => q.eq("userId", MEMBER)).first();
      const { _id, _creationTime, ...fields } = seat!;
      return ctx.db.insert("enterpriseMembers", { ...fields, accountId: other });
    });
    expect(await signIn()).toEqual({ ok: false, reason: "no_member" });
    expect(await t.run((ctx) => ctx.db.query("mcpProTokens").collect())).toHaveLength(0);
    await t.run((ctx) => ctx.db.patch(extraSeat, { status: "removed" }));
    expect(await signIn()).toMatchObject({ ok: true, userId: MEMBER });
    expect(await t.query(internal.enterpriseSeats.resolveEmaWorkspace, { issuer: ISSUER })).toEqual({ accountId });
  });

  test("renews a pinned grant with a stale stored email in a 21-seat workspace", async () => {
    const { t, accountId } = await setup({ seatCap: 21 });
    for (let i = 0; i < 19; i++) {
      await t.mutation(internal.enterpriseAccounts.addMemberByUserId, { accountId, userId: `user_extra_${i}` });
    }
    await enableWithIssuer(t);
    const other = await secondAccount(t);
    await t.mutation(internal.enterpriseSeats.applyEmaSetup, { userId: OUTSIDER, accountId: other, issuer: ISSUER });
    const email = "new-corp@acme.com";
    clerk[MEMBER] = clerkUser(MEMBER, email);
    const first = await exchange(t, { email });
    expect(first).toMatchObject({ ok: true, userId: MEMBER });
    expect(await t.query(internal.enterpriseSeats.resolveEmaWorkspace, { issuer: ISSUER })).toEqual({ accountId });
    expect(await exchange(t, { email })).toEqual(first);
    clerk[OUTSIDER] = clerkUser(OUTSIDER, "outsider@other.com");
    expect(await exchange(t, { email: "outsider@other.com" })).toEqual({ ok: false, reason: "no_member" });
  });

  // A tenant-less sign-in that succeeded is proof the issuer signs for this
  // account's members; a later registration elsewhere must not break it.
  test("a proven tenant-less sign-in keeps resolving after another account registers the issuer", async () => {
    const { t, accountId } = await setup();
    await enableWithIssuer(t);
    expect(await exchange(t, { email: "member@acme.com" })).toMatchObject({ ok: true, userId: MEMBER });

    const other = await secondAccount(t);
    const outsider = t.withIdentity(identity(OUTSIDER, "o@other.com"));
    await outsider.mutation(api.enterpriseSeats.setEmaEnabled, { enabled: true });
    await outsider.mutation(api.enterpriseSeats.addEmaIssuer, { issuer: ISSUER });

    const resolve = (audTenant?: string) =>
      t.query(internal.enterpriseSeats.resolveEmaWorkspace, { issuer: ISSUER, ...(audTenant !== undefined ? { audTenant } : {}) });
    expect(await resolve()).toEqual({ accountId });
    expect(await resolve(other)).toEqual({ accountId: other });
    expect(await exchange(t, { email: "member@acme.com" })).toMatchObject({ ok: true, userId: MEMBER });
  });

  test("repeating express setup with the same issuer keeps the tenant-less proof", async () => {
    const { t, accountId } = await setup();
    await enableWithIssuer(t);
    expect(await exchange(t, { email: "member@acme.com" })).toMatchObject({ ok: true });
    await secondAccount(t);
    const outsider = t.withIdentity(identity(OUTSIDER, "o@other.com"));
    await outsider.mutation(api.enterpriseSeats.setEmaEnabled, { enabled: true });
    await outsider.mutation(api.enterpriseSeats.addEmaIssuer, { issuer: ISSUER });

    expect(await t.mutation(internal.enterpriseSeats.applyEmaSetup, { userId: ADMIN, accountId, issuer: ISSUER }))
      .toEqual({ ok: true, audTenant: accountId });
    expect(await t.query(internal.enterpriseSeats.resolveEmaWorkspace, { issuer: ISSUER })).toEqual({ accountId });
  });

  test("a proven account's mark holds while it is off, so another account cannot earn a competing one", async () => {
    const { t, accountId } = await setup();
    await enableWithIssuer(t);
    expect(await exchange(t, { email: "member@acme.com" })).toMatchObject({ ok: true, userId: MEMBER });

    await secondAccount(t);
    await addUser(t, OUTSIDER, "o@other.com");
    clerk[OUTSIDER] = clerkUser(OUTSIDER, "o@other.com");
    const outsider = t.withIdentity(identity(OUTSIDER, "o@other.com"));
    await outsider.mutation(api.enterpriseSeats.setEmaEnabled, { enabled: true });
    await outsider.mutation(api.enterpriseSeats.addEmaIssuer, { issuer: ISSUER });

    await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.setEmaEnabled, { enabled: false });
    expect(await exchange(t, { email: "o@other.com" })).toEqual({ ok: false, reason: "no_member" });
    await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.setEmaEnabled, { enabled: true });
    expect(await t.query(internal.enterpriseSeats.resolveEmaWorkspace, { issuer: ISSUER })).toEqual({ accountId });
    expect(await exchange(t, { email: "member@acme.com" })).toMatchObject({ ok: true, userId: MEMBER });
  });

  test("tenant-less resolution ignores registrations of accounts that cannot sign anyone in", async () => {
    const { t, accountId } = await setup();
    await enableWithIssuer(t);
    await secondAccount(t);
    // EMA stays off for the second account, so its registration resolves nothing.
    await t.withIdentity(identity(OUTSIDER, "o@other.com")).mutation(api.enterpriseSeats.addEmaIssuer, { issuer: ISSUER });
    expect(await t.query(internal.enterpriseSeats.resolveEmaWorkspace, { issuer: ISSUER })).toEqual({ accountId });
  });

  test("a tenant-scoped or failed sign-in proves nothing for tenant-less resolution", async () => {
    const { t, accountId } = await setup();
    await enableWithIssuer(t);
    expect(await exchange(t, { email: "member@acme.com", audTenant: accountId })).toMatchObject({ ok: true });
    expect(await exchange(t, { email: "nobody@acme.com" })).toEqual({ ok: false, reason: "no_member" });

    await secondAccount(t);
    const outsider = t.withIdentity(identity(OUTSIDER, "o@other.com"));
    await outsider.mutation(api.enterpriseSeats.setEmaEnabled, { enabled: true });
    await outsider.mutation(api.enterpriseSeats.addEmaIssuer, { issuer: ISSUER });
    expect(await t.query(internal.enterpriseSeats.resolveEmaWorkspace, { issuer: ISSUER })).toEqual({ memberMatchRequired: true });
  });

  test("refuses an email that is not an active member's", async () => {
    const { t, accountId } = await setup();
    await enableWithIssuer(t);
    await addUser(t, OUTSIDER, "outsider@acme.com");
    clerk[OUTSIDER] = clerkUser(OUTSIDER, "outsider@acme.com");
    expect(await exchange(t, { email: "outsider@acme.com", audTenant: accountId })).toEqual({ ok: false, reason: "no_member" });
    expect(await exchange(t, { email: "nobody@acme.com" })).toEqual({ ok: false, reason: "no_member" });
  });

  test("requires the member's verified Clerk primary email to match", async () => {
    const { t } = await setup();
    await enableWithIssuer(t);
    clerk[MEMBER] = clerkUser(MEMBER, "member@acme.com", "unverified");
    expect(await exchange(t, { email: "member@acme.com" })).toEqual({ ok: false, reason: "unverified_email" });
    clerk[MEMBER] = clerkUser(MEMBER, "changed@acme.com");
    expect(await exchange(t, { email: "member@acme.com" })).toEqual({ ok: false, reason: "unverified_email" });
    delete clerk[MEMBER];
    expect(await exchange(t, { email: "member@acme.com" })).toEqual({ ok: false, reason: "unverified_email" });
    expect(await t.run((ctx) => ctx.db.query("mcpProTokens").collect())).toHaveLength(0);
  });

  test("reports a Clerk outage as transient", async () => {
    const { t } = await setup();
    await enableWithIssuer(t);
    clerkDown = true;
    expect(await exchange(t, { email: "member@acme.com" })).toEqual({ ok: false, reason: "transient" });
  });

  test("refuses a member whose account is being deleted instead of failing", async () => {
    const { t } = await setup();
    await enableWithIssuer(t);
    await t.run((ctx) => ctx.db.insert("accountDeletions", {
      userId: MEMBER, userIdHash: "a".repeat(64), source: "self", status: "pending",
      step: "grants", dodoSubscriptionIds: [], startedAt: 1, updatedAt: 1,
    }));
    expect(await exchange(t, { email: "member@acme.com" })).toEqual({ ok: false, reason: "no_member" });
    expect(await t.run((ctx) => ctx.db.query("mcpProTokens").collect())).toHaveLength(0);
  });

  test("refuses a member with an existing grant once their account deletion starts", async () => {
    const { t } = await setup();
    await enableWithIssuer(t);
    expect(await exchange(t, { email: "member@acme.com" })).toMatchObject({ ok: true });
    await t.run((ctx) => ctx.db.insert("accountDeletions", {
      userId: MEMBER, userIdHash: "b".repeat(64), source: "self", status: "pending",
      step: "grants", dodoSubscriptionIds: [], startedAt: 1, updatedAt: 1,
    }));
    expect(await exchange(t, { email: "member@acme.com" })).toEqual({ ok: false, reason: "no_member" });
  });

  test("refuses once EMA is turned off or the member is removed", async () => {
    const { t, accountId } = await setup();
    await enableWithIssuer(t);
    expect(await exchange(t, { email: "member@acme.com" })).toMatchObject({ ok: true });

    await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.setEmaEnabled, { enabled: false });
    expect(await exchange(t, { email: "member@acme.com", audTenant: accountId })).toEqual({ ok: false, reason: "no_member" });

    await t.withIdentity(ADMIN_ID).mutation(api.enterpriseSeats.setEmaEnabled, { enabled: true });
    await t.run(async (ctx) => {
      const row = await ctx.db.query("enterpriseMembers").withIndex("by_userId", (q) => q.eq("userId", MEMBER)).first();
      await ctx.db.patch(row!._id, { status: "removed" });
    });
    expect(await exchange(t, { email: "member@acme.com" })).toEqual({ ok: false, reason: "no_member" });
  });

  test("resolves active seats without a users row (seat email, customer email, or userId-only seat)", async () => {
    const { t, accountId } = await setup();
    await enableWithIssuer(t);

    // 1. Active seat matched via enterpriseMembers.email (e.g. acceptInvite before users:ensureRecord)
    const invitedId = "user_ema_invited";
    await t.mutation(internal.enterpriseAccounts.addMemberByUserId, { accountId, userId: invitedId });
    await t.run(async (ctx) => {
      const row = await ctx.db.query("enterpriseMembers").withIndex("by_userId", (q) => q.eq("userId", invitedId)).first();
      await ctx.db.patch(row!._id, { email: "invited@acme.com" });
    });
    clerk[invitedId] = clerkUser(invitedId, "invited@acme.com");
    expect(await exchange(t, { email: "invited@acme.com", audTenant: accountId })).toMatchObject({ ok: true, userId: invitedId });

    // 2. Active seat provisioned via addMemberByUserId with neither users row nor seat email
    const directId = "user_ema_direct";
    await t.mutation(internal.enterpriseAccounts.addMemberByUserId, { accountId, userId: directId });
    clerk[directId] = clerkUser(directId, "direct@acme.com");
    expect(await exchange(t, { email: "direct@acme.com", audTenant: accountId })).toMatchObject({ ok: true, userId: directId });
  });

  test("resolves an active seat whose Clerk primary email changed or collided with a stale users row", async () => {
    const { t, accountId } = await setup();
    await enableWithIssuer(t);

    // Member changed their Clerk primary email without reopening the dashboard to refresh users.normalizedEmail
    clerk[MEMBER] = clerkUser(MEMBER, "new-corp@acme.com");
    expect(await exchange(t, { email: "new-corp@acme.com", audTenant: accountId })).toMatchObject({ ok: true, userId: MEMBER });

    // A second seat has the recycled address in Clerk only (no users row), while MEMBER still holds the stale users row
    const thirdId = "user_ema_third";
    await t.mutation(internal.enterpriseAccounts.addMemberByUserId, { accountId, userId: thirdId });
    clerk[thirdId] = clerkUser(thirdId, "member@acme.com");
    expect(await exchange(t, { email: "member@acme.com", audTenant: accountId })).toMatchObject({ ok: true, userId: thirdId });

    // A second seat has the recycled address in users.normalizedEmail AND Clerk, while MEMBER still has the stale users row
    delete clerk[thirdId];
    const secondId = "user_ema_second";
    await t.mutation(internal.enterpriseAccounts.addMemberByUserId, { accountId, userId: secondId });
    await addUser(t, secondId, "member@acme.com");
    clerk[secondId] = clerkUser(secondId, "member@acme.com");
    expect(await exchange(t, { email: "member@acme.com", audTenant: accountId })).toMatchObject({ ok: true, userId: secondId });
  });
});

describe("edge HTTP routes", () => {
  const post = (t: T, path: string, body: unknown, secret = "edge-secret") =>
    t.fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-convex-shared-secret": secret },
      body: JSON.stringify(body),
    });

  test("resolve, setup context, apply and exchange round-trip with the edge client's shapes", async () => {
    vi.stubEnv("CONVEX_SERVER_SHARED_SECRET", "edge-secret");
    const { t, accountId } = await setup();

    expect(await (await post(t, "/api/internal-ema-resolve", { issuer: ISSUER })).json()).toEqual({ accountId: null });
    expect(await (await post(t, "/api/internal-ema-setup-context", { userId: ADMIN })).json())
      .toEqual({ context: { accountId, accountName: "Acme" } });
    expect(await (await post(t, "/api/internal-ema-apply-setup", { userId: ADMIN, accountId, issuer: ISSUER })).json())
      .toEqual({ ok: true, audTenant: accountId });
    expect(await (await post(t, "/api/internal-ema-apply-setup", { userId: ADMIN, accountId: "junk", issuer: ISSUER })).json())
      .toEqual({ ok: false, error: "access_denied" });
    expect(await (await post(t, "/api/internal-ema-resolve", { issuer: ISSUER, audTenant: accountId })).json())
      .toEqual({ accountId });

    const exchanged = await (await post(t, "/api/internal-ema-exchange", {
      issuer: ISSUER, audTenant: accountId, email: "member@acme.com", clientId: CLAUDE_CLIENT, name: "Claude",
    })).json();
    expect(exchanged).toMatchObject({ ok: true, userId: MEMBER });
    expect(typeof exchanged.tokenId).toBe("string");

    expect((await post(t, "/api/internal-ema-resolve", { issuer: ISSUER }, "wrong")).status).toBe(401);
    expect((await post(t, "/api/internal-ema-exchange", { issuer: ISSUER, email: "member@acme.com" })).status).toBe(400);
  });
});
