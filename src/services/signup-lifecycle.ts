/**
 * Browser service for the signup lifecycle D0 screen and S0 deep-link flow (#11549).
 *
 * - Account-bound Convex wrappers for `getD0LifecycleState`, `markD0Shown`,
 *   `markD0Action`, and `startDigestTrial` (never throwing).
 * - `?action=start-digest-trial` intent manager: strips the param cleanly
 *   without touching referral capture, stores intent in `sessionStorage`
 *   (inside try/catch so storage-blocked browsers keep working in-memory),
 *   and resumes on both in-place Clerk sign-in and post-OAuth redirect.
 */

import {
  getConvexApi,
  getConvexClient,
  waitForConvexAuthForUser,
  waitForUserRecordEnsured,
} from './convex-client';

export const DIGEST_TRIAL_ACTION_PARAM = 'action';
export const DIGEST_TRIAL_ACTION_VALUE = 'start-digest-trial';
const PENDING_DIGEST_TRIAL_KEY = 'wm-pending-digest-trial-intent';
export const PENDING_DIGEST_TRIAL_TTL_MS = 15 * 60 * 1000;
const AUTH_WAIT_MS = 8_000;

export type LifecycleD0Action = 'trial_started' | 'country_followed' | 'dismissed';

export interface D0LifecycleState {
  eligible: boolean;
  cohort: 'treatment' | 'holdout' | null;
  d0ShownAt: number | null;
  d0Action: LifecycleD0Action | null;
  emailVerified: boolean;
}

export type DigestTrialErrorCode =
  | 'UNAUTHENTICATED'
  | 'EMAIL_NOT_VERIFIED'
  | 'ACCOUNT_DELETING'
  | 'TRIAL_ALREADY_USED'
  | 'ACCOUNT_PRE_LAUNCH'
  | 'PRO_OR_LAPSED_PRO'
  | 'UNKNOWN';

export type StartDigestTrialResult =
  | {
      ok: true;
      startedAt: number;
      endsAt: number;
      pausedRealtimeAlerts: boolean;
    }
  | {
      ok: false;
      code: DigestTrialErrorCode;
      message: string;
      terminal: boolean;
    };

const TERMINAL_TRIAL_CODES: ReadonlySet<DigestTrialErrorCode> = new Set([
  'TRIAL_ALREADY_USED',
  'ACCOUNT_PRE_LAUNCH',
  'PRO_OR_LAPSED_PRO',
  'EMAIL_NOT_VERIFIED',
  'ACCOUNT_DELETING',
]);

async function boundClient(userId: string) {
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) return null;
  if (!(await waitForConvexAuthForUser(userId, AUTH_WAIT_MS))) return null;
  return { client, api };
}

export async function loadD0LifecycleState(userId: string): Promise<D0LifecycleState | null> {
  try {
    await waitForUserRecordEnsured(userId, 5_000);
    const bound = await boundClient(userId);
    if (!bound) return null;
    return (await bound.client.query(bound.api.lifecycle.enrollment.getD0LifecycleState, {})) ?? null;
  } catch (error) {
    console.warn('[signup-lifecycle] failed to load D0 state', error);
    return null;
  }
}

export async function markD0Shown(userId: string): Promise<boolean> {
  try {
    const bound = await boundClient(userId);
    if (!bound) return false;
    const res = await bound.client.mutation(bound.api.lifecycle.enrollment.markD0Shown, {});
    return res.ok === true;
  } catch (error) {
    console.warn('[signup-lifecycle] failed to mark D0 shown', error);
    return false;
  }
}

export async function markD0Action(
  userId: string,
  action: LifecycleD0Action,
): Promise<boolean> {
  try {
    const bound = await boundClient(userId);
    if (!bound) return false;
    const res = await bound.client.mutation(bound.api.lifecycle.enrollment.markD0Action, { action });
    return res.ok === true;
  } catch (error) {
    console.warn('[signup-lifecycle] failed to mark D0 action', error);
    return false;
  }
}

function parseConvexError(err: unknown): { code: DigestTrialErrorCode; message: string } {
  const data = (err as { data?: unknown } | null)?.data;
  if (data && typeof data === 'object') {
    const rawCode = (data as { code?: unknown; kind?: unknown }).code ??
      (data as { kind?: unknown }).kind;
    const rawMessage = (data as { message?: unknown }).message;
    const code = normalizeErrorCode(rawCode);
    return {
      code,
      message:
        typeof rawMessage === 'string' && rawMessage.length > 0
          ? rawMessage
          : defaultMessageForCode(code),
    };
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  for (const known of [
    'TRIAL_ALREADY_USED',
    'PRO_OR_LAPSED_PRO',
    'ACCOUNT_PRE_LAUNCH',
    'EMAIL_NOT_VERIFIED',
    'ACCOUNT_DELETING',
    'ACCOUNT_DELETION_IN_PROGRESS',
    'UNAUTHENTICATED',
  ] as const) {
    if (msg.includes(known)) {
      const code: DigestTrialErrorCode =
        known === 'ACCOUNT_DELETION_IN_PROGRESS' ? 'ACCOUNT_DELETING' : known;
      return { code, message: defaultMessageForCode(code) };
    }
  }
  return { code: 'UNKNOWN', message: 'Could not start the digest trial right now. Please try again.' };
}

function normalizeErrorCode(raw: unknown): DigestTrialErrorCode {
  switch (raw) {
    case 'UNAUTHENTICATED':
    case 'EMAIL_NOT_VERIFIED':
    case 'ACCOUNT_DELETING':
    case 'TRIAL_ALREADY_USED':
    case 'ACCOUNT_PRE_LAUNCH':
    case 'PRO_OR_LAPSED_PRO':
      return raw;
    case 'ACCOUNT_DELETION_IN_PROGRESS':
      return 'ACCOUNT_DELETING';
    default:
      return 'UNKNOWN';
  }
}

function defaultMessageForCode(code: DigestTrialErrorCode): string {
  switch (code) {
    case 'TRIAL_ALREADY_USED':
      return 'This account has already used its 7-day Pro digest trial.';
    case 'PRO_OR_LAPSED_PRO':
      return 'This account is not eligible for the 7-day Pro digest trial.';
    case 'ACCOUNT_PRE_LAUNCH':
      return 'The 7-day Pro digest trial is available only to newly created free accounts.';
    case 'EMAIL_NOT_VERIFIED':
      return 'Verify your account email address before starting the 7-day Pro digest trial.';
    case 'ACCOUNT_DELETING':
      return 'This account is scheduled for deletion and cannot start a trial.';
    case 'UNAUTHENTICATED':
      return 'Sign in to start the 7-day Pro digest trial.';
    default:
      return 'Could not start the digest trial right now. Please try again.';
  }
}

export async function startDigestTrialForUser(
  userId: string,
  source: 'd0' | 's0' | 'settings',
): Promise<StartDigestTrialResult> {
  try {
    const bound = await boundClient(userId);
    if (!bound) {
      return {
        ok: false,
        code: 'UNAUTHENTICATED',
        message: defaultMessageForCode('UNAUTHENTICATED'),
        terminal: false,
      };
    }
    const res = await bound.client.mutation(bound.api.digestTrials.startDigestTrial, { source });
    return {
      ok: true,
      startedAt: res.startedAt,
      endsAt: res.endsAt,
      pausedRealtimeAlerts: res.pausedRealtimeAlerts,
    };
  } catch (err) {
    const { code, message } = parseConvexError(err);
    return {
      ok: false,
      code,
      message,
      terminal: TERMINAL_TRIAL_CODES.has(code),
    };
  }
}

/** True when the current URL is on `/pro` or inside a checkout handoff/return flow. */
export function isCheckoutOrProFlow(
  loc: Pick<Location, 'pathname' | 'search'> = typeof window !== 'undefined'
    ? window.location
    : { pathname: '/', search: '' },
): boolean {
  const path = (loc.pathname || '').toLowerCase();
  if (path === '/pro' || path.startsWith('/pro/')) return true;
  const params = new URLSearchParams(loc.search || '');
  return (
    params.has('checkoutProduct') ||
    params.has('checkout') ||
    params.has('session_id') ||
    params.has('subscription_id')
  );
}

type IntentStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface DigestTrialIntentDeps {
  getAuth: () => { isPending: boolean; userId: string | null };
  openSignIn: () => void;
  openTrialConfirm: (userId: string) => void;
  now?: () => number;
  storage?: IntentStorage | null;
}

export type DigestTrialResumeState = 'none' | 'waiting' | 'sign-in' | 'opened';

export interface DigestTrialIntent {
  /** Strip `?action=start-digest-trial` from the URL and persist the intent. */
  capture(location?: Pick<Location, 'href'>, replaceUrl?: (url: string) => void): boolean;
  /** True while an intent from this load or a fresh stored one is waiting. */
  isPending(): boolean;
  /** Act on a waiting intent for the current session. Safe on every auth emission. */
  resume(): DigestTrialResumeState;
}

function defaultSessionStorage(): IntentStorage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function createDigestTrialIntent(deps: DigestTrialIntentDeps): DigestTrialIntent {
  const storage = deps.storage === undefined ? defaultSessionStorage() : deps.storage;
  const now = deps.now ?? Date.now;
  let capturedAt: number | null = null;
  let promptedSignIn = false;

  const clear = (): void => {
    capturedAt = null;
    try {
      storage?.removeItem(PENDING_DIGEST_TRIAL_KEY);
    } catch {
      // Ignore storage failures.
    }
  };

  const storedFresh = (): boolean => {
    let raw: string | null = null;
    try {
      raw = storage?.getItem(PENDING_DIGEST_TRIAL_KEY) ?? null;
    } catch {
      return false;
    }
    if (raw === null) return false;
    const savedAt = Number(raw);
    if (Number.isFinite(savedAt) && now() - savedAt <= PENDING_DIGEST_TRIAL_TTL_MS) {
      return true;
    }
    clear();
    return false;
  };

  const capturedFresh = (): boolean => {
    if (capturedAt === null) return false;
    if (now() - capturedAt <= PENDING_DIGEST_TRIAL_TTL_MS) return true;
    clear();
    return false;
  };

  const isPending = (): boolean => capturedFresh() || storedFresh();

  return {
    capture(location, replaceUrl) {
      const href = location?.href ?? (typeof window === 'undefined' ? '' : window.location.href);
      if (!href) return false;
      let url: URL;
      try {
        url = new URL(href);
      } catch {
        return false;
      }
      if (url.searchParams.get(DIGEST_TRIAL_ACTION_PARAM) !== DIGEST_TRIAL_ACTION_VALUE) {
        return false;
      }
      url.searchParams.delete(DIGEST_TRIAL_ACTION_PARAM);
      const replace =
        replaceUrl ?? ((next: string) => window.history.replaceState(window.history.state, '', next));
      try {
        replace(url.toString());
      } catch {
        // Ignore history errors.
      }
      capturedAt = now();
      try {
        storage?.setItem(PENDING_DIGEST_TRIAL_KEY, String(capturedAt));
      } catch {
        // Storage-blocked browsers still retain the in-memory intent for this load.
      }
      return true;
    },

    isPending,

    resume() {
      if (!isPending()) return 'none';
      const auth = deps.getAuth();
      if (auth.isPending) return 'waiting';
      if (auth.userId) {
        clear();
        deps.openTrialConfirm(auth.userId);
        return 'opened';
      }
      if (!promptedSignIn) {
        promptedSignIn = true;
        deps.openSignIn();
      }
      return 'sign-in';
    },
  };
}
