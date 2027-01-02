/**
 * Signed-out header chrome (#10464): one Sign In action, free-account reason,
 * and Create account removed from the header (folded into Clerk sign-in).
 *
 * Before Clerk loads (#12481), a browser with no Clerk session cookie gets the
 * same working Sign In button instead of inert skeletons.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { UserButtonMenuActions } from '@/services/clerk';

type AuthSession = { isPending: boolean; user: null | { id: string } };

const { isClerkAuthEnabled, mayHaveClerkSession, mountUserButton, openSignIn, openSignUp, subscribeAuthState } = vi.hoisted(() => ({
  isClerkAuthEnabled: vi.fn(() => true),
  mayHaveClerkSession: vi.fn(() => false),
  mountUserButton: vi.fn((_el: HTMLDivElement, _actions?: UserButtonMenuActions) => () => {}),
  openSignIn: vi.fn(),
  openSignUp: vi.fn(),
  subscribeAuthState: vi.fn((cb: (state: AuthSession) => void) => {
    cb({ isPending: false, user: null });
    return () => {};
  }),
}));

vi.mock('@/services/auth-state', () => ({ subscribeAuthState }));
vi.mock('@/services/clerk-session-hint', () => ({ mayHaveClerkSession }));
vi.mock('@/services/clerk', () => ({
  isClerkAuthEnabled,
  mountUserButton,
  openSignIn,
  openSignUp,
}));
vi.mock('@/services/i18n', () => ({
  t: (key: string) => {
    if (key === 'auth.signIn') return 'Sign In';
    if (key === 'auth.freeReason') return 'Free: save your layout, follow countries, get alerts';
    if (key === 'auth.createAccount') return 'Create account';
    if (key === 'auth.planBilling') return 'Abonnement et facturation';
    if (key === 'auth.settings') return 'Paramètres';
    return key;
  },
}));

const { AuthHeaderWidget } = await import('@/components/AuthHeaderWidget');

describe('AuthHeaderWidget signed-out chrome', () => {
  afterEach(() => {
    openSignIn.mockReset();
    openSignUp.mockClear();
    mountUserButton.mockClear();
    isClerkAuthEnabled.mockReturnValue(true);
    mayHaveClerkSession.mockReturnValue(false);
    subscribeAuthState.mockReset();
    subscribeAuthState.mockImplementation((cb: (state: AuthSession) => void) => {
      cb({ isPending: false, user: null });
      return () => {};
    });
  });

  it('renders one Sign In action with a free-account reason and no Create account', () => {
    const widget = new AuthHeaderWidget();
    const root = widget.getElement();

    expect(root.querySelectorAll('.auth-signin-btn')).toHaveLength(1);
    expect(root.querySelector('.auth-signin-btn')?.textContent).toBe('Sign In');
    expect(root.querySelector('.auth-free-reason')?.textContent).toBe(
      'Free: save your layout, follow countries, get alerts',
    );
    expect(root.querySelector<HTMLElement>('.auth-free-reason')?.title).toBe(
      'Free: save your layout, follow countries, get alerts',
    );
    expect(root.querySelector('.auth-signup-link')).toBeNull();

    root.querySelector<HTMLButtonElement>('.auth-signin-btn')!.click();
    expect(openSignIn).toHaveBeenCalledTimes(1);
    expect(openSignUp).not.toHaveBeenCalled();

    widget.destroy();
  });

  it('shows no account action when this build has no sign-in', () => {
    isClerkAuthEnabled.mockReturnValue(false);

    const widget = new AuthHeaderWidget();
    const root = widget.getElement();

    expect(root.childElementCount).toBe(0);
    widget.destroy();
  });
});

describe('AuthHeaderWidget before Clerk loads', () => {
  let emit: (state: AuthSession) => void = () => {};

  const startPending = () => {
    subscribeAuthState.mockImplementation((cb: (state: AuthSession) => void) => {
      emit = cb;
      cb({ isPending: true, user: null });
      return () => {};
    });
  };

  afterEach(() => {
    emit = () => {};
    openSignIn.mockReset();
    mountUserButton.mockClear();
    mayHaveClerkSession.mockReturnValue(false);
  });

  it('renders a working Sign In button, not skeletons, when no session cookie exists', () => {
    startPending();
    const widget = new AuthHeaderWidget();
    const root = widget.getElement();

    expect(root.querySelectorAll('.auth-header-skeleton')).toHaveLength(0);
    expect(root.classList.contains('auth-header-widget-pending')).toBe(false);
    expect(root.hasAttribute('aria-busy')).toBe(false);
    expect(root.querySelectorAll('.auth-signin-btn')).toHaveLength(1);
    expect(root.querySelector('.auth-free-reason')?.textContent).toBe(
      'Free: save your layout, follow countries, get alerts',
    );
    widget.destroy();
  });

  it('marks the button busy while Clerk loads and ignores repeat clicks', async () => {
    let finishOpen: () => void = () => {};
    openSignIn.mockImplementation(() => new Promise<void>((resolve) => { finishOpen = resolve; }));
    startPending();
    const widget = new AuthHeaderWidget();
    const button = widget.getElement().querySelector<HTMLButtonElement>('.auth-signin-btn')!;

    button.click();
    expect(openSignIn).toHaveBeenCalledTimes(1);
    expect(button.getAttribute('aria-busy')).toBe('true');

    button.click();
    expect(openSignIn).toHaveBeenCalledTimes(1);

    finishOpen();
    await vi.waitFor(() => expect(button.hasAttribute('aria-busy')).toBe(false));

    button.click();
    expect(openSignIn).toHaveBeenCalledTimes(2);
    widget.destroy();
  });

  it('clears the busy state when opening throws, so the next click retries', () => {
    openSignIn.mockImplementationOnce(() => { throw new Error('storage blocked'); });
    startPending();
    const widget = new AuthHeaderWidget();
    const button = widget.getElement().querySelector<HTMLButtonElement>('.auth-signin-btn')!;

    expect(() => button.click()).toThrow('storage blocked');
    expect(button.hasAttribute('aria-busy')).toBe(false);

    button.click();
    expect(openSignIn).toHaveBeenCalledTimes(2);
    widget.destroy();
  });

  it('keeps the same button when Clerk confirms the visitor is signed out', () => {
    startPending();
    const widget = new AuthHeaderWidget();
    const root = widget.getElement();
    const before = root.querySelector('.auth-signin-btn');

    emit({ isPending: false, user: null });

    expect(root.querySelectorAll('.auth-signin-btn')).toHaveLength(1);
    expect(root.querySelector('.auth-signin-btn')).toBe(before);
    widget.destroy();
  });

  it('swaps to the user button when Clerk finds a session', () => {
    startPending();
    const widget = new AuthHeaderWidget();
    const root = widget.getElement();

    emit({ isPending: false, user: { id: 'user_1' } });

    expect(root.querySelector('.auth-signin-btn')).toBeNull();
    expect(root.querySelector('.auth-free-reason')).toBeNull();
    expect(mountUserButton).toHaveBeenCalledTimes(1);
    const mountedHost = mountUserButton.mock.calls[0]?.[0];
    expect(mountedHost?.getAttribute('translate')).toBe('no');
    widget.destroy();
  });

  it('keeps the skeletons when a Clerk session cookie says the visitor may be signed in', () => {
    mayHaveClerkSession.mockReturnValue(true);
    startPending();
    const widget = new AuthHeaderWidget();
    const root = widget.getElement();

    expect(root.querySelectorAll('.auth-header-skeleton')).toHaveLength(2);
    expect(root.querySelector('.auth-signin-btn')).toBeNull();
    widget.destroy();
  });
});
