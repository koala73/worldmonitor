/**
 * When the Day-0 overlay opens after a signup.
 *
 * 1. A late activation decision. D0 waits up to 8 s for the Pro activation
 *    controller, which decides on the first entitlement snapshot. On a slow
 *    phone that snapshot can land after the wait; D0 must then open when the
 *    decision arrives, not on the next auth emission about 45 s later.
 *
 * 2. The soft-wall Follow confirmation toast. A visitor who follows a country
 *    or beat from a soft wall signs up, and the resumed follow (ending in the
 *    toast) and D0 both wait on that same snapshot. In a production drive D0
 *    mounted 70 ms after the toast, at the same z-index, and covered it. In later drives D0 was ready before the toast
 *    existed. The toast goes first; D0 holds while the follow is still
 *    resolving (at most 30 s) or its toast is on screen, then opens once the
 *    toast is gone. While it holds, D0 publishes no decision, so About-you and
 *    the mission picker do not open under it.
 *
 * These tests drive the real `maybeOpenD0LifecycleOverlay`; only auth,
 * entitlement, the Convex D0 state load and the activation decision are stubbed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const USER_ID = 'user-d0-toast';
// undefined: a Convex deployment from before the field existed.
let d0Eligible: boolean | undefined = true;
const markShown = vi.fn(async (_userId: string) => true);
const markAction = vi.fn(async (_userId: string, _action: string) => true);

vi.mock('@/services/auth-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/auth-state')>()),
  getAuthState: () => ({ isPending: false, user: { id: USER_ID } }),
  subscribeAuthState: (fn: (s: { isPending: boolean; user: { id: string } | null }) => void) => {
    fn({ isPending: false, user: { id: USER_ID } });
    return () => {};
  },
}));

vi.mock('@/services/entitlements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/entitlements')>()),
  isEntitled: () => false,
}));

vi.mock('@/services/signup-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/signup-lifecycle')>()),
  loadD0LifecycleState: async () => ({
    followPromptEligible: d0Eligible,
    cohort: 'treatment' as const,
    d0ShownAt: null,
    d0Action: null,
    followedCountries: [],
    followedBeats: [],
    emailVerified: true,
  }),
  markD0Shown: (userId: string) => markShown(userId),
  markD0Action: (userId: string, action: string) => markAction(userId, action),
}));

type ActivationWait = (timeoutMs: number) => Promise<'will-open' | 'not-due' | 'unknown'>;
const activationWait = vi.fn<ActivationWait>(async () => 'not-due');

// Runs once right after D0 takes its reservation, i.e. during the chunk imports.
let onReserve: (() => void) | null = null;

vi.mock('@/services/onboarding-prompt', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/services/onboarding-prompt')>();
  return {
    ...real,
    waitForActivationPromptDecision: (timeoutMs: number) => activationWait(timeoutMs),
    reserveD0Prompt: () => {
      const reservation = real.reserveD0Prompt();
      const hook = onReserve;
      onReserve = null;
      hook?.();
      return reservation;
    },
  };
});

const { EventHandlerManager } = await import('@/app/event-handlers');
const { _resetD0PromptDecisionForTests, waitForD0PromptDecision } = await import('@/services/onboarding-prompt');
const { capturePendingCountryFollow, consumePendingCountryFollow } = await import('@/services/soft-wall');
const { dismissFollowConfirmToast, showFollowConfirmToast, showFollowRetryToast } = await import('@/components/FollowConfirmToast');
const { SIGNUP_LIFECYCLE_OVERLAY_ID } = await import('@/components/SignupLifecycleOverlay');

type D0Manager = {
  maybeOpenD0LifecycleOverlay(): Promise<void>;
  isD0HeldBySoftWallFollow(): boolean;
  destroy(): void;
};

const d0Open = (): boolean => document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID) !== null;

let manager: D0Manager;

beforeEach(() => {
  document.body.replaceChildren();
  sessionStorage.clear();
  _resetD0PromptDecisionForTests();
  activationWait.mockReset().mockResolvedValue('not-due');
  d0Eligible = true;
  markShown.mockClear();
  markAction.mockClear();
  const container = document.createElement('div');
  document.body.appendChild(container);
  manager = new EventHandlerManager(
    {
      container,
      isDestroyed: false,
      isDesktopApp: false,
      isMobile: false,
      initialCheckoutOrProFlow: false,
      panels: {},
      panelSettings: {},
      mapLayers: {},
    } as never,
    {} as never,
  ) as unknown as D0Manager;
});

afterEach(() => {
  onReserve = null;
  // Cancels D0's retry and unbinds its prompts before the DOM goes, so nothing
  // from this test can mount during the next one.
  manager.destroy();
  dismissFollowConfirmToast();
  document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)?.remove();
  sessionStorage.clear();
  _resetD0PromptDecisionForTests();
  vi.useRealTimers();
});

describe('Day-0 follow screen', () => {
  it('opens with follow actions and no trial, and records that it was shown and dismissed', async () => {
    await manager.maybeOpenD0LifecycleOverlay();
    await vi.waitFor(() => expect(d0Open()).toBe(true));
    const overlay = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    expect(overlay.querySelector('[data-lifecycle-country]')).not.toBeNull();
    expect(overlay.querySelector('[data-lifecycle-beat]')).not.toBeNull();
    expect(overlay.querySelector('[data-lifecycle-start-trial]')).toBeNull();
    expect(overlay.textContent).not.toMatch(/trial|7[- ]day/i);
    expect(markShown).toHaveBeenCalledExactlyOnceWith(USER_ID);

    overlay.querySelector<HTMLButtonElement>('[data-lifecycle-dismiss]')!.click();
    expect(d0Open()).toBe(false);
    expect(markAction).toHaveBeenCalledExactlyOnceWith(USER_ID, 'dismissed');
  });

  it('stays closed and unrecorded for an account the server does not offer it to', async () => {
    d0Eligible = false;
    await manager.maybeOpenD0LifecycleOverlay();
    expect(d0Open()).toBe(false);
    expect(markShown).not.toHaveBeenCalled();
    expect(await waitForD0PromptDecision(50)).toBe('not-due');
  });

  it('asks again later when Convex does not send the field yet', async () => {
    d0Eligible = undefined;
    await manager.maybeOpenD0LifecycleOverlay();
    expect(d0Open()).toBe(false);
    d0Eligible = true;
    await manager.maybeOpenD0LifecycleOverlay();
    await vi.waitFor(() => expect(d0Open()).toBe(true));
  });

  it('does not ask again after the server refused', async () => {
    d0Eligible = false;
    await manager.maybeOpenD0LifecycleOverlay();
    d0Eligible = true;
    await manager.maybeOpenD0LifecycleOverlay();
    expect(d0Open()).toBe(false);
  });
});

describe('Day-0 overlay and a late activation decision', () => {
  it('opens when the activation decision lands after the first wait timed out', async () => {
    let decide: (d: 'not-due') => void = () => {};
    const late = new Promise<'not-due'>((resolve) => { decide = resolve; });
    // First wait times out; any later wait gets the real decision when it lands.
    activationWait.mockResolvedValueOnce('unknown').mockImplementation(() => late);

    await manager.maybeOpenD0LifecycleOverlay();
    await new Promise((r) => setTimeout(r, 100));
    expect(d0Open()).toBe(false);
    // A D0 that will retry publishes nothing, so About-you and the mission
    // picker abstain instead of opening under it.
    expect(await waitForD0PromptDecision(50)).toBe('unknown');

    decide('not-due');
    await vi.waitFor(() => expect(d0Open()).toBe(true), { timeout: 2_000 });
  });

  it('stays closed when the late decision is that Pro onboarding opens', async () => {
    activationWait.mockResolvedValueOnce('unknown').mockResolvedValue('will-open');

    await manager.maybeOpenD0LifecycleOverlay();
    await new Promise((r) => setTimeout(r, 300));
    expect(d0Open()).toBe(false);
  });

  it('publishes not-due when it will not retry', async () => {
    activationWait.mockResolvedValue('will-open');

    await manager.maybeOpenD0LifecycleOverlay();
    expect(await waitForD0PromptDecision(50)).toBe('not-due');
  });
});

describe('Day-0 overlay waits for the soft-wall Follow toast', () => {
  it('opens at once when no soft-wall follow is in play', async () => {
    await manager.maybeOpenD0LifecycleOverlay();
    await vi.waitFor(() => expect(d0Open()).toBe(true));
  });

  it('holds while the Follow toast is on screen, then opens once it is dismissed', async () => {
    showFollowConfirmToast({ countryName: 'France', onStartTrial: () => {} });

    await manager.maybeOpenD0LifecycleOverlay();
    await new Promise((r) => setTimeout(r, 700));
    expect(d0Open()).toBe(false);
    expect(document.querySelector('.wm-follow-confirm-toast')).not.toBeNull();
    expect(await waitForD0PromptDecision(50)).toBe('unknown');

    dismissFollowConfirmToast();
    await vi.waitFor(() => expect(d0Open()).toBe(true), { timeout: 2_000 });
  });

  it('does not hold for a retry toast, which carries no trial offer and never auto-dismisses', async () => {
    showFollowRetryToast({ countryName: 'France', watchlistSaved: true, onRetry: () => {} });

    await manager.maybeOpenD0LifecycleOverlay();
    await vi.waitFor(() => expect(d0Open()).toBe(true), { timeout: 2_000 });
    expect(document.querySelector('.wm-follow-confirm-toast [data-action="retry-weekly-email"]')).not.toBeNull();
  });

  it('holds while the follow is still resolving, across the hand-off to its toast', async () => {
    expect(capturePendingCountryFollow('FR', 'France')).toBe(true);

    await manager.maybeOpenD0LifecycleOverlay();
    await new Promise((r) => setTimeout(r, 700));
    expect(d0Open()).toBe(false);

    // What SoftWallController does when the follow lands: consume, then toast,
    // in one tick.
    consumePendingCountryFollow();
    showFollowConfirmToast({ countryName: 'France', onStartTrial: () => {} });
    await new Promise((r) => setTimeout(r, 700));
    expect(d0Open()).toBe(false);

    dismissFollowConfirmToast();
    await vi.waitFor(() => expect(d0Open()).toBe(true), { timeout: 2_000 });
  });

  it('publishes nothing when the toast appears while D0 loads, then opens after it', async () => {
    onReserve = () => showFollowConfirmToast({ countryName: 'France', onStartTrial: () => {} });

    await manager.maybeOpenD0LifecycleOverlay();
    expect(d0Open()).toBe(false);
    expect(await waitForD0PromptDecision(50)).toBe('unknown');

    dismissFollowConfirmToast();
    await vi.waitFor(() => expect(d0Open()).toBe(true), { timeout: 2_000 });
  });

  it('gives a new pending follow a fresh hold after an earlier one ran out', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    expect(capturePendingCountryFollow('FR', 'France')).toBe(true);
    expect(manager.isD0HeldBySoftWallFollow()).toBe(true);

    vi.advanceTimersByTime(31_000);
    expect(manager.isD0HeldBySoftWallFollow()).toBe(false);

    // E.g. the next account on this page follows from a soft wall.
    expect(capturePendingCountryFollow('DE', 'Germany')).toBe(true);
    expect(manager.isD0HeldBySoftWallFollow()).toBe(true);
  });

  it('stops holding for a follow that never resolves', async () => {
    // E.g. the account hand-off stays pending: the controller gives up and
    // leaves the intent in sessionStorage, where it lives for 15 minutes.
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] });
    expect(capturePendingCountryFollow('FR', 'France')).toBe(true);

    await manager.maybeOpenD0LifecycleOverlay();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(d0Open()).toBe(false);

    await vi.advanceTimersByTimeAsync(15_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(d0Open()).toBe(true), { timeout: 2_000 });
  });
});
