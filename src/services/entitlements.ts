/**
 * Frontend entitlement service with reactive ConvexClient subscription.
 *
 * Uses the shared ConvexClient singleton from convex-client.ts to avoid
 * duplicate WebSocket connections. Subscribes to real-time entitlement
 * updates via Convex WebSocket. Falls back gracefully when VITE_CONVEX_URL
 * is not configured or ConvexClient is unavailable.
 */

import {
  getConvexClient,
  getConvexApi,
  waitForConvexAuth,
  waitForConvexAuthForUser,
} from './convex-client';
import { recordSentryPlan } from './sentry-plan-tags';
import { getCurrentClerkUser } from './clerk';
import { hasAccountEmbedAccess } from '../../shared/embed-access';
import { hasTabFocus } from '../../shared/tab-focus-access';
import { hasTravelRiskAssessment } from '../../shared/travel-risk-access';

export interface EntitlementState {
  planKey: string;
  features: {
    tier: number;
    historyDays?: number;
    apiAccess: boolean;
    apiRateLimit: number;
    planLimits?: {
      apiRequestsPerDay: number | null;
      apiBurstRequestsPerMinute: number | null;
      /** `"shared-api-budget"` = no separate MCP allowance; MCP calls charge
       *  `apiRequestsPerDay`. Mirrors `PlanLimits` in convex/config/productCatalog.ts. */
      mcpCallsPerDay: number | null | "shared-api-budget";
      mcpBurstRequestsPerMinute: number | null;
      dashboardAiCallsPerDay?: number | null;
    };
    maxDashboards: number;
    prioritySupport: boolean;
    exportFormats: string[];
    /**
     * Pro MCP access (plan 2026-05-10-001). Undefined on legacy entitlement
     * snapshots that pre-date the catalog field. `hasFeature('mcpAccess')`
     * coerces undefined → false via Boolean(), so the settings tab
     * fails-closed for unrefreshed Pro users (they'll see it appear once
     * Dodo's next webhook repopulates the field).
     */
    mcpAccess?: boolean;
    /**
     * Data-export entitlement (plan 2026-07-25-001). This controls the locked
     * state while `exportFormats` controls which CSV/JSON/PDF actions the
     * unlocked menu exposes; `tier` cannot discriminate because Pro Business
     * shares tier 1 with Pro.
     * Undefined on legacy snapshots: the export gate treats undefined on a
     * `tier >= 2` snapshot as entitled (permanent fail-open) so a stale row
     * never locks a paying customer out of their own data.
     */
    dataExport?: boolean;
    /**
     * Partner-embed key issuance (`wme_…`). Deliberately separate from
     * `apiAccess`: both Pro tiers sell embedding without REST access, so
     * gating the Embeds tab on `apiAccess` would hide it from most of the
     * customers who bought it. Undefined on snapshots older than the catalog
     * field; the account gate also accepts a verified Clerk PRO role while the
     * Convex snapshot hydrates.
     */
    embedAccess?: boolean;
    /**
     * Desktop-key issuance (plan 2026-10-25-001): Pro and Pro Business may
     * hold `maxDesktopKeys` desktop keys. The Convex read path merges the
     * catalog, so both are present on current snapshots; read them through
     * `hasDesktopKeyAccess` (shared/desktop-key-access.js), which is
     * fail-closed on `undefined`.
     */
    desktopKeyAccess?: boolean;
    maxDesktopKeys?: number;
    /**
     * Dashboard focus (#10453): Pro Business, API Business and Enterprise.
     * Read it through `hasTabFocusForAccount`, which is fail-closed on
     * `undefined`. A teammate on an API Business seat holds a Pro snapshot;
     * whether they may share a focused team dashboard comes from the server
     * (`team.focus` on the team dashboard list), not from this field.
     */
    tabFocus?: boolean;
    /**
     * Travel risk assessment drafts (#10451): Pro Business, API Business and
     * Enterprise. Read it through `hasTravelRiskAssessmentForAccount`, which
     * is fail-closed on `undefined`. The MCP tool enforces it on the server.
     */
    travelRiskAssessment?: boolean;
    alertMaxCountries?: number;
    alertChannels?: readonly string[];
    alertSensitivities?: readonly string[];
    alertDigestModes?: readonly string[];
    aiDigestAccess?: boolean;
    allowUnscopedDigest?: boolean;
  };
  validUntil: number;
  telegramReconnectRequired?: boolean;
  emailReconnectRequired?: boolean;
  digestTrialStartedAt?: number;
  digestTrialEndsAt?: number;
  /** The trial switched the user's real-time alert rule to the digest until it ends. */
  digestTrialPausedRealtime?: boolean;
}

/**
 * Account-scoped progress for resolving the current entitlement snapshot.
 *
 * `currentState === null` alone is ambiguous: it can mean that a signed-in
 * account is still moving through the bounded Clerk/Convex auth retries, or
 * that the handoff reached a terminal failure. Keep that distinction explicit
 * so billing UI never converts an in-flight retry into a failure message.
 */
export type EntitlementVerificationStatus =
  | 'idle'
  | 'pending'
  | 'ready'
  | 'unavailable';

// Module-level state
let currentState: EntitlementState | null = null;
const listeners = new Set<(state: EntitlementState | null) => void>();
let verificationStatus: EntitlementVerificationStatus = 'idle';
const verificationListeners = new Set<(status: EntitlementVerificationStatus) => void>();
let initialized = false;
let unsubscribeFn: (() => void) | null = null;
let subscriptionGeneration = 0;

function setEntitlementVerificationStatus(status: EntitlementVerificationStatus): void {
  if (verificationStatus === status) return;
  verificationStatus = status;
  for (const cb of verificationListeners) {
    try {
      cb(status);
    } catch (err) {
      console.warn('[entitlements] verification listener threw; continuing fan-out:', err);
    }
  }
}

export function beginEntitlementVerification(): void {
  setEntitlementVerificationStatus('pending');
}

export function markEntitlementVerificationUnavailable(): void {
  if (currentState === null) setEntitlementVerificationStatus('unavailable');
}

export function resetEntitlementVerification(): void {
  setEntitlementVerificationStatus('idle');
}

/**
 * Fan a new snapshot out to every subscriber, isolating failures.
 *
 * One listener must not block the rest: subscribers are independent UI
 * surfaces, and an unguarded loop silently stops updating every listener
 * registered after the one that threw — a failure with no error path, since
 * the survivors just quietly hold their last verdict. Both emission sites
 * (the Convex watch below and `resetEntitlementState`) route through here so
 * they cannot drift apart on that guarantee.
 */
function notifyListeners(state: EntitlementState | null): void {
  recordSentryPlan(state && { planKey: state.planKey, isPaid: (now) => isEntitlementActive(state, now) });
  for (const cb of listeners) {
    try {
      cb(state);
    } catch (err) {
      console.warn('[entitlements] listener threw; continuing fan-out:', err);
    }
  }
}

/**
 * Initialize the entitlement subscription for the authenticated user.
 * Idempotent — calling multiple times is a no-op after the first.
 * Failures are logged but never thrown (dashboard must not break).
 */
export async function initEntitlementSubscription(
  _userId?: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const generation = subscriptionGeneration;
  const isExpectedAccount = (): boolean => (
    generation === subscriptionGeneration
    && isCurrent() && (_userId === undefined || getCurrentClerkUser()?.id === _userId)
  );
  if (initialized || !isExpectedAccount()) return;
  if (currentState === null) beginEntitlementVerification();

  try {
    // Start the API chunk now so it loads alongside the client chunk instead
    // of after it: this subscription gates Pro panels on every signed-in boot.
    // A failed load is reported below, where it is awaited.
    const apiLoad = getConvexApi();
    apiLoad.catch(() => {});
    const client = await getConvexClient();
    if (!client) {
      console.log('[entitlements] No VITE_CONVEX_URL — skipping Convex subscription');
      if (isExpectedAccount()) markEntitlementVerificationUnavailable();
      return;
    }

    const api = await apiLoad;
    if (!api) {
      console.log('[entitlements] Could not load Convex API — skipping subscription');
      if (isExpectedAccount()) markEntitlementVerificationUnavailable();
      return;
    }

    // Wait for Convex to confirm auth before subscribing. Otherwise the first
    // getEntitlementsForUser snapshot runs unauthenticated and returns
    // FREE_TIER_DEFAULTS, which can race with the post-payment panel gating
    // decision (the UI renders as free before the auth-ready pro snapshot
    // arrives). Unauthenticated visitors time out after 10s and we skip the
    // subscription entirely — they don't need entitlement updates.
    const authed = _userId
      ? await waitForConvexAuthForUser(_userId, 10_000)
      : await waitForConvexAuth(10_000);
    if (!authed) {
      console.log('[entitlements] Convex auth not established — skipping subscription');
      if (isExpectedAccount()) markEntitlementVerificationUnavailable();
      return;
    }
    // Another initializer can attach while this one awaits authentication.
    if (initialized || !isExpectedAccount()) return;

    const watch = client.onUpdate(
      api.entitlements.getEntitlementsForUser,
      {},
      (result: EntitlementState | null) => {
        if (!isExpectedAccount()) return;
        currentState = result;
        setEntitlementVerificationStatus('ready');
        notifyListeners(result);
      },
      (err: Error) => {
        if (!isExpectedAccount()) return;
        console.warn('[entitlements] Subscription query error:', err.message);
        markEntitlementVerificationUnavailable();
      },
    );

    // onUpdate may synchronously notify a consumer that tears us down.
    if (!isExpectedAccount()) {
      watch.unsubscribe();
      return;
    }
    unsubscribeFn = watch.unsubscribe;
    initialized = true;
  } catch (err) {
    console.error('[entitlements] Failed to initialize Convex subscription:', err);
    if (isExpectedAccount()) markEntitlementVerificationUnavailable();
    // Do not rethrow — entitlement service failure must not break the dashboard
  }
}

/**
 * Retire the entitlement transport and pending initialization; retain listeners.
 * Resets initialized so a new subscription can start. Verification is owned
 * by the caller: account handoffs stay pending; final teardown marks unavailable.
 * Does NOT null currentState — preserves the last known state across
 * destroy/reinit cycles (e.g. WebSocket reconnects) so paying users don't
 * see locked panels during backoff. Call resetEntitlementState() on sign-out.
 */
export function destroyEntitlementSubscription(): void {
  // Retire pending initialization and queued callbacks, including same-account rebinds.
  subscriptionGeneration += 1;
  if (unsubscribeFn) {
    unsubscribeFn();
    unsubscribeFn = null;
  }
  // Keep listeners intact — PanelLayout registers them once and expects them
  // to survive auth transitions. Only the Convex transport is torn down.
  initialized = false;
}

/**
 * Explicitly nulls currentState. Call on sign-out to prevent the previous
 * user's entitlements from leaking into a subsequent session.
 * Distinct from destroyEntitlementSubscription() which preserves state for reconnects.
 *
 * Notifies listeners with `null` so UI that subscribed via onEntitlementChange
 * (e.g. Pro banner #5728) re-evaluates immediately. Without this, a sign-out
 * that only cleared state left free-tier surfaces stuck on the previous
 * account's premium snapshot until the next real Convex update.
 */
export function resetEntitlementState(): void {
  currentState = null;
  notifyListeners(null);
}

/**
 * Register a callback for entitlement changes.
 * If entitlement state is already available, the callback fires immediately.
 * Returns an unsubscribe function.
 */
export function onEntitlementChange(
  cb: (state: EntitlementState | null) => void,
): () => void {
  listeners.add(cb);

  // Late subscribers get the current value immediately
  if (currentState !== null) {
    cb(currentState);
  }

  return () => {
    listeners.delete(cb);
  };
}

/**
 * Register a callback for entitlement-verification progress.
 * The current status is replayed immediately so late UI subscribers cannot
 * recreate a local timeout with a different lifecycle.
 */
export function onEntitlementVerificationChange(
  cb: (status: EntitlementVerificationStatus) => void,
): () => void {
  verificationListeners.add(cb);
  cb(verificationStatus);
  return () => {
    verificationListeners.delete(cb);
  };
}

export function getEntitlementVerificationStatus(): EntitlementVerificationStatus {
  return verificationStatus;
}

/**
 * Returns the current entitlement state, or null if not yet loaded.
 */
export function getEntitlementState(): EntitlementState | null {
  return currentState;
}

/**
 * Check whether a specific feature flag is truthy in the current entitlement state.
 */
export function hasFeature(flag: keyof EntitlementState['features']): boolean {
  if (currentState === null) return false;
  return Boolean(currentState.features[flag]);
}

/**
 * Check the account-level embed grant from both verified auth authorities.
 * Clerk's current PRO role must not wait for the Convex snapshot to hydrate.
 */
export function hasEmbedAccessForAccount(role: 'free' | 'pro' | undefined): boolean {
  return hasAccountEmbedAccess(role, currentState, Date.now());
}

/**
 * Whether the signed-in account may focus its own dashboard tabs (#10453).
 * A personal tab's focus filters data the plan already receives, so this is a
 * presentation gate; the shared-dashboard gate is enforced in Convex.
 */
export function hasTabFocusForAccount(): boolean {
  return hasTabFocus(currentState, Date.now());
}

/**
 * Whether the signed-in account holds the travel risk assessment grant
 * (#10451). A presentation gate for the focus bar's "Draft assessment"; the
 * MCP tool refuses an account without it on the server.
 */
export function hasTravelRiskAssessmentForAccount(): boolean {
  return hasTravelRiskAssessment(currentState, Date.now());
}

/**
 * Check whether the user's tier meets or exceeds the given minimum.
 */
export function hasTier(minTier: number): boolean {
  if (currentState === null) return false;
  return currentState.features.tier >= minTier;
}

/**
 * The "is this a paying user" predicate, over an injected snapshot and clock.
 *
 * Split out of `isEntitled()` so tests can evaluate the REAL rule against a
 * snapshot they control — `currentState` is module-private and has no setter,
 * so the alternative is re-implementing these three conditions in a mock,
 * where they silently drift the moment this rule changes (#5632).
 * @internal Only intended to be called by `isEntitled()` and test seams.
 */
export function isEntitlementActive(
  state: EntitlementState | null,
  now: number,
): boolean {
  return state !== null && state.planKey !== 'free' && state.validUntil >= now;
}

/**
 * Simple "is this a paying user" check.
 * Returns true if entitlement data exists, plan is not free, and hasn't expired.
 */
export function isEntitled(): boolean {
  return isEntitlementActive(currentState, Date.now());
}

/**
 * Decides whether to reload the page when an entitlement snapshot arrives.
 *
 * Rules:
 *   - First snapshot ever (last === null): never reload. A legacy-pro user
 *     whose first snapshot is already `true` must not trigger a reload loop
 *     on every page load.
 *   - Free → pro transition (last === false, next === true): reload. This is
 *     the post-payment activation case — panels rendered against free-tier
 *     gating need to re-render to pick up the new entitlement.
 *   - Everything else (free→free, pro→pro, pro→free): no reload.
 */
export function shouldReloadOnEntitlementChange(
  last: boolean | null,
  next: boolean,
): boolean {
  return last === false && next === true;
}
