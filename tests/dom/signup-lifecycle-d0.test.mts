import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _resetD0PromptDecisionForTests,
  decideAboutYouPrompt,
  reportD0PromptDecision,
  waitForD0PromptDecision,
} from '@/services/onboarding-prompt';
import {
  createDigestTrialIntent,
  isCheckoutOrProFlow,
  type StartDigestTrialResult,
} from '@/services/signup-lifecycle';
import {
  mountSignupLifecycleOverlay,
  SIGNUP_LIFECYCLE_OVERLAY_ID,
  type SignupLifecycleOverlayDeps,
} from '@/components/SignupLifecycleOverlay';

function makeOverlayDeps(
  overrides: Partial<SignupLifecycleOverlayDeps> = {},
): SignupLifecycleOverlayDeps {
  return {
    startTrial: vi.fn(
      async (): Promise<StartDigestTrialResult> => ({
        ok: true,
        startedAt: Date.parse('2026-12-10T12:00:00Z'),
        endsAt: Date.parse('2026-12-17T12:00:00Z'),
        pausedRealtimeAlerts: false,
      }),
    ),
    followCountry: vi.fn(async () => ({ ok: true as const })),
    markAction: vi.fn(async () => true),
    openNotificationsSettings: vi.fn(),
    ...overrides,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe('Signup Lifecycle D0 & ?action=start-digest-trial (#11549)', () => {
  afterEach(() => {
    document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)?.remove();
    _resetD0PromptDecisionForTests();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('coordinates onboarding-prompt D0 barrier so About-you waits and abstains when D0 opens', async () => {
    const waiting = waitForD0PromptDecision(500);
    reportD0PromptDecision('will-open');
    expect(await waiting).toBe('will-open');

    const baseStatus = {
      status: 'due' as const,
      answers: {},
      keyQuestionsComplete: false,
      returnDue: false,
    };
    expect(
      decideAboutYouPrompt({
        signedIn: true,
        status: baseStatus,
        activation: 'not-due',
        d0: 'will-open',
        missionPickerDue: false,
        modalOpen: false,
      }),
    ).toEqual({ kind: 'none' });

    expect(
      decideAboutYouPrompt({
        signedIn: true,
        status: baseStatus,
        activation: 'not-due',
        d0: 'unknown',
        missionPickerDue: false,
        modalOpen: false,
      }),
    ).toEqual({ kind: 'none' });

    expect(
      decideAboutYouPrompt({
        signedIn: true,
        status: baseStatus,
        activation: 'not-due',
        d0: 'not-due',
        missionPickerDue: false,
        modalOpen: false,
      }).kind,
    ).toBe('about-you');
  });

  it('mounts D0 overlay with blocking reload policy, starts trial, follows a country, and records actions', async () => {
    const deps = makeOverlayDeps({
      startTrial: vi.fn(async () => ({
        ok: true as const,
        startedAt: Date.parse('2026-12-10T12:00:00Z'),
        endsAt: Date.parse('2026-12-17T12:00:00Z'),
        pausedRealtimeAlerts: true,
      })),
    });

    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      deps,
    });
    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    expect(el).not.toBeNull();
    expect(el.getAttribute('data-reload-policy')).toBe('blocking');
    expect(el.getAttribute('role')).toBe('dialog');
    expect(el.getAttribute('aria-modal')).toBe('true');

    // Does not start trial automatically on mount
    expect(deps.startTrial).not.toHaveBeenCalled();

    // Follow a country via quick chip
    const uaChip = el.querySelector<HTMLButtonElement>('[data-lifecycle-country="UA"]')!;
    expect(uaChip.getAttribute('data-umami-event')).toBe('lifecycle-d0-follow-country');
    uaChip.click();
    await flush();
    expect(deps.followCountry).toHaveBeenCalledWith('UA');
    expect(deps.markAction).toHaveBeenCalledWith('country_followed');

    // Explicit click starts the 7-day trial and renders paused-realtime notice
    const startBtn = el.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.getAttribute('data-umami-event')).toBe('lifecycle-d0-start-trial');
    startBtn.click();
    await flush();
    expect(deps.startTrial).toHaveBeenCalledWith('d0');
    expect(deps.markAction).toHaveBeenCalledWith('trial_started');
    expect(el.textContent).toContain('real-time alerts');

    // Dismiss removes overlay and records dismiss
    const dismissBtn = el.querySelector<HTMLButtonElement>('[data-lifecycle-dismiss]')!;
    expect(dismissBtn.getAttribute('data-umami-event')).toBe('lifecycle-d0-dismiss');
    dismissBtn.click();
    await flush();
    expect(document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)).toBeNull();
    expect(deps.markAction).toHaveBeenCalledWith('dismissed');
    handle.close();
  });

  it('renders a non-retryable terminal state on lapsed-Pro or already-used trial errors', async () => {
    const deps = makeOverlayDeps({
      startTrial: vi.fn(async () => ({
        ok: false as const,
        code: 'PRO_OR_LAPSED_PRO' as const,
        message: 'This account is not eligible for the 7-day Pro digest trial.',
        terminal: true,
      })),
    });

    mountSignupLifecycleOverlay({
      mode: 's0-confirm',
      emailVerified: true,
      deps,
    });
    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    expect(deps.startTrial).not.toHaveBeenCalled();

    const startBtn = el.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    startBtn.click();
    await flush();
    expect(deps.startTrial).toHaveBeenCalledWith('s0');
    expect(startBtn.disabled).toBe(true);
    expect(el.textContent).toContain('not eligible');
  });

  it('strips ?action=start-digest-trial, handles logged-out sign-in + OAuth redirect + SecurityError storage', () => {
    let authState: { isPending: boolean; userId: string | null } = {
      isPending: false,
      userId: null,
    };
    const openSignIn = vi.fn();
    const openTrialConfirm = vi.fn();
    const replacedUrls: string[] = [];

    // 1. Storage throws SecurityError (privacy/blocked browser): in-memory resume still works
    const throwingStorage = {
      getItem: () => {
        throw new DOMException('blocked', 'SecurityError');
      },
      setItem: () => {
        throw new DOMException('blocked', 'SecurityError');
      },
      removeItem: () => {
        throw new DOMException('blocked', 'SecurityError');
      },
    };
    const intentBlockedStorage = createDigestTrialIntent({
      getAuth: () => authState,
      openSignIn,
      openTrialConfirm,
      storage: throwingStorage,
    });

    const captured = intentBlockedStorage.capture(
      {
        href: 'https://www.worldmonitor.app/dashboard?action=start-digest-trial&utm_source=email&utm_content=s0',
      },
      (next) => replacedUrls.push(next),
    );
    expect(captured).toBe(true);
    expect(replacedUrls[0]).toBe(
      'https://www.worldmonitor.app/dashboard?utm_source=email&utm_content=s0',
    );
    expect(intentBlockedStorage.resume()).toBe('sign-in');
    expect(openSignIn).toHaveBeenCalledTimes(1);
    expect(openTrialConfirm).not.toHaveBeenCalled();

    // User completes in-place Clerk sign-in -> resumes and opens explicit confirmation
    authState = { isPending: false, userId: 'user_s0_1' };
    expect(intentBlockedStorage.resume()).toBe('opened');
    expect(openTrialConfirm).toHaveBeenCalledWith('user_s0_1');
    expect(intentBlockedStorage.isPending()).toBe(false);

    // 2. Post-OAuth reload restores intent from sessionStorage
    const memStore = new Map<string, string>();
    const mapStorage = {
      getItem: (k: string) => memStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        memStore.set(k, v);
      },
      removeItem: (k: string) => {
        memStore.delete(k);
      },
    };
    const beforeRedirect = createDigestTrialIntent({
      getAuth: () => ({ isPending: false, userId: null }),
      openSignIn: vi.fn(),
      openTrialConfirm: vi.fn(),
      storage: mapStorage,
    });
    expect(
      beforeRedirect.capture(
        { href: 'https://www.worldmonitor.app/dashboard?action=start-digest-trial' },
        () => undefined,
      ),
    ).toBe(true);

    const openAfterOAuth = vi.fn();
    const afterRedirect = createDigestTrialIntent({
      getAuth: () => ({ isPending: false, userId: 'user_oauth_2' }),
      openSignIn: vi.fn(),
      openTrialConfirm: openAfterOAuth,
      storage: mapStorage,
    });
    expect(afterRedirect.isPending()).toBe(true);
    expect(afterRedirect.resume()).toBe('opened');
    expect(openAfterOAuth).toHaveBeenCalledWith('user_oauth_2');
  });

  it('suppresses D0 during /pro and checkout flows', () => {
    expect(isCheckoutOrProFlow({ pathname: '/pro', search: '' })).toBe(true);
    expect(
      isCheckoutOrProFlow({ pathname: '/dashboard', search: '?checkoutProduct=pdt_123' }),
    ).toBe(true);
    expect(
      isCheckoutOrProFlow({ pathname: '/dashboard', search: '?checkout=success' }),
    ).toBe(true);
    expect(isCheckoutOrProFlow({ pathname: '/dashboard', search: '?country=UA' })).toBe(
      false,
    );
  });
});
