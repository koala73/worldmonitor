/**
 * The header Sign In button is live before Clerk loads (#12481), so a click can
 * arrive while the SDK is still deferred. openSignIn must force the load, open
 * the modal once, and settle its promise so the button can leave its busy
 * state. A browser whose cookie hid an existing session must not be sent into
 * a sign-in flow once Clerk reveals that session.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import desktopPage from '../../desktop-sign-in.html?raw';
import upgradePage from '../../mcp-upgrade.html?raw';

type FakeClerk = {
  user: { id: string } | null;
  load: ReturnType<typeof vi.fn>;
  addListener: ReturnType<typeof vi.fn>;
  openSignIn: ReturnType<typeof vi.fn>;
  openSignUp: ReturnType<typeof vi.fn>;
  redirectToSignIn: ReturnType<typeof vi.fn>;
  redirectToSignUp: ReturnType<typeof vi.fn>;
  closeSignIn: ReturnType<typeof vi.fn>;
  closeSignUp: ReturnType<typeof vi.fn>;
};

const win = window as unknown as { Clerk?: FakeClerk; __internal_ClerkUICtor?: unknown };

function failClerkUiScript() {
  const script = document.createElement('script');
  script.src = 'https://clerk.example.test/npm/@clerk/ui@1.42.4/dist/ui-common.js';
  document.head.append(script);
  script.dispatchEvent(new Event('error'));
  script.remove();
}

function mountForm() {
  const modal = document.createElement('div');
  modal.className = 'cl-modal';
  const input = document.createElement('input');
  Object.defineProperty(input, 'getClientRects', { value: () => [{}] });
  modal.append(input);
  document.body.append(modal);
}

function installFakeClerk(user: FakeClerk['user']): FakeClerk {
  const fake: FakeClerk = {
    user,
    load: vi.fn(async () => {}),
    addListener: vi.fn(() => () => {}),
    openSignIn: vi.fn(mountForm),
    openSignUp: vi.fn(mountForm),
    redirectToSignIn: vi.fn(async () => {}),
    redirectToSignUp: vi.fn(async () => {}),
    closeSignIn: vi.fn(() => document.querySelector('.cl-modal')?.remove()),
    closeSignUp: vi.fn(() => document.querySelector('.cl-modal')?.remove()),
  };
  win.Clerk = fake;
  win.__internal_ClerkUICtor = function ClerkUI() {};
  return fake;
}

beforeAll(() => {
  // A syntactically valid test key; the fake window.Clerk means no script loads.
  vi.stubEnv('VITE_CLERK_PUBLISHABLE_KEY', 'pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==');
});

afterAll(() => {
  vi.unstubAllEnvs();
});

afterEach(async () => {
  const { installDetachedNodeGuards, protectClerkDomFromTranslators } = await import('../../shared/clerk-dom-safety');
  protectClerkDomFromTranslators(document)();
  if (typeof Node !== 'undefined') installDetachedNodeGuards()();
  document.querySelectorAll('.cl-modal, .cl-modalBackdrop, .toast-notification').forEach(el => el.remove());
  delete win.Clerk;
  delete win.__internal_ClerkUICtor;
  vi.resetModules();
});

describe('desktop browser sign-in after blocked storage', () => {
  it.each(['existing', 'new'])('restores confirmation on retry (%s session)', async (session) => {
    const fake = installFakeClerk(session === 'existing' ? { id: 'fixture' } : null);
    const launch = '#port=51234&state=' + 's'.repeat(43) + '&challenge=' + 'c'.repeat(43);
    history.replaceState(null, '', launch);
    const page = new DOMParser().parseFromString(desktopPage, 'text/html');
    document.body.replaceChildren(...page.body.children);
    const storage = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Denied', 'SecurityError');
    });
    try {
      await import('@/desktop-sign-in-main');
      await vi.waitFor(() => expect(document.getElementById('signedOut')!.hidden).toBe(false));
      expect(fake.load).not.toHaveBeenCalled();
    } finally {
      storage.mockRestore();
      sessionStorage.removeItem('wm-desktop-sign-in-launch');
    }
    document.getElementById('signInButton')!.click();
    await vi.waitFor(() => expect(fake.load).toHaveBeenCalledTimes(1));
    expect(fake.addListener).toHaveBeenCalledTimes(1);
    if (session === 'new') {
      expect(fake.openSignIn).toHaveBeenCalledTimes(1);
      fake.user = { id: 'fixture' };
      fake.addListener.mock.calls[0]![0]();
    } else {
      expect(fake.openSignIn).not.toHaveBeenCalled();
    }
    expect(document.getElementById('confirm')!.hidden).toBe(false);
    expect(document.getElementById('signedOut')!.hidden).toBe(true);
  });
});

describe('MCP upgrade after blocked storage', () => {
  it('checks the signed-in account once after an in-page retry', async () => {
    const fake = installFakeClerk(null);
    const page = new DOMParser().parseFromString(upgradePage, 'text/html');
    document.body.replaceChildren(...page.body.children);
    const storage = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Denied', 'SecurityError');
    });
    try {
      await import('@/mcp-upgrade-main');
      await vi.waitFor(() => expect(document.getElementById('errorView')!.hidden).toBe(false));
    } finally {
      storage.mockRestore();
    }
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ status: 'ineligible_no_mcp_connection' }),
    );
    try {
      document.getElementById('retryBtn')!.click();
      await vi.waitFor(() => expect(document.getElementById('signInView')!.hidden).toBe(false));
      document.getElementById('signInBtn')!.click();
      await vi.waitFor(() => expect(fake.openSignIn).toHaveBeenCalledTimes(1));
      expect(request).not.toHaveBeenCalled();
      expect(fake.addListener).toHaveBeenCalledTimes(1);
      fake.user = { id: 'fixture' };
      Object.assign(fake, { session: { getToken: async () => 'fixture' } });
      fake.addListener.mock.calls[0]![0]();
      await vi.waitFor(() => expect(document.getElementById('ineligibleView')!.hidden).toBe(false));
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0]![0]).toContain('/api/internal/mcp-upgrade-context');
    } finally {
      request.mockRestore();
    }
  });
});

describe('Sign In clicked before Clerk loads', () => {
  it('keeps the signup reason specific to the launcher and resets it for the header', async () => {
    const fake = installFakeClerk(null);
    const clerk = await import('@/services/clerk');
    const { openSoftWallClerkAuth } = await import('@/components/soft-wall-auth');
    await openSoftWallClerkAuth(true, 'workspace-save');
    expect(fake.openSignUp).toHaveBeenLastCalledWith(expect.objectContaining({
      unsafeMetadata: { wmSignupIntent: 'workspace-save' },
    }));
    await openSoftWallClerkAuth(true);
    expect(fake.openSignUp).toHaveBeenLastCalledWith(expect.objectContaining({
      unsafeMetadata: { wmSignupIntent: 'follow' },
    }));
    await clerk.openSignIn('trial');
    await clerk.openSignIn('plan');
    await clerk.openSignIn();
    expect(fake.openSignIn.mock.calls.map(([props]) => props.unsafeMetadata.wmSignupIntent))
      .toEqual(['trial', 'plan', 'other']);
  });

  it('still opens signup without attribution when analytics is off', async () => {
    const fake = installFakeClerk(null);
    const clerk = await import('@/services/clerk');
    localStorage.setItem('wm-analytics-opt-out', '1');
    try {
      await clerk.openSignUp('follow');
      expect(fake.openSignUp).toHaveBeenCalledTimes(1);
      expect(fake.openSignUp.mock.calls[0]![0]).not.toHaveProperty('unsafeMetadata');
    } finally {
      localStorage.removeItem('wm-analytics-opt-out');
    }
  });

  it('protects only the Clerk modal from automatic translation', async () => {
    installFakeClerk(null);
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();
    await clerk.openSignIn();
    await vi.waitFor(() => expect(document.querySelector('.cl-modal')?.getAttribute('translate')).toBe('no'));
    expect(document.body.getAttribute('translate')).toBeNull();
  });

  it.each(['delay', 'script', 'hidden return', 'guard expires', 'late form', 'blocked', 'rejected'])(
    'offers early hosted recovery without ending the form check (%s)', async state => {
      const original = location.href;
      history.replaceState(null, '', '/dashboard?private=1');
      const fake = installFakeClerk(null);
      fake.openSignIn.mockImplementation(() => {});
      const clerk = await import('@/services/clerk');
      await clerk.initClerk();
      let safe = state !== 'guard expires';
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      const unregister = clerk.registerDashboardReloadGuard(() => safe);
      const failure = vi.fn();
      window.addEventListener('wm:auth-unavailable', failure);
      vi.useFakeTimers();
      try {
        await clerk.openSignIn();
        const button = () => document.querySelector<HTMLButtonElement>('.toast-notification-action');
        if (state === 'guard expires') {
          await vi.advanceTimersByTimeAsync(10_000);
          expect(document.querySelector('.toast-notification')?.textContent).toContain('still loading');
          expect(button()).toBeNull();
          safe = true;
        }
        if (state === 'script' || state === 'guard expires' || state === 'hidden return') {
          failClerkUiScript();
          await vi.advanceTimersByTimeAsync(500);
          expect(document.querySelectorAll('.toast-notification')).toHaveLength(1);
        } else {
          await vi.advanceTimersByTimeAsync(9_999);
          expect(button()).toBeNull();
          await vi.advanceTimersByTimeAsync(1);
        }
        expect(button()?.textContent).toBe('Open sign-in page');
        if (state === 'hidden return') {
          hidden.mockReturnValue(true);
          document.dispatchEvent(new Event('visibilitychange'));
          await vi.advanceTimersByTimeAsync(41_000);
          expect(button()).toBeNull();
          hidden.mockReturnValue(false);
          document.dispatchEvent(new Event('visibilitychange'));
          expect(button()?.textContent).toBe('Open sign-in page');
          await vi.advanceTimersByTimeAsync(29_000);
          expect(document.querySelectorAll('.toast-notification-action')).toHaveLength(1);
        }
        if (state === 'script') {
          await vi.advanceTimersByTimeAsync(35_000);
          expect(document.querySelectorAll('.toast-notification-action')).toHaveLength(1);
        }
        expect(fake.redirectToSignIn).not.toHaveBeenCalled();
        expect(failure).not.toHaveBeenCalled();
        if (state === 'late form') mountForm();
        if (state === 'blocked') safe = false;
        if (state === 'rejected') fake.redirectToSignIn.mockRejectedValueOnce(new Error('offline'));
        button()!.click();
        await vi.advanceTimersByTimeAsync(500);
        expect(fake.redirectToSignIn).toHaveBeenCalledTimes(['late form', 'blocked'].includes(state) ? 0 : 1);
        if (state === 'rejected') expect(button()?.textContent).toBe('Open sign-in page');
        await vi.advanceTimersByTimeAsync(40_000);
        expect(failure).toHaveBeenCalledTimes(['blocked', 'rejected'].includes(state) ? 1 : 0);
        if (state === 'late form') expect(button()).toBeNull();
      } finally {
        hidden.mockRestore();
        unregister();
        window.removeEventListener('wm:auth-unavailable', failure);
        history.replaceState(null, '', original);
        vi.useRealTimers();
      }
    },
  );

  it.each(['sign-in', 'sign-up', 'recovered', 'other page', 'rejected', 'throw', 'destroyed', 'email intent', 'stored', 'blocked', 'replaced'])(
    'offers hosted recovery only for a stalled web dashboard (%s)', async state => {
      const original = location.href;
      history.replaceState(null, '', state === 'other page' ? '/mcp-grant' : '/dashboard?source=private#secret');
      const fake = installFakeClerk(null);
      fake.openSignIn.mockImplementation(() => {
        if (state === 'throw') throw new Error('UI unavailable');
      });
      fake.openSignUp.mockImplementation(() => {});
      const clerk = await import('@/services/clerk');
      await clerk.initClerk();
      const invites = await import('@/services/business-invite-capture');
      vi.useFakeTimers();
      try {
        const unregister = clerk.registerDashboardReloadGuard(() => state !== 'email intent');
        const signup = state === 'sign-up' || state === 'replaced';
        if (['stored', 'blocked', 'replaced'].includes(state)) {
          const kind = signup ? 'enterprise' : 'business';
          history.replaceState(null, '', `/dashboard?accept-${kind}-invite=test&token=secret`);
          const invite = invites.captureBusinessInviteFromUrl();
          expect(invite).toBeTruthy();
          expect(location.search).toBe('');
          if (state === 'blocked') sessionStorage.removeItem(invites.BUSINESS_INVITE_STORAGE_KEY);
        }
        if (signup) await clerk.openSignUp();
        else await clerk.openSignIn();
        await vi.advanceTimersByTimeAsync(state === 'throw' ? 100 : 40_100);
        const buttons = document.querySelectorAll<HTMLButtonElement>('.toast-notification-action');
        expect(fake.redirectToSignIn).not.toHaveBeenCalled();
        expect(fake.redirectToSignUp).not.toHaveBeenCalled();
        if (state === 'other page' || state === 'blocked' || state === 'email intent') {
          expect(buttons[0]?.textContent).toBe('Try again');
          expect(buttons).toHaveLength(1);
          return;
        }
        const hosted = Array.from(buttons).find(b => b.textContent === (signup ? 'Open signup page' : 'Open sign-in page'));
        expect(hosted).toBeDefined();
        if (state === 'destroyed') {
          unregister();
          expect(hosted!.isConnected).toBe(false);
          hosted!.click();
          expect(fake.redirectToSignIn).not.toHaveBeenCalled();
          return;
        }
        if (state === 'recovered') mountForm();
        if (state === 'rejected') fake.redirectToSignIn.mockRejectedValueOnce(new Error('offline'));
        if (state === 'replaced') {
          sessionStorage.setItem(invites.BUSINESS_INVITE_STORAGE_KEY, JSON.stringify({ grantId: 'test', token: 'secret' }));
        }
        const statuses: string[] = [];
        const record = (event: Event) => statuses.push((event as CustomEvent).detail.status);
        window.addEventListener('wm:auth-form-status', record);
        hosted!.click();
        hosted!.click();
        await vi.advanceTimersByTimeAsync(1);
        window.removeEventListener('wm:auth-form-status', record);
        expect(statuses).toEqual(state === 'recovered' || state === 'replaced' ? []
          : state === 'rejected' ? ['hosted-click', 'hosted-rejected'] : ['hosted-click']);
        if (state === 'replaced') {
          const toasts = document.querySelectorAll('.toast-notification');
          expect(toasts).toHaveLength(1);
          expect(toasts[0]!.classList.contains('toast-notification--raised')).toBe(false);
          expect(toasts[0]!.classList.contains('toast-notification--center')).toBe(false);
          await vi.advanceTimersByTimeAsync(500);
          expect(fake.redirectToSignUp).not.toHaveBeenCalled();
          expect(document.body.textContent).toContain('Try again');
          expect(document.body.textContent).not.toContain('Open signup page');
          expect(invites.loadPendingBusinessInvite()?.kind).toBe('enterprise');
          return;
        }
        if (state === 'recovered') expect(fake.redirectToSignIn).not.toHaveBeenCalled();
        else expect(signup ? fake.redirectToSignUp : fake.redirectToSignIn).toHaveBeenCalledExactlyOnceWith({
          redirectUrl: location.origin + '/dashboard',
        });
        if (state === 'rejected') {
          const toasts = document.querySelectorAll('.toast-notification');
          expect(toasts).toHaveLength(1);
          expect(toasts[0]!.classList.contains('toast-notification--raised')).toBe(false);
          expect(toasts[0]!.classList.contains('toast-notification--center')).toBe(false);
          await vi.advanceTimersByTimeAsync(500);
          expect(document.body.textContent).toContain('Try again');
        }
      } finally {
        sessionStorage.removeItem(invites.BUSINESS_INVITE_STORAGE_KEY);
        history.replaceState(null, '', original);
        vi.useRealTimers();
      }
    },
  );

  it.each(['early', 'final'])('restores one notice when the %s hosted redirect rejects while hidden', async phase => {
    const original = location.href;
    history.replaceState(null, '', '/dashboard');
    const fake = installFakeClerk(null);
    fake.openSignIn.mockImplementation(() => {});
    let rejectRedirect: ((err: Error) => void) | undefined;
    fake.redirectToSignIn.mockImplementation(() => new Promise<void>((_, reject) => {
      rejectRedirect = reject;
    }));
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      const unregister = clerk.registerDashboardReloadGuard(() => true);
      await clerk.openSignIn();
      if (phase === 'early') {
        failClerkUiScript();
        await vi.advanceTimersByTimeAsync(500);
      } else {
        await vi.advanceTimersByTimeAsync(40_100);
      }
      const hosted = Array.from(document.querySelectorAll<HTMLButtonElement>('.toast-notification-action'))
        .find(b => b.textContent === 'Open sign-in page');
      expect(hosted).toBeDefined();
      hosted!.click();
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
      if (phase === 'early') await vi.advanceTimersByTimeAsync(11_000);
      rejectRedirect!(new Error('offline'));
      await vi.advanceTimersByTimeAsync(40_000);
      expect(document.querySelector('.toast-notification')).toBeNull();
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event('visibilitychange'));
      const toasts = document.querySelectorAll('.toast-notification');
      expect(toasts).toHaveLength(1);
      expect(toasts[0]!.classList.contains('toast-notification--raised')).toBe(false);
      expect(toasts[0]!.textContent).toContain(phase === 'early' ? 'still loading' : 'Try again');
      expect(toasts[0]!.textContent).toContain('Open sign-in page');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(document.querySelector('.toast-notification')).not.toBeNull();
      unregister();
    } finally {
      hidden.mockRestore();
      history.replaceState(null, '', original);
      vi.useRealTimers();
    }
  });

  it('dispatches wm:explicit-sign-out when signOut() is invoked', async () => {
    const fake = installFakeClerk({ id: 'user_1' });
    Object.assign(fake, { signOut: vi.fn(async () => {}) });
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();
    const events: string[] = [];
    const onSignOut = (ev: Event) => events.push(ev.type);
    window.addEventListener('wm:explicit-sign-out', onSignOut);
    try {
      await clerk.signOut({ stayOnPage: true });
      expect(events).toEqual(['wm:explicit-sign-out']);
    } finally {
      window.removeEventListener('wm:explicit-sign-out', onSignOut);
    }
  });

  it.each(['missing', 'hidden', 'legal links only'])('reports a %s form once without opening a second modal', async (state) => {
    const fake = installFakeClerk(null);
    fake.openSignIn.mockImplementation(() => {
      if (state === 'hidden') document.body.insertAdjacentHTML('beforeend', '<div class="cl-modal" hidden><input></div>');
      if (state === 'legal links only') {
        const link = document.createElement('a');
        link.href = '/terms';
        Object.defineProperty(link, 'getClientRects', { value: () => [{}] });
        const modal = document.createElement('div');
        modal.className = 'cl-modal';
        modal.append(link);
        document.body.append(modal);
      }
    });
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();
    vi.useFakeTimers();
    const failure = vi.fn();
    window.addEventListener('wm:auth-unavailable', failure);
    try {
      await clerk.openSignIn('trial');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(document.querySelector('.toast-notification')?.textContent).toContain('still loading');
      expect(failure).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fake.closeSignIn).not.toHaveBeenCalled();
      expect(failure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        detail: { reason: 'auth_open_failed', action: 'open-sign-in' },
      }));
      expect(fake.openSignIn).toHaveBeenCalledTimes(1);
      expect(document.querySelector('.toast-notification')?.textContent).toContain('Sign in could not open');
      expect(document.body.textContent).toContain('clerk.worldmonitor.app');
      expect(document.body.textContent).toContain('support@worldmonitor.app');
      fake.openSignIn.mockImplementation(mountForm);
      const retry = document.querySelector<HTMLButtonElement>('.toast-notification-action')!;
      retry.click();
      retry.click();
      await vi.advanceTimersByTimeAsync(100);
      expect(fake.closeSignIn).toHaveBeenCalledOnce();
      expect(fake.openSignIn).toHaveBeenCalledTimes(2);
      expect(fake.openSignIn.mock.calls[1]![0].unsafeMetadata.wmSignupIntent).toBe('trial');
      expect(document.querySelectorAll('.cl-modal input')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      window.removeEventListener('wm:auth-unavailable', failure);
    }
  });

  it.each([5000, 15000])('stops checking a stalled modal dismissed at %i ms', async elapsed => {
    const fake = installFakeClerk(null);
    fake.openSignIn.mockImplementationOnce(() => {
      document.body.insertAdjacentHTML('beforeend', '<div class="cl-modal"></div>');
    });
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();
    vi.useFakeTimers();
    const failure = vi.fn();
    const statuses: string[] = [];
    const record = (event: Event) => statuses.push((event as CustomEvent).detail.status);
    window.addEventListener('wm:auth-unavailable', failure);
    window.addEventListener('wm:auth-form-status', record);
    try {
      await clerk.openSignIn();
      await vi.advanceTimersByTimeAsync(elapsed);
      document.querySelector('.cl-modal')!.remove();
      await vi.advanceTimersByTimeAsync(100);
      expect(document.querySelector('.toast-notification')).toBeNull();
      await vi.advanceTimersByTimeAsync(40_000);
      expect(statuses).toEqual(elapsed < 10_000 ? [] : ['delayed']);
      expect(failure).not.toHaveBeenCalled();
      expect(document.querySelector('.toast-notification')).toBeNull();
    } finally {
      window.removeEventListener('wm:auth-unavailable', failure);
      window.removeEventListener('wm:auth-form-status', record);
      vi.useRealTimers();
    }
  });

  it.each(['retry', 'session', 'form', 'superseded', 'hidden'])('guards a sign-up retry and preserves its intent (%s)', async state => {
    const fake = installFakeClerk(null);
    fake.openSignUp.mockImplementationOnce(() => {
      document.body.insertAdjacentHTML('beforeend', '<div class="cl-modal"></div>');
    });
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      await clerk.openSignUp('follow');
      await vi.advanceTimersByTimeAsync(40_000);
      const retry = document.querySelector<HTMLButtonElement>('.toast-notification-action')!;
      if (state === 'session') fake.user = { id: 'fixture' };
      if (state === 'form') mountForm();
      if (state === 'session' || state === 'form') {
        retry.focus();
        await vi.advanceTimersByTimeAsync(500);
        expect(retry.isConnected).toBe(false);
      }
      if (state === 'hidden') hidden.mockReturnValue(true);
      if (state === 'superseded') {
        fake.openSignIn.mockImplementationOnce(() => {});
        await clerk.openSignIn();
        expect(retry.isConnected).toBe(false);
        expect(fake.closeSignUp).toHaveBeenCalledOnce();
      }
      const closesBeforeRetryClick = fake.closeSignUp.mock.calls.length;
      const resume = vi.fn(() => true);
      clerk.registerSignUpResumeHook(resume);
      await vi.advanceTimersByTimeAsync(400);
      retry.click();
      if (state === 'retry') {
        hidden.mockReturnValue(true);
        await vi.advanceTimersByTimeAsync(1000);
        expect(fake.openSignUp).toHaveBeenCalledOnce();
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
      }
      await vi.advanceTimersByTimeAsync(100);
      expect(resume).not.toHaveBeenCalled();
      expect(fake.closeSignUp.mock.calls.length - closesBeforeRetryClick).toBe(state === 'retry' ? 1 : 0);
      expect(fake.openSignUp).toHaveBeenCalledTimes(state === 'retry' ? 2 : 1);
      expect(fake.openSignUp.mock.lastCall![0].unsafeMetadata.wmSignupIntent).toBe('follow');
    } finally {
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['hidden', 'closing', 'lingering'])('keeps retry available for a %s dialog and reopens once', async state => {
    const fake = installFakeClerk(null);
    const backdrop = document.createElement('div');
    backdrop.className = 'cl-modalBackdrop';
    backdrop.innerHTML = '<div role="dialog" aria-modal="true"></div>';
    backdrop.hidden = state === 'hidden';
    const dialog = backdrop.firstElementChild!;
    Object.defineProperty(dialog, 'getClientRects', { value: () => [{}] });
    fake.openSignUp.mockImplementationOnce(() => document.body.append(backdrop));
    fake.closeSignUp.mockImplementationOnce(() => {
      if (state !== 'closing') return;
      const input = document.createElement('input');
      Object.defineProperty(input, 'getClientRects', { value: () => [{}] });
      dialog.append(input);
      setTimeout(() => backdrop.remove(), 200);
    });
    const clerk = await import('@/services/clerk');
    const { showToast } = await import('@/utils/toast');
    await clerk.initClerk();
    vi.useFakeTimers();
    try {
      await clerk.openSignUp('follow');
      await vi.advanceTimersByTimeAsync(40_000);
      const retry = document.querySelector<HTMLButtonElement>('.toast-notification-action');
      expect(retry).not.toBeNull();
      expect(dialog.contains(retry)).toBe(state !== 'hidden');
      Object.defineProperty(retry!, 'getClientRects', { value: () => [{}] });
      retry!.focus();
      if (state === 'lingering') showToast('Export failed');
      await vi.advanceTimersByTimeAsync(500);
      expect(document.activeElement).toBe(retry);
      expect(clerk.describeAuthFormState().controlCount).toBe(0);
      if (state === 'hidden') {
        backdrop.hidden = false;
        await vi.advanceTimersByTimeAsync(500);
        expect(dialog.contains(retry)).toBe(true);
        expect(document.activeElement).toBe(retry);
        backdrop.hidden = true;
        await vi.advanceTimersByTimeAsync(500);
        expect(retry!.parentElement?.parentElement).toBe(document.body);
      }
      retry!.click();
      expect(fake.closeSignUp).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(state === 'closing' ? 199 : 1999);
      expect(fake.openSignUp).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(100);
      expect(backdrop.isConnected).toBe(state !== 'closing');
      expect(fake.openSignUp).toHaveBeenCalledTimes(2);
      expect(fake.openSignUp.mock.lastCall![0].unsafeMetadata.wmSignupIntent).toBe('follow');
    } finally {
      backdrop.remove();
      vi.useRealTimers();
    }
  });

  it.each(['mounted', 'failed', 'superseded'])('keeps the MCP dismissal watch through a retry gap (%s)', async outcome => {
    const fake = installFakeClerk(null);
    fake.openSignIn.mockImplementationOnce(() => {
      document.body.insertAdjacentHTML('beforeend', '<div class="cl-modal"></div>');
    }).mockImplementationOnce(() => {
      if (outcome === 'mounted') setTimeout(mountForm, 1500);
    });
    const clerk = await import('@/services/clerk');
    const { watchSignInDismissal } = await import('@/services/sign-in-dismissal');
    await clerk.initClerk();
    vi.useFakeTimers();
    const onDismissed = vi.fn();
    const watch = watchSignInDismissal({ isOpen: clerk.isClerkSignInOpen, onDismissed });
    try {
      await clerk.openSignIn();
      await vi.advanceTimersByTimeAsync(40_000);
      document.querySelector<HTMLButtonElement>('.toast-notification-action')!.click();
      await vi.advanceTimersByTimeAsync(2000);
      expect(onDismissed).not.toHaveBeenCalled();
      if (outcome === 'failed') {
        await vi.advanceTimersByTimeAsync(38_100);
        expect(onDismissed).not.toHaveBeenCalled();
      } else {
        if (outcome === 'superseded') await clerk.openSignIn();
        expect(document.querySelector('.cl-modal input')).not.toBeNull();
        document.querySelector('.cl-modal')!.remove();
      }
      await vi.advanceTimersByTimeAsync(1200);
      expect(onDismissed).toHaveBeenCalledExactlyOnceWith('closed');
    } finally {
      watch.cancel();
      vi.useRealTimers();
    }
  });

  it('lets the header retry a stalled open before its deadline without a stale warning', async () => {
    const fake = installFakeClerk(null);
    fake.openSignIn.mockImplementationOnce(() => {});
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();
    const { AuthHeaderWidget } = await import('@/components/AuthHeaderWidget');
    const widget = new AuthHeaderWidget();
    const button = widget.getElement().querySelector<HTMLButtonElement>('.auth-signin-btn')!;
    vi.useFakeTimers();
    try {
      button.click();
      await vi.advanceTimersByTimeAsync(500);
      expect(fake.openSignIn).toHaveBeenCalledTimes(1);
      expect(button.hasAttribute('aria-busy')).toBe(false);
      button.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.openSignIn).toHaveBeenCalledTimes(2);
      expect(document.querySelector('.cl-modal input')).not.toBeNull();
      expect(button.hasAttribute('aria-busy')).toBe(false);
      document.querySelector('.cl-modal')!.remove();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(document.querySelector('.toast-notification')).toBeNull();
    } finally {
      widget.destroy();
      vi.useRealTimers();
    }
  });

  it.each([true, false])('keeps a third status clear of both actions (retry first: %s)', async retryFirst => {
    const { showToast } = await import('@/utils/toast');
    const retry = () => showToast('Sign in failed', 30000, { label: 'Try again', onClick: vi.fn() }, true);
    const undo = () => showToast('Preset applied', 8000, { label: 'Undo', onClick: vi.fn() });
    const actions = retryFirst ? [retry(), undo()] : [undo(), retry()];
    const status = showToast('Export failed', 4000, undefined, true);
    expect(actions.every(action => action.isConnected)).toBe(true);
    expect(actions.filter(action => action.classList.contains('toast-notification--raised'))).toHaveLength(1);
    expect(status.classList.contains('toast-notification--center')).toBe(true);
  });

  it('reuses the bottom after the first of three preserved actions leaves', async () => {
    const { showToast } = await import('@/utils/toast');
    const add = () => showToast('Notice', 4000, { label: 'Retry', onClick: vi.fn() }, true);
    const bottom = add();
    add();
    add();
    bottom.remove();
    expect(add().matches('.toast-notification--raised, .toast-notification--center')).toBe(false);
  });

  it('keeps a focused preset Undo action available when a late sign-in warning appears', async () => {
    const fake = installFakeClerk(null);
    fake.openSignIn.mockImplementation(() => {});
    const clerk = await import('@/services/clerk');
    const { showToast } = await import('@/utils/toast');
    await clerk.initClerk();
    vi.useFakeTimers();
    try {
      const opened = clerk.openSignIn();
      await vi.advanceTimersByTimeAsync(9_500);
      const undo = vi.fn();
      showToast('Preset applied', 8000, { label: 'Undo', onClick: undo });
      const button = document.querySelector<HTMLButtonElement>('.toast-notification-action')!;
      button.focus();
      await vi.advanceTimersByTimeAsync(500);
      await opened;
      expect(document.body.textContent).toContain('still loading');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(document.body.textContent).toContain('Try again');
      expect(document.activeElement).toBe(button);
      button.click();
      expect(undo).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(300);
      expect(document.querySelector('.toast-notification--raised')?.textContent).toContain('Sign in could not open');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retires preset Undo when a newer dashboard update takes over from the sign-in notice', async () => {
    const { showToast } = await import('@/utils/toast');
    const { reportClerkSurfaceFailure } = await import('@/services/clerk');
    showToast('Preset applied', 8000, { label: 'Undo', onClick: vi.fn() });
    reportClerkSurfaceFailure('open-sign-in', 'auth-form-not-visible', new Error('fixture'));
    expect(document.querySelector('.toast-notification-action')).not.toBeNull();
    showToast('Team dashboard updated');
    expect(document.querySelector('.toast-notification-action')).toBeNull();
    expect(document.querySelectorAll('.toast-notification')).toHaveLength(1);
  });

  it.each(['missing', 'session', 'form'])('rechecks a stalled form on tab return (%s)', async (state) => {
    const fake = installFakeClerk(null);
    fake.openSignIn.mockImplementation(() => {});
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();
    vi.useFakeTimers();
    const failure = vi.fn();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    window.addEventListener('wm:auth-unavailable', failure);
    try {
      const first = clerk.openSignIn();
      await vi.advanceTimersByTimeAsync(5000);
      const second = clerk.openSignIn();
      await vi.advanceTimersByTimeAsync(10000);
      await Promise.all([first, second]);
      expect(failure).not.toHaveBeenCalled();
      if (state === 'session') fake.user = { id: 'fixture' };
      if (state === 'form') mountForm();
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event('visibilitychange'));
      expect(failure).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(failure).toHaveBeenCalledTimes(state === 'missing' ? 1 : 0);
      if (state !== 'missing') expect(document.querySelector('.toast-notification')).toBeNull();
    } finally {
      hidden.mockRestore();
      window.removeEventListener('wm:auth-unavailable', failure);
      vi.useRealTimers();
    }
  });

  it.each(['missing', 'recovered', 'superseded'])('defers a thrown retry failure while hidden (%s)', async (result) => {
    const fake = installFakeClerk(null);
    const fail = () => { throw new Error('components not ready'); };
    fake.openSignIn.mockImplementationOnce(fail).mockImplementationOnce(fail);
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();
    vi.useFakeTimers();
    const failure = vi.fn();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    window.addEventListener('wm:auth-unavailable', failure);
    try {
      const opened = clerk.openSignIn();
      await vi.advanceTimersByTimeAsync(100);
      await opened;
      expect(fake.openSignIn).toHaveBeenCalledTimes(2);
      expect(failure).not.toHaveBeenCalled();
      if (result === 'recovered') fake.user = { id: 'signed-in' };
      if (result === 'superseded') {
        await clerk.openSignUp();
        document.querySelector('.cl-modal')?.remove();
      }
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('visibilitychange'));
      expect(failure).toHaveBeenCalledTimes(result === 'missing' ? 1 : 0);
    } finally {
      hidden.mockRestore();
      window.removeEventListener('wm:auth-unavailable', failure);
      vi.useRealTimers();
    }
  });

  it('keeps the in-app fallback of a running desktop sign-in after a duplicate click', async () => {
    const fake = installFakeClerk(null);
    const previousKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;
    vi.stubEnv('VITE_CLERK_PUBLISHABLE_KEY', 'pk_test_' + btoa('clerk.worldmonitor.app$'));
    const previous = location.href;
    history.replaceState(null, '', '/dashboard');
    const waiting = vi.fn<(actions: { onInApp(): void }) => () => void>(() => () => {});
    let cancel!: () => void;
    const start = new Promise<void>((_, reject) => { cancel = () => reject('cancelled'); });
    const invoke = vi.fn(async (name: string) => {
      if (name === 'start_desktop_browser_sign_in') return start;
      if (name === 'cancel_desktop_browser_sign_in') cancel();
    });
    const toast = vi.fn((await vi.importActual<typeof import('@/utils/toast')>('@/utils/toast')).showToast);
    vi.doMock('@/config/desktop-runtime', () => ({ isDesktopRuntime: () => true }));
    vi.doMock('@/services/clerk-desktop-relay', () => ({ installClerkDesktopRelay: () => true }));
    vi.doMock('@/services/tauri-bridge', () => ({ invokeTauri: invoke }));
    vi.doMock('@/utils/desktop-sign-in-waiting', () => ({ showDesktopSignInWaiting: waiting }));
    vi.doMock('@/utils/toast', () => ({ showToast: toast }));
    try {
      const clerk = await import('@/services/clerk');
      await clerk.openSignIn();
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
      await clerk.openSignIn();
      await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('Finish signing in in your browser.', 6000));
      expect(waiting).toHaveBeenCalledOnce();
      vi.useFakeTimers();
      fake.openSignIn.mockImplementationOnce(() => {});
      waiting.mock.calls[0]![0].onInApp();
      expect(fake.openSignIn).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(40_000);
      expect(document.body.textContent).not.toContain('Open sign-in page');
      document.querySelector<HTMLButtonElement>('.toast-notification-action')!.click();
      await vi.advanceTimersByTimeAsync(100);
      expect(fake.openSignIn).toHaveBeenCalledTimes(2);
      expect(waiting).toHaveBeenCalledOnce();
      expect(fake.redirectToSignIn).not.toHaveBeenCalled();
      expect(invoke.mock.calls.filter(([name]) => name === 'start_desktop_browser_sign_in')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.stubEnv('VITE_CLERK_PUBLISHABLE_KEY', previousKey);
      vi.doUnmock('@/config/desktop-runtime');
      vi.doUnmock('@/services/clerk-desktop-relay');
      vi.doUnmock('@/services/tauri-bridge');
      vi.doUnmock('@/utils/desktop-sign-in-waiting');
      history.replaceState(null, '', previous);
      vi.doUnmock('@/utils/toast');
    }
  });

  it('loads Clerk, opens the sign-in modal once, and settles', async () => {
    const fake = installFakeClerk(null);
    const clerk = await import('@/services/clerk');
    expect(clerk.isClerkReady()).toBe(false);

    await clerk.openSignIn();

    expect(clerk.isClerkReady()).toBe(true);
    expect(fake.load).toHaveBeenCalledTimes(1);
    expect(fake.openSignIn).toHaveBeenCalledTimes(1);
  });

  it('does not open sign-in when the loaded Clerk already has a signed-in user', async () => {
    const fake = installFakeClerk({ id: 'user_1' });
    const clerk = await import('@/services/clerk');

    await clerk.openSignIn();

    expect(fake.load).toHaveBeenCalledTimes(1);
    expect(fake.openSignIn).not.toHaveBeenCalled();
  });

  it.each(['openSignIn', 'openSignUp'] as const)('explains blocked storage and retries %s after access returns', async (action) => {
    const fake = installFakeClerk(null);
    const clerk = await import('@/services/clerk');
    const failure = vi.fn();
    window.addEventListener('wm:auth-unavailable', failure);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const storage = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Denied', 'SecurityError');
    });
    try {
      await clerk[action]();
      expect(fake.load).not.toHaveBeenCalled();
      expect(failure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        detail: { reason: 'site_data_blocked', action: action === 'openSignIn' ? 'open-sign-in' : 'open-sign-up' },
      }));
      expect(document.querySelector('.toast-notification')?.textContent).toContain('Allow them for this site');
    } finally {
      storage.mockRestore();
      log.mockRestore();
      window.removeEventListener('wm:auth-unavailable', failure);
    }
    await clerk[action]();
    expect(fake[action]).toHaveBeenCalledTimes(1);
  });

  it('keeps an SDK SecurityError actionable when storage is readable', async () => {
    const fake = installFakeClerk(null);
    fake.load.mockRejectedValue(new DOMException('SDK error', 'SecurityError'));
    const clerk = await import('@/services/clerk');
    const failure = vi.fn();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    window.addEventListener('wm:auth-unavailable', failure);
    try {
      await clerk.openSignIn();
      expect(failure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        detail: { reason: 'clerk_load_failed', action: 'open-sign-in' },
      }));
    } finally {
      log.mockRestore();
      window.removeEventListener('wm:auth-unavailable', failure);
    }
  });

  it('resolves rather than rejects when Clerk fails to load, and says so', async () => {
    const fake = installFakeClerk(null);
    fake.load.mockRejectedValue(new Error('network down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const clerk = await import('@/services/clerk');

    await expect(clerk.openSignIn()).resolves.toBeUndefined();

    expect(clerk.isClerkReady()).toBe(false);
    expect(fake.openSignIn).not.toHaveBeenCalled();
    expect(document.querySelector('.toast-notification')?.textContent).toContain('Sign in could not open.');
  });

  describe('when the Clerk scripts never arrive', () => {
    let scripts: HTMLScriptElement[] = [];
    const notice = () => document.querySelector('.toast-notification');
    const retryButton = () => document.querySelector<HTMLButtonElement>('.toast-notification-action');

    /** chunk-reload.ts keeps the fetch it finds at import, so stub before importing. */
    async function loadClerkWithServer(reachable: boolean) {
      vi.stubGlobal('fetch', vi.fn(async () => {
        if (!reachable) throw new TypeError('Failed to fetch');
        return new Response(null, { status: 200 });
      }));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      // happy-dom fails a script inside appendChild. Browsers report it later,
      // so hold the tags and let each test decide what happens to them.
      scripts = [];
      vi.spyOn(document.head, 'appendChild').mockImplementation((node) => {
        scripts.push(node as unknown as HTMLScriptElement);
        return node;
      });
      vi.useFakeTimers();
      return import('@/services/clerk');
    }

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it.each([
      ['openSignUp', 'Create account could not open.'],
      ['openSignIn', 'Sign in could not open.'],
    ] as const)('blames the connection, not an ad blocker, when our server is unreachable too (%s)', async (action, title) => {
      const clerk = await loadClerkWithServer(false);
      const opened = clerk[action]();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(scripts).toHaveLength(2);
      expect(notice()).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await opened;
      expect(notice()?.textContent).toContain(title);
      expect(notice()?.textContent).toContain('Check your connection');
      expect(notice()?.textContent).not.toContain('ad blocker');
      expect(retryButton()?.textContent).toBe('Try again');
    });

    it('still names a likely blocker when only the Clerk host fails', async () => {
      const clerk = await loadClerkWithServer(true);
      const opened = clerk.openSignUp();
      await vi.advanceTimersByTimeAsync(0);
      scripts.find(script => script.src.includes('/@clerk/ui@'))!.dispatchEvent(new Event('error'));
      await opened;
      expect(notice()?.textContent).toContain('ad blocker');
      expect(notice()?.textContent).toContain('clerk.worldmonitor.app');
      expect(retryButton()?.textContent).toBe('Try again');
    });

    it('does not ask a desktop app about a file it ships itself', async () => {
      vi.doMock('@/config/desktop-runtime', () => ({ isDesktopRuntime: () => true }));
      vi.doMock('@/services/clerk-desktop-relay', () => ({ installClerkDesktopRelay: () => true }));
      try {
        const clerk = await loadClerkWithServer(true);
        const opened = clerk.openSignUp();
        // The relay module loads first, so wait for the script tags before timing them out.
        await vi.waitFor(() => expect(scripts).toHaveLength(2));
        await vi.advanceTimersByTimeAsync(15_000);
        await opened;
        expect(fetch).not.toHaveBeenCalledWith('/build-hash.txt', expect.anything());
        expect(retryButton()?.textContent).toBe('Try again');
      } finally {
        vi.doUnmock('@/config/desktop-runtime');
        vi.doUnmock('@/services/clerk-desktop-relay');
      }
    });

    it('opens the form the visitor asked for when Try again finds Clerk', async () => {
      const clerk = await loadClerkWithServer(false);
      const opened = clerk.openSignUp('workspace-save');
      await vi.advanceTimersByTimeAsync(15_000);
      await opened;
      const fake = installFakeClerk(null);
      retryButton()!.click();
      await vi.advanceTimersByTimeAsync(500);
      expect(fake.openSignUp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        unsafeMetadata: { wmSignupIntent: 'workspace-save' },
      }));
      expect(fake.openSignIn).not.toHaveBeenCalled();
      expect(notice()).toBeNull();
    });

    it('shows no failure notice when the preload signs the visitor in during the server probe', async () => {
      const clerk = await loadClerkWithServer(true);
      let answer!: (response: Response) => void;
      vi.mocked(fetch).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      const fake = installFakeClerk({ id: 'user_1' });
      let finishLoad!: () => void;
      fake.load.mockImplementationOnce(() => new Promise<void>((resolve) => { finishLoad = resolve; }));
      const preload = clerk.initClerk({ freshTimeout: false });
      const opened = clerk.openSignUp();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(fetch).toHaveBeenCalledWith('/build-hash.txt', expect.anything());
      finishLoad();
      await preload;
      answer(new Response(null, { status: 200 }));
      await opened;
      expect(notice()).toBeNull();
    });

    it('still reports the failure when another attempt starts during the server probe', async () => {
      const clerk = await loadClerkWithServer(true);
      const captureException = vi.fn();
      const sentry = await import('@/bootstrap/sentry-defer');
      vi.spyOn(sentry, 'enqueueSentryCall').mockImplementation((call) => { call({ captureException } as never); });
      let answer!: (response: Response) => void;
      vi.mocked(fetch).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      const first = clerk.openSignUp();
      await vi.advanceTimersByTimeAsync(0);
      scripts.find(script => script.src.includes('/@clerk/ui@'))!.dispatchEvent(new Event('error'));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledWith('/build-hash.txt', expect.anything());
      installFakeClerk(null);
      const second = clerk.openSignIn();
      answer(new Response(null, { status: 200 }));
      await first;
      await second;
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
        tags: expect.objectContaining({ action: 'open-sign-up', reason: 'clerk-load-failed', server_reached: 'yes' }),
      }));
      expect(notice()).toBeNull();
    });

    it('drops an old failure notice when the visitor starts again elsewhere', async () => {
      const clerk = await loadClerkWithServer(false);
      const first = clerk.openSignUp();
      await vi.advanceTimersByTimeAsync(15_000);
      await first;
      expect(retryButton()).not.toBeNull();
      const second = clerk.openSignIn();
      expect(notice()).toBeNull();
      await vi.advanceTimersByTimeAsync(15_000);
      await second;
      expect(document.querySelectorAll('.toast-notification')).toHaveLength(1);
      expect(notice()?.textContent).toContain('Sign in could not open.');
    });
  });
});

describe('dashboard Clerk translator isolation and modal switch safety', () => {
  it('protects Clerk roots from translators during initClerk and recovers detached removeChild only inside Clerk', async () => {
    const fake = installFakeClerk(null);
    const clerkContainer = document.createElement('div');
    clerkContainer.id = 'clerk-components';
    fake.load.mockImplementationOnce(async () => {
      document.body.append(clerkContainer);
    });
    const clerk = await import('@/services/clerk');
    const mixedWrapper = document.createElement('div');
    const firstPartySibling = document.createElement('div');
    const siblingOrphan = document.createTextNode('sibling-moved');
    const backdrop = document.createElement('div');
    backdrop.className = 'cl-modalBackdrop';
    const step = document.createElement('div');
    step.setAttribute('data-localization-key', 'signIn.start.title');
    const translatedText = document.createTextNode('Sign in');
    const fontWrapper = document.createElement('font');
    step.append(translatedText);
    backdrop.append(step);
    mixedWrapper.append(firstPartySibling, backdrop);
    const appDiv = document.createElement('div');
    const appOrphan = document.createTextNode('moved');
    const otherDiv = document.createElement('div');
    otherDiv.append(appOrphan, siblingOrphan);
    try {
      await clerk.initClerk();
      await vi.waitFor(() => expect(clerkContainer.getAttribute('translate')).toBe('no'));

      document.body.append(mixedWrapper, appDiv);
      await vi.waitFor(() => expect(backdrop.getAttribute('translate')).toBe('no'));
      expect(mixedWrapper.getAttribute('translate')).toBeNull();
      expect(firstPartySibling.getAttribute('translate')).toBeNull();
      expect(appDiv.getAttribute('translate')).toBeNull();

      // Simulate Chrome Translate moving Clerk's text node into a <font> wrapper
      // before Clerk's React tree calls step.removeChild(translatedText).
      fontWrapper.append(translatedText);
      step.append(fontWrapper);
      expect(() => step.removeChild(translatedText)).not.toThrow();

      // First-party siblings in the same container and unrelated dashboard DOM
      // must keep native NotFoundError behavior.
      expect(() => firstPartySibling.removeChild(siblingOrphan)).toThrow(/not a child/i);
      expect(() => appDiv.removeChild(appOrphan)).toThrow(/not a child/i);
    } finally {
      clerkContainer.remove();
      mixedWrapper.remove();
      appDiv.remove();
    }
  });

  it('disconnects translator protection and restores Node.prototype if clerk.load fails, then installs a fresh observer on retry', async () => {
    const originalRemoveChild = Node.prototype.removeChild;
    const fake = installFakeClerk(null);
    fake.load.mockRejectedValueOnce(new Error('load failed'));
    const clerk = await import('@/services/clerk');
    await expect(clerk.initClerk()).rejects.toThrow('load failed');
    expect(Node.prototype.removeChild).toBe(originalRemoveChild);

    const stray = document.createElement('div');
    stray.setAttribute('data-localization-key', 'signIn.start.title');
    const postRetry = document.createElement('div');
    postRetry.className = 'cl-modalBackdrop';
    document.body.append(stray);
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(stray.getAttribute('translate')).toBeNull();

      await clerk.initClerk();
      expect(stray.getAttribute('translate')).toBe('no');

      document.body.append(postRetry);
      await vi.waitFor(() => expect(postRetry.getAttribute('translate')).toBe('no'));
    } finally {
      stray.remove();
      postRetry.remove();
    }
  });

  it('closes the opposite Clerk modal before opening sign-in or sign-up to prevent mutual inert deadlock', async () => {
    const events: string[] = [];
    const fake = installFakeClerk(null);
    fake.closeSignUp.mockImplementation(() => {
      events.push('closeSignUp');
      document.querySelector('.cl-modal')?.remove();
    });
    fake.closeSignIn.mockImplementation(() => {
      events.push('closeSignIn');
      document.querySelector('.cl-modal')?.remove();
    });
    fake.openSignIn.mockImplementation(() => {
      events.push('openSignIn');
      mountForm();
    });
    fake.openSignUp.mockImplementation(() => {
      events.push('openSignUp');
      mountForm();
    });
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();

    await clerk.openSignUp('workspace-save');
    expect(events).toEqual(['closeSignIn', 'openSignUp']);

    events.length = 0;
    await clerk.openSignIn('other');
    expect(events).toEqual(['closeSignUp', 'openSignIn']);

    events.length = 0;
    await clerk.openSignInAndWait();
    expect(events).toEqual(['closeSignUp', 'openSignIn']);
  });

  it('waits for a mounted opposite modal exit animation before opening the target modal', async () => {
    const events: string[] = [];
    const fake = installFakeClerk(null);
    const signUpBackdrop = document.createElement('div');
    signUpBackdrop.className = 'cl-modalBackdrop';
    const signUpInput = document.createElement('input');
    Object.defineProperty(signUpInput, 'getClientRects', { value: () => [{}] });
    signUpBackdrop.append(signUpInput);
    fake.openSignUp.mockImplementationOnce(() => {
      events.push('openSignUp');
      document.body.append(signUpBackdrop);
    });
    fake.closeSignUp.mockImplementationOnce(() => {
      events.push('closeSignUp');
      setTimeout(() => {
        events.push('signUpUnmounted');
        signUpBackdrop.remove();
      }, 100);
    });
    fake.openSignIn.mockImplementationOnce(() => {
      events.push('openSignIn');
      setTimeout(() => {
        events.push('signInMounted');
        mountForm();
      }, 1000);
    });
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();
    vi.useFakeTimers();
    try {
      await clerk.openSignUp('workspace-save');
      const switchPromise = clerk.openSignIn('other');
      expect(events).toEqual(['openSignUp', 'closeSignUp']);
      expect(clerk.isClerkSignInOpen()).toBe(true);

      await vi.advanceTimersByTimeAsync(150);
      await switchPromise;
      expect(events).toEqual(['openSignUp', 'closeSignUp', 'signUpUnmounted', 'openSignIn']);
      // Old modal left, new sign-in form has not mounted yet (> 750ms MCP grace).
      await vi.advanceTimersByTimeAsync(800);
      expect(document.querySelectorAll('.cl-modal')).toHaveLength(0);
      expect(clerk.isClerkSignInOpen()).toBe(true);

      await vi.advanceTimersByTimeAsync(250);
      expect(events).toEqual(['openSignUp', 'closeSignUp', 'signUpUnmounted', 'openSignIn', 'signInMounted']);
      expect(document.querySelectorAll('.cl-modal')).toHaveLength(1);
      expect(clerk.isClerkSignInOpen()).toBe(true);

      // Once the mounted sign-in modal is dismissed, isClerkSignInOpen clears.
      document.querySelector('.cl-modal')!.remove();
      expect(clerk.isClerkSignInOpen()).toBe(false);
    } finally {
      signUpBackdrop.remove();
      vi.useRealTimers();
    }
  });

  it('still opens sign-in if closing the opposite modal throws before UI components attach', async () => {
    const fake = installFakeClerk(null);
    fake.closeSignUp.mockImplementationOnce(() => {
      throw new Error('Clerk was not loaded with Ui components');
    });
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();

    await clerk.openSignIn();
    expect(fake.closeSignUp).toHaveBeenCalledOnce();
    expect(fake.openSignIn).toHaveBeenCalledOnce();
  });
});
