/**
 * The ways out of Clerk's email-code cards under strict enumeration protection.
 *
 * Strict enumeration protection hides whether an email has an account. An
 * existing account typed into sign-up reaches the "Verify your email" code
 * card, and a new email typed into sign-in reaches the "Check your email" code
 * card. Neither gets a code, Clerk emails "sign in instead" or "sign up
 * instead" without a link, and Clerk renders no footer action on either card,
 * so the customer is stuck. This adds the missing action to each card; each
 * app decides what it does.
 *
 * Shared by the dashboard and /pro, which load Clerk separately.
 */

/** Clerk's class for the card of flow `signUp`, part `emailCode`. */
export const SIGN_UP_CODE_CARD_CLASS = 'cl-signUp-emailCode';

/** Clerk localization for that card's subtitle (`signUp.emailCode.subtitle`). */
export const SIGN_UP_CODE_SUBTITLE = 'Enter the code sent to your email.';

/** Clerk's class for the card of flow `signIn`, part `emailCode`. */
export const SIGN_IN_CODE_CARD_CLASS = 'cl-signIn-emailCode';

/** Clerk localization for that card's subtitle (`signIn.emailCode.subtitle`). */
export const SIGN_IN_CODE_SUBTITLE = 'Enter the code sent to your email.';

export const CODE_HINT_DELAY_MS = 45_000;

interface CodeCardEscape {
  readonly cardClass: string;
  readonly attr: string;
  readonly prompt: string;
  readonly action: string;
  readonly troubleshootingSubtitle: string;
}

const SIGN_UP_CARD_ESCAPE: CodeCardEscape = {
  cardClass: SIGN_UP_CODE_CARD_CLASS,
  attr: 'data-wm-sign-in-escape',
  prompt: 'Already have an account? ',
  action: 'Sign in',
  troubleshootingSubtitle: 'Enter the code sent to your email. No code yet? This email may already have an account: use Sign in below.',
};

const SIGN_IN_CARD_ESCAPE: CodeCardEscape = {
  cardClass: SIGN_IN_CODE_CARD_CLASS,
  attr: 'data-wm-sign-up-escape',
  prompt: 'New here? ',
  action: 'Create an account',
  troubleshootingSubtitle: 'Enter the code sent to your email. No code yet? This email may not have an account yet: use Create an account below.',
};

function buildEscape(doc: Document, escape: CodeCardEscape, onAction: () => void): HTMLElement {
  const row = doc.createElement('p');
  row.setAttribute(escape.attr, '');
  row.style.margin = '16px 0 0';
  row.style.textAlign = 'center';
  row.style.fontSize = '13px';
  row.append(doc.createTextNode(escape.prompt));

  const button = doc.createElement('button');
  button.type = 'button';
  button.textContent = escape.action;
  button.style.background = 'none';
  button.style.border = '0';
  button.style.padding = '0';
  button.style.font = 'inherit';
  button.style.fontWeight = '600';
  button.style.color = 'inherit';
  button.style.textDecoration = 'underline';
  button.style.cursor = 'pointer';
  button.addEventListener('click', (event) => {
    event.preventDefault();
    onAction();
  });
  row.append(button);
  return row;
}

/**
 * Watch `doc` for Clerk's sign-up code card and add the Sign in action to it.
 * Returns a disposer that stops watching and removes every added action.
 */
export function installSignUpSignInEscape(doc: Document, onSignIn: () => void): () => void {
  return installCodeCardEscape(doc, SIGN_UP_CARD_ESCAPE, onSignIn);
}

/**
 * Watch `doc` for Clerk's sign-in code card and add the Create an account
 * action to it. An existing account also reaches this card and does get a
 * code, so the action is an offer, not a verdict. `onShown` runs each time the
 * action is added, which Clerk re-renders can repeat for one attempt. Returns
 * a disposer.
 */
export function installSignInSignUpEscape(doc: Document, onSignUp: () => void, onShown?: () => void): () => void {
  return installCodeCardEscape(doc, SIGN_IN_CARD_ESCAPE, onSignUp, onShown);
}

function installCodeCardEscape(
  doc: Document,
  escape: CodeCardEscape,
  onAction: () => void,
  onShown?: () => void,
): () => void {
  const cardClass = escape.cardClass;
  const cardSelector = `.${cardClass}`;
  const rowSelector = `[${escape.attr}]`;
  const cards = new Map<Element, { timer: ReturnType<typeof setTimeout> | null; expired: boolean }>();
  const forgetCard = (card: Element): void => {
    const state = cards.get(card);
    if (state?.timer) clearTimeout(state.timer);
    cards.delete(card);
  };
  const showHint = (card: Element): void => {
    const subtitle = card.querySelector('.cl-headerSubtitle');
    if (subtitle && subtitle.textContent !== escape.troubleshootingSubtitle) {
      subtitle.textContent = escape.troubleshootingSubtitle;
    }
  };
  const removeOwnRow = (el: Element): void => {
    for (const row of el.querySelectorAll(`:scope > ${rowSelector}`)) row.remove();
  };
  const decorateCard = (card: Element): void => {
    // Clerk also puts the class on an ancestor of the card. Only the innermost
    // match is the card; decorating both renders a second row.
    if (card.getElementsByClassName(cardClass).length > 0) {
      forgetCard(card);
      removeOwnRow(card);
      return;
    }
    let state = cards.get(card);
    if (!state) {
      state = { timer: null, expired: false };
      cards.set(card, state);
      const current = state;
      current.timer = setTimeout(() => {
        current.timer = null;
        if (cards.get(card) !== current || !card.isConnected) return;
        current.expired = true;
        showHint(card);
      }, CODE_HINT_DELAY_MS);
    }
    if (state.expired) showHint(card);
    if (card.querySelector(rowSelector)) return;
    card.append(buildEscape(doc, escape, onAction));
    onShown?.();
  };
  const decorateTree = (root: Element): void => {
    if (root.classList.contains(cardClass)) decorateCard(root);
    for (const card of root.getElementsByClassName(cardClass)) decorateCard(card);
  };
  // A card enters inside an added subtree, or by a class change on an element
  // already present. Clerk can also replace a mounted card's children, which
  // drops the row, so the nearest card around a child-list change is checked
  // again. Scanning only those keeps unrelated dashboard mutations from
  // walking the whole document.
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      const target = record.target;
      if (!(target instanceof Element)) continue;
      if (record.type === 'attributes') {
        if (target.classList.contains(cardClass)) {
          decorateTree(target);
          // An enclosing card is no longer the innermost: its row moves here.
          const outer = target.parentElement?.closest(cardSelector);
          if (outer) decorateCard(outer);
        } else {
          // It left the code step: drop its own row, not a nested card's.
          forgetCard(target);
          removeOwnRow(target);
        }
        continue;
      }
      const card = target.closest(cardSelector);
      if (card) decorateCard(card);
      for (const node of record.addedNodes) {
        if (node instanceof Element) decorateTree(node);
      }
    }
    // Unmounted cards should not retain a timer or an expired hint if reused.
    for (const card of cards.keys()) {
      if (!card.isConnected || !card.classList.contains(cardClass)) forgetCard(card);
    }
  });
  observer.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  decorateTree(doc.documentElement);
  return () => {
    observer.disconnect();
    for (const card of cards.keys()) forgetCard(card);
    for (const row of doc.querySelectorAll(rowSelector)) row.remove();
  };
}

/** Clerk's auth surfaces; reopening sign-in waits until none is mounted. */
const CLERK_AUTH_SURFACE_SELECTOR = '.cl-signUp-root, .cl-signIn-root, .cl-modalBackdrop';
const CLERK_SIGN_IN_SELECTOR = '.cl-signIn-root';
/** Every sign-up element carries a `cl-signUp-` class, including inside the sign-in modal. */
const CLERK_SIGN_UP_SELECTOR = '[class*="cl-signUp-"]';
/** Upper bound on each wait (unmount, then sign-in mount), so the switch always ends. */
export const SIGN_IN_REOPEN_MAX_WAIT_MS = 2_000;

export interface SignInSwitchDeps {
  /** Any Clerk auth form or its modal is mounted. */
  readonly authSurfaceMounted: () => boolean;
  /** Sign-in is on screen and no sign-up form is (sign-up can be a route inside the sign-in modal). */
  readonly signInMounted: () => boolean;
  readonly now: () => number;
  readonly nextFrame: (cb: () => void) => void;
}

export interface SignUpSwitchDeps {
  readonly authSurfaceMounted: () => boolean;
  /** A sign-up form is on screen, as its own modal or as a route inside the sign-in modal. */
  readonly signUpMounted: () => boolean;
  readonly now: () => number;
  readonly nextFrame: (cb: () => void) => void;
}

const authSurfaceMounted = (): boolean => document.querySelector(CLERK_AUTH_SURFACE_SELECTOR) !== null;
const nextAnimationFrame = (cb: () => void): void => { requestAnimationFrame(() => cb()); };

function defaultSwitchDeps(): SignInSwitchDeps {
  return {
    authSurfaceMounted,
    signInMounted: () => document.querySelector(CLERK_SIGN_IN_SELECTOR) !== null
      && document.querySelector(CLERK_SIGN_UP_SELECTOR) === null,
    now: () => performance.now(),
    nextFrame: nextAnimationFrame,
  };
}

function defaultSignUpSwitchDeps(): SignUpSwitchDeps {
  return {
    authSurfaceMounted,
    signUpMounted: () => document.querySelector(CLERK_SIGN_UP_SELECTOR) !== null,
    now: () => performance.now(),
    nextFrame: nextAnimationFrame,
  };
}

export interface SignUpToSignInSwitch {
  /** Close sign-up and run `open` (which opens sign-in) once it is gone. Ignored while a switch runs. */
  readonly run: (open: () => void) => void;
  /**
   * True from `run` until sign-in is on screen, or until the wait cap passes
   * after `open`. No Clerk form is mounted in that gap, so dismissal watchers
   * must not read it as a cancel.
   */
  readonly inFlight: () => boolean;
}

/**
 * Sign-up is either its own modal or a route inside the sign-in modal (its
 * footer link), so both are closed. Clerk ignores openSignIn while that modal
 * is still mounted: on production a fixed next-task reopen failed every run
 * under 6x CPU throttling, while waiting for the unmount passed every run
 * (about 50-85 ms).
 */
export function createSignUpToSignInSwitch(
  clerk: { closeSignUp: () => void; closeSignIn: () => void },
  deps: SignInSwitchDeps = defaultSwitchDeps(),
): SignUpToSignInSwitch {
  return createAuthSurfaceSwitch(clerk, deps, deps.signInMounted);
}

/** The reverse of `createSignUpToSignInSwitch`: close sign-in, then open sign-up once it is gone. */
export function createSignInToSignUpSwitch(
  clerk: { closeSignUp: () => void; closeSignIn: () => void },
  deps: SignUpSwitchDeps = defaultSignUpSwitchDeps(),
): SignUpToSignInSwitch {
  return createAuthSurfaceSwitch(clerk, deps, deps.signUpMounted);
}

function createAuthSurfaceSwitch(
  clerk: { closeSignUp: () => void; closeSignIn: () => void },
  deps: Pick<SignInSwitchDeps, 'authSurfaceMounted' | 'now' | 'nextFrame'>,
  targetMounted: () => boolean,
): SignUpToSignInSwitch {
  let running = false;
  const waitFor = (done: () => boolean, then: () => void): void => {
    const startedAt = deps.now();
    const poll = (): void => {
      if (!done() && deps.now() - startedAt < SIGN_IN_REOPEN_MAX_WAIT_MS) {
        deps.nextFrame(poll);
        return;
      }
      then();
    };
    deps.nextFrame(poll);
  };
  return {
    run(open) {
      if (running) return;
      running = true;
      clerk.closeSignUp();
      clerk.closeSignIn();
      waitFor(() => !deps.authSurfaceMounted(), () => {
        try {
          open();
        } catch (err) {
          running = false;
          throw err;
        }
        waitFor(targetMounted, () => { running = false; });
      });
    },
    inFlight: () => running,
  };
}
