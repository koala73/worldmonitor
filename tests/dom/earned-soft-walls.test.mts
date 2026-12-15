import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mountSignupLifecycleOverlay,
  SIGNUP_LIFECYCLE_OVERLAY_ID,
  type SignupLifecycleOverlayDeps,
} from '@/components/SignupLifecycleOverlay';
import {
  dismissWorkspaceSavePill,
  isWorkspaceSavePillPresent,
  mountWorkspaceSavePill,
  WORKSPACE_SAVE_PILL_ID,
} from '@/components/WorkspaceSavePill';
import { createCountryBriefSoftWall } from '@/components/CountryBriefSoftWall';
import {
  dismissFollowConfirmToast,
  dismissWorkspaceSaveRetryToast,
  FOLLOW_CONFIRM_TOAST_CLASS,
  WORKSPACE_SAVE_RETRY_TOAST_CLASS,
} from '@/components/FollowConfirmToast';
import { SoftWallController } from '@/app/soft-wall-controller';
import { CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT } from '@/utils/cloud-prefs-events';
import {
  capturePendingCountryFollow,
  consumePendingCountryFollow,
  consumeSoftWallAttribution,
  isSoftWallOnCooldown,
  peekPendingCountryFollow,
  SOFT_WALL_INTENT_TTL_MS,
  recordSoftWallAttribution,
} from '@/services/soft-wall';
import { __setClerkInstanceForTests } from '@/services/clerk';
import { __setConvexClientForTests, waitForUserRecordEnsured } from '@/services/convex-client';

function makeOverlayDeps(
  overrides: Partial<SignupLifecycleOverlayDeps> = {},
): SignupLifecycleOverlayDeps {
  return {
    startTrial: vi.fn(async () => ({
      ok: true as const,
      startedAt: Date.parse('2026-12-10T12:00:00Z'),
      endsAt: Date.parse('2026-12-17T12:00:00Z'),
      pausedRealtimeAlerts: false,
    })),
    followCountry: vi.fn(async () => ({ ok: true as const })),
    markAction: vi.fn(async () => true),
    openNotificationsSettings: vi.fn(),
    ...overrides,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe('Earned soft-walls & pre-selected Day-0 digest trial (#12148)', () => {
  afterEach(() => {
    document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)?.remove();
    dismissWorkspaceSavePill();
    dismissFollowConfirmToast();
    dismissWorkspaceSaveRetryToast();
    document.body.innerHTML = '';
    localStorage.clear();
    sessionStorage.clear();
    delete (window as { umami?: unknown }).umami;
    __setConvexClientForTests(null);
    __setClerkInstanceForTests(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('pre-selects the most recently viewed country in SignupLifecycleOverlay and follows it on 1-click trial start', async () => {
    const deps = makeOverlayDeps();
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      recentCountryCode: 'JP',
      deps,
    });

    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    const startBtn = el.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.getAttribute('data-lifecycle-selected-country')).toBe('JP');
    expect(startBtn.textContent).toBe(
      'Start 7-day Pro Daily Brief for Japan',
    );
    // Price terms are a separate line under the button, tied to it for
    // screen readers, not a parenthetical in the label.
    const note = el.querySelector<HTMLElement>('.wm-lifecycle-cta-note')!;
    expect(note.textContent).toBe('FreeNo card · stops by itself after 7 days');
    expect(startBtn.getAttribute('aria-describedby')).toBe(note.id);

    const jpChip = el.querySelector<HTMLButtonElement>('[data-lifecycle-country="JP"]')!;
    expect(jpChip).not.toBeNull();
    expect(jpChip.getAttribute('aria-pressed')).toBe('true');

    startBtn.click();
    await flush();

    expect(deps.followCountry).toHaveBeenCalledWith('JP');
    expect(deps.startTrial).toHaveBeenCalledWith('d0');
    const followOrder = (deps.followCountry as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    const trialOrder = (deps.startTrial as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    expect(followOrder).toBeLessThan(trialOrder);
    expect(deps.markAction).toHaveBeenCalledWith('trial_started');
    handle.close();
  });

  it('leaves the country unselected until a chip is clicked', async () => {
    const deps = makeOverlayDeps();
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      recentCountryCode: null,
      deps,
    });

    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    const startBtn = el.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.hasAttribute('data-lifecycle-selected-country')).toBe(false);
    expect(el.querySelector('[data-lifecycle-country][aria-pressed="true"]')).toBeNull();
    expect(startBtn.textContent).toBe('Start 7-day Pro Daily Brief (Global)');

    const uaChip = el.querySelector<HTMLButtonElement>('[data-lifecycle-country="UA"]')!;
    uaChip.click();
    await flush();

    expect(startBtn.getAttribute('data-lifecycle-selected-country')).toBe('UA');
    expect(startBtn.textContent).toBe(
      'Start 7-day Pro Daily Brief for Ukraine',
    );
    expect(deps.followCountry).toHaveBeenCalledWith('UA');
    handle.close();
  });

  it.each([
    ['a started trial', { ok: true as const, startedAt: 0, endsAt: Date.parse('2026-12-17T12:00:00Z'), pausedRealtimeAlerts: false }, true],
    ['a terminal refusal', { ok: false as const, code: 'UNAUTHENTICATED' as const, message: 'Sign in again.', terminal: true }, true],
    ['a retryable failure', { ok: false as const, code: 'UNKNOWN' as const, message: 'Try again.', terminal: false }, false],
  ])('hides the trial price note after %s only when the offer is over', async (_label, result, hidden) => {
    const deps = makeOverlayDeps({ startTrial: vi.fn(async () => result) });
    const handle = mountSignupLifecycleOverlay({ mode: 'd0', emailVerified: true, recentCountryCode: 'JP', deps });
    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    const note = el.querySelector<HTMLElement>('.wm-lifecycle-cta-note')!;
    expect(note.hidden).toBe(false);
    el.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!.click();
    await flush();
    expect(note.hidden).toBe(hidden);
    handle.close();
  });

  it('mounts WorkspaceSavePill, emits Umami telemetry, records attribution on CTA, and enforces cooldown on dismiss', () => {
    const events: Array<{ event: string; data?: Record<string, unknown> }> = [];
    (window as { umami?: { track: (e: string, d?: Record<string, unknown>) => void } }).umami = {
      track: (event, data) => events.push({ event, data }),
    };

    const openSignUp = vi.fn();
    mountWorkspaceSavePill({ openSignUp });

    expect(isWorkspaceSavePillPresent()).toBe(true);
    const pill = document.getElementById(WORKSPACE_SAVE_PILL_ID)!;
    expect(pill.querySelector('.update-toast-title')?.firstChild?.textContent).toBe('Save this workspace across devices');
    expect(pill.querySelector('.wm-workspace-save-tag')?.textContent).toBe('Free');
    expect(events).toEqual([{ event: 'soft-wall-shown', data: { trigger: 'workspace-save' } }]);

    pill.querySelector<HTMLButtonElement>('[data-soft-wall-action="cta"]')!.click();
    expect(openSignUp).toHaveBeenCalledTimes(1);
    expect(isWorkspaceSavePillPresent()).toBe(false);
    expect(consumeSoftWallAttribution()).toBe('workspace-save');
    expect(events).toContainEqual({ event: 'soft-wall-cta', data: { trigger: 'workspace-save' } });

    localStorage.clear();
    const onDismiss = vi.fn();
    mountWorkspaceSavePill({ openSignUp, onDismiss });
    document
      .getElementById(WORKSPACE_SAVE_PILL_ID)!
      .querySelector<HTMLButtonElement>('[data-soft-wall-action="dismiss"]')!
      .click();

    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(isWorkspaceSavePillPresent()).toBe(false);
    expect(isSoftWallOnCooldown('workspace-save')).toBe(true);
    expect(events).toContainEqual({
      event: 'soft-wall-dismissed',
      data: { trigger: 'workspace-save' },
    });
  });

  it('supports s0-confirm mode with recentCountryCode and followCountry, non-curated ISO-2 codes, and awaits in-flight chip follows', async () => {
    const s0Deps = makeOverlayDeps();
    const s0Handle = mountSignupLifecycleOverlay({
      mode: 's0-confirm',
      emailVerified: true,
      recentCountryCode: 'PT',
      deps: s0Deps,
    });
    const s0El = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    const s0Btn = s0El.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(s0Btn.textContent).toContain('Portugal');
    s0Btn.click();
    await flush();
    expect(s0Deps.followCountry).toHaveBeenCalledWith('PT');
    expect(s0Deps.startTrial).toHaveBeenCalledWith('s0');
    s0Handle.close();

    // Clicking a chip and immediately clicking Start must await the in-flight follow before startTrial
    let resolveFollow!: (res: { ok: true }) => void;
    const followCountry = vi.fn(
      () => new Promise<{ ok: true }>((resolve) => { resolveFollow = resolve; }),
    );
    const startTrial = vi.fn(async () => ({
      ok: true as const,
      startedAt: Date.parse('2026-12-10T12:00:00Z'),
      endsAt: Date.parse('2026-12-17T12:00:00Z'),
      pausedRealtimeAlerts: false,
    }));
    const d0Handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      recentCountryCode: 'US',
      deps: makeOverlayDeps({ followCountry, startTrial }),
    });
    const d0El = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    const uaChip = d0El.querySelector<HTMLButtonElement>('[data-lifecycle-country="UA"]')!;
    const startBtn = d0El.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    uaChip.click();
    startBtn.click();
    await flush();
    expect(followCountry).toHaveBeenCalledTimes(1);
    expect(startTrial).not.toHaveBeenCalled();

    resolveFollow({ ok: true });
    await flush();
    expect(startTrial).toHaveBeenCalledWith('d0');
    d0Handle.close();
  });

  it('does not invoke startTrial if SignupLifecycleOverlay is closed while pre-follow is pending', async () => {
    let resolveFollow!: (res: { ok: true }) => void;
    const followCountry = vi.fn(
      () => new Promise<{ ok: true }>((resolve) => { resolveFollow = resolve; }),
    );
    const startTrial = vi.fn(async () => ({
      ok: true as const,
      startedAt: Date.parse('2026-12-10T12:00:00Z'),
      endsAt: Date.parse('2026-12-17T12:00:00Z'),
      pausedRealtimeAlerts: false,
    }));
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      recentCountryCode: 'JP',
      deps: makeOverlayDeps({ followCountry, startTrial }),
    });
    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    el.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!.click();
    await flush();
    handle.close();
    resolveFollow({ ok: true });
    await flush();
    expect(startTrial).not.toHaveBeenCalled();
  });

  it('renders CountryBriefSoftWall follow bar and 3rd-brief banner, captures pending follow, restores focus on dismiss, and hides on sign-in', () => {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    document.body.appendChild(closeBtn);
    const openClerkAuth = vi.fn();
    const listeners = new Set<(state: { user: { id: string; name: string; email: string; role: 'free' } | null; isPending: boolean }) => void>();
    let currentAuth: { user: { id: string; name: string; email: string; role: 'free' } | null; isPending: boolean } = {
      user: null,
      isPending: false,
    };
    const subscribeAuth = (cb: (state: typeof currentAuth) => void): (() => void) => {
      cb(currentAuth);
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    };

    // 1st and 2nd opens: follow bar only
    for (let i = 0; i < 2; i += 1) {
      const sw = createCountryBriefSoftWall({
        country: 'Japan',
        code: 'JP',
        onRestoreFocus: () => closeBtn.focus(),
        openClerkAuth,
        subscribeAuth,
      });
      document.body.appendChild(sw.element);
      expect(sw.element.querySelector('[data-soft-wall="country-brief-follow"]')).not.toBeNull();
      expect(sw.element.querySelector('[data-soft-wall="country-brief-3rd"]')).toBeNull();
      sw.destroy();
      sw.element.remove();
    }

    // 3rd open: both follow bar and 3rd-brief banner appear
    const sw3 = createCountryBriefSoftWall({
      country: 'Ukraine',
      code: 'UA',
      onRestoreFocus: () => closeBtn.focus(),
      openClerkAuth,
      subscribeAuth,
    });
    document.body.appendChild(sw3.element);
    const followCta = sw3.element.querySelector<HTMLButtonElement>(
      '[data-soft-wall="country-brief-follow"] [data-soft-wall-action="cta"]',
    )!;
    const thirdBanner = sw3.element.querySelector('[data-soft-wall="country-brief-3rd"]')!;
    expect(thirdBanner).not.toBeNull();
    expect(followCta.textContent).toBe('Follow');
    expect(followCta.getAttribute('aria-label')).toBe('Follow Ukraine: weekly updates by email, free');
    const followBar = sw3.element.querySelector('[data-soft-wall="country-brief-follow"]')!;
    expect(followBar.querySelector('.wm-follow-prompt-name')?.textContent).toBe('Ukraine');
    expect(followBar.querySelector('.wm-follow-prompt-tag')?.textContent).toBe('Free');

    followCta.click();
    expect(openClerkAuth).toHaveBeenCalledWith(true);
    expect(consumePendingCountryFollow()?.countryCode).toBe('UA');
    expect(consumeSoftWallAttribution()).toBe('country-brief-follow');

    const dismissThird = thirdBanner.querySelector<HTMLButtonElement>('[data-soft-wall-action="dismiss"]')!;
    dismissThird.focus();
    dismissThird.click();
    expect(document.activeElement).toBe(closeBtn);
    expect(isSoftWallOnCooldown('country-brief-3rd')).toBe(true);

    // Signing in clears the remaining follow bar automatically
    currentAuth = { user: { id: 'u-1', name: 'Test', email: 't@example.com', role: 'free' }, isPending: false };
    for (const cb of listeners) cb(currentAuth);
    expect(sw3.element.children.length).toBe(0);
    sw3.destroy();
  });

  it('SoftWallController defers WorkspaceSavePill while modal is open and removes it on destroy()', () => {
    vi.useFakeTimers();
    let modalOpen = true;
    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => ({ user: null, isPending: false }),
      isModalOpen: () => modalOpen,
      openSignUp: vi.fn(),
      modalDeferPollMs: 100,
    });

    controller.maybeShowWorkspaceSavePill('toggle');
    controller.maybeShowWorkspaceSavePill('toggle');
    expect(isWorkspaceSavePillPresent()).toBe(false);

    modalOpen = false;
    vi.advanceTimersByTime(150);
    expect(isWorkspaceSavePillPresent()).toBe(true);

    controller.destroy();
    expect(isWorkspaceSavePillPresent()).toBe(false);
  });

  it('SoftWallController waits for CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT before confirming workspace save and offers retry on failure', async () => {
    const toasts: string[] = [];
    let syncState = 'pending';
    const syncNow = vi.fn(async () => {
      syncState = 'error';
    });
    let authUser: { id: string; name: string; email: string; role: 'free' } | null = {
      id: 'user-1',
      name: 'Test',
      email: 't@example.com',
      role: 'free',
    };

    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => ({ user: authUser, isPending: false }),
      loadCloudPrefsSync: async () => ({
        isCloudSyncEnabled: () => true,
        syncNow,
        getSyncState: () => syncState,
      }),
      showToast: (msg) => toasts.push(msg),
      workspaceSyncWaitMs: 500,
    });

    recordSoftWallAttribution('workspace-save');
    controller.handleAuthState({ user: authUser, isPending: false });
    await flush();
    expect(toasts).toEqual([]);

    // Sign-in handoff completes as synced -> confirmation toast fires without premature syncNow()
    window.dispatchEvent(
      new CustomEvent(CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT, {
        detail: {
          accountId: 'user-1',
          authGeneration: 1,
          handoffGeneration: 1,
          origin: 'sign-in',
          outcome: 'synced',
        },
      }),
    );
    await flush();
    expect(toasts).toEqual(['Workspace saved to your account.']);
    expect(syncNow).not.toHaveBeenCalled();

    // Error outcome triggers syncNow() fallback and renders retry toast when still not synced
    recordSoftWallAttribution('workspace-save');
    authUser = { id: 'user-2', name: 'Test 2', email: 't2@example.com', role: 'free' };
    controller.handleAuthState({ user: authUser, isPending: false });
    await flush();
    window.dispatchEvent(
      new CustomEvent(CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT, {
        detail: {
          accountId: 'user-2',
          authGeneration: 2,
          handoffGeneration: 2,
          origin: 'sign-in',
          outcome: 'error',
        },
      }),
    );
    await flush();
    expect(syncNow).toHaveBeenCalledTimes(1);
    const retryToast = document.querySelector(`.${WORKSPACE_SAVE_RETRY_TOAST_CLASS}`);
    expect(retryToast).not.toBeNull();

    // Clicking Retry syncs and shows success toast once synced
    syncNow.mockImplementationOnce(async () => {
      syncState = 'synced';
    });
    retryToast!.querySelector<HTMLButtonElement>('[data-action="retry-sync"]')!.click();
    await flush();
    expect(toasts).toEqual([
      'Workspace saved to your account.',
      'Workspace saved to your account.',
    ]);
    controller.destroy();
  });

  it('schedules weekly country email after sign-in, retries handoff, and leaves the trial opt-in', async () => {
    const openDigestTrialConfirm = vi.fn();
    let calls = 0;
    const addCountry = vi.fn(async (_country: string, options?: { weeklyEmail?: true }) => {
      calls += 1;
      if (calls === 1) return { ok: false as const, reason: 'HANDOFF_PENDING' as const };
      return options?.weeklyEmail
        ? { ok: true as const, weeklyEmailScheduled: true as const }
        : { ok: true as const };
    });
    let currentUser = { id: 'user-a', name: 'A', email: 'a@example.com', role: 'free' as const };
    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => ({ user: currentUser, isPending: false }),
      onEntitlementChange: () => () => {},
      loadFollowedCountries: async () => ({
        addCountry,
        WM_FOLLOWED_COUNTRIES_CHANGED: 'wm-followed-countries-changed',
      }),
      canOfferDigestTrial: async () => true,
      openDigestTrialConfirm,
      followRetryBudgetMs: 1_000,
      followAttemptWaitMs: 20,
    });

    capturePendingCountryFollow('PT', 'Portugal');
    controller.handleAuthState({ user: currentUser, isPending: false });
    const toast = await vi.waitFor(() => {
      const element = document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`);
      expect(element).not.toBeNull();
      return element!;
    });
    expect(addCountry).toHaveBeenCalledTimes(2);
    expect(toast.textContent).toContain('Following Portugal');
    expect(addCountry).toHaveBeenLastCalledWith('PT', { weeklyEmail: true });
    expect(toast.textContent).toContain('Weekly email updates are scheduled');
    expect(openDigestTrialConfirm).not.toHaveBeenCalled();
    toast.querySelector<HTMLButtonElement>('[data-action="start-trial"]')!.click();
    expect(openDigestTrialConfirm).toHaveBeenCalledWith('user-a', 'PT', 'soft_wall');

    // Account switch dismisses any active toast and cleans up recovery state
    currentUser = { id: 'user-b', name: 'B', email: 'b@example.com', role: 'free' as const };
    controller.handleAuthState({ user: currentUser, isPending: false });
    expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).toBeNull();
    controller.destroy();
  });

  it('retries a saved follow only by explicit action, including after the signup window', async () => {
    const user = { id: 'user-a', name: 'A', email: 'a@example.com', role: 'free' as const };
    const addCountry = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, weeklyEmailScheduled: true });
    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => ({ user, isPending: false }),
      loadFollowedCountries: async () => ({ addCountry, WM_FOLLOWED_COUNTRIES_CHANGED: 'wm-followed-countries-changed' }),
    });
    capturePendingCountryFollow('PT', 'Portugal');
    controller.handleAuthState({ user, isPending: false });
    await flush();
    const toast = document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)!;
    expect(toast.textContent).toContain('Weekly email is temporarily unavailable');

    controller.handleAuthState({ user, isPending: false });
    await flush();
    expect(addCountry).toHaveBeenCalledTimes(1);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + SOFT_WALL_INTENT_TTL_MS + 1);
    toast.querySelector<HTMLButtonElement>('[data-action="retry-weekly-email"]')!.click();
    await vi.waitFor(() => {
      expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)?.textContent).toContain('Weekly email updates are scheduled');
    });
    expect(addCountry).toHaveBeenCalledTimes(2);
    expect(consumePendingCountryFollow()).toBeNull();
    controller.destroy();
  });

  it('does not re-follow a country the user unfollowed before pressing Retry weekly email', async () => {
    const user = { id: 'user-a', name: 'A', email: 'a@example.com', role: 'free' as const };
    let followed = true;
    const addCountry = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValue({ ok: true, weeklyEmailScheduled: true });
    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => ({ user, isPending: false }),
      loadFollowedCountries: async () => ({
        addCountry,
        isFollowed: (code: string) => followed && code === 'PT',
        WM_FOLLOWED_COUNTRIES_CHANGED: 'wm-followed-countries-changed',
      }),
    });
    capturePendingCountryFollow('PT', 'Portugal');
    controller.handleAuthState({ user, isPending: false });
    const retry = await vi.waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>('[data-action="retry-weekly-email"]');
      expect(button).not.toBeNull();
      return button!;
    });

    followed = false; // e.g. unfollowed from Settings while the toast was up
    retry.click();
    await flush();
    expect(addCountry).toHaveBeenCalledTimes(1);
    expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).toBeNull();
    controller.destroy();
  });

  it('keeps offering the weekly email retry when a saved-follow retry fails again', async () => {
    const user = { id: 'user-a', name: 'A', email: 'a@example.com', role: 'free' as const };
    const addCountry = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error('network'));
    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => ({ user, isPending: false }),
      loadFollowedCountries: async () => ({
        addCountry,
        isFollowed: () => true,
        WM_FOLLOWED_COUNTRIES_CHANGED: 'wm-followed-countries-changed',
      }),
    });
    capturePendingCountryFollow('PT', 'Portugal');
    controller.handleAuthState({ user, isPending: false });
    const retry = await vi.waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>('[data-action="retry-weekly-email"]');
      expect(button).not.toBeNull();
      return button!;
    });
    retry.click();
    await vi.waitFor(() => expect(addCountry).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => {
      expect(document.querySelector('[data-action="retry-weekly-email"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-action="retry-follow"]')).toBeNull();
    controller.destroy();
  });

  it('offers retry after the signup follow handoff runs out of attempts', async () => {
    const user = { id: 'user-a', name: 'A', email: 'a@example.com', role: 'free' as const };
    const addCountry = vi.fn()
      .mockResolvedValueOnce({ ok: false, reason: 'HANDOFF_PENDING' })
      .mockResolvedValueOnce({ ok: true, weeklyEmailScheduled: true });
    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => ({ user, isPending: false }),
      onEntitlementChange: () => () => {},
      loadFollowedCountries: async () => ({ addCountry, WM_FOLLOWED_COUNTRIES_CHANGED: 'wm-followed-countries-changed' }),
      followRetryBudgetMs: 0,
    });
    capturePendingCountryFollow('PT', 'Portugal');
    controller.handleAuthState({ user, isPending: false });
    const retry = await vi.waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>('[data-action="retry-follow"]');
      expect(button).not.toBeNull();
      return button!;
    });
    retry.click();
    await vi.waitFor(() => {
      expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)?.textContent).toContain('Weekly email updates are scheduled');
    });
    expect(addCountry).toHaveBeenCalledTimes(2);
    controller.destroy();
  });

  it('omits the trial CTA from the country follow toast for lifecycle holdout accounts', async () => {
    const holdoutUser = { id: 'user-holdout-fr', name: 'H', email: 'holdout@example.com', role: 'free' as const };
    __setClerkInstanceForTests({
      user: { id: holdoutUser.id, primaryEmailAddress: { emailAddress: holdoutUser.email } },
      session: { getToken: async () => 'jwt_test' },
    } as unknown as Parameters<typeof __setClerkInstanceForTests>[0]);
    const query = vi.fn(async () => ({
      state: 'eligible',
      cohort: 'holdout',
      lifecycleActive: true,
    }));
    __setConvexClientForTests({
      query,
      mutation: vi.fn(async () => ({ ok: true })),
      setAuth: (_fetchToken: unknown, onChange?: (authed: boolean) => void) => {
        onChange?.(true);
      },
    } as unknown as Parameters<typeof __setConvexClientForTests>[0]);
    expect(await waitForUserRecordEnsured(holdoutUser.id, 1_000)).toBe(true);

    const openDigestTrialConfirm = vi.fn();
    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => ({ user: holdoutUser, isPending: false }),
      onEntitlementChange: () => () => {},
      loadFollowedCountries: async () => ({
        addCountry: vi.fn(async () => ({ ok: true as const, weeklyEmailScheduled: true as const })),
        WM_FOLLOWED_COUNTRIES_CHANGED: 'wm-followed-countries-changed',
      }),
      openDigestTrialConfirm,
    });

    capturePendingCountryFollow('FR', 'France');
    controller.handleAuthState({ user: holdoutUser, isPending: false });

    await vi.waitFor(() => {
      expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).not.toBeNull();
    });

    const toast = document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)!;
    expect(toast.querySelector('[data-action="start-trial"]')).toBeNull();
    expect(toast.textContent).toContain('Following France');
    expect(toast.querySelector('.update-toast-detail')?.textContent).toBe('Weekly email updates are scheduled for your verified account email.');
    expect(peekPendingCountryFollow()).toBeNull();
    expect(openDigestTrialConfirm).not.toHaveBeenCalled();
    controller.destroy();
  });

  it('shows the trial CTA on the country follow toast for eligible treatment accounts and fails closed on errors', async () => {
    const treatmentUser = { id: 'user-treat-fr', name: 'T', email: 'treat@example.com', role: 'free' as const };
    __setClerkInstanceForTests({
      user: { id: treatmentUser.id, primaryEmailAddress: { emailAddress: treatmentUser.email } },
      session: { getToken: async () => 'jwt_test' },
    } as unknown as Parameters<typeof __setClerkInstanceForTests>[0]);
    __setConvexClientForTests({
      query: vi.fn(async () => ({
        state: 'eligible',
        cohort: 'treatment',
        lifecycleActive: true,
      })),
      mutation: vi.fn(async () => ({ ok: true })),
      setAuth: (_fetchToken: unknown, onChange?: (authed: boolean) => void) => {
        onChange?.(true);
      },
    } as unknown as Parameters<typeof __setConvexClientForTests>[0]);
    expect(await waitForUserRecordEnsured(treatmentUser.id, 1_000)).toBe(true);

    const openDigestTrialConfirm = vi.fn();
    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => ({ user: treatmentUser, isPending: false }),
      onEntitlementChange: () => () => {},
      loadFollowedCountries: async () => ({
        addCountry: vi.fn(async () => ({ ok: true as const, weeklyEmailScheduled: true as const })),
        WM_FOLLOWED_COUNTRIES_CHANGED: 'wm-followed-countries-changed',
      }),
      openDigestTrialConfirm,
    });

    capturePendingCountryFollow('FR', 'France');
    controller.handleAuthState({ user: treatmentUser, isPending: false });

    await vi.waitFor(() => {
      expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).not.toBeNull();
    });
    const toast = document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)!;
    const cta = toast.querySelector<HTMLButtonElement>('[data-action="start-trial"]');
    expect(cta).not.toBeNull();
    cta!.click();
    expect(openDigestTrialConfirm).toHaveBeenCalledWith(treatmentUser.id, 'FR', 'soft_wall');
    controller.destroy();

    const errController = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => ({ user: treatmentUser, isPending: false }),
      onEntitlementChange: () => () => {},
      loadFollowedCountries: async () => ({
        addCountry: vi.fn(async () => ({ ok: true as const, weeklyEmailScheduled: true as const })),
        WM_FOLLOWED_COUNTRIES_CHANGED: 'wm-followed-countries-changed',
      }),
      canOfferDigestTrial: async () => {
        throw new Error('network error');
      },
      openDigestTrialConfirm,
    });
    capturePendingCountryFollow('DE', 'Germany');
    errController.handleAuthState({ user: treatmentUser, isPending: false });

    await vi.waitFor(() => {
      expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).not.toBeNull();
    });
    const fallbackToast = document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)!;
    expect(fallbackToast.textContent).toContain('Following Germany');
    expect(fallbackToast.querySelector('[data-action="start-trial"]')).toBeNull();
    errController.destroy();
  });

  it('consumes a completed pending country follow when switching accounts mid-eligibility check', async () => {
    let resolveOffer!: (eligible: boolean) => void;
    const addCountry = vi.fn(async () => ({ ok: true as const, weeklyEmailScheduled: true as const }));
    let currentUser = { id: 'user-a', name: 'A', email: 'a@example.com', role: 'free' as const };
    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => ({ user: currentUser, isPending: false }),
      onEntitlementChange: () => () => {},
      loadFollowedCountries: async () => ({
        addCountry,
        WM_FOLLOWED_COUNTRIES_CHANGED: 'wm-followed-countries-changed',
      }),
      canOfferDigestTrial: () => new Promise<boolean>((resolve) => {
        resolveOffer = resolve;
      }),
    });

    capturePendingCountryFollow('JP', 'Japan');
    controller.handleAuthState({ user: currentUser, isPending: false });
    await vi.waitFor(() => expect(addCountry).toHaveBeenCalledTimes(1));

    currentUser = { id: 'user-b', name: 'B', email: 'b@example.com', role: 'free' as const };
    controller.handleAuthState({ user: currentUser, isPending: false });
    resolveOffer(true);
    await flush();

    expect(addCountry).toHaveBeenCalledTimes(1);
    expect(peekPendingCountryFollow()).toBeNull();
    expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).toBeNull();
    controller.destroy();
  });

  it('attributes soft-wall-confirm trials to soft_wall instead of s0', async () => {
    const startTrial = vi.fn().mockResolvedValue({
      ok: true,
      startedAt: 1_700_000_000_000,
      endsAt: 1_700_604_800_000,
      pausedRealtimeAlerts: false,
    });
    const followCountry = vi.fn().mockResolvedValue({ ok: true, count: 1 });
    const handle = mountSignupLifecycleOverlay({
      mode: 'soft-wall-confirm',
      emailVerified: true,
      recentCountryCode: 'TW',
      deps: { startTrial, followCountry },
    });

    const startBtn = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.getAttribute('data-umami-event')).toBe('lifecycle-soft-wall-confirm-trial');
    startBtn.click();
    await vi.waitFor(() => {
      expect(followCountry).toHaveBeenCalledWith('TW');
      expect(startTrial).toHaveBeenCalledWith('soft_wall');
    });
    handle.close();
  });

  it('informs the user in s0-confirm when pre-follow fails due to FREE_CAP', async () => {
    const handle = mountSignupLifecycleOverlay({
      mode: 's0-confirm',
      emailVerified: true,
      recentCountryCode: 'JP',
      deps: {
        followCountry: vi.fn(async () => ({ ok: false as const, reason: 'FREE_CAP' as const })),
        startTrial: vi.fn(async () => ({
          ok: true as const,
          startedAt: Date.UTC(2026, 4, 25),
          endsAt: Date.UTC(2026, 5, 1),
          pausedRealtimeAlerts: false,
        })),
      },
    });

    handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!.click();
    await flush();

    const status = handle.element.querySelector('.wm-lifecycle-status--ok')!;
    expect(status.textContent).toContain('Trial active through');
    expect(status.textContent).toContain('Japan was not added because your watchlist is full');
    handle.remove();
  });

  it('keeps followed country chips selectable in d0 without re-triggering followCountry', async () => {
    const followCountry = vi.fn(async () => ({ ok: true as const, count: 1 }));
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      recentCountryCode: 'PT',
      deps: {
        followCountry,
        startTrial: vi.fn(async () => ({
          ok: true as const,
          startedAt: Date.UTC(2026, 4, 25),
          endsAt: Date.UTC(2026, 5, 1),
          pausedRealtimeAlerts: false,
        })),
      },
    });

    const ptChip = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-country="PT"]')!;
    const uaChip = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-country="UA"]')!;
    ptChip.click();
    await flush();
    expect(ptChip.disabled).toBe(false);
    expect(followCountry).toHaveBeenCalledTimes(1);

    uaChip.click();
    await flush();
    expect(handle.element.querySelector('[data-lifecycle-start-trial]')!.textContent).toContain('Ukraine');

    ptChip.click();
    await flush();
    expect(handle.element.querySelector('[data-lifecycle-start-trial]')!.textContent).toContain('Portugal');
    expect(followCountry).toHaveBeenCalledTimes(2);
    handle.remove();
  });

  it('skips CountryBriefSoftWall prompts on desktop runtime', () => {
    const sw = createCountryBriefSoftWall({
      country: 'Japan',
      code: 'JP',
      isDesktop: true,
      subscribeAuth: (cb) => {
        cb({ user: null, isPending: false });
        return () => {};
      },
    });
    expect(sw.element.querySelector('[data-soft-wall="country-brief-follow"]')).toBeNull();
    sw.destroy();
  });
});
