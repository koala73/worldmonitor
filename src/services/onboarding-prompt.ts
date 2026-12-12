/**
 * One onboarding prompt per page load (KTD6): the Pro activation interstitial,
 * then the mission picker for brand-new desktop visitors, then the About-you
 * card. This module decides whether the About-you card may open, and carries
 * the activation controller's decision to it.
 *
 * Imports only the pure questionnaire module, so `tsx --test` can load it
 * without Vite or the DOM.
 */
import {
  ABOUT_YOU_KEY_QUESTIONS,
  ABOUT_YOU_QUESTION_ORDER,
  type AboutYouQuestionId,
} from '../../shared/audience-profile';

/** Mirrors the return value of Convex `audienceProfile:getStatus`. */
export interface AboutYouStatus {
  status: 'due' | 'answered' | 'skipped';
  answers: Partial<Record<AboutYouQuestionId, string>>;
  keyQuestionsComplete: boolean;
  returnDue: boolean;
}

export type ActivationPromptDecision = 'will-open' | 'not-due' | 'unknown';
export type D0PromptDecision = 'will-open' | 'not-due' | 'unknown';

export interface AboutYouPromptInput {
  signedIn: boolean;
  /** `null` when the status could not be read: abstain. */
  status: AboutYouStatus | null;
  activation: ActivationPromptDecision;
  /** Optional D0 post-signup screen decision; defaults to `'not-due'` when omitted. */
  d0?: D0PromptDecision;
  missionPickerDue: boolean;
  modalOpen: boolean;
}

export type AboutYouPromptDecision =
  | { kind: 'none' }
  | { kind: 'about-you'; mode: 'full' | 'return'; questions: AboutYouQuestionId[] };

export function decideAboutYouPrompt(input: AboutYouPromptInput): AboutYouPromptDecision {
  const { signedIn, status, activation, d0 = 'not-due', missionPickerDue, modalOpen } = input;
  if (!signedIn || status === null) return { kind: 'none' };
  // Anything short of a definite "not opening" from higher-priority prompts abstains.
  if (activation !== 'not-due' || d0 !== 'not-due' || missionPickerDue || modalOpen) {
    return { kind: 'none' };
  }
  if (status.status === 'due') return { kind: 'about-you', mode: 'full', questions: [...ABOUT_YOU_QUESTION_ORDER] };
  if (status.status === 'answered' && status.returnDue) {
    const empty = ABOUT_YOU_KEY_QUESTIONS.filter((id) => status.answers[id] === undefined);
    if (empty.length > 0) return { kind: 'about-you', mode: 'return', questions: empty };
  }
  return { kind: 'none' };
}

interface PromptDecisionBarrier<T extends string> {
  report: (decision: T) => void;
  forceReport: (decision: T) => void;
  wait: (timeoutMs: number) => Promise<T | 'unknown'>;
  get: () => T | null;
  reset: () => void;
}

function createPromptDecisionBarrier<T extends string>(options?: {
  ignoreReport?: (current: T | null, next: T) => boolean;
}): PromptDecisionBarrier<T> {
  let current: T | null = null;
  let pendingWaiters: Array<(decision: T) => void> = [];

  const apply = (decision: T): void => {
    current = decision;
    const pending = pendingWaiters;
    pendingWaiters = [];
    for (const resolve of pending) resolve(decision);
  };

  return {
    report(decision: T): void {
      if (options?.ignoreReport?.(current, decision)) return;
      apply(decision);
    },
    forceReport: apply,
    wait(timeoutMs: number): Promise<T | 'unknown'> {
      if (current !== null) return Promise.resolve(current);
      return new Promise((resolve) => {
        const waiter = (decision: T): void => {
          clearTimeout(timer);
          resolve(decision);
        };
        const timer = setTimeout(() => {
          pendingWaiters = pendingWaiters.filter((w) => w !== waiter);
          resolve('unknown');
        }, timeoutMs);
        pendingWaiters.push(waiter);
      });
    },
    get: () => current,
    reset(): void {
      current = null;
      pendingWaiters = [];
    },
  };
}

const activationBarrier = createPromptDecisionBarrier<Exclude<ActivationPromptDecision, 'unknown'>>();
const d0Barrier = createPromptDecisionBarrier<Exclude<D0PromptDecision, 'unknown'>>({
  ignoreReport: (current, next) => current === 'will-open' && next === 'not-due',
});
let d0ReservationOwner: symbol | null = null;

export interface D0PromptReservation {
  /** Give the slot back and publish `not-due`: D0 will not open on this load. */
  release(): void;
  /**
   * Give the slot back and publish nothing: D0 will retry. `not-due` would tell
   * About-you and the mission picker it is not coming, and they would open
   * under it.
   */
  defer(): void;
}

/**
 * Reserve the D0 prompt slot on this page load. Returns `null` if a D0/trial
 * prompt has already reserved or opened. Only the returned handle may release
 * its own reservation back to `'not-due'` if an async guard or import aborts
 * before mounting; unrelated `reportD0PromptDecision('not-due')` calls remain
 * ignored while the reservation is held.
 */
export function reserveD0Prompt(): D0PromptReservation | null {
  if (d0Barrier.get() === 'will-open') return null;
  const owner = Symbol('d0-prompt-reservation');
  d0ReservationOwner = owner;
  d0Barrier.report('will-open');
  return {
    release(): void {
      if (d0ReservationOwner !== owner) return;
      d0ReservationOwner = null;
      d0Barrier.forceReport('not-due');
    },
    defer(): void {
      if (d0ReservationOwner !== owner) return;
      d0ReservationOwner = null;
      // No waiter is pending while the decision is 'will-open' (wait() returns it
      // at once), so the reset drops none.
      d0Barrier.reset();
    },
  };
}

/** Called by the Pro activation controller once it knows whether it opens. */
export const reportActivationPromptDecision = activationBarrier.report;

/** The activation decision, or `unknown` when none arrives within `timeoutMs`. */
export const waitForActivationPromptDecision = activationBarrier.wait;

export const reportD0PromptDecision = d0Barrier.report;
export const waitForD0PromptDecision = d0Barrier.wait;
export const getD0PromptDecision = d0Barrier.get;
export function _resetD0PromptDecisionForTests(): void {
  d0ReservationOwner = null;
  d0Barrier.reset();
}

/** The part of a mounted prompt the account binding touches. */
export interface AccountBoundPrompt {
  readonly isConnected: boolean;
  remove(): void;
}

/** The auth snapshot shape the binding reads. */
export interface PromptAuthSnapshot {
  user: { id: string } | null;
  isPending: boolean;
}

/**
 * Keep a prompt tied to the account it was opened for. Its callbacks write
 * against `userId`, so after sign-out or an account switch every save would be
 * rejected; the prompt is removed instead (not skipped: the original account
 * never answered). Returns a dispose for teardown.
 */
export function bindPromptToAccount(
  prompt: AccountBoundPrompt,
  userId: string,
  subscribe: (listener: (state: PromptAuthSnapshot) => void) => () => void,
): () => void {
  let unsubscribe: (() => void) | null = null;
  let done = false;
  const stop = (): void => {
    done = true;
    unsubscribe?.();
    unsubscribe = null;
  };
  unsubscribe = subscribe((state) => {
    if (done) return;
    if (!prompt.isConnected) {
      stop();
      return;
    }
    if (state.isPending || state.user?.id === userId) return;
    prompt.remove();
    stop();
  });
  // A subscribe that fires synchronously may have finished before it returned.
  if (done) {
    unsubscribe?.();
    unsubscribe = null;
  }
  return () => {
    if (prompt.isConnected) prompt.remove();
    stop();
  };
}

/**
 * The About-you card and the passkey offer are both non-modal bottom-corner
 * surfaces, so `isModalOpen` sees neither. On mobile they share the area above
 * the tab bar, and the passkey offer sits on top. Each one treats the other as
 * blocking: the passkey offer defers or hides until the card closes, and the
 * card abstains for this load when an offer is present. A hidden offer still
 * counts, because it restores itself when its overlay closes.
 *
 * The card id is repeated rather than imported: services must not import
 * components. `tests/dom/passkey-offer-controller-overlay-retry.test.mts` mounts
 * the card by `ABOUT_YOU_CARD_ID`, so drift fails that test.
 */
export interface PromptProbeDocument {
  querySelector: (selector: string) => unknown;
}

export function isAboutYouCardPresent(doc: PromptProbeDocument): boolean {
  return doc.querySelector('#wm-about-you-card') != null;
}

export function isPasskeyOfferPresent(doc: PromptProbeDocument): boolean {
  return doc.querySelector('.passkey-offer-prompt') != null;
}

export function isSignupLifecycleOverlayPresent(doc: PromptProbeDocument): boolean {
  return doc.querySelector('#wm-signup-lifecycle-overlay') != null;
}
