import type { MutationCtx } from "../_generated/server";

export function normalizeVerifiedEmail(email: string | undefined | null): string | undefined {
  const normalized = email?.trim().toLowerCase() ?? "";
  return normalized.includes("@") ? normalized : undefined;
}

/**
 * Keeps `lifecycleEnrollments.emailVerifiedAt` and `verifiedEmail` aligned with
 * Clerk's live `identity.email` / `identity.emailVerified` state while staying
 * strictly read-only when already synchronized (preserving steady-state OCC
 * write-avoidance on `users:ensureRecord`).
 */
export async function syncLifecycleEmailVerification(
  ctx: MutationCtx,
  args: {
    userId: string;
    email: string | undefined | null;
    emailVerified: boolean;
    now: number;
  },
): Promise<void> {
  const existing = await ctx.db
    .query("lifecycleEnrollments")
    .withIndex("by_userId", (q) => q.eq("userId", args.userId))
    .first();
  if (!existing) return;

  const normalized = normalizeVerifiedEmail(args.email);
  if (args.emailVerified && normalized) {
    if (existing.emailVerifiedAt !== undefined && existing.verifiedEmail === normalized) {
      return;
    }
    await ctx.db.patch(existing._id, {
      emailVerifiedAt: args.now,
      verifiedEmail: normalized,
    });
    return;
  }

  // If the account's email changed to an unverified or empty address, clear the
  // old address's verification stamp so lifecycle emails cannot send to an
  // unverified address.
  if (
    existing.emailVerifiedAt !== undefined &&
    (!normalized || existing.verifiedEmail !== normalized)
  ) {
    await ctx.db.patch(existing._id, {
      emailVerifiedAt: undefined,
      verifiedEmail: undefined,
    });
  }
}
