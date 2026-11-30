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

const ERROR_CODE_ALIASES: ReadonlyArray<readonly [string, DigestTrialErrorCode]> = [
  ['TRIAL_ALREADY_USED', 'TRIAL_ALREADY_USED'],
  ['PRO_OR_LAPSED_PRO', 'PRO_OR_LAPSED_PRO'],
  ['ACCOUNT_PRE_LAUNCH', 'ACCOUNT_PRE_LAUNCH'],
  ['EMAIL_NOT_VERIFIED', 'EMAIL_NOT_VERIFIED'],
  ['ACCOUNT_DELETING', 'ACCOUNT_DELETING'],
  ['ACCOUNT_DELETION_IN_PROGRESS', 'ACCOUNT_DELETING'],
  ['UNAUTHENTICATED', 'UNAUTHENTICATED'],
];

const ERROR_CODE_MAP = new Map<string, DigestTrialErrorCode>(ERROR_CODE_ALIASES);

async function boundClient(userId: string) {
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) return null;
  if (!(await waitForConvexAuthForUser(userId, AUTH_WAIT_MS))) return null;
  return { client, api };
}

export async function loadD0LifecycleState(userId: string): Promise<D0LifecycleState | null> {
  try {
    const [, bound] = await Promise.all([
      waitForUserRecordEnsured(userId, 5_000),
      boundClient(userId),
    ]);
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

function parseConvexError(err: unknown): { code: DigestTrialErrorCode; message: string } {
  const data = (err as { data?: unknown } | null)?.data;
  if (data && typeof data === 'object') {
    const rawCode =
      (data as { code?: unknown; kind?: unknown }).code ??
      (data as { kind?: unknown }).kind;
    const rawMessage = (data as { message?: unknown }).message;
    const code = (typeof rawCode === 'string' && ERROR_CODE_MAP.get(rawCode)) || 'UNKNOWN';
    return {
      code,
      message:
        typeof rawMessage === 'string' && rawMessage.length > 0
          ? rawMessage
          : defaultMessageForCode(code),
    };
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  for (const [token, code] of ERROR_CODE_ALIASES) {
    if (msg.includes(token)) {
      return { code, message: defaultMessageForCode(code) };
    }
  }
  return { code: 'UNKNOWN', message: defaultMessageForCode('UNKNOWN') };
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

export function isCheckoutOrProFlow(
  loc: Pick<Location, 'pathname' | 'search'> = typeof window !== 'undefined'
    ? window.location
    : { pathname: '/', search: '' },
): boolean {
  const path = (loc.pathname || '').toLowerCase();
  if (path === '/pro' || path.startsWith('/pro/')) return true;
  const params = new URLSearchParams(loc.search || '');
  return (
    params.has('wm_checkout') ||
    params.has('payment_id') ||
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
  capture(location?: Pick<Location, 'href'>, replaceUrl?: (url: string) => void): boolean;
  isPending(): boolean;
  resume(): DigestTrialResumeState;
  restore(): boolean;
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
  let lastClearedAt: number | null = null;
  let promptedSignIn = false;

  const readStoredTimestamp = (): number | null => {
    let raw: string | null = null;
    try {
      raw = storage?.getItem(PENDING_DIGEST_TRIAL_KEY) ?? null;
    } catch {
      return null;
    }
    if (raw === null) return null;
    const savedAt = Number(raw);
    return Number.isFinite(savedAt) ? savedAt : null;
  };

  const clear = (): void => {
    capturedAt = null;
    try {
      storage?.removeItem(PENDING_DIGEST_TRIAL_KEY);
    } catch {
      // Storage unavailable.
    }
  };

  const storedFresh = (): boolean => {
    const savedAt = readStoredTimestamp();
    if (savedAt === null) return false;
    if (now() - savedAt <= PENDING_DIGEST_TRIAL_TTL_MS) {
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
        // History API unavailable.
      }
      capturedAt = now();
      lastClearedAt = null;
      try {
        storage?.setItem(PENDING_DIGEST_TRIAL_KEY, String(capturedAt));
      } catch {
        // Storage unavailable; in-memory capture keeps working for this load.
      }
      return true;
    },

    isPending,

    resume() {
      if (!isPending()) return 'none';
      const auth = deps.getAuth();
      if (auth.isPending) return 'waiting';
      if (auth.userId) {
        lastClearedAt = capturedAt ?? readStoredTimestamp();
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

    restore() {
      if (lastClearedAt === null || now() - lastClearedAt > PENDING_DIGEST_TRIAL_TTL_MS) {
        lastClearedAt = null;
        return false;
      }
      capturedAt = lastClearedAt;
      lastClearedAt = null;
      try {
        storage?.setItem(PENDING_DIGEST_TRIAL_KEY, String(capturedAt));
      } catch {
        // Storage unavailable; in-memory capture keeps working for this load.
      }
      return true;
    },
  };
}
