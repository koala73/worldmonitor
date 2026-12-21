import { afterEach, describe, expect, it, vi } from 'vitest';
import { canShowD0ProOffer } from '@/services/d0-pro-offer';
import * as entitlements from '@/services/entitlements';
import { PENDING_CHECKOUT_KEY } from '@/services/checkout-boot-state';
import productFacts from '../../shared/product-facts.generated.json';
import type { BeatId } from '../../shared/beats';
import {
  _resetD0PromptDecisionForTests,
  decideAboutYouPrompt,
  getD0PromptDecision,
  reportD0PromptDecision,
  reserveD0Prompt,
  waitForD0PromptDecision,
} from '@/services/onboarding-prompt';
import { __setClerkInstanceForTests, getCurrentClerkUser } from '@/services/clerk';
import {
  __setConvexClientForTests,
  invalidateConvexAuthForSignOut,
  waitForUserRecordEnsured,
} from '@/services/convex-client';
import {
  canOfferSettingsDigestTrial,
  checkDigestTrialOfferState,
  createDigestTrialIntent,
  digestTrialNoticeFromResult,
  isCheckoutOrProFlow,
  loadD0LifecycleState,
  loadDigestTrialNotice,
  markD0Action,
  markD0Shown,
  scheduleD0ModalCloseRetry,
  startDigestTrialForUser,
  type D0LifecycleState,
  type StartDigestTrialResult,
} from '@/services/signup-lifecycle';
import {
  mountSignupLifecycleOverlay,
  SIGNUP_LIFECYCLE_OVERLAY_ID,
  type D0FollowDeps,
  type TrialConfirmDeps,
} from '@/components/SignupLifecycleOverlay';

function makeD0Deps(overrides: Partial<D0FollowDeps> = {}): D0FollowDeps {
  return {
    followCountry: vi.fn(async () => ({ ok: true as const })),
    followBeat: vi.fn(async (id: BeatId) => ({ ok: true as const, beats: [id], count: 1 })),
    markAction: vi.fn(async () => true),
    openNotificationsSettings: vi.fn(),
    ...overrides,
  };
}

function makeOverlayDeps(overrides: Partial<TrialConfirmDeps> = {}): TrialConfirmDeps {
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
    __setConvexClientForTests(null);
    __setClerkInstanceForTests(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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

  it('mounts D0 overlay with blocking reload policy, follows a country, and records the follow and the exit', async () => {
    const deps = makeD0Deps();
    const handle = mountSignupLifecycleOverlay({ mode: 'd0', deps });
    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    expect(el.getAttribute('data-reload-policy')).toBe('blocking');
    expect(el.getAttribute('role')).toBe('dialog');
    expect(el.getAttribute('aria-modal')).toBe('true');

    const dismissBtn = el.querySelector<HTMLButtonElement>('[data-lifecycle-dismiss]')!;
    expect(dismissBtn.textContent).toBe('Continue with free account');
    expect(dismissBtn.getAttribute('data-umami-event')).toBe('lifecycle-d0-dismiss');

    const uaChip = el.querySelector<HTMLButtonElement>('[data-lifecycle-country="UA"]')!;
    expect(uaChip.getAttribute('data-umami-event')).toBe('lifecycle-d0-follow-country');
    uaChip.click();
    await flush();
    expect(deps.followCountry).toHaveBeenCalledWith('UA');
    expect(deps.markAction).toHaveBeenCalledExactlyOnceWith('country_followed');
    expect(uaChip.textContent).toBe('✓ Ukraine');

    expect(dismissBtn.textContent).toBe('Go to dashboard');
    dismissBtn.click();
    expect(handle.isConnected).toBe(false);
    expect(deps.markAction).toHaveBeenLastCalledWith('dismissed');
  });

  it('checks signup age, account, cohort, checkout and entitlements at follow completion', () => {
    vi.useFakeTimers();
    const user = { id: 'new', createdAt: new Date() };
    __setClerkInstanceForTests({ user } as unknown as Parameters<typeof __setClerkInstanceForTests>[0]);
    const eligible = () => canShowD0ProOffer('new', 'treatment');
    expect(canShowD0ProOffer('new', 'holdout')).toBe(false);
    expect(canShowD0ProOffer('other', 'treatment')).toBe(false);
    vi.spyOn(entitlements, 'getEntitlementVerificationStatus').mockReturnValue('ready').mockReturnValueOnce('pending');
    expect(eligible()).toBe(false);
    vi.advanceTimersByTime(300_000);
    expect(eligible()).toBe(true);
    const intent = JSON.stringify({ productId: 'chosen', savedAt: Date.now() });
    sessionStorage.setItem(PENDING_CHECKOUT_KEY, intent);
    try {
      expect(eligible()).toBe(false);
      expect(sessionStorage.getItem(PENDING_CHECKOUT_KEY)).toBe(intent);
    } finally {
      sessionStorage.removeItem(PENDING_CHECKOUT_KEY);
    }
    vi.spyOn(entitlements, 'isEntitled').mockReturnValueOnce(true);
    expect(eligible()).toBe(false);
    vi.spyOn(entitlements, 'getEntitlementState').mockReturnValueOnce({
      digestTrialEndsAt: Date.now() + 1000,
    } as entitlements.EntitlementState);
    expect(eligible()).toBe(false);
    expect(eligible()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(eligible()).toBe(false);
  });

  it.each([
    ['country', 'UA', 'Ukraine', 'last 24 hours'],
    ['beat', 'shipping', 'shipping routes', 'this week'],
  ])('offers Pro only once after a successful %s follow, with a free exit', async (kind, id, name, benefit) => {
    const deps = makeD0Deps({ canShowProOffer: () => true, onProOfferShown: vi.fn() });
    const handle = mountSignupLifecycleOverlay({ mode: 'd0', deps });
    const el = handle.element;
    expect(el.querySelector('a')).toBeNull();
    el.querySelector<HTMLButtonElement>(`[data-lifecycle-${kind}="${id}"]`)!.click();
    await flush();
    const example = el.querySelector('.wm-lifecycle-example')!;
    expect(example.textContent).toContain('Ask WM Analyst with Pro');
    expect(example.textContent).toContain(name);
    expect(example.textContent).toContain(benefit);
    const link = el.querySelector('a')!;
    expect(link.href).toBe('https://www.worldmonitor.app/pro?wm_reactivate_plan=pro_monthly#pricing');
    const monthly = productFacts.plans.find((p) => p.planKey === 'pro_monthly')!;
    expect(link.textContent).toContain(`$${monthly.price?.toFixed(2)}/month`);
    expect(link.dataset.umamiEvent).toBe('lifecycle-d0-follow-pro-click');
    el.querySelector<HTMLButtonElement>('[data-lifecycle-country="US"]')!.click();
    await flush();
    expect(deps.onProOfferShown).toHaveBeenCalledTimes(1);
    expect(el.querySelectorAll('a')).toHaveLength(1);
    expect(example.textContent).toContain(name);
    expect(el.querySelector('[data-lifecycle-dismiss]')!.textContent).toBe('Continue for free');
    expect(el.querySelector('[data-lifecycle-start-trial]')).toBeNull();
    el.querySelector<HTMLButtonElement>('[data-lifecycle-dismiss]')!.click();
    expect(handle.isConnected).toBe(false);
    expect(deps.markAction).toHaveBeenCalledWith(`${kind}_followed`);
  });

  it.each(['visible', 'expired', 'closed'])('counts only eligible viewport reach (%s)', async (mode) => {
    let intersect!: (entries: { intersectionRatio: number }[]) => void;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof intersect) { intersect = callback; }
      observe = observe;
      disconnect = disconnect;
    });
    let eligible = true;
    const visible = vi.fn();
    const deps = makeD0Deps({ canShowProOffer: () => eligible, onProOfferVisible: visible });
    const handle = mountSignupLifecycleOverlay({ mode: 'd0', deps });
    handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-country="UA"]')!.click();
    await flush();
    expect(observe).toHaveBeenCalledWith(handle.element.querySelector('a'));
    intersect([{ intersectionRatio: 0.49 }]);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    intersect([{ intersectionRatio: 1 }]);
    expect(visible).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(observe).toHaveBeenCalledTimes(2);
    disconnect.mockClear();
    if (mode === 'closed') handle.close();
    if (mode === 'expired') eligible = false;
    intersect([{ intersectionRatio: 0.5 }]);
    intersect([{ intersectionRatio: 1 }]);
    expect(visible).toHaveBeenCalledTimes(mode === 'visible' ? 1 : 0);
    expect(disconnect).toHaveBeenCalled();
    handle.close();
  });

  it.each(['canShowProOffer', 'onProOfferShown'] as const)('finishes a saved follow when %s throws', async (callback) => {
    const deps = makeD0Deps({ canShowProOffer: () => true, [callback]: () => { throw new Error('offer unavailable'); } });
    const handle = mountSignupLifecycleOverlay({ mode: 'd0', deps });
    const chip = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-country="UA"]')!;
    chip.click();
    await flush();
    expect(chip.disabled).toBe(false);
    expect(chip.textContent).toBe('✓ Ukraine');
    expect(handle.element.textContent).toContain('You now follow Ukraine.');
    chip.click();
    expect(deps.followCountry).toHaveBeenCalledTimes(1);
    handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-dismiss]')!.click();
    expect(handle.isConnected).toBe(false);
  });

  it('keeps the offer hidden after a failed follow', async () => {
    const deps = makeD0Deps({ canShowProOffer: () => true, followBeat: async () => { throw new Error('offline'); } });
    const handle = mountSignupLifecycleOverlay({ mode: 'd0', deps });
    handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-beat="shipping"]')!.click();
    await flush();
    expect(handle.element.querySelector('a')).toBeNull();
    handle.close();
  });

  it('continues with the free account without following anything', () => {
    const deps = makeD0Deps();
    const handle = mountSignupLifecycleOverlay({ mode: 'd0', deps });
    handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-dismiss]')!.click();
    expect(handle.isConnected).toBe(false);
    expect(deps.markAction).toHaveBeenCalledExactlyOnceWith('dismissed');
    expect(deps.followCountry).not.toHaveBeenCalled();
    expect(deps.followBeat).not.toHaveBeenCalled();
  });

  it('never shows a trial control, trial copy or a 7-day promise on D0, in any state', async () => {
    const freeCap = { ok: false as const, reason: 'FREE_CAP' as const, currentCount: 1, limit: 1 };
    const states: Array<[string, Partial<Parameters<typeof mountSignupLifecycleOverlay>[0]>, Partial<D0FollowDeps>]> = [
      ['new signup', {}, {}],
      ['recent country', { recentCountryCode: 'JP' }, {}],
      ['recent beat', { recentBeatId: 'shipping' }, {}],
      ['free cap reached', {}, { followCountry: vi.fn(async () => freeCap), followBeat: vi.fn(async () => freeCap) }],
      ['follow fails', {}, { followCountry: vi.fn(async () => { throw new Error('offline'); }) }],
    ];
    for (const [label, options, deps] of states) {
      const handle = mountSignupLifecycleOverlay({ ...options, mode: 'd0', deps: makeD0Deps(deps) } as Parameters<typeof mountSignupLifecycleOverlay>[0]);
      const el = handle.element;
      const assertNoTrial = (): void => {
        expect(el.querySelector('[data-lifecycle-start-trial]'), label).toBeNull();
        expect(el.innerHTML, label).not.toMatch(/trial|7[- ]day|no card|digest|daily brief/i);
        expect(el.textContent, label).not.toMatch(/hormuz/i);
      };
      assertNoTrial();
      el.querySelector<HTMLButtonElement>('[data-lifecycle-beat="cyber"]')!.click();
      await flush();
      assertNoTrial();
      el.querySelector<HTMLButtonElement>('[data-lifecycle-country="UA"]')!.click();
      await flush();
      assertNoTrial();
      handle.close();
    }
  });

  it('replaces the offer with a notice, not an error, when a start is refused as lapsed-Pro', async () => {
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
    expect(el.getAttribute('data-lifecycle-notice')).toBe('ineligible');
    expect(el.querySelector('[data-lifecycle-start-trial]')).toBeNull();
    expect(el.querySelector('.wm-lifecycle-status--error')).toBeNull();
    expect(el.textContent).toContain('never had Pro');
  });

  it('opens the S0 link on the trial state, with no offer, for an account that already has a trial', () => {
    const deps = makeOverlayDeps();
    mountSignupLifecycleOverlay({
      mode: 's0-confirm',
      emailVerified: true,
      notice: { state: 'active', endsAt: Date.parse('2026-12-13T20:11:00Z') },
      deps,
    });
    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    expect(el.querySelector('[data-lifecycle-start-trial]')).toBeNull();
    expect(el.querySelector('#wm-lifecycle-title')?.textContent).toBe('Your Pro digest trial is already active');
    expect(el.textContent).toContain('until 13 Dec 2026');
    expect(el.textContent).not.toMatch(/Confirm|Start 7-day/);
    expect(document.activeElement).toBe(el.querySelector('[data-lifecycle-dismiss]'));
  });

  it('shows the end date and a Pro plans link for an account whose trial has ended', () => {
    mountSignupLifecycleOverlay({
      mode: 's0-confirm',
      emailVerified: true,
      notice: { state: 'ended', endsAt: Date.parse('2026-12-06T20:11:00Z') },
      deps: makeOverlayDeps(),
    });
    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    expect(el.querySelector('[data-lifecycle-start-trial]')).toBeNull();
    expect(el.textContent).toContain('ended on 6 Dec 2026');
    // An absolute URL, so the desktop app (tauri://localhost) reaches the public plans page.
    expect(el.querySelector<HTMLAnchorElement>('[data-lifecycle-pro-plans]')?.getAttribute('href')).toBe('https://worldmonitor.app/pro#pricing');
  });

  it('turns a TRIAL_ALREADY_USED refusal at click time into the active-trial notice', async () => {
    const endsAt = Date.now() + 3 * 86_400_000;
    const deps = makeOverlayDeps({
      startTrial: vi.fn(async () => ({
        ok: false as const,
        code: 'TRIAL_ALREADY_USED' as const,
        message: 'This account has already used its 7-day Pro digest trial.',
        terminal: true,
        endsAt,
      })),
    });
    mountSignupLifecycleOverlay({ mode: 's0-confirm', emailVerified: true, deps });
    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    el.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!.click();
    await flush();
    expect(el.getAttribute('data-lifecycle-notice')).toBe('active');
    expect(el.querySelector('[data-lifecycle-start-trial]')).toBeNull();
    expect(el.querySelector('.wm-lifecycle-status--error')).toBeNull();
    expect(el.textContent).not.toContain('already used its');
    // The removed button held focus: the explanation takes it, so a screen
    // reader says why the offer went away.
    const subtitle = el.querySelector<HTMLElement>('.wm-lifecycle-subtitle')!;
    expect(document.activeElement).toBe(subtitle);
    expect(el.getAttribute('aria-describedby')).toBe(subtitle.id);
  });

  it('loads the trial notice for the S0 link and falls back to the offer when the status is unknown', async () => {
    __setClerkInstanceForTests({
      user: { id: 'user_s0', primaryEmailAddress: { emailAddress: 's0@worldmonitor-qa.io' } },
      session: { getToken: async () => 'jwt_test' },
    } as unknown as Parameters<typeof __setClerkInstanceForTests>[0]);
    const query = vi.fn();
    __setConvexClientForTests({
      query,
      // users:ensureRecord succeeds, so the users-row wait resolves at once.
      mutation: vi.fn(async () => ({ ok: true })),
      setAuth: (_fetchToken: unknown, onChange?: (authed: boolean) => void) => {
        onChange?.(true);
      },
    } as unknown as Parameters<typeof __setConvexClientForTests>[0]);
    expect(await waitForUserRecordEnsured('user_s0', 1_000)).toBe(true);

    query.mockResolvedValueOnce({ state: 'active', endsAt: 5_000 });
    expect(await loadDigestTrialNotice('user_s0')).toEqual({ state: 'active', endsAt: 5_000 });
    query.mockResolvedValueOnce({ state: 'ended', endsAt: 4_000 });
    expect(await loadDigestTrialNotice('user_s0')).toEqual({ state: 'ended', endsAt: 4_000 });
    query.mockResolvedValueOnce({ state: 'ineligible', reason: 'PRO_OR_LAPSED_PRO' });
    expect(await loadDigestTrialNotice('user_s0')).toMatchObject({ state: 'ineligible' });
    query.mockResolvedValueOnce({ state: 'eligible' });
    expect(await loadDigestTrialNotice('user_s0')).toBeNull();
    // A Convex deployment without the query, or any other failure, offers the trial.
    query.mockRejectedValueOnce(new Error("Could not find public function for 'digestTrials:getMyDigestTrialStatus'"));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await loadDigestTrialNotice('user_s0')).toBeNull();
    query.mockResolvedValueOnce({ state: 'unknown' });
    expect(await loadDigestTrialNotice('user_s0')).toBeNull();
    vi.useFakeTimers();
    query.mockReturnValueOnce(new Promise(() => {}));
    const pending = loadDigestTrialNotice('user_s0');
    await vi.advanceTimersByTimeAsync(6_100);
    expect(await pending).toBeNull();
  });

  it('bounds the S0 status load by one deadline that covers the Convex sign-in wait', async () => {
    __setClerkInstanceForTests({
      user: { id: 'user_s0_slow', primaryEmailAddress: { emailAddress: 's0@worldmonitor-qa.io' } },
      session: { getToken: async () => 'jwt_test' },
    } as unknown as Parameters<typeof __setClerkInstanceForTests>[0]);
    const query = vi.fn(async () => ({ state: 'active', endsAt: 5_000 }));
    // Convex auth never confirms.
    __setConvexClientForTests({
      query,
      mutation: vi.fn(),
      setAuth: () => {},
    } as unknown as Parameters<typeof __setConvexClientForTests>[0]);
    vi.useFakeTimers();
    let settled = false;
    const pending = loadDigestTrialNotice('user_s0_slow').finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(6_100);
    expect(settled).toBe(true);
    expect(await pending).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it('classifies checkDigestTrialOfferState and canOfferSettingsDigestTrial across holdout, treatment, ineligible, and unavailable states', async () => {
    expect(await checkDigestTrialOfferState('user_no_convex')).toBe('unavailable');
    expect(await canOfferSettingsDigestTrial('user_no_convex')).toBe(false);

    __setClerkInstanceForTests({
      user: { id: 'user_offer_state', primaryEmailAddress: { emailAddress: 'offer@worldmonitor-qa.io' } },
      session: { getToken: async () => 'jwt_test' },
    } as unknown as Parameters<typeof __setClerkInstanceForTests>[0]);
    const query = vi.fn();
    __setConvexClientForTests({
      query,
      mutation: vi.fn(async () => ({ ok: true })),
      setAuth: (_fetchToken: unknown, onChange?: (authed: boolean) => void) => {
        onChange?.(true);
      },
    } as unknown as Parameters<typeof __setConvexClientForTests>[0]);
    expect(await waitForUserRecordEnsured('user_offer_state', 1_000)).toBe(true);

    query.mockResolvedValueOnce({ state: 'eligible', cohort: 'treatment', lifecycleActive: true });
    expect(await checkDigestTrialOfferState('user_offer_state')).toBe('eligible');

    query.mockResolvedValueOnce({ state: 'eligible', cohort: 'treatment', lifecycleActive: true });
    expect(await canOfferSettingsDigestTrial('user_offer_state')).toBe(true);

    query.mockResolvedValueOnce({ state: 'eligible', cohort: 'treatment', lifecycleActive: true, day0Deferred: true });
    expect(await checkDigestTrialOfferState('user_offer_state')).toBe('ineligible');

    query.mockResolvedValueOnce({ state: 'eligible', cohort: 'holdout', lifecycleActive: true });
    expect(await checkDigestTrialOfferState('user_offer_state')).toBe('ineligible');

    query.mockResolvedValueOnce({ state: 'eligible', lifecycleActive: true });
    expect(await checkDigestTrialOfferState('user_offer_state')).toBe('ineligible');

    query.mockResolvedValueOnce({ state: 'active', endsAt: 5_000 });
    expect(await checkDigestTrialOfferState('user_offer_state')).toBe('ineligible');

    query.mockResolvedValueOnce({ state: 'unknown' });
    expect(await checkDigestTrialOfferState('user_offer_state')).toBe('ineligible');

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    query.mockRejectedValueOnce(new Error('network error'));
    expect(await checkDigestTrialOfferState('user_offer_state')).toBe('unavailable');

    vi.useFakeTimers();
    query.mockReturnValueOnce(new Promise(() => {}));
    const pending = checkDigestTrialOfferState('user_offer_state');
    await vi.advanceTimersByTimeAsync(6_100);
    expect(await pending).toBe('unavailable');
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
    expect(afterRedirect.isPending()).toBe(false);
    // Restoring after an async overlay load failure preserves the intent in memory and storage
    expect(afterRedirect.restore()).toBe(true);
    expect(afterRedirect.isPending()).toBe(true);
    expect(memStore.size).toBe(1);
  });

  it('does not auto-call openSignIn when Clerk failed to hydrate, avoiding false auth-unavailable alerts from email scanners', () => {
    let authState: { isPending: boolean; userId: string | null } = {
      isPending: true,
      userId: null,
    };
    let signInReady = false;
    const openSignIn = vi.fn();
    const openTrialConfirm = vi.fn();

    const intent = createDigestTrialIntent({
      getAuth: () => authState,
      isSignInReady: () => signInReady,
      openSignIn,
      openTrialConfirm,
      storage: null,
    });

    expect(
      intent.capture(
        {
          href: 'https://www.worldmonitor.app/dashboard?action=start-digest-trial&utm_source=email&utm_content=s0',
        },
        () => undefined,
      ),
    ).toBe(true);
    expect(intent.resume()).toBe('waiting');

    // Background scheduleClerkLoad() timed out: auth flips isPending=false, userId=null, Clerk not ready.
    authState = { isPending: false, userId: null };
    expect(intent.resume()).toBe('waiting');
    expect(openSignIn).not.toHaveBeenCalled();
    expect(openTrialConfirm).not.toHaveBeenCalled();
    expect(intent.isPending()).toBe(true);

    // If a real user later signs in manually, the preserved intent still opens trial confirmation.
    signInReady = true;
    authState = { isPending: false, userId: 'user_manual_retry' };
    expect(intent.resume()).toBe('opened');
    expect(openTrialConfirm).toHaveBeenCalledWith('user_manual_retry');
    expect(openSignIn).not.toHaveBeenCalled();
    expect(intent.isPending()).toBe(false);
  });

  it('suppresses D0 during /pro and checkout flows (including wm_checkout and payment_id)', () => {
    expect(isCheckoutOrProFlow({ pathname: '/pro', search: '' })).toBe(true);
    expect(
      isCheckoutOrProFlow({ pathname: '/dashboard', search: '?checkoutProduct=pdt_123' }),
    ).toBe(true);
    expect(
      isCheckoutOrProFlow({ pathname: '/dashboard', search: '?wm_checkout=return' }),
    ).toBe(true);
    expect(
      isCheckoutOrProFlow({ pathname: '/dashboard', search: '?payment_id=pay_123' }),
    ).toBe(true);
    expect(
      isCheckoutOrProFlow({ pathname: '/dashboard', search: '?subscription_id=sub_123' }),
    ).toBe(true);
    expect(
      isCheckoutOrProFlow({ pathname: '/dashboard', search: '?checkout=success' }),
    ).toBe(true);
    expect(isCheckoutOrProFlow({ pathname: '/dashboard', search: '?country=UA' })).toBe(
      false,
    );
  });

  it('preserves will-open against unrelated not-due reports while allowing the reservation owner to release it', async () => {
    const reservation = reserveD0Prompt();
    expect(reservation).not.toBeNull();
    expect(reserveD0Prompt()).toBeNull();
    reportD0PromptDecision('not-due');
    expect(getD0PromptDecision()).toBe('will-open');
    expect(await waitForD0PromptDecision(50)).toBe('will-open');

    reservation!.release();
    expect(getD0PromptDecision()).toBe('not-due');
    expect(await waitForD0PromptDecision(50)).toBe('not-due');

    // A subsequent reservation can be claimed and releasing the stale handle cannot clobber it
    const next = reserveD0Prompt();
    expect(next).not.toBeNull();
    reservation!.release();
    expect(getD0PromptDecision()).toBe('will-open');
    next!.release();
    expect(getD0PromptDecision()).toBe('not-due');
  });

  it('defers a reservation without publishing a decision, so the slot can be taken again', async () => {
    const reservation = reserveD0Prompt();
    expect(getD0PromptDecision()).toBe('will-open');

    reservation!.defer();
    expect(getD0PromptDecision()).toBeNull();
    expect(await waitForD0PromptDecision(50)).toBe('unknown');

    const retry = reserveD0Prompt();
    expect(retry).not.toBeNull();
    // A stale handle cannot clear the new owner's slot.
    reservation!.defer();
    expect(getD0PromptDecision()).toBe('will-open');
  });

  it('disables the emailed trial confirmation for an unverified email, and re-enables it after a transient failure', async () => {
    const unverified = mountSignupLifecycleOverlay({
      mode: 's0-confirm',
      emailVerified: false,
      deps: makeOverlayDeps(),
    });
    expect(
      unverified.element.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!.disabled,
    ).toBe(true);
    expect(unverified.element.textContent).toContain('Verify your account email');
    unverified.close();

    const startTrial = vi
      .fn<TrialConfirmDeps['startTrial']>()
      .mockResolvedValueOnce({ ok: false, code: 'UNKNOWN', message: 'Temporary outage.', terminal: false })
      .mockRejectedValueOnce(new Error('network drop'));
    const { element: el } = mountSignupLifecycleOverlay({
      mode: 's0-confirm',
      emailVerified: true,
      deps: makeOverlayDeps({ startTrial }),
    });
    const startBtn = el.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    startBtn.click();
    await flush();
    expect(startBtn.disabled).toBe(false);
    expect(el.textContent).toContain('Temporary outage.');
    startBtn.click();
    await flush();
    expect(startBtn.disabled).toBe(false);
    expect(el.textContent).toContain('Could not start the digest trial right now');
  });

  it('handles FREE_CAP, duplicate clicks, the notification settings link, remounting and close-mid-follow on D0', async () => {
    const firstOnClose = vi.fn();
    mountSignupLifecycleOverlay({ mode: 'd0', deps: makeD0Deps(), onClose: firstOnClose });

    const openNotificationsSettings = vi.fn();
    let resolveFollow!: (res: { ok: false; reason: 'FREE_CAP' }) => void;
    const followCountry = vi.fn(
      () => new Promise<{ ok: false; reason: 'FREE_CAP' }>((r) => { resolveFollow = r; }),
    );
    const markAction = vi.fn(async () => true);
    const second = mountSignupLifecycleOverlay({
      mode: 'd0',
      deps: makeD0Deps({ followCountry, markAction, openNotificationsSettings }),
    });
    expect(firstOnClose).toHaveBeenCalledTimes(1);

    const el = second.element;
    const uaChip = el.querySelector<HTMLButtonElement>('[data-lifecycle-country="UA"]')!;
    uaChip.click();
    uaChip.click();
    expect(followCountry).toHaveBeenCalledTimes(1);
    resolveFollow({ ok: false, reason: 'FREE_CAP' });
    await flush();
    expect(uaChip.disabled).toBe(false);
    expect(el.textContent).toContain('up to 3 countries');
    expect(markAction).not.toHaveBeenCalled();

    // Opening Notification settings closes the overlay without recording a dismissal.
    el.querySelector<HTMLButtonElement>('[data-umami-event="lifecycle-d0-open-notifications"]')!.click();
    expect(openNotificationsSettings).toHaveBeenCalledTimes(1);
    expect(markAction).not.toHaveBeenCalledWith('dismissed');
    expect(second.isConnected).toBe(false);

    // A follow that lands after the overlay closed is not recorded.
    let lateFollowResolve!: (res: { ok: true }) => void;
    const lateMarkAction = vi.fn(async () => true);
    const late = mountSignupLifecycleOverlay({
      mode: 'd0',
      deps: makeD0Deps({
        followCountry: vi.fn(() => new Promise<{ ok: true }>((r) => { lateFollowResolve = r; })),
        markAction: lateMarkAction,
      }),
    });
    late.element.querySelector<HTMLButtonElement>('[data-lifecycle-country="TW"]')!.click();
    late.close();
    lateFollowResolve({ ok: true });
    await flush();
    expect(lateMarkAction).not.toHaveBeenCalled();
  });

  it('keeps the follow button usable on the other tab while a follow is pending', async () => {
    let finish: (res: { ok: true }) => void = () => {};
    const deps = makeD0Deps({
      followCountry: vi.fn(() => new Promise<{ ok: true }>((resolve) => { finish = resolve; })),
    });
    const { element } = mountSignupLifecycleOverlay({
      mode: 'd0',
      recentCountryCode: 'JP',
      recentBeatId: 'shipping',
      deps,
    });
    const followBtn = element.querySelector<HTMLButtonElement>('[data-lifecycle-follow]')!;
    followBtn.click();
    expect(followBtn.textContent).toBe('Following Japan...');

    element.querySelector<HTMLButtonElement>('[data-lifecycle-focus-tab="beats"]')!.click();
    expect(followBtn.disabled).toBe(false);
    followBtn.click();
    expect(deps.followBeat).toHaveBeenCalledExactlyOnceWith('shipping');
    finish({ ok: true });
    await flush();
    expect(deps.followCountry).toHaveBeenCalledOnce();
    expect(deps.markAction).toHaveBeenCalledTimes(2);
  });

  it('marks followed countries in the dropdown, before and after a follow', async () => {
    const { element } = mountSignupLifecycleOverlay({
      mode: 'd0',
      followedCountryCodes: ['DE'],
      deps: makeD0Deps(),
    });
    const select = element.querySelector<HTMLSelectElement>('[data-lifecycle-country-select]')!;
    const option = (code: string) => select.querySelector<HTMLOptionElement>(`option[value="${code}"]`)!;
    // The list holds only the curated countries, so it does not promise every one.
    expect(select.options[0]!.textContent).toBe('Or choose another country...');
    expect([option('DE').textContent, option('DE').disabled]).toEqual(['✓ Germany', true]);
    expect([option('FR').textContent, option('FR').disabled]).toEqual(['France', false]);

    select.value = 'FR';
    select.dispatchEvent(new Event('change'));
    await flush();
    expect([option('FR').textContent, option('FR').disabled]).toEqual(['✓ France', true]);
  });

  it('exercises lifecycle RPC wrappers, parseConvexError terminal vs transient codes, and waitForUserRecordEnsured', async () => {
    // Sign-out settles pending waitForUserRecordEnsured waiter to false
    const pendingWait = waitForUserRecordEnsured('user_rpc_wait', 5_000);
    invalidateConvexAuthForSignOut();
    expect(await pendingWait).toBe(false);

    __setClerkInstanceForTests({
      user: {
        id: 'user_rpc_1',
        primaryEmailAddress: { emailAddress: 'rpc@worldmonitor-qa.io' },
      },
      session: { getToken: async () => 'jwt_test' },
    } as unknown as Parameters<typeof __setClerkInstanceForTests>[0]);
    const serverState: D0LifecycleState = {
      followPromptEligible: true,
      cohort: 'treatment',
      d0ShownAt: null,
      d0Action: null,
      followedCountries: ['JP'],
      followedBeats: ['shipping'],
      emailVerified: true,
    };
    const query = vi.fn(async () => serverState);
    const mutation = vi.fn();
    __setConvexClientForTests({
      query,
      mutation,
      setAuth: (_fetchToken: unknown, onChange?: (authed: boolean) => void) => {
        onChange?.(true);
      },
    } as unknown as Parameters<typeof __setConvexClientForTests>[0]);

    // loadD0LifecycleState resolves after waitForUserRecordEnsured times out or succeeds
    vi.useFakeTimers();
    const loadPromise = loadD0LifecycleState('user_rpc_1');
    await vi.advanceTimersByTimeAsync(5_100);
    const state = await loadPromise;
    vi.useRealTimers();
    expect(state).toEqual(serverState);
    expect(query).toHaveBeenCalledTimes(1);

    // markD0Shown & markD0Action invoke bound mutations
    mutation.mockResolvedValueOnce({ ok: true, d0ShownAt: 123 });
    expect(await markD0Shown('user_rpc_1')).toBe(true);
    mutation.mockResolvedValueOnce({ ok: true });
    expect(await markD0Action('user_rpc_1', 'country_followed')).toBe(true);

    // startDigestTrialForUser handles ConvexError data object (terminal)
    mutation.mockRejectedValueOnce({
      data: { code: 'ACCOUNT_DELETION_IN_PROGRESS', message: 'Deleting' },
    });
    const delErr = await startDigestTrialForUser('user_rpc_1', 'd0');
    expect(delErr).toMatchObject({
      ok: false,
      code: 'ACCOUNT_DELETING',
      terminal: true,
    });

    // startDigestTrialForUser handles string error fallback (terminal)
    mutation.mockRejectedValueOnce(new Error('TRIAL_ALREADY_USED: used before'));
    const usedErr = await startDigestTrialForUser('user_rpc_1', 's0');
    expect(usedErr).toMatchObject({
      ok: false,
      code: 'TRIAL_ALREADY_USED',
      terminal: true,
    });

    // TRIAL_ALREADY_USED carries the existing trial's end date
    mutation.mockRejectedValueOnce({
      data: { code: 'TRIAL_ALREADY_USED', message: 'used', endsAt: 9_000 },
    });
    expect(await startDigestTrialForUser('user_rpc_1', 's0')).toMatchObject({
      code: 'TRIAL_ALREADY_USED',
      endsAt: 9_000,
    });

    // startDigestTrialForUser handles transient network error (non-terminal)
    mutation.mockRejectedValueOnce(new Error('Failed to fetch'));
    const netErr = await startDigestTrialForUser('user_rpc_1', 'd0');
    expect(netErr).toMatchObject({
      ok: false,
      code: 'UNKNOWN',
      terminal: false,
    });

    // startDigestTrialForUser handles success
    mutation.mockResolvedValueOnce({
      startedAt: 1000,
      endsAt: 2000,
      pausedRealtimeAlerts: true,
    });
    const ok = await startDigestTrialForUser('user_rpc_1', 'd0');
    expect(ok).toEqual({
      ok: true,
      startedAt: 1000,
      endsAt: 2000,
      pausedRealtimeAlerts: true,
    });
  });

  it('derives getCurrentClerkUser().emailVerified from Clerk primaryEmailAddress verification status', () => {
    __setClerkInstanceForTests({
      user: {
        id: 'user_unverified_1',
        fullName: 'Unverified User',
        primaryEmailAddress: {
          emailAddress: 'pending@worldmonitor-qa.io',
          verification: { status: 'unverified' },
        },
        publicMetadata: {},
      },
    } as unknown as Parameters<typeof __setClerkInstanceForTests>[0]);
    expect(getCurrentClerkUser()).toMatchObject({
      id: 'user_unverified_1',
      email: 'pending@worldmonitor-qa.io',
      emailVerified: false,
    });

    __setClerkInstanceForTests({
      user: {
        id: 'user_verified_1',
        fullName: 'Verified User',
        primaryEmailAddress: {
          emailAddress: 'verified@worldmonitor-qa.io',
          verification: { status: 'verified' },
        },
        publicMetadata: {},
      },
    } as unknown as Parameters<typeof __setClerkInstanceForTests>[0]);
    expect(getCurrentClerkUser()).toMatchObject({
      id: 'user_verified_1',
      email: 'verified@worldmonitor-qa.io',
      emailVerified: true,
    });
  });

  it('defers D0 retry until blocking modal closes, and aborts on prompt reservation, account/eligibility change, deadline, or teardown', () => {
    vi.useFakeTimers();

    // 1. Retries once when the blocking modal closes.
    let modalOpen = true;
    const onReady1 = vi.fn();
    const cancel1 = scheduleD0ModalCloseRetry({
      shouldAbort: () => false,
      isBlocked: () => modalOpen,
      onReady: onReady1,
      pollMs: 300,
      deadlineMs: 60_000,
    });
    vi.advanceTimersByTime(900);
    expect(onReady1).not.toHaveBeenCalled();
    modalOpen = false;
    vi.advanceTimersByTime(300);
    expect(onReady1).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    expect(onReady1).toHaveBeenCalledTimes(1);
    cancel1();

    // 2. Cancels when D0 prompt is reserved from FollowConfirmToast.
    _resetD0PromptDecisionForTests();
    let blocked2 = true;
    const onReady2 = vi.fn();
    scheduleD0ModalCloseRetry({
      shouldAbort: () => getD0PromptDecision() === 'will-open',
      isBlocked: () => blocked2,
      onReady: onReady2,
      pollMs: 300,
      deadlineMs: 60_000,
    });
    const reservation = reserveD0Prompt();
    expect(reservation).not.toBeNull();
    vi.advanceTimersByTime(300);
    blocked2 = false;
    vi.advanceTimersByTime(600);
    expect(onReady2).not.toHaveBeenCalled();
    _resetD0PromptDecisionForTests();

    // 3. Cancels when account changes or eligibility is lost while waiting.
    let activeUser = 'user-a';
    let blocked3 = true;
    const onReady3 = vi.fn();
    scheduleD0ModalCloseRetry({
      shouldAbort: () => activeUser !== 'user-a',
      isBlocked: () => blocked3,
      onReady: onReady3,
      pollMs: 300,
      deadlineMs: 60_000,
    });
    activeUser = 'user-b';
    vi.advanceTimersByTime(300);
    blocked3 = false;
    activeUser = 'user-a';
    vi.advanceTimersByTime(600);
    expect(onReady3).not.toHaveBeenCalled();

    // 4. Cancels cleanly on teardown before modal closes.
    let blocked4 = true;
    const onReady4 = vi.fn();
    const cancel4 = scheduleD0ModalCloseRetry({
      shouldAbort: () => false,
      isBlocked: () => blocked4,
      onReady: onReady4,
      pollMs: 300,
      deadlineMs: 60_000,
    });
    cancel4();
    blocked4 = false;
    vi.advanceTimersByTime(900);
    expect(onReady4).not.toHaveBeenCalled();

    // 5. Stops polling after deadline elapses.
    let blocked5 = true;
    const onReady5 = vi.fn();
    scheduleD0ModalCloseRetry({
      shouldAbort: () => false,
      isBlocked: () => blocked5,
      onReady: onReady5,
      pollMs: 300,
      deadlineMs: 1_000,
    });
    vi.advanceTimersByTime(1_500);
    blocked5 = false;
    vi.advanceTimersByTime(600);
    expect(onReady5).not.toHaveBeenCalled();
  });

  it('surfaces the 48-hour deferment notice for early S1 and non-grandfathered S0 links while letting grandfathered S0 links through', async () => {
    __setClerkInstanceForTests({
      user: { id: 'user_early_notice', primaryEmailAddress: { emailAddress: 'early@worldmonitor-qa.io' } },
      session: { getToken: async () => 'jwt_test' },
    } as unknown as Parameters<typeof __setClerkInstanceForTests>[0]);
    const query = vi.fn().mockResolvedValue({
      state: 'eligible',
      cohort: 'treatment',
      day0Deferred: true,
    });
    __setConvexClientForTests({
      query,
      mutation: vi.fn(async () => ({ ok: true })),
      setAuth: (_fetchToken: unknown, onChange?: (authed: boolean) => void) => {
        onChange?.(true);
      },
    } as unknown as Parameters<typeof __setConvexClientForTests>[0]);
    expect(await waitForUserRecordEnsured('user_early_notice', 1_000)).toBe(true);

    expect(await loadDigestTrialNotice('user_early_notice', 's1')).toEqual({
      state: 'ineligible',
      message: 'The 7-day Pro digest trial opens 48 hours after signup.',
    });
    // Without s0Grandfathered: true, a bare ?action=start-digest-trial link (< 48h) is also deferred
    expect(await loadDigestTrialNotice('user_early_notice', 's0')).toEqual({
      state: 'ineligible',
      message: 'The 7-day Pro digest trial opens 48 hours after signup.',
    });
    // A pre-deploy legacy S0 recipient (s0Grandfathered: true) still sees the trial confirmation offer
    query.mockResolvedValueOnce({
      state: 'eligible',
      cohort: 'treatment',
      day0Deferred: true,
      s0Grandfathered: true,
    });
    expect(await loadDigestTrialNotice('user_early_notice', 's0')).toBeNull();

    expect(
      digestTrialNoticeFromResult({
        ok: false,
        code: 'TRIAL_DAY0_DEFERRED',
        message: 'The 7-day Pro digest trial opens 48 hours after signup.',
        terminal: true,
      }),
    ).toEqual({
      state: 'ineligible',
      message: 'The 7-day Pro digest trial opens 48 hours after signup.',
    });
  });

  it.each(['s1-confirm', 's0-confirm', 'soft-wall-confirm'] as const)(
    'starts a global brief without adding a country when %s has no selection',
    async (mode) => {
      const deps = makeOverlayDeps({ followBeat: vi.fn() });
      const handle = mountSignupLifecycleOverlay({ mode, emailVerified: true, deps });
      const button = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
      expect(button.textContent).toContain('Global');
      expect(button.hasAttribute('data-lifecycle-selected-country')).toBe(false);
      button.click();
      await flush();
      expect(deps.followCountry).not.toHaveBeenCalled();
      expect(deps.followBeat).not.toHaveBeenCalled();
      expect(deps.startTrial).toHaveBeenCalledOnce();
      handle.close();
    },
  );

  it('keeps a recent country in the S1 confirmation', async () => {
    const deps = makeOverlayDeps();
    const handle = mountSignupLifecycleOverlay({ mode: 's1-confirm', recentCountryCode: 'JP', emailVerified: true, deps });
    const button = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(button.textContent).toContain('Japan');
    expect(button.dataset.lifecycleSelectedCountry).toBe('JP');
    button.click();
    await flush();
    expect(deps.followCountry).toHaveBeenCalledWith('JP');
    expect(deps.startTrial).toHaveBeenCalledWith('s1');
    handle.close();
  });

  it('mounts s1-confirm overlay with lifecycle-s1 analytics, forwards source s1, and converts TRIAL_DAY0_DEFERRED into an ineligible notice', async () => {
    const startTrial = vi
      .fn<TrialConfirmDeps['startTrial']>()
      .mockResolvedValueOnce({
        ok: true,
        startedAt: Date.parse('2026-12-12T12:00:00Z'),
        endsAt: Date.parse('2026-12-19T12:00:00Z'),
        pausedRealtimeAlerts: false,
      })
      .mockResolvedValueOnce({
        ok: false,
        code: 'TRIAL_DAY0_DEFERRED',
        message: 'The 7-day Pro digest trial opens 48 hours after signup.',
        terminal: true,
      });

    const handle = mountSignupLifecycleOverlay({
      mode: 's1-confirm',
      emailVerified: true,
      deps: makeOverlayDeps({ startTrial }),
    });
    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    const startBtn = el.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.getAttribute('data-umami-event')).toBe('lifecycle-s1-confirm-trial');
    expect(
      el.querySelector<HTMLButtonElement>('[data-lifecycle-dismiss]')?.getAttribute('data-umami-event'),
    ).toBe('lifecycle-s1-dismiss');

    startBtn.click();
    await flush();
    expect(startTrial).toHaveBeenCalledWith('s1');
    handle.close();

    // When loadDigestTrialNotice timed out and startDigestTrial returns TRIAL_DAY0_DEFERRED at click time:
    const deferredHandle = mountSignupLifecycleOverlay({
      mode: 's1-confirm',
      emailVerified: true,
      deps: makeOverlayDeps({ startTrial }),
    });
    const deferredEl = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    deferredEl.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!.click();
    await flush();
    expect(deferredEl.getAttribute('data-lifecycle-notice')).toBe('ineligible');
    expect(deferredEl.querySelector('[data-lifecycle-start-trial]')).toBeNull();
    expect(deferredEl.textContent).toContain('opens 48 hours after signup');
    deferredHandle.close();
  });
});
