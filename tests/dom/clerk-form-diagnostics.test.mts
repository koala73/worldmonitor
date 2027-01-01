/**
 * When a sign-in click gives up waiting for a usable Clerk form, the Sentry
 * event must say what the page held (#13048): no modal, an empty modal, or
 * controls the visibility test rejected, and whether a page translator ran.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const win = window as unknown as { Clerk?: unknown; __internal_ClerkUICtor?: unknown };

function modal(...children: HTMLElement[]): HTMLElement {
  const el = document.createElement('div');
  el.className = 'cl-modal';
  el.append(...children);
  document.body.append(el);
  return el;
}

function control(tag: 'input' | 'button', box: boolean): HTMLElement {
  const el = document.createElement(tag);
  Object.defineProperty(el, 'getClientRects', { value: () => (box ? [{}] : []) });
  return el;
}

beforeAll(() => {
  vi.stubEnv('VITE_CLERK_PUBLISHABLE_KEY', 'pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==');
});

afterAll(() => {
  vi.unstubAllEnvs();
});

afterEach(() => {
  document.body.replaceChildren();
  document.documentElement.className = '';
  delete win.Clerk;
  delete win.__internal_ClerkUICtor;
  vi.doUnmock('@/bootstrap/sentry-defer');
  vi.resetModules();
});

describe('describeAuthFormState', () => {
  it('reports a missing modal', async () => {
    const { describeAuthFormState } = await import('@/services/clerk');
    expect(describeAuthFormState()).toMatchObject({ formState: 'no-modal', modalCount: 0, controlCount: 0, translated: false });
  });

  it('reports a modal with no controls', async () => {
    const { describeAuthFormState } = await import('@/services/clerk');
    modal(document.createElement('div'));
    expect(describeAuthFormState()).toMatchObject({ formState: 'empty-modal', modalCount: 1, controlCount: 0 });
  });

  it('counts each rejected control by the test that rejected it', async () => {
    const { describeAuthFormState } = await import('@/services/clerk');
    const disabled = control('button', true) as HTMLButtonElement;
    disabled.disabled = true;
    const hiddenWrap = document.createElement('div');
    hiddenWrap.setAttribute('aria-hidden', 'true');
    hiddenWrap.append(control('input', true));
    const noPointer = control('button', true);
    noPointer.style.pointerEvents = 'none';
    const transparent = control('input', true);
    const checkVisibility = vi.fn(() => false);
    Object.defineProperty(transparent, 'checkVisibility', { value: checkVisibility });
    modal(disabled, hiddenWrap, control('input', false), transparent, noPointer);
    expect(describeAuthFormState()).toMatchObject({
      formState: 'controls-rejected',
      controlCount: 5,
      rejected: { disabled: 1, hiddenAncestor: 1, noBox: 1, cssHidden: 1, noPointer: 1 },
    });
    expect(checkVisibility).toHaveBeenCalledWith({ checkOpacity: true, checkVisibilityCSS: true });
  });

  it('reports a usable form', async () => {
    const { describeAuthFormState } = await import('@/services/clerk');
    modal(control('input', true));
    expect(describeAuthFormState().formState).toBe('usable');
  });

  it.each([
    ['the html translator class', () => { document.documentElement.classList.add('translated-ltr'); }],
    ['font wrappers inside Clerk', () => {
      const span = document.createElement('span');
      span.className = 'cl-internal-x';
      span.append(document.createElement('font'));
      modal(span);
    }],
  ])('detects a translated page from %s', async (_label, setup) => {
    const { describeAuthFormState } = await import('@/services/clerk');
    setup();
    expect(describeAuthFormState().translated).toBe(true);
  });
});

describe('auth-form-not-visible Sentry event', () => {
  it('carries the form state as tags and context, and keeps the issue fingerprint', async () => {
    const captureException = vi.fn();
    vi.doMock('@/bootstrap/sentry-defer', () => ({
      enqueueSentryCall: (fn: (sentry: unknown) => void) => fn({ captureException, captureMessage: vi.fn() }),
    }));
    win.Clerk = {
      user: null,
      load: vi.fn(async () => {}),
      addListener: vi.fn(() => () => {}),
      // Clerk mounts a modal whose only control has no layout box.
      openSignIn: vi.fn(() => { modal(control('input', false)); }),
      openSignUp: vi.fn(),
    };
    win.__internal_ClerkUICtor = function ClerkUI() {};
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();
    vi.useFakeTimers();
    try {
      const opened = clerk.openSignIn();
      await vi.advanceTimersByTimeAsync(40_500);
      await opened;
    } finally {
      vi.useRealTimers();
    }
    expect(captureException).toHaveBeenCalledOnce();
    const [error, hint] = captureException.mock.calls[0]!;
    expect((error as Error).message).toBe('Clerk did not display an interactive sign-in form');
    expect(hint.tags).toMatchObject({ reason: 'auth-form-not-visible', form_state: 'controls-rejected', page_translated: 'no' });
    expect(hint.contexts.clerk_form).toMatchObject({ modalCount: 1, controlCount: 1, rejected: { noBox: 1 } });
    expect(hint.fingerprint).toEqual(['dashboard-clerk', 'open-sign-in', 'auth-form-not-visible', 'Error']);
  });
});

describe('late form recheck', () => {
  const setHidden = (hidden: boolean) => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
    document.dispatchEvent(new Event('visibilitychange'));
  };

  async function timeOutSignIn(duringWait?: (clerk: typeof import('@/services/clerk')) => void) {
    const captureException = vi.fn();
    const captureMessage = vi.fn();
    vi.doMock('@/bootstrap/sentry-defer', () => ({
      enqueueSentryCall: (fn: (sentry: unknown) => void) => fn({ captureException, captureMessage }),
    }));
    const fake = {
      user: null as { id: string } | null,
      load: vi.fn(async () => {}),
      addListener: vi.fn(() => () => {}),
      openSignIn: vi.fn(),
      openSignUp: vi.fn(),
    };
    win.Clerk = fake;
    win.__internal_ClerkUICtor = function ClerkUI() {};
    const clerk = await import('@/services/clerk');
    await clerk.initClerk();
    vi.useFakeTimers();
    const statuses: unknown[] = [];
    const listener = (event: Event) => statuses.push((event as CustomEvent).detail);
    window.addEventListener('wm:auth-form-status', listener, { signal: listeners.signal });
    void clerk.openSignIn();
    await vi.advanceTimersByTimeAsync(5_000);
    duringWait?.(clerk);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
    return { fake, clerk, captureException, captureMessage, statuses };
  }

  let listeners = new AbortController();
  afterEach(() => {
    listeners.abort();
    listeners = new AbortController();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reports a form that arrives after the timeout, with the total wait', async () => {
    const { fake, captureException, captureMessage, statuses } = await timeOutSignIn();
    await vi.advanceTimersByTimeAsync(5_000);
    modal(control('input', true));
    await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelector('.toast-notification')).toBeNull();
    expect(statuses).toEqual([
      { action: 'open-sign-in', status: 'delayed' },
      { action: 'open-sign-in', status: 'recovered' },
    ]);
    expect(captureMessage).toHaveBeenCalledOnce();
    const [, hint] = captureMessage.mock.calls[0]!;
    expect(hint).toMatchObject({
      level: 'info',
      tags: { action: 'open-sign-in', form_late: 'arrived', form_state: 'usable' },
      fingerprint: ['dashboard-clerk', 'auth-form-recheck'],
    });
    expect(hint.contexts.clerk_form.waitedMs).toBeGreaterThanOrEqual(15_000);
    expect(hint.contexts.clerk_form.waitedMs).toBeLessThan(16_000);
    expect(fake.openSignIn).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each(['clerk.example.test', 'unrelated.example.test'])('limits script failure evidence to Clerk UI on %s', async host => {
    const { captureException } = await timeOutSignIn(() => {
      const script = document.createElement('script');
      script.src = `https://${host}/npm/@clerk/ui@1.42.4/dist/framework.js?private=secret`;
      document.head.append(script);
      script.dispatchEvent(new Event('error'));
      script.remove();
    });
    await vi.advanceTimersByTimeAsync(31_000);
    const context = captureException.mock.calls[0]![1].contexts.clerk_form;
    expect(context.uiScriptError).toBe(host === 'clerk.example.test');
    expect(JSON.stringify(context)).not.toContain('secret');
  });

  it('reports a form that never arrives', async () => {
    const { captureMessage, statuses } = await timeOutSignIn();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(captureMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(statuses).toEqual([
      { action: 'open-sign-in', status: 'delayed' },
      { action: 'open-sign-in', status: 'persistent' },
    ]);
    expect(captureMessage).toHaveBeenCalledOnce();
    expect(captureMessage.mock.calls[0]![1].tags).toMatchObject({ form_late: 'never', form_state: 'no-modal' });
  });

  it('counts a form that appears after the last poll as arrived', async () => {
    const { captureMessage } = await timeOutSignIn();
    // The recheck started at 10 s, so it ends at 40 s; its last poll is at 39.95 s.
    await vi.advanceTimersByTimeAsync(29_880);
    expect(captureMessage).not.toHaveBeenCalled();
    modal(control('input', true));
    await vi.advanceTimersByTimeAsync(100);
    expect(captureMessage).toHaveBeenCalledOnce();
    expect(captureMessage.mock.calls[0]![1].tags).toMatchObject({ form_late: 'arrived', form_state: 'usable' });
  });

  it('stays silent when the tab was hidden before the timeout', async () => {
    const { captureMessage } = await timeOutSignIn(() => { setHidden(true); setHidden(false); });
    modal(control('input', true));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('stays silent when WebMCP opened Clerk before the timeout', async () => {
    const { fake, captureMessage } = await timeOutSignIn(clerk => { void clerk.openSignInAndWait(); });
    expect(fake.openSignIn).toHaveBeenCalledTimes(2);
    modal(control('input', true));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it.each([
    'session', 'hidden at the end', 'arrived while hidden', 'hidden then visible', 'retry', 'resumed sign-up code', 'opened by WebMCP',
  ])('stays silent when the outcome says nothing about the form (%s)', async (why) => {
    const { fake, clerk, captureMessage, statuses } = await timeOutSignIn();
    const mount = () => { modal(control('input', true)); };
    if (why === 'session') fake.user = { id: 'fixture' };
    if (why === 'hidden at the end') setHidden(true);
    if (why === 'arrived while hidden') { setHidden(true); mount(); }
    if (why === 'hidden then visible') { setHidden(true); setHidden(false); mount(); }
    if (why === 'retry') {
      fake.openSignIn.mockImplementation(mount);
      void clerk.openSignIn();
    }
    if (why === 'resumed sign-up code') {
      // The retry shows our own code card, so Clerk is not opened again.
      clerk.registerSignUpResumeHook(() => true);
      void clerk.openSignIn();
    }
    if (why === 'opened by WebMCP') {
      fake.openSignIn.mockImplementation(mount);
      void clerk.openSignInAndWait();
    }
    await vi.advanceTimersByTimeAsync(31_000);
    if (why === 'retry' || why === 'opened by WebMCP') expect(fake.openSignIn).toHaveBeenCalledTimes(2);
    expect(document.querySelector('.toast-notification')).toBeNull();
    if (why !== 'hidden then visible') expect(statuses).toEqual([{ action: 'open-sign-in', status: 'delayed' }]);
    expect(captureMessage).not.toHaveBeenCalled();
  });
});
