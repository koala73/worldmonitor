/**
 * Renders the real /pro React components (`ProEntitlementProvider`,
 * `PricingSection`, and `CheckoutReview`) against the real `annual-switch-state`
 * store so annual-switch UI states, reload persistence, late-response guards,
 * and account-switch resets are verified end-to-end.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const checkoutMocks = vi.hoisted(() => ({
  ensureClerk: vi.fn(),
  reopenAnnualSwitchStatus: vi.fn(),
  startCheckout: vi.fn(),
  showCheckoutErrorToast: vi.fn(),
  subscribeCheckoutPhase: vi.fn(() => () => {}),
  trackProAuthUnavailable: vi.fn(),
  tryResumeCheckoutFromUrl: vi.fn(async () => false),
}));

vi.mock('../../pro-test/src/services/checkout', () => checkoutMocks);
vi.mock('../../pro-test/src/services/ensure-user', () => ({ ensureProUserRecord: vi.fn(async () => {}) }));
vi.mock('../../pro-test/src/i18n', () => ({
  t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  tArray: () => [],
  currentLanguageBase: () => 'en',
}));

// Variable specifiers keep tsconfig.dom-tests.json (no `jsx` setting) from
// type-checking pro-test's TSX graph, and load React cleanly in CI and locally.
const APP_MOD = '../../pro-test/src/App.tsx';
const PRICING_MOD = '../../pro-test/src/components/PricingSection.tsx';
const REVIEW_MOD = '../../pro-test/src/components/CheckoutReview.tsx';
const STATE_MOD = '../../pro-test/src/services/annual-switch-state.ts';

const proRequire = createRequire(resolve('pro-test/package.json'));
const REACT = proRequire.resolve('react');
const REACT_DOM_CLIENT = proRequire.resolve('react-dom/client');

let unmount: (() => void) | undefined;

beforeEach(async () => {
  sessionStorage.clear();
  checkoutMocks.ensureClerk.mockReset();
  checkoutMocks.reopenAnnualSwitchStatus.mockReset();
  checkoutMocks.startCheckout.mockReset();
  checkoutMocks.subscribeCheckoutPhase.mockClear();
  const state = await import(/* @vite-ignore */ STATE_MOD);
  state.resetAnnualSwitchStateForTest();
  window.history.replaceState(null, '', '/pro');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
});

afterEach(async () => {
  unmount?.();
  unmount = undefined;
  document.body.replaceChildren();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  const state = await import(/* @vite-ignore */ STATE_MOD);
  state.resetAnnualSwitchStateForTest();
});

async function mountNode(element: unknown) {
  const { act } = await import(/* @vite-ignore */ REACT);
  const { createRoot } = await import(/* @vite-ignore */ REACT_DOM_CLIENT);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  unmount = () => act(() => root.unmount());
  return {
    host,
    rerender: async (next: unknown) => { await act(async () => root.render(next)); },
  };
}

describe('annual-switch-state reload persistence', () => {
  it('persists pending across simulated reloads and expires after TTL or confirmation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T12:00:00Z'));
    const state = await import(/* @vite-ignore */ STATE_MOD);

    state.beginAnnualSwitch('user_reload');
    expect(state.annualSwitchState('user_reload')).toBe('pending');
    expect(sessionStorage.getItem('wm:pro-annual-switch-pending')).toContain('user_reload');

    // Simulate a fresh page reload reading from sessionStorage.
    vi.resetModules();
    const reloaded = await import(/* @vite-ignore */ STATE_MOD);
    expect(reloaded.annualSwitchState('user_reload')).toBe('pending');

    // Confirming Pro Annual clears pending from memory and sessionStorage.
    reloaded.recordProPlan('user_reload', { isPro: true, planKey: 'pro_annual' });
    expect(reloaded.annualSwitchState('user_reload')).toBe('pro_annual');
    expect(sessionStorage.getItem('wm:pro-annual-switch-pending')).toBeNull();

    // Expired entries clear themselves and notify mounted subscribers after the 5-minute TTL.
    const notified = vi.fn();
    const unsub = reloaded.subscribeAnnualSwitch(notified);
    reloaded.beginAnnualSwitch('user_ttl');
    notified.mockClear();
    expect(reloaded.annualSwitchState('user_ttl')).toBe('pending');
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(notified).toHaveBeenCalledTimes(1);
    expect(reloaded.annualSwitchState('user_ttl')).toBeUndefined();
    expect(sessionStorage.getItem('wm:pro-annual-switch-pending')).toBeNull();
    unsub();
  });
});

describe('ProEntitlementProvider', () => {
  it('requests ?verify=annual when pending, blocks late-response downgrades, and resets on account switch', async () => {
    const { act, createElement } = await import(/* @vite-ignore */ REACT);
    const { ProEntitlementProvider, useProEntitlement } = await import(/* @vite-ignore */ APP_MOD);
    const state = await import(/* @vite-ignore */ STATE_MOD);

    let currentUserId = 'user_a';
    checkoutMocks.ensureClerk.mockImplementation(async () => ({
      user: { id: currentUserId },
      session: { getToken: async () => 'tok_a' },
    }));

    let resolveFirst!: (resp: Response) => void;
    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (requestedUrls.length === 1) {
        return new Promise<Response>((r) => { resolveFirst = r; });
      }
      if (url.includes('verify=annual')) {
        return new Response(JSON.stringify({ isPro: true, planKey: 'pro_annual' }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ isPro: false }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }));

    function Probe() {
      const ent = useProEntitlement();
      return createElement('output', { 'data-probe': '' }, `${ent.isPro}:${ent.isChecked}`);
    }

    const authA = { user: { id: 'user_a' }, isLoaded: true, signedIn: true };
    const { host, rerender } = await mountNode(
      createElement(ProEntitlementProvider, { auth: authA }, createElement(Probe)),
    );

    await vi.waitFor(() => expect(requestedUrls).toHaveLength(1));
    expect(requestedUrls[0]).toMatch(/\/me\/entitlement$/);

    // A confirmed annual switch arrives while the initial page-load fetch is still in flight.
    await act(async () => {
      state.recordProPlan('user_a', { isPro: true, planKey: 'pro_annual' });
    });
    await act(async () => {
      resolveFirst(new Response(JSON.stringify({ isPro: true, planKey: 'pro_monthly' }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }));
    });
    await vi.waitFor(() => expect(host.querySelector('[data-probe]')?.textContent).toBe('true:true'));
    expect(state.annualSwitchState('user_a')).toBe('pro_annual');

    // Switching to another signed-in account immediately clears stale isPro: true.
    currentUserId = 'user_b';
    state.beginAnnualSwitch('user_b');
    const authB = { user: { id: 'user_b' }, isLoaded: true, signedIn: true };
    await rerender(createElement(ProEntitlementProvider, { auth: authB }, createElement(Probe)));

    await vi.waitFor(() => expect(requestedUrls).toHaveLength(2));
    expect(requestedUrls[1]).toContain('/me/entitlement?verify=annual');
    await vi.waitFor(() => expect(state.annualSwitchState('user_b')).toBe('pro_annual'));
  });
});

describe('PricingSection annual-switch states', () => {
  it('renders Switch to Annual, Current plan badges, Check status, and disables sibling CTAs while pending', async () => {
    const { act, createElement } = await import(/* @vite-ignore */ REACT);
    const { PricingSection } = await import(/* @vite-ignore */ PRICING_MOD);
    const state = await import(/* @vite-ignore */ STATE_MOD);
    const onCheckout = vi.fn();

    const { host } = await mountNode(
      createElement(PricingSection, { onCheckout, userId: 'user_pro' }),
    );

    await act(async () => {
      state.recordProPlan('user_pro', { isPro: true, planKey: 'pro_monthly' });
    });

    // Annual billing is default: Pro card shows "Switch to Annual" and wires switchUserId.
    const switchBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Switch to Annual'));
    expect(switchBtn).toBeDefined();
    await act(async () => { switchBtn!.click(); });
    expect(onCheckout).toHaveBeenCalledWith(expect.any(String), undefined, 'user_pro');

    // Switching toggle to Monthly shows "Current plan · Pro Monthly".
    const monthlyToggle = [...host.querySelectorAll('button')].find((b) => b.textContent === 'pricing.billingMonthly');
    expect(monthlyToggle).toBeDefined();
    await act(async () => { monthlyToggle!.click(); });
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Current plan · Pro Monthly');

    // Pending state renders "Check status" and disables sibling checkout CTAs.
    const siblingBeforePending = [...host.querySelectorAll<HTMLButtonElement>('button:not([type="button"])')];
    expect(siblingBeforePending.length).toBeGreaterThan(0);
    for (const btn of siblingBeforePending) expect(btn.disabled).toBe(false);

    await act(async () => { state.beginAnnualSwitch('user_pro'); });
    const checkBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Check status'));
    expect(checkBtn).toBeDefined();
    await act(async () => { checkBtn!.click(); });
    expect(checkoutMocks.reopenAnnualSwitchStatus).toHaveBeenCalledWith('user_pro');

    const otherCheckoutBtns = [...host.querySelectorAll<HTMLButtonElement>('button:not([type="button"])')];
    expect(otherCheckoutBtns.length).toBeGreaterThan(0);
    for (const btn of otherCheckoutBtns) expect(btn.disabled).toBe(true);

    // Confirmed annual renders "Current plan · Pro Annual".
    await act(async () => { state.recordProPlan('user_pro', { isPro: true, planKey: 'pro_annual' }); });
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Current plan · Pro Annual');
  });
});

describe('CheckoutReview annual-switch states', () => {
  it('shows Switch to Annual, Check status, and Current plan badges instead of a dead Continue CTA', async () => {
    window.history.replaceState(null, '', '/pro?review=pro&billing=annual');
    const { act, createElement } = await import(/* @vite-ignore */ REACT);
    const { default: CheckoutReview } = await import(/* @vite-ignore */ REVIEW_MOD);
    const state = await import(/* @vite-ignore */ STATE_MOD);
    const onCheckout = vi.fn();

    const { host } = await mountNode(
      createElement(CheckoutReview, { onCheckout, userId: 'user_rev' }),
    );
    await vi.waitFor(() => expect(host.querySelector('h1')?.textContent).toBe('pricing.review.title'));

    await act(async () => {
      state.recordProPlan('user_rev', { isPro: true, planKey: 'pro_monthly' });
    });
    const switchBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Switch to Annual'));
    expect(switchBtn).toBeDefined();
    await act(async () => { switchBtn!.click(); });
    expect(onCheckout).toHaveBeenCalledWith(expect.any(String), undefined, 'user_rev');

    // Pending shows "Check status" and reopens the status dialog.
    await act(async () => { state.beginAnnualSwitch('user_rev'); });
    const checkBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Check status'));
    expect(checkBtn).toBeDefined();
    await act(async () => { checkBtn!.click(); });
    expect(checkoutMocks.reopenAnnualSwitchStatus).toHaveBeenCalledWith('user_rev');

    // Confirmed annual shows "Current plan · Pro Annual".
    await act(async () => { state.recordProPlan('user_rev', { isPro: true, planKey: 'pro_annual' }); });
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Current plan · Pro Annual');
  });
});
