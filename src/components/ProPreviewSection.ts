import { isAgentPanelViewSuppressed } from '@/services/agent-analytics-privacy';
import { type AuthSession, getAuthState, subscribeAuthState } from '@/services/auth-state';
import {
  getEntitlementVerificationStatus,
  onEntitlementChange,
  onEntitlementVerificationChange,
} from '@/services/entitlements';
import {
  PanelGateReason,
  getPanelGateReason,
  resolveBillingAwareGateReason,
} from '@/services/panel-gating';
import { isProTierResolved } from '@/services/widget-store';
import type { MissionPreviewSpec } from '@/services/mission-preview-registry';
import {
  type PreviewArm,
  trackProPreviewCta,
  trackProPreviewInvitation,
  trackProPreviewSignIn,
  trackProPreviewDismissed,
  trackProPreviewViewed,
} from '@/services/analytics';
import { hashString } from '@/utils/hash';
import { h, replaceChildren } from '@/utils/dom-utils';
import { onSubscriptionChange } from '@/services/billing';

/**
 * The shared in-panel Pro preview (plan U4, R7-R9): a static sample of the
 * mission's gated depth, collapsed above the hosting panel's free content,
 * with one upgrade invitation at a time and a persisted dismissal.
 *
 * State machine (plan HTD):
 *   resolving -> entitled | preview | anonymous | degraded
 *   preview <-> dismissed (persisted; explicit reopen)
 *   preview -> checkout (CTA)
 *
 * R9 is the load-bearing contract: while access is still resolving, or when
 * entitlement verification terminally failed, this component renders NOTHING.
 * That is deliberately stricter than ResilienceWidget's own locked surface —
 * the widget gates real content and must eventually show a verdict; this is a
 * marketing invitation attached to a FREE panel, so on any uncertainty the
 * free panel simply stands alone and no upgrade prompt can be produced by an
 * outage (the WORLDMONITOR-NY class of failure).
 */
export interface ProPreviewProps extends MissionPreviewSpec {
  missionId: string;
}

const DISMISSED_KEY = 'worldmonitor-pro-preview-dismissed-v1';
const previewDismissalOverrides = new Map<string, boolean>();

function readDismissed(): Record<string, true> {
  try {
    const raw = localStorage.getItem(DISMISSED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, true>) : {};
  } catch {
    return {};
  }
}

function isPreviewDismissed(previewId: string): boolean {
  const override = previewDismissalOverrides.get(previewId);
  if (override !== undefined) return override;
  return readDismissed()[previewId] === true;
}

function setPreviewDismissed(previewId: string, dismissed: boolean): void {
  previewDismissalOverrides.set(previewId, dismissed);
  try {
    const all = readDismissed();
    if (dismissed) all[previewId] = true;
    else delete all[previewId];
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(all));
    previewDismissalOverrides.delete(previewId);
  } catch {}
}

type PreviewState = 'resolving' | 'degraded' | 'entitled' | 'anonymous' | 'preview' | 'dismissed';

export class ProPreviewSection {
  private readonly element: HTMLElement;
  private readonly props: ProPreviewProps;
  private authState: AuthSession;
  private renderedState?: PreviewState;
  private renderedUserId?: string;
  private trackedArm?: PreviewArm;
  private invitationTracked = false;
  private readonly suppressedViews = new Set<'invitation' | 'sample'>();
  private viewedTracked = false;
  private viewedObserver: IntersectionObserver | null = null;
  private unsubscribeAuth: (() => void) | null = null;
  private unsubscribeEntitlement: (() => void) | null = null;
  private unsubscribeVerification: (() => void) | null = null;
  private unsubscribeSubscription: (() => void) | null = null;

  constructor(props: ProPreviewProps) {
    this.props = props;
    this.authState = getAuthState();
    this.element = h('section', {
      className: 'pro-preview',
      'data-preview-id': props.previewId,
      'aria-label': 'Pro preview',
    });
    this.unsubscribeAuth = subscribeAuthState((state) => {
      this.authState = state;
      this.render();
    });
    this.unsubscribeEntitlement = onEntitlementChange(() => this.render());
    this.unsubscribeSubscription = onSubscriptionChange(() => this.render());
    // The terminal "no snapshot is coming" verdict arrives ONLY on this
    // channel (see ResilienceWidget's identical trio of subscriptions).
    this.unsubscribeVerification = onEntitlementVerificationChange(() => this.render());
    this.render();
  }

  getElement(): HTMLElement {
    return this.element;
  }

  getPreviewId(): string {
    return this.props.previewId;
  }

  destroy(): void {
    this.unsubscribeAuth?.();
    this.unsubscribeEntitlement?.();
    this.unsubscribeVerification?.();
    this.unsubscribeSubscription?.();
    this.unsubscribeAuth = null;
    this.unsubscribeEntitlement = null;
    this.unsubscribeVerification = null;
    this.unsubscribeSubscription = null;
    this.viewedObserver?.disconnect();
    this.viewedObserver = null;
    this.element.remove();
  }

  private resolveState(): PreviewState {
    // Same resolution guard as ResilienceWidget.isAccessStillResolving: a
    // signed-in user's tier is unknown until the entitlement snapshot lands.
    if (this.authState.isPending) return 'resolving';
    if (!isProTierResolved()) {
      const status = getEntitlementVerificationStatus();
      if (status === 'idle' || status === 'pending') return 'resolving';
      // Terminal verification failure: R9 — never an upgrade prompt.
      if (this.authState.user) return 'degraded';
    }
    const reason = getPanelGateReason(this.authState, true);
    if (reason === PanelGateReason.NONE) return 'entitled';
    // #4771: a paying customer in billing limbo (payment on hold, renewal
    // pending/failed, lapsed) must not be pushed toward a duplicate
    // checkout. Their dedicated recovery surfaces own that conversation —
    // a pure upsell simply stays dark.
    if (resolveBillingAwareGateReason(reason) !== reason) return 'degraded';
    if (isPreviewDismissed(this.props.previewId)) return 'dismissed';
    if (reason === PanelGateReason.ANONYMOUS) return 'anonymous';
    return 'preview';
  }

  private render(): void {
    const state = this.resolveState();
    const userId = this.authState.user?.id;
    // A billing refresh must not restart observation of an agent-suppressed view.
    if (state === this.renderedState && userId === this.renderedUserId) return;
    this.renderedState = state;
    this.renderedUserId = userId;

    if (state === 'resolving' || state === 'degraded' || state === 'entitled') {
      this.stopViewedTracking();
      this.element.hidden = true;
      replaceChildren(this.element);
      return;
    }

    this.element.hidden = false;

    if (state === 'dismissed') {
      this.stopViewedTracking();
      this.element.classList.add('pro-preview--dismissed');
      replaceChildren(this.element, this.renderReopenChip());
      return;
    }

    this.element.classList.remove('pro-preview--dismissed');
    const summary = h('summary', { className: 'pro-preview__summary' },
      h('span', { className: 'pro-preview__badge-tag' }, 'PRO'),
      this.props.title,
      h('span', { className: 'pro-preview__hint' }, 'Preview'),
    );
    // The low bit alone matches recovery shard parity, coupling both tests.
    const arm = userId && this.props.renderControl
      ? (parseInt(hashString(`preview-content:${userId}`), 36) % 100 < 50 ? 'historical' : 'illustrative')
      : undefined;
    const { body, sampleEl } = this.renderPreviewBody(state === 'anonymous', arm);
    const details = document.createElement('details');
    details.append(summary, body);
    details.open = this.element.querySelector('details')?.open ?? false;
    replaceChildren(this.element, details);
    this.observeVisibility(summary, sampleEl, arm);
  }

  private observeVisibility(summary: HTMLElement, sampleEl: HTMLElement, arm?: PreviewArm): void {
    this.stopViewedTracking();
    if (arm !== this.trackedArm) {
      this.trackedArm = arm;
      this.suppressedViews.clear();
      this.viewedTracked = false;
      this.invitationTracked = false;
    }
    if ((this.invitationTracked && this.viewedTracked) || typeof IntersectionObserver === 'undefined') return;
    this.viewedObserver = new IntersectionObserver((entries) => {
      const suppressed = isAgentPanelViewSuppressed(this.props.panelKey);
      for (const entry of entries) {
        if (!this.element.contains(entry.target)) continue;
        const view = entry.target === summary ? 'invitation' : 'sample';
        // A partial layout shift or a billing redraw is still the same exposure.
        if (!entry.isIntersecting) {
          this.suppressedViews.delete(view);
          continue;
        }
        if (view === 'sample' && !sampleEl.closest('details')?.open) continue;
        if (suppressed) this.suppressedViews.add(view);
        if (entry.intersectionRatio < 0.3 || this.suppressedViews.has(view)) continue;
        if (view === 'invitation' && !this.invitationTracked) {
          this.invitationTracked = true;
          this.viewedObserver?.unobserve(summary);
          trackProPreviewInvitation(this.props.missionId, this.props.panelKey, arm);
        }
        if (view === 'sample' && !this.viewedTracked) {
          this.viewedTracked = true;
          this.viewedObserver?.unobserve(sampleEl);
          trackProPreviewViewed(this.props.missionId, this.props.panelKey, arm);
        }
      }
      if (this.invitationTracked && this.viewedTracked) this.stopViewedTracking();
    }, { threshold: [0, 0.3] });
    if (!this.invitationTracked) this.viewedObserver.observe(summary);
    if (!this.viewedTracked) this.viewedObserver.observe(sampleEl);
  }

  private stopViewedTracking(): void {
    this.viewedObserver?.disconnect();
    this.viewedObserver = null;
  }

  private renderPreviewBody(anonymous: boolean, arm?: PreviewArm): { body: HTMLElement; sampleEl: HTMLElement } {
    const sampleEl = arm === 'illustrative' && this.props.renderControl
      ? this.props.renderControl() : this.props.renderSample();
    const badge = h('div', { className: 'pro-preview__badge' },
      h('span', { className: 'pro-preview__badge-sample' }, 'Sample'),
      this.renderDismissButton(),
    );
    const copy = h('p', { className: 'panel-locked-desc pro-preview__copy' },
      anonymous ? `${this.props.unlockCopy} Sign in to get started.` : this.props.unlockCopy);

    const cta = h('button', {
      type: 'button',
      className: 'panel-locked-cta pro-preview__cta',
      onclick: () => void this.onCtaClick(anonymous, arm),
    }, anonymous ? 'Sign In' : 'Upgrade to Pro') as HTMLButtonElement;
    cta.dataset.dashboardInteraction = anonymous ? 'signin' : 'upgrade';

    const body = h('div', { className: 'pro-preview__body' }, badge, sampleEl, copy, cta);
    return { body, sampleEl };
  }

  private renderDismissButton(): HTMLElement {
    return h('button', {
      type: 'button',
      className: 'pro-preview__dismiss',
      'aria-label': 'Dismiss Pro preview',
      title: 'Dismiss',
      onclick: () => {
        setPreviewDismissed(this.props.previewId, true);
        trackProPreviewDismissed(this.props.missionId, this.props.panelKey);
        this.render();
        this.element.querySelector<HTMLButtonElement>('.pro-preview__reopen')?.focus();
      },
    }, '×');
  }

  private renderReopenChip(): HTMLElement {
    // R8: dismissal persists, and only an explicit locked-feature interaction
    // reopens — this chip is that interaction.
    return h('button', {
      type: 'button',
      className: 'pro-preview__reopen',
      'aria-label': `Show Pro preview: ${this.props.unlockCopy}`,
      onclick: () => {
        setPreviewDismissed(this.props.previewId, false);
        this.suppressedViews.clear();
        this.render();
        const details = this.element.querySelector('details');
        if (details) details.open = true;
        details?.querySelector('summary')?.focus();
      },
    }, 'Pro preview');
  }

  private async onCtaClick(anonymous: boolean, arm?: PreviewArm): Promise<void> {
    if (anonymous) {
      trackProPreviewSignIn(this.props.missionId, this.props.panelKey);
      try {
        const module = await import('@/services/clerk');
        module.openSignIn();
      } catch {
        const { showCheckoutErrorToast } = await import('@/services/checkout-error-toast')
          .catch(() => ({ showCheckoutErrorToast: (m: string) => window.alert(m) }));
        showCheckoutErrorToast('Sign-in is temporarily unavailable. Please try again.');
      }
      return;
    }

    trackProPreviewCta(this.props.missionId, this.props.panelKey, arm);
    try {
      const { openUpgradePlans } = await import('@/services/upgrade-flow');
      await openUpgradePlans({
        missionId: this.props.missionId,
        panelKey: this.props.panelKey,
      });
    } catch {
      window.open('https://worldmonitor.app/pro', '_blank', 'noopener,noreferrer');
    }
  }
}
