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
  it.each([
    ['cl-signUp-emailCode', SIGN_UP_CODE_SUBTITLE, installSignUpSignInEscape, 'already have an account'],
    ['cl-signIn-emailCode', SIGN_IN_CODE_SUBTITLE, installSignInSignUpEscape, 'may not have an account'],
  ])('delays the warning on %s while keeping the escape action available', async (part, neutral, install, warning) => {
    const card = clerkCard(part);
    const subtitle = document.createElement('p');
    subtitle.className = 'cl-headerSubtitle';
    subtitle.textContent = neutral;
    card.prepend(subtitle);
    vi.useFakeTimers();
    disposers.push(install(document, () => {}));

    expect(subtitle.textContent).toBe(neutral);
    expect(card.querySelector('[data-wm-sign-in-escape], [data-wm-sign-up-escape]')).not.toBeNull();
    vi.advanceTimersByTime(CODE_HINT_DELAY_MS - 1);
    expect(subtitle.textContent).toBe(neutral);
    vi.advanceTimersByTime(1);
    expect(subtitle.textContent).toContain(warning);

    // Clerk replaces its subtitle while keeping the code card mounted.
    const replacement = subtitle.cloneNode() as HTMLElement;
    replacement.textContent = neutral;
    subtitle.replaceWith(replacement);
    await Promise.resolve();
    expect(replacement.textContent).toContain(warning);
  });

  it('cancels the hint when the code card unmounts or the watcher is disposed', async () => {
    vi.useFakeTimers();
    const first = clerkCard('cl-signUp-emailCode');
    const dispose = installSignUpSignInEscape(document, () => {});
    disposers.push(dispose);
    expect(vi.getTimerCount()).toBe(1);
    first.remove();
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);

    const second = clerkCard('cl-signUp-emailCode');
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(second.querySelector('[data-wm-sign-in-escape]')).toBeNull();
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
