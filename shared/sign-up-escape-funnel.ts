/**
 * Funnel for the "New here? Create an account" action on Clerk's sign-in code
 * card (`installSignInSignUpEscape`): the card is shown, the action is
 * clicked, and a sign-up that started from the action completes. Shown is the
 * denominator: an existing account also reaches the card and gets its code.
 *
 * Events carry the surface, never the email. The click writes a marker to
 * localStorage, which the dashboard and /pro share, so whichever surface first
 * sees the new account counts the completion once. Any account created within
 * the marker's max age counts, including one made through another sign-up
 * entry after the click was abandoned.
 *
 * Shared by the dashboard and /pro, which load Clerk and Umami separately.
 */

export type SignUpEscapeSurface = 'dashboard' | 'pro-page';

export type SignUpEscapeEvent =
  | 'sign-up-escape-shown'
  | 'sign-up-escape-clicked'
  | 'sign-up-escape-completed';

export const SIGN_UP_ESCAPE_MARKER_KEY = 'wm-sign-up-escape';

export const SIGN_UP_ESCAPE_MARKER_MAX_AGE_MS = 60 * 60_000;

const CLIENT_CLOCK_AHEAD_TOLERANCE_MS = 5_000;

// Matches the /pro funnel queue's flush poll: 500 ms for about 30 s.
const DELIVERY_RETRY_MS = 500;
const DELIVERY_MAX_RETRIES = 60;

type MarkerStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface SignUpEscapeFunnel {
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

interface ClickMarker {
  readonly surface: SignUpEscapeSurface;
  readonly at: number;
}

/** The stored click, or null when it is malformed or older than the max age. */
function readMarker(raw: string, now: number): ClickMarker | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { surface, at } = parsed as { surface?: unknown; at?: unknown };
  if (!isSurface(surface) || typeof at !== 'number' || !Number.isFinite(at)) return null;
  return now - at <= SIGN_UP_ESCAPE_MARKER_MAX_AGE_MS ? { surface, at } : null;
}

export function createSignUpEscapeFunnel(opts: {
  surface: SignUpEscapeSurface;
  track: (event: SignUpEscapeEvent, data: { surface: SignUpEscapeSurface }) => void;
  store?: () => MarkerStore | null;
  now?: () => number;
  /**
   * False while `track` would only queue in memory. The marker is then kept,
   * so a redirect (checkout on /pro) cannot lose the completion: this page
   * retries, and the other surface credits it if this page unloads first.
   */
  canDeliver?: () => boolean;
  schedule?: (cb: () => void) => void;
}): SignUpEscapeFunnel {
  const { surface, track } = opts;
  const store = opts.store ?? defaultStore;
  const now = opts.now ?? Date.now;
  const canDeliver = opts.canDeliver ?? (() => true);
  const schedule = opts.schedule ?? ((cb: () => void) => { setTimeout(cb, DELIVERY_RETRY_MS); });
  const seenAttempts = new Set<string>();
  // The marker whose verdict is waiting for delivery, and that verdict. While a
  // retry is scheduled other reports leave it be; once retries run out, the
  // next report restarts delivery with the same verdict.
  let pending: { raw: string; credit: SignUpEscapeSurface; retrying: boolean } | null = null;

  const withStore = <T>(fn: (s: MarkerStore) => T): T | null => {
    try {
      const s = store();
      return s ? fn(s) : null;
    } catch {
      // Storage blocked: the click still counts; its completion cannot be tied to it.
      return null;
    }
  };

  /**
   * Consume the marker this observation read and report its verdict. The
   * verdict is fixed when the sign-in is seen, so a delivery retry neither
   * re-applies the max age nor touches a marker a later click wrote, and a
   * later auth report cannot drop a verdict that is waiting to be delivered.
   */
  const settle = (raw: string, credit: SignUpEscapeSurface | null, retries: number): void => {
    if (credit !== null && !canDeliver()) {
      // A later click replaced the marker: this verdict no longer has one.
      if (withStore((s) => s.getItem(SIGN_UP_ESCAPE_MARKER_KEY)) !== raw) return;
      const retrying = retries < DELIVERY_MAX_RETRIES;
      pending = { raw, credit, retrying };
      if (retrying) schedule(() => settle(raw, credit, retries + 1));
      return;
    }
    const owned = withStore((s) => {
      if (s.getItem(SIGN_UP_ESCAPE_MARKER_KEY) !== raw) return false;
      s.removeItem(SIGN_UP_ESCAPE_MARKER_KEY);
      return true;
    });
    if (pending?.raw === raw) pending = null;
    if (owned && credit !== null) track('sign-up-escape-completed', { surface: credit });
  };

  const funnel: SignUpEscapeFunnel = {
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
      const held = pending;
      const observed = withStore((s) => {
        const raw = s.getItem(SIGN_UP_ESCAPE_MARKER_KEY);
        if (raw === null) return null;
        if (raw === held?.raw) return held.retrying ? null : { raw, credit: held.credit };
        const marker = readMarker(raw, now());
        if (marker !== null && createdAtMs === null) return null; // signed out: keep waiting
        const credit = marker !== null && createdAtMs !== null
          && createdAtMs >= marker.at - CLIENT_CLOCK_AHEAD_TOLERANCE_MS ? marker.surface : null;
        return { raw, credit };
      });
      if (observed) settle(observed.raw, observed.credit, 0);
    },
  };
  return funnel;
}
