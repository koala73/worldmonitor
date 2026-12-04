/**
 * Sentry tags for the viewer's plan (`plan`, `paid`), so an issue's tag breakdown shows whether paying users hit
 * it. One event processor reads the current plan as each event is sent, so the tags follow sign-in, sign-out and
 * plan expiry without queueing a call per change. It is its own module so auth-state does not import
 * entitlements, which would merge the two chunks.
 */
import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import { getCurrentClerkUser } from './clerk';

export interface SentryPlanTags {
  /** The entitlement `planKey`, `anonymous` when signed out, or `unknown` before a signed-in snapshot arrives. */
  plan: string;
  /** `yes` for an active paid plan (the `isEntitled()` rule), evaluated when the event is sent. */
  paid: 'yes' | 'no' | 'unknown';
}

/** The last entitlement snapshot; entitlements supplies the paid rule so it lives in one place. */
export interface PlanSnapshot {
  planKey: string;
  isPaid: (now: number) => boolean;
}

let lastPlan: PlanSnapshot | null = null;
let installed = false;

export function sentryPlanTags(plan: PlanSnapshot | null, signedIn: boolean, now: number): SentryPlanTags {
  if (plan !== null) return { plan: plan.planKey, paid: plan.isPaid(now) ? 'yes' : 'no' };
  return signedIn ? { plan: 'unknown', paid: 'unknown' } : { plan: 'anonymous', paid: 'no' };
}

/** Installs the event processor once; later calls do nothing. */
export function tagSentryPlan(): void {
  if (installed) return;
  installed = true;
  enqueueSentryCall((s) => s.addEventProcessor((event) => {
    event.tags = { ...event.tags, ...sentryPlanTags(lastPlan, getCurrentClerkUser() !== null, Date.now()) };
    return event;
  }));
}

/** Called by entitlements on every emission (null on reset or sign-out). */
export function recordSentryPlan(plan: PlanSnapshot | null): void {
  lastPlan = plan;
  tagSentryPlan();
}

/** @internal */
export function _resetSentryPlanTagsForTests(): void {
  lastPlan = null;
  installed = false;
}
