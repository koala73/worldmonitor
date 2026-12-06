import type { MutationCtx } from "../_generated/server";

export function normalizeVerifiedEmail(email: string | undefined | null): string | undefined {
  const normalized = email?.trim().toLowerCase() ?? "";
  return normalized.includes("@") ? normalized : undefined;
}

/**
 * Resolves whether an authenticated user's email is verified, falling back to
 * a matching webhook-verified stamp on `lifecycleEnrollments` only when the
 * JWT omits the `email_verified` claim (`undefined`). An explicit `false`
 * claim always fails closed.
 */
export function isIdentityEmailVerifiedWithFallback(
  identity: { email?: unknown; emailVerified?: unknown },
  enrollment: { emailVerifiedAt?: number; verifiedEmail?: string } | null,
): boolean {
  if (identity.emailVerified === true) return true;
  if (identity.emailVerified === false) return false;
  if (!enrollment || enrollment.emailVerifiedAt === undefined || !enrollment.verifiedEmail) {
    return false;
  }
  const normalized = normalizeVerifiedEmail(
    typeof identity.email === "string" ? identity.email : undefined,
  );
  return normalized !== undefined && enrollment.verifiedEmail === normalized;
}

/**
 * Keeps `lifecycleEnrollments.emailVerifiedAt` and `verifiedEmail` aligned with
 * Clerk's live `identity.email` / `identity.emailVerified` state while staying
 * strictly read-only when already synchronized (preserving steady-state OCC
 * write-avoidance on `users:ensureRecord`).
 *
 * When `emailVerified` is `undefined` (for example, a JWT template that omits
 * `email_verified`), preserves any existing webhook-verified stamp as long as
 * the normalized email still matches, while failing closed if the email
 * changed to a different address.
 */
export async function syncLifecycleEmailVerification(
  ctx: MutationCtx,
  args: {
    userId: string;
    email: string | undefined | null;
    emailVerified: boolean | undefined;
    now: number;
  },
): Promise<void> {
  const existing = await ctx.db
    .query("lifecycleEnrollments")
    .withIndex("by_userId", (q) => q.eq("userId", args.userId))
    .first();
  if (!existing) return;

  const normalized = normalizeVerifiedEmail(args.email);
  if (args.emailVerified === true && normalized) {
    if (existing.emailVerifiedAt !== undefined && existing.verifiedEmail === normalized) {
      return;
    }
    await ctx.db.patch(existing._id, {
      emailVerifiedAt: args.now,
      verifiedEmail: normalized,
    });
    return;
  }

  if (args.emailVerified === undefined) {
    if (
      existing.emailVerifiedAt !== undefined &&
      normalized &&
      existing.verifiedEmail &&
      existing.verifiedEmail !== normalized
    ) {
      await ctx.db.patch(existing._id, {
        emailVerifiedAt: undefined,
        verifiedEmail: undefined,
      });
    }
    return;
  }

  // Explicit `emailVerified === false` (or `true` with no valid email): clear
  // any existing verification stamp so lifecycle emails cannot send to an
  // unverified address.
  if (existing.emailVerifiedAt !== undefined) {
    await ctx.db.patch(existing._id, {
      emailVerifiedAt: undefined,
      verifiedEmail: undefined,
    });
  }
}
