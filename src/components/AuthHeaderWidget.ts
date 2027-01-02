import { subscribeAuthState, type AuthSession } from '@/services/auth-state';
import { isClerkAuthEnabled, mountUserButton, openSignIn } from '@/services/clerk';
import { mayHaveClerkSession } from '@/services/clerk-session-hint';
import { t } from '@/services/i18n';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';

export class AuthHeaderWidget {
  private container: HTMLElement;
  private unsubscribeAuth: (() => void) | null = null;
  private unmountUserButton: (() => void) | null = null;
  private onSignInClick?: () => void | Promise<void>;
  private onSettingsClick?: () => void;
  private onBillingClick?: () => void;
  private signInBtn: HTMLButtonElement | null = null;

  constructor(
    onSignInClick?: () => void | Promise<void>,
    onSettingsClick?: () => void,
    onBillingClick?: () => void,
  ) {
    this.onSignInClick = onSignInClick;
    this.onSettingsClick = onSettingsClick;
    this.onBillingClick = onBillingClick;
    this.container = document.createElement('div');
    this.container.className = 'auth-header-widget';

    this.unsubscribeAuth = subscribeAuthState((state: AuthSession) => {
      if (state.isPending) {
        // Clerk loads on idle, often seconds after the header (#12481). With no
        // Clerk session cookie the visitor is almost surely signed out, so give
        // them the working button now; a click force-loads Clerk. A possible
        // session keeps the placeholder so the avatar does not replace Sign In.
        if (isClerkAuthEnabled() && !mayHaveClerkSession()) this.render(state);
        else this.renderPending();
        return;
      }
      this.render(state);
    });
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  public destroy(): void {
    this.unmountUserButton?.();
    this.unmountUserButton = null;
    if (this.unsubscribeAuth) {
      this.unsubscribeAuth();
      this.unsubscribeAuth = null;
    }
  }

  private render(state: AuthSession): void {
    // Clerk confirmed the visitor the early button assumed: keep that node, so
    // focus and any in-flight click survive the settle.
    if (!state.user && this.signInBtn) return;
    this.signInBtn = null;
    this.unmountUserButton?.();
    this.unmountUserButton = null;
    this.container.classList.remove('auth-header-widget-pending');
    this.container.removeAttribute('aria-busy');
    setTrustedHtml(this.container, trustedHtml('', 'legacy direct innerHTML migration'));

    if (!state.user) {
      this.renderSignedOut();
      return;
    }
    this.renderSignedIn();
  }

  private renderPending(): void {
    this.signInBtn = null;
    this.unmountUserButton?.();
    this.unmountUserButton = null;
    this.container.classList.add('auth-header-widget-pending');
    this.container.setAttribute('aria-busy', 'true');
    setTrustedHtml(this.container, trustedHtml('', 'legacy direct innerHTML migration'));

    const reasonSkeleton = document.createElement('span');
    reasonSkeleton.className = 'auth-header-skeleton auth-header-skeleton-reason';
    reasonSkeleton.setAttribute('aria-hidden', 'true');
    this.container.appendChild(reasonSkeleton);

    const signInSkeleton = document.createElement('span');
    signInSkeleton.className = 'auth-header-skeleton auth-header-skeleton-signin';
    signInSkeleton.setAttribute('aria-hidden', 'true');
    this.container.appendChild(signInSkeleton);
  }

  private renderSignedOut(): void {
    if (!isClerkAuthEnabled()) return;
    // One header account action (#10464): Sign In opens Clerk's modal, whose
    // footer Sign up link creates an account, and the reason says why to.
    const freeReason = document.createElement('span');
    freeReason.className = 'auth-free-reason';
    freeReason.textContent = t('auth.freeReason');
    freeReason.title = freeReason.textContent;
    this.container.appendChild(freeReason);

    const signInBtn = document.createElement('button');
    signInBtn.className = 'auth-signin-btn';
    signInBtn.textContent = t('auth.signIn');
    signInBtn.addEventListener('click', () => {
      // Before Clerk loads, the open waits on the SDK download. Show that the
      // click registered, and drop repeats that would open a second modal.
      if (signInBtn.getAttribute('aria-busy') === 'true') return;
      signInBtn.setAttribute('aria-busy', 'true');
      const done = () => signInBtn.removeAttribute('aria-busy');
      let opened: void | Promise<void>;
      try {
        opened = this.onSignInClick ? this.onSignInClick() : openSignIn();
      } catch (err) {
        done();
        throw err;
      }
      void Promise.resolve(opened).finally(done);
    });
    this.container.appendChild(signInBtn);
    this.signInBtn = signInBtn;
  }

  private renderSignedIn(): void {
    const userBtnEl = document.createElement('div');
    userBtnEl.className = 'auth-clerk-user-button';
    userBtnEl.setAttribute('translate', 'no');
    this.container.appendChild(userBtnEl);
    const billing = this.onBillingClick;
    const settings = this.onSettingsClick;
    this.unmountUserButton = mountUserButton(userBtnEl, {
      billing: billing && { label: t('auth.planBilling'), onClick: billing },
      settings: settings && { label: t('auth.settings'), onClick: settings },
    });
  }
}
