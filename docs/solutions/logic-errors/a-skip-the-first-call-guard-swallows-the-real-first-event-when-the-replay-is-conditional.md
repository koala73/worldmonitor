---
module: signup-lifecycle
date: 2026-12-12
problem_type: logic_error
component: frontend_stimulus
severity: high
symptoms:
  - "Day-0 trial overlay opens about 46 s after signup, and 46 s after a reload of a fresh account, instead of within seconds"
  - "Treatment accounts Dec 5-11: 2% saw Day-0 within 15 s, 25% never saw it"
  - "waitForActivationPromptDecision returns 'unknown' after 8 s for every fresh account"
root_cause: logic_error
resolution_type: code_fix
related_components: [authentication]
tags: [listener, replay, subscribe, entitlements, pro-activation, day-0, onboarding-prompt, race]
---

# A "skip the first call" guard swallows the real first event when the replay is conditional

## Problem

`ProActivationController.armRetry` (`src/app/pro-activation-controller.ts`) subscribes to `onEntitlementChange` and `onSubscriptionChange` to re-evaluate when account state arrives. Both services replay the current snapshot synchronously on subscribe, but only when that snapshot is non-null. To avoid re-evaluating on that replay, the listeners were wrapped in a guard that dropped the first call.

After a fresh sign-in or any page load, the snapshot is still null, so nothing replays. The first call is the real first entitlement snapshot, about 9 s later, and the guard dropped it. The activation decision then waited for the next auth emission (Clerk token refresh, about 45 s). Day-0 waits 8 s for that decision, got `unknown`, and bailed until that emission.

## Solution

Fixed in PR #12390 (pending at the time of writing). The guard now covers only the synchronous registration window, the same idiom `SoftWallController` already used (`syncEmit`):

```ts
let replaying = true;
const reEvaluate = (): void => {
  if (replaying) return;
  queueMicrotask(() => void this.evaluate());
};
this.retryUnsubscribers.push(onEntitlementChange(reEvaluate));
this.retryUnsubscribers.push(onSubscriptionChange(reEvaluate));
replaying = false;
```

Measured on prod with the chunks patched to match: Day-0 opened 2.7 s after a fresh-account reload, against 46.4 s unpatched.

## Removing the delay exposed two races

The delay had been hiding two races, because every other prompt finished before Day-0 arrived.

- **Prompts on the same signal collide.** The soft-wall Follow toast also waits on the first entitlement snapshot. With the delay gone, Day-0 mounted 0.5 s after the toast at the same z-index and covered its trial button. Day-0 now holds while a soft-wall follow is still resolving (bounded at 30 s, because a stuck intent lives 15 minutes) or its toast is on screen.
- **A deferred prompt must not publish "not coming".** A deferred Day-0 reported `not-due` to its decision barrier. About-you and the mission picker read `not-due` as "Day-0 will not open", so the About-you card opened during the hold and Day-0 then landed on top of it. A Day-0 that has scheduled its own retry now publishes nothing, and those prompts time out to `unknown` and abstain.

## Prevention

- Tests: `tests/pro-activation-controller.test.mts` ("first snapshot after arming") and `tests/dom/d0-lifecycle-overlay-timing.test.mts`.
- When a subscription replays conditionally, skip the replay with a flag set around the subscribe call, never with "ignore the first invocation". Look for `let first = true` wrappers around listener callbacks. `src/services/sign-up-resume.ts` passes `first` through to its handler instead of dropping the call, which is safe.
- When a fix makes a slow signal fast, list everything else that waits on it (`grep` the barrier's `wait` and `get` consumers), and drive the flows where they now arrive together.
