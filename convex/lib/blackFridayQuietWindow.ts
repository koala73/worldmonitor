import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

export const LIFECYCLE_BLACK_FRIDAY_QUIET_MS = 48 * 60 * 60 * 1000;

export async function blackFridayStampedSince(
  ctx: QueryCtx | MutationCtx,
  user: Doc<"users"> | null,
  email: string,
  since: number,
): Promise<boolean> {
  if (
    (user?.blackFridayLaunchWaveAssignedAt !== undefined &&
      user.blackFridayLaunchWaveAssignedAt > since) ||
    (user?.blackFridayLastDayWaveAssignedAt !== undefined &&
      user.blackFridayLastDayWaveAssignedAt > since)
  ) {
    return true;
  }
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  const registration = await ctx.db
    .query("registrations")
    .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", normalized))
    .first();
  return (
    (registration?.blackFridayLaunchWaveAssignedAt !== undefined &&
      registration.blackFridayLaunchWaveAssignedAt > since) ||
    (registration?.blackFridayLastDayWaveAssignedAt !== undefined &&
      registration.blackFridayLastDayWaveAssignedAt > since)
  );
}
