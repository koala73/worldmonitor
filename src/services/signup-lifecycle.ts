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

export type LifecycleD0Action = 'trial_started' | 'country_followed' | 'beat_followed' | 'dismissed';

export interface D0LifecycleState {
  followPromptEligible: boolean;
  cohort: 'treatment' | 'holdout' | null;
  d0ShownAt: number | null;
  d0Action: LifecycleD0Action | null;
  followedCountries: string[];
  followedBeats: string[];
  emailVerified: boolean;
}

export type DigestTrialErrorCode =
  | 'UNAUTHENTICATED'
  | 'EMAIL_NOT_VERIFIED'
  | 'ACCOUNT_DELETING'
  | 'TRIAL_ALREADY_USED'
  | 'ACCOUNT_PRE_LAUNCH'
  | 'PRO_OR_LAPSED_PRO'
  | 'TRIAL_DAY0_DEFERRED'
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
      /** The existing trial's end, sent with TRIAL_ALREADY_USED. */
      endsAt?: number;
    };

/**
 * Shown in place of the trial offer when the account cannot start one. It is
 * a statement of the account's state, not an error.
 */
export type DigestTrialNotice =
  | { state: 'active' | 'ended'; endsAt: number }
  // Already used, end date unknown (a Convex deployment that does not send it).
  | { state: 'used' }
  | { state: 'ineligible'; message: string };

const TERMINAL_TRIAL_CODES: ReadonlySet<DigestTrialErrorCode> = new Set([
  'TRIAL_ALREADY_USED',
  'ACCOUNT_PRE_LAUNCH',
  'PRO_OR_LAPSED_PRO',
  'EMAIL_NOT_VERIFIED',
  'ACCOUNT_DELETING',
  'TRIAL_DAY0_DEFERRED',
]);

const ERROR_CODE_ALIASES: ReadonlyArray<readonly [string, DigestTrialErrorCode]> = [
  ['TRIAL_ALREADY_USED', 'TRIAL_ALREADY_USED'],
  ['PRO_OR_LAPSED_PRO', 'PRO_OR_LAPSED_PRO'],
  ['ACCOUNT_PRE_LAUNCH', 'ACCOUNT_PRE_LAUNCH'],
  ['EMAIL_NOT_VERIFIED', 'EMAIL_NOT_VERIFIED'],
  ['ACCOUNT_DELETING', 'ACCOUNT_DELETING'],
  ['ACCOUNT_DELETION_IN_PROGRESS', 'ACCOUNT_DELETING'],
  ['TRIAL_DAY0_DEFERRED', 'TRIAL_DAY0_DEFERRED'],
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
    case 'TRIAL_DAY0_DEFERRED':
      return 'The 7-day Pro digest trial opens 48 hours after signup.';
    case 'UNAUTHENTICATED':
      return 'Sign in to start the 7-day Pro digest trial.';
    default:
      return 'Could not start the digest trial right now. Please try again.';
  }
}

function parseConvexError(
  err: unknown,
): { code: DigestTrialErrorCode; message: string; endsAt?: number } {
  const data = (err as { data?: unknown } | null)?.data;
  if (data && typeof data === 'object') {
    const rawCode =
      (data as { code?: unknown; kind?: unknown }).code ??
      (data as { kind?: unknown }).kind;
    const rawMessage = (data as { message?: unknown }).message;
    const rawEndsAt = (data as { endsAt?: unknown }).endsAt;
    const code = (typeof rawCode === 'string' && ERROR_CODE_MAP.get(rawCode)) || 'UNKNOWN';
    return {
      code,
      message:
        typeof rawMessage === 'string' && rawMessage.length > 0
          ? rawMessage
          : defaultMessageForCode(code),
      ...(typeof rawEndsAt === 'number' && Number.isFinite(rawEndsAt) ? { endsAt: rawEndsAt } : {}),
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

export type DigestTrialSource = 'd0' | 's0' | 's1' | 'settings' | 'soft_wall';

export async function startDigestTrialForUser(
  userId: string,
  source: DigestTrialSource,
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
    const { code, message, endsAt } = parseConvexError(err);
    return {
      ok: false,
      code,
      message,
      terminal: TERMINAL_TRIAL_CODES.has(code),
      ...(endsAt !== undefined ? { endsAt } : {}),
    };
  }
}

const INELIGIBLE_NOTICE_MESSAGES: Partial<Record<DigestTrialErrorCode, string>> = {
  PRO_OR_LAPSED_PRO: 'The trial is only for accounts that have never had Pro.',
  ACCOUNT_PRE_LAUNCH: 'The trial is only for accounts created after it launched.',
  ACCOUNT_DELETING: 'This account is scheduled for deletion.',
  TRIAL_DAY0_DEFERRED: 'The 7-day Pro digest trial opens 48 hours after signup.',
};

/**
 * The notice a refused start should show instead of an error, or null when the
 * refusal is something the user can fix (unverified email, a transient failure).
 */
export function digestTrialNoticeFromResult(
  result: StartDigestTrialResult,
  now = Date.now(),
): DigestTrialNotice | null {
  if (result.ok) return null;
  if (result.code === 'TRIAL_ALREADY_USED') {
    return result.endsAt === undefined
      ? { state: 'used' }
      : { state: now < result.endsAt ? 'active' : 'ended', endsAt: result.endsAt };
  }
  const message = INELIGIBLE_NOTICE_MESSAGES[result.code];
  return message ? { state: 'ineligible', message } : null;
}

// One deadline for the whole optional load (Convex sign-in, the users row,
// the query), so the S0 screen never waits longer than this to open.
const TRIAL_STATUS_TIMEOUT_MS = 6_000;

/**
 * Before the S0 email link offers the trial, ask Convex whether this account
 * can still start one. Null means "offer it": the account is eligible, or the
 * status is unknown (offline, timed out, or a Convex deployment that predates
 * the query), and `startDigestTrial` still guards the start.
 */
export async function loadDigestTrialNotice(
  userId: string,
  source: 's0' | 's1' | 'soft_wall' = 's0',
): Promise<DigestTrialNotice | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const load = async () => {
    // Like loadD0LifecycleState: a new account's users row may not exist yet.
    const [, bound] = await Promise.all([
      waitForUserRecordEnsured(userId, TRIAL_STATUS_TIMEOUT_MS),
      boundClient(userId),
    ]);
    if (!bound || expired) return null;
    return bound.client.query(bound.api.digestTrials.getMyDigestTrialStatus, {});
  };
  try {
    const status = await Promise.race([
      load(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          expired = true;
          resolve(null);
        }, TRIAL_STATUS_TIMEOUT_MS);
      }),
    ]);
    if (!status) return null;
    if (status.state === 'active' || status.state === 'ended') {
      return { state: status.state, endsAt: status.endsAt };
    }
    if (
      status.state === 'eligible' &&
      status.day0Deferred === true &&
      !(source === 's0' && status.s0Grandfathered === true)
    ) {
      return {
        state: 'ineligible',
        message: INELIGIBLE_NOTICE_MESSAGES.TRIAL_DAY0_DEFERRED!,
      };
    }
    if (status.state === 'ineligible') {
      const message = INELIGIBLE_NOTICE_MESSAGES[ERROR_CODE_MAP.get(status.reason) ?? 'UNKNOWN'];
      return message ? { state: 'ineligible', message } : null;
    }
    return null;
  } catch (error) {
    console.warn('[signup-lifecycle] failed to load digest trial status', error);
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type DigestTrialOfferState = 'eligible' | 'ineligible' | 'unavailable';

/**
 * Tri-state check for offering the 7-day Pro digest trial CTA outside D0.
 * Distinguishes confirmed ineligibility (including lifecycle `holdout` cohort)
 * from transient lookup timeouts/errors so callers can retry unavailable states
 * without ever offering the trial to holdout accounts.
 */
export async function checkDigestTrialOfferState(userId: string): Promise<DigestTrialOfferState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const load = async () => {
    // Bind first: without a Convex client the toast must not wait out the record-ensure timeout.
    const bound = await boundClient(userId);
    if (!bound || expired) return null;
    await waitForUserRecordEnsured(userId, TRIAL_STATUS_TIMEOUT_MS);
    if (expired) return null;
    return bound.client.query(bound.api.digestTrials.getMyDigestTrialStatus, {});
  };
  try {
    const status = await Promise.race([
      load(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          expired = true;
          resolve(null);
        }, TRIAL_STATUS_TIMEOUT_MS);
      }),
    ]);
    if (!status) return 'unavailable';
    if (status.state !== 'eligible') return 'ineligible';
    if (status.day0Deferred === true) return 'ineligible';
    if (status.cohort === 'holdout') return 'ineligible';
    if (status.lifecycleActive === true && status.cohort !== 'treatment') return 'ineligible';
    return 'eligible';
  } catch (error) {
    console.warn('[signup-lifecycle] failed to check settings digest trial eligibility', error);
    return 'unavailable';
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Whether Notification Settings may offer the 7-day Pro digest trial CTA.
 * Fail-closed (returns false on error/timeout) and excludes the lifecycle
 * experiment's `holdout` cohort so Settings never contaminates the control arm.
 */
export async function canOfferSettingsDigestTrial(userId: string): Promise<boolean> {
  return (await checkDigestTrialOfferState(userId)) === 'eligible';
}

export interface D0ModalDeferRetryOptions {
  shouldAbort: () => boolean;
  isBlocked: () => boolean;
  onReady: () => void;
  pollMs?: number;
  deadlineMs?: number;
  now?: () => number;
}

/**
 * Polls until blocking modals/overlays close (up to `deadlineMs`), then invokes
 * `onReady` once. Cancels cleanly if `shouldAbort()` becomes true (account switch,
 * entitlement change, D0 prompt reserved from toast, or teardown) or when the
 * returned cleanup function is called.
 */
export function scheduleD0ModalCloseRetry(options: D0ModalDeferRetryOptions): () => void {
  const pollMs = options.pollMs ?? 300;
  const deadlineMs = options.deadlineMs ?? 60_000;
  const now = options.now ?? Date.now;
  const deadline = now() + deadlineMs;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  timer = setInterval(() => {
    if (stopped) return;
    if (now() > deadline || options.shouldAbort()) {
      stop();
      return;
    }
    if (!options.isBlocked()) {
      stop();
      options.onReady();
    }
  }, pollMs);

  return stop;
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

export type EmailDigestTrialSource = 's0' | 's1';

export interface DigestTrialIntentDeps {
  getAuth: () => { isPending: boolean; userId: string | null };
  /**
   * True when the auth SDK actually hydrated and can open a sign-in modal.
   * When omitted, assumes ready. Returning false prevents URL-intent auto-resume
   * from calling openSignIn() into a failed background Clerk load (e.g. email
   * link scanners blocking clerk.worldmonitor.app).
   */
  isSignInReady?: () => boolean;
  openSignIn: () => void;
  openTrialConfirm: (userId: string, source?: EmailDigestTrialSource) => void;
  now?: () => number;
  storage?: IntentStorage | null;
}

export type DigestTrialResumeState = 'none' | 'waiting' | 'sign-in' | 'opened';

export interface DigestTrialIntent {
  capture(location?: Pick<Location, 'href'>, replaceUrl?: (url: string) => void): boolean;
  isPending(): boolean;
  canResumeAfterReload(): boolean;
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
  let capturedSource: EmailDigestTrialSource = 's0';
  let cleanupPending = false;
  let lastClearedAt: number | null = null;
  let lastClearedSource: EmailDigestTrialSource = 's0';
  let promptedSignIn = false;

  const parseStoredPayload = (): { savedAt: number; source: EmailDigestTrialSource } | null => {
    let raw: string | null = null;
    try {
      raw = storage?.getItem(PENDING_DIGEST_TRIAL_KEY) ?? null;
    } catch {
      return null;
    }
    if (raw === null) return null;
    const [tsPart, srcPart] = raw.split(':');
    const savedAt = Number(tsPart);
    if (!Number.isFinite(savedAt)) return null;
    return { savedAt, source: srcPart === 's1' ? 's1' : 's0' };
  };

  const serializePayload = (ts: number, source: EmailDigestTrialSource): string =>
    source === 's1' ? `${ts}:s1` : String(ts);

  const hasFreshStored = (): boolean => {
    if (!storage) return false;
    const raw = storage.getItem(PENDING_DIGEST_TRIAL_KEY);
    if (raw === null) return false;
    const [tsPart] = raw.split(':');
    const savedAt = Number(tsPart);
    return Number.isFinite(savedAt) && now() - savedAt <= PENDING_DIGEST_TRIAL_TTL_MS;
  };

  const removeStored = (): boolean => {
    if (!storage) return true;
    try {
      storage.removeItem(PENDING_DIGEST_TRIAL_KEY);
      cleanupPending = false;
      return true;
    } catch {
      try {
        if (!hasFreshStored()) {
          cleanupPending = false;
          return true;
        }
      } catch {
        // Cannot verify storage is empty/expired; fail closed until cleanup succeeds.
      }
      cleanupPending = true;
      return false;
    }
  };

  const clear = (): void => {
    capturedAt = null;
    removeStored();
  };

  const storedFresh = (): boolean => {
    if (cleanupPending) return false;
    const parsed = parseStoredPayload();
    if (parsed === null) return false;
    if (now() - parsed.savedAt <= PENDING_DIGEST_TRIAL_TTL_MS) {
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
      const utmContent = url.searchParams.get('utm_content');
      capturedSource = utmContent === 's1' ? 's1' : 's0';
      url.searchParams.delete(DIGEST_TRIAL_ACTION_PARAM);
      const replace =
        replaceUrl ?? ((next: string) => window.history.replaceState(window.history.state, '', next));
      try {
        replace(url.toString());
      } catch {
        // History API unavailable.
      }
      cleanupPending = false;
      capturedAt = now();
      lastClearedAt = null;
      try {
        storage?.setItem(PENDING_DIGEST_TRIAL_KEY, serializePayload(capturedAt, capturedSource));
      } catch {
        // Storage unavailable; in-memory capture keeps working for this load.
      }
      return true;
    },

    isPending,

    canResumeAfterReload() {
      if (cleanupPending) return removeStored();
      if (!capturedFresh()) return !cleanupPending;
      const stored = parseStoredPayload();
      return stored?.savedAt === capturedAt && stored?.source === capturedSource;
    },

    resume() {
      if (!isPending()) return 'none';
      const auth = deps.getAuth();
      if (auth.isPending) return 'waiting';
      if (auth.userId) {
        const stored = parseStoredPayload();
        const resolvedSource = capturedAt !== null ? capturedSource : (stored?.source ?? 's0');
        lastClearedAt = capturedAt ?? stored?.savedAt ?? null;
        lastClearedSource = resolvedSource;
        clear();
        if (resolvedSource === 's1') {
          deps.openTrialConfirm(auth.userId, 's1');
        } else {
          deps.openTrialConfirm(auth.userId);
        }
        return 'opened';
      }
      if (deps.isSignInReady && !deps.isSignInReady()) {
        return 'waiting';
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
      cleanupPending = false;
      capturedAt = lastClearedAt;
      capturedSource = lastClearedSource;
      lastClearedAt = null;
      try {
        storage?.setItem(PENDING_DIGEST_TRIAL_KEY, serializePayload(capturedAt, capturedSource));
      } catch {
        // Storage unavailable; in-memory capture keeps working for this load.
      }
      return true;
    },
  };
}
