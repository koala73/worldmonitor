import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBeatPanelSoftWall } from '@/components/BeatPanelSoftWall';
import {
  mountSignupLifecycleOverlay,
  SIGNUP_LIFECYCLE_OVERLAY_ID,
} from '@/components/SignupLifecycleOverlay';
import {
  dismissFollowConfirmToast,
  FOLLOW_CONFIRM_TOAST_CLASS,
} from '@/components/FollowConfirmToast';
import { SoftWallController } from '@/app/soft-wall-controller';
import {
  capturePendingBeatFollow,
  getLastViewedBeat,
  isSoftWallOnCooldown,
  peekPendingBeatFollow,
  recordSoftWallAttribution,
  WM_BEAT_SOFT_WALL_OPEN_TRIAL,
} from '@/services/soft-wall';
import { WM_FOLLOWED_BEATS_CHANGED } from '@/services/followed-beats';
import type { AuthSession } from '@/services/auth-state';
import {
  createRegisteredPanelBeatSoftWall,
  registerPanelBeatSoftWallFactory,
} from '@/components/panel-beat-soft-wall-registry';
import { __setClerkInstanceForTests } from '@/services/clerk';
import { __setConvexClientForTests, waitForUserRecordEnsured } from '@/services/convex-client';

function makeAuth(userId: string | null, isPending = false): AuthSession {
  return {
    isPending,
    user: userId ? { id: userId, email: 'a@b.com', emailVerified: true } as AuthSession['user'] : null,
  };
}

describe('Horizontal beat panel earned soft-walls (PR 3)', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    __setConvexClientForTests(null);
    __setClerkInstanceForTests(null);
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)?.remove();
    dismissFollowConfirmToast();
    localStorage.clear();
    sessionStorage.clear();
    __setConvexClientForTests(null);
    __setClerkInstanceForTests(null);
    registerPanelBeatSoftWallFactory(null);
    vi.restoreAllMocks();
  });

  it('stays hidden until user engages with the panel, ignores retry clicks, and records lastViewedBeat', () => {
    const contentEl = document.createElement('div');
    const retryBtn = document.createElement('button');
    retryBtn.setAttribute('data-panel-retry', 'true');
    const itemBtn = document.createElement('button');
    contentEl.append(retryBtn, itemBtn);
    document.body.appendChild(contentEl);

    const openClerkAuth = vi.fn();
    const handle = createBeatPanelSoftWall({
      panelId: 'supply-chain',
      beatId: 'shipping',
      contentEl,
      isDesktop: false,
      subscribeAuth: (cb) => {
        cb(makeAuth(null));
        return () => {};
      },
      onEntitlementChange: () => () => {},
      isEntitled: () => false,
      getAnonymousFollowedBeats: () => [],
      openClerkAuth,
    });
    document.body.appendChild(handle.element);

    // Hidden before engagement
    expect(handle.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();
    expect(getLastViewedBeat()).toBeNull();

    // Retry button clicks do not count as engagement
    retryBtn.click();
    expect(handle.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();

    // Real engagement inside panel content reveals the earned bar and records recent beat
    itemBtn.click();
    const bar = handle.element.querySelector<HTMLElement>('[data-soft-wall="beat-panel-follow"]');
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute('data-beat-id')).toBe('shipping');
    expect(getLastViewedBeat()).toBe('shipping');

    const cta = bar!.querySelector<HTMLButtonElement>('[data-soft-wall-action="cta"]')!;
    expect(cta.textContent).toBe('Follow');
    expect(cta.getAttribute('aria-label')).toBe('Follow Shipping: daily brief & alerts, free');
    expect(bar!.querySelector('.wm-follow-prompt-name')?.textContent).toBe('Shipping');
    expect(bar!.querySelector('.wm-follow-prompt-tag')?.textContent).toBe('Free');
    expect(bar!.querySelector('.wm-follow-prompt-meta')?.textContent).toBe('Daily brief & alerts');
    cta.click();

    expect(openClerkAuth).toHaveBeenCalledWith(true);
    expect(peekPendingBeatFollow()?.beatId).toBe('shipping');
    expect(isSoftWallOnCooldown('beat-panel-follow')).toBe(true);
    expect(handle.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();
    handle.destroy();
  });

  it('shows 7-day Pro trial CTA for eligible signed-in free users and hides for holdout, Pro, or already-followed', async () => {
    const contentEl = document.createElement('div');
    document.body.appendChild(contentEl);

    const openBeatTrialConfirm = vi.fn();
    const canOfferTrial = vi.fn().mockResolvedValue(true);
    const loadFollowedBeats = vi.fn().mockResolvedValue(['commodities']);

    const handle = createBeatPanelSoftWall({
      panelId: 'energy-complex',
      beatId: 'energy',
      contentEl,
      isDesktop: false,
      subscribeAuth: (cb) => {
        cb(makeAuth('user-free-1'));
        return () => {};
      },
      onEntitlementChange: () => () => {},
      isEntitled: () => false,
      loadFollowedBeats,
      canOfferTrial,
      openBeatTrialConfirm,
    });
    document.body.appendChild(handle.element);

    contentEl.dispatchEvent(new Event('scroll'));

    await vi.waitFor(() => {
      const bar = handle.element.querySelector('[data-soft-wall="beat-panel-follow"]');
      expect(bar).not.toBeNull();
    });

    const cta = handle.element.querySelector<HTMLButtonElement>('[data-soft-wall-action="cta"]')!;
    expect(cta.textContent).toBe('Start');
    expect(cta.getAttribute('aria-label')).toBe('Track Energy: start the 7-day Pro Daily Brief, free, no card');
    expect(cta.classList.contains('wm-follow-prompt-action--solid')).toBe(true);
    cta.click();

    expect(openBeatTrialConfirm).toHaveBeenCalledWith('user-free-1', 'energy');
    expect(isSoftWallOnCooldown('beat-panel-follow')).toBe(true);
    handle.destroy();

    // Holdout / ineligible signed-in user must never see the bar
    localStorage.clear();
    const holdoutContent = document.createElement('div');
    document.body.appendChild(holdoutContent);
    const holdoutCanOffer = vi.fn().mockResolvedValue(false);
    const holdoutHandle = createBeatPanelSoftWall({
      panelId: 'energy-complex',
      beatId: 'energy',
      contentEl: holdoutContent,
      isDesktop: false,
      subscribeAuth: (cb) => {
        cb(makeAuth('user-holdout'));
        return () => {};
      },
      onEntitlementChange: () => () => {},
      isEntitled: () => false,
      loadFollowedBeats: vi.fn().mockResolvedValue([]),
      canOfferTrial: holdoutCanOffer,
    });
    document.body.appendChild(holdoutHandle.element);
    holdoutContent.click();
    await vi.waitFor(() => expect(holdoutCanOffer).toHaveBeenCalledWith('user-holdout'));
    await new Promise((r) => setTimeout(r, 0));
    expect(holdoutHandle.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();
    holdoutHandle.destroy();

    // Pro / entitled user must never see the bar
    const proContent = document.createElement('div');
    document.body.appendChild(proContent);
    const proHandle = createBeatPanelSoftWall({
      panelId: 'energy-complex',
      beatId: 'energy',
      contentEl: proContent,
      isDesktop: false,
      subscribeAuth: (cb) => {
        cb(makeAuth('user-pro'));
        return () => {};
      },
      onEntitlementChange: () => () => {},
      isEntitled: () => true,
      loadFollowedBeats: vi.fn().mockResolvedValue([]),
      canOfferTrial: vi.fn().mockResolvedValue(true),
    });
    document.body.appendChild(proHandle.element);
    proContent.click();
    await Promise.resolve();
    expect(proHandle.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();
    proHandle.destroy();
  });

  it('hides immediately when the beat is followed elsewhere, panel is locked/collapsed, or another beat soft-wall is visible', () => {
    const content1 = document.createElement('div');
    const content2 = document.createElement('div');
    document.body.append(content1, content2);

    let suppressed = false;
    let anonBeats: Array<'shipping' | 'energy'> = [];

    const h1 = createBeatPanelSoftWall({
      panelId: 'supply-chain',
      beatId: 'shipping',
      contentEl: content1,
      isDesktop: false,
      isPanelSuppressed: () => suppressed,
      subscribeAuth: (cb) => {
        cb(makeAuth(null));
        return () => {};
      },
      onEntitlementChange: () => () => {},
      isEntitled: () => false,
      getAnonymousFollowedBeats: () => anonBeats,
    });
    const h2 = createBeatPanelSoftWall({
      panelId: 'energy-complex',
      beatId: 'energy',
      contentEl: content2,
      isDesktop: false,
      subscribeAuth: (cb) => {
        cb(makeAuth(null));
        return () => {};
      },
      onEntitlementChange: () => () => {},
      isEntitled: () => false,
      getAnonymousFollowedBeats: () => anonBeats,
    });
    document.body.append(h1.element, h2.element);

    // Engaging panel 1 shows bar; engaging panel 2 does NOT stack a second bar
    content1.click();
    expect(h1.element.querySelector('[data-soft-wall="beat-panel-follow"]')).not.toBeNull();
    content2.click();
    expect(h2.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();

    // Locking/collapsing panel 1 hides its bar
    suppressed = true;
    h1.refresh();
    expect(h1.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();

    // Unlocking re-shows it
    suppressed = false;
    h1.refresh();
    expect(h1.element.querySelector('[data-soft-wall="beat-panel-follow"]')).not.toBeNull();

    // Following shipping elsewhere clears it immediately
    anonBeats = ['shipping'];
    window.dispatchEvent(new CustomEvent(WM_FOLLOWED_BEATS_CHANGED, { detail: { beats: ['shipping'] } }));
    expect(h1.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();

    h1.destroy();
    h2.destroy();
  });

  it('resumes pending beat follow after sign-up and opens beat soft-wall trial confirm', async () => {
    capturePendingBeatFollow('shipping');
    recordSoftWallAttribution('beat-panel-follow');

    const addBeat = vi.fn().mockResolvedValue({ ok: true, beats: ['shipping'], count: 1 });
    const openDigestTrialConfirm = vi.fn();

    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => makeAuth('user-new'),
      onEntitlementChange: () => () => {},
      loadFollowedBeats: async () => ({ addBeat, WM_FOLLOWED_BEATS_CHANGED }),
      canOfferDigestTrial: async () => true,
      openDigestTrialConfirm,
    });

    controller.handleAuthState(makeAuth('user-new'));

    await vi.waitFor(() => {
      expect(addBeat).toHaveBeenCalledWith('shipping');
      expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).not.toBeNull();
    });

    expect(peekPendingBeatFollow()).toBeNull();
    const toastAction = document.querySelector<HTMLButtonElement>(`.${FOLLOW_CONFIRM_TOAST_CLASS} [data-action="start-trial"]`)!;
    toastAction.click();
    expect(openDigestTrialConfirm).toHaveBeenCalledWith('user-new', undefined, 'soft_wall', 'shipping');

    // Also routes WM_BEAT_SOFT_WALL_OPEN_TRIAL for matching user only
    window.dispatchEvent(new CustomEvent(WM_BEAT_SOFT_WALL_OPEN_TRIAL, { detail: { userId: 'other-user', beatId: 'cyber' } }));
    expect(openDigestTrialConfirm).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new CustomEvent(WM_BEAT_SOFT_WALL_OPEN_TRIAL, { detail: { userId: 'user-new', beatId: 'cyber' } }));
    expect(openDigestTrialConfirm).toHaveBeenCalledWith('user-new', undefined, 'soft_wall', 'cyber');

    controller.destroy();
  });

  it('omits the trial CTA from the beat follow toast for lifecycle holdout accounts', async () => {
    const holdoutUserId = 'user-holdout-beat';
    __setClerkInstanceForTests({
      user: { id: holdoutUserId, primaryEmailAddress: { emailAddress: 'holdout@example.com' } },
      session: { getToken: async () => 'jwt_test' },
    } as unknown as Parameters<typeof __setClerkInstanceForTests>[0]);
    __setConvexClientForTests({
      query: vi.fn(async () => ({
        state: 'eligible',
        cohort: 'holdout',
        lifecycleActive: true,
      })),
      mutation: vi.fn(async () => ({ ok: true })),
      setAuth: (_fetchToken: unknown, onChange?: (authed: boolean) => void) => {
        onChange?.(true);
      },
    } as unknown as Parameters<typeof __setConvexClientForTests>[0]);
    expect(await waitForUserRecordEnsured(holdoutUserId, 1_000)).toBe(true);

    capturePendingBeatFollow('shipping');
    const openDigestTrialConfirm = vi.fn();
    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => makeAuth(holdoutUserId),
      onEntitlementChange: () => () => {},
      loadFollowedBeats: async () => ({
        addBeat: vi.fn().mockResolvedValue({ ok: true, beats: ['shipping'], count: 1 }),
        WM_FOLLOWED_BEATS_CHANGED,
      }),
      openDigestTrialConfirm,
    });

    controller.handleAuthState(makeAuth(holdoutUserId));

    await vi.waitFor(() => {
      expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).not.toBeNull();
    });

    const toast = document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)!;
    expect(toast.querySelector('[data-action="start-trial"]')).toBeNull();
    expect(toast.textContent).toContain('Following Shipping & Chokepoints');
    expect(toast.querySelector('.update-toast-detail')?.textContent).toBe('Added to your global beats.');
    expect(peekPendingBeatFollow()).toBeNull();
    expect(openDigestTrialConfirm).not.toHaveBeenCalled();
    controller.destroy();
  });

  it('fails closed on beat follow toast errors and consumes the intent on account switch mid-check', async () => {
    capturePendingBeatFollow('cyber');
    const errController = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => makeAuth('user-err'),
      onEntitlementChange: () => () => {},
      loadFollowedBeats: async () => ({
        addBeat: vi.fn().mockResolvedValue({ ok: true, beats: ['cyber'], count: 1 }),
        WM_FOLLOWED_BEATS_CHANGED,
      }),
      canOfferDigestTrial: async () => {
        throw new Error('timeout');
      },
    });
    errController.handleAuthState(makeAuth('user-err'));
    await vi.waitFor(() => {
      expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).not.toBeNull();
    });
    expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS} [data-action="start-trial"]`)).toBeNull();
    errController.destroy();

    let resolveOffer!: (eligible: boolean) => void;
    const addBeat = vi.fn().mockResolvedValue({ ok: true, beats: ['macro'], count: 1 });
    let authUser = 'user-a';
    const switchController = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => makeAuth(authUser),
      onEntitlementChange: () => () => {},
      loadFollowedBeats: async () => ({ addBeat, WM_FOLLOWED_BEATS_CHANGED }),
      canOfferDigestTrial: () => new Promise<boolean>((resolve) => {
        resolveOffer = resolve;
      }),
    });
    capturePendingBeatFollow('macro');
    switchController.handleAuthState(makeAuth('user-a'));
    await vi.waitFor(() => expect(addBeat).toHaveBeenCalledTimes(1));

    authUser = 'user-b';
    switchController.handleAuthState(makeAuth('user-b'));
    resolveOffer(true);
    await new Promise((r) => setTimeout(r, 0));

    expect(addBeat).toHaveBeenCalledTimes(1);
    expect(peekPendingBeatFollow()).toBeNull();
    expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).toBeNull();
    switchController.destroy();
  });

  it('starts soft_wall trial before following beat in soft-wall-confirm mode so Pro trial lifts the free 1-beat cap', async () => {
    const order: string[] = [];
    const startTrial = vi.fn().mockImplementation(async (source: string) => {
      order.push(`startTrial:${source}`);
      return {
        ok: true,
        startedAt: 1_796_860_800_000,
        endsAt: 1_797_465_600_000,
        pausedRealtimeAlerts: false,
      };
    });
    const followBeat = vi.fn().mockImplementation(async (id: string) => {
      order.push(`followBeat:${id}`);
      return { ok: true, beats: ['energy', id], count: 2 };
    });
    const followCountry = vi.fn();

    const handle = mountSignupLifecycleOverlay({
      mode: 'soft-wall-confirm',
      emailVerified: true,
      recentCountryCode: null,
      recentBeatId: 'shipping',
      deps: { startTrial, followBeat, followCountry },
    });

    const startBtn = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.textContent).toContain('Start 7-day Pro Daily Brief for Shipping');
    expect(startBtn.getAttribute('data-lifecycle-selected-beat')).toBe('shipping');

    startBtn.click();
    await vi.waitFor(() => {
      expect(order).toEqual(['startTrial:soft_wall', 'followBeat:shipping']);
    });
    expect(followCountry).not.toHaveBeenCalled();
    handle.close();
  });

  it('ignores bars inside hidden panels and retries transient canOfferTrial failures after TTL', async () => {
    // 1) Hidden panel with an earned bar must not block a visible panel
    const hiddenPanel = document.createElement('div');
    hiddenPanel.className = 'panel hidden';
    const hiddenBar = document.createElement('div');
    hiddenBar.setAttribute('data-soft-wall', 'beat-panel-follow');
    hiddenPanel.appendChild(hiddenBar);
    document.body.appendChild(hiddenPanel);

    const visibleContent = document.createElement('div');
    document.body.appendChild(visibleContent);
    const hVisible = createBeatPanelSoftWall({
      panelId: 'supply-chain',
      beatId: 'shipping',
      contentEl: visibleContent,
      isDesktop: false,
      subscribeAuth: (cb) => {
        cb(makeAuth(null));
        return () => {};
      },
      onEntitlementChange: () => () => {},
      isEntitled: () => false,
      getAnonymousFollowedBeats: () => [],
    });
    document.body.appendChild(hVisible.element);

    visibleContent.click();
    expect(hVisible.element.querySelector('[data-soft-wall="beat-panel-follow"]')).not.toBeNull();
    hVisible.destroy();

    // 2) Transient false from canOfferTrial retries after trialRetryTtlMs
    let now = 10_000;
    const canOfferTrial = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const retryContent = document.createElement('div');
    document.body.appendChild(retryContent);
    const hRetry = createBeatPanelSoftWall({
      panelId: 'energy-complex',
      beatId: 'energy',
      contentEl: retryContent,
      isDesktop: false,
      subscribeAuth: (cb) => {
        cb(makeAuth('user-flaky'));
        return () => {};
      },
      onEntitlementChange: () => () => {},
      isEntitled: () => false,
      loadFollowedBeats: vi.fn().mockResolvedValue([]),
      canOfferTrial,
      trialRetryTtlMs: 5_000,
      now: () => now,
    });
    document.body.appendChild(hRetry.element);

    retryContent.click();
    await vi.waitFor(() => expect(canOfferTrial).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    await Promise.resolve();
    expect(hRetry.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();

    // Before TTL: cached negative does not re-query
    now += 2_000;
    retryContent.click();
    expect(canOfferTrial).toHaveBeenCalledTimes(1);

    // After TTL: re-queries and renders on recovery
    now += 4_000;
    retryContent.click();
    await vi.waitFor(() => {
      expect(canOfferTrial).toHaveBeenCalledTimes(2);
      expect(hRetry.element.querySelector('[data-soft-wall="beat-panel-follow"]')).not.toBeNull();
    });
    hRetry.destroy();
  });

  it('clears anonymous bar immediately when signing in and allows blocked panel to retry once blocker disappears', async () => {
    let authCb: ((state: AuthSession) => void) | null = null;
    let resolveTrial!: (val: boolean) => void;
    const canOfferTrial = vi.fn(() => new Promise<boolean>((r) => { resolveTrial = r; }));

    const content1 = document.createElement('div');
    const content2 = document.createElement('div');
    document.body.append(content1, content2);

    let panel1Suppressed = false;
    const h1 = createBeatPanelSoftWall({
      panelId: 'supply-chain',
      beatId: 'shipping',
      contentEl: content1,
      isDesktop: false,
      isPanelSuppressed: () => panel1Suppressed,
      subscribeAuth: (cb) => {
        authCb = cb;
        cb(makeAuth(null));
        return () => {};
      },
      onEntitlementChange: () => () => {},
      isEntitled: () => false,
      getAnonymousFollowedBeats: () => [],
      loadFollowedBeats: vi.fn().mockResolvedValue([]),
      canOfferTrial,
    });
    const h2 = createBeatPanelSoftWall({
      panelId: 'energy-complex',
      beatId: 'energy',
      contentEl: content2,
      isDesktop: false,
      subscribeAuth: (cb) => {
        cb(makeAuth(null));
        return () => {};
      },
      onEntitlementChange: () => () => {},
      isEntitled: () => false,
      getAnonymousFollowedBeats: () => [],
    });
    document.body.append(h1.element, h2.element);

    // Panel 1 earns bar; panel 2 is blocked while panel 1 is visible
    content1.click();
    expect(h1.element.querySelector('[data-soft-wall="beat-panel-follow"]')).not.toBeNull();
    content2.click();
    expect(h2.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();

    // Panel 1 collapses -> panel 2 retries on next engagement and succeeds
    panel1Suppressed = true;
    h1.refresh();
    expect(h1.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();
    content2.click();
    expect(h2.element.querySelector('[data-soft-wall="beat-panel-follow"]')).not.toBeNull();
    h2.destroy();

    // Re-show panel 1 anonymous bar, then sign in -> anonymous bar clears immediately while trial check is pending
    panel1Suppressed = false;
    h1.refresh();
    expect(h1.element.querySelector('[data-soft-wall="beat-panel-follow"]')?.getAttribute('data-soft-wall-mode')).toBe('anonymous');

    authCb!(makeAuth('user-signed-in'));
    expect(h1.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();

    resolveTrial(true);
    await vi.waitFor(() => {
      const bar = h1.element.querySelector<HTMLElement>('[data-soft-wall="beat-panel-follow"]');
      expect(bar?.dataset.softWallMode).toBe('signed-in-free');
      expect(bar?.dataset.softWallUserId).toBe('user-signed-in');
    });
    h1.destroy();
  });

  it('retries recentBeatId follow after D0 trial activation when pre-trial follow hits FREE_CAP', async () => {
    const calls: string[] = [];
    let trialActive = false;
    const followBeat = vi.fn().mockImplementation(async (id: string) => {
      calls.push(`followBeat:${id}:${trialActive ? 'trial' : 'free'}`);
      if (!trialActive) {
        return { ok: false, reason: 'FREE_CAP' as const, currentCount: 1, limit: 1 };
      }
      return { ok: true, beats: ['energy', id], count: 2 };
    });
    const startTrial = vi.fn().mockImplementation(async () => {
      trialActive = true;
      calls.push('startTrial:d0');
      return {
        ok: true,
        startedAt: 1_796_860_800_000,
        endsAt: 1_797_465_600_000,
        pausedRealtimeAlerts: false,
      };
    });

    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      recentBeatId: 'shipping',
      deps: { startTrial, followBeat, followCountry: vi.fn() },
    });

    const startBtn = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.textContent).toContain('Shipping');
    startBtn.click();

    await vi.waitFor(() => {
      expect(calls).toEqual([
        'followBeat:shipping:free',
        'startTrial:d0',
        'followBeat:shipping:trial',
      ]);
    });
    handle.close();
  });

  it('does not offer an anonymous free follow to a visitor already at the 1-beat free cap', () => {
    const contentEl = document.createElement('div');
    document.body.appendChild(contentEl);
    const handle = createBeatPanelSoftWall({
      panelId: 'supply-chain',
      beatId: 'shipping',
      contentEl,
      isDesktop: false,
      subscribeAuth: (cb) => {
        cb(makeAuth(null));
        return () => {};
      },
      onEntitlementChange: () => () => {},
      isEntitled: () => false,
      getAnonymousFollowedBeats: () => ['energy'],
    });
    document.body.appendChild(handle.element);
    contentEl.click();
    expect(handle.element.querySelector('[data-soft-wall="beat-panel-follow"]')).toBeNull();
    handle.destroy();
  });

  it('does not restart or cancel in-flight eligibility checks on every scroll event', async () => {
    const contentEl = document.createElement('div');
    document.body.appendChild(contentEl);
    let resolveTrial!: (val: boolean) => void;
    const canOfferTrial = vi.fn(() => new Promise<boolean>((r) => { resolveTrial = r; }));
    const loadFollowedBeats = vi.fn().mockResolvedValue([]);
    const handle = createBeatPanelSoftWall({
      panelId: 'energy-complex',
      beatId: 'energy',
      contentEl,
      isDesktop: false,
      subscribeAuth: (cb) => {
        cb(makeAuth('user-scroller'));
        return () => {};
      },
      onEntitlementChange: () => () => {},
      isEntitled: () => false,
      loadFollowedBeats,
      canOfferTrial,
    });
    document.body.appendChild(handle.element);

    for (let i = 0; i < 10; i += 1) contentEl.dispatchEvent(new Event('scroll'));
    expect(canOfferTrial).toHaveBeenCalledTimes(1);
    expect(loadFollowedBeats).toHaveBeenCalledTimes(1);

    resolveTrial(true);
    await vi.waitFor(() => {
      expect(handle.element.querySelector('[data-soft-wall="beat-panel-follow"]')).not.toBeNull();
    });
    handle.destroy();
  });

  it('keeps lastViewedBeat current when the user scrolls back to an engaged panel', () => {
    const mk = (panelId: string, beatId: 'energy' | 'shipping') => {
      const contentEl = document.createElement('div');
      document.body.appendChild(contentEl);
      const handle = createBeatPanelSoftWall({
        panelId,
        beatId,
        contentEl,
        isDesktop: false,
        subscribeAuth: (cb) => {
          cb(makeAuth(null));
          return () => {};
        },
        onEntitlementChange: () => () => {},
        isEntitled: () => false,
        getAnonymousFollowedBeats: () => [],
      });
      return { contentEl, handle };
    };
    const energy = mk('energy-complex', 'energy');
    const shipping = mk('supply-chain', 'shipping');

    energy.contentEl.dispatchEvent(new Event('scroll'));
    expect(getLastViewedBeat()).toBe('energy');
    shipping.contentEl.dispatchEvent(new Event('scroll'));
    expect(getLastViewedBeat()).toBe('shipping');
    energy.contentEl.dispatchEvent(new Event('scroll'));
    expect(getLastViewedBeat()).toBe('energy');

    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    for (let i = 0; i < 5; i += 1) energy.contentEl.dispatchEvent(new Event('scroll'));
    expect(setItem.mock.calls.filter(([key]) => key === 'wm-soft-wall-last-beat-v1')).toHaveLength(0);

    energy.handle.destroy();
    shipping.handle.destroy();
  });

  describe('SoftWallController panel factory (lazy engagement)', () => {
    function makeFakeModule() {
      const created: HTMLElement[] = [];
      const inner = { refresh: vi.fn(), destroy: vi.fn() };
      const createBeatPanelSoftWall = vi.fn(() => {
        const el = document.createElement('div');
        el.dataset.fakeBeatSoftWall = 'true';
        created.push(el);
        return { element: el, refresh: inner.refresh, destroy: inner.destroy };
      });
      return { module: { createBeatPanelSoftWall }, created, inner };
    }

    function makeController(overrides: Partial<ConstructorParameters<typeof SoftWallController>[0]> = {}) {
      return new SoftWallController({
        isDestroyed: () => false,
        isDesktopApp: false,
        getAuthState: () => makeAuth(null),
        onEntitlementChange: () => () => {},
        ...overrides,
      });
    }

    function mountPanel(panelId: string) {
      const panel = document.createElement('div');
      panel.className = 'panel';
      const contentEl = document.createElement('div');
      const retryBtn = document.createElement('button');
      retryBtn.setAttribute('data-panel-retry', 'true');
      contentEl.appendChild(retryBtn);
      panel.appendChild(contentEl);
      document.body.appendChild(panel);
      const handle = createRegisteredPanelBeatSoftWall({
        panelId,
        contentEl,
        isPanelSuppressed: () => false,
        onRestoreFocus: () => {},
      });
      if (handle) panel.appendChild(handle.element);
      return { panel, contentEl, retryBtn, handle };
    }

    it('loads the soft-wall only after real engagement, ignores retry clicks, and swaps in the real host', async () => {
      const fake = makeFakeModule();
      const loadBeatPanelSoftWall = vi.fn(async () => fake.module);
      const controller = makeController({ loadBeatPanelSoftWall });

      expect(mountPanel('not-a-beat-panel').handle).toBeNull();

      const { panel, contentEl, retryBtn, handle } = mountPanel('supply-chain');
      expect(handle).not.toBeNull();
      expect(panel.querySelector('.panel-beat-soft-wall-host')).not.toBeNull();

      retryBtn.click();
      expect(loadBeatPanelSoftWall).not.toHaveBeenCalled();

      contentEl.click();
      expect(getLastViewedBeat()).toBe('shipping');
      await vi.waitFor(() => {
        expect(panel.querySelector('[data-fake-beat-soft-wall]')).not.toBeNull();
      });
      expect(fake.module.createBeatPanelSoftWall).toHaveBeenCalledWith(
        expect.objectContaining({ panelId: 'supply-chain', beatId: 'shipping', initiallyEngaged: true, isDesktop: false }),
      );
      expect(panel.querySelector('.panel-beat-soft-wall-host')).toBeNull();

      handle!.refresh();
      expect(fake.inner.refresh).toHaveBeenCalledTimes(1);
      handle!.destroy();
      expect(fake.inner.destroy).toHaveBeenCalledTimes(1);
      controller.destroy();
      expect(mountPanel('supply-chain').handle).toBeNull();
    });

    it('does not mount when destroyed before the chunk resolves', async () => {
      const fake = makeFakeModule();
      let resolveLoad!: (m: typeof fake.module) => void;
      const loadBeatPanelSoftWall = vi.fn(() => new Promise<typeof fake.module>((r) => { resolveLoad = r; }));
      const controller = makeController({ loadBeatPanelSoftWall });
      const { panel, contentEl, handle } = mountPanel('energy-complex');
      contentEl.click();
      handle!.destroy();
      resolveLoad(fake.module);
      await Promise.resolve();
      await Promise.resolve();
      expect(fake.module.createBeatPanelSoftWall).not.toHaveBeenCalled();
      expect(panel.querySelector('[data-fake-beat-soft-wall]')).toBeNull();
      controller.destroy();
    });

    it('re-arms engagement after a failed chunk load so the next interaction retries', async () => {
      const fake = makeFakeModule();
      const loadBeatPanelSoftWall = vi
        .fn<() => Promise<typeof fake.module>>()
        .mockRejectedValueOnce(new Error('chunk load failed'))
        .mockResolvedValue(fake.module);
      const controller = makeController({ loadBeatPanelSoftWall });
      const { panel, contentEl } = mountPanel('supply-chain');

      contentEl.click();
      await vi.waitFor(() => expect(loadBeatPanelSoftWall).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      await Promise.resolve();

      contentEl.click();
      await vi.waitFor(() => {
        expect(loadBeatPanelSoftWall).toHaveBeenCalledTimes(2);
        expect(panel.querySelector('[data-fake-beat-soft-wall]')).not.toBeNull();
      });
      controller.destroy();
    });

    it('registers no panel soft-wall on the desktop app', () => {
      const loadBeatPanelSoftWall = vi.fn();
      const controller = makeController({ isDesktopApp: true, loadBeatPanelSoftWall });
      const { handle } = mountPanel('supply-chain');
      expect(handle).toBeNull();
      controller.destroy();
    });
  });

  describe('SoftWallController pending beat follow outcomes', () => {
    it('shows the free-cap toast and drops the pending intent when addBeat returns FREE_CAP', async () => {
      capturePendingBeatFollow('shipping');
      const addBeat = vi.fn().mockResolvedValue({ ok: false, reason: 'FREE_CAP', currentCount: 1, limit: 1 });
      const showToast = vi.fn();
      const controller = new SoftWallController({
        isDestroyed: () => false,
        isDesktopApp: false,
        getAuthState: () => makeAuth('user-capped'),
        onEntitlementChange: () => () => {},
        loadFollowedBeats: async () => ({ addBeat, WM_FOLLOWED_BEATS_CHANGED }),
        showToast,
      });
      controller.handleAuthState(makeAuth('user-capped'));
      await vi.waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(expect.stringContaining('already has 1 global beat'));
      });
      expect(peekPendingBeatFollow()).toBeNull();
      expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).toBeNull();
      controller.destroy();
    });

    it('keeps the intent on UNAVAILABLE and resumes once followed beats become available', async () => {
      capturePendingBeatFollow('cyber');
      const addBeat = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, reason: 'UNAVAILABLE' })
        .mockResolvedValue({ ok: true, beats: ['cyber'], count: 1 });
      const controller = new SoftWallController({
        isDestroyed: () => false,
        isDesktopApp: false,
        getAuthState: () => makeAuth('user-late'),
        onEntitlementChange: () => () => {},
        loadFollowedBeats: async () => ({ addBeat, WM_FOLLOWED_BEATS_CHANGED }),
        followRetryBudgetMs: 0,
      });
      controller.handleAuthState(makeAuth('user-late'));
      await vi.waitFor(() => expect(addBeat).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 0));
      expect(peekPendingBeatFollow()?.beatId).toBe('cyber');
      expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).toBeNull();

      window.dispatchEvent(new CustomEvent(WM_FOLLOWED_BEATS_CHANGED, { detail: { beats: [] } }));
      await vi.waitFor(() => {
        expect(addBeat).toHaveBeenCalledTimes(2);
        expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).not.toBeNull();
      });
      expect(peekPendingBeatFollow()).toBeNull();
      controller.destroy();
    });

    it('drops the result when the signed-in account changes mid-follow', async () => {
      capturePendingBeatFollow('macro');
      let resolveAdd!: (v: unknown) => void;
      const addBeat = vi.fn(() => new Promise((r) => { resolveAdd = r; }));
      let authUser = 'user-a';
      const controller = new SoftWallController({
        isDestroyed: () => false,
        isDesktopApp: false,
        getAuthState: () => makeAuth(authUser),
        onEntitlementChange: () => () => {},
        loadFollowedBeats: async () => ({ addBeat, WM_FOLLOWED_BEATS_CHANGED } as never),
      });
      controller.handleAuthState(makeAuth('user-a'));
      await vi.waitFor(() => expect(addBeat).toHaveBeenCalledTimes(1));
      authUser = 'user-b';
      controller.handleAuthState(makeAuth('user-b'));
      resolveAdd({ ok: true, beats: ['macro'], count: 1 });
      await new Promise((r) => setTimeout(r, 0));
      expect(document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)).toBeNull();
      controller.destroy();
    });
  });
});
