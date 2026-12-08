/**
 * Post-checkout entitlement wait for the checkout-success banner.
 *
 * The buyer lands here straight back from Dodo's HOSTED checkout, so the page
 * is a cold load: Clerk must hydrate, then Convex must authenticate, then the
 * entitlement subscription must deliver. That whole chain is what this state
 * machine is waiting on.
 *
 * WORLDMONITOR-PZ / #6760 shaped the multi-signal wait (change event + poll +
 * deadline re-check + bounded post-timeout grace).
 *
 * WORLDMONITOR-1HT showed two remaining failure modes on that cold return:
 *  1. Auth hydration is deferred behind `requestIdleCallback` (up to 4s) and
 *     swallowed without retry when `initClerk()` throws transiently — stranding
 *     a paying buyer on "Unlocking…" for 30s while `ProBanner` flashes
 *     "Upgrade to Pro". Now the wait drives `ensureAuth()` immediately and
 *     retries with bounded backoff inside the 30s window.
 *  2. When Clerk loads cleanly with no active session in this browser context
 *     (e.g. cookie restriction / cross-profile redirect), no Convex entitlement
 *     subscription can ever start while signed out. Instead of waiting 30s and
 *     only offering "Refresh", the wait settles briefly and transitions to
 *     `sign-in-required` so the buyer gets a direct "Sign in" action while the
 *     grace watcher stays armed for immediate unlock once they sign in.
 *
 * Shape: pure DI module. Entitlement access, auth access, and every timer are
 * injected so the state machine is testable without a DOM, a network, or
 * `checkout.ts`'s browser UI dependency graph.
 *
 * See tests/checkout-entitlement-wait.test.mts.
 */

export type EntitlementWaitState = 'active' | 'sign-in-required' | 'timeout';

export type EntitlementWaitTimeoutReason =
  | 'clerk_load_failed'
  | 'signed_out_after_checkout'
  | 'auth_pending'
  | 'entitlement_unavailable'
  | 'entitlement_free'
  | 'entitlement_pending';

export type EntitlementWaitVerificationStatus = 'idle' | 'pending' | 'ready' | 'unavailable';

export interface EntitlementWaitAuthSnapshot {
  clerkConfigured: boolean;
  clerkReady: boolean;
  authPending: boolean;
  signedIn: boolean;
  clerkHydrationError: { name: string; message: string } | null;
  entitlementLoaded?: boolean;
  entitlementPlanKey?: string | null;
  entitlementVerificationStatus?: EntitlementWaitVerificationStatus;
}

export interface EntitlementWaitTimeoutDiagnostic {
  reason: EntitlementWaitTimeoutReason;
  clerkConfigured: boolean;
  clerkReady: boolean;
  clerkLoadAttempts: number;
  clerkHydrationError: { name: string; message: string } | null;
  authPending: boolean;
  signedIn: boolean;
  entitlementLoaded: boolean;
  entitlementPlanKey: string | null;
  entitlementVerificationStatus: EntitlementWaitVerificationStatus;
}

export function classifyEntitlementTimeoutReason(
  snapshot: EntitlementWaitAuthSnapshot | null,
): EntitlementWaitTimeoutReason {
  if (!snapshot) return 'entitlement_pending';
  if (snapshot.clerkConfigured && !snapshot.clerkReady) {
    return snapshot.clerkHydrationError !== null ? 'clerk_load_failed' : 'auth_pending';
  }
  if (snapshot.clerkConfigured && snapshot.clerkReady && !snapshot.signedIn) {
    return snapshot.authPending ? 'auth_pending' : 'signed_out_after_checkout';
  }
  if (snapshot.entitlementVerificationStatus === 'unavailable') {
    return 'entitlement_unavailable';
  }
  if (snapshot.entitlementLoaded && snapshot.entitlementPlanKey === 'free') {
    return 'entitlement_free';
  }
  return 'entitlement_pending';
}

export interface EntitlementWaitDeps {
  /** Current entitlement verdict. `isEntitled` from `entitlements.ts`. */
  isEntitled: () => boolean;
  /** Subscribe to entitlement transitions. Returns an unsubscribe. */
  onEntitlementChange: (listener: () => void) => () => void;
  setTimeout: (handler: () => void, ms: number) => number;
  clearTimeout: (id: number) => void;
  setInterval: (handler: () => void, ms: number) => number;
  clearInterval: (id: number) => void;
  /**
   * Fired on every settled state change, in order. `timeout` or
   * `sign-in-required` may be followed by `active` when a late activation
   * lands inside the grace window; neither state is ever reported twice.
   */
  onState: (state: EntitlementWaitState, diagnostic?: EntitlementWaitTimeoutDiagnostic) => void;
  /**
   * Fired at most once, when activation cannot complete automatically (either
   * the deadline passes with no entitlement, or Clerk confirms the browser is
   * signed out after checkout). Carries structured non-PII diagnostic context.
   */
  onTimeoutReport: (diagnostic: EntitlementWaitTimeoutDiagnostic) => void;
  /** Optional eager auth loader (e.g. `initClerk`) invoked immediately and retried on failure. */
  ensureAuth?: () => Promise<void>;
  /** Optional auth + entitlement diagnostic reader for sign-in detection and telemetry. */
  getAuthDiagnostic?: () => EntitlementWaitAuthSnapshot;
  /** Optional auth state change subscription so sign-in-required triggers promptly. */
  onAuthChange?: (listener: () => void) => () => void;
  /** Optional terminal callback invoked once when the wait stops (active, grace expiry, or cleanup). */
  onDone?: () => void;
}

export interface EntitlementWaitConfig {
  /** How long to wait before declaring the activation timed out. */
  timeoutMs: number;
  /** How often to re-read `isEntitled()` while waiting. */
  pollMs: number;
  /** How long to keep watching after timeout / sign-in-required for a late activation. */
  lateGraceMs: number;
  /** Optional retry delays (ms) when `ensureAuth()` rejects transiently. */
  clerkRetryDelaysMs?: readonly number[];
  /** Optional settle delay (ms) after clean signed-out detection before surfacing `sign-in-required`. */
  signInRequiredSettleMs?: number;
}

const DEFAULT_CLERK_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];
const DEFAULT_SIGN_IN_REQUIRED_SETTLE_MS = 2_000;

/**
 * Start waiting for the post-checkout entitlement.
 *
 * Returns a cleanup that tears down every watcher. Safe to call twice.
 */
export function startEntitlementWait(
  config: EntitlementWaitConfig,
  deps: EntitlementWaitDeps,
): () => void {
  if (deps.isEntitled()) {
    deps.onState('active');
    deps.onDone?.();
    return () => {};
  }

  let done = false;
  let reportedTimeout = false;
  let phase: 'pending' | 'sign-in-required' | 'timeout' = 'pending';
  let clerkLoadAttempts = 0;
  let unsubscribe: (() => void) | null = null;
  let unsubscribeAuth: (() => void) | null = null;
  let deadlineHandle: number | null = null;
  let pollHandle: number | null = null;
  let graceHandle: number | null = null;
  let clerkRetryHandle: number | null = null;
  let signInSettleHandle: number | null = null;

  const clearSignInSettle = (): void => {
    if (signInSettleHandle !== null) {
      deps.clearTimeout(signInSettleHandle);
      signInSettleHandle = null;
    }
  };

  const stopAll = (): void => {
    if (done) return;
    done = true;
    unsubscribe?.();
    unsubscribe = null;
    unsubscribeAuth?.();
    unsubscribeAuth = null;
    if (deadlineHandle !== null) {
      deps.clearTimeout(deadlineHandle);
      deadlineHandle = null;
    }
    if (pollHandle !== null) {
      deps.clearInterval(pollHandle);
      pollHandle = null;
    }
    if (graceHandle !== null) {
      deps.clearTimeout(graceHandle);
      graceHandle = null;
    }
    if (clerkRetryHandle !== null) {
      deps.clearTimeout(clerkRetryHandle);
      clerkRetryHandle = null;
    }
    clearSignInSettle();
    deps.onDone?.();
  };

  const buildDiagnostic = (
    overrideReason?: EntitlementWaitTimeoutReason,
  ): EntitlementWaitTimeoutDiagnostic => {
    const snap = deps.getAuthDiagnostic?.() ?? null;
    return {
      reason: overrideReason ?? classifyEntitlementTimeoutReason(snap),
      clerkConfigured: snap?.clerkConfigured ?? false,
      clerkReady: snap?.clerkReady ?? false,
      clerkLoadAttempts,
      clerkHydrationError: snap?.clerkHydrationError ?? null,
      authPending: snap?.authPending ?? false,
      signedIn: snap?.signedIn ?? false,
      entitlementLoaded: snap?.entitlementLoaded ?? false,
      entitlementPlanKey: snap?.entitlementPlanKey ?? null,
      entitlementVerificationStatus: snap?.entitlementVerificationStatus ?? 'pending',
    };
  };

  const startGraceWindow = (): void => {
    if (graceHandle !== null || done) return;
    graceHandle = deps.setTimeout(() => {
      graceHandle = null;
      stopAll();
    }, config.lateGraceMs);
  };

  const reportTimeoutOnce = (diagnostic: EntitlementWaitTimeoutDiagnostic): void => {
    if (reportedTimeout) return;
    reportedTimeout = true;
    deps.onTimeoutReport(diagnostic);
  };

  /** Settle on `active` if the entitlement is present. Returns whether it settled. */
  const settleIfEntitled = (): boolean => {
    if (done) return false;
    if (!deps.isEntitled()) return false;
    stopAll();
    deps.onState('active');
    return true;
  };

  const isCleanlySignedOut = (snap: EntitlementWaitAuthSnapshot | null): boolean =>
    Boolean(snap && snap.clerkConfigured && snap.clerkReady && !snap.authPending && !snap.signedIn);

  const transitionToSignInRequired = (): void => {
    if (done || (phase !== 'pending' && phase !== 'timeout')) return;
    if (settleIfEntitled()) return;
    clearSignInSettle();
    if (deadlineHandle !== null) {
      deps.clearTimeout(deadlineHandle);
      deadlineHandle = null;
    }
    phase = 'sign-in-required';
    const diagnostic = buildDiagnostic('signed_out_after_checkout');
    deps.onState('sign-in-required', diagnostic);
    reportTimeoutOnce(diagnostic);
    startGraceWindow();
  };

  const signInSettleMs = config.signInRequiredSettleMs ?? DEFAULT_SIGN_IN_REQUIRED_SETTLE_MS;

  const evaluateAuthState = (): void => {
    if (done || (phase !== 'pending' && phase !== 'timeout')) return;
    if (settleIfEntitled()) return;
    const snap = deps.getAuthDiagnostic?.() ?? null;
    if (!isCleanlySignedOut(snap)) {
      clearSignInSettle();
      return;
    }
    if (signInSettleHandle !== null) return;
    if (signInSettleMs <= 0) {
      transitionToSignInRequired();
      return;
    }
    signInSettleHandle = deps.setTimeout(() => {
      signInSettleHandle = null;
      if (done || (phase !== 'pending' && phase !== 'timeout')) return;
      if (settleIfEntitled()) return;
      if (!isCleanlySignedOut(deps.getAuthDiagnostic?.() ?? null)) return;
      transitionToSignInRequired();
    }, signInSettleMs);
  };

  deadlineHandle = deps.setTimeout(() => {
    deadlineHandle = null;
    // Re-check BEFORE announcing a failure. The production data says the
    // entitlement is frequently already active at this exact moment.
    if (settleIfEntitled()) return;
    if (done || phase !== 'pending') return;
    clearSignInSettle();
    if (isCleanlySignedOut(deps.getAuthDiagnostic?.() ?? null)) {
      transitionToSignInRequired();
      return;
    }
    phase = 'timeout';
    const diagnostic = buildDiagnostic();
    deps.onState('timeout', diagnostic);
    reportTimeoutOnce(diagnostic);
    // Keep watching. The banner stays on screen either way, so a late
    // activation should still be able to correct it.
    startGraceWindow();
  }, config.timeoutMs);

  pollHandle = deps.setInterval(() => {
    if (settleIfEntitled()) return;
    evaluateAuthState();
  }, config.pollMs);

  unsubscribe = deps.onEntitlementChange(() => {
    settleIfEntitled();
  });

  if (deps.onAuthChange) {
    unsubscribeAuth = deps.onAuthChange(() => {
      if (done) return;
      if (settleIfEntitled()) return;
      evaluateAuthState();
    });
  }

  if (deps.ensureAuth) {
    const retryDelays = config.clerkRetryDelaysMs ?? DEFAULT_CLERK_RETRY_DELAYS_MS;
    const scheduleNextRetry = (retryIndex: number): void => {
      if (done) return;
      if (retryIndex < retryDelays.length) {
        const delayMs = retryDelays[retryIndex]!;
        clerkRetryHandle = deps.setTimeout(() => {
          clerkRetryHandle = null;
          runEnsureAuth(retryIndex + 1);
        }, delayMs);
      }
    };
    const runEnsureAuth = (retryIndex: number): void => {
      if (done) return;
      const snap = deps.getAuthDiagnostic?.() ?? null;
      if (snap && (!snap.clerkConfigured || snap.clerkReady)) {
        evaluateAuthState();
        return;
      }
      clerkLoadAttempts += 1;
      let attempt: Promise<void>;
      try {
        attempt = Promise.resolve(deps.ensureAuth!());
      } catch {
        scheduleNextRetry(retryIndex);
        return;
      }
      void attempt.then(
        () => {
          if (done) return;
          if (settleIfEntitled()) return;
          evaluateAuthState();
        },
        () => {
          scheduleNextRetry(retryIndex);
        },
      );
    };
    runEnsureAuth(0);
  } else {
    evaluateAuthState();
  }

  return stopAll;
}
