import { getAuthState, type AuthSession } from '@/services/auth-state';
import { onEntitlementChange } from '@/services/entitlements';
import { trackSoftWallSignup } from '@/services/analytics';
import type { FollowMutationResult } from '@/services/followed-countries';
import type { FollowBeatResult } from '@/services/followed-beats';
import { normalizeBeatId, type BeatId } from '../../shared/beats';
import {
  claimPendingCountryFollow,
  consumePendingBeatFollow,
  consumePendingCountryFollow,
  consumeSoftWallAttribution,
  getBeatForPanel,
  isSoftWallOnCooldown,
  markWorkspaceSavePromptShown,
  peekPendingBeatFollow,
  peekPendingCountryFollow,
  recordAnonymousWorkspaceCustomization,
  recordBeatPanelViewed,
  WM_BEAT_SOFT_WALL_OPEN_TRIAL,
  WM_LATEST_BRIEF_OPEN_TRIAL,
  type BeatSoftWallOpenTrialDetail,
  type LatestBriefOpenTrialDetail,
  type PendingBeatFollowIntent,
  type PendingCountryFollowIntent,
} from '@/services/soft-wall';
import {
  registerPanelBeatSoftWallFactory,
  unregisterPanelBeatSoftWallFactory,
  type PanelBeatSoftWallFactory,
  type PanelBeatSoftWallHandle,
} from '@/components/panel-beat-soft-wall-registry';
import {
  dismissWorkspaceSavePill,
  isWorkspaceSavePillPresent,
  mountWorkspaceSavePill,
} from '@/components/WorkspaceSavePill';
import {
  dismissFollowConfirmToast,
  dismissWorkspaceSaveRetryToast,
  showBeatFollowConfirmToast,
  showFollowConfirmToast,
  showFollowRetryToast,
  showWorkspaceSaveRetryToast,
} from '@/components/FollowConfirmToast';
import { openSoftWallClerkAuth } from '@/components/soft-wall-auth';
import { isModalOpen } from '@/utils/open-modal';
import { showToast } from '@/utils';
import { CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT } from '@/utils/cloud-prefs-events';
import type { CloudPrefsSignInTerminalDetail } from '@/utils/cloud-prefs-sync';

export interface CloudPrefsSyncModule {
  isCloudSyncEnabled(): boolean;
  syncNow(): Promise<void>;
  getSyncState(): string;
}

export interface SoftWallControllerDeps {
  isDestroyed: () => boolean;
  isDesktopApp: boolean;
  openDigestTrialConfirm?: (
    userId: string,
    countryCode?: string,
    source?: 's0' | 'soft_wall',
    beatId?: BeatId,
  ) => void;
  getAuthState?: () => AuthSession;
  onEntitlementChange?: typeof onEntitlementChange;
  loadFollowedCountries?: () => Promise<{
    addCountry: typeof import('@/services/followed-countries').addCountry;
    /** Only the saved-follow retry reads it; omitted means "still followed". */
    isFollowed?: typeof import('@/services/followed-countries').isFollowed;
    WM_FOLLOWED_COUNTRIES_CHANGED: string;
  }>;
  loadFollowedBeats?: () => Promise<{
    addBeat: (beatId: BeatId) => Promise<FollowBeatResult>;
    WM_FOLLOWED_BEATS_CHANGED: string;
  }>;
  canOfferDigestTrial?: (userId: string) => Promise<boolean>;
  loadCloudPrefsSync?: () => Promise<CloudPrefsSyncModule>;
  loadBeatPanelSoftWall?: () => Promise<Pick<typeof import('@/components/BeatPanelSoftWall'), 'createBeatPanelSoftWall'>>;
  openSignUp?: () => void;
  showToast?: (message: string) => void;
  isModalOpen?: (doc: Document) => boolean;
  followRetryBudgetMs?: number;
  followAttemptWaitMs?: number;
  workspaceSyncWaitMs?: number;
  modalDeferPollMs?: number;
  modalDeferDeadlineMs?: number;
}

const DEFAULT_FOLLOW_RETRY_BUDGET_MS = 6_000;
const DEFAULT_FOLLOW_ATTEMPT_WAIT_MS = 1_500;
const DEFAULT_WORKSPACE_SYNC_WAIT_MS = 8_000;
const DEFAULT_MODAL_DEFER_POLL_MS = 300;
const DEFAULT_MODAL_DEFER_DEADLINE_MS = 60_000;

export async function followCountryWithRetry(
  userId: string,
  countryCode: string,
  options?: {
    isStillActive?: () => boolean;
    loadFollowedCountries?: SoftWallControllerDeps['loadFollowedCountries'];
    weeklyEmail?: true;
    onEntitlementChange?: typeof onEntitlementChange;
    retryBudgetMs?: number;
    attemptWaitMs?: number;
  },
): Promise<FollowMutationResult> {
  const isStillActive = options?.isStillActive ?? (() => getAuthState().user?.id === userId);
  const loadFollowed = options?.loadFollowedCountries ?? (() => import('@/services/followed-countries'));
  const subEntitlement = options?.onEntitlementChange ?? onEntitlementChange;
  const retryBudgetMs = options?.retryBudgetMs ?? DEFAULT_FOLLOW_RETRY_BUDGET_MS;
  const attemptWaitMs = options?.attemptWaitMs ?? DEFAULT_FOLLOW_ATTEMPT_WAIT_MS;

  const { addCountry, WM_FOLLOWED_COUNTRIES_CHANGED } = await loadFollowed();
  if (!isStillActive()) return { ok: false, reason: 'HANDOFF_PENDING' };

  const follow = options?.weeklyEmail
    ? () => addCountry(countryCode, { weeklyEmail: true })
    : () => addCountry(countryCode);
  const deadline = Date.now() + retryBudgetMs;
  let res = await follow();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (
      res.ok ||
      (res.reason !== 'HANDOFF_PENDING' && res.reason !== 'ENTITLEMENT_LOADING')
    ) {
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0 || !isStillActive()) break;

    await new Promise<void>((resolve) => {
      let settled = false;
      let unsubEnt: (() => void) | null = null;
      let timer = 0;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        window.removeEventListener(WM_FOLLOWED_COUNTRIES_CHANGED, finish);
        unsubEnt?.();
        resolve();
      };
      timer = window.setTimeout(finish, Math.min(remaining, attemptWaitMs));
      window.addEventListener(WM_FOLLOWED_COUNTRIES_CHANGED, finish, { once: true });
      let syncEmit = true;
      const unsub = subEntitlement(() => {
        if (!syncEmit) finish();
      });
      syncEmit = false;
      unsubEnt = unsub;
      if (settled) unsub();
    });

    if (!isStillActive()) break;
    res = await follow();
  }

  return res;
}

export async function followBeatWithRetry(
  userId: string,
  beatId: BeatId,
  options?: {
    isStillActive?: () => boolean;
    loadFollowedBeats?: SoftWallControllerDeps['loadFollowedBeats'];
    onEntitlementChange?: typeof onEntitlementChange;
    retryBudgetMs?: number;
    attemptWaitMs?: number;
  },
): Promise<FollowBeatResult> {
  const isStillActive = options?.isStillActive ?? (() => getAuthState().user?.id === userId);
  const loadFollowed = options?.loadFollowedBeats ?? (() => import('@/services/followed-beats'));
  const subEntitlement = options?.onEntitlementChange ?? onEntitlementChange;
  const retryBudgetMs = options?.retryBudgetMs ?? DEFAULT_FOLLOW_RETRY_BUDGET_MS;
  const attemptWaitMs = options?.attemptWaitMs ?? DEFAULT_FOLLOW_ATTEMPT_WAIT_MS;

  const { addBeat, WM_FOLLOWED_BEATS_CHANGED } = await loadFollowed();
  if (!isStillActive()) return { ok: false, reason: 'UNAVAILABLE' };

  const deadline = Date.now() + retryBudgetMs;
  let res = await addBeat(beatId);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (res.ok || res.reason !== 'UNAVAILABLE') {
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0 || !isStillActive()) break;

    await new Promise<void>((resolve) => {
      let settled = false;
      let unsubEnt: (() => void) | null = null;
      let timer = 0;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        window.removeEventListener(WM_FOLLOWED_BEATS_CHANGED, finish);
        unsubEnt?.();
        resolve();
      };
      timer = window.setTimeout(finish, Math.min(remaining, attemptWaitMs));
      window.addEventListener(WM_FOLLOWED_BEATS_CHANGED, finish, { once: true });
      let syncEmit = true;
      const unsub = subEntitlement(() => {
        if (!syncEmit) finish();
      });
      syncEmit = false;
      unsubEnt = unsub;
      if (settled) unsub();
    });

    if (!isStillActive()) break;
    res = await addBeat(beatId);
  }

  return res;
}

export class SoftWallController {
  private readonly deps: SoftWallControllerDeps;
  private lastAuthUserId: string | null = null;
  private followSessionGen = 0;
  private softWallFollowInFlight = false;
  private softWallBeatFollowInFlight = false;
  private softWallFollowRecoveryCleanup: (() => void) | null = null;
  private softWallBeatFollowRecoveryCleanup: (() => void) | null = null;
  private workspaceSaveSyncCleanup: (() => void) | null = null;
  private workspaceSaveDeferTimer: number | null = null;
  private latestBriefTrialRetryTimer: number | null = null;
  private readonly onBeatOpenTrial: EventListener;
  private readonly onLatestBriefOpenTrial: EventListener;
  private readonly panelBeatSoftWallFactory: PanelBeatSoftWallFactory | null = null;

  constructor(deps: SoftWallControllerDeps) {
    this.deps = deps;
    if (!this.deps.isDesktopApp) {
      this.panelBeatSoftWallFactory = ({ panelId, contentEl, isPanelSuppressed, onRestoreFocus }) => {
        const beatId = getBeatForPanel(panelId);
        if (!beatId) return null;
        const placeholder = document.createElement('div');
        placeholder.className = 'panel-beat-soft-wall-host';
        placeholder.dataset.beatSoftWallPanel = panelId;

        let inner: PanelBeatSoftWallHandle | null = null;
        let loading = false;
        let destroyed = false;

        const loadSoftWall =
          this.deps.loadBeatPanelSoftWall ?? (() => import('@/components/BeatPanelSoftWall'));

        const attachPreload = (): void => {
          contentEl.addEventListener('click', onFirstClick);
          contentEl.addEventListener('scroll', onFirstScroll, { passive: true });
        };

        const detachPreload = (): void => {
          contentEl.removeEventListener('click', onFirstClick);
          contentEl.removeEventListener('scroll', onFirstScroll);
        };

        const engage = (): void => {
          if (destroyed || loading || inner) return;
          recordBeatPanelViewed(beatId);
          loading = true;
          detachPreload();
          void loadSoftWall()
            .then(({ createBeatPanelSoftWall }) => {
              if (destroyed) return;
              const created = createBeatPanelSoftWall({
                panelId,
                beatId,
                contentEl,
                initiallyEngaged: true,
                isPanelSuppressed,
                onRestoreFocus,
                isDesktop: false,
              });
              inner = created;
              if (placeholder.isConnected) {
                placeholder.replaceWith(created.element);
              }
            })
            .catch(() => {
              // A failed chunk load must not strand the panel: re-arm the
              // engagement listeners so the next interaction retries.
              loading = false;
              if (!destroyed) attachPreload();
            });
        };

        const onFirstClick = (event: Event): void => {
          const target = event.target as HTMLElement | null;
          if (target?.closest('[data-panel-retry]')) return;
          engage();
        };

        const onFirstScroll = (): void => {
          engage();
        };

        attachPreload();

        return {
          element: placeholder,
          refresh(): void {
            inner?.refresh();
          },
          destroy(): void {
            if (destroyed) return;
            destroyed = true;
            detachPreload();
            inner?.destroy();
            inner = null;
            placeholder.remove();
          },
        };
      };
      registerPanelBeatSoftWallFactory(this.panelBeatSoftWallFactory);
    }
    this.onBeatOpenTrial = (event: Event): void => {
      if (this.deps.isDestroyed() || this.deps.isDesktopApp) return;
      const detail = (event as CustomEvent<BeatSoftWallOpenTrialDetail>).detail;
      const beatId = normalizeBeatId(detail?.beatId);
      const userId = typeof detail?.userId === 'string' ? detail.userId : null;
      if (!beatId || !userId) return;
      const auth = this.getAuth();
      if (auth.isPending || auth.user?.id !== userId) return;
      this.deps.openDigestTrialConfirm?.(userId, undefined, 'soft_wall', beatId);
    };
    this.onLatestBriefOpenTrial = (event: Event): void => {
      if (this.deps.isDestroyed() || this.deps.isDesktopApp) return;
      const detail = (event as CustomEvent<LatestBriefOpenTrialDetail>).detail;
      const userId = typeof detail?.userId === 'string' ? detail.userId : null;
      if (!userId) return;
      const auth = this.getAuth();
      if (auth.isPending || auth.user?.id !== userId) return;
      this.deps.openDigestTrialConfirm?.(userId, undefined, 'soft_wall');
    };
    if (typeof window !== 'undefined') {
      window.addEventListener(WM_BEAT_SOFT_WALL_OPEN_TRIAL, this.onBeatOpenTrial);
      window.addEventListener(WM_LATEST_BRIEF_OPEN_TRIAL, this.onLatestBriefOpenTrial);
    }
  }

  private getAuth(): AuthSession {
    return (this.deps.getAuthState ?? getAuthState)();
  }

  private toast(message: string): void {
    (this.deps.showToast ?? showToast)(message);
  }

  private checkModalOpen(): boolean {
    return (this.deps.isModalOpen ?? isModalOpen)(document);
  }

  private isCurrentSession(userId: string, gen: number): boolean {
    return (
      !this.deps.isDestroyed() &&
      this.followSessionGen === gen &&
      this.getAuth().user?.id === userId
    );
  }

  private clearRecoveryAndSyncListeners(): void {
    this.softWallFollowRecoveryCleanup?.();
    this.softWallFollowRecoveryCleanup = null;
    this.softWallBeatFollowRecoveryCleanup?.();
    this.softWallBeatFollowRecoveryCleanup = null;
    this.workspaceSaveSyncCleanup?.();
    this.workspaceSaveSyncCleanup = null;
    if (this.latestBriefTrialRetryTimer !== null) {
      window.clearTimeout(this.latestBriefTrialRetryTimer);
      this.latestBriefTrialRetryTimer = null;
    }
  }

  public handleAuthState(state: AuthSession): void {
    const nextUserId = state.user?.id ?? null;
    if (nextUserId !== this.lastAuthUserId) {
      this.lastAuthUserId = nextUserId;
      this.followSessionGen += 1;
      this.softWallFollowInFlight = false;
      this.softWallBeatFollowInFlight = false;
      this.clearRecoveryAndSyncListeners();
      dismissFollowConfirmToast();
      dismissWorkspaceSaveRetryToast();
    }
    if (!state.isPending && nextUserId && !this.deps.isDestroyed() && !this.deps.isDesktopApp) {
      this.resumeSoftWallPostAuth(nextUserId, this.followSessionGen);
    }
  }

  public maybeShowWorkspaceSavePill(kind: 'toggle' | 'mission-preset'): void {
    if (this.deps.isDestroyed() || this.deps.isDesktopApp) return;
    const auth = this.getAuth();
    if (auth.isPending || auth.user) return;
    if (isWorkspaceSavePillPresent(document)) return;
    if (!recordAnonymousWorkspaceCustomization(kind)) return;

    const mountNow = (): void => {
      if (this.deps.isDestroyed() || this.deps.isDesktopApp) return;
      const currentAuth = this.getAuth();
      if (currentAuth.isPending || currentAuth.user) return;
      if (isWorkspaceSavePillPresent(document) || isSoftWallOnCooldown('workspace-save')) return;
      markWorkspaceSavePromptShown();
      mountWorkspaceSavePill({
        openSignUp: () => {
          if (this.deps.openSignUp) {
            this.deps.openSignUp();
          } else {
            void openSoftWallClerkAuth(true);
          }
        },
      });
    };

    if (!this.checkModalOpen()) {
      mountNow();
      return;
    }

    if (this.workspaceSaveDeferTimer !== null) return;
    const deadline = Date.now() + (this.deps.modalDeferDeadlineMs ?? DEFAULT_MODAL_DEFER_DEADLINE_MS);
    const pollMs = this.deps.modalDeferPollMs ?? DEFAULT_MODAL_DEFER_POLL_MS;
    this.workspaceSaveDeferTimer = window.setInterval(() => {
      if (this.deps.isDestroyed() || Date.now() > deadline) {
        if (this.workspaceSaveDeferTimer !== null) {
          window.clearInterval(this.workspaceSaveDeferTimer);
          this.workspaceSaveDeferTimer = null;
        }
        return;
      }
      if (!this.checkModalOpen()) {
        if (this.workspaceSaveDeferTimer !== null) {
          window.clearInterval(this.workspaceSaveDeferTimer);
          this.workspaceSaveDeferTimer = null;
        }
        mountNow();
      }
    }, pollMs);
  }

  public destroy(): void {
    this.followSessionGen += 1;
    this.softWallFollowInFlight = false;
    this.softWallBeatFollowInFlight = false;
    if (this.panelBeatSoftWallFactory) {
      unregisterPanelBeatSoftWallFactory(this.panelBeatSoftWallFactory);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener(WM_BEAT_SOFT_WALL_OPEN_TRIAL, this.onBeatOpenTrial);
      window.removeEventListener(WM_LATEST_BRIEF_OPEN_TRIAL, this.onLatestBriefOpenTrial);
    }
    if (this.workspaceSaveDeferTimer !== null) {
      window.clearInterval(this.workspaceSaveDeferTimer);
      this.workspaceSaveDeferTimer = null;
    }
    this.clearRecoveryAndSyncListeners();
    dismissWorkspaceSavePill();
    dismissFollowConfirmToast();
    dismissWorkspaceSaveRetryToast();
  }

  private resumeSoftWallPostAuth(userId: string, gen: number): void {
    const attribution = consumeSoftWallAttribution();
    if (attribution) {
      trackSoftWallSignup(attribution);
      if (attribution === 'workspace-save') {
        void this.confirmWorkspaceSaveSync(userId, gen);
      } else if (attribution === 'latest-brief-trial') {
        void this.resumeLatestBriefTrialPrompt(userId, gen);
      }
    }

    if (!this.softWallFollowInFlight) {
      const pendingFollow = claimPendingCountryFollow(userId);
      if (pendingFollow) void this.resumePendingCountryFollow(userId, pendingFollow, gen);
    }

    const pendingBeatFollow = peekPendingBeatFollow();
    if (pendingBeatFollow && !this.softWallBeatFollowInFlight) {
      void this.resumePendingBeatFollow(userId, pendingBeatFollow, gen);
    }
  }

  private async resumeLatestBriefTrialPrompt(
    userId: string,
    gen: number,
    attempt = 0,
  ): Promise<void> {
    try {
      let state: 'eligible' | 'ineligible' | 'unavailable';
      if (this.deps.canOfferDigestTrial) {
        state = (await this.deps.canOfferDigestTrial(userId)) ? 'eligible' : 'ineligible';
      } else {
        const { checkDigestTrialOfferState } = await import('@/services/signup-lifecycle');
        state = await checkDigestTrialOfferState(userId);
      }
      if (!this.isCurrentSession(userId, gen)) return;
      if (state === 'eligible') {
        this.deps.openDigestTrialConfirm?.(userId, undefined, 'soft_wall');
      } else if (state === 'unavailable' && attempt < 2 && typeof window !== 'undefined') {
        if (this.latestBriefTrialRetryTimer !== null) {
          window.clearTimeout(this.latestBriefTrialRetryTimer);
        }
        this.latestBriefTrialRetryTimer = window.setTimeout(() => {
          this.latestBriefTrialRetryTimer = null;
          if (this.isCurrentSession(userId, gen)) {
            void this.resumeLatestBriefTrialPrompt(userId, gen, attempt + 1);
          }
        }, 4_000);
      }
    } catch {
      // Fail closed: never offer trial to holdout or unverified accounts on error.
    }
  }

  private async confirmWorkspaceSaveSync(userId: string, gen: number): Promise<void> {
    const loadSync = this.deps.loadCloudPrefsSync ?? (() => import('@/utils/cloud-prefs-sync'));
    try {
      const sync = await loadSync();
      if (!this.isCurrentSession(userId, gen) || !sync.isCloudSyncEnabled()) return;

      // App.ts calls prepareSignInDirtyKeyOwnership(userId) synchronously on sign-in
      // and dispatches CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT once cloudPrefsSignIn settles.
      // Wait for that terminal event before checking/forcing syncNow() so performUploadNow()
      // does not exit early with 'stopped' while _pendingSignInMetadataUserId is set.
      const waitMs = this.deps.workspaceSyncWaitMs ?? DEFAULT_WORKSPACE_SYNC_WAIT_MS;
      const terminalOutcome = await new Promise<CloudPrefsSignInTerminalDetail['outcome'] | 'timeout'>((resolve) => {
        let settled = false;
        let timer = 0;
        const cleanup = (): void => {
          window.clearTimeout(timer);
          window.removeEventListener(CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT, onTerminal as EventListener);
          if (this.workspaceSaveSyncCleanup === cleanup) {
            this.workspaceSaveSyncCleanup = null;
          }
        };
        const finish = (outcome: CloudPrefsSignInTerminalDetail['outcome'] | 'timeout'): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(outcome);
        };
        const onTerminal = (event: CustomEvent<CloudPrefsSignInTerminalDetail>): void => {
          if (event.detail?.accountId !== userId) return;
          finish(event.detail.outcome);
        };
        this.workspaceSaveSyncCleanup?.();
        this.workspaceSaveSyncCleanup = () => finish('timeout');
        window.addEventListener(CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT, onTerminal as EventListener);
        timer = window.setTimeout(() => finish('timeout'), waitMs);
      });

      if (!this.isCurrentSession(userId, gen)) return;

      if (terminalOutcome === 'synced') {
        this.toast('Workspace saved to your account.');
        return;
      }

      // If sign-in handoff timed out (e.g., already finished before listener attached)
      // or ended non-synced, attempt one explicit syncNow() flush and report outcome.
      await sync.syncNow();
      if (!this.isCurrentSession(userId, gen)) return;

      if (sync.getSyncState() === 'synced') {
        this.toast('Workspace saved to your account.');
      } else {
        console.warn('[soft-wall] workspace-save sync did not settle as synced', {
          terminalOutcome,
          syncState: sync.getSyncState(),
        });
        showWorkspaceSaveRetryToast(() => {
          void this.retryWorkspaceSaveSync(userId, gen);
        });
      }
    } catch (err) {
      console.warn('[soft-wall] failed to sync workspace after sign-up', err);
      if (this.isCurrentSession(userId, gen)) {
        showWorkspaceSaveRetryToast(() => {
          void this.retryWorkspaceSaveSync(userId, gen);
        });
      }
    }
  }

  private async retryWorkspaceSaveSync(userId: string, gen: number): Promise<void> {
    const loadSync = this.deps.loadCloudPrefsSync ?? (() => import('@/utils/cloud-prefs-sync'));
    try {
      const sync = await loadSync();
      if (!this.isCurrentSession(userId, gen) || !sync.isCloudSyncEnabled()) return;
      await sync.syncNow();
      if (!this.isCurrentSession(userId, gen)) return;
      if (sync.getSyncState() === 'synced') {
        this.toast('Workspace saved to your account.');
      } else {
        showWorkspaceSaveRetryToast(() => {
          void this.retryWorkspaceSaveSync(userId, gen);
        });
      }
    } catch (err) {
      console.warn('[soft-wall] retry workspace-save sync failed', err);
      if (this.isCurrentSession(userId, gen)) {
        showWorkspaceSaveRetryToast(() => {
          void this.retryWorkspaceSaveSync(userId, gen);
        });
      }
    }
  }

  private async canOfferTrialForFollow(userId: string): Promise<boolean> {
    try {
      if (this.deps.canOfferDigestTrial) {
        return (await this.deps.canOfferDigestTrial(userId)) === true;
      }
      const { checkDigestTrialOfferState } = await import('@/services/signup-lifecycle');
      return (await checkDigestTrialOfferState(userId)) === 'eligible';
    } catch {
      return false;
    }
  }

  private showCountryFollowRetry(
    userId: string,
    intent: PendingCountryFollowIntent,
    gen: number,
    watchlistSaved: boolean,
  ): void {
    showFollowRetryToast({
      countryName: intent.countryName,
      watchlistSaved,
      onRetry: () => {
        if (this.isCurrentSession(userId, gen) && !this.softWallFollowInFlight) {
          void this.resumePendingCountryFollow(userId, intent, gen, watchlistSaved);
        }
      },
    });
  }

  private async resumePendingCountryFollow(
    userId: string,
    intent: PendingCountryFollowIntent,
    gen: number,
    watchlistSaved = false,
  ): Promise<void> {
    this.softWallFollowInFlight = true;
    this.softWallFollowRecoveryCleanup?.();
    this.softWallFollowRecoveryCleanup = null;
    try {
      if (watchlistSaved) {
        // A saved follow the user has since removed must not come back through the email retry.
        const loadFollowed = this.deps.loadFollowedCountries ?? (() => import('@/services/followed-countries'));
        const { isFollowed } = await loadFollowed();
        if (!this.isCurrentSession(userId, gen) || (isFollowed && !isFollowed(intent.countryCode))) return;
      }
      const res = await followCountryWithRetry(userId, intent.countryCode, {
        isStillActive: () => this.isCurrentSession(userId, gen),
        loadFollowedCountries: this.deps.loadFollowedCountries,
        weeklyEmail: true,
        onEntitlementChange: this.deps.onEntitlementChange,
        retryBudgetMs: this.deps.followRetryBudgetMs,
        attemptWaitMs: this.deps.followAttemptWaitMs,
      });

      if (!this.isCurrentSession(userId, gen)) return;

      if (res.ok) {
        if (!res.weeklyEmailScheduled) {
          // The fallback already saved the watchlist. Further email attempts require the Retry button.
          consumePendingCountryFollow();
          this.showCountryFollowRetry(userId, intent, gen, true);
          return;
        }
        const consumeIfSame = (): void => {
          if (peekPendingCountryFollow()?.savedAt === intent.savedAt) {
            consumePendingCountryFollow();
          }
        };
        this.softWallFollowRecoveryCleanup = consumeIfSame;
        const canOfferTrial = await this.canOfferTrialForFollow(userId);
        if (!this.isCurrentSession(userId, gen)) {
          consumeIfSame();
          if (this.softWallFollowRecoveryCleanup === consumeIfSame) {
            this.softWallFollowRecoveryCleanup = null;
          }
          return;
        }
        if (this.softWallFollowRecoveryCleanup === consumeIfSame) {
          this.softWallFollowRecoveryCleanup = null;
        }
        consumePendingCountryFollow();
        showFollowConfirmToast({
          countryName: intent.countryName,
          ...(canOfferTrial
            ? {
                onStartTrial: () => {
                  this.deps.openDigestTrialConfirm?.(userId, intent.countryCode, 'soft_wall');
                },
              }
            : {}),
        });
      } else if (res.reason !== 'HANDOFF_PENDING' && res.reason !== 'ENTITLEMENT_LOADING') {
        consumePendingCountryFollow();
        if (res.reason === 'FREE_CAP') {
          this.toast('Your free watchlist is full (3 countries). Manage watched countries in Settings or upgrade to Pro.');
        }
      } else {
        const loadFollowed = this.deps.loadFollowedCountries ?? (() => import('@/services/followed-countries'));
        const { WM_FOLLOWED_COUNTRIES_CHANGED } = await loadFollowed();
        if (!this.isCurrentSession(userId, gen)) return;

        this.showCountryFollowRetry(userId, intent, gen, watchlistSaved);

        let syncEmit = true;
        let unsubEnt: (() => void) | null = null;
        const subEntitlement = this.deps.onEntitlementChange ?? onEntitlementChange;
        const onReady = (): void => {
          this.softWallFollowRecoveryCleanup?.();
          this.softWallFollowRecoveryCleanup = null;
          if (!this.isCurrentSession(userId, gen)) return;
          const stillPending = claimPendingCountryFollow(userId);
          if (stillPending && !this.softWallFollowInFlight) {
            void this.resumePendingCountryFollow(userId, stillPending, gen);
          }
        };
        window.addEventListener(WM_FOLLOWED_COUNTRIES_CHANGED, onReady, { once: true });
        unsubEnt = subEntitlement(() => {
          if (!syncEmit) onReady();
        });
        syncEmit = false;
        this.softWallFollowRecoveryCleanup = () => {
          window.removeEventListener(WM_FOLLOWED_COUNTRIES_CHANGED, onReady);
          unsubEnt?.();
          unsubEnt = null;
        };
      }
    } catch (err) {
      console.warn('[soft-wall] failed to resume pending country follow', err);
      if (this.isCurrentSession(userId, gen)) this.showCountryFollowRetry(userId, intent, gen, watchlistSaved);
    } finally {
      if (this.followSessionGen === gen) {
        this.softWallFollowInFlight = false;
      }
    }
  }

  private async resumePendingBeatFollow(
    userId: string,
    intent: PendingBeatFollowIntent,
    gen: number,
  ): Promise<void> {
    this.softWallBeatFollowInFlight = true;
    try {
      const res = await followBeatWithRetry(userId, intent.beatId, {
        isStillActive: () => this.isCurrentSession(userId, gen),
        loadFollowedBeats: this.deps.loadFollowedBeats,
        onEntitlementChange: this.deps.onEntitlementChange,
        retryBudgetMs: this.deps.followRetryBudgetMs,
        attemptWaitMs: this.deps.followAttemptWaitMs,
      });

      if (!this.isCurrentSession(userId, gen)) return;

      if (res.ok) {
        this.softWallBeatFollowRecoveryCleanup?.();
        const consumeIfSame = (): void => {
          if (peekPendingBeatFollow()?.savedAt === intent.savedAt) {
            consumePendingBeatFollow();
          }
        };
        this.softWallBeatFollowRecoveryCleanup = consumeIfSame;
        const canOfferTrial = await this.canOfferTrialForFollow(userId);
        if (!this.isCurrentSession(userId, gen)) {
          consumeIfSame();
          if (this.softWallBeatFollowRecoveryCleanup === consumeIfSame) {
            this.softWallBeatFollowRecoveryCleanup = null;
          }
          return;
        }
        if (this.softWallBeatFollowRecoveryCleanup === consumeIfSame) {
          this.softWallBeatFollowRecoveryCleanup = null;
        }
        consumePendingBeatFollow();
        showBeatFollowConfirmToast({
          beatLabel: intent.beatLabel,
          ...(canOfferTrial
            ? {
                onStartTrial: () => {
                  this.deps.openDigestTrialConfirm?.(userId, undefined, 'soft_wall', intent.beatId);
                },
              }
            : {}),
        });
      } else if (res.reason !== 'UNAVAILABLE') {
        this.softWallBeatFollowRecoveryCleanup?.();
        this.softWallBeatFollowRecoveryCleanup = null;
        consumePendingBeatFollow();
        if (res.reason === 'FREE_CAP') {
          this.toast('Your free watchlist already has 1 global beat. Manage beats in Settings or upgrade to Pro.');
        }
      } else {
        const loadFollowed = this.deps.loadFollowedBeats ?? (() => import('@/services/followed-beats'));
        const { WM_FOLLOWED_BEATS_CHANGED } = await loadFollowed();
        if (!this.isCurrentSession(userId, gen)) return;

        this.softWallBeatFollowRecoveryCleanup?.();
        this.softWallBeatFollowRecoveryCleanup = null;

        let syncEmit = true;
        let unsubEnt: (() => void) | null = null;
        const subEntitlement = this.deps.onEntitlementChange ?? onEntitlementChange;
        const onReady = (): void => {
          this.softWallBeatFollowRecoveryCleanup?.();
          this.softWallBeatFollowRecoveryCleanup = null;
          if (!this.isCurrentSession(userId, gen)) return;
          const stillPending = peekPendingBeatFollow();
          if (stillPending && !this.softWallBeatFollowInFlight) {
            void this.resumePendingBeatFollow(userId, stillPending, gen);
          }
        };
        window.addEventListener(WM_FOLLOWED_BEATS_CHANGED, onReady, { once: true });
        unsubEnt = subEntitlement(() => {
          if (!syncEmit) onReady();
        });
        syncEmit = false;
        this.softWallBeatFollowRecoveryCleanup = () => {
          window.removeEventListener(WM_FOLLOWED_BEATS_CHANGED, onReady);
          unsubEnt?.();
          unsubEnt = null;
        };
      }
    } catch (err) {
      console.warn('[soft-wall] failed to resume pending beat follow', err);
    } finally {
      if (this.followSessionGen === gen) {
        this.softWallBeatFollowInFlight = false;
      }
    }
  }
}
