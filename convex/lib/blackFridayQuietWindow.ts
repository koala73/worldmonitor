/**
 * Shared Black Friday wave quiet-window check.
 *
 * A Black Friday wave stamps either the `users` row or the waitlist
 * `registrations` row for the same normalized address. Both checkout recovery
 * (24h quiet window on D2) and signup lifecycle emails (48h quiet window)
 * share this exact check.
 */

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

export const LIFECYCLE_BLACK_FRIDAY_QUIET_MS = 48 * 60 * 60 * 1000;

export async function blackFridayStampedSince(
  ctx: QueryCtx | MutationCtx,
  user: Doc<"users"> | null,
  email: string,
  since: number,
): Promise<boolean> {
  const stamps = [
    user?.blackFridayLaunchWaveAssignedAt,
    user?.blackFridayLastDayWaveAssignedAt,
  ];
  const normalized = email.trim().toLowerCase();
  if (normalized) {
    const registration = await ctx.db
      .query("registrations")
      .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", normalized))
      .first();
    stamps.push(
      registration?.blackFridayLaunchWaveAssignedAt,
      registration?.blackFridayLastDayWaveAssignedAt,
    );
  }
  return stamps.some((at) => at !== undefined && at > since);
}
