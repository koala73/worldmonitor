import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PanelGateReason } from '@/services/panel-gating';
import { WM_DIGEST_TRIAL_STARTED } from '@/services/signup-lifecycle';
import type { AuthSession } from '@/services/auth-state';

const mockState = vi.hoisted(() => ({
  auth: { isPending: false, user: null } as AuthSession,
  entitlementState: { features: { tier: 0 }, validUntil: 0 } as { features: { tier: number }; validUntil: number } | null,
  authListeners: new Set<(s: AuthSession) => void>(),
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

import { LatestBriefPanel } from '@/components/LatestBriefPanel';

function makeAuth(userId: string | null): AuthSession {
  return {
    isPending: false,
    user: userId ? ({ id: userId, email: 'a@b.com', emailVerified: true } as AuthSession['user']) : null,
  };
}

describe('LatestBriefPanel Pro-only web gating (no Day-0 cardless trial diversion)', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    document.body.innerHTML = '';
    mockState.auth = makeAuth(null);
    mockState.entitlementState = { features: { tier: 0 }, validUntil: 0 };
    mockState.authListeners.clear();
    mockState.getClerkToken.mockReset().mockResolvedValue('mock-jwt');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    sessionStorage.clear();
    localStorage.clear();
  });

  it('shows standard locked Pro/Sign-in gate to anonymous visitors without a cardless trial pitch', () => {
    const panel = new LatestBriefPanel();
    document.body.appendChild(panel.getElement());

    const onAction = vi.fn();
    panel.showGatedCta(PanelGateReason.ANONYMOUS, onAction);

    expect(panel.getElement().querySelector('[data-latest-brief-trial-cta]')).toBeNull();
    const cta = panel.getElement().querySelector<HTMLButtonElement>('.panel-locked-cta');
    expect(cta).not.toBeNull();
    cta!.click();
    expect(onAction).toHaveBeenCalledTimes(1);
    panel.destroy();
  });

  it('keeps signed-in free users on the paid Pro upgrade CTA even if an email digest trial starts', () => {
    mockState.auth = makeAuth('user-free');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const panel = new LatestBriefPanel();
    document.body.appendChild(panel.getElement());

    const onUpgrade = vi.fn();
    panel.showGatedCta(PanelGateReason.FREE_TIER, onUpgrade);

    expect(panel.getElement().querySelector('[data-latest-brief-trial-cta]')).toBeNull();
    expect(panel.getElement().querySelector('.latest-brief-trial-badge')).toBeNull();

    // Starting an email digest trial must NOT unlock LatestBriefPanel on the web dashboard.
    window.dispatchEvent(
      new CustomEvent(WM_DIGEST_TRIAL_STARTED, {
        detail: { userId: 'user-free', endsAt: Date.now() + 7 * 24 * 60 * 60 * 1000 },
      }),
    );

    expect(panel.getElement().querySelector('.panel-locked-state')).not.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    const cta = panel.getElement().querySelector<HTMLButtonElement>('.panel-locked-cta');
    cta!.click();
    expect(onUpgrade).toHaveBeenCalledTimes(1);
    panel.destroy();
  });
});
