import { subscribeAuthState, type AuthSession } from '@/services/auth-state';
import { isDesktopRuntime } from '@/services/desktop-runtime';
import {
  trackSoftWallCta,
  trackSoftWallDismissed,
  trackSoftWallShown,
} from '@/services/analytics';
import {
  capturePendingCountryFollow,
  dismissFollowBarForSession,
  isFollowBarDismissedForSession,
  markSoftWallCooldown,
  recordAnonymousCountryBriefOpen,
  recordCountryBriefViewed,
  recordSoftWallAttribution,
} from '@/services/soft-wall';
import { openSoftWallClerkAuth } from './soft-wall-auth';
import { buildFollowPrompt } from './follow-prompt';

export interface CountryBriefSoftWallOptions {
  country: string;
  code: string;
  onRestoreFocus?: () => void;
  openClerkAuth?: (preferSignUp: boolean) => void;
  subscribeAuth?: (cb: (state: AuthSession) => void) => () => void;
  isDesktop?: boolean;
}

export interface CountryBriefSoftWallHandle {
  readonly element: HTMLElement;
  destroy(): void;
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createCountryBriefSoftWall(
  options: CountryBriefSoftWallOptions,
): CountryBriefSoftWallHandle {
  const { country, code, onRestoreFocus } = options;
  const openAuth = options.openClerkAuth ?? ((preferSignUp: boolean) => {
    void openSoftWallClerkAuth(preferSignUp);
  });
  const subscribeAuth = options.subscribeAuth ?? subscribeAuthState;

  recordCountryBriefViewed(code, country);

  const host = createEl('div', 'cdp-soft-wall-host');
  if (options.isDesktop ?? isDesktopRuntime()) {
    return {
      element: host,
      destroy(): void {
        host.replaceChildren();
      },
    };
  }
  let followBarTracked = false;
  let thirdBriefTracked = false;
  let thirdBriefEvaluated = false;
  let thirdBriefDismissed = false;
  let showThirdBrief = false;
  let destroyed = false;

  const render = (auth: AuthSession): void => {
    if (destroyed) return;
    if (auth.isPending || auth.user) {
      host.replaceChildren();
      return;
    }

    if (!thirdBriefEvaluated) {
      thirdBriefEvaluated = true;
      showThirdBrief = recordAnonymousCountryBriefOpen().shouldShowBanner;
    }

    const nodes: HTMLElement[] = [];

    if (!isFollowBarDismissedForSession()) {
      const bar = createEl('div', 'cdp-follow-capture-bar');
      bar.setAttribute('data-soft-wall', 'country-brief-follow');

      const { copy, action: ctaBtn } = buildFollowPrompt({
        name: country,
        tag: { label: 'Free', tone: 'free' },
        meta: 'Weekly shifts by email',
        actionLabel: 'Follow',
        actionAriaLabel: `Follow ${country}: weekly shifts by email, free`,
        actionStyle: 'line',
      });
      ctaBtn.dataset.softWallAction = 'cta';
      ctaBtn.addEventListener('click', () => {
        capturePendingCountryFollow(code, country);
        recordSoftWallAttribution('country-brief-follow');
        trackSoftWallCta('country-brief-follow');
        openAuth(true);
      });

      const dismissBtn = createEl('button', 'cdp-soft-wall-dismiss', '\u00d7');
      dismissBtn.type = 'button';
      dismissBtn.dataset.softWallAction = 'dismiss';
      dismissBtn.setAttribute('aria-label', `Dismiss follow ${country} prompt`);
      dismissBtn.addEventListener('click', () => {
        const hadFocus = document.activeElement !== null && bar.contains(document.activeElement);
        dismissFollowBarForSession();
        trackSoftWallDismissed('country-brief-follow');
        bar.remove();
        if (hadFocus) {
          onRestoreFocus?.();
        }
      });

      bar.append(copy, ctaBtn, dismissBtn);
      nodes.push(bar);

      if (!followBarTracked) {
        followBarTracked = true;
        trackSoftWallShown('country-brief-follow');
      }
    }

    if (showThirdBrief && !thirdBriefDismissed) {
      const banner = createEl('div', 'cdp-third-brief-banner');
      banner.setAttribute('role', 'region');
      banner.setAttribute('data-soft-wall', 'country-brief-3rd');

      const text = createEl(
        'span',
        'cdp-third-brief-text',
        'Sign in free to save watched countries & get weekly shift alerts.',
      );

      const actions = createEl('div', 'cdp-third-brief-actions');
      const signInBtn = createEl('button', 'cdp-third-brief-cta', 'Sign in free');
      signInBtn.type = 'button';
      signInBtn.dataset.softWallAction = 'cta';
      signInBtn.addEventListener('click', () => {
        recordSoftWallAttribution('country-brief-3rd');
        trackSoftWallCta('country-brief-3rd');
        openAuth(false);
      });

      const dismissBtn = createEl('button', 'cdp-soft-wall-dismiss', '\u00d7');
      dismissBtn.type = 'button';
      dismissBtn.dataset.softWallAction = 'dismiss';
      dismissBtn.setAttribute('aria-label', 'Dismiss sign in banner');
      dismissBtn.addEventListener('click', () => {
        const hadFocus = document.activeElement !== null && banner.contains(document.activeElement);
        thirdBriefDismissed = true;
        markSoftWallCooldown('country-brief-3rd');
        trackSoftWallDismissed('country-brief-3rd');
        banner.remove();
        if (hadFocus) {
          onRestoreFocus?.();
        }
      });

      actions.append(signInBtn, dismissBtn);
      banner.append(text, actions);
      nodes.push(banner);

      if (!thirdBriefTracked) {
        thirdBriefTracked = true;
        trackSoftWallShown('country-brief-3rd');
      }
    }

    host.replaceChildren(...nodes);
  };

  // subscribeAuthState invokes the callback synchronously on registration,
  // so no separate initial render() call is needed.
  const unsub = subscribeAuth((auth) => {
    render(auth);
  });

  return {
    element: host,
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      unsub();
      host.replaceChildren();
    },
  };
}
