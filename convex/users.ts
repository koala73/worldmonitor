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
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { v } from "convex/values";
import { parseSignupIntent } from "../shared/signup-intent";
import { CHECKOUT_SESSION_EVENT_RETENTION_MS } from "./payments/checkoutSessionLog";
import { TERMS_VERSION } from "../shared/legal";
import { isAccountDeleting } from "./accountDeletion/guard";
import {
  enrollNewAccountIfEligible,
  getEffectiveLifecycleCutoffMs,
} from "./lifecycle/enrollment";
import { syncLifecycleEmailVerification } from "./lifecycle/verification";
import { agentRefColumns } from "../shared/agent-client-source";
import { briefL10nDeliverableLanguages, isUiLanguage, resolveBriefLanguage } from "../shared/ui-languages";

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

// Window after server-side user creation (Clerk webhook / checkout) during which
// the user's first browser `ensureRecord` call may attach `signupRef` / `signupSource`.
export const FIRST_SESSION_SIGNUP_REF_WINDOW_MS = 24 * 60 * 60 * 1000;

export const MAX_BACKFILL_BATCH_SIZE = 200;

export interface ClerkEmailAddressLike {
  id?: unknown;
  email_address?: unknown;
  verification?: { status?: unknown } | null;
}

export interface ClerkUserPayloadLike {
  id?: unknown;
  primary_email_address_id?: unknown;
  email_addresses?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  last_sign_in_at?: unknown;
  unsafe_metadata?: { wmSignupIntent?: unknown } | null;
}

/**
 * Extract the primary email address and verification flag from a Clerk User
 * object (webhook `data` or Backend API `/v1/users` item). Prefers the entry
 * matching `primary_email_address_id`; falls back to the first verified email
 * if the primary id is absent, then the first non-empty email.
 */
export function extractClerkPrimaryEmail(user: ClerkUserPayloadLike | null | undefined): {
  email?: string;
  emailVerified: boolean;
} {
  if (!user || typeof user !== "object") return { emailVerified: false };
  const addresses = Array.isArray(user.email_addresses)
    ? (user.email_addresses as ClerkEmailAddressLike[])
    : [];
  const primaryId =
    typeof user.primary_email_address_id === "string"
      ? user.primary_email_address_id
      : null;

  const normalizeEntry = (entry: ClerkEmailAddressLike | undefined) => {
    if (!entry || typeof entry !== "object") return null;
    const raw = typeof entry.email_address === "string" ? entry.email_address.trim() : "";
    if (!raw) return null;
    return {
      email: raw,
      emailVerified: entry.verification?.status === "verified",
    };
  };

  if (primaryId) {
    const primary = addresses.find((a) => a && typeof a === "object" && a.id === primaryId);
    const parsed = normalizeEntry(primary);
    if (parsed) return parsed;
  }

  for (const entry of addresses) {
    const parsed = normalizeEntry(entry);
    if (parsed?.emailVerified) return parsed;
  }
  for (const entry of addresses) {
    const parsed = normalizeEntry(entry);
    if (parsed) return parsed;
  }

  return { emailVerified: false };
}

function clampPastTimestamp(raw: number | undefined, now: number): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.min(raw, now);
}

const TERMS_VERSION_EFFECTIVE_MS = Date.parse(`${TERMS_VERSION}T00:00:00Z`);

function canStampCurrentTermsForSignup(createdAtMs: number): boolean {
  // Only stamp `TERMS_VERSION` on a `user.created` webhook when the account
  // was created on or after the effective date of the version now deployed,
  // so a delayed delivery across a Terms bump cannot attribute a newer version.
  return !Number.isFinite(TERMS_VERSION_EFFECTIVE_MS) || createdAtMs >= TERMS_VERSION_EFFECTIVE_MS;
}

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
      if (existing.firstSeenAt >= getEffectiveLifecycleCutoffMs()) {
        await syncLifecycleEmailVerification(ctx, {
          userId,
          email: incomingEmail.length > 0 ? incomingEmail : existing.email,
          emailVerified:
            typeof identity.emailVerified === "boolean" ? identity.emailVerified : undefined,
          now,
        });
      }
      // If a server-side writer (Clerk user.created webhook or /pro checkout)
      // inserted this row before the user's first browser session, allow the
      // first browser `ensureRecord` within 24h to attach `signupRef` once.
      const attachSignupSource =
        !existing.localeTag &&
        !existing.signupRef &&
        now - existing.firstSeenAt < FIRST_SESSION_SIGNUP_REF_WINDOW_MS
          ? signupSourceFields(args.signupRef)
          : {};
      const materialChange =
        existing.localeTag !== args.localeTag ||
        existing.localePrimary !== args.localePrimary ||
        (args.timezone !== undefined && existing.timezone !== args.timezone) ||
        (args.country !== undefined && existing.country !== args.country) ||
        (args.uiLanguage !== undefined && existing.uiLanguage !== args.uiLanguage) ||
        attachSignupSource.signupRef !== undefined ||
        emailChanged;
      if (!materialChange && now - existing.lastSeenAt < LAST_SEEN_REFRESH_WINDOW_MS) {
        return { ok: true as const, action: "unchanged" as const };
      }

      const patch: Record<string, unknown> = {
        localeTag: args.localeTag,
        localePrimary: args.localePrimary,
        lastSeenAt: now,
        ...attachSignupSource,
      };
      if (args.timezone !== undefined) patch.timezone = args.timezone;
      if (args.country !== undefined) patch.country = args.country;
      if (args.uiLanguage !== undefined) patch.uiLanguage = args.uiLanguage;
      if (incomingEmail.length > 0) {
        patch.email = incomingEmail;
        patch.normalizedEmail = incomingNormalizedEmail;
        patch.emailSeenAt = now;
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
      emailSeenAt: incomingEmail.length > 0 ? now : undefined,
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
    await enrollNewAccountIfEligible(ctx, {
      userId,
      email: incomingEmail.length > 0 ? incomingEmail : undefined,
      emailVerified: identity.emailVerified === true,
      now,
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
        emailSeenAt: email.length > 0 ? now : undefined,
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

/**
 * Sync a Clerk `user.created` or `user.updated` webhook into `users`.
 *
 * Ensures every newly created Clerk account — including sign-ups on `/pro`,
 * desktop, MCP, or hosted Clerk pages that never visit `/dashboard` — gets a
 * canonical `users` row on creation, and keeps primary email changes in sync.
 *
 * Assent & lifecycle invariants:
 * - `user.created` inserts stamp `termsAcceptedAt`/`termsVersion` (Clerk shows
 *   Terms/Privacy on the sign-up card, matching `ensureRecord`) and enroll the
 *   account in lifecycle when `firstSeenAt >= getEffectiveLifecycleCutoffMs()`.
 * - `user.updated` inserts (for pre-existing Clerk accounts without a row) do
 *   NOT fabricate Terms assent (#6976) and do NOT trigger lifecycle enrollment.
 * - No-op deliveries return `unchanged` without writing (zero OCC conflicts).
 */
export const syncFromClerkWebhook = internalMutation({
  args: {
    userId: v.string(),
    email: v.optional(v.string()),
    emailVerified: v.boolean(),
    createdAt: v.optional(v.number()),
    lastSignInAt: v.optional(v.number()),
    eventTimestampMs: v.optional(v.number()),
    signupIntent: v.optional(v.string()),
    eventType: v.union(v.literal("user.created"), v.literal("user.updated")),
  },
  handler: async (ctx, args) => {
    const userId = args.userId.trim();
    if (!userId) {
      return { ok: false as const, reason: "invalid-input" as const };
    }
    if (await isAccountDeleting(ctx, userId)) {
      return { ok: false as const, reason: "account-deletion" as const };
    }

    const now = Date.now();
    const incomingEmail = (args.email ?? "").trim();
    const incomingNormalizedEmail = incomingEmail.toLowerCase();
    const createdTs = clampPastTimestamp(args.createdAt, now);
    const clerkCreatedAt = createdTs === args.createdAt ? createdTs : undefined;
    const eventFreshnessMs =
      clampPastTimestamp(args.eventTimestampMs, now) ?? createdTs ?? now;
    const isCreated = args.eventType === "user.created";
    const signupIntent = isCreated ? parseSignupIntent(args.signupIntent) : undefined;

    const existing = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique();

    if (existing) {
      // Compare against `emailSeenAt` only (never `lastSeenAt`, which browser
      // calls or settings writes can move without observing an email). When
      // `emailSeenAt` is absent, freshness is unknown so we allow reconciliation.
      const isStaleEmailEvent =
        Boolean(existing.email) &&
        existing.emailSeenAt !== undefined &&
        eventFreshnessMs < existing.emailSeenAt;
      const effectiveEmail =
        !isStaleEmailEvent && incomingEmail.length > 0 ? incomingEmail : existing.email;
      // Fail closed on stale events: never let an older event claim verification
      // over a newer observation, even if the email string matches.
      const effectiveVerified = !isStaleEmailEvent && args.emailVerified;

      const patch: Record<string, unknown> = {};
      const emailChanged =
        incomingEmail.length > 0 &&
        (existing.email !== incomingEmail ||
          existing.normalizedEmail !== incomingNormalizedEmail);
      const emailFreshnessAdvanced =
        incomingEmail.length > 0 &&
        (existing.emailSeenAt === undefined || eventFreshnessMs > existing.emailSeenAt);

      if (!isStaleEmailEvent && (emailChanged || emailFreshnessAdvanced)) {
        patch.email = incomingEmail;
        patch.normalizedEmail = incomingNormalizedEmail;
        patch.emailSeenAt = eventFreshnessMs;
        if (emailChanged) {
          patch.lastSeenAt = Math.max(existing.lastSeenAt, eventFreshnessMs);
        }
      }

      // Order-independent signup work: if `user.updated` arrived before
      // `user.created`, complete Terms assent and lifecycle enrollment without
      // overwriting any Terms already recorded by `ensureRecord` or checkout.
      if (clerkCreatedAt !== undefined && existing.clerkCreatedAt === undefined) {
        patch.clerkCreatedAt = clerkCreatedAt;
      }
      if (signupIntent && existing.signupIntent === undefined) {
        patch.signupIntent = signupIntent;
      }
      const createdFirstSeenAt = createdTs ?? existing.firstSeenAt;
      if (
        isCreated &&
        !existing.termsVersion &&
        !existing.termsAcceptedAt &&
        canStampCurrentTermsForSignup(createdFirstSeenAt)
      ) {
        patch.termsAcceptedAt = createdFirstSeenAt;
        patch.termsFirstAcceptedAt = existing.termsFirstAcceptedAt ?? createdFirstSeenAt;
        patch.termsVersion = TERMS_VERSION;
      }

      const lifecycleOriginMs = isCreated
        ? Math.min(existing.firstSeenAt, createdFirstSeenAt)
        : existing.firstSeenAt;
      if (isCreated && lifecycleOriginMs >= getEffectiveLifecycleCutoffMs()) {
        await enrollNewAccountIfEligible(ctx, {
          userId,
          email: effectiveEmail,
          emailVerified: effectiveVerified,
          now,
        });
      }
      if (!isStaleEmailEvent && lifecycleOriginMs >= getEffectiveLifecycleCutoffMs()) {
        await syncLifecycleEmailVerification(ctx, {
          userId,
          email: effectiveEmail,
          emailVerified: args.emailVerified,
          now,
        });
      }

      if (Object.keys(patch).length === 0) {
        return { ok: true as const, action: "unchanged" as const };
      }

      await ctx.db.patch(existing._id, patch);
      return { ok: true as const, action: "patched" as const };
    }

    const firstSeenAt = createdTs ?? now;
    const clampedLastSignIn = clampPastTimestamp(args.lastSignInAt, now);
    const lastSeenAt = Math.max(firstSeenAt, clampedLastSignIn ?? firstSeenAt);

    await ctx.db.insert("users", {
      userId,
      email: incomingEmail.length > 0 ? incomingEmail : undefined,
      normalizedEmail:
        incomingNormalizedEmail.length > 0 ? incomingNormalizedEmail : undefined,
      signupIntent,
      emailSeenAt: incomingEmail.length > 0 ? eventFreshnessMs : undefined,
      clerkCreatedAt,
      firstSeenAt,
      lastSeenAt,
      ...(isCreated && canStampCurrentTermsForSignup(firstSeenAt)
        ? {
            termsAcceptedAt: firstSeenAt,
            termsFirstAcceptedAt: firstSeenAt,
            termsVersion: TERMS_VERSION,
          }
        : {}),
    });

    if (isCreated && firstSeenAt >= getEffectiveLifecycleCutoffMs()) {
      await enrollNewAccountIfEligible(ctx, {
        userId,
        email: incomingEmail.length > 0 ? incomingEmail : undefined,
        emailVerified: args.emailVerified,
        now,
      });
    }

    return { ok: true as const, action: "inserted" as const };
  },
});

/**
 * Idempotent batch backfill of historical Clerk users who have no `users` row.
 *
 * Preserves Clerk's true `createdAt` as `firstSeenAt` (and `lastSignInAt` as
 * `lastSeenAt`) so `lifecycle/scan.ts` never misclassifies historical accounts
 * as new sign-ups and `signupHealth.ts` windows remain accurate. Deliberately
 * omits `termsAcceptedAt`/`termsVersion` (#6976) and skips lifecycle enrollment.
 */
export const backfillFromClerkBatch = internalMutation({
  args: {
    records: v.array(
      v.object({
        userId: v.string(),
        email: v.optional(v.string()),
        createdAt: v.number(),
        updatedAt: v.optional(v.number()),
        lastSignInAt: v.optional(v.number()),
      }),
    ),
    dryRun: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    if (args.records.length > MAX_BACKFILL_BATCH_SIZE) {
      throw new Error(
        `[users:backfillFromClerkBatch] batch size ${args.records.length} exceeds cap ${MAX_BACKFILL_BATCH_SIZE}`,
      );
    }

    const dryRun = args.dryRun === true;
    const now = Date.now();
    let inserted = 0;
    let patchedEmail = 0;
    let alreadyExists = 0;
    let skippedDeleting = 0;
    let skippedInvalid = 0;
    const seenInBatch = new Set<string>();

    for (const record of args.records) {
      const userId = record.userId.trim();
      const firstSeenAt = clampPastTimestamp(record.createdAt, now);
      if (!userId || firstSeenAt === undefined) {
        skippedInvalid += 1;
        continue;
      }
      if (seenInBatch.has(userId)) {
        alreadyExists += 1;
        continue;
      }
      seenInBatch.add(userId);

      if (await isAccountDeleting(ctx, userId)) {
        skippedDeleting += 1;
        continue;
      }

      const incomingEmail = (record.email ?? "").trim();
      const incomingNormalizedEmail = incomingEmail.toLowerCase();
      // Preserve Clerk's snapshot timestamp (`updatedAt`, fallback `firstSeenAt`)
      // for `emailSeenAt` so a concurrent or newer Clerk webhook is never
      // rejected as stale behind the backfill's execution wall clock.
      const clampedUpdatedAt = clampPastTimestamp(record.updatedAt, now);
      const snapshotEmailSeenAt = Math.max(firstSeenAt, clampedUpdatedAt ?? firstSeenAt);

      const existing = await ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();

      if (existing) {
        if (!existing.email && incomingEmail.length > 0) {
          if (!dryRun) {
            await ctx.db.patch(existing._id, {
              email: incomingEmail,
              normalizedEmail: incomingNormalizedEmail,
              emailSeenAt: snapshotEmailSeenAt,
            });
          }
          patchedEmail += 1;
        } else {
          alreadyExists += 1;
        }
        continue;
      }

      const clampedLastSignIn = clampPastTimestamp(record.lastSignInAt, now);
      const lastSeenAt = Math.max(firstSeenAt, clampedLastSignIn ?? firstSeenAt);

      if (!dryRun) {
        await ctx.db.insert("users", {
          userId,
          email: incomingEmail.length > 0 ? incomingEmail : undefined,
          normalizedEmail:
            incomingNormalizedEmail.length > 0 ? incomingNormalizedEmail : undefined,
          emailSeenAt: incomingEmail.length > 0 ? snapshotEmailSeenAt : undefined,
          clerkCreatedAt: record.createdAt === firstSeenAt ? firstSeenAt : undefined,
          firstSeenAt,
          lastSeenAt,
        });
      }
      inserted += 1;
    }

    return {
      dryRun,
      inserted,
      patchedEmail,
      alreadyExists,
      skippedDeleting,
      skippedInvalid,
    };
  },
});

const DAY_MS = 86_400_000;

function emptyIntentCounts() {
  return { accounts: 0, hostedCheckout: 0, firstPaid: 0, paidTimingUnknown: 0 };
}

function emptyIntentCohort() {
  return {
    "workspace-save": emptyIntentCounts(),
    follow: emptyIntentCounts(),
    trial: emptyIntentCounts(),
    plan: emptyIntentCounts(),
    other: emptyIntentCounts(),
    unknown: emptyIntentCounts(),
  };
}

/**
 * npx convex run users:signupIntentFunnel '{"sinceMs":…,"untilMs":…,"asOfMs":…,"cursor":null}'
 * Supply UTC epoch milliseconds. Keep all times fixed and sum each bucket across
 * pages, passing continueCursor as cursor until isDone. Use the signup health
 * clock (users.firstSeenAt, which can be first app contact for browser-first
 * rows). Both signup and conversion intervals are half-open. Only accounts old
 * enough at asOfMs enter each denominator. hostedCheckout counts accounts with a
 * recorded session. A failed log write can leave an issued session uncounted.
 * First charges count independently of session logging, before refunds.
 */
export const signupIntentFunnel = internalQuery({
  args: {
    sinceMs: v.number(),
    untilMs: v.number(),
    asOfMs: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, { sinceMs, untilMs, asOfMs, cursor }) => {
    const now = Date.now();
    if (![sinceMs, untilMs, asOfMs].every(Number.isSafeInteger) ||
        sinceMs >= untilMs || untilMs > asOfMs || asOfMs > now ||
        sinceMs < now - CHECKOUT_SESSION_EVENT_RETENTION_MS) {
      throw new Error("Use sinceMs < untilMs <= asOfMs <= now within checkout retention (90 days)");
    }
    const { page, isDone, continueCursor } = await ctx.db
      .query("users")
      .withIndex("by_firstSeenAt", (q) => q.gte("firstSeenAt", sinceMs).lt("firstSeenAt", untilMs))
      .paginate({ cursor, numItems: 100 });

    const day1 = emptyIntentCohort();
    const day7 = emptyIntentCohort();
    for (const { userId, firstSeenAt, signupIntent } of page) {
      if (firstSeenAt + DAY_MS > asOfMs) continue;
      const intent = parseSignupIntent(signupIntent) ?? "unknown";
      const matureWeek = firstSeenAt + 7 * DAY_MS <= asOfMs;
      const end = firstSeenAt + (matureWeek ? 7 : 1) * DAY_MS;
      const checkout = await ctx.db.query("checkoutSessionEvents")
        .withIndex("by_user_occurredAt", (q) =>
          q.eq("userId", userId).gte("occurredAt", firstSeenAt).lt("occurredAt", end),
        )
        .first();

      // Include earlier history to exclude renewals. A reconciled success is
      // stamped at discovery. A pending attempt may straddle a cutoff even
      // when another payment was recorded before the reconciliation.
      const successes = ctx.db.query("paymentEvents")
        .withIndex("by_userId_occurredAt", (q) => q.eq("userId", userId).lte("occurredAt", asOfMs))
        .filter((q) => q.and(
          q.eq(q.field("type"), "charge"),
          q.eq(q.field("status"), "succeeded"),
          q.gt(q.field("amount"), 0),
        ));
      let firstPaidAt = Infinity;
      let earliestPending = Infinity;
      for await (const charge of successes) {
        firstPaidAt = Math.min(firstPaidAt, charge.occurredAt);
        if (firstPaidAt < firstSeenAt + DAY_MS) break;
        const marker = await ctx.db.query("paymentReconciliationAttempts")
          .withIndex("by_dodoPaymentId", (q) => q.eq("dodoPaymentId", charge.dodoPaymentId))
          .first();
        if (marker?.action === "terminal_reconciled" && marker.observedStatus === "succeeded"
            && marker.userId === userId && marker.reconciledAt === charge.occurredAt) {
          earliestPending = Math.min(earliestPending, marker.pendingOccurredAt);
          if (earliestPending < firstSeenAt + DAY_MS) break;
        }
      }
      const count = (bucket: ReturnType<typeof emptyIntentCounts>, until: number) => {
        bucket.accounts++;
        if (checkout && checkout.occurredAt < until) bucket.hostedCheckout++;
        if (firstPaidAt < firstSeenAt) return;
        if (firstPaidAt < until) {
          bucket.firstPaid++;
        } else if (earliestPending < until) {
          bucket.paidTimingUnknown++;
        }
      };
      count(day1[intent], firstSeenAt + DAY_MS);
      if (matureWeek) count(day7[intent], end);
    }
    return { day1, day7, isDone, continueCursor };
  },
});
