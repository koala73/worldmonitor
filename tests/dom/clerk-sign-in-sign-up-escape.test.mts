/**
 * Clerk's sign-in code card has no way to sign-up. Under strict enumeration
 * protection a new email, typed into sign-in, lands on "Check your email",
 * never gets a code, and Clerk emails "sign up instead" with no link. The
 * escape adds the missing Create an account action to that card only.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CODE_HINT_DELAY_MS,
  SIGN_IN_CODE_SUBTITLE,
  SIGN_UP_CODE_SUBTITLE,
  installSignInSignUpEscape,
  installSignUpSignInEscape,
} from '../../shared/clerk-sign-up-escape';

const flush = () => new Promise((r) => setTimeout(r, 0));

function clerkCard(part: string): HTMLDivElement {
  const box = document.createElement('div');
  box.className = 'cl-cardBox';
  const card = document.createElement('div');
  card.className = `cl-card ${part}`;
  card.append(document.createElement('form'));
  box.append(card);
  document.body.append(box);
  return card;
}

const signUpAction = (card: Element) => card.querySelector<HTMLButtonElement>('[data-wm-sign-up-escape] button');
const signInAction = (card: Element) => card.querySelector<HTMLButtonElement>('[data-wm-sign-in-escape] button');

const disposers: Array<() => void> = [];

beforeEach(() => {
  document.body.replaceChildren();
});

afterEach(() => {
  while (disposers.length) disposers.pop()!();
  vi.useRealTimers();
});

describe('email-code troubleshooting hint', () => {
  function nestedClerkCodeCard(part: string, subtitleText: string) {
    const box = document.createElement('div');
    box.className = `cl-cardBox ${part}`;
    const card = document.createElement('div');
    card.className = `cl-card ${part}`;
    const subtitle = document.createElement('p');
    subtitle.className = 'cl-headerSubtitle';
    subtitle.textContent = subtitleText;
    const form = document.createElement('form');
    const resend = document.createElement('button');
    resend.type = 'button';
    resend.className = 'cl-formResendCodeLink';
    resend.textContent = 'Resend (30)';
    resend.disabled = true;
    form.append(resend);
    card.append(subtitle, form);
    box.append(card);
    document.body.append(box);
    return { box, card, subtitle, form, resend };
  }

  const codeHint = (card: Element) => card.querySelector<HTMLElement>('[data-wm-code-hint]');

  it.each([
    ['cl-signUp-emailCode', SIGN_UP_CODE_SUBTITLE, installSignUpSignInEscape, 'already have an account'],
    ['cl-signIn-emailCode', SIGN_IN_CODE_SUBTITLE, installSignInSignUpEscape, 'may not have an account'],
  ])('delays the warning on %s after mount, survives inner mutations/rerenders, and leaves Clerk subtitle untouched', async (part, neutral, install, warning) => {
    vi.useFakeTimers();
    disposers.push(install(document, () => {}));

    const { card, subtitle, form } = nestedClerkCodeCard(part, neutral);
    await Promise.resolve();

    // Only one timer for the nested cl-cardBox / cl-card pair.
    expect(vi.getTimerCount()).toBe(1);
    expect(subtitle.textContent).toBe(neutral);
    expect(card.querySelector('[data-wm-sign-in-escape], [data-wm-sign-up-escape]')).not.toBeNull();
    const hint = codeHint(card);
    expect(hint?.getAttribute('role')).toBe('status');
    expect(hint?.getAttribute('aria-live')).toBe('polite');
    expect(hint?.textContent).toBe('');

    // Unrelated DOM mutations inside the card (e.g. countdown ticks / error text) do not reset the timer.
    vi.advanceTimersByTime(20_000);
    const err = document.createElement('span');
    err.textContent = 'Incorrect code';
    form.append(err);
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    expect(codeHint(card)?.textContent).toBe('');

    vi.advanceTimersByTime(CODE_HINT_DELAY_MS - 20_000 - 1);
    expect(codeHint(card)?.textContent).toBe('');
    vi.advanceTimersByTime(1);
    expect(codeHint(card)?.textContent).toContain(warning);
    // Clerk's own React-managed subtitle stays untouched.
    expect(subtitle.textContent).toBe(neutral);

    // Clerk replaces the card's children: both escape action and hint are restored.
    const freshForm = document.createElement('form');
    card.replaceChildren(subtitle, freshForm);
    await Promise.resolve();
    expect(card.querySelector('[data-wm-sign-in-escape], [data-wm-sign-up-escape]')).not.toBeNull();
    expect(codeHint(card)?.textContent).toContain(warning);
    expect(subtitle.textContent).toBe(neutral);
  });

  it('escalates immediately when the user clicks an enabled Resend button, ignoring disabled clicks', async () => {
    vi.useFakeTimers();
    disposers.push(installSignUpSignInEscape(document, () => {}));

    const { card, resend } = nestedClerkCodeCard('cl-signUp-emailCode', SIGN_UP_CODE_SUBTITLE);
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);

    // Clicking while disabled (during Clerk's cooldown) does not escalate.
    resend.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(codeHint(card)?.textContent).toBe('');
    expect(vi.getTimerCount()).toBe(1);

    // Once Resend unlocks, clicking it escalates immediately and clears the timer.
    resend.disabled = false;
    resend.textContent = 'Resend';
    resend.click();
    expect(codeHint(card)?.textContent).toContain('already have an account');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels timers and drops hints on ancestor unmount, class-change exit, reuse, and dispose', async () => {
    vi.useFakeTimers();
    const dispose = installSignUpSignInEscape(document, () => {});
    disposers.push(dispose);

    // 1. Unmounting the outer modal box cancels the pending timer.
    const first = nestedClerkCodeCard('cl-signUp-emailCode', SIGN_UP_CODE_SUBTITLE);
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    first.box.remove();
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);

    // 2. Leaving the code step via class change cancels a pending timer and drops the escape + hint.
    const second = nestedClerkCodeCard('cl-signUp-emailCode', SIGN_UP_CODE_SUBTITLE);
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    second.card.className = 'cl-card cl-signUp-start';
    second.box.className = 'cl-cardBox cl-signUp-start';
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
    expect(second.card.querySelector('[data-wm-sign-in-escape]')).toBeNull();
    expect(codeHint(second.card)).toBeNull();

    // 3. Re-entering the code step starts a fresh delay even after an earlier expiry; re-attaching an expired card also resets.
    second.box.className = 'cl-cardBox cl-signUp-emailCode';
    second.card.className = 'cl-card cl-signUp-emailCode';
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(CODE_HINT_DELAY_MS);
    expect(codeHint(second.card)?.textContent).toContain('already have an account');

    second.box.remove();
    await Promise.resolve();
    document.body.append(second.box);
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    expect(codeHint(second.card)?.textContent).toBe('');

    // 4. Synchronous class change right before a timer fires does not show the hint.
    second.card.className = 'cl-card cl-signUp-start';
    second.box.className = 'cl-cardBox cl-signUp-start';
    vi.advanceTimersByTime(CODE_HINT_DELAY_MS);
    await Promise.resolve();
    expect(codeHint(second.card)).toBeNull();

    // 5. Dispose after expiry removes both escape row and hint and cancels listeners/timers.
    const third = nestedClerkCodeCard('cl-signUp-emailCode', SIGN_UP_CODE_SUBTITLE);
    await Promise.resolve();
    vi.advanceTimersByTime(CODE_HINT_DELAY_MS);
    expect(codeHint(third.card)?.textContent).toContain('already have an account');
    dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(third.card.querySelector('[data-wm-sign-in-escape]')).toBeNull();
    expect(codeHint(third.card)).toBeNull();
  });
});

describe('sign-in code card escape to sign-up', () => {
  it('adds one Create an account action to a sign-in code card, and clicking it hands over', async () => {
    let calls = 0;
    disposers.push(installSignInSignUpEscape(document, () => { calls += 1; }));
    const card = clerkCard('cl-signIn-emailCode');
    await flush();
    const button = signUpAction(card);
    expect(button?.textContent).toBe('Create an account');
    expect(button?.type).toBe('button');
    expect(card.querySelector('[data-wm-sign-up-escape]')?.textContent).toContain('New here?');
    expect(card.querySelectorAll('[data-wm-sign-up-escape]').length).toBe(1);
    button!.click();
    expect(calls).toBe(1);
  });

  it('leaves the sign-in start card alone', async () => {
    disposers.push(installSignInSignUpEscape(document, () => {}));
    const start = clerkCard('cl-signIn-start');
    await flush();
    expect(signUpAction(start)).toBeNull();
  });

  it('runs beside the sign-up escape, each decorating only its own card', async () => {
    disposers.push(installSignInSignUpEscape(document, () => {}));
    disposers.push(installSignUpSignInEscape(document, () => {}));
    const signInCode = clerkCard('cl-signIn-emailCode');
    const signUpCode = clerkCard('cl-signUp-emailCode');
    await flush();
    expect(signUpAction(signInCode)).not.toBeNull();
    expect(signInAction(signInCode)).toBeNull();
    expect(signInAction(signUpCode)).not.toBeNull();
    expect(signUpAction(signUpCode)).toBeNull();
  });

  it('reports the card each time it adds the action, and the funnel counts one view per attempt', async () => {
    const { createSignUpEscapeFunnel } = await import('../../shared/sign-up-escape-funnel');
    const events: string[] = [];
    const funnel = createSignUpEscapeFunnel({
      surface: 'dashboard',
      track: (event) => events.push(event),
      store: () => null,
    });
    let shown = 0;
    disposers.push(installSignInSignUpEscape(document, () => {}, () => {
      shown += 1;
      funnel.shown('sia_1');
    }));
    const card = clerkCard('cl-signIn-emailCode');
    await flush();
    expect(shown).toBe(1);
    // Clerk replaces the card's children: the action is added again.
    const form = document.createElement('form');
    form.append(document.createElement('input'));
    card.replaceChildren(form);
    await flush();
    // Clerk puts the class on an ancestor too: only the inner card is decorated.
    const outer = document.createElement('div');
    outer.className = 'cl-cardBox cl-signIn-emailCode';
    const inner = document.createElement('div');
    inner.className = 'cl-card cl-signIn-emailCode';
    outer.append(inner);
    document.body.append(outer);
    await flush();
    expect(shown).toBe(3);
    expect(events).toEqual(['sign-up-escape-shown']);
  });

});

describe('switching from sign-in to sign-up', () => {
  const FRAME_MS = 16;

  function harness() {
    const log: string[] = [];
    const frames: Array<() => void> = [];
    let clock = 0;
    const state = { mounted: true, signUp: false };
    const deps = {
      authSurfaceMounted: () => state.mounted,
      signUpMounted: () => state.signUp,
      now: () => clock,
      nextFrame: (cb: () => void) => { frames.push(cb); },
    };
    const runFrame = () => { clock += FRAME_MS; frames.shift()?.(); };
    const clerk = { closeSignUp: () => log.push('closeSignUp'), closeSignIn: () => log.push('closeSignIn') };
    return { log, frames, deps, clerk, state, runFrame };
  }

  it('opens sign-up only after Clerk has unmounted sign-in, and stays in flight until sign-up is on screen', async () => {
    const { createSignInToSignUpSwitch } = await import('../../shared/clerk-sign-up-escape');
    const h = harness();
    const sw = createSignInToSignUpSwitch(h.clerk, h.deps);
    sw.run(() => h.log.push('open'));
    expect(h.log).toEqual(['closeSignUp', 'closeSignIn']);
    h.runFrame();
    expect(h.log).not.toContain('open');
    h.state.mounted = false;
    h.runFrame();
    expect(h.log).toEqual(['closeSignUp', 'closeSignIn', 'open']);
    sw.run(() => h.log.push('second'));
    h.runFrame();
    expect(sw.inFlight()).toBe(true);
    h.state.signUp = true;
    h.runFrame();
    expect(sw.inFlight()).toBe(false);
    expect(h.log).not.toContain('second');
    expect(h.frames.length).toBe(0);
  });
});
