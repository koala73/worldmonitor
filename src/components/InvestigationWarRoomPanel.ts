import { Panel } from './Panel';
import { SITE_VARIANT } from '@/config';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import { hasPremiumAccess } from '@/services/panel-gating';
import {
  INVESTIGATION_SUBSCRIPTION_CAP,
  INVESTIGATION_WAR_ROOM_PANEL_KEY,
  fetchInvestigationDetail,
  fetchInvestigationUserState,
  fetchInvestigationsList,
  setActiveInvestigationSnapshot,
  setInvestigationPinned,
  setInvestigationTripwireSubscription,
  submitInvestigationVote,
  type GetInvestigationResponse,
  type GetInvestigationUserStateResponse,
  type InvestigationEvidenceItem,
  type InvestigationRecord,
  type InvestigationVoteTallies,
  type InvestigationsRpcClient,
  type ZeroDaySensorSummary,
} from '@/services/investigations';
import { ensureNoopenerRel, h } from '@/utils/dom-utils';
import { validateUrl } from '@/utils/sanitize';

export interface InvestigationWarRoomEntitlement {
  signedIn: boolean;
  entitled: boolean;
  userId?: string | null;
}

export interface InvestigationWarRoomOptions {
  client?: InvestigationsRpcClient;
  getEntitlement?: () => InvestigationWarRoomEntitlement;
  getActiveTabId?: () => string | null;
  onRequestSignIn?: () => void;
  onRequestUpgrade?: () => void;
  onExitTransient?: () => void;
  onPinnedChange?: (investigationId: string, pinned: boolean, pinnedIds: string[]) => void;
  onInvestigationLoaded?: (record: InvestigationRecord | null) => void;
}

interface InlineNotice {
  kind: 'info' | 'warn' | 'error';
  text: string;
  source?: 'load' | 'action';
}

const SUBSCRIBABLE_STATUSES = new Set(['active', 'tripwire_triggered']);
const VOTABLE_STATUSES = new Set([
  'active',
  'tripwire_triggered',
  'tripwire_expired',
  'resolved_true',
  'resolved_false',
  'resolution_deferred',
]);

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return `${Math.round(value * 100)}%`;
}

function formatDeadlineCountdown(deadlineMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) return 'No deadline';
  const diffMs = deadlineMs - nowMs;
  const iso = new Date(deadlineMs).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  if (diffMs <= 0) return `Elapsed (${iso})`;
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  parts.push(`${mins}m`);
  return `${parts.join(' ')} left (${iso})`;
}

function formatTimestamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function statusPillClass(status: string): string {
  switch (status) {
    case 'active':
    case 'armed':
      return 'iwr-pill iwr-pill--active';
    case 'tripwire_triggered':
    case 'triggered':
      return 'iwr-pill iwr-pill--triggered';
    case 'resolution_deferred':
    case 'quarantined':
    case 'shadow_running':
      return 'iwr-pill iwr-pill--deferred';
    case 'resolved_true':
      return 'iwr-pill iwr-pill--resolved-true';
    case 'resolved_false':
    case 'retracted':
    case 'tripwire_expired':
    case 'expired':
      return 'iwr-pill iwr-pill--retracted';
    default:
      return 'iwr-pill';
  }
}

function statusLabel(status: string): string {
  return status.replace(/_/g, ' ');
}

function defaultEntitlement(): InvestigationWarRoomEntitlement {
  const auth = getAuthState();
  return {
    signedIn: Boolean(auth.user),
    entitled: Boolean(auth.user) && hasPremiumAccess(auth),
    userId: auth.user?.id ?? null,
  };
}

export class InvestigationWarRoomPanel extends Panel {
  private readonly options: InvestigationWarRoomOptions;
  private _hasData = false;
  private fetchInFlight = false;
  private switchingInvestigation = false;
  private snapshotActive = false;
  private hasLoadedUserState = false;
  private activeInvestigationId: string | null = null;
  private transientOverlayActive = false;
  private transientOverlayGen = 0;
  private investigationsList: InvestigationRecord[] = [];
  private detail: GetInvestigationResponse | null = null;
  private userState: GetInvestigationUserStateResponse | null = null;
  private pendingActions = new Set<'pin' | 'follow' | 'vote'>();
  private inlineNotice: InlineNotice | null = null;
  private requestSeq = 0;
  private userStateSeq = 0;
  private accountGen = 0;
  private voteTallyOverrides = new Map<string, { seq: number; tallies: InvestigationVoteTallies }>();
  private lastAccountKey = '';
  private unsubscribeAuth: (() => void) | null = null;
  private boundOpenEvent: ((ev: Event) => void) | null = null;
  private boundPinnedEvent: ((ev: Event) => void) | null = null;
  private boundTripwireEvent: ((ev: Event) => void) | null = null;
  private boundVotedEvent: ((ev: Event) => void) | null = null;

  constructor(options: InvestigationWarRoomOptions = {}) {
    super({
      id: INVESTIGATION_WAR_ROOM_PANEL_KEY,
      title: 'Investigation War Room',
      collapsible: true,
      showCount: false,
      infoTooltip:
        'Scoped anomaly dossier with two-sided thesis vs. null hypothesis, verified citations, zero-day sensor telemetry, and falsifiable tripwires.',
    });
    this.options = options;
    this.lastAccountKey = this.readAccountKey();
    this.unsubscribeAuth = subscribeAuthState(() => {
      if (this.signal.aborted) return;
      const identityChanged = this.syncAccountIdentity();
      if (identityChanged) {
        this.publishSnapshot();
        if (this._hasData) this.render();
      }
      if (this.isVisibleToUser() || this._hasData) {
        void this.refreshUserStateOnly();
      }
    });
    this.boundOpenEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ investigationId?: string; transient?: boolean }>).detail;
      if (!detail?.investigationId) return;
      void this.openInvestigation(detail.investigationId, { transient: detail.transient === true });
    };
    window.addEventListener('wm:investigation-panel-deliver', this.boundOpenEvent);

    this.boundPinnedEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{
        investigationId?: string;
        pinned?: boolean;
        pinnedInvestigationIds?: string[];
      }>).detail;
      if (!detail || this.signal.aborted) return;
      this.syncAccountIdentity();
      if (!this.readEntitlement().entitled) return;
      this.userStateSeq += 1;
      const current = this.userState ?? {
        pinnedInvestigationIds: [],
        subscribedInvestigationIds: [],
        maxSubscriptions: INVESTIGATION_SUBSCRIPTION_CAP,
        votes: [],
      };
      const nextPinnedIds = Array.isArray(detail.pinnedInvestigationIds)
        ? detail.pinnedInvestigationIds
        : detail.investigationId
          ? detail.pinned
            ? Array.from(new Set([...current.pinnedInvestigationIds, detail.investigationId]))
            : current.pinnedInvestigationIds.filter((id) => id !== detail.investigationId)
          : current.pinnedInvestigationIds;
      this.userState = { ...current, pinnedInvestigationIds: nextPinnedIds };
      if (this._hasData || this.detail) {
        this.publishSnapshot();
        this.render();
      }
    };
    window.addEventListener('wm:investigation-pinned', this.boundPinnedEvent);

    this.boundTripwireEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{
        investigationId?: string;
        subscribed?: boolean;
        maxSubscriptions?: number;
      }>).detail;
      if (!detail?.investigationId || typeof detail.subscribed !== 'boolean' || this.signal.aborted) return;
      this.syncAccountIdentity();
      if (!this.readEntitlement().entitled) return;
      this.userStateSeq += 1;
      const current = this.userState ?? {
        pinnedInvestigationIds: [],
        subscribedInvestigationIds: [],
        maxSubscriptions: detail.maxSubscriptions || INVESTIGATION_SUBSCRIPTION_CAP,
        votes: [],
      };
      const nextSubs = detail.subscribed
        ? Array.from(new Set([...current.subscribedInvestigationIds, detail.investigationId]))
        : current.subscribedInvestigationIds.filter((id) => id !== detail.investigationId);
      this.userState = {
        ...current,
        subscribedInvestigationIds: nextSubs,
        maxSubscriptions: detail.maxSubscriptions || current.maxSubscriptions,
      };
      if (this._hasData || this.detail) {
        this.publishSnapshot();
        this.render();
      }
    };
    window.addEventListener('wm:investigation-tripwire-updated', this.boundTripwireEvent);

    this.boundVotedEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{
        investigationId?: string;
        verdict?: string;
        voterKind?: string;
        tallies?: InvestigationVoteTallies;
      }>).detail;
      if (!detail?.investigationId || this.signal.aborted) return;
      this.syncAccountIdentity();
      if (detail.tallies) {
        this.recordVoteTallyOverride(detail.investigationId, detail.tallies);
        if (this.detail?.investigation?.investigationId === detail.investigationId) {
          this.detail = { ...this.detail, voteTallies: detail.tallies };
        }
      }
      if ((detail.verdict === 'signal' || detail.verdict === 'slop') && this.readEntitlement().entitled) {
        this.userStateSeq += 1;
        const voterKind = detail.voterKind === 'agent' ? 'agent' : 'human';
        const current = this.userState ?? {
          pinnedInvestigationIds: [],
          subscribedInvestigationIds: [],
          maxSubscriptions: INVESTIGATION_SUBSCRIPTION_CAP,
          votes: [],
        };
        const others = current.votes.filter(
          (v) => !(v.investigationId === detail.investigationId && v.voterKind === voterKind),
        );
        this.userState = {
          ...current,
          votes: [
            ...others,
            {
              investigationId: detail.investigationId,
              verdict: detail.verdict,
              voterKind,
              updatedAt: Date.now(),
            },
          ],
        };
      }
      if (this._hasData || this.detail) {
        this.publishSnapshot();
        this.render();
      }
    };
    window.addEventListener('wm:investigation-voted', this.boundVotedEvent);
  }

  public hasStartedFetch(): boolean {
    return this._hasData || this.fetchInFlight;
  }

  public cancelPendingOverlayFetch(): void {
    this.requestSeq += 1;
    this.userStateSeq += 1;
    this.transientOverlayGen += 1;
    this.fetchInFlight = false;
    this.switchingInvestigation = false;
    this.snapshotActive = false;
    this.transientOverlayActive = false;
    setActiveInvestigationSnapshot(null);
  }

  public getActiveInvestigationId(): string | null {
    return this.activeInvestigationId;
  }

  public isTransientOverlayActive(): boolean {
    return this.transientOverlayActive;
  }

  public setTransientOverlayActive(active: boolean): void {
    this.transientOverlayGen += 1;
    this.transientOverlayActive = active;
    if (active) {
      this.snapshotActive = true;
    }
    if (this._hasData || this.detail) {
      this.publishSnapshot();
      this.render();
    }
  }

  public async openInvestigation(
    investigationId: string,
    opts: { transient?: boolean } = {},
  ): Promise<void> {
    const previousInvestigationId = this.activeInvestigationId;
    const previousTransient = this.transientOverlayActive;
    this.activeInvestigationId = investigationId;
    if (opts.transient !== undefined) {
      this.transientOverlayGen += 1;
      this.transientOverlayActive = opts.transient;
    }
    const overlayGen = this.transientOverlayGen;
    this.inlineNotice = null;
    await this.fetchData({ previousInvestigationId, previousTransient, overlayGen });
  }

  public async fetchData(
    switchFallback?: { previousInvestigationId: string | null; previousTransient: boolean; overlayGen: number },
  ): Promise<boolean> {
    if (this.signal.aborted) return false;
    this.syncAccountIdentity();
    const seq = ++this.requestSeq;
    const ent = this.readEntitlement();
    const accountKeyAtStart = this.readAccountKey(ent);
    const userStateSeqAtStart = this.userStateSeq;
    const requestedInvestigationId = this.activeInvestigationId;
    const isSwitching = Boolean(
      this._hasData
      && this.detail?.investigation
      && requestedInvestigationId
      && requestedInvestigationId !== this.detail.investigation.investigationId,
    );
    this.snapshotActive = true;
    this.fetchInFlight = true;
    this.switchingInvestigation = isSwitching;
    if (!this._hasData) {
      this.showLoading('Loading investigation dossier...');
    } else if (isSwitching) {
      this.render();
    }

    try {
      let listError: unknown = null;
      const [listRes, userStateRes] = await Promise.all([
        fetchInvestigationsList({ limit: 25 }, this.options.client).catch((err: unknown) => {
          listError = err;
          return null;
        }),
        ent.entitled
          ? fetchInvestigationUserState(SITE_VARIANT, this.options.client).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (seq !== this.requestSeq || this.signal.aborted) return false;

      if (listRes && Array.isArray(listRes.investigations)) {
        this.investigationsList = listRes.investigations;
      }
      this.syncAccountIdentity();
      if (userStateSeqAtStart === this.userStateSeq && accountKeyAtStart === this.readAccountKey()) {
        if (userStateRes) {
          this.userState = userStateRes;
          this.hasLoadedUserState = true;
        } else if (!ent.entitled) {
          this.userState = null;
          this.hasLoadedUserState = false;
        }
      } else if (
        userStateRes
        && accountKeyAtStart === this.readAccountKey()
        && !this.hasLoadedUserState
      ) {
        // An action or event updated userState before the initial read resolved;
        // schedule a fresh account-scoped read to reconcile unrelated fields.
        void this.refreshUserStateOnly();
      }

      if (!this.activeInvestigationId) {
        const pinnedFirst = this.userState?.pinnedInvestigationIds?.[0] ?? null;
        const activeFirst = this.investigationsList.find((inv) => inv.status === 'active')?.investigationId
          ?? this.investigationsList[0]?.investigationId
          ?? null;
        this.activeInvestigationId = pinnedFirst ?? activeFirst;
      }

      if (!this.activeInvestigationId && listError) {
        throw listError;
      }

      if (this.activeInvestigationId) {
        const targetId = this.activeInvestigationId;
        const voteTallySeqAtStart = this.voteTallyOverrides.get(targetId)?.seq ?? 0;
        const detailRes = await fetchInvestigationDetail(targetId, this.options.client);
        if (seq !== this.requestSeq || this.signal.aborted) return false;
        if (detailRes.unavailable && this._hasData && this.detail?.investigation) {
          throw new Error('investigation detail is temporarily unavailable');
        }
        const override = this.voteTallyOverrides.get(targetId);
        const preserveVoteTallies = Boolean(override && override.seq !== voteTallySeqAtStart);
        this.detail = preserveVoteTallies && override
          ? { ...detailRes, voteTallies: override.tallies }
          : detailRes;
        this._hasData = true;
        this.options.onInvestigationLoaded?.(detailRes.investigation ?? null);
      } else {
        this.detail = null;
        this._hasData = true;
        this.options.onInvestigationLoaded?.(null);
      }

      if (seq !== this.requestSeq || this.signal.aborted) return false;
      this.switchingInvestigation = false;
      if (this.inlineNotice?.source === 'load') {
        this.inlineNotice = null;
      }
      this.publishSnapshot();
      this.render();
      return true;
    } catch (err) {
      if (seq !== this.requestSeq || this.signal.aborted) return false;
      this.switchingInvestigation = false;
      const message = err instanceof Error ? err.message : 'Unable to load investigation data';
      if (this._hasData && this.detail?.investigation) {
        const loadedId = this.detail.investigation.investigationId;
        const failedSwitch = Boolean(requestedInvestigationId && requestedInvestigationId !== loadedId);
        this.activeInvestigationId = loadedId;
        if (
          failedSwitch
          && switchFallback
          && switchFallback.previousInvestigationId === loadedId
          && switchFallback.overlayGen === this.transientOverlayGen
        ) {
          this.transientOverlayActive = switchFallback.previousTransient;
        }
        if (failedSwitch) {
          this.options.onInvestigationLoaded?.(this.detail.investigation);
        }
        this.inlineNotice = {
          kind: 'error',
          source: 'load',
          text: failedSwitch
            ? `Unable to open investigation (${message}). Still showing ${this.detail.investigation.title}.`
            : `Refresh failed (${message}). Showing last loaded investigation.`,
        };
        this.render();
        return false;
      }
      if (this._hasData) {
        this.inlineNotice = {
          kind: 'error',
          source: 'load',
          text: `Refresh failed (${message}). Showing last loaded investigation.`,
        };
        this.render();
        return false;
      }
      this.showError('Unable to load investigation data', () => {
        void this.fetchData();
      });
      return false;
    } finally {
      if (seq === this.requestSeq) {
        this.fetchInFlight = false;
        this.switchingInvestigation = false;
      }
    }
  }

  private async refreshUserStateOnly(): Promise<void> {
    if (this.signal.aborted) return;
    this.syncAccountIdentity();
    const seq = ++this.userStateSeq;
    const ent = this.readEntitlement();
    const accountKeyAtStart = this.readAccountKey(ent);
    if (!ent.entitled) {
      this.userState = null;
      this.hasLoadedUserState = false;
      this.publishSnapshot();
      if (this._hasData) this.render();
      return;
    }
    try {
      const nextState = await fetchInvestigationUserState(SITE_VARIANT, this.options.client);
      this.syncAccountIdentity();
      if (seq !== this.userStateSeq || this.signal.aborted || accountKeyAtStart !== this.readAccountKey()) return;
      this.userState = nextState;
      this.hasLoadedUserState = true;
      this.publishSnapshot();
      if (this._hasData) this.render();
    } catch {
      // Keep existing UI state on background auth refresh failure.
    }
  }

  private readEntitlement(): InvestigationWarRoomEntitlement {
    return this.options.getEntitlement ? this.options.getEntitlement() : defaultEntitlement();
  }

  private readAccountKey(ent: InvestigationWarRoomEntitlement = this.readEntitlement()): string {
    if (!ent.signedIn) return 'anon';
    return `${ent.entitled ? 'pro' : 'free'}:${ent.userId ?? 'signed-in'}`;
  }

  private syncAccountIdentity(): boolean {
    const nextKey = this.readAccountKey();
    if (nextKey === this.lastAccountKey) return false;
    this.lastAccountKey = nextKey;
    this.accountGen += 1;
    this.userStateSeq += 1;
    this.userState = null;
    this.hasLoadedUserState = false;
    this.inlineNotice = null;
    return true;
  }

  private isPinned(investigationId: string): boolean {
    return this.userState?.pinnedInvestigationIds.includes(investigationId) ?? false;
  }

  private isFollowing(investigationId: string): boolean {
    return this.userState?.subscribedInvestigationIds.includes(investigationId) ?? false;
  }

  private currentHumanVote(investigationId: string): 'signal' | 'slop' | null {
    const match = this.userState?.votes.find(
      (v) => v.investigationId === investigationId && v.voterKind === 'human',
    );
    return match?.verdict === 'signal' || match?.verdict === 'slop' ? match.verdict : null;
  }

  private recordVoteTallyOverride(investigationId: string, tallies: InvestigationVoteTallies): void {
    const prevSeq = this.voteTallyOverrides.get(investigationId)?.seq ?? 0;
    this.voteTallyOverrides.set(investigationId, { seq: prevSeq + 1, tallies });
  }

  private publishSnapshot(): void {
    const inv = this.detail?.investigation;
    if (!this.snapshotActive || !inv) {
      setActiveInvestigationSnapshot(null);
      return;
    }
    setActiveInvestigationSnapshot({
      investigationId: inv.investigationId,
      title: inv.title,
      domain: inv.domain,
      status: inv.status,
      countryIso2: inv.countryIso2,
      region: inv.region,
      thesisSummary: inv.thesisSummary,
      nullHypothesisSummary: inv.nullHypothesisSummary,
      forecastProbability: inv.forecastProbability,
      baseRateBaseline: inv.baseRateBaseline,
      tripwireCondition: this.detail?.tripwire?.condition ?? inv.tripwireCondition,
      tripwireDeadline: this.detail?.tripwire?.deadlineAt ?? inv.tripwireDeadline,
      tripwireStatus: this.detail?.tripwire?.status ?? inv.status,
      sensorStatus: this.detail?.sensor?.status ?? '',
      sensorDomain: this.detail?.sensor?.sourceDomain ?? '',
      transient: this.transientOverlayActive,
      pinned: this.isPinned(inv.investigationId),
      following: this.isFollowing(inv.investigationId),
      updatedAt: inv.updatedAt,
    });
  }

  private handleUnentitledAction(actionLabel: string): void {
    const ent = this.readEntitlement();
    if (!ent.signedIn) {
      this.inlineNotice = {
        kind: 'info',
        text: `Sign in to ${actionLabel}. Public War Room views remain read-only while signed out.`,
      };
      this.render();
      if (this.options.onRequestSignIn) {
        this.options.onRequestSignIn();
      } else {
        window.dispatchEvent(new CustomEvent('wm:investigation-auth-prompt', {
          detail: { action: actionLabel, investigationId: this.activeInvestigationId },
        }));
      }
      return;
    }

    this.inlineNotice = {
      kind: 'info',
      text: `Upgrade to Pro to ${actionLabel}. Free accounts can inspect citations and tripwire status in read-only mode.`,
    };
    this.render();
    if (this.options.onRequestUpgrade) {
      this.options.onRequestUpgrade();
    } else {
      import('@/services/upgrade-flow')
        .then((m) => m.openUpgradePlans())
        .catch(() => {
          window.dispatchEvent(new CustomEvent('wm:investigation-upgrade-prompt', {
            detail: { action: actionLabel, investigationId: this.activeInvestigationId },
          }));
        });
    }
  }

  private async handleTogglePin(investigationId: string): Promise<void> {
    this.syncAccountIdentity();
    if (!this.readEntitlement().entitled) {
      this.handleUnentitledAction('pin investigations');
      return;
    }
    if (this.pendingActions.has('pin')) return;

    const accountGenAtStart = this.accountGen;
    const accountKeyAtStart = this.readAccountKey();
    const workspaceTabId = this.options.getActiveTabId?.() ?? null;
    const nextPinned = !this.isPinned(investigationId);
    this.pendingActions.add('pin');
    this.inlineNotice = null;
    this.render();

    try {
      const res = await setInvestigationPinned(investigationId, nextPinned, SITE_VARIANT, undefined, this.options.client);
      this.syncAccountIdentity();
      if (this.signal.aborted || accountGenAtStart !== this.accountGen || accountKeyAtStart !== this.readAccountKey()) return;
      this.userStateSeq += 1;
      const current = this.userState ?? {
        pinnedInvestigationIds: [],
        subscribedInvestigationIds: [],
        maxSubscriptions: INVESTIGATION_SUBSCRIPTION_CAP,
        votes: [],
      };
      this.userState = {
        ...current,
        pinnedInvestigationIds: res.pinnedInvestigationIds,
      };
      this.publishSnapshot();
      this.options.onPinnedChange?.(investigationId, res.pinned, res.pinnedInvestigationIds);
      window.dispatchEvent(new CustomEvent('wm:investigation-pinned', {
        detail: {
          investigationId,
          pinned: res.pinned,
          pinnedInvestigationIds: res.pinnedInvestigationIds,
          workspaceTabId,
        },
      }));
    } catch (err) {
      this.syncAccountIdentity();
      if (this.signal.aborted || accountGenAtStart !== this.accountGen || accountKeyAtStart !== this.readAccountKey()) return;
      this.inlineNotice = {
        kind: 'error',
        text: err instanceof Error ? err.message : 'Unable to update pinned investigation',
      };
    } finally {
      this.pendingActions.delete('pin');
      if (!this.signal.aborted) this.render();
    }
  }

  private async handleToggleFollow(investigationId: string): Promise<void> {
    this.syncAccountIdentity();
    if (!this.readEntitlement().entitled) {
      this.handleUnentitledAction('follow tripwire alerts');
      return;
    }
    if (this.pendingActions.has('follow')) return;

    const accountGenAtStart = this.accountGen;
    const accountKeyAtStart = this.readAccountKey();
    const currentlyFollowing = this.isFollowing(investigationId);
    const maxSubs = this.userState?.maxSubscriptions ?? INVESTIGATION_SUBSCRIPTION_CAP;
    const activeCount = this.userState?.subscribedInvestigationIds.length ?? 0;

    if (!currentlyFollowing && activeCount >= maxSubs) {
      this.inlineNotice = {
        kind: 'warn',
        text: `Tripwire cap reached (${activeCount}/${maxSubs} active). Unfollow an existing tripwire to add another.`,
      };
      this.render();
      return;
    }

    this.pendingActions.add('follow');
    this.inlineNotice = null;
    this.render();

    try {
      const res = await setInvestigationTripwireSubscription(
        investigationId,
        !currentlyFollowing,
        undefined,
        this.options.client,
      );
      this.syncAccountIdentity();
      if (this.signal.aborted || accountGenAtStart !== this.accountGen || accountKeyAtStart !== this.readAccountKey()) return;
      this.userStateSeq += 1;
      const current = this.userState ?? {
        pinnedInvestigationIds: [],
        subscribedInvestigationIds: [],
        maxSubscriptions: res.maxSubscriptions || INVESTIGATION_SUBSCRIPTION_CAP,
        votes: [],
      };
      const nextSubs = res.subscribed
        ? Array.from(new Set([...current.subscribedInvestigationIds, investigationId]))
        : current.subscribedInvestigationIds.filter((id) => id !== investigationId);
      this.userState = {
        ...current,
        subscribedInvestigationIds: nextSubs,
        maxSubscriptions: res.maxSubscriptions || current.maxSubscriptions,
      };
      if (res.subscribed && res.activeSubscriptionCount >= res.maxSubscriptions) {
        this.inlineNotice = {
          kind: 'warn',
          text: `You are now at the ${res.maxSubscriptions}-tripwire limit (${res.activeSubscriptionCount}/${res.maxSubscriptions}).`,
        };
      }
      this.publishSnapshot();
    } catch (err) {
      this.syncAccountIdentity();
      if (this.signal.aborted || accountGenAtStart !== this.accountGen || accountKeyAtStart !== this.readAccountKey()) return;
      const msg = err instanceof Error ? err.message : 'Unable to update tripwire subscription';
      this.inlineNotice = {
        kind: msg.includes('SUBSCRIPTION_LIMIT_REACHED') ? 'warn' : 'error',
        text: msg.includes('SUBSCRIPTION_LIMIT_REACHED')
          ? `Tripwire cap reached (${maxSubs}/${maxSubs} active). Unfollow an existing tripwire before adding another.`
          : msg,
      };
    } finally {
      this.pendingActions.delete('follow');
      if (!this.signal.aborted) this.render();
    }
  }

  private async handleVote(investigationId: string, verdict: 'signal' | 'slop'): Promise<void> {
    this.syncAccountIdentity();
    if (!this.readEntitlement().entitled) {
      this.handleUnentitledAction('vote Signal vs. Slop');
      return;
    }
    if (this.pendingActions.has('vote')) return;

    const accountGenAtStart = this.accountGen;
    const accountKeyAtStart = this.readAccountKey();
    this.pendingActions.add('vote');
    this.inlineNotice = null;
    this.render();

    try {
      const res = await submitInvestigationVote(investigationId, verdict, {}, this.options.client);
      this.syncAccountIdentity();
      if (this.signal.aborted || accountGenAtStart !== this.accountGen || accountKeyAtStart !== this.readAccountKey()) return;
      this.userStateSeq += 1;
      if (res.tallies) {
        this.recordVoteTallyOverride(investigationId, res.tallies);
      }
      if (this.detail?.investigation?.investigationId === investigationId) {
        this.detail = {
          ...this.detail,
          voteTallies: res.tallies,
        };
      }
      const current = this.userState ?? {
        pinnedInvestigationIds: [],
        subscribedInvestigationIds: [],
        maxSubscriptions: INVESTIGATION_SUBSCRIPTION_CAP,
        votes: [],
      };
      const otherVotes = current.votes.filter(
        (v) => !(v.investigationId === investigationId && v.voterKind === 'human'),
      );
      this.userState = {
        ...current,
        votes: [
          ...otherVotes,
          {
            investigationId,
            verdict: res.verdict,
            voterKind: 'human',
            updatedAt: Date.now(),
          },
        ],
      };
      this.publishSnapshot();
    } catch (err) {
      this.syncAccountIdentity();
      if (this.signal.aborted || accountGenAtStart !== this.accountGen || accountKeyAtStart !== this.readAccountKey()) return;
      this.inlineNotice = {
        kind: 'error',
        text: err instanceof Error ? err.message : 'Unable to submit vote',
      };
    } finally {
      this.pendingActions.delete('vote');
      if (!this.signal.aborted) this.render();
    }
  }

  private handleExitTransient(): void {
    this.transientOverlayActive = false;
    this.publishSnapshot();
    if (this.options.onExitTransient) {
      this.options.onExitTransient();
    } else {
      window.dispatchEvent(new CustomEvent('wm:exit-investigation-war-room'));
    }
  }

  private renderToolbar(): HTMLElement {
    const pinnedIds = this.userState?.pinnedInvestigationIds ?? [];
    const byId = new Map<string, InvestigationRecord>();
    for (const inv of this.investigationsList) {
      byId.set(inv.investigationId, inv);
    }
    if (this.detail?.investigation && !byId.has(this.detail.investigation.investigationId)) {
      byId.set(this.detail.investigation.investigationId, this.detail.investigation);
    }

    const orderedIds: string[] = [];
    for (const pid of pinnedIds) {
      if (!orderedIds.includes(pid)) orderedIds.push(pid);
    }
    for (const inv of this.investigationsList) {
      if (!orderedIds.includes(inv.investigationId)) orderedIds.push(inv.investigationId);
    }
    if (this.activeInvestigationId && !orderedIds.includes(this.activeInvestigationId)) {
      orderedIds.unshift(this.activeInvestigationId);
    }

    const selectEl = h(
      'select',
      {
        className: 'iwr-switcher',
        'aria-label': 'Select investigation',
        'data-testid': 'iwr-switcher',
        onchange: (ev: Event) => {
          const nextId = (ev.target as HTMLSelectElement).value;
          if (nextId && nextId !== this.activeInvestigationId) {
            void this.openInvestigation(nextId);
          }
        },
      },
      ...(orderedIds.length === 0
        ? [h('option', { value: '' }, 'No active investigations')]
        : orderedIds.map((id) => {
            const rec = byId.get(id);
            const prefix = pinnedIds.includes(id) ? '[Pinned] ' : '';
            const label = rec ? `${prefix}${rec.title}` : `${prefix}${id}`;
            return h(
              'option',
              {
                value: id,
                selected: id === this.activeInvestigationId,
              },
              label,
            );
          })),
    );

    const controls: HTMLElement[] = [selectEl];

    if (this.transientOverlayActive) {
      controls.push(
        h(
          'button',
          {
            type: 'button',
            className: 'iwr-btn iwr-btn--exit',
            'data-testid': 'iwr-exit-war-room',
            onclick: () => this.handleExitTransient(),
          },
          'Exit War Room',
        ),
      );
    } else if (this.activeInvestigationId && this.isPinned(this.activeInvestigationId)) {
      controls.push(
        h(
          'button',
          {
            type: 'button',
            className: 'iwr-btn',
            'data-testid': 'iwr-header-unpin',
            disabled: this.switchingInvestigation || this.pendingActions.has('pin'),
            onclick: () => {
              if (this.activeInvestigationId) {
                void this.handleTogglePin(this.activeInvestigationId);
              }
            },
          },
          'Unpin',
        ),
      );
    }

    return h('div', { className: 'iwr-toolbar' }, ...controls);
  }

  private renderSensorCard(sensor: ZeroDaySensorSummary): HTMLElement {
    const isQuarantined = sensor.status === 'quarantined';
    const isShadow = sensor.status === 'shadow_running';
    return h(
      'section',
      { className: 'iwr-card', 'data-testid': 'iwr-sensor-card' },
      h('div', { className: 'iwr-card-label' }, 'Zero-Day Declarative Sensor'),
      h(
        'div',
        { className: 'iwr-meta-row' },
        h('span', { className: statusPillClass(sensor.status), 'data-testid': 'iwr-sensor-status' },
          isQuarantined ? 'unavailable (quarantined)' : statusLabel(sensor.status),
        ),
        h('span', { className: 'iwr-pill' }, sensor.format || 'unknown'),
        h('span', { className: 'iwr-pill' }, `every ${sensor.pollIntervalMin}m`),
      ),
      h(
        'div',
        { className: 'iwr-metric-row' },
        h('span', { className: 'iwr-metric-key' }, 'Sensor ID'),
        h('span', { className: 'iwr-metric-val' }, sensor.sensorId),
      ),
      h(
        'div',
        { className: 'iwr-metric-row' },
        h('span', { className: 'iwr-metric-key' }, 'Source Host'),
        h('span', { className: 'iwr-metric-val' }, sensor.sourceDomain || '—'),
      ),
      h(
        'div',
        { className: 'iwr-metric-row' },
        h('span', { className: 'iwr-metric-key' }, 'Last Verified Poll'),
        h('span', { className: 'iwr-metric-val' }, formatTimestamp(sensor.lastSuccessAt)),
      ),
      ...(isQuarantined
        ? [
            h(
              'div',
              { className: 'iwr-banner iwr-banner--warn', 'data-testid': 'iwr-sensor-unavailable-badge' },
              `Sensor readout unavailable: quarantined (${sensor.quarantineReason || sensor.lastErrorCode || 'upstream_fault'}).`,
            ),
          ]
        : isShadow
          ? [
              h(
                'div',
                { className: 'iwr-banner' },
                'Sensor is in shadow validation before promotion to active polling.',
              ),
            ]
          : []),
    );
  }

  private renderEvidenceItem(item: InvestigationEvidenceItem): HTMLElement {
    const safeHref = validateUrl(item.sourceUrl);
    return h(
      'li',
      { className: 'iwr-evidence-item', 'data-evidence-id': item.evidenceId },
      h(
        'div',
        { className: 'iwr-evidence-top' },
        h('span', { className: 'iwr-evidence-val' }, `${item.value} ${item.unit}`.trim()),
        h(
          'div',
          { className: 'iwr-meta-row' },
          h('span', { className: 'iwr-pill' }, item.publisherFamily || item.kind),
          h('span', { className: statusPillClass(item.verdict === 'verified' ? 'active' : 'deferred') }, item.verdict || 'unverified'),
        ),
      ),
      h('p', { className: 'iwr-evidence-fact' }, item.factText),
      safeHref
        ? h(
            'a',
            {
              className: 'iwr-evidence-link',
              href: safeHref,
              target: '_blank',
              rel: ensureNoopenerRel('noopener noreferrer'),
            },
            safeHref,
          )
        : h('span', { className: 'iwr-metric-key' }, 'No verified external citation link'),
    );
  }

  private renderActionBar(inv: InvestigationRecord, tallies?: InvestigationVoteTallies): HTMLElement {
    const ent = this.readEntitlement();
    const pinned = this.isPinned(inv.investigationId);
    const following = this.isFollowing(inv.investigationId);
    const humanVote = this.currentHumanVote(inv.investigationId);
    const canSubscribe = SUBSCRIBABLE_STATUSES.has(inv.status);
    const canVote = VOTABLE_STATUSES.has(inv.status);
    const maxSubs = this.userState?.maxSubscriptions ?? INVESTIGATION_SUBSCRIPTION_CAP;
    const activeSubCount = this.userState?.subscribedInvestigationIds.length ?? 0;

    const pinBtn = h(
      'button',
      {
        type: 'button',
        className: pinned ? 'iwr-btn iwr-btn--active' : 'iwr-btn',
        'data-testid': 'iwr-action-pin',
        'aria-pressed': String(pinned),
        disabled: this.switchingInvestigation || this.pendingActions.has('pin') || (ent.entitled && !pinned && inv.status === 'retracted'),
        onclick: () => void this.handleTogglePin(inv.investigationId),
      },
      pinned ? 'Pinned' : 'Pin',
    );

    const followBtn = h(
      'button',
      {
        type: 'button',
        className: following ? 'iwr-btn iwr-btn--active' : 'iwr-btn',
        'data-testid': 'iwr-action-follow',
        'aria-pressed': String(following),
        disabled: this.switchingInvestigation || this.pendingActions.has('follow') || (ent.entitled && !following && !canSubscribe),
        title: !canSubscribe ? 'Only active or triggered investigations accept tripwire alerts' : undefined,
        onclick: () => void this.handleToggleFollow(inv.investigationId),
      },
      following
        ? `Following (${activeSubCount}/${maxSubs})`
        : 'Follow Tripwire',
    );

    const signalCount = tallies?.humanSignal ?? 0;
    const slopCount = tallies?.humanSlop ?? 0;
    const agentTotal = (tallies?.agentSignal ?? 0) + (tallies?.agentSlop ?? 0);

    const signalBtn = h(
      'button',
      {
        type: 'button',
        className: humanVote === 'signal' ? 'iwr-btn iwr-btn--signal-active' : 'iwr-btn',
        'data-testid': 'iwr-action-vote-signal',
        'aria-pressed': String(humanVote === 'signal'),
        disabled: this.switchingInvestigation || this.pendingActions.has('vote') || (ent.entitled && !canVote),
        onclick: () => void this.handleVote(inv.investigationId, 'signal'),
      },
      `Signal (${signalCount})`,
    );

    const slopBtn = h(
      'button',
      {
        type: 'button',
        className: humanVote === 'slop' ? 'iwr-btn iwr-btn--slop-active' : 'iwr-btn',
        'data-testid': 'iwr-action-vote-slop',
        'aria-pressed': String(humanVote === 'slop'),
        disabled: this.switchingInvestigation || this.pendingActions.has('vote') || (ent.entitled && !canVote),
        onclick: () => void this.handleVote(inv.investigationId, 'slop'),
      },
      `Slop (${slopCount})`,
    );

    const voteGroup = h(
      'div',
      { className: 'iwr-vote-group' },
      signalBtn,
      slopBtn,
      ...(agentTotal > 0
        ? [
            h(
              'span',
              { className: 'iwr-tallies-meta', 'data-testid': 'iwr-agent-tallies' },
              `Agents: ${tallies?.agentSignal ?? 0}S/${tallies?.agentSlop ?? 0}X`,
            ),
          ]
        : []),
    );

    return h('div', { className: 'iwr-actions-bar', 'data-testid': 'iwr-actions-bar' }, pinBtn, followBtn, voteGroup);
  }

  private renderEmptyOrMissing(): HTMLElement {
    const missingId = this.activeInvestigationId;
    const unavailable = this.detail?.unavailable === true;
    const heading = missingId
      ? unavailable
        ? `Investigation "${missingId}" is temporarily unavailable.`
        : `Investigation "${missingId}" was not found or is not public.`
      : 'No active blind-spot investigations right now.';

    const bodyText = missingId
      ? 'Select an active blind spot below or exit this War Room view to return to your workspace.'
      : 'Silence-first monitoring is active: new investigations appear only when cross-domain live deltas diverge above baseline.';

    const items = this.investigationsList.slice(0, 5).map((inv) =>
      h(
        'button',
        {
          type: 'button',
          className: 'iwr-btn',
          onclick: () => void this.openInvestigation(inv.investigationId),
        },
        `${inv.countryIso2 ? `[${inv.countryIso2}] ` : ''}${inv.title}`,
      ),
    );

    return h(
      'div',
      { className: 'iwr-empty', 'data-testid': missingId ? 'iwr-not-found' : 'iwr-empty-state' },
      h('strong', null, heading),
      h('p', { className: 'iwr-card-body' }, bodyText),
      ...(items.length > 0 ? [h('div', { className: 'iwr-empty-list' }, ...items)] : []),
    );
  }

  private render(): void {
    const ent = this.readEntitlement();
    const nodes: HTMLElement[] = [this.renderToolbar()];

    if (!ent.entitled) {
      nodes.push(
        h(
          'div',
          { className: 'iwr-banner iwr-banner--readonly', 'data-testid': 'iwr-readonly-banner' },
          ent.signedIn
            ? 'Read-only War Room preview. Upgrade to Pro to pin investigations, follow tripwires, and vote Signal vs. Slop.'
            : 'Read-only War Room preview. Sign in with a Pro account to pin investigations, follow tripwires, and vote Signal vs. Slop.',
        ),
      );
    }

    if (this.inlineNotice) {
      const cls = this.inlineNotice.kind === 'error'
        ? 'iwr-banner iwr-banner--error'
        : this.inlineNotice.kind === 'warn'
          ? 'iwr-banner iwr-banner--warn'
          : 'iwr-banner';
      nodes.push(
        h('div', { className: cls, role: 'status', 'data-testid': 'iwr-inline-notice' }, this.inlineNotice.text),
      );
    }

    const inv = this.detail?.investigation;
    if (!inv || this.detail?.dataAvailable === false) {
      nodes.push(this.renderEmptyOrMissing());
      this.setContentNodes(h('div', { className: 'iwr-root' }, ...nodes));
      return;
    }

    if (inv.status === 'retracted') {
      nodes.push(
        h(
          'div',
          { className: 'iwr-banner iwr-banner--error', 'data-testid': 'iwr-retracted-banner' },
          `Retracted: ${inv.retractionReason || 'Investigation failed post-publication integrity checks.'}`,
        ),
      );
    }

    nodes.push(
      h(
        'header',
        { className: 'iwr-header' },
        h('h3', { className: 'iwr-title', 'data-testid': 'iwr-title' }, inv.title),
        h(
          'div',
          { className: 'iwr-meta-row' },
          h('span', { className: statusPillClass(inv.status), 'data-testid': 'iwr-status-pill' }, statusLabel(inv.status)),
          h('span', { className: 'iwr-pill' }, inv.domain || 'general'),
          ...(inv.countryIso2 ? [h('span', { className: 'iwr-pill' }, inv.countryIso2)] : []),
          ...(inv.region ? [h('span', { className: 'iwr-pill' }, inv.region)] : []),
          ...(inv.gateVerdicts
            ? [
                h(
                  'span',
                  { className: statusPillClass(inv.gateVerdicts.gate1Status === 'verified' ? 'active' : 'deferred') },
                  `Claims: ${inv.gateVerdicts.gate1Status}`,
                ),
              ]
            : []),
        ),
      ),
    );

    nodes.push(
      h(
        'div',
        { className: 'iwr-hypotheses' },
        h(
          'section',
          { className: 'iwr-card iwr-card--thesis', 'data-testid': 'iwr-thesis-card' },
          h('div', { className: 'iwr-card-label' }, 'Primary Thesis'),
          h('p', { className: 'iwr-card-body' }, inv.thesisSummary),
        ),
        h(
          'section',
          { className: 'iwr-card iwr-card--null', 'data-testid': 'iwr-null-card' },
          h('div', { className: 'iwr-card-label' }, 'Adversarial Null Hypothesis'),
          h('p', { className: 'iwr-card-body' }, inv.nullHypothesisSummary),
        ),
      ),
    );

    const tripwire = this.detail?.tripwire;
    const tripwireStatus = tripwire?.status ?? inv.status;
    const tripwireCondition = tripwire?.condition || inv.tripwireCondition;
    const tripwireDeadline = tripwire?.deadlineAt || inv.tripwireDeadline;

    nodes.push(
      h(
        'div',
        { className: 'iwr-metrics-grid' },
        h(
          'section',
          { className: 'iwr-card', 'data-testid': 'iwr-tripwire-card' },
          h('div', { className: 'iwr-card-label' }, 'Falsifiable Tripwire'),
          h(
            'div',
            { className: 'iwr-meta-row' },
            h('span', { className: statusPillClass(tripwireStatus), 'data-testid': 'iwr-tripwire-status' }, statusLabel(tripwireStatus)),
            ...(tripwire && tripwire.deferralCount > 0
              ? [h('span', { className: 'iwr-pill iwr-pill--deferred' }, `deferred x${tripwire.deferralCount}`)]
              : []),
          ),
          h('p', { className: 'iwr-card-body' }, tripwireCondition || 'No tripwire condition recorded.'),
          h(
            'div',
            { className: 'iwr-metric-row' },
            h('span', { className: 'iwr-metric-key' }, 'Deadline'),
            h('span', { className: 'iwr-metric-val' }, formatDeadlineCountdown(tripwireDeadline)),
          ),
        ),
        h(
          'section',
          { className: 'iwr-card', 'data-testid': 'iwr-brier-card' },
          h('div', { className: 'iwr-card-label' }, 'Brier Calibration Track'),
          h(
            'div',
            { className: 'iwr-metric-row' },
            h('span', { className: 'iwr-metric-key' }, 'Investigation Forecast (p)'),
            h('span', { className: 'iwr-metric-val' }, formatPercent(inv.forecastProbability)),
          ),
          h(
            'div',
            { className: 'iwr-metric-row' },
            h('span', { className: 'iwr-metric-key' }, 'Domain Base Rate (p_base)'),
            h('span', { className: 'iwr-metric-val' }, formatPercent(inv.baseRateBaseline)),
          ),
          h(
            'div',
            { className: 'iwr-metric-row' },
            h('span', { className: 'iwr-metric-key' }, 'Updated'),
            h('span', { className: 'iwr-metric-val' }, formatTimestamp(inv.updatedAt)),
          ),
        ),
      ),
    );

    if (this.detail?.sensor) {
      nodes.push(this.renderSensorCard(this.detail.sensor));
    }

    nodes.push(
      h(
        'section',
        { 'data-testid': 'iwr-evidence-section' },
        h('div', { className: 'iwr-section-title' }, `Primary-Source Citations (${inv.evidenceItems.length})`),
        inv.evidenceItems.length > 0
          ? h('ul', { className: 'iwr-evidence-list' }, ...inv.evidenceItems.map((item) => this.renderEvidenceItem(item)))
          : h('div', { className: 'iwr-banner' }, 'No cited evidence items recorded.'),
      ),
    );

    nodes.push(this.renderActionBar(inv, this.detail?.voteTallies));

    this.setContentNodes(h('div', { className: 'iwr-root' }, ...nodes));
  }

  public override destroy(): void {
    this.requestSeq += 1;
    this.userStateSeq += 1;
    this.snapshotActive = false;
    this.unsubscribeAuth?.();
    this.unsubscribeAuth = null;
    if (this.boundOpenEvent) {
      window.removeEventListener('wm:investigation-panel-deliver', this.boundOpenEvent);
      this.boundOpenEvent = null;
    }
    if (this.boundPinnedEvent) {
      window.removeEventListener('wm:investigation-pinned', this.boundPinnedEvent);
      this.boundPinnedEvent = null;
    }
    if (this.boundTripwireEvent) {
      window.removeEventListener('wm:investigation-tripwire-updated', this.boundTripwireEvent);
      this.boundTripwireEvent = null;
    }
    if (this.boundVotedEvent) {
      window.removeEventListener('wm:investigation-voted', this.boundVotedEvent);
      this.boundVotedEvent = null;
    }
    setActiveInvestigationSnapshot(null);
    super.destroy();
  }
}
