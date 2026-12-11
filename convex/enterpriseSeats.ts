/**
 * Self-serve seat management for Enterprise contract accounts.
 *
 * The account admin invites people by email from Settings, sees every seat,
 * and removes members or pending invites. An invitee accepts through the
 * emailed link (/dashboard?accept-enterprise-invite=<memberId>&token=<t>),
 * signed in with the invited address. Acceptance turns the pending
 * `enterpriseMembers` row active, which makes the invitee an Enterprise
 * member with the account's pooled allowance and AI routing.
 *
 * Mirrors the Business seat flow (convex/payments/businessSeats.ts): HMAC
 * token bound to the row, 14-day expiry, corporate email domains only, an
 * expired invite frees its seat. The seat cap is the account's `seatCap`.
 * Operator commands in convex/enterpriseAccounts.ts keep working alongside.
 */

import { ConvexError, v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { assertAccountWritable, isAccountDeleting } from "./accountDeletion/guard";
import { isClaudeIssuerUrl } from "../shared/ema-issuer";
import { isContractLive } from "./lib/enterpriseAccounts";
import { lookupVerifiedAccountEmail, lookupUserByVerifiedPrimaryEmail } from "./lib/notificationEmail";
import { issueProMcpTokenRow } from "./mcpProTokens";
import { USER_AGENT } from "./broadcast/_resendContacts";
import { requireUserId, resolveUserIdentity } from "./lib/auth";
import { emailButton, emailCard, emailFrame, emailHeading, emailNote, emailParagraph, escapeEmailHtml } from "../shared/email-frame";
import { isCorporateDomain } from "./lib/emailDomain";
import {
  signEnterpriseInviteToken,
  verifyEnterpriseInviteToken,
} from "./lib/identitySigning";
import { ResendSendError, sendResendEmail } from "./lib/resendEmail";
import {
  accountMembers,
  applyMemberChange,
  holdsSeat,
  touchAccountLock,
} from "./enterpriseAccounts";

const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_EMAILS_PER_CALL = 10;
const RESEND_FETCH_TIMEOUT_MS = 10_000;
/**
 * Rolling cap on invites so an admin cannot send unbounded invite mail by
 * inviting and withdrawing in a loop. Withdrawn rows keep their `invitedAt`
 * and count. The cap never drops below the seat cap, so an admin can still
 * fill every seat in one day.
 */
const INVITE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MIN_INVITES_PER_WINDOW = 20;

type ReadCtx = Pick<QueryCtx, "db">;

/** The caller's active membership row and its account, or null. */
async function activeMembership(ctx: ReadCtx, userId: string) {
  const rows = await ctx.db
    .query("enterpriseMembers")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .collect();
  // The add and accept paths refuse a second active account, so at most one.
  const member = rows.find((m) => m.status === "active");
  if (!member) return null;
  const account = await ctx.db.get(member.accountId);
  if (!account) return null;
  return { member, account };
}

async function requireAdmin(ctx: MutationCtx, userId: string) {
  const membership = await activeMembership(ctx, userId);
  if (!membership || membership.member.role !== "admin") {
    throw new ConvexError({ kind: "NOT_ACCOUNT_ADMIN" });
  }
  return membership;
}

async function customerEmail(ctx: ReadCtx, userId: string): Promise<string | null> {
  const customer = await ctx.db
    .query("customers")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  return customer?.email?.trim().toLowerCase() || null;
}

/** The address a row stands for: the invited email, or the member's account email. */
async function memberEmail(ctx: ReadCtx, member: Doc<"enterpriseMembers">): Promise<string | null> {
  if (member.email) return member.email;
  return member.userId ? customerEmail(ctx, member.userId) : null;
}

/**
 * The caller's Enterprise seat view for Settings. `null` when the caller is
 * not an active member. Members see the account name and seat count; only the
 * admin gets the roster.
 */
export const listMySeats = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const membership = await activeMembership(ctx, userId);
    if (!membership) return null;
    const { member: self, account } = membership;
    const now = Date.now();
    const rows = await ctx.db
      .query("enterpriseMembers")
      .withIndex("by_accountId", (q) => q.eq("accountId", account._id))
      .collect();
    const seatsUsed = rows.filter((m) => holdsSeat(m, now)).length;
    const isAdmin = self.role === "admin";

    const seats = isAdmin
      ? await Promise.all(
        rows
          .filter((m) => m.status !== "removed")
          .map(async (m) => ({
            memberId: m._id,
            email: await memberEmail(ctx, m),
            status: m.status === "active"
              ? "active" as const
              : holdsSeat(m, now) ? "pending" as const : "expired" as const,
            role: m.role,
            isSelf: m._id === self._id,
            invitedAt: m.invitedAt ?? null,
            joinedAt: m.joinedAt ?? null,
            inviteExpiresAt: m.inviteExpiresAt ?? null,
            emailFailed: m.status === "pending" && m.inviteEmailFailedAt !== undefined,
          })),
      )
      : [];

    return {
      accountName: account.name,
      isAdmin,
      seatCap: account.seatCap,
      seatsUsed,
      contractEnd: account.contractEnd,
      contractEnded: now >= account.contractEnd,
      seats,
    };
  },
});

/**
 * Admin invites people by email. Each new address gets a pending seat and an
 * emailed single-use link valid for 14 days. Re-inviting a pending or active
 * address is a no-op that reports its state; re-inviting an expired invite
 * issues a fresh one.
 */
export const inviteMembers = mutation({
  args: { emails: v.array(v.string()) },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    await assertAccountWritable(ctx, userId);
    const { account } = await requireAdmin(ctx, userId);
    const identity = await resolveUserIdentity(ctx);
    const adminEmail = identity?.email?.trim().toLowerCase();
    if (!adminEmail) throw new ConvexError({ kind: "ADMIN_EMAIL_UNAVAILABLE" });

    const now = Date.now();
    if (now >= account.contractEnd) throw new ConvexError({ kind: "CONTRACT_ENDED" });

    const emails = Array.from(new Set(
      args.emails.map((e) => e.trim().toLowerCase()).filter((e) => e.length > 0),
    ));
    if (emails.length === 0) throw new ConvexError({ kind: "NO_EMAILS_PROVIDED" });
    if (emails.length > MAX_EMAILS_PER_CALL) throw new ConvexError({ kind: "TOO_MANY_EMAILS" });

    await touchAccountLock(ctx, account._id, now);
    const rows = await accountMembers(ctx, account._id);
    const holding = rows.filter((m) => holdsSeat(m, now));
    const heldEmails = new Map<string, Doc<"enterpriseMembers">>();
    for (const m of holding) {
      const email = await memberEmail(ctx, m);
      if (email) heldEmails.set(email, m);
    }

    const results: Array<{
      email: string;
      memberId: string;
      status: "created" | "already_pending" | "already_active";
    }> = [];
    const newEmails: string[] = [];
    for (const email of emails) {
      if (email === adminEmail) throw new ConvexError({ kind: "CANNOT_INVITE_SELF" });
      if (!email.includes("@") || !isCorporateDomain(email)) {
        throw new ConvexError({ kind: "INVITEE_DOMAIN_NOT_CORPORATE" });
      }
      const existing = heldEmails.get(email);
      if (existing) {
        results.push({
          email,
          memberId: existing._id,
          status: existing.status === "active" ? "already_active" : "already_pending",
        });
        continue;
      }
      newEmails.push(email);
    }

    if (holding.length + newEmails.length > account.seatCap) {
      throw new ConvexError({ kind: "SEAT_CAP_REACHED" });
    }
    // Counted under the account lock taken above, so concurrent calls cannot
    // both slip under the cap. Only emailed invites (they carry an expiry)
    // count; operator-added rows send no mail.
    const recentInvites = rows.filter(
      (m) => m.inviteExpiresAt !== undefined
        && m.invitedAt !== undefined
        && m.invitedAt > now - INVITE_WINDOW_MS,
    ).length;
    if (recentInvites + newEmails.length > Math.max(MIN_INVITES_PER_WINDOW, account.seatCap)) {
      throw new ConvexError({ kind: "INVITE_RATE_LIMITED" });
    }

    const expiresAt = now + INVITE_TTL_MS;
    for (const email of newEmails) {
      const memberId = await ctx.db.insert("enterpriseMembers", {
        accountId: account._id,
        email,
        status: "pending",
        role: "member",
        invitedAt: now,
        inviteExpiresAt: expiresAt,
        updatedAt: now,
      });
      const token = await signEnterpriseInviteToken(memberId, expiresAt);
      await ctx.scheduler.runAfter(0, internal.enterpriseSeats.sendEnterpriseInviteEmail, {
        inviteeEmail: email,
        adminEmail,
        accountName: account.name,
        memberId,
        token,
      });
      results.push({ email, memberId, status: "created" });
    }
    return { invited: results };
  },
});

/**
 * Admin removes a member or withdraws an invite. A removed member loses the
 * account's Enterprise access and AI routing at once. The admin cannot remove
 * their own seat; ask support to move the admin role first.
 */
export const removeMember = mutation({
  args: { memberId: v.id("enterpriseMembers") },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const { member: self, account } = await requireAdmin(ctx, userId);
    const target = await ctx.db.get(args.memberId);
    if (!target || target.accountId !== account._id) {
      throw new ConvexError({ kind: "MEMBER_NOT_FOUND" });
    }
    if (target._id === self._id) throw new ConvexError({ kind: "CANNOT_REMOVE_SELF" });
    if (target.status === "removed") {
      return { ok: true as const, status: "already_removed" as const };
    }
    const now = Date.now();
    await touchAccountLock(ctx, account._id, now);
    await ctx.db.patch(target._id, { status: "removed", role: "member", removedAt: now, updatedAt: now });
    if (target.status === "active" && target.userId) {
      await applyMemberChange(ctx, target.userId, now);
    }
    return { ok: true as const, status: "removed" as const };
  },
});

/**
 * The invitee redeems the emailed token. The signed-in account's verified
 * email must match the invited address, the invite must still be pending and unexpired,
 * the contract must not have ended, and the account must not be an active
 * member of another Enterprise account.
 */
export const acceptInvite = mutation({
  args: { memberId: v.id("enterpriseMembers"), token: v.string() },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    await assertAccountWritable(ctx, userId);
    const identity = await resolveUserIdentity(ctx);
    const inviteeEmail = identity?.email?.trim().toLowerCase();
    if (!inviteeEmail) throw new ConvexError({ kind: "INVITEE_EMAIL_UNAVAILABLE" });
    if (identity?.emailVerified !== true) throw new ConvexError({ kind: "INVITEE_EMAIL_UNVERIFIED" });

    const row = await ctx.db.get(args.memberId);
    if (!row || !row.email) throw new ConvexError({ kind: "INVITE_NOT_FOUND" });
    if (row.status !== "pending") throw new ConvexError({ kind: "INVITE_ALREADY_USED" });
    const now = Date.now();
    if (!holdsSeat(row, now)) throw new ConvexError({ kind: "INVITE_EXPIRED" });
    if (!(await verifyEnterpriseInviteToken(args.memberId, args.token))) {
      throw new ConvexError({ kind: "INVALID_INVITE_TOKEN" });
    }
    if (row.email !== inviteeEmail) throw new ConvexError({ kind: "INVITE_EMAIL_MISMATCH" });

    const account = await ctx.db.get(row.accountId);
    if (!account || now >= account.contractEnd) throw new ConvexError({ kind: "CONTRACT_ENDED" });

    await touchAccountLock(ctx, account._id, now);
    const own = await ctx.db
      .query("enterpriseMembers")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .collect();
    const active = own.find((m) => m.status === "active");
    if (active && active.accountId !== account._id) {
      throw new ConvexError({ kind: "ALREADY_MEMBER_OF_ANOTHER_ACCOUNT" });
    }
    if (active) {
      // Already a member of this account: retire the invite so it frees its seat.
      await ctx.db.patch(row._id, { status: "removed", removedAt: now, updatedAt: now });
      return { ok: true as const, status: "already_active" as const };
    }

    await ctx.db.patch(row._id, {
      status: "active",
      userId,
      joinedAt: now,
      updatedAt: now,
    });
    await applyMemberChange(ctx, userId, now);
    return { ok: true as const, status: "joined" as const };
  },
});

/** The enterprise invite email body. Exported for tests. */
export function enterpriseInviteEmailHtml(args: {
  adminEmail: string;
  accountName: string;
  inviteeEmail: string;
  acceptUrl: string;
}): string {
  return emailFrame({
    preheader: `${args.adminEmail} invited you to ${args.accountName} on World Monitor Enterprise.`,
    kicker: "Team invite",
    bodyHtml: `${emailHeading("You're invited to World Monitor Enterprise")}
      ${emailCard(`${emailParagraph(`${escapeEmailHtml(args.adminEmail)} has invited you to the <strong style="color: #fff;">${escapeEmailHtml(args.accountName)}</strong> World Monitor Enterprise account.`)}
        ${emailParagraph(`Accept the invite while signed in as <strong style="color: #fff;">${escapeEmailHtml(args.inviteeEmail)}</strong>. If you don't have an account yet, you can create one from the same link.`)}`)}
      ${emailButton(args.acceptUrl, "Accept invite")}
      ${emailNote("This invite expires in 14 days. If you didn't expect this email, you can ignore it.")}`,
    footerNote: "You're receiving this because a World Monitor Enterprise admin invited this address.",
  });
}

/** Sends the invite email. Scheduled from inviteMembers so delivery never blocks the mutation. */
export const sendEnterpriseInviteEmail = internalAction({
  args: {
    inviteeEmail: v.string(),
    adminEmail: v.string(),
    accountName: v.string(),
    memberId: v.string(),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[enterpriseSeats] RESEND_API_KEY not set — skipping invite email");
      await ctx.runMutation(internal.enterpriseSeats.markInviteEmailFailed, { memberId: args.memberId });
      return;
    }
    const acceptUrl = `https://www.worldmonitor.app/dashboard?accept-enterprise-invite=${encodeURIComponent(args.memberId)}&token=${encodeURIComponent(args.token)}`;
    const html = enterpriseInviteEmailHtml({
      adminEmail: args.adminEmail,
      accountName: args.accountName,
      inviteeEmail: args.inviteeEmail,
      acceptUrl,
    });
    const sendInvite = () =>
      sendResendEmail(ctx, {
        apiKey,
        from: "World Monitor <noreply@worldmonitor.app>",
        to: args.inviteeEmail,
        subject: `You've been invited to ${args.accountName} on World Monitor Enterprise`,
        html,
        purpose: "transactional",
        userAgent: USER_AGENT,
        timeoutMs: RESEND_FETCH_TIMEOUT_MS,
        idempotencyKey: `enterprise-seat-invite/${args.memberId}`,
      });

    let result;
    try {
      try {
        result = await sendInvite();
      } catch (err) {
        // An overlapping identical send can hit 409 concurrent_idempotent_requests
        // while the peer request is completing. Retry once with the same key
        // before recording a failure marker on the invite.
        if (err instanceof ResendSendError && err.status === 409 && err.body.includes("concurrent_idempotent_requests")) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          result = await sendInvite();
        } else {
          throw err;
        }
      }
    } catch (err) {
      await ctx.runMutation(internal.enterpriseSeats.markInviteEmailFailed, { memberId: args.memberId });
      if (err instanceof ResendSendError) {
        console.error(`[enterpriseSeats] Resend ${err.status}: ${err.body}`);
        throw new Error(`Resend enterprise invite email failed: ${err.status}`);
      }
      throw err;
    }
    if (!result.sent) {
      console.log("[enterpriseSeats] Skipped invite email: recipient is suppressed");
      await ctx.runMutation(internal.enterpriseSeats.markInviteEmailFailed, { memberId: args.memberId });
      return;
    }
    console.log(`[enterpriseSeats] Invite email sent (member ${args.memberId.slice(0, 8)}...)`);
  },
});

/** Records that a pending invite's email was not sent, for the admin's roster. */
export const markInviteEmailFailed = internalMutation({
  args: { memberId: v.string() },
  handler: async (ctx, args) => {
    const memberId = ctx.db.normalizeId("enterpriseMembers", args.memberId);
    const member = memberId ? await ctx.db.get(memberId) : null;
    if (!memberId || !member || member.status !== "pending") return;
    const now = Date.now();
    await ctx.db.patch(memberId, { inviteEmailFailedAt: now, updatedAt: now });
  },
});

// ---------------------------------------------------------------------------
// Enterprise Managed Auth (EMA)
//
// Claude signs an identity assertion for a member of a customer's Claude
// organization, and /oauth/token (api/oauth/token.ts) exchanges it for an MCP
// access token without a browser sign-in. World Monitor accepts only
// Claude-issued assertions (shared/ema-issuer.js). The workspace is the
// Enterprise account; its id is the tenant ID (`aud_tenant`). The account
// admin turns the feature on and lists trusted issuers in Settings, or once
// through Claude's express setup (api/oauth/ema-trusted-issuer.ts).
//
// An assertion signs in only an active member of a live account that has EMA
// on and registered the assertion's issuer, matched by the member's verified
// Clerk primary email.
// ---------------------------------------------------------------------------

const MAX_EMA_ISSUERS = 10;

type EmaSetupError = "access_denied" | "invalid_issuer";

function emaUsable(account: Doc<"enterpriseAccounts">, now: number): boolean {
  return account.emaEnabledAt !== undefined && isContractLive(account, now);
}

/** Prior tenant-less proof reserves the issuer even while that account is disabled. */
async function eligibleEmaAccounts(
  ctx: ReadCtx,
  issuer: string,
  audTenant: string | undefined,
  now: number,
): Promise<Id<"enterpriseAccounts">[]> {
  if (!isClaudeIssuerUrl(issuer)) return [];
  const registrations = await ctx.db
    .query("enterpriseEmaIssuers")
    .withIndex("by_issuer", (q) => q.eq("issuer", issuer))
    .collect();
  let rows = registrations;
  if (audTenant !== undefined) {
    rows = rows.filter((row) => row.accountId === audTenant);
  } else {
    const proven = rows.filter((row) => row.tenantlessSignInAt !== undefined);
    if (proven.length > 1) return [];
    if (proven.length === 1) rows = proven;
  }
  const eligible: Id<"enterpriseAccounts">[] = [];
  for (const row of rows) {
    const account = await ctx.db.get(row.accountId);
    if (account && emaUsable(account, now)) eligible.push(account._id);
  }
  return eligible;
}

const MAX_EMA_FALLBACK_SEATS = 20;

async function isActiveAccountMember(
  ctx: ReadCtx,
  accountId: Id<"enterpriseAccounts">,
  userId: string,
): Promise<boolean> {
  const memberships = await ctx.db
    .query("enterpriseMembers")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .collect();
  return memberships.some((m) => m.accountId === accountId && m.status === "active");
}

/**
 * Active members of `accountId` whose stored email in `users`, `enterpriseMembers`,
 * or `customers` matches `email` (lowercased). When none match by stored email —
 * for example a seat provisioned by userId without a `users` row, or a member who
 * updated their Clerk primary email without reopening the dashboard — returns the
 * account's active seat userIds (when within `MAX_EMA_FALLBACK_SEATS`) so
 * `exchangeEmaAssertion` can check their live verified Clerk primary email.
 */
async function emaMemberCandidates(
  ctx: ReadCtx,
  accountId: Id<"enterpriseAccounts">,
  email: string,
) {
  const matches = new Set<string>();

  const users = await ctx.db
    .query("users")
    .withIndex("by_normalizedEmail", (q) => q.eq("normalizedEmail", email))
    .collect();
  for (const user of users) {
    if (await isActiveAccountMember(ctx, accountId, user.userId)) {
      matches.add(user.userId);
    }
  }

  const membersByEmail = await ctx.db
    .query("enterpriseMembers")
    .withIndex("by_email", (q) => q.eq("email", email))
    .collect();
  for (const member of membersByEmail) {
    if (member.accountId === accountId && member.status === "active" && typeof member.userId === "string") {
      matches.add(member.userId);
    }
  }

  const customers = await ctx.db
    .query("customers")
    .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", email))
    .collect();
  for (const customer of customers) {
    if (!matches.has(customer.userId) && (await isActiveAccountMember(ctx, accountId, customer.userId))) {
      matches.add(customer.userId);
    }
  }

  const accountMembers = await ctx.db
    .query("enterpriseMembers")
    .withIndex("by_accountId", (q) => q.eq("accountId", accountId))
    .collect();
  const activeUserIds = [
    ...new Set(
      accountMembers
        .filter((m): m is typeof m & { userId: string } => m.status === "active" && typeof m.userId === "string")
        .map((m) => m.userId),
    ),
  ];
  const fallbackCandidates = activeUserIds.length <= MAX_EMA_FALLBACK_SEATS
    ? activeUserIds.filter((userId) => !matches.has(userId))
    : [];
  return { candidates: [...matches], fallbackCandidates, exceedsSeatLookupLimit: activeUserIds.length > MAX_EMA_FALLBACK_SEATS };
}

const emaAssertionArgs = {
  issuer: v.string(),
  audTenant: v.optional(v.string()),
  email: v.string(),
};

/** Edge pre-check before any key fetch: is the issuer registered for any eligible workspace? */
export const resolveEmaWorkspace = internalQuery({
  args: { issuer: v.string(), audTenant: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const accounts = await eligibleEmaAccounts(ctx, args.issuer, args.audTenant, Date.now());
    if (accounts.length > 1) return { memberMatchRequired: true as const };
    return accounts.length ? { accountId: accounts[0]! } : null;
  },
});

export const findEmaMember = internalQuery({
  args: emaAssertionArgs,
  handler: async (ctx, args) => {
    const accounts = await eligibleEmaAccounts(ctx, args.issuer, args.audTenant, Date.now());
    if (accounts.length > 1) return { memberMatchRequired: true as const };
    const accountId = accounts[0];
    if (!accountId) return null;
    const { candidates, fallbackCandidates, exceedsSeatLookupLimit } = await emaMemberCandidates(ctx, accountId, args.email.toLowerCase());
    const lookupByEmail = args.audTenant === undefined && exceedsSeatLookupLimit;
    return lookupByEmail || candidates.length > 0 || fallbackCandidates.length > 0
      ? { accountId, candidates, fallbackCandidates, lookupByEmail }
      : null;
  },
});

/** Records the first sign-in a registration served without `aud_tenant`. */
async function markTenantlessSignIn(
  ctx: MutationCtx,
  issuer: string,
  audTenant: string | undefined,
  accountId: Id<"enterpriseAccounts">,
): Promise<void> {
  if (audTenant !== undefined) return;
  const rows = await ctx.db
    .query("enterpriseEmaIssuers")
    .withIndex("by_accountId", (q) => q.eq("accountId", accountId))
    .collect();
  const row = rows.find((r) => r.issuer === issuer);
  if (row && row.tenantlessSignInAt === undefined) await ctx.db.patch(row._id, { tenantlessSignInAt: Date.now() });
}

/**
 * Re-resolves the workspace and active seat inside the write, then returns the
 * member's EMA grant for this client, issuing one through the shared Pro MCP
 * gate only when none is active. Claude re-exchanges about hourly and the
 * grant cap is five rows per user, so a row per exchange would rotate away the
 * member's other grants.
 */
export const issueOrReuseEmaMcpToken = internalMutation({
  args: {
    issuer: v.string(),
    audTenant: v.optional(v.string()),
    accountId: v.optional(v.id("enterpriseAccounts")),
    userId: v.string(),
    clientId: v.string(),
    name: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const accounts = await eligibleEmaAccounts(ctx, args.issuer, args.audTenant, Date.now());
    const { userId } = args;
    const seats = await ctx.db.query("enterpriseMembers").withIndex("by_userId", (q) => q.eq("userId", userId)).collect();
    const matches = accounts.filter((id) => seats.some((seat) => seat.accountId === id && seat.status === "active"));
    const accountId = matches[0];
    if (!accountId || matches.length !== 1 || (args.accountId !== undefined && args.accountId !== accountId)) {
      return { ok: false as const, reason: "no_member" as const };
    }
    // Before either branch: deletion removes the grant, seat and user rows in
    // later batches, so a reused grant must not outlive the request.
    if (await isAccountDeleting(ctx, userId)) return { ok: false as const, reason: "no_member" as const };

    const active = await ctx.db
      .query("mcpProTokens")
      .withIndex("by_userId_revokedAt_createdAt", (q) => q.eq("userId", userId).eq("revokedAt", undefined))
      .collect();
    const existing = active.find((row) => row.clientId === args.clientId && row.emaAccountId === accountId);
    if (existing) {
      await markTenantlessSignIn(ctx, args.issuer, args.audTenant, accountId);
      return { ok: true as const, userId, tokenId: existing._id };
    }
    try {
      const { tokenId } = await issueProMcpTokenRow(ctx, {
        userId,
        clientId: args.clientId,
        name: args.name,
        emaAccountId: accountId,
      });
      await markTenantlessSignIn(ctx, args.issuer, args.audTenant, accountId);
      return { ok: true as const, userId, tokenId };
    } catch (err) {
      if (err instanceof ConvexError && err.data === "PRO_REQUIRED") {
        return { ok: false as const, reason: "not_entitled" as const };
      }
      // An account being deleted is gone for sign-in: refuse, so the edge
      // answers invalid_grant rather than a 503 the caller retries forever.
      if (err instanceof ConvexError && (err.data as { kind?: unknown } | null)?.kind === "ACCOUNT_DELETION_IN_PROGRESS") {
        return { ok: false as const, reason: "no_member" as const };
      }
      throw err;
    }
  },
});

/**
 * The exchange behind the jwt-bearer grant, after the edge verified the
 * assertion's signature and claims. The member's verified Clerk primary email
 * must equal the assertion's `email`: an issuer URL is not a secret, so the
 * stored account email alone is not proof of ownership.
 */
export const exchangeEmaAssertion = internalAction({
  args: { ...emaAssertionArgs, clientId: v.string(), name: v.optional(v.string()) },
  handler: async (ctx, args): Promise<
    | { ok: true; userId: string; tokenId: string }
    | { ok: false; reason: "no_member" | "unverified_email" | "not_entitled" | "transient" }
  > => {
    const email = args.email.toLowerCase();
    const found = await ctx.runQuery(internal.enterpriseSeats.findEmaMember, {
      issuer: args.issuer,
      audTenant: args.audTenant,
      email,
    });
    if (!found) return { ok: false, reason: "no_member" };
    const verifyBatch = async (userIds: string[]): Promise<string[]> => {
      const checked = await Promise.all(
        userIds.map(async (userId) => ({
          userId,
          verified: await lookupVerifiedAccountEmail(userId, { allowMissingUser: true }),
        })),
      );
      return checked
        .filter((entry) => entry.verified && entry.verified.toLowerCase() === email)
        .map((entry) => entry.userId);
    };
    let verifiedMatches: string[];
    try {
      const candidates = found.candidates ?? [];
      const fallback = found.fallbackCandidates ?? [];
      verifiedMatches = await verifyBatch(candidates);
      if (!verifiedMatches.length && fallback.length) verifiedMatches = await verifyBatch(fallback);
      if (!verifiedMatches.length && (found.memberMatchRequired || found.lookupByEmail)) {
        const userId = await lookupUserByVerifiedPrimaryEmail(email);
        if (userId) verifiedMatches.push(userId);
      }
    } catch {
      return { ok: false, reason: "transient" };
    }
    if (verifiedMatches.length !== 1) {
      return {
        ok: false,
        reason: found.candidates?.length && verifiedMatches.length === 0 ? "unverified_email" : "no_member",
      };
    }
    return await ctx.runMutation(internal.enterpriseSeats.issueOrReuseEmaMcpToken, {
      issuer: args.issuer,
      audTenant: args.audTenant,
      accountId: found.accountId,
      userId: verifiedMatches[0]!,
      clientId: args.clientId,
      name: args.name,
    });
  },
});

/** The account an admin can configure EMA for, or null. */
async function emaAdminAccount(ctx: ReadCtx, userId: string, now: number) {
  const membership = await activeMembership(ctx, userId);
  if (!membership || membership.member.role !== "admin") return null;
  if (!isContractLive(membership.account, now)) return null;
  return membership.account;
}

/** Express setup consent: the workspace this user may turn EMA on for. */
export const emaSetupContext = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const account = await emaAdminAccount(ctx, args.userId, Date.now());
    return account ? { accountId: account._id, accountName: account.name } : null;
  },
});

/**
 * Express setup's PUT: the approving admin's token names the account; the
 * issuer replaces every current trusted issuer and EMA turns on. An issuer URL
 * proves no ownership, so several accounts may register the same one and
 * `aud_tenant` picks between them; a first-come lock would let any account
 * squat another company's issuer.
 */
export const applyEmaSetup = internalMutation({
  args: { userId: v.string(), accountId: v.id("enterpriseAccounts"), issuer: v.string() },
  handler: async (ctx, args): Promise<
    { ok: true; audTenant: string } | { ok: false; error: EmaSetupError }
  > => {
    const now = Date.now();
    const account = await emaAdminAccount(ctx, args.userId, now);
    if (!account || account._id !== args.accountId) return { ok: false, error: "access_denied" };
    if (!isClaudeIssuerUrl(args.issuer)) return { ok: false, error: "invalid_issuer" };
    const current = await ctx.db
      .query("enterpriseEmaIssuers")
      .withIndex("by_accountId", (q) => q.eq("accountId", account._id))
      .collect();
    // Keep the same issuer's row so its tenant-less proof survives a repeat setup.
    const kept = current.find((row) => row.issuer === args.issuer);
    for (const row of current) if (row !== kept) await ctx.db.delete(row._id);
    if (!kept) await ctx.db.insert("enterpriseEmaIssuers", { accountId: account._id, issuer: args.issuer, createdAt: now });
    if (account.emaEnabledAt === undefined) await ctx.db.patch(account._id, { emaEnabledAt: now });
    return { ok: true, audTenant: account._id };
  },
});

async function requireEmaAdmin(ctx: MutationCtx | QueryCtx) {
  const userId = await requireUserId(ctx);
  const account = await emaAdminAccount(ctx, userId, Date.now());
  if (!account) throw new ConvexError({ kind: "NOT_ACCOUNT_ADMIN" });
  return account;
}

/** Settings view for the account admin; null for everyone else. */
export const getMyEmaSettings = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const account = await emaAdminAccount(ctx, userId, Date.now());
    if (!account) return null;
    const issuers = await ctx.db
      .query("enterpriseEmaIssuers")
      .withIndex("by_accountId", (q) => q.eq("accountId", account._id))
      .collect();
    return {
      tenantId: account._id as string,
      enabled: account.emaEnabledAt !== undefined,
      issuers: issuers
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((row) => ({ issuer: row.issuer, createdAt: row.createdAt })),
    };
  },
});

export const setEmaEnabled = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const account = await requireEmaAdmin(ctx);
    if (args.enabled && account.emaEnabledAt === undefined) {
      await ctx.db.patch(account._id, { emaEnabledAt: Date.now() });
    } else if (!args.enabled && account.emaEnabledAt !== undefined) {
      await ctx.db.patch(account._id, { emaEnabledAt: undefined });
    }
    return { enabled: args.enabled };
  },
});

export const addEmaIssuer = mutation({
  args: { issuer: v.string() },
  handler: async (ctx, args) => {
    const account = await requireEmaAdmin(ctx);
    const issuer = args.issuer.trim();
    if (!isClaudeIssuerUrl(issuer)) throw new ConvexError({ kind: "EMA_ISSUER_INVALID" });
    const current = await ctx.db
      .query("enterpriseEmaIssuers")
      .withIndex("by_accountId", (q) => q.eq("accountId", account._id))
      .collect();
    if (current.some((row) => row.issuer === issuer)) return { status: "already_added" as const };
    if (current.length >= MAX_EMA_ISSUERS) throw new ConvexError({ kind: "EMA_ISSUER_LIMIT" });
    await ctx.db.insert("enterpriseEmaIssuers", { accountId: account._id, issuer, createdAt: Date.now() });
    return { status: "added" as const };
  },
});

export const removeEmaIssuer = mutation({
  args: { issuer: v.string() },
  handler: async (ctx, args) => {
    const account = await requireEmaAdmin(ctx);
    const rows = await ctx.db
      .query("enterpriseEmaIssuers")
      .withIndex("by_accountId", (q) => q.eq("accountId", account._id))
      .collect();
    const matching = rows.filter((row) => row.issuer === args.issuer);
    for (const row of matching) await ctx.db.delete(row._id);
    return { removed: matching.length > 0 };
  },
});

/** Parses an account id carried through the edge, or null for junk. */
export const normalizeEmaAccountId = internalQuery({
  args: { accountId: v.string() },
  handler: async (ctx, args) => ctx.db.normalizeId("enterpriseAccounts", args.accountId),
});
