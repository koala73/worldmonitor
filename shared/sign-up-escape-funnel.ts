/**
 * Funnel for the "New here? Create an account" action on Clerk's sign-in code
 * card (`installSignInSignUpEscape`): the card is shown, the action is
 * clicked, and a sign-up that started from the action completes. Shown is the
 * denominator: an existing account also reaches the card and gets its code.
 *
 * Every event carries only the surface where the action was clicked, never
 * the email. The click writes a marker to localStorage, which the dashboard
 * and /pro share, so whichever surface first sees the new account counts the
 * completion once.
 *
 * Shared by the dashboard and /pro, which load Clerk and Umami separately.
 */

export type SignUpEscapeSurface = 'dashboard' | 'pro-page';

export type SignUpEscapeEvent =
  | 'sign-up-escape-shown'
  | 'sign-up-escape-clicked'
  | 'sign-up-escape-completed';

export const SIGN_UP_ESCAPE_MARKER_KEY = 'wm-sign-up-escape';

/** A sign-up finished later than this after the click is not credited to it. */
export const SIGN_UP_ESCAPE_MARKER_MAX_AGE_MS = 60 * 60_000;

/** Tolerates a client clock ahead of Clerk's `createdAt`. */
const CREATED_AT_SKEW_MS = 5_000;

type MarkerStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface SignUpEscapeFunnel {
  /** The card got the action. Counted once per sign-in attempt id. */
  readonly shown: (attemptId: string | null) => void;
  readonly clicked: () => void;
  /** Auth state changed; `createdAtMs` is when Clerk created the signed-in account, null while signed out. */
  readonly signedIn: (createdAtMs: number | null) => void;
}

function isSurface(value: unknown): value is SignUpEscapeSurface {
  return value === 'dashboard' || value === 'pro-page';
}

function defaultStore(): MarkerStore | null {
  return typeof localStorage === 'undefined' ? null : localStorage;
}

export function createSignUpEscapeFunnel(opts: {
  surface: SignUpEscapeSurface;
  track: (event: SignUpEscapeEvent, data: { surface: SignUpEscapeSurface }) => void;
  store?: () => MarkerStore | null;
  now?: () => number;
}): SignUpEscapeFunnel {
  const { surface, track } = opts;
  const store = opts.store ?? defaultStore;
  const now = opts.now ?? Date.now;
  const seenAttempts = new Set<string>();

  const withStore = (fn: (s: MarkerStore) => void): void => {
    try {
      const s = store();
      if (s) fn(s);
    } catch {
      // Storage blocked: the click still counts; its completion cannot be tied to it.
    }
  };

  return {
    shown(attemptId) {
      const key = attemptId ?? '';
      if (seenAttempts.has(key)) return;
      seenAttempts.add(key);
      track('sign-up-escape-shown', { surface });
    },
    clicked() {
      track('sign-up-escape-clicked', { surface });
      withStore((s) => s.setItem(SIGN_UP_ESCAPE_MARKER_KEY, JSON.stringify({ surface, at: now() })));
    },
    signedIn(createdAtMs) {
      let credited: SignUpEscapeSurface | null = null;
      withStore((s) => {
        const raw = s.getItem(SIGN_UP_ESCAPE_MARKER_KEY);
        if (raw === null) return;
        let marker: { surface?: unknown; at?: unknown } | null = null;
        try {
          marker = JSON.parse(raw) as { surface?: unknown; at?: unknown };
        } catch {
          marker = null;
        }
        const at = typeof marker?.at === 'number' ? marker.at : Number.NaN;
        const valid = marker !== null && isSurface(marker.surface) && Number.isFinite(at)
          && now() - at <= SIGN_UP_ESCAPE_MARKER_MAX_AGE_MS;
        if (valid && createdAtMs === null) return; // still signed out: keep waiting
        s.removeItem(SIGN_UP_ESCAPE_MARKER_KEY);
        if (valid && createdAtMs !== null && createdAtMs >= at - CREATED_AT_SKEW_MS) {
          credited = marker!.surface as SignUpEscapeSurface;
        }
      });
      if (credited) track('sign-up-escape-completed', { surface: credited });
    },
  };
}
