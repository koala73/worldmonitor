import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PanelGateReason } from '@/services/panel-gating';
import { SoftWallController } from '@/app/soft-wall-controller';
import {
  consumeSoftWallAttribution,
  recordSoftWallAttribution,
} from '@/services/soft-wall';
import { WM_DIGEST_TRIAL_STARTED } from '@/services/signup-lifecycle';
import type { AuthSession } from '@/services/auth-state';

const mockState = vi.hoisted(() => ({
  auth: { isPending: false, user: null } as AuthSession,
  entitlementState: { features: { tier: 0 }, validUntil: 0 } as { features: { tier: number }; validUntil: number } | null,
  authListeners: new Set<(s: AuthSession) => void>(),
  loadDigestTrialNotice: vi.fn(),
  checkDigestTrialOfferState: vi.fn(),
  openSoftWallClerkAuth: vi.fn(),
  getClerkToken: vi.fn(),
}));

vi.mock('@/services/auth-state', () => ({
  getAuthState: () => mockState.auth,
  subscribeAuthState: (cb: (s: AuthSession) => void) => {
    mockState.authListeners.add(cb);
    return () => { mockState.authListeners.delete(cb); };
  },
}));

vi.mock('@/services/entitlements', () => ({
  getEntitlementState: () => mockState.entitlementState,
  onEntitlementChange: () => () => {},
  hasTier: () => false,
  isEntitled: () => false,
}));

vi.mock('@/services/desktop-runtime', () => ({
  isDesktopRuntime: () => false,
}));

vi.mock('@/services/clerk', () => ({
  getClerkToken: (...args: unknown[]) => mockState.getClerkToken(...args),
  clearClerkTokenCache: vi.fn(),
}));

vi.mock('@/services/signup-lifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/signup-lifecycle')>();
  return {
    ...actual,
    loadDigestTrialNotice: (...args: unknown[]) => mockState.loadDigestTrialNotice(...args),
    checkDigestTrialOfferState: (...args: unknown[]) => mockState.checkDigestTrialOfferState(...args),
    canOfferSettingsDigestTrial: async (...args: unknown[]) =>
      (await mockState.checkDigestTrialOfferState(...args)) === 'eligible',
  };
});

vi.mock('@/components/soft-wall-auth', () => ({
  openSoftWallClerkAuth: (...args: unknown[]) => mockState.openSoftWallClerkAuth(...args),
}));

import { LatestBriefPanel } from '@/components/LatestBriefPanel';

function makeAuth(userId: string | null): AuthSession {
  return {
    isPending: false,
    user: userId ? ({ id: userId, email: 'a@b.com', emailVerified: true } as AuthSession['user']) : null,
  };
}

describe('LatestBriefPanel web 7-day Pro Daily Brief trial', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    document.body.innerHTML = '';
    mockState.auth = makeAuth(null);
    mockState.entitlementState = { features: { tier: 0 }, validUntil: 0 };
    mockState.authListeners.clear();
    mockState.loadDigestTrialNotice.mockReset().mockResolvedValue(null);
    mockState.checkDigestTrialOfferState.mockReset().mockResolvedValue('ineligible');
    mockState.openSoftWallClerkAuth.mockReset().mockResolvedValue(undefined);
    mockState.getClerkToken.mockReset().mockResolvedValue('mock-jwt');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    sessionStorage.clear();
    localStorage.clear();
  });

  it('offers 7-day Daily Brief signup CTA to anonymous visitors and records latest-brief-trial attribution', async () => {
    const panel = new LatestBriefPanel();
    document.body.appendChild(panel.getElement());

    const onAction = vi.fn();
    panel.showGatedCta(PanelGateReason.ANONYMOUS, onAction);

    const cta = panel.getElement().querySelector<HTMLButtonElement>('[data-latest-brief-trial-cta="anonymous"]');
    expect(cta).not.toBeNull();
    expect(cta?.textContent).toContain('Sign up free for 7-day Daily Brief');

    cta!.click();
    expect(consumeSoftWallAttribution()).toBe('latest-brief-trial');
    await vi.waitFor(() => {
      expect(mockState.openSoftWallClerkAuth).toHaveBeenCalledWith(true);
    });

    const fallback = panel.getElement().querySelector<HTMLButtonElement>('[data-latest-brief-upgrade-fallback="anonymous"]');
    fallback!.click();
    expect(onAction).toHaveBeenCalledTimes(1);
    panel.destroy();
  });

  it('offers Start 7-day Pro Daily Brief CTA to eligible signed-in free users and keeps default Upgrade CTA for holdout', async () => {
    mockState.auth = makeAuth('user-eligible');
    mockState.loadDigestTrialNotice.mockResolvedValue(null);
    mockState.checkDigestTrialOfferState.mockResolvedValue('eligible');

    const openDigestTrialConfirm = vi.fn();
    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => mockState.auth,
      onEntitlementChange: () => () => {},
      openDigestTrialConfirm,
    });

    const panel = new LatestBriefPanel();
    document.body.appendChild(panel.getElement());
    const onUpgrade = vi.fn();
    panel.showGatedCta(PanelGateReason.FREE_TIER, onUpgrade);

    await vi.waitFor(() => {
      const cta = panel.getElement().querySelector<HTMLButtonElement>('[data-latest-brief-trial-cta="free"]');
      expect(cta).not.toBeNull();
      expect(cta?.textContent).toContain('Start 7-day Pro Daily Brief (Free)');
    });

    panel.getElement().querySelector<HTMLButtonElement>('[data-latest-brief-trial-cta="free"]')!.click();
    expect(openDigestTrialConfirm).toHaveBeenCalledWith('user-eligible', undefined, 'soft_wall');
    panel.destroy();

    // Holdout / ineligible user must NOT get trial CTA
    mockState.auth = makeAuth('user-holdout');
    mockState.checkDigestTrialOfferState.mockResolvedValue('ineligible');
    const holdoutPanel = new LatestBriefPanel();
    document.body.appendChild(holdoutPanel.getElement());
    holdoutPanel.showGatedCta(PanelGateReason.FREE_TIER, onUpgrade);
    await vi.waitFor(() => expect(mockState.checkDigestTrialOfferState).toHaveBeenCalledWith('user-holdout'));
    await new Promise((r) => setTimeout(r, 0));
    expect(holdoutPanel.getElement().querySelector('[data-latest-brief-trial-cta="free"]')).toBeNull();
    holdoutPanel.destroy();
    controller.destroy();
  });

  it('unlocks LatestBriefPanel on web during an active 7-day digest trial and shows trial days badge', async () => {
    const endsAt = Date.now() + 5 * 24 * 60 * 60 * 1000;
    mockState.auth = makeAuth('user-trial-active');
    mockState.loadDigestTrialNotice.mockResolvedValue({ state: 'active', endsAt });
    mockState.checkDigestTrialOfferState.mockResolvedValue('ineligible');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'ready',
          issueDate: '2026-12-11',
          dateLong: 'December 11, 2026',
          greeting: 'Good morning',
          threadCount: 4,
          magazineUrl: 'https://www.worldmonitor.app/brief/2026-12-11?sig=abc',
          trialEndsAt: endsAt,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const panel = new LatestBriefPanel();
    document.body.appendChild(panel.getElement());
    panel.showGatedCta(PanelGateReason.FREE_TIER, vi.fn());

    await vi.waitFor(() => {
      const badge = panel.getElement().querySelector('.latest-brief-trial-badge');
      expect(badge).not.toBeNull();
      expect(badge?.textContent).toContain('7-day Pro trial');
      expect(panel.getElement().querySelector('.latest-brief-card--ready')).not.toBeNull();
    });

    // Direct account switch (A -> B): even if layout gating runs showGatedCta
    // BEFORE LatestBriefPanel's own auth listener fires, user A's brief is cleared.
    mockState.auth = makeAuth('user-other-free');
    mockState.loadDigestTrialNotice.mockResolvedValue(null);
    mockState.checkDigestTrialOfferState.mockResolvedValue('ineligible');
    panel.showGatedCta(PanelGateReason.FREE_TIER, vi.fn());
    expect(panel.getElement().querySelector('.latest-brief-card--ready')).toBeNull();
    expect(panel.getElement().querySelector('.panel-locked-state')).not.toBeNull();
    panel.destroy();
  });

  it('unlocks immediately on WM_DIGEST_TRIAL_STARTED and routes latest-brief-trial post-auth attribution', async () => {
    const endsAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
    mockState.auth = makeAuth('user-live-start');
    mockState.loadDigestTrialNotice.mockResolvedValue(null);
    mockState.checkDigestTrialOfferState.mockResolvedValue('eligible');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ status: 'composing', issueDate: '2026-12-11', trialEndsAt: endsAt }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const panel = new LatestBriefPanel();
    document.body.appendChild(panel.getElement());
    panel.showGatedCta(PanelGateReason.FREE_TIER, vi.fn());

    await vi.waitFor(() => {
      expect(panel.getElement().querySelector('[data-latest-brief-trial-cta="free"]')).not.toBeNull();
    });

    window.dispatchEvent(
      new CustomEvent(WM_DIGEST_TRIAL_STARTED, { detail: { userId: 'user-live-start', endsAt } }),
    );

    await vi.waitFor(() => {
      expect(panel.getElement().querySelector('.latest-brief-trial-badge')).not.toBeNull();
      expect(panel.getElement().textContent).toContain('Your 7-day Pro Daily Brief trial is active');
    });
    panel.destroy();

    // Post-auth attribution opens soft-wall-confirm for eligible users only (not holdout)
    recordSoftWallAttribution('latest-brief-trial');
    const openDigestTrialConfirm = vi.fn();
    const eligibleController = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => mockState.auth,
      onEntitlementChange: () => () => {},
      canOfferDigestTrial: vi.fn().mockResolvedValue(true),
      openDigestTrialConfirm,
    });
    eligibleController.handleAuthState(mockState.auth);
    await vi.waitFor(() => {
      expect(openDigestTrialConfirm).toHaveBeenCalledWith('user-live-start', undefined, 'soft_wall');
    });
    eligibleController.destroy();

    recordSoftWallAttribution('latest-brief-trial');
    const openHoldoutConfirm = vi.fn();
    const holdoutController = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      getAuthState: () => mockState.auth,
      onEntitlementChange: () => () => {},
      canOfferDigestTrial: vi.fn().mockResolvedValue(false),
      openDigestTrialConfirm: openHoldoutConfirm,
    });
    holdoutController.handleAuthState(mockState.auth);
    await new Promise((r) => setTimeout(r, 0));
    expect(openHoldoutConfirm).not.toHaveBeenCalled();
    holdoutController.destroy();
  });

  it('replaces a stale brief card with the upgrade CTA when a trial expires and the server denies without an entitlement snapshot', async () => {
    const startNow = Date.now();
    const endsAt = startNow + 60_000;
    mockState.auth = makeAuth('user-expiring');
    mockState.entitlementState = null;

    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ status: 'composing', issueDate: '2026-12-11', trialEndsAt: endsAt }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: 'Authentication required' }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: 'pro_required' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const panel = new LatestBriefPanel();
    document.body.appendChild(panel.getElement());

    window.dispatchEvent(
      new CustomEvent(WM_DIGEST_TRIAL_STARTED, { detail: { userId: 'user-expiring', endsAt } }),
    );

    await vi.waitFor(() => {
      expect(panel.getElement().querySelector('.latest-brief-trial-badge')).not.toBeNull();
    });

    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(endsAt + 1_000);
    try {
      // First expired-trial refresh hits a transient 401 session_desync
      await panel.refresh();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(panel.getElement().textContent).toContain('Reconnecting to your account');

      // Follow-up retry still resolves the expired trial and renders the Pro required card
      await panel.refresh();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(panel.getElement().querySelector('.latest-brief-trial-badge')).toBeNull();
      expect(panel.getElement().textContent).not.toContain('Your 7-day Pro Daily Brief trial is active');
      expect(panel.getElement().querySelector('.latest-brief-empty-title')?.textContent).toBe('Pro required.');
      expect(panel.getElement().querySelector('.latest-brief-empty-body')?.textContent).toContain('Upgrade to unlock');
    } finally {
      dateNowSpy.mockRestore();
      panel.destroy();
    }
  });
  it('retries the trial lookup after a transient failure so an active-trial user is not left on the upgrade CTA', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const endsAt = Date.now() + 5 * 24 * 60 * 60 * 1000;
      mockState.auth = makeAuth('user-trial-timeout');
      // First pass: both lookups time out (notice null, offer state unavailable).
      mockState.loadDigestTrialNotice.mockResolvedValueOnce(null).mockResolvedValue({ state: 'active', endsAt });
      mockState.checkDigestTrialOfferState.mockResolvedValueOnce('unavailable').mockResolvedValue('ineligible');
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({ status: 'composing', issueDate: '2026-12-11', trialEndsAt: endsAt }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const panel = new LatestBriefPanel();
      document.body.appendChild(panel.getElement());
      panel.showGatedCta(PanelGateReason.FREE_TIER, vi.fn());

      await vi.waitFor(() => expect(mockState.loadDigestTrialNotice).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(0);
      expect(panel.getElement().querySelector('.panel-locked-state')).not.toBeNull();

      await vi.advanceTimersByTimeAsync(4_000);
      await vi.waitFor(() => expect(mockState.loadDigestTrialNotice).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(500);
      await vi.waitFor(() => {
        expect(panel.getElement().querySelector('.panel-locked-state')).toBeNull();
        expect(panel.getElement().querySelector('.latest-brief-trial-badge')).not.toBeNull();
      });
      panel.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry when the trial lookup confirms the user has no active trial', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      mockState.auth = makeAuth('user-no-trial');
      mockState.loadDigestTrialNotice.mockResolvedValue(null);
      mockState.checkDigestTrialOfferState.mockResolvedValue('ineligible');
      const panel = new LatestBriefPanel();
      document.body.appendChild(panel.getElement());
      panel.showGatedCta(PanelGateReason.FREE_TIER, vi.fn());
      await vi.waitFor(() => expect(mockState.loadDigestTrialNotice).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(mockState.loadDigestTrialNotice).toHaveBeenCalledTimes(1);
      expect(panel.getElement().querySelector('.panel-locked-state')).not.toBeNull();
      panel.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});
