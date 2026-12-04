/**
 * Sentry tags for the viewer's plan (`plan`, `paid`), so an issue's tag breakdown shows whether paying users hit
 * it. One event processor reads the current plan as each event is sent, so the tags follow sign-in, sign-out and
 * plan expiry. main.ts registers it at boot, ahead of any report queued before Sentry loaded. The module imports
 * nothing, so loading it eagerly costs little and auth-state need not import entitlements, which would merge the
 * two chunks.
 */

export interface SentryPlanTags {
  /**
   * The entitlement `planKey`, `anonymous` when signed out, or `unknown` while auth is loading or before a
   * signed-in snapshot arrives.
   */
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
/** null until auth-state reads a settled session. */
let signedIn: boolean | null = null;

/** `signedIn` is null while auth is still loading. */
export function sentryPlanTags(plan: PlanSnapshot | null, isSignedIn: boolean | null, now: number): SentryPlanTags {
  if (plan !== null) return { plan: plan.planKey, paid: plan.isPaid(now) ? 'yes' : 'no' };
  if (isSignedIn === false) return { plan: 'anonymous', paid: 'no' };
  return { plan: 'unknown', paid: 'unknown' };
}

/** The Sentry event processor that main.ts registers once. */
export function tagEventWithPlan<E extends { tags?: object }>(event: E): E {
  event.tags = { ...event.tags, ...sentryPlanTags(lastPlan, signedIn, Date.now()) };
  return event;
}

/** Called by auth-state each time it reads a settled session. */
export function recordSentryAuth(isSignedIn: boolean): void {
  signedIn = isSignedIn;
}

/** Called by entitlements on every emission (null on reset or sign-out). */
export function recordSentryPlan(plan: PlanSnapshot | null): void {
  lastPlan = plan;
}

/** @internal */
export function _resetSentryPlanTagsForTests(): void {
  lastPlan = null;
  signedIn = null;
}
