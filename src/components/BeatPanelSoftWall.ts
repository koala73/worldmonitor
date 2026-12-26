import { FREE_TIER_BEAT_LIMIT, getBeat, type BeatId } from '../../shared/beats';
import { subscribeAuthState, type AuthSession } from '@/services/auth-state';
import { isDesktopRuntime } from '@/services/desktop-runtime';
import { isEntitled as defaultIsEntitled, onEntitlementChange as defaultOnEntitlementChange } from '@/services/entitlements';
import {
  getAnonymousFollowedBeats as defaultGetAnonymousFollowedBeats,
  loadFollowedBeats as defaultLoadFollowedBeats,
  WM_FOLLOWED_BEATS_CHANGED,
} from '@/services/followed-beats';
import { canOfferSettingsDigestTrial as defaultCanOfferTrial } from '@/services/signup-lifecycle';
import {
  trackSoftWallCta,
  trackSoftWallDismissed,
  trackSoftWallShown,
} from '@/services/analytics';
import {
  capturePendingBeatFollow,
  getLastViewedBeat,
  isSoftWallOnCooldown,
  markSoftWallCooldown,
  recordBeatPanelViewed,
  recordSoftWallAttribution,
  WM_BEAT_SOFT_WALL_DISMISSED,
  WM_BEAT_SOFT_WALL_OPEN_TRIAL,
  type BeatSoftWallOpenTrialDetail,
} from '@/services/soft-wall';
import { openSoftWallClerkAuth } from './soft-wall-auth';
import { buildFollowPrompt } from './follow-prompt';
import { getEventElement } from '@/utils/event-element';

export interface BeatPanelSoftWallOptions {
  panelId: string;
  beatId: BeatId;
  contentEl: HTMLElement;
  initiallyEngaged?: boolean;
  isPanelSuppressed?: () => boolean;
  onRestoreFocus?: () => void;
  openClerkAuth?: (preferSignUp: boolean) => void;
  openBeatTrialConfirm?: (userId: string, beatId: BeatId) => void;
  subscribeAuth?: (cb: (state: AuthSession) => void) => () => void;
  onEntitlementChange?: typeof defaultOnEntitlementChange;
  isEntitled?: () => boolean;
  loadFollowedBeats?: () => Promise<BeatId[] | null>;
  getAnonymousFollowedBeats?: () => BeatId[];
  canOfferTrial?: (userId: string) => Promise<boolean>;
  trialRetryTtlMs?: number;
  now?: () => number;
  isDesktop?: boolean;
}

export interface BeatPanelSoftWallHandle {
  readonly element: HTMLElement;
  refresh(): void;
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

function broadcastDismissed(): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(WM_BEAT_SOFT_WALL_DISMISSED));
  } catch {
    // Ignore in restricted environments.
  }
}

function defaultOpenBeatTrialConfirm(userId: string, beatId: BeatId): void {
  if (typeof window === 'undefined') return;
  try {
    const detail: BeatSoftWallOpenTrialDetail = { userId, beatId };
    window.dispatchEvent(new CustomEvent<BeatSoftWallOpenTrialDetail>(WM_BEAT_SOFT_WALL_OPEN_TRIAL, { detail }));
  } catch {
    // Ignore in restricted environments.
  }
}

const DEFAULT_TRIAL_RETRY_TTL_MS = 60_000;
// Scrolling is continuous; once a panel is engaged, re-check at most this often.
const SCROLL_REEVALUATE_INTERVAL_MS = 1_000;

function isNodeInHiddenPanel(node: Element): boolean {
  const panel = node.closest<HTMLElement>('.panel');
  if (!panel) return false;
  return (
    Boolean(panel.hidden) ||
    panel.classList.contains('hidden') ||
    panel.classList.contains('mobile-cat-hidden') ||
    panel.style.display === 'none'
  );
}

function hasOtherVisibleBeatSoftWall(ownHost: HTMLElement): boolean {
  if (typeof document === 'undefined') return false;
  const bars = document.querySelectorAll('[data-soft-wall="beat-panel-follow"]');
  for (const bar of bars) {
    if (ownHost.contains(bar)) continue;
    if (isNodeInHiddenPanel(bar)) continue;
    return true;
  }
  return false;
}

export function createBeatPanelSoftWall(
  options: BeatPanelSoftWallOptions,
): BeatPanelSoftWallHandle {
  const { beatId, contentEl, isPanelSuppressed, onRestoreFocus } = options;
  const beat = getBeat(beatId);
  const beatShortLabel = beat?.shortLabel ?? beatId;

  const host = createEl('div', 'panel-beat-soft-wall-host');
  host.dataset.beatSoftWallPanel = options.panelId;

  if (options.isDesktop ?? isDesktopRuntime()) {
    return {
      element: host,
      refresh(): void {
        // No-op on desktop runtime.
      },
      destroy(): void {
        host.replaceChildren();
      },
    };
  }

  const openAuth = options.openClerkAuth ?? ((preferSignUp: boolean) => {
    void openSoftWallClerkAuth(preferSignUp);
  });
  const openBeatTrial = options.openBeatTrialConfirm ?? defaultOpenBeatTrialConfirm;
  const subscribeAuth = options.subscribeAuth ?? subscribeAuthState;
  const subEntitlement = options.onEntitlementChange ?? defaultOnEntitlementChange;
  const checkEntitled = options.isEntitled ?? defaultIsEntitled;
  const fetchBeats = options.loadFollowedBeats ?? defaultLoadFollowedBeats;
  const readAnonBeats = options.getAnonymousFollowedBeats ?? defaultGetAnonymousFollowedBeats;
  const checkCanOfferTrial = options.canOfferTrial ?? defaultCanOfferTrial;
  const trialRetryTtlMs = options.trialRetryTtlMs ?? DEFAULT_TRIAL_RETRY_TTL_MS;
  const nowFn = options.now ?? Date.now;

  let destroyed = false;
  let engaged = options.initiallyEngaged === true;
  if (engaged) {
    recordBeatPanelViewed(beatId);
  }
  let trackedShown = false;
  let evalSeq = 0;
  // Seq of the async eligibility check still in flight (0 = none).
  let inflightSeq = 0;
  let lastScrollEvalAt = Number.NEGATIVE_INFINITY;
  let currentAuth: AuthSession = { isPending: true, user: null };
  let cachedTrialUserId: string | null = null;
  let cachedTrialEligible: boolean | null = null;
  let cachedTrialCheckedAt = 0;
  let cachedSignedInBeatsUserId: string | null = null;
  let cachedSignedInBeats: BeatId[] | null = null;

  const clearHost = (): void => {
    host.replaceChildren();
  };

  const renderBar = (mode: 'anonymous' | 'signed-in-free', userId: string | null): void => {
    if (destroyed) return;
    if (hasOtherVisibleBeatSoftWall(host)) return;

    const existingBar = host.querySelector<HTMLElement>('[data-soft-wall="beat-panel-follow"]');
    const expectedUserId = userId ?? '';
    if (
      existingBar &&
      existingBar.dataset.softWallMode === mode &&
      existingBar.dataset.softWallUserId === expectedUserId
    ) {
      return;
    }

    const bar = createEl('div', 'panel-beat-soft-wall-bar');
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', `${beatShortLabel} beat follow prompt`);
    bar.setAttribute('data-soft-wall', 'beat-panel-follow');
    bar.setAttribute('data-beat-id', beatId);
    bar.dataset.softWallMode = mode;
    bar.dataset.softWallUserId = expectedUserId;

    const { copy, action: ctaBtn } = buildFollowPrompt(mode === 'anonymous'
      ? {
          name: beatShortLabel,
          tag: { label: 'Free', tone: 'free' },
          meta: 'Critical alerts',
          actionLabel: 'Follow',
          actionAriaLabel: `Follow ${beatShortLabel}: critical alerts, free`,
          actionStyle: 'line',
        }
      : {
          name: beatShortLabel,
          tag: { label: 'Pro 7 days', tone: 'pro' },
          meta: 'Free · no card',
          actionLabel: 'Start',
          actionAriaLabel: `Track ${beatShortLabel}: start the 7-day Pro Daily Brief, free, no card`,
          actionStyle: 'solid',
        });
    ctaBtn.dataset.softWallAction = 'cta';
    ctaBtn.addEventListener('click', () => {
      markSoftWallCooldown('beat-panel-follow');
      trackSoftWallCta('beat-panel-follow');
      clearHost();
      broadcastDismissed();
      if (mode === 'anonymous') {
        capturePendingBeatFollow(beatId);
        recordSoftWallAttribution('beat-panel-follow');
        openAuth(true);
      } else if (userId) {
        openBeatTrial(userId, beatId);
      }
    });

    const dismissBtn = createEl('button', 'panel-beat-soft-wall-dismiss', '\u00d7');
    dismissBtn.type = 'button';
    dismissBtn.dataset.softWallAction = 'dismiss';
    dismissBtn.setAttribute('aria-label', `Dismiss ${beatShortLabel} prompt`);
    dismissBtn.addEventListener('click', () => {
      const hadFocus = document.activeElement !== null && bar.contains(document.activeElement);
      markSoftWallCooldown('beat-panel-follow');
      trackSoftWallDismissed('beat-panel-follow');
      clearHost();
      broadcastDismissed();
      if (hadFocus) {
        onRestoreFocus?.();
      }
    });

    bar.append(copy, ctaBtn, dismissBtn);
    host.replaceChildren(bar);

    if (!trackedShown) {
      trackedShown = true;
      trackSoftWallShown('beat-panel-follow');
    }
  };

  const evaluate = (): void => {
    const seq = ++evalSeq;
    if (destroyed || !engaged || isPanelSuppressed?.()) {
      clearHost();
      return;
    }
    if (currentAuth.isPending || checkEntitled()) {
      clearHost();
      return;
    }
    if (isSoftWallOnCooldown('beat-panel-follow')) {
      clearHost();
      return;
    }

    const userId = currentAuth.user?.id ?? null;
    if (!userId) {
      // A visitor already at the free beat cap cannot take a second free
      // follow: after sign-up one of the two beats would be dropped.
      const anonBeats = readAnonBeats();
      if (anonBeats.includes(beatId) || anonBeats.length >= FREE_TIER_BEAT_LIMIT) {
        clearHost();
        return;
      }
      renderBar('anonymous', null);
      return;
    }

    // Signed-in Free user: clear any stale anonymous or prior-account bar before
    // running async checks so an outdated sign-up CTA cannot be clicked in flight.
    const existingBar = host.querySelector<HTMLElement>('[data-soft-wall="beat-panel-follow"]');
    if (
      existingBar &&
      (existingBar.dataset.softWallMode !== 'signed-in-free' ||
        existingBar.dataset.softWallUserId !== userId)
    ) {
      clearHost();
    }

    // Verify beat not already followed AND account is eligible for the 7-day Pro
    // digest trial (excludes holdout cohort & prior trials). Negative trial checks
    // expire after trialRetryTtlMs so transient network/timeout failures recover.
    const needBeats = cachedSignedInBeatsUserId !== userId || cachedSignedInBeats === null;
    const negativeExpired =
      cachedTrialEligible === false && nowFn() - cachedTrialCheckedAt >= trialRetryTtlMs;
    const needTrial =
      cachedTrialUserId !== userId || cachedTrialEligible === null || negativeExpired;

    if (!needBeats && !needTrial) {
      if (!cachedTrialEligible || cachedSignedInBeats!.includes(beatId)) {
        clearHost();
        return;
      }
      renderBar('signed-in-free', userId);
      return;
    }

    inflightSeq = seq;
    void Promise.all([
      needBeats ? fetchBeats().catch(() => null) : Promise.resolve(cachedSignedInBeats),
      needTrial ? checkCanOfferTrial(userId).catch(() => false) : Promise.resolve(cachedTrialEligible),
    ]).then(([beats, canOffer]) => {
      if (inflightSeq === seq) inflightSeq = 0;
      if (destroyed || seq !== evalSeq) return;
      if (currentAuth.isPending || currentAuth.user?.id !== userId || checkEntitled()) {
        clearHost();
        return;
      }
      if (isPanelSuppressed?.() || isSoftWallOnCooldown('beat-panel-follow')) {
        clearHost();
        return;
      }
      cachedSignedInBeatsUserId = userId;
      cachedSignedInBeats = Array.isArray(beats) ? beats : null;
      cachedTrialUserId = userId;
      cachedTrialEligible = canOffer === true;
      cachedTrialCheckedAt = nowFn();

      // Fail-closed if followed beats failed to load or user already follows this beat
      // or account is ineligible / in holdout cohort.
      if (!cachedSignedInBeats || cachedSignedInBeats.includes(beatId) || !cachedTrialEligible) {
        clearHost();
        return;
      }
      renderBar('signed-in-free', userId);
    });
  };

  // Every click or scroll keeps the Day-0 recent beat current, writing only
  // when it changes so continuous scrolling does not hammer sessionStorage.
  const noteViewed = (): void => {
    if (getLastViewedBeat() !== beatId) recordBeatPanelViewed(beatId);
  };

  const handleEngagement = (source: 'click' | 'scroll'): void => {
    if (destroyed) return;
    noteViewed();
    if (!engaged) {
      engaged = true;
      evaluate();
      return;
    }
    // Let an in-flight eligibility check finish instead of restarting it, and
    // leave a rendered bar alone.
    if (inflightSeq !== 0 || host.querySelector('[data-soft-wall="beat-panel-follow"]')) return;
    if (source === 'scroll') {
      const now = nowFn();
      if (now - lastScrollEvalAt < SCROLL_REEVALUATE_INTERVAL_MS) return;
      lastScrollEvalAt = now;
    }
    evaluate();
  };

  const onContentClick = (event: Event): void => {
    const target = getEventElement(event.target);
    if (target?.closest('[data-panel-retry]')) return;
    handleEngagement('click');
  };

  const onContentScroll = (): void => {
    handleEngagement('scroll');
  };

  const onBeatsChanged = (event: Event): void => {
    const detail = (event as CustomEvent<{ beats?: BeatId[] }>).detail;
    const userId = currentAuth.user?.id ?? null;
    if (userId && Array.isArray(detail?.beats)) {
      cachedSignedInBeatsUserId = userId;
      cachedSignedInBeats = detail.beats;
    }
    evaluate();
  };

  const onBroadcastDismissed = (): void => {
    evalSeq += 1;
    clearHost();
  };

  contentEl.addEventListener('click', onContentClick);
  contentEl.addEventListener('scroll', onContentScroll, { passive: true });
  window.addEventListener(WM_FOLLOWED_BEATS_CHANGED, onBeatsChanged);
  window.addEventListener(WM_BEAT_SOFT_WALL_DISMISSED, onBroadcastDismissed);

  const unsubAuth = subscribeAuth((auth) => {
    const prevUserId = currentAuth.user?.id ?? null;
    const nextUserId = auth.user?.id ?? null;
    currentAuth = auth;
    if (prevUserId !== nextUserId) {
      cachedTrialUserId = null;
      cachedTrialEligible = null;
      cachedSignedInBeatsUserId = null;
      cachedSignedInBeats = null;
    }
    evaluate();
  });

  let syncEntEmit = true;
  const unsubEntitlement = subEntitlement(() => {
    if (!syncEntEmit) evaluate();
  });
  syncEntEmit = false;

  return {
    element: host,
    refresh(): void {
      evaluate();
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      evalSeq += 1;
      contentEl.removeEventListener('click', onContentClick);
      contentEl.removeEventListener('scroll', onContentScroll);
      window.removeEventListener(WM_FOLLOWED_BEATS_CHANGED, onBeatsChanged);
      window.removeEventListener(WM_BEAT_SOFT_WALL_DISMISSED, onBroadcastDismissed);
      unsubAuth();
      unsubEntitlement();
      clearHost();
    },
  };
}
