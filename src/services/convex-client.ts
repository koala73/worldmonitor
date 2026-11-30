/**
 * Shared ConvexClient singleton for frontend services.
 *
 * Both the entitlement subscription and the checkout service need a
 * ConvexClient instance. This module provides a single lazy-loaded
 * client to avoid duplicate WebSocket connections.
 *
 * The client and API reference are loaded via dynamic import so they
 * don't impact the initial bundle size.
 */

import type { ConvexClient } from 'convex/browser';
import { getClerkToken, clearClerkTokenCache, getCurrentClerkUser } from './clerk';
import { clearAgentRef, loadAgentRef } from '../../shared/agent-client-source';
import { agentRefStorage } from '@/services/agent-ref';
import { UI_LANGUAGE_SET } from '../../shared/ui-languages';
import { readExplicitLanguage } from '@/utils/i18n-url';
import { safeStorageGet } from '@/utils/safe-storage';

// Use typeof to get the exact generated API type without importing statically
type ConvexApi = typeof import('../../convex/_generated/api').api;
type ConvexClientFactory = (url: string) => ConvexClient | Promise<ConvexClient>;

let client: ConvexClient | null = null;
let clientInitPromise: Promise<ConvexClient | null> | null = null;
let clientFactoryForTests: ConvexClientFactory | null = null;
let apiRef: ConvexApi | null = null;

interface ConvexAuthBarrier {
  generation: number;
  userId: string | null;
  promise: Promise<boolean>;
  settle: (ready: boolean) => void;
  /** 'failed' once settled false; a current failed barrier is terminal for its SDK config. */
  readonly state: 'pending' | 'ready' | 'failed';
}

let authGeneration = 0;
let authBarrier: ConvexAuthBarrier | null = null;
let authRebindRequestGeneration = 0;
let forceSignedOutAuth = false;

const AUTH_REBIND_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 30_000] as const;

// Same-user recovery after a terminal auth failure (Sentry WORLDMONITOR-1CP).
// The Convex SDK stops refetching once a token fetch or reauth fails, and the
// identity handoff only rebinds when the Clerk user changes. Without this, one
// transient `null` token left the whole session unauthenticated on Convex.
// Each reinstall opens a cooldown from this list (the last entry repeats), and
// the failure callback retries on its own only while proactive attempts remain.
const SAME_USER_RECOVERY_DELAYS_MS = [1_000, 5_000, 15_000, 30_000] as const;
const SAME_USER_RECOVERY_PROACTIVE_ATTEMPTS = SAME_USER_RECOVERY_DELAYS_MS.length;
let recoveryGeneration = 0;
let recoveryUserId: string | null = null;
let recoveryAttempts = 0;
let recoveryCoolingDown = false;
let recoveryInFlight: Promise<ConvexAuthBarrier | null> | null = null;
// In-flight identity handoffs, by the Clerk user each one rebinds. Only a
// handoff for the SAME user owns that user's rebind loop; an older account's
// handoff still sleeping between retries must not suppress a newer user's
// recovery (PR #10271 review).
const watchHandoffsByUser = new Map<string, number>();
const handoffInFlightFor = (userId: string): boolean => (watchHandoffsByUser.get(userId) ?? 0) > 0;

// Per-Clerk-userId trigger for users:ensureRecord. The boolean flag is
// per-app-lifetime; the userId guard is per-user. Sign-out clears the
// userId so a different user signing in re-fires. Same-user repeat
// auth-ready (token refresh, hot reload after WS reconnect) is a no-op.
let lastEnsuredUserId: string | null = null;
let ensureRecordInFlight = false;
const ensureRecordWaiters = new Map<string, Array<(ok: boolean) => void>>();

function notifyEnsureRecordWaiters(userId: string, ok: boolean): void {
  const list = ensureRecordWaiters.get(userId);
  if (!list) return;
  ensureRecordWaiters.delete(userId);
  for (const resolve of list) resolve(ok);
}

function settleAllEnsureRecordWaiters(ok: boolean): void {
  for (const [id, list] of ensureRecordWaiters.entries()) {
    ensureRecordWaiters.delete(id);
    for (const resolve of list) resolve(ok);
  }
}

export function waitForUserRecordEnsured(userId: string, timeoutMs = 5_000): Promise<boolean> {
  if (lastEnsuredUserId === userId) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const list = ensureRecordWaiters.get(userId);
      if (list) {
        const next = list.filter((fn) => fn !== finish);
        if (next.length > 0) ensureRecordWaiters.set(userId, next);
        else ensureRecordWaiters.delete(userId);
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const list = ensureRecordWaiters.get(userId) ?? [];
    list.push(finish);
    ensureRecordWaiters.set(userId, list);
  });
}

/**
 * Returns the shared ConvexClient instance, creating it on first call.
 * Returns null if VITE_CONVEX_URL is not configured.
 */
function createAuthBarrier(
  generation: number,
  userId: string | null,
): ConvexAuthBarrier {
  let state: ConvexAuthBarrier['state'] = 'pending';
  let resolvePromise: (ready: boolean) => void = () => {};
  const promise = new Promise<boolean>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    generation,
    userId,
    promise,
    get state() {
      return state;
    },
    settle: (ready) => {
      if (state !== 'pending') return;
      state = ready ? 'ready' : 'failed';
      resolvePromise(ready);
    },
  };
}

/**
 * Install a fresh Convex auth configuration and return the barrier owned by
 * that exact configuration. Replacing the config pauses the SDK WebSocket
 * while it fetches a token and waits for the server's auth transition.
 */
function installConvexAuth(
  c: ConvexClient,
  userId = getCurrentClerkUser()?.id ?? null,
): ConvexAuthBarrier {
  // Release any waiter owned by the superseded identity immediately. Its
  // callback is generation-guarded below and can never settle this new barrier.
  authBarrier?.settle(false);
  const generation = ++authGeneration;
  const barrier = createAuthBarrier(generation, userId);
  authBarrier = barrier;

  c.setAuth(
    async ({ forceRefreshToken }: { forceRefreshToken?: boolean } = {}) => {
      if (forceRefreshToken) {
        clearClerkTokenCache();
      }
      return getClerkToken();
    },
    (isAuthenticated: boolean) => {
      // setAuth configs can overlap during a rapid A -> B -> C switch. A late
      // server response from A/B belongs only to its captured generation.
      if (
        generation !== authGeneration ||
        authBarrier !== barrier
      ) {
        return;
      }

      if (isAuthenticated) {
        barrier.settle(true);
        if (userId !== null && recoveryUserId === userId) recoveryAttempts = 0;
        // Fire-and-forget: capture locale/timezone/country for this user.
        // Failure must not break the auth path. See callEnsureRecord docstring.
        void callEnsureRecord(c);
      } else {
        // Auth failure is terminal for this SDK config. Replace even an
        // already-confirmed barrier with a false barrier so a true -> false
        // callback pair cannot attach watches from the stale true result.
        barrier.settle(false);
        const failedBarrier = createAuthBarrier(generation, userId);
        failedBarrier.settle(false);
        authBarrier = failedBarrier;
        // Clear the ensureRecord flag so a subsequent sign-in (same OR
        // different user) re-fires. Cheap and safe; same-user re-sign-in
        // just rewrites the same data.
        lastEnsuredUserId = null;
        // Attached watches stay on the socket and re-run under whatever auth
        // the client holds, so reinstalling auth for the same user restores
        // their data without a page reload. Skipped while an identity handoff
        // owns the rebind loop, which retries on its own schedule.
        if (
          userId !== null &&
          !handoffInFlightFor(userId) &&
          (recoveryUserId !== userId || recoveryAttempts < SAME_USER_RECOVERY_PROACTIVE_ATTEMPTS)
        ) {
          void recoverSameUserConvexAuth(userId);
        }
      }
    },
  );

  return barrier;
}

function resetSameUserRecovery(userId: string | null): void {
  recoveryGeneration += 1;
  recoveryUserId = userId;
  recoveryAttempts = 0;
  recoveryCoolingDown = false;
  recoveryInFlight = null;
}

/**
 * Reinstall Convex auth for `userId` after its current config failed.
 *
 * Coalesced (callers share one in-flight reinstall) and rate-limited (each
 * reinstall opens a cooldown during which no further reinstall starts), so a
 * token that stays unavailable cannot hot-loop `setAuth`. Returns the new
 * barrier, or null when recovery is not allowed or is cooling down.
 */
function recoverSameUserConvexAuth(userId: string): Promise<ConvexAuthBarrier | null> {
  if (recoveryInFlight && recoveryUserId === userId) return recoveryInFlight;
  const barrier = authBarrier;
  if (
    forceSignedOutAuth ||
    !barrier ||
    barrier.userId !== userId ||
    barrier.state !== 'failed' ||
    getCurrentClerkUser()?.id !== userId
  ) {
    return Promise.resolve(null);
  }
  if (recoveryUserId !== userId) resetSameUserRecovery(userId);
  if (recoveryCoolingDown) return Promise.resolve(null);

  const generation = recoveryGeneration;
  const delayMs = SAME_USER_RECOVERY_DELAYS_MS[
    Math.min(recoveryAttempts, SAME_USER_RECOVERY_DELAYS_MS.length - 1)
  ]!;
  recoveryAttempts += 1;
  recoveryCoolingDown = true;
  authTimers.setTimeout(() => {
    if (generation !== recoveryGeneration) return;
    recoveryCoolingDown = false;
    // A reinstall that failed again during the cooldown waits for it to end.
    const current = authBarrier;
    if (
      current?.userId === userId &&
      current.state === 'failed' &&
      !handoffInFlightFor(userId) &&
      recoveryAttempts < SAME_USER_RECOVERY_PROACTIVE_ATTEMPTS
    ) {
      void recoverSameUserConvexAuth(userId);
    }
  }, delayMs);

  const inFlight = startConvexAuthRebind(
    () => !forceSignedOutAuth && getCurrentClerkUser()?.id === userId,
  ).then((next) => (generation === recoveryGeneration ? next : null));
  recoveryInFlight = inFlight;
  void inFlight.finally(() => {
    if (recoveryInFlight === inFlight) recoveryInFlight = null;
  });
  return inFlight;
}

function installSignedOutConvexAuth(c: ConvexClient): ConvexAuthBarrier {
  authBarrier?.settle(false);
  const generation = ++authGeneration;
  const barrier = createAuthBarrier(generation, null);
  authBarrier = barrier;

  c.setAuth(
    async () => null,
    () => {
      if (
        generation !== authGeneration ||
        authBarrier !== barrier
      ) {
        return;
      }
      // This config never supplies a credential. Treat every callback as
      // signed-out and never run authenticated-user side effects.
      barrier.settle(false);
      lastEnsuredUserId = null;
    },
  );
  return barrier;
}

async function createConvexClient(): Promise<ConvexClient | null> {
  const convexUrl = typeof import.meta.env !== 'undefined'
    ? import.meta.env.VITE_CONVEX_URL
    : undefined;
  if (!convexUrl && !clientFactoryForTests) return null;

  try {
    if (clientFactoryForTests) {
      client = await clientFactoryForTests(convexUrl ?? 'test://convex');
    } else {
      const { ConvexClient: CC } = await import('convex/browser');
      client = new CC(convexUrl!);
    }
  } catch (err) {
    // Firefox 149/Linux has been observed to reject the Convex constructor with
    // "t is not a constructor" (WORLDMONITOR-N0/MX). Degrade to the null-client
    // path instead of letting init error-bubble into Sentry — subscription features
    // silently no-op, which matches the behavior when VITE_CONVEX_URL is unset.
    console.warn('[convex-client] ConvexClient constructor rejected:', (err as Error).message);
    return null;
  }
  if (forceSignedOutAuth) {
    installSignedOutConvexAuth(client);
  } else {
    installConvexAuth(client);
  }
  return client;
}

export async function getConvexClient(): Promise<ConvexClient | null> {
  if (client) return client;
  if (clientInitPromise) return clientInitPromise;

  clientInitPromise = createConvexClient();
  try {
    return await clientInitPromise;
  } finally {
    clientInitPromise = null;
  }
}

/**
 * Convex argument validation rejecting an optional `ensureRecord` field
 * because the deployed function predates it ("ArgumentValidationError:
 * Object contains extra field `signupRef` ...").
 */
export function isUnknownArgError(err: unknown, field: string): boolean {
  const message = (err as Error | undefined)?.message ?? '';
  return /validat/i.test(message) && new RegExp('extra field [`\'"]?' + field + '\\b', 'i').test(message);
}

/** The explicit Settings language only; `?lang=` and navigator never count. */
function readExplicitUiLanguage(): string | null {
  try {
    return readExplicitLanguage({ getItem: safeStorageGet }, UI_LANGUAGE_SET);
  } catch {
    return null;
  }
}

/**
 * Send the authenticated user's locale, timezone, and approximate country
 * to Convex on first session. Fire-and-forget — never throws to the auth
 * path. Idempotent per Clerk userId for the lifetime of this client
 * singleton.
 *
 * Failure modes:
 * - Validation rejected by server → warn-log, leave flag unset (retries
 *   on next sign-in / page load with a possibly-different value).
 * - Network / WebSocket error → same.
 * - Concurrent fire (e.g., token refresh storm) → ensureRecordInFlight
 *   guard short-circuits the second call.
 */
async function callEnsureRecord(c: ConvexClient): Promise<void> {
  if (typeof navigator === 'undefined' || typeof document === 'undefined') {
    // Non-browser env (Vitest in node, Tauri sidecar, etc.). No-op.
    return;
  }

  const user = getCurrentClerkUser();
  if (!user) return;
  const userId = user.id;
  if (userId === lastEnsuredUserId) return;
  if (ensureRecordInFlight) return;

  ensureRecordInFlight = true;
  try {
    // Use `||` (not `??`) — empty string `''` from privacy browsers
    // (Tor, hardened Firefox) or Linux contexts with `LC_ALL=C` is not
    // nullish but IS unusable. `??` only triggers on null/undefined; `||`
    // also triggers on empty string. Without this, the client sends
    // `localePrimary: ''` to the server, which rejects with invalid-input
    // and never sets `lastEnsuredUserId` — retries forever on every page
    // load.
    let localeTag = navigator.language || 'en';
    let localePrimary = (localeTag.split('-')[0] || 'en').toLowerCase();
    // Defensive: client-side validation matching the server's regex.
    // Falls back to 'en' on non-standard input ('C', 'POSIX', extension
    // tags) so the server never rejects what we send and we never enter
    // an eternal-retry loop. Rejected by the server is observable in
    // logs; rejected by the client falls back gracefully.
    if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(localeTag) || localeTag.length > 64) {
      localeTag = 'en';
    }
    if (!/^[a-z]{2,3}$/.test(localePrimary)) {
      localePrimary = 'en';
    }

    let timezone: string | undefined;
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      timezone = undefined;
    }

    // Cloudflare's `cf-ipcountry` cookie is client-readable iff the WM
    // edge has been configured to set it. Server-side authoritative
    // derivation is a v2 concern; v1 stores what the client passes for
    // analytics use only. Schema docstring marks `country` as
    // client-reported, NOT authoritative.
    let country: string | undefined;
    const cookieMatch = document.cookie.match(/(?:^|;\s*)cf-ipcountry=([A-Z]{2})/);
    if (cookieMatch?.[1]) country = cookieMatch[1];

    const api = await getConvexApi();
    if (!api) {
      notifyEnsureRecordWaiters(userId, false);
      return;
    }

    // First-touch agent link (`?ref=agent-claude`), if one is stored. The
    // server keeps it only when it creates the row, so this is the sign-up
    // source and a later visit never rewrites it.
    const refStorage = agentRefStorage();
    const signupRef = loadAgentRef(refStorage) ?? undefined;
    const baseArgs = { localeTag, localePrimary, timezone, country };
    const uiLanguage = readExplicitUiLanguage();
    const optionalArgs: { signupRef?: string; uiLanguage?: string } = {
      ...(signupRef ? { signupRef } : {}),
      ...(uiLanguage ? { uiLanguage } : {}),
    };

    // A Convex deployment older than this client rejects an unknown optional
    // argument. Neither attribution nor the language may cost the account
    // record, so drop the field the error names and retry, once per field.
    let result;
    for (;;) {
      try {
        result = await c.mutation(api.users.ensureRecord, { ...baseArgs, ...optionalArgs });
        break;
      } catch (err) {
        const field = (['signupRef', 'uiLanguage'] as const)
          .find((name) => optionalArgs[name] !== undefined && isUnknownArgError(err, name));
        if (!field) throw err;
        delete optionalArgs[field];
      }
    }

    if (result?.ok === true) {
      lastEnsuredUserId = userId;
      notifyEnsureRecordWaiters(userId, true);
      // The ref has done its job: it was stamped if this created the row, and
      // an existing account is not a sign-up. Clearing it keeps a later
      // account in this browser from being credited to the same link.
      if (signupRef) clearAgentRef(refStorage);
    } else {
      console.warn('[convex-client] users:ensureRecord rejected:', result);
      notifyEnsureRecordWaiters(userId, false);
      // Do NOT set lastEnsuredUserId so a future session retries.
    }
  } catch (err) {
    console.warn('[convex-client] users:ensureRecord threw:', (err as Error)?.message ?? err);
    notifyEnsureRecordWaiters(userId, false);
    // Do NOT set lastEnsuredUserId; auth path continues unaffected.
  } finally {
    ensureRecordInFlight = false;
    // Race recovery: if the current Clerk user changed during the await
    // (sign-out + different sign-in within the mutation's latency window),
    // setAuth's `isAuthenticated=true` callback for the new user will have
    // fired AND been blocked by `ensureRecordInFlight`. Re-fire here so the
    // new user's record gets created. Bounded recursion: the next call's
    // top-of-function `userId === lastEnsuredUserId` guard short-circuits
    // if they didn't actually change.
    const currentUser = getCurrentClerkUser();
    if (currentUser && currentUser.id !== userId) {
      void callEnsureRecord(c);
    }
  }
}

/**
 * Timer seam for the auth-wait and retry paths (#5841).
 *
 * The bounded auth wait and the transient-rebind retry delay used to run on
 * real timers only, so their unit tests could only be driven by elapsed wall
 * time — 1 ms retry hops and 5 ms bounded waits racing setImmediate flushes
 * and a 1 s polling deadline, which is exactly the profile that reds the
 * merge-blocking `unit` job under CI scheduling stalls. Production keeps real
 * timers; tests install a manual scheduler and fire these deterministically.
 */
export type ConvexAuthTimers = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
};
const REAL_AUTH_TIMERS: ConvexAuthTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};
let authTimers: ConvexAuthTimers = REAL_AUTH_TIMERS;

/** Test-only: install a manual scheduler; pass null to restore real timers. */
export function __setConvexAuthTimersForTests(timers: ConvexAuthTimers | null): void {
  authTimers = timers ?? REAL_AUTH_TIMERS;
}

/**
 * Wait for ConvexClient auth to be established.
 * Resolves when the server confirms the client is authenticated.
 * Times out after 10s to prevent indefinite hangs for unauthenticated users.
 */
export async function waitForConvexAuth(timeoutMs = 10_000): Promise<boolean> {
  const barrier = authBarrier;
  if (!barrier) return false;

  return waitForAuthBarrier(barrier, timeoutMs);
}

/**
 * Wait for the exact Clerk user that initiated an account-bound operation.
 *
 * ConvexClient is shared across account switches. A plain auth wait can be
 * superseded by another user's `setAuth`, so callers that mutate or reveal
 * user-scoped data must capture their initiating user ID before any await and
 * use this identity-bound gate immediately before the client operation.
 */
export async function waitForConvexAuthForUser(
  userId: string,
  timeoutMs = 10_000,
): Promise<boolean> {
  let barrier = authBarrier;
  if (
    !barrier ||
    barrier.userId !== userId ||
    getCurrentClerkUser()?.id !== userId
  ) {
    return false;
  }

  // A failed config for this same user is not an account change: reinstall
  // auth once (coalesced and rate-limited) and wait on the new config within
  // this call's budget (Sentry WORLDMONITOR-1CP).
  // One deadline covers every wait in this call, so a recovery cannot extend
  // the caller's budget (PR #10271 review).
  const deadline = Date.now() + timeoutMs;
  let attemptedRecovery = false;
  for (;;) {
    if (barrier.state === 'failed' && authBarrier === barrier) {
      if (attemptedRecovery) return false;
      attemptedRecovery = true;
      const next = await recoverSameUserConvexAuth(userId);
      if (!next || Date.now() >= deadline) return false;
      barrier = next;
      continue;
    }
    const ready = await waitForAuthBarrier(barrier, Math.max(0, deadline - Date.now()));
    if (ready) break;
    // Only a config that failed is eligible for recovery; a timeout is not.
    if (attemptedRecovery || barrier.state !== 'failed' || Date.now() >= deadline) return false;
    const current = authBarrier;
    if (!current || current.userId !== userId) return false;
    if (current !== barrier) {
      // A pending replacement means the failure callback's own recovery is
      // already running: wait on it rather than starting another. A failed
      // placeholder is still eligible for this call's own recovery.
      if (current.state !== 'failed') attemptedRecovery = true;
      barrier = current;
    }
  }
  return (
    authBarrier === barrier &&
    barrier.userId === userId &&
    getCurrentClerkUser()?.id === userId
  );
}

async function waitForAuthBarrier(
  barrier: ConvexAuthBarrier,
  timeoutMs: number,
): Promise<boolean> {
  let timeoutId: unknown = null;
  const timeout = new Promise<boolean>((resolve) => {
    timeoutId = authTimers.setTimeout(() => resolve(false), timeoutMs);
  });
  const ready = await Promise.race([barrier.promise, timeout]);
  if (timeoutId !== null) authTimers.clearTimeout(timeoutId);
  return (
    ready &&
    barrier.generation === authGeneration &&
    authBarrier === barrier
  );
}

/**
 * Rebind the singleton WebSocket to the Clerk identity that is current now.
 *
 * Clearing Clerk's cache invalidates both cached and in-flight tokens from the
 * previous user. Repeating setAuth makes the Convex SDK pause the socket, fetch
 * that current token, and wait for server confirmation. Each call owns a new
 * generation, so an older callback cannot satisfy a newer user's barrier.
 */
async function startConvexAuthRebind(
  isCurrent?: () => boolean,
): Promise<ConvexAuthBarrier | null> {
  // This must precede the first await. App starts the rebind before cloud-prefs
  // work so both consumers can safely share the new user's subsequent token
  // fetch; clearing again after an await would invalidate that in-flight token.
  const requestGeneration = ++authRebindRequestGeneration;
  const userId = getCurrentClerkUser()?.id ?? null;
  forceSignedOutAuth = false;
  clearClerkTokenCache();
  try {
    const c = await getConvexClient();
    if (!c) return null;
    if (
      requestGeneration !== authRebindRequestGeneration ||
      (isCurrent && !isCurrent()) ||
      (userId !== null && getCurrentClerkUser()?.id !== userId)
    ) {
      return null;
    }

    return installConvexAuth(c, userId);
  } catch (err) {
    console.warn('[convex-client] Auth rebind failed:', (err as Error)?.message ?? err);
    return null;
  }
}

/**
 * Complete a user-switch auth handoff before attaching user-scoped watches.
 * `isCurrent` also covers sign-out, which does not need another setAuth call
 * but must still invalidate an in-flight watch attachment.
 */
export async function rebindConvexAuthForWatchHandoff(
  isCurrent: () => boolean,
  attachWatches: () => void,
  timeoutMs = 10_000,
  retryDelaysMs: readonly number[] = AUTH_REBIND_RETRY_DELAYS_MS,
): Promise<boolean> {
  let attached = false;
  const attachIfCurrent = (barrier: ConvexAuthBarrier): boolean => {
    if (attached) return true;
    if (
      authBarrier !== barrier ||
      barrier.generation !== authGeneration ||
      !isCurrent()
    ) {
      return false;
    }
    attached = true;
    attachWatches();
    return true;
  };

  const handoffUserId = getCurrentClerkUser()?.id ?? null;
  if (handoffUserId !== null) {
    watchHandoffsByUser.set(handoffUserId, (watchHandoffsByUser.get(handoffUserId) ?? 0) + 1);
  }
  try {
    return await runWatchHandoff(isCurrent, attachIfCurrent, () => attached, timeoutMs, retryDelaysMs);
  } finally {
    if (handoffUserId !== null) {
      const remaining = (watchHandoffsByUser.get(handoffUserId) ?? 1) - 1;
      if (remaining > 0) watchHandoffsByUser.set(handoffUserId, remaining);
      else watchHandoffsByUser.delete(handoffUserId);
    }
    // The handoff skipped proactive recovery while it owned the rebind loop.
    // If it ended with the current user's config still failed, hand that
    // config to the bounded same-user recovery instead of leaving it dead.
    const current = authBarrier;
    const currentUserId = getCurrentClerkUser()?.id ?? null;
    if (
      currentUserId !== null &&
      current?.userId === currentUserId &&
      current.state === 'failed' &&
      !handoffInFlightFor(currentUserId) &&
      (recoveryUserId !== currentUserId || recoveryAttempts < SAME_USER_RECOVERY_PROACTIVE_ATTEMPTS)
    ) {
      void recoverSameUserConvexAuth(currentUserId);
    }
  }
}

async function runWatchHandoff(
  isCurrent: () => boolean,
  attachIfCurrent: (barrier: ConvexAuthBarrier) => boolean,
  isAttached: () => boolean,
  timeoutMs: number,
  retryDelaysMs: readonly number[],
): Promise<boolean> {
  for (let attempt = 0; isCurrent(); attempt += 1) {
    const barrier = await startConvexAuthRebind(isCurrent);
    if (!barrier) return false;

    const ready = await waitForAuthBarrier(barrier, timeoutMs);
    if (ready) return attachIfCurrent(barrier);
    if (!isCurrent()) return false;

    // A slow/offline handshake may confirm just after the bounded wait. Keep a
    // generation-scoped continuation so watches attach promptly while the
    // bounded retry delay runs.
    if (authBarrier === barrier) {
      void barrier.promise.then((lateReady) => {
        if (lateReady) attachIfCurrent(barrier);
      }).catch((err: unknown) => {
        console.warn('[convex-client] Late auth handoff failed:', (err as Error)?.message ?? err);
      });
    }

    const retryDelayMs = retryDelaysMs[attempt];
    if (retryDelayMs === undefined) return false;
    await new Promise<void>((resolve) => {
      authTimers.setTimeout(resolve, retryDelayMs);
    });
    if (isAttached()) return true;
  }
  return false;
}

/**
 * Invalidate every previous-user credential as soon as Clerk reports sign-out.
 *
 * Clearing the WebSocket identity and installing a fresh null-token config
 * prevents both cached HTTP JWT reuse and late prior-generation Convex auth.
 */
export function invalidateConvexAuthForSignOut(): void {
  forceSignedOutAuth = true;
  clearClerkTokenCache();
  authRebindRequestGeneration++;
  authBarrier?.settle(false);
  authBarrier = null;
  authGeneration++;
  resetSameUserRecovery(null);
  lastEnsuredUserId = null;
  ensureRecordInFlight = false;
  settleAllEnsureRecordWaiters(false);

  if (!client) return;
  try {
    // setAuth synchronously resets the SDK auth manager and pauses its socket;
    // this dedicated config can only return null, so the departing Clerk
    // session can never be fetched again during the transition.
    installSignedOutConvexAuth(client);
  } catch (err) {
    console.warn('[convex-client] Failed to install signed-out auth config:', (err as Error)?.message ?? err);
  }
}

/**
 * Install a structural Convex auth client for focused node tests.
 * Production callers must never use this hook.
 */
export function __setConvexClientForTests(
  testClient: Pick<ConvexClient, 'setAuth'> | null,
): void {
  authBarrier?.settle(false);
  authBarrier = null;
  authGeneration = 0;
  authRebindRequestGeneration = 0;
  resetSameUserRecovery(null);
  watchHandoffsByUser.clear();
  forceSignedOutAuth = false;
  clientInitPromise = null;
  client = testClient as ConvexClient | null;
  apiRef = null;
  lastEnsuredUserId = null;
  ensureRecordInFlight = false;
  settleAllEnsureRecordWaiters(false);
  if (client) installConvexAuth(client);
}

/** Inject a cold-start client factory for singleton serialization tests. */
export function __setConvexClientFactoryForTests(
  factory: ConvexClientFactory | null,
): void {
  __setConvexClientForTests(null);
  clientFactoryForTests = factory;
}

/**
 * Returns the generated Convex API reference, loading it on first call.
 * Returns null if the import fails.
 */
export async function getConvexApi(): Promise<ConvexApi | null> {
  if (apiRef) return apiRef;

  const { api } = await import('../../convex/_generated/api');
  apiRef = api;
  return apiRef;
}
