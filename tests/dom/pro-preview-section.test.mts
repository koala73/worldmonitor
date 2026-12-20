/**
 * ProPreviewSection gating states (plan U4, R7-R9).
 *
 * The load-bearing contract is R9: while access is resolving, or when
 * entitlement verification terminally failed, the component renders NOTHING —
 * an outage must never manufacture an upgrade prompt (the WORLDMONITOR-NY
 * failure class). The rest: anonymous gets the sign-in branch, settled free
 * gets sample + CTA with mission attribution (the /pro plan picker shows the Terms), entitled gets
 * nothing, dismissal persists and reopens only on explicit interaction.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = {
  auth: { user: null as null | { id: string }, isPending: false },
  tierResolved: true,
  verification: 'verified' as string,
  gateReason: 'FREE_TIER' as 'NONE' | 'ANONYMOUS' | 'FREE_TIER',
  billingRefined: false,
};

const analytics = {
  trackProPreviewViewed: vi.fn(),
  trackProPreviewInvitation: vi.fn(),
  trackProPreviewSignIn: vi.fn(),
  trackProPreviewCta: vi.fn(),
  trackProPreviewDismissed: vi.fn(),
};
const openUpgradePlans = vi.fn(async () => {});
const unsubAuth = vi.fn();
const unsubEnt = vi.fn();
const unsubVer = vi.fn();
const unsubBilling = vi.fn();
const billingListeners: Array<() => void> = [];

vi.mock('@/services/auth-state', () => ({
  getAuthState: () => state.auth,
  subscribeAuthState: () => unsubAuth,
}));
vi.mock('@/services/entitlements', () => ({
  getEntitlementVerificationStatus: () => state.verification,
  onEntitlementChange: () => unsubEnt,
  onEntitlementVerificationChange: () => unsubVer,
}));
vi.mock('@/services/widget-store', () => ({
  isProTierResolved: () => state.tierResolved,
}));
vi.mock('@/services/panel-gating', () => ({
  PanelGateReason: { NONE: 'NONE', ANONYMOUS: 'ANONYMOUS', FREE_TIER: 'FREE_TIER' },
  getPanelGateReason: () => state.gateReason,
  resolveBillingAwareGateReason: (reason: string) =>
    state.billingRefined ? 'PAYMENT_ON_HOLD' : reason,
}));
vi.mock('@/services/billing', () => ({
  onSubscriptionChange: (listener: () => void) => {
    billingListeners.push(listener);
    return unsubBilling;
  },
}));
vi.mock('@/services/analytics', () => analytics);
vi.mock('@/services/clerk', () => ({ openSignIn: vi.fn() }));
vi.mock('@/services/upgrade-flow', () => ({ openUpgradePlans }));
vi.mock('@/utils/legal-links', () => ({
  createCheckoutConsentElement: () => {
    const el = document.createElement('div');
    el.className = 'checkout-consent-marker';
    return el;
  },
}));

const { ProPreviewSection } = await import('@/components/ProPreviewSection');

function makeSection() {
  return new ProPreviewSection({
    missionId: 'osint-newsroom',
    panelKey: 'gdelt-intel',
    previewId: 'intel-memory',
    title: 'Similar events',
    unlockCopy: 'Pro unlocks intel memory.',
    renderSample: () => {
      const el = document.createElement('div');
      el.className = 'sample-marker';
      return el;
    },
  });
}

// Controllable IntersectionObserver: the component's viewed emit is
// visibility-gated (a render is not a view), so tests drive intersection
// explicitly via intersectAll().
const ioInstances: Array<{ cb: IntersectionObserverCallback; targets: Element[] }> = [];
function intersectAll(visible = true, ratio = visible ? 1 : 0): void {
  for (const inst of ioInstances) {
    inst.cb(
      inst.targets.map((t) => ({ isIntersecting: visible, intersectionRatio: ratio, target: t }) as IntersectionObserverEntry),
      {} as IntersectionObserver,
    );
  }
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  vi.clearAllMocks();
  ioInstances.length = 0;
  billingListeners.length = 0;
  vi.stubGlobal('IntersectionObserver', class {
    private entry: { cb: IntersectionObserverCallback; targets: Element[] };
    constructor(cb: IntersectionObserverCallback) {
      this.entry = { cb, targets: [] };
      ioInstances.push(this.entry);
    }
    observe(el: Element) { this.entry.targets.push(el); }
    disconnect() { this.entry.targets.length = 0; }
    unobserve() {}
  });
  state.auth = { user: { id: 'u1' }, isPending: false };
  state.tierResolved = true;
  state.verification = 'verified';
  state.gateReason = 'FREE_TIER';
  state.billingRefined = false;
});

describe('R9 — uncertainty never upsells', () => {
  it('renders nothing while auth is pending', () => {
    state.auth = { user: null, isPending: true };
    const el = makeSection().getElement();
    expect(el.hidden).toBe(true);
    expect(el.querySelector('button')).toBeNull();
    expect(analytics.trackProPreviewViewed).not.toHaveBeenCalled();
  });

  it('renders nothing while entitlement verification is still running', () => {
    state.tierResolved = false;
    state.verification = 'pending';
    const el = makeSection().getElement();
    expect(el.hidden).toBe(true);
    expect(el.querySelector('button')).toBeNull();
  });

  it('renders nothing on terminal verification failure for a signed-in user', () => {
    state.tierResolved = false;
    state.verification = 'unavailable';
    const el = makeSection().getElement();
    expect(el.hidden).toBe(true);
    expect(el.textContent).not.toContain('Upgrade');
  });
});

describe('gating branches', () => {
  it('entitled users get nothing — the panel shows real content instead', () => {
    state.gateReason = 'NONE';
    const el = makeSection().getElement();
    expect(el.hidden).toBe(true);
    expect(analytics.trackProPreviewViewed).not.toHaveBeenCalled();
  });

  it('anonymous gets the sample and a Sign In branch without checkout consent', () => {
    state.auth = { user: null, isPending: false };
    state.gateReason = 'ANONYMOUS';
    const el = makeSection().getElement();
    expect(el.hidden).toBe(false);
    expect(el.querySelector('.sample-marker')).not.toBeNull();
    expect(el.querySelector('.pro-preview__cta')?.textContent).toBe('Sign In');
    expect(el.querySelector('.checkout-consent-marker')).toBeNull();
    // Render alone is not a view — only intersection emits.
    expect(analytics.trackProPreviewViewed).not.toHaveBeenCalled();
    intersectAll();
    expect(analytics.trackProPreviewInvitation).toHaveBeenCalledOnce();
    expect(analytics.trackProPreviewViewed).not.toHaveBeenCalled();
    el.querySelector('summary')!.click();
    intersectAll();
    el.querySelector<HTMLButtonElement>('.pro-preview__cta')!.click();
    expect(analytics.trackProPreviewSignIn).toHaveBeenCalledWith('osint-newsroom', 'gdelt-intel');
    expect(analytics.trackProPreviewCta).not.toHaveBeenCalled();
    expect(analytics.trackProPreviewViewed).toHaveBeenCalledWith('osint-newsroom', 'gdelt-intel', undefined);
  });

  it('counts a view only when at least 30% of the sample itself is visible', () => {
    const el = makeSection().getElement();
    el.querySelector('summary')!.click();
    const sample = el.querySelector('.sample-marker');
    const observer = ioInstances[ioInstances.length - 1]!;
    function showSample(ratio: number) {
      observer.cb(observer.targets.map(target => ({
        target,
        isIntersecting: target !== sample || ratio > 0,
        intersectionRatio: target === sample ? ratio : 1,
      }) as IntersectionObserverEntry), {} as IntersectionObserver);
    }
    showSample(0);
    showSample(0.29);
    expect(analytics.trackProPreviewInvitation).toHaveBeenCalledTimes(1);
    expect(analytics.trackProPreviewViewed).not.toHaveBeenCalled();
    showSample(0.3);
    showSample(1);
    expect(analytics.trackProPreviewViewed).toHaveBeenCalledTimes(1);
  });

  it('settled free gets sample, copy, and an Upgrade CTA with no consent line (viewed once)', () => {
    const section = makeSection();
    const el = section.getElement();
    expect(el.hidden).toBe(false);
    expect(el.querySelector('.sample-marker')).not.toBeNull();
    expect(el.textContent).toContain('Pro unlocks intel memory.');
    // The CTA opens the /pro plan picker, which carries the Terms itself.
    expect(el.querySelector('.checkout-consent-marker')).toBeNull();
    expect(el.querySelector('.pro-preview__cta')?.textContent).toBe('Upgrade to Pro');
    // Below-fold renders never count; the first intersection counts once.
    expect(analytics.trackProPreviewViewed).not.toHaveBeenCalled();
    const details = el.querySelector('details')!;
    expect(details.open).toBe(false);
    details.querySelector('summary')!.click();
    expect(details.open).toBe(true);
    intersectAll();
    intersectAll();
    expect(analytics.trackProPreviewViewed).toHaveBeenCalledTimes(1);
  });
});

describe('CTA attribution', () => {
  it('routes the upgrade through the shared flow with mission attribution', async () => {
    const el = makeSection().getElement();
    (el.querySelector('.pro-preview__cta') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(openUpgradePlans).toHaveBeenCalled());
    expect(analytics.trackProPreviewCta).toHaveBeenCalledWith('osint-newsroom', 'gdelt-intel', undefined);
    expect(openUpgradePlans).toHaveBeenCalledWith({
      missionId: 'osint-newsroom',
      panelKey: 'gdelt-intel',
    });
  });
});

describe('billing limbo (#4771)', () => {
  it('a paying customer with a billing problem never sees a fresh-checkout CTA', () => {
    state.billingRefined = true;
    const el = makeSection().getElement();
    expect(el.hidden).toBe(true);
    expect(el.textContent).not.toContain('Upgrade');
    expect(analytics.trackProPreviewViewed).not.toHaveBeenCalled();
  });

  it('reacts when billing changes without an entitlement event', () => {
    const section = makeSection();
    expect(section.getElement().hidden).toBe(false);

    state.billingRefined = true;
    for (const listener of [...billingListeners]) listener();

    expect(section.getElement().hidden).toBe(true);
    expect(section.getElement().textContent).not.toContain('Upgrade');
  });
});

describe('teardown', () => {
  it('destroy() releases every subscription and detaches the element', () => {
    const host = document.createElement('div');
    const section = makeSection();
    host.appendChild(section.getElement());
    section.destroy();
    expect(unsubAuth).toHaveBeenCalledOnce();
    expect(unsubEnt).toHaveBeenCalledOnce();
    expect(unsubVer).toHaveBeenCalledOnce();
    expect(unsubBilling).toHaveBeenCalledOnce();
    expect(host.childElementCount).toBe(0);
  });
});

describe('dismissal (R8)', () => {
  it('persists across instances and reopens only on explicit interaction', () => {
    const first = makeSection();
    expect(first.getElement().classList.contains('pro-preview--dismissed')).toBe(false);
    const dismiss = first.getElement().querySelector('.pro-preview__dismiss') as HTMLButtonElement;
    expect(dismiss.getAttribute('aria-label')).toBe('Dismiss Pro preview');
    dismiss.click();
    expect(analytics.trackProPreviewDismissed).toHaveBeenCalledWith('osint-newsroom', 'gdelt-intel');
    expect(first.getElement().classList.contains('pro-preview--dismissed')).toBe(true);
    expect(first.getElement().querySelector('.pro-preview__reopen')).not.toBeNull();

    // Simulated reload: a fresh instance sees the persisted dismissal.
    const second = makeSection();
    const el = second.getElement();
    expect(el.classList.contains('pro-preview--dismissed')).toBe(true);
    expect(el.querySelector('.pro-preview__cta')).toBeNull();
    const reopen = el.querySelector('.pro-preview__reopen') as HTMLButtonElement;
    expect(reopen).not.toBeNull();
    reopen.click();
    expect(el.classList.contains('pro-preview--dismissed')).toBe(false);
    expect(el.querySelector('.pro-preview__cta')?.textContent).toBe('Upgrade to Pro');
  });

  it('keeps dismiss and reopen decisions when storage writes fail', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const section = makeSection();

    (section.getElement().querySelector('.pro-preview__dismiss') as HTMLButtonElement).click();
    expect(section.getElement().querySelector('.pro-preview__reopen')).not.toBeNull();

    (section.getElement().querySelector('.pro-preview__reopen') as HTMLButtonElement).click();
    expect(section.getElement().querySelector('.pro-preview__cta')).not.toBeNull();
  });
});

it('identifies the historical examples and links to their public sources', async () => {
  const { MISSION_PREVIEW_REGISTRY } = await import('@/services/mission-preview-registry');
  for (const [mission, date, host] of [
    ['macro-market-watch', '18 Sep 2024', 'www.federalreserve.gov'],
    ['osint-newsroom', '6 Feb 2023', 'earthquake.usgs.gov'],
  ] as const) {
    const sample = MISSION_PREVIEW_REGISTRY[mission]!.renderSample();
    expect(sample.textContent).toContain('Historical');
    expect(sample.textContent).toContain(date);
    const source = sample.querySelector('a')!;
    expect(new URL(source.href).hostname).toBe(host);
    expect(source.closest('[aria-hidden="true"]')).toBeNull();
  }
});

it('keeps placement fixed while comparing the old sample with a dated example for free accounts', async () => {
  const { resolveMissionPreview } = await import('@/services/mission-preview-registry');
  const spec = resolveMissionPreview('macro-market-watch', 'macro-signals')!;
  for (const [id, arm] of [['user1', 'illustrative'], ['user2', 'illustrative'], ['user4', 'historical'], ['user5', 'historical']] as const) {
    state.auth.user = { id };
    const section = new ProPreviewSection(spec);
    const el = section.getElement();
    expect(el.querySelector('summary')?.textContent).toContain('Macro signals');
    el.querySelector('summary')!.click();
    intersectAll();
    expect(el.textContent).toContain(arm === 'historical' ? '18 Sep 2024' : 'Global M2');
    expect(analytics.trackProPreviewViewed).toHaveBeenLastCalledWith(spec.missionId, spec.panelKey, arm);
    section.destroy();
  }
});

it('records the assigned sample after signing in through an anonymous preview', async () => {
  const { resolveMissionPreview } = await import('@/services/mission-preview-registry');
  state.auth.user = null;
  state.gateReason = 'ANONYMOUS';
  const section = new ProPreviewSection(resolveMissionPreview('macro-market-watch', 'macro-signals')!);
  const el = section.getElement();
  el.querySelector('summary')!.click();
  intersectAll();
  state.auth.user = { id: 'user1' };
  state.gateReason = 'FREE_TIER';
  billingListeners.forEach(listener => listener());
  intersectAll();
  expect(analytics.trackProPreviewViewed).toHaveBeenCalledTimes(2);
  expect(analytics.trackProPreviewViewed).toHaveBeenLastCalledWith('macro-market-watch', 'macro-signals', 'illustrative');
  el.querySelector<HTMLButtonElement>('.pro-preview__cta')!.click();
  expect(analytics.trackProPreviewCta).toHaveBeenCalledWith('macro-market-watch', 'macro-signals', 'illustrative');
  section.destroy();
});

it('keeps both exposures observable after an agent-suppressed intersection', async () => {
  const { suppressNextAgentPanelView } = await import('@/services/agent-analytics-privacy');
  vi.useFakeTimers();
  const section = makeSection();
  try {
    section.getElement().querySelector('summary')!.click();
    suppressNextAgentPanelView('gdelt-intel');
    intersectAll();
    expect(analytics.trackProPreviewInvitation).not.toHaveBeenCalled();
    expect(analytics.trackProPreviewViewed).not.toHaveBeenCalled();
    const observedSummary = section.getElement().querySelector('summary');
    vi.advanceTimersByTime(5_001);
    billingListeners.forEach(listener => listener());
    expect(section.getElement().querySelector('summary')).toBe(observedSummary);
    expect(section.getElement().querySelector('details')?.open).toBe(true);
    intersectAll(true, 0.2);
    intersectAll();
    expect(analytics.trackProPreviewInvitation).not.toHaveBeenCalled();
    expect(analytics.trackProPreviewViewed).not.toHaveBeenCalled();
    intersectAll(false);
    intersectAll();
    intersectAll();
    expect(analytics.trackProPreviewInvitation).toHaveBeenCalledOnce();
    expect(analytics.trackProPreviewViewed).toHaveBeenCalledOnce();
  } finally {
    section.destroy();
    vi.useRealTimers();
  }
});

it('does not count an agent invitation when billing hides and restores a visible preview', async () => {
  const { suppressNextAgentPanelView } = await import('@/services/agent-analytics-privacy');
  vi.useFakeTimers();
  const section = makeSection();
  try {
    suppressNextAgentPanelView('gdelt-intel');
    intersectAll();
    state.billingRefined = true;
    billingListeners.forEach(listener => listener());
    expect(section.getElement().hidden).toBe(true);
    vi.advanceTimersByTime(5_001);
    state.billingRefined = false;
    billingListeners.forEach(listener => listener());
    expect(section.getElement().hidden).toBe(false);
    intersectAll();
    expect(analytics.trackProPreviewInvitation).not.toHaveBeenCalled();
    intersectAll(false);
    intersectAll();
    expect(analytics.trackProPreviewInvitation).toHaveBeenCalledOnce();
    expect(analytics.trackProPreviewViewed).not.toHaveBeenCalled();
  } finally {
    section.destroy();
    vi.useRealTimers();
  }
});

it.each(['reopen', 'sign-in'])('counts a fresh invitation on %s after agent suppression', async (action) => {
  const { suppressNextAgentPanelView } = await import('@/services/agent-analytics-privacy');
  const { resolveMissionPreview } = await import('@/services/mission-preview-registry');
  vi.useFakeTimers();
  state.auth.user = null;
  state.gateReason = 'ANONYMOUS';
  const section = new ProPreviewSection(resolveMissionPreview('macro-market-watch', 'macro-signals')!);
  const el = section.getElement();
  try {
    el.querySelector('summary')!.click();
    suppressNextAgentPanelView('macro-signals');
    intersectAll();
    vi.advanceTimersByTime(5_001);
    if (action === 'reopen') {
      el.querySelector<HTMLButtonElement>('.pro-preview__dismiss')!.click();
      el.querySelector<HTMLButtonElement>('.pro-preview__reopen')!.click();
    } else {
      state.auth.user = { id: 'user1' };
      state.gateReason = 'FREE_TIER';
      billingListeners.forEach(listener => listener());
    }
    intersectAll();
    intersectAll();
    expect(analytics.trackProPreviewInvitation).toHaveBeenCalledOnce();
    expect(analytics.trackProPreviewViewed).toHaveBeenCalledOnce();
  } finally {
    section.destroy();
    vi.useRealTimers();
  }
});
