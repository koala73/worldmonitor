/**
 * LatestBriefPanel — dashboard surface for the WorldMonitor Brief.
 *
 * Reads `/api/latest-brief` and renders one of three states:
 *
 *   - ready      → cover-card thumbnail + greeting + thread count +
 *                  "Read brief →" CTA that opens the signed magazine
 *                  URL in a new tab.
 *   - composing  → soft empty state. The composer hasn't produced
 *                  today's brief yet; the panel auto-refreshes on
 *                  the next user-visible interaction.
 *   - locked     → the PRO gate (ANONYMOUS or FREE_TIER) is
 *                  handled by the base Panel class via the
 *                  premium-locked-content pattern — the panel itself
 *                  is marked premium and the base draws the overlay.
 *
 * The signed URL is generated server-side in `api/latest-brief.ts`
 * so the token never lives in the client bundle. The panel only
 * displays + links to it.
 */

import { Panel } from './Panel';
import { getClerkToken, clearClerkTokenCache } from '@/services/clerk';
import { PanelGateReason, hasPremiumAccess, readClientEntitlementBelief } from '@/services/panel-gating';
import { getAuthState, subscribeAuthState, type AuthSession } from '@/services/auth-state';
import { getEntitlementState, onEntitlementChange } from '@/services/entitlements';
import { isDesktopRuntime } from '@/services/desktop-runtime';
import {
  classifyDenialResponse,
  isTransientDenial,
  reconcileSessionDenial,
  routeDenial,
  shouldSkipDoomedFetch,
  type PremiumDenialVerdict,
} from '@/services/premium-denial';
import { reportEntitlementDesync } from '@/services/entitlement-desync-telemetry';
import { trackBriefThreadOpen, trackSoftWallCta } from '@/services/analytics';
import {
  recordSoftWallAttribution,
  WM_LATEST_BRIEF_OPEN_TRIAL,
  type LatestBriefOpenTrialDetail,
} from '@/services/soft-wall';
import { h, rawHtml, replaceChildren, clearChildren, trustedHtml, type TrustedHtml } from '@/utils/dom-utils';

const WM_DIGEST_TRIAL_STARTED_EVENT = 'wm-digest-trial-started';
const TRIAL_GATE_RETRY_MS = 4_000;
const TRIAL_GATE_MAX_RETRIES = 2;

interface LatestBriefReady {
  status: 'ready';
  issueDate: string;
  dateLong: string;
  greeting: string;
  threadCount: number;
  /** Language of the brief the magazine link serves; "en" when no localized copy exists. */
  lang?: string;
  magazineUrl: string;
  trialEndsAt?: number;
}

interface LatestBriefComposing {
  status: 'composing';
  issueDate: string;
  trialEndsAt?: number;
}

type LatestBriefResponse = LatestBriefReady | LatestBriefComposing;

/**
 * Typed access-failure surface. Lets the refresh loop branch on the
 * specific condition (sign-in / upgrade / server-side desync) instead
 * of collapsing every denial into one render.
 */
class BriefAccessError extends Error {
  readonly code: PremiumDenialVerdict;
  constructor(code: PremiumDenialVerdict) {
    super(code);
    this.code = code;
    this.name = 'BriefAccessError';
  }
}

const LATEST_BRIEF_ENDPOINT = '/api/latest-brief';

const WM_LOGO_SVG: TrustedHtml = trustedHtml(
  (
    '<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2" '
    + 'stroke-linecap="round" aria-hidden="true">'
    + '<circle cx="32" cy="32" r="28"/>'
    + '<ellipse cx="32" cy="32" rx="5" ry="28"/>'
    + '<ellipse cx="32" cy="32" rx="14" ry="28"/>'
    + '<ellipse cx="32" cy="32" rx="22" ry="28"/>'
    + '<ellipse cx="32" cy="32" rx="28" ry="5"/>'
    + '<ellipse cx="32" cy="32" rx="28" ry="14"/>'
    + '<path d="M 6 32 L 20 32 L 24 24 L 30 40 L 36 22 L 42 38 L 46 32 L 56 32" stroke-width="2.4"/>'
    + '<circle cx="57" cy="32" r="1.8" fill="currentColor" stroke="none"/>'
    + '</svg>'
  ),
  'Static WorldMonitor logo SVG defined in source',
);

// Composing-state poll interval. 60s balances "responsive when the
// composer finishes between digest ticks" against "don't hammer
// Upstash with 401-path checks from backgrounded tabs".
const COMPOSING_POLL_MS = 60_000;

/**
 * Consecutive transient denials to auto-retry before giving up.
 *
 * Panel.showError backs off 15s, 30s, 60s, 120s, then 180s per attempt, so 8
 * attempts is roughly 16 minutes of grace — deliberately longer than the ~15
 * minute entitlement-cache poison window observed in #5600, so a real desync
 * resolves itself while a permanent one still terminates.
 */
const MAX_TRANSIENT_DENIALS = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

function formatTrialDaysRemaining(endsAt: number, now = Date.now()): string {
  const remainingMs = Math.max(0, endsAt - now);
  const days = Math.ceil(remainingMs / DAY_MS);
  if (days <= 1) return '7-day Pro trial · Last day';
  return `7-day Pro trial · ${days} days left`;
}

export class LatestBriefPanel extends Panel {
  private refreshing = false;
  private refreshQueued = false;
  private inflightAbort: AbortController | null = null;
  private composingPollId: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeAuth: (() => void) | null = null;
  private unsubscribeEntitlement: (() => void) | null = null;
  private onVisibility: (() => void) | null = null;
  private onTrialStarted: EventListener | null = null;
  private trialUserId: string | null = null;
  private trialEndsAt: number | null = null;
  private pendingExpiryResolutionUserId: string | null = null;
  private trialExpiryTimerId: ReturnType<typeof setTimeout> | null = null;
  private gateEvalSeq = 0;
  private lastFreeGateAction: (() => void) | null = null;
  private panelDestroyed = false;
  /**
   * Bounded re-check of the free-tier trial gate after a transient lookup
   * failure (timeout / Convex error), so an active-trial user is not left on
   * the upgrade CTA until they happen to switch tabs.
   */
  private trialGateRetryTimerId: ReturnType<typeof setTimeout> | null = null;
  /** Last Clerk user-id seen. Used to detect sign-in / sign-out transitions. */
  private lastUserId: string | null = null;
  /**
   * Consecutive transient denials. Reset on any successful load and on every
   * auth-id transition, so the budget is per-desync-episode rather than
   * per-session.
   */
  private transientDenials = 0;
  /**
   * The last refresh ended on a transient denial (retry armed, or budget
   * spent). While set, the next auth-state or entitlement notification re-runs
   * refresh() at once instead of waiting out the backoff — a Clerk session
   * refresh or a fresh entitlement snapshot is exactly the event that resolves
   * the denial (SM-138). One-shot per denial, and ignored while a refresh is in
   * flight; see recheckOnAccessSignal. Cleared by any non-transient outcome.
   */
  private awaitingAccessSignal = false;

  constructor() {
    super({
      id: 'latest-brief',
      title: 'Latest Brief',
      infoTooltip:
        "Your personalised daily editorial magazine. One brief per day, assembled from the news-intelligence layer and delivered via email, Telegram, Slack, and here.",
      // premium: 'locked' marks this as PRO-gated. The base Panel
      // handles the ANONYMOUS + FREE_TIER overlay via
      // panel-gating.ts's getPanelGateReason. No story content,
      // headline, or greeting leaks through DOM attributes on the
      // locked state — the base renders a generic "Upgrade to Pro"
      // card without touching our `content` element.
      premium: 'locked',
    });

    this.renderLoading();
    this.lastUserId = getAuthState().user?.id ?? null;
    // Refresh on ANY auth-id transition:
    //   null → id      : sign-in, load brief
    //   idA → idB      : account switch, load new user's brief
    //   id → null      : sign-out, abort + render sign-in CTA
    //                    (hasPremiumAccess may still be true via
    //                    desktop/tester key, so the layout-level
    //                    updatePanelGating won't re-lock us — we
    //                    must clear state ourselves)
    this.unsubscribeAuth = subscribeAuthState((state) => {
      const nextId = state.user?.id ?? null;
      if (nextId === this.lastUserId) {
        // Same account, new session state (token refresh, wake from sleep).
        if (nextId) this.recheckOnAccessSignal();
        return;
      }
      this.lastUserId = nextId;
      this.clearTrialState();
      this.lastFreeGateAction = null;
      this.gateEvalSeq += 1;
      this.awaitingAccessSignal = false;
      this.inflightAbort?.abort();
      this.inflightAbort = null;
      this.clearComposingPoll();
      // New account, new retry budget — the previous user's desync says
      // nothing about this one's entitlement.
      this.transientDenials = 0;
      // The Clerk token cache is keyed by time, not user. On every
      // id transition we MUST drop it so the next fetch reflects
      // the new session. Without this, /api/latest-brief derives
      // userId from the stale token's sub claim and paints the
      // previous user's brief in the new session for up to 50s.
      clearClerkTokenCache();
      // Referral cache is self-invalidating: src/services/referral.ts
      // subscribes to auth-state at module load and drops its cache on
      // any id transition. No explicit call needed from the panel.
      if (nextId) {
        // Clear any previous account's rendered brief immediately on direct
        // account switch (A -> B) before gating or refresh settles.
        if (!this.isLocked) {
          this.renderLoading();
        }
        void this.refresh();
      } else {
        // Sign-out. Don't leave the previous user's content on
        // screen even when premium keys keep the panel unlocked.
        this.renderSignInRequired();
      }
    });
    // A fresh entitlement snapshot can resolve an outstanding transient
    // denial (see awaitingAccessSignal); otherwise it is not our signal —
    // panel-layout's gating owns lock/unlock on entitlement changes.
    this.unsubscribeEntitlement = onEntitlementChange(() => {
      this.recheckOnAccessSignal();
    });
    // visibilitychange drives a refresh when the user returns to
    // the tab. Addresses the "composing → stays composing forever"
    // case where the composer completed while the tab was hidden.
    this.onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      if (this.isLocked && this.lastFreeGateAction && !isDesktopRuntime()) {
        this.evaluateFreeTierTrialGate(this.lastFreeGateAction);
        return;
      }
      void this.refresh();
    };
    document.addEventListener('visibilitychange', this.onVisibility);
    this.onTrialStarted = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: unknown; endsAt?: unknown }>).detail;
      const activeUserId = getAuthState().user?.id ?? null;
      if (
        !activeUserId ||
        detail?.userId !== activeUserId ||
        typeof detail.endsAt !== 'number' ||
        detail.endsAt <= Date.now()
      ) {
        return;
      }
      this.setActiveTrial(activeUserId, detail.endsAt);
      this.gateEvalSeq += 1;
      if (this.isLocked) {
        super.unlockPanel();
      }
      this.renderLoading();
      void this.refresh();
    };
    window.addEventListener(WM_DIGEST_TRIAL_STARTED_EVENT, this.onTrialStarted);
    void this.refresh();
  }

  private clearTrialExpiryTimer(): void {
    if (this.trialExpiryTimerId !== null) {
      clearTimeout(this.trialExpiryTimerId);
      this.trialExpiryTimerId = null;
    }
  }

  private clearTrialState(clearPendingExpiry = true): void {
    this.trialUserId = null;
    this.trialEndsAt = null;
    if (clearPendingExpiry) {
      this.pendingExpiryResolutionUserId = null;
    }
    this.clearTrialExpiryTimer();
  }

  private setActiveTrial(userId: string, endsAt: number): void {
    this.trialUserId = userId;
    this.trialEndsAt = endsAt;
    this.pendingExpiryResolutionUserId = null;
    this.clearTrialExpiryTimer();
    const delayMs = Math.min(Math.max(0, endsAt - Date.now()) + 1_000, 2_147_483_647);
    this.trialExpiryTimerId = setTimeout(() => {
      this.trialExpiryTimerId = null;
      if (!this.panelDestroyed) {
        void this.refresh();
      }
    }, delayMs);
  }

  private hasActiveDigestTrial(userId: string | null = getAuthState().user?.id ?? null): boolean {
    return (
      userId !== null &&
      this.trialUserId === userId &&
      this.trialEndsAt !== null &&
      this.trialEndsAt > Date.now()
    );
  }

  private hasBriefAccess(authState: AuthSession): boolean {
    return hasPremiumAccess(authState) || this.hasActiveDigestTrial(authState.user?.id ?? null);
  }

  /**
   * Called by the dashboard when the panel first mounts or is
   * revisited. A refresh while one is already in flight queues a
   * single follow-up pass instead of being silently dropped — the
   * user-facing state always reflects the most recent intent
   * (e.g. retry after error, fresh fetch after a visibility change).
   *
   * Entitlement is checked THREE times to close the downgrade-
   * mid-fetch leak: before starting, on AbortController signal, and
   * again after the response resolves. All three are required — a
   * user can sign out between any two of them.
   */
  public async refresh(): Promise<void> {
    if (this.refreshing) {
      this.refreshQueued = true;
      return;
    }
    if (!this.element.isConnected) {
      this.runWhenConnected(() => { void this.refresh(); });
      return;
    }
    this.clearComposingPoll();
    // Check #1: gate before starting.
    const authState = getAuthState();
    const currentUserId = authState.user?.id ?? null;
    const trialJustExpired =
      this.trialEndsAt !== null &&
      this.trialUserId === currentUserId &&
      this.trialEndsAt <= Date.now() &&
      !hasPremiumAccess(authState);
    if (trialJustExpired) {
      if (this.lastFreeGateAction) {
        this.clearTrialState();
        super.showGatedCta(PanelGateReason.FREE_TIER, this.lastFreeGateAction);
        return;
      }
      this.clearTrialState(false);
      this.pendingExpiryResolutionUserId = currentUserId;
      // Fall through to the canonical pre-fetch affirmative-denial / server denial path.
    }
    const resolvingExpiredTrial =
      currentUserId !== null &&
      this.pendingExpiryResolutionUserId === currentUserId &&
      !hasPremiumAccess(authState);
    if (this.isLocked || (!resolvingExpiredTrial && !this.hasBriefAccess(authState))) return;
    // Per-user endpoint needs a Clerk userId. Desktop API key +
    // browser tester keys satisfy hasPremiumAccess but don't bind
    // to a Clerk user, so there's nothing to fetch.
    const requestUserId = authState.user?.id ?? null;
    if (!requestUserId) {
      this.renderSignInRequired();
      return;
    }
    // Client-side entitlement is NOT authoritative. /api/latest-brief
    // does its own server-side entitlement check against the Clerk
    // JWT — that IS the source of truth. We only use the client
    // snapshot for AFFIRMATIVE DENIAL: skip the doomed fetch when
    // we KNOW the user is free. If the snapshot is missing, stale,
    // or the Convex subscription failed to establish, we fall
    // through and let the server decide, and fetchLatest classifies
    // its denial (via BriefAccessError).
    //
    // "KNOW the user is free" means a snapshot arrived AND no signal
    // contradicts it — a snapshot that says free while the Clerk
    // session claims the Pro role is a contradiction, not knowledge,
    // so we let the server break the tie rather than paint an upsell
    // over it (#5608).
    //
    // Consequence: an API-key-only user with a free Clerk account
    // will fire one doomed fetch per refresh and see the upgrade
    // CTA a beat later than they would with a client-side gate.
    // Accepted — the alternative (trusting the client snapshot as
    // a gate) locked legitimate Pro users out whenever the Convex
    // entitlement subscription was skipped or failed, which is a
    // worse failure mode.
    if (
      !this.hasActiveDigestTrial() &&
      shouldSkipDoomedFetch(getEntitlementState() !== null, readClientEntitlementBelief(authState))
    ) {
      this.pendingExpiryResolutionUserId = null;
      this.renderUpgradeRequired();
      return;
    }
    this.refreshing = true;
    const controller = new AbortController();
    this.inflightAbort = controller;
    try {
      const data = await this.fetchLatest(controller.signal);
      // Check #3 (post-response): verify we're still on the SAME
      // user AND still unlocked. A Clerk account switch during the
      // await (A→B) would otherwise paint user A's brief into user
      // B's session because getClerkToken caches for up to 50s
      // across account changes.
      if (this.isLocked || (!resolvingExpiredTrial && !this.hasBriefAccess(getAuthState()))) return;
      if ((getAuthState().user?.id ?? null) !== requestUserId) return;
      this.pendingExpiryResolutionUserId = null;
      if (typeof data.trialEndsAt === 'number' && data.trialEndsAt > Date.now()) {
        this.setActiveTrial(requestUserId, data.trialEndsAt);
      }
      // We have data — retire any auto-retry countdown a previous transient
      // denial (entitlement_desync / access_denied) left armed, and refund the
      // retry budget so a later, unrelated desync gets its own full grace.
      this.clearErrorState();
      this.transientDenials = 0;
      this.awaitingAccessSignal = false;
      if (data.status === 'ready') {
        this.renderReady(data);
      } else {
        this.renderComposing(data);
      }
    } catch (err) {
      // AbortError comes from showGatedCta's abort() → render nothing.
      if ((err as { name?: string } | null)?.name === 'AbortError') return;
      if (this.isLocked || (!resolvingExpiredTrial && !this.hasBriefAccess(getAuthState()))) return;
      if ((getAuthState().user?.id ?? null) !== requestUserId) return;
      // Terminal access errors render a CTA — retrying can't flip a
      // missing session or a genuinely free plan. Transient ones fall
      // through to showError(), which retries on the panel's backoff.
      if (err instanceof BriefAccessError) {
        const transient = isTransientDenial(err.code);
        if (transient) this.transientDenials += 1;
        this.awaitingAccessSignal = transient;
        // routeDenial owns the truth table (see premium-denial.ts) so the
        // transient-vs-upsell decision is unit-tested rather than asserted by
        // a source-level regex — this branch is exactly where #5608 lived.
        switch (routeDenial(err.code, this.transientDenials, MAX_TRANSIENT_DENIALS)) {
          case 'sign_in':
            this.pendingExpiryResolutionUserId = null;
            this.renderSignInRequired();
            return;
          case 'upgrade':
            this.clearTrialState();
            this.renderUpgradeRequired();
            return;
          case 'give_up':
            // Auto-retry has had longer than the #5600 poison window to
            // resolve and hasn't. An endless "verifying…" spinner is its own
            // kind of lie, and a permanently-contradicted client belief (a
            // stale Pro role on a free account) would spin here forever.
            this.pendingExpiryResolutionUserId = null;
            this.renderDesyncExhausted();
            return;
          default:
            this.showError(
              err.code === 'entitlement_desync'
                ? 'Verifying your Pro access — your brief will appear shortly.'
                : err.code === 'session_desync'
                  ? 'Reconnecting to your account — your brief will appear shortly.'
                  : 'Brief service unavailable — retrying shortly.',
              () => { void this.refresh(); },
            );
            return;
        }
      }
      const message = err instanceof Error ? err.message : 'Brief unavailable — try again shortly.';
      this.showError(message, () => { void this.refresh(); });
    } finally {
      this.refreshing = false;
      this.inflightAbort = null;
      if (this.refreshQueued) {
        this.refreshQueued = false;
        void this.refresh();
      }
    }
  }

  /**
   * Re-run refresh() for an outstanding transient denial when an auth or
   * entitlement notification arrives.
   *
   * Ignored while a refresh is in flight: minting the bearer can itself make
   * Clerk notify listeners, and queueing a follow-up from that notification
   * would re-fire on every 401 with no backoff — a loop that outlives the retry
   * budget. One-shot: the flag is consumed here and set again only by the next
   * transient denial, so each denial earns at most one early re-check.
   */
  private recheckOnAccessSignal(): void {
    if (!this.awaitingAccessSignal || this.refreshing) return;
    this.awaitingAccessSignal = false;
    void this.refresh();
  }

  /**
   * Override to abort any in-flight fetch so the response can't
   * overwrite the locked CTA after it's painted. Check #2 in the
   * three-gate sequence above.
   */
  public override showGatedCta(reason: PanelGateReason, onAction: () => void): void {
    const seq = ++this.gateEvalSeq;
    // If this signed-in free user already has an active 7-day Pro Daily Brief
    // trial, keep LatestBriefPanel unlocked so they can read their brief on web.
    if (reason === PanelGateReason.FREE_TIER && this.hasActiveDigestTrial()) {
      this.lastFreeGateAction = onAction;
      if (this.isLocked) {
        super.unlockPanel();
        this.renderLoading();
        void this.refresh();
      }
      return;
    }

    this.inflightAbort?.abort();
    this.inflightAbort = null;
    this.clearComposingPoll();
    this.clearTrialState();
    this.lastFreeGateAction = reason === PanelGateReason.FREE_TIER ? onAction : null;
    super.showGatedCta(reason, onAction);

    if (isDesktopRuntime()) return;

    if (reason === PanelGateReason.ANONYMOUS) {
      this.applyTrialGatedCopy({
        mode: 'anonymous',
        desc: 'Get a personalised daily intelligence brief — start your free 7-day Pro trial, no card required.',
        primaryLabel: 'Sign up free for 7-day Daily Brief',
        secondaryLabel: 'Or sign in to an existing account',
        onPrimary: () => {
          recordSoftWallAttribution('latest-brief-trial');
          trackSoftWallCta('latest-brief-trial');
          void import('./soft-wall-auth').then(({ openSoftWallClerkAuth }) => {
            void openSoftWallClerkAuth(true);
          });
        },
        onSecondary: onAction,
      });
      return;
    }

    if (reason === PanelGateReason.FREE_TIER) {
      this.evaluateFreeTierTrialGate(onAction, seq);
    }
  }

  private clearTrialGateRetry(): void {
    if (this.trialGateRetryTimerId !== null) {
      clearTimeout(this.trialGateRetryTimerId);
      this.trialGateRetryTimerId = null;
    }
  }

  private evaluateFreeTierTrialGate(
    onAction: () => void,
    seq = ++this.gateEvalSeq,
    attempt = 0,
  ): void {
    this.clearTrialGateRetry();
    const userId = getAuthState().user?.id ?? null;
    if (!userId) return;
    void import('@/services/signup-lifecycle')
      .then(async ({ loadDigestTrialNotice, checkDigestTrialOfferState }) => {
        const [notice, offerState] = await Promise.all([
          loadDigestTrialNotice(userId).catch(() => null),
          checkDigestTrialOfferState(userId).catch(() => 'unavailable' as const),
        ]);
        if (
          this.panelDestroyed ||
          seq !== this.gateEvalSeq ||
          (getAuthState().user?.id ?? null) !== userId
        ) {
          return;
        }
        if (notice?.state === 'active' && notice.endsAt > Date.now()) {
          this.setActiveTrial(userId, notice.endsAt);
          super.unlockPanel();
          this.renderLoading();
          void this.refresh();
          return;
        }
        // Both lookups read the same Convex trial status. 'unavailable' means
        // that read timed out or failed, so a null notice says nothing about
        // whether a trial is active: retry a bounded number of times instead
        // of leaving an active-trial user on the upgrade CTA.
        if (
          offerState === 'unavailable' &&
          attempt < TRIAL_GATE_MAX_RETRIES &&
          this.isLocked
        ) {
          this.trialGateRetryTimerId = setTimeout(() => {
            this.trialGateRetryTimerId = null;
            if (this.panelDestroyed || seq !== this.gateEvalSeq || !this.isLocked) return;
            this.evaluateFreeTierTrialGate(onAction, seq, attempt + 1);
          }, TRIAL_GATE_RETRY_MS);
          return;
        }
        if (offerState !== 'eligible' || !this.isLocked) return;
        this.applyTrialGatedCopy({
          mode: 'free',
          desc: 'Start a free 7-day Pro Daily Brief trial tailored to your followed beats & countries. No card required — stops cleanly after day 7.',
          primaryLabel: 'Start 7-day Pro Daily Brief (Free)',
          secondaryLabel: 'Or upgrade to full Pro',
          onPrimary: () => {
            trackSoftWallCta('latest-brief-trial');
            if (typeof window !== 'undefined') {
              const detail: LatestBriefOpenTrialDetail = { userId };
              window.dispatchEvent(
                new CustomEvent<LatestBriefOpenTrialDetail>(WM_LATEST_BRIEF_OPEN_TRIAL, { detail }),
              );
            }
          },
          onSecondary: onAction,
        });
      })
      .catch(() => {
        // Fail closed: keep default locked upgrade CTA; visibilitychange retries.
      });
  }

  private applyTrialGatedCopy(options: {
    mode: 'anonymous' | 'free';
    desc: string;
    primaryLabel: string;
    secondaryLabel: string;
    onPrimary: () => void;
    onSecondary: () => void;
  }): void {
    const stateEl = this.content.querySelector<HTMLElement>('.panel-locked-state');
    if (!stateEl) return;
    const descEl = stateEl.querySelector<HTMLElement>('.panel-locked-desc');
    if (descEl) descEl.textContent = options.desc;

    const oldCta = stateEl.querySelector<HTMLButtonElement>('.panel-locked-cta');
    const primaryBtn = h('button', { type: 'button', className: 'panel-locked-cta' }, options.primaryLabel);
    primaryBtn.dataset.latestBriefTrialCta = options.mode;
    primaryBtn.addEventListener('click', options.onPrimary);
    if (oldCta) {
      oldCta.replaceWith(primaryBtn);
    } else {
      stateEl.appendChild(primaryBtn);
    }

    stateEl.querySelector('.latest-brief-secondary-cta')?.remove();
    const secondaryBtn = h(
      'button',
      { type: 'button', className: 'latest-brief-secondary-cta' },
      options.secondaryLabel,
    );
    secondaryBtn.dataset.latestBriefUpgradeFallback = options.mode;
    secondaryBtn.addEventListener('click', options.onSecondary);
    stateEl.appendChild(secondaryBtn);
  }

  /**
   * Override to catch the unlock transition. `updatePanelGating`
   * calls this when a user upgrades (free/anon → PRO). The base
   * clears locked content but leaves us empty — without this
   * override the panel stays blank until page reload. Trigger a
   * fresh fetch on transition.
   */
  public override unlockPanel(): void {
    const wasLocked = this.isLocked;
    super.unlockPanel();
    if (wasLocked) {
      this.renderLoading();
      void this.refresh();
    }
  }

  private async fetchLatest(signal: AbortSignal): Promise<LatestBriefResponse> {
    // /api/latest-brief is user-scoped and Bearer-only. premiumFetch
    // short-circuits on desktop WORLDMONITOR_API_KEY / tester keys
    // and never sends Clerk, producing a 401 we can't recover from.
    // Always mint a fresh Bearer here — the refresh() pre-check
    // guaranteed authState.user exists.
    const token = await getClerkToken();
    if (!token) {
      // Clerk token evicted between the pre-check and now (logout,
      // cache expiry + Clerk session gone). Surface as sign-in.
      throw new Error('Sign in to view your brief.');
    }
    const res = await fetch(LATEST_BRIEF_ENDPOINT, {
      signal,
      headers: { Authorization: `Bearer ${token}` },
    });
    // 401/403 are classified rather than assumed. `/api/latest-brief`
    // returns 403 for BOTH a free plan (`pro_required`) and a rejected
    // origin (`Origin not allowed`), and a `pro_required` the client's own
    // entitlement state contradicts is a server-side desync — rendering
    // any of those as "Upgrade to Pro" tells a paying user to buy the
    // plan they already bought (#5608).
    // classifyDenialResponse reads the body ONLY on a denial status, so
    // res.json() below still has an unconsumed stream on the success path.
    // A 401 while the client still holds a session is a token-refresh race,
    // not a sign-out (SM-138): reconcileSessionDenial makes it transient. A
    // signed-out user never reaches this fetch — refresh() renders the sign-in
    // CTA before minting a token.
    const classified = await classifyDenialResponse(res, readClientEntitlementBelief(getAuthState()));
    const verdict = classified === null
      ? null
      : reconcileSessionDenial(classified, getAuthState().user !== null);
    if (verdict !== null) {
      // Reading the body is awaited, so a gate-lock or account-switch abort
      // can land mid-parse — where readDenialErrorCode swallows it. Without
      // this, that abort would surface as a denial render instead of the
      // no-op the abort was asking for.
      if (signal.aborted) throw new DOMException('aborted while reading denial body', 'AbortError');
      if (verdict === 'entitlement_desync') reportEntitlementDesync('latest-brief');
      // The bearer we sent was refused. getClerkToken caches for up to 50s, so
      // without this the retry would resend the same rejected token.
      if (verdict === 'session_desync') clearClerkTokenCache();
      throw new BriefAccessError(verdict);
    }
    if (!res.ok) {
      throw new Error(`Brief service unavailable (${res.status})`);
    }
    const body = (await res.json()) as LatestBriefResponse;
    if (!body || (body.status !== 'ready' && body.status !== 'composing')) {
      throw new Error('Unexpected response from brief service');
    }
    return body;
  }

  private renderLoading(): void {
    clearChildren(this.content);
    this.content.appendChild(
      h('div', { className: 'latest-brief-empty' },
        h('div', { className: 'latest-brief-empty-title' }, 'Loading your brief…'),
      ),
    );
  }

  /**
   * Desktop / tester-key auth can satisfy hasPremiumAccess without a
   * Clerk userId. /api/latest-brief is user-scoped, so there's
   * nothing to fetch. Render a specific CTA rather than pretending
   * this is an error state.
   */
  private renderSignInRequired(): void {
    const logo = h('div', { className: 'latest-brief-logo' });
    logo.appendChild(rawHtml(WM_LOGO_SVG));
    this.setContentNodes(
      h('div', { className: 'latest-brief-card latest-brief-card--composing' },
        logo,
        h('div', { className: 'latest-brief-empty-title' }, 'Sign in to view your brief.'),
        h('div', { className: 'latest-brief-empty-body' },
          'Your personalised brief is tied to your WorldMonitor account. Sign in to see today\u2019s issue.',
        ),
      ),
    );
  }

  /**
   * Free Clerk account, confirmed by BOTH the client snapshot and the
   * server (or asserted by the server while the client has no opinion).
   * Render an upgrade CTA instead of retrying — the user needs a plan
   * change, not a fresh fetch. A 403 the client's own entitlement state
   * contradicts does NOT land here; see classifyPremiumDenial (#5608).
   */
  private renderUpgradeRequired(): void {
    const logo = h('div', { className: 'latest-brief-logo' });
    logo.appendChild(rawHtml(WM_LOGO_SVG));
    this.setContentNodes(
      h('div', { className: 'latest-brief-card latest-brief-card--composing' },
        logo,
        h('div', { className: 'latest-brief-empty-title' }, 'Pro required.'),
        h('div', { className: 'latest-brief-empty-body' },
          'The WorldMonitor Brief is included with the Pro plan. Upgrade to unlock today\u2019s issue.',
        ),
      ),
    );
  }

  /**
   * Auto-retry spent its budget and the server still denies us while the
   * client's own entitlement state says otherwise. Deliberately NOT an upsell
   * — we have no evidence the user needs to buy anything, which is the whole
   * point of #5608 — and deliberately no armed retry, so the panel stops
   * polling. Returning to the tab re-runs refresh() via visibilitychange, and
   * the next auth-state or entitlement change re-runs it too.
   */
  private renderDesyncExhausted(): void {
    // setContentNodes below handles clearErrorState and the content replace.
    const logo = h('div', { className: 'latest-brief-logo' });
    logo.appendChild(rawHtml(WM_LOGO_SVG));
    this.setContentNodes(
      h('div', { className: 'latest-brief-card latest-brief-card--composing' },
        logo,
        h('div', { className: 'latest-brief-empty-title' }, 'We couldn’t confirm your plan.'),
        h('div', { className: 'latest-brief-empty-body' },
          'Your account looks active here, but the brief service still can’t verify it. '
          + 'Reload the page — if this keeps happening, contact support and we’ll sort it out.',
        ),
      ),
    );
  }

  private scheduleComposingPoll(): void {
    this.clearComposingPoll();
    this.composingPollId = setTimeout(() => {
      this.composingPollId = null;
      void this.refresh();
    }, COMPOSING_POLL_MS);
  }

  private clearComposingPoll(): void {
    if (this.composingPollId !== null) {
      clearTimeout(this.composingPollId);
      this.composingPollId = null;
    }
  }

  private renderComposing(data: LatestBriefComposing): void {
    // setContentNodes below replaces all content — no manual clear needed.
    // While we're stuck on composing, re-poll every minute so the
    // panel transitions to ready on the next cron tick without
    // requiring a full page reload.
    this.scheduleComposingPoll();
    // h()'s applyProps has no special-case for innerHTML — passing
    // it as a prop sets a literal DOM attribute named "innerHTML"
    // rather than parsing HTML. Use rawHtml() which returns a
    // DocumentFragment.
    const logoDiv = h('div', { className: 'latest-brief-logo' });
    logoDiv.appendChild(rawHtml(WM_LOGO_SVG));
    const trialEndsAt = data.trialEndsAt ?? (this.hasActiveDigestTrial() ? this.trialEndsAt : null);
    const bodyText = trialEndsAt !== null
      ? 'Your 7-day Pro Daily Brief trial is active. Your first morning issue is being composed and will appear here and in your email.'
      : `The editorial team at WorldMonitor is writing your ${data.issueDate} brief. Check back in a moment.`;
    const nodes: HTMLElement[] = [logoDiv];
    if (trialEndsAt !== null) {
      nodes.push(h('div', { className: 'latest-brief-trial-badge' }, formatTrialDaysRemaining(trialEndsAt)));
    }
    nodes.push(
      h('div', { className: 'latest-brief-empty-title' }, 'Your brief is composing.'),
      h('div', { className: 'latest-brief-empty-body' }, bodyText),
    );
    this.setContentNodes(
      h('div', { className: 'latest-brief-card latest-brief-card--composing' }, ...nodes),
    );
  }

  private renderReady(data: LatestBriefReady): void {
    const threadLabel = data.threadCount === 1 ? '1 thread' : `${data.threadCount} threads`;

    const coverLogo = h('div', { className: 'latest-brief-cover-logo' });
    coverLogo.appendChild(rawHtml(WM_LOGO_SVG));

    const coverCard = h('a', {
      className: 'latest-brief-card latest-brief-card--ready',
      href: data.magazineUrl,
      target: '_blank',
      rel: 'noopener noreferrer',
      'aria-label': `Open today's brief — ${threadLabel}`,
      // U11 telemetry: dashboard → magazine pull-through. The cover
      // card is the panel's only click site; the per-story `country` /
      // `severity` properties are only meaningful inside the magazine
      // (which has its own per-story tracker), so the dashboard event
      // carries nulls for those and `source: 'dashboard'`.
      onclick: () => {
        try {
          trackBriefThreadOpen({
            country: null,
            followed: false,
            severity: null,
            source: 'dashboard',
          });
        } catch {
          // Analytics outage must NOT break the click — the anchor
          // navigates regardless of this handler.
        }
      },
    },
      h('div', { className: 'latest-brief-cover' },
        coverLogo,
        h('div', { className: 'latest-brief-cover-issue' }, data.dateLong),
        h('div', { className: 'latest-brief-cover-title' }, 'WorldMonitor'),
        h('div', { className: 'latest-brief-cover-title' }, 'Brief.'),
        h('div', { className: 'latest-brief-cover-kicker' }, threadLabel),
        ...((data.trialEndsAt ?? (this.hasActiveDigestTrial() ? this.trialEndsAt : null)) !== null
          ? [h(
              'div',
              { className: 'latest-brief-trial-badge latest-brief-trial-badge--cover' },
              formatTrialDaysRemaining((data.trialEndsAt ?? this.trialEndsAt)!),
            )]
          : []),
      ),
      h('div', { className: 'latest-brief-meta' },
        h('div', { className: 'latest-brief-greeting' }, data.greeting),
        h('div', { className: 'latest-brief-cta' }, 'Read brief →'),
      ),
    );

    // Share button: referral plumbing is server-side (GET /api/referral/me).
    // Keep the button in the DOM even before the profile resolves so
    // the layout doesn't jump; disable-and-enable once the fetch lands.
    const shareBtn = h('button', {
      type: 'button',
      className: 'latest-brief-share',
      'aria-label': 'Share WorldMonitor — copies a referral link',
      disabled: true,
    }, 'Share ↗');
    const shareStatus = h('span', {
      className: 'latest-brief-share-status',
      'aria-live': 'polite',
    }, '');
    const shareRow = h(
      'div',
      { className: 'latest-brief-share-row' },
      shareBtn,
      shareStatus,
    );

    replaceChildren(this.content, coverCard, shareRow);

    // Lazy-load the referral module so the share wiring doesn't pull
    // into every dashboard bundle the panel lives in.
    void (async () => {
      try {
        const mod = await import('@/services/referral');
        const profile = await mod.getReferralProfile();
        if (!profile) {
          shareRow.remove();
          return;
        }
        (shareBtn as HTMLButtonElement).disabled = false;
        // No invite/conversion count rendered. Attribution flows
        // through Dodopayments metadata (not registrations.referredBy)
        // today, so counting from one store would mislead. Metrics
        // will reappear once the two paths are unified.
        shareBtn.addEventListener('click', async () => {
          const originalLabel = shareBtn.textContent ?? 'Share ↗';
          (shareBtn as HTMLButtonElement).disabled = true;
          try {
            const result = await mod.shareReferral(profile);
            if (result === 'shared') {
              shareStatus.textContent = 'Thanks for sharing';
            } else if (result === 'copied') {
              shareStatus.textContent = 'Link copied';
            } else if (result === 'error') {
              shareStatus.textContent = 'Share unavailable';
            }
          } finally {
            (shareBtn as HTMLButtonElement).disabled = false;
            shareBtn.textContent = originalLabel;
          }
        });
      } catch {
        // Lazy-import failure is non-fatal — just hide the row.
        shareRow.remove();
      }
    })();
  }

  public override destroy(): void {
    this.panelDestroyed = true;
    this.gateEvalSeq += 1;
    this.clearTrialGateRetry();
    this.clearComposingPoll();
    this.clearTrialState();
    this.inflightAbort?.abort();
    this.inflightAbort = null;
    if (this.onVisibility) {
      document.removeEventListener('visibilitychange', this.onVisibility);
      this.onVisibility = null;
    }
    if (this.onTrialStarted) {
      window.removeEventListener(WM_DIGEST_TRIAL_STARTED_EVENT, this.onTrialStarted);
      this.onTrialStarted = null;
    }
    this.unsubscribeAuth?.();
    this.unsubscribeAuth = null;
    this.unsubscribeEntitlement?.();
    this.unsubscribeEntitlement = null;
    super.destroy();
  }
}
