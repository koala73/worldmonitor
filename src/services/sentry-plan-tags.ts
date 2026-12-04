/**
 * Sentry tags for the viewer's plan (`plan`, `paid`), so an issue's tag breakdown shows whether paying users hit
 * it. Entitlements records each snapshot here and auth-state re-tags on sign-in and sign-out. It is its own module
 * so auth-state does not import entitlements, which would merge the two chunks.
 */
import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import { getCurrentClerkUser } from './clerk';

export interface SentryPlanTags {
  /** The entitlement `planKey`, `anonymous` when signed out, or `unknown` before a signed-in snapshot arrives. */
  plan: string;
  /** `yes` for an active paid plan (the `isEntitled()` rule). */
  paid: 'yes' | 'no' | 'unknown';
}

/** The last entitlement snapshot, reduced to what the tags need; `paid` is decided by entitlements. */
export interface PlanSnapshot {
  planKey: string;
  paid: boolean;
}

let lastPlan: PlanSnapshot | null = null;

export function sentryPlanTags(plan: PlanSnapshot | null, signedIn: boolean): SentryPlanTags {
  if (plan !== null) return { plan: plan.planKey, paid: plan.paid ? 'yes' : 'no' };
  return signedIn ? { plan: 'unknown', paid: 'unknown' } : { plan: 'anonymous', paid: 'no' };
}

/** Tags every later Sentry event with the current plan. */
export function tagSentryPlan(): void {
  const tags = sentryPlanTags(lastPlan, getCurrentClerkUser() !== null);
  enqueueSentryCall((s) => s.setTags({ ...tags }));
}

/** Called by entitlements on every emission (null on reset or sign-out). */
export function recordSentryPlan(plan: PlanSnapshot | null): void {
  lastPlan = plan;
  tagSentryPlan();
}
