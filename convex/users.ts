/**
 * Canonical per-Clerk-user record + locale capture.
 *
 * Populated by the client on first authenticated session via
 * `api.users.ensureRecord`. Source of truth for: locale (filtering),
 * timezone (display), country (analytics — client-reported, not
 * authoritative), first/last seen.
 *
 * Distinct from `customers` (paid-only, populated by Dodo webhook):
 * `users` covers EVERY Clerk-authenticated user, free or paid.
 *
 * This mutation is PUBLIC (called from the browser via ConvexClient)
 * but trusts ONLY `ctx.auth.getUserIdentity()` for identity, never the
 * request body. Email is server-derived — clients cannot supply it.
 *
 * Failure mode: returns `{ ok: false, reason }` instead of throwing,
 * so a transient validation or auth blip on session init never crashes
 * the auth path. Client retries on next session.
 */
import { internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { v } from "convex/values";
import { TERMS_VERSION } from "../shared/legal";
import { isAccountDeleting } from "./accountDeletion/guard";
import { agentRefColumns } from "../shared/agent-client-source";
import { briefL10nDeliverableLanguages, isUiLanguage, resolveBriefLanguage } from "../shared/ui-languages";
import { DIGEST_TRIAL_DURATION_MS } from "../shared/digest-trial.js";

// Validation invariants. Length-bounded BEFORE regex (defense in depth
// against memory-exhaustion via huge strings).
const MAX_LOCALE_TAG_LEN = 64;
const MAX_LOCALE_PRIMARY_LEN = 8;
const MAX_TIMEZONE_LEN = 64;

// BCP 47 tag: 2-3 letter language + optional regional/script subtags.
// Permissive on the suffix to accept extended tags like "zh-Hant-CN".
const LOCALE_TAG_RE = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/;
// Lowercased primary subtag only.
const LOCALE_PRIMARY_RE = /^[a-z]{2,3}$/;
// ISO 3166-1 alpha-2.
const COUNTRY_RE = /^[A-Z]{2}$/;

// A call that changes no material field refreshes `lastSeenAt` at most this
// often; inside the window it is read-only. Why: every-call patching made
// concurrent tabs / auth-refresh storms rewrite the same users doc — Convex
// Insights recorded 1,618 OCC write conflicts on `users` on 2026-07-28 alone.
// Read-only mutations cannot conflict. The #6335 email-freshness comparison
// stays sound: any write still stamps `lastSeenAt` in the same patch, so the
// timestamp remains a dated-address lower bound that lags by at most this
// window. Matches the 5-min touch debounce convention (apiKeys.ts).
export const LAST_SEEN_REFRESH_WINDOW_MS = 5 * 60 * 1000;

function isValidTimezone(tz: string): boolean {
  // Use try/catch around `new Intl.DateTimeFormat(undefined, { timeZone })`
  // rather than `Intl.supportedValuesOf('timeZone').includes(...)`. The
  // latter may not be available in the Convex runtime AND can reject
  // valid IANA aliases. Constructor-based check is the canonical
  // validation pattern.
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Sign-up source columns for a new users row. An unusable ref is dropped, not
 * rejected: attribution must never block the account record. Exported for
 * tests.
 */
export function signupSourceFields(rawRef: string | undefined): {
  signupRef?: string;
  signupSource?: string;
} {
  const columns = agentRefColumns(rawRef);
  return columns ? { signupRef: columns.ref, signupSource: columns.source } : {};
}

export const ensureRecord = mutation({
  args: {
    localeTag: v.string(),
    localePrimary: v.string(),
    timezone: v.optional(v.string()),
    country: v.optional(v.string()),
    // First-touch agent link (`agent-claude`), stored by the browser from an
    // inbound `?ref=`. Kept only on insert, as the sign-up source.
    signupRef: v.optional(v.string()),
    // Explicit Settings language (wm-locale-explicit). Never navigator or ?lang=.
    uiLanguage: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // ──── Validation ────
    // On any validation failure: warn-log + return {ok: false, reason,
    // field}. Never throw — the client's auth path must not break on
    // a transient bad input.
    if (
      args.localeTag.length > MAX_LOCALE_TAG_LEN ||
      !LOCALE_TAG_RE.test(args.localeTag)
    ) {
      console.warn(
        `[users:ensureRecord] invalid localeTag rejected: ${args.localeTag.slice(0, 64)}`,
      );
      return { ok: false as const, reason: "invalid-input" as const, field: "localeTag" };
    }
    if (
      args.localePrimary.length > MAX_LOCALE_PRIMARY_LEN ||
      !LOCALE_PRIMARY_RE.test(args.localePrimary)
    ) {
      console.warn(
        `[users:ensureRecord] invalid localePrimary rejected: ${args.localePrimary.slice(0, 64)}`,
      );
      return { ok: false as const, reason: "invalid-input" as const, field: "localePrimary" };
    }
    if (args.timezone !== undefined) {
      if (args.timezone.length > MAX_TIMEZONE_LEN || !isValidTimezone(args.timezone)) {
        console.warn(
          `[users:ensureRecord] invalid timezone rejected: ${args.timezone.slice(0, 64)}`,
        );
        return { ok: false as const, reason: "invalid-input" as const, field: "timezone" };
      }
    }
    if (args.country !== undefined && !COUNTRY_RE.test(args.country)) {
      console.warn(
        `[users:ensureRecord] invalid country rejected: ${args.country.slice(0, 64)}`,
      );
      return { ok: false as const, reason: "invalid-input" as const, field: "country" };
    }
    if (args.uiLanguage !== undefined && !isUiLanguage(args.uiLanguage)) {
      console.warn(
        `[users:ensureRecord] invalid uiLanguage rejected: ${args.uiLanguage.slice(0, 64)}`,
      );
      return { ok: false as const, reason: "invalid-input" as const, field: "uiLanguage" };
    }

    // ──── Auth ────
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return { ok: false as const, reason: "unauthenticated" as const };
    }
    const userId = identity.subject;
    if (await isAccountDeleting(ctx, userId)) {
      return { ok: false as const, reason: "account-deletion" as const };
    }
    // Email may be empty for phone-only signups; treated as "no email
    // observed yet" — we'll fill it on a later call when one is added.
    const incomingEmail = (identity.email ?? "").trim();
    const incomingNormalizedEmail = incomingEmail.toLowerCase();

    // ──── Upsert ────
    const now = Date.now();
    const existing = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique();

    if (existing) {
      // Patch policy:
      // - locale fields: always refresh (last-write-wins; users do switch
      //   browser locale legitimately).
      // - timezone / country / uiLanguage: refresh only if explicitly provided in this
      //   call. An omitted optional arg means "no new data this session",
      //   not "clear it".
      // - email / normalizedEmail: refresh on every call when identity
      //   supplies a non-empty value (Clerk identity is source of truth;
      //   users do change their primary email). Empty incoming → leave
      //   existing alone (defends transient gaps during email-change flows).
      //
      // No-change debounce: when NONE of the above would change the row and
      // lastSeenAt is inside LAST_SEEN_REFRESH_WINDOW_MS, return without
      // writing. A read-only mutation cannot OCC-conflict, which is the fix
      // for concurrent tabs / auth-refresh storms all patching the same doc
      // (1,618 conflicts on 2026-07-28 alone). The #6335 invariant — an
      // email rewrite always stamps lastSeenAt in the same patch — holds
      // because the skip requires the email to be identical.
      const emailChanged =
        incomingEmail.length > 0 &&
        (existing.email !== incomingEmail ||
          existing.normalizedEmail !== incomingNormalizedEmail);
      const materialChange =
        existing.localeTag !== args.localeTag ||
        existing.localePrimary !== args.localePrimary ||
        (args.timezone !== undefined && existing.timezone !== args.timezone) ||
        (args.country !== undefined && existing.country !== args.country) ||
        (args.uiLanguage !== undefined && existing.uiLanguage !== args.uiLanguage) ||
        emailChanged;
      if (!materialChange && now - existing.lastSeenAt < LAST_SEEN_REFRESH_WINDOW_MS) {
        return { ok: true as const, action: "unchanged" as const };
      }

      const patch: Record<string, unknown> = {
        localeTag: args.localeTag,
        localePrimary: args.localePrimary,
        lastSeenAt: now,
      };
      if (args.timezone !== undefined) patch.timezone = args.timezone;
      if (args.country !== undefined) patch.country = args.country;
      if (args.uiLanguage !== undefined) patch.uiLanguage = args.uiLanguage;
      if (incomingEmail.length > 0) {
        patch.email = incomingEmail;
        patch.normalizedEmail = incomingNormalizedEmail;
      }
      await ctx.db.patch(existing._id, patch);
      return { ok: true as const, action: "patched" as const };
    }

    // First authenticated session === account creation, which is where Clerk
    // renders the Terms and Privacy links on the sign-up card (#6976). Assent
    // is stamped ONLY here, never in the patch branch above: signing in again
    // is not accepting again, and back-stamping a returning user would claim
    // consent from someone who was shown nothing.
    await ctx.db.insert("users", {
      userId,
      email: incomingEmail.length > 0 ? incomingEmail : undefined,
      normalizedEmail:
        incomingNormalizedEmail.length > 0 ? incomingNormalizedEmail : undefined,
      localeTag: args.localeTag,
      localePrimary: args.localePrimary,
      timezone: args.timezone,
      country: args.country,
      uiLanguage: args.uiLanguage,
      firstSeenAt: now,
      lastSeenAt: now,
      termsAcceptedAt: now,
      termsFirstAcceptedAt: now,
      termsVersion: TERMS_VERSION,
      ...signupSourceFields(args.signupRef),
    });
    return { ok: true as const, action: "inserted" as const };
  },
});

/**
 * Record Terms assent at checkout start (#6976).
 *
 * INTERNAL: called by `internalCreateCheckout` with a userId already derived
 * from a validated Clerk bearer token, never from a request body. The version
 * is read from `shared/legal.ts` here rather than accepted as an argument, so a
 * caller cannot record a version that was never in effect — and because both
 * ship from the same deploy, the value always names text that git history can
 * resolve (locked by tests/legal-version.test.mts).
 *
 * Inserts when no row exists. That is not a corner case: `pro-test` has no
 * Convex client, so a buyer who signs in on the /pro pricing page and checks
 * out may never have run `ensureRecord` — the main purchase path.
 *
 * Re-accepting an already-recorded version is a READ, not a write. Repeat
 * checkouts and retries therefore cannot OCC-conflict on the same `users` doc,
 * the same reason `ensureRecord` debounces `lastSeenAt`.
 *
 * Never throws: the caller treats a failed audit write as loggable, not as a
 * reason to fail a paid conversion.
 */
export const recordTermsAcceptance = internalMutation({
  args: {
    userId: v.string(),
    email: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.userId.trim();
    if (!userId) {
      console.warn("[users:recordTermsAcceptance] empty userId rejected");
      return { ok: false as const, reason: "invalid-input" as const };
    }
    if (await isAccountDeleting(ctx, userId)) {
      return { ok: false as const, reason: "account-deletion" as const };
    }

    const now = Date.now();
    const email = (args.email ?? "").trim();
    const existing = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique();

    if (!existing) {
      await ctx.db.insert("users", {
        userId,
        email: email.length > 0 ? email : undefined,
        normalizedEmail: email.length > 0 ? email.toLowerCase() : undefined,
        firstSeenAt: now,
        lastSeenAt: now,
        termsAcceptedAt: now,
        termsFirstAcceptedAt: now,
        termsVersion: TERMS_VERSION,
      });
      return { ok: true as const, action: "inserted" as const };
    }

    if (existing.termsVersion === TERMS_VERSION) {
      return { ok: true as const, action: "unchanged" as const };
    }

    // `lastSeenAt` moves with every write to this table, so the timestamp keeps
    // meaning "as of the last write" rather than drifting behind one (#6335).
    await ctx.db.patch(existing._id, {
      termsAcceptedAt: now,
      // Preserved across every later version. A row written before this field
      // existed has no first-acceptance date to keep, so it adopts the one
      // acceptance we can prove: the one being recorded now.
      termsFirstAcceptedAt: existing.termsFirstAcceptedAt ?? existing.termsAcceptedAt ?? now,
      termsVersion: TERMS_VERSION,
      lastSeenAt: now,
    });
    return { ok: true as const, action: "recorded" as const };
  },
});

/**
 * Notification-settings override for the brief language (epic #10877).
 * `null` clears it, so the brief follows the explicit Settings language.
 * Identity from `ctx.auth` only. An unchanged value is a read, not a write
 * (read-only mutations cannot OCC-conflict). No row → `no-user-record`: the
 * settings UI is reached only from the dashboard, where `ensureRecord` ran.
 */
export const setBriefLanguage = mutation({
  // expectedUserId: the account the save was started for. A save in flight
  // across a reconnect is replayed with the token current then; if the
  // signed-in account changed, it must not land on the new account's row.
  args: { lang: v.union(v.string(), v.null()), expectedUserId: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return { ok: false as const, reason: "unauthenticated" as const };
    const userId = identity.subject;
    if (userId !== args.expectedUserId) return { ok: false as const, reason: "account-mismatch" as const };
    if (args.lang !== null && !isUiLanguage(args.lang)) {
      return { ok: false as const, reason: "invalid-input" as const };
    }
    if (await isAccountDeleting(ctx, userId)) {
      return { ok: false as const, reason: "account-deletion" as const };
    }
    const existing = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique();
    if (!existing) return { ok: false as const, reason: "no-user-record" as const };
    const next = args.lang ?? undefined;
    if (existing.briefLanguage === next) return { ok: true as const };
    await ctx.db.patch(existing._id, { briefLanguage: next, lastSeenAt: Date.now() });
    return { ok: true as const };
  },
});

/**
 * The caller's stored languages, the brief language they resolve to, and the
 * languages the brief is delivered in now (Convex BRIEF_L10N_* env). The
 * Settings page promises a language only when it is in that list.
 */
export const getBriefLanguage = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const row = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .unique();
    const uiLanguage = row?.uiLanguage ?? null;
    const briefLanguage = row?.briefLanguage ?? null;
    return {
      uiLanguage,
      briefLanguage,
      effective: resolveBriefLanguage({ uiLanguage, briefLanguage }),
      deliverableLanguages: briefL10nDeliverableLanguages(process.env),
    };
  },
});

/** Effective brief language for the digest cron; `'en'` when there is no row. */
export const getBriefLanguageForUser = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args): Promise<string> => {
    const row = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .unique();
    return resolveBriefLanguage({ uiLanguage: row?.uiLanguage, briefLanguage: row?.briefLanguage });
  },
});

async function isPaidOrLapsedProAccount(ctx: MutationCtx, userId: string): Promise<boolean> {
  const [subscription, entitlement, enterpriseMember, businessGrant] = await Promise.all([
    ctx.db.query("subscriptions").withIndex("by_userId", (q) => q.eq("userId", userId)).first(),
    ctx.db.query("entitlements").withIndex("by_userId", (q) => q.eq("userId", userId)).first(),
    ctx.db.query("enterpriseMembers").withIndex("by_userId", (q) => q.eq("userId", userId)).first(),
    ctx.db.query("businessProGrants").withIndex("by_inviteeUserId", (q) => q.eq("inviteeUserId", userId)).first(),
  ]);
  if (subscription || enterpriseMember) return true;
  if (businessGrant && (businessGrant.status === "accepted" || businessGrant.status === "revoked")) {
    return true;
  }
  if (
    entitlement &&
    (entitlement.planKey !== "free" ||
      (entitlement.features?.tier ?? 0) >= 1 ||
      entitlement.compUntil !== undefined)
  ) {
    return true;
  }
  return false;
}

type StartDigestTrialResult =
  | { ok: true; digestTrialStartedAt: number; digestTrialEndsAt: number }
  | { ok: false; reason: "unauthenticated" | "account_deleting" | "already_used" | "not_eligible_paid" };

async function startDigestTrialHandler(
  ctx: MutationCtx,
  userId: string,
): Promise<StartDigestTrialResult> {
  if (await isAccountDeleting(ctx, userId)) {
    return { ok: false, reason: "account_deleting" };
  }
  const existing = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .unique();
  if (existing?.digestTrialEndsAt !== undefined || existing?.digestTrialStartedAt !== undefined) {
    return { ok: false, reason: "already_used" };
  }
  if (await isPaidOrLapsedProAccount(ctx, userId)) {
    return { ok: false, reason: "not_eligible_paid" };
  }
  const now = Date.now();
  const digestTrialEndsAt = now + DIGEST_TRIAL_DURATION_MS;
  if (existing) {
    await ctx.db.patch(existing._id, {
      digestTrialStartedAt: now,
      digestTrialEndsAt,
      lastSeenAt: now,
    });
  } else {
    await ctx.db.insert("users", {
      userId,
      firstSeenAt: now,
      lastSeenAt: now,
      digestTrialStartedAt: now,
      digestTrialEndsAt,
    });
  }
  return { ok: true, digestTrialStartedAt: now, digestTrialEndsAt };
}

/**
 * Explicitly opt a free account into the one-time 7-day Pro digest trial (#11548).
 * Called by the post-signup screen or settings action; never set automatically.
 */
export const startDigestTrial = mutation({
  args: {},
  handler: async (ctx): Promise<StartDigestTrialResult> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return { ok: false, reason: "unauthenticated" };
    return startDigestTrialHandler(ctx, identity.subject);
  },
});

/**
 * Server-side explicit opt-in (e.g., welcome email trial button click handler).
 * Shares the exact same one-trial and eligibility guards as `startDigestTrial`.
 */
export const startDigestTrialForUser = internalMutation({
  args: { userId: v.string() },
  handler: async (ctx, args): Promise<StartDigestTrialResult> => {
    return startDigestTrialHandler(ctx, args.userId);
  },
});
